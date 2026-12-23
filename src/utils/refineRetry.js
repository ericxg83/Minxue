// 定位框量框失败的自动重试节奏（2026-12-21 夜间队列①）。
//
// 背景：老师 2026-12-20 截图报陈昊煜 Day07 卷线框要等几分钟才出现、页面无任何
// 生成中/失败提示。实测常数：正常缓存秒级、现场量约 5 秒；失败路径单请求前端
// 超时 210 秒、后端最多 4 测上限 170 秒，旧逻辑失败后每 ≥15 秒重试最多 20 次且
// 界面不显示原因/次数，最坏连环等 12-23 分钟老师都不知道发生了什么。
//
// 新节奏：前 3 次照常（等后端 retryAfterMs 冷却结束，最短 15 秒）；之后拉长间隔
// （60 秒 → 120 秒）少打通道；自动重试总上限 10 次（总窗口与旧 20 次相近、请求
// 数减半），到顶停自动重试，界面给手动「重新量框」按钮。
export const REFINE_MAX_AUTO_RETRIES = 10

/**
 * 第 attempt 次自动重试（1 起）前应等待的毫秒数。
 * @param {number} attempt 即将进行的重试序号（1 = 第一次重试）
 * @param {number|null} retryAfterMs 后端给的冷却剩余毫秒（通道限流等），可空
 */
export function refineRetryDelayMs(attempt, retryAfterMs) {
  const n = Math.max(1, Math.floor(Number(attempt) || 1))
  const floor = n <= 3 ? 15_000 : n <= 6 ? 60_000 : 120_000
  const backend = Number(retryAfterMs) || 0
  return Math.max(floor, backend)
}

/** 还能不能自动重试：已失败次数 < 上限 */
export function refineCanAutoRetry(failedCount) {
  return (Number(failedCount) || 0) < REFINE_MAX_AUTO_RETRIES
}

/**
 * 同一页量框已失败时，普通进入（切题/切页回来）要不要等重试节奏、不立刻重测。
 * 2026-12-24 实测：谭轶轩《期末复习Day02》量框失败后切题又立刻触发整轮
 * 约1分钟重测，绕过 15/60/120 秒间隔连环打通道。规则：下次重试时刻未到
 * 或已到顶停自动重试（nextRetryAt=null）都等——前者由定时器到点触发，
 * 后者只许老师点「重新量框」手动再来；定时器到点那次 nextRetryAt 已过期，放行。
 */
export function refineShouldWaitForRetry({ status, nextRetryAt, now = Date.now() } = {}) {
  if (status !== 'error') return false
  if (nextRetryAt == null) return true
  return Number(nextRetryAt) > now
}
