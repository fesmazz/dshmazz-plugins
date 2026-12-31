/**
 * Claude agent definitions and skills of a project (C3;
 * instructions-and-settings.md section 6).
 *
 * Agents are cataloged and never started. Skills are offered to DSH only when
 * their name, source and file are those of the confirmed preview. `tools`, `model`, `hooks` and
 * `allowed-tools` are data for display and grant or restrict nothing, and no
 * text of a file is executed or expanded.
 *
 * Every file comes through the gate of `instructions.js`, which the caller
 * passes in; this module imports no `node:fs`.
 */

import { dirname } from 'node:path'
import { registerCodes } from './codes.js'
import { isValidName } from './paths.js'
import { err, isErr, ok } from './result.js'
import { normalizeUnicode, utf8ByteLength } from './text.js'
import { dshToolFor } from './toolmap.js'

registerCodes('agents-skills', {
  'skills-unavailable': 'error',
  'agent-name-invalid': 'warning',
  'agent-shadowed': 'warning',
  'agents-limit': 'warning',
  'frontmatter-invalid': 'warning',
  'frontmatter-refused-key': 'warning',
  'frontmatter-unknown-key': 'warning',
  'skill-description-missing': 'warning',
  'skill-name-invalid': 'warning',
  'skill-not-registered': 'warning',
  'skill-shadowed': 'warning',
  'skills-limit': 'warning',
})

const MAX_HEADER_BYTES = 16 * 1024
const MAX_HEADER_LINES = 200
const MAX_AGENTS = 64
const MAX_SKILLS = 128
const MAX_TOOLS = 64
const MAX_AGENT_DESCRIPTION = 300
const MAX_SKILL_DESCRIPTION = 1024
const MAX_MODEL_CHARS = 64

const NAME_RE = /^[a-z0-9][a-z0-9-]{0,63}$/
/** DSH refuses a double or trailing hyphen, which `NAME_RE` alone would let through. */
const DSH_SKILL_NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/

const AGENT_KEYS = ['name', 'description', 'tools', 'model', 'hooks']
/** Skill keys that DSH cannot honor; only their names are reported. */
const IGNORED_SKILL_KEYS = ['allowed-tools', 'model', 'hooks', 'disallowedTools', 'permissionMode', 'mcpServers']
/** The two invocation switches only take a skill away from the model or the user, so they are honored. */
const SKILL_KEYS = ['name', 'description', 'disable-model-invocation', 'user-invocable', ...IGNORED_SKILL_KEYS]

// ---------------------------------------------------------------------------
// Frontmatter: a restricted subset of YAML
// ---------------------------------------------------------------------------

const KEY_LINE_RE = /^([A-Za-z_][A-Za-z0-9_-]*)[ ]*:(?:[ ]+(.*))?$/
const PROTOTYPE_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
/** Anchor, alias, tag, merge key and directive. */
const UNSAFE_VALUE_RE = /^(?:[&*!%]|<<)/
const DOUBLE_QUOTED_RE = /^("(?:[^"\\]|\\.)*")(?:\s+#.*)?$/
const SINGLE_QUOTED_RE = /^'((?:[^']|'')*)'(?:\s+#.*)?$/
const LIST_ITEM_RE = /\s*("(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|[^,]*)\s*(?:,|$)/y

/** A key whose value uses a refused feature. */
const REFUSED = Symbol('refused')

/** One scalar: a string, null when it is not readable, or REFUSED. */
function parseScalar(raw) {
  const value = raw.trim()
  if (UNSAFE_VALUE_RE.test(value)) return REFUSED
  if (value.startsWith('"')) {
    try {
      return JSON.parse(DOUBLE_QUOTED_RE.exec(value)[1])
    } catch {
      return null
    }
  }
  if (value.startsWith("'")) return SINGLE_QUOTED_RE.exec(value)?.[1].replaceAll("''", "'") ?? null
  if (value.startsWith('{')) return null
  return value.replace(/(?:^|\s)#.*$/, '').trimEnd()
}

/** A list of scalars; one item that is refused or not readable decides for all. */
function parseItems(items) {
  const values = items.map(parseScalar)
  if (values.includes(REFUSED)) return REFUSED
  return values.includes(null) ? null : values.filter((value) => value !== '')
}

/** The items between the brackets of an inline list; a comma in quotes does not split. */
function splitInlineList(text) {
  const items = []
  LIST_ITEM_RE.lastIndex = 0
  while (LIST_ITEM_RE.lastIndex < text.length) {
    const match = LIST_ITEM_RE.exec(text)
    if (match === null) return null
    items.push(match[1])
  }
  return items
}

/** The text of a `|` or `>` block. */
function parseBlock(style, lines) {
  const indent = /^ */.exec(lines.find((line) => line.trim() !== '') ?? '')[0].length
  return lines.map((line) => line.slice(indent)).join(style === '|' ? '\n' : ' ').trim()
}

/** The value of one key from the rest of its line and the lines that belong to it. */
function parseValue(key, rest, lines) {
  if (lines.some((line) => /^ *\t/.test(line))) return REFUSED
  const value = rest.trim()
  const block = /^([|>])[+-]?$/.exec(value)
  if (block !== null) return key === 'description' ? parseBlock(block[1], lines) : null
  const more = lines.filter((line) => line.trim() !== '')
  if (value.startsWith('[')) {
    const inner = /^\[(.*)\](?:\s+#.*)?$/.exec(value)
    const items = inner === null || more.length > 0 ? null : splitInlineList(inner[1])
    return items === null ? null : parseItems(items)
  }
  if (value === '' && more.length > 0) {
    // Anything but a list below a key is a nested map, which is never read.
    return more.every((line) => /^ *-(?: |$)/.test(line)) ? parseItems(more.map((line) => line.replace(/^ *-/, ''))) : null
  }
  return parseScalar([value, ...more.map((line) => line.trim())].join(' '))
}

/** The header lines and the body, or null without a complete header within the limits. */
function splitHeader(text) {
  const lines = text.replace(/^\uFEFF/, '').split('\n', MAX_HEADER_LINES + 2).map((line) => line.replace(/\r$/, ''))
  if (lines[0].trimEnd() !== '---') return null
  const end = lines.findIndex((line, index) => index > 0 && line.trimEnd() === '---')
  if (end === -1) return null
  const header = lines.slice(1, end)
  if (utf8ByteLength(header.join('\n')) > MAX_HEADER_BYTES) return null
  let bodyStart = 0
  for (let i = 0; i <= end; i++) bodyStart = text.indexOf('\n', bodyStart) + 1 || text.length
  return { header, body: text.slice(bodyStart) }
}

/** Group header lines by key; a line that belongs to no key is counted. */
function groupEntries(header) {
  const entries = []
  let stray = 0
  for (const line of header) {
    if (line.startsWith('#')) continue
    const match = KEY_LINE_RE.exec(line)
    if (match !== null) entries.push({ key: match[1], rest: match[2] ?? '', lines: [] })
    else if (entries.length > 0 && /^(?:\s|-(?: |$)|$)/.test(line)) entries[entries.length - 1].lines.push(line)
    else if (line.trim() !== '') stray++
  }
  return { entries, stray }
}

/**
 * Read the header of a Markdown file: strings and lists of strings, nothing
 * else. It never throws and keeps only the asked keys.
 *
 * @param {string} text
 * @param {string[]} keys - the known keys of this kind of file.
 * @returns {{data: Record<string, string|string[]|null>, body: string, unknown: number, refused: number} | null}
 *   `data` has a null value for a key that is present but holds a structure this
 *   parser does not read; `refused` counts keys dropped for an alias, anchor,
 *   tag, tab indent, prototype name or a repeated key, `unknown` the other keys.
 */
export function parseFrontmatter(text, keys) {
  const parts = splitHeader(text)
  if (parts === null) return null
  const { entries, stray } = groupEntries(parts.header)
  const data = {}
  let unknown = 0
  let refused = stray
  for (const { key, rest, lines } of entries) {
    const value = PROTOTYPE_KEYS.has(key) || Object.hasOwn(data, key) ? REFUSED : parseValue(key, rest, lines)
    if (value === REFUSED) refused++
    else if (keys.includes(key)) data[key] = value
    else unknown++
  }
  return { data, body: parts.body, unknown, refused }
}

/** One line of display text: no control, format or bidi character, at most `max` code points. */
export function cleanLine(value, max) {
  if (typeof value !== 'string') return ''
  const line = value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, ' ').replace(/\s+/gu, ' ').trim()
  return line.length <= max ? line : [...line].slice(0, max).join('').trimEnd()
}

// ---------------------------------------------------------------------------
// Scanning
// ---------------------------------------------------------------------------

/** Project files first, so that a name seen twice keeps the project one. */
const AREAS = [{ area: 'project', prefix: ['.claude'], label: '' }, { area: 'user', prefix: [], label: '~/' }]

/** The places of one listed folder in both areas, at most `max` of those that `accepts` takes. */
async function listPlaces(gate, folder, { accepts, max, limitCode }, count) {
  const places = []
  for (const { area, prefix, label } of AREAS) {
    const listed = await gate.listNamed(area, [...prefix, folder])
    if (isErr(listed)) {
      count(listed.code)
      continue
    }
    const labelBase = `${label}.claude/${folder}`
    for (const name of listed.value.filter((listedName) => accepts(listedName, labelBase))) {
      if (places.length >= max) count(limitCode)
      else places.push({ area, name, segments: [...prefix, folder, name], labelBase })
    }
  }
  return places
}

/** Read one definition file and its header; null when it is refused, absent or has no header. */
async function readDefinition(gate, area, segments, keys, count) {
  const file = await gate.readNamed(area, segments)
  if (isErr(file)) {
    if (file.code !== 'not-found') count(file.code)
    return null
  }
  for (const warning of file.value.warnings) count(warning)
  const header = parseFrontmatter(file.value.text, keys)
  if (header === null) {
    count('frontmatter-invalid')
    return null
  }
  if (header.unknown > 0) count('frontmatter-unknown-key', header.unknown)
  if (header.refused > 0) count('frontmatter-refused-key', header.refused)
  return { ...header, real: file.value.real, bytes: utf8ByteLength(file.value.text) }
}

/** The DSH names of a `tools` value; every tool without one becomes the word `unmapped`. */
function toolNames(value) {
  if (value === null || value === undefined) return null
  // A comma inside a specifier, as in `Bash(a, b)`, does not separate tools.
  const items = Array.isArray(value) ? value : value.replace(/\([^)]*\)/g, '').split(',')
  const names = items.slice(0, MAX_TOOLS).map((item) => item.replace(/\(.*$/, '').trim()).filter((name) => name !== '')
  return [...new Set(names.map((name) => dshToolFor(name) ?? 'unmapped'))]
}

function agentName(value, stem) {
  return [value, stem].find((name) => typeof name === 'string' && NAME_RE.test(name)) ?? null
}

/**
 * The catalog of agent definitions. The prompt body is not part of it.
 *
 * @param {object} gate - the gate of `createGate`.
 * @param {(code: string, by?: number) => void} count - receives each warning.
 * @returns {Promise<{agents: {name: string, description: string, tools: string[]|null,
 *   model: string|null, relPath: string, bytes: number}[], hooksIgnored: boolean}>}
 */
export async function loadAgents(gate, count) {
  const accepts = (name) => name.endsWith('.md') && isValidName(name)
  const agents = new Map()
  let hooksIgnored = false
  for (const place of await listPlaces(gate, 'agents', { accepts, max: MAX_AGENTS, limitCode: 'agents-limit' }, count)) {
    const file = await readDefinition(gate, place.area, place.segments, AGENT_KEYS, count)
    if (file === null) continue
    const name = agentName(file.data.name, place.name.slice(0, -'.md'.length))
    if (name === null) count('agent-name-invalid')
    else if (agents.has(name)) count('agent-shadowed')
    else {
      hooksIgnored ||= Object.hasOwn(file.data, 'hooks')
      agents.set(name, {
        name,
        description: cleanLine(file.data.description, MAX_AGENT_DESCRIPTION),
        tools: toolNames(file.data.tools),
        model: cleanLine(file.data.model, MAX_MODEL_CHARS) || null,
        relPath: `${place.labelBase}/${place.name}`,
        bytes: file.bytes,
      })
    }
  }
  return { agents: [...agents.values()], hooksIgnored }
}

/** The spelling of a skill name under which it is offered to DSH; a skill rule is compared in it too. */
export const normalizeSkillName = (name) => normalizeUnicode(name, 'NFC').toLowerCase().replace(/[_ ]/g, '-')

function skillName(value) {
  const name = typeof value === 'string' ? normalizeSkillName(value) : ''
  return NAME_RE.test(name) && DSH_SKILL_NAME_RE.test(name) ? name : null
}

const isWord = (value, words) => typeof value === 'string' && words.includes(value.toLowerCase())

const skillPath = (labelBase, folder) => `${labelBase}/${folder}/SKILL.md`

/** Read one skill: its public definition and what a registration needs besides, or null. */
async function readSkill(gate, { area, segments, labelBase, name: folder }, count) {
  const file = await readDefinition(gate, area, [...segments, 'SKILL.md'], SKILL_KEYS, count)
  if (file === null) return null
  const name = skillName(file.data.name)
  const description = cleanLine(file.data.description, MAX_SKILL_DESCRIPTION)
  if (name === null || description === '') {
    count(name === null ? 'skill-name-invalid' : 'skill-description-missing')
    return null
  }
  return {
    definition: {
      name, description, source: area, relPath: skillPath(labelBase, folder), bytes: file.bytes,
      ignoredKeys: IGNORED_SKILL_KEYS.filter((key) => Object.hasOwn(file.data, key)),
    },
    place: { area, segments, labelBase, name: folder },
    content: file.body.trim(),
    path: file.real,
    invocation: {
      modelInvocable: !isWord(file.data['disable-model-invocation'], ['true', 'yes', 'on', '1']),
      userInvocable: !isWord(file.data['user-invocable'], ['false', 'no', 'off', '0']),
    },
  }
}

/**
 * The skills of both areas; the first of a name wins. With `wanted`, only the
 * skills of these entries are taken; every other file is left out before the
 * limit and before the names are compared, so that it hides none of them.
 */
async function scanSkills(gate, count, wanted = null) {
  const keys = wanted && new Set(wanted.map(entryKey))
  const files = wanted && new Set(wanted.map(({ relPath }) => relPath))
  const accepts = (name, labelBase) => isValidName(name) && (files === null || files.has(skillPath(labelBase, name)))
  const skills = new Map()
  for (const place of await listPlaces(gate, 'skills', { accepts, max: MAX_SKILLS, limitCode: 'skills-limit' }, count)) {
    const skill = await readSkill(gate, place, count)
    if (skill === null || (keys !== null && !keys.has(entryKey(skill.definition)))) continue
    if (skills.has(skill.definition.name)) count('skill-shadowed')
    else skills.set(skill.definition.name, skill)
  }
  return [...skills.values()]
}

/**
 * The skills of a project and of the user Claude folder, without their bodies.
 * @returns {Promise<{name: string, description: string, source: 'user'|'project', relPath: string,
 *   bytes: number, ignoredKeys: string[]}[]>} `name`, `source` and `relPath` identify the skill in a preview.
 */
export async function loadSkills(gate, count) {
  return (await scanSkills(gate, count)).map((skill) => skill.definition)
}

// ---------------------------------------------------------------------------
// Exposure to DSH
// ---------------------------------------------------------------------------

const SKILL_PATH_RE = /^(~\/)?\.claude\/skills\/([^/]+)\/SKILL\.md$/

/**
 * True for one entry of the confirmed skill list (session-import.md 5.1):
 * exactly `{name, source, relPath}`, with a path that belongs to the source.
 */
export function isSkillEntry(entry) {
  if (entry === null || typeof entry !== 'object' || Object.keys(entry).length !== 3) return false
  const { name, source, relPath } = entry
  if (typeof name !== 'string' || typeof relPath !== 'string' || skillName(name) !== name) return false
  const path = SKILL_PATH_RE.exec(relPath)
  if (path === null || !isValidName(path[2]) || path[2] === '.' || path[2] === '..') return false
  return source === (path[1] === undefined ? 'project' : 'user')
}

const entryKey = ({ name, source, relPath }) => `${name}\n${source}\n${relPath}`

const PROVIDER_NAME = 'claude-sessions'
/** Below the project skills of DSH (100 and 200) and above its user skills (300 on). */
const SKILL_RANK = 260
/** Sources of DSH that rank before `SKILL_RANK`. */
const STRONGER_SOURCES = ['project-dsh', 'project-agents', 'runtime']

/** The fields that a registration and a provider entry have in common. */
function skillEntry({ definition, place, path, invocation }) {
  return {
    name: definition.name,
    description: definition.description,
    source: place.area === 'user' ? 'claude-user' : 'claude-project',
    provider: PROVIDER_NAME,
    invocation,
    path,
    resourceBase: { kind: 'directory', path: dirname(path) },
  }
}

/**
 * Offer skills to DSH under `skills.expose`.
 *
 * @param {{config: Record<string, unknown>, openProject: (cwdLocal: string) => Promise<object>}} deps
 *   `openProject` is the one of `instructions.js`, bound to the configuration and the seam.
 * @returns {{exposeSkills: Function, provider: object}} `provider` is for
 *   `ctx.skills.registerProvider` and only for the mode `always`.
 */
export function createSkillExposure({ config, openProject }) {
  /**
   * Register the previewed skills in the agent's own context (mode `imported`).
   * A skill is exposed only when its name, source and file are all those of one
   * entry, so a file added later under a previewed name stays out; an entry
   * without a file is skipped. DSH takes the body at registration, so the file is
   * read here and a later change of it does not reach the agent.
   *
   * @param {object} agent - the live DSH agent of a marked Session.
   * @param {{name: string, source: 'user'|'project', relPath: string}[]} entries - the
   *   skills of the confirmed preview; an entry that `isSkillEntry` refuses is ignored.
   * @param {string} cwdLocal - the cwd of the Session header.
   * @returns {Promise<{ok: true, value: {exposed: string[], warnings: {code: string, count: number}[]}}
   *   | {ok: false, code: string, message: string}>}
   */
  async function exposeSkills(agent, entries, cwdLocal) {
    const wanted = (Array.isArray(entries) ? entries : []).filter(isSkillEntry).slice(0, MAX_SKILLS)
    if (config['skills.expose'] !== 'imported' || wanted.length === 0) return ok({ exposed: [], warnings: [] })
    const project = await openProject(cwdLocal)
    if (isErr(project)) return project
    const counts = new Map()
    const count = (code, by = 1) => counts.set(code, (counts.get(code) ?? 0) + by)
    const skills = await scanSkills(project.value.gate, () => {}, wanted)
    const registry = await openRegistry(agent, cwdLocal)
    if (registry === null) return err('skills-unavailable', 'This DSH version offers no skill registration for one agent.')
    const exposed = []
    for (const skill of skills) {
      const { name } = skill.definition
      if (registry.taken.has(name)) count('skill-shadowed')
      else if (registry.register({ ...skillEntry(skill), content: skill.content })) exposed.push(name)
      else count('skill-not-registered')
    }
    return ok({ exposed, warnings: [...counts].map(([code, total]) => ({ code, count: total })) })
  }

  async function list({ cwd, signal } = {}) {
    const incomplete = { candidates: [], complete: false }
    if (signal?.aborted) return incomplete
    const project = typeof cwd === 'string' ? await openProject(cwd) : null
    if (project === null || isErr(project)) return { candidates: [], complete: true }
    const skills = await scanSkills(project.value.gate, () => {})
    if (signal?.aborted) return incomplete
    // The provider speaks for projects that have Claude skills, not for every directory.
    const isClaudeProject = skills.some((skill) => skill.place.area === 'project')
    const candidates = isClaudeProject ? skills.map((skill) => ({ ...skillEntry(skill), rank: SKILL_RANK, locator: skill.place })) : []
    return { candidates, complete: true }
  }

  async function get(candidate, { cwd } = {}) {
    const project = typeof cwd === 'string' ? await openProject(cwd) : null
    if (project === null || isErr(project)) return undefined
    const skill = await readSkill(project.value.gate, candidate.locator, () => {})
    return skill?.definition.name === candidate.name ? { ...skillEntry(skill), content: skill.content } : undefined
  }

  return Object.freeze({ exposeSkills, provider: Object.freeze({ name: PROVIDER_NAME, list, get }) })
}

/**
 * The skill registry seen from one agent, or null when it cannot be used. A
 * registration for an agent hides every other skill of its name, so the names
 * that DSH ranks higher are taken.
 */
async function openRegistry(agent, cwd) {
  try {
    const { skills } = agent.ctx
    if (typeof skills.register !== 'function') return null
    const known = await skills.list({ cwd, scope: agent })
    const taken = new Set(known.filter((skill) => STRONGER_SOURCES.includes(skill.source)).map((skill) => skill.name))
    return {
      taken,
      register(skill) {
        try {
          // Through the agent's context on purpose: it owns and scopes the registration.
          agent.ctx.skills.register(skill)
          return true
        } catch {
          return false
        }
      },
    }
  } catch {
    return null
  }
}
