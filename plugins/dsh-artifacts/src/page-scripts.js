/**
 * The two scripts that the page document carries (page-and-tab.md, section 7). They are
 * written as functions, so that the code is checked and tested as code, and go into the
 * document as text. They run in the browser and can use nothing of this file.
 *
 * What they send is untrusted for whoever gets it: a page can send the same by itself.
 */

import { MAX_ERROR_LENGTH, PAGE_ERROR_KINDS } from './model.js'

/** After this many messages a page is silent. The tab counts up to 999 (ER-4). */
export const MAX_MESSAGES = 1000

/**
 * ER-1: runs first in the inner document and tells the outer one what goes wrong. It does
 * not change what the page sees: errors go on to the console and to the page's own
 * handlers, nothing is thrown into the page, and a page may replace `console` or `onerror`.
 * @param {{linesBefore: number, maxLength: number, maxMessages: number, notes: string[]}} options -
 *   `linesBefore` are the line ends of the document before the code of the artifact, so
 *   the lines in a message are the ones of the source.
 */
function errorScript({ linesBefore, maxLength, maxMessages, notes }) {
  const outer = window.parent
  const { apply } = Reflect
  let left = maxMessages
  // Building a text can run code of the page, which can report an error again.
  let isBusy = false

  const lineOf = (line) => (line > linesBefore ? `line ${line - linesBefore}` : 'in a library')
  /** An address of this document is a line of the source. */
  const withLines = (text) => text.replace(/about:srcdoc:(\d+)/g, (whole, line) => lineOf(Number(line)))

  const shortOf = (value) => {
    if (typeof value === 'string') return JSON.stringify(value.slice(0, 200))
    if (value === null || (typeof value !== 'object' && typeof value !== 'function')) return String(value)
    return Object.prototype.toString.call(value).slice(8, -1)
  }
  /** Few entries and no getter of the page, because a value can be large and can act. */
  const entriesOf = (value) => {
    const isList = Array.isArray(value)
    const keys = isList ? Array.from({ length: Math.min(value.length, 11) }, (_, index) => String(index)) : Object.keys(value)
    const parts = keys.slice(0, 10).map((key) => {
      const property = Object.getOwnPropertyDescriptor(value, key)
      const shown = property && 'value' in property ? shortOf(property.value) : '…'
      return isList ? shown : `${key}: ${shown}`
    })
    if (keys.length > 10) parts.push('…')
    return isList ? `[${parts.join(', ')}]` : `{${parts.join(', ')}}`
  }
  const textOf = (value) => {
    if (typeof value === 'string') return value.slice(0, maxLength * 2)
    if (value instanceof Error) {
      const head = `${value.name}: ${value.message}`
      const stack = typeof value.stack === 'string' ? value.stack.slice(0, maxLength * 2) : ''
      // Some browsers leave the message out of the stack.
      return stack.includes(value.message) && stack !== '' ? stack : `${head}\n${stack}`.trim()
    }
    if (value === null || typeof value !== 'object' || ArrayBuffer.isView(value)) return shortOf(value)
    return Array.isArray(value) || Object.prototype.toString.call(value) === '[object Object]' ? entriesOf(value) : shortOf(value)
  }

  const report = (kind, makeText) => {
    if (isBusy || left === 0) return
    isBusy = true
    try {
      const text = withLines(makeText().slice(0, maxLength * 2)).slice(0, maxLength).replace(/[\uD800-\uDBFF]$/, '')
      left -= 1
      outer.postMessage({ dshArtifactError: 1, kind, text }, '*')
    } catch { /* a report that fails must not become an error of the page */ } finally {
      isBusy = false
    }
  }
  const placeOf = (line, column) => (line > 0 ? ` (${lineOf(line)}${line > linesBefore && column > 0 ? `, column ${column}` : ''})` : '')

  for (const note of notes) report('error', () => note)
  window.addEventListener('error', (event) => {
    report('error', () => `${event.message}${placeOf(event.lineno, event.colno)}`)
  })
  window.addEventListener('unhandledrejection', (event) => {
    report('rejection', () => textOf(event.reason))
  })
  document.addEventListener('securitypolicyviolation', (event) => {
    report('blocked', () => `${event.effectiveDirective}: ${event.blockedURI}${placeOf(event.lineNumber, event.columnNumber)}`)
  })
  const consoleError = console.error
  console.error = function error(...values) {
    report('console', () => values.slice(0, 20).map(textOf).join(' '))
    return apply(consoleError, this, values)
  }
}

/**
 * ER-2, first half: runs in the outer document and passes on what the inner frame sends,
 * when this document stands in a frame. Only a page of the same address gets it: the tab.
 */
function relayScript({ kinds, maxLength, maxMessages }) {
  if (window.parent === window || !/^https?:$/.test(location.protocol)) return
  const { origin } = location
  let left = maxMessages
  window.addEventListener('message', ({ source, data }) => {
    if (source === null || source !== document.querySelector('iframe').contentWindow || left === 0) return
    if (data === null || typeof data !== 'object' || data.dshArtifactError !== 1) return
    if (!kinds.includes(data.kind) || typeof data.text !== 'string' || data.text.length > maxLength) return
    left -= 1
    window.parent.postMessage({ type: 'dsh-artifacts/error', kind: data.kind, text: data.text }, origin)
  })
}

/**
 * Make a script harmless for the tokenizer of HTML: nothing in it can end its element or
 * open the state in which the end is not seen. In texts and patterns both mean the same.
 */
export const inScript = (code) => code.replace(/<\/(?=script)/gi, '<\\/').replaceAll('<!--', '<\\!--')

const callOf = (script, options) => `<script>${inScript(`(${script})(${JSON.stringify(options)})`)}</script>`

/** @param {{linesBefore: number, notes: string[]}} options */
export const errorTag = ({ linesBefore, notes }) => callOf(errorScript, { linesBefore, maxLength: MAX_ERROR_LENGTH, maxMessages: MAX_MESSAGES, notes })
export const RELAY_TAG = callOf(relayScript, { kinds: PAGE_ERROR_KINDS, maxLength: MAX_ERROR_LENGTH, maxMessages: MAX_MESSAGES })
