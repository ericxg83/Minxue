// 三开关执行（2026-12-28 老师拍板）：1停每日复习计划、2冻结旧错题池可执行；
// 3清停滞队列暂时不改（今日学生上传答卷，停滞卷保持可上传批改）——本模块绝不碰 generated_exams。
// 一次性语义：开关落库后永不重跑，之后新增错题不会被误冻；冻结只打 pool_status 标记，数据全保留。
// 回滚：diag_switches 删 daily_review_stopped/old_pool_frozen 两行 +
//       UPDATE wrong_questions SET pool_status='active' WHERE pool_status='frozen'（仅回滚本次冻结时执行）。
import { query, TABLES } from '../config/neon.js'

export async function executeApprovedDiagnosisSwitches({ q = query, now = () => new Date().toISOString() } = {}) {
  const { rows } = await q(
    `SELECT key, value FROM diag_switches WHERE key IN ('daily_review_stopped','old_pool_frozen')`
  )
  const byKey = Object.fromEntries(rows.map(r => [r.key, r.value]))
  const result = { dailyReviewStopped: !!byKey.daily_review_stopped?.stopped, oldPoolFrozen: !!byKey.old_pool_frozen?.frozen, frozenCount: byKey.old_pool_frozen?.count ?? null, executed: [] }

  if (!result.dailyReviewStopped) {
    await q(
      `INSERT INTO diag_switches (key, value, updated_at) VALUES ('daily_review_stopped', $1, NOW())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
      [JSON.stringify({ stopped: true, at: now(), approvedBy: 'teacher-2026-12-28' })]
    )
    result.dailyReviewStopped = true
    result.executed.push('stop-daily-review')
  }

  if (!result.oldPoolFrozen) {
    const upd = await q(
      `UPDATE ${TABLES.WRONG_QUESTIONS} SET pool_status = 'frozen'
        WHERE status = 'pending' AND COALESCE(pool_status,'active') = 'active'`
    )
    const count = upd.rowCount ?? 0
    await q(
      `INSERT INTO diag_switches (key, value, updated_at) VALUES ('old_pool_frozen', $1, NOW())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
      [JSON.stringify({ frozen: true, at: now(), count, approvedBy: 'teacher-2026-12-28' })]
    )
    result.oldPoolFrozen = true
    result.frozenCount = count
    result.executed.push('freeze-old-pool')
  }

  return result
}
