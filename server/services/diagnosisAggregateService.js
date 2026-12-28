/**
 * diagnosisAggregateService.js — 学生诊断单一聚合（2026-12-28 重构，用户授权）
 *
 * 治「数据对不上」：此前同页三套口径——Top3 全时段历史错题行数、
 * 更多诊断本周期 ai_tags 展开、学生档案掌握度表。现统一：
 *  · 弱项唯一口径：数学、本学期范围、考点归一（knowledge_point 优先，
 *    无则首个 manual/ai 标签）、全时段；Top3/知识点表/备课建议/学生档案
 *    共用同一 ranking 与同一排序（地基>考频>丢分>可修复），前端不重排。
 *  · 错题数分清：pendingCount=待处理去重题数（与「看错题」精确过滤列表
 *    同口径，卡上主数字）；rawCount=原始错题行数（含已掌握/重复，只作注脚）。
 *  · 周期数字（批改量/正确率/错因/走势）仍按所选周期，但每处明标口径；
 *    Top3 明标「全时段」，不与本周数混排不标注。
 *  · 空题统一计入错因分布（「空题未作答」类），占比最大余数法和=100%。
 */
import { query, TABLES } from '../config/neon.js'
import { semesterScopeForGrade, kpInScope, OLD_POOL_HIGH_FREQ } from './examDiagnosisService.js'
import { classifyQuestionResult } from '../utils/questionResultCaliber.js'

export const WEAKNESS_CALIBER = '弱项口径：数学 · 本学期范围 · 全时段历史错题（待处理去重）+ 诊断卷丢分'
export const PERIOD_CALIBER = '周期口径：所选周期内批改/新增错题'

const scopeKeywords = (e) => typeof e === 'string' ? [e] : (e?.keywords || [e?.chapter].filter(Boolean))

/** 考点归一：与看错题精确过滤同口径 */
export function kpOfWrongRow(r) {
  if (r?.knowledge_point) return String(r.knowledge_point).trim()
  const tags = [...(Array.isArray(r?.manual_tags) ? r.manual_tags : []), ...(Array.isArray(r?.ai_tags) ? r.ai_tags : [])]
  return tags.length ? String(tags[0]).trim() : ''
}

/**
 * 纯函数：统一弱项 ranking。
 * wrongRows: [{kp, questionId, lifecycle, isBlank, errorType, at}]
 * diagResults: [{knowledgePoint, correct, score, at}]
 */
export function buildUnifiedWeakness({ diagResults = [], wrongRows = [], scope = null, confirmedKps = [], explainedAtByKp = {} } = {}) {
  const foundationRank = (kp) => {
    const i = (scope || []).findIndex(e => scopeKeywords(e).some(w => w && String(kp).includes(w)))
    return i < 0 ? 99 : i
  }
  const byKp = new Map()
  const row = (kp) => {
    if (!byKp.has(kp)) byKp.set(kp, {
      knowledgePoint: kp, rawCount: 0, pendingIds: new Set(), pendingNoId: 0,
      masteredRows: 0, blankCount: 0, diagTotal: 0, lostCount: 0, correctCount: 0,
      scoreLost: 0, lastWrongAt: null, errorCounts: {},
    })
    return byKp.get(kp)
  }
  for (const w of wrongRows || []) {
    const kp = String(w?.kp || '').trim()
    if (!kp || !kpInScope(kp, scope)) continue
    const r = row(kp)
    r.rawCount++
    if (w.lifecycle === 'mastered') r.masteredRows++
    else if (w.questionId) r.pendingIds.add(String(w.questionId))
    else r.pendingNoId++
    if (w.isBlank && w.lifecycle !== 'mastered') r.blankCount++
    const et = w.isBlank ? '空题未作答' : (String(w.errorType || '').trim() || '未分析')
    r.errorCounts[et] = (r.errorCounts[et] || 0) + 1
    if (w.at && (!r.lastWrongAt || String(w.at) > String(r.lastWrongAt))) r.lastWrongAt = w.at
  }
  for (const d of diagResults || []) {
    const kp = String(d?.knowledgePoint || '').trim()
    if (!kp || d.correct == null || !kpInScope(kp, scope)) continue
    const r = row(kp)
    r.diagTotal++
    if (d.correct) r.correctCount++
    else {
      r.lostCount++
      r.scoreLost += Number(d.score || 0)
      if (d.at && (!r.lastWrongAt || String(d.at) > String(r.lastWrongAt))) r.lastWrongAt = d.at
    }
  }
  const confirmed = new Set((confirmedKps || []).map(String))
  const ranking = [...byKp.values()]
    .map(r => {
      const pendingCount = r.pendingIds.size + r.pendingNoId
      return {
        knowledgePoint: r.knowledgePoint,
        pendingCount, rawCount: r.rawCount, masteredRows: r.masteredRows,
        blankCount: r.blankCount, diagTotal: r.diagTotal, lostCount: r.lostCount,
        correctCount: r.correctCount, scoreLost: r.scoreLost,
        oldFreq: r.rawCount, // 兼容旧字段名（原始行数，只作注脚）
        lastWrongAt: r.lastWrongAt, oldLastWrongAt: r.lastWrongAt,
        errorDistribution: ratioDistribution(r.errorCounts),
        source: r.lostCount > 0 && pendingCount > 0 ? '诊断卷+已有错题'
          : r.lostCount > 0 ? '诊断卷' : '已有错题',
        confirmedMastered: confirmed.has(r.knowledgePoint),
        explainedAt: explainedAtByKp[r.knowledgePoint] || null,
      }
    })
    .filter(r => !r.confirmedMastered && (r.lostCount > 0 || r.pendingCount >= OLD_POOL_HIGH_FREQ))
    .sort((a, b) => foundationRank(a.knowledgePoint) - foundationRank(b.knowledgePoint)
      || (b.pendingCount + b.lostCount) - (a.pendingCount + a.lostCount)
      || b.scoreLost - a.scoreLost
      || a.lostCount - b.lostCount
      || String(a.knowledgePoint).localeCompare(String(b.knowledgePoint), 'zh'))
    .map((r, i) => ({ ...r, rank: i + 1 }))
  return {
    ranking,
    top3: ranking.slice(0, 3),
    suspended: ranking.slice(3, 5),
    counts: {
      attackingKp: Math.min(3, ranking.length),
      suspendedKp: Math.max(0, Math.min(2, ranking.length - 3)),
      confirmedMasteredKp: confirmed.size,
    },
    caliber: WEAKNESS_CALIBER,
  }
}

/** 占比最大余数法：和恒=100（有数据时） */
export function ratioDistribution(counts = {}) {
  const entries = Object.entries(counts).filter(([, n]) => n > 0)
    .sort((a, b) => b[1] - a[1] || String(a[0]).localeCompare(String(b[0]), 'zh'))
  const total = entries.reduce((s, [, n]) => s + n, 0)
  if (!total) return []
  const raw = entries.map(([errorType, count]) => ({ errorType, count, exact: (count / total) * 100 }))
  let assigned = 0
  for (const r of raw) { r.ratio = Math.floor(r.exact); assigned += r.ratio }
  const byRemainder = [...raw].sort((a, b) => (b.exact - b.ratio) - (a.exact - a.ratio))
  for (let i = 0; assigned < 100 && i < byRemainder.length; i++, assigned++) byRemainder[i].ratio++
  return raw.map(({ errorType, count, ratio }) => ({ errorType, count, ratio }))
}

/** 班级高频弱项：按受影响人数，再按待处理题数 */
export function classWeaknessSummary(perStudent = []) {
  const byKp = new Map()
  for (const s of perStudent || []) {
    for (const r of s.ranking || []) {
      const cur = byKp.get(r.knowledgePoint) || { knowledgePoint: r.knowledgePoint, students: 0, pendingCount: 0, scoreLost: 0, grades: [] }
      cur.students++; cur.pendingCount += r.pendingCount || 0; cur.scoreLost += r.scoreLost || 0
      if (s.grade && !cur.grades.includes(s.grade)) cur.grades.push(s.grade)
      byKp.set(r.knowledgePoint, cur)
    }
  }
  return [...byKp.values()].sort((a, b) => b.students - a.students
    || b.pendingCount - a.pendingCount
    || String(a.knowledgePoint).localeCompare(String(b.knowledgePoint), 'zh'))
}

/** DB 取数：单生统一弱项（诊断卷判定 + 全时段错题行 + 已确认攻克考点） */
export async function fetchUnifiedWeakness(studentId) {
  const { rows: stuRows } = await query(`SELECT grade FROM ${TABLES.STUDENTS} WHERE id = $1`, [studentId]).catch(() => ({ rows: [] }))
  const scope = semesterScopeForGrade(stuRows[0]?.grade)
  const [{ rows: diagQs }, { rows: wrongRows }, { rows: confirmedRows }] = await Promise.all([
    query(
      `SELECT q.id, q.is_correct, q.review_status, q.answer_source, q.updated_at, q.student_answer,
              COALESCE(m.knowledge_point, q.knowledge_point) AS kp, rq.score,
              EXISTS (SELECT 1 FROM diag_assignments a
                      JOIN ${TABLES.TASKS} t ON t.generated_exam_id = a.generated_exam_id
                      WHERE a.student_id = q.student_id
                        AND EXISTS (SELECT 1 FROM ${TABLES.GENERATED_EXAMS} e
                                     WHERE e.id = a.generated_exam_id
                                       AND e.question_ids @> jsonb_build_array(q.id::text))) AS has_sheet
         FROM ${TABLES.QUESTIONS} q
         LEFT JOIN diag_marks m ON m.question_id = q.id
         LEFT JOIN resource_questions rq ON rq.id = q.source_resource_question_id
        WHERE q.student_id = $1 AND q.source_kind = 'diagnosis' ORDER BY q.question_number, q.id`,
      [studentId]).catch(() => ({ rows: [] })),
    query(
      `SELECT q.knowledge_point, q.ai_tags, q.manual_tags, w.question_id, w.lifecycle_status,
              w.is_blank, w.error_type, w.added_at
         FROM ${TABLES.WRONG_QUESTIONS} w JOIN ${TABLES.QUESTIONS} q ON q.id = w.question_id
        WHERE w.student_id = $1 AND COALESCE(q.subject,'数学') = '数学'
          AND COALESCE(q.source_kind,'') <> 'diagnosis' AND q.is_complete = TRUE
        ORDER BY w.added_at, w.id`,
      [studentId]).catch(() => ({ rows: [] })),
    query(
      `SELECT knowledge_point, evidence->>'tier' AS tier, evidence->>'explainedAt' AS explained_at
         FROM diag_weakness WHERE student_id = $1`,
      [studentId]).catch(() => ({ rows: [] })),
  ])
  const diagResults = diagQs.map(q => {
    const bucket = q.has_sheet ? classifyQuestionResult(q) : 'unjudged'
    return { knowledgePoint: q.kp, correct: bucket === 'correct' ? true : bucket === 'wrong' ? false : null, score: q.score, at: q.updated_at }
  })
  const unified = buildUnifiedWeakness({
    diagResults,
    wrongRows: wrongRows.map(w => ({
      kp: kpOfWrongRow(w), questionId: w.question_id, lifecycle: w.lifecycle_status,
      isBlank: w.is_blank === true, errorType: w.error_type, at: w.added_at,
    })),
    scope,
    confirmedKps: confirmedRows.filter(r => r.tier === 'confirmed').map(r => r.knowledge_point),
    explainedAtByKp: Object.fromEntries(confirmedRows.filter(r => r.explained_at).map(r => [r.knowledge_point, r.explained_at])),
  })
  return { ...unified, scopeKnown: !!scope, diagQuestionCount: diagQs.length,
    judgedCount: diagResults.filter(r => r.correct != null).length }
}

/** 班级聚合：一次取全班错题行+诊断判定，逐生同一口径，再按受影响人数汇总 */
export async function fetchClassWeakness() {
  const { rows: students } = await query(`SELECT id, name, grade FROM ${TABLES.STUDENTS} ORDER BY name`).catch(() => ({ rows: [] }))
  const [{ rows: wrongRows }, { rows: diagQs }] = await Promise.all([
    query(`SELECT w.student_id, q.knowledge_point, q.ai_tags, q.manual_tags, w.question_id,
                  w.lifecycle_status, w.is_blank, w.error_type, w.added_at
             FROM ${TABLES.WRONG_QUESTIONS} w JOIN ${TABLES.QUESTIONS} q ON q.id = w.question_id
            WHERE COALESCE(q.subject,'数学') = '数学' AND COALESCE(q.source_kind,'') <> 'diagnosis' AND q.is_complete = TRUE`).catch(() => ({ rows: [] })),
    query(`SELECT q.student_id, q.is_correct, q.review_status, q.answer_source, q.updated_at,
                  COALESCE(m.knowledge_point, q.knowledge_point) AS kp, rq.score,
                  EXISTS (SELECT 1 FROM diag_assignments a
                          JOIN ${TABLES.TASKS} t ON t.generated_exam_id = a.generated_exam_id
                          WHERE a.student_id = q.student_id
                            AND EXISTS (SELECT 1 FROM ${TABLES.GENERATED_EXAMS} e
                                         WHERE e.id = a.generated_exam_id
                                           AND e.question_ids @> jsonb_build_array(q.id::text))) AS has_sheet
             FROM ${TABLES.QUESTIONS} q
             LEFT JOIN diag_marks m ON m.question_id = q.id
             LEFT JOIN resource_questions rq ON rq.id = q.source_resource_question_id
            WHERE q.source_kind = 'diagnosis'`).catch(() => ({ rows: [] })),
  ])
  const perStudent = students.map(st => {
    const scope = semesterScopeForGrade(st.grade)
    const u = buildUnifiedWeakness({
      diagResults: diagQs.filter(q => q.student_id === st.id).map(q => {
        const bucket = q.has_sheet ? classifyQuestionResult(q) : 'unjudged'
        return { knowledgePoint: q.kp, correct: bucket === 'correct' ? true : bucket === 'wrong' ? false : null, score: q.score, at: q.updated_at }
      }),
      wrongRows: wrongRows.filter(w => w.student_id === st.id).map(w => ({
        kp: kpOfWrongRow(w), questionId: w.question_id, lifecycle: w.lifecycle_status,
        isBlank: w.is_blank === true, errorType: w.error_type, at: w.added_at,
      })),
      scope,
    })
    return { studentId: st.id, name: st.name, grade: st.grade, top3: u.top3, suspended: u.suspended, ranking: u.ranking, counts: u.counts }
  })
  return { perStudent, classWeakness: classWeaknessSummary(perStudent), caliber: WEAKNESS_CALIBER }
}
