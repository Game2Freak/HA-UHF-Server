import { promises as fs } from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import os from 'node:os';
import { timingSafeEqual } from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createPlexExporter, assertSeparate } from './plex-export.mjs';
import { createIngress } from './ingress.mjs';
import { createRecordingManagement } from './recording-management.mjs';
import { createMetadataResolver, buildEpgUrl } from './metadata.mjs';
import { createActivity, diagnosticReport } from './activity.mjs';

export const ADDON_VERSION = '0.1.30';
export const UHF_VERSION = '2.3.0'; // pinned Docker image, not a live version query
const GIB = 1024 ** 3;
const VIDEO_FILES = /\.(?:ts|m4s|mp4|mkv|webm|mov|aac|m4a|mpg|mpeg)$/i;
const MIB = 1024 ** 2;
const round = (number, places = 2) => Number(number.toFixed(places));
const iso = (ms) => new Date(ms).toISOString();
const log = (message) => console.log(`[uhf-ha] ${message}`);

export function validateOptions(raw) {
  const options = {
    server_password: '', allow_unprotected_server: false, monitor_token: '', ingress_auto_login: false, ingress_auto_login_users: [], ingress_auto_login_user_id: '',
    recordings_directory: '/media/uhf', commercial_detection: false,
    single_file_recordings: false, plex_export: false, plex_export_directory: '/media/uhf-plex', plex_export_min_free_gib: 2,
    plex_export_format: 'mkv', plex_export_mkv_engine: 'auto', plex_export_mp4_mkv_recovery: false, plex_export_ts_fallback: true, plex_export_diagnostics: false, plex_export_recovery_policy: 'strict', plex_export_manual_token: '', plex_export_existing: true, plex_metadata_enabled: false, plex_metadata_epg_server: '', plex_metadata_epg_username: '', plex_metadata_epg_password: '', plex_metadata_epg_url: '', plex_metadata_tvmaze: true, log_level: 'INFO', scan_interval: 300,
    ...raw,
  };
  for (const key of ['server_password', 'monitor_token', 'ingress_auto_login_user_id', 'recordings_directory', 'plex_export_directory', 'plex_export_format', 'plex_export_mkv_engine', 'plex_export_recovery_policy', 'plex_export_manual_token', 'plex_metadata_epg_server', 'plex_metadata_epg_username', 'plex_metadata_epg_password', 'plex_metadata_epg_url', 'log_level']) {
    if (typeof options[key] !== 'string') throw new Error(`Invalid ${key}`);
  }
  for (const key of ['allow_unprotected_server', 'ingress_auto_login', 'commercial_detection', 'single_file_recordings', 'plex_export', 'plex_export_existing', 'plex_export_ts_fallback', 'plex_export_diagnostics', 'plex_export_mp4_mkv_recovery', 'plex_metadata_enabled', 'plex_metadata_tvmaze']) {
    if (typeof options[key] !== 'boolean') throw new Error(`Invalid ${key}`);
  }
  if (!options.server_password && !options.allow_unprotected_server) {
    throw new Error('Set server_password in the add-on Configuration before starting.');
  }
  if (options.server_password.includes('\0')) throw new Error('Invalid server password');
  // ASCII printable token for reliable HTTP headers. Empty deliberately disables metrics.
  if (options.monitor_token && !/^[A-Za-z0-9._~-]{16,128}$/.test(options.monitor_token)) {
    throw new Error('monitor_token must be 16–128 ASCII letters, numbers, dots, underscores, tildes or hyphens.');
  }
  const dir = path.resolve(options.recordings_directory);
  if (!path.isAbsolute(options.recordings_directory) || !dir.startsWith('/media/') || dir === '/media') {
    throw new Error('recordings_directory must be a folder below /media.');
  }
  options.recordings_directory = dir;
  const target = path.resolve(options.plex_export_directory);
  if (!path.isAbsolute(options.plex_export_directory) || !target.startsWith('/media/')) throw new Error('plex_export_directory must be below /media');
  options.plex_export_directory = target;
  if (!Number.isInteger(options.plex_export_min_free_gib) || options.plex_export_min_free_gib < 0 || options.plex_export_min_free_gib > 1000) throw new Error('plex_export_min_free_gib must be 0–1000 GiB');
  if (!['strict','review','best_effort'].includes(options.plex_export_recovery_policy)) throw new Error('Invalid Plex recovery policy');
  if (!['auto','ffmpeg','mkvtoolnix'].includes(options.plex_export_mkv_engine)) throw new Error('Invalid MKV engine');
  if (!['mkv', 'mp4', 'ts'].includes(options.plex_export_format)) throw new Error('Invalid plex_export_format');
  if (options.plex_export_manual_token && (!/^[A-Za-z0-9._~-]{32,128}$/.test(options.plex_export_manual_token) || options.plex_export_manual_token === options.monitor_token || options.plex_export_manual_token === options.server_password)) throw new Error('Set a distinct 32–128 character Plex manual token.');
  if (options.plex_export || options.plex_export_manual_token) {
    assertSeparate(dir, target);
    if (options.plex_export_recovery_policy !== 'strict') assertSeparate(dir,target+'-review');
  }
  if (!['DEBUG', 'INFO', 'WARNING', 'ERROR', 'CRITICAL'].includes(options.log_level)) throw new Error('Invalid log_level');
  if (!Number.isInteger(options.scan_interval) || options.scan_interval < 60 || options.scan_interval > 3600) throw new Error('scan_interval must be 60–3600 seconds');
  return options;
}

// The new named list takes precedence over the legacy single-user setting.
export function resolveIngressUsers(options) {
  if (!Array.isArray(options.ingress_auto_login_users) || options.ingress_auto_login_users.length > 32) return [];
  const entries = options.ingress_auto_login_users;
  if (entries.some(e => !e || typeof e.name !== 'string' || typeof e.user_id !== 'string' || !/^[a-f0-9]{32}$/i.test(e.user_id.trim()))) return [];
  const legacy = options.ingress_auto_login_user_id;
  if (!entries.length && typeof legacy === 'string' && /^[a-f0-9]{32}$/i.test(legacy.trim())) return [legacy.trim().toLowerCase()];
  return [...new Set(entries.map(e => e.user_id.trim().toLowerCase()))];
}

export async function prepareDirectory(dir, mediaRoot = '/media') {
  const root = await fs.realpath(mediaRoot);
  const parent = await fs.realpath(path.dirname(dir)); // never construct a missing network mount path
  if (parent !== root && !parent.startsWith(root + path.sep)) throw new Error('Recording parent is outside /media');
  await fs.mkdir(dir, { recursive: false }).catch((e) => { if (e.code !== 'EEXIST') throw e; });
  if ((await fs.lstat(dir)).isSymbolicLink()) throw new Error('Recording directory cannot be a symlink');
  const real = await fs.realpath(dir);
  if (!real.startsWith(root + path.sep) || !(await fs.stat(real)).isDirectory()) throw new Error('Invalid recording directory');
  await fs.access(real, 2); // writable
  return real;
}

// Only names obtained from the filesystem, never DB/session contents or playlist URLs.
export function safeName(value) {
  return value.replace(/[^\p{L}\p{N} ._()-]/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, 100) || 'Unnamed recording';
}

export async function getDisk(dir) {
  const disk = await fs.statfs(dir, { bigint: true });
  const total = Number(disk.blocks * disk.bsize);
  const available = Number(disk.bavail * disk.bsize);
  const used = Number((disk.blocks - disk.bfree) * disk.bsize);
  // df-style percentage: excludes reserved space inaccessible to normal users.
  return {
    disk_total_gib: round(total / GIB), disk_free_gib: round(available / GIB),
    disk_used_gib: round(used / GIB), disk_used_percent: used + available > 0 ? round(100 * used / (used + available), 1) : null,
  };
}

// Read only the current container's cgroup, not the whole Pi. No Docker socket or
// extra permissions. A private cgroup namespace reports "/" as its membership.
// If the counters are inaccessible, publish null (never substitute host totals).
export function cgroupLocations(membership, root = '/sys/fs/cgroup') {
  const location = (mount, group) => {
    if (!group.startsWith('/') || group.split('/').includes('..')) return null;
    return path.join(root, mount, group);
  };
  const groups = membership.trim().split('\n').map(line => line.match(/^\d+:([^:]*):(\/.*)$/)).filter(Boolean);
  const v2 = groups.find(g => g[1] === '');
  if (v2) {
    const dir = location('', v2[2]);
    if (dir) return { cpu: [{ file: path.join(dir, 'cpu.stat'), unit: 'usec' }],
      memory: [path.join(dir, 'memory.current')] };
  }
  const controller = name => groups.find(g => g[1].split(',').includes(name));
  const cpu = controller('cpuacct'), memory = controller('memory');
  const cpuDirs = cpu ? ['cpu,cpuacct', 'cpuacct,cpu', 'cpuacct'].map(m => location(m, cpu[2])).filter(Boolean) : [];
  const memoryDir = memory && location('memory', memory[2]);
  return { cpu: cpuDirs.map(dir => ({ file: path.join(dir, 'cpuacct.usage'), unit: 'nsec' })),
    memory: memoryDir ? [path.join(memoryDir, 'memory.usage_in_bytes')] : [] };
}

function unsigned(value) {
  if (!/^\d+$/.test(value.trim())) throw new Error('Invalid cgroup counter');
  const n = Number(value.trim());
  if (!Number.isSafeInteger(n)) throw new Error('Cgroup counter out of range');
  return n;
}

export function cpuUsageUsec(value, unit) {
  if (unit === 'nsec') {
    if (!/^\d+$/.test(value.trim())) throw new Error('Invalid cgroup counter');
    return unsigned(String(BigInt(value.trim()) / 1000n));
  }
  const line = value.match(/^usage_usec[ \t]+(\d+)[ \t]*$/m);
  if (!line) throw new Error('Missing cgroup CPU usage');
  return unsigned(line[1]);
}

export function cpuPercent(previous, current) {
  if (!previous || !current || current.time <= previous.time || current.usage < previous.usage) return null;
  // 100% = one fully occupied logical core; 400% = all four Pi 4 cores.
  return round((current.usage - previous.usage) / (current.time - previous.time) * 100, 1);
}

async function firstCounter(candidates, read, parse) {
  for (const candidate of candidates) {
    try { return parse(await read(candidate.file ?? candidate), candidate); }
    catch { /* alternate cgroup mount, or metric genuinely unavailable */ }
  }
  return null;
}

export function createResourceSampler({ read = file => fs.readFile(file, 'utf8'),
  monotonicUsec = () => Number(process.hrtime.bigint() / 1000n),
  cgroupRoot = '/sys/fs/cgroup' } = {}) {
  let previous = null, locations;
  return async () => {
    if (!locations) {
      try { locations = cgroupLocations(await read('/proc/self/cgroup'), cgroupRoot); }
      catch { return { cpu_percent: null, memory_mib: null }; }
    }
    const [usage, memory] = await Promise.all([
      firstCounter(locations.cpu, read, (data, c) => cpuUsageUsec(data, c.unit)),
      firstCounter(locations.memory, read, unsigned),
    ]);
    const current = usage === null ? null : { usage, time: monotonicUsec() };
    const percent = cpuPercent(previous, current);
    previous = current;
    return { cpu_percent: percent, memory_mib: memory === null ? null : round(memory / MIB, 1) };
  };
}

// UHF documents a separate directory and index.m3u8 per recording. A folder with
// an index or media file is observable, but is NOT necessarily a finished recording.
// Do not parse the proprietary DB or traverse symlinks; never serve raw recordings here.
export async function inventory(root, { maxEntries = 250000, maxMs = 25000 } = {}) {
  let visited = 0;
  const deadline = Date.now() + maxMs;
  const checkBudget = () => {
    if (++visited > maxEntries || Date.now() > deadline) throw new Error('Recording scan exceeded its safety budget');
  };
  const entries = [];
  let bytes = 0;
  for await (const dir of await fs.opendir(root)) {
    checkBudget();
    if (!dir.isDirectory() || dir.name.startsWith('.')) continue;
    const folder = path.join(root, dir.name);
    // Guard against moves/deletions during a scan and do not traverse symlinks.
    let size = 0, modified = 0, hasRecording = false, playlist = false, isSingleFile = false;
    try {
      for await (const entry of await fs.opendir(folder)) {
        checkBudget();
        if (!entry.isFile()) continue;
        let st;
        try { st = await fs.lstat(path.join(folder, entry.name)); }
        catch (e) { if (e.code === 'ENOENT') continue; throw e; }
        if (!st.isFile()) continue;
        size += st.size;
        const isPlaylist = entry.name === 'index.m3u8';
        const media = VIDEO_FILES.test(entry.name);
        if (isPlaylist || media) {
          hasRecording = true;
          modified = Math.max(modified, st.mtimeMs);
        }
        if (isPlaylist) playlist = true;
        if (entry.name === 'index.ts') isSingleFile = true;
      }
    } catch (e) { if (e.code === 'ENOENT') continue; throw e; }
    if (!hasRecording) continue;
    bytes += size;
    entries.push({ name: safeName(dir.name), bytes: size, modified: iso(modified), format: isSingleFile ? 'TS' : playlist ? 'HLS' : 'Media' });
  }
  entries.sort((a, b) => b.modified.localeCompare(a.modified) || a.name.localeCompare(b.name));
  return { recording_folders: entries.length, recording_storage_gib: round(bytes / GIB),
    recent_recordings: entries.slice(0, 10).map(({ bytes, ...entry }) => ({ ...entry, size_mib: round(bytes / MIB, 1) })),
    last_recording_modified: entries[0]?.modified ?? null,
    last_scan: iso(Date.now()) };
}

export function authorized(token, header) {
  if (!token || typeof header !== 'string') return false;
  const expected = Buffer.from(token), provided = Buffer.from(header);
  return expected.length === provided.length && timingSafeEqual(expected, provided);
}

export function createMonitor({ token, getSnapshot, exportToken = '', requestExport, onStatusRequest = () => {} }) {
  const server = http.createServer((req, res) => {
    const send = (status, body) => {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
      res.end(JSON.stringify(body));
    };
    if (req.url === '/api/plex/export') {
      if (req.method !== 'POST') return send(405, { error: 'Method not allowed' });
      if (!authorized(exportToken, req.headers['x-uhf-export-token'])) return send(401, { error: 'Unauthorized' });
      if (!requestExport) return send(503, { status: 'unavailable' });
      const result = requestExport();
      return send(result === 'accepted' ? 202 : result === 'busy' ? 409 : 503, { status: result });
    }
    if (req.method !== 'GET') return send(405, { error: 'Method not allowed' });
    if (req.url === '/health') {
      const online = getSnapshot().status === 'online';
      return send(online ? 200 : 503, { status: online ? 'online' : 'unavailable' });
    }
    if (req.url === '/api/status') {
      const allowed = authorized(token, req.headers['x-uhf-monitor-token']);
      onStatusRequest(allowed);
      if (!allowed) return send(401, { error: 'Unauthorized' });
      return send(200, getSnapshot());
    }
    send(404, { error: 'Not found' });
  });
  server.requestTimeout = 5000;
  server.headersTimeout = 5000;
  server.keepAliveTimeout = 2000;
  server.maxHeadersCount = 32;
  server.maxConnections = 12;
  return server;
}

export function probe(port = 8000) {
  return new Promise(resolve => {
    const req = http.get({ hostname: '127.0.0.1', port, path: '/', timeout: 3000, agent: false }, res => {
      const code = res.statusCode;
      res.destroy(); // only HTTP response headers matter; never fetch a recording
      resolve((code >= 200 && code < 400) || code === 401 || code === 403);
    });
    req.on('timeout', () => { req.destroy(); resolve(false); });
    req.on('error', () => resolve(false));
  });
}

export function uhfEnvironment(options, directory, dbPath) {
  return { ...process.env, API_HOST: '0.0.0.0', API_PORT: '8000', RECORDINGS_DIR: directory,
    DB_PATH: dbPath, SERVER_PASSWORD: options.server_password,
    ENABLE_COMMERCIAL_DETECTION: String(options.commercial_detection),
    SINGLE_FILE_RECORDINGS: String(options.single_file_recordings), LOG_LEVEL: options.log_level };
}

async function main() {
  const options = validateOptions(JSON.parse(await fs.readFile('/data/options.json', 'utf8')));
  const directory = await prepareDirectory(options.recordings_directory);
  await fs.mkdir('/data/uhf', { recursive: true, mode: 0o700 });
  const dbPath = '/data/uhf/db.json';
  const activity = await createActivity({file:'/data/uhf/activity-history.json', password:options.server_password, log});
  const monitoring = {enabled:Boolean(options.monitor_token),last_authorized_request:null,last_rejected_request:null};
  let exporter;
  let exportStatus = (options.plex_export || options.plex_export_manual_token) ? 'error' : 'disabled';
  if (options.plex_export || options.plex_export_manual_token) {
    try {
      const target = await prepareDirectory(options.plex_export_directory);
      assertSeparate(directory, target);
      const cutoff = '/data/uhf/plex-export-since';
      await fs.writeFile(cutoff, String(Date.now()), { flag: 'wx', mode: 0o600 }).catch(e => { if (e.code !== 'EEXIST') throw e; });
      const since = options.plex_export_existing ? 0 : Number(await fs.readFile(cutoff, 'utf8'));
      if (!Number.isFinite(since) || since < 0) throw new Error('Invalid export cutoff');
      const namingDirectory='/data/uhf/metadata-names';
      await fs.mkdir(namingDirectory,{recursive:true,mode:0o700});
      let epgUrl='';
      if(options.plex_metadata_enabled){
        try{epgUrl=buildEpgUrl(options);}
        catch{log('Invalid or incomplete XMLTV provider settings; using other metadata or existing filenames.');}
      }
      const metadataResolver=createMetadataResolver({source:directory,password:options.server_password,epgUrl,tvmaze:options.plex_metadata_tvmaze,episodeNaming:options.plex_metadata_enabled,includeStartTime:true,log});
      exporter = createPlexExporter({ source: directory, target, minFreeGiB: options.plex_export_min_free_gib, format: options.plex_export_format, since, automatic: options.plex_export, manual: Boolean(options.plex_export_manual_token), recoveryPolicy: options.plex_export_recovery_policy, nativePassword: options.server_password, tsFallback: options.plex_export_ts_fallback, diagnostics: options.plex_export_diagnostics, mkvmergePath: '/usr/local/bin/uhf-ha-mkvmerge', mkvEngine: options.plex_export_mkv_engine, mp4MkvRecovery: options.plex_export_mp4_mkv_recovery, suppressionPath: '/data/uhf/plex-export-suppressed.json', namingDirectory, metadataResolver, log, onActivity: activity.conversion });
      log('Plex export enabled: ' + target);
    } catch (e) { log('Plex export unavailable: ' + e.message); }
  }
  let stopping = false, healthy = false, checked = false, scanning = false, childAlive = false;
  let diskData = {}, diskOk = false, files = {}, scanOk = false;
  let diskStatus = 'pending', scanStatus = 'pending', sampling = false;
  let resources = { cpu_percent: null, memory_mib: null };
  const sampleResources = createResourceSampler();
  let startedAt = null;
  const snapshot = () => ({ schema_version: 1, addon_version: ADDON_VERSION, uhf_version: UHF_VERSION,
    status: stopping ? 'stopping' : healthy && childAlive ? 'online' : checked ? 'offline' : 'starting',
    disk_ok: diskOk, scan_ok: scanOk, disk_status: diskStatus, scan_status: scanStatus,
    uptime_seconds: childAlive && startedAt !== null ? Math.floor(Number(process.hrtime.bigint() - startedAt) / 1e9) : null,
    ...resources, recordings_directory: options.recordings_directory,
    commercial_detection: options.commercial_detection, single_file_recordings: options.single_file_recordings,
    ...diskData, ...files, ...activity.snapshot(healthy && childAlive && !stopping), monitor_last_authorized_request:monitoring.last_authorized_request, monitor_last_rejected_request:monitoring.last_rejected_request, ...(exporter?.snapshot() ?? { plex_export_enabled: options.plex_export, plex_export_manual_available: false, plex_export_status: exportStatus }) });
  const server = createMonitor({ token: options.monitor_token, getSnapshot: snapshot, exportToken: options.plex_export_manual_token, requestExport: exporter ? () => stopping || !healthy ? 'unavailable' : exporter.request() : undefined, onStatusRequest: allowed => { monitoring[allowed?'last_authorized_request':'last_rejected_request']=iso(Date.now()); } });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(8099, '0.0.0.0', resolve); });
  const allowedUsers = resolveIngressUsers(options);
  const autoLogin = options.ingress_auto_login && options.server_password && allowedUsers.length
    ? { userIds: allowedUsers, password: options.server_password } : null;
  if (options.ingress_auto_login && !autoLogin) log('Ingress auto-login unavailable: configure valid Home Assistant account IDs and keep the UHF password set. Manual sign-in remains available.');
  if (autoLogin) log('Ingress auto-login enabled for ' + allowedUsers.length + ' configured account(s).');
  const ingress = createIngress({ autoLogin, log, recordingManagement: exporter && createRecordingManagement({exporter}), diagnostics: () => diagnosticReport(snapshot(),monitoring) });
  await new Promise((resolve, reject) => { ingress.once('error', reject); ingress.listen(8100, '0.0.0.0', resolve); });
  log('Home Assistant Ingress listening on private port 8100.');
  log(`UHF ${UHF_VERSION}; recordings: ${options.recordings_directory}; monitoring: ${os.hostname()}:8099`);
  if (!options.server_password) log('WARNING: UHF password protection is explicitly disabled. LAN access is unprotected.');
  if (!options.monitor_token) log('Read-only metrics disabled. Set monitor_token to enable Home Assistant sensors.');
  const child = spawn('uhf-server', ['--host', '0.0.0.0', '--port', '8000', '--recordings-dir', directory, '--db-path', dbPath], {
    env: uhfEnvironment(options, directory, dbPath), stdio: ['ignore', 'inherit', 'inherit'], detached: true,
  });
  childAlive = true;
  startedAt = process.hrtime.bigint();
  const check = async () => {
    const wasHealthy = healthy;
    const ready = await probe();
    if (stopping) return;
    healthy = ready;
    checked = true;
    if (healthy && !wasHealthy) {
      if (options.plex_export) void exporter?.scan();
      void activity.refresh();
    }
  };
  const refreshDisk = async () => {
    try { diskData = await getDisk(directory); diskOk = true; diskStatus = 'ok'; }
    catch { diskOk = false; diskData = {}; diskStatus = 'error'; log('Storage statistics unavailable. Check the storage mount.'); }
  };
  const refreshFiles = async () => {
    if (scanning || stopping || !options.monitor_token) return;
    scanning = true;
    try { files = await inventory(directory); scanOk = true; scanStatus = 'ok'; }
    catch (e) { files = {}; scanOk = false; scanStatus = 'error'; log('Recording inventory unavailable. Check the storage or increase the scan interval for large libraries.'); }
    finally { scanning = false; }
  };
  const refreshResources = async () => {
    if (sampling || stopping || !options.monitor_token) return;
    sampling = true;
    try { resources = await sampleResources(); }
    catch { resources = { cpu_percent: null, memory_mib: null }; }
    finally { sampling = false; }
  };
  const timers = [setInterval(check, 10000), setInterval(refreshDisk, 30000),
    setInterval(refreshFiles, options.scan_interval * 1000), setInterval(refreshResources, 15000), setInterval(() => { if (healthy && !stopping) void activity.refresh(); }, 60000), setInterval(() => { if (options.plex_export) { if (healthy) void exporter?.scan(); } else void exporter?.refreshLibrary(); }, options.scan_interval * 1000)];
  void check(); void refreshDisk(); void refreshFiles(); void refreshResources(); if (!options.plex_export) void exporter?.refreshLibrary();
  let stopTimer;
  function cleanup() { void activity.stop(); exporter?.stop(); timers.forEach(clearInterval); if (stopTimer) clearTimeout(stopTimer); server.close(); ingress.close(); }
  function stop() {
    if (stopping) return;
    stopping = true; healthy = false;
    log('Stopping UHF Server gracefully.');
    exporter?.stop();
    child.kill('SIGTERM');
    stopTimer = setTimeout(() => {
      if (child.pid) { try { process.kill(-child.pid, 'SIGKILL'); } catch {} }
      process.exit(1);
    }, 45000);
  }
  process.on('SIGTERM', stop); process.on('SIGINT', stop);
  child.once('error', () => { childAlive = false; cleanup(); log('Unable to launch the upstream UHF binary.'); process.exit(1); });
  child.once('exit', async (code, signal) => {
    childAlive = false; cleanup();
    log(`UHF exited (${code ?? signal}).`);
    // End any surviving children in the upstream process group before the container exits.
    if (child.pid) { try { process.kill(-child.pid, 'SIGTERM'); } catch {} }
    await Promise.race([activity.flush(),new Promise(resolve=>setTimeout(resolve,2000))]);
    process.exit(stopping ? 0 : (code || 1));
  });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  main().catch(e => { log(`Startup failed: ${e.message}`); process.exit(1); });
}

