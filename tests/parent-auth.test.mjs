import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import initSqlJs from 'sql.js';
import { getState, initDatabase } from '../server/database.mjs';
import { startApiServer } from '../server/index.mjs';

async function withServer(fn, prepare) {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'habitrack-auth-test-'));
  const dbPath = path.join(tempDir, 'habitrack.sqlite');
  if (prepare) await prepare(dbPath);
  const server = await startApiServer({ port: 0, host: '127.0.0.1', serveStatic: false, database: { dbPath } });
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, url, body, headers = {}) => {
    const response = await fetch(base + url, {
      method,
      headers: { 'Content-Type': 'application/json', ...headers },
      body: body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body))
    });
    return { status: response.status, body: await response.json() };
  };
  try {
    await fn(call, dbPath);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

async function readRawPin(dbPath) {
  const SQL = await initSqlJs({
    locateFile: (file) => path.join(process.cwd(), 'node_modules', 'sql.js', 'dist', file)
  });
  const raw = new SQL.Database(fs.readFileSync(dbPath));
  const rows = raw.exec("SELECT value FROM settings WHERE key = 'parent_pin'");
  return rows[0].values[0][0];
}

test('legacy plaintext PIN is hashed in place on startup and still verifies', async () => {
  const prepare = async (dbPath) => {
    await initDatabase({ dbPath });
    const SQL = await initSqlJs({
      locateFile: (file) => path.join(process.cwd(), 'node_modules', 'sql.js', 'dist', file)
    });
    const raw = new SQL.Database(fs.readFileSync(dbPath));
    raw.run("UPDATE settings SET value = '4321' WHERE key = 'parent_pin'");
    fs.writeFileSync(dbPath, Buffer.from(raw.export()));
  };
  await withServer(async (call, dbPath) => {
    const stored = await readRawPin(dbPath);
    assert.match(stored, /^scrypt\$[\w-]+\$[\w-]+$/);
    assert.ok(!stored.includes('4321'));
    assert.equal((await call('POST', '/api/parent/verify', { pin: '4321' })).status, 200);
    assert.equal((await call('POST', '/api/parent/verify', { pin: '0000' })).status, 401);
  }, prepare);
});

test('GET /api/state never leaks the PIN or hash', async () => {
  await withServer(async (call) => {
    const { status, body } = await call('GET', '/api/state');
    assert.equal(status, 200);
    assert.equal(body.settings.parentPinSet, true);
    assert.equal('parentPin' in body.settings, false);
    assert.ok(!JSON.stringify(body).includes('scrypt$'));
  });
});

test('verify succeeds, fails, and rate limits after 5 failures', async () => {
  await withServer(async (call) => {
    const ok = await call('POST', '/api/parent/verify', { pin: '0000' });
    assert.equal(ok.status, 200);
    assert.equal(ok.body.ok, true);
    assert.match(ok.body.token, /^[0-9a-f]{64}$/);

    for (let i = 0; i < 5; i += 1) {
      assert.equal((await call('POST', '/api/parent/verify', { pin: '9999' })).status, 401);
    }
    assert.equal((await call('POST', '/api/parent/verify', { pin: '9999' })).status, 429);
    assert.equal((await call('POST', '/api/parent/verify', { pin: '0000' })).status, 429);
  });
});

test('DELETE /api/state needs a valid parent token', async () => {
  await withServer(async (call) => {
    await call('PUT', '/api/state', { users: [{ id: 'u1', name: 'Kid', avatar: 'K', colorTheme: 'primary', createdAt: 1 }] });
    assert.equal(getState().users.length, 1);

    assert.equal((await call('DELETE', '/api/state')).status, 401);
    assert.equal((await call('DELETE', '/api/state', undefined, { 'X-Parent-Token': 'nope' })).status, 401);
    assert.equal(getState().users.length, 1);

    const { body } = await call('POST', '/api/parent/verify', { pin: '0000' });
    const deleted = await call('DELETE', '/api/state', undefined, { 'X-Parent-Token': body.token });
    assert.equal(deleted.status, 200);
    assert.equal(getState().users.length, 0);
  });
});

test('PUT cannot change the PIN; /api/parent/pin can', async () => {
  await withServer(async (call, dbPath) => {
    const before = await readRawPin(dbPath);
    await call('PUT', '/api/state', { settings: { parentPin: '1111', parentPinHash: 'x', badgeExpansionStartedAt: 5 } });
    assert.equal(await readRawPin(dbPath), before);
    assert.equal((await call('POST', '/api/parent/verify', { pin: '1111' })).status, 401);
    assert.equal((await call('POST', '/api/parent/verify', { pin: '0000' })).status, 200);

    assert.equal((await call('POST', '/api/parent/pin', { currentPin: '9999', newPin: '2222' })).status, 401);
    assert.equal((await call('POST', '/api/parent/pin', { currentPin: '0000', newPin: '12' })).status, 400);
    assert.equal((await call('POST', '/api/parent/pin', { currentPin: '0000', newPin: 'abcd' })).status, 400);
    assert.equal((await call('POST', '/api/parent/pin', { currentPin: '0000', newPin: '22223333' })).status, 200);
    assert.equal((await call('POST', '/api/parent/verify', { pin: '0000' })).status, 401);
    assert.equal((await call('POST', '/api/parent/verify', { pin: '22223333' })).status, 200);
  });
});

test('PUT validates the body shape and size', async () => {
  await withServer(async (call) => {
    assert.equal((await call('PUT', '/api/state', [])).status, 400);
    assert.equal((await call('PUT', '/api/state', { evil: 1 })).status, 400);
    assert.equal((await call('PUT', '/api/state', { users: 'x' })).status, 400);
    assert.equal((await call('PUT', '/api/state', '{bad json')).status, 400);
    const big = JSON.stringify({ quotes: [], pad: 'x'.repeat(1_100_000) });
    const response = await call('PUT', '/api/state', big).catch((error) => ({ status: 413, error }));
    assert.equal(response.status, 413);
  });
});
