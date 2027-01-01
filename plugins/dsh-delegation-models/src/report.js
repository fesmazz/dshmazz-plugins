/**
 * Session usage report.
 *
 * Pure aggregation over one session's agents: Team rows (Lead and teammates) and
 * Subagent rows are kept separate, with token totals and estimated cost from the
 * active rate card. Each model call is priced with its own route and time.
 */

import { costOf } from './rates.js'
import { addUsage, emptyUsage, sumUsage } from './usage.js'

const round6 = (value) => Math.round(value * 1e6) / 1e6

/**
 * Summarize agent usage.
 * @param agents - `{ id, name, role, status, provider, model, records }` rows; `records`
 *   are those of `usageRecords`, and `provider`/`model` the route of the next call.
 * @param card - active rate card.
 * @returns team/subagent rows, totals, and a per-model breakdown. The cost of a row is
 *   null when no call of it has a price, and `unpriced` counts the calls without one.
 */
export function summarizeAgents(agents, card) {
  const team = []
  const subagents = []
  const byModel = new Map()
  let usage = emptyUsage()
  let cost = 0
  let unpriced = 0

  for (const { id, name, role, status, provider, model, records } of agents) {
    let rowCost = null
    for (const record of records) {
      const estimate = costOf(card, record.provider, record.model, record)
      if (estimate === undefined) {
        unpriced += 1
        continue
      }
      rowCost = (rowCost ?? 0) + estimate.total
      const key = `${record.provider}\u0000${record.model}`
      const entry = byModel.get(key) ?? { provider: record.provider, model: record.model, usage: emptyUsage(), cost: 0 }
      byModel.set(key, { ...entry, usage: addUsage(entry.usage, record), cost: entry.cost + estimate.total })
    }
    const last = records.at(-1)
    const row = {
      id, name, role, status: status ?? null,
      provider: provider ?? last?.provider ?? null,
      model: model ?? last?.model ?? null,
      usage: sumUsage(records),
      cost: rowCost === null ? null : round6(rowCost),
    }
    ;(role === 'lead' || role === 'teammate' ? team : subagents).push(row)
    usage = addUsage(usage, row.usage)
    cost += rowCost ?? 0
  }

  return {
    team,
    subagents,
    totals: { usage, cost: round6(cost), unpriced },
    byModel: [...byModel.values()].map((entry) => ({ ...entry, cost: round6(entry.cost) })),
  }
}
