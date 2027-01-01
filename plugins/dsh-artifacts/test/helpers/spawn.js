/** Start `writer.js` in a process of its own. */

import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { fileURLToPath } from 'node:url'

const WRITER = fileURLToPath(new URL('./writer.js', import.meta.url))

/**
 * @param {object} job - see `writer.js`.
 * @returns {{child: object, done: Promise<{signal: string|null, answers: object[]|undefined}>}}
 */
export function startWriter(job) {
  const child = spawn(process.execPath, [WRITER, JSON.stringify(job)], { stdio: ['ignore', 'pipe', 'pipe'] })
  let output = ''
  let errors = ''
  child.stdout.on('data', (data) => { output += data })
  child.stderr.on('data', (data) => { errors += data })
  const done = once(child, 'close').then(([code, signal]) => {
    if (signal === null && code !== 0) throw new Error(`the writer failed: ${errors}`)
    return { signal, answers: signal === null ? JSON.parse(output) : undefined }
  })
  return { child, done }
}
