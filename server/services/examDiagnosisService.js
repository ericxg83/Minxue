/**
 * examDiagnosisService.js — 整卷拆段诊断纯逻辑（2026-12-28 负责人拍板定版）
 *
 * 定版打法（不许改设计）：
 *  · 整套上海各区期末真卷按原卷题型顺序拆 3 段，3 天做完；
 *    段1 选择+前填空约10题25分钟，段2 剩余填空+前2解答25分钟，
 *    段3 剩余解答/几何30分钟。段间不讲评不发答案，只显示进度。
 *  · 红黄灯双证：新卷丢分+旧池高频=红灯 Top2 必攻；
 *    新卷对但旧池高频=黄灯，进轻量冷测验证。
 *  · 强攻 80% 同构新题 + 20% 原题（仅过程卡壳）；复测抽 Top2 同考点新题；
 *    诊断/训练/复测三池隔离，同题不对同一学生跨池。
 *  · 掌握度分源：日常/考试/迁移三指标不合并，原题重做对不计考试掌握度，
 *    样本不足明示。
 * 本文件只放纯函数（可单测），DB 读写在 routes/diagnosis.js。
 * 注意与 diagnosisService.js（错题错因分析）是两回事，别混。
 */
import { checkReferenceDerivation } from '../utils/referenceDerivation.js'

export const ERROR_CODES = ['计算', '概念', '模型审题', '推理漏解']
export const SEGMENT_MINUTES = [25, 25, 30]
export const POOLS = ['diagnosis', 'training', 'retest']
export const EXAM_KINDS = ['diagnosis', 'training', 'retest', 'cold', 'closure', 'special']
/** 旧池「高频」门槛：同考点历史错题 ≥3 道 */
export const OLD_POOL_HIGH_FREQ = 3
/** 掌握度指标样本门槛：少于 5 道只明示样本不足，不拿百分比装结论 */
export const MASTERY_MIN_SAMPLE = 5

const typeOf = (q) => String(q?.question_type || q?.questionType || 'answer').toLowerCase()
const orderOf = (q) => [Number(q?.question_no ?? q?.questionNo ?? 999), String(q?.sub_no ?? q?.subNo ?? '')]
const byOrder = (x, y) => { const [xn, xs] = orderOf(x); const [yn, ys] = orderOf(y); return xn - yn || xs.localeCompare(ys) }

/**
 * 整卷拆 3 段（保持原卷顺序，不按章节拆、不打乱题序）。
 * 段1：全部选择 + 填空补到约 10 题；段2：剩余填空 + 前 2 道解答；
 * 段3：剩余解答。题型分布异常时按原序三等分兜底，保证每段非空。
 */
export function splitIntoSegments(questions) {
  const sorted = [...(questions || [])].sort(byOrder)
  const n = sorted.length
  if (n === 0) return [[], [], []]
  // 按原卷顺序连续拆：段1约前10题、段2中间约10题、段3剩余（解答/几何）。
  // 杨浦六上填空在前、闵行八上选择在前，都不按题型重组题序。
  if (n >= 21) return [sorted.slice(0, 10), sorted.slice(10, 20), sorted.slice(20)]
  const a = Math.ceil(n / 3), b = Math.ceil((n - a) / 2)
  return [sorted.slice(0, a), sorted.slice(a, a + b), sorted.slice(a + b)]
}

/**
 * 红黄灯双证。
 * 红灯：新卷有丢分且旧池高频；Top2 先取红灯，不足时按新卷丢分补
 * （dual=false 明示单证，老师最后拍板）。黄灯：新卷全对但旧池高频。
 */
export function computeRedYellow(diagResults, oldFreq = {}) {
  const byKp = new Map()
  for (const r of diagResults || []) {
    const kp = String(r?.knowledgePoint || '').trim()
    if (!kp || r.correct == null) continue
    const cur = byKp.get(kp) || { knowledgePoint: kp, total: 0, lostCount: 0, correctCount: 0 }
    cur.total++
    if (r.correct) cur.correctCount++; else cur.lostCount++
    byKp.set(kp, cur)
  }
  const rows = [...byKp.values()].map(r => ({ ...r, oldFreq: Number(oldFreq[r.knowledgePoint]?.count ?? oldFreq[r.knowledgePoint] ?? 0) }))
  const red = rows.filter(r => r.lostCount > 0 && r.oldFreq >= OLD_POOL_HIGH_FREQ)
    .sort((a, b) => b.lostCount - a.lostCount || b.oldFreq - a.oldFreq || String(a.knowledgePoint).localeCompare(String(b.knowledgePoint), 'zh'))
    .map(r => ({ ...r, light: 'red', dual: true }))
  const yellow = rows.filter(r => r.lostCount === 0 && r.oldFreq >= OLD_POOL_HIGH_FREQ)
    .sort((a, b) => b.oldFreq - a.oldFreq || String(a.knowledgePoint).localeCompare(String(b.knowledgePoint), 'zh'))
    .map(r => ({ ...r, light: 'yellow', dual: false }))
  const top2 = red.slice(0, 2)
  if (top2.length < 2) {
    const rest = rows.filter(r => r.lostCount > 0 && !top2.some(t => t.knowledgePoint === r.knowledgePoint))
      .sort((a, b) => b.lostCount - a.lostCount || b.oldFreq - a.oldFreq || String(a.knowledgePoint).localeCompare(String(b.knowledgePoint), 'zh'))
    for (const r of rest) {
      if (top2.length >= 2) break
      top2.push({ ...r, light: 'red', dual: false })
    }
  }
  return { red, yellow, top2 }
}

/**
 * 本学期范围（2024 沪教版五四制新教材章序，2026-12-28 点验修正）：
 * 弱项只限本学科当前学期，范围外已有错题不进 Top3/挂起
 * （八上混入一次函数/相似/平行四边形即此病）。考点名常带细目
 * （如「二次根式的性质与化简」「勾股定理」），按章节关键词包含匹配，
 * 不只认章名前缀。年级写法五花八门（初二/八年级/8年级），归一化后判，
 * 对不上不得整段放行——未知年级返回 null 由调用方明示，不默认全放。
 */
export const SEMESTER_SCOPES = {
  6: [
    { chapter: '有理数', keywords: ['有理数', '数轴', '相反数', '绝对值', '科学记数'] },
    { chapter: '简单的代数式', keywords: ['代数式', '代数式的值'] },
    { chapter: '一元一次方程', keywords: ['一元一次方程'] },
    { chapter: '线段与角', keywords: ['线段', '角的', '余角', '补角', '垂线', '对顶角'] },
  ],
  7: [
    { chapter: '整式的加减', keywords: ['整式', '单项式', '多项式', '同类项'] },
    { chapter: '整式的乘除', keywords: ['整式乘', '整式除', '幂的', '乘法公式', '平方差', '完全平方'] },
    { chapter: '因式分解', keywords: ['因式分解', '提公因式'] },
    { chapter: '分式', keywords: ['分式'] },
    { chapter: '图形的运动', keywords: ['平移', '旋转', '轴对称', '中心对称', '图形的运动'] },
  ],
  8: [
    { chapter: '实数', keywords: ['实数', '平方根', '立方根', '无理数', '算术平方根'] },
    { chapter: '二次根式', keywords: ['二次根式', '根式'] },
    { chapter: '一元二次方程', keywords: ['一元二次方程', '配方法', '判别式', '韦达', '根与系数'] },
    { chapter: '直角三角形', keywords: ['直角三角形', '勾股', '斜边中线', '角平分线性质', '等腰直角'] },
  ],
  9: [
    { chapter: '二次函数', keywords: ['二次函数'] },
    { chapter: '相似三角形', keywords: ['相似', '比例线段', '平行线分线段'] },
    { chapter: '三角初步', keywords: ['三角比', '锐角三角', '解直角三角形'] },
    { chapter: '投影与视图', keywords: ['投影', '三视图'] },
  ],
}
export function semesterScopeForGrade(grade) {
  const g = String(grade || '').trim()
  if (!g) return null
  const map = [
    [/六年级|六上|六下|预备|^6(年级|上|下)?$/, 6],
    [/七年级|七上|七下|初一|^7(年级|上|下)?$/, 7],
    [/八年级|八上|八下|初二|^8(年级|上|下)?$/, 8],
    [/九年级|九上|九下|初三|^9(年级|上|下)?$/, 9],
  ]
  for (const [re, n] of map) if (re.test(g)) return SEMESTER_SCOPES[n]
  return null
}
const scopeKeywords = (entry) => typeof entry === 'string' ? [entry] : (entry?.keywords || [entry?.chapter].filter(Boolean))
export function kpInScope(kp, scope) {
  // 年级未知/写法对不上时不得整段放行（2026-12-28 班级高频混入二次函数根因：
  // scope=null 曾 return true，范围外考点全进班级聚合）。无范围=不入列。
  if (!scope?.length) return false
  const k = String(kp || '')
  return scope.some(e => scopeKeywords(e).some(w => w && k.includes(w)))
}

/**
 * 弱项排序（简单路线）：诊断卷丢分优先、已有错题频次其次，
 * 全部考点入列（单证丢分也排，不只红黄双证），Top3 先攻其余排队。
 */
export function computeWeaknessRanking(diagResults, oldFreq = {}, scopeOrder = []) {
  // 排序（2026-12-28 用户确认）：地基 > 考频 > 丢分 > 可修复。
  // 地基=本学期章节序（越靠前越地基）；考频=已有错题频次+诊断卷出现；
  // 可修复=丢分题数少而集中者优先（同分时 lostCount 小者先）。
  // 末位决胜用考点名——同数据两次打开必须同结果，不许靠 DB 行序/插入序漂移。
  const foundationRank = (kp) => {
    const i = (scopeOrder || []).findIndex(e => scopeKeywords(e).some(w => w && String(kp).includes(w)))
    return i < 0 ? 99 : i
  }
  const byKp = new Map()
  for (const r of diagResults || []) {
    const kp = String(r?.knowledgePoint || '').trim()
    if (!kp || r.correct == null) continue
    const cur = byKp.get(kp) || { knowledgePoint: kp, total: 0, lostCount: 0, correctCount: 0, scoreLost: 0, lastWrongAt: null }
    cur.total++
    if (r.correct) cur.correctCount++
    else {
      cur.lostCount++
      cur.scoreLost += Number(r.score || 0)
      if (r.at && (!cur.lastWrongAt || String(r.at) > String(cur.lastWrongAt))) cur.lastWrongAt = r.at
    }
    byKp.set(kp, cur)
  }
  // 已有错题高频但诊断卷还没考到/没丢分的考点也要入列（整卷做完前老师先看旧弱项），
  // lostCount=0 如实保留，前端按「已有错题 N 次」展示，不冒充诊断卷丢分。
  for (const [kp, v] of Object.entries(oldFreq || {})) {
    const count = Number(v?.count ?? v ?? 0)
    if (!byKp.has(kp) && count >= OLD_POOL_HIGH_FREQ) {
      byKp.set(kp, { knowledgePoint: kp, total: 0, lostCount: 0, correctCount: 0, scoreLost: 0, lastWrongAt: null })
    }
  }
  const ranking = [...byKp.values()]
    .map(r => ({ ...r, oldFreq: Number(oldFreq[r.knowledgePoint]?.count ?? oldFreq[r.knowledgePoint] ?? 0),
      oldLastWrongAt: oldFreq[r.knowledgePoint]?.lastAt || null,
      source: r.lostCount > 0 && Number(oldFreq[r.knowledgePoint]?.count ?? oldFreq[r.knowledgePoint] ?? 0) > 0
        ? '诊断卷+已有错题' : r.lostCount > 0 ? '诊断卷' : '已有错题' }))
    .filter(r => (r.lostCount > 0 || r.oldFreq >= OLD_POOL_HIGH_FREQ) && kpInScope(r.knowledgePoint, scopeOrder))
    .sort((a, b) => foundationRank(a.knowledgePoint) - foundationRank(b.knowledgePoint)
      || (b.oldFreq + b.total) - (a.oldFreq + a.total)
      || b.scoreLost - a.scoreLost
      || a.lostCount - b.lostCount
      || String(a.knowledgePoint).localeCompare(String(b.knowledgePoint), 'zh'))
  // 队列（用户确认）：每轮只攻 Top3；其余最多 2 个挂起（不进排期），超出不存。
  return { ranking, top3: ranking.slice(0, 3), suspended: ranking.slice(3, 5) }
}

/**
 * 掌握度三指标分源（不合并）。日常=作业/旧重练；考试=诊断/冷测/复测；
 * 迁移=强攻同构新题。原题回访一律不计。
 */
export function masteryIndicators(events) {
  const buckets = { daily: [], exam: [], transfer: [] }
  for (const e of events || []) {
    if (e?.correct == null) continue
    const k = String(e.sourceKind || 'homework')
    if (k === 'original_retry') continue
    if (['diagnosis', 'cold', 'retest'].includes(k)) buckets.exam.push(e)
    else if (k === 'training') buckets.transfer.push(e)
    else buckets.daily.push(e)
  }
  const summarize = (list) => {
    const total = list.length
    const correct = list.filter(e => e.correct).length
    return { correct, total, rate: total ? Math.round((correct / total) * 100) : null, sampleEnough: total >= MASTERY_MIN_SAMPLE }
  }
  return { daily: summarize(buckets.daily), exam: summarize(buckets.exam), transfer: summarize(buckets.transfer) }
}

/** 三池隔离：候选题已被该生在其他池用过则冲突 */
export function poolConflicts(used, candidateIds, pool) {
  const usedMap = new Map((used || []).map(u => [String(u.resourceQuestionId), u.pool]))
  return (candidateIds || []).map(String).filter(id => {
    const p = usedMap.get(id)
    return p && p !== pool
  })
}

/**
 * 真卷导入校验：来源必须是上海各区期末真卷（区+学年+年级必填）；
 * 每题题面+参考答案必填；解答/证明参考只有结论无推导逐题 warning，
 * 组卷时推导闸拦下转人工（导入不丢题）。
 */
export function validateImportPaper(payload) {
  const errors = [], warnings = []
  const p = payload || {}
  if (!String(p.name || '').trim()) errors.push('缺卷名')
  if (!String(p.district || '').trim()) errors.push('缺来源区（如：松江区）——只认上海各区期末真卷')
  if (!String(p.schoolYear || '').trim()) errors.push('缺学年（如：2025-2026第一学期）')
  if (!String(p.grade || '').trim()) errors.push('缺年级')
  if (p.pool && !POOLS.includes(p.pool)) errors.push(`pool 必须是 ${POOLS.join('/')}`)
  const qs = Array.isArray(p.questions) ? p.questions : []
  if (qs.length === 0) errors.push('没有题目')
  qs.forEach((q, i) => {
    const label = `第${q?.questionNo ?? i + 1}题`
    if (!String(q?.content || '').trim()) errors.push(`${label}缺题面`)
    if (!String(q?.answer ?? '').trim()) errors.push(`${label}缺参考答案，缺答案不入卷`)
    const reason = checkReferenceDerivation({
      questionType: q?.questionType || q?.question_type,
      content: q?.content, answer: q?.answer, analysis: q?.analysis,
    })
    if (reason) warnings.push({ questionNo: q?.questionNo ?? i + 1, reason })
    if (!String(q?.knowledgePoint || '').trim()) warnings.push({ questionNo: q?.questionNo ?? i + 1, reason: '未标考点，红黄灯对齐不到这一题' })
  })
  return { errors, warnings }
}

/** 每日复习卷命名判定（期末复习/Day 编号） */
export function isDailyReviewExamName(name) {
  return /期末复习|Day\s*\d+/i.test(String(name || ''))
}

/**
 * 挂起项状态（用户确认）：新卷再错→置顶进下一轮主攻；新卷做对→继续观察；
 * 连续 2 套没考到→降级归档退出队列（不算掌握）。
 * history: [{knowledgePoint, testedSetsMissed, lastSetResult:'wrong'|'correct'|null}]
 */
export function weaknessQueueState(item, history = {}) {
  const h = history[item?.knowledgePoint] || {}
  if (h.lastSetResult === 'wrong') return { state: 'promote', label: '新卷再错，下一轮置顶主攻' }
  if (Number(h.testedSetsMissed || 0) >= 2) return { state: 'archived', label: '连续2套没考到，降级归档（不算掌握）' }
  if (h.lastSetResult === 'correct') return { state: 'observe', label: '新卷做对，继续观察' }
  return { state: 'suspended', label: '挂起，不进本轮排期' }
}

/** 攻克两档（用户确认，不搞固定延迟冷测） */
export function conquerTier({ explained = false, similarNewCorrect = 0, nextPaperCorrect = false } = {}) {
  if (nextPaperCorrect) return { tier: 'confirmed', label: '确认攻克' }
  if (explained && Number(similarNewCorrect) >= 2) return { tier: 'initial', label: '初步攻克' }
  return { tier: 'attacking', label: '强攻中' }
}

/** 破例攻完 5 个的门槛：剩余合计提分≥8 且 ≥4 个作业清零后可用晚托日 */
export function canAttackAllFive({ remainingScoreGain = 0, clearedHomeworkDays = 0 } = {}) {
  return Number(remainingScoreGain) >= 8 && Number(clearedHomeworkDays) >= 4
}
