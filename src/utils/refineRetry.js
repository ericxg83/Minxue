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
