import { randomBytes } from 'node:crypto';

export const MANAGEMENT_PATH = '/__uhf_ha_recordings';
const API_PATH = MANAGEMENT_PATH + '/api';
function json(res, status, payload) {
  res.writeHead(status, {'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'});
  res.end(JSON.stringify(payload));
}
async function boundedJson(stream, max) {
  const chunks=[];let bytes=0;
  for await (const chunk of stream) {
    bytes+=chunk.length;
    if(bytes>max)throw new Error('Response too large');
    chunks.push(Buffer.from(chunk));
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}
function page(prefix, nonce) {
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Recording management</title><style nonce="${nonce}">
:root{color-scheme:dark light;font:16px system-ui}body{margin:0;background:#10151c;color:#e5eaf0}main{max-width:860px;margin:auto;padding:24px}a{color:#8bd4e7}h1{font-size:1.6rem}p{line-height:1.5}button{font:inherit;padding:10px 14px;border:1px solid #526272;border-radius:8px;background:#25313f;color:#fff;cursor:pointer}button:disabled{opacity:.5;cursor:default}.danger{border-color:#bc6464;color:#ffd0d0}.record{border:1px solid #374452;background:#19222d;padding:16px;border-radius:12px;margin:12px 0}.actions{display:flex;flex-wrap:wrap;gap:8px;margin-top:12px}.muted{color:#b2c2d0}dialog{max-width:min(480px,85vw);background:#19222d;color:#fff;border:1px solid #526272;border-radius:12px;padding:22px}dialog::backdrop{background:#000a}ul{overflow-wrap:anywhere}
</style></head><body><main><a href="${prefix}/">← Return to UHF Server</a><h1>Manage Plex recordings</h1><p class="muted">Delete exported copies after watching, or remove a completed UHF original and its exported copies. Original recordings stay safe unless you explicitly choose to delete them.</p><button id="refresh">Refresh recordings</button><p id="status" role="status" aria-live="polite"></p><section id="list" aria-label="Completed recordings"></section><dialog id="confirm"><h2>Confirm action</h2><p id="question"></p><div class="actions"><button id="cancel">Cancel</button><button class="danger" id="accept">Confirm</button></div></dialog></main>
<script nonce="${nonce}">
const endpoint=${JSON.stringify(prefix+API_PATH)};
const byId=id=>document.getElementById(id);
const status=byId('status'),list=byId('list'),dialog=byId('confirm');
let pending=null,working=false;
function el(tag,txt){const n=document.createElement(tag);n.textContent=txt;return n}
async function request(body){
  const token=localStorage.getItem('uhf-server.token');
  if(!token)throw Error('Open UHF Server and sign in first, then return here.');
  const headers={Authorization:'Bearer '+token};
  if(body)headers['Content-Type']='application/json';
  const r=await fetch(endpoint,{method:body?'POST':'GET',headers,body:body?JSON.stringify(body):undefined,cache:'no-store'});
  const data=await r.json();
  if(!r.ok)throw Error(data.error||'Request failed');
  return data;
}
function action(row,label,kind,description,busy){
  const b=el('button',label);b.disabled=busy||working;
  if(kind.startsWith('delete'))b.className='danger';
  b.onclick=()=>{pending={id:row.id,action:kind,confirmed:true};byId('question').textContent=row.title+' ('+(row.recording_name||row.id)+'): '+description;dialog.showModal();};
  return b;
}
async function load(message=''){
  byId('refresh').disabled=true;list.replaceChildren();
  try{
    const data=await request();
    status.textContent=message||(data.busy?'Conversion running. Refresh when it finishes.':data.recordings.length+' completed recording(s)');
    for(const row of data.recordings){
      const card=el('article','');card.className='record';
      card.append(el('h2',row.title),el('p',[row.channel,row.start_time?new Date(row.start_time).toLocaleString():null,row.duration_seconds?Math.round(row.duration_seconds/60)+' min':null].filter(Boolean).join(' · ')),el('p',row.recording_name||''));
      if(row.exports.length){const ul=el('ul','');for(const f of row.exports)ul.append(el('li',f.name+' ('+f.size_mib+' MiB)'));card.append(ul)}
      else card.append(el('p','No recognized Plex exports.'));
      if(row.suppressed)card.append(el('p','Export and retry are paused for this recording. Existing files are retained unless deleted.'));
      const actions=el('div','');actions.className='actions';
      if(row.exports.length)actions.append(action(row,'Delete Plex copies','delete_exports','Delete the listed Plex files, keep the UHF original and prevent automatic re-export?',data.busy));
      actions.append(action(row,'Delete original and Plex copies','delete_all','Permanently delete the original UHF recording and the listed Plex files? This cannot be undone.',data.busy));
      if(row.suppressed)actions.append(action(row,'Allow re-export','restore','Allow this recording to be exported again?',data.busy));
      else actions.append(action(row,'Acknowledge / stop retrying','acknowledge','Clear its conversion failure and stop retrying? All original and exported files will be kept.',data.busy));
      card.append(actions);list.append(card);
    }
  }catch(e){status.textContent=message?message+' '+e.message:e.message}
  finally{byId('refresh').disabled=false;}
}
byId('refresh').onclick=()=>load();
byId('cancel').onclick=()=>{pending=null;dialog.close()};
dialog.addEventListener('cancel',()=>{pending=null});
byId('accept').onclick=async()=>{if(!pending||working)return;const body=pending;pending=null;dialog.close();working=true;byId('refresh').disabled=true;list.replaceChildren();status.textContent='Working…';let message;try{message=(await request(body)).message}catch(e){message=e.message}working=false;await load(message)};
load();
</script></body></html>`;
}
export function createRecordingManagement({exporter,upstreamPort=8000,nativeFetch=fetch}) {
  const base='http://127.0.0.1:'+upstreamPort;
  return async function handle(req,res,prefix) {
    if(req.url===MANAGEMENT_PATH && req.method==='GET'){
      const nonce=randomBytes(18).toString('base64');
      res.writeHead(200,{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff','Content-Security-Policy':"default-src 'none'; script-src 'nonce-"+nonce+"'; style-src 'nonce-"+nonce+"'; connect-src 'self'; frame-ancestors 'self'; base-uri 'none'; form-action 'none'"});
      return res.end(page(prefix,nonce));
    }
    if(req.url!==API_PATH||!['GET','POST'].includes(req.method))return json(res,405,{error:'Method not allowed'});
    const authorization=req.headers.authorization;
    if(typeof authorization!=='string'||!/^Bearer [A-Za-z0-9._~+/=-]{1,8192}$/.test(authorization))return json(res,401,{error:'Sign in to UHF Server first.'});
    let input={action:'list'};
    if(req.method==='POST'){
      if(!/^application\/json(?:;|$)/i.test(req.headers['content-type']||''))return json(res,415,{error:'JSON required'});
      try{input=await boundedJson(req,4096)}catch{return json(res,400,{error:'Invalid request'})}
      if(!input||input.confirmed!==true||!['delete_exports','delete_all','restore','acknowledge'].includes(input.action)||typeof input.id!=='string'||!input.id.length||input.id.length>256)return json(res,400,{error:'Explicit confirmation and a valid recording ID are required.'});
    }
    try{
      const opts={headers:{Authorization:authorization,Accept:'application/json'},redirect:'error',signal:AbortSignal.timeout(15000)};
      const r=await nativeFetch(base+'/dvr/recordings',opts);
      if([401,403].includes(r.status))return json(res,401,{error:'UHF session expired. Sign in again.'});
      if(!r.ok)throw Error('Recording list unavailable');
      const payload=await boundedJson(r.body,8*1024*1024);
      const rows=Array.isArray(payload)?payload:payload?.recordings;
      if(!Array.isArray(rows))throw Error('Invalid recording list');
      const result=await exporter.manage(rows,{action:input.action,id:input.id,removeOriginal:async id=>{
        const response=await nativeFetch(base+'/dvr/recordings/'+encodeURIComponent(id),{...opts,signal:AbortSignal.timeout(15000),method:'DELETE'});
        await response.body?.cancel();
        if(!response.ok || response.status===202)return false;
        const verify=await nativeFetch(base+'/dvr/recordings',{...opts,signal:AbortSignal.timeout(15000)});
        if(!verify.ok)return false;
        const latest=await boundedJson(verify.body,8*1024*1024);
        const list=Array.isArray(latest)?latest:latest?.recordings;
        return Array.isArray(list)&&!list.some(item=>String(item?.id)===id);
      }});
      const {status,...data}=result;
      return json(res,status,data);
    }catch{return json(res,503,{error:'Recording management could not complete. Refresh to check which files remain. Original files are not directly removed by this page.'})}
  };
}
