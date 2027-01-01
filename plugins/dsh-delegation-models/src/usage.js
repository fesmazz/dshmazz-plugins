/**
 * Token-usage folding for one agent Session.
 *
 * The Harness records `assistant/message` and `compaction/summary` events whose `data.usage` carries
 * `inputTokens`, `outputTokens`, `cacheReadTokens`, `cacheWriteTokens` and
 * `totalTokens`. Older adapters use snake_case or prompt/completion spellings, so
 * every count resolves through an ordered list of aliases.
 */

/** A zeroed usage total. */
export function emptyUsage() {
  return { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 0, requests: 0 }
}

/** Resolve a numeric usage field from its possible spellings. */
function count(usage, names) {
  for (const name of names) {
    const value = usage[name]
    if (typeof value === 'number' && Number.isFinite(value)) return value
  }
  return undefined
}

/** The events that hold the usage of a model call, and where each names its route. */
const ROUTE_OF = {
  'assistant/message': (data) => data.message?.source,
  // The call that writes the summary of a long session.
  'compaction/summary': (data) => data,
}

/**
 * Project events into one record for each model call.
 * @param events - committed Session events.
 * @returns `{time, provider, model, inputTokens, ...}` for every readable usage entry.
 */
export function usageRecords(events) {
  const records = []
  for (const event of events) {
    if (event === null || typeof event !== 'object' || !Object.hasOwn(ROUTE_OF, event.type)) continue
    const usage = event.data?.usage
    if (usage === null || typeof usage !== 'object') continue
    const { provider, model } = ROUTE_OF[event.type](event.data) ?? {}
    const inputTokens = count(usage, ['inputTokens', 'promptTokens', 'prompt_tokens']) ?? 0
    const outputTokens = count(usage, ['outputTokens', 'completionTokens', 'completion_tokens']) ?? 0
    const cacheReadTokens = count(usage, ['cacheReadTokens', 'cachedInputTokens', 'cache_read_tokens']) ?? 0
    const cacheWriteTokens = count(usage, ['cacheWriteTokens', 'cache_write_tokens']) ?? 0
    records.push({
      time: event.time, provider, model, inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens,
      totalTokens: count(usage, ['totalTokens', 'total_tokens']) ?? inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens,
      requests: 1,
    })
  }
  return records
}

/** Sum usage records. */
export const sumUsage = (records) => records.reduce(addUsage, emptyUsage())

/** Add two usage records. */
export function addUsage(left, right) {
  return {
    inputTokens: left.inputTokens + right.inputTokens,
    outputTokens: left.outputTokens + right.outputTokens,
    cacheReadTokens: left.cacheReadTokens + right.cacheReadTokens,
    cacheWriteTokens: left.cacheWriteTokens + right.cacheWriteTokens,
    totalTokens: left.totalTokens + right.totalTokens,
    requests: left.requests + right.requests,
  }
}
