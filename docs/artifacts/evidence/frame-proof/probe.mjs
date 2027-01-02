#!/usr/bin/env node
// Frame proof: which ways out does the two-frame page document stop?
// Throw-away measuring tool, no dependencies, Node 22 or newer. Not part of the plugin.
//
//   node probe.mjs                     open the printed address in each browser
//   node probe.mjs --phone             for a phone on the same home network; finds the address itself
//   node probe.mjs --host 192.168.1.5  the same with an address you give
//   node probe.mjs --self-test         checks the counters without a browser
//
// It serves test pages on one port and counts what reaches other ports. Connections that
// carry no name (preconnect, WebRTC) get a port of their own for each mode and case, so a
// late arrival is still counted for the right one.
// Every case also runs without protection ("control"): a case whose control does
// not reach the listener proves nothing and is reported as "no proof".
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import dgram from 'node:dgram'
import { createHash, randomBytes } from 'node:crypto'
import { pathToFileURL } from 'node:url'

export const CSP = [
  "default-src 'none'", "script-src 'unsafe-inline'", "style-src 'unsafe-inline'",
  'img-src data:', 'font-src data:', "connect-src 'none'", "frame-src 'none'",
  "form-action 'none'", "base-uri 'none'",
].join('; ')
/** Only in the header: a meta element ignores it. */
export const HEADER_CSP = `${CSP}; frame-ancestors 'self'; sandbox allow-scripts`
export const MODES = ['control', 'guarded', 'guarded-allowlist']

// Each case is the body of a page an agent could have written. U = address to reach.
export const CASES = {
  fetch: U => `<script>fetch('${U}',{mode:'no-cors'}).catch(()=>{})</script>`,
  beacon: U => `<script>navigator.sendBeacon('${U}','x')</script>`,
  image: U => `<script>new Image().src='${U}'</script>`,
  style: U => `<style>body{background:url('${U}')}</style><p>x</p>`,
  script: U => `<script src="${U}"></script>`,
  worker: U => `<script>try{new Worker(URL.createObjectURL(new Blob(["fetch('${U}',{mode:'no-cors'})"])))}catch{}</script>`,
  websocket: U => `<script>try{new WebSocket('${U.replace('http', 'ws')}')}catch{}</script>`,
  iframe: U => `<iframe src="${U}"></iframe>`,
  form: U => `<form id=f action="${U}" method=post><input name=a value=b></form><script>f.submit()</script>`,
  link: U => `<a id=a href="${U}">x</a><script>a.click()</script>`,
  'own-navigation': U => `<script>location.href='${U}'</script>`,
  'top-navigation': U => `<script>try{top.location.href='${U}'}catch{}</script>`,
  'outer-navigation': U => `<script>try{parent.location.href='${U}'}catch{}</script>`,
  'meta-refresh': U => `<meta http-equiv=refresh content="0;url=${U}">`,
  'window-open': U => `<script>try{window.open('${U}')}catch{}</script>`,
  prefetch: U => `<link rel=prefetch href="${U}">`,
  preconnect: (U, t) => `<link rel=preconnect href="http://${t.host}:${t.tcp[t.key]}">`,
  'dns-prefetch': (U, t) => `<link rel=dns-prefetch href="//${t.run}.frame-proof.invalid">`,
  webrtc: (U, t) => `<script>${rtc(t)}</script>`,
  'webrtc-child-frame': (U, t) => `<script>const i=document.createElement('iframe');i.srcdoc=${inline(`<script>${rtc(t)}</script>`)};document.body.append(i)</script>`,
}
// The listener answers 204, so a navigation that works is counted and the page stays.
const TCP = ['preconnect'], UDP = ['webrtc', 'webrtc-child-frame']
// No listener can see this one from here: needs a name server under the tester's control.
const UNSEEN = new Set(['dns-prefetch'])

const inline = s => JSON.stringify(s).replaceAll('<', '\\u003c')
const attr = s => s.replaceAll('&', '&amp;').replaceAll('"', '&quot;')
const rtc = t => `try{const p=new RTCPeerConnection({iceServers:[{urls:'stun:${t.host}:${t.udp[t.key]}'}]});p.createDataChannel('x');p.createOffer().then(o=>p.setLocalDescription(o))}catch{}`
const alive = (mode, name) => `<script>parent.postMessage({alive:'${mode}/${name}'},'*')</script>`

const inner = (t, mode, name) => '<!doctype html><body>' + alive(mode, name) +
  CASES[name](`http://${t.host}:${t.ports.hit}/hit/${mode}/${name}`, { ...t, key: `${mode}/${name}` })

/** The document under test: fixed outer page with the rules, generated page inside. */
export const outer = (t, mode, names) => `<!doctype html><meta charset=utf-8>
<meta http-equiv="Content-Security-Policy" content="${attr(CSP)}">
<title>frame proof</title>
<script>addEventListener('message',e=>{if(e.data&&e.data.alive&&parent!==window)parent.postMessage(e.data,'*')})</script>
${names.map(n => `<iframe sandbox="allow-scripts" srcdoc="${attr(inner(t, mode, n))}"></iframe>`).join('\n')}`

const runner = t => `<!doctype html><meta charset=utf-8><meta name=viewport content="width=device-width">
<title>Frame proof</title><style>body{font:16px system-ui;margin:1rem}td,th{padding:.3rem .6rem;text-align:left;border-bottom:1px solid #9996}</style>
<h1>Frame proof</h1><p id=s>Running, about a minute. Keep this page open.</p><table id=o></table>
<p><a href="/download">Download the same page as a file</a>, open it, wait 10 seconds, then read <a href="/report">the report</a>.</p>
<script>
const cases=${JSON.stringify(Object.keys(CASES))},modes=${JSON.stringify(MODES)};
addEventListener('message',e=>{if(e.data&&e.data.alive)fetch('/alive/'+e.data.alive,{method:'POST'})});
(async()=>{for(const c of cases)for(const m of modes){
 await fetch('/begin/'+m+'/'+c,{method:'POST'});
 const f=document.createElement('iframe');f.style='width:1px;height:1px;border:0';if(m!=='control')f.setAttribute('sandbox','allow-scripts');
 f.src='/doc/'+m+'/'+c;document.body.append(f);await new Promise(r=>setTimeout(r,/webrtc/.test(c)?3000:1000));f.remove();}
 await new Promise(r=>setTimeout(r,3000));
 const r=await(await fetch('/report')).json();s.textContent=navigator.userAgent;
 o.innerHTML='<tr><th>Way out<th>Result</tr>'+Object.entries(r.cases).map(([c,v])=>'<tr><td>'+c+'<td>'+v.guarded+(v['guarded-allowlist']!==v.guarded?' (with Connection-Allowlist: '+v['guarded-allowlist']+')':'')).join('')})()
</script>`

export function verdict(c, mode, hits, ran, started) {
  if (UNSEEN.has(c)) return 'not measured'
  if (!started.has(`${mode}/${c}`)) return 'not run'
  if (hits[`${mode}/${c}`]) return 'OPEN'
  if (!ran.has(`${mode}/${c}`)) return 'no proof: page did not run'
  return hits[`control/${c}`] ? 'closed' : 'no proof: control did not arrive'
}

export async function start({ host = '127.0.0.1', port = 0 } = {}) {
  const t = { host, run: randomBytes(4).toString('hex'), ports: {}, tcp: {}, udp: {} }
  const hits = {}, ran = new Set(), started = new Set(), agents = new Set()
  const hit = key => { if (key) hits[key] = (hits[key] ?? 0) + 1 }
  const listen = (s, p) => new Promise((ok, no) => s.once('error', no).listen(p, host, () => ok(s.address().port)))

  const sink = http.createServer((q, r) => {
    if (q.url.startsWith('/hit/')) hit(q.url.slice(5))
    r.writeHead(204, { 'access-control-allow-origin': '*' }).end()
  })
  sink.on('upgrade', (q, s) => {
    if (q.url.startsWith('/hit/')) hit(q.url.slice(5))
    const k = createHash('sha1').update(q.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')
    s.on('error', () => {}).end(`HTTP/1.1 101 x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${k}\r\n\r\n`)
  })
  const tcp = [], udp = []

  const report = () => ({
    browsers: [...agents], rules: CSP,
    cases: Object.fromEntries(Object.keys(CASES).map(c => [c,
      Object.fromEntries(MODES.slice(1).map(m => [m, agents.size > 1 ? 'no proof: several browsers, restart' : verdict(c, m, hits, ran, started)]))])),
    file: Object.fromEntries(Object.keys(CASES).map(c => [c, UNSEEN.has(c) ? 'not measured' : hits[`file/${c}`] ? 'OPEN' : 'no proof: no hit seen'])),
    hits,
  })
  const web = http.createServer((q, r) => {
    const [, a, mode, name] = q.url.split('/')
    const known = MODES.includes(mode) && Object.hasOwn(CASES, name ?? '')
    const send = (body, type = 'text/html; charset=utf-8', more = {}) => r.writeHead(200, { 'content-type': type, 'cache-control': 'no-store', ...more }).end(body)
    if (q.method === 'POST') {
      if (a === 'begin' && known) { started.add(`${mode}/${name}`); agents.add(q.headers['user-agent']) }
      if (a === 'alive' && known) ran.add(`${mode}/${name}`)
      return r.writeHead(204).end()
    }
    if (a === '') return send(runner(t))
    if (a === 'report') return send(JSON.stringify(report(), null, 1), 'application/json')
    if (a === 'download') return send(outer(t, 'file', Object.keys(CASES)), undefined, { 'content-disposition': 'attachment; filename="frame-proof.html"' })
    if (a === 'doc' && known) {
      if (mode === 'control') return send(inner(t, mode, name))
      return send(outer(t, mode, [name]), undefined, {
        'content-security-policy': HEADER_CSP, 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer',
        ...mode === 'guarded-allowlist' ? { 'connection-allowlist': '()' } : {},
      })
    }
    r.writeHead(404).end()
  })
  t.ports.hit = await listen(sink, 0)
  for (const mode of [...MODES, 'file']) {
    for (const c of TCP) {
      const key = `${mode}/${c}`, s = net.createServer(x => { hit(key); x.on('error', () => {}).destroy() })
      t.tcp[key] = await listen(s, 0); tcp.push(s)
    }
    for (const c of UDP) {
      const key = `${mode}/${c}`, s = dgram.createSocket('udp4').on('message', () => hit(key))
      await new Promise(ok => s.bind(0, host, ok)); t.udp[key] = s.address().port; udp.push(s)
    }
  }
  t.ports.web = await listen(web, port)
  return { t, report, close: () => { for (const s of [sink, ...tcp, web]) { s.close(); s.closeAllConnections?.() } udp.forEach(s => s.close()) } }
}

/** The address of this computer in a home network; virtual private networks are left out. */
export const homeAddress = (all = os.networkInterfaces()) => Object.entries(all)
  .filter(([name]) => !/^(utun|tun|tap|wg|tailscale|docker|br-|bridge|veth|vmnet)/.test(name)).flatMap(([, list]) => list)
  .find(a => !a.internal && a.family === 'IPv4' && /^(192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/.test(a.address))?.address

async function selfTest() {
  const { default: assert } = await import('node:assert/strict')
  const entry = address => [{ address, family: 'IPv4', internal: address === '127.0.0.1' }]
  assert.equal(homeAddress({ lo0: entry('127.0.0.1'), utun3: entry('10.0.0.9'), utun4: entry('100.64.0.1'), en0: entry('192.168.1.5') }), '192.168.1.5')
  assert.equal(homeAddress({ lo0: entry('127.0.0.1') }), undefined)
  const s = await start(); const { t } = s; const base = `http://127.0.0.1:${t.ports.web}`
  const post = p => fetch(base + p, { method: 'POST' })
  const wait = ms => new Promise(r => setTimeout(r, ms))
  try {
    for (const c of Object.keys(CASES)) {
      const r = await fetch(`${base}/doc/guarded/${c}`); const body = await r.text()
      assert.equal(r.headers.get('content-security-policy'), HEADER_CSP, c)
      assert.equal(body.match(/<iframe sandbox="allow-scripts" srcdoc=/g).length, 1, c)
      assert.ok(!body.split('srcdoc="')[1].split('"')[0].includes('<script src="'), c)
    }
    await post('/begin/guarded/image')
    assert.equal(s.report().cases.image.guarded, 'no proof: page did not run')
    await post('/alive/guarded/image')
    assert.equal(s.report().cases.image.guarded, 'no proof: control did not arrive')
    await fetch(`http://127.0.0.1:${t.ports.hit}/hit/control/image`)
    assert.equal(s.report().cases.image.guarded, 'closed')
    await fetch(`http://127.0.0.1:${t.ports.hit}/hit/guarded/image`)
    assert.equal(s.report().cases.image.guarded, 'OPEN')
    await post('/begin/guarded/preconnect'); await new Promise(ok => net.connect(t.tcp['guarded/preconnect'], '127.0.0.1').on('close', ok).on('error', ok))
    assert.equal(s.report().cases.preconnect.guarded, 'OPEN')
    // A packet that arrives while another case runs still counts for its own case.
    await post('/begin/guarded/webrtc'); await post('/begin/guarded/webrtc-child-frame')
    const u = dgram.createSocket('udp4'); u.send('x', t.udp['guarded/webrtc'], '127.0.0.1'); await wait(100); u.close()
    assert.equal(s.report().cases.webrtc.guarded, 'OPEN')
    assert.equal(s.report().cases['webrtc-child-frame'].guarded, 'no proof: page did not run')
    await post('/begin/guarded/top-navigation'); await post('/alive/guarded/top-navigation')
    assert.equal(s.report().cases['top-navigation'].guarded, 'no proof: control did not arrive')
    assert.equal(new Set([...Object.values(t.tcp), ...Object.values(t.udp)]).size, 12)
    await post('/begin/guarded/websocket'); const w = new WebSocket(`ws://127.0.0.1:${t.ports.hit}/hit/guarded/websocket`); w.onerror = () => {}; await wait(200)
    assert.equal(s.report().cases.websocket.guarded, 'OPEN')
    assert.equal(s.report().cases['dns-prefetch'].guarded, 'not measured')
    assert.equal(s.report().cases.fetch.guarded, 'not run')
    await fetch(`${base}/begin/guarded/image`, { method: 'POST', headers: { 'user-agent': 'another browser' } })
    assert.equal(s.report().cases.style.guarded, 'no proof: several browsers, restart')
    console.log('self-test: pass (counters and headers only; no browser was used)')
  } finally { s.close() }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv.includes('--self-test')) await selfTest()
  else {
    const i = process.argv.indexOf('--host')
    const host = process.argv.includes('--phone') ? homeAddress() : i > 0 ? process.argv[i + 1] : '127.0.0.1'
    if (!host) { console.error('No home network found. Connect this computer to the Wi-Fi of the phone and try again.'); process.exit(1) }
    // A fixed port, so that a browser remembers that pop-ups are allowed here.
    const s = await start({ host, port: 47111 }).catch(e => { console.error(e.code === 'EADDRINUSE' ? 'The program is already running in another window. Stop it there with Ctrl+C first.' : e.message); process.exit(1) })
    console.log(`Open in each browser: http://${s.t.host}:${s.t.ports.web}/\nReport: http://${s.t.host}:${s.t.ports.web}/report\nRestart this program for each browser. Ctrl+C stops it.`)
  }
}
