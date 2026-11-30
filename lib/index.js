// 峰谷与用量：输入框上方一条状态，点开是峰谷计时 + 本会话 token、费用与余额。
//
// 峰谷规则来自官方价格页：高峰 = 北京时间周一至周五（不含法定节假日）9:00-12:00、
// 14:00-18:00；其余时段（含周末、法定节假日全天）为谷时，价格为高峰的一半。
// 用量由本会话事件日志折叠而来：每个请求按发生时刻判定峰/谷，按模型单价估算费用。
import { readFileSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const name = 'dsh-peak-usage'

const PKG_DIR = join(dirname(fileURLToPath(import.meta.url)), '..')
const HOLIDAY_FILE = join(PKG_DIR, 'data', 'holidays.json')

const BJ = 8 * 3600_000
const DAY = 86400_000
const HOUR = 3600_000
const TICK_MS = 3000
const BALANCE_TTL_MS = 5 * 60 * 1000

const PEAK_HOURS = [[9, 12], [14, 18]]

// 节假日表放在 data/holidays.json，每分钟检查一次改动：换表不用重启引擎。
// 下面是文件缺失或损坏时用的兜底值（国务院办公厅 2026、2027 年放假通知）。
const FALLBACK_RANGES = [
  ['2026-01-01', '2026-01-03'],
  ['2026-02-15', '2026-02-23'],
  ['2026-04-04', '2026-04-06'],
  ['2026-05-01', '2026-05-05'],
  ['2026-06-19', '2026-06-21'],
  ['2026-09-25', '2026-09-27'],
  ['2026-10-01', '2026-10-07'],
  ['2027-01-01', '2027-01-03'],
  ['2027-02-05', '2027-02-13'],
  ['2027-04-03', '2027-04-05'],
  ['2027-05-01', '2027-05-05'],
  ['2027-06-09', '2027-06-09'],
  ['2027-09-15', '2027-09-15'],
  ['2027-10-01', '2027-10-07'],
]

function toHolidayData(ranges) {
  const set = new Set()
  let lastYear = 0
  for (const range of ranges) {
    if (!Array.isArray(range) || typeof range[0] !== 'string' || typeof range[1] !== 'string') continue
    const start = Date.parse(`${range[0]}T00:00:00Z`)
    const end = Date.parse(`${range[1]}T00:00:00Z`)
    if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) continue
    for (let t = start; t <= end; t += DAY) {
      const key = new Date(t).toISOString().slice(0, 10)
      set.add(key)
      const year = Number(key.slice(0, 4))
      if (year > lastYear) lastYear = year
    }
  }
  return { set, lastYear, loaded: ranges.length > 0 }
}

let holidays = { at: 0, stamp: null, data: toHolidayData(FALLBACK_RANGES) }

function holidaysNow() {
  const now = Date.now()
  if (now - holidays.at < 60_000) return holidays.data
  holidays = { ...holidays, at: now }
  try {
    const st = statSync(HOLIDAY_FILE)
    const stamp = `${st.mtimeMs}:${st.size}`
    if (stamp !== holidays.stamp) {
      const json = JSON.parse(readFileSync(HOLIDAY_FILE, 'utf8'))
      const ranges = Array.isArray(json?.ranges) ? json.ranges : []
      if (ranges.length > 0) holidays = { at: now, stamp, data: toHolidayData(ranges) }
    }
  } catch {
    // 文件缺失或写坏了：继续用上一份。
  }
  return holidays.data
}

// 峰时单价（元 / 百万 tokens）：命中 / 未命中 / 输出
const RATES = [
  { test: /pro/i, input: 9, cacheRead: 0.3, output: 27 },
  { test: /flash/i, input: 2, cacheRead: 0.04, output: 8 },
]
const DEFAULT_RATES = RATES[1]

const WEEKDAY_ZH = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']
const WEEKDAY_EN = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']

const pad = (n) => String(n).padStart(2, '0')

function bjDate(ms) {
  return new Date(ms + BJ)
}

function bjKey(ms) {
  const d = bjDate(ms)
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`
}

function bjWeekday(ms) {
  return bjDate(ms).getUTCDay()
}

function bjHour(ms) {
  return bjDate(ms).getUTCHours()
}

function midnightOf(ms) {
  const d = bjDate(ms)
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) - BJ
}

function isIdle(ms) {
  const wd = bjWeekday(ms)
  if (wd === 0 || wd === 6) return true
  if (holidaysNow().set.has(bjKey(ms))) return true
  const h = bjHour(ms)
  return !PEAK_HOURS.some(([from, to]) => h >= from && h < to)
}

function nextSwitch(ms) {
  const idle = isIdle(ms)
  const midnight = midnightOf(ms)
  for (let day = 0; day <= 16; day += 1) {
    for (const h of [0, 9, 12, 14, 18]) {
      const t = midnight + day * DAY + h * HOUR
      if (t > ms && isIdle(t) !== idle) return t
    }
  }
  return null
}

function dayLabel(target, now, en) {
  const days = Math.round((midnightOf(target) - midnightOf(now)) / DAY)
  if (days === 0) return en ? 'today' : '今天'
  if (days === 1) return en ? 'tomorrow' : '明天'
  const wd = bjWeekday(target)
  return en ? WEEKDAY_EN[wd] : WEEKDAY_ZH[wd]
}

function clock(ms) {
  const d = bjDate(ms)
  return `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`
}

function leftText(diff, en) {
  const days = Math.floor(diff / DAY)
  const hours = Math.floor((diff % DAY) / HOUR)
  const mins = Math.floor((diff % HOUR) / 60_000)
  if (en) {
    if (days > 0) return `${days}d ${hours}h`
    if (hours > 0) return `${hours}h ${mins}m`
    return `${mins}m`
  }
  if (days > 0) return hours > 0 ? `${days} 天 ${hours} 小时` : `${days} 天`
  if (hours > 0) return `${hours} 小时 ${mins} 分`
  return `${mins} 分钟`
}

function compactLeft(diff, en) {
  const days = Math.floor(diff / DAY)
  const hours = Math.floor((diff % DAY) / HOUR)
  const mins = Math.floor((diff % HOUR) / 60_000)
  if (days > 0) return en ? `${days}d${hours}h` : `${days}天${hours}h`
  return `${hours}h${pad(mins)}m`
}

const isEnglish = (caps) => String(caps?.locale ?? '').toLowerCase().startsWith('en')

function phaseAt(now, en) {
  const idle = isIdle(now)
  const next = nextSwitch(now)
  const diff = next === null ? null : Math.max(0, next - now)
  const soon = diff !== null && diff < 60_000
  const wd = bjWeekday(now)
  const year = bjDate(now).getUTCFullYear()
  const lastHolidayYear = holidaysNow().lastYear

  return {
    idle,
    phaseText: idle ? (en ? 'Off-peak' : '谷时') : en ? 'Peak' : '峰时',
    soon,
    phaseTone: idle ? 'good' : 'warn',
    phaseCaption: idle
      ? en
        ? 'half of peak price'
        : '按峰时价 5 折计费'
      : en
        ? 'full peak price'
        : '按高峰价计费',
    nextAt: next === null ? '—' : `${dayLabel(next, now, en)} ${clock(next)}`,
    leftText: diff === null ? '—' : soon ? (en ? 'soon' : '即将切换') : leftText(diff, en),
    shortLeft: diff === null ? '' : compactLeft(diff, en),
    todayText: `${en ? WEEKDAY_EN[wd] : WEEKDAY_ZH[wd]} · ${idle ? (en ? 'off-peak' : '谷时') : en ? 'peak' : '峰时'}`,
    note:
      year > lastHolidayYear
        ? en
          ? `Holiday table ends in ${lastHolidayYear}; later years are estimated by weekends.`
          : `节假日表只到 ${lastHolidayYear} 年，之后只按周末估算。`
        : en
          ? 'Holidays follow the State Council 2026 and 2027 notices; make-up weekend workdays still count as off-peak.'
          : '节假日按国务院 2026、2027 年放假通知；调休上班的周末仍算谷时。',
  }
}

// ── 用量折叠 ─────────────────────────────────────────────────────────────────
function service(ctx, key) {
  try {
    return typeof ctx.get === 'function' ? ctx.get(key, false) : undefined
  } catch {
    return undefined
  }
}

const num = (value) => {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? n : 0
}

const totalOf = (b) => b.uncachedInput + b.cacheRead + b.cacheWrite + b.output

function ratesFor(model) {
  const name = String(model ?? '')
  return RATES.find((rate) => rate.test.test(name)) ?? DEFAULT_RATES
}

function streamUsage(stream) {
  if (!Array.isArray(stream)) return null
  for (let i = stream.length - 1; i >= 0; i -= 1) {
    const record = stream[i]
    if (record?.type === 'chunk' && record.chunk?.type === 'usage' && record.chunk.usage) return record.chunk.usage
  }
  return null
}

function usageOf(event) {
  if (event === null || typeof event !== 'object') return null
  const data = event.data ?? {}
  if (event.type === 'assistant/chunk') {
    const chunk = data.chunk
    if (!chunk || chunk.type !== 'usage' || !chunk.usage) return null
    return { turn: data.turn, step: data.step, time: event.time, usage: chunk.usage }
  }
  if (event.type !== 'assistant/message' && event.type !== 'assistant/attempt') return null
  const usage = data.usage ?? streamUsage(data.stream)
  if (!usage) return null
  return { turn: data.turn, step: data.step, time: event.time, usage }
}

const bucketsOf = (usage) => ({
  uncachedInput: num(usage.inputTokens ?? usage.uncachedInputTokens),
  cacheRead: num(usage.cacheReadTokens),
  cacheWrite: num(usage.cacheWriteTokens),
  output: num(usage.outputTokens),
})

function addTotals(totals, b, sign) {
  totals.uncachedInput = Math.max(0, totals.uncachedInput + sign * b.uncachedInput)
  totals.cacheRead = Math.max(0, totals.cacheRead + sign * b.cacheRead)
  totals.cacheWrite = Math.max(0, totals.cacheWrite + sign * b.cacheWrite)
  totals.output = Math.max(0, totals.output + sign * b.output)
  totals.requests = Math.max(0, totals.requests + sign)
}

const bucketKey = (rec) => `${rec.provider ?? ''}\u0000${rec.model ?? ''}\u0000${rec.tier}`

function addBucket(map, rec, sign) {
  const key = bucketKey(rec)
  const previous = map.get(key)
  const next = {
    provider: rec.provider ?? null,
    model: rec.model ?? null,
    tier: rec.tier,
    uncachedInput: Math.max(0, (previous?.uncachedInput ?? 0) + sign * rec.uncachedInput),
    cacheRead: Math.max(0, (previous?.cacheRead ?? 0) + sign * rec.cacheRead),
    cacheWrite: Math.max(0, (previous?.cacheWrite ?? 0) + sign * rec.cacheWrite),
    output: Math.max(0, (previous?.output ?? 0) + sign * rec.output),
  }
  if (totalOf(next) === 0) map.delete(key)
  else map.set(key, next)
}

function costOfBucket(b) {
  const rate = ratesFor(b.model)
  const factor = b.tier === 'off' ? 0.5 : 1
  const input = (b.uncachedInput + b.cacheWrite) * rate.input
  const cacheRead = b.cacheRead * rate.cacheRead
  const output = b.output * rate.output
  return ((input + cacheRead + output) / 1e6) * factor
}

function savedOfBucket(b) {
  const rate = ratesFor(b.model)
  const factor = b.tier === 'off' ? 0.5 : 1
  return (Math.max(0, b.cacheRead * (rate.input - rate.cacheRead)) / 1e6) * factor
}

function emptyUsage() {
  return {
    tokens: 0,
    cost: 0,
    saved: 0,
    cacheHit: null,
    contextPct: null,
    contextWindow: null,
    lastPrompt: null,
    uncachedInput: 0,
    cacheRead: 0,
    cacheWrite: 0,
    output: 0,
    requests: 0,
    peakTokens: 0,
    offTokens: 0,
    models: [],
  }
}

function foldSession(session) {
  const summary = emptyUsage()
  if (!session || typeof session.snapshotEvents !== 'function') return summary

  let events
  try {
    events = session.snapshotEvents()
  } catch {
    return summary
  }
  if (!Array.isArray(events)) return summary

  const totals = { uncachedInput: 0, cacheRead: 0, cacheWrite: 0, output: 0, requests: 0 }
  const buckets = new Map()
  let last = null
  let origin = null
  let contextWindow = null
  let lastPrompt = null

  for (const event of events) {
    try {
      if (event.type === 'request/header') {
        const config = event.data?.header?.config
        if (config && typeof config.model === 'string' && config.model !== '') {
          origin = { provider: config.provider ?? null, model: config.model }
        }
        continue
      }
      if (event.type === 'request/context') {
        const data = event.data ?? {}
        if (typeof data.contextWindow === 'number' && data.contextWindow > 0) contextWindow = data.contextWindow
        if (typeof data.model === 'string' && data.model !== '') {
          origin = { provider: data.provider ?? null, model: data.model }
        }
        continue
      }
      if (event.type === 'llm/retry-started') {
        if (last && last.turn === event.data?.turn && last.step === event.data?.step) last = null
        continue
      }
      const sample = usageOf(event)
      if (!sample) continue
      if (!Number.isInteger(sample.turn) || !Number.isInteger(sample.step)) continue
      const b = bucketsOf(sample.usage)
      if (totalOf(b) === 0) continue
      const time = typeof sample.time === 'number' ? sample.time : Date.now()
      const rec = {
        turn: sample.turn,
        step: sample.step,
        time,
        provider: origin?.provider ?? null,
        model: origin?.model ?? null,
        tier: isIdle(time) ? 'off' : 'peak',
        ...b,
      }
      if (last && last.turn === rec.turn && last.step === rec.step) {
        addTotals(totals, last, -1)
        addBucket(buckets, last, -1)
      }
      addTotals(totals, rec, 1)
      addBucket(buckets, rec, 1)
      last = rec
      lastPrompt = b.uncachedInput + b.cacheRead + b.cacheWrite
    } catch {
      // 单条事件异常不影响整体统计。
    }
  }

  summary.uncachedInput = totals.uncachedInput
  summary.cacheRead = totals.cacheRead
  summary.cacheWrite = totals.cacheWrite
  summary.output = totals.output
  summary.requests = totals.requests
  summary.tokens = totalOf(totals)
  summary.contextWindow = contextWindow
  summary.lastPrompt = lastPrompt
  summary.contextPct =
    lastPrompt !== null && contextWindow !== null ? Math.min(100, (lastPrompt / contextWindow) * 100) : null

  const inputBase = totals.uncachedInput + totals.cacheRead + totals.cacheWrite
  summary.cacheHit = inputBase > 0 ? (totals.cacheRead / inputBase) * 100 : null

  const models = new Map()
  for (const bucket of buckets.values()) {
    summary.cost += costOfBucket(bucket)
    summary.saved += savedOfBucket(bucket)
    if (bucket.tier === 'off') summary.offTokens += totalOf(bucket)
    else summary.peakTokens += totalOf(bucket)
    const name = bucket.model ?? '未知模型'
    const model = models.get(name) ?? { name, tokens: 0, cost: 0 }
    model.tokens += totalOf(bucket)
    model.cost += costOfBucket(bucket)
    models.set(name, model)
  }
  summary.models = [...models.values()].sort((a, b) => b.cost - a.cost)
  return summary
}

// ── 格式化 ───────────────────────────────────────────────────────────────────
function fmtMoney(value) {
  const n = Number(value) || 0
  if (n === 0) return '¥0.00'
  if (n < 0.01) return `¥${n.toFixed(4)}`
  if (n < 1) return `¥${n.toFixed(3)}`
  return `¥${n.toFixed(2)}`
}

function fmtCostShort(value) {
  const n = Number(value) || 0
  if (n === 0) return '¥0'
  if (n < 0.01) return `¥${n.toFixed(3)}`
  return `¥${n.toFixed(2)}`
}

function fmtTokens(value) {
  const n = Number(value) || 0
  if (n >= 1e6) return `${(n / 1e6).toFixed(n >= 1e7 ? 0 : 1).replace(/\.0$/, '')}M`
  if (n >= 1e3) return `${(n / 1e3).toFixed(n >= 1e5 ? 0 : 1).replace(/\.0$/, '')}K`
  return String(Math.round(n))
}

function fmtExact(value) {
  return Math.round(Number(value) || 0).toLocaleString('en-US')
}

function fmtPct(value) {
  if (value === null || value === undefined) return '—'
  const n = Number(value) || 0
  return `${(n >= 10 ? n.toFixed(0) : n.toFixed(1))}%`
}

function fmtBalance(amount, currency) {
  const symbol = currency === 'USD' ? '$' : currency === 'CNY' || !currency ? '¥' : `${currency} `
  const n = Math.abs(Number(amount) || 0)
  const text = n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
  return `${Number(amount) < 0 ? '-' : ''}${symbol}${text}`
}

// ── 账户余额（可选服务） ─────────────────────────────────────────────────────
const balanceState = { at: 0, text: '—', amount: null, currency: 'CNY' }
let balanceInflight = null

function normalizeBalance(value) {
  if (!value || value.status !== 'ready' || !Array.isArray(value.value)) return null
  const wallets = value.value
    .map((wallet) => ({ currency: wallet?.currency, amount: Number(wallet?.balance) }))
    .filter((wallet) => Number.isFinite(wallet.amount))
  if (wallets.length === 0) return null
  const chosen = wallets.find((wallet) => wallet.currency === 'CNY') ?? wallets[0]
  const gift = (Array.isArray(value.bonusWallets) ? value.bonusWallets : [])
    .filter((wallet) => wallet?.currency === chosen.currency)
    .reduce((sum, wallet) => sum + (Number(wallet?.balance) || 0), 0)
  return { amount: chosen.amount + gift, currency: chosen.currency }
}

function refreshBalance(ctx, caps) {
  const account = service(ctx, 'deepseekAccount')
  if (!account || typeof account.getBalance !== 'function') return Promise.resolve()
  if (Date.now() - balanceState.at < BALANCE_TTL_MS) return Promise.resolve()
  if (balanceInflight) return balanceInflight
  const client = {
    version: '0.2.1',
    locale: caps?.locale || 'zh-CN',
    timezoneOffsetSeconds: -new Date().getTimezoneOffset() * 60,
  }
  balanceInflight = Promise.resolve(account.getBalance(client))
    .then((value) => {
      const picked = normalizeBalance(value)
      balanceState.at = Date.now()
      if (picked === null) return
      balanceState.amount = picked.amount
      balanceState.currency = picked.currency
      balanceState.text = fmtBalance(picked.amount, picked.currency)
    })
    .catch(() => {
      balanceState.at = Date.now()
    })
    .finally(() => {
      balanceInflight = null
    })
  return balanceInflight
}

// ── 会话用量（1 秒缓存） ─────────────────────────────────────────────────────
let usageCache = { sessionId: null, at: 0, value: null }

function computeUsage(ctx, sessionId) {
  if (!sessionId) return emptyUsage()
  const now = Date.now()
  if (usageCache.sessionId === sessionId && now - usageCache.at < 1000) return usageCache.value
  const sessions = service(ctx, 'sessions')
  const session = sessions && typeof sessions.get === 'function' ? sessions.get(sessionId) : undefined
  const value = foldSession(session)
  usageCache = { sessionId, at: now, value }
  return value
}

// ── 合并后的数据与文案 ───────────────────────────────────────────────────────
function mergedData(usage, now, en) {
  const phase = phaseAt(now, en)
  const pct = usage.contextPct
  return {
    cost: fmtMoney(usage.cost),
    tokens: fmtTokens(usage.tokens),
    cacheHit: fmtPct(usage.cacheHit),
    balance: balanceState.text,
    contextPct: pct === null ? 0 : Math.round(pct),
    contextText:
      usage.lastPrompt !== null && usage.contextWindow !== null
        ? `${fmtTokens(usage.lastPrompt)} / ${fmtTokens(usage.contextWindow)}`
        : en
          ? 'waiting for a request'
          : '等待请求',
    contextTone: pct === null ? 'info' : pct >= 85 ? 'bad' : pct >= 60 ? 'warn' : 'good',
    breakdown: [
      [en ? 'uncached input' : '未缓存输入', fmtExact(usage.uncachedInput)],
      [en ? 'cache read' : '缓存读取', fmtExact(usage.cacheRead)],
      [en ? 'cache write' : '缓存写入', fmtExact(usage.cacheWrite)],
      [en ? 'output' : '输出', fmtExact(usage.output)],
    ],
    modelRows:
      usage.models.length === 0
        ? [[en ? 'no model yet' : '暂无模型', '—', '—']]
        : usage.models.slice(0, 8).map((model) => [model.name, fmtTokens(model.tokens), fmtMoney(model.cost)]),
    tiers: [
      [en ? 'peak tokens' : '高峰 tokens', fmtTokens(usage.peakTokens)],
      [en ? 'off-peak tokens' : '空闲 tokens', fmtTokens(usage.offTokens)],
      [en ? 'billed requests' : '计费请求', en ? `${usage.requests}` : `${usage.requests} 次`],
      [en ? 'cache saving' : '缓存节省', fmtMoney(usage.saved)],
    ],
    phaseText: phase.phaseText,
    phaseTone: phase.phaseTone,
    phaseCaption: phase.phaseCaption,
    nextAt: phase.nextAt,
    leftText: phase.leftText,
    todayText: phase.todayText,
    note: phase.note,
  }
}

function stripText(usage, now, en) {
  const phase = phaseAt(now, en)
  const empty = !usage || usage.tokens === 0

  if (en) {
    const word = phase.idle ? 'Off' : 'Peak'
    const duration = phase.soon ? 'soon' : phase.shortLeft
    const body = empty ? 'no usage' : `${fmtCostShort(usage.cost)} ${fmtTokens(usage.tokens)}`
    return `${word} ${body} ${duration}`.slice(0, 24)
  }

  const nextWord = phase.idle ? '峰' : '谷'
  const tail = phase.soon ? '即将切换' : `距${nextWord}${phase.shortLeft}`
  const body = empty ? '暂无用量' : `${fmtCostShort(usage.cost)} ${fmtTokens(usage.tokens)}`
  return `${phase.phaseText} ${body} · ${tail}`.slice(0, 24)
}

function buildView(en) {
  const t = (zh, english) => (en ? english : zh)
  return {
    type: 'stack',
    title: t('峰谷与用量', 'Rates & usage'),
    children: [
      {
        type: 'metric',
        label: t('本会话估算', 'Session estimate'),
        value: { $: 'data.cost' },
        caption: t('CNY · 以官方账单为准', 'CNY · official bill wins'),
      },
      {
        type: 'row',
        children: [
          { type: 'metric', label: t('总 tokens', 'Tokens'), value: { $: 'data.tokens' } },
          { type: 'metric', label: t('缓存命中', 'Cache hit'), value: { $: 'data.cacheHit' } },
          { type: 'metric', label: t('账户余额', 'Balance'), value: { $: 'data.balance' } },
        ],
      },
      {
        type: 'progress',
        label: t('上下文占用', 'Context'),
        value: { $: 'data.contextPct' },
        max: 100,
        caption: { $: 'data.contextText' },
        tone: { $: 'data.contextTone' },
      },
      { type: 'text', text: t('峰谷时段', 'Peak / off-peak') },
      {
        type: 'metric',
        label: t('现在', 'Now'),
        value: { $: 'data.phaseText' },
        tone: { $: 'data.phaseTone' },
        caption: { $: 'data.phaseCaption' },
      },
      {
        type: 'keyValue',
        items: [
          { label: t('下次切换', 'Next switch'), value: { $: 'data.nextAt' } },
          { label: t('还剩', 'In'), value: { $: 'data.leftText' } },
          { label: t('今天', 'Today'), value: { $: 'data.todayText' } },
        ],
      },
      { type: 'text', text: t('价格（元 / 百万 tokens）', 'Price (CNY per 1M tokens)') },
      {
        type: 'table',
        columns: [t('项目', 'Item'), t('峰时', 'Peak'), t('谷时', 'Off-peak')],
        rows: [
          [t('flash 输入·命中', 'flash in·hit'), '0.04', '0.02'],
          [t('flash 输入·未命中', 'flash in·miss'), '2', '1'],
          [t('flash 输出', 'flash out'), '8', '4'],
          [t('pro 输入·命中', 'pro in·hit'), '0.30', '0.15'],
          [t('pro 输入·未命中', 'pro in·miss'), '9.0', '4.5'],
          [t('pro 输出', 'pro out'), '27.0', '13.5'],
        ],
      },
      { type: 'text', text: t('用量拆分', 'Usage breakdown') },
      { type: 'keyValue', items: { $: 'data.breakdown' } },
      { type: 'table', columns: [t('模型', 'Model'), 'tokens', t('费用', 'Cost')], rows: { $: 'data.modelRows' } },
      { type: 'keyValue', items: { $: 'data.tiers' } },
      {
        type: 'callout',
        text: t(
          '峰时：周一至周五 9:00–12:00、14:00–18:00；其余时段（含周末与法定节假日全天）按谷时 5 折。费用为估算值。',
          'Peak: Mon–Fri 09:00–12:00, 14:00–18:00 Beijing time; everything else is half price. Costs are estimates.'
        ),
        tone: 'info',
      },
      { type: 'text', text: { $: 'data.note' }, tone: 'muted' },
      {
        type: 'actions',
        items: [
          { label: t('复制用量', 'Copy usage'), action: 'copy' },
          { label: t('官方价格页', 'Pricing page'), action: 'official' },
          { label: t('刷新', 'Refresh'), action: 'refresh' },
        ],
      },
    ],
  }
}

function summaryText(usage, en) {
  if (!usage || usage.tokens === 0) return en ? 'No usage in this session yet.' : '当前会话还没有用量。'
  return [
    en ? 'Usage & cost (session estimate)' : '峰谷与用量（本会话估算）',
    `${en ? 'Cost' : '费用'}：${fmtMoney(usage.cost)} CNY`,
    `${en ? 'Tokens' : 'tokens'}：${fmtExact(usage.tokens)}（${en ? 'in' : '输入'} ${fmtExact(usage.uncachedInput)} / ${en ? 'cache' : '缓存'} ${fmtExact(usage.cacheRead)} / ${en ? 'out' : '输出'} ${fmtExact(usage.output)}）`,
    `${en ? 'Cache hit' : '缓存命中'}：${fmtPct(usage.cacheHit)}`,
    `${en ? 'Peak / off-peak tokens' : '高峰 / 空闲 tokens'}：${fmtExact(usage.peakTokens)} / ${fmtExact(usage.offTokens)}`,
    `${en ? 'Billed requests' : '计费请求'}：${usage.requests}`,
    `${en ? 'Balance' : '账户余额'}：${balanceState.text}`,
    en ? 'Estimate only; the official bill wins.' : '估算值，以官方账单为准。',
  ].join('\n')
}

export function apply(ctx) {
  ctx.inject(['dshGo'], (ctx) => {
    ctx.dshGo.on('copy', (scope, event) => {
      const en = String(event?.locale ?? '').toLowerCase().startsWith('en')
      const usage = computeUsage(ctx, scope.sessionId)
      if (usage.tokens === 0) return { toast: en ? 'No usage yet' : '当前会话还没有用量' }
      return { copy: summaryText(usage, en), toast: en ? 'Copied' : '已复制' }
    })

    ctx.dshGo.strip('dsstatus', (scope, emit, caps) => {
      let stopped = false
      const en = isEnglish(caps)
      const render = () => {
        if (stopped) return
        const usage = computeUsage(ctx, scope.sessionId)
        const effect = { text: stripText(usage, Date.now(), en), icon: 'clock' }
        const low = balanceState.amount
        if (low !== null) effect.tone = low < 1 ? 'bad' : low < 5 ? 'warn' : undefined
        emit(effect)
      }
      const tick = () => {
        render()
        void refreshBalance(ctx, caps).then(render)
      }
      tick()
      const timer = setInterval(tick, TICK_MS)
      return () => {
        stopped = true
        clearInterval(timer)
      }
    })

    ctx.dshGo.panel('dspanel', {
      view: (scope, caps) => buildView(isEnglish(caps)),
      data: (scope, emit, caps) => {
        let stopped = false
        const en = isEnglish(caps)
        const push = () => {
          if (stopped) return
          emit(mergedData(computeUsage(ctx, scope.sessionId), Date.now(), en))
        }
        const tick = () => {
          push()
          void refreshBalance(ctx, caps).then(push)
        }
        tick()
        const timer = setInterval(tick, TICK_MS)
        return () => {
          stopped = true
          clearInterval(timer)
        }
      },
      actions: {
        copy: (scope, event) => {
          const en = String(event?.locale ?? '').toLowerCase().startsWith('en')
          const usage = computeUsage(ctx, scope.sessionId)
          if (usage.tokens === 0) return { toast: en ? 'No usage yet' : '当前会话还没有用量' }
          return { copy: summaryText(usage, en), toast: en ? 'Copied' : '已复制' }
        },
        official: () => ({ link: 'https://api-docs.deepseek.com/zh-cn/quick_start/pricing/' }),
        refresh: () => ({ refresh: true }),
      },
    })
  })
}
