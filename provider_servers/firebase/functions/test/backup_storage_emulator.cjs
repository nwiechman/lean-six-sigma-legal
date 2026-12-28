// What the gateway saves comes back as it was, whatever its size and content.
const assert = require('node:assert/strict');
const {before, after, test} = require('node:test');
const {randomBytes, randomUUID} = require('node:crypto');
const {api, db, directRead, identity, start, stop} = require('./emulator_gateway.cjs');
const {fitsFields} = require('../lib/firebase/functions/src/stored_json.js');

before(start);
after(stop);

const mebibyte = 1024 * 1024;

/** A backup of [size] bytes. Random text is about the worst to compress. */
function backup(size, mark = randomUUID()) {
  const notes = [];
  for (let left = size; left > 0; left -= 40000) {
    notes.push({id: `n${notes.length}`, body: randomBytes(Math.min(left, 40000) * 3 / 4).toString('base64')});
  }
  return {schemaVersion: 1, mark, settings: [{themeMode: 'dark'}], notes, tombstones: {}};
}

/** Content a Firestore document cannot hold as fields. */
const awkward = {
  'a branch without a name': {categories: {Machine: ['worn insert'], '': ['no home yet']}},
  'a label Firestore keeps for itself': {inputs: {__scratch__: 4}},
  'a list inside a list': {rows: [[1, 2], [3, 4]]},
  'half of an emoji': {title: 'Kaizen \ud83d'},
  'deep nesting': JSON.parse(`${'{"in":'.repeat(30)}1${'}'.repeat(30)}`),
};

async function vault() {
  const device = await identity();
  const id = `vault-${randomUUID()}`;
  await api(device, 'initialize_personal_vault', {vault_id: id, device_name: 'Phone'});
  const ref = db.collection('personal_vaults').doc(id).collection('snapshots').doc(device.uid);
  return {
    device, id, ref,
    save: (payload, status, code) => api(device, 'push_personal_snapshot', {vault_id: id, payload}, status, code),
    read: () => api(device, 'pull_personal_snapshots', {vault_id: id}),
    parts: async () => (await ref.collection('parts').get()).size,
  };
}

test('a backup of any size up to the limit comes back as it was saved', async () => {
  const mine = await vault();
  for (const [size, parts] of [[2000, 0], [1.2 * mebibyte, 1], [11.5 * mebibyte, 9]]) {
    const payload = backup(size);
    await mine.save(payload);
    assert.deepEqual(await mine.read(), [{user_id: mine.device.uid, payload}], `${size} bytes`);
    assert.equal(await mine.parts(), parts, `parts for ${size} bytes`);
  }
});

test('a smaller backup leaves nothing of the larger one behind', async () => {
  const mine = await vault();
  await mine.save(backup(5 * mebibyte));
  assert.equal(await mine.parts(), 4);
  for (const [size, parts] of [[2 * mebibyte, 1], [2000, 0]]) {
    const payload = backup(size);
    await mine.save(payload);
    assert.equal(await mine.parts(), parts);
    assert.deepEqual((await mine.read())[0].payload, payload);
  }
});

test('a backup keeps content that Firestore takes no fields for', async () => {
  const mine = await vault();
  await mine.save(awkward);
  assert.deepEqual((await mine.read())[0].payload, awkward);
});

test('a backup above the limit is refused and the last one stays', async () => {
  const mine = await vault();
  const last = backup(3000);
  await mine.save(last);
  await mine.save(backup(12.4 * mebibyte), 413, 'payload_too_large');
  assert.deepEqual((await mine.read())[0].payload, last);
});

test('a backup from a kit that saved fields is read, then replaced', async () => {
  const mine = await vault();
  const old = {schemaVersion: 1, notes: [{id: 'n1', title: 'Before the update'}]};
  await mine.ref.set({user_id: mine.device.uid, payload: old, updated_at: new Date()});
  assert.deepEqual(await mine.read(), [{user_id: mine.device.uid, payload: old}]);
  const next = backup(2 * mebibyte);
  await mine.save(next);
  assert.deepEqual(await mine.read(), [{user_id: mine.device.uid, payload: next}]);
  assert.equal((await mine.ref.get()).get('payload'), undefined);
});

test('saving and reading at the same time never mixes two backups', async () => {
  const mine = await vault();
  const saved = [backup(1.5 * mebibyte), backup(4 * mebibyte), backup(2.5 * mebibyte)];
  const byMark = new Map(saved.map(each => [each.mark, each]));
  const readWhole = async () => {
    const [{payload}] = await mine.read();
    assert.deepEqual(payload, byMark.get(payload.mark));
    return payload.mark;
  };
  await mine.save(saved[0]);
  let saving = true;
  const readers = Array.from({length: 4}, async () => {
    while (saving) await readWhole();
  });
  try {
    for (let round = 0; round < 6; round++) await Promise.all([mine.save(saved[1]), mine.save(saved[2])]);
  } finally {
    saving = false;
  }
  await Promise.all(readers);
  assert.equal(await mine.parts(), (await readWhole()) === saved[1].mark ? 3 : 2);
});

test('nobody else reads a backup or its parts', async () => {
  const mine = await vault();
  await mine.save(backup(2 * mebibyte));
  const stranger = await vault();
  await api(stranger.device, 'pull_personal_snapshots', {vault_id: mine.id}, 403, 'wrong_vault');
  await api(stranger.device, 'push_personal_snapshot', {vault_id: mine.id, payload: {}}, 403, 'wrong_vault');
  for (const who of [mine.device, stranger.device]) {
    for (const path of [mine.ref.path, `${mine.ref.path}/parts/0`]) assert.equal(await directRead(who, path), 403);
  }
});

test('team records of any size and content reach the team, and shrink again', async () => {
  const [owner, member] = await Promise.all([identity(), identity()]);
  const workspace = `team-${randomUUID()}`;
  const records = db.collection('workspaces').doc(workspace).collection('records_v2');
  const push = (who, changes, status, code) => api(who, 'push_shared_records', {workspace_id: workspace, changes}, status, code);
  await api(owner, 'initialize_workspace', {workspace_id: workspace, workspace_name: 'QC team',
    display_name: 'Owner', setup_token: process.env.SIX_SIGMA_SETUP_TOKEN});
  const hash = randomBytes(32).toString('hex');
  await api(owner, 'create_workspace_invite', {workspace_id: workspace, invite_hash: hash,
    expires_at: new Date(Date.now() + 60000).toISOString()});
  await api(member, 'redeem_workspace_invite', {workspace_id: workspace, invite_hash: hash});

  const access = {read: true, write: true, delete: false};
  const bodies = {
    small: {title: 'Shift handover'},
    large: {title: 'Kaizen week', transcript: backup(3 * mebibyte)},
    long: {title: 'Diameters', measurements: Array.from({length: 60000}, (_, index) => 10 + index % 7 / 1000)},
    ...awkward,
  };
  const ids = Object.fromEntries(Object.keys(bodies).map((name, index) => [name, `item${index}`]));
  await push(owner, [{id: 'project', kind: 'projects', baseRevision: 0, body: {id: 'project', name: 'QC project'}},
    ...Object.entries(bodies).map(([name, body]) => ({id: ids[name], kind: 'notes', baseRevision: 0,
      body: {...body, id: ids[name], projectIds: ['project'], access}}))]);

  const pulled = async who => new Map((await api(who, 'pull_shared_records', {workspace_id: workspace}))
    .records.map(record => [record.id, record]));
  for (const who of [owner, member]) {
    const all = await pulled(who);
    for (const [name, body] of Object.entries(bodies)) {
      const record = all.get(ids[name]);
      assert.deepEqual({...record.body, ...body}, record.body, name);
      assert.ok(!('json_gzip' in record) && !('json_parts' in record), `${name}: only the record itself`);
    }
  }
  // An item Firestore takes as fields stays readable in its console.
  assert.equal((await records.doc(ids.small).get()).get('body.title'), 'Shift handover');
  assert.equal((await records.doc(ids.large).collection('parts').get()).size, 2);

  await push(member, [{id: ids.large, kind: 'notes', baseRevision: 1,
    body: {id: ids.large, title: 'Kaizen week, short', projectIds: ['project'], access}}]);
  assert.equal((await records.doc(ids.large).get()).get('body.title'), 'Kaizen week, short');
  assert.equal((await records.doc(ids.large).collection('parts').get()).size, 0);
  await push(owner, [{id: ids.large, kind: 'notes', baseRevision: 1, body: {id: ids.large, projectIds: ['project']}}], 409, 'conflict');
  await push(owner, [{id: ids.long, kind: 'notes', baseRevision: 1, deleted: true}]);
  assert.equal((await pulled(member)).get(ids.long).deleted, true);
});

test('only what Firestore takes well within its limits is stored as fields', () => {
  const fits = value => fitsFields(value, JSON.stringify(value));
  assert.ok(fits({title: 'Whole \u{1F44D} emoji', path: 'C:\\udata', tags: ['a', {b: [1, 2]}], empty: null}));
  for (const [name, value] of Object.entries(awkward)) assert.ok(!fits(value), name);
  assert.ok(!fits({text: 'x'.repeat(300 * 1024)}), 'long text');
  assert.ok(!fits({readings: Array.from({length: 6000}, () => 1)}), 'many readings');
});
