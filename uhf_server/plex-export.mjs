import { promises as fs, constants as fsConstants, createWriteStream } from 'node:fs';
import { Transform, Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';

const GIB = 1024 ** 3;
const gib = bytes => Math.round(bytes / GIB * 100) / 100;
const PARTIAL = /^\.uhf-export-[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\.partial$/i;

// The estimate covers temporary output(s) plus reserved space. Not a guarantee:
// concurrent recording writers or native download sizes can change free space.
export function requiredExportBytes(recordingBytes, format, minFreeGiB) {
  return Math.ceil(recordingBytes * (format === 'ts' ? 1.1 : 2.2)) +
    Math.max(128 * 1024 ** 2, minFreeGiB * GIB);
}
export async function exportDisk(target, statfs = fs.statfs.bind(fs)) {
  if (await fs.realpath(target) !== target) throw new Error('Storage path changed');
  const disk = await statfs(target, { bigint: true });
  const free = Number(disk.bavail * disk.bsize);
  const used = Number((disk.blocks - disk.bfree) * disk.bsize);
  if (!Number.isFinite(free) || !Number.isFinite(used) || free < 0 || used < 0) throw new Error('Storage statistics unavailable');
  return { free, freeGiB: gib(free), usedPercent: free + used > 0 ? Math.round(1000 * used / (free + used)) / 10 : null };
}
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
  let segments = 0, duration = 0, durations = 0;
  let nativeRangeEnd = 0, nativeRangeCount = 0, nativeRangeValid = true, pendingRange = null, hasMap = false;
  for (const line of lines) {
    if (!line.startsWith('#')) {
      local(line); segments++;
      if (pendingRange) {
        const offset = pendingRange.offset ?? nativeRangeEnd;
        if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(pendingRange.length) || !Number.isSafeInteger(offset + pendingRange.length) || pendingRange.length <= 0 || offset !== nativeRangeEnd) nativeRangeValid = false;
        nativeRangeEnd = offset + pendingRange.length;
        nativeRangeCount++;
        pendingRange = null;
      }
      continue;
    }
    if (line.startsWith('#EXT-X-BYTERANGE:')) {
      const match = /^#EXT-X-BYTERANGE:(\d+)(?:@(\d+))?$/.exec(line);
      if (pendingRange || !match) nativeRangeValid = false;
      if (match) pendingRange = { length: Number(match[1]), offset: match[2] === undefined ? null : Number(match[2]) };
      continue;
    }
    if (line.startsWith('#EXTINF:')) {
      const seconds = Number(line.slice(8).split(',')[0]);
      if (Number.isFinite(seconds) && seconds > 0) { duration += seconds; durations++; }
    } else if (line.startsWith('#EXT-X-KEY:')) {
      if (line !== '#EXT-X-KEY:METHOD=NONE') throw new Error('Encrypted recording unsupported');
    } else if (line.startsWith('#EXT-X-MAP:')) {
      hasMap = true;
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
  const nativeTs = names.size === 1 && names.has('index.ts') && !hasMap && !pendingRange && nativeRangeValid &&
    ((segments === 1 && nativeRangeCount === 0) || (nativeRangeCount === segments && nativeRangeEnd === bytes))
    ? path.join(folder,'index.ts') : null;
  return { playlist, bytes, nativeTs, duration: durations === segments && Number.isFinite(duration) ? duration : null, modified: st.mtimeMs, fingerprint: fingerprint.digest('hex') };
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
  let count = 0, visited = 0, bytes = 0, partialCount = 0, partialBytes = 0;
  for await (const entry of await fs.opendir(target)) {
    if (++visited > 20000) throw new Error('Export inventory limit exceeded');
    const partial = PARTIAL.test(entry.name);
    if (!entry.isFile() || (!partial && !/^[\p{L}\p{N} .()-]+ \[[a-f0-9]{10}\]\.(mkv|mp4|ts)$/u.test(entry.name))) continue;
    let stat;
    try { stat = await fs.lstat(path.join(target, entry.name)); }
    catch (error) { if (error.code === 'ENOENT') continue; throw error; }
    if (!stat.isFile()) continue;
    if (partial) { partialCount++; partialBytes += stat.size; continue; }
    if (!stat.size) continue;
    count++; bytes += stat.size;
    recent.push({ name: entry.name, modified: stat.mtime.toISOString(), size_mib: Math.round(stat.size / 1048576 * 10) / 10 });
  }
  recent.sort((a, b) => b.modified.localeCompare(a.modified) || a.name.localeCompare(b.name));
  return { plex_export_file_count: count, plex_export_recent_files: recent.slice(0, 15), plex_export_inventory_status: 'ok',
    plex_export_finalized_gib: gib(bytes), plex_export_temporary_count: partialCount, plex_export_temporary_gib: gib(partialBytes) };
}
// FFmpeg emits output timestamps in microseconds on its progress pipe.
// Reserve 100% for a file which has actually been published.
export function progressPercent(microseconds, duration) {
  if (!Number.isFinite(microseconds) || !Number.isFinite(duration) || duration <= 0) return null;
  return Math.max(0, Math.min(99, Math.floor(microseconds / 1e6 / duration * 100)));
}
// Only fixed diagnostic categories are exposed, never arbitrary stderr,
// which can contain source paths, stream metadata or private URLs.
export function classifyFFmpegError(message) {
  if (/no space left|disk quota exceeded/i.test(message)) return 'Export storage full';
  if (/permission denied|read-only file system/i.test(message)) return 'Storage permission denied';
  if (/unknown timestamp|timestamps? (?:are |is )?unset|pts has no value/i.test(message)) return 'Invalid or missing media timestamps: missing packet timestamps';
  if (/non.monoton|invalid dts/i.test(message)) return 'Invalid or missing media timestamps: non-monotonic or invalid DTS';
  if (/invalid pts/i.test(message)) return 'Invalid or missing media timestamps: invalid PTS';
  if (/codec.*not supported|could not find tag|not compatible with|unsupported codec|not supported in container/i.test(message)) return 'Codec incompatible with export format';
  if (/matches no streams|does not contain any stream|could not find codec parameters/i.test(message)) return 'No usable video stream found';
  if (/invalid data|packet corrupt|corrupt|error parsing|error reading|input\/output error/i.test(message)) return 'Unreadable or damaged recording data';
  if (/no such file|failed to open segment|unable to open/i.test(message)) return 'Recording segment unavailable';
  if (/error (?:writing|muxing)|could not write header|error writing trailer/i.test(message)) return 'FFmpeg could not write the output container';
  if (/invalid argument/i.test(message)) return 'FFmpeg rejected a media or container parameter';
  return null;
}
// Recovery permits only FFmpeg's explicitly reported timestamp adjustments.
// Reject all other stderr messages, including warnings, instead of silently
// accepting corrupt packets, lost streams, or output errors.
function warningMessage(line) {
  return line.trim().replace(/^\[[^\]\r\n]+ @ 0x[0-9a-f]+\]\s*/i, '');
}
export function isTimestampCorrection(line) {
  // Never allow an error-level message, even if its text resembles a warning.
  const raw = warningMessage(line);
  if (/^\[(?:error|fatal|panic)\]/i.test(raw)) return false;
  const message = raw.replace(/^\[warning\]\s*/i, '');
  return /^DTS -?\d+ < -?\d+ out of order$/i.test(message)
    || /^Non-monoton(?:ic|ous) DTS(?: in output stream \d+:\d+)?; previous: -?\d+, current: -?\d+; changing to -?\d+\. This may result in incorrect timestamps in the output file\.$/i.test(message)
    || /^timestamp discontinuity \(stream id=\d+\): -?\d+, new offset=\s*-?\d+$/i.test(message);
}
// Summaries deliberately never copy arbitrary FFmpeg text, stream metadata,
// filenames, URLs, or numeric secrets into the status endpoint. Keep words
// from a fixed diagnostic vocabulary for unfamiliar warnings.
export function summarizeRecoveryWarning(line) {
  const message = warningMessage(line).replace(/^\[(?:warning|error|fatal|panic)\]\s*/i, '');
  const specific = [
    [/last message repeated/i, 'Repeated FFmpeg message (not individually classified)'],
    [/PES packet size mismatch/i, 'PES packet size mismatch'],
    [/non.existing\s+(?:PPS|SPS|VPS)|(?:PPS|SPS|VPS).*not (?:available|found)/i, 'Missing video parameter set (PPS/SPS/VPS)'],
    [/non.increasing.*(?:DTS|timestamp)|non.strictly.monotonic/i, 'Non-increasing media timestamps'],
    [/non.interleaved/i, 'Non-interleaved media streams'],
    [/decode_slice_header|no frame!|error while decoding/i, 'Video header or decoding problem'],
    [/packet corrupt|corrupt packet/i, 'Corrupt media packet'],
    [/continuity check failed|continuity counter/i, 'Transport stream continuity error'],
    [/non.monoton|invalid dts/i, 'Unrecognized DTS warning or error format'],
    [/timestamp discontinuity/i, 'Unrecognized timestamp discontinuity'],
    [/start time.*not set|estimate_timings_from_pts/i, 'Stream start time missing'],
    [/duration.*estimating|estimating duration/i, 'Estimated media duration'],
    [/could not find codec parameters/i, 'Missing codec parameters'],
    [/invalid data|error reading/i, 'Unreadable recording data'],
    [/no space left|disk quota exceeded/i, 'Export storage full'],
    [/permission denied|read.only file system/i, 'Storage permission denied'],
    [/invalid.*(?:nal|aac|adts)|error parsing/i, 'Invalid media bitstream'],
    [/missing reference|reference picture missing/i, 'Missing video reference frame'],
  ];
  for (const [pattern, description] of specific) if (pattern.test(message)) return description;
  // Do not inspect URLs, filenames, quoted metadata, or credential-like tokens.
  const vocabulary = new Set('timestamp timestamps pts dts stream packet packets size invalid missing mismatch discontinuity error warning codec parameters video audio output input duration estimating estimate corrupt corrupted decoding decode data buffer frame frames reference format not supported unsupported muxer muxing demuxer demuxing dropping dropped skip skipped out order non monotonic monotonous previous current changing incorrect bitstream header trailer start time set end could find read write failed unable track channel channels sample rate ratecontrol queue overflow underflow index transfer continuity counter insufficient update segment segments nal adts aac h264 hevc mpegts'.split(' '));
  const safe = message.replace(/["'][^"']*["']/g,' ').replace(/\S*(?:[:/\\=@?&]|\.[a-z0-9]{2,4}\b)\S*/gi, ' ');
  const words = safe.toLowerCase().match(/[a-z]+/g) || [];
  const kept = words.filter(word => vocabulary.has(word)).slice(0,18);
  return kept.length ? 'Unrecognized FFmpeg warning: ' + kept.join(' ') : 'Unrecognized FFmpeg warning (private text omitted)';
}
// Opt-in troubleshooting only: bounded local FFmpeg stderr, never API
// responses or authentication requests. Redact obvious sensitive values.
// Unusual media metadata can still be private; review before sharing.
export function redactFFmpegDiagnostic(line) {
  return line.replace(/[\x00-\x1f\x7f]/g,' ')
    .replace(/\b(?:[a-z][a-z0-9+.-]*:\/\/|www\.)\S+/gi,'[URL redacted]')
    .replace(/\b(?:Bearer|Basic)\s+[^\s,;]+/gi,'[authorization redacted]')
    .replace(/\b(?:token|password|secret|api[_-]?key|authorization)\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi,'[credential redacted]')
    .replace(/["'][^"']*["']/g,'[quoted text redacted]')
    .replace(/(?:[A-Za-z]:[\\/]|\/)[^\s,;\]]+/g,'[path redacted]')
    .replace(/\b[0-9a-f]{24,}\b/gi,'[identifier redacted]')
    .replace(/\b[A-Za-z0-9_-]{24,}\.[A-Za-z0-9_.-]{12,}\b/g,'[token redacted]')
    .trim().slice(0,360);
}
function diagnosticCollector(enabled) {
  let pending='', lines=new Set();
  const add=line=>{
    const clean=redactFFmpegDiagnostic(line);
    if(clean && lines.size<20) lines.add(clean);
  };
  return {
    feed(chunk){
      if(!enabled)return;
      const split=(pending+chunk.toString()).split(/\r?\n/);
      pending=split.pop();
      for(const line of split)add(line);
      if(pending.length>4096){add(pending.slice(0,4096));pending='';}
    },
    report(log,phase){
      if(!enabled)return;
      if(pending)add(pending);
      for(const line of lines)log('Plex FFmpeg diagnostic ('+phase+'): '+line);
      if(lines.size===20)log('Plex FFmpeg diagnostic ('+phase+'): further lines omitted');
    }
  };
}
// Allow exactly one stream-copy retry on timestamp failures only. A retry
// must start with fresh temporary output and still pass all publication checks.
export async function retryTimestamps(attempt, prepareRetry) {
  try { return await attempt(false); }
  catch (error) {
    if (!error.exportReason?.startsWith('Invalid or missing media timestamps')) throw error;
    await prepareRetry(error.exportReason);
    return await attempt(true, error.exportReason);
  }
}
function safeFailure(error) {
  if (error.code === 'ENOSPC' || error.code === 'EDQUOT') return 'Export storage full';
  if (error.code === 'EACCES' || error.code === 'EPERM' || error.code === 'EROFS') return 'Storage permission denied';
  if (error.code === 'EXDEV' || error.code === 'ENOTSUP' || error.code === 'EOPNOTSUPP') return 'Export storage does not support atomic publication';
  if (error.code === 'ENOENT') return 'Required file or program unavailable';
  const known = ['Missing or invalid media','Invalid recording folder','Playlist too large','Unsupported media reference','Encrypted recording unsupported','Unsupported initialization segment','Unsupported playlist reference','Invalid segment count','Storage path changed','Recording scan limit exceeded','Low export storage','Recording changed during export','Native TS file is incomplete or not MPEG-TS','Native TS copy size mismatch'];
  return known.includes(error.message) ? error.message : error.exportReason || 'Conversion failed; inspect recording and storage';
}
export function createPlexExporter({ source, target, format = 'mkv', since = 0, automatic = true, manual = false, recoveryPolicy = 'strict', log = () => {}, spawnProcess = spawn, nativePassword = null, nativeFetch = fetch, tsFallback = true, diagnostics = false, mkvmergePath = null, mkvEngine = "auto", mp4MkvRecovery = false, suppressionPath = null, namingDirectory = null, metadataResolver = null, onActivity = () => {}, minFreeGiB = 2, statfs = fs.statfs.bind(fs) }) {
  assertSeparate(source, target);
  if (!Number.isInteger(minFreeGiB) || minFreeGiB < 0 || minFreeGiB > 1000) throw new Error('Invalid export storage reserve');
  if (!['auto','ffmpeg','mkvtoolnix'].includes(mkvEngine)) throw new Error('Invalid MKV engine');
  if (!['strict','review','best_effort'].includes(recoveryPolicy)) throw new Error('Invalid recovery policy');
  const reviewDir = target + '-review';
  if (recoveryPolicy !== 'strict') { assertSeparate(source, reviewDir); assertSeparate(target, reviewDir); }
  let active = false, stopped = false, inventoryActive = false, managementActive = false, child, copyAbort;
  const fallbackAttempts = new Map();
  const reportedFailures = new Map();
  let scanFailure = false;
  const deferredKeys = new Set();
  const reserveBytes = Math.max(128 * 1024 ** 2, minFreeGiB * GIB);
  const state = { plex_export_enabled: automatic, plex_export_manual_available: manual, plex_export_status: 'idle', plex_export_completed: 0, plex_export_pending: 0, plex_export_failed: 0, plex_export_last_file: null, plex_export_file_count: null, plex_export_recent_files: null, plex_export_inventory_status: 'pending', plex_export_current_file: null, plex_export_progress_percent: null, plex_export_processed_seconds: null, plex_export_duration_seconds: null, plex_export_last_error: null, plex_export_last_error_file: null, plex_export_retrying: false, plex_export_stage: null,
    plex_export_free_gib: null, plex_export_disk_used_percent: null, plex_export_storage_status: 'pending', plex_export_reserve_gib: gib(reserveBytes),
    plex_export_required_free_gib: null, plex_export_deferred: 0, plex_export_finalized_gib: null, plex_export_temporary_count: null, plex_export_temporary_gib: null,
    plex_export_last_scan_started: null, plex_export_last_scan_finished: null };
  const exists = async file => {
    try { await regular(file); return true; }
    catch (e) { if (e.code === 'ENOENT') return false; throw e; }
  };
  function failed(error, filename = null, key = null, quiet = false) {
    const reason = safeFailure(error);
    state.plex_export_last_error = reason;
    state.plex_export_last_error_file = filename;
    if(key)reportedFailures.set(key,{filename,reason});else scanFailure=true;
    if(!quiet){
      log('Plex export deferred/failed: ' + (filename || 'scan') + ' (' + reason + ')');
      if(key)try{onActivity(/TS (?:fallback saved|retained)/i.test(reason)||/existing TS retained/i.test(reason)?'conversion_fallback':'conversion_failed',key+'|'+format,filename||'Recording');}catch{}
    }
  }
  async function remux(input, output, duration, generateTimestamps = false, retryReason = null, inputFormat = 'mpegts', directDtsRepair = false) {
    const allowDtsCorrection = !directDtsRepair && generateTimestamps && retryReason?.includes('non-monotonic or invalid DTS');
    const args = ['-nostdin', '-v', allowDtsCorrection ? 'repeat+level+warning' : 'error', ...(allowDtsCorrection ? [] : ['-xerror']), '-n', '-progress', 'pipe:1', '-nostats', '-stats_period', '1', '-protocol_whitelist', 'file',
      '-f', inputFormat, ...(directDtsRepair ? ['-dts_delta_threshold','0.05'] : generateTimestamps ? ['-fflags', '+genpts'] : []), '-i', input, '-map', '0:v', '-map', '0:a?', '-c', 'copy',
      '-f', format === 'mkv' ? 'matroska' : 'mp4', output];
    await new Promise((resolve, reject) => {
      child = spawnProcess('ffmpeg', args, { stdio: ['ignore','pipe','pipe'] });
      let progressBuffer = '', errorBuffer = '', reason = null;
      const detail = diagnosticCollector(diagnostics);
      let warningBuffer = '', rejectedWarning = false, errorSeverity = false, correctionCount = 0;
      const warningReasons = new Set();
      function checkWarning(line) {
        if (!line.trim()) return;
        if (isTimestampCorrection(line)) { correctionCount++; return; }
        rejectedWarning = true;
        if (/(?:^|\s)\[(?:error|fatal|panic)\]/i.test(warningMessage(line))) errorSeverity = true;
        if (warningReasons.size < 5) warningReasons.add(summarizeRecoveryWarning(line));
      }
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', chunk => {
        progressBuffer += chunk;
        const lines = progressBuffer.split(/\r?\n/);
        progressBuffer = lines.pop().slice(-2048);
        for (const line of lines) {
          const match = /^out_time_us=(-?\d+)$/.exec(line);
          if (!match) continue;
          const us = Number(match[1]);
          if (!Number.isFinite(us)) continue;
          const seconds = Math.max(0, Math.floor(us / 1e6));
          state.plex_export_processed_seconds = Math.max(state.plex_export_processed_seconds ?? 0, seconds);
          const percent = progressPercent(us, duration);
          if (percent !== null) state.plex_export_progress_percent = Math.max(state.plex_export_progress_percent ?? 0, percent);
        }
      });
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', chunk => {
        detail.feed(chunk);
        if (allowDtsCorrection) {
          warningBuffer += chunk;
          const lines = warningBuffer.split(/\r?\n/);
          warningBuffer = lines.pop();
          for (const line of lines) checkWarning(line);
          if (warningBuffer.length > 8192) { rejectedWarning = true; errorSeverity = true; if (warningReasons.size < 5) warningReasons.add('Oversized FFmpeg warning'); warningBuffer = ''; }
        }
        errorBuffer = (errorBuffer + chunk).slice(-8192);
        const nextReason = classifyFFmpegError(errorBuffer);
        if (nextReason && (!reason?.startsWith('Invalid or missing media timestamps') || nextReason.startsWith('Invalid or missing media timestamps') || /storage|damaged|unavailable/i.test(nextReason))) reason = nextReason;
      });
      child.once('error', reject);
      child.once('close', (code, signal) => {
        if (allowDtsCorrection && warningBuffer) checkWarning(warningBuffer);
        if (code === 0 && !rejectedWarning) {
          if (allowDtsCorrection) log('Plex export timestamp correction accepted: ' + correctionCount + ' timestamp adjustment messages');
          return resolve();
        }
        detail.report(log,generateTimestamps?'timestamp retry':'initial remux');
        if (code === 0 && rejectedWarning) {
          const error = new Error('FFmpeg recovery rejected');
          error.exportReason = 'Timestamp recovery rejected: ' + Array.from(warningReasons).join('; ') + '; original retained';
          // Only a completed FFmpeg process may produce a review candidate.
          error.reviewCandidate = true;
          error.warningOnly = !errorSeverity;
          error.reviewSummary = Array.from(warningReasons).join('; ');
          return reject(error);
        }
        const error = new Error('FFmpeg remux failed');
        error.exportReason = reason || (Number.isInteger(code) ? 'FFmpeg exited with code ' + code : 'FFmpeg terminated' + (signal ? ' by ' + signal : ''));
        reject(error);
      });
    }).finally(() => { child = undefined; });
  }
  // MKVToolNix is a separate container muxer, not a video encoder.
  // Require a clean exit (1 means warnings) and the same packet validation
  // as FFmpeg before publishing. No shell or user-provided arguments.
  async function remuxMkvToolNix(input, output) {
    if (!mkvmergePath) throw Object.assign(new Error('MKVToolNix unavailable'),{exportReason:'MKVToolNix is not installed'});
    if (await exists(output)) throw new Error('Unexpected temporary output');
    await new Promise((resolve,reject)=>{
      child=spawnProcess(mkvmergePath,['--gui-mode','-o',output,input],{stdio:['ignore','pipe','pipe']});
      let pending='', flagged=false;
      const detail=diagnosticCollector(diagnostics);
      const parse = line => {
        const match=/^#GUI#progress (\d{1,3})%/.exec(line);
        if(match)state.plex_export_progress_percent=Math.max(state.plex_export_progress_percent??0,Math.min(99,Number(match[1])));
        else if (/^#GUI#(?:warning|error)|^(?:Warning|Error):/i.test(line)) {flagged=true;detail.feed(line+'\n');}
      };
      child.stdout.setEncoding('utf8');
      child.stdout.on('data',chunk=>{
        const lines=(pending+chunk).split(/\r?\n|\r/);
        pending=lines.pop().slice(-4096);
        for(const line of lines)parse(line);
      });
      child.stderr.on('data',chunk=>detail.feed(chunk));
      child.once('error',error=>reject(Object.assign(error,{exportReason:'MKVToolNix could not start'})));
      child.once('close',code=>{
        if(pending)parse(pending);
        if(code===0&&!flagged)return resolve();
        detail.report(log,'MKVToolNix remux');
        reject(Object.assign(new Error('MKVToolNix remux failed'),{exportReason:code===1||flagged?'MKVToolNix reported warnings or errors; output not published':'MKVToolNix failed (exit '+(code??'interrupted')+')'}));
      });
    }).finally(()=>{child=undefined;});
  }
  async function verifyRemux(output) {
    await regular(output);
    await new Promise((resolve,reject) => {
      child = spawnProcess('ffmpeg', ['-nostdin','-v','error','-xerror','-protocol_whitelist','file','-i',output,'-map','0:v','-map','0:a?','-c','copy','-f','null','-'], {stdio:['ignore','ignore','pipe']});
      let errors = false, errorBuffer = '';
      const detail = diagnosticCollector(diagnostics);
      child.stderr.on('data', chunk => { detail.feed(chunk); if (chunk.toString().trim()) errors = true; errorBuffer = (errorBuffer+chunk.toString()).slice(-8192); });
      child.once('error',reject);
      child.once('close',code => {
        if (code === 0 && !errors) return resolve();
        detail.report(log,'packet validation');
        const reason=classifyFFmpegError(errorBuffer);
        reject(Object.assign(new Error('Remux verification failed'),{exportReason:'Converted file failed FFmpeg packet validation'+(reason?': '+reason:'')}));
      });
    }).finally(()=>{child=undefined;});
  }
  async function prepareTs(job,temp) {
    state.plex_export_stage = 'preparing_ts';
    state.plex_export_current_file = 'Preparing TS — ' + job.name;
    if (job.recording.nativeTs) {
      log('Plex export copying native UHF TS: ' + job.name);
      await copyNativeTs(job.recording,temp);
    } else {
      if (nativePassword === null) throw Object.assign(new Error('Native TS unavailable'),{exportReason:'No completed native index.ts for this recording; use the UHF Library single-file download'});
      log('Plex export requesting UHF native download: ' + job.name);
      await downloadNativeTs(job.recording,temp);
    }
  }
  async function assertUnchanged(job) {
    if (await fs.realpath(source) !== source || await fs.realpath(target) !== target) throw new Error('Storage path changed');
    const after = await completedPlaylist(job.folder);
    if (!after || after.fingerprint !== job.recording.fingerprint) throw new Error('Recording changed during export');
  }
  async function publish(temp, final) {
    await regular(temp);
    await fs.chmod(temp, 0o644);
    await fs.link(temp,final);
  }
  async function copyNativeTs(recording, temp) {
    const file = await fs.open(recording.nativeTs, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.size !== recording.bytes || stat.size < 564 || stat.size % 188 !== 0) throw new Error('Native TS file is incomplete or not MPEG-TS');
      const header = Buffer.alloc(564);
      const { bytesRead } = await file.read(header,0,header.length,0);
      if (bytesRead !== header.length || header[0] !== 0x47 || header[188] !== 0x47 || header[376] !== 0x47) throw new Error('Native TS file is incomplete or not MPEG-TS');
      let copied = 0;
      copyAbort = new AbortController();
      const progress = new Transform({transform(chunk,encoding,callback) {
        copied += chunk.length;
        state.plex_export_progress_percent = Math.min(99,Math.floor(copied/stat.size*100));
        callback(null,chunk);
      }});
      await pipeline(file.createReadStream({start:0,autoClose:false}),progress,createWriteStream(temp,{flags:'wx',mode:0o600}),{signal:copyAbort.signal});
      if (copied !== stat.size || (await regular(temp)).size !== stat.size) throw new Error('Native TS copy size mismatch');
    } finally { copyAbort = undefined; await file.close(); }
  }
  // Use a separate ordinary UHF session on loopback. No browser/Ingress tokens,
  // credentials or URLs are included in exporter diagnostics.
  async function downloadNativeTs(recording, temp) {
    const base = 'http://127.0.0.1:8000';
    let token, received = 0, idle;
    copyAbort = new AbortController();
    const fail = reason => Object.assign(new Error('Native download failed'), {exportReason: reason});
    const call = async (route, opts = {}, authenticated = true, timeout = true) => {
      const signal = timeout ? AbortSignal.any([copyAbort.signal, AbortSignal.timeout(30000)]) : copyAbort.signal;
      let response;
      try {
        response = await nativeFetch(base + route, {
          ...opts, redirect: 'error', signal,
          headers: {Accept:'application/json', ...(authenticated ? {Authorization:'Bearer ' + token} : {}), ...opts.headers}
        });
      } catch { throw fail('UHF native download: server unavailable or request interrupted'); }
      if (!response.ok) {
        await response.body?.cancel().catch(()=>{});
        throw fail('UHF native download: ' + (route.startsWith('/auth/') ? 'sign-in' : route === '/dvr/recordings' ? 'recording list' : 'download') + ' HTTP ' + response.status);
      }
      return response;
    };
    const json = async response => {
      try { return await response.json(); }
      catch { throw fail('UHF native download: unexpected API response'); }
    };
    try {
      const login = await json(await call('/auth/password-login', {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({server_password:nativePassword || null,device_id:'ha-plex-' + randomUUID()})},false));
      if (typeof login?.id_token !== 'string' || !login.id_token) throw fail('UHF native download: sign-in returned no session');
      token = login.id_token;
      const data = await json(await call('/dvr/recordings'));
      const entries = Array.isArray(data) ? data : data?.recordings;
      if (!Array.isArray(entries)) throw fail('UHF native download: unrecognized recording list');
      const matches = entries.filter(r => typeof r?.file_path === 'string' && path.resolve(source,r.file_path) === recording.playlist);
      if (matches.length !== 1) throw fail('UHF native download: no unique library entry matches the recording path (' + matches.length + ' matches)');
      const id = matches[0].id;
      if (!['string','number'].includes(typeof id) || !String(id) || ['.','..'].includes(String(id))) throw fail('UHF native download: library entry has no valid recording ID');
      const route = '/dvr/recordings/' + encodeURIComponent(String(id)) + '/download';
      // The native web client documents a query-token download URL. Prefer the
      // ordinary Authorization header to keep the token out of access logs.
      const resetIdle = () => { clearTimeout(idle); idle=setTimeout(()=>copyAbort?.abort(),60000); };
      resetIdle();
      let response;
      try { response = await call(route,{headers:{Accept:'*/*'}},true,false); }
      catch (error) {
        if (!/HTTP (401|403|422)$/.test(error.exportReason || '')) throw error;
        response = await call(route+'?token='+encodeURIComponent(token),{headers:{Accept:'*/*'}},true,false);
      }
      const type = (response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
      const length = response.headers.get('content-length');
      const expected = length === null ? null : Number(length);
      if (response.status !== 200 || !response.body || /^(text\/|application\/(json|problem\+json|xml))/.test(type) || (expected !== null && (!Number.isSafeInteger(expected) || expected < 564))) {
        await response.body?.cancel().catch(()=>{});
        throw fail('UHF native download: unexpected media response');
      }
      const total = expected ?? recording.bytes;
      let remainder=Buffer.alloc(0), packets=0;
      const progress = new Transform({transform(chunk,encoding,callback) {
        resetIdle();
        received += chunk.length;
        const bytes=Buffer.concat([remainder,chunk]);
        let offset=0;
        for (;offset+188<=bytes.length;offset+=188) {
          if (bytes[offset]!==0x47) return callback(fail('UHF native download: invalid MPEG-TS packet framing'));
          packets++;
        }
        remainder=Buffer.from(bytes.subarray(offset));
        state.plex_export_progress_percent=Math.min(99,Math.floor(received/total*100));
        callback(null,chunk);
      }});
      resetIdle();
      try { await pipeline(Readable.fromWeb(response.body),progress,createWriteStream(temp,{flags:'wx',mode:0o600}),{signal:copyAbort.signal}); }
      catch(error) {
        if (error.name==='AbortError') throw fail('UHF native download: stalled or interrupted');
        if (error.exportReason || error.code==='ENOSPC' || error.code==='EACCES') throw error;
        throw fail('UHF native download: transfer interrupted after '+received+' bytes');
      } finally { clearTimeout(idle); }
      if (remainder.length || packets<3 || received!==total || (await regular(temp)).size!==received) throw fail('UHF native download: incomplete media ('+received+' of '+total+' expected bytes)');
      log('Plex export UHF native download validated: '+received+' bytes, '+packets+' TS packets');
    } finally {
      clearTimeout(idle);
      if (token) {
        try { const response=await nativeFetch(base+'/auth/logout',{method:'POST',headers:{Authorization:'Bearer '+token},redirect:'error',signal:AbortSignal.timeout(5000)}); await response.body?.cancel(); } catch {}
      }
      copyAbort=undefined;
    }
  }
  async function refreshStorage() {
    try {
      const disk = await exportDisk(target, statfs);
      Object.assign(state, {plex_export_free_gib: disk.freeGiB, plex_export_disk_used_percent: disk.usedPercent,
        plex_export_storage_status: state.plex_export_deferred || disk.free < reserveBytes ? 'low' : 'ok'});
      return disk;
    } catch (error) {
      Object.assign(state, {plex_export_free_gib: null, plex_export_disk_used_percent: null, plex_export_storage_status: 'error'});
      throw error;
    }
  }
  async function requireSpace(recordingBytes, format) {
    const disk = await refreshStorage();
    const required = requiredExportBytes(recordingBytes, format, minFreeGiB);
    if (disk.free < required) {
      state.plex_export_storage_status = 'low';
      state.plex_export_required_free_gib = Math.max(state.plex_export_required_free_gib ?? 0, Math.ceil(required / GIB * 100) / 100);
      throw Object.assign(new Error('Low export storage'), {storageDeferred: true});
    }
  }
  async function refreshLibrary() {
    if (inventoryActive || stopped) return;
    inventoryActive = true;
    try {
      try { await refreshStorage(); } catch { /* inventory is independent of capacity */ }
      Object.assign(state, await listExports(target));
    }
    catch { Object.assign(state, { plex_export_file_count: null, plex_export_recent_files: null, plex_export_inventory_status: 'error',
      plex_export_finalized_gib: null, plex_export_temporary_count: null, plex_export_temporary_gib: null }); }
    finally { inventoryActive = false; }
  }
  async function saveReview(temp, job) {
    // Separate sibling folder: never put a review file in the Plex library.
    if (await fs.realpath(target) !== target || await fs.realpath(path.dirname(reviewDir)) !== path.dirname(reviewDir)) throw new Error('Storage path changed');
    await fs.mkdir(reviewDir,{mode:0o755}).catch(e => { if (e.code !== 'EEXIST') throw e; });
    if (await fs.realpath(reviewDir) !== reviewDir || !(await fs.lstat(reviewDir)).isDirectory()) throw new Error('Storage path changed');
    await regular(temp);
    const after = await completedPlaylist(job.folder);
    if (!after || after.fingerprint !== job.recording.fingerprint) throw new Error('Recording changed during export');
    const name = path.join(reviewDir, job.name);
    await fs.chmod(temp, 0o644);
    await fs.link(temp,name).catch(async e => { if (e.code !== 'EEXIST') throw e; await regular(name); });
    return name;
  }
  // Persist a confirmed episode or recording-start stem before publishing, so
  // restarts, changed guide data, format switches and deletion all use it.
  const stemFile = key => path.join(namingDirectory,hash(key)+'.json');
  function validStem(key,value) {
    return typeof value==='string' && Buffer.byteLength(value)<=230 &&
      /^[\p{L}\p{N} .()-]+(?: - S\d{2,3}E\d{2,4}(?: \(\d{4}\.\d{2}\.\d{2} \d{2}-\d{2}\))?| \d{4}\.\d{2}\.\d{2} \d{2}-\d{2}) \[[a-f0-9]{10}\]$/u.test(value) &&
      value.endsWith(' ['+hash(key).slice(0,10)+']');
  }
  async function savedStem(key) {
    if(!namingDirectory)return null;
    try {
      const f=stemFile(key),stat=await regular(f);
      if(stat.size>1024)throw Error('Invalid metadata filename record');
      const stem=JSON.parse(await fs.readFile(f,'utf8'));
      if(!validStem(key,stem))throw Error('Invalid metadata filename record');
      return stem;
    }catch(e){if(e.code==='ENOENT')return null;throw e;}
  }
  async function saveStem(key,match) {
    if(!namingDirectory||!match||typeof match.title!=='string')return null;
    const episode=Number.isInteger(match.season)&&match.season>=0&&match.season<=999&&Number.isInteger(match.number)&&match.number>=1&&match.number<=9999;
    const start=typeof match.startLabel==='string'&&/^\d{4}\.\d{2}\.\d{2} \d{2}-\d{2}$/.test(match.startLabel)?match.startLabel:'';
    if(!episode&&!start)return null;
    const title=Array.from(match.title.normalize('NFKC').replace(/[^\p{L}\p{N} .()-]/gu,' ').replace(/\s+/g,' ').trim().replace(/^\.+|\.+$/g,'')).slice(0,42).join('').trim();
    if(!title)return null;
    const stem=title+(episode?' - S'+String(match.season).padStart(2,'0')+'E'+String(match.number).padStart(2,'0')+(start?' ('+start+')':''):' '+start)+' ['+hash(key).slice(0,10)+']';
    if(!validStem(key,stem))return null;
    const file=stemFile(key),tmp=file+'.'+randomUUID()+'.partial';
    try {
      await fs.writeFile(tmp,JSON.stringify(stem),{flag:'wx',mode:0o600});
      await fs.rename(tmp,file);
      return stem;
    } finally {await fs.unlink(tmp).catch(()=>{});}
  }
  async function hasLegacyCopy(key) {
    for(const fmt of ['ts','mkv','mp4']){
      const legacy=exportName(key,fmt);
      if(await exists(path.join(target,legacy)))return true;
      try {
        if(await fs.realpath(reviewDir)===reviewDir&&await exists(path.join(reviewDir,legacy)))return true;
      }catch(e){if(e.code!=='ENOENT')throw e;}
    }
    return false;
  }
  async function readSuppressions() {
    if (!suppressionPath) return new Set();
    try {
      const raw=await fs.readFile(suppressionPath,'utf8');
      if(raw.length>4*1024*1024)throw new Error('Suppression state too large');
      const data=JSON.parse(raw);
      if(!Array.isArray(data)||data.length>20000||data.some(x=>typeof x!=='string'||x.length>255||path.basename(x)!==x))throw new Error('Invalid suppression state');
      return new Set(data);
    } catch(e) { if(e.code==='ENOENT')return new Set();throw e; }
  }
  async function writeSuppressions(entries) {
    if(!suppressionPath||entries.size>20000)throw new Error('Suppression storage unavailable');
    const tmp=suppressionPath+'.'+randomUUID()+'.partial';
    try {
      await fs.writeFile(tmp,JSON.stringify([...entries]),{flag:'wx',mode:0o600});
      await fs.rename(tmp,suppressionPath);
    } finally { await fs.unlink(tmp).catch(()=>{}); }
  }
  // Only a unique, completed, direct child of the recording directory may
  // be managed. Never accept a path/name from the web client.
  async function managedRecordings(recordings,suppressed) {
    if(await fs.realpath(source)!==source||await fs.realpath(target)!==target)throw new Error('Storage path changed');
    if(!Array.isArray(recordings)||recordings.length>5000)throw new Error('Unsupported recording list');
    const found=[];
    const safeText=x=>typeof x==='string'?x.slice(0,300):null;
    for(const item of recordings){
      if(!item||!['string','number'].includes(typeof item.id)||!String(item.id)||String(item.id).length>256||typeof item.file_path!=='string')continue;
      const playlist=path.resolve(source,item.file_path),folder=path.dirname(playlist);
      if(path.dirname(folder)!==source||!['index.m3u8','index.ts'].includes(path.basename(playlist))||path.basename(folder).startsWith('.'))continue;
      try{
        const original=await completedPlaylist(folder);
        if(!original)continue;
        const key=path.basename(folder),exports=[];
        const stem=await savedStem(key);
        for(const fmt of ['ts','mkv','mp4'])for(const name of new Set([exportName(key,fmt),...(stem?[stem+'.'+fmt]:[])])){
          try{
            const stat=await regular(path.join(target,name));
            exports.push({name,format:fmt,size_mib:Math.round(stat.size/1048576*10)/10});
          }catch(e){if(e.code!=='ENOENT')throw e;}
        }
        found.push({id:String(item.id),key,recording_name:safeText(key),title:safeText(item.title)||safeText(item.name)||key.replace(/_/g,' '),channel:safeText(item.channel_name)||safeText(item.channel?.name)||safeText(item.channel),start_time:safeText(item.start_time),duration_seconds:Number.isFinite(item.duration_seconds)?item.duration_seconds:null,original:true,exports,suppressed:suppressed.has(key)});
      }catch{ /* omit unsafe or missing recordings */ }
    }
    const ids=new Map(),keys=new Map();
    for(const r of found){ids.set(r.id,(ids.get(r.id)||0)+1);keys.set(r.key,(keys.get(r.key)||0)+1);}
    return found.filter(r=>ids.get(r.id)===1&&keys.get(r.key)===1);
  }
  async function manage(recordings,{action='list',id,removeOriginal}={}) {
    if(!suppressionPath||stopped)return {status:503,error:'Recording management unavailable'};
    if(action==='list'){
      const entries=await readSuppressions();
      const rows=await managedRecordings(recordings,entries);
      return {status:200,recordings:rows.map(({key,...rest})=>rest),busy:active||managementActive};
    }
    if(!['delete_exports','delete_all','restore','acknowledge'].includes(action)||typeof id!=='string')return {status:400,error:'Invalid management action'};
    if(active||managementActive)return {status:409,error:'An export or management action is running. Try again shortly.'};
    managementActive=true;
    try{
      const suppressed=await readSuppressions();
      const matches=(await managedRecordings(recordings,suppressed)).filter(r=>r.id===id);
      if(matches.length!==1)return {status:404,error:'Completed recording no longer available'};
      const row=matches[0];
      if(action==='restore'){
        suppressed.delete(row.key);await writeSuppressions(suppressed);
        return {status:200,message:'Automatic export enabled again.'};
      }
      // Persist before unlinking anything, including when UHF deletion fails.
      suppressed.add(row.key);await writeSuppressions(suppressed);
      if(action==='acknowledge'){
        // Acknowledge without starting a scan, calling FFmpeg or changing media.
        if(reportedFailures.delete(row.key)&&!scanFailure){
          const remaining=[...reportedFailures.values()].at(-1);
          Object.assign(state,{plex_export_failed:reportedFailures.size,plex_export_status:remaining?'error':'idle',plex_export_last_error:remaining?.reason??null,plex_export_last_error_file:remaining?.filename??null});
        }
        return {status:200,message:'Conversion acknowledged. All existing files retained; automatic and manual retries paused for this recording.'};
      }
      let removed=0;
      for(const entry of row.exports){
        const file=path.join(target,entry.name);
        if(await fs.realpath(target)!==target)throw new Error('Storage path changed');
        await regular(file); // refuse links and non-regular files
        await fs.unlink(file);removed++;
      }
      await refreshLibrary();
      if(action==='delete_all'){
        if(typeof removeOriginal!=='function'||!await removeOriginal(row.id))return {status:502,error:'Plex copies deleted; UHF could not delete the original. Automatic export remains suppressed.'};
      }
      return {status:200,message:action==='delete_all'?'Original and '+removed+' Plex copy/copies deleted.':removed+' Plex copy/copies deleted. Original retained and automatic export suppressed.'};
    }finally{managementActive=false;}
  }
  async function scan(manualRequest = false) {
    if (active || managementActive || stopped) return;
    active = true;
    reportedFailures.clear();scanFailure=false;
    const previousDeferred = new Set(deferredKeys);
    deferredKeys.clear();
    Object.assign(state, { plex_export_status: 'scanning', plex_export_completed: 0, plex_export_pending: 0, plex_export_failed: 0,
      plex_export_deferred: 0, plex_export_required_free_gib: null, plex_export_last_scan_started: new Date().toISOString() });
    try {
      // Resolve again in case a storage mount has changed.
      if (await fs.realpath(source) !== source || await fs.realpath(target) !== target) throw new Error('Storage path changed');
      const jobs = [];
      const suppressed = await readSuppressions();
      const lookupMetadata=metadataResolver?.();
      let visited = 0;
      for await (const entry of await fs.opendir(source)) {
        if (stopped) return;
        if (++visited > 5000) throw new Error('Recording scan limit exceeded');
        if (!entry.isDirectory() || entry.name.startsWith('.') || suppressed.has(entry.name)) continue;
        const folder = path.join(source, entry.name);
        try {
          const legacyName=exportName(entry.name,format);
          let stem=await savedStem(entry.name);
          let name=stem?stem+'.'+format:legacyName, final=path.join(target,name);
          if(await exists(final)||(name!==legacyName&&await exists(path.join(target,legacyName)))){state.plex_export_completed++;continue;}
          const recording = await completedPlaylist(folder);
          if (!recording || recording.modified < since) continue;
          if(!stem&&lookupMetadata&&namingDirectory&&!await hasLegacyCopy(entry.name)){
            try {
              const match=await lookupMetadata(folder);
              if(stopped)return;
              stem=await saveStem(entry.name,match);
              if(stem){name=stem+'.'+format;final=path.join(target,name);log((match.source==='UHF'?'Recording start time used (no confirmed episode): ':'Confirmed programme metadata ('+match.source+'): ')+name);}
            }catch{log('Episode naming unavailable; using the existing recording filename.');}
            if(await exists(final)){state.plex_export_completed++;continue;}
          }
          if (!recording.nativeTs && nativePassword === null) {
            state.plex_export_failed++;
            const error = new Error('Native TS unavailable');
            error.exportReason = 'No completed native index.ts for this recording; use the UHF Library single-file download for older recordings';
            failed(error,name,entry.name);
            continue;
          }
          const fallbackName = stem?stem+'.ts':exportName(entry.name,'ts'), fallbackFinal = path.join(target,fallbackName);
          if (format !== 'ts' && tsFallback && !manualRequest && fallbackAttempts.get(name)?.fingerprint === recording.fingerprint && await exists(fallbackFinal)) {
            state.plex_export_failed++;
            failed({exportReason:fallbackAttempts.get(name).reason},name,entry.name,true);
            continue;
          }
          if (format !== 'ts' && recoveryPolicy !== 'strict' && !manualRequest && !tsFallback) {
            let existingReview = false;
            try {
              if (await fs.realpath(reviewDir) === reviewDir) existingReview = await exists(path.join(reviewDir,name));
            } catch (error) { if (error.code !== 'ENOENT') throw error; }
            if (existingReview) {
              state.plex_export_failed++;
              const error = new Error('Review copy already saved');
              error.exportReason = 'Awaiting review: ' + path.join(reviewDir,name) + '; not added to Plex';
              failed(error,name,entry.name);
              continue;
            }
          }
          jobs.push({ folder, name, final, recording, fallbackName, fallbackFinal });
        } catch (error) { state.plex_export_failed++; failed(error, exportName(entry.name, format),entry.name); }
      }
      state.plex_export_pending = jobs.length;
      for (const job of jobs) {
        if (stopped) break;
        const temp = path.join(target, '.uhf-export-' + randomUUID() + '.partial');
        const staged = format === 'ts' ? temp : path.join(target, '.uhf-export-' + randomUUID() + '.partial');
        const intermediate = path.join(target, '.uhf-export-' + randomUUID() + '.partial');
        Object.assign(state, { plex_export_status: 'converting', plex_export_current_file: job.name, plex_export_stage:'preparing_ts', plex_export_progress_percent: null, plex_export_processed_seconds: null, plex_export_duration_seconds: job.recording.duration === null ? null : Math.round(job.recording.duration) });
        try {
          await requireSpace(job.recording.bytes, format);
          log('Plex export started: ' + job.name);
          await prepareTs(job,staged);
          if (stopped) break;
          await assertUnchanged(job);
          let acceptedWarnings = null;
          if (format !== 'ts') {
            Object.assign(state,{plex_export_stage:'remuxing',plex_export_current_file:'Remuxing to '+format.toUpperCase()+' — '+job.name,plex_export_progress_percent:null,plex_export_processed_seconds:null});
            log('Plex export remuxing validated TS to '+format.toUpperCase()+': '+job.name);
            let mkvReason=null;
            try {
              let usedMkvToolNix=false;
              if (format === 'mkv' && mkvEngine !== 'ffmpeg' && (mkvmergePath || mkvEngine === 'mkvtoolnix')) {
                try {
                  Object.assign(state,{plex_export_current_file:'MKVToolNix — '+job.name,plex_export_progress_percent:null});
                  log('Plex export trying MKVToolNix: '+job.name);
                  await remuxMkvToolNix(staged,temp);
                  if(stopped)break;
                  Object.assign(state,{plex_export_stage:'validating',plex_export_current_file:'Checking MKV — '+job.name,plex_export_progress_percent:null});
                  await verifyRemux(temp);
                  usedMkvToolNix=true;
                  log('Plex export MKVToolNix validated: '+job.name);
                } catch(error) {
                  if(stopped || mkvEngine==='mkvtoolnix')throw error;
                  mkvReason=safeFailure(error);
                  log('Plex export MKVToolNix unsuccessful: '+job.name+' ('+mkvReason+'); trying FFmpeg');
                  await fs.unlink(temp).catch(e=>{if(e.code!=='ENOENT')throw e;});
                  await assertUnchanged(job);
                }
              }
              if(!usedMkvToolNix) {
              Object.assign(state,{plex_export_stage:'remuxing',plex_export_current_file:'FFmpeg — '+job.name,plex_export_progress_percent:null});
              try {
                // MPEG-TS supports discontinuity correction. For MP4 use a
                // bounded direct retry rather than clamping individual DTS.
                await retryTimestamps(
                  (generate, reason) => remux(staged, temp, job.recording.duration, generate, reason,'mpegts',format==='mp4'&&generate&&reason?.includes('non-monotonic or invalid DTS')),
                  async reason => {
                    if (stopped) throw new Error('Conversion stopped');
                    await fs.unlink(temp).catch(e => { if (e.code !== 'ENOENT') throw e; });
                    await assertUnchanged(job);
                    Object.assign(state, { plex_export_retrying: true, plex_export_progress_percent: null, plex_export_processed_seconds: null });
                    log('Plex export retry with ' + (reason.includes('non-monotonic or invalid DTS') ? (format==='mp4'?'direct TS discontinuity correction (50 ms threshold)':'controlled DTS correction') : 'generated timestamps') + ': ' + job.name + ' (' + reason + ')');
                  });
              } catch (error) {
                if (stopped || !error.reviewCandidate || recoveryPolicy === 'strict') throw error;
                if (recoveryPolicy === 'best_effort' && error.warningOnly) {
                  acceptedWarnings = error.reviewSummary;
                  log('Plex export accepting completed recovery with warnings (best-effort policy): ' + job.name + ' (' + acceptedWarnings + ')');
                } else {
                  const review = await saveReview(temp,job);
                  error.exportReason = 'Review copy saved: ' + review + '; not added to Plex. ' + error.reviewSummary;
                  throw error;
                }
              }
              if (stopped) break;
              Object.assign(state,{plex_export_stage:'validating',plex_export_current_file:'Checking '+format.toUpperCase()+' — '+job.name,plex_export_progress_percent:null,plex_export_processed_seconds:null,plex_export_retrying:false});
              await verifyRemux(temp);
              }
            } catch (error) {
              if (stopped) throw error;
              let conversionError=error;
              const initialReason=safeFailure(error);
              if(format==='mp4' && mp4MkvRecovery && mkvmergePath && !/storage full|permission denied|codec incompatible|atomic publication/i.test(initialReason)) {
                try {
                  await fs.unlink(temp).catch(e=>{if(e.code!=='ENOENT')throw e;});
                  await assertUnchanged(job);
                  const stagedSize=(await regular(staged)).size;
                  await requireSpace(stagedSize, format);
                  Object.assign(state,{plex_export_stage:'remuxing',plex_export_current_file:'Preparing intermediate MKV — '+job.name,plex_export_progress_percent:null,plex_export_processed_seconds:null,plex_export_retrying:false});
                  log('Plex export direct MP4 unsuccessful: '+job.name+' ('+initialReason+'); trying MKVToolNix intermediate');
                  await remuxMkvToolNix(staged,intermediate);
                  if(stopped)break;
                  Object.assign(state,{plex_export_stage:'validating',plex_export_current_file:'Checking intermediate MKV — '+job.name,plex_export_progress_percent:null});
                  await verifyRemux(intermediate);
                  if(stopped)break;
                  await assertUnchanged(job);
                  Object.assign(state,{plex_export_stage:'remuxing',plex_export_current_file:'MKV to MP4 — '+job.name,plex_export_progress_percent:null,plex_export_processed_seconds:null});
                  log('Plex export remuxing validated intermediate MKV to MP4: '+job.name);
                  await remux(intermediate,temp,job.recording.duration,false,null,'matroska');
                  if(stopped)break;
                  Object.assign(state,{plex_export_stage:'validating',plex_export_current_file:'Checking MP4 — '+job.name,plex_export_progress_percent:null,plex_export_processed_seconds:null});
                  await verifyRemux(temp);
                  conversionError=null;
                  acceptedWarnings=null;
                  log('Plex export MP4 via MKV validated: '+job.name);
                } catch(e) {
                  if (e.storageDeferred && !tsFallback) throw e;
                  conversionError=Object.assign(new Error('MP4 intermediate failed'),{exportReason:'Direct MP4: '+initialReason+'; MKV intermediate: '+safeFailure(e)});
                }
              }
              if(conversionError) {
              if(stopped || !tsFallback) throw conversionError;
              await assertUnchanged(job);
              // Keep the validated TS instead of publishing questionable remux output.
              // Existing files, including exports from a previous format selection, are never overwritten.
              const reason = (mkvReason ? mkvReason+'; FFmpeg: ' : '')+safeFailure(conversionError);
              let alreadyPresent = false;
              try { await publish(staged,job.fallbackFinal); }
              catch (e) { if (e.code !== 'EEXIST') throw e; await regular(job.fallbackFinal); alreadyPresent = true; }
              const fallbackReason = format.toUpperCase()+' conversion failed: '+reason+'; '+(alreadyPresent?'existing TS retained: ':'TS fallback saved: ')+job.fallbackName;
              fallbackAttempts.set(job.name,{fingerprint:job.recording.fingerprint,reason:fallbackReason});
              if (fallbackAttempts.size > 5000) fallbackAttempts.delete(fallbackAttempts.keys().next().value);
              state.plex_export_last_file = job.fallbackName;
              await refreshLibrary();
              throw Object.assign(new Error('Remux failed; TS retained'),{exportReason:fallbackReason});
              }
            }
          }
          if (stopped) break;
          await assertUnchanged(job);
          await publish(temp,job.final);
          fallbackAttempts.delete(job.name);
          state.plex_export_progress_percent = 100;
          state.plex_export_completed++;
          state.plex_export_last_file = job.name;
          try{onActivity('conversion_completed',path.basename(job.folder)+'|'+format,job.name);}catch{}
          await refreshLibrary();
          log('Plex export completed: ' + job.name + (acceptedWarnings ? ' (best effort; review playback: ' + acceptedWarnings + ')' : ''));
        } catch (e) {
          if (!stopped && e.storageDeferred) {
            state.plex_export_deferred++;
            deferredKeys.add(path.basename(job.folder));
            scanFailure = true;
            state.plex_export_last_error = 'Low export storage; conversion deferred, original retained';
            state.plex_export_last_error_file = job.name;
            if (manualRequest || !previousDeferred.has(path.basename(job.folder))) log('Plex export deferred (insufficient free storage): ' + job.name);
          } else if (!stopped) {
            state.plex_export_failed++;
            if (state.plex_export_retrying) log('Plex export timestamp retry unsuccessful: ' + job.name);
            failed(e, job.name,path.basename(job.folder));
          }
        } finally {
          await fs.unlink(temp).catch(() => {});
          if (staged !== temp) await fs.unlink(staged).catch(() => {});
          await fs.unlink(intermediate).catch(() => {});
          state.plex_export_pending--;
          Object.assign(state, { plex_export_current_file: null, plex_export_stage:null, plex_export_progress_percent: null, plex_export_processed_seconds: null, plex_export_duration_seconds: null, plex_export_retrying: false });
        }
      }
      // Keep the established error status for existing HA integrations; deferred
      // jobs have their own count and do not generate false conversion failures.
      state.plex_export_status = state.plex_export_failed || state.plex_export_deferred ? 'error' : 'idle';
      if (!state.plex_export_failed && !state.plex_export_deferred) Object.assign(state, { plex_export_last_error: null, plex_export_last_error_file: null });
    } catch (error) { state.plex_export_status = 'error'; failed(error); }
    finally { state.plex_export_last_scan_finished = new Date().toISOString(); await refreshLibrary(); active = false; }
  }
  return { scan, refreshLibrary, manage, request: () => {
    if (stopped) return 'unavailable';
    if (active || managementActive) return 'busy';
    void scan(true);
    return 'accepted';
  }, snapshot: () => ({ ...state }), stop: () => { stopped = true; child?.kill('SIGTERM'); copyAbort?.abort(); } };
}
