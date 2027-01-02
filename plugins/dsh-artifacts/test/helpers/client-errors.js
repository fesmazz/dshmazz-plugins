/** A tab with a page on view, for the tests of page errors (page-and-tab.md, section 7). */

import { ID, createHost, start } from './client-dsh.js'
import { textOf } from './client-react.js'

export const errorOf = (text, kind = 'error') => ({ type: 'dsh-artifacts/error', kind, text })

/**
 * @param {{title?: string, versions?: number, answer?: unknown, language?: string, navigator?: object}} [options]
 *   - `answer` is what the message box says to a quote.
 * @returns {Promise<object>} the tab, with `quotes` that were put into the message box,
 *   `review()` for the text on view, and `box` whose `answer` can change.
 */
export async function openPage({ title = 'Plan', versions = 2, answer = true, ...options } = {}) {
  const host = createHost({ pageAllowed: true })
  host.add(ID, { title, versions })
  const ui = await start({ host, ...options })
  const box = { answer }
  const quotes = []
  const inputActions = {
    insertQuote(...args) {
      quotes.push(args)
      if (box.answer instanceof Error) throw box.answer
      return box.answer
    },
  }
  const tab = await ui.mountTab({ params: { id: ID }, inputActions })
  const review = () => {
    const text = tab.find('pre').find(({ props }) => /^(?:Text for|Texto para)/.test(props['aria-label']))
    return text && textOf(text)
  }
  return { ...ui, ...tab, host, box, quotes, review }
}
