import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import vm from 'node:vm';
import { createIngress, ingressPrefix, rewriteHtml, rewriteCss, rewritePlaylist, scopeCookie, upstreamCookies, rewriteRedirect, browserShim } from '../uhf_server/ingress.mjs';

const prefix='/api/hassio_ingress/sample_token-abc123';
const ingressHeaders={'X-Ingress-Path':prefix};
async function start(t, server) {
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>new Promise(resolve=>{server.close(resolve);server.closeAllConnections();}));
  return server.address().port;
}
test('only validated Supervisor ingress prefixes are used',()=>{
  assert.equal(ingressPrefix({'x-ingress-path':prefix+'/'}),prefix);
  assert.equal(ingressPrefix({'x-forwarded-prefix':prefix}),prefix);
  assert.equal(ingressPrefix({'x-ingress-path':'/api/hassio_ingress/../evil'}),null);
  assert.equal(ingressPrefix({'x-ingress-path':'https://elsewhere.test'}),null);
  assert.equal(ingressPrefix({'x-ingress-path':prefix+'"<'}),null);
  assert.equal(ingressPrefix({}),null);
});
test('root-relative HTML, CSS and HLS references stay within the ingress prefix',()=>{
  const html=rewriteHtml('<!doctype html><html><head><link href="/assets/main.css"><script src="/assets/app.js"></script></head><body><form action="/login"><img src="/thumb.jpg"><img src="https://example.com/img.jpg"></form></body></html>',prefix);
  assert.ok(html.startsWith('<!doctype html>'));
  assert.match(html,new RegExp('<head><script src="'+prefix+'/__uhf_ha_ingress.js"'));
  assert.ok(html.includes('href="'+prefix+'/assets/main.css"'));
  assert.ok(html.includes('src="'+prefix+'/assets/app.js"'));
  assert.ok(html.includes('action="'+prefix+'/login"'));
  assert.ok(html.includes('https://example.com/img.jpg'));
  assert.equal(rewriteCss('a{background:url("/img.png")}',prefix),'a{background:url("'+prefix+'/img.png")}');
  assert.equal(rewritePlaylist('#EXTM3U\n/segments/a.ts\nrelative.ts\n#EXT-X-KEY:URI="/keys/1"\n',prefix),'#EXTM3U\n'+prefix+'/segments/a.ts\nrelative.ts\n#EXT-X-KEY:URI="'+prefix+'/keys/1"\n');
});
test('cookies are isolated from HA, redirects do not escape the prefix',()=>{
  assert.equal(scopeCookie('session=abc; Path=/; Domain=localhost; HttpOnly; SameSite=Lax',prefix),'uhfha_session=abc; Path='+prefix+'/; HttpOnly; SameSite=Lax');
  assert.equal(upstreamCookies('ingress_session=private; uhfha_session=abc; unrelated=other'),'session=abc');
  assert.equal(rewriteRedirect('/login',prefix),prefix+'/login');
  assert.equal(rewriteRedirect('http://127.0.0.1:8000/login?q=1',prefix),prefix+'/login?q=1');
  assert.equal(rewriteRedirect('https://example.com/other',prefix),'https://example.com/other');
});
test('production listener refuses non-Supervisor clients even with a forged prefix',async t=>{
  const port=await start(t,createIngress());
  assert.equal((await fetch('http://127.0.0.1:'+port+'/',{headers:ingressHeaders})).status,403);
});
test('HTTP proxy preserves auth, status, streaming range and CSP; does not leak HA cookies',async t=>{
  let sawCookie, sawBody, sawAuthorization;
  const fake=http.createServer(async(req,res)=>{
    if(req.url==='/login') {
      sawCookie=req.headers.cookie;
      sawAuthorization=req.headers.authorization;
      const parts=[];for await (const chunk of req) parts.push(chunk);sawBody=Buffer.concat(parts).toString();
      res.writeHead(302,{'Location':'/library','Set-Cookie':['session=abc; Path=/; HttpOnly; Secure; SameSite=Lax']});return res.end();
    }
    if(req.url==='/library') {
      res.writeHead(200,{'Content-Type':'text/html','Content-Security-Policy':"default-src 'self'",'X-Frame-Options':'SAMEORIGIN','ETag':'"a"'});
      return res.end('<!doctype html><head><script src="/app.js"></script></head><p>Library</p>');
    }
    if(req.url==='/video') {assert.equal(req.headers.range,'bytes=0-3');res.writeHead(206,{'Content-Type':'video/mp2t','Content-Range':'bytes 0-3/10','Content-Length':4});return res.end('abcd');}
    if(req.url==='/blank') {res.writeHead(200,{'Content-Type':'text/html'});return res.end('');}
    res.writeHead(401,{'Content-Type':'application/json'});res.end('{"error":"unauthorized"}');
  });
  const upstreamPort=await start(t,fake);
  const port=await start(t,createIngress({upstreamPort,allowedAddress:'127.0.0.1'}));
  const base='http://127.0.0.1:'+port;
  assert.equal((await fetch(base+'/')).status,400);
  let res=await fetch(base+'/login',{method:'POST',redirect:'manual',headers:{...ingressHeaders,'Content-Type':'application/json','Cookie':'ingress_session=private; uhfha_session=abc','Authorization':'Bearer DVR-only'},body:'{"password":"example"}'});
  assert.equal(res.status,302);assert.equal(res.headers.get('location'),prefix+'/library');
  assert.equal(res.headers.get('set-cookie'),'uhfha_session=abc; Path='+prefix+'/; HttpOnly; Secure; SameSite=Lax');
  assert.equal(sawCookie,'session=abc');assert.equal(sawBody,'{"password":"example"}');assert.equal(sawAuthorization,'Bearer DVR-only');
  res=await fetch(base+'/library',{headers:ingressHeaders});
  assert.equal(res.status,200);assert.equal(res.headers.get('content-security-policy'),"default-src 'self'");
  assert.equal(res.headers.get('x-frame-options'),'SAMEORIGIN');assert.equal(res.headers.get('etag'),null);
  assert.ok((await res.text()).includes(prefix+'/app.js'));
  res=await fetch(base+'/video',{headers:{...ingressHeaders,Range:'bytes=0-3'}});
  assert.equal(res.status,206);assert.equal(await res.text(),'abcd');assert.equal(res.headers.get('content-range'),'bytes 0-3/10');
  res=await fetch(base+'/missing',{headers:ingressHeaders});assert.equal(res.status,401);
  res=await fetch(base+'/blank',{headers:ingressHeaders});assert.equal(res.status,502);assert.match(await res.text(),/empty web page/);
  res=await fetch(base+'/__uhf_ha_ingress.js',{headers:ingressHeaders});assert.equal(res.status,200);assert.match(await res.text(),/XMLHttpRequest/);
});
test('browser shim parses as JavaScript and rebases fetch and XHR, not external URLs',async()=>{
  let requested,opened;
  class XHR { open(method,url) { opened={method,url}; } }
  function Element(){}
  const context={URL,Request,Proxy,Reflect,XMLHttpRequest:XHR,HTMLMediaElement:Element,HTMLImageElement:Element,HTMLSourceElement:Element,HTMLAnchorElement:Element,HTMLFormElement:Element, location:{href:'https://ha.example'+prefix+'/',host:'ha.example'},window:{fetch:(input)=>{requested=input;return input;}}};
  vm.runInNewContext(browserShim(prefix),context);
  await context.window.fetch('/library');assert.equal(requested,prefix+'/library');
  await context.window.fetch('https://example.com/asset');assert.equal(requested,'https://example.com/asset');
  await context.window.fetch('https://ha.example'+prefix+'/library');assert.equal(requested,'https://ha.example'+prefix+'/library');
  new XHR().open('GET','/api/recordings');assert.equal(opened.url,prefix+'/api/recordings');
});


test('opt-in ingress login is limited to the configured trusted user and authenticates normally', async t => {
  const userId = 'a'.repeat(32), otherId = 'b'.repeat(32);
  const secret = 'synthetic-test-password';
  let logins = 0, seen;
  const api = 'export async function signInWithPassword(p) { write(TOKEN_KEY, token.id_token); }';
  const login = 'import { signInWithPassword } from "../lib/api.js"; export async function renderLogin(){ if (methods.password_required) { return manualForm(); } }';
  const fake = http.createServer(async (req,res) => {
    if(req.url==='/lib/api.js' || req.url==='/views/login.js') {
      res.writeHead(200,{'Content-Type':'application/javascript'});
      return res.end(req.url==='/lib/api.js'?api:login);
    }
    if(req.url==='/auth/password-login') {
      const chunks=[];for await (const chunk of req) chunks.push(chunk);
      seen=JSON.parse(Buffer.concat(chunks));logins++;
      res.writeHead(seen.server_password===secret?200:401,{'Content-Type':'application/json'});
      return res.end(JSON.stringify(seen.server_password===secret?{id_token:'synthetic-session'}:{error:'invalid'}));
    }
    res.writeHead(404);res.end();
  });
  const upstreamPort=await start(t,fake);
  const port=await start(t,createIngress({upstreamPort,allowedAddress:'127.0.0.1',autoLogin:{userIds:[userId, 'd'.repeat(32)],password:secret}}));
  const base='http://127.0.0.1:'+port;
  const headers={...ingressHeaders,'X-Remote-User-Id':userId};
  const another={...ingressHeaders,'X-Remote-User-Id':otherId};
  const script=await fetch(base+'/lib/api.js',{headers});
  assert.equal(script.headers.get('cache-control'),'no-store');
  const patched=await script.text();
  assert.match(patched,/uhfHaSignIn/);
  assert.ok(!patched.includes(secret));
  const nonce=patched.match(/nonce:"([a-f0-9]{64})"/)[1];
  assert.equal(await (await fetch(base+'/lib/api.js',{headers:another})).text(),api);
  assert.equal(await (await fetch(base+'/lib/api.js',{headers:ingressHeaders})).text(),api);
  assert.match(await (await fetch(base+'/views/login.js',{headers})).text(),/uhfHaSignIn/);
  assert.equal(await (await fetch(base+'/views/login.js',{headers:another})).text(),login);
  const attempt=(h, n=nonce)=>fetch(base+'/__uhf_ha_login',{method:'POST',headers:{...h,'Content-Type':'application/json'},body:JSON.stringify({device_id:'test-device',nonce:n})});
  assert.equal((await attempt(another)).status,403);
  assert.equal((await attempt(ingressHeaders)).status,403);
  assert.equal((await attempt(headers,'incorrect')).status,403);
  assert.equal(logins,0);
  const result=await attempt(headers);
  assert.equal(result.status,200);
  assert.deepEqual(await result.json(),{id_token:'synthetic-session'});
  assert.deepEqual(seen,{server_password:secret,device_id:'test-device'});
  assert.equal((await attempt(headers)).status,429);
  assert.equal(logins,1);
  const second={...ingressHeaders,'X-Remote-User-Id':'d'.repeat(32)};
  assert.match(await(await fetch(base+'/lib/api.js',{headers:second})).text(),/uhfHaSignIn/);
  assert.equal((await attempt(second)).status,200);
  assert.equal(logins,2);
  // Direct/manual login is forwarded normally, even for another HA user.
  const manual=await fetch(base+'/auth/password-login',{method:'POST',headers:{...another,'Content-Type':'application/json'},body:JSON.stringify({server_password:secret,device_id:'manual-device'})});
  assert.equal(manual.status,200);
  assert.equal(seen.device_id,'manual-device');
  const disabled=await start(t,createIngress({upstreamPort,allowedAddress:'127.0.0.1'}));
  assert.equal((await fetch('http://127.0.0.1:'+disabled+'/__uhf_ha_login',{method:'POST',headers})).status,403);
});

test('failed upstream sign-in does not disclose password and preserves original manual form', async t => {
  const userId='c'.repeat(32), secret='synthetic-private-secret';
  const api='export async function signInWithPassword(p) { write(TOKEN_KEY, token.id_token); }';
  const fake=http.createServer((req,res)=>{
    if(req.url==='/lib/api.js') {res.writeHead(200,{'Content-Type':'application/javascript'});return res.end(api);}
    if(req.url==='/auth/password-login'){req.resume();res.writeHead(401,{'Content-Type':'application/json'});return res.end(JSON.stringify({error:secret}));}
    res.writeHead(200,{'Content-Type':'application/javascript'});res.end('manual fallback');
  });
  const upstreamPort=await start(t,fake);
  const config={userIds:[userId],password:secret};
  const messages=[];
  const port=await start(t,createIngress({upstreamPort,allowedAddress:'127.0.0.1',autoLogin:config,log:m=>messages.push(m)}));
  const base='http://127.0.0.1:'+port;
  const headers={...ingressHeaders,'X-Remote-User-Id':userId};
  const source=await(await fetch(base+'/lib/api.js',{headers})).text();
  const nonce=source.match(/nonce:"([a-f0-9]{64})"/)[1];
  const result=await fetch(base+'/__uhf_ha_login',{method:'POST',headers:{...headers,'Content-Type':'application/json'},body:JSON.stringify({nonce,device_id:'test'})});
  assert.equal(result.status,503);
  assert.ok(!(await result.text()).includes(secret));
  assert.ok(messages.some(m=>m.includes('identity matched')));
  assert.ok(messages.some(m=>m.includes('API module compatibility hook attached')));
  assert.ok(messages.some(m=>m.includes('HTTP 401')));
  assert.ok(messages.some(m=>m.includes('keeping manual login')));
  assert.ok(messages.every(m=>!m.includes(secret)&&!m.includes(userId)&&!m.includes(nonce)));
  assert.equal(await(await fetch(base+'/views/login.js',{headers})).text(),'manual fallback');
  const production=await start(t,createIngress({upstreamPort,autoLogin:config}));
  assert.equal((await fetch('http://127.0.0.1:'+production+'/__uhf_ha_login',{method:'POST',headers})).status,403);
});

test('authorized Ingress HTML refreshes only the local module graph without caching or exposing passwords',async t=>{
  const id='e'.repeat(32), secret='synthetic-cache-test';
  const html='<html><head></head><body><script type="module" src="./app.js"></script></body></html>';
  const app='import { login } from "./views/login.js"; import("./lib/api.js"); import("https://example.test/asset.js");';
  const login='import { signInWithPassword } from "../lib/api.js"; export async function renderLogin(){ if (methods.password_required) { return manualForm(); } }';
  const api='export async function signInWithPassword(p) { write(TOKEN_KEY, token.id_token); }';
  const routes={'/app.js':app,'/views/login.js':login,'/lib/api.js':api};
  const fake=http.createServer((req,res)=>{
    if(req.url==='/') {res.writeHead(200,{'Content-Type':'text/html'});return res.end(html);}
    if(routes[req.url]) {
      assert.equal(req.headers['if-none-match'],undefined);
      res.writeHead(200,{'Content-Type':'application/javascript','Cache-Control':'max-age=86400','ETag':'"stale"'});
      return res.end(routes[req.url]);
    }
    res.writeHead(404);res.end();
  });
  const upstreamPort=await start(t,fake);
  const port=await start(t,createIngress({upstreamPort,allowedAddress:'127.0.0.1',autoLogin:{userIds:[id],password:secret}}));
  const base='http://127.0.0.1:'+port, headers={...ingressHeaders,'X-Remote-User-Id':id};
  const result=await(await fetch(base+'/',{headers})).text();
  const rev=result.match(/app\.js\?uhf_ha_rev=([a-f0-9]{16})/)[1];
  const script=await fetch(base+'/app.js?uhf_ha_rev='+rev,{headers:{...headers,'If-None-Match':'"stale"'}});
  assert.equal(script.headers.get('cache-control'),'no-store');
  const text=await script.text();
  assert.ok(text.includes('./views/login.js?uhf_ha_rev='+rev));
  assert.ok(text.includes('./lib/api.js?uhf_ha_rev='+rev));
  assert.ok(text.includes('https://example.test/asset.js"'));
  const patched=await(await fetch(base+'/views/login.js?uhf_ha_rev='+rev,{headers})).text();
  assert.match(patched,/uhfHaSignIn/);
  assert.ok(patched.includes('../lib/api.js?uhf_ha_rev='+rev));
  const apiPatched=await(await fetch(base+'/lib/api.js?uhf_ha_rev='+rev,{headers})).text();
  assert.match(apiPatched,/uhfHaSignIn/);
  assert.ok(!apiPatched.includes(secret));
  const normal=await(await fetch(base+'/',{headers:ingressHeaders})).text();
  assert.ok(!normal.includes('uhf_ha_rev'));
});

test('diagnostics link and download are limited to trusted Ingress clients',async t=>{
  const fake=http.createServer((req,res)=>{res.writeHead(200,{'Content-Type':'text/html'});res.end('<html><body>UHF</body></html>')});
  const upstreamPort=await start(t,fake);
  const diagnostics=()=>({report_version:1,status:'online'});
  const denied=await start(t,createIngress({upstreamPort,diagnostics}));
  assert.equal((await fetch('http://127.0.0.1:'+denied+'/__uhf_ha_diagnostics',{headers:ingressHeaders})).status,403);
  const port=await start(t,createIngress({upstreamPort,allowedAddress:'127.0.0.1',diagnostics}));
  const base='http://127.0.0.1:'+port;
  assert.equal((await fetch(base+'/__uhf_ha_diagnostics')).status,400);
  assert.equal((await fetch(base+'/__uhf_ha_diagnostics',{method:'POST',headers:ingressHeaders})).status,405);
  const response=await fetch(base+'/__uhf_ha_diagnostics',{headers:ingressHeaders});
  assert.equal(response.status,200);
  assert.match(response.headers.get('content-disposition'),/attachment/);
  assert.equal(response.headers.get('cache-control'),'no-store');
  assert.deepEqual(await response.json(),diagnostics());
  assert.match(await (await fetch(base+'/',{headers:ingressHeaders})).text(),/Download UHF diagnostics/);
});
