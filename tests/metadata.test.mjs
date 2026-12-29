import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { parseGuide, recordingQuery, episodeNumber, xmlTime, createMetadataResolver, buildEpgUrl, filenameStartTime } from '../uhf_server/metadata.mjs';
import { createPlexExporter, exportName } from '../uhf_server/plex-export.mjs';
const source='/media/uhf',folder=source+'/Gold_Rush_2026';
const rec={id:'gold',name:'Gold Rush',channel_name:'Discovery HD',start_time:'2026-12-26T17:58:00Z',duration_seconds:4020,file_path:folder+'/index.m3u8',stream_url:'http://private.invalid/secret'};
const xml=(programmes,channels='<channel id="discovery"><display-name>Discovery</display-name></channel>')=>'<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE tv SYSTEM "xmltv.dtd"><tv>'+channels+programmes+'</tv>';
const programme=(body='')=>'<programme start="20261226180000 +0000" stop="20261226190000 +0000" channel="discovery"><title>Gold Rush</title>'+body+'</programme>';
async function parse(body,rows=[rec],channels){return [...(await parseGuide(new Response(xml(body,channels)).body,rows.map(r=>recordingQuery(r,source)))).values()];}
test('separate guide fields build encoded provider URL and preserve legacy compatibility',()=>{
  const options={plex_metadata_epg_server:'http://provider.invalid:8080/',plex_metadata_epg_username:'user+ name&',plex_metadata_epg_password:'p@ss?word#= +%',plex_metadata_epg_url:'https://legacy.invalid/custom.xml'};
  const url=new URL(buildEpgUrl(options));
  assert.equal(url.origin,'http://provider.invalid:8080');
  assert.equal(url.pathname,'/xmltv.php');
  assert.equal(url.searchParams.get('username'),options.plex_metadata_epg_username);
  assert.equal(url.searchParams.get('password'),options.plex_metadata_epg_password);
  assert.equal([...url.searchParams].length,2);
  for(const server of ['https://provider.invalid/base','https://provider.invalid/base/','https://provider.invalid/base/xmltv.php']){
    const result=new URL(buildEpgUrl({...options,plex_metadata_epg_server:server}));
    assert.equal(result.pathname,'/base/xmltv.php');
  }
  assert.equal(buildEpgUrl({plex_metadata_epg_url:options.plex_metadata_epg_url}),options.plex_metadata_epg_url);
  assert.equal(buildEpgUrl({}), '');
  for(const server of ['ftp://provider.invalid','http://user:secret@provider.invalid','https://provider.invalid?other=1','https://provider.invalid#fragment','provider.invalid','']){
    assert.throws(()=>buildEpgUrl({...options,plex_metadata_epg_server:server}),{message:'Invalid or incomplete XMLTV provider settings.'});
  }
  assert.throws(()=>buildEpgUrl({...options,plex_metadata_epg_password:''}),/Invalid or incomplete/);
  assert.throws(()=>buildEpgUrl({plex_metadata_epg_username:'new-user',plex_metadata_epg_url:options.plex_metadata_epg_url}),/Invalid or incomplete/);
});
test('recording start label supports winter, summer, naive timestamps and native TS paths',async()=>{
  assert.equal(filenameStartTime('2026-12-29T10:00:00Z','Europe/London'),'2026.12.29 10-00');
  assert.equal(filenameStartTime('2026-07-01T10:00:00Z','Europe/London'),'2026.07.01 11-00');
  assert.equal(filenameStartTime('2026-12-29T10:00:00','Europe/London'),'2026.12.29 10-00');
  assert.equal(filenameStartTime('2026-02-30T10:00:00Z','Europe/London'),'');
  const native={...rec,file_path:folder+'/index.ts'};
  assert.equal(recordingQuery(native,source).folder,folder);
  const resolver=createMetadataResolver({source,password:'test',episodeNaming:false,includeStartTime:true,timeZone:'Europe/London',nativeFetch:nativeFixture([native],[]),metadataFetch:async()=>{throw Error('metadata disabled')}});
  assert.deepEqual(await resolver()(folder),{title:'Gold Rush',startLabel:'2026.12.26 17-58',source:'UHF'});
});
test('XMLTV matches exact title, unique channel and UK winter recording time including padding',async()=>{
  assert.deepEqual(await parse(programme('<episode-num system="xmltv_ns">10.5.</episode-num><sub-title>Test &amp; ice</sub-title>')),[{number:{season:11,number:6},subtitle:'Test & ice'}]);
  assert.equal(xmlTime('20261226190000 +0100'),Date.parse('2026-12-26T18:00:00Z'));
  assert.equal(xmlTime('20260230180000 +0000'),null);
  assert.deepEqual(episodeNumber('onscreen','S11E06'),{season:11,number:6});
  assert.equal(episodeNumber('xmltv_ns','10.5.0/2'),null);
  assert.deepEqual(await parse(programme('<episode-num system="onscreen">S11E06</episode-num>'),[{...rec,start_time:'2026-12-26T17:58:00'}]),[]);
  assert.deepEqual(await parse(programme('<episode-num system="onscreen">S11E06</episode-num>'),[{...rec,channel_name:'Discovery +1'}]),[]);
  assert.deepEqual(await parse(programme('<episode-num system="onscreen">S11E06</episode-num>'),[{...rec,start_time:'2026-12-26T20:58:00Z'}]),[]);
  assert.deepEqual(await parse(programme('<episode-num system="onscreen">S11E06</episode-num>')+programme('<episode-num system="onscreen">S11E07</episode-num>')),[]);
  assert.deepEqual(await parse(programme('<episode-num system="onscreen">S11E06</episode-num><episode-num system="xmltv_ns">10.6.</episode-num>')),[]);
  assert.deepEqual(await parse(programme('<episode-num system="onscreen">S11E06</episode-num>'),[rec],'<channel id="discovery"><display-name>Discovery</display-name></channel><channel id="other"><display-name>Discovery</display-name></channel>'),[]);
  await assert.rejects(parseGuide(new Response('<!DOCTYPE tv [<!ENTITY x "test">]><tv/>').body,[]));
});
function nativeFixture(rows,calls){
  return async(url,opts)=>{
    calls.push(url);
    if(url.endsWith('/auth/password-login'))return Response.json({id_token:'fake-token'});
    assert.equal(opts.headers.Authorization,'Bearer fake-token');
    if(url.endsWith('/auth/logout'))return new Response(null,{status:204});
    assert.ok(url.endsWith('/dvr/recordings'));return Response.json(rows);
  };
}
test('lazy resolver caches XMLTV, never passes guide credentials to TVmaze, fallback requires unique exact subtitle',async()=>{
  const calls=[],metadataCalls=[];
  const resolve=createMetadataResolver({source,password:'local-secret',epgUrl:'https://guide.invalid/xmltv.php?username=TEST&password=PRIVATE',nativeFetch:nativeFixture([rec],calls),metadataFetch:async(url,opts)=>{
    metadataCalls.push(url);assert.equal(opts.redirect,'error');assert.ok(!opts.headers.Authorization);
    if(url.startsWith('https://guide.invalid/'))return new Response(xml(programme('<sub-title>Unique Episode</sub-title>')));
    assert.ok(!url.includes('PRIVATE')&&!url.includes('secret'));
    if(url.includes('/search/shows'))return Response.json([{show:{id:1,name:'Gold Rush'}}]);
    return Response.json([{name:'Unique Episode',season:11,number:6},{name:'Other',season:11,number:7}]);
  }});
  const first=resolve();assert.equal(calls.length,0);
  const expected={title:'Gold Rush',season:11,number:6,source:'TVmaze'};
  assert.deepEqual(await first(folder),expected);
  assert.deepEqual(await first(folder),expected);
  assert.deepEqual(await resolve()(folder),expected);
  assert.equal(metadataCalls.length,3);
  const noGuide=createMetadataResolver({source,password:'local-secret',nativeFetch:nativeFixture([rec],[]),metadataFetch:async()=>{throw Error('must not guess from original air date')}});
  assert.equal(await noGuide()(folder),null);
});
test('confirmed export name persists across restart, conversion format and deletion; existing exports stay unchanged',async t=>{
  const root=await fs.mkdtemp(path.join(tmpdir(),'uhf-meta-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const source=path.join(root,'source'),target=path.join(root,'target'),names=path.join(root,'names'),folder=path.join(source,'Gold_Rush_2026'),old=path.join(source,'Old_recording');
  await fs.mkdir(folder,{recursive:true});await fs.mkdir(old);await fs.mkdir(target);await fs.mkdir(names);
  for(const dir of [folder,old]){
    execFileSync('ffmpeg',['-v','error','-f','lavfi','-i','color=size=160x120:rate=25','-t','2','-c:v','mpeg2video','-f','mpegts',path.join(dir,'index.ts')]);
    const size=(await fs.stat(path.join(dir,'index.ts'))).size;
    await fs.writeFile(path.join(dir,'index.m3u8'),'#EXTM3U\n#EXT-X-VERSION:4\n#EXTINF:2,\n#EXT-X-BYTERANGE:'+size+'@0\nindex.ts\n#EXT-X-ENDLIST\n');
  }
  const legacy=exportName('Old_recording','ts');
  await fs.writeFile(path.join(target,legacy),'existing');
  const opts={source,target,format:'ts',namingDirectory:names,suppressionPath:path.join(root,'suppressed.json')};
  let lookups=0;
  const exporter=createPlexExporter({...opts,metadataResolver:()=>async dir=>{lookups++;assert.equal(dir,folder);return {title:'Gold Rush',season:11,number:6,startLabel:'2026.12.26 17-58',source:'XMLTV'}}});
  await exporter.scan();
  assert.equal(exporter.snapshot().plex_export_failed,0);
  assert.equal(lookups,1);
  const exported=(await fs.readdir(target)).find(n=>n.startsWith('Gold Rush - S11E06'));
  assert.ok(exported.includes('(2026.12.26 17-58)'));
  await createPlexExporter({...opts,format:'mkv'}).scan();
  const restarted=createPlexExporter(opts);
  await restarted.scan();
  const rows=[{id:'gold',name:'Gold Rush',file_path:path.join(folder,'index.m3u8')}];
  const listed=(await restarted.manage(rows)).recordings[0];
  assert.equal(listed.exports.length,2);
  assert.ok(listed.exports.every(e=>e.name.startsWith('Gold Rush - S11E06')));
  assert.equal((await restarted.manage(rows,{action:'delete_exports',id:'gold'})).status,200);
  assert.ok(await fs.stat(path.join(folder,'index.ts')));
  assert.ok(await fs.stat(path.join(target,legacy)));
  await restarted.scan();
  assert.equal((await restarted.manage(rows)).recordings[0].exports.length,0);
});

test('date and time fallback names are recognized after restart, without an episode number',async t=>{
  const root=await fs.mkdtemp(path.join(tmpdir(),'uhf-time-name-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const source=path.join(root,'source'),target=path.join(root,'target'),names=path.join(root,'names'),folder=path.join(source,'Programme_2026');
  await fs.mkdir(folder,{recursive:true});await fs.mkdir(target);await fs.mkdir(names);
  execFileSync('ffmpeg',['-v','error','-f','lavfi','-i','color=size=160x120:rate=25','-t','2','-c:v','mpeg2video','-f','mpegts',path.join(folder,'index.ts')]);
  const size=(await fs.stat(path.join(folder,'index.ts'))).size;
  await fs.writeFile(path.join(folder,'index.m3u8'),'#EXTM3U\n#EXT-X-VERSION:4\n#EXTINF:2,\n#EXT-X-BYTERANGE:'+size+'@0\nindex.ts\n#EXT-X-ENDLIST\n');
  const opts={source,target,format:'ts',namingDirectory:names,suppressionPath:path.join(root,'suppressed.json')};
  const exporter=createPlexExporter({...opts,metadataResolver:()=>async()=>({title:'Programme',startLabel:'2026.12.29 10-00',source:'UHF'})});
  await exporter.scan();
  assert.equal(exporter.snapshot().plex_export_failed,0);
  const [name]=await fs.readdir(target);
  assert.match(name,/^Programme 2026\.12\.29 10-00 \[[a-f0-9]{10}\]\.ts$/);
  const restart=createPlexExporter(opts);
  await restart.scan();
  assert.deepEqual(await fs.readdir(target),[name]);
  const listing=await restart.manage([{id:'1',name:'Programme',file_path:path.join(folder,'index.ts')}]);
  assert.equal(listing.recordings[0].exports[0].name,name);
});
