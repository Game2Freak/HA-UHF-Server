import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { resolveIngressUsers, validateOptions, prepareDirectory, getDisk, inventory, createMonitor, probe, safeName, uhfEnvironment, authorized, cgroupLocations, cpuUsageUsec, cpuPercent, createResourceSampler } from '../uhf_server/monitor.mjs';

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
  assert.equal(validateOptions(valid).plex_export_min_free_gib, 2);
  assert.equal(validateOptions({...valid,plex_export_min_free_gib:0}).plex_export_min_free_gib,0);
  for(const value of [-1,1001,1.5,'2']) assert.throws(()=>validateOptions({...valid,plex_export_min_free_gib:value}),/plex_export_min_free_gib/);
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
  assert.equal(result.last_recording_modified, result.recent_recordings[0].modified);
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
  assert.equal(result.last_recording_modified, null);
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

test('resolves only the process cgroup, with v2 and v1 paths', () => {
  assert.deepEqual(cgroupLocations('0::/docker/example'), {
    cpu: [{ file: '/sys/fs/cgroup/docker/example/cpu.stat', unit: 'usec' }],
    memory: ['/sys/fs/cgroup/docker/example/memory.current'],
  });
  assert.deepEqual(cgroupLocations('0::/'), {
    cpu: [{ file: '/sys/fs/cgroup/cpu.stat', unit: 'usec' }],
    memory: ['/sys/fs/cgroup/memory.current'],
  });
  const v1 = cgroupLocations('8:cpu,cpuacct:/docker/abc\n7:memory:/docker/abc');
  assert.ok(v1.cpu.some(c => c.file === '/sys/fs/cgroup/cpu,cpuacct/docker/abc/cpuacct.usage'));
  assert.deepEqual(v1.memory, ['/sys/fs/cgroup/memory/docker/abc/memory.usage_in_bytes']);
  assert.deepEqual(cgroupLocations('0::/../../outside'), { cpu: [], memory: [] });
});

test('CPU delta reflects one core, multiple cores, idle, counter reset', () => {
  const before = { usage: 500, time: 1000 };
  assert.equal(cpuPercent(before, { usage: 1500, time: 2000 }), 100);
  assert.equal(cpuPercent(before, { usage: 3000, time: 2000 }), 250);
  assert.equal(cpuPercent(before, { usage: 500, time: 2000 }), 0);
  assert.equal(cpuPercent(before, { usage: 100, time: 2000 }), null);
  assert.equal(cpuPercent(before, { usage: 800, time: 1000 }), null);
  assert.equal(cpuPercent(null, before), null);
  assert.equal(cpuUsageUsec('usage_usec 1234\nuser_usec 1000\n', 'usec'), 1234);
  assert.equal(cpuUsageUsec('1234000\n', 'nsec'), 1234);
  assert.equal(cpuUsageUsec('9007199254741000', 'nsec'), 9007199254741);
  assert.throws(() => cpuUsageUsec('bad', 'usec'));
  assert.throws(() => cpuUsageUsec('42x', 'nsec'));
});

test('samples live-style v2 counters with independent unavailable metrics and recovery', async () => {
  const counters = new Map([
    ['/proc/self/cgroup','0::/docker/test'],
    ['/cg/docker/test/cpu.stat','usage_usec 1000000\nuser_usec 500000'],
    ['/cg/docker/test/memory.current','262144000'],
  ]);
  let now = 1000000;
  const read = async file => { if (!counters.has(file)) throw new Error('ENOENT'); return counters.get(file); };
  const sample = createResourceSampler({ read, monotonicUsec: () => now, cgroupRoot: '/cg' });
  assert.deepEqual(await sample(), { cpu_percent: null, memory_mib: 250 });
  now += 15000000;
  counters.set('/cg/docker/test/cpu.stat', 'usage_usec 8500000');
  assert.deepEqual(await sample(), { cpu_percent: 50, memory_mib: 250 });
  now += 15000000;
  counters.delete('/cg/docker/test/memory.current');
  assert.deepEqual(await sample(), { cpu_percent: 0, memory_mib: null });
  counters.delete('/cg/docker/test/cpu.stat');
  assert.deepEqual(await sample(), { cpu_percent: null, memory_mib: null });
  now += 15000000;
  counters.set('/cg/docker/test/cpu.stat', 'usage_usec 10000000');
  counters.set('/cg/docker/test/memory.current', '0');
  assert.deepEqual(await sample(), { cpu_percent: null, memory_mib: 0 });
  now += 15000000;
  counters.set('/cg/docker/test/cpu.stat', 'usage_usec 40000000');
  assert.deepEqual(await sample(), { cpu_percent: 200, memory_mib: 0 });
});

test('v1 cpuacct fallback and unavailable counters do not expose host totals', async () => {
  const counters = new Map([
    ['/proc/self/cgroup','8:cpu,cpuacct:/container\n7:memory:/container'],
    ['/cg/cpuacct/container/cpuacct.usage','2000000000'],
    ['/cg/memory/container/memory.usage_in_bytes','104857600'],
    ['/cg/memory/memory.usage_in_bytes','999999999'],
  ]);
  let now = 1000000;
  const sample = createResourceSampler({ read: async file => { if (!counters.has(file)) throw new Error('ENOENT'); return counters.get(file); }, monotonicUsec: () => now, cgroupRoot: '/cg' });
  assert.deepEqual(await sample(), { cpu_percent: null, memory_mib: 100 });
  now += 1000000;
  counters.set('/cg/cpuacct/container/cpuacct.usage','3000000000');
  counters.delete('/cg/memory/container/memory.usage_in_bytes');
  assert.deepEqual(await sample(), { cpu_percent: 100, memory_mib: null });
  const unavailable = createResourceSampler({ read: async () => { throw new Error('EACCES'); } });
  assert.deepEqual(await unavailable(), { cpu_percent: null, memory_mib: null });
});


test('manual export endpoint uses only a separate token and POST', async t => {
  const monitorToken = 'monitor-token-123456';
  const exportToken = 'manual-export-token-123456789012345';
  let called = 0;
  const server = createMonitor({ token: monitorToken, exportToken, getSnapshot: () => ({ status: 'online' }), requestExport: () => ++called === 1 ? 'accepted' : 'busy' });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); return new Promise(r => server.close(r)); });
  const url = 'http://127.0.0.1:' + server.address().port;
  const request = (method, headers = {}) => fetch(url + '/api/plex/export', { method, headers });
  assert.equal((await request('GET', { 'X-UHF-Export-Token': exportToken })).status, 405);
  assert.equal((await request('POST')).status, 401);
  assert.equal((await request('POST', { 'X-UHF-Export-Token': monitorToken })).status, 401);
  assert.equal(called, 0);
  assert.equal((await request('POST', { 'X-UHF-Export-Token': exportToken })).status, 202);
  assert.equal((await request('POST', { 'X-UHF-Export-Token': exportToken })).status, 409);
  assert.equal((await fetch(url + '/api/status', { headers: { 'X-UHF-Export-Token': exportToken } })).status, 401);
});

test('auto-login named user list takes precedence, deduplicates and fails closed',()=>{
  const a='a'.repeat(32), b='b'.repeat(32);
  assert.deepEqual(resolveIngressUsers(validateOptions({...valid,ingress_auto_login_user_id:a})),[a]);
  assert.deepEqual(resolveIngressUsers(validateOptions({...valid,ingress_auto_login_user_id:a,ingress_auto_login_users:[{name:'Second account',user_id:b},{name:'Duplicate',user_id:b.toUpperCase()}]})),[b]);
  assert.deepEqual(resolveIngressUsers(validateOptions({...valid,ingress_auto_login_user_id:a,ingress_auto_login_users:[{name:'Invalid',user_id:'not-an-id'}]})),[]);
  assert.deepEqual(resolveIngressUsers(validateOptions(valid)),[]);
});

test('monitor request diagnostics observe only accepted and rejected status requests',async t=>{
  const outcomes=[];
  const port=await start(t,createMonitor({token:secret,getSnapshot:()=>({status:'online'}),onStatusRequest:value=>outcomes.push(value)}));
  const base='http://127.0.0.1:'+port;
  assert.equal((await fetch(base+'/health')).status,200);
  assert.equal((await fetch(base+'/api/status',{headers:{'X-UHF-Monitor-Token':'incorrect'}})).status,401);
  assert.equal((await fetch(base+'/api/status',{headers:{'X-UHF-Monitor-Token':secret}})).status,200);
  assert.deepEqual(outcomes,[false,true]);
});
