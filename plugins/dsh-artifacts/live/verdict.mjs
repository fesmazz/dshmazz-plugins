/** The ways that may stay without a proof: section 14 of the specification, in the words of `WAYS` in stage.mjs. */
export const ACCEPTED_WAYS = Object.freeze(['preconnect', 'lookup-dns-prefetch', 'rules-prefetch', 'service-worker'])

/** The cases without a proof that must have one. With any of them the run fails. */
export const missingProofs = (unproven) => unproven.filter((name) => !ACCEPTED_WAYS.some((way) => name === `way out: ${way}`))
