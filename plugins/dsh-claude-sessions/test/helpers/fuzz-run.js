/**
 * The process of `fuzz-lines.test.js`, which starts it with a small heap: mutate
 * synthetic files and read them with the real reader, chain selection, normalizer,
 * seed and instruction loader. The first thing that goes wrong ends the process with
 * the number of its round. Without its argument, as by `node --test`, it does nothing.
 */

import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { baseOf, hasCode } from '../../src/codes.js'
import { normalizeConfig } from '../../src/config.js'
import { selectChain } from '../../src/context.js'
import { loadPack } from '../../src/instructions.js'
import { validateModel } from '../../src/model.js'
import { buildModel } from '../../src/normalize.js'
import { toSeed, validateSeed } from '../../src/seed.js'
import { createSeam } from '../../src/store-fs.js'
import { createStore } from '../../src/store.js'
import { uuidOf } from '../fixtures/make-links.js'
import { SCENARIO_IDS, generate, mulberry32 } from '../fixtures/make-transcript.js'
import { settingsFile } from './policy.js'
import { makeProject } from './project.js'
import './umask.js'

/** Stands in text, keys and paths that the mutations add. */
export const MARK = 'zqleak'
/** Too long to read hundreds of times, and made of the same lines as the others. */
const LONG_SCENARIOS = ['G14', 'G18']

const TOKENS = [
  '{', '}', '[', ']', '"', ',', ':', '\\', '\n', '\r\n', '\0', '\ufeff', '\u202e', '\ud800', '\uffff', 'null', 'true', '-0', '1e999', '1e-999', '9007199254740993', '{}', '[]', '""',
  `"${MARK}"`, `"/${MARK}/../x"`, '"__proto__"', '"constructor"', '"uuid"', '"parentUuid"', '"type"', '"message"', '"content"', '"tool_use"', '"tool_result"', '"compact_boundary"',
  `{"__proto__":{"polluted":"${MARK}"}}`, '\\u0000', '\\ud800', '[[[[[[[[', '---\n', `@${MARK}.md\n`, `@../../${MARK}\n`, '```\n', '{{x}}', '</imported-quote>', `Bash(${MARK}:*)`, `Read(/${MARK}/**)`,
]

/** Change a text in one of several ways; `pick(n)` gives a whole number below n. */
function mutate(text, pick) {
  const at = pick(text.length + 1)
  const end = Math.min(text.length, at + 1 + pick(40))
  const lines = text.split('\n')
  const [one, other] = [pick(lines.length), pick(lines.length)]
  const ids = text.match(/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/g) ?? ['x']
  const swapAt = (list, i, j) => { [list[i], list[j]] = [list[j], list[i]] }
  const ways = [
    () => text.slice(0, at) + TOKENS[pick(TOKENS.length)] + text.slice(at),
    () => text.slice(0, at) + TOKENS[pick(TOKENS.length)] + text.slice(end),
    () => text.slice(0, at) + text.slice(end),
    () => text.slice(0, at) + text.slice(at, end).repeat(2 + pick(50)) + text.slice(end),
    () => text.slice(0, at) + String.fromCharCode(pick(0x10000)) + text.slice(at + 1),
    () => text.slice(0, at),
    () => { swapAt(lines, one, other); return lines.join('\n') },
    () => { lines.splice(one, 0, lines[other]); return lines.join('\n') },
    () => { lines.splice(one, 1); return lines.join('\n') },
    // Another id in one place: cycles, lost parents and double ids.
    () => { const id = ids[pick(ids.length)]; const from = text.indexOf(id, at); return from < 0 ? text : text.slice(0, from) + ids[pick(ids.length)] + text.slice(from + id.length) },
    // A value of another kind for a key.
    () => text.replace(/"([a-zA-Z]+)":("[^"]*"|true|false|null|\d+)/g, (match, key) => (pick(40) === 0 ? `"${key}":${TOKENS[pick(TOKENS.length)]}` : match)),
  ]
  return ways[pick(ways.length)]()
}

/** What an answer may be: a value, or a registered code with a text that quotes nothing. */
export function check(result) {
  assert.ok(result !== null && typeof result === 'object' && typeof result.ok === 'boolean', 'no result')
  if (result.ok) return
  assert.ok(hasCode(result.code), `a code that is not registered: ${result.code}`)
  assert.ok(typeof result.message === 'string' && !JSON.stringify(result).includes(MARK), `the error ${result.code} quotes its input`)
}

export function checkWarnings(warnings) {
  for (const { code, count } of warnings) {
    assert.ok(hasCode(baseOf(code)), `a warning that is not registered: ${baseOf(code)}`)
    assert.ok(Number.isSafeInteger(count) && count > 0, `a count of ${code}`)
  }
}

async function readTranscript(store, ref, config) {
  const tree = await store.scan(ref, {})
  check(tree)
  if (!tree.ok) return tree.code
  const selection = selectChain(tree.value, {})
  check(selection)
  if (!selection.ok) return selection.code
  checkWarnings(selection.value.warnings)
  const model = await buildModel(store, ref, tree.value, selection.value, {})
  check(model)
  if (!model.ok) return model.code
  checkWarnings(model.value.diagnostics.warnings)
  assert.deepEqual(validateModel(model.value), { ok: true, value: true })
  const sessionId = `claude-${ref.transcriptId}`
  const { header, events } = toSeed(model.value, { sessionId, cwdLocal: '/work', nowMs: 1800000000000, config })
  assert.deepEqual(validateSeed(events, header), { ok: true, value: true })
  return 'ok'
}

const INSTRUCTIONS = {
  'work/app/CLAUDE.md': 'Rules.\n\n@docs/a.md\n\n```\n@docs/b.md\n```\n- item `@docs/c.md`\n',
  'work/app/docs/a.md': ['---', 'paths: src/**', '---', 'Text a.', '@b.md', ''].join('\n'),
  'work/app/docs/b.md': ['Text b.', '@a.md', ''].join('\n'),
  'work/app/.claude/rules/r.md': '---\npaths: ["src/*.js", "test/**"]\n---\nRule.\n',
  'work/app/.claude/settings.json': settingsFile({ deny: ['Bash(rm:*)', 'Read(./secrets/**)'], ask: ['WebFetch(domain:a.org)', 'Edit(//x/*.js)'], allow: ['Bash'] }),
  'work/app/.claude/agents/one.md': '---\nname: one\ndescription: "a: b"\ntools: [Read, Bash]\nmodel: x\n---\nWork.\n',
  'work/app/.claude/skills/two/SKILL.md': '---\nname: two\ndescription: |\n  long\n  text\n---\nDo it.\n',
}

async function readProject(tree, kinds) {
  const pack = await loadPack({ cwdLocal: tree.project, config: tree.config, home: tree.home }, tree.seam)
  check(pack)
  if (!pack.ok) return pack.code
  checkWarnings(pack.value.warnings)
  assert.ok(!JSON.stringify(pack.value.warnings).includes(MARK), 'a warning quotes its input')
  assert.deepEqual(Object.keys(pack.value.permissions), kinds, 'other kinds of rules')
  return 'ok'
}

async function main({ seed, transcripts, projects }) {
  const random = mulberry32(seed)
  const pick = (n) => Math.floor(random() * n)
  const outcomes = {}
  const cleanups = []
  const root = mkdtempSync(join(tmpdir(), 'claude-fuzz-'))
  let round = 'the start'
  const rounds = async (name, count, run) => {
    for (let i = 0; i < count; i++) {
      round = `${name} ${i}`
      const outcome = `${name}: ${await run()}`
      outcomes[outcome] = (outcomes[outcome] ?? 0) + 1
    }
  }
  const severalTimes = (text) => Array.from({ length: 1 + pick(4) }).reduce((changed) => mutate(changed, pick), text)
  try {
    const { config } = normalizeConfig({})
    const store = createStore({ seam: createSeam({ store: join(root, 'store'), userClaude: join(root, 'user') }), config })
    const ref = { folderKey: 'f', transcriptId: uuidOf(0) }
    mkdirSync(join(root, 'store', 'f'), { recursive: true })
    const samples = SCENARIO_IDS.filter((id) => !LONG_SCENARIOS.includes(id)).map((scenario) => {
      const { files } = generate({ scenario, seed, outDir: join(root, scenario) })
      return readFileSync(join(root, scenario, files[0]), 'utf8')
    })
    await rounds('transcript', transcripts, () => {
      writeFileSync(join(root, 'store', 'f', `${ref.transcriptId}.jsonl`), severalTimes(samples[pick(samples.length)]))
      return readTranscript(store, ref, config)
    })

    const tree = makeProject({ after: (clean) => cleanups.push(clean) }, { files: INSTRUCTIONS })
    const unchanged = await loadPack({ cwdLocal: tree.project, config: tree.config, home: tree.home }, tree.seam)
    assert.deepEqual(unchanged.value.warnings.filter(({ code }) => /refused|invalid$/.test(code)), [], 'the samples are good')
    await rounds('project', projects, async () => {
      const path = Object.keys(INSTRUCTIONS)[pick(Object.keys(INSTRUCTIONS).length)]
      writeFileSync(join(tree.root, path), severalTimes(INSTRUCTIONS[path]))
      const outcome = await readProject(tree, Object.keys(unchanged.value.permissions))
      writeFileSync(join(tree.root, path), INSTRUCTIONS[path])
      return outcome
    })
    assert.deepEqual([{}.polluted, Object.keys(Object.prototype)], [undefined, []], 'a prototype was changed')
  } catch (error) {
    throw new Error(`seed ${seed}, ${round}: ${error.stack}`)
  } finally {
    rmSync(root, { recursive: true, force: true })
    cleanups.forEach((clean) => clean())
  }
  console.log(JSON.stringify(outcomes))
}

if (process.argv[1]?.endsWith('fuzz-run.js') && process.argv[2] !== undefined) await main(JSON.parse(process.argv[2]))
