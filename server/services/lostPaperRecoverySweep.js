/**
 * 丢图卷题干补全清扫（2026-12-28，用户：原图找不到，能补充吗）。
 *
 * 陆晨曦「数学作业 12/24 18:06」两页原图存储已丢，3 道选择题题干只剩
 * 截断片段、无参考答案。原图找不回时，唯一合规补法是从系统存量找
 * 【确切同题】：同套作业其他学生卷、题目缓存、错题本、题库清册、
 * 判定记录里若有完整题干+选项+参考，且与截断片段逐字对应，才补全
 * 并判定；找不到绝不编造题干/参考，保留待人工等老师拍板
 * （作废/手填/同类替代重做）。
 *
 * 确切同题判据（全满足才自动补）：
 *   ① 候选题干去标点空白后完整包含截断片段（片段归一化 ≥8 字），
 *      且候选题干明显更长、本身不截断；
 *   ② 候选带 ≥3 个选项、参考为单个选项字母；
 *   ③ 所有确切候选参考字母一致（多源分歧 ⇒ 不补，转待人工）；
 *   ④ 人工已拍板（review_status 非空）绝不动。
 * 同套卷识别：其他任务与目标卷已确认题干重合 ≥8 道记为同套卷，
 * 仅作诊断计数与候选来源标注，不降低①-③判据。
 *
 * 诊断只进 health 计数（不带学生名/题干/答案），守 health 口径。
 */
import { query, TABLES } from '../config/neon.js'
import { sweepIntervalMs } from '../utils/sweepInterval.js'
import { detectTruncatedStem } from '../utils/stemCompleteness.js'
import { judgeAnswer } from './judgeService.js'
import { finalizeRejudgeResult } from './gradingFinalizer.js'

export const normText = (s) => String(s || '').replace(/[\s\p{P}\p{S}]/gu, '').toLowerCase()

export function coreChunk(fragment) {
  const runs = String(fragment || '').match(/[\u4e00-\u9fff]{4,}|[a-zA-Z]{4,}|[0-9]+(?:\.[0-9]+)?/g) || []
  runs.sort((a, b) => b.length - a.length)
  return runs[0] || null
}

export function parseOptions(raw) {
  if (Array.isArray(raw)) return raw
  if (typeof raw === 'string' && raw.trim()) {
    try { const p = JSON.parse(raw); if (Array.isArray(p)) return p } catch { /* 纯文本选项 */ }
    const parts = raw.split(/(?=[A-H][.、．]\s*)/).map(s => s.trim()).filter(Boolean)
    if (parts.length >= 3) return parts
  }
  return []
}

export function isExactCandidate(fragment, cand) {
  const frag = normText(fragment)
  if (frag.length < 8) return false
  const stem = normText(cand?.content)
  if (stem.length <= frag.length + 6) return false
  if (!stem.includes(frag)) return false
  if (detectTruncatedStem(cand.content).truncated) return false
  if (parseOptions(cand.options).length < 3) return false
  if (!/^[A-Ha-h]$/.test(String(cand.answer || '').trim())) return false
  return true
}

export function pickRecovery(fragment, candidates) {
  const exact = (candidates || []).filter(c => isExactCandidate(fragment, c))
  if (!exact.length) return { exact: 0, picked: null, ambiguous: false }
  const letters = new Set(exact.map(c => String(c.answer).trim().toUpperCase()))
  if (letters.size > 1) return { exact: exact.length, picked: null, ambiguous: true }
  // 优先同套卷来源，其次题干最完整者
  exact.sort((a, b) =>
    (Number(b.samePaper || 0) - Number(a.samePaper || 0)) ||
    (normText(b.content).length - normText(a.content).length))
  return { exact: exact.length, picked: exact[0], ambiguous: false }
}


export function optionSetKey(raw) {
  return parseOptions(raw).map(o => normText(typeof o === 'string' ? o : (o?.text || o?.content || JSON.stringify(o)))).filter(Boolean).sort().join('|')
}

async function fetchOptionTwins(q) {
  const key = optionSetKey(q.options)
  if (!key || key.split('|').length < 3) return { twins: 0, twinAnswers: [] }
  const first = parseOptions(q.options)[0]
  const chunk = coreChunk(typeof first === 'string' ? first : (first?.text || ''))
  if (!chunk) return { twins: 0, twinAnswers: [] }
  const like = `%${chunk}%`
  let twins = []
  for (const [table, extra] of [[TABLES.QUESTIONS, `AND task_id <> '${q.task_id}' AND deleted_at IS NULL`], [TABLES.QUESTION_CACHE, '']]) {
    try {
      const { rows } = await query(
        `SELECT content, options, answer FROM ${table}
          WHERE options::text ILIKE $1 AND answer ~ '^[A-Ha-h]$' ${extra} LIMIT 200`, [like])
      twins = twins.concat(rows.filter(r => optionSetKey(r.options) === key))
    } catch (e) { console.error('[lost_paper_recovery] 选项同题查询失败:', e.message) }
  }
  return { twins: twins.length, twinAnswers: [...new Set(twins.map(t => String(t.answer).trim().toUpperCase()))] }
}

let _running = false
let _startedAt = null
let _lastRun = null
export const getLostPaperRecoveryDiagnostics = () => (
  _lastRun ? { running: _running, startedAt: _startedAt, ..._lastRun }
    : { running: _running, startedAt: _startedAt, lastRun: null }
)

async function fetchCandidates(q, samePaperTaskIds) {
  const chunk = coreChunk(q.content)
  const out = []
  const counts = { questions: 0, cache: 0, wrongBook: 0, resource: 0, judgements: 0 }
  if (!chunk) return { candidates: out, counts }
  const like = `%${chunk}%`
  const push = (rows, source) => {
    for (const r of rows) out.push({ ...r, source, samePaper: samePaperTaskIds.has(r.task_id) ? 1 : 0 })
  }
  const safe = async (label, sql, params) => {
    try { const { rows } = await query(sql, params); counts[label] = rows.length; return rows }
    catch (e) { console.error(`[lost_paper_recovery] ${label} 查询失败:`, e.message); return [] }
  }
  push(await safe('questions',
    `SELECT id, task_id, content, options, answer, analysis, question_number
       FROM ${TABLES.QUESTIONS}
      WHERE deleted_at IS NULL AND task_id <> $1 AND content ILIKE $2
        AND answer ~ '^[A-Ha-h]$' LIMIT 200`, [q.task_id, like]), 'questions')
  push(await safe('cache',
    `SELECT id, NULL AS task_id, content, options, answer, analysis, NULL AS question_number
       FROM ${TABLES.QUESTION_CACHE}
      WHERE content ILIKE $1 AND answer ~ '^[A-Ha-h]$' LIMIT 200`, [like]), 'cache')
  push(await safe('wrongBook',
    `SELECT id, last_wrong_task_id AS task_id, content, NULL AS options,
            correct_answer AS answer, NULL AS analysis, question_no AS question_number
       FROM ${TABLES.WRONG_QUESTIONS}
      WHERE content ILIKE $1 AND correct_answer ~ '^[A-Ha-h]$' LIMIT 200`, [like]), 'wrongBook')
  // 题库清册只有题干/选项无参考：只计数证明原卷在不在库，不作补全源
  await safe('resource',
    `SELECT id FROM resource_questions WHERE content ILIKE $1 LIMIT 200`, [like])
  push(await safe('judgements',
    `SELECT id, NULL AS task_id, content, NULL AS options, answer, NULL AS analysis,
            NULL AS question_number
       FROM ${TABLES.JUDGEMENTS}
      WHERE question_id = $1 AND content IS NOT NULL AND answer ~ '^[A-Ha-h]$' LIMIT 50`,
    [q.id]), 'judgements')
  return { candidates: out, counts }
}

export async function sweepLostPaperRecovery() {
  if (_running) return _lastRun
  _running = true
  _startedAt = new Date().toISOString()
  const stats = {
    at: _startedAt, scanned: 0, recovered: 0, judged: 0, ambiguous: 0,
    noExactMatch: 0, manualPreserved: 0, samePaperTasks: 0,
    sourceHits: { questions: 0, cache: 0, wrongBook: 0, resource: 0, judgements: 0 },
    target: null,
  }
  try {
    const { rows: targets } = await query(
      `SELECT q.id, q.student_id, q.task_id, q.content, q.options, q.answer,
              q.student_answer, q.question_type, q.question_number, q.page_number,
              q.review_status, q.confidence
         FROM ${TABLES.QUESTIONS} q
        WHERE q.deleted_at IS NULL AND q.is_correct IS NULL
          AND COALESCE(q.review_status, '') <> 'exclude'
          AND (q.answer IS NULL OR btrim(q.answer) = '')
          AND q.student_answer ~ '^[A-Ha-h]$'
          AND q.answer_exception_reason ~ '截断|补拍|原图已丢|缺图'
          AND q.content IS NOT NULL AND btrim(q.content) <> ''
        ORDER BY q.updated_at ASC LIMIT 20`)
    stats.scanned = targets.length

    // 同套卷识别：与任一目标卷已确认题干重合 ≥8 道的其他任务
    const taskIds = [...new Set(targets.map(t => t.task_id))]
    const samePaperTaskIds = new Set()
    for (const tid of taskIds) {
      try {
        const { rows } = await query(
          `SELECT o.task_id, COUNT(DISTINCT o.content)::int AS overlap
             FROM ${TABLES.QUESTIONS} mine
             JOIN ${TABLES.QUESTIONS} o
               ON o.content = mine.content AND o.task_id <> mine.task_id
            WHERE mine.task_id = $1 AND mine.deleted_at IS NULL
              AND o.deleted_at IS NULL AND length(mine.content) >= 12
            GROUP BY o.task_id HAVING COUNT(DISTINCT o.content) >= 8
            LIMIT 20`, [tid])
        for (const r of rows) samePaperTaskIds.add(r.task_id)
      } catch (e) { console.error('[lost_paper_recovery] 同套卷识别失败:', e.message) }
    }
    stats.samePaperTasks = samePaperTaskIds.size

    for (const q of targets) {
      if (q.review_status) { stats.manualPreserved++; continue }
      if (!detectTruncatedStem(q.content).truncated && normText(q.content).length >= 30) continue
      const { candidates, counts } = await fetchCandidates(q, samePaperTaskIds)
      for (const k of Object.keys(stats.sourceHits)) stats.sourceHits[k] += counts[k] || 0
      const { exact, picked, ambiguous } = pickRecovery(q.content, candidates)
      if (ambiguous) { stats.ambiguous++; continue }
      if (!picked) { stats.noExactMatch++; continue }
      const ref = String(picked.answer).trim().toUpperCase()
      const note = `原图丢失，题干/选项/参考已从系统存量同题补全（来源：${picked.source}${picked.samePaper ? '·同套卷' : ''}），请老师复核`
      await query(
        `UPDATE ${TABLES.QUESTIONS}
            SET content = $1, options = $2, answer = $3,
                analysis = CASE WHEN analysis IS NULL OR btrim(analysis) = '' THEN $4
                                ELSE analysis || E'\n' || $4 END,
                answer_exception = FALSE, answer_exception_reason = NULL,
                updated_at = NOW()
          WHERE id = $5 AND deleted_at IS NULL AND review_status IS NULL
            AND is_correct IS NULL AND (answer IS NULL OR btrim(answer) = '')`,
        [picked.content, JSON.stringify(parseOptions(picked.options)), ref,
         picked.analysis ? `${picked.analysis}\n${note}` : note, q.id])
      await query(
        `INSERT INTO judgements (question_id, student_id, source, is_correct, content, answer, student_answer, metadata)
         VALUES ($1, $2, 'lost_paper_recovery', NULL, $3, $4, $5, $6)`,
        [q.id, q.student_id, picked.content, ref, q.student_answer,
         JSON.stringify({ fragmentContent: q.content, source: picked.source, samePaper: !!picked.samePaper, exactCandidates: exact })]
      ).catch(e => console.error('[lost_paper_recovery] 审计写入失败:', e.message))
      stats.recovered++
      const judgment = judgeAnswer(q.student_answer, ref, q.question_type, parseOptions(picked.options), { stem: picked.content })
      if (judgment.isCorrect === true || judgment.isCorrect === false) {
        try {
          await finalizeRejudgeResult({
            question: { ...q, content: picked.content, answer: ref },
            isCorrect: judgment.isCorrect, oldIsCorrect: null,
            source: 'auto_backfill', manualOverride: false, confidence: q.confidence,
          })
          stats.judged++
        } catch (e) { console.error('[lost_paper_recovery] 判定结算失败:', e.message) }
      }
    }
    // 目标卷落点（陆晨曦 12/24 17 题卷）：只报计数/类别不报内容。
    // 3 道截断题即使已被判定（老师确认等），也只读核查存量有无确切同题，
    // 回答「能不能补」；已判定/人工的绝不改写。
    try {
      const { rows: trows } = await query(
        `SELECT t.id, t.status FROM ${TABLES.TASKS} t
           JOIN ${TABLES.STUDENTS} s ON s.id = t.student_id
          WHERE s.name = '陆晨曦'
            AND t.created_at >= '2026-12-24T00:00:00+08:00'
            AND t.created_at < '2026-12-25T00:00:00+08:00'
            AND (SELECT COUNT(*) FROM ${TABLES.QUESTIONS} q
                  WHERE q.task_id = t.id AND q.deleted_at IS NULL
                    AND COALESCE(q.review_status, '') <> 'exclude') = 17
          LIMIT 1`)
      if (trows[0]) {
        const tid = trows[0].id
        const { rows: qs } = await query(
          `SELECT id, task_id, content, options, answer, student_answer,
                  question_number, is_correct, review_status, answer_exception_reason, question_type
             FROM ${TABLES.QUESTIONS}
            WHERE task_id = $1 AND deleted_at IS NULL
              AND COALESCE(review_status, '') <> 'exclude'
            ORDER BY question_number NULLS LAST, created_at`, [tid])
        const frags = qs.filter(q => detectTruncatedStem(q.content).truncated ||
          /截断|补拍|原图已丢|缺图/.test(q.answer_exception_reason || ''))
        // 目标卷同套卷识别（候选来源标注用）
        try {
          const { rows: ov } = await query(
            `SELECT o.task_id FROM ${TABLES.QUESTIONS} mine
               JOIN ${TABLES.QUESTIONS} o ON o.content = mine.content AND o.task_id <> mine.task_id
              WHERE mine.task_id = $1 AND mine.deleted_at IS NULL
                AND o.deleted_at IS NULL AND length(mine.content) >= 12
              GROUP BY o.task_id HAVING COUNT(DISTINCT o.content) >= 8 LIMIT 20`, [tid])
          for (const r of ov) samePaperTaskIds.add(r.task_id)
          stats.samePaperTasks = samePaperTaskIds.size
        } catch (e) { console.error('[lost_paper_recovery] 目标同套卷识别失败:', e.message) }
        const detail = []
        for (const q of frags) {
          const { candidates, counts } = await fetchCandidates(q, samePaperTaskIds)
          const { exact, ambiguous } = pickRecovery(q.content, candidates)
          detail.push({
            no: q.question_number, stemLen: normText(q.content).length,
            options: parseOptions(q.options).length,
            answerForm: /^[A-Ha-h]$/.test(String(q.answer || '').trim()) ? 'letter'
              : (String(q.answer || '').trim() ? 'other' : 'empty'),
            isCorrect: q.is_correct, manual: !!q.review_status,
            sourceHits: counts, exactCandidates: exact, ambiguous, optionTwins: await fetchOptionTwins(q),
          })
        }
        const { rows: jrows } = await query(
          `SELECT j.source, COUNT(*)::int AS n FROM ${TABLES.JUDGEMENTS} j
             JOIN ${TABLES.QUESTIONS} q ON q.id = j.question_id
            WHERE q.task_id = $1 AND j.created_at >= '2026-12-28T00:00:00+08:00'
            GROUP BY j.source ORDER BY n DESC LIMIT 10`, [tid]).catch(() => ({ rows: [] }))
        stats.target = {
          status: trows[0].status, total: qs.length,
          judged: qs.filter(q => q.is_correct !== null).length,
          unjudged: qs.filter(q => q.is_correct === null).length,
          fragments: detail, judgementSourcesToday: jrows,
        }
      }
    } catch (e) { console.error('[lost_paper_recovery] 目标卷核查失败:', e.message) }
  } catch (e) {
    stats.error = String(e.message || e).slice(0, 120)
    console.error('[lost_paper_recovery] 清扫异常:', e.message)
  } finally {
    _running = false
    _lastRun = stats
  }
  return stats
}

export function scheduleLostPaperRecoverySweep() {
  const run = () => sweepLostPaperRecovery().catch(e =>
    console.error('[lost_paper_recovery] 定时清扫失败:', e.message))
  setTimeout(run, 45_000)
  setInterval(run, sweepIntervalMs(30 * 60_000))
}
