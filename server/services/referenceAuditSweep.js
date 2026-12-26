/**
 * 存量结论型参考答案抽样重算审计（2026-12-26 用户拍板 B）。
 *
 * 只审计、不改存量参考、不动人工判定：从「只有结论」的解答/证明题里
 * 确定性抽样（md5(id||seed) 排序，可复现），逐道用答案引擎独立重算，
 * 与存量结论比对，分一致/不一致/无法判定三类落表。
 * 人工确认过（review_status 非空）的只标记 manual_confirmed，不改。
 *
 * 防额度烧：同一 seed 只跑一次（落表 marker 判重，重启不重跑）；
 * 串行重算、失败记无法判定不重试凑样本。
 * health 只露计数与不一致短 id，不露题干/姓名/答案原文（2026-12-24 教训）；
 * 明细走登录后接口 GET /api/reference-audit/latest。
 */
import { query, TABLES } from '../config/neon.js'
import { generateAnswerForQuestion, extractAnswerFromAnalysis } from '../worker.js'
import { answersEquivalent } from '../utils/answerConsensus.js'
import { placeholderReferenceSql, PROOF_STEM_PATTERN } from './judgeService.js'

export const REFERENCE_AUDIT_SEED = '20261226-v1'
export const REFERENCE_AUDIT_SAMPLE = { proof: 20, solution: 20 }

let _lastRun = null
let _running = false

async function ensureTable() {
  await query(`
    CREATE TABLE IF NOT EXISTS reference_answer_audits (
      id SERIAL PRIMARY KEY,
      seed TEXT NOT NULL,
      question_id TEXT NOT NULL,
      question_number TEXT,
      kind TEXT NOT NULL,
      stored_answer TEXT,
      recomputed_answer TEXT,
      verdict TEXT NOT NULL,
      manual_confirmed BOOLEAN DEFAULT FALSE,
      detail TEXT,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      UNIQUE(seed, question_id)
    )`)
}

/** 比对结论：一致 / 不一致 / 无法判定（重算没给出可用结论） */
export function classifyAuditVerdict(stored, recomputed) {
  const r = String(recomputed || '').trim()
  if (!r || r === '待人工补充' || r === '-') return 'undecidable'
  const s = String(stored || '').trim()
  if (!s) return 'undecidable'
  return answersEquivalent(s, r) ? 'consistent' : 'inconsistent'
}

const CONCLUSION_ONLY = `
  NOT (${placeholderReferenceSql('q.answer')} OR q.answer ~ '不唯一|见(解析|答案|课本|详解|教材)')
  AND char_length(btrim(q.answer)) <= 60
  AND q.answer !~ '∵|∴|因为|所以|解[:：]|证明[:：]|步骤'`

async function pickSample() {
  const base = `
    SELECT q.id, q.question_number, q.content, q.parent_stem, q.options,
           q.answer, q.question_type, q.review_status
      FROM ${TABLES.QUESTIONS} q
      JOIN ${TABLES.TASKS} t ON t.id = q.task_id
     WHERE q.deleted_at IS NULL AND t.deleted_at IS NULL
       AND lower(COALESCE(q.question_type,'')) IN ('answer','proof')
       AND q.answer IS NOT NULL AND btrim(q.answer) <> ''
       AND ${CONCLUSION_ONLY}`
  const proof = await query(
    `${base} AND COALESCE(q.content,'') ~ $1
      ORDER BY md5(q.id::text || $2) LIMIT $3`,
    [PROOF_STEM_PATTERN, REFERENCE_AUDIT_SEED, REFERENCE_AUDIT_SAMPLE.proof])
  const solution = await query(
    `${base} AND COALESCE(q.content,'') !~ $1
      ORDER BY md5(q.id::text || $2) LIMIT $3`,
    [PROOF_STEM_PATTERN, REFERENCE_AUDIT_SEED, REFERENCE_AUDIT_SAMPLE.solution])
  return [
    ...proof.rows.map(r => ({ ...r, kind: 'proof' })),
    ...solution.rows.map(r => ({ ...r, kind: 'solution' })),
  ]
}

export async function runReferenceAuditOnce() {
  if (_running) return _lastRun
  _running = true
  try {
    await ensureTable()
    // 断点续跑：已审计的跳过（重启不重烧额度），只补剩余样本；
    // 样本确定性抽样，重启后仍是同一批。
    const doneRows = await query(
      `SELECT question_id FROM reference_answer_audits WHERE seed = $1`,
      [REFERENCE_AUDIT_SEED])
    const doneIds = new Set(doneRows.rows.map(r => String(r.question_id)))
    const fullSample = await pickSample()
    const sample = fullSample.filter(q => !doneIds.has(String(q.id)))
    _lastRun = { seed: REFERENCE_AUDIT_SEED, running: true, sampled: fullSample.length, done: doneIds.size }
    if (sample.length === 0) {
      _lastRun = await summarize()
      return _lastRun
    }
    let consistent = 0, inconsistent = 0, undecidable = 0
    const inconsistentIds = []
    const auditOne = async (q) => {
      const content = [q.parent_stem, q.content].filter(s => s && String(s).trim()).join('\n')
      const opts = Array.isArray(q.options) && q.options.length
        ? `\n选项：${q.options.map(o => String(o ?? '').trim()).filter(Boolean).join('、')}` : ''
      let recomputed = '', detail = ''
      try {
        const r = await generateAnswerForQuestion(content + opts, 0, {
          questionType: q.question_type, choiceOptions: Array.isArray(q.options) ? q.options : [],
        })
        recomputed = String(r.answer || '').trim()
        // 推导闸拒收时结论可能在 analysis 末尾，审计只比结论，抽出来比
        if (!recomputed && r.analysis) {
          recomputed = String(extractAnswerFromAnalysis('', r.analysis, q.options) || '').trim()
        }
        if (!recomputed) detail = r.source || 'engine-empty'
      } catch (e) {
        detail = `engine-error: ${e.message}`.slice(0, 200)
      }
      const verdict = classifyAuditVerdict(q.answer, recomputed)
      if (verdict === 'consistent') consistent++
      else if (verdict === 'inconsistent') { inconsistent++; inconsistentIds.push(String(q.id).slice(0, 8)) }
      else undecidable++
      _lastRun = { seed: REFERENCE_AUDIT_SEED, running: true, sampled: fullSample.length, done: doneIds.size + consistent + inconsistent + undecidable }
      await query(`
        INSERT INTO reference_answer_audits
          (seed, question_id, question_number, kind, stored_answer, recomputed_answer, verdict, manual_confirmed, detail)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
        ON CONFLICT (seed, question_id) DO NOTHING`,
        [REFERENCE_AUDIT_SEED, String(q.id), q.question_number ?? null, q.kind,
         q.answer, recomputed || null, verdict, !!q.review_status, detail || null])
    }
    // 3 路并发（引擎内部信号量仍限流，不会打爆通道）；失败记无法判定不重试
    let cursor = 0
    await Promise.all(Array.from({ length: 3 }, async () => {
      while (cursor < sample.length) await auditOne(sample[cursor++])
    }))
    _lastRun = await summarize()
    _lastRun.at = new Date().toISOString()
    console.log(`[参考审计] seed=${REFERENCE_AUDIT_SEED} 抽样${sample.length} 一致${consistent} 不一致${inconsistent} 无法判定${undecidable}`)
    return _lastRun
  } catch (e) {
    console.error('[参考审计] 失败:', e.message)
    _lastRun = { seed: REFERENCE_AUDIT_SEED, error: e.message }
    return _lastRun
  } finally {
    _running = false
  }
}

async function summarize() {
  const { rows } = await query(`
    SELECT verdict, count(*)::int AS n,
           array_agg(left(question_id,8)) FILTER (WHERE verdict='inconsistent') AS bad_ids
      FROM reference_answer_audits WHERE seed = $1 GROUP BY verdict`,
    [REFERENCE_AUDIT_SEED])
  const out = { seed: REFERENCE_AUDIT_SEED, sampled: 0, consistent: 0, inconsistent: 0, undecidable: 0, inconsistentIds: [] }
  for (const r of rows) {
    out.sampled += r.n
    out[r.verdict] = r.n
    if (r.bad_ids) out.inconsistentIds = r.bad_ids
  }
  return out
}

export async function getReferenceAuditLatest() {
  await ensureTable()
  const { rows } = await query(`
    SELECT question_id, question_number, kind, stored_answer, recomputed_answer,
           verdict, manual_confirmed, detail, created_at
      FROM reference_answer_audits WHERE seed = $1
     ORDER BY verdict, kind, question_id`, [REFERENCE_AUDIT_SEED])
  return { seed: REFERENCE_AUDIT_SEED, summary: await summarize(), rows }
}

export function getReferenceAuditDiagnostics() {
  return _lastRun
}

/** 开机后延迟跑一次（同 seed 已跑过则只读汇总，不烧额度） */
export function scheduleReferenceAudit() {
  setTimeout(() => { runReferenceAuditOnce().catch(() => {}) }, 90_000).unref?.()
}
