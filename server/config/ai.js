import axios from 'axios'
import { createRateLimiter } from '../utils/aiRateLimiter.js'
import { recordDegraded, clearDegraded } from '../services/quotaSentinel.js'
import {
  FIGURE_OPTION_OCR_RULES,
  FIGURE_OPTION_TEXT_RULES,
  FIGURE_OPTION_ANSWER_RULE
} from '../../src/utils/figureOptions.js'

// 从请求 endpoint 推断供应商名（供配额哨兵归因；未知域名回退为主机名）
// ⚠️ 2026-10-04 修复：原先读 axios client.defaults.baseURL —— 但 postWith429Retry 复用的是
//    无 baseURL 的共享实例（axiosNoProxy/backupAxios），endpoint 每次调用才作为参数传入。
//    拿 baseURL 恒为空 ⇒ 所有 AI 额度事件统统落到 'ai-provider' 兜底串，直接显示到工作台横幅
//    （用户看到的「系统降级运行：ai-provider」即源于此，没有任何 SUPPLIER_LABEL 能命中）。
//    改为按真实 endpoint 归因，魔搭/SenseNova/Gemini 等才能各自显示友好名称。
function supplierFromEndpoint(endpoint) {
  const host = String(endpoint || '').toLowerCase()
  if (host.includes('modelscope')) return 'modelscope'
  if (host.includes('sensenova')) return 'sensenova'
  if (host.includes('googleapis')) return 'gemini'
  if (host.includes('dashscope') || host.includes('bailian') || host.includes('aliyun')) return 'bailian'
  if (host.includes('moonshot') || host.includes('kimi')) return 'kimi'
  if (host.includes('volces') || host.includes('ark.')) return 'doubao'
  return host.replace(/^https?:\/\//, '').split('/')[0] || 'ai-provider'
}

// 全局禁用 HTTPS_PROXY/HTTP_PROXY 等系统代理：环境里若设置了不可达的代理（如沙箱代理），
// axios 默认会走它，导致 AI 请求出现 "400 The plain HTTP request was sent to HTTPS port"
// 或被代理 IP 触发 ModelScope 限流（429）。OSS/前端走的是浏览器/独立代理，与这里无关。
// 显式 proxy:false 之后 AI 调用直连对应供应商，正常返回 200/4xx。
// axios 0.27+ 默认尊重 process.env.proxy，0.22 同样。这里覆盖一次即可。
const proxyOff = { proxy: false, httpsAgent: false, httpAgent: false }
const axiosNoProxy = axios.create({ ...proxyOff, timeout: 120000 })
const backupAxios = axios.create({ ...proxyOff, timeout: 60000 })

export const AI_CONFIG = {
  get ENDPOINT() {
    return process.env.AI_ENDPOINT || 'https://api-inference.modelscope.cn/v1/chat/completions'
  },
  get API_KEY() {
    return process.env.AI_API_KEY || ''
  },
  get MODEL() {
    return process.env.AI_MODEL || 'Qwen/Qwen3.8-27B'
  },
  TIMEOUT: 120000,
  MAX_RETRIES: 2,
}

// 429 退避策略：原 [5000, 10000, 20000] 总共 35s 的等待经常白费，因为 8B 配额耗尽时
// 等再久也是 429；外层 callVisionCompletion 会轮询 MS_KEYS × VL_MODELS（多个 Key×模型），
// 单个 provider 内重试 1~2 次即可，剩余时间留给其它组合尝试。
export const RETRY_DELAYS_429 = [3000, 5000] // 429 限流最多重试 2 次，共等 8s
export const RETRY_DELAYS_503 = [5000, 10000, 20000, 30000, 60000, 120000] // 503 最多重试 6 次，总等待 245 秒

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms))

// 自适应并发：ModelScope 免费额度对并发敏感，固定高并发会打出 429 风暴，
// 既大量丢页又因重试等待反而更慢。遇 429 自动降并发，持续成功再缓慢恢复。
const AI_LIMIT_MAX = Math.max(1, parseInt(process.env.AI_CONCURRENCY || '3', 10))
const AI_LIMIT_MIN = 1
const AI_RECOVER_AFTER_SUCCESS = 20
const AI_RECOVER_QUIET_MS = 30000

let _aiLimit = AI_LIMIT_MAX
let _aiActive = 0
const _aiWaiters = []
let _lastThrottleAt = 0
let _successSinceThrottle = 0

function notifyAiRateLimited() {
  _lastThrottleAt = Date.now()
  _successSinceThrottle = 0
  if (_aiLimit > AI_LIMIT_MIN) {
    _aiLimit -= 1
    console.warn(`[AI] 检测到限流，并发降至 ${_aiLimit}`)
  }
}

function notifyAiSuccess() {
  if (_aiLimit >= AI_LIMIT_MAX) return
  _successSinceThrottle += 1
  if (_successSinceThrottle >= AI_RECOVER_AFTER_SUCCESS && Date.now() - _lastThrottleAt > AI_RECOVER_QUIET_MS) {
    _aiLimit += 1
    _successSinceThrottle = 0
    console.log(`[AI] 持续成功，并发恢复至 ${_aiLimit}`)
  }
}

// ⭐ 排队等待可观测（2026-10-30「框选识别卡死」排障沉淀）：
//   排队本身静默无日志，请求在闸外等几分钟，日志里完全看不出卡在哪。
//   等待 >10s 时打一条（含当前排队人数），排障时能直接看到「有请求排了多久」。
const QUEUE_WAIT_LOG_THRESHOLD_MS = 10_000

function _acquireAiSlot(waitTimeoutMs = null) {
  if (_aiActive < _aiLimit) {
    _aiActive += 1
    return Promise.resolve()
  }
  return new Promise((resolve, reject) => {
    const waiter = {
      resolve: () => {
        if (waiter.timer) clearTimeout(waiter.timer)
        waiter.enqueuedMs = Date.now() - waiter.enqueuedAt
        if (waiter.enqueuedMs > QUEUE_WAIT_LOG_THRESHOLD_MS) {
          console.warn(`[AI] 并发闸排队 ${Math.round(waiter.enqueuedMs / 1000)}s 后获得槽位（limit=${_aiLimit}，仍排队 ${_aiWaiters.length} 个）`)
        }
        resolve()
      },
      reject,
      enqueuedAt: Date.now(),
      timer: null,
    }
    _aiWaiters.push(waiter)
    // waitTimeoutMs：只约束「排队等待」，不约束拿到槽位后的请求本身。
    // 同步交互链路（教师点按钮等结果）传有限值：宁可快速失败让人重试，
    // 也不能无限转圈 —— 旧行为（null=无限等）留给异步批改链路不变。
    if (waitTimeoutMs != null) {
      waiter.timer = setTimeout(() => {
        const idx = _aiWaiters.indexOf(waiter)
        if (idx >= 0) _aiWaiters.splice(idx, 1)
        reject(new Error(`AI 通道繁忙：排队 ${(waitTimeoutMs / 1000) | 0}s 仍未获得执行槽位（当前并发 ${_aiActive}/${_aiLimit}，前方排队 ${_aiWaiters.length} 个），请稍后重试`))
      }, waitTimeoutMs)
    }
  })
}

function _releaseAiSlot() {
  // 并发上限被动态下调后，多余槽位直接回收而不唤醒等待者。
  // 回收后 _aiActive >= _aiLimit >= 1，仍有在途请求会在其结束时唤醒等待者，不会饿死。
  if (_aiActive > _aiLimit) {
    _aiActive -= 1
    return
  }
  const next = _aiWaiters.shift()
  if (next) {
    // ⚠️ 2026-11-01 死锁修复：waiter 是对象 {resolve, reject, ...}，此前把对象当函数直接调用
    // → 每次「有排队时释放槽位」都抛 TypeError next is not a function
    // → 等待者永远不被唤醒、_aiActive 永不递减 → **整个 AI 通道死锁**（所有后续请求
    // 静默排队、无日志、解析卡 0/N 十几分钟；2026-11-01 一模解析三连卡根因）。
    // 之前没暴露是因为并发闸很少满；魔搭 403 风暴把并发压到 1 后队列形成即必现。
    next.resolve()
    return
  }
  _aiActive = Math.max(0, _aiActive - 1)
}

export async function withAiLimit(fn, { waitTimeoutMs = null } = {}) {
  await _acquireAiSlot(waitTimeoutMs)
  try {
    return await fn()
  } finally {
    _releaseAiSlot()
  }
}

// 429 有两种完全不同的成因，必须区别对待，否则会白等几十分钟还是全页失败：
//   1) 真·额度耗尽（quota/credit/balance 用完、SenseNova 5h frequency limit）
//      ——重试到重置前也没用，唯一出路是换 Key / 换模型
//   2) 瞬时并发限流（HTTP 429 "Too Many Requests"、裸 "rate limit"、"retry after"）
//      ——退避重试有效，**绝不能按额度耗尽处理**，否则会把主模型拉黑一整天
//   3) 按分钟/秒的速率配额打满（`tpm exhausted` / `rpm limit` / `rps exhausted`）—— 同上，属瞬时限流。
//      SenseNova 官方口径：高峰期出现 429 是正常现象，退避重试即可。
// 事故复盘（2026-09-04）：旧正则把 `too many requests` 也算额度耗尽，SenseNova
// 深度并发一次瞬时限流就把 deepseek-v4-pro 按「Key + 模型 + 自然日」拉黑，
// 全天 12/19 题降级到 glm-5.2 兜底。收紧匹配面，让"是否重试"由错误消息决定。
// ③ 按分钟/秒的速率配额（TPM/RPM/QPS/RPS）。官方口径：高峰期出现 429 属正常现象，
//    退避重试即可恢复。**必须排除在"额度耗尽"之外** —— 实测 2026-09-16：
//    SenseNova 返回 `tpm exhausted`，被下面正则里的裸词 `exhausted` 抓成"额度耗尽"，
//    于是整把 Key 被冷却 5 小时，答案引擎全线降级到弱模型（额度池当时是满的）。
//    ⚠️ 2026-10-09 换缩写复发：`rps exhausted` 不在枚举里（漏了 rps），同款误判——
//    key…iXi447 × deepseek-flash 被拉黑到当日结束，还白挂了 6 小时级降级横幅。
//    枚举新增供应商速率缩写时必须成对补回归测试（test/aiQuotaClassify.test.mjs）。
const TRANSIENT_RATE_LIMIT_RE = /\b(tpm|rpm|qpm|qps|tps|rps)\b[\s\S]{0,24}?(exhausted|exceeded|limit|rate)|too\s*many\s*requests|retry[\s_-]*after/i
// 明确指向"积分/余额/信用"的字样：出现任一个就不算瞬时限流
const QUOTA_WORD_RE = /quota|credit|balance|insufficient|out\s+of|no\s+credit/i

// ── 「按分钟窗」还是「按天」：以 Google 官方 quotaId 为准 ──────────────────────
// 2026-09-19 实测两组真实报文（同一 metric 名，靠 quotaId 才能区分）：
//   分钟窗：quotaId=GenerateRequestsPerMinutePerProjectPerModel-FreeTier, limit=15
//   按天  ：quotaId=GenerateRequestsPerDayPerProjectPerModel-FreeTier,    limit=20
// ⚠️ 千万别用 body 里的「Please retry in 12.3s」当判据 —— 实测**按天的配额耗尽也会给秒级提示**，
//    据此判成"瞬时限流"会让通道每 65s 重试一次却整天不可能成功（还白白烧掉重试预算）。
const QUOTA_FAILURE_TYPE = 'QuotaFailure'

/** 取 Google QuotaFailure 明细里的 quotaId 列表（唯一可靠的窗口/按天区分依据） */
export function quotaViolationIds(err) {
  const details = err?.response?.data?.error?.details
  if (!Array.isArray(details)) return []
  const ids = []
  for (const d of details) {
    if (typeof d?.['@type'] !== 'string' || !d['@type'].includes(QUOTA_FAILURE_TYPE)) continue
    for (const v of (Array.isArray(d.violations) ? d.violations : [])) {
      const id = String(v?.quotaId || '')
      if (id) ids.push(id)
    }
  }
  return ids
}

export function isQuotaExhaustedError(err) {
  const data = err?.response?.data
  const msg = data?.error?.message || data?.message || (typeof data === 'string' ? data : '') || ''
  if (!msg) return false
  if (TRANSIENT_RATE_LIMIT_RE.test(msg) && !QUOTA_WORD_RE.test(msg)) return false
  // ① 有官方 quotaId → 以它为准（最可靠）：
  //    PerDay → 当日额度真的耗尽（该换供应商/等明天）；PerMinute → 窗口限流（退避重试即可）
  const ids = quotaViolationIds(err)
  if (ids.length) return ids.some(id => /PerDay/i.test(id))
  // ② 无 quotaId（非 Google 系供应商）→ 退回文案判据
  return /exceeded[^.]*quota|quota[^.]*exceeded|quota.*limit|daily.*limit|out of quota|insufficient.*quota|balance.*insufficient|insufficient.*balance|exhausted|credit.{0,12}(exhausted|insufficient)|no.{0,8}credit|reject_no_credit|frequency\s*limit|usage.{0,12}exceeded/i.test(msg)
}

// 瞬时限流：状态 429 且不匹配上面的额度耗尽字样。调用方应做退避重试而不是冷却。
export function isTransientRateLimit(err) {
  return err?.response?.status === 429 && !isQuotaExhaustedError(err)
}

// 给 AnswerEngine 日志用的分类标签。让「一次 429 到底为什么」肉眼可读，
// 免得又出现「所有 pro 静默降级到 glm 却查不到根因」这种事故。
function classifyAnswerEngineError(err) {
  const status = err?.response?.status
  if (status === 429) return isQuotaExhaustedError(err) ? '429-quota-exhausted' : '429-transient-rate-limit'
  if (status) return `${status}`
  return err?.code || err?.name || 'unknown'
}

// 只取供应商返回的错误消息前 200 字，不含 Key、不含请求正文。
function extractErrorSnippet(err) {
  const data = err?.response?.data
  const raw = (data && typeof data === 'object')
    ? (data?.error?.message || data?.message || JSON.stringify(data))
    : (typeof data === 'string' ? data : (err?.message || ''))
  return String(raw).replace(/\s+/g, ' ').slice(0, 200)
}

// 「Key + 模型 + 冷却到期时间戳」记录该组合已耗尽。用 TTL 而不是自然日，因为：
//   - 魔搭是「账号 × 模型 × 自然日」→ 冷却到 UTC 当日 24 点
//   - SenseNova 是「账号 × 5 小时」→ 冷却到下一个重置点（默认 5h 后自动放行）
//   - 瞬时限流绝不该进这张表（由 isTransientRateLimit 走退避重试路径）
// 冷却到期后自动放行，不需要重启进程。
const _modelExhaustedUntil = new Map() // `${keyTail}|${model}` -> 冷却到期 ms

// 自然日剩余毫秒（ModelScope 的额度重置节奏）
function msUntilEndOfDayUtc() {
  const now = new Date()
  const eod = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1, 0, 0, 0)
  return Math.max(60_000, eod - now.getTime())
}

const keyTail = (apiKey) => String(apiKey || '').slice(-8)

/**
 * 标记某 Key×模型进入冷却。
 * @param {string} apiKey
 * @param {string} model
 * @param {number} [ttlMs] 冷却毫秒；默认到 UTC 当日 24 点（ModelScope 语义）。
 *                        SenseNova 请传 5h。
 */
function markModelExhausted(apiKey, model, ttlMs = msUntilEndOfDayUtc()) {
  if (!model) return
  const scope = `${keyTail(apiKey)}|${model}`
  const until = Date.now() + ttlMs
  const existing = _modelExhaustedUntil.get(scope)
  // 只在延长冷却时打日志，避免同一批次反复撞同一 Key×模型时刷屏
  if (existing && existing >= until) return
  _modelExhaustedUntil.set(scope, until)
  console.warn(`[AI] 模型 ${model}（Key…${keyTail(apiKey)}）配额已用尽，冷却 ${Math.round(ttlMs / 60000)} 分钟`)
}

function isModelExhausted(model, apiKey = AI_CONFIG.API_KEY) {
  if (!model) return false
  const until = _modelExhaustedUntil.get(`${keyTail(apiKey)}|${model}`)
  if (!until) return false
  if (Date.now() >= until) {
    _modelExhaustedUntil.delete(`${keyTail(apiKey)}|${model}`) // 到期即清，防内存爬升
    return false
  }
  return true
}

// 兼容旧调用点的名字（外部仍按自然日语义读的话，TTL 版是它的严格超集）
const isModelExhaustedToday = isModelExhausted
// 兼容旧导出名，worker/脚本里可能有引用
export { isModelExhaustedToday }

// 解析 Retry-After header：可能是秒数（"30"）也可能是 HTTP-date。返回毫秒或 null。
function parseRetryAfterMs(header) {
  if (!header) return null
  const sec = Number(header)
  if (Number.isFinite(sec) && sec >= 0) return sec * 1000
  const date = Date.parse(header)
  if (Number.isFinite(date)) return Math.max(0, date - Date.now())
  return null
}

async function postWith429Retry(client, endpoint, body, axiosOptions, {
  retry429 = true,
  retry503 = true,
  exhaustedTtlMs = null, // null → 走 markModelExhausted 的默认（自然日剩余，MS 语义）
  // 429 退避时间表。默认 RETRY_DELAYS_429 = [3s, 5s]（共 8s），适合"稍安勿躁"型限流。
  // ⚠️ Google 免费档是**按分钟**的窗口限流（实测 flash 系列 5 RPM），8s 退避必然撞墙 ——
  //    必须跨过整个分钟窗才有意义，故 Gemini 直连通道显式传自己的时间表（见 GEMINI_DIRECT.RETRY_429_DELAYS）。
  retry429Delays = RETRY_DELAYS_429,
  // ⭐ 429 是否惩罚全局并发闸（2026-10-30「框选识别卡死」根因修复）：
  //   notifyAiRateLimited 会把全局并发 _aiLimit 永久 -1（最低 1），恢复条件苛刻
  //   （连续 20 次成功 + 30s 静默）。vendorChain 步的 429 语义是「该通道限流 → 立即换链内下一步」，
  //   不是「全站过载需要减速」——SenseNova 持续 429 时每个请求都打一下闸，把全系统 AI 并发
  //   压到 1，所有请求在无界队列里排队数分钟（实测 curl 420s 无响应）。链内换通道场景必须豁免。
  //   默认 true 保持旧行为（魔搭主链 retry429 重试场景仍降并发自保）。
  rateLimitPenalty = true,
  // 排队等待上限（毫秒）：null=无限等（旧行为）。同步交互链路传有限值。
  queueTimeoutMs = null,
} = {}) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      const response = await withAiLimit(() => client.post(endpoint, body, axiosOptions), { waitTimeoutMs: queueTimeoutMs })
      notifyAiSuccess()
      // 配额哨兵：请求成功即视为该供应商已恢复，显式清除其降级事件 ——
      // 这是横幅「恢复后自动消失」的实际接线（此前全仓无 clearDegraded 调用点，
      // 横幅只能靠 6h TTL 惰性过期，恢复后还会白挂数小时）。空事件时为 no-op，无 IO。
      clearDegraded(supplierFromEndpoint(endpoint))
      return response
    } catch (err) {
      const status = err.response?.status
      const auth = String(axiosOptions?.headers?.Authorization || '').replace(/^Bearer\s+/i, '')
      // 诊断：详细记录 400 错误（通常提示 prompt 过长 / 图片超限 / 字段格式错误）
      if (status === 400) {
        // ⚠️ 2026-09-22 修复：原先这里写 `const body = err.response?.data`，把**请求体**参数
        //    遮蔽成了响应体 → `model` 恒打印 (unknown)、`dataSize` 是响应体大小（恒 ~72B）、
        //    `imageBase64Size` 恒 0 —— 这条日志因此**永远报不出真正发出去的 model**，
        //    曾据此误判「答案引擎备用链漏传 model」。现拆成 reqBody / respBody：
        //    请求侧信息一律取自 reqBody，错误文案取自 respBody。
        const reqBody = body
        const respBody = err.response?.data
        const dataSize = JSON.stringify(reqBody).length
        const imgSize = reqBody?.messages?.[1]?.content?.find?.(c => c.type === 'image_url')?.image_url?.url?.length || 0
        console.error(`[AI] 400 bad request:`,
          `endpoint=${endpoint}`,
          `keyTail=${auth?.slice(-8)}`,
          `model=${reqBody?.model || '(unknown)'}`,
          `dataSize=${dataSize}B`,
          `imageBase64Size=${imgSize}B`,
          `errorMsg=${respBody?.error?.message || JSON.stringify(respBody)?.substring(0, 300)}`)
      }
      // 真·额度耗尽（quota/credit/balance/frequency limit）：立刻放弃该 Key×模型组合并上抛，
      // 让调用方换组合，绝不浪费时间重试。瞬时限流（isTransientRateLimit）走下面的退避。
      if (status === 429 && isQuotaExhaustedError(err)) {
        const auth = String(axiosOptions?.headers?.Authorization || '').replace(/^Bearer\s+/i, '')
        markModelExhausted(auth, body?.model, exhaustedTtlMs ?? msUntilEndOfDayUtc())
        // 配额哨兵（提案 1）：真·额度耗尽上报水位，只记录、不改「换 Key×模型组合」的既有语义。
        // 瞬时限流分支刻意不接——几秒即恢复的限流不值得挂 6 小时横幅。
        recordDegraded(supplierFromEndpoint(endpoint), {
          kind: 'quota-exhausted',
          detail: `model=${body?.model || '(unknown)'} key=…${String(auth).slice(-6)} ${String(err?.response?.data?.error?.message || err?.message || '').slice(0, 160)}`
        })
        throw err
      }
      if (status === 429 && rateLimitPenalty) notifyAiRateLimited()
      if (retry429 && status === 429 && attempt < retry429Delays.length) {
        // Retry-After 优先：服务端说等几秒就等几秒。
        // 注意：只有当服务端给的等待 ≤ 当前时间表的最大档时才会被采用 —— 否则以本通道
        // 自己的时间表为准（Google 不给 Retry-After，只在 body 里写 "Please retry in 46.6s"）。
        const header = err.response?.headers?.['retry-after']
        const raMs = parseRetryAfterMs(header)
        const maxScheduled = Math.max(...retry429Delays)
        const delay = (raMs != null && raMs <= maxScheduled)
          ? Math.max(500, raMs)
          : retry429Delays[attempt]
        console.warn(`[AI] 429 transient rate limit, retrying in ${Math.round(delay / 1000)}s (${attempt + 1}/${retry429Delays.length})${header ? ' [Retry-After]' : ''}`)
        await sleep(delay)
        continue
      }
      // 503 Service Unavailable：AI 服务临时过载，等待后重试
      if (retry503 && status === 503 && attempt < RETRY_DELAYS_503.length) {
        const delay = RETRY_DELAYS_503[attempt]
        console.warn(`[AI] 503 service unavailable, retrying in ${delay / 1000}s (${attempt + 1}/${RETRY_DELAYS_503.length})`)
        await sleep(delay)
        continue
      }
      throw err
    }
  }
}

// 主模型瞬时限流冷却：只在短时间窗口内跳过主模型，绝不整天禁用。
// （历史实现按自然日锁定，一次 429 就让当天所有请求全部落到坏掉的备份上，
//   导致「全部 N 页 OCR 识别失败」，务必保持为短窗口。配额耗尽由
//   _modelExhaustedUntil 按模型单独 TTL 处理，不走这里。）
const MAIN_RATE_LIMIT_COOLDOWN_MS = 60 * 1000
let _mainRateLimitedUntil = 0

function markMainRateLimited() {
  _mainRateLimitedUntil = Date.now() + MAIN_RATE_LIMIT_COOLDOWN_MS
  console.warn(`[AI] 主模型限流，冷却 ${MAIN_RATE_LIMIT_COOLDOWN_MS / 1000}s 后自动恢复`)
}

export function isMainRateLimitedToday() {
  return Date.now() < _mainRateLimitedUntil
}

// 2026-09-15 重大变更：魔搭把 Qwen3-VL 全系下架（235B/8B/8B-Thinking 全部 400
// "has no provider supported"，且两把账号的 /v1/models 清单均已无任何 Qwen3-VL，
// 被 Qwen3.5/Qwen3.8 新系列替代）。旧列表绝不能放回——每次请求都会空轮 3 个死模型。
// 新清单排序依据（2026-09-15 双图×2轮基准，deliverables/bench_vision_3way_20260915_newms.json，
// 生产 OCR 提示词，与 9-13 旧 235B/sensenova 数据同口径对比）：
//   Qwen/Qwen3.5-122B-A10B                      主力：IMG_A 40s（三家最快）、严格 JSON 4/4 轮、
//                                               题数 15/15、坐标 27/30 合法、0 污染、要素命中 7/9（=旧235B）
//   Qwen/Qwen3.8-27B                            第一备份：质量同样好（坐标 30/30 全合法、要素 7/9），
//                                               但 IMG_A 94~131s 最慢
//   Shanghai_AI_Laboratory/Intern-S2-Preview    第二备份：单样本可用，answer 会抄学生答案（P3 闸兜底）
//   ⚠️ Qwen/Qwen3.8-Flash-Next 明确排除：IMG_A 关键要素只命中 4/9，缺根号嵌套/−√6/指数题——
//      有漏抽/识别偏差疑点，且 105~155s 最慢。
// AI_MODEL 环境变量作为队首（Render env 建议同步设为 Qwen/Qwen3.5-122B-A10B）。
export const VL_MODELS = [...new Set([
  process.env.AI_MODEL,
  process.env.VL_MODEL,
  'Qwen/Qwen3.5-122B-A10B',
  'Qwen/Qwen3.8-27B',
  'Shanghai_AI_Laboratory/Intern-S2-Preview',
].filter(Boolean))]

// 2026-08 实测：魔搭当前没有可用的纯文本在线模型：
// - Qwen/Qwen3-8B-Instruct 已下架（Invalid model id）
// - Qwen/Qwen2.5-7B-Instruct / 14B-Instruct 报 "has no provider supported"
// - Qwen/Qwen3-VL-8B-Instruct 在线接口要求请求必须含图片，纯文本会报 invalid image format
// 因此文本回填直接走 Gemini / 备份供应商，不再尝试魔搭主站文本模型。
export const TEXT_MODELS = [
]

let _textIdx = 0
let _vlIdx = 0

export function getCurrentTextModel() {
  return TEXT_MODELS[_textIdx] || TEXT_MODELS[0]
}

export function getCurrentVLModel() {
  return VL_MODELS[_vlIdx] || VL_MODELS[0]
}

export function rotateTextModel() {
  if (_textIdx >= TEXT_MODELS.length - 1) return null
  _textIdx += 1
  return TEXT_MODELS[_textIdx]
}

export function rotateVLModel() {
  if (_vlIdx >= VL_MODELS.length - 1) return null
  _vlIdx += 1
  return VL_MODELS[_vlIdx]
}

export function resetModelIndex() {
  _textIdx = 0
  _vlIdx = 0
}

export const getAIHeaders = () => ({
  'Content-Type': 'application/json',
  Authorization: `Bearer ${AI_CONFIG.API_KEY}`,
})

export const BACKUP_VENDOR_DEFS = [
  {
    // SenseNova（商汤科技日日新，OpenAI 兼容）：第一备用供应商（2026-08 起排第二，仅次于魔搭）。
    // 2026-08 用户 Key 实测（token.sensenova.cn 端点有效）：
    //   - sensenova-6.8-flash-lite / sensenova-6.7-flash-lite：多模态（text+image → text），0 计费，均匀可作视觉 OCR
    //   - deepseek-v4-flash / glm-5.2：纯文本，0 计费（文本兜底）
    //   - sensenova-u1-fast / sensenova-u1.5-lite：text→image（文生图），勿用于 OCR
    //   - 该端点与 ZenMux/BigModel/Agnes 独立配额，天然适合作为魔搭耗尽后的首选兜底
    // 必须传 reasoning_effort:'none' 禁用思考模式，否则思考过程太长（3754+ tokens）
    // 导致 max_tokens 耗尽在 reasoning 阶段，永远拿不到 content。
    //
    // 2026-09-22 全供应商矩阵评测定稿（_视觉模型最强阵容-全供应商矩阵评测-20260922.md）：
    //   魔搭双 Key 欠费（insufficient balance，非限流）→ 主链路实际由备份层接管。
    //   vlModels 按实测换序（真实答案页/批改页横评，SenseNova 双 Key 同性能）：
    //   ① deepseek-flash   批改场景赢家：18.5s、JSON 3/3、唯一选项填满、5 场景参数全稳
    //   ② sensenova-6.8-flash-lite 免费次选：答案页丢尾题（26/27），只作批改兜底不作答案页主力
    //   ③ kimi-k3          答案页兜底：输出最干净（0/6 夹带）、能读单元标题，但慢（22-74s）
    //                      ⚠️ 只接受 temperature:1（传 0/0.3 → 400 field Temperature invalid），
    //                        不接受 reasoning_effort（传了不报错不生效）→ 特判见 requestOpenAIProvider
    //   - 'sensenova-6.7-flash-lite' 已删：404 model route not found（2026-09-04 实测，死模型）
    //   - 强推理场景（标准答案/解析生成）不要用 6.8-flash-lite：
    //     12 道复杂数学题基准里它只 7/12，DeepSeek V4 Pro 12/12。
    //     那条链路走下面的 ANSWER_ENGINE，不占用这里的 textModel。
    name: 'SenseNova',
    envKey: 'SENSENOVA_API_KEY',
    endpoint: 'https://token.sensenova.cn/v1/chat/completions',
    textModel: 'sensenova-6.8-flash-lite',
    vlModels: ['deepseek-flash', 'sensenova-6.8-flash-lite', 'kimi-k3'],
    // ⚠️ 2026-09-22 补：魔搭失守后备份层成了视觉主力，不配上限会被 backupModelMaxTokens
    //    压到 4096 —— 整页 OCR 的 JSON 在末尾截断（与 BigModel maxTokens:1024 事故同源，见该函数注释）。
    maxTokens: 8192,
    referer: null,
    extraBody: { reasoning_effort: 'none' },
  },
  {
    // 辉辉云「另一组」key 的 gemini 池（2026-09-19 用户提供，**收费，按 token 计费**）：
    // ⚠️ 2026-09-19 用户换分组后模型池变化：3.7-flash / 3.6-flash / 3.1-pro(-preview) 可用，
    //    **gemini-3.8-flash 返回 404 Resource not found**（分组不含该模型，不是限流）。
    //    探测：server/_diag_gemini_pool_probe.mjs（秒级只读）。
    //
    // ⚠️ 2026-11-02 旧分组被服务商删除（所有模型 403 GROUP_DELETED），用户重选新分组后实测：
    //    仅 gemini-3.8-flash / gemini-3.1-pro-preview 可用；3.7-flash / 3.6-flash / 3.1-pro 全部
    //    404「not supported by any configured account in this group」。探测：server/_diag_gemini_pool_probe.mjs。
    //    负责人拍板主模型随组切 3.8-flash：贵 13×（~$0.02/次）但绝对额小，且现有 DSL 闸门闭环
    //    （correctDslByVision ≤5 轮）可兜 09-19 时代的占位符脏标注；含 3.7 的分组若日后重现，
    //    改回本行 + grep gemini-3.7-flash 同步三条显式链即可。
    // [2026-11-02 组⑥] 当日又经 5 次换组（纯文本/GPT/Claude 组均不合格），最终落全 gemini 池：
    //    2.5-flash/pro、3-flash、3.1-flash、3.1-pro-preview(-low)、3.5-flash、3.8-flash（仍无 3.7）。
    //    配置零改动即恢复（vlModels 本就指向 3.8）；3.5 收编见下方 vlModels 处 A/B 注记。
    //
    // 选型实测（同题 13 张 A/B，server/_diag_37_vs_38_ab.mjs，报告 _几何重绘-换组归因结论-20260919.md）：
    //   - 能力：3.7-flash 12/13（92.3%；唯一失败是 403 `All available accounts exhausted`
    //     账号池打满，非模型能力）、平均 2.08 轮、标注冒名 0 条（辅助点全带 `_` 前缀）；
    //     3.8-flash 基线 13/13 但平均 ~2.5 轮，且历史批次 80 张里 **273/1003 条（27.2%）
    //     是内部占位符**（P1_left/L1_top/X_min/p_0）⇒ 标注比 3.7 脏，只是当时没有闸门。
    //   - 费用（用户账单）：3.7 = $0.00152/次、$0.270/M token；
    //     3.8 = $0.01970/次、$4.744/M token（即用户口径的「0.02/次」）
    //     ⇒ **3.8 贵 13×（按次）/ 17.6×（按 token），单张题成本 15.6×**。
    //     **结论：留在 3.7-flash，不要切回 3.8 分组。**
    //   - ⚠️ 换组后必须同步改下一行：旧组写 gemini-3.8-flash，新组写 gemini-3.7-flash，
    //     写错整条链 404（**配置与分组必须成对改**）。
    // 视觉 DSL 生成 92%+、2-20s/次、执行错误码 0——几何重绘 DSL 通道主力，
    // 也是 OCR/视觉识别的高质量后备。
    // ⚠️ 收费池：默认排在 SenseNova 之后（免费通道耗尽才触发）；魔搭恢复后仍是免费主力。
    //    不想自动消耗时删掉本段或清空 HUIHUIYUN_GEMINI_API_KEY 即可。
    name: 'HuihuiyunGemini',
    envKey: 'HUIHUIYUN_GEMINI_API_KEY',
    endpoint: 'https://api.huihuiyun.top/v1/chat/completions',
    // ⛔ 2026-09-24：移除 gemini-3.1-pro（用户反馈又贵又不好用）。2026-11-02 主模型改 3.8-flash
    //   （3.7 所在分组已被服务商删除，见上）；若也想关停整个付费池，清空 .env 的
    //   HUIHUIYUN_GEMINI_API_KEY 即可（resolveBackupVendors 会跳过）。
    // [2026-11-02 组⑥ A/B] 同 6 题实测：3.8 6/6（5严格+1弱OK、无幻影、有箭头）vs 3.5 首轮 6/6
    //   重跑 5/6（数轴 dsl_unchanged 硬失败、Rt△ 幻影线段 B-D）——主力留 3.8。
    //   3.5 唯一明确胜点：网格题把网格画出来了（3.8 漏画）；故收编为组内第二顺位：
    //   仅通用兜底链（STRONG_VL_FALLBACK_VENDORS 按 vlModels 全量取）在 3.8 失败/额度打满时轮到，
    //   四条显式 vendorChain 仍点名 3.8 不受影响。速度 3.5 略快（2m35 vs 3m10 / 6 题）。
    vlModels: ['gemini-3.8-flash', 'gemini-3.5-flash'],
    maxTokens: 16384,
    referer: null,
    extraBody: null,
  },
  {
    // 阿里云百炼「Token Plan」（token-plan.cn-beijing.maas.aliyuncs.com）：OpenAI 兼容。    // 2026-09-16 接入：SenseNova 是「账号级 RPM」，白天被线上批改占满，本机/备用拿不到 pro；
    // 百炼 Token Plan 的 deepseek-v4-pro 是独立额度（sk-sp- Key 必须配套 token-plan 域名，
    // 打通用 dashscope 地址会 401 —— 见 skill「敏学练习册解析中断排查」）。
    // 实测：卷面第5题 5.4s 返回「3」（正确），277 tokens。
    // ⚠️ 该池是用户付费额度，只作答案引擎的**显式主供应商**（ANSWER_ENGINE_VENDOR=Bailian），
    //    不要默认加进 FALLBACK_VENDORS 自动消耗。
    name: 'Bailian',
    envKey: 'BAILIAN_API_KEY',
    endpoint: process.env.BAILIAN_BASE_URL
      ? `${process.env.BAILIAN_BASE_URL.replace(/\/+$/, '')}/chat/completions`
      : 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1/chat/completions',
    textModel: 'deepseek-v4-pro',
    vlModels: [],
    referer: null,
    extraBody: null,
  },
  {
    // 辉辉云聚合网关（api.huihuiyun.top）：OpenAI 兼容中转。
    // 2026-09-13 首次接入，原因：官方 SenseNova Key 已 429 打满（tpm/rpm exhausted），
    //   魔搭限流后第一备用供应商实际是断的，此通道用于补位。
    //
    // 2026-09-18 换新 Key 后重测（15 个模型全量基准，脚本 server/_diag_hhy_bench.mjs，
    //   完整报告 _辉辉云后备模型选型-20260918.md）：
    //   - ⚠️ 原配置的 sensenova-6.8-flash-lite 已不在账号模型列表中，且实测 **0/20 可调用**
    //     （偶发约 10% 能通 —— 比彻底失效更危险，生产里表现为随机丢页）→ 已换掉。
    //     它同时也是答案引擎兜底的 textModel，一并换掉。
    //   - 账号 15 个模型中**只有 qwen3.8-max 可作视觉后备**：唯一坐标尺度正确（0-1000 归一化；
    //     deepseek-v4-flash-vision-exp / kimi-k3 / glm-5.3-flash 都给 y>1000 非法值），
    //     完整 OCR prompt 下 3/3 页出 JSON，50–80s/页。
    //   - 其余实测均不可用：qwen3.8-flash 空响应、glm-5.3 400、glm-5.2 502、
    //     MiniMax-M3 / qwen3.7-max 报错、minimax-m3 声称看不到图、deepseek-v4-pro 502 + 489s/页。
    //   - ⚠️ 三个接入硬前提，缺一即 100% 失败（qwen3.8-max @4096 实测 0/3 页全空）：
    //     ① extraBody 必须带 reasoning_effort:'none'（否则思考链吃满 max_tokens → content 空）
    //     ② 必须配 maxTokens ≥ 8192 —— 备份路径是 Math.min(maxTokens, vendor.maxTokens || 4096)，
    //        不配就被压到 4096（当年 sensenova 同一个坑）
    //     ③ 备份超时必须 ≥ 120s —— 单页 50–80s，默认 60s 会被掐死（见 BACKUP_VISION_TIMEOUT_MS）
    //   - 能力边界：**只能当「文字 OCR 兜底」，不能当「配图定位兜底」**。配图框 IoU≥0.5 仅 38%
    //     （未降级期魔搭是 100% 有框）；且实测「喂单题区块裁片」与「喂整页」命中率持平
    //     （3/6 vs 3/6），「改用区块裁片补图」这条路已被否证。配图必须靠主 OCR 锁模型解决。
    //   - grok 系列视觉不可用（student_answer 0/15 全空、内容误读），只能用于判题终裁，不进 OCR 链路。
    //   - 模型 id 必须用 /v1/models 返回的完整 id（短名会 404）。
    //   - 域名解析到境外 IP（154.9.255.39），国内直连 http=000 不通；
    //     Render (Oregon) 出站应可直接访问（与 ZenMux 同型），但**尚未在生产实测**。
    // ⚠️ extraBody / maxTokens 是供应商级、不按模型区分。本供应商当前只放 qwen3.8-max
    //    （它恰好同时满足 reasoning_effort:'none' + 大 maxTokens），故暂无冲突；
    //    若将来要在本供应商混配多个模型（如把 grok 加进来，它不接受 reasoning_effort），
    //    必须先改成按模型下发这两个字段。
    //
    // 2026-09-20 换新 Key（sk-30d6...，旧 key sk-ba3... 已 API_KEY_DISABLED）：
    //   /v1/models 实测新分组只有 7 个模型：auto / deepseek-v4-flash / glm-5.2 /
    //   grok-4.5 / grok-4.6 / sensenova-6.8-flash-lite —— **全是文本模型，无 qwen3.8-max**。
    //   ⇒ vlModels 清空（不再承担视觉兜底；文字 OCR 兜底仍由 SenseNova / HuihuiyunGemini 承担），
    //     textModel 保持 deepseek-v4-flash（答案引擎兜底链路实测可用）。
    name: 'Huihuiyun',
    envKey: 'HUIHUIYUN_API_KEY',
    endpoint: process.env.HUIHUIYUN_BASE_URL
      ? `${process.env.HUIHUIYUN_BASE_URL.replace(/\/+$/, '')}/chat/completions`
      : 'https://api.huihuiyun.top/v1/chat/completions',
    textModel: 'deepseek-v4-flash',
    vlModels: [],
    maxTokens: 32768,
    referer: null,
    // 2026-09-21 由 { reasoning_effort: 'none' } 改为 null —— 这是一次**孤儿配置事故**：
    //   · 该字段原本是为视觉模型 qwen3.8-max 加的（它不关思考会「思考链吃满 max_tokens → content 空」，
    //     见上方 2026-09-20 那段的第 ① 条）；
    //   · 2026-09-20 换 Key 后，本账号的模型分组里**已经没有 qwen3.8-max**（只剩文本模型），
    //     但这个供应商级的 extraBody 忘了同步删除；
    //   · 于是 deepseek-v4-flash 这个**推理模型**被强制关掉了思考模式。
    // 实测代价（server/_probe_huihuiyun_authenticity_0921.mjs）：
    //   · 事故题（x²+y² 的平方根）：关思考 ±5 ✗ / ±10 ✓（摇摆），开思考 ±10 ✓ / ±10 ✓；
    //   · 延迟反而更差：关思考 95.3s vs 开思考 10.6s（慢 9 倍）；
    //   · tokenizer 指纹：开思考时 prompt_tokens=889，与 Bailian 同模型完全一致
    //     （关思考时被网关改写为 810）→ 模型没问题，是配置把它废了。
    // ⚠️ 若将来本供应商重新加回 qwen3.8-max 视觉，必须改成**按模型下发** extraBody，
    //    不能再回到供应商级一刀切（上方注释已预警过这个坑）。
    extraBody: null,
  },
  {
    // ZenMux (https://zenmux.ai)：多模型聚合网关，OpenAI 兼容。
    // 2026-08-13 用户 Key 实测结论（sk-ai-v1- 前缀，账户余额 = 0）：
    //   - 付费视觉模型（xiaomi/mimo-v2.5、qwen/qwen3-vl-plus、google/gemini-2.5-flash）
    //     全部 402 reject_no_credit：账户余额必须 > 0 才可用（反滥用保护，非扣费）。
    //   - 免费视觉 z-ai/glm-4.6v-flash-free：零余额可用、能真正看图（有 429 限流）。
    //   - 免费视觉 sapiens-ai/agnes-2.0-flash：零余额可用、能看图但识别质量差一截。
    //   - 免费文本 z-ai/glm-4.7-flash-free：可用；deepseek/deepseek-v4-flash-free 也要求余额>0。
    // vlModels 顺序：免费 GLM 视觉放最前（零余额即可测）→ 充值后 MIMO/Qwen/Gemini 自动生效。
    // 注意：zenmux.ai 在中国大陆被 GFW 墙（DNS 污染），必须从 Render (Oregon) 出站；
    //      本地开发机若走系统代理可测（curl 需显式 -x 代理）。
    name: 'ZenMux',
    envKey: 'ZENMUX_API_KEY',
    endpoint: 'https://zenmux.ai/api/v1/chat/completions',
    modelsEndpoint: 'https://zenmux.ai/api/v1/models',
    textModel: 'z-ai/glm-4.7-flash-free',
    vlModels: [
      'z-ai/glm-4.6v-flash-free',   // 免费：零余额可用、能看图（限流较凶）
      'xiaomi/mimo-v2.5',           // 需余额>0：用户想试的 MIMO 视觉
      'xiaomi/mimo-v2.5-pro',
      'qwen/qwen3-vl-plus',
      'google/gemini-2.5-flash',
      'sapiens-ai/agnes-2.0-flash', // 免费：能看图，识别质量一般，作最后兜底
    ],
    keyPrefix: 'sk-ai-v1-',
    referer: null,
  },
  {
    // 智谱 BigModel (https://open.bigmodel.cn)：OpenAI 兼容，国内直连（无 GFW 问题）。
    // 2026-08-13 用户 Key 实测结论（账户余额 = 0）：
    //   - 免费文本 glm-4-flash / glm-4.5-flash：可用 ✅（文本兜底首选）
    //   - 2026-09-22：视觉模型 glm-4v-flash / glm-5v-turbo 已移除 —— 本供应商改为纯文本回填备份
    //     （textModel=glm-4-flash）。视觉 OCR / 框量框任务不再走 BigModel。
    //   - 付费文本 glm-4.5/4.6/4.7/5/5.1/5.2：需余额（1113）。
    name: 'BigModel',
    envKey: 'BIGMODEL_API_KEY',
    endpoint: 'https://open.bigmodel.cn/api/paas/v4/chat/completions',
    modelsEndpoint: 'https://open.bigmodel.cn/api/paas/v4/models',
    textModel: 'glm-4-flash',
    vlModels: [], // 2026-09-22 起移除视觉模型，BigModel 仅作文本回填备份
    maxTokens: 1024,
    vlModelMaxTokens: {},
    keyPrefix: null, // 智谱 Key 形如 <id>.<secret>，无统一前缀，有 Key 即启用
    referer: null,
  },
]

function resolveBackupVendors() {
  return BACKUP_VENDOR_DEFS.filter(vendor => {
    const key = process.env[vendor.envKey] || ''
    if (!key) return false
    return vendor.keyPrefix ? key.startsWith(vendor.keyPrefix) : true
  })
}

// ── 免费视觉通道白名单（2026-09-20 写入侧补测专用）────────────────────────────
// 用途：`callVisionCompletion({ freeOnly: true })` 时，备份供应商只尝试这里的通道，
// 绝不触碰付费 key（HuihuiyunGemini 按 token 计费、Bailian 付费、Huihuiyun 聚合网关付费等）。
// 依据（config 注释与实测）：
//   · SenseNova sensenova-6.8-flash-lite —— 0 计费，可作视觉 OCR（弱，但量框够用）
//   · ZenMux   z-ai/glm-4.6v-flash-free —— 零余额可用，能看图（429 限流较凶）
//   · ZenMux   sapiens-ai/agnes-2.0-flash —— 零余额可用，识别质量差一截（白名单兜底）
// 魔搭矩阵（VL_MODELS）本身是免费额度体系，不受 freeOnly 限制。
// 2026-09-22：BigModel 视觉模型已移除，本白名单不再含 BigModel。
export const FREE_VL_CHANNELS = [
  { name: 'SenseNova', models: ['sensenova-6.8-flash-lite'] },
  { name: 'ZenMux', models: ['z-ai/glm-4.6v-flash-free', 'sapiens-ai/agnes-2.0-flash'] },
]
export const isFreeVisionChannel = (vendorName, vlModel) =>
  FREE_VL_CHANNELS.some(c => c.name === vendorName && c.models.includes(vlModel))

// ── 强模型兜底白名单（2026-09-21 答案册解析故障沉淀）───────────────────────────
// 背景：答案页 OCR 走 noBackup=true（魔搭耗尽宁可失败，不用免费弱模型污染答案库），
//   但 2026-09-21 魔搭余额耗尽（429 insufficient balance）时答案册整本解析失败。
// 用户提供付费 huihuiyun gemini 池（HuihuiyunGemini，按 token 计费）作为「强模型」兜底：
//   noBackup + strongBackupOnly=true 时，魔搭耗尽只允许降级到这里的供应商
//   （付费高质量模型，双栏/长版式不会像免费弱模型那样错乱），仍排除免费弱模型。
// 注意：本白名单按供应商名匹配，供应商内的模型从 vendor.vlModels 全量取。
export const STRONG_VL_FALLBACK_VENDORS = ['HuihuiyunGemini']
export const isStrongVisionVendor = (vendorName) =>
  STRONG_VL_FALLBACK_VENDORS.includes(vendorName)

// ── 质量敏感场景的显式供应商链（2026-09-22 矩阵评测定稿）────────────────────────
// 魔搭双 Key 欠费禁用（MS_VISION_DISABLED=1）后，原「noBackup 锁魔搭」的质量约束空转，
// 生产视觉请求改为 vendorChain 显式点名「谁主谁兜」。依据：
// _视觉模型最强阵容-全供应商矩阵评测-20260922.md §7/§9（真实答案页/批改页横评）。
// 传给 callVisionCompletion({ vendorChain }) 即生效：按序只试链内通道，链首成功不告警、
// 链中成功记降级告警（usedBackup=true → parse_warning），全链失败宁可失败不静默换弱模型。
//
// 答案页/答案册 OCR（官方答案转录，写 answer 库，错位污染风险最高）：
//   ① Bailian qwen3.8-flash —— 主：9.5s、完整性与 kimi 同级、Token Plan Lite 套餐内≈0 边际成本
//      （实测接管 ≈ 6% 周额度；极端全引擎切换 ≈ 37%，均安全）
//   ② SenseNova kimi-k3 —— 兜底：免费、输出最干净（0/6 夹带）、能读单元标题；慢（22-74s）是固有特性
//   ❌ 有意排除：gemini-3.1-flash-lite（p28 丢项 2/2 一票否决）、sensenova-6.8-flash-lite（答案页丢尾题 26/27）
export const ANSWER_PAGE_VENDOR_CHAIN = [
  { vendor: 'Bailian', model: 'qwen3.8-flash' },
  { vendor: 'SenseNova', model: 'kimi-k3' },
]

// 带配图题「视觉求解标准答案」显式链（2026-09-24 重解析/批改接入读图）：
//   与 ANSWER_PAGE_VENDOR_CHAIN 同族（两通道均多模态、实测合格的强模型），但语义不同：
//   这里是「看图算答案并写库」，质量要求等同参考答案，绝不降级到链外弱模型。
//   ① Bailian qwen3.8-flash —— 主：付费套餐内≈0 边际成本、读图 + 求解实测稳
//   ② SenseNova kimi-k3 —— 兜：免费、JSON 健康、对不可判题诚实回「待人工补充」
//   调用方（generateAnswerForQuestion）传 visionVendorChain 覆盖为单级时，备用不外溢。
export const ANSWER_SOLVE_VISION_VENDOR_CHAIN = [
  { vendor: 'Bailian', model: 'qwen3.8-flash' },
  { vendor: 'SenseNova', model: 'kimi-k3' },
  // ③ gemini-3.8-flash（2026-12-15）：Bailian 额度耗尽期间带图题只剩 kimi 一级，
  // 它失败整题无答案；强视觉白名单兜底，只在前两级都失败时才用。
  { vendor: 'HuihuiyunGemini', model: 'gemini-3.8-flash' },
]

// 图表资产转录链（2026-10-27 血压题 −20 误读成 −25 事故沉淀）：
//   chart_image 裁剪图做「逐字转录」存 question_assets.chart_ocr_text，供答案侧
//   figureNumberGuard 交叉核对"解析引用的数字是否真的在图里"。
//   ⚠️ 顺序与 ANSWER_SOLVE_VISION_VENDOR_CHAIN **刻意相反**：解题方是 qwen3.8-flash，
//   转录方换 kimi-k3 主 —— 两个不同模型对同一处数字犯同样误读的概率远低于同模型自核
//   （同模型转录等于让犯错的人自己批卷，护栏形同虚设）。
//   ① SenseNova kimi-k3 —— 主：免费、输出最干净（答案页实测 0/6 夹带）；整页慢是固有特性，
//      但单张表格裁剪图 token 极少，实测秒级
//   ② Bailian qwen3.8-flash —— 兜：转录任务比解题简单得多，同模型在此场景的可靠性可接受
export const CHART_OCR_VENDOR_CHAIN = [
  { vendor: 'SenseNova', model: 'kimi-k3' },
  { vendor: 'Bailian', model: 'qwen3.8-flash' },
]

// 练习册学生答案页 OCR（批改场景 JSON + 选项 + 配图字段）：
//   ① SenseNova deepseek-flash —— 主：免费、18.5s、JSON 3/3、唯一选项填满、5 场景参数全稳
//   ② Bailian qwen3.8-flash —— 兜底：批改场景唯一无灾难缺陷的次选（57.3s 慢但 JSON 稳）
//   ❌ 有意排除：kimi-k3（批改场景返回空 questions 数组=整页丢失，不合格）、6.8-lite（丢选项 0/3、0/4）
export const WORKBOOK_OCR_VENDOR_CHAIN = [
  { vendor: 'SenseNova', model: 'deepseek-flash' },
  // ⭐ extraBody.enable_thinking:false（2026-10-30「框选识别卡死」根因②）：
  //   qwen3.8-flash 默认思考模式，对单题/整页转录的长指令生成超长 reasoning，
  //   max_tokens 全烧在思考上不出 content → 每次跑满 180s 超时（日志全是 timeout of 180000ms exceeded）。
  //   同图对照实测：默认 120s+ 跑不完；enable_thinking:false 3.2s 出正确 JSON。
  { vendor: 'Bailian', model: 'qwen3.8-flash', extraBody: { enable_thinking: false } },
]

// 通用学生作业拍照批改 OCR（worker.js recognizeQuestionsHybrid / recognizeQuestions，原 legacy 兜底，从未显式定序）：
//   ① SenseNova deepseek-flash —— 主：免费、18.5s、JSON 3/3、唯一选项填满（链③同款，通用批改=同族任务）
//   ② Bailian qwen3.8-flash —— 兜：批改场景 JSON 稳、无灾难缺陷（链③兜；Bailian vlModels 空，靠 vendorChain 显式点名绕过）
//   ③ HuihuiyunGemini gemini-3.8-flash —— 最后兜：付费、强视觉白名单，按 token 计费（2026-11-02 随分组从 3.7 切 3.8）
//   ❌ 有意排除：kimi-k3（批改/通用场景返回空 questions=整页丢失，链③据此排除；用户 2026-09-24 拍定剔除）、
//      6.8-lite（丢选项 0/3、丢尾题 26/27）、ZenMux（GFW 墙，仅 Render 能出站）
export const GENERAL_OCR_VENDOR_CHAIN = [
  { vendor: 'SenseNova', model: 'deepseek-flash' },
  // ⭐ 同 WORKBOOK_OCR_VENDOR_CHAIN：qwen3.8-flash 必须关思考，否则每次跑满超时（2026-10-30 实测）
  { vendor: 'Bailian', model: 'qwen3.8-flash', extraBody: { enable_thinking: false } },
  { vendor: 'HuihuiyunGemini', model: 'gemini-3.8-flash' },
]

// ── 一模卷「零错字」双模型闸（2026-11-06 负责人拍板：一模卷不允许错，一次都不可以）──
// 事故：嘉定 23(2) 把 AC·DF 读成 AC²-DE²；24(2)② 把 △PDE 读成 △PBE；
//   全库双模型复核又在三套一模卷里查出 80+ 处字母/数字误读（单模型转录的固有缺陷）。
// 三条独立通道，绝不静默相信任何一次转录：
//   ① 主转录：GENERAL_OCR_VENDOR_CHAIN（不变，保证原有分段/题号口径）
//   ② 逐字校对：Bailian qwen3.8-flash（不同供应商，看图挑出会改变题意的字符差异）
//   ③ 独立抄录：HuihuiyunGemini gemini-3.8-flash（付费最强视觉，**不看候选答案**，
//      只读卷面把该处字符抄一遍；与 ② 给出的印刷文本一致才允许自动修正）
// ② 与 ③ 不一致 / 看不清 ⇒ 只标记「待人工核对」，⛔ 绝不猜、绝不静默采用其一。
// 依据：2026-11-06 对三套一模卷 19 页的实测，两个模型同时报同一处 printed_text 的
//   抽样 15 处逐张对照 4x 原卷全部属实；单模型报的则混有幻觉（故必须二次独立抄录）。
export const PAPER_BANK_OCR_VERIFY_CHAIN = [
  { vendor: 'Bailian', model: 'qwen3.8-flash', extraBody: { enable_thinking: false } },
]
export const PAPER_BANK_OCR_ARBITER_CHAIN = [
  { vendor: 'HuihuiyunGemini', model: 'gemini-3.8-flash' },
  // 2026-11-09 松江一模事故：终裁只写死 gemini-3.8-flash 一家，当日该模型**整日 502**
  //   （同一分组里 3.1-pro-preview 也是 502，属于上游不可用，不是限流）。
  //   后果不是「复核失败」这么简单：第一步已经查出的 15 处可疑差异全部作废，
  //   整卷退化成「5 页未复核」，老师连哪一处可疑都看不到。
  //   终裁的职责是「不看候选、独立把卷面字符抄回来」，只要模型够强、且与校对通道
  //   不同源即可履行；把它做成单点，等于让卷子押在一家供应商当天是否健康上。
  //   故补两级兜底（仍然都是强视觉模型，绝不降到 6.8-lite / glm-4.6v 那种弱模型）：
  //   ② gemini-3.5-flash —— 同厂商次强，同一分组内实测可用（2026-11-09 2.3s 返回正确抄录）
  //   ③ Bailian qwen3.8-max —— 跨厂商最强兜底（同日实测 2.8s，逐字抄录与另两家一致）
  //   ⚠️ 链中后续步骤成功时 callVisionCompletion 会置 usedBackup=true，上层照常记
  //   parse_warning 提示「终裁降级」，不会静默。
  { vendor: 'HuihuiyunGemini', model: 'gemini-3.5-flash' },
  { vendor: 'Bailian', model: 'qwen3.8-max', extraBody: { enable_thinking: false } },
]

let _resolvedVendorsCache = null

function getResolvedVendors() {
  if (!_resolvedVendorsCache) _resolvedVendorsCache = resolveBackupVendors()
  return _resolvedVendorsCache
}

/**
 * 备份供应商的 maxTokens 上限 —— 支持**按模型下发**，不再一个供应商一刀切。
 *
 * 背景（2026-09-18 端到端实测）：BigModel 的 `maxTokens: 1024` 是给 `glm-4v-flash`
 * 的硬上限（超了报 1210），但同一个供应商下的 `glm-5v-turbo` 并没有这个限制。
 * 供应商级一刀切的结果是：魔搭耗尽 → 辉辉云 404 → 落到 BigModel 时被压到 1024，
 * 整页 OCR 返回 ~2800 字符就被截断，JSON 在末尾断掉 → 整页识别失败。
 * 这正是「参数不匹配导致后备 100% 失败」这一类坑，与 maxTokens 未配时的 4096 同源。
 *
 * 优先级：vlModelMaxTokens[模型] > vendor.maxTokens > 4096（沿用原有兜底语义）。
 */
function backupModelMaxTokens(vendor, vlModel, maxTokens) {
  const cap = (vendor?.vlModelMaxTokens || {})[vlModel] || vendor?.maxTokens || 4096
  return Math.min(maxTokens, cap)
}

export const BACKUP_CONFIG = {
  get VENDORS() {
    return getResolvedVendors()
  },
  get ENABLED() {
    return getResolvedVendors().length > 0
  },
  get PRIMARY() {
    return getResolvedVendors()[0] || null
  },
  get ENDPOINT() {
    return process.env.BACKUP_ENDPOINT || this.PRIMARY?.endpoint || ''
  },
  get API_KEY() {
    return process.env.BACKUP_API_KEY || ''
  },
  get MODEL() {
    return process.env.BACKUP_MODEL || this.PRIMARY?.textModel || ''
  },
  get VL_MODELS_LIST() {
    if (process.env.BACKUP_VL_MODEL) return [process.env.BACKUP_VL_MODEL]
    return getResolvedVendors().flatMap(vendor => vendor.vlModels)
  },
}

export const MODELSCOPE_BACKUP = {
  get ENDPOINT() {
    return AI_CONFIG.ENDPOINT
  },
  get API_KEY() {
    // ⚠️ 2026-09-21：第二把魔搭 Key 曾在 .env 里被写成 `MODELSCOPE_BACKUP_API_KEY_2`
    //    （注释还注明 "not loaded by code"）⇒ 配了却完全不生效，视觉链路 MS_KEYS
    //    `new Set([主Key, 本Key])` 去重后仍是 1 把，"有备用 Key"是幻觉。
    //    与 GEMINI_DIRECT.API_KEY 兼容 MODEL_GIMINI 别名同源：同一个坑不再踩第二次。
    return process.env.MODELSCOPE_BACKUP_API_KEY
      || process.env.MODELSCOPE_BACKUP_API_KEY_2
      || ''
  },
  get MODEL() {
    return process.env.MODELSCOPE_BACKUP_MODEL || AI_CONFIG.MODEL
  },
  get ENABLED() {
    return Boolean(this.API_KEY)
  },
}

export const GEMINI_DIRECT = {
  get API_KEY() {
    // ⚠️ 2026-09-19：Render 上这把 key 曾被命名为 MODEL_GIMINI，而代码只认下面两个名字
    //    → GEMINI_DIRECT.ENABLED === false → 本文件里整段 Gemini 兜底被**静默跳过**，
    //    不报任何错，表现为"配了 key 但完全没用上"。这里兼容该别名，避免再踩。
    return process.env.GEMINI_API_KEY
      || process.env.GOOGLE_API_KEY
      || process.env.MODEL_GIMINI
      || ''
  },
  get ENABLED() {
    // ⛔ 2026-09-19 决策：**整条原生 Gemini 通道默认关闭**，几何重绘继续由辉辉云承担。
    //    依据（实测）：Google 免费档配额是「按项目 × 按模型 × 按天」，
    //    gemini-3.8-flash 只有 **20 次/天**（quotaId=GenerateRequestsPerDayPerProjectPerModel-FreeTier）。
    //    DSL 闭环每张图约 2.5 次视觉调用 → 每天最多 ~8 张图；105 张存量回填需 ~13 天。
    //    稳态量 4–20 张/天，覆盖不了上限 → 不足以当几何专用通道。
    //    改为**显式开启**，避免配了 key 就被静默接管（也避免悄悄消耗 20/天的额度）。
    //    想启用：设 GEMINI_DIRECT_ENABLED=1（并确认已配 GEMINI_API_KEY / GOOGLE_API_KEY / MODEL_GIMINI）。
    if (!this.API_KEY) return false
    return /^(?:1|true|on|yes)$/i.test(String(process.env.GEMINI_DIRECT_ENABLED || ''))
  },
  // ⚠️ 2026-09-19 实测：原写死的 gemini-2.5-flash 对**新用户已下架**，调用返回 404
  //    「no longer available to new users. Please update your code to use models/gemini-3.6-flash」。
  //    即 key 配对了、模型名不对，Gemini 直连依然全废（且 404 被 try/catch 吞掉，日志里看不到）。
  //    现改为 env 可配，换模型不必再改代码；默认取 gemini-3.8-flash
  //    （与辉辉云基线同模型，几何 DSL 实测 19/20 = 95%）。
  get MODEL() {
    return process.env.GEMINI_DIRECT_MODEL || 'gemini-3.8-flash'
  },
  // base URL 可覆盖（与 HUIHUIYUN_BASE_URL / BAILIAN_BASE_URL 同一约定）：
  // 便于本地用 mock server 端到端验证请求体，而不必真的出网。
  get BASE_URL() {
    return (process.env.GEMINI_DIRECT_BASE_URL || 'https://generativelanguage.googleapis.com').replace(/\/+$/, '')
  },
  get ENDPOINT() {
    return `${this.BASE_URL}/v1beta/models/${this.MODEL}:generateContent`
  },
  // 免费档实测 flash 系列 5 RPM / lite 系列 15 RPM。取 4（留 20% 余量）压住 429。
  // 配额按 project+model 计，故本通道所有调用共用同一个限流器。
  get RPM() {
    const v = Number(process.env.GEMINI_DIRECT_RPM)
    return Number.isFinite(v) && v > 0 ? v : 4
  },
  // 思考预算：**默认不下发**（null）。
  // ⚠️ 2026-09-19 实测：`gemini-3.5-flash-lite` 收到 `thinkingConfig.thinkingBudget` 直接
  //    返回 **400 INVALID_ARGUMENT**（同一请求去掉该字段即 200 OK）。各模型对 thinkingConfig
  //    的支持面并不一致，无条件下发会把整条通道打挂 —— 所以改为**显式开启才下发**。
  // 需要时设 GEMINI_DIRECT_THINKING_BUDGET=0（关思考）/-1（动态）/正整数。
  get THINKING_BUDGET() {
    const raw = process.env.GEMINI_DIRECT_THINKING_BUDGET
    if (raw === undefined || raw === '') return null
    const v = Number(raw)
    return Number.isFinite(v) ? v : null
  },
  // 429 退避时间表。Google 免费档是**按分钟**的窗口限流，默认的 [3s,5s]（共 8s）必然撞墙
  // （实测：46.6s 的 retry 提示、短退避全部失败）。默认单次 65s（跨整窗 + 余量）。
  // 设 GEMINI_DIRECT_RETRY_WAIT_MS=0 可退回默认短退避。
  get RETRY_429_DELAYS() {
    const v = Number(process.env.GEMINI_DIRECT_RETRY_WAIT_MS)
    const ms = Number.isFinite(v) && v >= 0 ? v : 65000
    return ms > 0 ? [ms] : RETRY_DELAYS_429
  },
  // 视觉输出的 maxOutputTokens 下限。几何 DSL 产物可达数千字符，
  // 调用方常传 3072 → 一旦被思考或长输出吃满就是"空正文"失败。这里兜到 8192。
  get MIN_VISION_MAX_TOKENS() {
    const v = Number(process.env.GEMINI_DIRECT_MIN_MAX_TOKENS)
    return Number.isFinite(v) && v > 0 ? v : 8192
  },
}

// 通道级令牌桶（惰性创建，读取 env 的时机与其它 getter 一致）
let _geminiLimiter = null
let _geminiLimiterRpm = null
function geminiLimiter() {
  const rpm = GEMINI_DIRECT.RPM
  if (!_geminiLimiter || _geminiLimiterRpm !== rpm) {
    _geminiLimiter = createRateLimiter({ perMinute: rpm, burst: 1 })
    _geminiLimiterRpm = rpm
  }
  return _geminiLimiter
}

/** 从 data URL 解析真实 MIME 与 base64。别硬编码 image/jpeg —— 几何裁片是 PNG。 */
export function splitDataUrl(dataUrl) {
  const s = String(dataUrl || '')
  const m = /^data:([\w/+.-]+);base64,(.*)$/s.exec(s)
  if (m) return { mime: m[1], data: m[2] }
  return { mime: 'image/png', data: s.replace(/^data:[\w/+.-]+;base64,/, '') }
}

// ⚠️ 绝不要在 content 为空时回退到 message.reasoning / reasoning_content。
// 思考模型（如 Qwen/Qwen3-VL-8B-Thinking）在 max_tokens 耗尽于推理阶段时，
// content 为空而 reasoning 里是思维链原文（"用户现在需要识别作业……"）。
// 把它当正文返回会造成两个后果：
//   1. 下游 JSON.parse 必然失败；
//   2. 更糟的是把「AI 返回内容为空」（在非重试黑名单内，会被正确放弃）
//      伪装成「JSON 格式错误」（不在黑名单内，会被反复重试到 retry_count 耗尽）。
// content 为空就返回空，让上层 callVisionCompletion 换下一个 provider。
export function extractContent(message) {
  if (!message) return ''

  const content = message.content
  if (typeof content === 'string' && content.trim()) return content
  if (Array.isArray(content)) {
    const text = content.map(item => {
      if (typeof item === 'string') return item
      if (typeof item?.text === 'string') return item.text
      return ''
    }).join('').trim()
    if (text) return text
  }

  return ''
}

function buildOpenAIMessages(systemContent, userContent) {
  return [
    { role: 'system', content: systemContent },
    { role: 'user', content: userContent },
  ]
}

function buildVisionMessages(systemPrompt, userText, imageDataURL) {
  return [
    { role: 'system', content: systemPrompt },
    {
      role: 'user',
      content: [
        { type: 'image_url', image_url: { url: imageDataURL } },
        { type: 'text', text: userText },
      ],
    },
  ]
}

function buildVendorHeaders(vendor, key) {
  const headers = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${key}`,
  }
  if (vendor.referer) {
    headers['HTTP-Referer'] = vendor.referer
    headers['X-Title'] = 'Minxue'
  }
  return headers
}

async function requestOpenAIProvider({
  endpoint,
  apiKey,
  model,
  messages,
  temperature,
  maxTokens,
  timeout,
  retry429 = true,
  retry503 = true,
  vendor = null,
  extraBody = null,
  // 命中真·额度耗尽时，该 Key×模型冷却多久。默认由 postWith429Retry 用「自然日剩余」，
  // 匹配 ModelScope 的账号×模型×日 配额。SenseNova 5h 窗口 / 其它短周期请显式传。
  exhaustedTtlMs = null,
  // 429 是否惩罚全局并发闸 / 排队等待上限。同步链路（教师点按钮）与 vendorChain 步传专用值。
  rateLimitPenalty = true,
  queueTimeoutMs = null,
}) {
  const headers = vendor ? buildVendorHeaders(vendor, apiKey) : {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${apiKey}`,
  }

  const body = {
    model,
    messages,
    temperature,
    max_tokens: maxTokens,
  }
  // SenseNova 等模型需要额外参数（如 reasoning_effort: 'none' 禁用思考模式）
  if (extraBody && typeof extraBody === 'object') {
    Object.assign(body, extraBody)
  }
  // ⚠️ kimi-k3 模型特判（2026-09-22 实测，见 BACKUP_VENDOR_DEFS.SenseNova 注释）：
  //   只接受 temperature:1 —— 传 0/0.3 直接 400 field Temperature invalid；
  //   不接受 reasoning_effort —— 传了不报错但也不生效，剥掉保持请求干净。
  //   放在 extraBody 合并之后，保证供应商级 extraBody 里带的 reasoning_effort 被剥掉。
  if (model === 'kimi-k3') {
    body.temperature = 1
    delete body.reasoning_effort
  }

  const response = await postWith429Retry(
    vendor ? backupAxios : axiosNoProxy,
    endpoint,
    body,
    { headers, timeout, proxy: false },
    { retry429, retry503, exhaustedTtlMs, rateLimitPenalty, queueTimeoutMs },
  )

  return extractContent(response.data?.choices?.[0]?.message)
}

async function requestGeminiText({ systemContent, userContent, temperature, maxTokens }) {
  // 通道侧限速：配额按 project+model 计，与视觉调用共用同一份额度
  await geminiLimiter().acquire()
  const response = await postWith429Retry(
    backupAxios,
    `${GEMINI_DIRECT.ENDPOINT}?key=${encodeURIComponent(GEMINI_DIRECT.API_KEY)}`,
    {
      contents: [
          {
            role: 'user',
            parts: [{ text: `${systemContent}\n\n${userContent}` }],
          },
        ],
        generationConfig: {
          temperature,
          maxOutputTokens: maxTokens,
          ...(GEMINI_DIRECT.THINKING_BUDGET === null
            ? {}
            : { thinkingConfig: { thinkingBudget: GEMINI_DIRECT.THINKING_BUDGET } }),
        },
      },
      {
        headers: { 'Content-Type': 'application/json' },
        timeout: AI_CONFIG.TIMEOUT,
        proxy: false,
      },
      { retry429: true, retry429Delays: GEMINI_DIRECT.RETRY_429_DELAYS },
    )

  return response.data?.candidates?.[0]?.content?.parts
    ?.filter(part => part?.thought !== true)
    .map(part => part?.text || '').join('') || ''
}

async function requestGeminiVision({ systemPrompt, userText, imageDataURL, temperature, maxTokens }) {
  // 通道侧限速（见 GEMINI_DIRECT.RPM 注释）
  await geminiLimiter().acquire()
  // 真实 MIME 从 data URL 解析 —— 原代码硬编码 image/jpeg，而几何裁片是 PNG。
  // 标错 MIME 会让上游按 JPEG 解码 PNG 字节（可能 400 / 识别质量下降）。
  const { mime, data } = splitDataUrl(imageDataURL)
  // 输出预算兜底：调用方常传 3072，几何 DSL 产物可达数千字符，吃满即"空正文"失败
  const outputBudget = Math.max(Number(maxTokens) || 0, GEMINI_DIRECT.MIN_VISION_MAX_TOKENS)
  const response = await postWith429Retry(
    backupAxios,
    `${GEMINI_DIRECT.ENDPOINT}?key=${encodeURIComponent(GEMINI_DIRECT.API_KEY)}`,
    {
      contents: [
        {
          role: 'user',
          parts: [
            { text: `${systemPrompt}\n\n${userText}` },
            {
              inline_data: {
                mime_type: mime,
                data,
              },
            },
          ],
        },
      ],
      generationConfig: {
        temperature,
        maxOutputTokens: outputBudget,
        ...(GEMINI_DIRECT.THINKING_BUDGET === null
          ? {}
          : { thinkingConfig: { thinkingBudget: GEMINI_DIRECT.THINKING_BUDGET } }),
      },
    },
    {
      headers: { 'Content-Type': 'application/json' },
      timeout: AI_CONFIG.TIMEOUT,
      proxy: false,
    },
    { retry429: true, retry429Delays: GEMINI_DIRECT.RETRY_429_DELAYS },
  )

  // 必须剔除 thought 分片：思考内容是思维链原文，混进正文会让下游 JSON.parse 必然失败
  return response.data?.candidates?.[0]?.content?.parts
    ?.filter(part => part?.thought !== true)
    .map(part => part?.text || '').join('') || ''
}

export async function callTextCompletion(opts) {
  const { systemContent, userContent, temperature = 0.2, maxTokens = 500, model, preferredVendor } = opts
  const messages = buildOpenAIMessages(systemContent, userContent)

  // ── 指定「优先厂商」────────────────────────────────────────────────────────
  // 回填等场景用：本地实测常规降级链会先空耗 ~20s 等 Gemini 超时、再撞魔搭/SenseNova
  // 的 429 重试；指定可用厂商（如 BigModel，免费且 ~3s/条）后先直连它，成功即返回。
  // 指定厂商失败则静默回落常规链，不阻断。
  if (preferredVendor) {
    const pv = BACKUP_CONFIG.VENDORS.find(
      v => v.name.toLowerCase() === String(preferredVendor).trim().toLowerCase()
    )
    if (pv) {
      try {
        const content = await requestOpenAIProvider({
          endpoint: pv.endpoint,
          apiKey: process.env[pv.envKey] || '',
          model: model || pv.textModel,
          messages,
          temperature,
          maxTokens,
          timeout: AI_CONFIG.TIMEOUT,
          vendor: pv,
          extraBody: pv.extraBody || null,
        })
        if (content) return { content, usedBackup: true, vendor: pv.name }
      } catch {
        // 回落常规降级链
      }
    }
  }

  // GMI_FIRST=1 时把 GMI 顶到最前作为"主 KEY"。
  // 10 天免费期内避免触发魔搭限流；失效后改 0 即可回落，与视觉链共用同一开关。
  const gmiFirst = process.env.GMI_FIRST === '1'
  const gmiVendor = gmiFirst ? BACKUP_CONFIG.VENDORS.find(v => v.name === 'GMI' && process.env[v.envKey]) : null
  if (gmiVendor) {
    try {
      const content = await requestOpenAIProvider({
        endpoint: gmiVendor.endpoint,
        apiKey: process.env[gmiVendor.envKey] || '',
        model: model || gmiVendor.textModel,
        messages,
        temperature,
        maxTokens,
        timeout: 30000,
        retry429: false,
        vendor: gmiVendor,
        extraBody: gmiVendor.extraBody || null,
      })
      if (content) return { content, usedBackup: true }
    } catch {
      // GMI 失败回落到下方魔搭 / 其它供应商
    }
  }

  if (!isMainRateLimitedToday() && AI_CONFIG.API_KEY) {
    // 与视觉链一致：按 TEXT_MODELS 依次尝试，跳过当日配额已耗尽的模型
    const textModels = (model ? [model] : TEXT_MODELS).filter(m => !isModelExhaustedToday(m))
    for (const textModel of textModels) {
      try {
        const content = await requestOpenAIProvider({
          endpoint: AI_CONFIG.ENDPOINT,
          apiKey: AI_CONFIG.API_KEY,
          model: textModel,
          messages,
          temperature,
          maxTokens,
          timeout: 30000,
          retry429: false,
        })
        if (content) return { content, usedBackup: false }
      } catch (err) {
        const status = err.response?.status
        if (status === 429 && !isQuotaExhaustedError(err)) markMainRateLimited()
        // 配额耗尽/该模型不可用：继续尝试下一个模型
        if (status) continue
        throw err
      }
    }
  }

  if (MODELSCOPE_BACKUP.ENABLED) {
    try {
      const content = await requestOpenAIProvider({
        endpoint: MODELSCOPE_BACKUP.ENDPOINT,
        apiKey: MODELSCOPE_BACKUP.API_KEY,
        model: model || MODELSCOPE_BACKUP.MODEL,
        messages,
        temperature,
        maxTokens,
        timeout: 30000,
      })
      if (content) return { content, usedBackup: true }
    } catch {
      // fall through
    }
  }

  // Gemini 文本兜底：独立配额，与魔搭/备份供应商互不干扰
  if (GEMINI_DIRECT.ENABLED) {
    try {
      const content = await requestGeminiText({ systemContent, userContent, temperature, maxTokens })
      if (content) return { content, usedBackup: true }
    } catch {
      // fall through
    }
  }

  for (const vendor of BACKUP_CONFIG.VENDORS) {
    try {
      const content = await requestOpenAIProvider({
        endpoint: vendor.endpoint,
        apiKey: process.env[vendor.envKey] || '',
        model: model || vendor.textModel,
        messages,
        temperature,
        maxTokens,
        timeout: AI_CONFIG.TIMEOUT,
        vendor,
        // ⚠️ 必须传 vendor.extraBody：Huihuiyun(sensenova-6.8-flash-lite) 不带
        //    reasoning_effort:'none' 会 100% 失败（思考链吃满 max_tokens，正文吐不出来）。
        extraBody: vendor.extraBody || null,
      })
      if (content) return { content, usedBackup: true }
    } catch {
      // fall through
    }
  }

  throw new Error('All text AI providers failed')
}

/**
 * ── 答案引擎（Answer Engine）────────────────────────────────────────────────
 * 职责切分：视觉模型只负责「看懂卷面」，标准答案与解析由专门的强推理文本模型产出。
 *
 * 依据（2026-09-04 实测，deliverables/complex_model_benchmark_report_20260904.md）：
 *   12 道中学数学复杂题基准 —— DeepSeek V4 Pro 12/12 · GLM-5.2 9/12 · SenseNova 6.8 7/12
 *   DeepSeek 同时 token 最省（2,398 vs 2,476 vs 2,741）。
 *   视觉模态实测：deepseek-v4-pro 明确返回 400「Model do not support image input」，
 *   所以它只能做文本，不能替代 OCR —— 这也是必须拆成两段式的原因。
 *
 * 与 callTextCompletion 的区别：callTextCompletion 会先打 GMI/MiniMax、再打魔搭、
 * 再走备用供应商，对「指定模型」是低效且不可控的（指定模型在前几站基本必失败）。
 * 答案引擎直连目标供应商 + 指定模型，失败后按 FALLBACK_MODELS 降级，
 * 全部失败才回落到通用文本链路，保证不阻塞批改。
 *
 * 关闭/回滚：ANSWER_ENGINE_ENABLED=0 → 完全退回改造前的 callTextCompletion 行为。
 */
export const ANSWER_ENGINE = {
  ENABLED: process.env.ANSWER_ENGINE_ENABLED !== '0',
  VENDOR: process.env.ANSWER_ENGINE_VENDOR || 'SenseNova',
  MODEL: process.env.ANSWER_ENGINE_MODEL || 'deepseek-v4-pro',
  FALLBACK_MODELS: (process.env.ANSWER_ENGINE_FALLBACK_MODELS || 'glm-5.2,sensenova-6.8-flash-lite')
    .split(',').map(s => s.trim()).filter(Boolean),
  // 主供应商（Key 池 × FALLBACK_MODELS）全部失败后、回落通用文本链路之前，
  // 再试这些**备用供应商**（各自用自己的 Key 与 textModel，互不影响主供应商配额）。
  // 2026-09-16 接入 Huihuiyun：SenseNova 高峰期 rpm 限流时，用免费的 sensenova-6.8-flash-lite
  // 顶上，避免掉进通用文本链路（实测会给出错误答案，如选择题答非所问）。
  FALLBACK_VENDORS: (process.env.ANSWER_ENGINE_FALLBACK_VENDORS || 'Huihuiyun')
    .split(',').map(s => s.trim()).filter(Boolean),
  TIMEOUT_MS: parseInt(process.env.ANSWER_ENGINE_TIMEOUT_MS, 10) || 60000,
  // 多 Key 池：ANSWER_ENGINE_KEYS 是逗号分隔的额外 Key（多个免费账号）。
  // 与供应商主 Key（vendor.envKey）合并去重后组成 Key 池。N 把 Key = N 倍配额。
  // 默认冷却 5 小时 —— 对齐 SenseNova「账号 × 5 小时」重置节奏。
  // 真实额度是服务端按账号计，冷却只是本端"别再打已耗尽的 Key"，重置后自动复用，无需重启。
  KEY_COOLDOWN_MS: parseInt(process.env.ANSWER_ENGINE_KEY_COOLDOWN_MS, 10) || 5 * 60 * 60 * 1000,
}

/**
 * 解析 `ANSWER_ENGINE_FALLBACK_VENDORS` 的单个条目：`Vendor` 或 `Vendor:model`。
 *
 * 为什么需要 `:model` 这个写法（2026-09-21）：
 *   供应商的 `textModel` 是给**通用文本链路**挑的，未必适合出标准答案。
 *   典型例子 SenseNova —— 它的 textModel 是 `sensenova-6.8-flash-lite`，
 *   而 `config/ai.js` 自己的注释就写着「强推理场景（标准答案/解析生成）不要用 6.8-flash-lite：
 *   12 道复杂数学题基准里它只 7/12，DeepSeek V4 Pro 12/12」。
 *   所以让 SenseNova 当答案引擎的备用供应商时，**必须显式指定 deepseek-v4-pro**，
 *   否则会拿一个 58% 正确率的模型去顶参考答案 —— 比它后面的辉辉云还差。
 *
 * 不写成「供应商表里加个 answerEngineModel 字段」的原因：
 *   那种字段容易变成孤儿配置（2026-09-21 的 extraBody 事故就是这么来的）。
 *   放在 .env 里，整条链一眼可见、一处可改。
 */
export function parseFallbackVendorSpec(spec) {
  const raw = String(spec ?? '').trim()
  if (!raw) return null
  const idx = raw.indexOf(':')
  const name = (idx === -1 ? raw : raw.slice(0, idx)).trim()
  const model = idx === -1 ? null : raw.slice(idx + 1).trim() || null
  return name ? { name, model } : null
}

/**
 * 取「某供应商 + 某模型」实际该带的 extraBody。
 *
 * 为什么不能直接写 `vendor.extraBody || null`（2026-09-21 修正）：
 *   `extraBody` 是**供应商级**字段，但现实里它往往是给**某个特定模型**打的补丁。
 *   无脑套到同供应商的其它模型上就是孤儿配置，已发生两次：
 *     ① 2026-09-21 Huihuiyun —— 为视觉模型 qwen3.8-max（不关思考会思考链吃满 max_tokens
 *        导致 content 空）加的 `reasoning_effort:'none'`，在换 Key、模型池变化后忘了删，
 *        把同供应商的**文本推理模型** `deepseek-v4-flash` 也一起关了思考；
 *     ② 同一天答案引擎备用链 —— SenseNova 的 `reasoning_effort:'none'` 是为视觉模型
 *        `sensenova-6.8-flash-lite` 加的（见 BACKUP_VENDOR_DEFS 注释），而备用链要借它跑
 *        `deepseek-v4-pro`（推理模型），不修正就会把备用通道强行关思考。
 *   判据：只有当模型「本来就是这家供应商自己的模型」（等于 textModel 或属于 vlModels）时，
 *   才认为供应商级 extraBody 是为它准备的；对**借道该供应商的外部模型**一律不套用，
 *   让模型保持自身默认行为（推理模型默认开思考）。
 */
export function resolveModelExtraBody(vendor, model) {
  if (!vendor) return null
  const isOwnModel = model === vendor.textModel || (vendor.vlModels || []).includes(model)
  return isOwnModel ? (vendor.extraBody || null) : null
}

/**
 * 启动日志用：答案引擎主供应商的 Key 是否配置 + 完整降级链（含各备用供应商实际会用的模型）。
 * 抽成函数是为了让**日志与真实调用读同一份配置** ——
 * 原先这段在 `worker.js` 里硬编码 `process.env.SENSENOVA_API_KEY` 判断
 * 「主 Bailian Key 已配置」，切供应商后就成了假信息。
 */
export function describeAnswerEngine() {
  const vendors = getResolvedVendors()
  const primary = vendors.find(v => v.name === ANSWER_ENGINE.VENDOR)
  const primarySet = !!(primary && process.env[primary.envKey])
  const extraKeys = (process.env.ANSWER_ENGINE_KEYS || '').split(',').filter(Boolean).length
  const fallbackChain = ANSWER_ENGINE.FALLBACK_VENDORS.map(spec => {
    const parsed = parseFallbackVendorSpec(spec)
    if (!parsed) return null
    const v = vendors.find(x => x.name === parsed.name)
    if (!v) return `${parsed.name}（未启用）`
    const model = parsed.model || v.textModel
    const hasKey = !!process.env[v.envKey]
    // 顺带打出「该模型实际带不带 extraBody」—— 关思考/开思考直接决定答案质量，
    // 而它由 resolveModelExtraBody 的归属判据决定，光看 .env 是看不出来的。
    const extra = resolveModelExtraBody(v, model)
    const eff = extra && extra.reasoning_effort ? `（reasoning_effort:${extra.reasoning_effort}）` : ''
    return `${parsed.name}:${model}${eff}${hasKey ? '' : '（无 Key）'}`
  }).filter(Boolean)
  return { primarySet, extraKeys, fallbackChain }
}

/**
 * ── 答案质量闸（2026-09-21）──────────────────────────────────────────────────
 *
 * 事故：用户截图「单元练习十九」第 13 题（x²+y² 的平方根，正解 ±10）库里答案是 `±2√5`。
 * 实测根因（`server/_probe_answer_stability_0921.mjs`）：
 *   · 主供应商 SenseNova 的 deepseek-v4-pro / glm-5.2 / sensenova-6.8 三个模型
 *     **全部 429 rpm exhausted**，代码在 3 模型 × 8s 重试（共 24s）后**直接降级**到
 *     兜底弱模型 `Huihuiyun:deepseek-v4-flash`；
 *   · 该弱模型在**同一道题**上连续 4 次给出 `±5 / ±10 / ±10 / ±10` —— 单次采样就是掷骰子；
 *   · 每题耗时 58–66s，且**没有任何留痕**（questions 表不记录产出该答案的通道）。
 *   对照：Bailian 付费池的 deepseek-v4-pro 同题 3/3 全对、9–13s。
 *
 * 两道闸：
 *   ① PRIMARY_BREAKER_MS 主供应商熔断 —— 全线失败后的一段时间内，主供应商只做**一次
 *      不重试**的试探（~3s），失败立刻走备用链路。既不放弃主模型（rpm 是分钟窗，
 *      窗口恢复时下一题就能重新用上），也不再让每道题空转 24s。
 *   ② CONSENSUS_* 多路求解投票 —— 只在「产出答案的不是主模型」时启用，主模型正常时
 *      零额外调用。同一道题多路独立求解，归一化后投票：全一致才当共识，
 *      分歧就写进 ai_answer_risk_reason 交人工，而不是让某一次随机采样直接变成标准答案。
 *
 * 回滚：ANSWER_CONSENSUS=0（关多路采样）、ANSWER_PRIMARY_BREAKER_MS=0（关熔断）。
 */
export const ANSWER_QUALITY = {
  CONSENSUS_ENABLED: process.env.ANSWER_CONSENSUS !== '0',
  // 降级通道下的采样路数（含首路）。3 路 = 首路 + 2 路补采，并发发起，不增加墙钟等待。
  SAMPLES_ON_DEGRADED: Math.max(2, parseInt(process.env.ANSWER_CONSENSUS_SAMPLES, 10) || 3),
  // ⚠️ 必须用 `|| 60000` 而不是 `?? 60000`：env 未设置时 parseInt(undefined) 得到的是 **NaN**，
  //    而 `NaN ?? x` 仍是 NaN（?? 只拦 null/undefined）→ Math.max(0, NaN) = NaN →
  //    `NaN > 0` 为 false → 熔断永远不生效。实测踩过一次（首版写成 ??，两道题各等 128s）。
  PRIMARY_BREAKER_MS: Math.max(0, parseInt(process.env.ANSWER_PRIMARY_BREAKER_MS, 10) || 60000),
}

// 主供应商熔断到期时间戳（进程内）。0 = 未熔断。
let _answerEnginePrimaryDownUntil = 0

export function isAnswerEnginePrimaryDegraded() {
  return Date.now() < _answerEnginePrimaryDownUntil
}

/**
 * ── 「同档通道」（2026-10-10 负责人要求）─────────────────────────────────────
 *
 * 实测与主模型**并列满分**的答案通道：命中它们的答案，可信度不打折，
 * **不得**给老师挂「参考答案由降级通道 X 生成（主模型不可用），建议核对」。
 *
 * 依据 `_答案引擎模型选型-全量汇总-20261010.md`（2026-09-21 横评，10 题 × 2 次）：
 *   · `Bailian:qwen3.8-flash` —— 20/20，与 deepseek-v4-pro / qwen3.8-max 并列；1.3s、0.0015 元/题。
 *     是当前批改链路的兜底第 3 跳 + 重解析第 1 跳，**主模型一倒就由它顶上**。
 *   · `SenseNova:glm-5.2` —— 20/20，30 题里 29 对（97%）。
 *   · `SenseNova:deepseek-v4-pro` —— 20/20（该模型名在商汤端点已 404，只为存量标注兼容保留）。
 *
 * ⛔ 这条豁免**只影响「要不要提醒老师自己核一遍」**，不影响多路投票：
 *    实测 `Bailian:qwen3.8-flash` 自己三路采样也会分歧（全库 39 条因此留痕，
 *    候选真出现过 5/2、17/7、17/14 三个不同结果），撤掉投票等于把它的单次采样当标准答案。
 *    投票闸见 `needsConsensusSampling`。
 *
 * 回滚：`ANSWER_ENGINE_TRUSTED=` 置空即恢复「只有主模型不算降级」的旧口径。
 */
export const ANSWER_ENGINE_TRUSTED = (process.env.ANSWER_ENGINE_TRUSTED
  || 'Bailian:qwen3.8-flash,SenseNova:glm-5.2,SenseNova:deepseek-v4-pro')
  .split(',').map(s => s.trim()).filter(Boolean)

/** 该通道是否属于「同档通道」（主模型本身也算） */
export function isTrustedAnswerEngine(provider) {
  if (!provider) return false
  if (provider === `${ANSWER_ENGINE.VENDOR}:${ANSWER_ENGINE.MODEL}`) return true
  return ANSWER_ENGINE_TRUSTED.includes(provider)
}

/**
 * 多路投票闸（**准确性**机制，与「要不要给老师标注」解耦）。
 *
 * 只要产出答案的不是「主模型 / 本次点名通道」就补采多路投票 —— 因为单次采样可能掷骰子
 * （2026-09-21 事故：兜底弱模型同题连测 `±5/±10/±10/±10`）。
 * ⚠️ 「同档通道」也要投票：`Bailian:qwen3.8-flash` 横评 20/20 不代表每题稳定，
 *    它的多路分歧正是目前唯一能自动发现「参考答案算错」的信号（会写进 ai_answer_risk_reason）。
 */
export function needsConsensusSampling(provider, expected = null) {
  if (!provider) return true
  // expected = 本次调用实际点名的通道（由 callAnswerEngineCompletion 的 expectedProvider 带回）。
  // 不传时退回全局主模型标尺 —— 批改链路正是这种用法，行为与改造前逐字一致。
  const target = expected || `${ANSWER_ENGINE.VENDOR}:${ANSWER_ENGINE.MODEL}`
  return provider !== target
}

/**
 * 产出该答案的通道是不是「可信度要打折的降级通道」—— 决定要不要提醒老师自己核一遍。
 *
 * 与 `needsConsensusSampling` 的唯一差别：**同档通道不算降级**。
 * 两者都基于「不是主模型 / 不是点名通道」，不是两套口径（见 ANSWER_ENGINE_TRUSTED 注释）。
 */
export function isDegradedAnswerEngine(provider, expected = null) {
  if (!provider) return true
  if (isTrustedAnswerEngine(provider)) return false
  return needsConsensusSampling(provider, expected)
}

/**
 * 答案引擎 Key 池与冷却。
 * 按 Key 维度（而非「Key×模型×自然日」）记录冷却，因为 SenseNova 公测额度是
 * 「账号 × 5 小时」重置，与「自然日」不同步。配额耗尽的 Key 进入冷却，到期自动恢复。
 */
const _answerEngineKeyCooldown = new Map() // apiKey -> 冷却到期时间戳(ms)

export function getAnswerEngineKeys(vendor) {
  const primary = process.env[vendor.envKey] || ''
  const all = []
  if (primary) all.push(primary)
  // ANSWER_ENGINE_KEYS 语义 = 主供应商的「同账号额外 Key」；备用供应商（如 Bailian 付费池）
  // 绝不能混入主供应商的 Key，否则会出现"拿商汤 Key 打百炼域名"的 401 空转。
  if (vendor.name === ANSWER_ENGINE.VENDOR) {
    const extra = (process.env.ANSWER_ENGINE_KEYS || '')
      .split(',').map(s => s.trim()).filter(Boolean)
    for (const k of extra) if (!all.includes(k)) all.push(k)
  }
  return all
}

export function isAnswerEngineKeyCooling(apiKey) {
  const until = _answerEngineKeyCooldown.get(apiKey)
  return !!until && Date.now() < until
}

export function cooldownAnswerEngineKey(apiKey) {
  _answerEngineKeyCooldown.set(apiKey, Date.now() + ANSWER_ENGINE.KEY_COOLDOWN_MS)
  console.warn(`[AnswerEngine] Key 尾号 ${keyTail(apiKey)} 额度耗尽，进入冷却 ${Math.round(ANSWER_ENGINE.KEY_COOLDOWN_MS / 3600000)}h（重置后自动恢复）`)
}

/**
 * 答案引擎文本调用：优先直连 ANSWER_ENGINE.VENDOR 的强推理模型。
 * Key 池 + 按 Key 冷却：多账号 Key 自动分摊额度，某 Key 5h 额度用尽即冷却、换下一个，
 * 全部冷却或全失败再回落通用文本链路，绝不卡住批改。
 * @returns {Promise<{content: string, usedBackup: boolean, provider: string}>}
 */
export async function callAnswerEngineCompletion(opts) {
  const {
    systemContent,
    userContent,
    temperature = 0.2,
    maxTokens = 2048,
    // 单次调用覆盖主模型（分级路由 / 基准测试用）。不传则用 ANSWER_ENGINE.MODEL。
    model: modelOverride = null,
    // 关掉降级链，只打指定模型。基准测试要拿到"纯净"的单模型准确率时用；
    // 生产保持默认 true，失败要能自动让路，绝不能硬卡在一个模型上。
    fallback = true,
    // 单次 HTTP 调用超时覆盖（2026-09-24 重解析超时 BUG 引入）。
    // 默认 null → 沿用 ANSWER_ENGINE.TIMEOUT_MS（60s），异步批改链路不受影响。
    // 「同步等结果」的调用方（教师在工作台点按钮重算答案）可下调，让命中慢通道时
    // 快速失败并降级，而不是把整条链路的墙钟时间耗光。
    timeoutMs = null,
    // 严格模式（2026-09-24 参考答案准确性要求）：**只打本次指定的通道**，
    // 拿不到就直接失败，绝不降级到 FALLBACK_MODELS / 备用供应商。
    // 参考答案必须准确 —— 弱模型的单次采样是掷骰子（实测同题连出 ±5/±10/±10），
    // 拿它当标准答案比留空更危险。宁可让老师等一等、或转人工填写。
    strictPrimary = false,
    // 单次调用覆盖供应商（2026-09-24 重解析换强模型引入）。默认 null → ANSWER_ENGINE.VENDOR。
    // 为什么必须单独开这个口子而不是复用 modelOverride：modelOverride 只换模型名、
    // 换不了 endpoint/Key，给 SenseNova 的域名传百炼的模型名只会 404
    // （教训见 server/scripts/backfillMissingAnswers.mjs:100）。
    // 用途：现役答案引擎主模型 SenseNova:deepseek-flash 是三个候选中实测最差的
    // （可判正确率 33%，另有 2/10 返回非 JSON），而 Bailian:qwen3.8-flash 是 71%
    // （排除题干歧义题后 100%）—— 要写库的链路必须能点名后者。
    vendorOverride = null,
  } = opts

  // 一键回滚：保持改造前行为（走通用文本链路）
  if (!ANSWER_ENGINE.ENABLED) {
    const chain = await callTextCompletion(opts)
    return { ...chain, provider: 'legacy-text-chain' }
  }

  // 显式点名供应商优先（vendorOverride），否则沿用答案引擎全局主供应商。
  const vendorName = vendorOverride || ANSWER_ENGINE.VENDOR
  const vendor = getResolvedVendors().find(v => v.name === vendorName)
  if (vendorOverride && !vendor) {
    // 点名了一个不存在的供应商 → 明确报错，绝不静默回落到全局主供应商
    // （那会让调用方以为自己在用强模型，实际拿到的是默认那个）。
    console.error(`[AnswerEngine] vendorOverride=${vendorOverride} 未匹配到任何已配置供应商，本次按失败处理`)
    if (strictPrimary) {
      return { content: '', usedBackup: false, provider: 'primary-unavailable', expectedProvider: `${vendorOverride}:${modelOverride || ''}` }
    }
  }
  if (vendor) {
    const keys = getAnswerEngineKeys(vendor)
    if (keys.length === 0) {
      console.warn(`[AnswerEngine] 供应商 ${ANSWER_ENGINE.VENDOR} 未配置 Key，回落通用文本链路`)
    } else {
      const primary = modelOverride || ANSWER_ENGINE.MODEL
      // 熔断期：主供应商只做「单模型 + 不重试」的一次试探。
      // 为什么不是完全跳过：rpm/tpm 是**分钟窗**，窗口一恢复就该立刻用回强模型；
      // 一次不重试的试探只要 ~3s，而完整重试链是 3 模型 × 8s = 24s —— 现在每题都在付这 24s。
      // 熔断是「全局主供应商」的状态（rpm 分钟窗），点名别的供应商时不适用
      // —— 那是一次独立的、与主供应商配额无关的点名调用。
      const breakerOn = !modelOverride && !vendorOverride && isAnswerEnginePrimaryDegraded()
      // 严格模式与「关掉降级链」同等待遇：只留主模型一个。
      const models = (breakerOn || !fallback || strictPrimary) ? [primary] : [primary, ...ANSWER_ENGINE.FALLBACK_MODELS]
      if (breakerOn) {
        console.warn(`[AnswerEngine] 主供应商熔断中，本次只做一次不重试的试探: ${vendor.name}:${primary}`)
      }
      let allCooling = true
      // 2026-09-22 轮转顺序改为「模型外层 × Key 内层」（用户拍定）：
      //   deepseek-flash × [主Key, 次Key] → glm-5.2 × [主Key, 次Key] → 6.8-lite × [主Key, 次Key]
      // 为什么不是原来的「Key 外层 × 模型内层」：
      //   ① 同一模型先用主 Key 试、额度不够立刻换次 Key，**不降模型**；
      //     原顺序下主 Key 打满时会带着次 Key 从 deepseek-flash 重新跑一遍，
      //     等于用一个更弱的第一跳去换更强模型的机会。
      //   ② SenseNova 的两把 Key 是**独立配额池**（见 .env 实测注释），
      //     模型外层才能把「额度分摊」这件事做到模型粒度 —— 强模型的两把 Key 先用尽，
      //     再一起降级到次强模型，比「一个 Key 的整条模型链用尽再换 Key」质量单调更好。
      // 保留的语义：某个 Key 在冷却 → 该 Key 对所有模型都跳过（冷却本身就是 Key 级事实）；
      //   401/403 或真·额度耗尽 → 该 Key 后续模型不再尝试（见下方 break 的注释）。
      const keyUsable = []
      // 本次调用内被判废的 Key（401/403 鉴权失败 或 额度耗尽）。
      // 与「冷却」的区别：冷却是跨调用的持久状态（额度 5h 窗口），
      // 判废只是避免同一次调用里对同一把废 Key 反复空打。
      const keyDisabledForRun = new Set()
      for (const apiKey of keys) {
        if (isAnswerEngineKeyCooling(apiKey)) continue // 这把 Key 在冷却，跳过
        keyUsable.push(apiKey)
      }
      if (keyUsable.length > 0) allCooling = false
      for (const model of models) {
        // 该模型下逐把 Key 轮转；只要还有一把 Key 没被判废，就继续在这个模型上试。
        for (const apiKey of keyUsable) {
          if (keyDisabledForRun.has(apiKey)) continue // 本模型已把该 Key 判废（401/403 或额度耗尽）
          try {
            const content = await requestOpenAIProvider({
              endpoint: vendor.endpoint,
              apiKey,
              model,
              messages: buildOpenAIMessages(systemContent, userContent),
              temperature,
              maxTokens,
              timeout: timeoutMs || ANSWER_ENGINE.TIMEOUT_MS,
              // 429 允许重试（最多等 8s，额度真耗尽时 postWith429Retry 会立刻上抛换 Key/换模型）；
              // 503 不重试 —— RETRY_DELAYS_503 累计可等 245s，会把批改卡死在一条链路上。
              // 这里选择快速失败并降级，绝不硬卡在一个模型/Key 上。
              // 熔断期关掉 429 重试：此时重试只是把 8s 空转再付一遍，窗口没到点照样失败。
              retry429: !breakerOn,
              retry503: false,
              vendor,
              // 用归属判据而不是裸 vendor.extraBody —— 见 resolveModelExtraBody 注释，
              // 供应商级 extraBody 可能是给别的模型（常见是视觉模型）打的补丁。
              extraBody: resolveModelExtraBody(vendor, model),
              // SenseNova 的重置是 5h 窗口而不是自然日；命中真·额度耗尽时按 Key 冷却时长冷却
              // 该 Key×模型即可，绝不能按「当日不再使用」拉黑 —— 那会让 pro 从早上禁言到半夜。
              exhaustedTtlMs: ANSWER_ENGINE.KEY_COOLDOWN_MS,
            })
            if (content) {
              // 点名供应商调用成功 ≠ 全局主供应商恢复，不能拿它解除主供应商的熔断。
              if (!vendorOverride && _answerEnginePrimaryDownUntil) {
                console.log(`[AnswerEngine] 主供应商已恢复，解除熔断（${vendor.name}:${model}）`)
                _answerEnginePrimaryDownUntil = 0
              }
              return {
                content,
                usedBackup: true,
                provider: `${vendor.name}:${model}`,
                // 本次「期望通道」= 点名/配置的供应商 + 首选模型。调用方据此判断
                // 产出答案的是不是**本次指定的那个通道**（而不是拿全局主模型当标尺）——
                // 重解析点名 Bailian:qwen3.8-flash 时，若沿用全局标尺会被误判成「降级」，
                // 进而触发多路投票补采，把同步等待又拖回 140–230s。
                expectedProvider: `${vendor.name}:${primary}`
              }
            }
            console.warn(`[AnswerEngine] ${vendor.name}:${model} 返回空内容`)
          } catch (err) {
            const status = err.response?.status
            const errKind = classifyAnswerEngineError(err)
            const errSnippet = extractErrorSnippet(err)
            if (status === 401 || status === 403) {
              // 该 Key 鉴权失败（无效/未授权），对所有模型都不会成功 →
              // 本次调用内把该 Key 整体判废（keyDisabledForRun），避免在它身上
              // 对后续每个模型各空打一次；换下一把 Key 继续试**同一个模型**。
              console.warn(`[AnswerEngine] ${vendor.name} Key 尾号 ${keyTail(apiKey)} 鉴权失败(${status})，本次调用内停用该 Key`)
              keyDisabledForRun.add(apiKey)
              continue
            }
            if (isQuotaExhaustedError(err)) {
              // 该 Key 5h 额度已用尽（tpm/rpm exhausted）→ 冷却此 Key。
              // 语义仍是 Key 级：额度是账号维度的，换模型也救不了这把 Key，
              // 所以本次调用内一并判废；然后换**同一模型**下的下一把 Key。
              cooldownAnswerEngineKey(apiKey)
              keyDisabledForRun.add(apiKey)
              console.warn(`[AnswerEngine] ${vendor.name}:${model} 失败: ${errKind} ${errSnippet} → Key 尾号 ${keyTail(apiKey)} 冷却`)
              continue
            }
            // 瞬时限流（429）或网络/超时/5xx：这一 model × 这一 Key 让路到下一把 Key；
            // 都是 429 走完所有 Key 后，随外层模型循环降到下一个模型。
            // 不冷却 Key —— 避免一次并发风暴把某把 Key 全线关停，下一题首选仍是主模型。
            console.warn(`[AnswerEngine] ${vendor.name}:${model} 失败: ${errKind} ${errSnippet}`)
          }
        }
      }
      if (allCooling) {
        console.warn(`[AnswerEngine] 所有 Key 均处于冷却（额度重置中），回落通用文本链路`)
      } else if (!modelOverride && !vendorOverride && ANSWER_QUALITY.PRIMARY_BREAKER_MS > 0 && keyDisabledForRun.size >= keys.length) {
        // 主供应商整条链（模型池 × Key 池）全线失败 → 熔断一段时间。
        // 仅在「所有 Key 都被判废」时熔断：若只是某把 Key 额度耗尽、另一把还能用，
        // 不该因为一把 Key 就连带熔断整个主供应商（那会把可用额度一起浪费掉）。
        // 期间每题只做一次不重试的试探，避免「每题 3 模型 × 8s 空转」。
        // 生产实测（2026-09-21）：SenseNova 白天被线上批改占满 rpm，正是这条路径
        // 让每道题白等 24s 之后仍然只能拿兜底弱模型的答案。
        _answerEnginePrimaryDownUntil = Date.now() + ANSWER_QUALITY.PRIMARY_BREAKER_MS
        console.warn(`[AnswerEngine] 主供应商全线失败 → 熔断 ${Math.round(ANSWER_QUALITY.PRIMARY_BREAKER_MS / 1000)}s（期间每题仅一次试探，rpm 窗口恢复后自动解除）`)
      } else if (!modelOverride && !vendorOverride && ANSWER_QUALITY.PRIMARY_BREAKER_MS > 0) {
        // 还有 Key 未被判废但所有「模型 × Key」组合都失败了（多为并发瞬时限流）。
        // 不熔断：主模型仍是首选，下一题继续从 deepseek-flash × 主 Key 开始。
        console.warn(`[AnswerEngine] 主供应商本次全部尝试失败（仍有 Key 未判废，不熔断，下次仍从主模型重试）`)
      }
    }
  }

  // 严格模式：主供应商没产出答案就直接失败，一个备用通道都不碰（2026-09-24 定调）。
  // 参考答案的准确性优先于「这次一定要有个答案」——弱模型顶上去只会产出不可核对的错答案。
  if (strictPrimary) {
    const target = `${vendorName}:${modelOverride || ANSWER_ENGINE.MODEL}`
    console.warn(`[AnswerEngine] 严格模式：${target} 未产出答案，按失败处理（不降级备用模型）`)
    return { content: '', usedBackup: false, provider: 'primary-unavailable', expectedProvider: target }
  }

  // 备用供应商兜底：各自用自己的 Key 与 textModel，与主供应商的配额/冷却互不影响。
  // 注意这层在「主供应商 Key 池」之后、通用文本链路之前 —— 通用链路的模型质量
  // 实测不足以给练习册出参考答案（会给出张冠李戴的选项），能不走就不走。
  for (const spec of ANSWER_ENGINE.FALLBACK_VENDORS) {
    const parsed = parseFallbackVendorSpec(spec)
    if (!parsed) continue
    const { name: vendorName, model: fbModelOverride } = parsed
    if (vendor && vendor.name === vendorName) continue // 主供应商就是它的话，上面已经试过
    const fbVendor = getResolvedVendors().find(v => v.name === vendorName)
    if (!fbVendor) continue
    // 备用供应商的模型：`Vendor:model` 写法优先，否则用它自己的 textModel。
    // ⚠️ 注意 textModel 是给通用文本链路挑的，未必适合出标准答案（见 parseFallbackVendorSpec 注释）。
    const fbModel = fbModelOverride || fbVendor.textModel
    const fbKey = process.env[fbVendor.envKey] || ''
    if (!fbKey) continue
    try {
      const content = await requestOpenAIProvider({
        endpoint: fbVendor.endpoint,
        apiKey: fbKey,
        model: fbModel,
        messages: buildOpenAIMessages(systemContent, userContent),
        temperature,
        maxTokens,
        timeout: timeoutMs || ANSWER_ENGINE.TIMEOUT_MS,
        // 备用通道**不重试 429**（2026-09-21 实测）：
        //   retry429 的代价是 RETRY_DELAYS_429=[3s,5s] + 每次请求自身耗时。
        //   实测辉辉云上游限流时单次 hold ≈17s，重试 3 次合计 ≈59s 才拿到 429
        //   （探针 _diag_backup_retry_0921.mjs：3/3 全 429，每次 55–60s）；
        //   SenseNova 则是 5h 免费额度窗打满，重试 8s 窗口照样没恢复。
        //   与主循环熔断期关掉 429 重试的理由一致 —— 重试只是把空转再付一遍。
        //   关掉后同样的失败路径从 ~60s 降到 ~17s，且不影响成功路径（非 429 不触发重试）。
        retry429: false,
        retry503: false,
        vendor: fbVendor,
        // ⚠️ 必须用归属判据，不能裸 fbVendor.extraBody：
        //   备用链借的是「别人的模型」（如 SenseNova 跑 deepseek-v4-pro），
        //   而供应商级 extraBody 往往是为它自家模型（视觉 sensenova-6.8-flash-lite）
        //   打的补丁，套上去等于把备用推理通道强行关思考。
        extraBody: resolveModelExtraBody(fbVendor, fbModel),
      })
      if (content) {
        console.warn(`[AnswerEngine] 主供应商不可用 → 备用供应商兜底成功: ${fbVendor.name}:${fbModel}`)
        return { content, usedBackup: true, provider: `${fbVendor.name}:${fbModel}` }
      }
      console.warn(`[AnswerEngine] 备用供应商 ${fbVendor.name}:${fbModel} 返回空内容`)
    } catch (err) {
      console.warn(`[AnswerEngine] 备用供应商 ${fbVendor.name}:${fbModel} 失败: ${classifyAnswerEngineError(err)} ${extractErrorSnippet(err)}`)
    }
  }

  // ── 通用文本链路兜底：2026-09-22 按用户要求**下线** ──────────────────────────
  // 原实现会 `callTextCompletion(opts)` 拿通用文本链路的模型出「标准答案」。
  // 实测该链路质量不足（曾给出张冠李戴的选项、答案不可核对），用它的产出当参考答案
  // 比"留空转人工"更危险 —— 老师会以为是真的标准答案。用户拍定：宁可留空，不要错答案。
  // 现在改为**返回空答案**：调用方（worker.generateAnswerForQuestion）拿到空 answer 后
  // 走 validateAIAnswer → `答案为空` → 标异常转人工，与「缺少参考答案」同一出口。
  // 保留 ANSWER_ENGINE_ENABLED=0 这条显式回滚开关（下面的 early return），
  // 它仍会走 callTextCompletion —— 那是"整个答案引擎关掉"的语义，与此处无关。
  console.warn('[AnswerEngine] 主供应商与全部备用供应商均失败，且通用文本链路兜底已下线 → 返回空答案转人工')
  return { content: '', usedBackup: false, provider: 'no-channel-available' }
}

/**
 * 直接调用指定备份供应商的视觉接口 —— 供「双路并发搭配」使用（HYBRID_VISION_ENABLED）。
 * 与 callVisionCompletion 的区别：
 *   · 不打魔搭、不走供应商降级链，只打指定供应商；失败直接抛，由调用方决定兜底策略。
 *   · 用途：同一张图同时发给两个模型，再交叉合并结果。
 *
 * 背景（2026-09-13 实测，详见 deliverables/model_hybrid_plan_20260913.md）：
 *   魔搭 235B student_answer 抽得全（15/15）但 answer 字段 15/15 被学生答案污染；
 *   sensenova-6.8-flash-lite 格式合规、零污染但漏抽 4/15。两者能力正交，
 *   并发调用后合并可同时拿到「覆盖率」与「洁净度」，且 wall-clock = max(两路) 不增加延迟。
 */
export async function callVendorVisionCompletion({
  vendorName,
  systemPrompt,
  userText,
  imageDataURL,
  temperature = 0.3,
  maxTokens = 8192,
  timeout = 180000,
}) {
  const def = BACKUP_VENDOR_DEFS.find(v => v.name === vendorName)
  const vendor = getResolvedVendors().find(v => v.name === vendorName)
  if (!vendor) {
    throw new Error(`视觉供应商 ${vendorName} 未启用（缺少环境变量 ${def?.envKey || '?'}）`)
  }
  const apiKey = process.env[vendor.envKey]
  const model = (vendor.vlModels || [])[0]
  if (!model) throw new Error(`视觉供应商 ${vendorName} 未配置 vlModels`)
  const messages = buildVisionMessages(systemPrompt, userText, imageDataURL)
  const content = await requestOpenAIProvider({
    endpoint: vendor.endpoint,
    apiKey,
    model,
    messages,
    temperature,
    maxTokens,
    timeout,
    retry429: true,
    retry503: false,
    extraBody: vendor.extraBody || null,
  })
  return { content, vendor: vendorName, model }
}

/**
 * 指定供应商 + 指定模型的纯文本调用（判题终裁等场景用）。
 * 与 callVendorVisionCompletion 的区别：不带图片；model 可显式指定（如 grok-4.5），
 * 不传则回落到供应商 textModel。extraBody 默认沿用供应商配置，可显式传 null 覆盖 ——
 * 关键：Huihuiyun 的供应商级 extraBody 是 reasoning_effort:'none'（sensenova 专用），
 * grok 系列绝不能带，判题调用必须显式传 null。
 */
export async function callVendorTextCompletion({
  vendorName,
  model = null,
  systemPrompt,
  userText,
  temperature = 0.2,
  maxTokens = 1024,
  timeout = 30000,
  extraBody,
}) {
  const def = BACKUP_VENDOR_DEFS.find(v => v.name === vendorName)
  const vendor = getResolvedVendors().find(v => v.name === vendorName)
  if (!vendor) {
    throw new Error(`文本供应商 ${vendorName} 未启用（缺少环境变量 ${def?.envKey || '?'}）`)
  }
  const apiKey = process.env[vendor.envKey]
  const useModel = model || vendor.textModel
  if (!useModel) throw new Error(`文本供应商 ${vendorName} 未配置 textModel`)
  const messages = [
    { role: 'system', content: systemPrompt },
    { role: 'user', content: userText },
  ]
  const bodyExtra = extraBody !== undefined ? extraBody : (vendor.extraBody || null)
  const content = await requestOpenAIProvider({
    endpoint: vendor.endpoint,
    apiKey,
    model: useModel,
    messages,
    temperature,
    maxTokens,
    timeout,
    retry429: true,
    retry503: false,
    extraBody: bodyExtra,
  })
  return { content, vendor: vendorName, model: useModel }
}

// ── vendorChain 步骤级瞬时限流冷却（2026-10-30「框选识别卡死」沉淀）──────────────
//   某步 429 后 60s 内直接跳过该步，避免每个新请求都白挨一发限流（排队+日志噪音）。
//   瞬时限流语义（区别于额度耗尽的 5h/自然日冷却）：到点自动放行，无需重启。
const VENDOR_STEP_429_COOLDOWN_MS = 60_000
const _vendorStep429Cooldown = new Map() // `${vendor}:${model}` -> 冷却到期 ms

export async function callVisionCompletion(opts) {
  const {
    imageDataURL,
    systemPrompt,
    userText = '请识别这张作业图片中的所有题目，并返回 JSON 结果。',
    temperature = 0.3,
    maxTokens = 8192,
    model,
    // noBackup=true：禁止静默降级到备份视觉供应商（MiniMax-M3/8B/sensenova/agnes/gpt-4o-mini 等）。
    //   背景（2026-09-09 练习册答案 PDF 错位修复）：答案页整本解析时 15 页并发打爆魔搭配额，
    //   请求被静默轮换到弱模型，双栏答案页阅读顺序错乱、单元标题漏读 → 全本答案错位入库。
    //   对质量敏感的 OCR 场景（练习册答案页）应传 noBackup，魔搭耗尽时宁可当页失败重试，
    //   也不能拿弱模型的错乱输出污染答案库。显式 env（BACKUP_FIRST/GMI_FIRST）也被本选项压住：
    //   调用方的质量约束比全局路由开关更具体。
    noBackup = false,
    // 指定视觉通道（2026-09-19）：几何重绘要独占一条低频免费通道，避免与 OCR/文本兜底
    // 抢同一份配额（Google 免费档按 project+model 计，flash 系列仅 5 RPM）。
    //   preferredVendor: 'GoogleGeminiDirect' → 该通道**置顶**，失败仍走原降级链
    //   onlyVendor:      'GoogleGeminiDirect' → **只走**该通道（失败即失败，不静默换弱模型）
    // noBackup=1 时 preferredVendor 不生效（答案页 OCR 的质量约束更强，保持原语义）；
    // onlyVendor 是调用方的显式指令，优先级最高。
    preferredVendor = null,
    onlyVendor = null,
    // freeOnly=true（2026-09-20 写入侧补测专用）：备份供应商只走 FREE_VL_CHANNELS 白名单
    // （零计费/零余额通道），绝不触碰付费 key（HuihuiyunGemini/Bailian/Huihuiyun 等）。
    // 魔搭矩阵本身是免费额度体系，不受影响；freeOnly 时 GMI 插队也被跳过（非白名单）。
    // 全部免费通道不可用 → 本次调用失败（上层捕获，不影响批改主流程）。
    freeOnly = false,
    // strongBackupOnly=true（2026-09-21 答案册解析故障沉淀）：与 noBackup 搭配使用。
    //   noBackup=true 本意是「魔搭耗尽宁可失败，不用免费弱模型污染答案库」；
    //   但答案册解析在魔搭余额耗尽时整本失败（2026-09-21 实锤）。
    //   本开关允许在魔搭耗尽后**只**降级到 STRONG_VL_FALLBACK_VENDORS 白名单
    //   （付费高质量模型，如 huihuiyun gemini），仍排除免费弱模型/白名单外付费通道。
    //   语义：noBackup+strongBackupOnly = 「最强链路 → 付费强模型 → 宁可失败」。
    strongBackupOnly = false,
    // vendorChain（2026-09-22 魔搭失守后接管主链路）：**显式有序供应商链**，最高优先级。
    //   形如 [{ vendor:'Bailian', model:'qwen3.8-flash' }, { vendor:'SenseNova', model:'kimi-k3' }]，
    //   按序只尝试这些通道，全部失败即失败 —— 不碰魔搭、不碰 GMI 插队、不碰链外任何备份，
    //   也没有末轮魔搭兜底重试。它取代了「noBackup 只锁魔搭」的旧质量约束：
    //   魔搭欠费禁用后 noBackup 语义已空转，质量敏感场景改为显式点名「谁主谁兜」。
    //   返回值语义：链首（第 1 步）成功 → usedBackup:false（这是新主链，不是降级）；
    //   链中后续步骤成功 → usedBackup:true（发生了降级，上层会记 parse_warning 提示复核）。
    //   传了 vendorChain 时 noBackup/strongBackupOnly/preferredVendor/onlyVendor/freeOnly 一律忽略。
    vendorChain = null,
    // 单次 HTTP 调用超时覆盖（2026-09-24 带图题同步重解析引入）：
    //   默认 null → 沿用 BACKUP_VISION_TIMEOUT_MS（180s），异步批改/OCR 链路行为零变化。
    //   「同步等结果」的调用方（教师点按钮重算带图题答案）可下调，避免视觉慢通道把
    //   整条同步链路的墙钟时间耗光、撞穿上层 DEADLINE。
    timeout = null,
    // 并发闸排队等待上限（2026-10-30「框选识别卡死」引入）：null=无限等（旧行为）。
    //   同步交互链路必须传有限值 —— 闸被 429 风暴压到 1 时，无界排队让请求一卡几分钟，
    //   前端 180s 早已超时、后端还在白跑。异步批改链路保持 null 不变。
    queueTimeoutMs = null,
  } = opts

  // ModelScope Key 池：主 Key + 备用 Key，与 VL_MODELS 组成「Key×模型」矩阵。
  // 配额按账号×模型计，同一模型先主 Key 后备用 Key，都耗尽再换下一个模型。
  // ⭐ 摩搭是体验最好的供应商（速度快、正确率高），必须作为第一优先级。
  // ⚠️ 2026-09-21：`new Set` 去重意味着**两把 Key 填同一个值 ⇒ 实际只有一把**，
  //    "有备用 Key"只是幻觉（主 Key 耗尽即整链失效）。故把实际加载的把数与尾号打进日志，
  //    便于在 Render 日志里一眼确认第二把 Key 有没有配上（只打尾号，不泄露密钥）。
  // ⚠️ 2026-09-22：MS_VISION_DISABLED=1 显式禁用魔搭视觉主链路 —— 魔搭双 Key 欠费
  //    （insufficient balance，用户拍板先禁用，弄清额度后再决定是否恢复）。禁用后所有视觉
  //    请求直接走备份层/显式 vendorChain，不再每次先试魔搭白挨一轮失败（重启后冷却清零）。
  //    只影响视觉链路；AI_CONFIG.API_KEY 的其他用途（文本等）不受影响。恢复：env 置 0/删除。
  const MS_VISION_DISABLED = process.env.MS_VISION_DISABLED === '1'
  const MS_KEYS = MS_VISION_DISABLED ? [] : [...new Set([
    AI_CONFIG.API_KEY,
    MODELSCOPE_BACKUP.ENABLED ? MODELSCOPE_BACKUP.API_KEY : null,
  ].filter(Boolean))]

  if (MS_VISION_DISABLED) {
    console.warn('[AI] MS_VISION_DISABLED=1：魔搭视觉主链路已禁用（Key 欠费），本次请求直接走备份层/显式链路')
  }

  if (noBackup) {
    const poolDesc = MS_KEYS.length
      ? `${MS_KEYS.length} 把 Key（${MS_KEYS.map(k => '…' + keyTail(k)).join(' / ')}）${MS_KEYS.length > 1
        ? ''
        : ' ⚠ 只有一把：主 Key 额度耗尽时整条魔搭链立即失效，请在 Render 把 MODELSCOPE_BACKUP_API_KEY 配成另一个魔搭账号的 Key'}`
      : (MS_VISION_DISABLED
        ? '已由 MS_VISION_DISABLED=1 禁用 ⇒ noBackup 且无备份放行时本次必然失败（请调用方改用 vendorChain/放行备份）'
        : '0 把 Key（AI_API_KEY / MODELSCOPE_BACKUP_API_KEY 均未配置 ⇒ 本次必然失败）')
    console.log(`[AI] noBackup=1：本次视觉请求仅使用魔搭（ModelScope）Key×模型矩阵 = ${poolDesc} × ${VL_MODELS.length} 模型，不降级备份供应商${strongBackupOnly ? '（strongBackupOnly=1：魔搭耗尽后仅允许强模型白名单兜底）' : ''}`)
  }

  const messages = buildVisionMessages(systemPrompt, userText, imageDataURL)

  // 备份提供商超时：主 ModelScope 失败后快速尝试备选，防止阻塞批次。
  // 视觉请求整体比文本慢得多，20s 对大图会把本来能成功的备用也误杀，
  // 因此按 env 可调，默认放宽到 180s。
  // 2026-09-18 由 60s 提到 180s：辉辉云后备 qwen3.8-max 整页 OCR 实测（8 次，生产消息结构）
  //   分布 36.8 / 39.0 / 40.8 / 71.8 / 91.5 / 109.4 / 143.3 / 300+（超时），中位 ~72s、p90 ~145s。
  //   60s 会杀掉一半以上；120s 仍会杀掉 p90 的 143s 慢页，故取 180s 覆盖到 p90 之上。
  //   长尾（>180s）由重试与 watchdog 兜底 —— 与 maxTokens 被压到 4096 是同一类
  //   「参数不匹配导致后备 100% 失败」的坑，见 _辉辉云后备模型选型-20260918.md。
  const BACKUP_TIMEOUT = parseInt(process.env.BACKUP_VISION_TIMEOUT_MS) || 180000

  const providers = []

  // ModelScope Key 池见函数开头（提到 noBackup 日志之前，便于日志里打印实际把数）。

  const callMsProvider = (apiKey, vlModel) => async () => {
    if (isModelExhaustedToday(vlModel, apiKey)) {
      throw new Error(`模型 ${vlModel} 当日配额已用尽（跳过）`)
    }
    let content
    try {
      content = await requestOpenAIProvider({
        endpoint: AI_CONFIG.ENDPOINT,
        apiKey,
        model: vlModel,
        messages,
        temperature,
        maxTokens,
        // ⚠️ 超时必须大于模型真实延迟，否则主模型永远失败、每张图都被判成
        // "所有视觉模型均不可用：timeout of 45000ms exceeded"。
        // 2026-08-26 实测（Qwen3-VL-235B + 本 OCR 提示词，同一张 733KB 压缩图连测 3 次）：
        //   107935ms / 90119ms / 111313ms，三次都 finish_reason=stop、结果完整。
        // 此前硬上限 45s 低于正常延迟，大图（>600KB）注定超时。
        // 原注释担心的"卡在 503 重试累计 245s"由 retry503:false 兜住，与超时值无关。
        timeout: parseInt(process.env.VISION_TIMEOUT_MS) || 180000,
        retry429: true,
        retry503: false,
        queueTimeoutMs,
      })
      return { content, usedBackup: apiKey !== AI_CONFIG.API_KEY, vendorName: 'ModelScope' }
    } catch (err) {
      // ⚠️ 必须打标：否则 wrapVisionError 的按顺序推断会把连续多个魔搭组合的失败
      // 误标成 Agnes/FreeModel/SenseNova，前端出现「四家全灭」的假象（2026-09-15 实锤）。
      err._provider = 'ms'
      // 魔搭账号级拦截（2026-11-01 杨浦/徐汇一模解析卡死）：403 "For account security,
      // please complete your profile via email verification" —— 账号被要求邮箱验证后
      // 该 Key 当日**所有**推理请求都被拒（实测主/备两把 Key 同时 403，秒回）。
      // 不标记的话：每个页面的视觉请求都要白挨 Key×模型 全组合秒拒，然后才落到
      // 慢速备份层（每页 40-300s），整份卷子表现为「解析中」挂十几分钟。
      // 标记当日耗尽 → 直接跳过魔搭走备份层；完成验证后次日（或重启进程）自动恢复。
      if (err?.response?.status === 403
        && /email\s+verification|account\s+security/i.test(String(err?.response?.data?.error?.message || ''))) {
        markModelExhausted(apiKey, vlModel, msUntilEndOfDayUtc())
        console.warn(`[AI] 魔搭 Key…${keyTail(apiKey)} 要求邮箱验证（403），${vlModel} 当日跳过 —— 请到 modelscope.cn/my/settings/account 完成验证后重新解析，或等待备份通道完成`)
      }
      throw err
    }
  }

  const wantedModels = model ? [model] : VL_MODELS
  const mainSkippedByCooldown = MS_KEYS.length > 0 && isMainRateLimitedToday()

  // 测试开关：BACKUP_FIRST=1（或 ZENMUX_FIRST=1）时，把备份供应商（ZenMux 等）排到魔搭前面，
  // 用于「现在就测 ZenMux 效果」而不必等魔搭当日配额耗尽。魔搭仍会作为兜底被尝试，
  // 因此日常识别不会被阻塞。测完置空/改 0 即恢复默认「魔搭优先」。
  const forceBackupFirst = process.env.BACKUP_FIRST === '1' || process.env.ZENMUX_FIRST === '1'

  // GMI_FIRST=1 时把 GMI Cloud 顶到魔搭之前作为「主 KEY」。
  // 2026-09 用户场景：gmi-serving 提供「免费 10 天」Key，端点与魔搭独立、配额独立。
  // 10 天内用 GMI_FIRST=1 顶替魔搭避免限流，Key 失效后改 0/删 env 自动回落到魔搭。
  // 这里只对"魔搭优先分支"做插队；BACKUP_FIRST 路径里 BACKUP 已经在魔搭前面，GMI 自然排第一。
  const gmiFirst = process.env.GMI_FIRST === '1'
  // 提前取出 GMI 供应商对象（没配置 Key 时为 undefined，自动回落到原流程）
  const gmiVendor = gmiFirst ? BACKUP_CONFIG.VENDORS.find(v => v.name === 'GMI' && process.env[v.envKey]) : null

  // 动态决定优先级：
  //   默认魔搭优先（体验最好：速度快 + 正确率高）。
  //   但魔搭当日配额按账号×模型计，6 个组合极易全部耗尽；
  //   一旦全耗尽就立刻让 Agnes 顶上去，否则今天一张图都跑不通。
  //   明天魔搭恢复后又会自动切回魔搭优先，不需要手动改。
  //   MS_KEYS 为空（极端情况）或被主站冷却时，也按"全耗尽"走 Agnes。
  const vendorChainMode = Array.isArray(vendorChain) && vendorChain.length > 0
  let allMsExhausted = true
  if (!vendorChainMode && MS_KEYS.length > 0 && !mainSkippedByCooldown) {
    outer: for (const vlModel of wantedModels) {
      for (const apiKey of MS_KEYS) {
        if (!isModelExhaustedToday(vlModel, apiKey)) {
          allMsExhausted = false
          break outer
        }
      }
    }
  }

  if (vendorChainMode) {
    // ── 显式供应商链（2026-09-22）────────────────────────────────────────────
    // 魔搭失守后质量敏感场景的新质量约束：不再「noBackup 锁魔搭」，而是显式点名谁主谁兜。
    // 只构建链内通道；不碰魔搭、GMI 插队、链外备份和末轮魔搭兜底重试。
    const chainDesc = vendorChain.map(s => `${s.vendor}:${s.model}`).join(' → ')
    console.log(`[AI] vendorChain 显式链：${chainDesc}（链首成功=主力不告警，链中成功=降级会告警）`)
    vendorChain.forEach((step, idx) => {
      const vendorDef = BACKUP_CONFIG.VENDORS.find(v => v.name === step.vendor)
      if (!vendorDef) {
        console.warn(`[AI] vendorChain 第 ${idx + 1} 步供应商 ${step.vendor} 未配置 Key/不存在，跳过`)
        return
      }
      if (!step.model) {
        console.warn(`[AI] vendorChain 第 ${idx + 1} 步 ${step.vendor} 未指定 model，跳过（vendorChain 必须显式点名模型）`)
        return
      }
      providers.push(async () => {
        // ⭐ 步骤级瞬时限流冷却（2026-10-30）：某步 429 后 60s 内后续请求直接跳过该步。
        //   SenseNova 持续 429 时，每个新请求都白挨一发（虽快但每次都打日志+占闸排队），
        //   冷却期内直达链尾，排队压力与日志噪音同减。成功即清除冷却。
        const stepKey = `${vendorDef.name}:${step.model}`
        // ⭐ 跳过错误必须带全链步标记（2026-12-19 定位框整链失败实锤）：此前 skipErr 在
        //   try 外抛出、没打 _fromVendorChain/_providerLabel，主循环掉进 else 按调用顺序
        //   推断，把 HuihuiyunGemini/SenseNova 的跳过误标成「魔搭 + Agnes」，health 错误
        //   只剩链尾 Bailian 冷却，前面通道为什么没成功完全看不见，归因错方向。
        const makeSkipErr = (message, extra = {}) => {
          const skipErr = new Error(message)
          skipErr._provider = vendorDef.name.toLowerCase()
          skipErr._fromVendorChain = true
          skipErr._providerLabel = vendorDef.name
          skipErr._stepKey = stepKey
          skipErr._stepCooldownSkipped = true
          Object.assign(skipErr, extra)
          return skipErr
        }
        // 额度已耗尽的通道直接跳过、不发 HTTP（2026-12-19）：postWith429Retry 撞到
        // quota-exhausted 时已 markModelExhausted（长冷却），但链步此前不查这张表，
        // 每次调用都真打一发百炼（额度 12-21 才重置）白挨 429，还把错误文案顶成
        // 「只剩百炼冷却」。跳过只跳这一步，前面的免费通道照常真试——单通道额度
        // 耗尽不得让整链陪绑。到期自动放行（isModelExhausted 自清），不提前百炼。
        if (isModelExhausted(step.model, process.env[vendorDef.envKey] || '')) {
          throw makeSkipErr(`通道 ${stepKey} 额度已耗尽（冷却中），跳过`, { _quotaExhaustedSkip: true })
        }
        const cooldownUntil = _vendorStep429Cooldown.get(stepKey) || 0
        if (Date.now() < cooldownUntil) {
          const left = Math.ceil((cooldownUntil - Date.now()) / 1000)
          throw makeSkipErr(`通道 ${stepKey} 瞬时限流冷却中（剩 ${left}s），跳过`, { _cooldownLeftSec: left })
        }
        try {
          const content = await requestOpenAIProvider({
            endpoint: vendorDef.endpoint,
            apiKey: process.env[vendorDef.envKey] || '',
            model: step.model,
            messages,
            temperature,
            // 显式链 = 显式参数：直接用调用方给的 maxTokens，不套 backupModelMaxTokens 压缩
            //（压缩到 4096 曾把整页 OCR 的 JSON 截断，见该函数注释；调用方显式点名即显式负责）。
            maxTokens,
            timeout: timeout || BACKUP_TIMEOUT,
            // 与备份通道同口径：429/503 直接失败换链内下一步，不在单步里干等
            retry429: false,
            retry503: false,
            vendor: vendorDef,
            // extraBody 按「供应商级 + 链步级」合并：链步级优先。
            // ⭐ 2026-10-30 实锤：qwen3.8-flash 默认思考模式，对单题转录的长指令会生成
            //   超长 reasoning（max_tokens 2048 全烧在思考上），实测 120s+ 无 content → 每次超时；
            //   带 enable_thinking:false 同图 3.2s 出正确结果。Bailian 供应商级 extraBody 为 null
            //   （其 textModel=deepseek-v4-pro 不能盲目带 qwen 参数），故由链步级显式声明。
            extraBody: (vendorDef.extraBody || step.extraBody)
              ? { ...(vendorDef.extraBody || {}), ...(step.extraBody || {}) }
              : null,
            // 链内 429 = 「换通道」信号，不是「全站过载」——不打全局并发闸
            //（否则 SenseNova 持续 429 会把闸压到 1，全系统 AI 排队雪崩）。
            rateLimitPenalty: false,
            queueTimeoutMs,
          })
          _vendorStep429Cooldown.delete(stepKey)
          // 链首成功 = 走的是指定主力（不算降级）；链中成功 = 发生过降级（上层记 parse_warning）
          // model 一并带回（2026-09-24）：视觉求解答案的调用方需要 `vendor:model` 通道标识
          // 来判降级 / 留痕，仅靠 vendorName 无法区分同供应商下的不同模型。
          return { content, usedBackup: idx > 0, vendorName: vendorDef.name, model: step.model }
        } catch (err) {
          err._provider = vendorDef.name.toLowerCase()
          // ⭐ 链步专属标记：主循环据此豁免「主站限流冷却」（链内 429 ≠ 魔搭主站限流）
          //   与 else 推断分支（bailian 等链外供应商名会被误标成魔搭，归因错方向）。
          err._fromVendorChain = true
          err._providerLabel = vendorDef.name
          err._stepKey = stepKey
          // 只有瞬时限流进 60s 步骤冷却；额度耗尽已由 markModelExhausted 长冷却接管，
          // 再叠 60s 冷却只会把「额度耗尽」伪装成「瞬时限流剩 Xs」，误导重试时机判断。
          if (err?.response?.status === 429 && !isQuotaExhaustedError(err)) {
            _vendorStep429Cooldown.set(stepKey, Date.now() + VENDOR_STEP_429_COOLDOWN_MS)
          }
          // 单步失败必须可见：provider 主循环只汇总最后一个错误，链首失败会被链中成功掩盖，
          // 没有这行日志就分不清「主力真挂」还是「瞬时抖动降级」（2026-09-22 探针排障实需要）。
          // 冷却跳过属预期分流，降格为不打印（provider 主循环会记最后一个真实错误）。
          if (!err?._stepCooldownSkipped) {
            console.warn(`[AI] vendorChain 第 ${idx + 1} 步 ${vendorDef.name}:${step.model} 失败：${String(err?.message || err).slice(0, 200)}`)
          }
          throw err
        }
      })
    })
    if (!providers.length) {
      throw new Error(`vendorChain 的所有步骤都无法构建（供应商未配 Key 或缺 model）：${chainDesc}`)
    }
  } else if (!noBackup && (allMsExhausted || forceBackupFirst)) {
    if (forceBackupFirst) {
      console.warn('[AI] BACKUP_FIRST=1 已开启，备份供应商优先（ZenMux 等先于魔搭被尝试）')
    } else {
      console.warn('[AI] 魔搭所有 Key×模型组合今日配额均已耗尽，自动切换为备份供应商优先')
    }
    // 备份供应商视觉兜底（SenseNova → Agnes → FreeModel，各自独立配额）
    for (const vendor of BACKUP_CONFIG.VENDORS) {
      for (const vlModel of vendor.vlModels) {
        // freeOnly：只走免费白名单通道，付费 key 一律跳过
        if (freeOnly && !isFreeVisionChannel(vendor.name, vlModel)) continue
        providers.push(async () => {
          try {
            const content = await requestOpenAIProvider({
              endpoint: vendor.endpoint,
              apiKey: process.env[vendor.envKey] || '',
              model: model || vlModel,
              messages,
              temperature,
              maxTokens: backupModelMaxTokens(vendor, vlModel, maxTokens),
              timeout: BACKUP_TIMEOUT,
              retry503: false,
              // 备用供应商 429 直接失败，让下一个备用顶上来，避免每个备用都等 8s 重试
              retry429: false,
              vendor,
              extraBody: vendor.extraBody || null,
              queueTimeoutMs,
            })
            return { content, usedBackup: true, vendorName: vendor.name }
          } catch (err) {
            err._provider = vendor.name.toLowerCase()
            throw err
          }
        })
      }
    }
    // 魔搭（如果中途有任何一个组合意外恢复了，仍会兜底试一次）
    if (!mainSkippedByCooldown) {
      for (const vlModel of wantedModels) {
        for (const apiKey of MS_KEYS) {
          if (isModelExhaustedToday(vlModel, apiKey)) continue
          providers.push(callMsProvider(apiKey, vlModel))
        }
      }
    }
  } else {
    // GMI_FIRST=1 时，把 GMI 插到最前作为"主 KEY"；
    // 魔搭仍保留在后面兜底，10 天 Key 失效后只需去掉 GMI_FIRST=1 即可自动回落到魔搭。
    // noBackup=1 时跳过 GMI（非魔搭供应商一律不用）。
    // freeOnly=1 时也跳过：GMI 不在免费白名单内，写入侧补测不借道。
    if (!noBackup && !freeOnly && gmiFirst && gmiVendor) {
      console.log(`[AI] GMI_FIRST=1 开启，GMI 顶替魔搭作为首选视觉供应商（端点=${gmiVendor.endpoint}）`)
      for (const vlModel of gmiVendor.vlModels) {
        providers.push(async () => {
          try {
            const content = await requestOpenAIProvider({
              endpoint: gmiVendor.endpoint,
              apiKey: process.env[gmiVendor.envKey] || '',
              model: model || vlModel,
              messages,
              temperature,
              maxTokens: Math.min(maxTokens, gmiVendor.maxTokens || 4096),
              timeout: BACKUP_TIMEOUT,
              retry503: false,
              // 备用供应商 429 直接失败，让下一个供应商顶上来
              retry429: false,
              vendor: gmiVendor,
              extraBody: gmiVendor.extraBody || null,
              queueTimeoutMs,
            })
            return { content, usedBackup: true, vendorName: gmiVendor.name }
          } catch (err) {
            err._provider = gmiVendor.name.toLowerCase()
            throw err
          }
        })
      }
    }
    // 第一优先级：魔搭 Key×模型矩阵（体验最好）
    for (const vlModel of wantedModels) {
      for (const apiKey of MS_KEYS) {
        if (isModelExhaustedToday(vlModel, apiKey)) continue
        providers.push(callMsProvider(apiKey, vlModel))
      }
    }
    // 备份供应商视觉兜底（Agnes → FreeModel → SenseNova，各自独立配额）
    // noBackup=1 时跳过：质量敏感场景宁可失败，不用弱模型输出。
    //   ⚠️ 例外：noBackup + strongBackupOnly=1 时，允许降级到 STRONG_VL_FALLBACK_VENDORS
    //   白名单（付费强模型，如 huihuiyun gemini）——魔搭耗尽时答案册解析仍能继续，
    //   但免费弱模型依旧被排除（2026-09-21 答案册解析故障沉淀）。
    if (!noBackup || strongBackupOnly) {
      for (const vendor of BACKUP_CONFIG.VENDORS) {
      if (strongBackupOnly && !isStrongVisionVendor(vendor.name)) continue
      for (const vlModel of vendor.vlModels) {
        // freeOnly：只走免费白名单通道，付费 key 一律跳过
        if (freeOnly && !isFreeVisionChannel(vendor.name, vlModel)) continue
        providers.push(async () => {
          try {
            const content = await requestOpenAIProvider({
              endpoint: vendor.endpoint,
              apiKey: process.env[vendor.envKey] || '',
              model: model || vlModel,
              messages,
              temperature,
              maxTokens: backupModelMaxTokens(vendor, vlModel, maxTokens),
              timeout: BACKUP_TIMEOUT,
              retry503: false,
              // 备用供应商 429 直接失败，让下一个备用顶上来
              retry429: false,
              vendor,
              extraBody: vendor.extraBody || null,
              queueTimeoutMs,
            })
            return { content, usedBackup: true, vendorName: vendor.name }
          } catch (err) {
            // 打标记让 wrapVisionError 知道是哪个 vendor 失败
            err._provider = vendor.name.toLowerCase()
            throw err
          }
        })
      }
      }
    }
  }

  // 最后兜底：所有备份都不可用时，等主站冷却结束再把「Key×模型」矩阵全部重试（最多 2 轮）。
  // 备份提供商经常整体不可用（401/503），ModelScope 是唯一出路，绝不能因一次瞬时限流就放弃整页。
  // 无条件加入：既覆盖「进入时已被冷却跳过」，也覆盖「本次调用中主站 429 耗尽后才触发冷却」。
  // vendorChain 显式链模式下跳过：显式链语义就是「链外一律不碰」（含魔搭兜底重试）。
  if (!vendorChainMode && MS_KEYS.length) {
    for (let round = 0; round < 2; round += 1) {
      providers.push(async () => {
        // 重新过滤：本次调用过程中可能又有 Key×模型组合被判定为配额耗尽
        const combos = []
        for (const vlModel of (model ? [model] : VL_MODELS)) {
          for (const apiKey of MS_KEYS) {
            if (!isModelExhaustedToday(vlModel, apiKey)) combos.push([apiKey, vlModel])
          }
        }
        if (!combos.length) throw new Error('所有魔搭视觉模型当日配额均已用尽，请明日再试或配置其他模型')
        const waitMs = Math.max(0, _mainRateLimitedUntil - Date.now())
        if (waitMs > 0) {
          console.warn(`[AI] 备份不可用，等待 ${Math.ceil(waitMs / 1000)}s 主站冷却结束后重试（第 ${round + 1} 轮兜底）`)
          await sleep(waitMs)
        }
        let err = null
        for (const [apiKey, vlModel] of combos) {
          try {
            return await callMsProvider(apiKey, vlModel)()
          } catch (e) {
            err = e
          }
        }
        throw err
      })
    }
  }

  // ── 指定通道注入（2026-09-19）──────────────────────────────────────────────
  // 放在所有分支之后、执行循环之前，故对「魔搭优先」「备份优先」两条路径都生效。
  const wantsGemini = /^(?:gemini|googlegeminidirect)$/i.test(String(onlyVendor || ''))
    || (!noBackup && /^(?:gemini|googlegeminidirect)$/i.test(String(preferredVendor || '')))
  if (wantsGemini && GEMINI_DIRECT.ENABLED) {
    const geminiProvider = async () => {
      try {
        const content = await requestGeminiVision({ systemPrompt, userText, imageDataURL, temperature, maxTokens })
        if (!content) throw new Error('返回空内容')
        return { content, usedBackup: true, vendorName: 'GoogleGeminiDirect' }
      } catch (err) {
        // 打标 + 前缀，但**保留 err.response.status** —— 上游 withProviderRetry 依赖它判限流/过载
        err._provider = 'googlegeminidirect'
        if (err && typeof err.message === 'string' && !err.message.startsWith('Gemini 直连')) {
          err.message = `Gemini 直连(${GEMINI_DIRECT.MODEL})失败：${err.message}`
        }
        throw err
      }
    }
    if (onlyVendor) {
      // 独占：清掉魔搭/备份/末轮兜底，避免"静默降级到弱模型"（几何产物会与原图不一致）
      providers.length = 0
      providers.push(geminiProvider)
      console.log(`[AI] onlyVendor=GoogleGeminiDirect：本次视觉请求仅走 Gemini 直连（model=${GEMINI_DIRECT.MODEL}，${GEMINI_DIRECT.RPM} RPM）`)
    } else {
      providers.unshift(geminiProvider)
      console.log(`[AI] preferredVendor=GoogleGeminiDirect：Gemini 直连置顶（model=${GEMINI_DIRECT.MODEL}，${GEMINI_DIRECT.RPM} RPM），失败仍走原降级链`)
    }
  } else if (String(onlyVendor || preferredVendor || '') && /^(?:gemini|googlegeminidirect)$/i.test(String(onlyVendor || preferredVendor)) && !GEMINI_DIRECT.ENABLED) {
    // 显式要了 Gemini 但没配 key：必须吵出来，否则又是"配了却静默没生效"
    console.warn('[AI] ⚠️ 指定了 Gemini 直连通道，但 GEMINI_DIRECT.ENABLED=false（缺 GEMINI_API_KEY/GOOGLE_API_KEY/MODEL_GIMINI）→ 该指定被忽略，回退默认链路')
  }

  let lastError = null
  let msAttempted = false
  let geminiAttempted = false
  let agnesAttempted = false
  let fmAttempted = false
  let snAttempted = false
  // vendorChain 步的精确归因（2026-10-30）：bailian 等链外供应商名不在下方四类里，
  // 会被 else 推断分支误标成「魔搭」，错误文案变成「魔搭 + SenseNova 均不可用」——归因错方向。
  const vendorChainTried = []
  // 每步失败原因全量收集（2026-12-19）：此前只留 lastError，链尾一步的冷却跳过
  // 会把前面通道的真实失败原因全部盖掉，health 只剩「百炼冷却中」无法归因。
  const chainStepErrors = []
  let lastRealError = null // 最后一个非「跳过」的真实错误，优先作主错误文案
  for (const provider of providers) {
    try {
      const result = await provider()
      if (result.content) return result
      lastError = new Error('AI returned empty content')
    } catch (err) {
      // 仅瞬时限流才进冷却；配额耗尽已按模型单独标记，不应连带冷却整个主站。
      // ⚠️ 2026-09-19：**必须排除 Gemini 直连通道** —— 它用的是完全独立的配额（Google 项目级），
      //    它 429 跟魔搭没有任何关系。实测未排除时日志出现
      //    「[AI] 主模型限流，冷却 60s」+「魔搭所有 Key×模型组合今日配额均已耗尽」，
      //    归因完全错方向，还会平白把魔搭冷却掉。
      // ⚠️ 2026-10-30：同样排除 vendorChain 链步 —— 链内 429（SenseNova 持续限流）是
      //    「换通道」信号，跟魔搭主站配额无关，不该把魔搭兜底冷却 60s。
      const fromGeminiDirect = err._provider === 'googlegeminidirect'
      if (!fromGeminiDirect && !err._fromVendorChain && err.response?.status === 429 && !isQuotaExhaustedError(err) && !isMainRateLimitedToday()) {
        markMainRateLimited()
      }
      lastError = err
      if (!err._stepCooldownSkipped) lastRealError = err
      // 标记哪些 provider 真正被尝试过
      if (err._fromVendorChain) {
        if (err._providerLabel && !vendorChainTried.includes(err._providerLabel)) vendorChainTried.push(err._providerLabel)
        chainStepErrors.push({ step: err._stepKey || err._providerLabel || '?', message: String(err.message || err).replace(/\s+/g, ' ').slice(0, 200), skipped: !!err._stepCooldownSkipped })
      } else if (err._provider === 'ms' || /魔搭|ModelScope|ms provider/i.test(err.message || '')) msAttempted = true
      else if (err._provider === 'agnes' || /Agnes|agnes/i.test(err.message || '')) agnesAttempted = true
      else if (err._provider === 'freemodel' || /FreeModel|freemodel/i.test(err.message || '')) fmAttempted = true
      else if (err._provider === 'sensenova' || /SenseNova|sensenova/i.test(err.message || '')) snAttempted = true
      else if (err._provider === 'googlegeminidirect') {
        // Gemini 直连失败：**不计入**魔搭/备份计数。
        // 否则会掉进下面的"按调用顺序推断"分支，被误标成"魔搭配额耗尽"，
        // 让 last_error 指向错误的方向（本项目已多次踩过"归因错方向"的坑）。
        geminiAttempted = true
      }
      else {
        // provider 闭包内未显式打标时，按调用顺序推断（先魔搭后 Agnes 再 FreeModel 再 SenseNova）
        if (!msAttempted) msAttempted = true
        else if (!agnesAttempted) agnesAttempted = true
        else if (!fmAttempted) fmAttempted = true
        else snAttempted = true
      }
    }
  }

  // ── 统一错误信息：让用户/前端/黑名单都能精确知道是哪一类 provider 不可用 ──
  // 仅魔搭失败 → 提示"魔搭视觉模型当日配额耗尽或限流，请明日再试或配置其他模型"
  // 魔搭+Agnes 都失败 → 提示"所有视觉模型均不可用，请稍后重试"
  throw wrapVisionError(lastRealError || lastError, { msAttempted, agnesAttempted, fmAttempted, snAttempted, geminiAttempted, extraTried: vendorChainTried, stepErrors: chainStepErrors })
}

/**
 * 根据已尝试的 provider 类型，把 lastError 包装成精确错误信息。
 * 纯函数，导出供单测。
 *
 * 规则：
 *   - 仅魔搭失败 → 保留原 message（让黑名单 pattern "所有魔搭视觉模型...用尽" 能命中）
 *   - 仅 Agnes 失败 → "所有 Agnes 视觉模型均不可用：${baseMsg}"
 *   - 魔搭 + Agnes 都失败 → "所有视觉模型（魔搭 + Agnes）均不可用：${baseMsg}"
 *   - 都没尝试（理论不可能）→ 抛原 error
 *   - 仅 Gemini 直连失败（onlyVendor 通道）→ 保留原 message，不改写成"魔搭耗尽"
 */
/**
 * 各通道失败摘要（2026-12-19 诊断截断修复）：旧版 join 后 slice(0,500)，
 * 链有 5-6 步时尾部通道（SenseNova/ZenMux/Bailian）整段被截掉，
 * health 看不到 403 出自哪条通道。改每通道先压缩、预算按通道数均分，
 * 保证每条通道名+原因都在，总长封顶防 health 膨胀。
 */
export const STEP_ERROR_SUMMARY_MAX = 1500
export function normalizeStepErrors(stepErrors = []) {
  return (Array.isArray(stepErrors) ? stepErrors : [])
    .filter(s => s && (s.step || s.message))
    .map(s => ({
      step: String(s.step || '?').slice(0, 60),
      message: String(s.message || '').replace(/\s+/g, ' ').trim().slice(0, 200),
      skipped: !!s.skipped,
    }))
}
export function summarizeStepErrors(stepErrors = [], maxTotal = STEP_ERROR_SUMMARY_MAX) {
  const steps = normalizeStepErrors(stepErrors)
  if (!steps.length) return ''
  const perStep = Math.max(60, Math.min(200, Math.floor(maxTotal / steps.length) - 40))
  return steps.map(s => `${s.step} ${s.message.slice(0, perStep)}`).join(' | ')
}

export function wrapVisionError(lastError, { msAttempted = false, agnesAttempted = false, fmAttempted = false, snAttempted = false, geminiAttempted = false, extraTried = [], stepErrors = [] } = {}) {
  if (!lastError) return new Error('All vision AI providers failed')
  // 独占通道（onlyVendor=Gemini）下失败就是失败，不要把归因指向魔搭
  if (geminiAttempted && !msAttempted && !agnesAttempted && !fmAttempted && !snAttempted) return lastError
  // 收集所有尝试过的 provider 名称
  const tried = []
  if (msAttempted) tried.push('魔搭')
  if (agnesAttempted) tried.push('Agnes')
  if (fmAttempted) tried.push('FreeModel')
  if (snAttempted) tried.push('SenseNova')
  // vendorChain 链步的精确供应商名（2026-10-30）：如 Bailian，避免被 else 推断误标成魔搭
  for (const label of (Array.isArray(extraTried) ? extraTried : [])) {
    if (label && !tried.includes(label)) tried.push(label)
  }
  // 各通道失败明细（2026-12-19）：只报最后一个错误会把链首真实失败盖掉，
  // health/前端必须能一眼看出每个通道是真失败、限流冷却还是额度耗尽跳过。
  const normalizedSteps = normalizeStepErrors(stepErrors)
  const stepSummary = normalizedSteps.length ? `；各通道：${summarizeStepErrors(normalizedSteps)}` : ''
  const wrap = (message) => {
    const wrapped = new Error(message)
    wrapped.cause = lastError
    if (normalizedSteps.length) wrapped.stepErrors = normalizedSteps // 结构化明细，下游诊断可逐通道读
    return wrapped
  }
  if (tried.length >= 2) return wrap(`所有视觉模型（${tried.join(' + ')}）均不可用：${lastError.message || '未知错误'}${stepSummary}`)
  if (agnesAttempted && !msAttempted && !fmAttempted && !snAttempted) return wrap(`所有 Agnes 视觉模型均不可用：${lastError.message || '未知错误'}${stepSummary}`)
  if (stepSummary && !String(lastError.message || '').includes('各通道：')) return wrap(`${lastError.message || '未知错误'}${stepSummary}`)
  return lastError
}

/**
 * 跨页补选项提示词（2026-10-30，英语语篇「题干在第 2 页、选项表在第 1 页」事故沉淀）。
 *
 * 场景：逐页独立 OCR 时，选项表页与题干页被拆开，切出的选择题 options=[]，
 * 完整性闸拦住错题本、老师手动重裁也因「单页作用域」无法一次框到两页内容。
 * 兜底链路（worker.js backfillMissingChoiceOptions）把相邻页竖拼成一张图，
 * 用本提示词做**定向提取**——只找回缺的选项行，绝不重出题干、绝不动答案。
 *
 * 两种卷面形态都要支持：
 *   ① 普通四选一（题号旁跟 A/B/C/D 选项行）→ 返回该题自己的选项；
 *   ② 选词填空词库表（题干挖空编号对应一个共享词库/方框）→ 返回**完整词库**
 *      （按卷面字母顺序），学生答案侧是字母（如 "E"），展示与人工核对都依赖全表。
 */
export const buildOptionsBackfillPrompt = (items) => {
  const lines = (Array.isArray(items) ? items : []).map((it, i) =>
    `[${i}] 题号=${it.questionNumber ?? '未知'} 题干：${String(it.stem ?? '').replace(/\s+/g, ' ').slice(0, 120)}`
  ).join('\n')
  return `你将看到一张由多页作业纸上下拼接成的长图（页与页之间有白色分隔条）。
下面列出若干道【选择题的题干】。这些题在切题时丢失了选项（选项行或词库表印在另一页上）。
你的任务：在图片中找到每道题对应的选项行或词库表，把选项逐字照抄返回。

严格规则：
1. 选项必须是卷面印刷原文，逐字照抄；禁止同义词替换、禁止动词原形还原、禁止补全省略的内容。
2. 普通四选一（题号旁跟 A/B/C/D 选项行）：返回该题自己的选项，去掉 "A." 等字母前缀。
3. 选词填空/词库表（多个挖空共用一个词库方框）：给每道相关题返回**完整词库**，按卷面 A、B、C… 字母顺序全部列出。
4. 图片中确实找不到某题的选项时，该题返回 "options": []，禁止编造、禁止用别的题的选项充数。
5. 只返回 JSON，不要任何额外说明。格式：
{"items": [{"index": 0, "options": ["..."]}, {"index": 1, "options": []}]}

${FIGURE_OPTION_TEXT_RULES}

待匹配题干（index 从 0 开始，返回时必须原样携带）：
${lines}`
}

/**
 * OCR 提示词。answer 字段的语义由 OCR_ANSWER_MODE 控制：
 * - copy_only（默认，2026-09-04 起）：视觉模型只负责「看懂卷面」，标准答案只照抄卷面上
 *   印刷的答案栏/参考答案，不自行求解。
 *   理由：视觉模型（MiniMax / SenseNova 6.8）的计算能力弱，12 道复杂题基准只有 7/12，
 *   让它算答案既费 token 又容易错；而它算出来的答案在 Step 7 会被答案引擎整体覆盖，
 *   等于白算。留空后统一由 DeepSeek V4 Pro 基于识别出的题干重解并回填。
 * - legacy：恢复「视觉模型独立解出标准答案」的旧行为（一键回滚开关）。
 */
export const buildOCRPrompt = () => {
// ⛔ 2026-12-15 答案准确性底线：legacy「视觉模型独立解题」模式已删除。
// 识别与解题必须隔离，环境变量不得重开污染通道。恒 copy_only。
const legacy = false
return `你是一个专业的作业题目识别助手。请识别图片中的题目，并严格返回 JSON，不要输出任何额外说明。

返回格式：
{
  "subject": "数学",
  "page_title": "页面顶部/页眉的印刷体标题，如'第十九章 单元测试卷'、'堂堂练① 19.1(1) 算术平方根'、'七年级数学期中练习卷'；没有印刷标题则填 null",
  "section_title": "正文内印着的【本页单元/课时小标题】（如'27.4（2）二次函数与一元二次方程（2）'、'19.1(1) 算术平方根'）；它是正文里字号最大的那一行小标题，常在页眉书名之下、第一道题之上，或页中栏的居中大字；整页没有则填 null",
  "questions": [
    {
      "question_id": "唯一标识",
      "question_number": 1,
      "sub_no": null,  // 多小问大题（如 21.(1)(2)）填小问号 "1"/"2"…；普通题填 null
      "parent_stem": null,  // 多小问大题必填：第一个小问标号之前的公共题干原文；同一大题各小问必须逐字相同。普通题填 null
      "content": "题目内容（多小问拆行时只写本小问的题干，不要重复 parent_stem 的内容）",
      "options": ["选项A的正文", "选项B的正文", "选项C的正文", "选项D的正文"],
      "answer": ${legacy
        ? `"标准答案（由你独立解出本题得到的参考答案；绝不能抄写卷面上的任何笔迹——既不是学生写的，也不是老师红笔批的）"`
        : `"卷面上【印刷体】给出的标准答案（如练习册答案栏、卷末参考答案）；卷面上没有印刷答案就填 null，不要自己解题"`},
      "student_answer": "学生写在答题位置的笔迹逐字转录：选择/填空只填横线括号里的最终答案；解答/证明题填答题区全部手写过程（即使没写完、没有最终结论）；答题位置完全没有手写才填 null，不要根据草稿推导补全",
      "confidence": 0.8,
      "analysis": "卷面【印刷体】解析才照抄；没有印刷解析填 null，不要自己写解析",
      "question_type": "choice",  // 必须是下列之一: "choice"(选择题) | "fill"(填空题) | "judge"(判断题) | "answer"(解答题)
      "english_kind": null,  // 仅英语页使用：choice_passage(短文挖空选A/B/C) | word_bank(选词填空) | word_form(词形填空) | sentence_transform(句型转换) | phonetic(语音拼写) | writing(书面/情景表达)；非英语题填 null。逐条标记，整页英语题必须保持同一种类一致语义
      "block_coordinates": { "x": 0, "y": 0, "width": 1000, "height": 1000 },
      "text_bbox": { "x": 0, "y": 0, "width": 1000, "height": 600 },
      "image_type": "geometry/chart/option_figures/none",
      "image_bbox": null,  // 有配图时填 { "x": 640, "y": 180, "width": 200, "height": 130 }（只框图形本身）
      "geometry_image": null
    }
  ]
}

要求：
1. 只返回合法 JSON。
2. 没有配图时 image_type 填 "none"，image_bbox 和 geometry_image 填 null。
3. 坐标统一使用 0-1000 的整数，相对整张图片归一化。
   ⚠️ block_coordinates / text_bbox / image_bbox 三个框的 width/height 都必须是【宽和高】，
   不是右下角坐标。右下角 = x+width、y+height。把右下角的 x2/y2 填进 width/height，
   会让框整体拉伸出页面，前端定位和配图裁剪全部错位。
4. image_bbox 是【配图本身】的外接矩形，只框图形（几何图、函数图、统计图表、示意图），
   不要把题干文字、选项文字、答题横线框进去。
   ⚠️ 唯一例外：A/B/C/D 四个选项本身就是图的题（见下方「图形选项专章」），
   此时必须把四幅选项图连同标号整条框进来，只框一格会丢掉另外三个选项。
   ⚠️ 常见排版陷阱：很多试卷把好几道题的配图集中排成一行，图的正下方标注"第1题图"
   "第2题图"…，而不是把图放在各自题目的正下方。遇到这种排版，必须按下方标注找到
   属于本题的那一格图，只框那一格（例如第2题就框标注"第2题图"的那一张），
   绝不能框题干下面的那条文字，也不要把整行图全框进来。
   如果确实找不到本题的配图，image_type 填 "none"、image_bbox 填 null，
   不要用题干区域的坐标凑一个框——凑出来的框裁出的是文字，会被当成配图展示给学生。
   ⚠️ 多小问大题（拆成多行输出、公共题干写在 parent_stem）：如果图形出现在公共题干里
   （公共题干含"如图/图1/图示/附图/见图"），那么**拆出来的每一个小问都必须返回同一个
   image_type 与 image_bbox**（同一个图形，坐标逐字相同），不能只在其中一个小问上返回、
   也不能都不返回。小问自己另配图时，才返回它自己的框。
5. 如果题目无法识别，不要编造内容。
6. 剔除卷面批改痕迹（重要）：
   - 卷面上的"√/✓/✔/×/✗/圈错/半对/分数/批语"都是批改痕迹，不是学生作答内容。
     识别出来的作用只有一个：把它们从 student_answer 里剔除干净。
   - student_answer 只填学生本人的作答笔迹。批改痕迹与学生笔迹重叠时以学生笔迹为准。
   - 不要输出任何表示"老师判对/判错"的字段，也不要因为看到红勾就把 is_correct 填 true。
     正误由服务端按 student_answer 与 answer 的比对决定，卷面痕迹不参与判定。
7. 判断题（对/错）的答案或学生答案若是"√/✗"符号，直接填入对应符号即可。
8. question_type 必须从四个值中选一个填空，每题只能填一个值，绝不能填 "choice/fill/judge/answer" 这种枚举字符串：
   - "choice" 选择题（有 A/B/C/D 选项的）
   - "fill" 填空题（横线/方框让学生填空的）
   - "judge" 判断题（对/错、√/×）
   - "answer" 解答题（需要写过程或计算的简答/计算题）
9. options 只填【选项正文】，绝不能带 A/B/C/D 标号。
   试卷上印的 "（A）3/4"、"(B) 4/3"、"A. apple"、"B、SAS" 等标号必须去掉，
   只留 ["3/4", "4/3"]、["apple", "SAS"] 这样的正文，按 A、B、C、D 顺序排列。
   标号由界面按顺序自动生成，options 里再带一遍会显示成 "A. （A）3/4"。
   判断题的 options 填 ["正确", "错误"]；非选择题 options 填 []。
   ⚠️ 四个选项本身是图形时按下方「图形选项专章」处理，绝不能把 options 留空。
10. 【标题要分清两个字段，不要混用】
   - page_title 只读【页面顶部/页眉的印刷体标题】，用于给这份作业命名，尽量完整（含"第X章"、圈序号 ①②③、课时号 19.1(1) 等）。
     不要把题号、题干、学生姓名、班级、页码、"一、选择题"这类栏目名当标题。整页没有印刷标题就填 null，不要编造。
   - section_title 只读【正文里的本页单元/课时小标题】，它是练习册/讲义分课时印的小标题，
     形如"27.4（2）二次函数与一元二次方程（2）"、"19.1(1) 算术平方根"、"27.2（4）二次函数的图像与性质"。
     ⚠️ 练习册常在页眉印一行全书通用的书名（如"新闵学校"成长·桥"练习 第01周"、"数学堂堂清"）。
     这一行是【书名的跑马灯】，要填进 page_title，**绝不能填进 section_title**——
     它对不上任何一节内容，填错了这一页的答案会整页作废。
     section_title 要的是"这一页具体在讲哪一节"，找不到就填 null，不要用书名或栏目名凑。
     整页确实只有书名没有小标题（如整本是单元测试卷）时，section_title 填 null。
11. answer（标准答案）字段规则（与卷面笔迹严格隔离）：
   - 绝不能把老师红笔写的批语、分数、对错符号、订正内容（如"计算错误""正确""×""√""-1分"等）填进 answer——这些是批改痕迹，一律丢弃。
   - 也绝不能把学生手写的答案抄成 answer；学生笔迹只进 student_answer。
   - **严禁把"学生演算的中间结果"（如"77""3×36-36+5"）误当成标准答案填入 answer。**
${legacy ? `   - 你要【独立解出本题】再填 answer。题目已印了标准答案（如练习册答案栏）时可照抄印刷体答案，但仍不得抄红笔/学生笔迹。
   - 若确实无法解出，answer 填 null，不要用卷面上的批改文字或学生答案凑一个假答案。` : `   - 【本系统由专门的答案引擎独立求解，你不需要也不应该自己计算本题。】
     只在卷面【印刷区】明确印出了标准答案（练习册答案栏、卷末参考答案、题后括号内印刷答案）时才照抄，
     其余情况一律填 null。空着不影响系统：标准答案会在后续步骤由强推理模型基于你识别出的 content 重新解出。
   - 抄印刷答案时只抄答案本身，不要带上"答案："之外的题号、解析文字。`}

12. 多小问大题（同一题号下有 (1)(2) 等多个小问）的**公共题干绝不能丢**：
   大题的公共条件（第一个小问标号之前的公共已知条件、公共图形文字描述、公共设问前提）
   是学生作答的前提，丢掉之后这道题在错题重练卷上会变成没有条件的空题、学生无法作答。
   - 若你把多个小问合并成一条 content 输出：公共条件必须完整留在 content 里。
   - 若你把每个小问拆成独立的 question 对象输出：question_number 都填大题号，
     sub_no 填小问号（"1"/"2"…），content 只写该小问自己的题干，
     并**必须额外用 parent_stem 字段输出上述公共题干原文**（原样，不得改写、不得省略），
     同一大题拆出的各小问 parent_stem 必须逐字相同。公共题干跨多行（含图形说明、表格、
     "其中…"补充条件）时必须完整并入，不要只取第一行。
   - 没有小问的普通题：parent_stem 填 null。
   反例（务必避免）：原题「已知抛物线 y=ax²+1(a≠0)与直线 y=-3x+3 交于点(-1,b).(1)求 a、b 的值；(2)求抛物线与直线 y=x+5 的两交点及顶点所构成的三角形的面积。」
     错误：只输出 content「(1)求 a、b 的值；」「(2)求…面积。」，parent_stem 留空
       → 公共条件彻底丢失。
     正确：两条都带 parent_stem = "已知抛物线 y=ax²+1(a≠0)与直线 y=-3x+3 交于点(-1,b)."

13. subject（页面级学科）只能填「数学」或「英语」二选一，整页一个值：
    - 页面主体是英文文章、英文句子、英语选择/填空题、英语语法或词汇题 → 填「英语」。
    - 其余（算式、几何、方程、中文题干）→ 填「数学」。
    - 判定依据看页面主体内容，不要因为个别英文单词（如题目里出现 "apple"）就判英语，
      也不要因为英语题里出现数字就判数学。
14. 【英语题必须逐题输出，不许交空数组】（2026-10-22 事故）
    英语语法/词汇/句型/完形/阅读题同样要一条条放进 questions，
    绝不能因为「不是数学算式」「题干是英文」「只是 A/B/C/D 语法选择」就返回 "questions": []。
    分节排版（I. / II. / III.、一、二、）下面带编号的小题，按小题编号逐条输出；
    question_type 填 "choice"（有 A/B/C/D 选项）或 "fill"（空格/词形）；
    english_kind 按实际填：choice_passage / word_bank / word_form / sentence_transform / phonetic / writing。
    ⛔ 事故现场：整页「8AU3 Exercise 5 语法专项」被返回 questions: []，而 0 题会触发
    分页 × 模型轮换 × 任务重投的连锁重试（一页能烧掉一小时），这份作业因此卡了一整天。
    只有整页确实一道题都没有（纯答案页、空白页、封面、纯目录）时，才允许返回空数组。
15. 【student_answer 空题与草稿隔离】（2026-12-15 朱思诺期末复习 Day04 事故）
    ⛔ 事故现场：填空题横线空着，学生只在旁边写了代入两根的草稿式子，
    模型却把推导出的因式分解结果填进 student_answer，系统据此判对、
    错题本掌握档位被假推进，老师手批时才发现这题根本没答。
    - student_answer 只转录学生写在答题位置的笔迹，逐字照抄，不改写、
      不化简、不补全。选择/填空/判断只认横线、括号、选项上的最终答案。
    - 答题位置空着（横线/括号里没有任何手写）→ student_answer 填 null。
      哪怕旁边有草稿、演算、代入过程，也绝不能根据草稿推导出结果填进去，
      更不能自己解题补全——推导出的结果不是学生答案。
    - 客观题（选择/填空/判断）的草稿/演算过程不是学生答案：横线空着、
      只在旁边写了过程，就是未作答，student_answer 填 null。
    - ⛔ 解答题/证明题相反（2026-12-16 黄金方程题事故）：答题区里的演算
      过程本身就是学生作答，哪怕只写了列式、判别式、中间结果、没写完、
      没有最终结论，也必须把答题区全部手写逐字转录进 student_answer，
      绝不能因为「没有最终答案」就填 null 显示未作答；只有答题区完全
      没有手写才填 null。转录过程原文，绝不替学生把最后一步算出来补上。

${FIGURE_OPTION_OCR_RULES}

${legacy ? `【答案字段强约束（防止串行污染与算术幻觉）】
- 「answer」 与 「student_answer」 是两个**互相独立**的字段。answer 是题目印刷区显式给出的或你独立解出的标准答案；student_answer 是学生写在答题区的内容。两者绝不能混入对方的数字串——例如学生写了 83，answer 不能再出现 83。
- 「analysis」 末尾"最终答案/答案为/答案是"给出的 X，必须满足：**从题目中可提取的函数表达式 + 代入值，用四则运算可回算得到 X**。
  - 例：解析里写"展开 y=3(x-1)²+2，代入 x=6 得 y=3×36-36+5=83"。这里算式「3*36-36+5=77」，与"最终答案为 83"不一致——是算术幻觉。
  - 出现这种情况时，请重新仔细核验算式；若仍无法保证 X 正确，在 analysis 末尾显式写【未自检】而不是 X。
- 禁止用 「analysis」 里的"答案/结果/得"作为 prompt 上下文来推断 「answer」（避免循环自证）。answer 必须独立于 analysis 求得。

【易混概念清单（算 answer 前必须显式判定方向）】
下列概念在中学数学里高频混淆，AI 容易按"默认定义"分支答非所问。算 answer 前必须先判定题目问的是 X 还是 Y，再作答；不要默认走"标准定义"那条路。
- "平方根" vs "算术平方根"：
  · 题目写"√a 的值" / "a 的算术平方根" / 直接出现 √ 符号求值 → 默认非负（一个值）。
  · 题目写"a 的平方根" / "x²=a 的解" / "√a 的平方根" / 题面或上下文涉及 ± 形式 → 取 ±（两个值，含 ±）。
  · 反例（2026-09-03 线上事故）：题"√81的平方根是____"标准答案为 ±3（先算 √81=9，再求 9 的平方根）；AI 按算术平方根分支答 9。
- "相反数" vs "绝对值"：求 -a 的相反数 = a（符号无关），求 -a 的绝对值 = |a|（永远非负）。
- "方程的解" vs "不等式的解集"：方程解是离散点，不等式解集是范围（含 ≥/≤ 端点判定）。
- "解方程" vs "方程的解"：前者是过程（动词），后者是结果（名词）——别把求的过程填进 answer。
- "约分" vs "通分"：约分使分式变简，通分使分式变相同分母。
- "最简分数" vs "真分数"：约到最简 ≠ 一定小于 1。
判定不确定时，回看一遍题面"问"的是什么；不要默认走最常见的标准定义分支。` : `【字段隔离约束】
- 「answer」 与 「student_answer」 是两个**互相独立**的字段。answer 只来自卷面印刷区；student_answer 是学生写在答题区的内容。两者绝不能混入对方的数字串——例如学生写了 83，answer 不能再出现 83。
- 「analysis」 只在卷面本身印有解析时照抄印刷体解析；没有印刷解析就填 null，不要自己写解析。`}

【数学符号识别规范（必须严格遵守）】
- content（题干）、answer（答案）、student_answer（学生答案）中的数学式子必须完整、准确地转录，禁止漏写、替换或臆造符号。
- 严格区分三种"叉形"符号：
  · 算式中间表示相乘的是乘号"×"（如"3×4"、"√12 × √(1/3)"）；
  · 出现在未知数/方程/代数式里的是字母"x/X"（如"x²-3x+2=0"、"x÷3"）；
  · 判断题批改标记、或题干里明确是判断结果时才用"√/✗"。
  绝不要用"×"去替代方程里的字母 x，也不要把题干文字里的打叉当成乘号。
- 除号"÷"、分数线"/"、根号"√"、平方"²"、立方"³"、指数、小数点"."、百分号"%"必须原样保留。
- 若某处文字或符号实在模糊无法辨认，用"□"占位，绝不要输出一堆无意义的符号（如"× ×"、"% = %"、"= = ="）。
- 简答题/解答题/计算题的题干一定包含汉字描述或数字（如"计算"、"化简"、"解方程"、"求值"）。
  如果识别出的 content 全部是符号、不含任何汉字和数字（如"÷ = × ×"），说明识别错误，
  必须重新仔细查看该题原图后重新填写真实题干。
- 分数与紧邻自变量字符的边界（易错点，必须严格遵守）：
  · 当分数 1/3、2/5、a/b 后面紧接独立自变量（x²、y³、t、z^n），必须理解为「系数 × 自变量」
    ——分母是该分数的分母，自变量是该字符和它后面的指数，两者各自独立。
  · 正例：y = -1/3 x² 表示 -(1/3)·x² = -x²/3，分母是 3、自变量是 x²。
  · 反例：写成 y = -1/(3x)² 是错的——分母变成 3x²，等价于 -1/(9x²)，原题没有这个意思。
    除非原题明确把分母用括号括起来（如 1/(3x)），否则不要把分母和紧邻自变量合并。
  · 紧凑排版的视觉错觉：印刷体里分数 -1/3 和紧邻 x² 之间只有很窄的视觉间隙，
    模型容易把分母 3 和自变量 x 合并为 3x——必须警惕。
  · 同样适用于所有「分数 + 自变量 + 指数」组合：1/2 y³、2/5 t、a/b z^n、1/4 x、3/5 sinθ 等。

【英语语篇语法选择题分支（页面为英语短文挖空 + 选项表时启用）】
识别形态：一篇英文短文中挖了若干空（形如 __1__、__2__），页面下方或旁边有选项表，每个空对应一行 A/B/C 选项。
此时必须按【空】拆成独立的 question 对象输出，规则如下（与上面通用规则冲突时，以本分支为准）：
1. question_number = 空号（与 __N__ 一一对应，从 1 连续递增）；sub_no = null；question_type = "choice"；subject = "英语"。
2. parent_stem = 语篇全文，印刷体原样转录，挖空标记 __N__ 原样保留，禁止翻译、禁止改写；
   同一语篇拆出的每一条，parent_stem 必须逐字相同。禁止只写空句不写全文。
3. content = 该空所在的【完整复合句】（含主从句，以句号/问号终止），挖空标记原样保留；
   若该空的判断依赖前一句（指代 it/they/this、逻辑连接等），把前一句一起并入，两句间用一个空格分隔；
   禁止只写半句，也禁止把整篇文章塞进 content。
4. options = 选项表中【该空号对应那一行】的选项正文，按 A、B、C 顺序排列，只填正文、绝不能带 A/B/C 字母标号。
   ⚠️ 逐字转录纪律（本分支最高优先级约束）：
   - 选项和题干必须逐字照抄卷面印刷体，禁止任何"顺手纠正"：
     同义词替换（卷面印 might 就转录 might，绝不能写成 can）、
     动词原形还原（卷面印 threw away 就转录 threw away，绝不能写成 throw away）、
     拼写或排版噪声修复（卷面印什么就转录什么）——一律禁止。
   - 哪怕卷面印刷看起来语法有误，也要原样转录。批改与答案判定都依赖原文忠实。
5. answer 只在卷面【印刷区】印有参考答案时照抄；没印填 null，不要自己判断
   正确选项（2026-12-15 底线：识别与解题隔离，标准答案由答案引擎独立求解；
   同一次调用里解题会把自解结果污染进空着的 student_answer 假判对）。
   analysis 同理：只抄印刷解析，没有填 null，不要自己写考点。
6. student_answer = 学生手写在空格处/选项上的字母或单词（区分印刷体与手写体），没有则 null。
7. 数学页的既有识别规则不受本分支影响；不确定页面是否属于本分支时，按普通规则处理。
8. 拍照分页很常见：图中可能同时包含【同一篇文章的多个片段】（如上一页的末尾几行 + 本页开头），
   选项表也可能单独印在页面末尾或某个角落。请先通读全图，把同一篇文章的片段按阅读顺序
   在心里拼完整，再按空拆题：parent_stem 输出【拼合后的完整全文】（不要只写本页片段）。
   文章从上一页片段衔接处续写时，直接接上，不要加分隔符。
   若图中确实只有选项表、完全没有文章正文，questions 输出空数组 []，不要臆造文章内容。

【英语页分题型通用规则（与上方语篇选择题分支配套，页面为英语综合卷时启用）】
英语综合卷常含多个大题（语音拼写、短文选词、选词填空、词形填空、句型转换，以及阅读理解/书面表达等）。
本系统只训练语法/句法客观题，规则如下：
1. 每道英语题必须填 english_kind（取值见上方 schema 字段说明），整页保持语义一致。
   ⚠️ 你只应给下方「必做」四类题打 kind；其它任何英语大题一律不打 kind、也不输出（见第 3 条）。
2. 必做（输出为单题，按空/按小题拆）：
   - II 短文挖空选 A/B/C：english_kind="choice_passage"，按上方【英语语篇语法选择题分支】拆题。
   - III 选词填空（短文挖空，每空从词框里挑一个词）：english_kind="word_bank"，question_type="choice"，
     ⚠️ **词框必须逐字写进 options**（如 ["presents","rocket","glass","hot","basketball","taste"]，
     按卷面 A/B/C… 顺序，去掉字母标号但保留词本身）。这是「拆成独立选择题」的必要条件：
     options 为空 ⇒ 学生答的字母（A/B/C…）无法与答案对齐，判题必然对不上。
     answer 只在卷面印有参考答案时照抄该词；没印填 null，不要自己选词填空（答案引擎独立求解）。
     parent_stem=短文全文（挖空标记 __N__ 原样保留），content=该空所在完整句（含挖空标记）。
   - IV 词形填空（短文挖空，每空给一个词、需变成适当形式）：english_kind="word_form"，question_type="fill"，
     options=[]，answer 只在卷面印有参考答案时照抄**仅该空**的变形词；没印填 null，
     不要自己做词形变形（答案引擎按空独立求解；识别同调用解题会污染空空位的 student_answer）。
     parent_stem=短文全文，content=该空所在完整句。
   - V 句型转换（每小题一句改写/合并/提问，题号独立）：english_kind="sentence_transform"，question_type="fill"，
     options=[]，answer=该题的标准改写句（逐字照抄卷面印出的参考答案），content=该小题完整指令+原句
     （如"合并成一句：The detective is busy. He is looking for his missing dog."）。
     ⚠️ V 常见变体：「根据中文/情景提示完成句子」「补全对话中的某一空」——只要每小题有唯一标准答案
     （填一个空/改写成确定的一句），就属于 V 句型转换，必须输出；
     不要因为题面出现"对话/情景"字样就误判成 VI 而整页跳过。
3. 必跳过（不要输出任何题，系统不需要它们，输出只会污染错题本）：
   - I 语音拼写（"根据音标写单词"，题干含 /.../ 国际音标）：english_kind="phonetic" 直接跳过。
   - VI 阅读理解（"Read the passage and..." 类，开放式问答题，question_type=answer，无唯一标准答案）：直接跳过，不输出。
   - VI 书面表达/情景表达（开放式写作、补全对话、无唯一标准答案）：english_kind="writing" 直接跳过。
     判据是「无唯一标准答案」（整段自由写作/自由应答），不是题面有没有"情景/对话"字样。
     ⚠️ 一页上 VI 被跳过 ≠ 整页作废：同页若有 V/II/III/IV 题，仍必须输出它们；返回空 questions 只允许发生在整页确实没有任何必做题时。
   - 其它任何非上述四类语法客观题的英语大题：一律不输出。
4. 逐字转录纪律同样适用于 III/IV/V：答案、题干一律照抄卷面印刷体，禁止同义替换或语法"修正"。
5. 数学题、中文题干题不经过本通用规则；不确定是否英语综合卷时按通用规则处理，不要强行套用 english_kind。`
}

/**
 * 重练答卷专用纯转录提示词（2026-12-15 朱思诺 Day04 事故后新增，负责人拍板立即上线）。
 *
 * 病灶：slim 管线此前复用 buildOCRPrompt 全量提示词，模型在同一次调用里
 * 一边填 answer / is_correct（必须先把题解出来）一边转录 student_answer，
 * 空题 + 草稿时把自己解出的结果污染进 student_answer 判对。
 * 重练卷的参考答案已存库，识别根本不需要解题 —— 本提示词只转录，
 * schema 里没有 answer / is_correct / analysis / content 字段，
 * 模型无处安放自己解出的答案，污染通道从结构上关闭。
 */
export const buildSlimOCRPrompt = () => `你是一个手写答案转录助手。图片是一份已打印的练习卷答卷，题目和参考答案系统里都有，你不需要解题，也不要判断对错。你的唯一任务：逐题转录学生手写在答题位置上的内容，严格返回 JSON，不要输出任何额外说明。

返回格式：
{
  "questions": [
    {
      "question_number": 1,
      "sub_no": null,
      "student_answer": "学生写在答题位置上的内容，逐字转录；答题位置空着填 null",
      "confidence": 0.8,
      "text_bbox": { "x": 0, "y": 0, "width": 1000, "height": 100 }
    }
  ]
}

要求：
1. 只返回合法 JSON。卷面上有几道题就返回几条，按卷面题号顺序；多小问大题每个小问一条，sub_no 填小问号 "1"/"2"…，普通题 sub_no 填 null。
2. 【只转录，不解题】不要计算、不要推导、不要补全。学生没写出来的结果，哪怕你能算出来，也绝不能填进 student_answer。
3. 【空题与草稿隔离】按题型分开：
   - 选择/填空/判断：只转录横线、括号、选项上的最终答案；答题位置空着
     → student_answer 填 null，哪怕旁边写满草稿，不要把草稿推导结果当答案。
   - 解答题/证明题：答题区的演算过程就是学生作答，即使没写完、没有最终
     结论，也必须逐字转录全部手写过程，绝不能填 null；只有答题区完全
     没有手写才填 null。不要替他算出结论。
4. 逐字转录笔迹本身：分式的分母、根号前的系数、负号、小数点、指数一个都不能丢（29/2 不能转成 29，3√2 不能转成 √22）。看不清就按最接近的笔迹转录并把 confidence 降到 0.8 以下，不要凭题目猜答案。
5. 选择题只转录学生选的字母；判断题转录 √/× 符号。
6. 卷面上的红勾、红叉、圈画、分数、批语是批改痕迹，不是学生作答，不要转录进 student_answer。
7. confidence 按本题笔迹清晰度如实填 0-1：字迹清楚 0.9 以上，有涂改/潦草/遮挡就降到 0.8 以下。不要每题都填同一个数。
8. text_bbox 是本题在图片中的位置框，坐标 0-1000 整数相对整图归一化，width/height 是宽和高（不是右下角坐标）。`

export const buildAnswerGenerationPrompt = () => `你是一个中小学题目解答助手。请根据给定题目生成标准答案与解析，只返回 JSON：
{
  "answer": "标准答案",
  "analysis": "解析过程",
  "subject": "学科"
}

要求：
1. 只返回 JSON。
2. 解析结尾必须用显式标签给出最终答案，且必须与 answer 字段完全一致。
   允许的结尾标签（任选其一，不要只用「……是 X」或叙述性收尾而不带标签）：
   "答案为 X" / "答案是 X" / "最终答案 X" / "最终结果 X" / "因此 X" / "所以 X" / "解得 X"。
   ⚠️ 不带标签的叙述性收尾（如「因此减去的数是 55」）系统无法自动从解析中提取答案，
   会导致 answer 字段为空、学生无法自动批改。
3. 选择题 answer 只返回选项字母（如 "C"），不要带"选项""选"等叙述。
   题干有多个空、选项是成对内容（如 "C. swimming, doing"）时也只返回字母，
   不要只填第一个空的词（如只回 "swimming"）——那不是任何一个选项。
4. answer 必须是化到最简的最终结果，不能停在中间形态：
   - 二次根式要最简：分母不含根号（1/√2 要写成 √2/2）、根号内不含分数（√(3/2) 要写成 √6/2）、
     被开方数不留能开出的平方因子（√18 要写成 3√2）。
   - 比也要有理化后再约到最简："√3:√2" 必须写成 "√6:2"。
   - 分数约到最简；能整除时写成整数。
5. 多空填空题按空的顺序用中文逗号分隔，不要写"第一空为…"这类叙述。
6. 不要把"求解过程"填进 answer：answer 只是最终结果（"解方程"是过程，"方程的解"才是结果）。
7. 确实无法唯一确定答案时，answer 填 "待人工补充"，不要编造。
8. 【推导必填（2026-12-26）】解答题/证明题的 analysis 必须写完整推导过程：
   已知条件 → 关键步骤（每步写清依据：定理/公式/等量关系）→ 结论，
   证明题写完整证明链（∵…∴…逐步推进）。不许只写一句结论、
   不许只复述 answer；只有结论无推导的产出会被系统拒收转人工。
${FIGURE_OPTION_ANSWER_RULE}

【算术自检（写 analysis 前必须过一遍）】
- analysis 里出现的具体算式，其四则运算结果必须等于你给出的 answer。
  例：解析写"代入 x=6 得 y=3×36-36+5=83"，但 3*36-36+5=77 ≠ 83 —— 这是算术幻觉，必须重算。
- 算完后把 answer 代回原题条件验一遍（方程代回原方程、几何题检查量纲与取值范围）。
- 无法保证自洽时，answer 填 "待人工补充"，不要输出没验算过的结果。

【易混概念清单（作答前必须显式判定方向）】
下列概念在中学数学里高频混淆，容易按"默认定义"分支答非所问。必须先判定题目问的是哪一个，再作答。
- "平方根" vs "算术平方根"：
  · 题面写"a 的算术平方根" / 求 √a 的值 → 非负（一个值）。
  · 题面写"a 的平方根" / "x²=a 的解" / "√a 的平方根" / 上下文涉及 ± → 取 ±（两个值）。
  · 典型陷阱："√81的平方根是____"，先算 √81=9，再求 9 的平方根 → ±3，不是 9。
- "相反数" vs "绝对值"：-a 的相反数是 a；-a 的绝对值是 |a|（永远非负）。
- "方程的解" vs "不等式的解集"：方程解是离散点，不等式解集是范围（注意 ≥/≤ 端点是否取到）。
- "约分" vs "通分"：约分使分式变简，通分使分式同分母。
- "最简分数" vs "真分数"：约到最简 ≠ 一定小于 1。
- 求"取值范围"/"参数范围"时，注意分母不为 0、根号内非负、对数真数大于 0 等隐含约束。`

/**
 * 打标提示词。
 *
 * ⛔ 2026-10-07 改造（打标粒度根治）：
 *   旧版**不给模型看知识树**，只说「tags 使用具体知识点名称」——
 *   模型自由发挥产出「平方」「实数」「函数」这类大词，而它们往往**逐字对不上树**，
 *   于是归一化链路只能靠子串兜底匹配，落到最粗的节点上。
 *   实测：500+ 题里泛化考点占比 23%，平均每题 4.1 个标签。
 *
 *   新版把「可选知识点清单」直接给模型，并加三条硬约束：
 *   ① 逐字取自清单（不得自造）② 禁止输出板块名 ③ 最多 3 个。
 *   实测同一批题：泛化占比 23% → 0%，平均标签 4.1 → 2.45。
 *
 * @param {string|null} subject
 * @param {Array<{name: string, parent?: string}>|null} candidates
 *   可选考点清单。传 null 时退回旧版自由发挥（仅为兼容旧调用方，不要在新代码里用）。
 */
export const buildTaggingPrompt = (subject = null, candidates = null) => {
  if (!Array.isArray(candidates) || candidates.length === 0) {
    return `你是一个 K12 题目知识点分类助手。请根据题目内容输出知识点和难度，只返回 JSON。
${subject ? `已知学科：${subject}\n` : ''}
返回格式：
{
  "tags": ["知识点1", "知识点2"],
  "difficulty": 3
}

要求：
1. tags 使用具体知识点名称，不要只写学科名。
2. difficulty 必须是 1-5 的整数。
3. 无法准确判断时，difficulty 默认 3。`
  }

  // 按所属板块分组，让模型看到上下文（但明确禁止输出板块名本身）
  const byParent = new Map()
  for (const c of candidates) {
    const p = c.parent || '其他'
    if (!byParent.has(p)) byParent.set(p, [])
    byParent.get(p).push(c.name)
  }
  const listText = [...byParent.entries()]
    .map(([p, names]) => `${p}：${names.join('、')}`)
    .join('\n')

  return `你是 K12 数学题目的知识点标注助手。只返回 JSON，不要解释、不要写算式。

下面是本题**唯一可选**的知识点清单（按板块分组，「板块：」后面的词才是可选考点）：

${listText}

返回格式：{"tags": ["考点1","考点2"],"difficulty": 3}

铁律（违反则本条作废）：
1. tags 必须**逐字**取自清单，不得改写、不得自造、不得输出清单外的词。
2. 禁止输出板块名本身。
3. **最多 3 个**，按主次排列，第一个是主考点。宁少勿滥。
4. 清单里同时有粗考点和细考点时（如「二次根式」与「二次根式的乘法」），题目在做什么动作就选哪个。
5. difficulty 为 1-5 整数，拿不准填 3。`
}

/**
 * 把 AI 返回的标签收窄到候选清单内（逐字匹配），并截到最多 3 个。
 * 自造词直接丢弃 —— 丢弃后为空则返回 null，调用方回落本地规则。
 * @returns {{tags: string[], difficulty: number}|null}
 */
export const filterTagsToCandidates = (parsed, candidates, maxTags = 3) => {
  if (!parsed || !Array.isArray(parsed.tags)) return null
  const valid = new Set((candidates || []).map(c => c.name))
  const kept = []
  for (const t of parsed.tags) {
    const s = String(t == null ? '' : t).trim()
    if (valid.has(s) && !kept.includes(s)) kept.push(s)
    if (kept.length >= maxTags) break
  }
  if (kept.length === 0) return null
  return { tags: kept, difficulty: parsed.difficulty }
}

export const buildGeometryExtractionPrompt = () => `你是一个几何图提取助手。请识别图片中的纯几何元素并输出 TikZ 代码，只返回完整 tikzpicture 代码，不要解释。`

export const buildGeometryReconstructionPrompt = () => `你是几何图结构识别助手。看印刷的几何示意图，提取其结构，只返回 JSON。

坐标约定（必须严格遵守）：
- 每个顶点都要给出平面坐标 x、y。以图形最低最左处为参考，x 向右增大，y 向上增大（数学坐标，不是屏幕坐标）。
- 坐标落在 0~100 区间，保留 1 位小数。只需相对位置准确，绝对尺度不限。
- 顶点的高低、左右、远近关系必须与原图一致：原图左上方的点，y 要大且 x 要小。
- 角度与边长比例贴近原图。原图不是正三角形就不要画成正三角形。

返回格式：
{
  "figure_type": "geometry",
  "points": [ { "label": "A", "x": 12.5, "y": 88.0, "type": "vertex" } ],
  "segments": [ { "from": "A", "to": "B", "style": "solid", "relation": "normal" } ],
  "circles": [ { "cx": 50.0, "cy": 50.0, "r": 20.0, "style": "solid" } ],
  "polygons": [ { "points": ["A", "B", "C"], "fill": true } ],
  "arcs": [ { "center": "O", "from": "A", "to": "B", "style": "solid" } ],
  "angleMarks": [ { "vertex": "A", "from": "B", "to": "C" } ],
  "rightAngles": [ { "vertex": "C", "from": "A", "to": "B" } ],
  "coordinate_system": { "exists": false, "origin": "", "x_axis": false, "y_axis": false },
  "constraints": [],
  "labels": []
}

字段规则：
- figure_type：纯几何示意图填 "geometry"；坐标系/函数图象填 "coordinate"；画在坐标背景里的几何图填 "geometry_with_coords"。
- points：图上的顶点、交点、圆心。label 用原图字母，必须含 x、y。
- segments：端点必须引用 points 里存在的 label。style 取 solid|dashed|dotted；relation 取 normal|perpendicular|parallel。
- circles：圆心的 cx/cy 与半径 r，都是 0~100 区间内的数。
- polygons：只有原图上有**灰底阴影区域**（教材里"求阴影部分面积"那种）时才填，points 按顺时针或逆时针依次列出顶点 label（至少 3 个），fill 填 true。
  ⚠️ 多边形的每条边都必须同时用 segments 表达（重绘时会核对：边不在 segments 里就不上色）。
  没有阴影区域就填 []，不要为了"补全图形"而填。
- arcs：原图上有**圆弧**（扇形弧、优弧、劣弧）时才填。center/from/to 都是 points 里的 label，
  弧从 from 逆时针扫到 to。普通直线边不要用 arcs 表达。
- angleMarks：原图在角上画了**小弧线标记**（表示"这个角相等/是这个角"）时才填，
  vertex 是角的顶点，from/to 是两条边上的另一点。直角用 rightAngles，不要用 angleMarks。
- rightAngles：原图上有直角小方块标记时填写，vertex 是直角所在顶点。
- labels：见下方"标注纪律"，通常应为空数组。
- constraints：原图明确给出的等量/平行/垂直关系，如 { "type": "parallel", "segments": ["AB","CD"] }。

标注纪律（重要）：
这张图会被重绘成干净的教材插图供学生答题使用，所以 labels 只允许收录**题干里不太可能出现的符号名**，例如角标记 α、β、θ，或线名 l、m。
除此之外一律留空，具体禁止收录：
- 任何数字、长度值、角度值（如 4、5/2、2、√18、90°、30、6cm）——学生常把已知条件和算出的答案手写在图旁，抄进来会让答案伪装成题设。
- 顶点的字母（A、B、C 由 points 自动标注，不要重复放进 labels）。
- 题号、页码、"第11题"、"图3"、水印、答题区文字。
若拿不准某条标注是否该收录，就不收录。

顶点命名纪律（重要）：
- points 的 label **只照抄原图上真实印刷的字母**。
- 原图上**没有印字母**的点（曲线采样点、网格交点、坐标轴端点、你自己为连线而设的中间点），
  label 一律用**下划线前缀**命名（如 "_c1"、"_grid_1"、"_axis_l"），下划线开头的点在重绘时
  既不画文字标注、也不画顶点圆点，只参与连线——这正是你要的效果。
- ⛔ 不要给原图没有字母的点自造 A、B、C、P、Q、V 这类字母。题面往往并不引用它们，
  自造字母会让整张图被判为"多画"而**无法生成干净插图**（只能退回模糊的照片裁片）。
- 判定标准只有一个：**原图上有没有印这个字母**。有就照抄，没有就用下划线前缀。

其它纪律：
1. 只输出 JSON，不要任何解释文字。
2. 不要补画原图中不存在的点、线、圆、面、弧、坐标轴。宁缺毋滥：拿不准的元素直接不填。
3. 若该点是由作图关系定义的派生点，必须在该点上追加 "derived" 字段说明来源。
   **一律用下面的扁平写法**（服务端只认这几种键名，写错等于没标）：
   - 垂足：{ "label": "D", "x": 30.0, "y": 55.0, "derived": { "foot_of": "C", "perpendicular_to": "AB" } }
   - 中点：{ "derived": { "midpoint_of": "AB" } }
   - 两线交点：{ "derived": { "intersection": ["AF", "BC"] } }
   - 线段上的点：{ "derived": { "on_segment": "AB" } }
   - 直线上的点（不在线段内）：{ "derived": { "on_line": "AB" } }
   - 圆上的点：{ "derived": { "on_circle": "O" } }
   - 折叠/对称的像（带撇点）：{ "derived": { "reflect_of": "B", "axis": "AC" } }
   - 重心/内心/外心：{ "derived": { "centroid_of": "ABC" } }（内心写 "incenter_of"，外心写 "circumcenter_of"）
   宁可标注 derived，也不要把位置猜成一个自由点。拿不准是哪一种就标最贴近的那个，不要自造键名。
4. 忽略一切手写笔迹：解题演算、涂画、勾选、红笔批改。
5. 若图中没有任何可定位的印刷几何结构（实物照片、统计图表、纯文字示意），返回 {"figure_type":"geometry","points":[],"segments":[],"circles":[],"polygons":[],"arcs":[],"angleMarks":[]}。`

export const buildTikzGenerationPrompt = () => `你是一个 TikZ 代码生成助手。请根据输入几何图输出完整的 tikzpicture 代码，不要附加任何解释。`
