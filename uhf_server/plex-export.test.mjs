import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { completedPlaylist, createPlexExporter, exportName, assertSeparate, listExports, progressPercent, classifyFFmpegError, retryTimestamps, isTimestampCorrection, summarizeRecoveryWarning, redactFFmpegDiagnostic } from './plex-export.mjs';

// Simulates the normal authenticated UHF download of finalized synthetic test
// media; real exporters always use the native API or a merged index.ts.
function nativeFixture(playlist) {
  return {nativePassword:'fixture-password',nativeFetch:async (url,opts)=>{
    const u=new URL(url);
    if(u.pathname==='/auth/password-login')return Response.json({id_token:'fixture-token'});
    assert.equal(opts.headers.Authorization,'Bearer fixture-token');
    if(u.pathname==='/auth/logout')return Response.json({});
    if(u.pathname==='/dvr/recordings')return Response.json([{id:'fixture',file_path:playlist}]);
    assert.equal(u.pathname,'/dvr/recordings/fixture/download');
    const names=(await fs.readFile(playlist,'utf8')).split(/\r?\n/).filter(x=>x.endsWith('.ts'));
    const bytes=Buffer.concat(await Promise.all(names.map(x=>fs.readFile(path.join(path.dirname(playlist),x)))));
    return new Response(bytes,{headers:{'content-type':'video/mp2t','content-length':String(bytes.length)}});
  }};
}

test('only complete local unencrypted playlists are eligible', async t => {
  const dir = await fs.mkdtemp(path.join(tmpdir(), 'uhf-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const playlist = path.join(dir, 'index.m3u8');
  await fs.writeFile(path.join(dir, 'segment.ts'), 'test');
  await fs.writeFile(playlist, '#EXTM3U\n#EXTINF:2,\nsegment.ts\n');
  assert.equal(await completedPlaylist(dir), null);
  await fs.appendFile(playlist, '#EXT-X-ENDLIST\n');
  assert.equal((await completedPlaylist(dir)).bytes, 4);
  assert.equal((await completedPlaylist(dir)).duration, 2);
  for (const ref of ['../segment.ts', 'https://example.com/test.ts', '#EXT-X-KEY:METHOD=AES-128,URI="key"\nsegment.ts']) {
    await fs.writeFile(playlist, '#EXTM3U\n#EXTINF:2,\n' + ref + '\n#EXT-X-ENDLIST\n');
    await assert.rejects(completedPlaylist(dir));
  }
  await fs.symlink('segment.ts', path.join(dir, 'link.ts'));
  await fs.writeFile(playlist, '#EXTM3U\n#EXTINF:2,\nlink.ts\n#EXT-X-ENDLIST\n');
  await assert.rejects(completedPlaylist(dir));
  assert.throws(() => assertSeparate('/media/uhf', '/media/uhf/plex'));
  assert.notEqual(exportName('A_B', 'mkv'), exportName('A B', 'mkv'));
});

test('remux synthetic recording; skip unfinished; preserve originals and existing export', async t => {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'uhf-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const source = path.join(root, 'source'), target = path.join(root, 'target');
  const folder = path.join(source, 'Test_recording'), pending = path.join(source, 'Recording_now');
  await fs.mkdir(folder, { recursive: true });
  await fs.mkdir(pending);
  await fs.mkdir(target);
  execFileSync('ffmpeg', ['-v','error','-f','lavfi','-i','color=size=160x120:rate=25','-t','2','-c:v','mpeg2video','-f','hls','-hls_time','1','-hls_list_size','0',path.join(folder,'index.m3u8')]);
  await fs.writeFile(path.join(pending,'index.m3u8'), '#EXTM3U\n#EXTINF:2,\nsegment.ts\n');
  const before = await completedPlaylist(folder);
  for (const format of ['mkv', 'mp4']) {
    const exporter = createPlexExporter({ source, target, format, log: console.log, ...nativeFixture(path.join(folder,'index.m3u8')) });
    await exporter.scan();
    const final = path.join(target, exportName('Test_recording', format));
    assert.equal(exporter.snapshot().plex_export_completed, 1);
    assert.equal(exporter.snapshot().plex_export_failed, 0);
    assert.ok((await fs.stat(final)).size > 0);
    execFileSync('ffmpeg', ['-v','error','-i',final,'-f','null','-']);
    const output = await fs.stat(final);
    await exporter.scan();
    assert.equal((await fs.stat(final)).ino, output.ino);
    assert.equal((await completedPlaylist(folder)).fingerprint, before.fingerprint);
  }
  assert.equal((await fs.readdir(target)).length, 2);
});

test('manual export requests are accepted once while a scan is active', async t => {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'uhf-manual-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const source = path.join(root, 'source'), target = path.join(root, 'target');
  await fs.mkdir(source); await fs.mkdir(target);
  const exporter = createPlexExporter({ source, target, automatic: false, manual: true });
  assert.equal(exporter.snapshot().plex_export_enabled, false);
  assert.equal(exporter.snapshot().plex_export_manual_available, true);
  assert.equal(exporter.request(), 'accepted');
  assert.equal(exporter.request(), 'busy');
  for (let i = 0; i < 100 && exporter.snapshot().plex_export_status === 'scanning'; i++) await new Promise(r => setTimeout(r, 10));
  assert.equal(exporter.snapshot().plex_export_status, 'idle');
  exporter.stop();
  assert.equal(exporter.request(), 'unavailable');
});

test('export inventory includes both formats and persists independently of source folders', async t => {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'uhf-inventory-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const source = path.join(root, 'source'), target = path.join(root, 'target');
  await fs.mkdir(source); await fs.mkdir(target);
  const older = exportName('Previously removed source', 'mkv'), newer = exportName('New recording', 'mp4');
  await fs.writeFile(path.join(target, older), 'finished');
  await fs.utimes(path.join(target, older), new Date('2025-01-01'), new Date('2025-01-01'));
  await fs.writeFile(path.join(target, newer), 'finished');
  await fs.writeFile(path.join(target, 'unrelated.mp4'), 'other');
  await fs.writeFile(path.join(target, '.uhf-export-test.partial'), 'partial');
  await fs.writeFile(path.join(target, exportName('Empty', 'mkv')), '');
  await fs.symlink(older, path.join(target, exportName('Link', 'mkv')));
  const exporter = createPlexExporter({ source, target, automatic: false, manual: true });
  await exporter.refreshLibrary();
  assert.equal(exporter.snapshot().plex_export_file_count, 2);
  assert.deepEqual(exporter.snapshot().plex_export_recent_files.map(x=>x.name), [newer, older]);
  await exporter.scan();
  assert.equal(exporter.snapshot().plex_export_file_count, 2);
  await fs.unlink(path.join(target, older));
  assert.equal((await listExports(target)).plex_export_file_count, 1);
});

test('progress derives from media timestamps and never signals completion early', () => {
  assert.equal(progressPercent(5000000, 10), 50);
  assert.equal(progressPercent(10000000, 10), 99);
  assert.equal(progressPercent(-100000, 10), 0);
  assert.equal(progressPercent(123, null), null);
  assert.equal(progressPercent(123, 0), null);
  assert.equal(classifyFFmpegError('Error: Can not write packet with unknown timestamp'), 'Invalid or missing media timestamps: missing packet timestamps');
  assert.equal(classifyFFmpegError('No space left on device'), 'Export storage full');
  assert.equal(classifyFFmpegError('https://private.example/secret'), null);
});
test('bad recording reports a sanitized diagnostic and no completed output', async t => {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'uhf-error-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const source = path.join(root, 'source'), target = path.join(root, 'target'), folder = path.join(source, 'Broken');
  await fs.mkdir(folder, {recursive:true}); await fs.mkdir(target);
  await fs.writeFile(path.join(folder,'segment.ts'),'not valid video');
  await fs.writeFile(path.join(folder,'index.m3u8'),'#EXTM3U\n#EXTINF:2,\nsegment.ts\n#EXT-X-ENDLIST\n');
  const logs = [];
  const exporter = createPlexExporter({source,target,log: line => logs.push(line)});
  await exporter.scan();
  const result = exporter.snapshot();
  assert.equal(result.plex_export_status, 'error');
  assert.equal(result.plex_export_failed, 1);
  assert.equal(result.plex_export_file_count, 0);
  assert.ok(result.plex_export_last_error);
  assert.equal(result.plex_export_last_error_file, exportName('Broken','mkv'));
  assert.equal(result.plex_export_progress_percent, null);
  assert.deepEqual(await fs.readdir(target), []);
  assert.ok((await fs.stat(path.join(folder,'segment.ts'))).size > 0);
  assert.ok(logs.every(line => !line.includes(root)));
});

test('timestamp retry is limited to one and does not retry unrelated errors', async () => {
  const tsError = Object.assign(new Error('remux failed'), { exportReason: 'Invalid or missing media timestamps: missing packet timestamps' });
  const otherError = Object.assign(new Error('remux failed'), { exportReason: 'Export storage full' });
  const attempts = [];
  let cleaned = 0;
  const result = await retryTimestamps(async generate => {
    attempts.push(generate);
    if (!generate) throw tsError;
    return 'completed';
  }, async () => { cleaned++; });
  assert.equal(result, 'completed');
  assert.deepEqual(attempts, [false, true]);
  assert.equal(cleaned, 1);
  attempts.length = 0;
  await assert.rejects(retryTimestamps(async generate => { attempts.push(generate); throw tsError; }, async () => { cleaned++; }), tsError);
  assert.deepEqual(attempts, [false, true]);
  attempts.length = 0;
  await assert.rejects(retryTimestamps(async generate => { attempts.push(generate); throw otherError; }, async () => { cleaned++; }), otherError);
  assert.deepEqual(attempts, [false]);
});

// Create a synthetic MPEG-TS segment with a small backward timestamp jump.
// Only the test fixture is changed; the exporter never rewrites source files.
function shiftSecondVideoPacket(buffer, delta) {
  function readTs(i) {
    return ((buffer[i] >> 1) & 7) * 2 ** 30 + buffer[i+1] * 2 ** 22 +
      (buffer[i+2] >> 1) * 2 ** 15 + buffer[i+3] * 2 ** 7 + (buffer[i+4] >> 1);
  }
  function writeTs(i) {
    const t = (readTs(i) + delta + 2 ** 33) % 2 ** 33;
    buffer[i] = (buffer[i] & 0xf0) | (Math.floor(t / 2 ** 30) & 7) * 2 | 1;
    buffer[i+1] = Math.floor(t / 2 ** 22) & 255;
    buffer[i+2] = (Math.floor(t / 2 ** 15) & 127) * 2 | 1;
    buffer[i+3] = Math.floor(t / 2 ** 7) & 255;
    buffer[i+4] = (t & 127) * 2 | 1;
  }
  let packets = 0;
  for (let i = 0; i + 188 <= buffer.length; i += 188) {
    if (buffer[i] !== 0x47 || !(buffer[i+1] & 0x40)) continue;
    const type = (buffer[i+3] >> 4) & 3;
    if (type !== 1 && type !== 3) continue;
    const j = i + 4 + (type === 3 ? 1 + buffer[i+4] : 0);
    if (j + 19 > i + 188 || buffer[j] || buffer[j+1] || buffer[j+2] !== 1 || buffer[j+3] < 0xe0 || buffer[j+3] > 0xef) continue;
    if (++packets !== 2) continue;
    const flags = buffer[j+7] >> 6;
    assert.ok(flags === 2 || flags === 3);
    writeTs(j+9);
    if (flags === 3) writeTs(j+14);
    return;
  }
  throw new Error('Fixture packet not found');
}
test('DTS recovery permits only known timestamp correction warnings', () => {
  assert.equal(isTimestampCorrection('[mpegts @ 0x1234] DTS 215600 < 216000 out of order'),true);
  assert.equal(isTimestampCorrection('[vost#0:0/copy @ 0xdead] Non-monotonic DTS; previous: 960, current: 956; changing to 960. This may result in incorrect timestamps in the output file.'),true);
  assert.equal(isTimestampCorrection('corrupt packet in stream'),false);
  assert.equal(isTimestampCorrection('Non-monotonic DTS; previous: 960, current: 956; Error submitting a packet to the muxer: Invalid argument'),false);
});
test('backward DTS fixture rejects unvalidated remux and preserves all source TS packets', async t => {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'uhf-dts-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const source = path.join(root,'source'), target = path.join(root,'target'), folder = path.join(source,'Timestamp_test');
  await fs.mkdir(folder,{recursive:true}); await fs.mkdir(target);
  const playlist = path.join(folder,'index.m3u8');
  execFileSync('ffmpeg',['-v','error','-f','lavfi','-i','testsrc2=size=160x120:rate=25','-t','4','-c:v','mpeg2video','-g','25','-bf','2','-f','hls','-hls_time','1','-hls_list_size','0',playlist]);
  const segment = path.join(folder,'index1.ts');
  const modified = await fs.readFile(segment);
  shiftSecondVideoPacket(modified,-4000);await fs.writeFile(segment,modified);
  const original = await completedPlaylist(folder);
  assert.throws(() => execFileSync('ffmpeg',['-v','error','-xerror','-i',playlist,'-map','0:v','-c','copy','-f','matroska',path.join(root,'strict.mkv')],{stdio:'pipe'}), error => /non.monoton/i.test(String(error.stderr)));
  const logs = [];
  const exporter = createPlexExporter({source,target,log: line=>logs.push(line), ...nativeFixture(playlist)});
  await exporter.scan();
  assert.equal(exporter.snapshot().plex_export_failed,1, logs.join('\n'));
  assert.match(exporter.snapshot().plex_export_last_error,/failed FFmpeg packet validation/);
  assert.equal(exporter.snapshot().plex_export_completed,0);
  assert.ok(logs.some(line=>line.includes('controlled DTS correction')));
  await assert.rejects(fs.stat(path.join(target,exportName('Timestamp_test','mkv'))),{code:'ENOENT'});
  const final=path.join(target,exportName('Timestamp_test','ts'));
  // Compare packet counts, rather than trusting successful process exit alone.
  const packets=Number(JSON.parse(execFileSync('ffprobe',['-v','error','-count_packets','-select_streams','v','-show_entries','stream=nb_read_packets','-of','json',final],{encoding:'utf8'})).streams[0].nb_read_packets);
  assert.equal(packets,100);
  assert.equal((await completedPlaylist(folder)).fingerprint,original.fingerprint);
});

test('level-prefixed warnings are classified, errors are rejected, and diagnostics do not expose private paths', () => {
  assert.equal(isTimestampCorrection('[hls @ 0x123] [warning] DTS 215600 < 216000 out of order'),true);
  assert.equal(isTimestampCorrection('[hls @ 0x123] [error] DTS 215600 < 216000 out of order'),false);
  assert.equal(isTimestampCorrection('[warning] Last message repeated 7 times'),false);
  assert.equal(summarizeRecoveryWarning('[mpegts @ 0x123] [warning] PES packet size mismatch'), 'PES packet size mismatch');
  assert.equal(summarizeRecoveryWarning('[h264 @ 0x123] [warning] non-existing PPS 0 referenced'), 'Missing video parameter set (PPS/SPS/VPS)');
  assert.equal(summarizeRecoveryWarning('Non-increasing DTS in stream 0'), 'Non-increasing media timestamps');
  const detailed = redactFFmpegDiagnostic('[h264 @ 0x123] non-existing PPS 0 referenced https://example.invalid/private?token=TOPSECRET /media/private.ts password=secret123');
  assert.match(detailed,/non-existing PPS 0 referenced/);
  assert.ok(!/TOPSECRET|example.invalid|private.ts|secret123/.test(detailed));
  const value = summarizeRecoveryWarning('[warning] Error reading https://example.invalid/private?token=TOPSECRET /media/private.ts');
  assert.ok(!value.includes('TOPSECRET') && !value.includes('private') && !value.includes('example.invalid'));
});

test('automatic recovery policies isolate review copies, publish warning-only best effort, and reject error-level output', async t => {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'uhf-policy-'));
  t.after(() => fs.rm(root,{recursive:true,force:true}));
  const source=path.join(root,'source'), folder=path.join(source,'Policy_test');
  await fs.mkdir(folder,{recursive:true});
  const playlist=path.join(folder,'index.m3u8');
  execFileSync('ffmpeg',['-v','error','-f','lavfi','-i','testsrc2=size=160x120:rate=25','-t','4','-c:v','mpeg2video','-g','25','-bf','2','-f','hls','-hls_time','1','-hls_list_size','0',playlist]);
  const segment=path.join(folder,'index1.ts'), bytes=await fs.readFile(segment);
  shiftSecondVideoPacket(bytes,-4000);await fs.writeFile(segment,bytes);
  const original=await completedPlaylist(folder);
  for (const [policy,severity,expectedPublish,expectedReview] of [
    ['strict','warning',false,false], ['review','warning',false,true],
    ['best_effort','warning',false,false], ['best_effort','error',false,true]
  ]) {
    const target=path.join(root,policy+'-'+severity);await fs.mkdir(target);
    let calls=0;
    const spawnProcess=(file,args,options)=>{
      calls++;
      return spawn(process.execPath,['-e', `
        const {spawnSync}=require('node:child_process');
        const result=spawnSync(process.argv[1],process.argv.slice(2),{maxBuffer:8*1024*1024});
        process.stdout.write(result.stdout||'');process.stderr.write(result.stderr||'');
        if(result.status===0&&process.argv.includes('repeat+level+warning')) process.stderr.write('[${severity}] Synthetic extra media diagnostic\\n');
        process.exit(result.status??1);
      `,'--',file,...args],options);
    };
    const logs=[];
    const exporter=createPlexExporter({source,target,recoveryPolicy:policy,tsFallback:false,spawnProcess,log:line=>logs.push(line),...nativeFixture(playlist)});
    await exporter.scan();
    const name=exportName('Policy_test','mkv');
    assert.equal(exporter.snapshot().plex_export_file_count,expectedPublish?1:0,logs.join('\n'));
    assert.equal(exporter.snapshot().plex_export_failed,expectedPublish?0:1);
    if(policy==='best_effort' && severity==='warning') assert.match(exporter.snapshot().plex_export_last_error,/failed FFmpeg packet validation/);
    const review=path.join(target+'-review',name);
    if (expectedReview) {
      assert.ok((await fs.stat(review)).size>0);
      const before=calls;
      await exporter.scan();
      assert.equal(calls,before,'Must not automatically retry existing review');
      assert.equal(exporter.snapshot().plex_export_file_count,0);
    } else await assert.rejects(fs.stat(review),{code:'ENOENT'});
    assert.equal((await completedPlaylist(folder)).fingerprint,original.fingerprint);
  }
});

test('native UHF single-file TS export copies exact bytes, never calls FFmpeg, and preserves segmented sources', async t => {
  const root = await fs.mkdtemp(path.join(tmpdir(),'uhf-native-ts-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const source=path.join(root,'source'),target=path.join(root,'target'),folder=path.join(source,'Native_recording');
  const older=path.join(source,'Old_recording');
  await fs.mkdir(folder,{recursive:true});await fs.mkdir(target);await fs.mkdir(older);
  const playlist=path.join(folder,'index.m3u8');
  execFileSync('ffmpeg',['-v','error','-f','lavfi','-i','testsrc2=size=160x120:rate=25','-t','3','-c:v','mpeg2video','-g','25','-hls_time','1','-hls_list_size','0','-hls_flags','single_file','-hls_segment_filename',path.join(folder,'index.ts'),'-f','hls',playlist]);
  const original=await completedPlaylist(folder);
  assert.equal(original.nativeTs,path.join(folder,'index.ts'));
  const originalBytes=await fs.readFile(original.nativeTs);
  await fs.writeFile(path.join(older,'segment.ts'),originalBytes);
  await fs.writeFile(path.join(older,'index.m3u8'),'#EXTM3U\n#EXTINF:3,\nsegment.ts\n#EXT-X-ENDLIST\n');
  const logs=[];
  const exporter=createPlexExporter({source,target,format:'ts',log:line=>logs.push(line),spawnProcess:()=>{throw new Error('FFmpeg must not run in native TS mode');}});
  await exporter.scan();
  const result=exporter.snapshot();
  assert.equal(result.plex_export_completed,1,logs.join('\n'));
  assert.equal(result.plex_export_failed,1);
  assert.equal(result.plex_export_file_count,1);
  assert.match(result.plex_export_last_error,/UHF Library single-file download/);
  const final=path.join(target,exportName('Native_recording','ts'));
  assert.deepEqual(await fs.readFile(final),originalBytes);
  assert.equal((await completedPlaylist(folder)).fingerprint,original.fingerprint);
  assert.equal((await fs.readdir(target)).length,1);
  // A partial byte-range playlist must not be accepted as native merged media.
  await fs.writeFile(playlist,'#EXTM3U\n#EXTINF:1,\n#EXT-X-BYTERANGE:188@0\nindex.ts\n#EXT-X-ENDLIST\n');
  assert.equal((await completedPlaylist(folder)).nativeTs,null);
});

test('native API exports older segments with ordinary authentication, checks completeness and preserves sources', async t => {
  const root=await fs.mkdtemp(path.join(tmpdir(),'uhf-native-api-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const source=path.join(root,'source'), target=path.join(root,'target'), folder=path.join(source,'Old_recording');
  await fs.mkdir(folder,{recursive:true}); await fs.mkdir(target);
  const playlist=path.join(folder,'index.m3u8');
  execFileSync('ffmpeg',['-v','error','-f','lavfi','-i','testsrc2=size=160x120:rate=25','-t','3','-c:v','mpeg2video','-g','25','-hls_time','1','-hls_list_size','0','-f','hls',playlist]);
  const original=await completedPlaylist(folder);
  const names=(await fs.readFile(playlist,'utf8')).split(/\r?\n/).filter(x=>x.endsWith('.ts'));
  const bytes=Buffer.concat(await Promise.all(names.map(x=>fs.readFile(path.join(folder,x)))));
  const final=path.join(target,exportName('Old_recording','ts'));
  let damaged=true, ambiguous=false, logout=0, log=[], useQuery=false;
  const nativeFetch=async (url,opts)=>{
    const u=new URL(url);
    assert.equal(u.origin,'http://127.0.0.1:8000');
    assert.equal(opts.redirect,'error');
    if(u.pathname==='/auth/password-login'){
      assert.equal(JSON.parse(opts.body).server_password,'test-local-password');
      return Response.json({id_token:'test-session'});
    }
    assert.equal(opts.headers.Authorization,'Bearer test-session');
    if(u.pathname==='/auth/logout'){logout++;return Response.json({});}
    if(u.pathname==='/dvr/recordings')return Response.json({recordings:[{id:'recording-id',file_path:playlist},...(ambiguous?[{id:'other',file_path:playlist}]:[])]});
    assert.equal(u.pathname,'/dvr/recordings/recording-id/download');
    if(useQuery&&!u.searchParams.has('token'))return new Response(null,{status:401});
    if(useQuery)assert.equal(u.searchParams.get('token'),'test-session');
    return new Response(damaged?bytes.subarray(0,bytes.length-188):bytes,{headers:{'content-type':'video/mp2t','content-length':String(bytes.length)}});
  };
  const exporter=createPlexExporter({source,target,format:'ts',nativePassword:'test-local-password',nativeFetch,log:x=>log.push(x),spawnProcess:()=>{throw new Error('No FFmpeg');}});
  await exporter.scan();
  assert.match(exporter.snapshot().plex_export_last_error,/incomplete media/);
  assert.deepEqual(await fs.readdir(target),[]);
  damaged=false;ambiguous=true;
  await exporter.scan();
  assert.match(exporter.snapshot().plex_export_last_error,/no unique library entry/);
  assert.deepEqual(await fs.readdir(target),[]);
  ambiguous=false;useQuery=true;
  await exporter.scan();
  assert.equal(exporter.snapshot().plex_export_completed,1,log.join('\n'));
  assert.equal(exporter.snapshot().plex_export_failed,0);
  assert.deepEqual(await fs.readFile(final),bytes);
  execFileSync('ffmpeg',['-v','error','-i',final,'-f','null','-']);
  assert.equal((await completedPlaylist(folder)).fingerprint,original.fingerprint);
  assert.equal(logout,3);
  assert.ok(!log.join(' ').includes('test-session')&&!log.join(' ').includes('test-local-password'));
  await exporter.scan();
  assert.equal(logout,3);
});

test('remux failure publishes validated native TS fallback once; manual scan retries and never overwrites', async t => {
  const root=await fs.mkdtemp(path.join(tmpdir(),'uhf-remux-fallback-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const source=path.join(root,'source'),target=path.join(root,'target'),folder=path.join(source,'Program');
  await fs.mkdir(folder,{recursive:true});await fs.mkdir(target);
  const playlist=path.join(folder,'index.m3u8');
  execFileSync('ffmpeg',['-v','error','-f','lavfi','-i','testsrc2=size=160x120:rate=25','-t','2','-c:v','mpeg2video','-g','25','-hls_time','1','-hls_list_size','0','-f','hls',playlist]);
  let calls=0, logs=[], fail=true;
  const activities=[];
  const spawnProcess=(file,args,opts)=>{
    calls++;
    if(args.includes('matroska')) {
      const input=args[args.indexOf('-i')+1];
      assert.match(input,/\.partial$/);
      assert.ok(!args.includes(playlist));
      if(fail)return spawn(process.execPath,['-e','console.error("unsupported codec https://private.invalid/?token=PRIVATESECRET");process.exit(1)'],opts);
    }
    return spawn(file,args,opts);
  };
  const exporter=createPlexExporter({source,target,format:'mkv',manual:true,diagnostics:true,...nativeFixture(playlist),spawnProcess,log:x=>logs.push(x),onActivity:(...event)=>activities.push(event)});
  await exporter.scan();
  const fallback=path.join(target,exportName('Program','ts'));
  const original=await fs.readFile(fallback);
  assert.equal(exporter.snapshot().plex_export_failed,1);
  assert.match(exporter.snapshot().plex_export_last_error,/TS fallback saved/);
  assert.deepEqual(activities.map(a=>a[0]),['conversion_fallback']);
  assert.equal(exporter.snapshot().plex_export_file_count,1);
  assert.equal(calls,1);
  assert.ok(logs.some(line=>line.includes('Plex FFmpeg diagnostic (initial remux): unsupported codec')));
  assert.ok(!logs.join(' ').includes('PRIVATESECRET'));
  await exporter.scan();
  assert.equal(calls,1,'automatic scan should not repeat a known fallback during this run');
  assert.deepEqual(activities.map(a=>a[0]),['conversion_fallback']);
  fail=false;
  await exporter.scan(true);
  assert.equal(exporter.snapshot().plex_export_completed,1,logs.join('\n'));
  assert.equal(exporter.snapshot().plex_export_failed,0);
  assert.equal(exporter.snapshot().plex_export_file_count,2);
  assert.deepEqual(await fs.readFile(fallback),original);
  assert.equal((await fs.readdir(target)).length,2);
  assert.deepEqual(activities.map(a=>a[0]),['conversion_fallback','conversion_completed']);
  const target2=path.join(root,'no-fallback');await fs.mkdir(target2);
  fail=true;
  const disabled=createPlexExporter({source,target:target2,format:'mkv',tsFallback:false,...nativeFixture(playlist),spawnProcess});
  await disabled.scan();
  assert.equal(disabled.snapshot().plex_export_failed,1);
  assert.deepEqual(await fs.readdir(target2),[]);
});

test('automatic MKV engine tries MKVToolNix first, checks output, and falls back to FFmpeg on a warning', async t=>{
  const root=await fs.mkdtemp(path.join(tmpdir(),'uhf-mkv-engine-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const source=path.join(root,'source'),folder=path.join(source,'Program');
  await fs.mkdir(folder,{recursive:true});
  const playlist=path.join(folder,'index.m3u8');
  execFileSync('ffmpeg',['-v','error','-f','lavfi','-i','testsrc2=size=160x120:rate=25','-t','2','-c:v','mpeg2video','-g','25','-hls_time','1','-hls_list_size','0','-f','hls',playlist]);
  for(const [engine,warning,expected] of [['auto',false,'mkv'],['auto',true,'mkv'],['mkvtoolnix',true,'ts'],['ffmpeg',false,'mkv']]){
    const target=path.join(root,engine+'-'+warning);await fs.mkdir(target);
    const calls=[];
    const spy=(file,args,opts)=>{
      calls.push([file,...args]);
      if(file==='fixture-mkvmerge'){
        assert.deepEqual(args.slice(0,2),['--gui-mode','-o']);
        if(warning)return spawn(process.execPath,['-e','console.log("#GUI#warning synthetic warning");process.exit(1)'],opts);
        // Use FFmpeg only to synthesize a valid test result, not as the
        // production MKVToolNix implementation.
        return spawn(process.execPath,['-e',`
          const {spawnSync}=require('node:child_process');
          const r=spawnSync('ffmpeg',['-v','error','-f','mpegts','-i',process.argv[1],'-map','0:v','-map','0:a?','-c','copy','-f','matroska',process.argv[2]]);
          console.log('#GUI#progress 100%');process.exit(r.status??1);
        `,'--',args[3],args[2]],opts);
      }
      return spawn(file,args,opts);
    };
    const exporter=createPlexExporter({source,target,format:'mkv',mkvmergePath:'fixture-mkvmerge',mkvEngine:engine,...nativeFixture(playlist),spawnProcess:spy});
    await exporter.scan();
    assert.deepEqual(await fs.readdir(target),[exportName('Program',expected)]);
    assert.equal(calls[0][0],engine==='ffmpeg'?'ffmpeg':'fixture-mkvmerge');
    assert.equal(calls.some(c=>c[0]==='ffmpeg'&&c.includes('matroska')),engine==='ffmpeg'||(engine==='auto'&&warning));
    if(expected==='mkv') assert.equal(exporter.snapshot().plex_export_failed,0);
    else assert.match(exporter.snapshot().plex_export_last_error,/MKVToolNix reported warnings/);
  }
});

let hasMkvToolNix=false;
try{execFileSync('mkvmerge',['--version'],{stdio:'ignore'});hasMkvToolNix=true;}catch{}
test('real MKVToolNix remuxes H264/AAC TS and retains both streams',{skip:!hasMkvToolNix},async t=>{
  const root=await fs.mkdtemp(path.join(tmpdir(),'uhf-real-mkv-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const source=path.join(root,'source'),folder=path.join(source,'Programme'),target=path.join(root,'target');
  await fs.mkdir(folder,{recursive:true});await fs.mkdir(target);
  const input=path.join(folder,'index.ts'),playlist=path.join(folder,'index.m3u8');
  execFileSync('ffmpeg',['-v','error','-f','lavfi','-i','testsrc2=size=160x120:rate=25','-f','lavfi','-i','anullsrc=r=48000:cl=stereo','-t','3','-c:v','libx264','-g','25','-c:a','aac','-f','mpegts',input]);
  await fs.writeFile(playlist,'#EXTM3U\n#EXTINF:3,\nindex.ts\n#EXT-X-ENDLIST\n');
  const exporter=createPlexExporter({source,target,format:'mkv',mkvmergePath:'mkvmerge',mkvEngine:'mkvtoolnix',log:console.log});
  await exporter.scan();
  assert.equal(exporter.snapshot().plex_export_failed,0,exporter.snapshot().plex_export_last_error);
  const final=path.join(target,exportName('Programme','mkv'));
  const codecs=JSON.parse(execFileSync('ffprobe',['-v','error','-show_entries','stream=codec_name','-of','json',final],{encoding:'utf8'})).streams.map(s=>s.codec_name);
  assert.deepEqual(codecs.sort(),['aac','h264']);
  execFileSync('ffmpeg',['-v','error','-xerror','-i',final,'-f','null','-']);
});

test('MP4 failure retries via validated temporary MKV without encoding and cleans up even on failure',async t=>{
  const root=await fs.mkdtemp(path.join(tmpdir(),'uhf-mp4-via-mkv-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const source=path.join(root,'source'),folder=path.join(source,'Programme');
  await fs.mkdir(folder,{recursive:true});
  const playlist=path.join(folder,'index.m3u8');
  execFileSync('ffmpeg',['-v','error','-f','lavfi','-i','testsrc2=size=160x120:rate=25','-t','2','-c:v','mpeg2video','-g','25','-hls_time','1','-hls_list_size','0','-f','hls',playlist]);
  const original=await completedPlaylist(folder);
  for(const failFinal of [false,true]){
    const target=path.join(root,'output-'+failFinal);await fs.mkdir(target);
    const calls=[],logs=[];
    const spy=(file,args,opts)=>{
      calls.push([file,...args]);
      if(file==='fixture-mkvmerge'){
        return spawn('ffmpeg',['-v','error','-f','mpegts','-i',args[3],'-map','0:v','-map','0:a?','-c','copy','-f','matroska',args[2]],opts);
      }
      if(args.includes('mp4')){
        assert.ok(args.includes('copy'));
        if(args.includes('mpegts')||failFinal)return spawn(process.execPath,['-e','console.error("Non-monotonic DTS");process.exit(1)'],opts);
      }
      return spawn(file,args,opts);
    };
    const exporter=createPlexExporter({source,target,format:'mp4',mkvmergePath:'fixture-mkvmerge',mp4MkvRecovery:true,...nativeFixture(playlist),spawnProcess:spy,log:x=>logs.push(x)});
    await exporter.scan();
    assert.equal(calls.filter(c=>c[0]==='fixture-mkvmerge').length,1);
    assert.equal(calls.filter(c=>c[0]==='ffmpeg'&&c.includes('mp4')&&c.includes('matroska')).length,1,logs.join('\n'));
    assert.deepEqual(await fs.readdir(target),[exportName('Programme',failFinal?'ts':'mp4')]);
    if(failFinal)assert.match(exporter.snapshot().plex_export_last_error,/MKV intermediate:.*TS fallback saved/);
    else{
      assert.equal(exporter.snapshot().plex_export_failed,0,logs.join('\n'));
      execFileSync('ffmpeg',['-v','error','-i',path.join(target,exportName('Programme','mp4')),'-f','null','-']);
    }
    assert.equal((await completedPlaylist(folder)).fingerprint,original.fingerprint);
  }
});

test('MP4 direct DTS recovery uses 50ms TS threshold without intermediate or re-encoding',async t=>{
  const root=await fs.mkdtemp(path.join(tmpdir(),'uhf-mp4-direct-repair-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const source=path.join(root,'source'),folder=path.join(source,'Programme'),target=path.join(root,'target');
  await fs.mkdir(folder,{recursive:true});await fs.mkdir(target);
  const input=path.join(folder,'index.ts'),playlist=path.join(folder,'index.m3u8');
  execFileSync('ffmpeg',['-v','error','-f','lavfi','-i','testsrc2=size=160x120:rate=25','-f','lavfi','-i','anullsrc=r=48000:cl=stereo','-t','5','-c:v','libx264','-g','25','-c:a','aac','-f','mpegts',input]);
  const buf=await fs.readFile(input);
  let count=0;
  function shift(k){
    const v=((buf[k]>>1)&7)*2**30+buf[k+1]*2**22+(buf[k+2]>>1)*2**15+buf[k+3]*2**7+(buf[k+4]>>1);
    const n=(v-25000+2**33)%2**33;
    buf[k]=(buf[k]&0xf0)|((Math.floor(n/2**30)&7)*2)|1;
    buf[k+1]=Math.floor(n/2**22)&255;buf[k+2]=((Math.floor(n/2**15)&127)*2)|1;buf[k+3]=Math.floor(n/2**7)&255;buf[k+4]=(n&127)*2|1;
  }
  for(let i=0;i<buf.length;i+=188){
    if(buf[i]!==0x47||!(buf[i+1]&0x40))continue;
    const type=(buf[i+3]>>4)&3;
    if(type!==1&&type!==3)continue;
    const j=i+4+(type===3?1+buf[i+4]:0);
    if(j+19>i+188||buf[j]||buf[j+1]||buf[j+2]!==1||buf[j+3]<0xc0||buf[j+3]>0xdf)continue;
    const flags=buf[j+7]>>6;
    if(flags!==2&&flags!==3)continue;
    if(++count!==2&&count!==3)continue;
    shift(j+9);if(flags===3)shift(j+14);
  }
  assert.ok(count>=3);
  await fs.writeFile(input,buf);
  await fs.writeFile(playlist,'#EXTM3U\n#EXTINF:5,\nindex.ts\n#EXT-X-ENDLIST\n');
  const calls=[];
  const spy=(file,args,opts)=>{
    calls.push([file,...args]);
    assert.equal(file,'ffmpeg');
    if(args.includes('mp4')&&!args.includes('-dts_delta_threshold'))return spawn(process.execPath,['-e','console.error("Non-monotonic DTS");process.exit(1)'],opts);
    return spawn(file,args,opts);
  };
  const exporter=createPlexExporter({source,target,format:'mp4',mkvmergePath:'unused',spawnProcess:spy});
  await exporter.scan();
  assert.equal(exporter.snapshot().plex_export_failed,0,exporter.snapshot().plex_export_last_error);
  const retry=calls.find(c=>c.includes('-dts_delta_threshold'));
  assert.ok(retry.indexOf('-dts_delta_threshold')<retry.indexOf('-i'));
  assert.equal(retry[retry.indexOf('-dts_delta_threshold')+1],'0.05');
  assert.ok(retry.includes('copy'));
  const final=path.join(target,exportName('Programme','mp4'));
  const streams=JSON.parse(execFileSync('ffprobe',['-v','error','-show_entries','stream=codec_name,nb_frames,duration','-of','json',final],{encoding:'utf8'})).streams;
  assert.equal(streams[0].codec_name,'h264');assert.equal(Number(streams[0].nb_frames),125);
  assert.equal(streams[1].codec_name,'aac');assert.ok(Math.abs(Number(streams[0].duration)-Number(streams[1].duration))<0.1);
  const result=execFileSync('ffmpeg',['-v','error','-xerror','-i',final,'-f','null','-'],{stdio:['ignore','pipe','pipe']});
  assert.deepEqual(await fs.readdir(target),[exportName('Programme','mp4')]);
});

test('space reserve defers completed recordings without touching media, then resumes automatically', async t => {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'uhf-reserve-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const source = path.join(root,'source'), target = path.join(root,'target'), folder = path.join(source,'Ready');
  await fs.mkdir(folder,{recursive:true}); await fs.mkdir(target);
  const ts = Buffer.alloc(188 * 3);
  for (let i=0;i<ts.length;i+=188) ts[i]=0x47;
  await fs.writeFile(path.join(folder,'index.ts'),ts);
  await fs.writeFile(path.join(folder,'index.m3u8'),'#EXTM3U\n#EXTINF:3,\nindex.ts\n#EXT-X-ENDLIST\n');
  const before = (await completedPlaylist(folder)).fingerprint;
  let free = 2n * 1024n ** 3n;
  const logs=[], events=[];
  const exporter=createPlexExporter({source,target,format:'ts',minFreeGiB:2,
    statfs:async () => ({bavail:free,bsize:1n,blocks:10n*1024n**3n,bfree:free}),
    log:message=>logs.push(message),onActivity:(...args)=>events.push(args)});
  await exporter.scan();
  let status=exporter.snapshot();
  assert.equal(status.plex_export_storage_status,'low');
  assert.equal(status.plex_export_deferred,1);
  assert.equal(status.plex_export_failed,0);
  assert.equal(status.plex_export_status,'error'); // existing HA alert
  assert.equal(status.plex_export_free_gib,2);
  assert.ok(status.plex_export_required_free_gib>2);
  assert.equal(status.plex_export_reserve_gib,2);
  assert.ok(status.plex_export_last_scan_started && status.plex_export_last_scan_finished);
  assert.deepEqual(await fs.readdir(target),[]);
  assert.deepEqual(events,[]);
  await exporter.scan();
  assert.equal(logs.filter(x=>x.includes('deferred (insufficient')).length,1);
  free=4n*1024n**3n;
  await exporter.scan();
  status=exporter.snapshot();
  assert.equal(status.plex_export_status,'idle');
  assert.equal(status.plex_export_storage_status,'ok');
  assert.equal(status.plex_export_deferred,0);
  assert.equal(status.plex_export_required_free_gib,null);
  assert.equal(status.plex_export_completed,1);
  assert.equal(status.plex_export_failed,0);
  assert.equal(events[0][0],'conversion_completed');
  assert.deepEqual(await fs.readFile(path.join(target,exportName('Ready','ts'))),ts);
  assert.equal((await completedPlaylist(folder)).fingerprint,before);
});

test('capacity errors and temporary files are reported independently without deleting them', async t=>{
  const root=await fs.mkdtemp(path.join(tmpdir(),'uhf-temps-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const source=path.join(root,'source'),target=path.join(root,'target');
  await fs.mkdir(source); await fs.mkdir(target);
  const partial='.uhf-export-12345678-1234-4abc-8abc-123456789abc.partial';
  await fs.writeFile(path.join(target,partial),'leftover');
  await fs.writeFile(path.join(target,'.uhf-export-other.partial'),'unrecognized');
  await fs.symlink(partial,path.join(target,'.uhf-export-12345678-1234-4abc-8abc-123456789abd.partial'));
  const exporter=createPlexExporter({source,target,statfs:async()=>{throw Error('storage unavailable')}});
  await exporter.refreshLibrary();
  const status=exporter.snapshot();
  assert.equal(status.plex_export_free_gib,null);
  assert.equal(status.plex_export_storage_status,'error');
  assert.equal(status.plex_export_inventory_status,'ok');
  assert.equal(status.plex_export_temporary_count,1);
  assert.equal(status.plex_export_file_count,0);
  assert.equal(await fs.readFile(path.join(target,partial),'utf8'),'leftover');
  assert.equal((await fs.readdir(target)).length,3);
});
