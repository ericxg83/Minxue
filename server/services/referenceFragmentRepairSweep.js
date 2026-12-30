/**
 * 存量残缺参考修复（2026-12-26 用户拍板「3道参考改完整，2处误判改回对」）。
 *
 * 背景：抽样审计+逐道核实锤 3 道参考结论被抽取截断（推导本身正确）：
 *   Q11 比例证明「DC/DF 均成立」、Q2 平行四边形「AF/FD」、
 *   Q19 根式「+√6」（漏 3，正确 3+√6；同题两卷，两名学生答对被判错）。
 * 生成侧截断根因已于 4d61df0 修复并加残缺片段闸，本清扫只收口这 4 处存量。
 *
 * 护栏（任一不符只记录不改）：
 *   1. 短 id 前缀恰好命中 1 行；
 *   2. 存量 answer 与核实时的残缺原文逐字一致（乐观锁，老师已改过就不动）；
 *   3. review_status 为空（人工确认过的参考绝不动）；
 *   4. Q19 两处须仍是 is_correct=false 且学生答案为 3+√6（误判形态未变才改判）。
 * 改前整行快照（题目行+错题本行+掌握度行）落 reference_repair_backups，
 * 回滚据快照恢复 answer/is_correct 并重走结算。
 * 改判走 finalizeRejudgeResult（与老师 PC 改判同一结算：错题本移除+
 * 掌握度冲正+结算审计），再补 judgements 审计行；不直接改库绕过结算。
 * Q2 证明题学生已作答未判定：只改参考，不擅自判定（证明仍转人工看过程）。
 * 幂等：answer 已是完整结论 ⇒ alreadyDone，不重复结算。
 */
import { query, TABLES } from '../config/neon.js'
import { sweepIntervalMs } from '../utils/sweepInterval.js'
import { finalizeRejudgeResult } from './gradingFinalizer.js'
import { createJudgement } from './neonService.js'
import { answersEquivalent } from '../utils/answerConsensus.js'

export const REPAIR_KEY = 'reference-fragment-20261226'

export const REPAIR_TARGETS = [
  { prefix: '0bdecbfc', oldAnswer: 'DC/DF 均成立', newAnswer: '(1) AB/EB=DC/FC；(2) AB/AE=DC/DF', flipToCorrect: false },
  { prefix: 'a0ea0d0d', oldAnswer: 'AF/FD', newAnswer: 'AE/AB=AF/FD', flipToCorrect: false },
  { prefix: 'b85491fd', oldAnswer: '+√6', newAnswer: '3+√6', flipToCorrect: true },
  { prefix: 'fcc70ec3', oldAnswer: '+√6', newAnswer: '3+√6', flipToCorrect: true },
]

const normAnswer = (v) => String(v ?? '').replace(/\s+/g, '')
// 学生答案可能是完整过程（末行「=3+√6」）：取末个等号后的结论做等价判定
const studentConclusionEquivalent = (studentAnswer, expected) => {
  const text = String(studentAnswer ?? '')
  if (answersEquivalent(text, expected)) return true
  const tail = text.split(/[=＝]/).pop()
  return answersEquivalent(tail, expected)
}

let _diag = { runs: 0, lastRunAt: null, repaired: 0, flipped: 0, alreadyDone: 0, skipped: [] }
export const getReferenceFragmentRepairDiagnostics = () => ({ ..._diag, skipped: [..._diag.skipped] })

async function ensureBackupTable() {
  await query(`
    CREATE TABLE IF NOT EXISTS reference_repair_backups (
      id SERIAL PRIMARY KEY,
      repair_key TEXT NOT NULL,
      question_id UUID NOT NULL,
      snapshot JSONB NOT NULL,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      UNIQUE (repair_key, question_id)
    )`)
}

async function snapshotQuestion(q) {
  const { rows: wq } = await query(
    `SELECT * FROM ${TABLES.WRONG_QUESTIONS} WHERE student_id = $1 AND question_id = $2`,
    [q.student_id, q.id]
  ).catch(() => ({ rows: [] }))
  const { rows: mastery } = await query(
    `SELECT km.* FROM ${TABLES.KNOWLEDGE_MASTERY} km
       JOIN ${TABLES.QUESTION_KNOWLEDGE} qk ON qk.kp_id = km.kp_id
      WHERE km.student_id = $1 AND qk.question_id = $2`,
    [q.student_id, q.id]
  ).catch(() => ({ rows: [] }))
  return { question: q, wrongQuestions: wq, knowledgeMastery: mastery, backedUpAt: new Date().toISOString() }
}

let _running = false

export const sweepReferenceFragmentRepair = async ({ logTag = 'reference_fragment_repair' } = {}) => {
  if (_running) return { skippedRun: true }
  _running = true
  const result = { repaired: 0, flipped: 0, alreadyDone: 0, skipped: [] }
  try {
    await ensureBackupTable()
    for (const target of REPAIR_TARGETS) {
      const { rows } = await query(
        `SELECT * FROM ${TABLES.QUESTIONS} WHERE id::text LIKE $1 AND deleted_at IS NULL`,
        [`${target.prefix}%`]
      )
      if (rows.length !== 1) {
        result.skipped.push({ prefix: target.prefix, reason: `命中${rows.length}行` })
        continue
      }
      const q = rows[0]
      if (normAnswer(q.answer) === normAnswer(target.newAnswer)) {
        // 参考已改完整；Q19 若判定仍错且形态未变，补走改判（上轮中途失败的续跑）
        if (target.flipToCorrect && q.is_correct === false && studentConclusionEquivalent(q.student_answer, target.newAnswer) && !q.review_status) {
          await flipVerdict(q, target, logTag)
          result.flipped++
        } else {
          result.alreadyDone++
        }
        continue
      }
      if (String(q.answer ?? '').trim() !== target.oldAnswer) {
        result.skipped.push({ prefix: target.prefix, reason: '存量答案与核实原文不一致' })
        continue
      }
      if (q.review_status) {
        result.skipped.push({ prefix: target.prefix, reason: '人工已确认，不动' })
        continue
      }
      if (target.flipToCorrect) {
        if (q.is_correct !== false) {
          result.skipped.push({ prefix: target.prefix, reason: '判定形态已变（非判错）' })
          continue
        }
        if (!studentConclusionEquivalent(q.student_answer, target.newAnswer)) {
          result.skipped.push({ prefix: target.prefix, reason: `学生答案与3+√6不等价（实存:${normAnswer(q.student_answer).slice(0, 40)}）` })
          continue
        }
      }

      // 改前备份（整行快照，幂等：同 repair_key+question 只存首份）
      const snapshot = await snapshotQuestion(q)
      await query(
        `INSERT INTO reference_repair_backups (repair_key, question_id, snapshot)
         VALUES ($1, $2, $3) ON CONFLICT (repair_key, question_id) DO NOTHING`,
        [REPAIR_KEY, q.id, JSON.stringify(snapshot)]
      )

      // 只改结论字段为完整结论，推导保留；清针对旧参考的存疑标注（与 PUT 改写同口径）
      const { rows: updated } = await query(
        `UPDATE ${TABLES.QUESTIONS}
            SET answer = $1,
                ai_answer_risk_reason = NULL,
                answer_exception = FALSE,
                answer_exception_reason = NULL,
                updated_at = NOW()
          WHERE id = $2 AND btrim(COALESCE(answer, '')) = $3 AND review_status IS NULL
          RETURNING *`,
        [target.newAnswer, q.id, target.oldAnswer]
      )
      if (updated.length !== 1) {
        result.skipped.push({ prefix: target.prefix, reason: '乐观锁未命中' })
        continue
      }
      const updatedQ = updated[0]
      result.repaired++
      console.log(`🧹 [${logTag}] q=${target.prefix} 参考结论已改完整`)

      // 同步 question_cache 权威字段（与 PUT cache_id 同步同口径）
      if (updatedQ.cache_id) {
        await query(
          `UPDATE ${TABLES.QUESTION_CACHE} SET answer = $1, updated_at = NOW() WHERE id = $2`,
          [target.newAnswer, updatedQ.cache_id]
        ).catch(e => console.error(`[${logTag}] cache同步失败 q=${target.prefix}:`, e.message))
      }

      if (target.flipToCorrect) {
        await flipVerdict(updatedQ, target, logTag)
        result.flipped++
      }
    }
    // 只读回读四处现状作验证证据（参考结论/判定/错题本行数，不带学生姓名）
    result.state = []
    for (const target of REPAIR_TARGETS) {
      const { rows } = await query(
        `SELECT q.answer, q.is_correct, q.review_status,
                (SELECT COUNT(*)::int FROM ${TABLES.WRONG_QUESTIONS} w
                  WHERE w.student_id = q.student_id AND w.question_id = q.id) AS wrong_book_rows,
                (SELECT COUNT(*)::int FROM reference_repair_backups b
                  WHERE b.repair_key = $2 AND b.question_id = q.id) AS backup_rows
           FROM ${TABLES.QUESTIONS} q WHERE q.id::text LIKE $1 AND q.deleted_at IS NULL`,
        [`${target.prefix}%`, REPAIR_KEY]
      ).catch(() => ({ rows: [] }))
      const r = rows[0] || {}
      result.state.push({
        prefix: target.prefix, answer: r.answer ?? null, isCorrect: r.is_correct ?? null,
        reviewStatus: r.review_status ?? null, wrongBookRows: r.wrong_book_rows ?? null,
        backupRows: r.backup_rows ?? null,
      })
    }
  } finally {
    _running = false
    _diag = { runs: _diag.runs + 1, lastRunAt: new Date().toISOString(), ...result }
  }
  if (result.repaired || result.flipped || result.skipped.length) {
    console.log(`🧹 [${logTag}] 改参考${result.repaired}处、改判${result.flipped}处、已完成${result.alreadyDone}处、跳过${JSON.stringify(result.skipped)}`)
  }
  return result
}

async function flipVerdict(q, target, logTag) {
  // 与老师 PC 改判同一结算路径：错题本移除 + 掌握度冲正 + 结算审计
  const settle = await finalizeRejudgeResult({
    question: { ...q, answer: target.newAnswer, is_correct: true },
    isCorrect: true,
    oldIsCorrect: false,
    source: 'reference_repair',
    manualOverride: true,
  })
  await createJudgement({
    questionId: q.id,
    studentId: q.student_id,
    source: 'pc_edit',
    isCorrect: true,
    metadata: {
      oldIsCorrect: false,
      editedFields: ['answer', 'is_correct'],
      repairKey: REPAIR_KEY,
      reason: '存量参考残缺（+√6漏3）误判，用户2026-12-26拍板改参考+改判回对',
      settleSkipped: settle?.skipped === true,
    },
  }).catch(e => console.error(`[${logTag}] judgements写入失败 q=${target.prefix}:`, e.message))
  console.log(`🧹 [${logTag}] q=${target.prefix} 误判已改回对（结算${settle?.skipped ? '幂等跳过' : '完成'}）`)
  return settle
}

export function scheduleReferenceFragmentRepairSweep() {
  if (/^(0|false|off)$/i.test(String(process.env.REFERENCE_FRAGMENT_REPAIR_ENABLED || ''))) {
    console.log('🧹 存量残缺参考修复：已通过 REFERENCE_FRAGMENT_REPAIR_ENABLED 关闭')
    return
  }
  const run = async (trigger) => {
    try { await sweepReferenceFragmentRepair({ logTag: `reference_fragment_repair:${trigger}` }) }
    catch (e) { console.error(`[reference_fragment_repair] (${trigger}) 异常:`, e.message) }
  }
  setTimeout(() => run('startup'), 25_000).unref?.()
  setInterval(() => run('interval'), sweepIntervalMs(10 * 60_000)).unref?.()
  console.log('🧹 存量残缺参考修复：已排程（启动后 25s 首扫，之后每 10min，幂等）')
}

export default { sweepReferenceFragmentRepair, scheduleReferenceFragmentRepairSweep, getReferenceFragmentRepairDiagnostics, REPAIR_TARGETS, REPAIR_KEY }
