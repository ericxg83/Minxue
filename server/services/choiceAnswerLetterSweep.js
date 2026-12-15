/**
 * 「选择题参考答案字母化」存量清扫（2026-12-15）。
 *
 * 事故形态：AI 现场解答选择题只给出选项内容（如两正方形周长和 `m+n`），
 * 参考答案原样存成表达式而不是字母 A（六年级数学周末卷 15 第 5 题截图）。
 * 生成层已修复（normalizeGeneratedAnswer 存字母），但存量记录不会自己变，
 * 负责人明确要求截图那道也要修 ⇒ 本清扫把存量同类记录一并收口：
 *
 *   · 只动 question_type='choice'、options 齐全、answer 不是单个字母的题；
 *   · 判据与生成层同源（normalizeChoiceReferenceAnswer）：自带字母认字母，
 *     只有内容时唯一命中选项才映射，认不出/不唯一一律不动；
 *   · 纯英文单词形态（英语选词填空词框答案）不强转，保持存单词；
 *   · 只改 answer 字段本身；若改后重判结论与原 is_correct 不同、且老师
 *     未人工复核（review_status 为空），走 finalizeRejudgeResult 同步
 *     错题本/掌握度/审计（source=auto_backfill，与人工点击可区分）；
 *     老师已人工拍板的题只改答案显示，不推翻人工结论。
 *
 * 幂等：改完 answer 即单个字母，下一轮 SQL 直接排除；认不出的题每轮
 * 会被重新扫到但不写库（只读比对，成本可忽略），单轮上限防大表拖长。
 */
import { query, TABLES } from '../config/neon.js'
import { judgeAnswer, normalizeChoiceReferenceAnswer } from './judgeService.js'
import { finalizeRejudgeResult } from './gradingFinalizer.js'

export const CHOICE_LETTER_SWEEP_LIMIT = 200

export const CANDIDATE_SQL = `
  SELECT id, student_id, task_id, content, options, answer, student_answer,
         question_type, is_correct, review_status, answer_source, confidence,
         cache_id, status, subject
    FROM ${TABLES.QUESTIONS}
   WHERE deleted_at IS NULL
     AND question_type = 'choice'
     AND answer IS NOT NULL AND btrim(answer) <> ''
     AND btrim(answer) !~ '^[A-Ha-h]$'
     AND options IS NOT NULL
     AND jsonb_typeof(options) = 'array'
     AND jsonb_array_length(options) >= 2
   ORDER BY updated_at DESC
   LIMIT $1`

let _running = false

export const sweepChoiceAnswerLetters = async ({ limit = CHOICE_LETTER_SWEEP_LIMIT, logTag = 'choice_letter_sweep' } = {}) => {
  if (_running) return { scanned: 0, converted: 0, rejudged: 0, skippedRun: true }
  _running = true
  try {
    const { rows } = await query(CANDIDATE_SQL, [limit])
    let converted = 0
    let rejudged = 0
    for (const q of rows) {
      const letter = normalizeChoiceReferenceAnswer(q.answer, q.options)
      if (!letter || letter === String(q.answer).trim()) continue
      // 乐观锁：只改仍是旧答案的那一行，老师同时在改题时不覆盖她的新值
      const { rowCount } = await query(
        `UPDATE ${TABLES.QUESTIONS}
            SET answer = $1, updated_at = NOW()
          WHERE id = $2 AND answer = $3`,
        [letter, q.id, q.answer]
      )
      if (!rowCount) continue
      converted++
      // question_cache 权威字段同步（与 PUT /api/questions/:id 同口径）
      if (q.cache_id) {
        await query(
          `UPDATE ${TABLES.QUESTION_CACHE} SET answer = $1, updated_at = NOW() WHERE id = $2`,
          [letter, q.cache_id]
        ).catch(e => console.error(`[${logTag}] cache 同步失败 q=${String(q.id).slice(0, 8)}:`, e.message))
      }
      // 重判翻案：学生答案在、老师未人工复核、且新结论与旧结论不同才结算。
      // 截图题学生选 C、参考 A，结论仍是错 ⇒ 只改答案显示，不动结算。
      const studentAnswer = String(q.student_answer || '').trim()
      if (studentAnswer && studentAnswer !== '未作答' && !q.review_status && q.student_id) {
        const judgment = judgeAnswer(studentAnswer, letter, q.question_type, q.options)
        if ((judgment.isCorrect === true || judgment.isCorrect === false) &&
            judgment.isCorrect !== q.is_correct) {
          try {
            await finalizeRejudgeResult({
              question: { ...q, answer: letter },
              isCorrect: judgment.isCorrect,
              oldIsCorrect: q.is_correct,
              source: 'auto_backfill',
              manualOverride: false,
              confidence: q.confidence,
            })
            rejudged++
          } catch (e) {
            console.error(`[${logTag}] 重判结算失败 q=${String(q.id).slice(0, 8)}:`, e.message)
          }
        }
      }
    }
    if (converted > 0) {
      console.log(`🔤 [${logTag}] 选择题参考答案字母化：扫描 ${rows.length}，改写 ${converted}，重判翻案 ${rejudged}`)
    }
    return { scanned: rows.length, converted, rejudged }
  } finally {
    _running = false
  }
}

/**
 * 排程：启动后 20 秒首扫（负责人正等着截图那题变 A），之后每 10 分钟一轮。
 * 开关 CHOICE_LETTER_SWEEP_ENABLED=false/0/off 可关停。
 */
export function scheduleChoiceAnswerLetterSweep() {
  if (/^(0|false|off)$/i.test(String(process.env.CHOICE_LETTER_SWEEP_ENABLED || ''))) {
    console.log('🔤 选择题参考答案字母化清扫：已通过 CHOICE_LETTER_SWEEP_ENABLED 关闭')
    return
  }
  const run = async (trigger) => {
    try { await sweepChoiceAnswerLetters({ logTag: `choice_letter_sweep:${trigger}` }) }
    catch (e) { console.error(`[choice_letter_sweep] (${trigger}) 异常:`, e.message) }
  }
  setTimeout(() => run('startup'), 20_000).unref?.()
  setInterval(() => run('interval'), 10 * 60_000).unref?.()
  console.log('🔤 选择题参考答案字母化清扫：已排程（启动后 20s 首扫，之后每 10min）')
}

export default { sweepChoiceAnswerLetters, scheduleChoiceAnswerLetterSweep, CANDIDATE_SQL }
