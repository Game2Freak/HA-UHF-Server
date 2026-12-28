import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { completedPlaylist, createPlexExporter, exportName, assertSeparate, listExports } from './plex-export.mjs';

test('only complete local unencrypted playlists are eligible', async t => {
  const dir = await fs.mkdtemp(path.join(tmpdir(), 'uhf-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const playlist = path.join(dir, 'index.m3u8');
  await fs.writeFile(path.join(dir, 'segment.ts'), 'test');
  await fs.writeFile(playlist, '#EXTM3U\n#EXTINF:2,\nsegment.ts\n');
  assert.equal(await completedPlaylist(dir), null);
  await fs.appendFile(playlist, '#EXT-X-ENDLIST\n');
  assert.equal((await completedPlaylist(dir)).bytes, 4);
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
    const exporter = createPlexExporter({ source, target, format, log: console.log });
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
