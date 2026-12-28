import { promises as fs } from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';

const hash = value => createHash('sha256').update(value).digest('hex');
const inside = (a, b) => a === b || a.startsWith(b + path.sep);
export function assertSeparate(source, target) {
  if (inside(source, target) || inside(target, source)) throw new Error('Export and recording paths must be separate');
}
async function regular(file) {
  const stat = await fs.lstat(file);
  if (!stat.isFile() || stat.size === 0) throw new Error('Missing or invalid media');
  return stat;
}
export async function completedPlaylist(folder) {
  if (!(await fs.lstat(folder)).isDirectory()) throw new Error('Invalid recording folder');
  const playlist = path.join(folder, 'index.m3u8');
  let st;
  try { st = await regular(playlist); } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
  if (st.size > 8 * 1024 * 1024) throw new Error('Playlist too large');
  const raw = await fs.readFile(playlist, 'utf8');
  const lines = raw.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  if (lines[0] !== '#EXTM3U' || lines.at(-1) !== '#EXT-X-ENDLIST') return null;
  const names = new Set();
  const local = name => {
    if (!/^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,254}$/.test(name) || name === 'index.m3u8') throw new Error('Unsupported media reference');
    names.add(name);
  };
  let segments = 0;
  for (const line of lines) {
    if (!line.startsWith('#')) { local(line); segments++; continue; }
    if (line.startsWith('#EXT-X-KEY:')) {
      if (line !== '#EXT-X-KEY:METHOD=NONE') throw new Error('Encrypted recording unsupported');
    } else if (line.startsWith('#EXT-X-MAP:')) {
      const match = line.match(/^#EXT-X-MAP:URI="([^"]+)"(?:,BYTERANGE="\d+(?:@\d+)?")?$/);
      if (!match) throw new Error('Unsupported initialization segment');
      local(match[1]);
    } else if (/URI\s*=|#EXT-X-(?:STREAM-INF|MEDIA:|I-FRAME-STREAM-INF|SESSION-KEY|DEFINE|PART:|PRELOAD-HINT)/i.test(line)) {
      throw new Error('Unsupported playlist reference');
    }
  }
  if (!segments || names.size > 100000) throw new Error('Invalid segment count');
  let bytes = 0;
  const fingerprint = createHash('sha256').update(raw);
  for (const name of names) {
    const s = await regular(path.join(folder, name));
    bytes += s.size;
    fingerprint.update(JSON.stringify([name, s.size, s.mtimeMs, s.ino]));
  }
  return { playlist, bytes, modified: st.mtimeMs, fingerprint: fingerprint.digest('hex') };
}
export function exportName(name, format) {
  const clean = name.replace(/_/g, ' ').replace(/[^\p{L}\p{N} .()-]/gu, ' ').replace(/\s+/g, ' ').trim().replace(/^\.+|\.+$/g, '').slice(0, 48) || 'Recording';
  return clean + ' [' + hash(name).slice(0, 10) + '].' + format;
}
// List only finalized files following the export naming convention. This is
// an inventory of files still present, not a permanent conversion history.
export async function listExports(target) {
  if (await fs.realpath(target) !== target) throw new Error('Export path changed');
  const recent = [];
  let count = 0, visited = 0;
  for await (const entry of await fs.opendir(target)) {
    if (++visited > 20000) throw new Error('Export inventory limit exceeded');
    if (!entry.isFile() || !/^[\p{L}\p{N} .()-]+ \[[a-f0-9]{10}\]\.(mkv|mp4)$/u.test(entry.name)) continue;
    let stat;
    try { stat = await fs.lstat(path.join(target, entry.name)); }
    catch (error) { if (error.code === 'ENOENT') continue; throw error; }
    if (!stat.isFile() || !stat.size) continue;
    count++;
    recent.push({ name: entry.name, modified: stat.mtime.toISOString(), size_mib: Math.round(stat.size / 1048576 * 10) / 10 });
  }
  recent.sort((a, b) => b.modified.localeCompare(a.modified) || a.name.localeCompare(b.name));
  return { plex_export_file_count: count, plex_export_recent_files: recent.slice(0, 15), plex_export_inventory_status: 'ok' };
}
export function createPlexExporter({ source, target, format = 'mkv', since = 0, automatic = true, manual = false, log = () => {} }) {
  assertSeparate(source, target);
  let active = false, stopped = false, inventoryActive = false, child;
  const state = { plex_export_enabled: automatic, plex_export_manual_available: manual, plex_export_status: 'idle', plex_export_completed: 0, plex_export_pending: 0, plex_export_failed: 0, plex_export_last_file: null, plex_export_file_count: null, plex_export_recent_files: null, plex_export_inventory_status: 'pending' };
  const exists = async file => {
    try { await regular(file); return true; }
    catch (e) { if (e.code === 'ENOENT') return false; throw e; }
  };
  async function remux(input, output) {
    const args = ['-nostdin', '-v', 'error', '-xerror', '-n', '-protocol_whitelist', 'file',
      '-allowed_extensions', 'ALL', '-i', input, '-map', '0:v', '-map', '0:a?', '-c', 'copy',
      '-f', format === 'mkv' ? 'matroska' : 'mp4', output];
    await new Promise((resolve, reject) => {
      child = spawn('ffmpeg', args, { stdio: 'ignore' });
      child.once('error', reject);
      child.once('close', code => code === 0 ? resolve() : reject(new Error('FFmpeg remux failed')));
    }).finally(() => { child = undefined; });
  }
  async function refreshLibrary() {
    if (inventoryActive || stopped) return;
    inventoryActive = true;
    try { Object.assign(state, await listExports(target)); }
    catch { Object.assign(state, { plex_export_file_count: null, plex_export_recent_files: null, plex_export_inventory_status: 'error' }); }
    finally { inventoryActive = false; }
  }
  async function scan() {
    if (active || stopped) return;
    active = true;
    Object.assign(state, { plex_export_status: 'scanning', plex_export_completed: 0, plex_export_pending: 0, plex_export_failed: 0 });
    try {
      // Resolve again in case a storage mount has changed.
      if (await fs.realpath(source) !== source || await fs.realpath(target) !== target) throw new Error('Storage path changed');
      const jobs = [];
      let visited = 0;
      for await (const entry of await fs.opendir(source)) {
        if (stopped) return;
        if (++visited > 5000) throw new Error('Recording scan limit exceeded');
        if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
        const folder = path.join(source, entry.name);
        try {
          const name = exportName(entry.name, format), final = path.join(target, name);
          if (await exists(final)) { state.plex_export_completed++; continue; }
          const recording = await completedPlaylist(folder);
          if (!recording || recording.modified < since) continue;
          jobs.push({ folder, name, final, recording });
        } catch { state.plex_export_failed++; }
      }
      state.plex_export_pending = jobs.length;
      for (const job of jobs) {
        if (stopped) break;
        const temp = path.join(target, '.uhf-export-' + randomUUID() + '.partial');
        state.plex_export_status = 'converting';
        try {
          const disk = await fs.statfs(target, { bigint: true });
          if (Number(disk.bavail * disk.bsize) < job.recording.bytes * 1.1 + 128 * 1024 ** 2) throw new Error('Low export storage');
          await remux(job.recording.playlist, temp);
          if (stopped) break;
          await regular(temp);
          const after = await completedPlaylist(job.folder);
          if (!after || after.fingerprint !== job.recording.fingerprint) throw new Error('Recording changed during export');
          await fs.chmod(temp, 0o644);
          // Atomic no-overwrite publication on the same filesystem.
          await fs.link(temp, job.final);
          state.plex_export_completed++;
          state.plex_export_last_file = job.name;
          await refreshLibrary();
          log('Plex export completed: ' + job.name);
        } catch (e) {
          if (!stopped) { state.plex_export_failed++; log('Plex export deferred/failed: ' + job.name + ' (' + (e.code || e.message) + ')'); }
        } finally {
          await fs.unlink(temp).catch(() => {});
          state.plex_export_pending--;
        }
      }
      state.plex_export_status = state.plex_export_failed ? 'error' : 'idle';
    } catch { state.plex_export_status = 'error'; log('Plex export storage or scan unavailable.'); }
    finally { await refreshLibrary(); active = false; }
  }
  return { scan, refreshLibrary, request: () => {
    if (stopped) return 'unavailable';
    if (active) return 'busy';
    void scan();
    return 'accepted';
  }, snapshot: () => ({ ...state }), stop: () => { stopped = true; child?.kill('SIGTERM'); } };
}
