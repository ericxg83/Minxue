import { Router } from 'express'
import { query, TABLES } from '../config/neon.js'
import {
  ERROR_CODES, SEGMENT_MINUTES, POOLS, EXAM_KINDS,
  splitIntoSegments, computeRedYellow, computeWeaknessRanking, masteryIndicators,
  poolConflicts, validateImportPaper, isDailyReviewExamName,
} from '../services/examDiagnosisService.js'
import { checkReferenceDerivation } from '../utils/referenceDerivation.js'
import { classifyQuestionResult } from '../utils/questionResultCaliber.js'

/**
 * 整卷拆段诊断路由（2026-12-28 负责人拍板）
 * 桥：题库勾题(resource_questions) → 选学生 → generated_exams(带二维码
 * /retry-task/:id) → 打印作答 → 扫码批改（既有链路）→ 结果回流本模块
 * （进度/错因快码/红黄灯/掌握度分源）。
 * 红线：不删学生数据（清停滞队列只改 status=cancelled、冻结只改标记）；
 * 老师最后拍板（弱项须 POST /weakness 确认，系统只列候选）；
 * 证明题转人工、参考只有结论拒收（组卷推导闸）。
 */
const router = Router()
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const qrPath = (examId) => `/retry-task/${String(examId).toUpperCase()}`
const bad = (res, msg, code = 400) => res.status(code).json({ success: false, error: msg })

async function getSwitch(key) {
  const { rows } = await query(`SELECT value FROM diag_switches WHERE key = $1`, [key]).catch(() => ({ rows: [] }))
  return rows[0]?.value || null
}
async function setSwitch(key, value) {
  await query(
    `INSERT INTO diag_switches (key, value, updated_at) VALUES ($1, $2, NOW())
     ON CONFLICT (key) DO UPDATE SET value = $2, updated_at = NOW()`,
    [key, JSON.stringify(value)]
  )
}

/** 该生已用过的题库题（池归属），三池隔离判据 */
async function usedPoolQuestions(studentId) {
  const { rows } = await query(
    `SELECT source_resource_question_id AS "resourceQuestionId", source_kind AS pool
       FROM ${TABLES.QUESTIONS}
      WHERE student_id = $1 AND source_resource_question_id IS NOT NULL
        AND source_kind IN ('diagnosis','training','retest','cold')`,
    [studentId]
  )
  // cold 属考试侧，与 diagnosis 同池口径（冷测题不得再进训练/复测）
  return rows.map(r => ({ resourceQuestionId: r.resourceQuestionId, pool: r.pool === 'cold' ? 'diagnosis' : r.pool }))
}

/**
 * 题库题 → 学生卷（桥的核心）：复制 resource_questions 到 questions
 * （task_id 为空、不挂作业任务，与补题组卷 with-questions 同口径），
 * 再建 generated_exams。推导闸：解答/证明参考只有结论 → 400 拒收转人工，
 * 除非老师显式 teacherConfirmedReference=true（人工确认过的参考不管）。
 */
async function createExamFromBank({ studentId, name, bankQuestions, kind, pool, segmentNo = null, subject = '数学', meta = {}, teacherConfirmedReference = false, originalQuestions = [] }) {
  const blocked = []
  for (const q of bankQuestions) {
    const reason = checkReferenceDerivation({
      questionType: q.question_type, content: q.content, answer: q.answer, analysis: q.analysis,
    })
    if (reason && !teacherConfirmedReference) blocked.push({ questionNo: q.question_no, reason })
  }
  if (blocked.length) {
    const err = new Error('有题参考答案只有结论无推导，已拒收转人工核对（老师确认后带 teacherConfirmedReference 重发）')
    err.statusCode = 400; err.blocked = blocked
    throw err
  }
  const questionIds = []
  for (const q of bankQuestions) {
    const { rows } = await query(
      `INSERT INTO ${TABLES.QUESTIONS}
         (task_id, student_id, content, options, answer, status, question_type, subject,
          analysis, parent_stem, image_url, question_number, ai_tags,
          source_kind, source_resource_question_id, knowledge_point)
       VALUES (NULL,$1,$2,$3,$4,'pending',$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING id`,
      [studentId, q.content, JSON.stringify(Array.isArray(q.options) ? q.options : []),
       String(q.answer ?? ''), ['choice', 'fill', 'answer', 'judge'].includes(q.question_type) ? q.question_type : 'answer',
       subject, q.analysis || '', q.parent_stem || null, q.image_url || null,
       q.question_no ?? null, JSON.stringify(q.knowledge_point ? [q.knowledge_point] : []),
       kind, q.id, q.knowledge_point || null]
    )
    questionIds.push(rows[0].id)
  }
  // 原题回访（20%，仅过程卡壳）：克隆原题行标 original_retry，不动原行、
  // 不计考试掌握度（masteryIndicators 排除）。
  for (const q of originalQuestions) {
    const { rows } = await query(
      `INSERT INTO ${TABLES.QUESTIONS}
         (task_id, student_id, content, options, answer, status, question_type, subject,
          analysis, parent_stem, image_url, question_number, source_kind, knowledge_point)
       VALUES (NULL,$1,$2,$3,$4,'pending',$5,$6,$7,$8,$9,$10,'original_retry',$11) RETURNING id`,
      [studentId, q.content, JSON.stringify(Array.isArray(q.options) ? q.options : []),
       String(q.answer ?? ''), q.question_type || 'answer', subject, q.analysis || '',
       q.parent_stem || null, q.image_url || null, q.question_number ?? null, q.knowledge_point || null]
    )
    questionIds.push(rows[0].id)
  }
  const { rows: examRows } = await query(
    `INSERT INTO ${TABLES.GENERATED_EXAMS} (student_id, name, question_ids, exam_kind, pool, segment_no, meta)
     VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
    [studentId, name, JSON.stringify(questionIds), kind, pool, segmentNo, JSON.stringify(meta)]
  )
  return { exam: examRows[0], questionIds }
}

async function loadBankQuestions(ids) {
  const valid = (ids || []).map(String).filter(id => UUID_RE.test(id))
  if (!valid.length) return []
  const { rows } = await query(
    `SELECT * FROM resource_questions WHERE id = ANY($1::uuid[])`, [valid]
  )
  const byId = new Map(rows.map(r => [String(r.id), r]))
  return valid.map(id => byId.get(id)).filter(Boolean)
}

// ── 状态与开关 ──────────────────────────────────────────────
router.get('/status', async (req, res) => {
  try {
    const [daily, frozen, plans] = await Promise.all([
      getSwitch('daily_review_stopped'), getSwitch('old_pool_frozen'),
      query(`SELECT student_id, resource_id, phase, segment_no, generated_exam_id, scheduled_date, status
               FROM diag_assignments ORDER BY created_at DESC LIMIT 100`).then(r => r.rows).catch(() => []),
    ])
    res.json({
      success: true,
      switches: { dailyReviewStopped: !!daily?.stopped, oldPoolFrozen: !!frozen?.frozen },
      plans,
    })
  } catch (e) { bad(res, e.message, 500) }
})

/**
 * 开关执行：默认 dryRun 只报数不执行；confirm=true 才落。
 * clear-stalled-queue：期末复习/Day 命名、无答卷、未结算的卷 status→cancelled
 * （只删待做任务，不删试卷/作答/错题数据，可恢复）。
 * freeze-old-pool：待消化错题 pool_status→frozen（数据全保留，后台交叉验证）。
 * stop-daily-review：落开关标记（每日生成脚本须读此标记停发，见交付说明）。
 */
router.post('/switches', async (req, res) => {
  try {
    const { action, dryRun = true, confirm = false } = req.body || {}
    const execute = dryRun === false && confirm === true
    if (action === 'clear-stalled-queue') {
      const { rows } = await query(
        `SELECT e.id, e.name, e.student_id FROM ${TABLES.GENERATED_EXAMS} e
          WHERE COALESCE(e.status,'pending') NOT IN ('graded','cancelled')
            AND NOT EXISTS (SELECT 1 FROM ${TABLES.TASKS} t WHERE t.generated_exam_id = e.id)`
      )
      const targets = rows.filter(r => isDailyReviewExamName(r.name))
      if (execute && targets.length) {
        await query(
          `UPDATE ${TABLES.GENERATED_EXAMS}
              SET status = 'cancelled',
                  meta = COALESCE(meta,'{}'::jsonb) || '{"cancelledReason":"整卷拆段诊断切换，清停滞每日复习队列"}'::jsonb
            WHERE id = ANY($1::uuid[])`,
          [targets.map(t => t.id)]
        )
      }
      return res.json({ success: true, action, dryRun: !execute, affected: targets.length, detail: targets.map(t => ({ id: t.id, name: t.name, studentId: t.student_id })) })
    }
    if (action === 'freeze-old-pool') {
      const { rows } = await query(
        `SELECT COUNT(*)::int AS n FROM ${TABLES.WRONG_QUESTIONS}
          WHERE status = 'pending' AND COALESCE(pool_status,'active') = 'active'`
      )
      if (execute) {
        await query(
          `UPDATE ${TABLES.WRONG_QUESTIONS} SET pool_status = 'frozen'
            WHERE status = 'pending' AND COALESCE(pool_status,'active') = 'active'`
        )
        await setSwitch('old_pool_frozen', { frozen: true, at: new Date().toISOString(), count: rows[0].n })
      }
      return res.json({ success: true, action, dryRun: !execute, affected: rows[0].n })
    }
    if (action === 'stop-daily-review') {
      if (execute) await setSwitch('daily_review_stopped', { stopped: true, at: new Date().toISOString() })
      return res.json({ success: true, action, dryRun: !execute, affected: execute ? 1 : 0 })
    }
    return bad(res, 'action 必须是 stop-daily-review / freeze-old-pool / clear-stalled-queue')
  } catch (e) { bad(res, e.message, 500) }
})

// ── 真卷导入（菁优等来源抄录到位后灌入）──────────────────────
router.post('/import-paper', async (req, res) => {
  try {
    const { errors, warnings } = validateImportPaper(req.body)
    if (errors.length) return res.status(400).json({ success: false, errors, warnings })
    const p = req.body
    const { rows: resRows } = await query(
      `INSERT INTO ${TABLES.RESOURCES} (resource_type, name, subject, grade, status, metadata)
       VALUES ('exam',$1,$2,$3,'published',$4) RETURNING id`,
      [p.name, p.subject || '数学', String(p.grade),
       JSON.stringify({ district: p.district, schoolYear: p.schoolYear, pool: p.pool || 'diagnosis', source: '上海各区期末真卷', importedVia: 'diagnosis' })]
    )
    const resourceId = resRows[0].id
    for (const q of p.questions) {
      await query(
        `INSERT INTO resource_questions
           (resource_id, unit_id, question_no, sub_no, content, question_type, options,
            parent_stem, answer, answer_source, analysis, tags, knowledge_point, pool, score, image_url)
         VALUES ($1,NULL,$2,$3,$4,$5,$6,$7,$8,'manual',$9,$10,$11,$12,$13,$14)
         ON CONFLICT (resource_id, unit_id, question_no, sub_no) DO UPDATE SET
           content=EXCLUDED.content, answer=EXCLUDED.answer, analysis=EXCLUDED.analysis,
           knowledge_point=EXCLUDED.knowledge_point, pool=EXCLUDED.pool`,
        [resourceId, q.questionNo ?? null, String(q.subNo ?? ''), q.content,
         q.questionType || q.question_type || 'answer', JSON.stringify(q.options || []),
         q.parentStem || null, String(q.answer), q.analysis || '',
         q.knowledgePoint ? [q.knowledgePoint] : [], q.knowledgePoint || null,
         p.pool || 'diagnosis', q.score ?? null, q.imageUrl || null]
      )
    }
    res.status(201).json({ success: true, resourceId, questionCount: p.questions.length, warnings })
  } catch (e) { bad(res, e.message, 500) }
})

// ── 桥：题库勾题 → 选学生 → 带二维码专项卷 ──────────────────
router.post('/exams/from-bank', async (req, res) => {
  try {
    const { studentId, name, resourceQuestionIds, kind = 'special', pool, originalQuestionIds = [], teacherConfirmedReference } = req.body || {}
    if (!UUID_RE.test(String(studentId || ''))) return bad(res, 'studentId 不是合法 uuid')
    if (!String(name || '').trim()) return bad(res, '缺卷名')
    if (!EXAM_KINDS.includes(kind)) return bad(res, `kind 必须是 ${EXAM_KINDS.join('/')}`)
    const effPool = pool || (kind === 'special' ? 'training' : kind === 'cold' ? 'diagnosis' : kind)
    if (!POOLS.includes(effPool)) return bad(res, `pool 必须是 ${POOLS.join('/')}`)
    const bankQuestions = await loadBankQuestions(resourceQuestionIds)
    if (!bankQuestions.length && !originalQuestionIds.length) return bad(res, '没有勾选题目')
    // 简单路线：三池只作后台标记，不拦组卷（老师定题优先）
    let originalQuestions = []
    if (originalQuestionIds.length) {
      const valid = originalQuestionIds.map(String).filter(id => UUID_RE.test(id))
      const { rows } = await query(`SELECT * FROM ${TABLES.QUESTIONS} WHERE id = ANY($1::uuid[]) AND student_id = $2`, [valid, studentId])
      originalQuestions = rows
    }
    const { exam, questionIds } = await createExamFromBank({
      studentId, name, bankQuestions, kind, pool: effPool,
      teacherConfirmedReference: teacherConfirmedReference === true, originalQuestions,
      meta: { via: 'diagnosis-from-bank' },
    })
    res.status(201).json({ success: true, exam, questionIds, qrPath: qrPath(exam.id) })
  } catch (e) { res.status(e.statusCode || 500).json({ success: false, error: e.message, blocked: e.blocked }) }
})

// ── 诊断计划：整卷拆 3 段 × 多学生（幂等）────────────────────
router.post('/plan', async (req, res) => {
  try {
    const { studentIds, resourceId, grade, subject = '数学', dates = [], teacherConfirmedReference } = req.body || {}
    if (!UUID_RE.test(String(resourceId || ''))) return bad(res, 'resourceId 不是合法 uuid')
    const students = (studentIds || []).map(String).filter(id => UUID_RE.test(id))
    if (!students.length) return bad(res, '没有选学生')
    const { rows: paperRows } = await query(`SELECT id, name FROM ${TABLES.RESOURCES} WHERE id = $1`, [resourceId])
    if (!paperRows.length) return bad(res, '真卷不存在', 404)
    const { rows: bankQuestions } = await query(
      `SELECT * FROM resource_questions WHERE resource_id = $1 ORDER BY question_no, sub_no`, [resourceId]
    )
    if (bankQuestions.length < 3) return bad(res, '真卷题目不足 3 道，拆不了段')
    const segments = splitIntoSegments(bankQuestions)
    const assignments = []
    for (const studentId of students) {
      // 简单路线：三池只作后台标记，不拦建计划；同一诊断卷重复建走幂等
      for (let i = 0; i < 3; i++) {
        const segmentNo = i + 1
        const { rows: exist } = await query(
          `SELECT * FROM diag_assignments WHERE student_id=$1 AND resource_id=$2 AND phase='diagnosis' AND segment_no=$3`,
          [studentId, resourceId, segmentNo]
        )
        if (exist.length) {
          assignments.push({ studentId, segmentNo, examId: exist[0].generated_exam_id, qrPath: qrPath(exist[0].generated_exam_id), questionCount: segments[i].length, minutes: SEGMENT_MINUTES[i], existed: true })
          continue
        }
        const { exam } = await createExamFromBank({
          studentId, name: `${paperRows[0].name}·诊断第${segmentNo}段`,
          bankQuestions: segments[i], kind: 'diagnosis', pool: 'diagnosis', segmentNo, subject,
          teacherConfirmedReference: teacherConfirmedReference === true,
          meta: { resourceId, grade: grade || null },
        })
        await query(
          `INSERT INTO diag_assignments (student_id, resource_id, grade, subject, phase, segment_no, generated_exam_id, scheduled_date, meta)
           VALUES ($1,$2,$3,$4,'diagnosis',$5,$6,$7,$8)`,
          [studentId, resourceId, grade || null, subject, segmentNo, exam.id, dates[i] || null,
           JSON.stringify({ minutes: SEGMENT_MINUTES[i], questionCount: segments[i].length })]
        )
        assignments.push({ studentId, segmentNo, examId: exam.id, qrPath: qrPath(exam.id), questionCount: segments[i].length, minutes: SEGMENT_MINUTES[i] })
      }
    }
    res.status(201).json({ success: true, assignments, segmentCounts: segments.map(s => s.length) })
  } catch (e) { res.status(e.statusCode || 500).json({ success: false, error: e.message, blocked: e.blocked }) }
})

// ── 进度（段间不讲评：只给完成进度，不给对错/答案）──────────
router.get('/progress/:studentId', async (req, res) => {
  try {
    const { studentId } = req.params
    if (!UUID_RE.test(studentId)) return bad(res, 'studentId 不是合法 uuid')
    const { rows } = await query(
      `SELECT a.segment_no, a.scheduled_date, a.generated_exam_id, a.meta,
              EXISTS (SELECT 1 FROM ${TABLES.TASKS} t WHERE t.generated_exam_id = a.generated_exam_id) AS has_sheet
         FROM diag_assignments a
        WHERE a.student_id = $1 AND a.phase = 'diagnosis'
        ORDER BY a.created_at DESC, a.segment_no ASC LIMIT 3`,
      [studentId]
    )
    const segments = rows.reverse().map(r => ({
      segmentNo: r.segment_no,
      scheduledDate: r.scheduled_date,
      examId: r.generated_exam_id,
      qrPath: qrPath(r.generated_exam_id),
      questionCount: r.meta?.questionCount ?? null,
      minutes: r.meta?.minutes ?? SEGMENT_MINUTES[(r.segment_no || 1) - 1],
      status: r.has_sheet ? 'done' : 'pending',
    }))
    res.json({ success: true, segments, doneCount: segments.filter(s => s.status === 'done').length, totalSegments: segments.length })
  } catch (e) { bad(res, e.message, 500) }
})

// ── 错因快码（老师静默批改点 1 个）──────────────────────────
router.post('/marks', async (req, res) => {
  try {
    const { examId, questionId, errorCode, knowledgePoint } = req.body || {}
    if (!ERROR_CODES.includes(errorCode)) return bad(res, `errorCode 必须是 ${ERROR_CODES.join('/')}`)
    if (!UUID_RE.test(String(questionId || ''))) return bad(res, 'questionId 不是合法 uuid')
    const { rows: qRows } = await query(`SELECT student_id, knowledge_point FROM ${TABLES.QUESTIONS} WHERE id = $1`, [questionId])
    if (!qRows.length) return bad(res, '题目不存在', 404)
    const { rows } = await query(
      `INSERT INTO diag_marks (student_id, generated_exam_id, question_id, error_code, knowledge_point)
       VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (generated_exam_id, question_id) DO UPDATE SET
         error_code=EXCLUDED.error_code, knowledge_point=EXCLUDED.knowledge_point, updated_at=NOW()
       RETURNING *`,
      [qRows[0].student_id, UUID_RE.test(String(examId || '')) ? examId : null, questionId, errorCode,
       knowledgePoint || qRows[0].knowledge_point || null]
    )
    res.status(201).json({ success: true, mark: rows[0] })
  } catch (e) { bad(res, e.message, 500) }
})

// ── 红黄灯：新卷丢分 × 旧池同考点频次 ───────────────────────
const SEMESTER_SCOPE = {
  '六年级': ['有理数', '简单的代数式', '一元一次方程', '线段与角'],
  '初二': ['实数', '二次根式', '一元二次方程', '直角三角形'],
  '八年级': ['实数', '二次根式', '一元二次方程', '直角三角形'],
}
async function oldPoolFreq(studentId, scope = null) {
  const freq = {}
  const inScope = (kp) => !scope || scope.some(s => kp === s || kp.startsWith(s))
  const add = (kp, n, at) => {
    const k = String(kp || '').trim()
    if (!k || !inScope(k)) return
    const cur = freq[k] || (freq[k] = { count: 0, lastAt: null })
    cur.count += Number(n || 0)
    if (at && (!cur.lastAt || String(at) > String(cur.lastAt))) cur.lastAt = at
  }
  // 路1：questions.knowledge_point（新题）+ tags（旧题 ai/manual tags）；只算数学
  const { rows: tagRows } = await query(
    `SELECT q.knowledge_point, q.ai_tags, q.manual_tags, w.error_count, w.created_at, q.subject
       FROM ${TABLES.WRONG_QUESTIONS} w JOIN ${TABLES.QUESTIONS} q ON q.id = w.question_id
      WHERE w.student_id = $1 AND COALESCE(q.subject,'数学') = '数学'
        AND COALESCE(q.source_kind,'') <> 'diagnosis'`,
    [studentId]
  ).catch(() => ({ rows: [] }))
  for (const r of tagRows) {
    if (r.knowledge_point) { add(r.knowledge_point, 1, r.created_at); continue }
    const tags = [...(Array.isArray(r.manual_tags) ? r.manual_tags : []), ...(Array.isArray(r.ai_tags) ? r.ai_tags : [])]
    if (tags.length) add(tags[0], 1, r.created_at)
  }
  // 路2：question_knowledge → knowledge_points 名称（无 tags 时补）
  const { rows: kpRows } = await query(
    `SELECT kp.name, COUNT(*)::int AS n, MAX(w.created_at) AS last_at
       FROM ${TABLES.WRONG_QUESTIONS} w
       JOIN ${TABLES.QUESTION_KNOWLEDGE} qk ON qk.question_id = w.question_id
       JOIN ${TABLES.KNOWLEDGE_POINTS} kp ON kp.id = qk.kp_id
      WHERE w.student_id = $1
        AND NOT EXISTS (SELECT 1 FROM ${TABLES.QUESTIONS} q WHERE q.id = w.question_id
                         AND (q.knowledge_point IS NOT NULL OR jsonb_array_length(COALESCE(q.ai_tags,'[]'::jsonb)) > 0
                              OR jsonb_array_length(COALESCE(q.manual_tags,'[]'::jsonb)) > 0))
      GROUP BY kp.name`,
    [studentId]
  ).catch(() => ({ rows: [] }))
  for (const r of kpRows) add(r.name, r.n, r.last_at)
  return freq
}

router.get('/red-yellow/:studentId', async (req, res) => {
  try {
    const { studentId } = req.params
    if (!UUID_RE.test(studentId)) return bad(res, 'studentId 不是合法 uuid')
    const { rows: stuRows } = await query(`SELECT grade FROM ${TABLES.STUDENTS} WHERE id = $1`, [studentId]).catch(() => ({ rows: [] }))
    const scope = SEMESTER_SCOPE[stuRows[0]?.grade] || null
    const { rows: diagQs } = await query(
      `SELECT q.id, q.is_correct, q.review_status, q.answer_source, q.updated_at, q.student_answer,
              COALESCE(m.knowledge_point, q.knowledge_point) AS kp, m.error_code, rq.score,
              EXISTS (SELECT 1 FROM diag_assignments a
                      JOIN ${TABLES.TASKS} t ON t.generated_exam_id = a.generated_exam_id
                      WHERE a.student_id = q.student_id
                        AND EXISTS (SELECT 1 FROM ${TABLES.GENERATED_EXAMS} e
                                     WHERE e.id = a.generated_exam_id
                                       AND e.question_ids @> jsonb_build_array(q.id::text))) AS has_sheet
         FROM ${TABLES.QUESTIONS} q
         LEFT JOIN diag_marks m ON m.question_id = q.id
         LEFT JOIN resource_questions rq ON rq.id = q.source_resource_question_id
        WHERE q.student_id = $1 AND q.source_kind = 'diagnosis'`,
      [studentId]
    )
    const results = diagQs.map(q => {
      // ⛔ 未交卷段题不算判定（表默认值/旧判定不得冒充诊断丢分，2026-12-28 实证）
      const bucket = q.has_sheet ? classifyQuestionResult(q) : 'unjudged'
      return { knowledgePoint: q.kp, correct: bucket === 'correct' ? true : bucket === 'wrong' ? false : null,
        errorCode: q.error_code, score: q.score, at: q.updated_at }
    }).filter(r => !scope || scope.some(s => String(r.knowledgePoint || '').startsWith(s)))
    const freq = await oldPoolFreq(studentId, scope)
    const { red, yellow, top2 } = computeRedYellow(results, freq)
    const { ranking, top3, suspended } = computeWeaknessRanking(results, freq, scope || [])
    res.json({ success: true, red, yellow, top2, ranking, top3, suspended, diagQuestionCount: diagQs.length, judgedCount: results.filter(r => r.correct != null).length })
  } catch (e) { bad(res, e.message, 500) }
})

/** 老师确认弱项（最后拍板，系统候选不自动生效） */
router.post('/weakness', async (req, res) => {
  try {
    const { studentId, items } = req.body || {}
    if (!UUID_RE.test(String(studentId || ''))) return bad(res, 'studentId 不是合法 uuid')
    if (!Array.isArray(items) || !items.length) return bad(res, '没有弱项条目')
    const saved = []
    for (const [i, it] of items.entries()) {
      if (!String(it?.knowledgePoint || '').trim()) continue
      const { rows } = await query(
        `INSERT INTO diag_weakness (student_id, knowledge_point, light, rank, evidence)
         VALUES ($1,$2,$3,$4,$5)
         ON CONFLICT (student_id, knowledge_point, light) DO UPDATE SET
           rank=EXCLUDED.rank, evidence=EXCLUDED.evidence, status='confirmed', updated_at=NOW()
         RETURNING *`,
        [studentId, it.knowledgePoint, it.light === 'yellow' ? 'yellow' : 'red', it.rank ?? i + 1,
         JSON.stringify({ lostCount: it.lostCount ?? null, oldFreq: it.oldFreq ?? null, dual: it.dual ?? null })]
      )
      saved.push(rows[0])
    }
    res.status(201).json({ success: true, weakness: saved })
  } catch (e) { bad(res, e.message, 500) }
})

// ── 掌握度分源面板 ──────────────────────────────────────────
router.get('/mastery/:studentId', async (req, res) => {
  try {
    const { studentId } = req.params
    if (!UUID_RE.test(studentId)) return bad(res, 'studentId 不是合法 uuid')
    const { rows } = await query(
      `SELECT source_kind, knowledge_point, is_correct, review_status, answer_source, student_answer
         FROM ${TABLES.QUESTIONS}
        WHERE student_id = $1 AND (source_kind IS NOT NULL OR task_id IS NOT NULL)`,
      [studentId]
    )
    const events = rows.map(q => {
      // 诊断段题未作答不进掌握度（同 red-yellow 口径）
      const bucket = (q.source_kind === 'diagnosis' && q.student_answer == null && !q.review_status)
        ? 'unjudged' : classifyQuestionResult(q)
      return {
        sourceKind: q.source_kind || 'homework',
        knowledgePoint: q.knowledge_point,
        correct: bucket === 'correct' ? true : bucket === 'wrong' ? false : null,
      }
    })
    const byKp = {}
    for (const e of events) {
      if (!e.knowledgePoint || e.correct == null || e.sourceKind === 'original_retry') continue
      const cur = byKp[e.knowledgePoint] || (byKp[e.knowledgePoint] = [])
      cur.push(e)
    }
    res.json({
      success: true,
      indicators: masteryIndicators(events),
      byKnowledgePoint: Object.entries(byKp).map(([knowledgePoint, list]) => ({
        knowledgePoint, indicators: masteryIndicators(list),
      })),
    })
  } catch (e) { bad(res, e.message, 500) }
})

export default router
