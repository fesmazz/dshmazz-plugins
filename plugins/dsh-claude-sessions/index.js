/**
 * Host half of the Claude Sessions plugin.
 *
 * Wave W1 scaffold: the bundle resolves and activates but registers nothing
 * yet. Tools, the slash command, the context provider and the service are
 * added by later work packages. The plugin never runs the `claude` binary,
 * never reads Claude credentials and never writes into a Claude folder.
 */

/** Cordis plugin name. */
export const name = 'claude-sessions'

/** Services this plugin uses; added as the packages that need them land. */
export const inject = []

/**
 * Register plugin resources here. Empty in W1: later packages add tools, a
 * slash command and the marker-gated context provider inside this function.
 * @param {import('@deepseek-ai/cordis').Context} ctx - Cordis context.
 */
export function apply(ctx) {
  ctx.effect(() => () => {}, 'claude-sessions: placeholder')
}
