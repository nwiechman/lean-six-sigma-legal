// Who may read and change what, through the real gateway handler.
const assert = require('node:assert/strict');
const {before, after, test} = require('node:test');
const {randomUUID, createHash} = require('node:crypto');
const {getAuth} = require('firebase-admin/auth');
const gateway = require('./emulator_gateway.cjs');
const {db, identity} = gateway;
let owner, member, outsider;
const workspace = `qc-${randomUUID()}`;
const workspaceRef = db.collection('workspaces').doc(workspace);

const api = (who, operation, data = {}, status = 200, code) =>
  gateway.api(who, operation, {workspace_id: workspace, ...data}, status, code);

async function join(who, data = {}) {
  const hash = createHash('sha256').update(randomUUID()).digest('hex');
  await api(owner, 'create_workspace_invite', {invite_hash: hash,
    expires_at: new Date(Date.now() + 60000).toISOString(), ...data});
  await api(who, 'redeem_workspace_invite', {invite_hash: hash});
  return hash;
}

before(async () => {
  await gateway.start();
  owner = await identity(); member = await identity(); outsider = await identity();
  await api(owner, 'initialize_workspace', {workspace_name: 'QC team', display_name: 'Owner',
    setup_token: process.env.SIX_SIGMA_SETUP_TOKEN});
  await join(member);
  await api(owner, 'push_shared_records', {changes: [
    {id: 'project', kind: 'projects', baseRevision: 0, body: {id: 'project', name: 'QC project'}},
  ]});
});

after(gateway.stop);

test('capabilities report the kit revision the app checks before asking for an update', async () => {
  const capabilities = await api(null, 'capabilities');
  assert.equal(capabilities.protocol, 'lean-six-sigma-sync');
  assert.ok(Number.isInteger(capabilities.kit_revision) && capabilities.kit_revision >= 1,
    `kit_revision: ${JSON.stringify(capabilities.kit_revision)}`);
});

test('missing, forged and nonmember identities cannot read workspace records', async () => {
  await api(null, 'pull_shared_records', {}, 401, 'missing_identity');
  await api({token: 'forged-token'}, 'pull_shared_records', {}, 401, 'invalid_identity');
  await api(outsider, 'pull_shared_records', {}, 403, 'not_a_workspace_member');
});

test('revoking invitation permissions and membership invalidates already-issued invitations', async () => {
  const inviter = await identity();
  await join(inviter);
  await api(owner, 'set_member_invite_permission', {member_user_id: inviter.uid, can_invite: true});
  const first = createHash('sha256').update(randomUUID()).digest('hex');
  await api(inviter, 'create_workspace_invite', {invite_hash: first,
    expires_at: new Date(Date.now() + 60000).toISOString()});
  await api(owner, 'set_member_invite_permission', {member_user_id: inviter.uid, can_invite: false});
  await api(owner, 'set_member_invite_permission', {member_user_id: inviter.uid, can_invite: true});
  await api(outsider, 'redeem_workspace_invite', {invite_hash: first}, 409, 'invite_invalid');
  const second = createHash('sha256').update(randomUUID()).digest('hex');
  await api(inviter, 'create_workspace_invite', {invite_hash: second,
    expires_at: new Date(Date.now() + 60000).toISOString()});
  await api(owner, 'remove_workspace_member', {member_user_id: inviter.uid});
  await api(outsider, 'redeem_workspace_invite', {invite_hash: second}, 409, 'invite_invalid');
});

for (const kind of ['notes', 'meetings', 'fishbones', 'calculations', 'dataSets', 'fmeaSheets', 'sipocs']) {
  test(`${kind}: private reads, forged writes/deletes/grants, valid edits and stale revisions`, async () => {
    const id = `private-${kind}`;
    const body = {id, title: `private-sentinel-${kind}`, projectIds: ['project'],
      access: {read: false, write: false, delete: false}};
    await api(owner, 'push_shared_records', {changes: [{id, kind, baseRevision: 0, body}]});
    assert.ok(!JSON.stringify(await api(member, 'pull_shared_records')).includes(body.title));
    for (const deleted of [false, true]) {
      await api(member, 'push_shared_records', {changes: [{id, kind, baseRevision: 1, deleted,
        body: {...body, creatorId: member.uid, access: {read: true, write: true, delete: true}}}]}, 403, 'item_forbidden');
    }
    const writable = {...body, access: {read: true, write: true, delete: false}};
    await api(owner, 'push_shared_records', {changes: [{id, kind, baseRevision: 1, body: writable}]});
    await api(member, 'push_shared_records', {changes: [{id, kind, baseRevision: 2,
      body: {...writable, access: {read: true, write: true, delete: true}}}]}, 403, 'grant_forbidden');
    await api(member, 'push_shared_records', {changes: [{id, kind, baseRevision: 2,
      body: {...writable, creatorId: member.uid, userId: owner.uid}}]});
    const record = (await workspaceRef.collection('records_v2').doc(id).get()).data();
    assert.equal(record.owner, owner.uid);
    assert.equal(record.body.creatorId, owner.uid);
    assert.equal(record.editor, member.uid);
    assert.equal(record.revision, 3);
    await api(owner, 'push_shared_records', {changes: [{id, kind, baseRevision: 2, body: writable}]}, 409, 'conflict');
  });
}

test('read-only workspace membership also forbids creating an item', async () => {
  const reader = await identity(); await join(reader);
  await workspaceRef.collection('members').doc(reader.uid).update({can_edit: false});
  await api(reader, 'pull_shared_records');
  await api(reader, 'push_shared_records', {changes: [{id: 'forged-new', kind: 'notes', baseRevision: 0,
    body: {id: 'forged-new', projectIds: ['project']}}]}, 403);
});

test('members cannot change another member or read Firestore directly', async () => {
  await api(member, 'remove_workspace_member', {member_user_id: owner.uid}, 403, 'owner_required');
  await api(member, 'set_member_invite_permission', {member_user_id: member.uid, can_invite: true}, 403, 'owner_required');
  for (const who of [owner, member, outsider]) {
    assert.equal(await gateway.directRead(who, `workspaces/${workspace}/records_v2/private-notes`), 403);
  }
});

test('legacy snapshots are quarantined and old snapshot operations refuse reads/writes', async () => {
  const legacy = db.collection('workspaces').doc(`legacy-${randomUUID()}`);
  await legacy.set({name: 'Old workspace', owner_user_id: owner.uid});
  await legacy.collection('members').doc(owner.uid).set({role: 'owner', active: true});
  await legacy.collection('snapshots').doc(owner.uid).set({payload: {notes: [{body: 'legacy-private'}]}});
  await api(owner, 'pull_shared_records', {workspace_id: legacy.id}, 409, 'migration_required');
  await api(owner, 'push_shared_records', {workspace_id: legacy.id, changes: []}, 409, 'migration_required');
  await api(owner, 'pull_shared_snapshots', {}, 426, 'upgrade_required');
  await api(owner, 'push_shared_snapshot', {payload: {}}, 426, 'upgrade_required');
});

test('a private attachment cannot obtain download or upload URLs', async () => {
  await api(owner, 'push_shared_records', {changes: [
    {id: 'secret-parent', kind: 'notes', baseRevision: 0, body: {id: 'secret-parent', projectIds: ['project'],
      access: {read: false, write: false, delete: false}}},
    {id: 'secret-file', kind: 'syncedAttachments', baseRevision: 0, body: {
      id: 'secret-file', itemId: 'secret-parent', scope: 'shared', scopeId: workspace,
      storagePath: `shared/${workspace}/secret-file/file`, sha256: 'a'.repeat(64), sizeBytes: 8, mimeType: 'text/plain',
    }},
  ]});
  for (const operation of ['attachment_download_url', 'attachment_upload_url', 'attachment_delete']) {
    await api(member, operation, {scope: 'shared', scope_id: workspace, id: 'secret-file',
      storage_path: `shared/${workspace}/secret-file/file`, sha256: 'a'.repeat(64), size_bytes: 8, mime_type: 'text/plain'}, 403);
  }
});

test('paired principal is server-issued and revocation blocks future reads and writes', async () => {
  const paired = await identity();
  const invite = await join(paired, {share_identity: true});
  assert.ok(JSON.stringify(await api(paired, 'pull_shared_records')).includes('secret-parent'));
  await api(outsider, 'redeem_workspace_invite', {invite_hash: invite}, 409, 'invite_invalid');
  await api(owner, 'remove_workspace_member', {member_user_id: paired.uid});
  await api(paired, 'pull_shared_records', {}, 403, 'not_a_workspace_member');
  await api(paired, 'push_shared_records', {changes: []}, 403, 'not_a_workspace_member');
});

test('disabled Auth identities cannot reuse a previously valid token', async () => {
  const disabled = await identity(); await join(disabled);
  await getAuth().updateUser(disabled.uid, {disabled: true});
  await api(disabled, 'pull_shared_records', {}, 401, 'invalid_identity');
});
