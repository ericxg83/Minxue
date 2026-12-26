/**
 * 题目页码缺失量化（2026-12-26 陈昊煜英语卷实锤后补）。
 *
 * 老卷题目 page_number 全缺失/全为 1、多页图却全挂第 1 页，复核页量框
 * 清单混入别页题、整页无框。此前只有个案、没有受影响卷数。只读清扫：
 * 启动后跑一次、之后每 6 小时，计数进 health（只给计数，不带学生/卷名，
 * health 是免登录接口）。不改任何数据；子集量框已按此形态兜底出框，
 * 量化数字决定要不要再做页码回填。
 */
import { query, TABLES } from '../config/neon.js'

let _diag = null
export const getPageNumberAuditDiagnostics = () => _diag

let _running = false
export const sweepPageNumberAudit = async () => {
  if (_running) return _diag
  _running = true
  try {
    const { rows } = await query(`
      WITH task_pages AS (
        SELECT t.id,
               CASE WHEN jsonb_typeof(t.images) = 'array'
                    THEN jsonb_array_length(t.images) ELSE 0 END AS image_count
        FROM ${TABLES.TASKS} t
      ),
      task_qs AS (
        SELECT q.task_id,
               COUNT(*)::int AS q_count,
               MAX(COALESCE(q.page_number, 1))::int AS max_page,
               COUNT(DISTINCT COALESCE(q.page_number, 1))::int AS distinct_pages
        FROM ${TABLES.QUESTIONS} q
        WHERE q.deleted_at IS NULL AND q.task_id IS NOT NULL
        GROUP BY q.task_id
      )
      SELECT
        COUNT(*) FILTER (WHERE tp.image_count >= 2)::int AS multi_image_tasks,
        COUNT(*) FILTER (WHERE tp.image_count >= 2 AND tq.q_count >= 4
                           AND tq.max_page <= 1)::int AS all_on_page1_tasks,
        COALESCE(SUM(tq.q_count) FILTER (WHERE tp.image_count >= 2 AND tq.q_count >= 4
                           AND tq.max_page <= 1), 0)::int AS all_on_page1_questions,
        COUNT(*) FILTER (WHERE tp.image_count >= 2 AND tq.q_count >= 4
                           AND tq.distinct_pages < tp.image_count
                           AND tq.max_page > 1)::int AS partial_page_tasks
      FROM task_pages tp
      JOIN task_qs tq ON tq.task_id = tp.id
    `)
    const r = rows[0] || {}
    _diag = {
      at: new Date().toISOString(),
      multiImageTasks: r.multi_image_tasks ?? null,
      allOnPage1Tasks: r.all_on_page1_tasks ?? null,
      allOnPage1Questions: r.all_on_page1_questions ?? null,
      partialPageTasks: r.partial_page_tasks ?? null,
    }
  } catch (e) {
    _diag = { at: new Date().toISOString(), error: String(e?.message || e).slice(0, 200) }
  } finally {
    _running = false
  }
  return _diag
}

export const schedulePageNumberAuditSweep = () => {
  setTimeout(() => { sweepPageNumberAudit().catch(() => {}) }, 20000).unref?.()
  setInterval(() => { sweepPageNumberAudit().catch(() => {}) }, 6 * 3600 * 1000).unref?.()
}
