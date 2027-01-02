import { promises as fs } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';

const MAX_ROWS = 5000, MAX_HISTORY = 100, MAX_RECENT = 20, MAX_BYTES = 8 * 1024 * 1024;
const KINDS = new Set(['recording_completed','recording_failed','recording_stopped','conversion_completed','conversion_failed','conversion_fallback']);
const STATES = {
  scheduled:'scheduled', pending:'scheduled', recording:'recording', in_progress:'recording',
  completed:'completed', finished:'completed', failed:'failed', error:'failed',
  stopped:'stopped', interrupted:'stopped', cancelled:'cancelled', canceled:'cancelled'
};
const hash = value => createHash('sha256').update(value).digest('hex').slice(0,32);
const clock = value => typeof value === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/i.test(value) &&
  Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : null;
const text = (value, fallback='') => {
  if (typeof value !== 'string' || /(?:https?:\/\/|[?&](?:username|password|token)=|bearer\s)/i.test(value)) return fallback;
  return value.replace(/[\p{Cc}\p{Cf}]/gu,' ').replace(/\s+/g,' ').trim().slice(0,180) || fallback;
};
const normalize = value => value.toLowerCase().normalize('NFKC').replace(/\s+/g,' ').trim();

export function summarizeRecordings(payload) {
  const input = Array.isArray(payload) ? payload : payload?.recordings;
  if (!Array.isArray(input) || input.length > MAX_ROWS) throw Error('Unsupported recording response');
  const rows = [], ids = new Set(), repeated = new Set();
  for (const item of input) {
    if (!item || !['string','number'].includes(typeof item.id) || !String(item.id) || String(item.id).length > 256) continue;
    const id = hash(String(item.id));
    if (ids.has(id)) repeated.add(id);
    ids.add(id);
    const raw = typeof item.status === 'string' ? item.status.toLowerCase().replace(/[ -]/g,'_') : '';
    const state = Object.hasOwn(STATES,raw) ? STATES[raw] : 'unknown';
    const title = text(item.title) || text(item.name) || text(item.programme_title,'Unnamed recording');
    const channel = text(item.channel_name) || text(item.channel?.name) || text(item.channel);
    const start = clock(item.start_time);
    const duration = Number.isFinite(item.duration_seconds) && item.duration_seconds > 0 && item.duration_seconds <= 86400 ? item.duration_seconds : null;
    rows.push({id,state,title,channel,start,duration});
  }
  const valid = rows.filter(row=>!repeated.has(row.id));
  const counts = {scheduled:0,recording:0,completed:0,failed:0,stopped:0,cancelled:0,unknown:input.length-valid.length};
  const groups = new Map();
  for (const row of valid) {
    counts[row.state]++;
    // Exact title, channel, qualified start and duration only; never delete or
    // cancel based on this heuristic. Cancelled and unknown rows do not qualify.
    if (!['cancelled','unknown'].includes(row.state) && row.title!=='Unnamed recording' && row.channel && row.start && row.duration) {
      const key = JSON.stringify([normalize(row.title),normalize(row.channel),row.start,row.duration]);
      const group = groups.get(key) || [];
      group.push(row); groups.set(key,group);
    }
  }
  const duplicates = [...groups.values()].filter(group=>group.length>1).map(group=>({
    title:group[0].title,channel:group[0].channel,start:group[0].start,count:group.length
  }));
  const summary = row => ({title:row.title,channel:row.channel,start:row.start,duration_seconds:row.duration,status:row.state});
  const asc = (a,b)=>(a.start||'9999').localeCompare(b.start||'9999');
  const desc = (a,b)=>(b.start||'').localeCompare(a.start||'');
  return {rows:valid, counts, duplicates, active:valid.filter(r=>r.state==='recording').sort(asc).slice(0,10).map(summary),
    upcoming:valid.filter(r=>r.state==='scheduled').sort(asc).slice(0,10).map(summary),
    recent:valid.filter(r=>['completed','failed','stopped'].includes(r.state)).sort(desc).slice(0,10).map(summary)};
}

async function readJson(response, limit=MAX_BYTES) {
  if (!response.ok) { await response.body?.cancel().catch(()=>{}); throw Error('HTTP '+response.status); }
  const chunks=[]; let length=0;
  for await (const chunk of response.body) {
    length+=chunk.byteLength;
    if (length>limit) throw Error('Response too large');
    chunks.push(Buffer.from(chunk));
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}
export async function fetchRecordings({password,nativeFetch=fetch,port=8000}) {
  let token;
  const base='http://127.0.0.1:'+port;
  const call=(route,opts={})=>nativeFetch(base+route,{...opts,headers:{Accept:'application/json',...(token?{Authorization:'Bearer '+token}:{}),...opts.headers},redirect:'error',signal:AbortSignal.timeout(10000)});
  try {
    const auth=await readJson(await call('/auth/password-login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({server_password:password||null,device_id:'ha-activity-'+randomUUID()})}),65536);
    if (typeof auth?.id_token!=='string'||!auth.id_token||auth.id_token.length>8192) throw Error('Sign-in failed');
    token=auth.id_token;
    return await readJson(await call('/dvr/recordings'));
  } finally {
    if(token)try { const r=await call('/auth/logout',{method:'POST'}); await r.body?.cancel(); } catch {}
  }
}

const blank=()=>({version:1,sequence:0,seeded:false,states:{},conversion:{},events:[]});
function validated(data) {
  if (data?.version!==1 || !Number.isSafeInteger(data.sequence) || data.sequence<0 ||
      typeof data.seeded!=='boolean' || !data.states || !data.conversion || !Array.isArray(data.events) ||
      Object.keys(data.states).length>MAX_ROWS || Object.keys(data.conversion).length>MAX_ROWS || data.events.length>MAX_HISTORY ||
      !Object.entries(data.states).every(([k,v])=>/^[a-f0-9]{32}$/.test(k)&&['scheduled','recording','completed','failed','stopped','cancelled','unknown'].includes(v)) ||
      !Object.entries(data.conversion).every(([k,v])=>/^[a-f0-9]{32}$/.test(k)&&KINDS.has(v)) ||
      !data.events.every(e=>Number.isSafeInteger(e?.id)&&e.id>0&&e.id<=data.sequence&&KINDS.has(e.kind)&&clock(e.time)&&typeof e.title==='string') ||
      data.events.some((e,i)=>i>0&&e.id<=data.events[i-1].id)) throw Error('Invalid history');
  return data;
}

export async function createActivity({file,password,nativeFetch=fetch,now=Date.now,log=()=>{}}) {
  let data=blank(), historyStatus='ok', writable=true, busy=false, stopped=false;
  let lastPoll=null, lastSuccess=null, error=null, result=null, queue=Promise.resolve();
  try {
    const stat=await fs.lstat(file);
    if(!stat.isFile()||stat.size>MAX_BYTES)throw Error('Invalid history file');
    data=validated(JSON.parse(await fs.readFile(file,'utf8')));
  } catch(e) {
    if(e.code!=='ENOENT'){historyStatus='error';writable=false;log('Activity history unavailable; existing history retained.');}
  }
  const persist=()=>{
    if(!writable)return;
    const content=JSON.stringify(data);
    queue=queue.then(async()=>{
      const temp=file+'.'+randomUUID()+'.partial';
      try{await fs.writeFile(temp,content,{mode:0o600,flag:'wx'});await fs.rename(temp,file);historyStatus='ok';}
      catch{if(historyStatus!=='error')log('Activity history could not be saved. Check add-on storage.');historyStatus='error';}
      finally{await fs.unlink(temp).catch(()=>{});}
    });
  };
  const emit=(kind,title)=>{
    data.events.push({id:++data.sequence,kind,time:new Date(now()).toISOString(),title:text(title,'Recording')});
    if(data.events.length>MAX_HISTORY)data.events.splice(0,data.events.length-MAX_HISTORY);
  };
  async function refresh() {
    if(busy||stopped)return;
    busy=true;lastPoll=new Date(now()).toISOString();
    try {
      const next=summarizeRecordings(await fetchRecordings({password,nativeFetch}));
      if(stopped)return;
      const states={};
      for(const row of next.rows) {
        const old=data.states[row.id];
        // Initial inventory, missing or unknown status, imported historical
        // recordings and repeat polls must not generate completion notifications.
        if(data.seeded && ['scheduled','recording'].includes(old) && ['completed','failed','stopped'].includes(row.state))
          emit('recording_'+row.state,row.title);
        states[row.id]=row.state;
      }
      const changed=!data.seeded||JSON.stringify(states)!==JSON.stringify(data.states);
      data.states=states;data.seeded=true;
      if(changed)persist();
      result=next;lastSuccess=new Date(now()).toISOString();error=null;
    } catch {
      if(!error)log('UHF recording API unavailable; activity counts hidden until it recovers.');
      error='Recording API unavailable (check server authentication and compatibility)';
    } finally {busy=false;}
  }
  function conversion(kind,key,title) {
    if(stopped||!KINDS.has(kind)||!kind.startsWith('conversion_')||!key)return;
    const id=hash(String(key));
    if(data.conversion[id]===kind)return;
    data.conversion[id]=kind;
    const keys=Object.keys(data.conversion);
    if(keys.length>MAX_ROWS)delete data.conversion[keys[0]];
    emit(kind,title);persist();
  }
  function snapshot(online=true){
    const valid=Boolean(online&&result&&!error&&lastSuccess&&now()-Date.parse(lastSuccess)<180000);
    const count=key=>valid?result.counts[key]:null;
    return {recording_api_status:valid?'ok':error||lastSuccess?'error':'pending',
      recording_api_last_poll:lastPoll,recording_api_last_success:lastSuccess,recording_api_error:error,
      recording_active_count:count('recording'),recording_upcoming_count:count('scheduled'),
      recording_completed_count:count('completed'),recording_failed_count:count('failed'),recording_stopped_count:count('stopped'),
      recording_unknown_count:count('unknown'),recording_active:valid?result.active:null,
      recording_upcoming:valid?result.upcoming:null,recording_recent:valid?result.recent:null,
      recording_duplicate_count:valid?result.duplicates.length:null,recording_duplicates:valid?result.duplicates.slice(0,10):null,
      activity_history_status:historyStatus,activity_sequence:data.sequence,activity_history:data.events.slice(-MAX_RECENT)};
  }
  return {refresh,conversion,snapshot,stop:()=>{stopped=true;return queue},flush:()=>queue};
}

// Strict allowlist: no recording titles, paths, IDs, credentials, URLs, headers,
// raw logs or session material in a shareable diagnostic report.
export function diagnosticReport(snapshot, monitoring) {
  const keys=['addon_version','uhf_version','status','uptime_seconds','disk_status','scan_status','disk_free_gib',
    'disk_used_percent','recording_folders','last_scan','cpu_percent','memory_mib','plex_export_status','plex_export_pending',
    'plex_export_failed','plex_export_inventory_status','plex_export_storage_status','plex_export_free_gib',
    'plex_export_disk_used_percent','plex_export_reserve_gib','plex_export_required_free_gib','plex_export_deferred',
    'plex_export_finalized_gib','plex_export_temporary_count','plex_export_temporary_gib','plex_export_last_scan_started',
    'plex_export_last_scan_finished','recording_api_status','recording_api_last_poll','recording_api_last_success',
    'recording_active_count','recording_upcoming_count','recording_completed_count','recording_failed_count','recording_unknown_count',
    'recording_duplicate_count','activity_history_status'];
  return {report_version:1,generated_at:new Date().toISOString(),...Object.fromEntries(keys.map(key=>[key,snapshot[key]??null])),
    monitoring:{enabled:monitoring.enabled,last_authorized_request:monitoring.last_authorized_request,
      last_rejected_request:monitoring.last_rejected_request}};
}
