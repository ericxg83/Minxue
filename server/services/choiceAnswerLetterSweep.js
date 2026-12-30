/**
 * 「选择题参考答案字母化」存量清扫（2026-12-15，2026-12-24 扩形态闸）。
 *
 * 事故形态一：AI 现场解答选择题只给出选项内容（如两正方形周长和 `m+n`），
 * 参考答案原样存成表达式而不是字母 A（六年级数学周末卷 15 第 5 题截图）。
 * 事故形态二（2026-12-24）：双空选择题模型只回第一个空的词 "swimming"
 * （C=swimming, doing / D=swimming, to do 两项的前半，不唯一），共识投票
 * 2/3 压过字母 C 原样入库，学生选 C 被判错。生成层已修复（形态闸拒收），
 * 但存量记录不会自己变 ⇒ 本清扫把存量同类记录一并收口：
 *
 *   · 只动 question_type='choice'、options 齐全、answer 不是单个字母的题；
 *   · 判据与生成层同源（classifyChoiceReference）：
 *     - letter/mapped（自带字母或与选项全文唯一对应）→ 改写成字母，
 *       未人工复核的按新字母重判结算（翻正/翻错都走 finalize）；
 *     - word_bank（选词填空词框单词）/ multi（多选字母串）→ 合法形态不动；
 *     - partial/invalid（部分匹配/对不上选项表）→ 形态错误：
 *       人工已拍板的绝不动（只计数）；未人工的先撤旧判定（is_correct
 *       置空、移出错题本），再触发单题重算（带选项、只回字母的形态闸
 *       在生成层把关）；重算仍给不出合格字母则清空无效参考、标异常
 *       转待人工/补扫，绝不留着形态错误的参考继续判错。
 *   · question_cache 同步：改字母同步新字母，清参考同步清空，
 *     防同指纹缓存把形态错误传染给其他学生。
 *
 * 幂等：改完 answer 即单个字母、清完 answer 即空，下一轮 SQL 直接排除；
 * word_bank/multi 每轮会被重新扫到但不写库。重算每轮上限防烧额度。
 * 诊断经 getChoiceLetterSweepDiagnostics 进 health，清扫计数可核。
 */
import { query, TABLES } from '../config/neon.js'
import { sweepIntervalMs } from '../utils/sweepInterval.js'
import { judgeAnswer, classifyChoiceReference } from './judgeService.js'
import { finalizeRejudgeResult } from './gradingFinalizer.js'
import { recomputeQuestionAnswer } from './recomputeAnswerCore.js'

export const CHOICE_LETTER_SWEEP_LIMIT = 200
export const CHOICE_RECOMPUTE_PER_ROUND = 3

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
let _lastRun = null

export const getChoiceLetterSweepDiagnostics = () => _lastRun

export const sweepChoiceAnswerLetters = async ({ limit = CHOICE_LETTER_SWEEP_LIMIT, logTag = 'choice_letter_sweep' } = {}) => {
  if (_running) return { scanned: 0, converted: 0, rejudged: 0, skippedRun: true }
  _running = true
  const stats = {
    at: new Date().toISOString(), scanned: 0, converted: 0, rejudged: 0,
    flippedCorrect: 0, wordBankKept: 0, multiKept: 0,
    formInvalid: 0, withdrawn: 0, recomputed: 0, clearedToManual: 0,
    manualPreserved: 0, letterOrNormalized: 0, placeholderWithdrawn: 0,
    maryRecomputed: 0, cacheFixed: 0, cacheCleared: 0, cacheContentCleaned: 0,
  }
  try {
    const { rows } = await query(CANDIDATE_SQL, [limit])
    stats.scanned = rows.length
    let recomputeBudget = CHOICE_RECOMPUTE_PER_ROUND
    for (const q of rows) {
      const cls = classifyChoiceReference(q.answer, q.options)
      if (cls.kind === 'word_bank') {
        // 词框单词合法的前提是学生也写单词（选词填空）。学生写的是选项
        // 字母时这就是选择题，参考必须字母化（2026-12-24 候翔宇 was/A
        // 判错残留：参考显单词、学生写字母，形态不一致）。
        const stu = String(q.student_answer || '').trim()
        if (/^[A-Ha-h]$/.test(stu) && cls.letter) {
          const { rowCount } = await query(
            `UPDATE ${TABLES.QUESTIONS} SET answer = $1, updated_at = NOW()
              WHERE id = $2 AND answer = $3`, [cls.letter, q.id, q.answer])
          if (rowCount) {
            stats.converted++
            if (q.cache_id) {
              await query(`UPDATE ${TABLES.QUESTION_CACHE} SET answer = $1, updated_at = NOW() WHERE id = $2`,
                [cls.letter, q.cache_id]).catch(() => {})
            }
            if (!q.review_status && q.student_id) {
              const judgment = judgeAnswer(stu, cls.letter, q.question_type, q.options)
              if ((judgment.isCorrect === true || judgment.isCorrect === false) &&
                  judgment.isCorrect !== q.is_correct) {
                await finalizeRejudgeResult({
                  question: { ...q, answer: cls.letter }, isCorrect: judgment.isCorrect,
                  oldIsCorrect: q.is_correct, source: 'auto_backfill',
                  manualOverride: false, confidence: q.confidence,
                }).catch(e => console.error(`[${logTag}] 词框字母化重判失败:`, e.message))
                stats.rejudged++
                if (judgment.isCorrect === true && q.is_correct === false) stats.flippedCorrect++
              }
            }
            continue
          }
        }
        stats.wordBankKept++; continue
      }
      if (cls.kind === 'multi') { stats.multiKept++; continue }

      if (cls.kind === 'letter' || cls.kind === 'mapped') {
        const letter = cls.letter
        if (!letter || letter === String(q.answer).trim()) continue
        // 乐观锁：只改仍是旧答案的那一行，老师同时在改题时不覆盖她的新值
        const { rowCount } = await query(
          `UPDATE ${TABLES.QUESTIONS}
              SET answer = $1, updated_at = NOW()
            WHERE id = $2 AND answer = $3`,
          [letter, q.id, q.answer]
        )
        if (!rowCount) continue
        stats.converted++
        // question_cache 权威字段同步（与 PUT /api/questions/:id 同口径）
        if (q.cache_id) {
          await query(
            `UPDATE ${TABLES.QUESTION_CACHE} SET answer = $1, updated_at = NOW() WHERE id = $2`,
            [letter, q.cache_id]
          ).catch(e => console.error(`[${logTag}] cache 同步失败 q=${String(q.id).slice(0, 8)}:`, e.message))
        }
        // 重判翻案：学生答案在、老师未人工复核、且新结论与旧结论不同才结算。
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
              stats.rejudged++
              if (judgment.isCorrect === true && q.is_correct === false) stats.flippedCorrect++
            } catch (e) {
              console.error(`[${logTag}] 重判结算失败 q=${String(q.id).slice(0, 8)}:`, e.message)
            }
          }
        }
        continue
      }

      // partial / invalid：参考答案形态错误，不足以判对错。
      stats.formInvalid++
      if (q.review_status) { stats.manualPreserved++; continue }

      // 先撤旧判定（无依据的判对/判错都撤），移出错题本，标异常原因；
      // 参考先保留原样供重算 force 覆盖，重算失败再清空。
      const wasJudged = q.is_correct === true || q.is_correct === false
      if (wasJudged) {
        const { rowCount } = await query(
          `UPDATE ${TABLES.QUESTIONS}
              SET is_correct = NULL, status = 'pending',
                  answer_exception = TRUE,
                  answer_exception_reason = $1,
                  updated_at = NOW()
            WHERE id = $2 AND answer = $3 AND review_status IS NULL`,
          [`选择题参考答案形态错误（原为「${String(q.answer).slice(0, 30)}」，不是选项字母），已撤判定并自动重算`,
           q.id, q.answer]
        )
        if (rowCount) {
          stats.withdrawn++
          if (q.student_id) {
            await query(
              `DELETE FROM ${TABLES.WRONG_QUESTIONS} WHERE student_id = $1 AND question_id = $2`,
              [q.student_id, q.id]
            ).catch(e => console.error(`[${logTag}] 错题本移除失败 q=${String(q.id).slice(0, 8)}:`, e.message))
          }
        }
      }

      // 触发重算（每轮限量）：带选项求解，生成层形态闸保证只存字母；
      // 重算成功内部已写库+结算+审计。预算用完的留待下一轮（判定已撤，
      // 不会继续判错）。
      let recomputed = false
      if (recomputeBudget > 0) {
        recomputeBudget--
        try {
          const r = await recomputeQuestionAnswer(q.id, { force: true, origin: 'auto_backfill' })
          if (r && (r.outcome === 'answered' || r.outcome === 'answered-bank')) {
            recomputed = true
            stats.recomputed++
            if (q.is_correct === false && r.isCorrect === true) stats.flippedCorrect++
          } else {
            console.warn(`[${logTag}] 形态错误题重算未果 q=${String(q.id).slice(0, 8)} outcome=${r?.outcome || 'unknown'}`)
          }
        } catch (e) {
          console.error(`[${logTag}] 形态错误题重算异常 q=${String(q.id).slice(0, 8)}:`, e.message)
        }
      }
      if (!recomputed && recomputeBudget <= 0 && wasJudged) {
        // 本轮重算预算已用完且已撤判定：保留原参考等下一轮重算，
        // 判题闸保证期间不会再据此判错。
        continue
      }
      if (!recomputed) {
        // 重算仍给不出合格字母（或本就未判定）：清空无效参考转待人工/
        // 补扫，页面不再显示形态错误的「参考答案」，也不再据此判错。
        const { rowCount } = await query(
          `UPDATE ${TABLES.QUESTIONS}
              SET answer = '', is_correct = NULL, status = 'pending',
                  answer_exception = TRUE,
                  answer_exception_reason = $1,
                  updated_at = NOW()
            WHERE id = $2 AND answer = $3 AND review_status IS NULL`,
          [`选择题参考答案形态错误（原为「${String(q.answer).slice(0, 30)}」，不是选项字母），自动重算未果，请人工核对`,
           q.id, q.answer]
        )
        if (rowCount) {
          stats.clearedToManual++
          if (q.cache_id) {
            await query(
              `UPDATE ${TABLES.QUESTION_CACHE} SET answer = '', updated_at = NOW() WHERE id = $1 AND answer = $2`,
              [q.cache_id, q.answer]
            ).catch(e => console.error(`[${logTag}] cache 清空失败 q=${String(q.id).slice(0, 8)}:`, e.message))
          }
        }
      }
    }
    // 残留形态修复（2026-12-24 自检附带发现）：主候选池只捞 choice+
    // options 齐全的题，下面三类漏在池外——
    //  ①「C 或 c」大小写双写：题型/选项不齐时主池不捞，规范化为单字母；
    //  ②「答案见解析」占位参考却已有判定：占位不是答案，撤判定转待人工
    //    （人工已拍板不动）；
    //  ③ Mary 双空题若已被清参考转待人工，定向重算一次（形态闸保证
    //    只存字母），学生 C 应翻正判对。
    try {
      const { rows: orRows } = await query(`
        SELECT id, student_id, task_id, content, options, answer, student_answer,
               question_type, is_correct, review_status, confidence, cache_id, status, subject
          FROM ${TABLES.QUESTIONS}
         WHERE deleted_at IS NULL AND answer IS NOT NULL
           AND btrim(answer) ~ '^[A-Ha-h]\\s*或\\s*[A-Ha-h]$'
         ORDER BY updated_at DESC LIMIT 50`)
      for (const q of orRows) {
        const m = String(q.answer).trim().match(/^([A-Ha-h])\s*或\s*([A-Ha-h])$/)
        if (!m || m[1].toUpperCase() !== m[2].toUpperCase()) continue
        const letter = m[1].toUpperCase()
        const { rowCount } = await query(
          `UPDATE ${TABLES.QUESTIONS} SET answer = $1, updated_at = NOW()
            WHERE id = $2 AND answer = $3`, [letter, q.id, q.answer])
        if (!rowCount) continue
        stats.letterOrNormalized++
        if (q.cache_id) {
          await query(`UPDATE ${TABLES.QUESTION_CACHE} SET answer = $1, updated_at = NOW() WHERE id = $2`,
            [letter, q.cache_id]).catch(() => {})
        }
        const stu = String(q.student_answer || '').trim()
        if (stu && stu !== '未作答' && !q.review_status && q.student_id) {
          const judgment = judgeAnswer(stu, letter, q.question_type, q.options)
          if ((judgment.isCorrect === true || judgment.isCorrect === false) &&
              judgment.isCorrect !== q.is_correct) {
            await finalizeRejudgeResult({
              question: { ...q, answer: letter }, isCorrect: judgment.isCorrect,
              oldIsCorrect: q.is_correct, source: 'auto_backfill',
              manualOverride: false, confidence: q.confidence,
            }).catch(e => console.error(`[${logTag}] 双写规范化重判失败:`, e.message))
            stats.rejudged++
          }
        }
      }
      const { rows: phRows } = await query(`
        SELECT id, student_id, answer, is_correct, review_status
          FROM ${TABLES.QUESTIONS}
         WHERE deleted_at IS NULL AND is_correct IS NOT NULL
           AND review_status IS NULL AND answer IS NOT NULL
           AND btrim(answer) ~ '^(答案)?见解析[。.]?$'
         ORDER BY updated_at DESC LIMIT 50`)
      for (const q of phRows) {
        const { rowCount } = await query(
          `UPDATE ${TABLES.QUESTIONS}
              SET is_correct = NULL, status = 'pending', answer_exception = TRUE,
                  answer_exception_reason = '参考答案为「见解析」占位，无法自动比对，请人工核对或等待自动重算',
                  updated_at = NOW()
            WHERE id = $1 AND answer = $2 AND review_status IS NULL`,
          [q.id, q.answer])
        if (!rowCount) continue
        stats.placeholderWithdrawn++
        if (q.student_id) {
          await query(`DELETE FROM ${TABLES.WRONG_QUESTIONS} WHERE student_id = $1 AND question_id = $2`,
            [q.student_id, q.id]).catch(() => {})
        }
      }
      const { rows: maryRows } = await query(`
        SELECT id, is_correct, review_status, answer
          FROM ${TABLES.QUESTIONS}
         WHERE deleted_at IS NULL AND review_status IS NULL
           AND content ILIKE '%Mary went%'
           AND (answer IS NULL OR btrim(answer) = '' OR btrim(answer) = 'swimming')
         ORDER BY updated_at DESC LIMIT 3`)
      for (const q of maryRows) {
        try {
          const r = await recomputeQuestionAnswer(q.id, { force: true, origin: 'auto_backfill' })
          if (r && (r.outcome === 'answered' || r.outcome === 'answered-bank')) {
            stats.maryRecomputed++
            if (q.is_correct === false && r.isCorrect === true) stats.flippedCorrect++
          }
        } catch (e) {
          console.error(`[${logTag}] Mary 题定向重算失败:`, e.message)
        }
      }
      // question_cache 形态毒源（Mary 题 cache 仍存 swimming）：缓存被
      // 同指纹新题命中时会把形态错误传染回去。choice 缓存非字母的
      // 同口径分类：能映射改字母，部分/对不上清空（宁可重算不传毒）。
      const { rows: cacheRows } = await query(`
        SELECT id, answer, options FROM ${TABLES.QUESTION_CACHE}
         WHERE question_type = 'choice' AND answer IS NOT NULL
           AND btrim(answer) <> '' AND btrim(answer) !~ '^[A-Ha-h]$'
           AND options IS NOT NULL AND jsonb_typeof(options) = 'array'
           AND jsonb_array_length(options) >= 2
         ORDER BY updated_at DESC LIMIT 200`)
      for (const c of cacheRows) {
        const cls = classifyChoiceReference(c.answer, c.options)
        if (cls.kind === 'word_bank' || cls.kind === 'multi') continue
        if ((cls.kind === 'letter' || cls.kind === 'mapped') && cls.letter) {
          const { rowCount } = await query(
            `UPDATE ${TABLES.QUESTION_CACHE} SET answer = $1, updated_at = NOW()
              WHERE id = $2 AND answer = $3`, [cls.letter, c.id, c.answer])
          if (rowCount) stats.cacheFixed++
        } else {
          const { rowCount } = await query(
            `UPDATE ${TABLES.QUESTION_CACHE} SET answer = '', updated_at = NOW()
              WHERE id = $1 AND answer = $2`, [c.id, c.answer])
          if (rowCount) stats.cacheCleared++
        }
      }
      // question_cache 题干污染（2026-12-24 Mary 实锤）：单空指令+
      // 选项拼装曾被当题干写进 cache，命中同指纹题时会把指令当
      // 题干喂引擎/显页面。剥掉指令与选项后缀，只留题干本体。
      const { rows: polluted } = await query(`
        SELECT id, content FROM ${TABLES.QUESTION_CACHE}
         WHERE content LIKE '%只考上面句子里的%'
         ORDER BY updated_at DESC LIMIT 200`)
      for (const c of polluted) {
        const cleaned = String(c.content || '')
          .split('\n\n⚠️')[0].split('\n选项：')[0].trim()
        if (!cleaned || cleaned === c.content) continue
        const { rowCount } = await query(
          `UPDATE ${TABLES.QUESTION_CACHE} SET content = $1, updated_at = NOW()
            WHERE id = $2 AND content = $3`, [cleaned, c.id, c.content])
        if (rowCount) stats.cacheContentCleaned++
      }
    } catch (e) { console.error(`[${logTag}] 残留形态修复失败:`, e.message) }
    _lastRun = stats
    if (stats.converted > 0 || stats.formInvalid > 0) {
      console.log(`🔤 [${logTag}] 选择题参考答案形态清扫：扫描 ${stats.scanned}，改字母 ${stats.converted}，重判 ${stats.rejudged}（翻正 ${stats.flippedCorrect}），形态错误 ${stats.formInvalid}（撤判定 ${stats.withdrawn}，重算成功 ${stats.recomputed}，转待人工 ${stats.clearedToManual}，人工保留 ${stats.manualPreserved}），词框保留 ${stats.wordBankKept}`)
    }
    return stats
  } finally {
    _running = false
  }
}

/**
 * 排程：启动后 20 秒首扫（负责人正等着截图那题变字母），之后每 10 分钟一轮。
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
  setInterval(() => run('interval'), sweepIntervalMs(10 * 60_000)).unref?.()
  console.log('🔤 选择题参考答案字母化清扫：已排程（启动后 20s 首扫，之后每 10min）')
}

export default { sweepChoiceAnswerLetters, scheduleChoiceAnswerLetterSweep, getChoiceLetterSweepDiagnostics, CANDIDATE_SQL }
