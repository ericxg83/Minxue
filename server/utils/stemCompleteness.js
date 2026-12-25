/**
 * 题干完整性检测（2026-12-24 跨页截断事故沉淀）。
 *
 * 事故形态：填空题跨页，题干前半在上一页末尾、后半在本页顶部。普通试卷
 * 管线逐页并行 OCR、无跨页衔接，后半截被当成独立题入库，题干以半句开头
 * （「行速度的5倍.若小海不会错过这辆公交车，则……不能超过__m.」），
 * 求解模型拿半截题干只能回「待人工补充」，题永久挂着无参考答案未判定。
 * 旧跨页缝合（2026-09-25）只接在练习册顺序管线、且只信模型显式标记，
 * 普通试卷管线完全没有这道防线。
 *
 * 本模块提供纯函数判据，供三处共用：
 *   1. processTask 逐页 OCR 后缝合（stitchCrossPagePageResults）；
 *   2. 求解入口完整性闸（半截题干不求解、不判题，转待人工明示原因）；
 *   3. 存量清扫找候选（stemTruncationSweep）。
 *
 * 判据刻意收窄：误报代价是转待人工（可见、可恢复），漏报代价是半截题干
 * 静默挂着或被猜答案。故只认强特征，不做「缺条件」的语义猜测。
 */

export const STEM_TRUNCATED_REASON = '题干疑似跨页截断（缺前半条件），待人工补全题干'

// 截断原因变体（2026-12-25 22:00 轮，承 18:00/20:00 轮实锤）：一类题
// 原图链接已 404（OSS 公开地址无签名，404=文件已不在、无备用图源），
// 一类任务只有一页图、前半不在系统里——两类系统内找回无望，只写笼统
// 「待人工补全题干」老师会干等自动找回。变体以基础原因为前缀，老师在
// 待确认里一眼看到「需补拍」；所有等值判断须改前缀匹配
// （isStemTruncatedReason / SQL LIKE 前缀），否则变体题会掉出待确认
// 分布、重进补扫池无限重扫、coverage 分桶错位。
export const STEM_TRUNCATED_REASON_IMAGE_LOST =
  STEM_TRUNCATED_REASON + '；原图已丢，需补拍上一页'
export const STEM_TRUNCATED_REASON_SINGLE_IMAGE =
  STEM_TRUNCATED_REASON + '；任务只有一页图，缺上一页，需补拍'

export const isStemTruncatedReason = (reason) =>
  String(reason || '').trim().startsWith(STEM_TRUNCATED_REASON)

// 已实锤需补拍的变体（原图已丢/任务只有一页图）：系统内找回无望，
// 清扫不得再送视觉模型重试——2026-12-26 02:00 轮实锤变体题仍在
// 轮转消耗每轮 2 个视觉名额（本轮 1 个名额花在已标单页的题上），
// 还能找回的基础截断题被挤到后面、白烧额度。孪生去重/同卷缝合
// 不受此闸影响（那两条不靠原图）；老师补拍走新上传/人工处理。
export const isStemTruncatedNeedsReshootReason = (reason) => {
  const r = String(reason || '').trim()
  return r === STEM_TRUNCATED_REASON_IMAGE_LOST
    || r === STEM_TRUNCATED_REASON_SINGLE_IMAGE
}

/** 按视觉找回证据选截断原因文案：无证据回基础原因，不猜。 */
export function stemTruncatedReasonForEvidence({ fetchDropReasons = {}, singlePageWhy = null } = {}) {
  if (Number(fetchDropReasons?.http404 || 0) > 0) return STEM_TRUNCATED_REASON_IMAGE_LOST
  if (singlePageWhy === 'taskSingleImage') return STEM_TRUNCATED_REASON_SINGLE_IMAGE
  return STEM_TRUNCATED_REASON
}

/**
 * 合并已有原因与本轮证据定最终文案（2026-12-26 00:00 轮）：
 * 已实锤的变体（原图已丢/缺上一页需补拍）不得被后续一次无证据的
 * 重试降级回笼统文案——那次重试可能只是通道抖动，老师会重新干等
 * 自动找回。只有新证据指向另一变体时才改写；无证据保留已有截断
 * 原因，非截断原因回基础文案。
 */
export function resolveStemTruncatedReason(currentReason, evidence = null) {
  const current = String(currentReason || '').trim()
  if (evidence) {
    const fromEvidence = stemTruncatedReasonForEvidence(evidence)
    if (fromEvidence !== STEM_TRUNCATED_REASON) return fromEvidence
    if (isStemTruncatedReason(current)) return current
    return STEM_TRUNCATED_REASON
  }
  return isStemTruncatedReason(current) ? current : STEM_TRUNCATED_REASON
}

const stripLeadingNumbering = (s) => s
  .replace(/^\s*[一二三四五六七八九十]{1,3}\s*[、.．]\s*[^，。；：]{0,12}(题|空|择|答|算|明|图)\s*[：:]?\s*/, '')
  .replace(/^\s*\(?\d{1,3}\s*[.、)）]\s*/, '')
  .replace(/^\s*[（(]\d{1,2}[）)]\s*/, '')
  .trim()

/**
 * 题干是否疑似被截断（从句子中间开始）。
 * @returns {{truncated:boolean, reason:string|null}}
 */
export function detectTruncatedStem(content) {
  const raw = String(content || '').trim()
  if (!raw) return { truncated: false, reason: null }
  const s = stripLeadingNumbering(raw)
  if (!s) return { truncated: false, reason: null }

  // 以标点/闭合符号开头：前半句在上一页
  if (/^[，。；：、）)」』】]/.test(s)) return { truncated: true, reason: '题干以标点开头' }
  // 以连接词/介词/助词开头：主语或条件在上一页
  if (/^(的|了|则|且|但|而|之|倍|为|是|与|和|或|在|到|从|把|被|给|让|使|于|以|对|向|并|及|等|中|上|下|里|外|前|后)/.test(s)) {
    return { truncated: true, reason: '题干以连接词开头' }
  }
  // 「X速度的5倍」式：开头几字内出现「的N倍」且前面没有完整主谓——
  // 完整题干应是「公交车的速度是小海步行速度的5倍」，截断后只剩尾巴。
  if (/^[^，。；：、]{1,5}的\s*\d+(?:\.\d+)?\s*倍/.test(s)) {
    return { truncated: true, reason: '题干开头缺主语（的N倍）' }
  }
  // 以单位残片开头（如「m.」「厘米。」）
  if (/^(m|cm|mm|km|千米|米|厘米|毫米|千克|克|元|角|分|秒|分钟|小时|度|°)[。.,，；;]/.test(s)) {
    return { truncated: true, reason: '题干以单位残片开头' }
  }
  // 英文以小写词开头：上一页句子的延续（完整英文题干首词大写）
  if (/^[a-z]{3,}\s/.test(s)) return { truncated: true, reason: '题干以小写英文词开头' }
  return { truncated: false, reason: null }
}

/**
 * 题干结尾是否未完结（上一页末题可能是跨页题的前半）。
 * 以句号/问号/填空横线/闭合括号结尾视为完结；其余（尤其连接词结尾、
 * 无标点戛然而止）视为未完结。单独用会误报，故只与「下页首题截断」
 * 且「本题无学生答案」组合使用（见 canStitchFragment）。
 */
export function stemLooksUnfinished(content) {
  const s = String(content || '').trim()
  if (!s) return false
  if (/[。？！?!…]$/.test(s)) return false
  if (/(_|＿|—{2,}|…{2,})\s*[。.,，]?\s*(m|cm|mm|km|米|厘米|元|度|°|%)?\s*$/.test(s)) return false
  if (/[）)」』】]$/.test(s)) return false
  return true
}

const hasStudentAnswer = (q) => {
  const a = String(q?.student_answer || '').trim()
  return a !== '' && a !== '未作答'
}

/**
 * 下页首题片段能否缝回上一页末题：
 *   · 模型显式标记 continues_previous_page → 可缝（旧口径）；
 *   · 或片段题干截断 + 上一题题干未完结 + 上一题无学生答案
 *     （答案写在续文下方，前半页上没有）→ 可缝。
 * 上一题已有学生答案说明它是完整题，绝不把片段缝进去污染它。
 */
export function canStitchFragment(prev, fragment) {
  if (!prev || !fragment) return false
  if (fragment.continues_previous_page === true) return true
  if (!detectTruncatedStem(fragment.content).truncated) return false
  if (hasStudentAnswer(prev)) return false
  return stemLooksUnfinished(prev.content)
}

/** 把片段缝入上一题（原地修改 prev，口径同 mergeCrossPageContinuation）。 */
export function mergeFragmentIntoPrev(prev, fragment) {
  const tail = String(fragment.content || '').trim()
  const prevContent = String(prev.content || '').replace(/\s+$/, '')
  prev.content = tail ? prevContent + tail : prevContent
  if (!hasStudentAnswer(prev) && hasStudentAnswer(fragment)) prev.student_answer = fragment.student_answer
  if ((!Array.isArray(prev.options) || prev.options.length === 0) &&
      Array.isArray(fragment.options) && fragment.options.length > 0) {
    prev.options = fragment.options
  }
  if (!prev.answer && fragment.answer) prev.answer = fragment.answer
  if (!prev.question_type && fragment.question_type) prev.question_type = fragment.question_type
  if (!prev.parent_stem && fragment.parent_stem) prev.parent_stem = fragment.parent_stem
  if (fragment.has_figure && !prev.has_figure) {
    prev.has_figure = true
    prev.image_type = fragment.image_type
    prev.image_bbox = fragment.image_bbox
  }
  if (typeof prev.confidence === 'number' && typeof fragment.confidence === 'number') {
    prev.confidence = Math.min(prev.confidence, fragment.confidence)
  }
  delete prev.continues_previous_page
  prev._cross_page_merged = true
  return prev
}

const normStem = (s) => String(s || '').replace(/[\s，。；：、.．,;:（）()【】\[\]]/g, '')

/**
 * 同卷完整版孪生题查找（2026-12-24 二次事故）：跨页题前半在上一页已被
 * OCR 成完整题（#9 完整公交车题、参考 120），后半又在下页独立入库成
 * 半截重复题（#10）。上一题未完结的缝合判据对完整版不成立，清扫只会
 * 拿片段去视觉找回/转待人工，完整题与半截题并存、总题数多一道。
 * 判据刻意严格：片段须截断；孪生题题干不截断且明显更长；片段归一后
 * 的长后缀（≥18 字且 ≥片段一半）须逐字出现在孪生题干里——半截题本
 * 就是完整题干的后半截，逐字包含是最强证据，不做相似度猜测。
 * @returns {object|null} 命中的孪生题行
 */
export function findCompleteTwin(fragment, siblings = []) {
  if (!fragment || !detectTruncatedStem(fragment.content).truncated) return null
  const fragNorm = normStem(fragment.content)
  if (fragNorm.length < 18) return null
  const suffixLen = Math.min(fragNorm.length, Math.max(18, Math.floor(fragNorm.length * 0.6)))
  const suffix = fragNorm.slice(-suffixLen)
  for (const sib of siblings || []) {
    if (!sib || sib.id === fragment.id) continue
    if (detectTruncatedStem(sib.content).truncated) continue
    const sibNorm = normStem(sib.content)
    if (sibNorm.length <= fragNorm.length + 4) continue
    if (sibNorm.includes(suffix)) return sib
  }
  return null
}

/**
 * 普通试卷管线逐页 OCR 后的跨页缝合：pageResults 按页序排列，
 * 每页首题若是上页末题的延续片段则缝回并从本页移除。
 * @param {Array<{pageNumber:number, pageQuestions:Array}>} pageResults 原地修改
 * @returns {number} 缝合次数
 */
export function stitchCrossPagePageResults(pageResults) {
  if (!Array.isArray(pageResults) || pageResults.length < 2) return 0
  const sorted = [...pageResults].sort((a, b) => (a.pageNumber || 0) - (b.pageNumber || 0))
  let merged = 0
  let prevPage = null
  for (const page of sorted) {
    const qs = page.pageQuestions || []
    if (prevPage && qs.length > 0) {
      const prevQs = prevPage.pageQuestions || []
      const prev = prevQs[prevQs.length - 1]
      if (prev && canStitchFragment(prev, qs[0])) {
        mergeFragmentIntoPrev(prev, qs[0])
        qs.splice(0, 1)
        merged++
      }
    }
    if ((page.pageQuestions || []).length > 0) prevPage = page
  }
  return merged
}
