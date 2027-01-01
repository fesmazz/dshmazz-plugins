/**
 * Rate cards for cost estimates.
 *
 * A bundled snapshot of the list prices of DeepSeek is the default. A custom card
 * may replace it when it passes {@link validateRateCard}. A row has one price, and
 * may have another one in `peak` for the peak hours of the card. Costs are
 * estimates, never billing.
 */

/** Unit the numeric fields are expressed in. */
export const RATE_UNIT = 'per_1m_tokens'

/** DeepSeek list prices in USD outside and inside the peak hours. */
const DEEPSEEK_PRICES = {
  'deepseek-flash': [{ input: 0.15, cacheRead: 0.003, cacheWrite: 0, output: 0.6 }, { input: 0.3, cacheRead: 0.006, cacheWrite: 0, output: 1.2 }],
  'deepseek-v4-pro': [{ input: 0.66, cacheRead: 0.022, cacheWrite: 0, output: 1.98 }, { input: 1.32, cacheRead: 0.044, cacheWrite: 0, output: 3.96 }],
}

/** The signed-in account and the API key are two providers of DSH with the same prices. */
const DEEPSEEK_PROVIDERS = ['deepseek-account', 'deepseek-official']

/** Bundled snapshot used when no custom card is stored. */
export const BUNDLED_RATES = Object.freeze({
  version: 1,
  currency: 'USD',
  unit: RATE_UNIT,
  note: 'List prices of https://api-docs.deepseek.com/quick_start/pricing, copied 2026-10-17 and checked 2026-12-31. Estimates only.',
  peakHoursUtc: Object.freeze([Object.freeze([1, 4]), Object.freeze([6, 10])]),
  peakWeekdaysUtc: Object.freeze([1, 2, 3, 4, 5]),
  models: Object.freeze(DEEPSEEK_PROVIDERS.flatMap((provider) => Object.entries(DEEPSEEK_PRICES)
    .map(([model, [offPeak, peak]]) => Object.freeze({ provider, model, ...offPeak, peak: Object.freeze(peak) })))),
})

/** The models of the snapshot before 0.4.0, whose prices were not those of DeepSeek. */
const OLD_SNAPSHOT = JSON.stringify([
  { provider: 'deepseek-account', model: 'deepseek-flash', input: 0.28, cacheRead: 0.028, cacheWrite: 0.28, output: 1.1 },
  { provider: 'deepseek-account', model: 'deepseek-v4-pro', input: 0.55, cacheRead: 0.055, cacheWrite: 0.55, output: 2.2 },
])

/** True for a stored card that is the old snapshot, which the user never changed. */
export const isOldSnapshot = (card) => card?.currency === 'USD' && JSON.stringify(card.models) === OLD_SNAPSHOT

const NUMERIC_FIELDS = ['input', 'cacheRead', 'cacheWrite', 'output']

function isText(value) {
  return typeof value === 'string' && value.trim().length > 0
}

function isNonNegative(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

const pricesOf = (entry) => Object.fromEntries(NUMERIC_FIELDS.map((field) => [field, entry[field]]))

const isHourSpan = (span) => Array.isArray(span) && span.length === 2 && span.every((hour) => Number.isInteger(hour) && hour >= 0 && hour <= 24) && span[0] < span[1]
const isWeekday = (day) => Number.isInteger(day) && day >= 0 && day <= 6

/**
 * Validate a rate card and normalize it to plain numbers.
 * @param value - candidate card, for example parsed from a template file.
 * @returns `{ ok, errors, card }`; `card` is present only when valid.
 */
export function validateRateCard(value) {
  const errors = []
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, errors: ['rate card must be an object'] }
  }
  if (value.version !== 1) errors.push('`version` must be 1')
  if (!isText(value.currency)) errors.push('`currency` must be a non-empty string')
  if (value.unit !== RATE_UNIT) errors.push(`\`unit\` must be "${RATE_UNIT}"`)
  if (!Array.isArray(value.models) || value.models.length === 0) {
    errors.push('`models` must be a non-empty array')
    return { ok: false, errors }
  }
  for (const [field, isValid] of [['peakHoursUtc', isHourSpan], ['peakWeekdaysUtc', isWeekday]]) {
    if (value[field] !== undefined && !(Array.isArray(value[field]) && value[field].every(isValid))) errors.push(`\`${field}\` is not valid`)
  }
  const seen = new Set()
  const models = []
  value.models.forEach((entry, index) => {
    const path = `models[${index}]`
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      errors.push(`${path} must be an object`)
      return
    }
    if (!isText(entry.provider)) errors.push(`${path}.provider must be a non-empty string`)
    if (!isText(entry.model)) errors.push(`${path}.model must be a non-empty string`)
    const key = `${String(entry.provider)}/${String(entry.model)}`
    if (seen.has(key)) errors.push(`${path} repeats ${key}`)
    seen.add(key)
    for (const field of NUMERIC_FIELDS) {
      if (!isNonNegative(entry[field])) errors.push(`${path}.${field} must be a non-negative number`)
      if (entry.peak !== undefined && !isNonNegative(entry.peak?.[field])) errors.push(`${path}.peak.${field} must be a non-negative number`)
    }
    models.push({
      provider: String(entry.provider),
      model: String(entry.model),
      ...pricesOf(entry),
      ...entry.peak === undefined || entry.peak === null ? {} : { peak: pricesOf(entry.peak) },
    })
  })
  if (errors.length > 0) return { ok: false, errors }
  return {
    ok: true,
    errors: [],
    card: {
      version: 1,
      currency: value.currency,
      unit: RATE_UNIT,
      ...isText(value.note) ? { note: value.note } : {},
      ...value.peakHoursUtc === undefined ? {} : { peakHoursUtc: value.peakHoursUtc },
      ...value.peakWeekdaysUtc === undefined ? {} : { peakWeekdaysUtc: value.peakWeekdaysUtc },
      models,
    },
  }
}

/**
 * Find the rate row for one exact provider/model route.
 * @param card - a validated or bundled card.
 * @param provider - LLM provider route.
 * @param model - model id.
 * @returns the matching row, or undefined.
 */
export function rateFor(card, provider, model) {
  return card.models.find((entry) => entry.provider === provider && entry.model === model)
}

/** True when `time` (epoch milliseconds) is in the peak hours of the card. */
function isPeak({ peakHoursUtc = [], peakWeekdaysUtc = [0, 1, 2, 3, 4, 5, 6] }, time) {
  if (!Number.isFinite(time)) return false
  const date = new Date(time)
  return peakWeekdaysUtc.includes(date.getUTCDay()) && peakHoursUtc.some(([start, end]) => date.getUTCHours() >= start && date.getUTCHours() < end)
}

/**
 * Estimate cost for one usage record.
 * @param card - a validated or bundled card.
 * @param provider - LLM provider route.
 * @param model - model id.
 * @param usage - token counts with `inputTokens`, `outputTokens`, `cacheReadTokens`,
 *   `cacheWriteTokens`, and the `time` of the request for a card with peak hours.
 * @returns cost in the card currency, or undefined when the route has no rate.
 */
export function costOf(card, provider, model, usage) {
  const row = rateFor(card, provider, model)
  if (row === undefined) return undefined
  const rate = row.peak !== undefined && isPeak(card, usage.time) ? row.peak : row
  const input = Number(usage.inputTokens) || 0
  const output = Number(usage.outputTokens) || 0
  const cacheRead = Number(usage.cacheReadTokens) || 0
  const cacheWrite = Number(usage.cacheWriteTokens) || 0
  const parts = {
    input: round6((input / 1e6) * rate.input),
    output: round6((output / 1e6) * rate.output),
    cacheRead: round6((cacheRead / 1e6) * rate.cacheRead),
    cacheWrite: round6((cacheWrite / 1e6) * rate.cacheWrite),
  }
  return { ...parts, total: round6(parts.input + parts.output + parts.cacheRead + parts.cacheWrite) }
}

/** Keep cost output stable at six decimal places. */
function round6(value) {
  return Math.round(value * 1e6) / 1e6
}
