import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { summarizeRecordings, fetchRecordings, createActivity, diagnosticReport } from '../uhf_server/activity.mjs';

const row=(id,status,extra={})=>({id,status,title:'Test Show',channel_name:'Test Channel',start_time:'2026-12-31T12:00:00Z',duration_seconds:120,...extra});
const response=body=>new Response(JSON.stringify(body),{headers:{'Content-Type':'application/json'}});
test('only explicit statuses and complete matching broadcast details are counted',()=>{
  const s=summarizeRecordings([row(1,'scheduled'),row(2,'recording'),row(3,'completed'),row(4,'FAILED'),row(5,'stopped'),row(6,'unknown'),row(7,'scheduled',{start_time:'2026-12-31T12:00:00'}),row(8,'cancelled'),row(9,'scheduled'),row(9,'completed'),{status:'completed'}]);
  assert.deepEqual(s.counts,{scheduled:2,recording:1,completed:1,failed:1,stopped:1,cancelled:1,unknown:4});
  assert.equal(s.duplicates.length,1);
  assert.equal(s.duplicates[0].count,5);
  assert.equal(s.active[0].title,'Test Show');
  assert.equal(s.upcoming.length,2);
  assert.equal(s.recent.length,3);
  assert.throws(()=>summarizeRecordings({wrong:[]}));
  assert.equal(summarizeRecordings({recordings:[]}).counts.completed,0);
  assert.equal(summarizeRecordings([row(1,'recording',{title:'https://secret.invalid?password=hidden'})]).active[0].title,'Unnamed recording');
});
test('native monitoring logs in, fetches read-only list and logs out, including failed list request',async()=>{
  for(const fail of [false,true]){
    const calls=[];
    const nativeFetch=async(url,opts)=>{
      calls.push([new URL(url).pathname,opts.method||'GET',opts.headers.Authorization]);
      if(url.endsWith('/auth/password-login'))return response({id_token:'synthetic'});
      if(url.endsWith('/dvr/recordings'))return fail?new Response('',{status:503}):response([]);
      return response({});
    };
    if(fail)await assert.rejects(fetchRecordings({password:'local-test',nativeFetch}));
    else assert.deepEqual(await fetchRecordings({password:'local-test',nativeFetch}),[]);
    assert.deepEqual(calls,[['/auth/password-login','POST',undefined],['/dvr/recordings','GET','Bearer synthetic'],['/auth/logout','POST','Bearer synthetic']]);
  }
});
test('activity history seeds quietly, records transitions and actual conversion events, persists across restart',async t=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'activity-'));t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  const file=path.join(dir,'history.json');let list=[row(1,'completed'),row(2,'recording')], unavailable=false, now=Date.now();
  const nativeFetch=async url=>{
    if(url.endsWith('/auth/password-login'))return response({id_token:'synthetic'});
    if(url.endsWith('/dvr/recordings'))return unavailable?new Response('',{status:503}):response(list);
    return response({});
  };
  const opts={file,password:'local-test',nativeFetch,now:()=>now};
  let a=await createActivity(opts);await a.refresh();
  assert.equal(a.snapshot().activity_sequence,0);
  list=[row(1,'completed'),row(2,'completed'),row(3,'scheduled')];await a.refresh();
  assert.equal(a.snapshot().activity_sequence,1);
  a.conversion('conversion_fallback','file|mp4','Test file');a.conversion('conversion_fallback','file|mp4','Test file');
  a.conversion('conversion_completed','file|mp4','Test file');
  await a.flush();
  assert.deepEqual(a.snapshot().activity_history.map(e=>e.kind),['recording_completed','conversion_fallback','conversion_completed']);
  await a.stop();a=await createActivity(opts);
  await a.refresh();assert.equal(a.snapshot().activity_sequence,3);
  list=[row(1,'completed'),row(2,'completed'),row(3,'failed')];await a.refresh();
  assert.equal(a.snapshot().activity_history.at(-1).kind,'recording_failed');
  unavailable=true;await a.refresh();assert.equal(a.snapshot().recording_api_status,'error');assert.equal(a.snapshot().recording_active_count,null);
  unavailable=false;await a.refresh();assert.equal(a.snapshot().recording_api_status,'ok');assert.equal(a.snapshot().activity_sequence,4);
  now+=181000;assert.equal(a.snapshot().recording_api_status,'error');assert.equal(a.snapshot().recording_upcoming_count,null);
  await a.stop();
});
test('corrupt history is preserved, diagnostics exclude private data',async t=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'activity-'));t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  const file=path.join(dir,'history.json');await fs.writeFile(file,'invalid');
  const a=await createActivity({file,password:'secret'});
  a.conversion('conversion_completed','x','x');await a.flush();
  assert.equal(a.snapshot().activity_history_status,'error');
  assert.equal(await fs.readFile(file,'utf8'),'invalid');
  const report=diagnosticReport({status:'online',server_password:'secret',recordings_directory:'/private',activity_history:[{title:'private show'}],plex_export_last_error:'private text'},{enabled:true,last_authorized_request:null,last_rejected_request:null,password:'secret'});
  assert.equal(report.status,'online');
  assert.doesNotMatch(JSON.stringify(report),/secret|private/);
});
