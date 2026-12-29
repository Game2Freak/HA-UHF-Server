import { randomUUID } from 'node:crypto';
import path from 'node:path';
import sax from './vendor/sax.cjs';

// Construct the provider URL locally. A configured split form takes precedence
// over the legacy full URL; incomplete split fields never reuse old credentials.
export function buildEpgUrl(options={}) {
  const server=(options.plex_metadata_epg_server||'').trim();
  const username=options.plex_metadata_epg_username||'';
  const password=options.plex_metadata_epg_password||'';
  const legacy=(options.plex_metadata_epg_url||'').trim();
  try {
    if(server||username||password) {
      if(!server||!username||!password||!/^https?:\/\//i.test(server)||/[?#\\\s]/.test(server))throw Error();
      const u=new URL(server);
      if(!['http:','https:'].includes(u.protocol)||u.username||u.password||!u.hostname)throw Error();
      const base=u.pathname.replace(/\/+$/,'');
      u.pathname=base.endsWith('/xmltv.php')?base:base+'/xmltv.php';
      u.searchParams.set('username',username);
      u.searchParams.set('password',password);
      if(u.href.length>4096)throw Error();
      return u.href;
    }
    if(!legacy)return '';
    const u=new URL(legacy);
    if(!['http:','https:'].includes(u.protocol)||u.username||u.password||u.hash||u.href.length>4096)throw Error();
    return u.href;
  }catch{throw Error('Invalid or incomplete XMLTV provider settings.');}
}

const HOUR=3600000, MAX_GUIDE_BYTES=64*1024*1024, MAX_JSON_BYTES=8*1024*1024;
const text=x=>typeof x==='string'&&x.length<=400?x.trim():'';
export const normalized=x=>text(x).normalize('NFKD').replace(/\p{M}/gu,'').toLowerCase().replace(/[^\p{L}\p{N}]+/gu,' ').trim();
const channelBase=x=>normalized(x).replace(/\s+(?:hd|fhd|uhd|sd|4k)$/,'');
function episode(season,number){
  return Number.isInteger(season)&&season>=0&&season<=999&&Number.isInteger(number)&&number>=1&&number<=9999?{season,number}:null;
}
export function episodeNumber(system,value){
  const raw=text(value);
  if(system==='xmltv_ns'){
    const m=/^\s*(\d{1,3})(?:\s*\/\s*\d+)?\s*\.\s*(\d{1,4})(?:\s*\/\s*\d+)?\s*\.(?:\s*)$/.exec(raw);
    // A multipart episode (third field set) is ambiguous for Plex.
    return m?episode(Number(m[1])+1,Number(m[2])+1):null;
  }
  if(system==='onscreen'||!system){
    const m=/^s(\d{1,3})\s*e(\d{1,4})$/i.exec(raw);
    return m?episode(Number(m[1]),Number(m[2])):null;
  }
  return null;
}
export function xmlTime(raw){
  const m=/^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(?:\s*([+-])(\d{2})(\d{2})|\s*(?:Z|UTC))?$/.exec(text(raw));
  if(!m)return null;
  const [,y,mo,d,h,min,s,sign,oh,om]=m;
  const clock=Date.UTC(+y,+mo-1,+d,+h,+min,+s);
  if(new Date(clock).toISOString().slice(0,19)!==y+'-'+mo+'-'+d+'T'+h+':'+min+':'+s)return null;
  if(sign&&(+oh>23||+om>59))return null;
  return clock-(sign?(sign==='+'?1:-1)*(+oh*60+ +om)*60000:0);
}
function recordingTime(raw){
  // A naive timestamp has no reliable timezone; never guess local time.
  if(!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/i.test(text(raw)))return null;
  const ms=Date.parse(raw);return Number.isFinite(ms)?ms:null;
}
// For filenames, a timezone-qualified timestamp can be converted to the
// add-on's timezone. If UHF supplies a naive timestamp, preserve its clock
// text without guessing an offset (never use it for EPG matching).
export function filenameStartTime(raw,timeZone=process.env.TZ||'UTC'){
  const str=text(raw),m=/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})?$/i.exec(str);
  if(!m||xmlTime(m.slice(1,7).join(''))===null)return '';
  const start=recordingTime(str);
  if(start===null)return m[1]+'.'+m[2]+'.'+m[3]+' '+m[4]+'-'+m[5];
  let parts;
  try{parts=new Intl.DateTimeFormat('en-GB',{timeZone,year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).formatToParts(new Date(start))}
  catch{return filenameStartTime(str,'UTC')}
  const vals=Object.fromEntries(parts.map(p=>[p.type,p.value]));
  return vals.year+'.'+vals.month+'.'+vals.day+' '+vals.hour+'-'+vals.minute;
}
export function recordingQuery(item,source){
  if(!item||typeof item.file_path!=='string')return null;
  const playlist=path.resolve(source,item.file_path),folder=path.dirname(playlist);
  if(path.dirname(folder)!==source||!['index.m3u8','index.ts'].includes(path.basename(playlist)))return null;
  const title=text(item.title)||text(item.name)||text(item.programme_title)||text(item.program_title);
  const channel=text(item.channel_name)||text(item.channel?.name)||text(item.channel);
  const start=recordingTime(item.start_time);
  const duration=Number.isFinite(item.duration_seconds)&&item.duration_seconds>0&&item.duration_seconds<=86400?item.duration_seconds:null;
  const subtitle=text(item.episode_title)||text(item.subtitle)||text(item.sub_title);
  if(!normalized(title)||/https?:\/\/|[?&](?:username|password|token)=/i.test(title))return null;
  return {folder,title,channel,start,duration,subtitle,rawStart:text(item.start_time)};
}
const queryKey=q=>JSON.stringify([q.folder,q.title,q.channel,q.start,q.duration,q.subtitle]);
function timeMatches(q,p){
  if(q.start===null||!q.duration||p.start===null||p.stop===null||p.stop<=p.start)return false;
  const end=q.start+q.duration*1000, length=p.stop-p.start;
  const overlap=Math.max(0,Math.min(end,p.stop)-Math.max(q.start,p.start));
  return Math.abs(q.start-p.start)<=15*60000 && Math.abs(q.duration*1000-length)<=20*60000 && overlap>=0.7*Math.min(length,q.duration*1000);
}
function uniqueEpisode(numbers){
  const valid=numbers.filter(Boolean);
  if(!valid.length)return null;
  return valid.every(n=>n.season===valid[0].season&&n.number===valid[0].number)?valid[0]:null;
}
// Parse streaming XML; retain only relevant programmes and bounded channel labels,
// never fetch DTDs, never expand custom entities, never retain stream URLs.
export async function parseGuide(stream,queries){
  const byTitle=new Map(),channels=new Map(),candidates=new Map();
  for(const q of queries){
    if(!q.channel||q.start===null||!q.duration)continue;
    const k=normalized(q.title);if(!byTitle.has(k))byTitle.set(k,[]);byTitle.get(k).push(q);
  }
  const parser=sax.parser(true,{strictEntities:true,trim:false,xmlns:false});
  let depth=0,root=false,current=null,field=null,bytes=0;
  parser.onerror=e=>{throw e};
  parser.ondoctype=value=>{if(value.includes('['))throw Error('Unsupported XML declaration')};
  parser.onopentag=node=>{
    depth++;if(depth>32)throw Error('Guide nesting limit');
    if(depth===1){if(node.name!=='tv')throw Error('Not an XMLTV guide');root=true}
    if(depth===2&&node.name==='channel')current={kind:'channel',id:text(node.attributes.id),names:[]};
    if(depth===2&&node.name==='programme')current={kind:'programme',id:text(node.attributes.channel),start:xmlTime(node.attributes.start),stop:xmlTime(node.attributes.stop),titles:[],subtitles:[],numbers:[]};
    if(depth===3&&current&&((current.kind==='channel'&&node.name==='display-name')||(current.kind==='programme'&&['title','sub-title','episode-num'].includes(node.name))))field={name:node.name,system:node.attributes.system,value:'',overflow:false};
  };
  const collect=value=>{if(field&&depth===3){if(field.value.length+value.length>400)field.overflow=true;else field.value+=value}};
  parser.ontext=collect;parser.oncdata=collect;
  parser.onclosetag=()=>{
    if(depth===3&&current&&field){
      const value=field.overflow?'':text(field.value);
      if(value){
        if(field.name==='display-name'&&current.names.length<16)current.names.push(value);
        if(field.name==='title'&&current.titles.length<16)current.titles.push(value);
        if(field.name==='sub-title'&&current.subtitles.length<16)current.subtitles.push(value);
        if(field.name==='episode-num'&&current.numbers.length<16)current.numbers.push({system:field.system,value});
      }
      field=null;
    }
    if(depth===2&&current){
      if(current.kind==='channel'&&current.id){
        if(channels.size>=50000&&!channels.has(current.id))throw Error('Guide channel limit');
        const old=channels.get(current.id)||[];
        channels.set(current.id,[...new Set([...old,...current.names])].slice(0,32));
      }
      if(current.kind==='programme'&&current.id){
        const qs=new Set(current.titles.flatMap(title=>byTitle.get(normalized(title))||[]));
        for(const q of qs)if(timeMatches(q,current)){
          const k=queryKey(q),list=candidates.get(k)||[];
          if(list.length<32)list.push(current);
          candidates.set(k,list);
        }
      }
      current=null;
    }
    depth--;
  };
  const decoder=new TextDecoder('utf-8',{fatal:true});
  for await(const chunk of stream){
    bytes+=chunk.byteLength;if(bytes>MAX_GUIDE_BYTES)throw Error('Guide exceeds size limit');
    // Smaller chunks preserve normal SAX buffer limits.
    for(let i=0;i<chunk.byteLength;i+=16384)parser.write(decoder.decode(chunk.subarray(i,i+16384),{stream:true}));
  }
  parser.write(decoder.decode()).close();
  if(!root||depth!==0)throw Error('Incomplete XMLTV guide');
  const result=new Map();
  const exact=new Map(),base=new Map();
  function add(map,key,id){if(!key)return;if(!map.has(key))map.set(key,new Set());map.get(key).add(id)}
  for(const [id,names] of channels)for(const name of [id,...names]){
    add(exact,normalized(name),id);add(base,channelBase(name),id);
  }
  for(const q of queries){
    const list=candidates.get(queryKey(q))||[];
    let ids=exact.get(normalized(q.channel));
    if(!ids?.size)ids=base.get(channelBase(q.channel));
    if(!ids?.size||ids.size!==1||list.length>=32)continue;
    const matched=list.filter(p=>ids.has(p.id));
    const distinct=new Map(matched.map(p=>[JSON.stringify([p.id,p.start,p.stop,p.numbers,p.subtitles]),p]));
    if(distinct.size!==1)continue;
    const p=[...distinct.values()][0];
    const numbers=p.numbers.map(n=>episodeNumber(n.system,n.value));
    // Refuse a contradictory explicit number or any multipart entry.
    const supported=p.numbers.filter(n=>n.system==='xmltv_ns'||n.system==='onscreen'||!n.system);
    if(supported.some(n=>!episodeNumber(n.system,n.value)))continue;
    const number=uniqueEpisode(numbers);
    if(!number&&numbers.some(Boolean))continue;
    const sub=new Set(p.subtitles.map(normalized).filter(Boolean));
    result.set(queryKey(q),{number,subtitle:sub.size===1?p.subtitles[0]:''});
  }
  return result;
}
async function json(response,max=MAX_JSON_BYTES){
  if(!response.ok){await response.body?.cancel().catch(()=>{});throw Error('Metadata HTTP '+response.status)}
  const chunks=[];let size=0;
  for await(const chunk of response.body){size+=chunk.byteLength;if(size>max)throw Error('Metadata response too large');chunks.push(Buffer.from(chunk))}
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}
async function nativeQueries(source,password,nativeFetch){
  const base='http://127.0.0.1:8000';let token;
  const call=(route,opts={})=>nativeFetch(base+route,{...opts,headers:{Accept:'application/json',...(token?{Authorization:'Bearer '+token}:{}),...opts.headers},redirect:'error',signal:AbortSignal.timeout(10000)});
  try{
    const auth=await json(await call('/auth/password-login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({server_password:password||null,device_id:'ha-metadata-'+randomUUID()})}),65536);
    if(typeof auth?.id_token!=='string'||!auth.id_token)throw Error('Sign-in failed');
    token=auth.id_token;
    const data=await json(await call('/dvr/recordings'));
    const entries=Array.isArray(data)?data:data?.recordings;
    if(!Array.isArray(entries)||entries.length>5000)throw Error('Invalid recording list');
    const map=new Map(),duplicates=new Set();
    for(const item of entries){const q=recordingQuery(item,source);if(!q)continue;if(map.has(q.folder))duplicates.add(q.folder);else map.set(q.folder,q)}
    for(const folder of duplicates)map.delete(folder);
    return map;
  }finally{if(token)try{const r=await call('/auth/logout',{method:'POST'});await r.body?.cancel()}catch{}}
}
export function createMetadataResolver({source,password,epgUrl='',tvmaze=true,episodeNaming=true,includeStartTime=false,timeZone=process.env.TZ||'UTC',nativeFetch=fetch,metadataFetch=fetch,log=()=>{},now=Date.now}){
  let guideCache=new Map(), guideAt=-Infinity, guideSuccess=false, mazeBackoff=0;
  const mazeCache=new Map();
  async function maze(q,subtitle,budget){
    const sub=normalized(subtitle);
    if(!tvmaze||!sub||sub===normalized(q.title)||/^(?:episode|ep|part|chapter)? ?\d+$|^(?:tba|tbc|unknown|new episode|untitled)$/.test(sub)||now()<mazeBackoff)return null;
    const key=normalized(q.title);
    let entry=mazeCache.get(key);
    if(!entry||now()-entry.at>24*HOUR){
      if(budget.remaining<2)return null;budget.remaining-=2;
      try{
        const get=async route=>{
          const r=await metadataFetch('https://api.tvmaze.com'+route,{redirect:'error',signal:AbortSignal.timeout(10000),headers:{Accept:'application/json'}});
          if(r.status===429)mazeBackoff=now()+15*60000;
          return json(r);
        };
        // Do not select a fuzzy or ambiguous show or infer an episode from its
        // recording date (regional broadcasts and repeats are common).
        const shows=await get('/search/shows?q='+encodeURIComponent(q.title));
        const exact=Array.isArray(shows)?shows.filter(x=>normalized(x?.show?.name)===key&&Number.isSafeInteger(x?.show?.id)&&x.show.id>0):[];
        let choice=null;
        if(exact.length===1)choice=exact[0].show;
        const eps=choice?await get('/shows/'+choice.id+'/episodes'):[];
        if(!Array.isArray(eps)||eps.length>10000)return null;
        entry={at:now(),title:text(choice?.name),episodes:eps.map(e=>({name:text(e?.name),number:episode(e?.season,e?.number)})).filter(x=>x.name&&x.number)};
        mazeCache.set(key,entry);
        if(mazeCache.size>64)mazeCache.delete(mazeCache.keys().next().value);
      }catch{log('TVmaze metadata unavailable; keeping the recording filename if no confirmed match.');return null}
    }
    const matches=entry.episodes.filter(e=>normalized(e.name)===normalized(subtitle));
    return matches.length===1?{title:entry.title,...matches[0].number,source:'TVmaze'}:null;
  }
  // A scan only opens an authenticated UHF session and downloads a guide if
  // there is a completed, not-yet-exported recording needing a name.
  return function beginScan(){
    let queriesPromise, guidePromise;
    const budget={remaining:8};
    const queries=()=>queriesPromise||=(nativeQueries(source,password,nativeFetch).catch(()=>{log('UHF programme metadata unavailable; keeping recording filenames.');return new Map()}));
    async function guide(rows){
      if(!epgUrl)return;
      // Cache relevant programme matches, including known scheduled recordings.
      // At most one fetch per hour (15 minutes after a failed fetch).
      if(now()-guideAt<(guideSuccess?HOUR:15*60000))return;
      if(!guidePromise)guidePromise=(async()=>{
        guideAt=now();guideSuccess=false;
        try{
          const response=await metadataFetch(epgUrl,{redirect:'error',signal:AbortSignal.timeout(30000),headers:{Accept:'application/xml,text/xml,*/*'}});
          if(!response.ok){await response.body?.cancel().catch(()=>{});throw Error('Guide unavailable')}
          guideCache=await parseGuide(response.body,[...rows.values()]);
          guideSuccess=true;
          log('XMLTV programme guide downloaded successfully; '+guideCache.size+' recording broadcast match(es).');
        }catch{log('XMLTV programme guide unavailable or unsupported; using other metadata or existing filenames.')}
      })();
      await guidePromise;
    }
    return async folder=>{
      const rows=await queries(),q=rows.get(folder);
      if(!q)return null;
      const startLabel=includeStartTime?filenameStartTime(q.rawStart,timeZone):'';
      let result=null;
      if(episodeNaming){
        await guide(rows);
        // A previous cache can describe past broadcasts, but never use one
        // for a different recording identity or time.
        const match=guideCache.get(queryKey(q));
        if(match?.number)result={title:q.title,...match.number,source:'XMLTV'};
        else result=await maze(q,match?.subtitle||q.subtitle,budget);
      }
      if(result)return startLabel?{...result,startLabel}:result;
      return startLabel?{title:q.title,startLabel,source:'UHF'}:null;
    };
  };
}
