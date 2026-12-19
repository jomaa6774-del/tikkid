import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

let child;
let baseUrl;
let dataDir;
let exitPromise;

before(async () => {
  const port = await freePort();
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tikkid-test-'));
  baseUrl = `http://127.0.0.1:${port}`;
  child = spawn(process.execPath, [path.join(root, 'src', 'server.js')], {
    cwd: root,
    env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', DATA_DIR: dataDir },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  exitPromise = new Promise((resolve) => child.once('exit', resolve));
  await new Promise((resolve, reject) => {
    let buf = '';
    const timer = setTimeout(
      () => reject(new Error(`server did not start in time: ${buf}`)),
      10000
    );
    child.stdout.on('data', (chunk) => {
      buf += chunk;
      if (buf.includes('listening')) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`server exited early (${code}): ${buf}`));
    });
  });
});

after(async () => {
  if (child && child.exitCode === null) {
    child.kill('SIGTERM');
    await exitPromise;
  }
  if (dataDir) fs.rmSync(dataDir, { recursive: true, force: true });
});

async function api(method, pathname, { body, cookie } = {}) {
  const headers = {};
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (cookie) headers.cookie = cookie;
  return fetch(baseUrl + pathname, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

test('serves the app page and seeded challenges', async () => {
  const page = await fetch(baseUrl + '/');
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-type') || '', /text\/html/);
  assert.ok((await page.text()).length > 0);

  const res = await api('GET', '/api/challenges');
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.ok(Array.isArray(body.challenges));
  assert.ok(body.challenges.length >= 8);
});

test('signs up an account and keeps the session', async () => {
  const res = await api('POST', '/api/auth/signup', {
    body: { username: 'zoe_kid', password: 'funfunfun', displayName: 'Zoe' },
  });
  assert.equal(res.status, 200);
  const cookie = (res.headers.get('set-cookie') || '').split(';')[0];
  assert.match(cookie, /^sid=/);
  const { user } = await res.json();
  assert.equal(user.username, 'zoe_kid');
  assert.equal(user.displayName, 'Zoe');

  const me = await api('GET', '/api/me', { cookie });
  assert.equal(me.status, 200);
  const meBody = await me.json();
  assert.equal(meBody.user.username, 'zoe_kid');
});

test('requires sign-in for posting and validates input', async () => {
  const signup = await api('POST', '/api/auth/signup', {
    body: { username: 'max_kid', password: 'funfunfun' },
  });
  assert.equal(signup.status, 200);
  const cookie = (signup.headers.get('set-cookie') || '').split(';')[0];

  const created = await api('POST', '/api/challenges', {
    cookie,
    body: { title: 'Jump Rope Jam', emoji: '🤸' },
  });
  assert.equal(created.status, 200);
  assert.equal((await created.json()).challenge.title, 'Jump Rope Jam');

  const anonymous = await api('POST', '/api/challenges', {
    body: { title: 'Nope Nope' },
  });
  assert.equal(anonymous.status, 401);

  const bad = await api('POST', '/api/auth/signup', {
    body: { username: 'no', password: '123' },
  });
  assert.equal(bad.status, 400);
});
