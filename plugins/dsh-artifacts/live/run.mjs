/** The live suite. Started by run.sh; README.md says what a line means. */

import fs from 'node:fs'
import path from 'node:path'
import bypass, { bypassListed } from './bypass.live.js'
import download from './download.live.js'
import { createHarness, untilReady } from './dsh.mjs'
import guard, { guardOff } from './guard.live.js'
import injection from './injection.live.js'
import localFile from './local-file.live.js'
import report from './report.live.js'
import sandbox, { sandboxMissing } from './sandbox.live.js'
import setup from './setup.live.js'
import { createStage } from './stage.mjs'
import { missingProofs } from './verdict.mjs'

const [version, work, option] = process.argv.slice(2)
const isDry = option === '--dry'
const browser = isDry ? path.join(work, 'stand-in') : process.env.LIVE_BROWSER || '/opt/google/chrome/chrome'
if (isDry) fs.copyFileSync(new URL('./stand-in.sh', import.meta.url), browser)
if (isDry) fs.chmodSync(browser, 0o755)

const counts = { pass: 0, FAIL: 0, 'no proof': 0, 'not run': 0 }
const unproven = []
const clean = (text) => String(text).replaceAll(/\p{Cc}+/gu, ' ').replaceAll('|', '/').slice(0, 300)

/** The lines of one file of cases. */
const reporter = (file) => {
  const line = (name, result, detail = '') => {
    counts[result] += 1
    if (result === 'no proof') unproven.push({ name, detail })
    console.log(['CASE', file, name, result, clean(detail)].join(' | '))
  }
  return {
    /** Something that must be so and that can be seen directly. */
    check: (name, isFine, detail) => line(name, isFine ? 'pass' : 'FAIL', isFine ? '' : detail),
    /**
     * A break that must not happen. `isBroken` is what was seen under protection. Without a
     * control in which the same thing did happen, the case says nothing.
     */
    held: (name, { isBroken, hasControl, detail }) => line(name, isBroken ? 'FAIL' : hasControl ? 'pass' : 'no proof', isBroken || !hasControl ? detail : ''),
    /** Cases that need a page. @returns true in a dry run, where they are left out. */
    leaveOut: (...names) => { if (isDry) for (const name of names) line(name, 'not run'); return isDry },
  }
}

/** One file of cases. When it breaks off, that is a failure. */
async function run(file, cases, ...input) {
  const lines = reporter(file)
  try { await cases(lines, ...input) } catch (error) { lines.check('the cases ran to their end', false, error?.stack ?? error) }
}

const harness = createHarness({ version, work, browser, isDry })
const stage = await createStage(work)
try {
  const dryRow = isDry ? { 'browser.executable': browser } : {}
  const shipped = isDry ? harness.patchWith(dryRow) : harness.shippedPatch
  harness.makeProfile('control', { hasPlugin: false, patch: harness.providerRows })
  harness.makeProfile('tests', { hasPlugin: true, patch: shipped })
  const control = await harness.start('control')
  let tests = await harness.start('tests')
  const main = await tests.open(harness.testFolder)
  const first = await untilReady(main)
  const project = path.join(work, 'project')
  fs.mkdirSync(project)
  const beside = await control.open(project)
  const live = { harness, stage, control, tests, main, beside, first, work, isDry, packets: () => { try { return fs.readFileSync(path.join(work, 'packets.txt'), 'utf8') } catch { return '' } } }

  await run('setup', setup, live)
  await run('guard', guard, live)
  await run('download', download, live)
  await run('injection', injection, live)
  await run('sandbox', sandbox, live)
  await run('report', report, live)
  await run('local-file', localFile, live)
  await run('bypass', bypass, live)

  // The same with ports of DSH and hosts that the user listed by mistake.
  await tests.stop()
  await run('sandbox', async ({ check }) => check('the start script is gone when DSH has stopped', !fs.existsSync(harness.script)))
  await run('bypass', async (lines) => {
    const port = await harness.freePort()
    harness.makeProfile('tests', { hasPlugin: true, patch: harness.patchWith({ ...dryRow, 'browser.allowedPorts': [5173, 3080, port], 'browser.allowedHosts': ['example.com', `private.live-proof.test:${stage.sinkPort}`] }) })
    tests = await harness.start('tests', port)
    await bypassListed(lines, { ...live, tests })
    await tests.stop()
  })
  await run('sandbox', sandboxMissing, live)
  await control.stop()
  await run('guard', guardOff, live)
} catch (error) {
  reporter('run').check('the suite ran to its end', false, error?.stack ?? error)
} finally {
  await harness.stopAll()
  stage.close()
}
console.log(`SUMMARY | pass ${counts.pass} | FAIL ${counts.FAIL} | no proof ${counts['no proof']} | not run ${counts['not run']} | without proof: ${unproven.map(({ name }) => name).join(', ') || 'none'}`)
const missing = isDry ? [] : missingProofs(unproven)
if (missing.length > 0) console.log(`MISSING PROOF | the run fails, because only the ways of section 14 may have none | ${missing.join(', ')}`)
process.exit(counts.FAIL === 0 && missing.length === 0 ? 0 : 1)
