// Real gateway handler + Auth/Firestore emulators, never a hosted project.
const assert = require('node:assert/strict');
const project = process.env.GCLOUD_PROJECT;
assert.match(project || '', /^demo-/, 'Use a demo-* emulator project');
for (const key of ['FIREBASE_AUTH_EMULATOR_HOST', 'FIRESTORE_EMULATOR_HOST']) {
  assert.match(process.env[key] || '', /^127\.0\.0\.1:\d+$/, `${key} must be loopback`);
}
assert.ok(!process.env.GOOGLE_APPLICATION_CREDENTIALS, 'Do not use live credentials');
process.env.SIX_SIGMA_CLIENT_KEY = 'local-emulator-client-only';
process.env.SIX_SIGMA_SETUP_TOKEN = 'local-emulator-setup-only';
const {sixSigmaApi} = require('../lib/firebase/functions/src/index.js');
const {getFirestore} = require('firebase-admin/firestore');
const {getApps, deleteApp} = require('firebase-admin/app');
const express = require('express');
const db = getFirestore();
let server, base;

async function start() {
  const app = express();
  app.use(express.json({limit: '13mb'}));
  app.post('/api', sixSigmaApi);
  server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  base = `http://127.0.0.1:${server.address().port}/api`;
}

async function stop() {
  if (server) await new Promise(resolve => server.close(resolve));
  await db.terminate();
  for (const app of getApps()) await deleteApp(app);
}

async function identity() {
  const response = await fetch(`http://${process.env.FIREBASE_AUTH_EMULATOR_HOST}/identitytoolkit.googleapis.com/v1/accounts:signUp?key=emulator-only`, {
    method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({returnSecureToken: true}),
  });
  assert.equal(response.status, 200);
  const value = await response.json();
  return {uid: value.localId, token: value.idToken};
}

async function api(who, operation, data = {}, status = 200, code) {
  const response = await fetch(base, {
    method: 'POST', headers: {'Content-Type': 'application/json',
      'X-Six-Sigma-Client-Key': process.env.SIX_SIGMA_CLIENT_KEY,
      ...(who ? {Authorization: `Bearer ${who.token}`} : {})},
    body: JSON.stringify({protocol: 'lean-six-sigma-sync', version: 1, operation, data}),
  });
  const value = await response.json();
  assert.equal(response.status, status, `${operation}: ${JSON.stringify(value).slice(0, 2000)}`);
  if (code) assert.equal(value.code, code);
  return value.data;
}

/** The HTTP status of a direct Firestore read with a device's own token. */
async function directRead(who, path) {
  const response = await fetch(`http://${process.env.FIRESTORE_EMULATOR_HOST}/v1/projects/${project}/databases/(default)/documents/${path}`, {
    headers: {Authorization: `Bearer ${who.token}`},
  });
  return response.status;
}

module.exports = {api, db, directRead, identity, start, stop};
