import { query } from '../config/neon.js'

// ============================================================
// 069: 整卷拆段诊断接入（2026-12-28 负责人拍板开工）
//
// 背景：六、八年级数学换打法——整套上海各区期末真卷按原卷题型顺序拆
// 3 段做完定 Top2 弱项，再从其他同类真卷抽题强攻、复测验收；旧错题池
// 冻结为后台交叉验证，不再作每日任务来源。扫码批改复用 generated_exams
// + /retry-task/:id 既有链路，本迁移只纯加法补标记列与诊断小表：
//   · generated_exams.exam_kind/pool/segment_no/meta —— 卷的用途与池归属
//     （诊断/训练/复测三池隔离靠 pool + questions.source_resource_question_id）
//   · questions.source_kind —— 作答来源分源（作业/诊断/训练/复测/原题回访），
//     掌握度三指标（日常/考试/迁移）分开算、原题重做不计考试掌握度
//   · questions.knowledge_point / resource_questions.knowledge_point ——
//     考点名（红黄灯双证与旧池频次查询的对齐键；旧题另走 tags/question_knowledge）
//   · wrong_questions.pool_status —— active/frozen，冻结只改标记不删数据
//   · diag_assignments/diag_marks/diag_weakness/diag_switches —— 诊断计划、
//     错因快码、老师确认的弱项、停旧计划等开关
// 全部 IF NOT EXISTS，历史行不受影响；不删任何学生数据。
// ============================================================
export const migrateDiagnosisBridge = async () => {
  const stmts = [
    `ALTER TABLE generated_exams ADD COLUMN IF NOT EXISTS exam_kind TEXT`,
    `ALTER TABLE generated_exams ADD COLUMN IF NOT EXISTS pool TEXT`,
    `ALTER TABLE generated_exams ADD COLUMN IF NOT EXISTS segment_no INTEGER`,
    `ALTER TABLE generated_exams ADD COLUMN IF NOT EXISTS meta JSONB DEFAULT '{}'::jsonb`,
    `ALTER TABLE questions ADD COLUMN IF NOT EXISTS source_kind TEXT`,
    `ALTER TABLE questions ADD COLUMN IF NOT EXISTS source_resource_question_id UUID`,
    `ALTER TABLE questions ADD COLUMN IF NOT EXISTS knowledge_point TEXT`,
    `ALTER TABLE resource_questions ADD COLUMN IF NOT EXISTS knowledge_point TEXT`,
    `ALTER TABLE resource_questions ADD COLUMN IF NOT EXISTS pool TEXT`,
    `ALTER TABLE resource_questions ADD COLUMN IF NOT EXISTS score NUMERIC`,
    `ALTER TABLE wrong_questions ADD COLUMN IF NOT EXISTS pool_status TEXT DEFAULT 'active'`,
    `CREATE TABLE IF NOT EXISTS diag_assignments (
       id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
       student_id UUID NOT NULL REFERENCES students(id) ON DELETE CASCADE,
       resource_id UUID,
       grade TEXT,
       subject TEXT DEFAULT '数学',
       phase TEXT NOT NULL DEFAULT 'diagnosis',
       segment_no INTEGER,
       generated_exam_id UUID,
       scheduled_date DATE,
       status TEXT DEFAULT 'pending',
       meta JSONB DEFAULT '{}'::jsonb,
       created_at TIMESTAMPTZ DEFAULT NOW(),
       updated_at TIMESTAMPTZ DEFAULT NOW(),
       UNIQUE(student_id, resource_id, phase, segment_no)
     )`,
    `CREATE TABLE IF NOT EXISTS diag_marks (
       id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
       student_id UUID NOT NULL,
       generated_exam_id UUID,
       question_id UUID NOT NULL,
       error_code TEXT NOT NULL,
       knowledge_point TEXT,
       created_at TIMESTAMPTZ DEFAULT NOW(),
       updated_at TIMESTAMPTZ DEFAULT NOW(),
       UNIQUE(generated_exam_id, question_id)
     )`,
    `CREATE TABLE IF NOT EXISTS diag_weakness (
       id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
       student_id UUID NOT NULL REFERENCES students(id) ON DELETE CASCADE,
       knowledge_point TEXT NOT NULL,
       light TEXT NOT NULL,
       rank INTEGER,
       evidence JSONB DEFAULT '{}'::jsonb,
       status TEXT DEFAULT 'confirmed',
       created_at TIMESTAMPTZ DEFAULT NOW(),
       updated_at TIMESTAMPTZ DEFAULT NOW(),
       UNIQUE(student_id, knowledge_point, light)
     )`,
    `CREATE TABLE IF NOT EXISTS diag_switches (
       key TEXT PRIMARY KEY,
       value JSONB DEFAULT '{}'::jsonb,
       updated_at TIMESTAMPTZ DEFAULT NOW()
     )`,
    `CREATE INDEX IF NOT EXISTS idx_questions_source_kind ON questions(student_id, source_kind)`,
    `CREATE INDEX IF NOT EXISTS idx_questions_source_rq ON questions(student_id, source_resource_question_id)`,
    `CREATE INDEX IF NOT EXISTS idx_diag_assignments_student ON diag_assignments(student_id, phase)`,
  ]
  for (const sql of stmts) await query(sql)
  console.log('✅ [迁移069] 整卷拆段诊断标记列与小表就绪')
}
