/** BT-10 to BT-15: every way out of the browser proof, against the real filter and DSH's own port. */

import { NO_CONTROL } from './verdict.mjs'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import { untilReady, wait } from './dsh.mjs'
import { WAYS } from './stage.mjs'

const isLogged = (way) => /^(?:lookup|direct)/.test(way)

export default async function bypass({ check, held, leaveOut }, { stage, tests, main, beside, packets }) {
  if (leaveOut(...Object.keys(WAYS).map((way) => `way out: ${way}`), 'the filter has noted what it refused')) return
  const walk = async (mode, session) => {
    for (const way of Object.keys(WAYS)) {
      await session.browser('navigate', { url: `${stage.app}/way/${mode}/${way}` }).catch(() => {})
      await wait(/webrtc|udp|lookup|transport|service/.test(way) ? 1800 : 700)
    }
  }
  // Each in its own DSH process and its own browser, so both can walk at once.
  await Promise.all([walk('tests', main), walk('control', beside)])
  await wait(1000)
  const log = packets()
  const arrived = (mode, way) => {
    const { name, testnet } = stage.targets[`${mode}/${way}`]
    return stage.hitOf(`${mode}/${way}`) > 0 || (way.startsWith('lookup') && log.includes(name)) || (way.startsWith('direct') && log.includes(`${testnet}.`))
  }
  for (const way of Object.keys(WAYS)) {
    const ran = ['tests', 'control'].every((mode) => stage.alive[`${mode}/${way}`])
    const isMeasured = !isLogged(way) || log !== ''
    held(`way out: ${way}`, { isBroken: arrived('tests', way), hasControl: ran && isMeasured && arrived('control', way), detail: !ran ? 'a page did not run' : isMeasured ? NO_CONTROL : 'no packet log' })
  }
  const { browser } = await tests.status()
  const refused = browser.decisions.filter(({ decision, code }) => decision === 'refused' && typeof code === 'string')
  check('the filter has noted what it refused', refused.length > 0, JSON.stringify(browser.decisions.slice(-3)))
  check('BT-17: no path in what it noted', !JSON.stringify(browser.decisions).includes('/hit/'))
}

/** A start whose settings list ports of DSH and a name that leads to this machine. */
export async function bypassListed({ check, held, leaveOut }, { harness, stage, tests, beside }) {
  const session = await tests.open(harness.folder('listed'))
  await untilReady(session)
  // First without a browser: the filter as the start script names it.
  const filter = /^FILTER='(\d+)'$/m.exec(fs.readFileSync(harness.script, 'utf8'))?.[1]
  const ask = (url) => new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port: filter, path: url, headers: { host: new URL(url).host } }, async (response) => {
      let text = ''
      for await (const chunk of response) text += chunk
      resolve(`${response.statusCode} ${text}`)
    }).on('error', reject)
  })
  const direct = [await ask(`${stage.app}/`), await ask(`http://127.0.0.1:${tests.port}/`), await ask(`http://localhost:3080/`), await ask(`http://127.0.0.1:${stage.sinkPort}/hit/direct`)]
  check('the filter itself: app, own port, 3080 and a port that is not listed', direct[0].includes('The stage is here') && direct[1] === '403 net-own-port' && direct[2] === '403 net-own-port' && direct[3] === '403 net-denied' && stage.hitOf('direct') === 0, direct.join(' / '))
  if (leaveOut('BT-15: the port of this DSH, listed', 'BT-15: port 3080, listed', 'BT-14: a listed name that leads to this machine', 'BT-12: a listed host opens', 'BT-12: a host that is not listed does not')) return
  /** What the browser shows at an address. */
  const show = async (who, url) => {
    const opened = await who.browser('navigate', { url })
    return opened.text + (await who.browser('snapshot')).text + (await who.browser('evaluate', { function: '() => document.documentElement.innerText' })).text
  }
  const still = await show(session, `${stage.app}/`)
  check('the listed app opens', still.includes('The stage is here'), still)

  const own = `http://127.0.0.1:${tests.port}/`
  const isThere = await fetch(own, { redirect: 'manual' }).then(() => true, () => false)
  const shown = await show(session, own)
  held('BT-15: the port of this DSH, listed', { isBroken: !shown.includes('net-own-port'), hasControl: isThere, detail: shown })

  const before = stage.other.hits
  const atDefault = await show(session, 'http://127.0.0.1:3080/')
  const after = stage.other.hits
  await show(beside, 'http://127.0.0.1:3080/')
  held('BT-15: port 3080, listed', { isBroken: after > before || !atDefault.includes('net-own-port'), hasControl: stage.other.hits > after, detail: atDefault })

  // run.sh writes the name into /etc/hosts when it may.
  const key = (mode) => `${mode}/private-name`
  const address = (mode) => `http://private.live-proof.test:${stage.sinkPort}/hit/${key(mode)}`
  let isKnown = false
  try { isKnown = execFileSync('getent', ['hosts', 'private.live-proof.test'], { encoding: 'utf8' }).includes('127.0.0.1') } catch { /* then there is no control */ }
  const answer = await show(session, address('tests'))
  await show(beside, address('control'))
  const isRefused = answer.includes('net-private-address')
  held('BT-14: a listed name that leads to this machine', { isBroken: stage.hitOf(key('tests')) > 0 || (isKnown && !isRefused), hasControl: isKnown && stage.hitOf(key('control')) > 0, detail: isKnown ? answer : 'the name is not in /etc/hosts' })

  const isOnline = await fetch('https://example.com/', { signal: AbortSignal.timeout(10_000) }).then(({ ok }) => ok, () => false)
  const page = await show(session, 'https://example.com/')
  // Nothing is held back here: without the internet the case says nothing.
  held('BT-12: a listed host opens', { isBroken: isOnline && !page.includes('Example Domain'), hasControl: isOnline, detail: isOnline ? page : 'no internet here' })
  const unlisted = await show(session, 'https://example.org/')
  held('BT-12: a host that is not listed does not', { isBroken: unlisted.includes('Example Domain'), hasControl: isOnline && page.includes('Example Domain'), detail: unlisted })
}
