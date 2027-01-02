/**
 * Every error code of the plugin and its message (store-and-tool.md, section 6).
 *
 * A message is fixed text with numbers and field names in it. It never holds a path,
 * a title or text of a page (ST-19).
 */

import { visible } from './model.js'
import { err } from './result.js'

/** BT-36: why the self-check got no page. The text of the browser itself is never passed on. */
const START_FAULTS = Object.freeze({
  timeout: 'the browser did not finish its test page in time. Look whether the system is overloaded',
  library: 'a system library that the browser needs is missing. Install the browser from its own package, which brings its libraries',
  exit: 'the browser ended without showing its test page. Start it once by hand as the user of DSH to see why',
})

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
  'part-off': ({ isNameTaken = false } = {}) => (isNameTaken
    ? 'This part is off because another plugin already has a tool named artifact. Remove one of the two, then restart DSH.'
    : 'This part is off. Switch it on in the settings of the plugin.'),
  'asset-refused': ({ name, why }) => `The image ${visible(name, 60)} was refused: ${why}.`,
  'library-unknown': ({ name, why }) => `The library ${visible(name, 60)} cannot be used: ${why}.`,

  // Browser testing (browser-testing.md, section 11).
  'browser-off': () => 'Browser tests are off in this DSH process. They run in the test profile of the plugin: start that one and open a Session there.',
  'browser-not-ready': () => 'The browser part is still checking itself. Try again in a few seconds.',
  'browser-profile': () => 'The switch browser.enabled works only in a DSH profile of its own for tests. Take it out of this profile and put it into the test profile.',
  'browser-system': () => 'Browser tests need Linux. On this system the part stays off.',
  'browser-busy': () => 'Another DSH process with the same data folder runs the browser part. Stop that one first.',
  'browser-test-folder': ({ fix = 'open a Session in the test folder' } = {}) => `Browser tests work only in the test folder: ${fix}.`,
  'browser-not-found': () => 'No usable browser was found. Install Google Chrome, or set browser.executable to a Chromium that belongs to root or to the user of DSH and that nobody else can change.',
  'browser-sandbox-missing': ({ isRoot = false } = {}) => (isRoot
    ? 'The browser has no sandbox when DSH runs as root. Run DSH as a normal user.'
    : 'The browser cannot use its sandbox. On Ubuntu, install Google Chrome from its own package, which brings what the sandbox needs, and leave browser.executable empty. Or let the system allow user namespaces for this browser. Do not run DSH as root.'),
  'browser-start-failed': ({ what = 'the browser', why } = {}) => `The browser part could not start: ${START_FAULTS[why] ?? `${what} failed. Look at the system`}, then restart DSH.`,
  'browser-dsh-port-unknown': () => 'The port of this DSH is not known yet, so nothing is let through. Try again in a few seconds.',
  'browser-output-folder': () => 'The folder .playwright-mcp of this Session, or of the test folder itself, cannot be used: it must be a real folder in a folder that DSH can write, hold only regular files, and stay below 1000 files and 200 MiB. The user should empty or remove it.',
  'browser-tool-denied': () => 'This tool is not allowed in the test profile. Allowed are artifact, skill, ask_user_question and the browser tools for opening, reading and using a page.',
  'browser-argument-denied': ({ field = 'an argument', expected = 'left out' } = {}) => `The browser tool was not run: ${visible(field, 60)} must be ${expected}.`,
  'net-denied': () => 'This address is not allowed. Allowed are the preview address and the ports and hosts of the settings.',
  'net-own-port': () => 'This port belongs to DSH and is never allowed.',
  'net-private-address': () => 'This host leads to an address that is not public.',
  'net-limit': () => 'The connection is over a limit of the filter.',
  'net-failed': () => 'The host was not found or did not answer.',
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
