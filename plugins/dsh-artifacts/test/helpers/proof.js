/** An engine that would have passed the frame proof. Only tests use it; the real list is empty. */

import { CASES } from '../../../../docs/artifacts/evidence/frame-proof/probe.mjs'

export const PROOF = Object.freeze({ engine: 'chromium', version: 141, date: '2027-01-01', results: Object.fromEntries(Object.keys(CASES).map((way) => [way, 'closed'])) })
