import { query } from '../config/neon.js'

// 070: questions.task_id 放宽为可空（2026-12-28）
// 组卷历史里的卷（generated_exams）题目不挂作业任务，task_id 本应为空；
// 生产库该列 NOT NULL 导致补题组卷/诊断段卷插入直接失败。纯放宽约束，
// 不删数据、不改存量行。
export const migrateQuestionsTaskNullable = async () => {
  await query(`ALTER TABLE questions ALTER COLUMN task_id DROP NOT NULL`)
}
