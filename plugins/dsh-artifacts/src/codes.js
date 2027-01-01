/**
 * Every error code of the plugin and its message (store-and-tool.md, section 6).
 *
 * A message is fixed text with numbers and field names in it. It never holds a path,
 * a title or text of a page (ST-19).
 */

import { visible } from './model.js'
import { err } from './result.js'

const MESSAGES = Object.freeze({
  'bad-input': ({ field, expected }) => `The input is not valid: ${visible(field ?? 'input', 60)}${expected ? ` must be ${expected}` : ''}.`,
  'no-workspace': () => 'This Session has no folder. Open a Session in a folder first.',
  'not-found': () => 'There is no such artifact or version. Use list to see what exists.',
  'version-conflict': ({ latest }) => `The latest version is ${latest}. Read it first, then repeat the change on it.`,
  'text-not-found': ({ index }) => `Replacement ${index}: the old text is not in the page. Read the page and copy the text exactly, line breaks included.`,
  'text-not-unique': ({ index, count }) => `Replacement ${index}: the old text occurs ${count} times. Give more of the text around it.`,
  'text-overlap': ({ first, second }) => `Replacements ${first} and ${second} touch each other. Join them into one.`,
  'too-large': ({ size, limit, what = 'The version' }) => `${what} has ${size} bytes and the limit is ${limit}.`,
  'too-many-versions': ({ limit }) => `This artifact has reached the limit of ${limit} versions. Create a new artifact; the user can delete the old one.`,
  'store-full': ({ what = 'space' } = {}) => `The store has no more room (${what}). Only the user can delete artifacts, in the tab.`,
  'store-busy': () => 'Another write is running. Try again.',
  'store-place-unsafe': ({ fix = 'it cannot be read' }) => `The artifact folder cannot be used: ${fix}.`,
  damaged: ({ version } = {}) => (version === undefined
    ? 'This artifact is damaged. The user can delete it in the tab.'
    : `Version ${version} is damaged: its files are not the ones that were saved. Other versions may be readable. An update that gives the page and the images again writes a new version.`),
  'newer-format': () => 'A newer version of the plugin made this artifact. Update the plugin; the files are untouched.',
  'write-failed': () => 'The disk did not take the change. What was there before is still there.',
  cancelled: () => 'The call was stopped. Nothing was written.',
  'name-taken': () => 'Another plugin already has a tool named artifact. Remove one of the two.',
  'part-off': () => 'This part is off. Switch it on in the settings of the plugin.',
  'asset-refused': ({ name, why }) => `The image ${visible(name, 60)} was refused: ${why}.`,
  'library-unknown': ({ name, why }) => `The library ${visible(name, 60)} cannot be used: ${why}.`,
})

/** All codes, in the order of the specification. */
export const CODES = Object.freeze(Object.keys(MESSAGES))

/**
 * A failure with its message.
 * @param {string} code - one of `CODES`; another one is a mistake in the code and throws.
 * @param {object} [details] - numbers and names for the message.
 * @returns {{ok: false, code: string, message: string}}
 */
export function failure(code, details = {}) {
  if (!Object.hasOwn(MESSAGES, code)) throw new TypeError(`unknown error code "${code}"`)
  return err(code, MESSAGES[code](details))
}
