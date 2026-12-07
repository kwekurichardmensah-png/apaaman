'use strict';

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const { test } = require('node:test');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

async function unusedPort() {
  const listener = net.createServer();
  await new Promise((resolve, reject) => {
    listener.once('error', reject);
    listener.listen(0, '127.0.0.1', resolve);
  });
  const { port } = listener.address();
  await new Promise((resolve, reject) => listener.close((error) => error ? reject(error) : resolve()));
  return port;
}

test('Google login provisions immediately and keeps phone/PIN login optional', { timeout: 30000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'apaaman-google-signup-'));
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(dataDir);
  const legacy = new DatabaseSync(path.join(dataDir, 'apaaman.db'));
  legacy.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE users (
      id INTEGER PRIMARY KEY AUTOINCREMENT, phone TEXT NOT NULL UNIQUE, name TEXT NOT NULL,
      pin_hash TEXT NOT NULL, salt TEXT NOT NULL, pin_reset_required INTEGER NOT NULL DEFAULT 0,
      is_admin INTEGER NOT NULL DEFAULT 0, role TEXT NOT NULL DEFAULT '', area TEXT NOT NULL DEFAULT '',
      bio TEXT NOT NULL DEFAULT '', avatar TEXT, created_at INTEGER NOT NULL, email TEXT, google_sub TEXT
    );
    CREATE TABLE sessions (
      token TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at INTEGER NOT NULL
    );
    INSERT INTO users (id, phone, name, pin_hash, salt, created_at, email)
      VALUES (7, '+15550000001', 'Existing member', 'old-hash', 'old-salt', 1, 'existing@example.com');
    INSERT INTO sessions (token, user_id, created_at) VALUES ('old-session', 7, 2);
  `);
  legacy.close();

  const port = await unusedPort();
  const serverPath = path.resolve(__dirname, '..', 'server.js');
  const bootstrap = `
    const { OAuth2Client } = require('google-auth-library');
    const identities = {
      existing: { sub: 'google-existing', email: 'existing@example.com', email_verified: true, name: 'Existing Member' },
      new: { sub: 'google-new', email: 'new@example.com', email_verified: true, name: 'New Member' },
    };
    OAuth2Client.prototype.verifyIdToken = async ({ idToken, audience }) => {
      if (audience !== 'test-client' || !identities[idToken]) throw new Error('Invalid mocked credential');
      return { getPayload: () => identities[idToken] };
    };
    require(${JSON.stringify(serverPath)});
  `;
  const child = spawn(process.execPath, ['-e', bootstrap], {
    cwd: path.resolve(__dirname, '..'),
    env: {
      ...process.env,
      APAAMAN_STORAGE_DIR: root,
      APAAMAN_ADMIN_PHONE: '+15550000009',
      APAAMAN_ADMIN_PIN: '4321',
      GOOGLE_CLIENT_ID: 'test-client',
      PORT: String(port),
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let serverErrors = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => { serverErrors += chunk; });

  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = new Promise((resolve) => child.once('exit', resolve));
      child.kill();
      await exited;
    }
    fs.rmSync(root, { recursive: true, force: true });
  });

  const baseUrl = `http://127.0.0.1:${port}`;
  let ready = false;
  for (let attempt = 0; attempt < 50; attempt += 1) {
    try {
      const response = await fetch(`${baseUrl}/api/auth/google/config`);
      if (response.ok) {
        ready = true;
        break;
      }
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.equal(ready, true, `server failed to start: ${serverErrors}`);

  async function post(url, body, token) {
    const response = await fetch(`${baseUrl}${url}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify(body),
    });
    const data = await response.json();
    assert.equal(response.ok, true, data.error || `request failed with ${response.status}`);
    return data;
  }

  const existing = await post('/api/login/google', { credential: 'existing' });
  assert.equal(existing.user.id, 7);
  assert.equal(existing.user.phone, '+15550000001');

  const created = await post('/api/login/google', { credential: 'new' });
  assert.equal(created.needsProfile, undefined);
  assert.equal(created.user.name, 'New Member');
  assert.equal(created.user.email, 'new@example.com');
  assert.equal(created.user.phone, null);

  const meResponse = await fetch(`${baseUrl}/api/me`, {
    headers: { Authorization: `Bearer ${created.token}` },
  });
  assert.equal(meResponse.status, 200);
  assert.equal((await meResponse.json()).user.id, created.user.id);

  const peopleResponse = await fetch(`${baseUrl}/api/users?q=Abigail`, {
    headers: { Authorization: `Bearer ${created.token}` },
  });
  assert.equal(peopleResponse.status, 200);
  const people = await peopleResponse.json();
  assert.equal(people.users.length, 1);
  assert.equal(people.users[0].name, 'Abigail');
  assert.equal(people.users[0].is_bot, 1);

  const phoneLogin = await post('/api/me/phone-login', {
    phone: '+15550000002',
    pin: '1234',
  }, created.token);
  assert.equal(phoneLogin.user.phone, '+15550000002');

  const phoneSignIn = await post('/api/login', {
    phone: '+15550000002',
    pin: '1234',
  });
  assert.equal(phoneSignIn.user.id, created.user.id);

  const adminSignIn = await post('/api/login', {
    phone: '+15550000009',
    pin: '4321',
  });
  const grantResponse = await fetch(`${baseUrl}/api/admin/users/7/admin`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${adminSignIn.token}`,
    },
    body: JSON.stringify({ is_admin: true }),
  });
  assert.equal(grantResponse.status, 200);
  assert.equal((await grantResponse.json()).user.is_admin, 1);

  const revokeResponse = await fetch(`${baseUrl}/api/admin/users/7/admin`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${adminSignIn.token}`,
    },
    body: JSON.stringify({ is_admin: false }),
  });
  assert.equal(revokeResponse.status, 200);
  assert.equal((await revokeResponse.json()).user.is_admin, 0);

  const selfDemoteResponse = await fetch(`${baseUrl}/api/admin/users/${adminSignIn.user.id}/admin`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${adminSignIn.token}`,
    },
    body: JSON.stringify({ is_admin: false }),
  });
  assert.equal(selfDemoteResponse.status, 400);

  const googleAgain = await post('/api/login/google', { credential: 'new' });
  assert.equal(googleAgain.user.id, created.user.id);

  const db = new DatabaseSync(path.join(dataDir, 'apaaman.db'));
  try {
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM users WHERE google_sub = ?').get('google-new').count, 1);
    assert.equal(db.prepare('SELECT user_id FROM sessions WHERE token = ?').get('old-session').user_id, 7);
    assert.equal(db.prepare('PRAGMA foreign_key_check').all().length, 0);
  } finally {
    db.close();
  }
});
