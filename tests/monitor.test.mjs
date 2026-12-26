import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { validateOptions, prepareDirectory, getDisk, inventory, createMonitor, probe, safeName, uhfEnvironment, authorized } from '../uhf_server/monitor.mjs';

const secret = 'test-token-1234567890';
const valid = { server_password: 'local-test-password', monitor_token: secret };
async function temp(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'uhf-test-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}
async function start(t, server) {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  return server.address().port;
}

test('validates options, denies unsafe defaults and directory escapes', () => {
  assert.equal(validateOptions(valid).scan_interval, 300);
  assert.equal(validateOptions(valid).recordings_directory, '/media/uhf');
  assert.throws(() => validateOptions({}), /server_password/);
  assert.equal(validateOptions({ allow_unprotected_server: true }).server_password, '');
  for (const val of ['/media', '/data/uhf', '/media/../config', 'media/uhf']) {
    assert.throws(() => validateOptions({ ...valid, recordings_directory: val }));
  }
  assert.throws(() => validateOptions({ ...valid, monitor_token: 'small' }));
  assert.throws(() => validateOptions({ ...valid, commercial_detection: 'false' }));
  assert.throws(() => validateOptions({ ...valid, scan_interval: 10 }));
});

test('prepares only a child of an existing media parent', async t => {
  const dir = await temp(t), target = path.join(dir, 'recordings');
  assert.equal(await prepareDirectory(target, dir), target);
  await assert.rejects(prepareDirectory(path.join(dir, 'missing-mount', 'files'), dir));
  const external = await temp(t);
  await fs.symlink(external, path.join(dir, 'symlink'));
  await assert.rejects(prepareDirectory(path.join(dir, 'symlink'), dir));
  await assert.rejects(prepareDirectory(path.join(dir, 'symlink', 'files'), dir));
});

test('scans recording folders, orders recently updated, ignores links and non-media', async t => {
  const root = await temp(t), external = await temp(t);
  await fs.mkdir(path.join(root, 'new [title]'));
  await fs.writeFile(path.join(root, 'new [title]', 'index.m3u8'), '#EXTM3U\n');
  await fs.writeFile(path.join(root, 'new [title]', 'part.ts'), Buffer.alloc(1048576));
  await fs.writeFile(path.join(root, 'new [title]', 'ffmpeg.log'), 'log');
  await fs.mkdir(path.join(root, 'older'));
  const old = path.join(root, 'older', 'index.ts');
  await fs.writeFile(old, Buffer.alloc(2097152));
  await fs.utimes(old, new Date('2024-01-01'), new Date('2024-01-01'));
  await fs.mkdir(path.join(root, 'metadata_only'));
  await fs.writeFile(path.join(root, 'metadata_only', 'ffmpeg.log'), 'log');
  await fs.writeFile(path.join(external, 'index.ts'), Buffer.alloc(5 * 1048576));
  await fs.symlink(external, path.join(root, 'external'));
  await fs.symlink(path.join(external, 'index.ts'), path.join(root, 'new [title]', 'linked.ts'));
  const result = await inventory(root);
  assert.equal(result.recording_folders, 2);
  assert.equal(result.recent_recordings[0].name, 'new title');
  assert.equal(result.recent_recordings[0].size_mib, 1);
  assert.equal(result.recent_recordings[0].format, 'HLS');
  assert.equal(result.recent_recordings[1].format, 'TS');
  assert.equal(result.recent_recordings[1].size_mib, 2);
  assert.ok(Date.parse(result.last_scan));
  assert.ok((await getDisk(root)).disk_total_gib > 0);
  await assert.rejects(inventory(root, { maxEntries: 1 }), /safety budget/);
  assert.equal(safeName('<img> [x](https://unsafe.test) | * `'), 'img x (https unsafe.test)');
});

test('empty directory reports a real zero, not a failure', async t => {
  const root = await temp(t);
  const result = await inventory(root);
  assert.equal(result.recording_folders, 0);
  assert.equal(result.recording_storage_gib, 0);
  assert.deepEqual(result.recent_recordings, []);
});

test('limits the recent list to ten, while retaining full count', async t => {
  const root = await temp(t);
  for (let i = 0; i < 12; i++) {
    const folder = path.join(root, `recording-${i}`);
    await fs.mkdir(folder);
    await fs.writeFile(path.join(folder, 'index.m3u8'), '#EXTM3U\n');
  }
  const result = await inventory(root);
  assert.equal(result.recording_folders, 12);
  assert.equal(result.recent_recordings.length, 10);
});

test('metrics require exact token, watchdog exposes status only, service is read-only', async t => {
  let status = 'online';
  const port = await start(t, createMonitor({ token: secret, getSnapshot: () => ({ status, recording_folders: 3, recent_recordings: [{name: 'folder'}] }) }));
  const base = `http://127.0.0.1:${port}`;
  assert.equal((await fetch(`${base}/api/status`)).status, 401);
  assert.equal((await fetch(`${base}/api/status`, { headers: { 'X-UHF-Monitor-Token': secret + '0' } })).status, 401);
  let response = await fetch(`${base}/api/status`, { headers: { 'X-UHF-Monitor-Token': secret } });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).recording_folders, 3);
  response = await fetch(`${base}/health`);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { status: 'online' });
  status = 'offline';
  assert.equal((await fetch(`${base}/health`)).status, 503);
  assert.equal((await fetch(`${base}/api/status`, { method: 'POST' })).status, 405);
  assert.equal((await fetch(`${base}/recordings/index.ts`)).status, 404);
  assert.equal(authorized('', ''), false);
});

test('HTTP liveness detects protected server response and rejects server errors', async t => {
  let status = 401;
  const port = await start(t, http.createServer((req, res) => { res.writeHead(status); res.end(); }));
  assert.equal(await probe(port), true);
  status = 200;
  assert.equal(await probe(port), true);
  status = 500;
  assert.equal(await probe(port), false);
});

test('builds upstream environment with options and persistent paths', () => {
  const environment = uhfEnvironment(validateOptions({ ...valid, commercial_detection: true, single_file_recordings: true }), '/media/uhf', '/data/uhf/db.json');
  assert.equal(environment.API_PORT, '8000');
  assert.equal(environment.DB_PATH, '/data/uhf/db.json');
  assert.equal(environment.RECORDINGS_DIR, '/media/uhf');
  assert.equal(environment.SERVER_PASSWORD, valid.server_password);
  assert.equal(environment.ENABLE_COMMERCIAL_DETECTION, 'true');
  assert.equal(environment.SINGLE_FILE_RECORDINGS, 'true');
});
