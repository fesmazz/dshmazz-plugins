/**
 * The page of a test report (browser-testing.md, BT-25 to BT-27). Pure. Every text comes from
 * the agent and perhaps from a tested page, so all of it is shown as text. The page has no script.
 */

import { failure } from './codes.js'
import { reportProblem } from './model.js'
import { ok } from './result.js'

const ENTITIES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }
/** Control, format and direction characters and line separators; not the joiners of scripts and emoji. */
const HIDDEN_RE = /(?![\u200c\u200d])[\p{Cc}\p{Cf}\u2028\u2029]/gu
const codeOf = (character) => `[U+${character.codePointAt(0).toString(16).toUpperCase().padStart(4, '0')}]`

/**
 * Text that stays text. The page builder puts images in where it reads `asset:<name>`
 * (PG-12), so the colon becomes an entity.
 */
const escaped = (text) => text.replace(HIDDEN_RE, codeOf).replace(/[&<>"']/g, (character) => ENTITIES[character]).replace(/asset:/gi, (word) => `${word.slice(0, -1)}&#58;`)
/** The same with its line ends and tabs, for a block that keeps them. */
const escapedLines = (text) => text.replaceAll('\r\n', '\n').split('\n').map((line) => line.split('\t').map(escaped).join('\t')).join('\n')

const RESULT_NAMES = { pass: 'Passed', fail: 'Failed', 'not-run': 'Not run' }

const STYLE = `:root{color-scheme:light dark;--line:#8886;--pass:#1a7f37;--fail:#cf222e;--not-run:#6e7781}
@media (prefers-color-scheme:dark){:root{--pass:#4ac26b;--fail:#ff7b72;--not-run:#9da7b1}}
body{max-width:48rem;margin:0 auto;padding:1rem;background:Canvas;color:CanvasText;font:16px/1.5 system-ui,sans-serif;overflow-wrap:anywhere}
h1{font-size:1.5rem;margin:.5rem 0}h2{font-size:1.15rem;margin:1.5rem 0 .5rem}
dl{display:grid;grid-template-columns:auto 1fr;gap:.25rem 1rem;margin:1rem 0}dt{font-weight:600}dd{margin:0}
ol,ul{padding-left:1.5rem}li{margin:.5rem 0;padding-bottom:.5rem;border-bottom:1px solid var(--line)}
p{margin:.25rem 0}pre{white-space:pre-wrap;margin:.25rem 0;font:14px/1.4 ui-monospace,monospace}
.result{font-weight:600}.pass{color:var(--pass)}.fail{color:var(--fail)}.not-run{color:var(--not-run)}
figure{margin:1rem 0}img{max-width:100%;height:auto;border:1px solid var(--line)}`

const stepOf = ({ text, result, evidence }) => `<li><p><span class="result ${result}">${RESULT_NAMES[result]}</span></p><pre>${escapedLines(text)}</pre>${evidence === undefined ? '<p>No evidence given.</p>' : `<p>What the agent saw:</p><pre>${escapedLines(evidence)}</pre>`}</li>`
const pictureOf = ({ name }) => `<figure><img src="asset:${name}" alt="Picture ${name}"><figcaption>${name}</figcaption></figure>`

/**
 * Build the page of a report.
 * @param {object} input - `title`, `target`, `steps` and perhaps `consoleErrors`, `pictures`
 *   and `model`; untrusted. Of `pictures` only the names are used.
 * @param {object} facts - what the plugin knows itself.
 * @param {{plugin: string, browser?: string, dsh?: string}} facts.versions
 * @param {string} facts.time - ISO 8601, UTC.
 * @returns {{ok: true, title: string, html: string}|object} or `bad-input`.
 */
export function buildReport(input, { versions, time }) {
  const problem = reportProblem(input)
  if (problem !== undefined) return failure('bad-input', problem)
  const { title, target, steps, consoleErrors = [], pictures = [], model } = input
  const count = (wanted) => steps.filter(({ result }) => result === wanted).length
  const facts = [
    ['Tested', target], ['Time', `${time.slice(0, 16).replace('T', ' ')} UTC`],
    ['Steps', `${count('pass')} passed, ${count('fail')} failed, ${count('not-run')} not run`],
    ['Model', model === undefined ? 'not given' : `${model} (named by the agent)`],
    ['Browser', versions.browser ?? 'not known'], ['Plugin', versions.plugin], ...(versions.dsh === undefined ? [] : [['DSH', versions.dsh]]),
  ]
  return ok({
    title,
    html: `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escaped(title)}</title><style>${STYLE}</style></head><body>
<h1>${escaped(title)}</h1>
<p>Written by the agent. The plugin adds time, counts and versions, and does not check the rest. Texts and pictures can come from the tested page, so they are no proof.</p>
<dl>${facts.map(([name, value]) => `<dt>${name}</dt><dd>${escaped(value)}</dd>`).join('')}</dl>
<h2>Steps</h2>
<ol>${steps.map(stepOf).join('\n')}</ol>
<h2>Console errors</h2>
${consoleErrors.length === 0 ? '<p>The agent reported none.</p>' : `<ul>${consoleErrors.map((text) => `<li><pre>${escapedLines(text)}</pre></li>`).join('\n')}</ul>`}
<h2>Pictures</h2>
${pictures.length === 0 ? '<p>None. The look of the page was not recorded.</p>' : pictures.map(pictureOf).join('\n')}
</body></html>
`,
  })
}
