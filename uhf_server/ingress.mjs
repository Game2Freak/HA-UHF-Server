// A narrowly scoped reverse proxy for Home Assistant's authenticated ingress.
// The DVR continues to listen on its original LAN port. No extra LAN port is published.
import http from 'node:http';

const SUPERVISOR = '172.30.32.2';
const COOKIE_PREFIX = 'uhfha_';
const MAX_TEXT_BYTES = 8 * 1024 * 1024;
const SHIM_PATH = '/__uhf_ha_ingress.js';
const HOP = new Set(['connection','keep-alive','proxy-authenticate','proxy-authorization','te','trailer','transfer-encoding','upgrade']);
const ALLOWED_HEADERS = new Set(['accept','accept-language','authorization','content-type','content-length','range','if-range','if-none-match','if-modified-since','user-agent','origin','referer','cache-control','sec-websocket-key','sec-websocket-version','sec-websocket-protocol','sec-websocket-extensions']);

export function ingressPrefix(headers) {
  const value = headers['x-forwarded-prefix'] || headers['x-ingress-path'];
  if (typeof value !== 'string') return null;
  const prefix = value.replace(/\/$/, '');
  return /^\/api\/hassio_ingress\/[A-Za-z0-9_-]+$/.test(prefix) ? prefix : null;
}
function scopedPath(value, prefix) {
  if (typeof value !== 'string' || !value.startsWith('/') || value.startsWith('//') || value === prefix || value.startsWith(prefix+'/')) return value;
  return prefix + value;
}
export function scopeCookie(cookie, prefix) {
  const parts = cookie.split(';');
  const first = parts.shift().trim();
  if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+=/.test(first)) return null;
  const attrs = parts.map(p=>p.trim()).filter(p=>p && !/^(?:domain|path)\s*=/i.test(p));
  // Keep the upstream expiry, Secure, HttpOnly, SameSite and other flags. Restrict path
  // to the ingress app; never forward or replace Home Assistant's cookies.
  return [COOKIE_PREFIX + first, 'Path=' + prefix + '/', ...attrs].join('; ');
}
export function upstreamCookies(header) {
  if (typeof header !== 'string') return '';
  return header.split(';').map(c=>c.trim()).filter(c=>c.startsWith(COOKIE_PREFIX) && c.includes('=')).map(c=>c.slice(COOKIE_PREFIX.length)).join('; ');
}
export function rewriteRedirect(location, prefix, port = 8000) {
  if (typeof location !== 'string') return location;
  if (location.startsWith('/') && !location.startsWith('//')) return scopedPath(location,prefix);
  try {
    const url = new URL(location);
    if (url.protocol === 'http:' && ['127.0.0.1','localhost','0.0.0.0'].includes(url.hostname) && url.port === String(port)) {
      return scopedPath(url.pathname + url.search + url.hash,prefix);
    }
  } catch {}
  return location;
}
export function rewriteHtml(html, prefix) {
  // Only rebase presentation URLs; don't replace the upstream app's JS or authentication.
  // The shim runs before the app scripts and rebases root-relative API requests.
  const rewritten = html.replace(/(\b(?:src|href|action|poster|data-src)\s*=\s*)(["'])(\/(?!\/)[^"']*)\2/gi,
    (_m,attr,quote,value)=>attr+quote+scopedPath(value,prefix)+quote)
    .replace(/(\b(?:src|href|action|poster|data-src)\s*=\s*)(\/(?!\/)[^\s"'=<>\x60]+)/gi,
      (_m,attr,value)=>attr+scopedPath(value,prefix));
  const shim = '<script src="' + prefix + SHIM_PATH + '"></script>';
  if (/<head(?:\s[^>]*)?>/i.test(rewritten)) return rewritten.replace(/<head(?:\s[^>]*)?>/i, m=>m+shim);
  // If there is no head, insert after the doctype (keep standards mode).
  return /<!doctype[^>]*>/i.test(rewritten) ? rewritten.replace(/<!doctype[^>]*>/i,m=>m+shim) : shim+rewritten;
}
export function rewriteCss(css,prefix) {
  return css.replace(/(url\(\s*)(["']?)(\/(?!\/)[^\s"')]+)\2(\s*\))/gi,
    (_m,start,quote,value,end)=>start+quote+scopedPath(value,prefix)+quote+end);
}
export function rewritePlaylist(playlist,prefix) {
  return playlist.replace(/^(\/(?!\/)[^\r\n]*)/gm, value=>scopedPath(value,prefix))
    .replace(/(URI=")(\/(?!\/)[^"]*)"/g,(_m,start,value)=>start+scopedPath(value,prefix)+'"');
}
export function browserShim(prefix) {
  // All changes are confined to the app page; external addresses are never proxied.
  return `(() => {
    "use strict";
    const prefix = ${JSON.stringify(prefix)};
    const rebase = (value) => {
      if (typeof value !== "string" && !(value instanceof URL)) return value;
      const raw = String(value);
      if (raw.startsWith("/") && !raw.startsWith("//")) {
        return raw === prefix || raw.startsWith(prefix+"/") ? raw : prefix+raw;
      }
      try {
        const u = new URL(raw, location.href);
        if ((u.protocol === "http:" || u.protocol === "https:" || u.protocol === "ws:" || u.protocol === "wss:") &&
            (u.host === location.host) &&
            (raw.startsWith("http:") || raw.startsWith("https:") || raw.startsWith("ws:") || raw.startsWith("wss:"))) {
          if (u.pathname !== prefix && !u.pathname.startsWith(prefix+"/")) u.pathname = prefix+u.pathname;
          return u.href;
        }
      } catch {}
      return value;
    };
    const originalFetch = window.fetch;
    window.fetch = function(input, init) {
      if (input instanceof Request) {
        const url = rebase(input.url);
        if (url !== input.url) input = new Request(url,input);
      } else input = rebase(input);
      return originalFetch.call(this,input,init);
    };
    const originalOpen = XMLHttpRequest.prototype.open;
    XMLHttpRequest.prototype.open = function(method,url,...rest) { return originalOpen.call(this,method,rebase(url),...rest); };
    for (const key of ["EventSource","WebSocket"]) {
      if (typeof window[key] === "function") {
        const Original = window[key];
        window[key] = new Proxy(Original,{construct(target,args,newTarget) {
          args[0]=rebase(args[0]);
          return Reflect.construct(target,args,newTarget);
        }});
      }
    }
    // Root-relative media URLs set via element properties (rather than HTML).
    for (const [kind,prop] of [[HTMLMediaElement,"src"],[HTMLImageElement,"src"],[HTMLSourceElement,"src"],[HTMLAnchorElement,"href"],[HTMLFormElement,"action"]]) {
      const descriptor = Object.getOwnPropertyDescriptor(kind.prototype,prop);
      if (descriptor && descriptor.set && descriptor.configurable) {
        Object.defineProperty(kind.prototype,prop,{...descriptor,set(value){descriptor.set.call(this,rebase(value));}});
      }
    }
  })();`;
}
function clientAllowed(req, allowedAddress) {
  return req.socket.remoteAddress === allowedAddress || req.socket.remoteAddress === '::ffff:'+allowedAddress;
}
function requestHeaders(req, port, prefix, upgrade=false) {
  const headers = {};
  for (const [key,value] of Object.entries(req.headers)) {
    if (ALLOWED_HEADERS.has(key) && value !== undefined) headers[key]=value;
  }
  const cookie=upstreamCookies(req.headers.cookie);
  if (cookie) headers.cookie=cookie;
  headers.host='127.0.0.1:'+port;
  headers['accept-encoding']='identity';
  headers['x-forwarded-prefix']=prefix;
  // Do not rewrite the client Origin: upstream may validate it. Do not forward
  // a Referer containing the private ingress path to the upstream DVR.
  delete headers.referer;
  if (upgrade) { headers.connection='Upgrade'; headers.upgrade='websocket'; }
  return headers;
}
function responseHeaders(headers,prefix,port) {
  const result={};
  const connectionTokens=String(headers.connection||'').toLowerCase().split(',').map(s=>s.trim());
  for (const [key,value] of Object.entries(headers)) {
    if (!HOP.has(key) && !connectionTokens.includes(key) && value !== undefined && key!=='set-cookie') result[key]=value;
  }
  if (headers['set-cookie']) result['set-cookie']=headers['set-cookie'].map(c=>scopeCookie(c,prefix)).filter(Boolean);
  if (headers.location) result.location=rewriteRedirect(headers.location,prefix,port);
  // Never weaken the upstream CSP or frame protections.
  return result;
}
function sendError(res, status, text) {
  if (res.headersSent) {res.destroy(); return;}
  res.writeHead(status,{'Content-Type':'text/plain; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'});
  res.end(text);
}
function validTarget(url) {return typeof url==='string' && url.startsWith('/') && !url.startsWith('//') && !url.includes('\\');}

export function createIngress({ upstreamPort=8000, allowedAddress=SUPERVISOR }={}) {
  const server=http.createServer((req,res)=>{
    if (!clientAllowed(req,allowedAddress)) return sendError(res,403,'Only the Home Assistant Supervisor may access this listener.');
    const prefix=ingressPrefix(req.headers);
    if (!prefix) return sendError(res,400,'Home Assistant Ingress path is missing. Open UHF Server from Home Assistant.');
    if (!validTarget(req.url)) return sendError(res,400,'Invalid request path.');
    if (req.url.split('?')[0]===SHIM_PATH) {
      if (req.method!=='GET') return sendError(res,405,'Method not allowed.');
      res.writeHead(200,{'Content-Type':'application/javascript; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'});
      return res.end(browserShim(prefix));
    }
    const proxy=http.request({hostname:'127.0.0.1',port:upstreamPort,method:req.method,path:req.url,headers:requestHeaders(req,upstreamPort,prefix)}, upstream=>{
      const headers=responseHeaders(upstream.headers,prefix,upstreamPort);
      const type=String(headers['content-type']||'').toLowerCase();
      const rewrite=req.method==='GET' && upstream.statusCode===200 && (!headers['content-encoding'] || headers['content-encoding']==='identity') &&
        !(headers['content-disposition']||'').toString().startsWith('attachment') &&
        (type.includes('text/html') || type.includes('text/css') || /(?:mpegurl|m3u8)/.test(type));
      if (!rewrite) {
        res.writeHead(upstream.statusCode||502,headers);
        upstream.pipe(res);
        upstream.on('error',()=>res.destroy());
        return;
      }
      let size=0, chunks=[];
      upstream.on('data',chunk=>{
        size+=chunk.length;
        if (size>MAX_TEXT_BYTES) {upstream.destroy();sendError(res,502,'The UHF web response exceeds the Ingress compatibility limit. Use the LAN interface.');return;}
        chunks.push(chunk);
      });
      upstream.on('error',()=>sendError(res,502,'UHF web interface response interrupted.'));
      upstream.on('end',()=>{
        if (res.writableEnded || res.destroyed) return;
        let body=Buffer.concat(chunks).toString('utf8');
        if (type.includes('text/html')) {
          if (!body.trim()) return sendError(res,502,'UHF returned an empty web page. Check the UHF Server add-on logs.');
          body=rewriteHtml(body,prefix);
        } else if(type.includes('text/css')) body=rewriteCss(body,prefix);
        else body=rewritePlaylist(body,prefix);
        delete headers['content-length'];delete headers['etag'];delete headers['content-md5'];delete headers['last-modified'];delete headers['content-encoding'];
        headers['cache-control']='no-store';
        res.writeHead(upstream.statusCode,headers);res.end(body);
      });
    });
    proxy.setTimeout(60000,()=>proxy.destroy(new Error('Upstream timeout')));
    proxy.on('error',()=>sendError(res,502,'UHF Server is not responding. Check the add-on logs and wait for startup.'));
    res.on('close',()=>{if(!res.writableEnded)proxy.destroy();});
    req.on('aborted',()=>proxy.destroy());
    req.pipe(proxy);
  });
  server.on('upgrade',(req,socket,head)=>{
    const prefix=ingressPrefix(req.headers);
    if (!clientAllowed(req,allowedAddress) || !prefix || !validTarget(req.url) || String(req.headers.upgrade).toLowerCase()!=='websocket') {
      return socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
    }
    const proxy=http.request({hostname:'127.0.0.1',port:upstreamPort,path:req.url,method:req.method,headers:requestHeaders(req,upstreamPort,prefix,true)});
    proxy.on('upgrade',(response,upstream,upHead)=>{
      const headers=responseHeaders(response.headers,prefix,upstreamPort);
      headers.connection='Upgrade';headers.upgrade='websocket';
      let raw='HTTP/1.1 101 Switching Protocols\r\n';
      for (const [key,val] of Object.entries(headers)) for(const v of Array.isArray(val)?val:[val]) raw+=key+': '+v+'\r\n';
      socket.write(raw+'\r\n');
      if (upHead.length) socket.write(upHead);
      if (head.length) upstream.write(head);
      socket.pipe(upstream).pipe(socket);
      socket.on('error',()=>upstream.destroy());upstream.on('error',()=>socket.destroy());
      socket.on('close',()=>upstream.destroy());upstream.on('close',()=>socket.destroy());
    });
    proxy.on('response',res=>{res.resume();socket.end('HTTP/1.1 '+res.statusCode+' Upstream response\r\nConnection: close\r\n\r\n');});
    proxy.on('error',()=>socket.destroy());
    socket.on('error',()=>proxy.destroy());
    socket.on('close',()=>proxy.destroy());
    proxy.end();
  });
  server.requestTimeout=30000;server.headersTimeout=10000;server.keepAliveTimeout=5000;
  return server;
}
