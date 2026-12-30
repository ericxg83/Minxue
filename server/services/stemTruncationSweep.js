/**
 * 「题干跨页截断」存量清扫（2026-12-24 截图事故）。
 *
 * 事故：跨页填空题后半截被当独立题入库，题干半句开头（「行速度的5倍.若
 * 小海不会错过这辆公交车，则……」），学生答 120，参考答案空、AI 未判定，
 * 页面只显示「AI标记需要人工补充」。生成层已加完整性闸、试卷管线已加
 * 跨页缝合，但存量记录不会自己变 ⇒ 本清扫收口：
 *
 *   候选：题干截断特征（detectTruncatedStem）+ 参考为空/占位 + 未判定。
 *   处置（人工已拍板 review_status 非空的绝不动，只计数）：
 *     1. 同卷上一题题干未完结且无学生答案 ⇒ 前半已存成题：片段缝回上一题
 *        （题干拼接、学生答案回填），片段行软删除留审计，上一题清异常
 *        后重算参考答案并判定；
 *     2. 上一题完整/不存在 ⇒ 前半没存进来：取任务前后两页原图拼图，
 *        强视觉模型找回完整印刷题干，校验「以片段尾巴收尾 + 本身不截断」
 *        才写回并重算；校验不过不写；
 *     3. 仍补不全 ⇒ 异常原因改写为明示文案转待人工，不再笼统挂着。
 *   重算/视觉每轮限量防烧额度；诊断进 health.stemTruncationSweep。
 */
import sharp from 'sharp'
import { sweepIntervalMs } from '../utils/sweepInterval.js'
import { query, TABLES } from '../config/neon.js'
import { callVisionCompletion } from '../config/ai.js'
import { stitchPageBuffers } from '../worker.js'
import {
  detectTruncatedStem, stemLooksUnfinished, mergeFragmentIntoPrev, STEM_TRUNCATED_REASON,
  isStemTruncatedReason, isStemTruncatedNeedsReshootReason, resolveStemTruncatedReason,
  STEM_TRUNCATED_REASON_IMAGE_LOST, STEM_TRUNCATED_REASON_SINGLE_IMAGE,
  findCompleteTwin,
} from '../utils/stemCompleteness.js'
import { recomputeQuestionAnswer } from './recomputeAnswerCore.js'
import { judgeAnswer, isPlaceholderReference, detectUnverifiableReference } from './judgeService.js'
import { finalizeRejudgeResult } from './gradingFinalizer.js'

export const STEM_SWEEP_LIMIT = 300
export const STEM_RECOMPUTE_PER_ROUND = 3
export const STEM_VISION_PER_ROUND = 2

// 2026-12-24 22:00 轮实锤：视觉找回失败不留记录、候选排序不变
// （updated_at DESC，已标明原因的不再写库），每 10 分钟一轮必然对
// 同样排最前的 2 道重复打视觉模型，后面的截断题永远轮不到、白烧
// 额度（本轮截断 19 道、找回 0 道）。失败后同题冷却 6 小时，且
// 冷却中的题不占每轮名额，名额顺延给后面的题。
// 2026-12-25 00:00 轮实锤：冷却只存内存，后端夜间闲置休眠重启后
// 清零，启动首扫又对队头同样 2 道重试（visionCooldownSkipped=0），
// 轮转在每次重启后失效。改落库轮转：候选最旧优先（updated_at
// ASC），视觉找回失败更新 updated_at 排到队尾，重启后仍在队尾；
// 内存冷却保留，防待处理只剩 ≤2 道时每 10 分钟重复打。
export const STEM_VISION_COOLDOWN_MS = 6 * 3600_000
const _visionAttemptedAt = new Map()
export function shouldAttemptStemVision(id, attemptedAt = _visionAttemptedAt, now = Date.now()) {
  const last = attemptedAt.get(id)
  return last == null || now - last >= STEM_VISION_COOLDOWN_MS
}

const STRONG_VL_CHAIN = [
  { vendor: 'HuihuiyunGemini', model: 'gemini-3.8-flash' },
  // 2026-12-25 14:00 轮：百炼步此前漏 enable_thinking:false——其它显式链
  // （WORKBOOK/GENERAL_OCR 等）都带，注释实测 qwen3.8-flash 默认思考会把
  // max_tokens 全烧在 reasoning 上不出 content（本链 maxTokens 仅 1024，
  // 更易空返回/超时）。转录任务不需要思考，关掉与其它链同口径。
  { vendor: 'Bailian', model: 'qwen3.8-flash', extraBody: { enable_thinking: false } },
]

export const CANDIDATE_SQL = `
  SELECT id, student_id, task_id, content, parent_stem, options, answer,
         student_answer, question_type, question_number, sub_no, page_number,
         is_correct, review_status, answer_exception_reason, confidence
    FROM ${TABLES.QUESTIONS}
   WHERE deleted_at IS NULL
     AND is_correct IS NULL
     AND (answer IS NULL OR btrim(answer) = ''
          OR answer_exception_reason IS NOT NULL
          OR COALESCE(answer_exception, FALSE) = TRUE
          OR answer ~ '人工补充|待人工|见解析')
     AND content IS NOT NULL AND btrim(content) <> ''
   ORDER BY updated_at ASC
   LIMIT $1`

let _running = false
let _startedAt = null
let _lastRun = null
// 清扫运行中 health 不再是 null（2026-12-25 12:00 轮实锤）：后端 11:58:54
// 冷启动、清扫 11:59:23 开跑，health.stemTruncationSweep 一直 null 到跑完，
// 分不清「还没跑/正在跑/卡死」。与 answerBackfill/figureRelocate 同口径
// 带 running+startedAt；已完成轮次的扁平字段不变，只多这两个键。
export const getStemTruncationSweepDiagnostics = () => (
  _lastRun
    ? { running: _running, startedAt: _startedAt, ..._lastRun }
    : { running: _running, startedAt: _startedAt, lastRun: null }
)

const norm = (s) => String(s || '').replace(/[\s，。；：、.．,;:]/g, '')

/** 视觉找回的完整题干校验：不截断、比片段长、且以片段尾巴收尾。 */
export function validateRecoveredStem(recovered, fragmentContent) {
  const rec = String(recovered || '').trim()
  const frag = String(fragmentContent || '').trim()
  if (!rec || rec.length <= frag.length + 4) return false
  if (detectTruncatedStem(rec).truncated) return false
  const tail = norm(frag).slice(-12)
  return tail.length >= 6 && norm(rec).includes(tail)
}

// 前半一致性（2026-12-26 04:00 轮）：基础截断题连续多轮视觉找回全
// invalidTooShort（本轮 2 道、裁剪重试后仍太短）——提示词里给了后半截
// 原文，模型可能只把后半截抄回来交差，根本没看上一页。改要求模型同时
// 返回上一页的前半原文 front，写回前校验 front 非空且与完整题干开头
// 一致（归一后任一窗口命中，容忍题号/标点转录差异）；对不上不写回、
// 带纠正提示重试。闸门只收紧不放宽，front 编造也须与题干自洽才过。
export function isStemFrontConsistent(front, recoveredStem, fragmentContent = '') {
  const f = norm(front).replace(/^\d+/, '')
  const rec = norm(recoveredStem)
  if (f.length < 2 || !rec) return false
  // 04:00 轮上线首扫实锤：front 长度与完整题干完全相等（75/75、90/90），
  // 模型把整段抄进 front 充数。真前半必明显短于整题（后半截至少几字），
  // 且不含后半截尾巴；整段充数一律不算前半。
  if (f.length > rec.length - 6) return false
  const tail = norm(fragmentContent).slice(-12)
  if (tail.length >= 6 && f.includes(tail)) return false
  if (f.length < 6) return rec.includes(f)
  for (const start of [0, 2, 4]) {
    const window = f.slice(start, start + 10)
    if (window.length >= 6 && rec.includes(window)) return true
  }
  return false
}

const parseJson = (v) => {
  if (v == null) return null
  if (typeof v === 'object') return v
  try { return JSON.parse(v) } catch { return null }
}

// 校验不过的纠正重试提示（2026-12-25 04:00 轮）：02:00+04:00 两轮 4 道
// 视觉找回全是校验不过（太短2/仍截断1/尾巴对不上1），通道与模型都正常
// 返回——模型找到题但只抄了后半截或抄错尾巴。带上次返回与具体毛病
// 同轮重试一次，校验闸门不放宽，仍不过才排队尾等下一轮。
export function stemVisionRetryHint(failReason, previousStem) {
  const prev = String(previousStem || '').trim().slice(0, 300)
  const what = {
    invalidTooShort: '你上次返回的题干太短，几乎只有后半截，漏了上一页的前半部分条件；front 只写上一页前半原文，不要把完整题干抄进 front',
    invalidStillTruncated: '你上次返回的题干仍是半句开头，漏了这道题最前面的条件',
    invalidTailMismatch: '你上次返回的题干结尾与给定的后半截对不上，可能抄错了题',
    invalidFrontMissing: '你上次没有返回上一页的前半部分原文，或前半与完整题干开头对不上',
    // 空返回（2026-12-26 06:00 轮）：剩余基础截断题双页送图仍返回空，
    // 此前空不重试、每轮整页拼图原样再送大概率再空。空多是整页拼图
    // 缩小后没定位到题，换放大裁剪图带提示重试一次；抛错仍不重试，
    // 单页空也不重试（上一页不在图里），校验闸不变。
    empty: '你上次没有找到这道题、返回了空；这次图已放大裁剪，请先在下半图里逐行找到给定的后半截，再往上半图找它前面的条件',
  }[failReason]
  if (!what) return ''
  return `注意：${what}${prev ? `（上次返回：「${prev}」）` : ''}。这次必须从上一页这道题的开头第一个字抄起，` +
    `完整包含前半条件与后半截，结尾必须逐字以给定的后半截收尾，长度必须明显长于后半截。`
}

// 跨页裁剪拼图（2026-12-25 06:00 轮）：04:00/06:00 两轮纠正重试送同一张
// 整页竖拼图，visionRetryRecovered 仍为 0（太短/仍截断）——两整页竖拼后
// 模型整图缩小，前半页字太小只抄后半截。跨页题前半必在上一页底部、后半
// 必在本页顶部，重试改送「上一页下半 + 本页上半」裁剪拼图，高度减半、
// 字变大；校验闸不变，裁错也只会校验不过、不写回。
export async function buildCrossPageCrop(buffers) {
  const list = (Array.isArray(buffers) ? buffers : []).filter(Boolean)
  if (list.length < 2) return null
  const crop = async (buf, part) => {
    const meta = await sharp(buf).metadata()
    const w = meta.width || 0
    const h = meta.height || 0
    if (!w || !h) return buf
    const cropH = Math.max(1, Math.round(h * 0.55))
    const top = part === 'bottom' ? h - cropH : 0
    return sharp(buf).extract({ left: 0, top, width: w, height: cropH }).jpeg({ quality: 90 }).toBuffer()
  }
  const prevBottom = await crop(list[list.length - 2], 'bottom')
  const currTop = await crop(list[list.length - 1], 'top')
  return stitchPageBuffers([prevBottom, currTop])
}

// 坏图剔除 + 拼图失败降级（2026-12-25 16:00 轮实锤）：15:55 清扫
// visionAttempted2 两道全 exception/imageProcessing、逐通道计数为空——
// 错误发生在调模型前的拼图层。此前下载不查 HTTP 状态，错误页/过期链接
// 的 HTML 也当图片 buffer 送进 sharp 拼图，一抛错整道题白占名额、还进
// 6 小时冷却。先剔除解不开的 buffer（剩 1 页走单页分类 fetchDropped），
// 双页拼图仍抛错（图太高/内存）时降级送跨页裁剪拼图，裁剪再失败才送
// 本页单图——至少让模型看一眼，不整道浪费。校验闸不变。
export async function filterDecodableImageBuffers(buffers) {
  const kept = []
  let dropped = 0
  for (const buf of (Array.isArray(buffers) ? buffers : []).filter(Boolean)) {
    try {
      const meta = await sharp(buf).metadata()
      if (meta.format && meta.width && meta.height) kept.push(buf)
      else dropped++
    } catch { dropped++ }
  }
  return { buffers: kept, dropped }
}

export async function stitchWithCropFallback(buffers, stitchFn = stitchPageBuffers, cropFn = buildCrossPageCrop) {
  const list = (Array.isArray(buffers) ? buffers : []).filter(Boolean)
  if (list.length <= 1) return { stitched: list[0] || null, cropped: false, fallback: false }
  try {
    return { stitched: await stitchFn(list), cropped: false, fallback: false }
  } catch {
    try {
      const croppedImg = await cropFn(list)
      if (croppedImg) return { stitched: croppedImg, cropped: true, fallback: true }
    } catch { /* 落到单页 */ }
    return { stitched: list[list.length - 1], cropped: false, fallback: true }
  }
}

// 视觉找回选页（2026-12-25 06:00 轮实锤）：裁剪重试上线首扫
// visionRetryCropped=0——两道尝试都只拿到 1 页图，上一页根本没送进
// 模型，前半条件不在图里，抄再多次也太短。按 page_number 精确匹配
// 不到上一页时（图片页码编号与题目页码对不上），退回数组顺序的相邻
// 页（images 本就是页序）；第 1 页无上一页不硬凑下一页。校验闸不变，
// 选错页也只会校验不过、不写回。
export function selectStemVisionImages(imgs, pageNo) {
  const valid = (Array.isArray(imgs) ? imgs : []).filter(im => im?.image_url)
  // 图片页码 0 起编号时，题目页码（1 起）精确匹配会错位一页：送进模型
  // 的是本页+下一页，前半条件仍不在图里。认出 0 起就按数组顺序取页。
  if (valid.some(im => (Number(im?.page_number) || 0) === 0) && valid.length >= 2) {
    const idx = Math.min(Math.max(pageNo - 1, 0), valid.length - 1)
    // 第 1 页片段送前两页一起找（见下 prevPageMissing 实锤），不单页白烧
    if (idx === 0) return { images: [valid[0], valid[1]], fallback: true }
    return { images: [valid[idx - 1], valid[idx]], fallback: true }
  }
  const wanted = valid
    .filter(im => [pageNo - 1, pageNo].includes(Number(im?.page_number) || 0))
    .sort((a, b) => (Number(a.page_number) || 0) - (Number(b.page_number) || 0))
  if (wanted.length >= 2) return { images: wanted.slice(-2), fallback: false }
  const currIdx = valid.findIndex(im => (Number(im?.page_number) || 0) === pageNo)
  if (currIdx > 0 && pageNo > 1) {
    return { images: [valid[currIdx - 1], valid[currIdx]], fallback: true }
  }
  if (currIdx === -1 && valid.length >= 2 && pageNo > 1) {
    const idx = Math.min(Math.max(pageNo - 1, 1), valid.length - 1)
    return { images: [valid[idx - 1], valid[idx]], fallback: true }
  }
  // prevPageMissing 实锤（2026-12-25 10:00 轮单页样本）：2 道全是题目
  // pageNo=1、任务图片页码 [1,2]——片段在任务第一页，前半不在本任务里，
  // 单页送模型必然空返回/仍截断、白占每轮 2 个名额。改送前两页一起找：
  // 若题目页码标错、片段实际在第 2 页图上，前半就在第 1 页图上能找回；
  // 若前半真不在任务里，校验闸（不截断+尾巴对上）照样拦住不写回。
  if (pageNo <= 1 && valid.length >= 2) {
    return { images: valid.slice(0, 2), fallback: true }
  }
  return { images: wanted.length ? wanted : valid.slice(0, 1), fallback: false }
}

// 单页原因分类（2026-12-25 08:00 轮实锤）：启动清扫 visionAttempted2
// 两道都 visionSinglePage、retryCropped0、failReasons 全 invalidTooShort
// ——上一页根本没进图，重试送同一张单页图必然再太短，visionRetryRecovered
// 连续四轮为 0。单页分三类修法不同：任务只有 1 张图（前半不在系统里，
// 只能转人工）/ 选页没选到上一页（页码对不上）/ 选到 2 页但下载丢 1 页。
// 重试复用首试已下载的 buffers，不再重新下载（06:00 轮裁剪只行使 1/2
// 即重试时重新下载丢页）；单页不重试，省额度与清扫时长。
export function classifyStemSinglePage({ totalImages = 0, wantedPages = 0, fetchedPages = 0 } = {}) {
  if (fetchedPages > 1) return null
  if (totalImages <= 1) return 'taskSingleImage'
  if (wantedPages <= 1) return 'prevPageMissing'
  return 'fetchDropped'
}

// 图片下载带超时+一次重试+丢页原因（2026-12-25 18:00 轮，承 16:00 轮
// fetchDropped 实锤）：此前 fetch 无超时（链接挂住整轮清扫跟着挂）、
// 失败不重试（网络抖动/图床 5xx 就丢页，前半可能正在丢的那页上）、
// 丢页不记原因（链接过期 403/404 与网络失败修法不同）。网络/超时/
// 429/5xx 重试一次，4xx（链接过期/无权限）重试无用不重试；只出
// 原因类别计数，不下发图片地址。
export async function fetchStemImageBuffer(url, { fetchFn = fetch, timeoutMs = 20_000 } = {}) {
  let lastReason = 'network'
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetchFn(url, { signal: AbortSignal.timeout(timeoutMs) })
      if (!res.ok) {
        lastReason = `http${res.status}`
        if (res.status !== 429 && res.status < 500) return { buffer: null, dropReason: lastReason, retried: attempt > 0 }
        continue
      }
      const buf = Buffer.from(await res.arrayBuffer())
      if (!buf.length) { lastReason = 'empty'; continue }
      return { buffer: buf, dropReason: null, retried: attempt > 0 }
    } catch (e) {
      lastReason = /timeout|abort/i.test(`${e?.name || ''} ${e?.message || ''}`) ? 'timeout' : 'network'
    }
  }
  return { buffer: null, dropReason: lastReason, retried: true }
}

async function recoverStemByVision(q, logTag, retryHint = '', { crop = false, prefetched = null } = {}) {
  const pageNo = Number(q.page_number) || 1
  let buffers, pageFallback, totalImages, wantedPages, imagePageNos, imageDropped = 0
  const fetchDropReasons = {}
  let fetchRetried = 0
  if (prefetched) {
    ({ buffers, pageFallback, totalImages, wantedPages, imagePageNos } = prefetched)
  } else {
    const { rows } = await query(
      `SELECT images FROM ${TABLES.TASKS} WHERE id = $1 AND deleted_at IS NULL`, [q.task_id])
    const imgs = parseJson(rows[0]?.images) || []
    totalImages = (Array.isArray(imgs) ? imgs : []).filter(im => im?.image_url).length
    // 单页诊断只带页码数字（2026-12-25 10:00 轮）：prevPageMissing 已实锤
    // 1 道，但分不清题目页码=1（前半不在本任务）、图片页码编号对不上、
    // 还是选页漏选——三类修法不同。只出数字、不下发题干/图片原文。
    imagePageNos = (Array.isArray(imgs) ? imgs : []).filter(im => im?.image_url)
      .map(im => Number(im?.page_number) || 0).slice(0, 12)
    const selected = selectStemVisionImages(imgs, pageNo)
    pageFallback = selected.fallback
    wantedPages = selected.images.length
    buffers = []
    for (const im of selected.images) {
      const got = await fetchStemImageBuffer(im.image_url)
      if (got.retried) fetchRetried++
      if (got.buffer) buffers.push(got.buffer)
      else if (got.dropReason) fetchDropReasons[got.dropReason] = (fetchDropReasons[got.dropReason] || 0) + 1
    }
    const filtered = await filterDecodableImageBuffers(buffers)
    buffers = filtered.buffers
    imageDropped = filtered.dropped
  }
  const diag = { buffers, pageFallback, totalImages, wantedPages, pageNo, imagePageNos, imageDropped, fetchDropReasons, fetchRetried }
  if (buffers.length === 0) return { stem: null, front: '', cropped: false, pages: 0, ...diag }
  let cropped = false
  let stitched = null
  if (crop && buffers.length > 1) {
    try { stitched = await buildCrossPageCrop(buffers); cropped = !!stitched } catch { stitched = null }
  }
  if (!stitched) {
    const r2 = await stitchWithCropFallback(buffers)
    stitched = r2.stitched
    cropped = r2.cropped
  }
  const r = await callVisionCompletion({
    imageDataURL: `data:image/jpeg;base64,${stitched.toString('base64')}`,
    systemPrompt: '你是作业图片印刷题干转录助手。只转录印刷文字，不解题、不抄学生手写。',
    userText: (cropped
      ? `这张图上半是上一页的下半部分、下半是本页的上半部分。有一道题跨页，后半截题干是：「${String(q.content).trim()}」`
      : `这张图由前后两页拼成。有一道题跨页，后半截题干是：「${String(q.content).trim()}」`) +
      `请在图中找到这道题，逐字转录它的完整印刷题干（从上一页的前半到本页后半，含填空横线 __）。` +
      `只返回 JSON：{"front":"上一页上这道题前半部分的原文","content":"完整题干"}，` +
      `front 必须逐字抄自上一页、且是 content 的开头部分，长度必须明显短于 content，` +
      `不许把完整题干抄进 front，也不许只把给定的后半截抄回来。` +
      `找不到或看不清返回 {"front":"","content":""}。` + retryHint,
    temperature: 0.1,
    maxTokens: 1024,
    vendorChain: STRONG_VL_CHAIN,
  })
  const text = String(r?.content || '').replace(/```(?:json)?|```/g, '').trim()
  try {
    const parsed = JSON.parse(text)
    return {
      stem: typeof parsed?.content === 'string' ? parsed.content.trim() : null,
      front: typeof parsed?.front === 'string' ? parsed.front.trim() : '',
      cropped, pages: buffers.length, ...diag,
    }
  } catch {
    console.warn(`[${logTag}] 视觉找回题干 JSON 解析失败 q=${String(q.id).slice(0, 8)}`)
    return { stem: null, front: '', cropped, pages: buffers.length, ...diag }
  }
}

// 视觉找回失败分类（2026-12-25 02:00 轮）：此前只有 visionFailed 总数，
// 每轮 2 道失败看不出是通道抛错、模型空返回、还是找回了但校验不过
// （仍截断/尾巴对不上）——三类修法完全不同。只出计数不下发题干原文。
export function classifyStemVisionFailure(recoveredStem, fragmentContent, threw = false, front = undefined) {
  if (threw) return 'exception'
  const rec = String(recoveredStem || '').trim()
  if (!rec) return 'empty'
  if (validateRecoveredStem(rec, fragmentContent)) {
    // front 传了（含空串）就必须与题干开头一致；未传（旧调用/单测）不查
    if (front !== undefined && !isStemFrontConsistent(front, rec, fragmentContent)) return 'invalidFrontMissing'
    return null
  }
  // invalid 再分：02:00 轮首测 2 道全 invalid，不分清是找回太短、
  // 找回仍截断、还是尾巴对不上（找错题/转录差异），下一步无从修。
  const frag = String(fragmentContent || '').trim()
  if (rec.length <= frag.length + 4) return 'invalidTooShort'
  if (detectTruncatedStem(rec).truncated) return 'invalidStillTruncated'
  return 'invalidTailMismatch'
}

// 视觉找回抛错分类（2026-12-25 10:00 轮实锤）：启动清扫 visionAttempted2
// 两道全 exception、quotaDegraded 为空，此前只记 exception 总数，分不清
// 配额用尽/超时/供应商未配置/HTTP 错误——修法完全不同。只出类别计数，
// 不下发供应商原文（可能带账号信息）。
export function classifyStemVisionException(err) {
  // 14:00 轮实锤：启动清扫 2 道全 exception 且分类仍 other——包装错误
  // 的文案里可能没有可认关键词（单步失败时 wrapVisionError 直接回原
  // 错误），但结构化字段还在：err.response.status / err.code /
  // err.stepErrors[].message / err.cause。分类须把这些一起看，只出
  // 类别不下发原文。英文额度文案 exhausted/balance/insufficient 与
  // 拼图层 sharp 错误此前也不认，一并补齐。
  const texts = [String(err?.message || err || '')]
  if (err?.code) texts.push(String(err.code))
  if (err?.cause?.message) texts.push(String(err.cause.message))
  for (const step of (Array.isArray(err?.stepErrors) ? err.stepErrors : [])) {
    if (step?.message) texts.push(String(step.message))
  }
  const msg = texts.join(' | ')
  const status = Number(err?.response?.status || err?.cause?.response?.status) || null
  if (/配额|额度|耗尽|冷却|quota|429|rate.?limit|限流|exhausted|insufficient|balance|credit/i.test(msg) || status === 429) return 'quotaOrRateLimit'
  if (/timeout|timed out|超时|abort|ETIMEDOUT|ECONNRESET|ECONNREFUSED|ECONNABORTED|ENOTFOUND|EAI_AGAIN|ERR_NETWORK|fetch failed|socket|network/i.test(msg)) return 'timeout'
  if (/未启用|未配置|未配|缺少环境变量|无法构建|api.?key|unauthorized|invalid.*key|forbidden|permission denied/i.test(msg) || status === 401) return 'notConfigured'
  if (/返回空内容|内容为空|empty/i.test(msg)) return 'emptyContent'
  if (/sharp|input buffer|unsupported image|stitchPageBuffers|空 buffer|空图像/i.test(msg)) return 'imageProcessing'
  if (/排队|繁忙|queue/i.test(msg)) return 'queueBusy'
  if (status) return `http${status}`
  const http = msg.match(/\b(4\d\d|5\d\d)\b/)
  if (http) return `http${http[1]}`
  if (/均不可用|providers failed/i.test(msg)) return 'allProvidersFailed'
  return 'other'
}

// 逐通道抛错计数（14:00 轮）：整链失败此前只记一个类别，链首真失败
// 会被链尾类别盖掉，分不清是哪条通道挂。stepErrors 带 step 名与
// message，逐条分类计数，只出「通道:类别」计数不下发原文。
export function recordStemVisionException(stats, err) {
  const cat = classifyStemVisionException(err)
  stats.visionExceptionReasons[cat] = (stats.visionExceptionReasons[cat] || 0) + 1
  if (!stats.visionExceptionStepReasons) stats.visionExceptionStepReasons = {}
  for (const step of (Array.isArray(err?.stepErrors) ? err.stepErrors : [])) {
    const name = String(step?.step || '?').slice(0, 60)
    const stepCat = classifyStemVisionException(new Error(String(step?.message || '')))
    const key = `${name}:${stepCat}`
    stats.visionExceptionStepReasons[key] = (stats.visionExceptionStepReasons[key] || 0) + 1
  }
  return cat
}

export const sweepTruncatedStems = async ({ limit = STEM_SWEEP_LIMIT, logTag = 'stem_truncation_sweep' } = {}) => {
  if (_running) return { scanned: 0, skippedRun: true }
  _running = true
  _startedAt = new Date().toISOString()
  const stats = {
    at: new Date().toISOString(), scanned: 0, truncated: 0, merged: 0,
    deduped: 0, twinJudged: 0, recovered: 0, recomputed: 0, judged: 0,
    // 找回题判定落点（2026-12-26 06:00 轮）：04:00 轮找回 2 道、
    // recomputed2 但 judged0，落点不明（转待人工/无学生答案/重算
    // 未答分不清）。只出类别计数，找回题不许落进看不见的池子。
    recoveredDispositions: { judged: 0, answeredUnjudged: 0, notAnswered: 0, budgetSkipped: 0, error: 0 },
    markedManual: 0, manualPreserved: 0, samples: [],
    visionAttempted: 0, visionFailed: 0, visionCooldownSkipped: 0, visionSkippedNeedsReshoot: 0, visionRetried: 0, visionRetryRecovered: 0, visionRetryCropped: 0, visionSinglePage: 0, visionPageFallback: 0,
    visionRetrySkippedSinglePage: 0,
    visionSinglePageReasons: { taskSingleImage: 0, prevPageMissing: 0, fetchDropped: 0 },
    visionSinglePageSamples: [],
    visionFailReasons: { exception: 0, empty: 0, invalidTooShort: 0, invalidStillTruncated: 0, invalidTailMismatch: 0, invalidFrontMissing: 0 },
    // 找回长度样本（只出数字不下发原文）：分清模型回声后半截
    // （rec≈frag）还是差一点过线（rec 略大于 frag），修法不同。
    visionLengthSamples: [],
    visionExceptionReasons: {},
    visionExceptionStepReasons: {},
    visionImageDropped: 0,
    visionFetchDropReasons: {},
    visionFetchRetried: 0,
    markedImageLost: 0, markedSingleImage: 0,
    // 存量文案分布（待处理截断题最终文案计数）：marked* 只数本轮改写，
    // 已落库变体在重启后 marked=0 看不出是否真落库，靠此分布核实。
    reasonVariants: { base: 0, imageLost: 0, singleImage: 0 },
  }
  try {
    const { rows } = await query(CANDIDATE_SQL, [limit])
    stats.scanned = rows.length
    let recomputeBudget = STEM_RECOMPUTE_PER_ROUND
    let visionBudget = STEM_VISION_PER_ROUND
    const tryRecompute = async (id) => {
      if (recomputeBudget <= 0) return 'budgetSkipped'
      recomputeBudget--
      try {
        const r = await recomputeQuestionAnswer(id, { force: true, origin: 'auto_backfill' })
        if (r?.outcome === 'answered') {
          stats.recomputed++
          if (r.isCorrect === true || r.isCorrect === false) { stats.judged++; return 'judged' }
          return 'answeredUnjudged'
        }
        return 'notAnswered'
      } catch (e) {
        console.error(`[${logTag}] 重算失败 q=${String(id).slice(0, 8)}:`, e.message)
        return 'error'
      }
    }

    for (const q of rows) {
      if (!detectTruncatedStem(q.content).truncated) continue
      // 同卷已有完整版孪生题（2026-12-24 二次事故：#9 完整题与 #10 半截
      // 重复题并存）：片段是完整题干的后半截逐字重复，软删除片段留审计，
      // 完整题修残留状态并判定。须在 parent_stem 跳过之前——片段带
      // parent_stem 时旧逻辑直接跳过，去重永远轮不到它。
      if (q.task_id) {
        const { rows: siblings } = await query(
          `SELECT id, student_id, task_id, content, options, answer,
                  student_answer, question_type, question_number, is_correct,
                  review_status, answer_source, confidence, status, subject
             FROM ${TABLES.QUESTIONS}
            WHERE task_id = $1 AND deleted_at IS NULL AND id <> $2`,
          [q.task_id, q.id])
        const twin = findCompleteTwin(q, siblings)
        if (twin) {
          stats.truncated++
          if (stats.samples.length < 10) {
            stats.samples.push({
              task: String(q.task_id).slice(0, 8),
              fragmentNo: q.question_number ?? null,
              twinNo: twin.question_number ?? null,
              disposition: q.review_status ? 'manualPreserved' : 'deduped',
            })
          }
          if (q.review_status) { stats.manualPreserved++; continue }
          // 片段软删除（可恢复）+ 审计落在完整题上
          await query(
            `UPDATE ${TABLES.QUESTIONS} SET deleted_at = NOW(), updated_at = NOW()
              WHERE id = $1 AND deleted_at IS NULL AND review_status IS NULL`, [q.id])
          await query(
            `INSERT INTO judgements (question_id, student_id, source, is_correct, content, answer, student_answer, metadata)
             VALUES ($1, $2, 'stem_truncation_sweep', NULL, $3, $4, $5, $6)`,
            [twin.id, q.student_id, twin.content, twin.answer || null,
             twin.student_answer || q.student_answer || null,
             JSON.stringify({ dedupedFragmentId: q.id, fragmentContent: q.content })]
          ).catch(e => console.error(`[${logTag}] 去重审计写入失败:`, e.message))
          stats.deduped++
          // 完整题修复（人工已拍板不动）：学生答案缺失/未作答时用片段的
          // 回填；answer_source='blank' 残留与真实学生答案矛盾时清掉
          // （blank 终态会把双答案齐全的题压成「未作答」且 coverage
          // 排除 blank，这类题在任何池子里都看不见）；参考真实时清
          // exception 并直接判定，不再等自动池。
          if (!twin.review_status) {
            const twinStudent = String(twin.student_answer || '').trim()
            const fragStudent = String(q.student_answer || '').trim()
            const studentAnswer = (twinStudent && twinStudent !== '未作答')
              ? twinStudent : fragStudent
            const ref = String(twin.answer || '').trim()
            const refReal = ref !== '' && !isPlaceholderReference(ref) &&
              !detectUnverifiableReference(ref)
            await query(
              `UPDATE ${TABLES.QUESTIONS}
                  SET student_answer = $1,
                      answer_source = CASE WHEN answer_source = 'blank' AND $1 <> '' AND $1 <> '未作答'
                                           THEN NULL ELSE answer_source END,
                      answer_exception = CASE WHEN $2 THEN FALSE ELSE answer_exception END,
                      answer_exception_reason = CASE WHEN $2 THEN NULL ELSE answer_exception_reason END,
                      updated_at = NOW()
                WHERE id = $3 AND deleted_at IS NULL AND review_status IS NULL`,
              [studentAnswer || twin.student_answer, refReal, twin.id])
            if (twin.is_correct == null && studentAnswer && studentAnswer !== '未作答' && refReal) {
              const judgment = judgeAnswer(studentAnswer, ref, twin.question_type, twin.options, { stem: twin.content })
              if (judgment.isCorrect === true || judgment.isCorrect === false) {
                try {
                  await finalizeRejudgeResult({
                    question: { ...twin, student_answer: studentAnswer, answer_source: null },
                    isCorrect: judgment.isCorrect, oldIsCorrect: null,
                    source: 'auto_backfill', manualOverride: false,
                    confidence: twin.confidence ?? q.confidence,
                  })
                  stats.twinJudged++
                  stats.judged++
                } catch (e) {
                  console.error(`[${logTag}] 完整题判定结算失败 q=${String(twin.id).slice(0, 8)}:`, e.message)
                }
              }
            }
          }
          continue
        }
      }
      // parent_stem 已补齐上下文的题不算截断（求解输入是 parent+content）
      if (q.parent_stem && !detectTruncatedStem(`${q.parent_stem}\n${q.content}`).truncated) continue
      stats.truncated++
      if (stats.samples.length < 10) {
        stats.samples.push({
          task: String(q.task_id || '').slice(0, 8),
          fragmentNo: q.question_number ?? null,
          disposition: q.review_status ? 'manualPreserved' : 'pending',
        })
      }
      if (q.review_status) { stats.manualPreserved++; continue }

      // 同卷上一题（页序+题号序）
      const { rows: prevRows } = await query(
        `SELECT id, content, student_answer, answer, review_status, question_type,
                options, parent_stem, confidence
           FROM ${TABLES.QUESTIONS}
          WHERE task_id = $1 AND deleted_at IS NULL AND id <> $2
            AND (COALESCE(page_number,1), COALESCE(question_number,0)) <
                (COALESCE($3,1), COALESCE($4,0))
          ORDER BY COALESCE(page_number,1) DESC, COALESCE(question_number,0) DESC
          LIMIT 1`,
        [q.task_id, q.id, q.page_number, q.question_number])
      const prev = prevRows[0]
      const prevStudent = String(prev?.student_answer || '').trim()
      const canMerge = prev && !prev.review_status &&
        stemLooksUnfinished(prev.content) &&
        (prevStudent === '' || prevStudent === '未作答')

      if (canMerge) {
        const merged = mergeFragmentIntoPrev({ ...prev }, q)
        await query(
          `UPDATE ${TABLES.QUESTIONS}
              SET content = $1, student_answer = $2,
                  answer_exception = FALSE, answer_exception_reason = NULL,
                  updated_at = NOW()
            WHERE id = $3 AND deleted_at IS NULL`,
          [merged.content, merged.student_answer || prev.student_answer, prev.id])
        // 片段行软删除（可恢复）+ 审计，绝不硬删学生数据
        await query(
          `UPDATE ${TABLES.QUESTIONS} SET deleted_at = NOW(), updated_at = NOW()
            WHERE id = $1 AND deleted_at IS NULL`, [q.id])
        await query(
          `INSERT INTO judgements (question_id, student_id, source, is_correct, content, answer, student_answer, metadata)
           VALUES ($1, $2, 'stem_truncation_sweep', NULL, $3, $4, $5, $6)`,
          [prev.id, q.student_id, merged.content, prev.answer || null,
           merged.student_answer || null,
           JSON.stringify({ mergedFragmentId: q.id, fragmentContent: q.content })]
        ).catch(e => console.error(`[${logTag}] 审计写入失败:`, e.message))
        stats.merged++
        await tryRecompute(prev.id)
        continue
      }

      // 前半没存进来：拼前后两页原图视觉找回完整题干。
      // 冷却中的题不占名额（见 STEM_VISION_COOLDOWN_MS 注释）；
      // 已实锤需补拍的变体题（原图已丢/只有一页图）系统内找回
      // 无望，同样不占名额、不再送视觉模型（见
      // isStemTruncatedNeedsReshootReason），名额顺延给基础题。
      let recoveredStem = null
      let recoveredFront = ''
      let visionAttemptedThis = false
      let visionThrew = false
      let visionEvidence = null
      if (isStemTruncatedNeedsReshootReason(q.answer_exception_reason)) {
        stats.visionSkippedNeedsReshoot++
      } else if (visionBudget > 0 && q.task_id) {
        if (!shouldAttemptStemVision(q.id)) {
          stats.visionCooldownSkipped++
        } else {
          visionBudget--
          visionAttemptedThis = true
          stats.visionAttempted++
          _visionAttemptedAt.set(q.id, Date.now())
          if (_visionAttemptedAt.size > 500) {
            const cutoff = Date.now() - STEM_VISION_COOLDOWN_MS
            for (const [k, v] of _visionAttemptedAt) if (v < cutoff) _visionAttemptedAt.delete(k)
          }
          let first = null
          try {
            first = await recoverStemByVision(q, logTag)
            recoveredStem = first.stem
            recoveredFront = first.front || ''
            visionEvidence = { fetchDropReasons: first.fetchDropReasons || {}, singlePageWhy: null }
            if (first.pages <= 1) {
              stats.visionSinglePage++
              const why = classifyStemSinglePage({
                totalImages: first.totalImages, wantedPages: first.wantedPages, fetchedPages: first.pages,
              })
              visionEvidence.singlePageWhy = why
              if (why) stats.visionSinglePageReasons[why]++
              if (stats.visionSinglePageSamples.length < 4) {
                stats.visionSinglePageSamples.push({
                  q: String(q.id).slice(0, 8), why, pageNo: first.pageNo ?? null,
                  totalImages: first.totalImages ?? null, wantedPages: first.wantedPages ?? null,
                  imagePageNos: first.imagePageNos || [],
                })
              }
            }
            if (first.pageFallback) stats.visionPageFallback++
            stats.visionImageDropped += first.imageDropped || 0
            stats.visionFetchRetried += first.fetchRetried || 0
            for (const [reason, n] of Object.entries(first.fetchDropReasons || {})) {
              stats.visionFetchDropReasons[reason] = (stats.visionFetchDropReasons[reason] || 0) + n
            }
          }
          catch (e) {
            visionThrew = true
            recordStemVisionException(stats, e)
            console.error(`[${logTag}] 视觉找回失败 q=${String(q.id).slice(0, 8)}:`, e.message)
          }
          // 校验不过（模型找到了但抄不全/抄错）或空返回（没定位到题）
          // 带纠正提示换裁剪图同轮重试一次；抛错不重试（通道问题重试
          // 也白烧），闸门不变。
          // 单页不重试：上一页不在图里，送同一张图必然再太短（08:00 轮
          // 两道单页重试全太短、retryRecovered 四轮为 0），省额度与时长，
          // 靠 visionSinglePageReasons 分清是任务单图还是选页/下载丢页。
          const firstFail = visionThrew ? null : classifyStemVisionFailure(recoveredStem, q.content, false, recoveredFront)
          const retryableFail = firstFail && (firstFail.startsWith('invalid') || firstFail === 'empty')
          if (retryableFail && first && first.pages <= 1) {
            stats.visionRetrySkippedSinglePage++
          } else if (retryableFail) {
            stats.visionRetried++
            try {
              const retry = await recoverStemByVision(q, logTag, stemVisionRetryHint(firstFail, recoveredStem), {
                crop: true,
                prefetched: {
                  buffers: first.buffers, pageFallback: first.pageFallback,
                  totalImages: first.totalImages, wantedPages: first.wantedPages,
                  imagePageNos: first.imagePageNos,
                },
              })
              const retryStem = retry.stem
              if (retry.cropped) stats.visionRetryCropped++
              if (retryStem && validateRecoveredStem(retryStem, q.content) && isStemFrontConsistent(retry.front, retryStem, q.content)) {
                recoveredStem = retryStem
                recoveredFront = retry.front || ''
                stats.visionRetryRecovered++
              } else if (retryStem) {
                recoveredStem = retryStem
                recoveredFront = retry.front || ''
              }
            } catch (e) {
              recordStemVisionException(stats, e)
              console.error(`[${logTag}] 视觉找回重试失败 q=${String(q.id).slice(0, 8)}:`, e.message)
            }
          }
        }
      }
      if (visionAttemptedThis && stats.visionLengthSamples.length < 4) {
        stats.visionLengthSamples.push({
          frag: String(q.content || '').trim().length,
          rec: String(recoveredStem || '').trim().length,
          front: String(recoveredFront || '').trim().length,
          // 长度闸（rec 须 > frag+4）是否误杀真找回：找回题干本身
          // 不截断且尾巴对上、只差长度，就是闸门误杀而非模型回声。
          recTruncated: recoveredStem ? detectTruncatedStem(recoveredStem).truncated : null,
          tailMatch: recoveredStem
            ? norm(recoveredStem).includes(norm(q.content).slice(-12)) : null,
        })
      }
      if (recoveredStem && validateRecoveredStem(recoveredStem, q.content) && isStemFrontConsistent(recoveredFront, recoveredStem, q.content)) {
        await query(
          `UPDATE ${TABLES.QUESTIONS}
              SET content = $1, answer_exception = FALSE,
                  answer_exception_reason = NULL, updated_at = NOW()
            WHERE id = $2 AND deleted_at IS NULL AND content = $3`,
          [recoveredStem, q.id, q.content])
        stats.recovered++
        const disposition = await tryRecompute(q.id)
        if (stats.recoveredDispositions[disposition] != null) stats.recoveredDispositions[disposition]++
        continue
      }

      if (visionAttemptedThis) {
        stats.visionFailed++
        const failReason = classifyStemVisionFailure(recoveredStem, q.content, visionThrew, recoveredFront)
        if (failReason) stats.visionFailReasons[failReason]++
        // 失败落库排队尾（候选最旧优先）：重启清内存冷却后也不会
        // 回到队头重复打，名额轮转给后面的截断题。只动时间戳，
        // 不动题干/答案/判定；人工已拍板的题走不到这里。
        await query(
          `UPDATE ${TABLES.QUESTIONS} SET updated_at = NOW()
            WHERE id = $1 AND deleted_at IS NULL AND review_status IS NULL`,
          [q.id])
      }

      // 补不全：明示原因转待人工，不再笼统「需要人工补充」静默挂着。
      // 证据已实锤原图已丢（404）/任务只有一页图时写变体文案明示需
      // 补拍（22:00 轮）；已有变体不降级回笼统文案——没尝试（冷却/
      // 预算）或尝试了但无新证据都保留（00:00 轮）。变体以基础原因
      // 为前缀，各池子已改前缀匹配。
      const desiredReason = resolveStemTruncatedReason(q.answer_exception_reason, visionEvidence)
      if (desiredReason === STEM_TRUNCATED_REASON_IMAGE_LOST) stats.reasonVariants.imageLost++
      else if (desiredReason === STEM_TRUNCATED_REASON_SINGLE_IMAGE) stats.reasonVariants.singleImage++
      else stats.reasonVariants.base++
      if (String(q.answer_exception_reason || '').trim() !== desiredReason) {
        await query(
          `UPDATE ${TABLES.QUESTIONS}
              SET answer_exception = TRUE, answer_exception_reason = $1, updated_at = NOW()
            WHERE id = $2 AND deleted_at IS NULL`,
          [desiredReason, q.id])
        if (!isStemTruncatedReason(q.answer_exception_reason)) stats.markedManual++
        if (desiredReason === STEM_TRUNCATED_REASON_IMAGE_LOST) stats.markedImageLost++
        if (desiredReason === STEM_TRUNCATED_REASON_SINGLE_IMAGE) stats.markedSingleImage++
      }
    }
    stats.finishedAt = new Date().toISOString()
    stats.durationMs = Date.parse(stats.finishedAt) - Date.parse(stats.at)
    _lastRun = stats
    if (stats.truncated > 0) console.log(`[${logTag}]`, JSON.stringify(stats))
    return stats
  } finally {
    _running = false
  }
}

export function scheduleStemTruncationSweep() {
  if (/^(0|false|off)$/i.test(String(process.env.STEM_TRUNCATION_SWEEP_ENABLED || ''))) {
    console.log('✂️ 题干跨页截断清扫：已通过 STEM_TRUNCATION_SWEEP_ENABLED 关闭')
    return
  }
  const run = async (trigger) => {
    try { await sweepTruncatedStems({ logTag: `stem_truncation_sweep:${trigger}` }) }
    catch (e) { console.error(`[stem_truncation_sweep] (${trigger}) 异常:`, e.message) }
  }
  setTimeout(() => run('startup'), 25_000).unref?.()
  setInterval(() => run('interval'), sweepIntervalMs(10 * 60_000)).unref?.()
  console.log('✂️ 题干跨页截断清扫：已排程（启动后 25s 首扫，之后每 10min）')
}

export default { sweepTruncatedStems, scheduleStemTruncationSweep, getStemTruncationSweepDiagnostics, validateRecoveredStem, CANDIDATE_SQL }
