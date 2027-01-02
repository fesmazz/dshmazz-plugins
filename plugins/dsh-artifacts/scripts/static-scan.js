/**
 * Static scan of the code that ships (architecture.md, section 2).
 *
 * - a file uses only the `node:` modules that `MODULES` names for it. So `node:fs` and
 *   the network stay in their files. Only `launcher.js` starts a program, with `execFile`,
 *   which uses no shell, and no file starts a worker;
 * - no dependency: every other import is relative and stays in the package. `client.js`
 *   may also require what the browser module table of DSH offers;
 * - `shelf.js` takes from `node:fs` only functions that read, each by its name;
 * - of the network globals only `fetch` in `client.js`, in one place, with the address from
 *   `addressOf`, which leads to the routes of this plugin;
 * - no image made for its address and no change of the page's own address;
 * - every frame has the sandbox `allow-scripts` and no other permission (T1);
 * - no raw HTML and no script address in `client.js`, which has the origin of DSH, and no
 *   `allow-same-origin` anywhere (threat model, T1 and T22);
 * - no route on the web server of DSH, which asks for no login (page-and-tab.md, section 5).
 *   `index.js` may read its port, in one place;
 * - no renamed import from a file or network module, and no loading at run time.
 *
 * It reads text and does not parse, so it is a guard against mistakes and not
 * against code that hides on purpose. Dynamic loading it cannot read is refused.
 */

import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join, posix, relative } from 'node:path'

/** The `node:` modules of each file. A new need is added here, where a review sees it. */
const MODULES = {
  'src/store-fs.js': ['fs', 'crypto', 'path', 'timers/promises'],
  'src/store.js': ['crypto', 'os', 'path'],
  'src/shelf.js': ['fs', 'crypto', 'path', 'url'],
  'src/launcher.js': ['child_process', 'fs', 'crypto', 'os', 'path'],
  'src/preview-server.js': ['http', 'crypto'],
  'src/proxy.js': ['dns/promises', 'http', 'net', 'os'],
}
const FILE_MODULES = new Set(['fs', 'fs/promises'])
const NET_MODULES = new Set(['net', 'http', 'https', 'http2', 'tls', 'dgram'])
const NET_OWNERS = new Set(['src/preview-server.js', 'src/proxy.js'])
/** The one function that may start a program. */
const PROGRAM_IMPORT_RE = /^\s*\{\s*execFile\s*\}\s*$/
const BROWSER_MODULES = new Set(['react', 'react-dom'])

/** May use `node:fs`, but only these functions. */
const READ_ONLY = new Set(['src/shelf.js'])
const READERS = new Set(['readFileSync', 'readdirSync', 'statSync', 'lstatSync', 'realpathSync', 'existsSync'])

/** Spaces and comments, which may stand anywhere between two words. */
const GAP = String.raw`(?:\s|/\*[^]*?\*/|//[^\n]*\n)*`
const NAME = String.raw`(['"])([^'"\n]+)`
/** `import ... from 'x'` and `export ... from 'x'` with what stands between, `import 'x'`, and `require('x')`. */
const IMPORT_RE = new RegExp([
  String.raw`\b(?:import|export)\b([^'"();=]*?)\bfrom${GAP}${NAME}\2`,
  String.raw`\bimport${GAP}${NAME}\4`,
  String.raw`\brequire${GAP}\(${GAP}${NAME}\6${GAP}\)`,
].join('|'), 'g')
const DYNAMIC_IMPORT_RE = new RegExp(String.raw`(?<![.\w$])import${GAP}\(`, 'g')
/** `require` with anything but one plain text, or given to something else. */
const OPEN_REQUIRE_RE = new RegExp(String.raw`(?<![.\w$])require\b(?!${GAP}\(${GAP}(['"])[^'"\n]+\1${GAP}\))`, 'g')
/** How DSH hands `require` to a browser file: a parameter and no use of it. */
const REQUIRE_PARAMETER = 'factory(require) {'
const HIDDEN_LOAD_RE = /\b(?:getBuiltinModule|createRequire|eval)\b|\bnew\s+Function\b|\bprocess\s*(?:\?\.|\.)\s*(?:binding|_linkedBinding|dlopen)\b|\bprocess\s*(?:\?\.\s*)?\[|\{[^{}]*\b(?:binding|dlopen)\b[^{}]*\}\s*=\s*process\b/g
const LISTEN_RE = /\b(?:createServer|createSocket)\s*\(|\.listen\s*\(/g

const NET_GLOBALS = 'fetch|WebSocket|WebSocketStream|EventSource|XMLHttpRequest|WebTransport|RTCPeerConnection|sendBeacon'
/** A network global by its bare name (not as a property or a key), or through the global object. */
const NET_GLOBAL_RE = new RegExp(String.raw`(?<![.\w$'"-])(?:${NET_GLOBALS})\b(?!\s*:)|\b(?:globalThis|global|window|self|navigator)\s*(?:\?\.|\.)\s*(?:${NET_GLOBALS})\b|\b(?:globalThis|global)\s*(?:\?\.\s*)?\[`, 'g')

const RAW_HTML_RE = /\b(?:dangerouslySetInnerHTML|innerHTML|outerHTML|insertAdjacentHTML|createContextualFragment|setHTMLUnsafe|parseHTMLUnsafe|DOMParser|srcdoc|srcDoc)\b|\bdocument\s*\.\s*write(?:ln)?\b|javascript:/g
/** What asks an address, or goes to one, without a network global. */
const ADDRESS_RE = /\bnew\s+Image\b|\blocation\s*(?:\.\s*href\s*)?=(?!=)|\blocation\s*\.\s*(?:assign|replace)\s*\(|\bwindow\s*\.\s*open\b/g
/** The one way of `client.js` to the routes, and where its address comes from. */
const OWN_FETCH_RE = /^fetch\(addressOf\(/
const OWN_ADDRESS_RE = /\bfunction addressOf\([^)]*\) \{\s*const url = new URL\(`api\/dsh-artifacts\/\$\{route\}`, document\.baseURI\)\n/g

/** A frame as a tag, and as the element that `client.js` makes, each with its attributes. */
const FRAME_TAG_RE = /<iframe\b([^>]*)/gi
const FRAME_ELEMENT_RE = /(['"`])iframe\1(?:\s*,\s*\{([^{}]*)\})?/gi
/** True when `sandbox` stands there once, as `whole`, and nothing is spread over it. */
const isBoxed = (attributes, whole) => attributes?.match(/sandbox/gi)?.length === 1 && whole.test(attributes) && !attributes.includes('...')

const SAME_ORIGIN_RE = /allow-same-origin/g
const OPEN_ROUTE_RE = /\bwebServer\b/g
/** The whole use of it that `index.js` may have, once. */
const OWN_PORT = "ownPort: () => ctx.get('webServer')?.port"
const isOwnPort = (text, index) => /^[,\s)}]/.test(text.slice(index - OWN_PORT.indexOf('webServer')).slice(OWN_PORT.length)) && text.startsWith(OWN_PORT, index - OWN_PORT.indexOf('webServer'))

/** True when a match stands in a line that is a comment from its start. */
function isInComment(text, index) {
  const before = text.slice(text.lastIndexOf('\n', index - 1) + 1, index)
  return /^\s*(?:\/\/|\/\*|\*\s)/.test(before) && !before.includes('*/')
}

/**
 * Scan one file.
 * @param {string} text
 * @param {string} file - its path in the package, with `/`.
 * @returns {string[]} one line for each problem.
 */
export function scanCode(text, file) {
  const problems = []
  const report = (index, what) => problems.push(`${file}:${text.slice(0, index).split('\n').length}: ${what}`)
  const reportAll = (shape, what) => { for (const { index } of text.matchAll(shape)) if (!isInComment(text, index)) report(index, what) }
  for (const match of text.matchAll(IMPORT_RE)) {
    const { index } = match
    const clause = match[1] ?? ''
    const specifier = match[3] ?? match[5] ?? match[7]
    if (/^\.\.?\//.test(specifier)) {
      if (posix.join(posix.dirname(file), specifier).startsWith('..')) report(index, 'imports a file outside the package')
      continue
    }
    const module = specifier.replace(/^node:/, '')
    const isFile = FILE_MODULES.has(module)
    const isNet = NET_MODULES.has(module)
    if (MODULES[file]?.includes(module)) {
      const named = /^\s*\{([^{}]*)\}\s*$/.exec(clause)?.[1].split(',').map((name) => name.trim()).filter(Boolean)
      if (module === 'child_process' && (match[0].startsWith('export') || !PROGRAM_IMPORT_RE.test(clause))) report(index, 'may take only execFile from child_process, by its name')
      else if ((isFile || isNet) && /\bas\b/.test(clause)) report(index, `renames what it takes from ${module}`)
      else if (isFile && READ_ONLY.has(file) && !(named?.every((name) => READERS.has(name)))) report(index, 'may take only functions that read, by their names')
    } else if (isFile) report(index, 'uses the file system')
    else if (isNet) report(index, 'uses a network module')
    else if (specifier.startsWith('node:')) report(index, `uses ${module}, which is not on its list`)
    else if (!(file === 'client.js' && BROWSER_MODULES.has(specifier))) report(index, 'imports a package')
  }
  reportAll(DYNAMIC_IMPORT_RE, 'loads a module at run time')
  for (const { index } of text.matchAll(OPEN_REQUIRE_RE)) {
    const isParameter = file === 'client.js' && text.startsWith(REQUIRE_PARAMETER, index - 'factory('.length)
    if (!isParameter && !isInComment(text, index)) report(index, 'loads a module whose name cannot be checked')
  }
  reportAll(HIDDEN_LOAD_RE, 'loads code in a way that cannot be checked')
  if (!NET_OWNERS.has(file)) reportAll(LISTEN_RE, 'opens a port')
  if (file !== 'client.js') reportAll(NET_GLOBAL_RE, 'uses the network')
  else {
    reportAll(RAW_HTML_RE, 'puts raw HTML or a script address into the page of DSH')
    const asks = [...text.matchAll(NET_GLOBAL_RE)].filter(({ index }) => !isInComment(text, index))
    for (const [place, { index }] of asks.entries()) if (place > 0 || !OWN_FETCH_RE.test(text.slice(index))) report(index, 'uses the network in another way than the one fetch of addressOf')
    if (asks.length > 0 && [...text.matchAll(OWN_ADDRESS_RE)].length !== 1) report(asks[0].index, 'asks an address that is not built for the routes of this plugin')
    for (const { index, 2: attributes } of text.matchAll(FRAME_ELEMENT_RE)) {
      if (!isInComment(text, index) && !isBoxed(attributes, /(?:^|[\s,])sandbox: 'allow-scripts'\s*(?:,|$)/)) report(index, 'makes a frame without exactly the sandbox allow-scripts')
    }
  }
  for (const { index, 1: attributes } of text.matchAll(FRAME_TAG_RE)) {
    if (!isInComment(text, index) && !isBoxed(attributes, /\ssandbox="allow-scripts"(?:\s|$)/)) report(index, 'makes a frame without exactly the sandbox allow-scripts')
  }
  reportAll(ADDRESS_RE, 'asks or opens an address by itself')
  reportAll(SAME_ORIGIN_RE, 'would give a page the origin of DSH')
  const ports = file === 'index.js' ? [...text.matchAll(OPEN_ROUTE_RE)].filter(({ index }) => isOwnPort(text, index)) : []
  for (const { index } of text.matchAll(OPEN_ROUTE_RE)) if (!isInComment(text, index) && index !== ports[0]?.index) report(index, 'uses the web server of DSH, which asks for no login')
  return problems
}

/** The code files that ship, as paths in the package. */
export function codeFiles(root) {
  const inSource = readdirSync(join(root, 'src'), { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && /\.[cm]?js$/.test(entry.name))
    .map((entry) => relative(root, join(entry.parentPath, entry.name)).replaceAll('\\', '/'))
  return [...['index.js', 'client.js'].filter((file) => existsSync(join(root, file))), ...inSource.sort()]
}

/** Scan the code files of a package folder. */
export function scanPackage(root) {
  return codeFiles(root).flatMap((file) => scanCode(readFileSync(join(root, file), 'utf8'), file))
}
