'use strict';

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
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

test('18+ videos require attestation and are managed by admins', { timeout: 30000 }, async (t) => {
  const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apaaman-adult-videos-'));
  const port = await unusedPort();
  const child = spawn(process.execPath, [path.resolve(__dirname, '..', 'server.js')], {
    cwd: path.resolve(__dirname, '..'),
    env: {
      ...process.env,
      APAAMAN_STORAGE_DIR: storageDir,
      APAAMAN_ADMIN_PHONE: '+15550000009',
      APAAMAN_ADMIN_PIN: '4321',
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
    fs.rmSync(storageDir, { recursive: true, force: true });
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

  async function request(url, { method = 'GET', token, body, headers = {} } = {}) {
    const response = await fetch(`${baseUrl}${url}`, {
      method,
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...headers,
      },
      body,
    });
    const data = await response.json().catch(() => ({}));
    return { response, data };
  }

  const signup = await request('/api/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Member', phone: '+15550000001', pin: '1234' }),
  });
  assert.equal(signup.response.status, 200);
  const memberToken = signup.data.token;

  const beforeAttestation = await request('/api/entertainment18/search', { token: memberToken });
  assert.equal(beforeAttestation.response.status, 403);
  const memberAttestation = await request('/api/entertainment18/attest', {
    method: 'POST',
    token: memberToken,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ confirmed: true }),
  });
  assert.equal(memberAttestation.response.status, 200);
  assert.ok(memberAttestation.data.user.adult_attested_at > 0);

  const adminLogin = await request('/api/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ phone: '+15550000009', pin: '4321' }),
  });
  assert.equal(adminLogin.response.status, 200);
  const adminToken = adminLogin.data.token;
  const adminAttestation = await request('/api/entertainment18/attest', {
    method: 'POST',
    token: adminToken,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ confirmed: true }),
  });
  assert.equal(adminAttestation.response.status, 200);

  const memberLinkAttempt = await request('/api/entertainment18', {
    method: 'POST',
    token: memberToken,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: 'Link', url: 'https://example.com/video' }),
  });
  assert.equal(memberLinkAttempt.response.status, 403);

  const unverifiedSignup = await request('/api/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Unverified member', phone: '+15550000002', pin: '1234' }),
  });
  assert.equal(unverifiedSignup.response.status, 200);

  const invalidLink = await request('/api/entertainment18', {
    method: 'POST',
    token: adminToken,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: 'Invalid', url: 'http://example.com/video' }),
  });
  assert.equal(invalidLink.response.status, 400);

  const link = await request('/api/entertainment18', {
    method: 'POST',
    token: adminToken,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: 'External video', url: 'https://example.com/video' }),
  });
  assert.equal(link.response.status, 200);
  assert.equal(link.data.video.source_type, 'link');

  const invalidUpload = await request('/api/entertainment18/upload', {
    method: 'POST',
    token: adminToken,
    headers: { 'Content-Type': 'video/mp4', 'X-Video-Title': 'Invalid file' },
    body: Buffer.from('not a video'),
  });
  assert.equal(invalidUpload.response.status, 400);

  const mp4 = Buffer.alloc(24);
  mp4.write('ftyp', 4, 'ascii');
  mp4.write('isom', 8, 'ascii');
  const upload = await request('/api/entertainment18/upload', {
    method: 'POST',
    token: adminToken,
    headers: { 'Content-Type': 'video/mp4', 'X-Video-Title': 'Uploaded video' },
    body: mp4,
  });
  assert.equal(upload.response.status, 200, upload.data.error);
  assert.equal(upload.data.video.source_type, 'upload');

  const memberMediaBeforeAttestation = await request(
    `/api/entertainment18/media/${upload.data.video.id}`,
    { token: unverifiedSignup.data.token },
  );
  assert.equal(memberMediaBeforeAttestation.response.status, 403);
  const memberMedia = await fetch(`${baseUrl}/api/entertainment18/media/${upload.data.video.id}`, {
    headers: { Authorization: `Bearer ${memberToken}` },
  });
  assert.equal(memberMedia.status, 200);
  assert.deepEqual(Buffer.from(await memberMedia.arrayBuffer()), mp4);

  const videos = await request('/api/entertainment18/search?q=Uploaded', { token: memberToken });
  assert.equal(videos.response.status, 200);
  assert.equal(videos.data.videos.length, 1);
  assert.equal(videos.data.videos[0].video_url, `/api/entertainment18/media/${upload.data.video.id}`);

  const memberDelete = await request(`/api/entertainment18/${upload.data.video.id}`, {
    method: 'DELETE',
    token: memberToken,
  });
  assert.equal(memberDelete.response.status, 403);
  const adminDelete = await request(`/api/entertainment18/${upload.data.video.id}`, {
    method: 'DELETE',
    token: adminToken,
  });
  assert.equal(adminDelete.response.status, 200);
  const missingMedia = await request(`/api/entertainment18/media/${upload.data.video.id}`, {
    token: memberToken,
  });
  assert.equal(missingMedia.response.status, 404);

  const maxSizeVideo = Buffer.alloc(18 * 1024 * 1024);
  maxSizeVideo.write('ftyp', 4, 'ascii');
  const maxSizeUpload = await request('/api/entertainment18/upload', {
    method: 'POST',
    token: adminToken,
    headers: { 'Content-Type': 'video/mp4', 'X-Video-Title': 'Maximum size video' },
    body: maxSizeVideo,
  });
  assert.equal(maxSizeUpload.response.status, 200, maxSizeUpload.data.error);
  const oversizedUpload = await request('/api/entertainment18/upload', {
    method: 'POST',
    token: adminToken,
    headers: { 'Content-Type': 'video/mp4', 'X-Video-Title': 'Over limit' },
    body: Buffer.alloc(18 * 1024 * 1024 + 1),
  });
  assert.equal(oversizedUpload.response.status, 413);
});
