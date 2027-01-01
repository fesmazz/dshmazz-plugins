/**
 * A second process for the crash and lock tests. It gets one job as JSON and prints the
 * answers as JSON. Without a job it does nothing, because `node --test` loads it too.
 *
 * job: `{home, calls: [[action, input], ...], stopAt?, stopHalf?, pauseAtCommit?, retry?}`
 * - `stopAt`: the process is killed right before this step on the disk;
 * - `stopHalf`: when that step is a write, half of the data is written first;
 * - `pauseAtCommit`: the process is suspended right before it renames `meta.json`;
 * - `retry`: repeat an update on the new latest version until it is taken.
 */

import { openStore, steppedFs } from './store.js'

const dieNow = () => {
  process.kill(process.pid, 'SIGKILL')
  for (;;);
}

async function run({ home, calls, stopAt, stopHalf, pauseAtCommit, retry }) {
  const backend = steppedFs(async ({ name, path, index, file, data }) => {
    if (index === stopAt) {
      if (stopHalf && name === 'write') await file.write(Buffer.from(data).subarray(0, Math.floor(data.length / 2)))
      dieNow()
    }
    if (pauseAtCommit && name === 'rename' && /\.meta-[0-9a-f]{16}$/.test(path)) process.kill(process.pid, 'SIGSTOP')
  })
  const store = openStore(home, { backend })
  const answers = []
  for (const [action, input] of calls) {
    let answer = await store[action](input)
    while (retry && ['version-conflict', 'store-busy'].includes(answer.code)) {
      const { meta } = await store.meta({ id: input.id })
      answer = await store[action]({ ...input, baseVersion: meta.versions.length })
    }
    answers.push(answer)
  }
  process.stdout.write(JSON.stringify(answers))
}

if (process.argv[2] !== undefined) await run(JSON.parse(process.argv[2]))
