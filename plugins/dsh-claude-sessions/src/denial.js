/**
 * What the rules and gates answer to stop a call: `reason` is fixed plugin text for
 * the model, `code` a registered code that DSH keeps with the failed call.
 */
export const denial = (code, reason) => ({ reason, info: { name: 'ClaudeSessionsPolicyError', code } })
