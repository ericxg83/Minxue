/**
 * 带宽降级开关（2026-12-30 降耗预案，用户采纳每日主动学习第4条）。
 * Render 免费带宽 / Neon 传输用量到 80% 时，在 Render 后台设
 * BANDWIDTH_DEGRADED=1 并重启：各 sweep 巡检间隔自动拉长 4 倍，
 * 保批改主链路；用量回落删掉该变量重启即恢复。判题逻辑不动。
 * SWEEP_INTERVAL_FACTOR 可显式覆盖倍数（1–12）。
 */
export function sweepIntervalMs(baseMs, env = process.env) {
  const explicit = Number(env.SWEEP_INTERVAL_FACTOR)
  const factor = Number.isFinite(explicit) && explicit >= 1
    ? Math.min(12, explicit)
    : (env.BANDWIDTH_DEGRADED === '1' ? 4 : 1)
  return Math.round(baseMs * factor)
}
