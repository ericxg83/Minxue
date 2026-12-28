import { readFileSync } from 'node:fs'
import { query, TABLES } from '../config/neon.js'

/**
 * 真卷种子入库（2026-12-28）：杨浦六上/闵行八上 2025-2026 第一学期期末真卷，
 * 逐题抄录+独立验算（解答题来源无答案，参考为教研核定带推导）。
 * 启动时幂等 upsert 到 resources/resource_questions，诊断页题集下拉直接可见；
 * 不给任何学生发卷（建计划选学生由老师在诊断页操作），三开关不执行。
 */
let diagnostics = null
export const getDiagnosisPaperSeedDiagnostics = () => diagnostics

const papers = JSON.parse(readFileSync(new URL('../data/diagnosisPapers20261228.json', import.meta.url), 'utf8'))

export async function seedDiagnosisPapers() {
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
    result.push({ name: p.name, grade: p.grade, district: p.district, questionCount: p.questions.length, inserted, updated })
  }
  diagnostics = { at: new Date().toISOString(), papers: result }
  return diagnostics
}
