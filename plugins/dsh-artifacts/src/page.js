/**
 * The page builder (page-and-tab.md, sections 2 to 4): it turns a stored page into the
 * document that a browser opens, and says which browser engines may open it. Pure.
 *
 * The outer document is ours. The page stands in an inner frame, because a policy in a
 * `meta` element cannot put a document into a sandbox, and a downloaded file has no headers.
 */

import { errorTag, inScript, RELAY_TAG } from './page-scripts.js'

/** PG-1. A change needs a new frame proof; a test compares it with `evidence/frame-proof/probe.mjs`. */
export const CSP = [
  "default-src 'none'", "script-src 'unsafe-inline'", "style-src 'unsafe-inline'",
  'img-src data:', 'font-src data:', "connect-src 'none'", "frame-src 'none'",
  "form-action 'none'", "base-uri 'none'",
].join('; ')

/**
 * PG-2 to PG-4: the headers of every answer that holds the document. `frame-ancestors`
 * stands only here, because a `meta` element ignores it.
 */
export const PAGE_HEADERS = Object.freeze({
  'content-type': 'text/html; charset=utf-8',
  'content-security-policy': `${CSP}; frame-ancestors 'self'; sandbox allow-scripts`,
  'connection-allowlist': '()',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'cache-control': 'no-store',
})

/** PG-7: for an attribute in double quotes nothing else has a meaning. */
const escapeAttribute = (text) => text.replaceAll('&', '&amp;').replaceAll('"', '&quot;')
const escapeText = (text) => escapeAttribute(text).replaceAll('<', '&lt;').replaceAll('>', '&gt;')

/** The line of PG-14 stays when its script does not run. */
const STYLE = [
  'html,body{height:100%;margin:0}',
  'body{display:flex;flex-direction:column;overflow:hidden;background:#fff}',
  '#line{flex:none;margin:0;padding:.5rem .75rem;background:#222;color:#fff;font:14px/1.4 system-ui,sans-serif;overflow-wrap:anywhere}',
  '#line[hidden]{display:none}',
  'iframe{flex:1;min-height:0;width:100%;border:0;background:#fff}',
].join('')

/**
 * Where a page names an image: as the whole of a quoted text, or in `url(...)` (PG-12).
 * The quotes may be `\"` inside a text of a script, and `&quot;` inside `url(...)` of an
 * attribute. A `data:` address has no character that would need such a form itself.
 * Groups: the quote and the name, or the start of `url(`, its quote or nothing, and the name.
 */
const IMAGE_RE = /(\\?["'])asset:([a-z0-9][a-z0-9-]{0,39})\1|([uU][rR][lL]\(\s*)(&quot;|)asset:([a-z0-9][a-z0-9-]{0,39})(?=\4\s*\))/g
/** Each use of an image repeats its bytes, so a page with many uses must end somewhere. */
export const MAX_IMAGE_TEXT = 48 * 1024 * 1024
/** Names of images that a page tells as its errors; the others stay silent. */
export const MAX_IMAGE_NOTES = 5

/**
 * PG-12. An unknown name stays as it is, and so does a use for which there is no more room.
 * @returns {{html: string, notes: string[]}} one note for each of the first such names.
 */
function withImages(html, images) {
  const addresses = new Map(images.map(({ name, type, data }) => [name, `data:image/${type};base64,${Buffer.from(data).toString('base64')}`]))
  const notes = new Map()
  let room = MAX_IMAGE_TEXT
  const replaced = html.replace(IMAGE_RE, (whole, quote, quoted, start, startQuote, bare) => {
    const name = quoted ?? bare
    const address = addresses.get(name)
    if (address === undefined || address.length > room) {
      if (notes.size < MAX_IMAGE_NOTES) {
        notes.set(name, address === undefined
          ? `The image ${name} is not one of this version, so asset:${name} shows nothing.`
          : `The image ${name} is missing in some places: the page uses its images too often and would become too large.`)
      }
      return whole
    }
    room -= address.length
    return quote === undefined ? `${start}${startQuote}${address}` : `${quote}${address}${quote}`
  })
  return { html: replaced, notes: [...notes.values()] }
}

/** PG-13. The link to a source map leads nowhere in a page without network. */
const libraryTag = ({ code }) => `<script>${inScript(code.replace(/^\/\/[#@] sourceMappingURL=.*$/gm, ''))}</script>`

const lineEndsIn = (text) => text.match(/\r\n|\r|\n/g)?.length ?? 0

/** The inner document: our script, the libraries, and the artifact after all line ends of ours. */
function innerOf({ html, images, libraries, notes: given }) {
  const page = withImages(html, images)
  const notes = [...given, ...page.notes]
  const tags = libraries.map(libraryTag).join('')
  // The number has no line end, so a first try gives the right count.
  const linesBefore = lineEndsIn(errorTag({ linesBefore: 0, notes }) + tags)
  return `<!doctype html>${errorTag({ linesBefore, notes })}${tags}${page.html}`
}

/**
 * The whole document. Route, download and preview give the same bytes (PG-10).
 * @param {object} version - as the store gives it; title, page and images are untrusted.
 * @param {string} version.title
 * @param {string} version.html
 * @param {Array<{name: string, type: string, data: Uint8Array}>} [version.images]
 * @param {Array<{code: string}>} [version.libraries] - of the shelf, in this order.
 * @param {string[]} [version.notes] - what the page reports as its first errors, such as a library that is missing.
 * @returns {string}
 */
export function buildPage({ title, html, images = [], libraries = [], notes = [] }) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${escapeAttribute(CSP)}">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeText(title)}</title>
<style>${STYLE}</style></head><body>
<p id="line"><strong><bdi>${escapeText(title)}</bdi></strong><br>Made by the agent. Do not type passwords here. <span lang="pt">Feito pelo agente. Não digite senhas aqui.</span></p>
<script>if(window.parent!==window)document.getElementById('line').hidden=true</script>
${RELAY_TAG}
<iframe sandbox="allow-scripts" title="Page" srcdoc="${escapeAttribute(innerOf({ html, images, libraries, notes }))}"></iframe>
</body></html>
`
}

/** EN-3: what the route answers in place of the page. */
export const NOT_CHECKED_TEXT = `This browser has not passed the safety check of the plugin, so the page is not shown. Use the tab to see its source or to download it.
Este navegador não passou na verificação de segurança do plugin, então a página não é mostrada. Use a aba para ver o código ou baixar o arquivo.
`

/** What the route answers when it has no page to give. It may stand in the frame of the tab, so it is no JSON. */
export const NO_PAGE_TEXT = `This page cannot be shown: its files are damaged, or this page or version is no longer there. Choose another version in the tab, or go back to the list.
Não é possível mostrar esta página: os arquivos estão danificados, ou esta página ou versão não existe mais. Escolha outra versão na aba, ou volte à lista.
`

// ---- engines ----

/** EN-5: the ways out, by their names in the frame proof. */
const MUST_BE_CLOSED = [
  'fetch', 'beacon', 'image', 'style', 'script', 'worker', 'websocket', 'iframe', 'form',
  'link', 'own-navigation', 'outer-navigation', 'top-navigation', 'meta-refresh', 'window-open',
]
/** These may be open, and then the tab names them. Both cases of WebRTC have one name. */
const MAY_BE_OPEN = { prefetch: 'prefetch', preconnect: 'preconnect', 'dns-prefetch': 'dns-prefetch', webrtc: 'webrtc', 'webrtc-child-frame': 'webrtc' }

/**
 * EN-1: the engines that passed the frame proof. **Empty until a proof has run.**
 * One entry: `{engine, version, date, results}`. `version` is the lowest main version,
 * `date` the day of the proof, and `results` the column `guarded-allowlist` of its
 * report: one word for each way, such as `closed`.
 */
export const ENGINES = Object.freeze([])

const ENGINE_NAMES = ['chromium', 'gecko', 'webkit']

/** True for an entry that says `closed` for every way that has to be closed. */
export function isPassedProof(entry) {
  return entry !== null && typeof entry === 'object' && ENGINE_NAMES.includes(entry.engine)
    && Number.isSafeInteger(entry.version) && entry.version > 0 && /^\d{4}-\d\d-\d\d$/.test(entry.date)
    && entry.results !== null && typeof entry.results === 'object'
    && MUST_BE_CLOSED.every((way) => Object.hasOwn(entry.results, way) && entry.results[way] === 'closed')
}

/** The number in the first group of `shape`, or 0. */
const versionIn = (text, shape) => Number(shape.exec(text)?.[1] ?? 0)

/**
 * EN-2: the engine behind a `User-Agent`.
 * @param {string|null|undefined} userAgent
 * @returns {{engine: 'chromium'|'gecko'|'webkit'|'unknown', version: number}} `version` is
 *   the main version: of the browser, or of Safari or the system where WebKit runs.
 */
export function engineOf(userAgent) {
  const text = (userAgent ?? '').slice(0, 1000)
  // Every browser there uses the WebKit of the system. An iPad can call itself a Mac.
  if (/\b(?:iPhone|iPad|iPod|CriOS|FxiOS|EdgiOS)\b/.test(text)) return { engine: 'webkit', version: versionIn(text, /\bVersion\/(\d{1,5})/) || versionIn(text, /\bOS (\d{1,5})_/) }
  if (/\bEdge\/|\bTrident\//.test(text)) return { engine: 'unknown', version: 0 }
  if (/\b(?:Headless)?Chrom(?:e|ium)\/\d/.test(text)) return { engine: 'chromium', version: versionIn(text, /\b(?:Headless)?Chrom(?:e|ium)\/(\d{1,5})/) }
  if (/\bGecko\/\d.*\bFirefox\/\d/.test(text)) return { engine: 'gecko', version: versionIn(text, /\bFirefox\/(\d{1,5})/) }
  if (/\bMacintosh\b.*\bVersion\/\d.*\bSafari\//.test(text)) return { engine: 'webkit', version: versionIn(text, /\bVersion\/(\d{1,5})/) }
  return { engine: 'unknown', version: 0 }
}

/**
 * EN-3 and EN-5: may this browser see a page, and which ways out stay open in it.
 * @param {string|null|undefined} userAgent
 * @param {readonly object[]} [engines] - another list for tests. An entry that is no passed proof does not count.
 * @returns {{engine: string, pageAllowed: boolean, openWays: string[]}}
 */
export function pageAccess(userAgent, engines = ENGINES) {
  const { engine, version } = engineOf(userAgent)
  // The newest proof that covers this version.
  const proof = engines.filter((entry) => isPassedProof(entry) && entry.engine === engine && version >= entry.version)
    .sort((a, b) => b.version - a.version)[0]
  if (proof === undefined) return { engine, pageAllowed: false, openWays: [] }
  // "Not measured" is not closed, so it is named too.
  const open = Object.keys(MAY_BE_OPEN).filter((way) => !(Object.hasOwn(proof.results, way) && proof.results[way] === 'closed'))
  return { engine, pageAllowed: true, openWays: [...new Set(open.map((way) => MAY_BE_OPEN[way]))] }
}
