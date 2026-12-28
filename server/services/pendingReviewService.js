/**
 * pendingReviewService · 「还有几份卷子等老师复核」的服务端计数（2026-10-09）
 *
 * 背景：首页 KPI「待复核」原先直接读 `/api/tasks/summary` 的 `pendingReview`，
 * 那是**未读通知数**（`notification_read_at IS NULL`），点一次铃铛就归零，
 * 与批改中心「待人工复核」的卡片数对不上（首页 1 vs 批改中心 7）。
 * 详见 `src/workbench/utils/pendingReviewCaliber.js` 文件头。
 *
 * 本服务只做一件事：把数据库里的原始行取出来，交给**前后端共用的唯一口径**去数。
 * ⛔ 判据一律在 `src/workbench/utils/pendingReviewCaliber.js`，这里不重写任何一条。
 */
import { query, TABLES } from '../config/neon.js'
import { describeAutoRetry } from '../pendingTaskRecovery.js'
import { summarizeQuestionResults } from '../utils/questionResultCaliber.js'
import { countPendingReviewPapers } from '../../src/workbench/utils/pendingReviewCaliber.js'
import { placeholderReferenceSql } from './judgeService.js'
import { STEM_TRUNCATED_REASON } from '../utils/stemCompleteness.js'

/**
 * 取「待人工复核卷数」。
 * 三条查询：全部未删任务 / 全部重练卷 / 重练卷涉及题目的判定结果。
 * （与 `/api/generated-exams/student/:id` 的统计同源，走 questionResultCaliber。）
 *
 * @returns {Promise<number>}
 */
export async function getPendingReviewPaperCount() {
  const [taskRes, examRes] = await Promise.all([
    query(
      // 瘦身：result 整包 JSONB 不再全量回传（冷启动首页摘要慢的一因），只取 pendingCount；
      // 计数改 needs_attention_count 与详情 needsHumanAttention 同口径。
      `SELECT id, student_id, status, task_type, generated_exam_id,
              last_error, retry_count, created_at, updated_at,
              (result->>'pendingCount')::int AS pending_count,
              (SELECT COUNT(*)::int FROM ${TABLES.QUESTIONS} q
                WHERE q.task_id = ${TABLES.TASKS}.id AND q.deleted_at IS NULL
                  AND q.review_status IS NULL
                  AND q.answer_source IS DISTINCT FROM 'blank'
                  AND (q.is_correct IS NULL
                    OR (q.is_correct = TRUE AND (q.confidence IS NULL OR q.confidence < 0.5))
                    OR (q.is_correct = FALSE AND q.ai_answer_risk_reason IS NOT NULL AND btrim(q.ai_answer_risk_reason) <> ''))) AS needs_attention_count
       FROM ${TABLES.TASKS} WHERE deleted_at IS NULL`
    ),
    query(
      `SELECT id, student_id, status, question_ids FROM ${TABLES.GENERATED_EXAMS}`
    )
  ])

  // 「系统还会不会自己救回来」由服务端唯一实现 describeAutoRetry 判定，
  // 随行下发（与 /api/tasks/student/:id 的 auto_retry 完全同一口径）。
  const tasks = taskRes.rows.map((row) => ({ ...row, auto_retry: describeAutoRetry(row) }))
  const exams = examRes.rows

  // 未判定题数：口径 = server/utils/questionResultCaliber.js（人工复核优先），
  // 与移动端分数、批改中心 retry() 用的 exam.not_answered_count 同源。
  const unjudgedByExam = new Map()
  const qIds = [...new Set(exams.flatMap((e) => e.question_ids || []))]
  if (qIds.length > 0) {
    const placeholders = qIds.map((_, i) => `$${i + 1}`).join(',')
    const { rows: qRows } = await query(
      `SELECT id, is_correct, answer_source, review_status
       FROM ${TABLES.QUESTIONS} WHERE id IN (${placeholders})`,
      qIds
    )
    const byId = new Map(qRows.map((q) => [q.id, q]))
    for (const exam of exams) {
      const summary = summarizeQuestionResults((exam.question_ids || []).map((id) => byId.get(id)))
      unjudgedByExam.set(exam.id, summary.unjudged)
    }
  }

  // 停课收口（2026-10-17）：在**传入唯一口径前**按停课学生 id 集筛掉其 tasks / exams。
  // ⛔ 不改 countPendingReviewPapers 本身——那是前后端共用的唯一判据，改了会污染多端。
  const { rows: stuRows } = await query(`SELECT id, enrollment_status FROM ${TABLES.STUDENTS}`)
  const pausedIds = new Set(stuRows.filter((s) => s.enrollment_status === 'paused').map((s) => s.id))
  const visibleTasks = pausedIds.size
    ? tasks.filter((t) => !pausedIds.has(t.student_id))
    : tasks
  const visibleExams = pausedIds.size
    ? exams.filter((e) => !pausedIds.has(e.student_id))
    : exams

  return countPendingReviewPapers({ tasks: visibleTasks, exams: visibleExams, unjudgedByExam })
}

/**
 * 待老师确认题分布（2026-12-23）：与 health 的 blockedException 同口径——
 * 双答案齐全、系统刻意转人工（answer_exception）、未判定、未人工复核。
 * 这批题大多沉在已确认卷里，首页只报「待复核 N 份」老师找不到它们；
 * 这里按卷聚合下发，首页一眼看清总题数/分布卷数/每份几题并可直达。
 * 只读聚合，不改任何判定。停课学生排除（2026-12-23 老师指出首页混入停课生卷）：
 * 与铃铛/待复核计数同口径，停课生的尾巴不进老师待办；health 不变量仍全量计。
 */
export async function getManualPendingSummary() {
  const { rows } = await query(`
    SELECT t.id AS task_id, t.student_id, s.name AS student_name,
           t.original_name AS paper_name, t.status AS task_status,
           COUNT(*)::int AS pending_count
      FROM ${TABLES.QUESTIONS} q
      JOIN ${TABLES.TASKS} t ON t.id = q.task_id
      LEFT JOIN ${TABLES.STUDENTS} s ON s.id = t.student_id
      LEFT JOIN question_backfill_attempts ba ON ba.question_id = q.id
     WHERE q.deleted_at IS NULL AND t.deleted_at IS NULL
       AND COALESCE(s.enrollment_status, 'active') <> 'paused'
       AND q.review_status IS NULL AND q.is_correct IS NULL
       AND (
         (q.student_answer IS NOT NULL AND btrim(q.student_answer) <> ''
          AND btrim(q.student_answer) <> '未作答'
          AND (
         -- 主口径：双答案齐全、系统刻意转人工。
         (q.answer IS NOT NULL AND btrim(q.answer) <> ''
          AND NOT ${placeholderReferenceSql('q.answer')}
          AND COALESCE(q.answer_exception, FALSE) = TRUE)
         -- 孤题口径（2026-12-24）：已复核卷里参考仍是占位串/为空、
         -- 学生有作答却从未判定。这类题不在答案补扫池（补扫只管
         -- done/failed 卷）、也不在上面的主口径，等于页面上看不见，
         -- 随老师复核还在涨（实测 orphan 2→4）。纳入待确认分布让
         -- 老师能点进卷里人工判/补参考；不重开已复核卷、不动判定。
         -- done/failed 卷的占位题仍归自动补扫，不进老师待办。
         OR (t.status NOT IN ('done', 'failed')
             AND (q.answer IS NULL OR btrim(q.answer) = ''
                  OR ${placeholderReferenceSql('q.answer')}))
         -- 题干截断口径（2026-12-24）：done/failed 卷里题干半截、参考为空、
         -- 学生有作答的题已退出补扫池等题干清扫，自动推进不了；不进待确认
         -- 分布老师就找不到它（health 实测 5 道）。纳入分布可直达补题干/人工判。
         OR q.answer_exception_reason LIKE $1::text || '%'
         -- 补扫耗尽口径（2026-12-28）：done/failed 卷缺参考题自动补扫
         -- 尝试已达上限（$2 与 answerBackfillSweep.MAX_BACKFILL_ATTEMPTS
         -- 同值）后出池留人工，不再自动推进；此前分布把整个补扫池排除，
         -- 这类题在首页待确认里看不见（health 实测 exhausted=2）。
         -- 只纳入已耗尽的，仍在自动重试的（attempts<$2）不进老师待办。
         OR (t.status IN ('done', 'failed')
             AND COALESCE(ba.attempts, 0) >= $2::int
             AND COALESCE(btrim(q.answer), '') <> '此为主观题，无唯一标准答案'
             AND (q.answer IS NULL OR btrim(q.answer) = ''
                  OR ${placeholderReferenceSql('q.answer')}
                  OR COALESCE(q.answer_exception, FALSE) = TRUE)
             AND (q.answer IS NULL OR btrim(q.answer) = ''
                  OR ${placeholderReferenceSql('q.answer')}
                  OR btrim(q.answer) = btrim(COALESCE(q.answer_exception_reason, ''))))
          ))
         -- 无作答孤题口径（2026-12-26）：学生答案没转录出来（空/未作答）、
         -- 非 blank 终态、未判定，health 覆盖分桶记 orphan/noStudentAnswer
         -- （实测 1 道），但上面三口径都要求学生有作答，老师页面上看不见，
         -- 无法核对原图是真没写还是识别漏了。与 classifyUnjudgedCoverage
         -- 同口径纳入：排除 blank 终态、题干截断等待（无可用参考+截断
         -- 原因）与答案补扫池（done/failed 卷缺参考仍归自动补扫）。
         -- 只读聚合，不自动判空、不动判定。
         OR ((q.student_answer IS NULL OR btrim(q.student_answer) = ''
              OR btrim(q.student_answer) = '未作答')
             AND q.answer_source IS DISTINCT FROM 'blank'
             -- 卷还在批改中（pending/processing/queued）时答案未转录是
             -- 正常中间态，不进老师待办，免得批改中途待确认数虚高。
             AND t.status NOT IN ('pending', 'processing', 'queued')
             AND NOT ((q.answer IS NULL OR btrim(q.answer) = ''
                       OR ${placeholderReferenceSql('q.answer')}
                       OR btrim(q.answer) = btrim(COALESCE(q.answer_exception_reason, '')))
                      AND q.answer_exception_reason LIKE $1::text || '%')
             -- 补扫池只排除仍在自动重试的；尝试耗尽（attempts>=$2）
             -- 已出池留人工，无作答的这类题同样进待确认分布（2026-12-28）。
             AND NOT (t.status IN ('done', 'failed')
                      AND COALESCE(ba.attempts, 0) < $2::int
                      AND COALESCE(btrim(q.answer), '') <> '此为主观题，无唯一标准答案'
                      AND (q.answer IS NULL OR btrim(q.answer) = ''
                           OR ${placeholderReferenceSql('q.answer')}
                           OR COALESCE(q.answer_exception, FALSE) = TRUE)
                      AND (q.answer IS NULL OR btrim(q.answer) = ''
                           OR ${placeholderReferenceSql('q.answer')}
                           OR btrim(q.answer) = btrim(COALESCE(q.answer_exception_reason, '')))))
       )
     GROUP BY t.id, t.student_id, s.name, t.original_name, t.status
     ORDER BY pending_count DESC, t.updated_at DESC`, [STEM_TRUNCATED_REASON, 3])
  const items = rows.map((r) => ({
    taskId: r.task_id,
    studentId: r.student_id,
    studentName: r.student_name || '学生',
    paperName: r.paper_name || '未命名作业',
    taskStatus: r.task_status,
    count: Number(r.pending_count || 0),
  }))
  return {
    questions: items.reduce((sum, i) => sum + i.count, 0),
    papers: items.length,
    items,
  }
}
