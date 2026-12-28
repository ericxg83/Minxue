import { query } from '../config/neon.js'

// 071: 陈昊煜年级数据修正（2026-12-28 点验发现）
// 学生诊断页显示「初一」，实际八年级（初二）；年级错导致弱项范围不套八上四章、
// 闵行八上段卷种子按年级发卷可能漏发。只改这一名学生、只在仍为「初一」时改，
// 幂等，不删数据。
export const migrateFixChenHaoyuGrade = async () => {
  await query(
    `UPDATE students SET grade = '初二' WHERE name = '陈昊煜' AND grade = '初一'`
  )
}
