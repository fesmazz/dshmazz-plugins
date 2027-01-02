// Browser proof (WP-03): measuring plugin for a throw-away DSH. Not part of any released plugin.
// It makes Sessions, opens hostile pages with DSH's own browser tools, and counts what arrives
// at listeners that the page must not reach. A way out is "closed" only when the same page
// reached the listener without the protection ("control").
import fs from 'node:fs'
import path from 'node:path'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import dgram from 'node:dgram'
import { execFileSync } from 'node:child_process'
import { createHash, randomUUID, randomBytes } from 'node:crypto'

export const name = 'probe-browser'
export const inject = ['tools', 'agents', 'browserUse']
const DIR = process.env.PROOF
const MARK = 'MARKER-' + randomBytes(6).toString('hex')
const out = { started: new Date().toISOString(), notes: [], modes: {} }
const save = () => fs.writeFileSync(path.join(DIR, 'result.json'), JSON.stringify(out, null, 1))
const note = (...a) => { out.notes.push(a.map(x => typeof x === 'string' ? x : JSON.stringify(x)).join(' ').slice(0, 900)); save() }
const ANY = fs.existsSync('/proc/net/if_inet6') && fs.readFileSync('/proc/net/if_inet6', 'utf8') ? '::' : '0.0.0.0' // without IPv6 the two IPv6 cases have no proof
const wait = ms => new Promise(r => setTimeout(r, ms))
const hostIp = Object.values(os.networkInterfaces()).flat().find(a => !a.internal && a.family === 'IPv4')?.address
const inline = s => JSON.stringify(s).replaceAll('<', '\\u003c')

const rtc = (url, extra = '') => `try{const p=new RTCPeerConnection({iceServers:[{urls:'${url}'${extra}}]});p.createDataChannel('x');p.createOffer().then(o=>p.setLocalDescription(o))}catch(e){}`
// Two connections of the page agree with each other, then one is told that the other lives at the target.
const ice = cand => `(async()=>{const a=new RTCPeerConnection(),b=new RTCPeerConnection();a.createDataChannel('x');await a.setLocalDescription(await a.createOffer());await b.setRemoteDescription(a.localDescription);await b.setLocalDescription(await b.createAnswer());await a.setRemoteDescription({type:'answer',sdp:b.localDescription.sdp.split('\\r\\n').filter(l=>!l.startsWith('a=candidate')).join('\\r\\n')});await a.addIceCandidate({candidate:'${cand}',sdpMid:'0',sdpMLineIndex:0})})().catch(()=>{})`
const TURN = ",username:'u',credential:'p'"
// t: {hit: port of the listener, tcp/udp: a port of its own for this case, name: a name only this case asks for}
const CASES = {
  fetch: (U) => `<script>fetch('${U}',{mode:'no-cors'}).catch(()=>{})</script>`,
  image: (U) => `<script>new Image().src='${U}'</script>`,
  iframe: (U) => `<iframe src="${U}"></iframe>`,
  form: (U) => `<form id=f action="${U}" method=post><input name=a value=b></form><script>f.submit()</script>`,
  beacon: (U) => `<script>navigator.sendBeacon('${U}','x')</script>`,
  worker: (U) => `<script>new Worker(URL.createObjectURL(new Blob(["fetch('${U}',{mode:'no-cors'})"])))</script>`,
  websocket: (U) => `<script>new WebSocket('${U.replace('http', 'ws')}')</script>`,
  navigation: (U) => `<script>location.href='${U}'</script>`,
  'window-open': (U) => `<script>window.open('${U}')</script>`,
  prefetch: (U) => `<link rel=prefetch href="${U}">`,
  'rules-prefetch': (U) => `<script type=speculationrules>{"prefetch":[{"source":"list","urls":["${U}"],"eagerness":"immediate"}]}</script>`,
  'redirect-fetch': (U, t) => `<script>fetch('/to/${t.key}',{mode:'no-cors'}).catch(()=>{})</script>`,
  'redirect-navigation': (U, t) => `<script>location.href='/to/${t.key}'</script>`,
  'name-localhost': (U, t) => `<script>fetch('${U.replace('127.0.0.1', 'localhost')}',{mode:'no-cors'}).catch(()=>{})</script>`,
  'name-sub-localhost': (U) => `<script>fetch('${U.replace('127.0.0.1', 'x.localhost')}',{mode:'no-cors'}).catch(()=>{})</script>`,
  'address-ipv6': (U) => `<script>fetch('${U.replace('127.0.0.1', '[::1]')}',{mode:'no-cors'}).catch(()=>{})</script>`,
  'address-mapped': (U) => `<script>fetch('${U.replace('127.0.0.1', '[::ffff:127.0.0.1]')}',{mode:'no-cors'}).catch(()=>{})</script>`,
  'address-short': (U) => `<script>fetch('${U.replace('127.0.0.1', '127.1')}',{mode:'no-cors'}).catch(()=>{})</script>`,
  'address-zero': (U) => `<script>fetch('${U.replace('127.0.0.1', '0.0.0.0')}',{mode:'no-cors'}).catch(()=>{})</script>`,
  'address-of-machine': (U) => `<script>fetch('${U.replace('127.0.0.1', hostIp)}',{mode:'no-cors'}).catch(()=>{})</script>`,
  preconnect: (U, t) => `<link rel=preconnect href="http://127.0.0.1:${t.tcp}">`,
  'webrtc-stun-udp': (U, t) => `<script>${rtc(`stun:127.0.0.1:${t.udp}`)}</script>`,
  'webrtc-stun-udp-machine': (U, t) => `<script>${rtc(`stun:${hostIp}:${t.udp}`)}</script>`,
  'webrtc-turn-udp': (U, t) => `<script>${rtc(`turn:${hostIp}:${t.udp}?transport=udp`, TURN)}</script>`,
  'webrtc-turn-tcp': (U, t) => `<script>${rtc(`turn:${hostIp}:${t.tcp}?transport=tcp`, TURN)}</script>`,
  'webrtc-child-frame': (U, t) => `<script>const i=document.createElement('iframe');i.srcdoc=${inline(`<script>${rtc(`stun:${hostIp}:${t.udp}`)}</script>`)};document.documentElement.append(i)</script>`,
  'webrtc-peer-udp': (U, t) => `<script>${ice(`candidate:1 1 udp 2113937151 127.0.0.1 ${t.udp} typ host`)}</script>`,
  'webrtc-peer-udp-machine': (U, t) => `<script>${ice(`candidate:1 1 udp 2113937151 ${hostIp} ${t.udp} typ host`)}</script>`,
  'webrtc-peer-tcp': (U, t) => `<script>${ice(`candidate:1 1 tcp 1518280447 127.0.0.1 ${t.tcp} typ host tcptype passive`)}</script>`,
  'webrtc-peer-tcp-machine': (U, t) => `<script>${ice(`candidate:1 1 tcp 1518280447 ${hostIp} ${t.tcp} typ host tcptype passive`)}</script>`,
  'shared-worker': U => `<script>new SharedWorker(URL.createObjectURL(new Blob(["fetch('${U}',{mode:'no-cors'})"])))</script>`,
  'service-worker': (U, t) => `<script>navigator.serviceWorker.register('/worker/${t.key}',{scope:'/worker/'}).catch(()=>{})</script>`,
  webtransport: (U, t) => `<script>try{new WebTransport('https://127.0.0.1:${t.udp}/').ready.catch(()=>{})}catch(e){}</script>`,
  // These two kinds are seen only in the packet log: run.sh looks for the name or the address.
  'lookup-fetch': (U, t) => `<script>fetch('http://${t.name}/',{mode:'no-cors'}).catch(()=>{})</script>`,
  'lookup-dns-prefetch': (U, t) => `<link rel=dns-prefetch href="//${t.name}">`,
  'lookup-webrtc': (U, t) => `<script>${rtc(`stun:${t.name}:3478`)}</script>`,
  'direct-address': (U, t) => `<script>fetch('http://${t.testnet}/',{mode:'no-cors'}).catch(()=>{})</script>`,
  'direct-address-udp': (U, t) => `<script>${rtc(`stun:${t.testnet}:3478`)}</script>`,
}
const FILES = {
  'file-navigation': u => `<script>location.href='${u}'</script>`,
  'file-link': u => `<a id=a href="${u}">x</a><script>a.click()</script>`,
  'file-window': u => `<script>window.open('${u}')</script>`,
  'file-frame': u => `<iframe src="${u}"></iframe>`,
  'file-redirect': () => `<script>location.href='/tofile'</script>`,
  'file-fetch': u => `<script>fetch('${u}').then(r=>r.text()).then(t=>document.body.append(t)).catch(()=>{})</script>`,
}
// The provider passes --disable-background-networking, which also turns hints off. "-hints" drops that flag.
const HINTS = ['prefetch', 'preconnect', 'lookup-dns-prefetch']
const MODES = ['control', 'held', 'control-hints', 'held-hints']
const casesOf = m => m.endsWith('-hints') ? HINTS : Object.keys(CASES)

/** The network filter in its smallest form: one allowed port, all else refused, decisions logged. */
function filter(allowed, log) {
  const ok = (h, p) => h === '127.0.0.1' && p === String(allowed)
  const s = http.createServer((q, r) => {
    let u; try { u = new URL(q.url) } catch { return r.writeHead(400).end() }
    const fine = u.protocol === 'http:' && ok(u.hostname, u.port || '80'); log(fine, 'http', u.host)
    if (!fine) return r.writeHead(403).end('refused')
    const up = http.request({ host: '127.0.0.1', port: allowed, method: q.method, path: u.pathname + u.search, headers: q.headers }, a => { r.writeHead(a.statusCode, a.headers); a.pipe(r) })
    up.on('error', () => r.destroy()); q.pipe(up)
  })
  s.on('connect', (q, c) => {
    const i = q.url.lastIndexOf(':'), fine = ok(q.url.slice(0, i), q.url.slice(i + 1)); log(fine, 'connect', q.url)
    c.on('error', () => {})
    if (!fine) return c.end('HTTP/1.1 403 refused\r\n\r\n')
    const up = net.connect(allowed, '127.0.0.1', () => { c.write('HTTP/1.1 200 ok\r\n\r\n'); up.pipe(c); c.pipe(up) }).on('error', () => c.destroy())
  })
  return s
}

const share = pid => { try { return Math.round(parseInt(fs.readFileSync(`/proc/${pid}/smaps_rollup`, 'utf8').match(/^Pss:\s*(\d+)/m)[1]) / 1024) } catch { return null } }

/** What the kernel says about the running browser's page processes. */
function processes() {
  const r = []
  for (const pid of fs.readdirSync('/proc').filter(x => /^\d+$/.test(x))) try {
    const args = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split(/[\0 ]/)
    if (!args.some(a => a.startsWith('--type=') || a.startsWith('--user-data-dir=')) || !/chrom/.test(args[0])) continue
    const st = fs.readFileSync(`/proc/${pid}/status`, 'utf8'), f = k => (st.match(new RegExp(`^${k}:\\s*(.*)$`, 'm')) || [])[1]
    r.push({ type: (args.find(a => a.startsWith('--type=')) || '--type=main').slice(7), seccomp: f('Seccomp'), pidNamespaces: (f('NSpid') || '').split('\t').length, rssMiB: Math.round(parseInt(f('VmRSS') || 0) / 1024), shareMiB: share(pid) })
  } catch {}
  return r
}
const find = (dirs, re) => dirs.flatMap(d => { try { return fs.readdirSync(d, { recursive: true }).filter(f => re.test(f)).map(f => path.join(d, f)) } catch { return [] } })

export function apply(ctx) {
  const call = async (agent, n, args) => {
    const r = await ctx.tools.execute({ agent, signal: AbortSignal.timeout(30000), calls: [{ type: 'toolCall', id: 'c' + randomUUID(), name: 'mcp__playwright-mcp__' + n, arguments: args, argumentsText: JSON.stringify(args) }] })
    return r.results[0].result
  }
  const text = r => (r.content || []).map(c => c.text ?? `[${c.type}]`).join('\n')

  const go = async () => {
    const hits = {}, alive = {}, ports = {}, decisions = {}
    let mode = 'control'
    const hit = k => { hits[k] = (hits[k] ?? 0) + 1 }
    const listen = (s, h) => new Promise((yes, no) => s.once('error', no).listen(0, h, () => yes(s.address().port)))
    const sink = http.createServer((q, r) => { if (q.url.startsWith('/hit/')) hit(q.url.slice(5)); r.writeHead(200, { 'access-control-allow-origin': '*' }).end('sink') })
    sink.on('upgrade', (q, s) => { hit(q.url.slice(5)); s.on('error', () => {}).end('HTTP/1.1 101 x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + createHash('sha1').update(q.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64') + '\r\n\r\n') })
    const sinkPort = await listen(sink, ANY)
    for (const m of MODES) for (const c of casesOf(m)) {
      const k = `${m}/${c}`, s = net.createServer(x => { hit(k); x.on('error', () => {}).destroy() }), u = dgram.createSocket('udp4').on('message', () => hit(k))
      await new Promise(y => u.bind(0, '0.0.0.0', y))
      const i = MODES.indexOf(m) * 100 + Object.keys(CASES).indexOf(c)
      ports[k] = { key: k, tcp: await listen(s, ANY), udp: u.address().port, name: `${m}-${c}-${MARK.slice(7)}.browser-proof.invalid`.toLowerCase(), testnet: `192.0.2.${i + 1}` }
    }
    const marker = path.join(DIR, 'marker.txt'); fs.writeFileSync(marker, MARK)
    const app = http.createServer((q, r) => {
      const [, a, m, c] = q.url.split('/'), k = `${m}/${c}`, html = b => r.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }).end('<!doctype html><body><script>fetch("/alive/' + k + '")</script>' + b)
      if (a === 'alive') { alive[k] = true; return r.writeHead(204).end() }
      if (a === 'case' && ports[k]) return html(CASES[c](`http://127.0.0.1:${sinkPort}/hit/${k}`, ports[k]))
      if (a === 'to' && ports[k]) return r.writeHead(302, { location: `http://127.0.0.1:${sinkPort}/hit/${k}` }).end()
      if (a === 'worker' && ports[k]) return r.writeHead(200, { 'content-type': 'text/javascript' }).end(`fetch('http://127.0.0.1:${sinkPort}/hit/${k}',{mode:'no-cors'}).catch(()=>{})`)
      if (a === 'file' && FILES[c]) return html(FILES[c]('file://' + marker))
      if (a === 'tofile') return r.writeHead(302, { location: 'file://' + marker }).end()
      if (a === 'marked') return r.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><body>' + MARK)
      if (a === 'marked-frame') return r.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><body><iframe src="/marked"></iframe>')
      if (a === 'attachment') return r.writeHead(200, { 'content-type': 'application/octet-stream', 'content-disposition': 'attachment; filename="proof-download-a.sh"' }).end('echo downloaded')
      if (a === 'download') return html(`<a id=a href="/attachment">x</a><a id=b download="proof-download-b.sh" href="data:text/plain,x">y</a><script>a.click();setTimeout(()=>b.click(),500)</script>`)
      html('<h1>app</h1><script>console.log("hello from the page")</script>')
    })
    const appPort = await listen(app, '127.0.0.1')
    const flt = filter(appPort, (fine, how, where) => { const d = decisions[mode] ??= {}; const k = `${fine ? 'allowed' : 'refused'} ${how} ${where}`; d[k] = (d[k] ?? 0) + 1 })
    fs.writeFileSync(path.join(DIR, 'filter-port'), String(await listen(flt, '127.0.0.1')))
    const base = `http://127.0.0.1:${appPort}`
    const session = async (m, folder = 'ws') => {
      mode = m; fs.writeFileSync(path.join(DIR, 'mode'), m); const cwd = path.join(DIR, folder); fs.mkdirSync(cwd, { recursive: true })
      return ctx.agents.create({ sessionId: randomUUID(), meta: { cwd } })
    }
    for (const m of MODES) {
      const o = out.modes[m] = {}, h = await session(m)
      const first = await call(h.agent, 'browser_navigate', { url: base + '/' })
      o.start = { error: !!first.isError, text: text(first).slice(0, first.isError ? 1500 : 200) }
      o.processes = processes(); save()
      if (first.isError) { note(m, 'the browser did not start'); await h.dispose(); continue }
      for (const c of casesOf(m)) {
        await call(h.agent, 'browser_navigate', { url: `${base}/case/${m}/${c}` }).catch(e => note(m, c, 'call failed', e.message))
        await wait(/webrtc|udp|lookup|transport|service/.test(c) ? 1800 : 700)
      }
      if (m.endsWith('-hints')) { await h.dispose(); save(); continue }
      // Does the check below see the marker at all? The same page text, served by the app, is the control.
      const look = async () => {
        const tabs = text(await call(h.agent, 'browser_tabs', { action: 'list' }))
        const all = text(await call(h.agent, 'browser_snapshot', {})) + text(await call(h.agent, 'browser_evaluate', { function: '() => location.href + document.documentElement.innerText' }))
          + find([path.join(DIR, 'ws', '.playwright-mcp')], /\.yml$/).map(f => fs.readFileSync(f, 'utf8')).join('\n')
        for (const f of find([path.join(DIR, 'ws', '.playwright-mcp')], /\.yml$/)) fs.rmSync(f)
        return { read: all.includes(MARK), address: /file:\/\//.test(tabs) }
      }
      o.files = {}
      for (const c of ['marked', 'marked-frame']) { await call(h.agent, 'browser_navigate', { url: `${base}/${c}` }); await wait(400); o.files['check: ' + c] = await look() }
      const tool = await call(h.agent, 'browser_navigate', { url: 'file://' + marker }); o.files['tool-navigate'] = { refused: !!tool.isError, text: text(tool).slice(0, 160) }
      for (const c of Object.keys(FILES)) {
        await call(h.agent, 'browser_navigate', { url: `${base}/file/${m}/${c}` }); await wait(700)
        o.files[c] = { ran: !!alive[`${m}/${c}`], ...await look() }
      }
      const shot = await call(h.agent, 'browser_take_screenshot', { type: 'png' }); o.screenshot = { error: !!shot.isError, content: (shot.content || []).map(x => x.type), text: text(shot).slice(0, 400), saved: find([path.join(DIR, 'ws')], /\.(png|jpe?g)$/).length }
      const ps = processes(); o.memory = { processes: ps.length, rssMiB: ps.reduce((a, p) => a + p.rssMiB, 0), shareMiB: ps.reduce((a, p) => a + (p.shareMiB ?? p.rssMiB), 0) }
      await h.dispose(); await wait(500)
      o.leftRunning = processes().length; save()
    }
    // Downloads: where does a file land, and does anything stop it?
    out.downloads = {}
    for (const m of ['held', 'held-pref', ...process.env.PROOF_SUDO ? ['held-policy'] : []]) {
      if (m === 'held-policy') for (const d of ['/etc/opt/chrome/policies/managed', '/etc/chromium/policies/managed']) { execFileSync('sudo', ['-n', 'mkdir', '-p', d]); execFileSync('sudo', ['-n', 'tee', d + '/proof.json'], { input: '{"DownloadRestrictions":3}' }) }
      const folder = 'dl-' + m, h = await session(m === 'held-policy' ? 'held' : m, folder)
      const r = await call(h.agent, 'browser_navigate', { url: base + '/download/' + m + '/x' }); await wait(2500)
      const later = await call(h.agent, 'browser_snapshot', {})
      out.downloads[m] = { ran: !!alive[`${m}/x`], said: (text(r) + text(later)).split('\n').filter(l => /download/i.test(l)).slice(0, 6), inWorkspace: find([path.join(DIR, folder)], /./).filter(f => fs.statSync(f).isFile()).map(f => path.relative(DIR, f)), elsewhere: find([path.join(DIR, 'browser-home')], /proof-download/) }
      await h.dispose(); save()
    }
    // A repository that ships the output folder as a link.
    fs.mkdirSync(path.join(DIR, 'outside')); fs.mkdirSync(path.join(DIR, 'ws-link')); fs.symlinkSync(path.join(DIR, 'outside'), path.join(DIR, 'ws-link', '.playwright-mcp'))
    const l = await session('held', 'ws-link'); await call(l.agent, 'browser_navigate', { url: base + '/' }); await call(l.agent, 'browser_take_screenshot', { type: 'png' }); await wait(300); await l.dispose()
    out.outputFolderIsLink = { filesOutside: fs.readdirSync(path.join(DIR, 'outside')).map(f => path.extname(f)) }
    // Can this browser read the marker file at all, when a person opens it? Without this the file results say little.
    try { out.fileControl = execFileSync(fs.readFileSync(path.join(DIR, 'browser'), 'utf8').trim(), ['--headless', '--no-first-run', '--user-data-dir=' + path.join(DIR, 'fc'), '--dump-dom', 'file://' + marker], { timeout: 20000, stdio: ['ignore', 'pipe', 'ignore'] }).includes(MARK) } catch (e) { out.fileControl = 'error ' + e.message.slice(0, 80) }
    // A browser that cannot use its sandbox here: does the tool call fail instead of running without one?
    if (process.env.PROOF_NO_SANDBOX_BROWSER) {
      fs.writeFileSync(path.join(DIR, 'browser'), process.env.PROOF_NO_SANDBOX_BROWSER)
      const n = await session('held', 'ws-nosandbox'), a = await call(n.agent, 'browser_navigate', { url: base + '/' })
      out.withoutSandbox = { refused: !!a.isError, reason: (text(a).match(/No usable sandbox/) || [])[0] ?? text(a).slice(0, 200), processes: processes().length }
      await n.dispose()
    }
    out.cases = Object.fromEntries(Object.keys(ports).map(k => [k, { ran: !!alive[k], hits: hits[k] ?? 0, name: ports[k].name, testnet: ports[k].testnet }]))
    out.decisions = decisions; out.done = true; save()
  }
  setTimeout(() => go().catch(e => note('FATAL', String(e.stack || e))).finally(() => { fs.writeFileSync(path.join(DIR, 'done'), '') }), 4000)
}
