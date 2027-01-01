/**
 * Static scan of the code that ships (architecture.md, section 2).
 *
 * - `node:fs` only in the files named below, and no write call in `shelf.js`;
 * - network modules and listeners only in `preview-server.js` and `proxy.js`;
 * - no file starts a program or a worker;
 * - no dependency: an import is relative or a `node:` module. `client.js` may also
 *   require what the browser module table of DSH offers.
 *
 * It reads text and does not parse, so it is a guard against mistakes and not
 * against code that hides on purpose. Dynamic loading it cannot read is refused.
 */

import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join, relative } from 'node:path'

const FILE_MODULES = new Set(['fs', 'fs/promises'])
const FILE_OWNERS = new Set(['src/store-fs.js', 'src/launcher.js', 'src/shelf.js'])
/** May use `node:fs`, but only to read. */
const READ_ONLY = new Set(['src/shelf.js'])

const NET_MODULES = new Set(['net', 'http', 'https', 'http2', 'tls', 'dgram'])
const NET_OWNERS = new Set(['src/preview-server.js', 'src/proxy.js'])

/** No file of this plugin may use these. */
const FORBIDDEN_MODULES = new Set(['child_process', 'cluster', 'worker_threads', 'vm', 'module', 'repl', 'inspector', 'inspector/promises'])
const BROWSER_MODULES = new Set(['react', 'react-dom'])

const IMPORT_RE = /\bfrom\s*(['"])([^'"\n]+)\1|\bimport\s*(['"])([^'"\n]+)\3|\b(?:import|require)\s*\(\s*(['"])([^'"\n]+)\5\s*\)/g
/** `import(x)` or `require(x)` with anything but one plain text. */
const OPEN_IMPORT_RE = /\b(?:import|require)\s*\(\s*(?!(['"])[^'"\n]+\1\s*\))/g
const HIDDEN_LOAD_RE = /\b(?:getBuiltinModule|createRequire|eval|process\.binding)\b|\bnew\s+Function\b/g
const WRITE_RE = /\b(?:writeFile|appendFile|createWriteStream|writev?|open|mkdir|mkdtemp|rm|rmdir|unlink|rename|link|symlink|copyFile|cp|chmod|chown|utimes|truncate)(?:Sync)?\s*\(/g
const LISTEN_RE = /\b(?:createServer|createSocket)\s*\(|\.listen\s*\(/g

/**
 * Scan one file.
 * @param {string} text
 * @param {string} file - its path in the package, with `/`.
 * @returns {string[]} one line for each problem.
 */
export function scanCode(text, file) {
  const problems = []
  const report = (index, what) => problems.push(`${file}:${text.slice(0, index).split('\n').length}: ${what}`)
  for (const match of text.matchAll(IMPORT_RE)) {
    const specifier = match[2] ?? match[4] ?? match[6]
    const builtin = specifier.replace(/^node:/, '')
    if (FILE_MODULES.has(builtin)) {
      if (!FILE_OWNERS.has(file)) report(match.index, 'uses the file system')
    } else if (NET_MODULES.has(builtin)) {
      if (!NET_OWNERS.has(file)) report(match.index, 'uses a network module')
    } else if (FORBIDDEN_MODULES.has(builtin)) report(match.index, `uses ${builtin}`)
    else if (!specifier.startsWith('node:') && !specifier.startsWith('./') && !specifier.startsWith('../')
      && !(file === 'client.js' && BROWSER_MODULES.has(specifier))) report(match.index, 'imports a package')
  }
  for (const { index } of text.matchAll(OPEN_IMPORT_RE)) report(index, 'loads a module whose name cannot be checked')
  for (const { index } of text.matchAll(HIDDEN_LOAD_RE)) report(index, 'loads code in a way that cannot be checked')
  if (!NET_OWNERS.has(file)) for (const { index } of text.matchAll(LISTEN_RE)) report(index, 'opens a port')
  if (READ_ONLY.has(file)) for (const { index } of text.matchAll(WRITE_RE)) report(index, 'writes files')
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
