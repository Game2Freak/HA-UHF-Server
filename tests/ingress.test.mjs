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
