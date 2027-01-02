/** The ways that may stay without a proof: section 14 of the specification, in the words of `WAYS` in stage.mjs. */
export const ACCEPTED_WAYS = Object.freeze(['preconnect', 'lookup-dns-prefetch', 'rules-prefetch', 'service-worker'])

/** The only accepted reason: both pages ran, and the unprotected one did not reach the listener either. */
export const NO_CONTROL = 'the control did not arrive'

/** The cases without a proof that must have one. With any of them the run fails. */
export const missingProofs = (unproven) => unproven
  .filter(({ name, detail }) => detail !== NO_CONTROL || !ACCEPTED_WAYS.some((way) => name === `way out: ${way}`)).map(({ name }) => name)
