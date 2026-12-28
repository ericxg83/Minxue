import { readFileSync } from 'node:fs'
import { query, TABLES } from '../config/neon.js'

/**
 * 真卷种子入库（2026-12-28）：杨浦六上/闵行八上 2025-2026 第一学期期末真卷，
 * 逐题抄录+独立验算（解答题来源无答案，参考为教研核定带推导）。
 * 启动时幂等 upsert 到 resources/resource_questions，并按原卷顺序拆 3 段
 * （10/10/7）给对应年级在读学生生成段卷进原有组卷历史（generated_exams），
 * 老师照旧在组卷历史看/打印/扫码批改，不新增页面；三开关不执行。
 */
import { splitIntoSegments, SEGMENT_MINUTES } from './examDiagnosisService.js'

const GRADE_ALIASES = { '六年级': ['六年级'], '八年级': ['初二', '八年级'] }
const SEGMENT_DATES = ['2026-12-29', '2026-12-30', '2026-12-31']
const SHORT_NAME = { '杨浦区': '杨浦六上期末真卷', '闵行区': '闵行八上期末真卷' }
let diagnostics = null
export const getDiagnosisPaperSeedDiagnostics = () => diagnostics

const papers = JSON.parse(readFileSync(new URL('../data/diagnosisPapers20261228.json', import.meta.url), 'utf8'))

export async function seedDiagnosisPapers() {
  try { return await seedInner() } catch (e) {
    diagnostics = { at: new Date().toISOString(), error: String(e?.message || e).slice(0, 300) }
    throw e
  }
}
async function seedInner() {
  const result = []
  for (const p of papers) {
    const meta = { district: p.district, schoolYear: p.schoolYear, pool: p.pool, source: '上海各区期末真卷', importedVia: 'diagnosis-seed-20261228' }
    const { rows: exist } = await query(
      `SELECT id FROM ${TABLES.RESOURCES} WHERE name = $1 AND metadata->>'importedVia' = 'diagnosis-seed-20261228' LIMIT 1`, [p.name])
    let resourceId = exist[0]?.id
    if (!resourceId) {
      const { rows } = await query(
        `INSERT INTO ${TABLES.RESOURCES} (resource_type, name, subject, grade, status, metadata)
         VALUES ('exam',$1,$2,$3,'published',$4) RETURNING id`,
        [p.name, p.subject, String(p.grade), JSON.stringify(meta)])
      resourceId = rows[0].id
    }
    const { rows: existing } = await query(
      `SELECT id, question_no FROM resource_questions WHERE resource_id = $1`, [resourceId])
    const byNo = new Map(existing.map(r => [Number(r.question_no), r.id]))
    let inserted = 0, updated = 0
    for (const q of p.questions) {
      const params = [q.content, q.questionType, JSON.stringify(q.options || []), String(q.answer),
        q.analysis || '', q.knowledgePoint ? [q.knowledgePoint] : [], q.knowledgePoint || null,
        p.pool, q.score ?? null, q.imageUrl || null]
      if (byNo.has(q.questionNo)) {
        await query(
          `UPDATE resource_questions SET content=$1, question_type=$2, options=$3, answer=$4,
             answer_source='manual', analysis=$5, tags=$6, knowledge_point=$7, pool=$8, score=$9, image_url=$10
           WHERE id=$11`, [...params, byNo.get(q.questionNo)])
        updated++
      } else {
        await query(
          `INSERT INTO resource_questions
             (resource_id, unit_id, question_no, sub_no, content, question_type, options,
              parent_stem, answer, answer_source, analysis, tags, knowledge_point, pool, score, image_url)
           VALUES ($1,NULL,$2,'',$3,$4,$5,NULL,$6,'manual',$7,$8,$9,$10,$11,$12)`,
          [resourceId, q.questionNo, ...params])
        inserted++
      }
    }
    // 拆段进组卷历史：对应年级在读学生，每人 3 段，幂等（diag_assignments 唯一键）
    const { rows: bank } = await query(
      `SELECT * FROM resource_questions WHERE resource_id = $1 ORDER BY question_no`, [resourceId])
    const segments = splitIntoSegments(bank)
    const { rows: students } = await query(
      `SELECT id, name, grade FROM ${TABLES.STUDENTS}
        WHERE grade = ANY($1::text[]) AND COALESCE(enrollment_status,'active') != 'paused'`,
      [GRADE_ALIASES[p.grade] || [p.grade]])
    // 存量段卷名去掉硬日期后缀（进度驱动口径），幂等
    await query(
      `UPDATE ${TABLES.GENERATED_EXAMS} SET name = regexp_replace(name, '（[0-9]+/[0-9]+）$', '')
        WHERE exam_kind='diagnosis' AND name ~ '（[0-9]+/[0-9]+）$'`).catch(() => {})
    let examsCreated = 0, examsExisted = 0
    for (const st of students) {
      for (let i = 0; i < 3; i++) {
        const segmentNo = i + 1
        const { rows: existA } = await query(
          `SELECT generated_exam_id FROM diag_assignments WHERE student_id=$1 AND resource_id=$2 AND phase='diagnosis' AND segment_no=$3`,
          [st.id, resourceId, segmentNo])
        if (existA.length) { examsExisted++; continue }
        const questionIds = []
        for (const q of segments[i]) {
          const { rows } = await query(
            `INSERT INTO ${TABLES.QUESTIONS}
               (task_id, student_id, content, options, answer, status, question_type, subject,
                analysis, parent_stem, image_url, question_number, ai_tags,
                source_kind, source_resource_question_id, knowledge_point)
             VALUES (NULL,$1,$2,$3,$4,'pending',$5,$6,$7,$8,$9,$10,$11,'diagnosis',$12,$13) RETURNING id`,
            [st.id, q.content, JSON.stringify(Array.isArray(q.options) ? q.options : []),
             String(q.answer ?? ''), ['choice', 'fill', 'answer', 'judge'].includes(q.question_type) ? q.question_type : 'answer',
             p.subject, q.analysis || '', q.parent_stem || null, q.image_url || null,
             q.question_no ?? null, JSON.stringify(q.knowledge_point ? [q.knowledge_point] : []),
             q.id, q.knowledge_point || null])
          questionIds.push(rows[0].id)
        }
        const examName = `${SHORT_NAME[p.district] || p.name}·第${segmentNo}段` // 进度驱动，不写死日期（缺勤顺延）
        const { rows: examRows } = await query(
          `INSERT INTO ${TABLES.GENERATED_EXAMS} (student_id, name, question_ids, exam_kind, pool, segment_no, meta)
           VALUES ($1,$2,$3,'diagnosis','diagnosis',$4,$5) RETURNING id`,
          [st.id, examName, JSON.stringify(questionIds), segmentNo,
           JSON.stringify({ resourceId, grade: p.grade, via: 'diagnosis-seed-20261228' })])
        await query(
          `INSERT INTO diag_assignments (student_id, resource_id, grade, subject, phase, segment_no, generated_exam_id, scheduled_date, meta)
           VALUES ($1,$2,$3,$4,'diagnosis',$5,$6,$7,$8)`,
          [st.id, resourceId, p.grade, p.subject, segmentNo, examRows[0].id, SEGMENT_DATES[i],
           JSON.stringify({ minutes: SEGMENT_MINUTES[i], questionCount: segments[i].length })])
        examsCreated++
      }
    }
    result.push({ name: p.name, grade: p.grade, district: p.district, questionCount: p.questions.length, inserted, updated,
      segmentCounts: segments.map(s => s.length), studentCount: students.length, examsCreated, examsExisted })
  }
  diagnostics = { at: new Date().toISOString(), papers: result }
  return diagnostics
}
