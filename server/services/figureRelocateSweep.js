/**
 * 「视觉重定位」配图清扫（B2，2026-09-27）—— 治「图确实在卷上、但自动裁/弱视觉没定位到」
 *
 * 与 figureRecropSweep 的分工：
 *   · figureRecropSweep：题已有【合格框】却无图 → 直接用现有框补裁（零模型）。
 *   · 本服务：题【无框或框不可用】→ 调【强视觉模型重新定位】配图框，再裁（有模型成本）。
 *
 * 两个真实失败模式（A 诊断 + 逐页肉眼核实）：
 *   ① 弱视觉链（deepseek-flash）对「图离题干远 / 一页多图集中排」定位不准 → 用强视觉 gemini-3.7-flash。
 *   ② 配图常在题干【下一页】顶部（跨页），只搜本题页必然找不到 → 搜 本题页 ±1。
 *
 * 安全（不放宽任何闸）：定位到的新框仍过 isDegenerateFigureBox / clampImageBboxToBlock 两道闸，
 * 再交生产同一 cropAndUploadGeometryImage（内部像素墨迹收紧，判非图形返回 null）。
 * 模型说「无图」或框被判非图形 → 维持缺图（宁缺毋滥），绝不硬塞文字图。
 * 幂等：geometry_image_url 已有值不覆盖。
 */
import { query, TABLES } from '../config/neon.js'
import { sweepIntervalMs } from '../utils/sweepInterval.js'
import { signOwnOssUrl } from '../utils/ossSignedUrl.js'
import sharp from 'sharp'
import { callVisionCompletion } from '../config/ai.js'
import { cropAndUploadGeometryImage, isDegenerateFigureBox, clampImageBboxToBlock } from '../worker.js'
import { denormalizeBbox } from '../utils/geometryCrop.js'
import { hasFigureReference } from '../utils/questionCompleteness.js'
import { normalizeStem } from '../utils/stemNormalize.js'
import { MISSING_FIGURE_SKIP_REASON } from '../utils/figureRequirementGuard.js'
import { syncQuestionCompleteness } from './questionCompletenessSync.js'
import { compensateWrongBook } from './wrongBookCompensation.js'

const parseJson = (v) => {
  if (v == null) return null
  if (typeof v === 'object') return v
  try { return JSON.parse(v) } catch { return null }
}

// 强视觉定位链：gemini-3.8-flash（强视觉白名单；2026-11-02 分组被删重选后新组无 3.7，随组切 3.8）主，qwen3.8-flash 兜。
const STRONG_VL_CHAIN = [
  { vendor: 'HuihuiyunGemini', model: 'gemini-3.8-flash' },
  { vendor: 'Bailian', model: 'qwen3.8-flash' },
]

const PROMPT = `你是作业图片版面分析助手。用户会指定页面上的某一道题，请只做一件事：
给出**这道题的配图（图形本身）**在这张图上的外接矩形。

只返回 JSON，格式：
{"image_type":"geometry|chart|none","image_bbox":{"x":0,"y":0,"width":0,"height":0},"reason":"简述依据"}

规则：
1. 坐标用 0-1000 的整数，相对整张图归一化；width/height 是【宽和高】，不是右下角坐标。
2. image_bbox 只框【图形本身】（几何图、函数图像、坐标系、统计图、示意图），不要把题干文字、
   选项文字、答题横线、学生手写、老师批改痕迹（√/×/分数）框进去。
3. 配图可能不在题干正下方，而在本页的右侧、上方、页面角落，甚至本题文字延续到的相邻位置；
   请通读整页找到属于本题的那一格图。
4. 若这道题在本页上确实没有任何印刷配图（纯代数计算题、要求"画出图像"但卷上没画），
   image_type 填 "none"、image_bbox 填 null。绝不要用题干区域坐标凑框。`

/** 在给定页 buffer 上定位本题配图并裁出；成功返回 url，失败返回 null（不写库） */
const locateAndCropOnPage = async (pageBuf, q, dryRun) => {
  const meta = await sharp(pageBuf).metadata()
  if (!meta.width || !meta.height) return { fail: 'bad-page' }
  const qtext = ((q.parent_stem || '') + ' ' + (q.content || '')).replace(/\s+/g, ' ').slice(0, 220)
  const userText = `这张图是学生作业的整页照片。请定位【第 ${q.question_number} 题】${q.sub_no ? `第 (${q.sub_no}) 小问` : ''}的配图。\n该题题干：${qtext}\n\n给出配图外接矩形。`
  let out
  try {
    out = await callVisionCompletion({
      imageDataURL: `data:image/jpeg;base64,${pageBuf.toString('base64')}`,
      systemPrompt: PROMPT,
      userText,
      temperature: 0.1,
      maxTokens: 400,
      vendorChain: STRONG_VL_CHAIN,
    })
  } catch (e) {
    return { fail: 'model-error' } // 该页调模型失败 → 试下一页；全页皆此不耗尝试预算
  }
  const text = typeof out === 'string' ? out : (out?.content || out?.text || '')
  const m = text.match(/\{[\s\S]*\}/)
  if (!m) return { fail: 'model-unparsable' }
  let parsed
  try { parsed = JSON.parse(m[0]) } catch { return { fail: 'model-unparsable' } }
  const box = parsed.image_bbox
  const itype = parsed.image_type || 'geometry'
  if (!box || itype === 'none') return { fail: 'model-none' }
  const block = parseJson(q.block_coordinates)
  if (isDegenerateFigureBox(box, block)) return { fail: 'degenerate-box' }
  const safe = clampImageBboxToBlock(box, block)
  if (!safe) return { fail: 'clamp-rejected' }
  const pixelBbox = denormalizeBbox(safe, meta.width, meta.height)
  if (dryRun) return { dry: true, box: safe }
  // 强视觉定位的框已过退化/超大两道 JS 闸；像素墨迹收紧对数轴/方格/线稿等稀疏图形会误杀
  // （实测 gemini 定位的干净图 17/18 被它拒），故本路径 skipRefine，直接按强模型框裁。
  const url = await cropAndUploadGeometryImage(pageBuf, pixelBbox, q.student_id, q.id, { skipRefine: true, textVeto: true })
  return url ? { url } : { fail: 'crop-rejected' }
}

/**
 * 对单题重定位：搜 本题页 ±1（跨页配图），任一页定位到干净真图即裁出写库。
 * @param {Object} q 题目行（含 id/student_id/task_id/page_number/question_number/sub_no/content/parent_stem/block_coordinates）
 * @param {Array<{page:number, buffer:Buffer}>} pages 该 task 已下载的页 buffer 列表
 */
export const relocateOneFigure = async (q, pages, { dryRun = false } = {}) => {
  if (q.geometry_image_url) return { status: 'skip_exists' }
  const pg = Number(q.page_number) || 1
  // 优先本题页，再 ±1（跨页配图）
  const order = [pg, pg + 1, pg - 1]
    .map(p => pages.find(x => Number(x.page) === p))
    .filter(Boolean)
  const failReasons = []
  for (const cand of order) {
    const res = await locateAndCropOnPage(cand.buffer, q, dryRun)
    if (!res || res.fail) { if (res?.fail) failReasons.push(res.fail); continue }
    if (dryRun && res.dry) return { status: 'croppable', page: cand.page }
    if (res.url) {
      const url = res.url
      await query(
        `UPDATE ${TABLES.QUESTIONS} SET geometry_image_url = $2, image_type = COALESCE(image_type,'geometry'), updated_at = NOW() WHERE id = $1 AND geometry_image_url IS NULL`,
        [q.id, url]
      )
      await syncQuestionCompleteness([q.id])
      // 闭环：补图后题转完整，若为真判错未入册题→自动入错题本（经置信度/完整性闸，低置信留老师）
      try { await compensateWrongBook({ studentId: q.student_id, questionIds: [q.id], reason: 'figure_relocate' }) } catch { /* 入册失败不阻断补图，下次清扫重试 */ }
      return { status: 'cropped', url, page: cand.page }
    }
  }
  // 失败原因可见（2026-12-18 20:00 轮：图明明在原卷上却没裁出，无从归因）；
  // 全页模型错误是基础设施故障，不消耗尝试预算（与答案补扫同口径）。
  const infraOnly = failReasons.length > 0 && failReasons.every(r => r === 'model-error' || r === 'bad-page')
  return { status: 'no_figure', failReasons, infraOnly }
}

/**
 * 尝试预算与冷却（2026-12-18 20:00 轮）：此前本清扫每 24h 跑一轮且不记账，
 * 同一批「卷上确实没图」的题每轮重复烧强视觉配额，今晚新出现的缺图题却要等
 * 下一轮（最长 24h）才被补图、进而被答案补扫判定。与答案补扫同口径记账：
 * 每题最多 3 次、轮间冷却 6h（模型/网络瞬时故障跨不过 3 次冷却窗），
 * 用尽出池留人工；零成本跨学生共享不受预算限制，照常跑。
 * 答案补扫每 5 分钟发现 missingFigureWaiting>0 即踢本清扫（30 分钟节流），
 * 缺图题当晚即可自动推进，不再等 24h 周期。
 */
export const MAX_RELOCATE_ATTEMPTS = 3
export const RELOCATE_COOLDOWN_MS = 6 * 3600_000
export const RELOCATE_KICK_THROTTLE_MS = 30 * 60_000

let _attemptsTableReady = null
const ensureRelocateAttemptsTable = () => {
  if (!_attemptsTableReady) {
    _attemptsTableReady = query(
      `CREATE TABLE IF NOT EXISTS figure_relocate_attempts (
         question_id UUID PRIMARY KEY,
         attempts INTEGER NOT NULL DEFAULT 0,
         last_attempt_at TIMESTAMP WITH TIME ZONE,
         last_outcome TEXT,
         updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW()
       )`
    ).then(() => true).catch(e => { _attemptsTableReady = null; throw e })
  }
  return _attemptsTableReady
}

const recordRelocateAttempt = async (questionId, outcome, countsBudget) => {
  try {
    await query(
      `INSERT INTO figure_relocate_attempts (question_id, attempts, last_attempt_at, last_outcome, updated_at)
       VALUES ($1, $3, NOW(), $2, NOW())
       ON CONFLICT (question_id) DO UPDATE
         SET attempts = figure_relocate_attempts.attempts + $3,
             last_attempt_at = NOW(),
             last_outcome = $2,
             updated_at = NOW()`,
      [questionId, String(outcome || '').slice(0, 120), countsBudget ? 1 : 0]
    )
  } catch (e) {
    console.error(`[配图重定位] 尝试记账失败 q=${String(questionId).slice(0, 8)}:`, e.message)
  }
}

/** 纯函数：冷却窗内的题本轮跳过（预算已在 SQL 层过滤） */
export const selectRelocateBatch = (rows, { now = Date.now(), cooldownMs = RELOCATE_COOLDOWN_MS } = {}) => {
  const list = Array.isArray(rows) ? rows : []
  return list.filter(r => {
    if ((Number(r?.attempts) || 0) >= MAX_RELOCATE_ATTEMPTS) return false
    if (r?.last_attempt_at) {
      const last = new Date(r.last_attempt_at).getTime()
      if (Number.isFinite(last) && now - last < cooldownMs) return false
    }
    return true
  })
}

// 候选基底只写一处：正式候选与积压诊断共用，避免 health 说的池子与实际清扫池漂移。
// reasonParam 是缺图闸文案在当前查询中的参数号（候选 $2、诊断 $1）。
const candidateBaseWhere = (reasonParam) => `
     q.geometry_image_url IS NULL
     AND q.deleted_at IS NULL
     AND t.deleted_at IS NULL
     AND t.images IS NOT NULL
     AND (COALESCE(q.parent_stem,'') || COALESCE(q.content,'')) ~ '如图|图[0-9]+|图示|附图|见图'
     AND (
       q.is_correct = FALSE
       OR q.answer_source = 'blank'
       -- 2026-11-01 修闭环缺口：被「缺配图预判闸」跳过解析的题（answer_exception=true 且
       -- reason 逐字等于闸文案）是系统明确知道「该有图而没图」的最高优先级补图对象。
       -- 它们 is_correct=NULL（未判定）、answer_source='recognized'，原条件永远不含它们
       -- ⇒ 本清扫自 2026-09-27 部署以来对这类题从未生效（实测重定位池=0），
       --    而这类题正是 OCR 模型确认有图（image_type=geometry+bbox）却被 refine 误杀后
       --    唯一出路——补裁清扫会永远循环同一拒绝（refine 宁缺毋滥，判据不可放宽）。
       -- 本通道 skipRefine 裁图 + 两道 JS 闸，正是为「refine 误杀稀疏图形」设计的通道。
       OR (q.answer_exception = TRUE AND q.answer_exception_reason = ${reasonParam}::text)
     )`

export const CANDIDATE_SQL = `
  SELECT q.id, q.student_id, q.task_id, q.page_number, q.question_number, q.sub_no,
         q.content, q.parent_stem, q.block_coordinates, q.image_bbox, q.image_type, q.geometry_image_url,
         a.attempts, a.last_attempt_at
    FROM ${TABLES.QUESTIONS} q
    JOIN ${TABLES.TASKS} t ON t.id = q.task_id
    LEFT JOIN figure_relocate_attempts a ON a.question_id = q.id
   WHERE ${candidateBaseWhere('$2')}
     AND (a.attempts IS NULL OR a.attempts < ${MAX_RELOCATE_ATTEMPTS})
     -- 冷却必须在 LIMIT 之前过滤（2026-12-19 10:00 轮）：旧口径先按 updated_at
     -- 截最新 20 道、再在 JS 里剔冷却题，最新一批全在冷却时 scanned=0，
     -- 后面已到期（尤其被缺图闸卡住未判定的题）永远轮不到，像自动推进断链。
     AND (a.last_attempt_at IS NULL
          OR a.last_attempt_at <= NOW() - ($3::bigint * INTERVAL '1 millisecond'))
   -- 被缺图闸卡住的未判定题优先于已判错/空答的补图题：前者补上图才能继续判题，
   -- 后者只是补展示/错题本完整性。答案补扫踢本清扫也正是为了前者。
   ORDER BY (q.answer_exception = TRUE AND q.answer_exception_reason = $2::text) DESC,
            q.updated_at DESC
   LIMIT $1`

/**
 * 补图池积压诊断（只出聚合数，不下发题目内容）：health 的 scanned=0 分不清
 * 「池子真空了 / 全在 6h 冷却 / 3 次试满已转人工 / 被候选上限堵住」，
 * 2026-12-19 剩余 1 道缺图题就因此无法从 health 定性。missing_* 子集单列，
 * 因为只有被缺图闸卡住的题会挡住判题，其余是已判错/空答的展示补图。
 * 参数：$1=缺图闸文案，$2=冷却毫秒。
 */
export const POOL_DIAGNOSTIC_SQL = `
  SELECT
    COUNT(*)::int AS total,
    COUNT(*) FILTER (WHERE COALESCE(a.attempts, 0) >= ${MAX_RELOCATE_ATTEMPTS})::int AS exhausted,
    COUNT(*) FILTER (WHERE COALESCE(a.attempts, 0) < ${MAX_RELOCATE_ATTEMPTS}
                       AND a.last_attempt_at > NOW() - ($2::bigint * INTERVAL '1 millisecond'))::int AS cooling_down,
    COUNT(*) FILTER (WHERE COALESCE(a.attempts, 0) < ${MAX_RELOCATE_ATTEMPTS}
                       AND (a.last_attempt_at IS NULL
                            OR a.last_attempt_at <= NOW() - ($2::bigint * INTERVAL '1 millisecond')))::int AS eligible,
    MIN(a.last_attempt_at + ($2::bigint * INTERVAL '1 millisecond'))
      FILTER (WHERE COALESCE(a.attempts, 0) < ${MAX_RELOCATE_ATTEMPTS}
                AND a.last_attempt_at > NOW() - ($2::bigint * INTERVAL '1 millisecond')) AS next_retry_at,
    COUNT(*) FILTER (WHERE q.answer_exception = TRUE
                       AND q.answer_exception_reason = $1::text)::int AS missing_total,
    COUNT(*) FILTER (WHERE q.answer_exception = TRUE
                       AND q.answer_exception_reason = $1::text
                       AND COALESCE(a.attempts, 0) >= ${MAX_RELOCATE_ATTEMPTS})::int AS missing_exhausted,
    COUNT(*) FILTER (WHERE q.answer_exception = TRUE
                       AND q.answer_exception_reason = $1::text
                       AND COALESCE(a.attempts, 0) < ${MAX_RELOCATE_ATTEMPTS}
                       AND a.last_attempt_at > NOW() - ($2::bigint * INTERVAL '1 millisecond'))::int AS missing_cooling_down,
    COUNT(*) FILTER (WHERE q.answer_exception = TRUE
                       AND q.answer_exception_reason = $1::text
                       AND COALESCE(a.attempts, 0) < ${MAX_RELOCATE_ATTEMPTS}
                       AND (a.last_attempt_at IS NULL
                            OR a.last_attempt_at <= NOW() - ($2::bigint * INTERVAL '1 millisecond')))::int AS missing_eligible,
    MIN(a.last_attempt_at + ($2::bigint * INTERVAL '1 millisecond'))
      FILTER (WHERE q.answer_exception = TRUE
                AND q.answer_exception_reason = $1::text
                AND COALESCE(a.attempts, 0) < ${MAX_RELOCATE_ATTEMPTS}
                AND a.last_attempt_at > NOW() - ($2::bigint * INTERVAL '1 millisecond')) AS missing_next_retry_at
    FROM ${TABLES.QUESTIONS} q
    JOIN ${TABLES.TASKS} t ON t.id = q.task_id
    LEFT JOIN figure_relocate_attempts a ON a.question_id = q.id
   WHERE ${candidateBaseWhere('$1')}`

/** 纯函数：把诊断行收成 health 可直接下发的形状（数字/ISO 时间/null）。 */
export const summarizeRelocatePool = (row) => {
  const num = (v) => Number(v) || 0
  const iso = (v) => {
    if (!v) return null
    const d = new Date(v)
    return Number.isFinite(d.getTime()) ? d.toISOString() : null
  }
  return {
    total: num(row?.total),
    eligible: num(row?.eligible),
    coolingDown: num(row?.cooling_down),
    exhausted: num(row?.exhausted),
    nextRetryAt: iso(row?.next_retry_at),
    missing: {
      total: num(row?.missing_total),
      eligible: num(row?.missing_eligible),
      coolingDown: num(row?.missing_cooling_down),
      exhausted: num(row?.missing_exhausted),
      nextRetryAt: iso(row?.missing_next_retry_at),
    },
  }
}

/** 纯函数：单题自动补图状态（复核页展示用；attempts 只计消耗预算的尝试）。 */
export const summarizeFigureRelocateStatus = (row, { now = Date.now() } = {}) => {
  const attempts = Math.max(0, Number(row?.attempts) || 0)
  const last = row?.last_attempt_at ? new Date(row.last_attempt_at).getTime() : NaN
  const hasLast = Number.isFinite(last)
  const nextRetryAt = hasLast ? new Date(last + RELOCATE_COOLDOWN_MS).toISOString() : null
  const state = attempts >= MAX_RELOCATE_ATTEMPTS
    ? 'exhausted'
    : (hasLast && now - last < RELOCATE_COOLDOWN_MS ? 'cooling_down' : 'eligible')
  return {
    attempts,
    maxAttempts: MAX_RELOCATE_ATTEMPTS,
    lastAttemptAt: hasLast ? new Date(last).toISOString() : null,
    lastOutcome: row?.last_outcome || null,
    state,
    nextRetryAt: state === 'cooling_down' ? nextRetryAt : null,
  }
}

/**
 * 给复核页题目带出自动补图状态。只查被缺图闸卡住且仍无图的题；记账表尚未
 * 建好（新库/首扫前）或查询失败时静默跳过，绝不拖垮题目主响应。
 */
export const attachFigureRelocateStatus = async (questions) => {
  const targets = (Array.isArray(questions) ? questions : []).filter(q =>
    q?.id && !q.geometry_image_url
    && q.answer_exception === true
    && q.answer_exception_reason === MISSING_FIGURE_SKIP_REASON)
  if (!targets.length) return questions
  try {
    const { rows } = await query(
      `SELECT question_id, attempts, last_attempt_at, last_outcome
         FROM figure_relocate_attempts
        WHERE question_id = ANY($1::uuid[])`,
      [targets.map(q => q.id)]
    )
    const byId = new Map(rows.map(r => [String(r.question_id), r]))
    for (const q of targets) {
      q.figure_relocate_status = summarizeFigureRelocateStatus(byId.get(String(q.id)) || null)
    }
  } catch (e) {
    console.error('[配图重定位] 复核页状态查询失败:', e.message)
  }
  return questions
}

let _running = false
/**
 * 视觉重定位清扫（默认只处理缺图错题）。
 * @param {{limit?:number, dryRun?:boolean, logTag?:string}} [opts]
 */
export const sweepFigureRelocate = async ({ limit = 30, dryRun = false, logTag = 'figure_relocate_sweep' } = {}) => {
  if (_running) return { scanned: 0, cropped: 0, noFigure: 0, ids: [], pool: null, skippedRun: true }
  _running = true
  try {
    await ensureRelocateAttemptsTable()
    // 先记池子全貌（可跑/冷却/试满分开），scanned=0 时 health 能直接定性，
    // 不必再猜剩余缺图题是等冷却、已转人工还是被候选上限堵住。
    let pool = null
    try {
      const { rows: diagRows } = await query(POOL_DIAGNOSTIC_SQL, [MISSING_FIGURE_SKIP_REASON, RELOCATE_COOLDOWN_MS])
      pool = summarizeRelocatePool(diagRows[0])
    } catch (e) {
      console.error('[配图重定位] 池积压诊断失败:', e.message)
    }
    const { rows: poolRows } = await query(CANDIDATE_SQL, [
      Math.max(1, Math.min(200, Number(limit) || 30)),
      MISSING_FIGURE_SKIP_REASON,
      RELOCATE_COOLDOWN_MS,
    ])
    const rows = selectRelocateBatch(poolRows)
    // 按 task 缓存页 buffer（含 ±1 页）
    const pageCache = new Map() // taskId -> [{page, buffer}]
    const getPages = async (taskId, images) => {
      if (pageCache.has(taskId)) return pageCache.get(taskId)
      const imgs = parseJson(images) || []
      const list = []
      for (const im of imgs) {
        const p = Number(im?.page_number) || (list.length + 1)
        if (!im?.image_url) continue
        try { list.push({ page: p, buffer: Buffer.from(await (await fetch(signOwnOssUrl(im.image_url))).arrayBuffer()) }) }
        catch { /* 单页下载失败跳过 */ }
      }
      pageCache.set(taskId, list)
      return list
    }
    // 需要 task.images：重新按 taskId 群取（CANDIDATE_SQL 未取 images，单独查一次缓存）
    const taskImgs = new Map()
    const { rows: trows } = await query(
      `SELECT id, images FROM ${TABLES.TASKS} WHERE id = ANY($1::uuid[])`,
      [[...new Set(rows.map(r => r.task_id))]]
    )
    for (const t of trows) taskImgs.set(t.id, t.images)

    let cropped = 0, noFigure = 0
    const ids = []
    for (const q of rows) {
      if (!hasFigureReference(q) || q.geometry_image_url) continue
      const pages = await getPages(q.task_id, taskImgs.get(q.task_id))
      if (pages.length === 0) {
        // 页图下载不到是基础设施问题：只记冷却不耗预算，恢复后还能再试
        noFigure++
        if (!dryRun) await recordRelocateAttempt(q.id, 'no-pages', false)
        continue
      }
      const res = await relocateOneFigure(q, pages, { dryRun })
      if (res.status === 'cropped' || res.status === 'croppable') {
        cropped++; ids.push(q.id)
        if (!dryRun) await recordRelocateAttempt(q.id, res.status, false)
      } else {
        noFigure++
        // 模型说无图/框被闸拒：题目自身终态，消耗预算，3 次出池留人工；
        // 全页模型错误（配额/限流）只记冷却不耗预算，原因落 last_outcome 可查
        if (!dryRun) await recordRelocateAttempt(
          q.id,
          `no_figure:${[...new Set(res.failReasons || [])].join('+') || 'unknown'}`,
          !res.infraOnly
        )
      }
    }
    console.log(`  👁 [${logTag}] 视觉重定位：候选 ${rows.length}，${dryRun ? '可裁(预演) ' : '裁成功 '}${cropped}，无干净图/失败 ${noFigure}`)
    return { scanned: rows.length, cropped, noFigure, ids, pool }
  } finally {
    _running = false
  }
}

/**
 * 跨学生同题配图共享（零模型）：同一份练习卷题发给多个学生，
 * 若某个学生的扫描拍到了配图、另一个学生的扫描把图切在页外（跨页/页底），
 * 则按【归一化题干精确相等】（AGENTS #9：禁相似度阈值合并）把有图实例的配图
 * 复用给无图实例。图是同一张印刷配图，展示给谁都对。
 * 幂等：已有图不覆盖。
 */
export const sweepFigureCrossStudentShare = async ({ dryRun = false, logTag = 'figure_crossshare' } = {}) => {
  // 1) 全库有配图的引图题 → normalizeStem 建索引（同干取首个有图 URL）
  const { rows: donors } = await query(
    `SELECT id, COALESCE(parent_stem,'') AS parent_stem, content, geometry_image_url
       FROM ${TABLES.QUESTIONS}
      WHERE geometry_image_url IS NOT NULL AND deleted_at IS NULL`
  )
  const donorByUrl = new Map()
  for (const d of donors) {
    const key = normalizeStem(`${d.parent_stem} ${d.content || ''}`)
    if (key && !donorByUrl.has(key)) donorByUrl.set(key, d.geometry_image_url)
  }
  // 2) 缺图引图错题（目标）——含被缺图闸跳过解析的题（2026-11-01 同 CANDIDATE_SQL 的闭环缺口修复）
  const { rows: targets } = await query(
    `SELECT q.id, q.student_id, COALESCE(q.parent_stem,'') AS parent_stem, q.content, q.geometry_image_url
       FROM ${TABLES.QUESTIONS} q LEFT JOIN ${TABLES.TASKS} t ON t.id = q.task_id
      WHERE q.geometry_image_url IS NULL AND q.deleted_at IS NULL
        AND (t.id IS NULL OR t.deleted_at IS NULL)
        AND (q.is_correct = FALSE OR q.answer_source = 'blank'
             OR (q.answer_exception = TRUE AND q.answer_exception_reason = $1::text))
        AND (COALESCE(q.parent_stem,'') || COALESCE(q.content,'')) ~ '如图|图[0-9]+|图示|附图|见图'`,
    [MISSING_FIGURE_SKIP_REASON]
  )
  let shared = 0
  const ids = []
  for (const q of targets) {
    if (!hasFigureReference(q)) continue
    const key = normalizeStem(`${q.parent_stem} ${q.content || ''}`)
    const url = key && donorByUrl.get(key)
    if (!url) continue
    if (dryRun) { shared++; ids.push(q.id); continue }
    const res = await query(
      `UPDATE ${TABLES.QUESTIONS} SET geometry_image_url = $2, updated_at = NOW() WHERE id = $1 AND geometry_image_url IS NULL`,
      [q.id, url]
    )
    if ((res.rowCount || 0) > 0) {
      await syncQuestionCompleteness([q.id])
      try { await compensateWrongBook({ studentId: q.student_id, questionIds: [q.id], reason: 'figure_crossshare' }) } catch { /* 不阻断 */ }
      shared++; ids.push(q.id)
    }
  }
  if (shared) console.log(`  🔁 [${logTag}] 跨学生同题配图共享：${dryRun ? '可共享(预演) ' : '已共享 '}${shared} 题`)
  return { scanned: targets.length, shared, ids }
}

/**
 * 排程：周期对新增缺图错题跑一次强视觉重定位（付费模型，频率保守）。
 * 开关 FIGURE_RELOCATE_SWEEP_ENABLED=false 可关停；默认开（负责人要求用视觉把缺图补齐）。
 * 上限小 + 间隔长，避免对存量不可救题反复烧配额。
 */
let _lastKickAt = 0
let _lastRunDiag = null
export const getFigureRelocateDiagnostics = () => ({ running: _running, lastRun: _lastRunDiag })

const runRelocateOnce = async (trigger) => {
  const limit = Number(process.env.FIGURE_RELOCATE_SWEEP_LIMIT) || 20
  const diag = { at: new Date().toISOString(), trigger, shared: null, scanned: null, cropped: null, noFigure: null, pool: null }
  // 先零成本跨学生同题共享（同卷题图直接复用），再对仍缺图的跑付费强视觉重定位（降低配额消耗）
  try { diag.shared = (await sweepFigureCrossStudentShare({ logTag: `figure_crossshare:${trigger}` }))?.shared ?? null }
  catch (e) { console.error(`[跨学生配图共享] (${trigger}) 异常:`, e.message); diag.error = String(e?.message || e).slice(0, 200) }
  try {
    const r = await sweepFigureRelocate({ limit, logTag: `figure_relocate_sweep:${trigger}` })
    diag.scanned = r.scanned; diag.cropped = r.cropped; diag.noFigure = r.noFigure; diag.pool = r.pool ?? null
  } catch (e) { console.error(`[配图视觉重定位] (${trigger}) 异常:`, e.message); diag.error = String(e?.message || e).slice(0, 200) }
  _lastRunDiag = diag
  return diag
}

/**
 * 答案补扫发现缺图等待题时踢一轮补图（2026-12-18 20:00 轮）：此前缺图题
 * 只能等本清扫 24h 周期，今晚新卷的缺图题最长要等一天才自动判定。
 * 30 分钟节流 + 每题 6h 冷却/3 次预算，踢动不烧爆配额；异步执行不阻塞补扫。
 */
export function kickFigureRelocateForMissingFigure({ logTag = 'missing_figure_kick' } = {}) {
  if (/^(0|false|off)$/i.test(String(process.env.FIGURE_RELOCATE_SWEEP_ENABLED || ''))) {
    return { kicked: false, reason: 'disabled' }
  }
  const now = Date.now()
  if (now - _lastKickAt < RELOCATE_KICK_THROTTLE_MS) return { kicked: false, reason: 'throttled' }
  _lastKickAt = now
  runRelocateOnce(logTag).catch(e => console.error('[配图重定位踢动] 异常:', e.message))
  return { kicked: true }
}

export function scheduleFigureRelocateSweep() {
  if (/^(0|false|off)$/i.test(String(process.env.FIGURE_RELOCATE_SWEEP_ENABLED || ''))) {
    console.log('👁 配图视觉重定位清扫：已通过 FIGURE_RELOCATE_SWEEP_ENABLED 关闭')
    return
  }
  const hours = Number(process.env.FIGURE_RELOCATE_SWEEP_INTERVAL_HOURS) || 24
  const limit = Number(process.env.FIGURE_RELOCATE_SWEEP_LIMIT) || 20
  const run = (trigger) => runRelocateOnce(trigger)
  // 启动后 8 分钟首扫（晚于补裁/继承/补入，错开启动 I/O），随后周期化
  setTimeout(() => run('startup'), 480_000).unref?.()
  setInterval(() => run('interval'), sweepIntervalMs(hours * 3600_000)).unref?.()
  console.log(`👁 配图视觉重定位清扫：已排程（启动后 8min 首扫，之后每 ${hours}h，上限 ${limit} 题/次，付费强视觉）`)
}

export default { relocateOneFigure, sweepFigureRelocate, sweepFigureCrossStudentShare, scheduleFigureRelocateSweep, kickFigureRelocateForMissingFigure, getFigureRelocateDiagnostics, selectRelocateBatch, summarizeRelocatePool, summarizeFigureRelocateStatus, attachFigureRelocateStatus }
