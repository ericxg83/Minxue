// 判题终裁（L3）：本地规则 judgeAnswer 判不出的客观题，交给 AI 做等价写法仲裁。
//
// 2026-09-13 实测选型（deliverables/model_hybrid_plan_20260913.md 搭配点2）：
//   13 道「等价但未化简」边界题的宽容率 —— grok-4.5 77%（0 调用失败）> 魔搭 69% > sensenova 54%。
//   → 终裁模型选 grok-4.5（走 Huihuiyun 免费 key，无额外成本）。
//   原计划的 L2「魔搭 AI 判题」层不可实现：魔搭当前无可用纯文本模型（ai.js:283 实测注释），
//   故简化为「规则 → grok-4.5 → 人工」三级。
//
// 安全边界（宁可转人工，不可错判）：
//   · 客观终裁只接 choice/fill/judge；主观题另走文件末尾的等价仲裁
//     小范围试（2026-12-19 20:46 用户拍板）：只判对不判错、双调用
//     高把握才结算、低把握留人工、结算源标记留抽查审计；
//   · 只接「学生确实作答 + 参考答案非空且可验证」的题；
//   · AI 输出 uncertain / 解析失败 / 调用失败 → 维持 is_correct=null 转人工；
//   · 判定只改 is_correct，不碰 student_answer / answer / 污染闸结论。
import { callVendorTextCompletion } from '../config/ai.js'
import { detectUnverifiableReference, isPlaceholderReference } from './judgeService.js'

const JUDGE_VENDOR = process.env.AI_JUDGE_VENDOR || 'Huihuiyun'
// 2026-12-19 22:00 轮实测：grok-4.5 已 404/429（模型下线或限流），
// 客观终裁与主观仲裁同链全灭。改走同供应商实测可用的 deepseek-v4-flash
// （答案引擎兜底同款）；env 仍可覆盖。
const JUDGE_MODEL = process.env.AI_JUDGE_MODEL || 'deepseek-v4-flash'
// 总开关：AI_JUDGE_ENABLED=0 可整体关闭终裁（回滚开关），默认开
export const AI_JUDGE_ENABLED = process.env.AI_JUDGE_ENABLED !== '0'
const JUDGE_TIMEOUT_MS = parseInt(process.env.AI_JUDGE_TIMEOUT_MS, 10) || 30000

// 导出供冒烟脚本/测试复用，保证冒烟验证与生产发出完全相同的 prompt
export const JUDGE_SYSTEM_PROMPT = [
  '你是一名严格的阅卷老师，唯一任务：判断「学生答案」和「标准答案」是否表达同一个结果。',
  '判定规则：',
  '1. 数学等价即算对：2/4 与 1/2、√8 与 2√2、0.5 与 1/2、x=3 与 3，都算对。',
  '   除非题目明确要求「化简/最简/保留两位小数」等格式，等价未化简不算错。',
  '2. 只比较最终答案，不要求解题过程、书写顺序、措辞一致。',
  '3. 负号、根号、分母不能凭空丢：标准答案是 -2√3，学生写 2√3，算错。',
  '4. 多空/多问答案按顺序逐空比对，全部对才算对；顺序题按题目要求的集合/顺序处理。',
  '5. 选择题比较选项字母，判断题比较对错结论，字母或结论不同即错。',
  '6. 单位：数值等价但学生漏写单位，算对（单位错误不算数值错误）；除非标准答案考察的就是单位换算本身。',
  '7. 信息不足、题目被截断、标准答案本身含糊（如"略"）→ 输出 uncertain，绝不猜。',
  '只输出一行 JSON，不要解释、不要代码块：{"verdict":"correct|wrong|uncertain","reason":"不超过20字"}',
].join('\n')

function buildUserPrompt({ questionType, studentAnswer, referenceAnswer }) {
  const typeLabel = { choice: '选择题', fill: '填空题', judge: '判断题' }[questionType] || questionType
  return [
    `题型：${typeLabel}`,
    `标准答案：${String(referenceAnswer).trim()}`,
    `学生答案：${String(studentAnswer).trim()}`,
  ].join('\n')
}

// 从模型返回中解析裁决。容忍代码围栏、前后缀杂讯；解析失败按 uncertain 处理。
export function parseJudgeVerdict(content) {
  if (!content) return { verdict: 'uncertain', reason: 'AI 无返回' }
  let text = String(content).trim()
  const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/)
  if (fence) text = fence[1].trim()
  const m = text.match(/\{[\s\S]*\}/)
  if (!m) return { verdict: 'uncertain', reason: 'AI 返回无 JSON' }
  try {
    const obj = JSON.parse(m[0])
    const verdict = String(obj.verdict || '').toLowerCase()
    if (!['correct', 'wrong', 'uncertain'].includes(verdict)) {
      return { verdict: 'uncertain', reason: `非法裁决 ${verdict || '空'}` }
    }
    const conf = Number(obj.confidence)
    return {
      verdict,
      reason: String(obj.reason || '').slice(0, 50),
      confidence: Number.isFinite(conf) ? Math.min(1, Math.max(0, conf)) : null,
    }
  } catch {
    return { verdict: 'uncertain', reason: 'AI 返回 JSON 解析失败' }
  }
}

/**
 * 终裁单题。返回 { isCorrect: true|false|null, reason, model }。
 * isCorrect=null 表示 AI 也不敢下结论 → 调用方维持原状（转人工）。
 */
export async function aiJudgeAnswer({ questionType, studentAnswer, referenceAnswer }) {
  const userText = buildUserPrompt({ questionType, studentAnswer, referenceAnswer })
  try {
    const { content, model } = await callVendorTextCompletion({
      vendorName: JUDGE_VENDOR,
      model: JUDGE_MODEL,
      systemPrompt: JUDGE_SYSTEM_PROMPT,
      userText,
      temperature: 0.1,
      maxTokens: 512,
      timeout: JUDGE_TIMEOUT_MS,
      // grok 不能带 sensenova 的 reasoning_effort:'none'（供应商级 extraBody 的坑）
      extraBody: null,
    })
    const { verdict, reason } = parseJudgeVerdict(content)
    return {
      isCorrect: verdict === 'correct' ? true : verdict === 'wrong' ? false : null,
      reason,
      model,
    }
  } catch (e) {
    return { isCorrect: null, reason: `终裁调用失败: ${e.response?.data?.error?.message || e.message}`, model: JUDGE_MODEL }
  }
}

/**
 * 筛选「值得终裁」的题：规则判不出 + 学生作答了 + 参考答案可验证 + 客观题。
 * 纯函数，便于单测。
 */
export function selectJudgeCandidates(questions) {
  return (questions || []).filter(q => {
    if (!q) return false
    if (q.is_correct !== null && q.is_correct !== undefined) return false
    if (q.answer_source === 'blank') return false
    if (!String(q.student_answer || '').trim() || String(q.student_answer || '').trim() === '未作答') return false
    if (!String(q.answer || '').trim()) return false
    if (!['choice', 'fill', 'judge'].includes(String(q.question_type || '').toLowerCase())) return false
    // 参考答案本身无从核对（"证明略""答案不唯一"）→ 主观/开放题，AI 终裁没意义，直接人工
    if (detectUnverifiableReference(String(q.answer || '').trim())) return false
    if (q._ai_judged) return false
    return true
  })
}

// ── 主观题等价仲裁小范围试（2026-12-19 20:46 用户拍板） ──────────────
// 存量「解答题已自动核对，未能确认与参考答案一致」21 道全靠老师逐题点。
// 试行口径（任一不满足留人工，绝不判错）：
//   · 只接解答/简答（answer/essay），证明/作图/作文不进；
//   · 识别置信度 ≥0.8、参考是短结论（≤200 字且可自动核对）、
//     学生作答非空且 ≤800 字；
//   · 同一题独立调用两次，两次都判 correct 且把握都 ≥0.9 才判对；
//   · 结算 source='ai_subjective_arbitration' 留 judgements 审计抽查，
//     发现误判即关 AI_SUBJECTIVE_JUDGE_ENABLED=0 回滚收紧。
export const AI_SUBJECTIVE_JUDGE_ENABLED = process.env.AI_SUBJECTIVE_JUDGE_ENABLED !== '0'
export const SUBJECTIVE_ARBITRATION_MIN_CONFIDENCE = 0.9

export const SUBJECTIVE_JUDGE_SYSTEM_PROMPT = [
  '你是一名严格的阅卷老师，唯一任务：判断解答题的「学生答案」最终结论是否与「标准答案」完全等价。',
  '判定规则：',
  '1. 只在学生每个小问的最终结论都与标准答案数学等价、且过程无自相矛盾的错误结论时，才输出 correct。',
  '2. 漏小问、多出错误结论、符号/根号/分母丢失、结论只是接近但不等价，一律输出 uncertain。',
  '3. 你永远不输出 wrong：拿不准就 uncertain，留给老师人工核对。',
  '4. 证明题、作图题、开放论述、信息不足、标准答案含糊，一律 uncertain。',
  '只输出一行 JSON，不要解释、不要代码块：{"verdict":"correct|uncertain","confidence":0到1的小数,"reason":"不超过20字"}',
].join('\n')

export function isSubjectiveArbitrationCandidate(q) {
  if (!q) return false
  if (q.is_correct !== null && q.is_correct !== undefined) return false
  if (q.review_status) return false
  if (!['answer', 'essay'].includes(String(q.question_type || '').toLowerCase())) return false
  if (!(Number(q.confidence) >= 0.8)) return false
  const student = String(q.student_answer || '').trim()
  const reference = String(q.answer || '').trim()
  if (!student || student === '未作答' || student.length > 800) return false
  if (!reference || reference.length > 200) return false
  if (isPlaceholderReference(reference) || detectUnverifiableReference(reference)) return false
  if (/证明|作图|画图/.test(reference)) return false
  return true
}

// 双调用裁决合并（纯函数）：两次都 correct 且把握都达标才判对。
export function decideSubjectiveArbitration(calls) {
  if (!Array.isArray(calls) || calls.length < 2) return false
  return calls.every(c => c?.verdict === 'correct' &&
    Number(c?.confidence) >= SUBJECTIVE_ARBITRATION_MIN_CONFIDENCE)
}

// 双槽通道链（导出供回归锁：两槽模型不得重叠、每槽首选须是实测能答的）。
// 2026-12-22 04:00 轮实测：槽1 glm-4-flash 三道全 correct 把握1，
// 槽2 落到 BigModel glm-4.5-flash 时两道 30 秒超时、整槽作废留人工，
// 仲裁自上线 accepted 一直为 0 的一因在此。修：glm-4.5-flash 单通道
// 超时压到 15 秒让路，槽2 末尾加百炼 qwen3.8-flash（关思考、实测
// 秒级、12-21 额度已重置）作最后兜底；判对标准不变（双槽都 correct
// 且把握 ≥0.9），只是不再因一条慢通道整槽陪葬。
// 2026-12-24 02:00 轮审计再实锤：槽1 首选 deepseek-v4-flash 绑定缺失、
// 槽2 前三条依次绑定缺失 / rpm 耗尽 / 15 秒超时，最后才轮到 qwen
// 给出实质裁决——每道仲裁白等约一分钟、还连环打坏通道。改每槽把
// 实测能答的排首选（槽1 glm-4-flash、槽2 qwen3.8-flash），坏通道
// 降为兜底保留（首选额度耗尽时仍有机会）；两槽模型仍不重叠，
// 判对闸门不变，百炼用量不增（此前每道本就落到 qwen）。
export const SUBJECTIVE_ARBITRATION_SLOTS = [
  [{ vendor: 'BigModel', model: 'glm-4-flash' }, { vendor: JUDGE_VENDOR, model: 'deepseek-v4-flash' }],
  [{ vendor: 'Bailian', model: 'qwen3.8-flash', extraBody: { enable_thinking: false } },
   { vendor: JUDGE_VENDOR, model: 'glm-5.2' },
   // SenseNova deepseek-flash（0 计费，须 reasoning_effort:'none'
   // 否则思考吃满预算拿不到正文）；池与量框/批改共享、实测 rpm 耗尽
   // 2026-12-24 14:00 审计：槽2首选百炼失败（原因串为空、看不出为什么），
   // 后面三条依次绑定缺失/30秒超时/15秒超时，一道仲裁堵队列一分多钟，
   // 槽1已判对把握1也只能留人工。慢兜底超时再收紧到12秒让路。
   { vendor: 'SenseNova', model: 'deepseek-flash', timeout: 12000, extraBody: { reasoning_effort: 'none' } },
   // 与槽1 glm-4-flash 不同模型，保持双调用独立性；慢通道限时让路
   { vendor: 'BigModel', model: 'glm-4.5-flash', timeout: 12000 }],
]

// 仲裁通道失败原因（纯函数）：2026-12-24 14:00 审计实锤百炼首选失败
// 原因串为空——只读 data.error.message 与 e.message，供应商把原因放在
// data.message/data.code（百炼式报文）或状态码里时全漏，排查只能靠猜。
// 带状态码+供应商原文，永不为空；不含 Key 与请求正文。
export function describeArbitrationError(e) {
  const data = e?.response?.data
  const parts = []
  if (e?.response?.status) parts.push(`HTTP ${e.response.status}`)
  const msg = data?.error?.message || data?.message || data?.error?.code || data?.code
    || (typeof data === 'string' ? data : '') || e?.code || e?.message || ''
  if (String(msg).trim()) parts.push(String(msg).trim())
  return (parts.join(' ') || '未知错误（供应商无报文）').slice(0, 160)
}

export async function aiJudgeSubjectiveEquivalence({ content, studentAnswer, referenceAnswer }) {
  const userText = [
    content ? `题目：${String(content).trim().slice(0, 600)}` : null,
    `标准答案：${String(referenceAnswer).trim()}`,
    `学生答案：${String(studentAnswer).trim()}`,
  ].filter(Boolean).join('\n')
  // 双槽独立调用（不同模型，链见 SUBJECTIVE_ARBITRATION_SLOTS）；
  // 任一槽全失败即留人工。
  const calls = []
  for (const slot of SUBJECTIVE_ARBITRATION_SLOTS) {
    let slotCall = null
    const attempts = []
    for (const ch of slot) {
      try {
        const { content: reply, model } = await callVendorTextCompletion({
          vendorName: ch.vendor,
          model: ch.model,
          systemPrompt: SUBJECTIVE_JUDGE_SYSTEM_PROMPT,
          userText,
          temperature: 0.1,
          maxTokens: 2048,
          timeout: ch.timeout ?? JUDGE_TIMEOUT_MS,
          extraBody: ch.extraBody ?? null,
        })
        slotCall = { ...parseJudgeVerdict(reply), model, vendor: ch.vendor, attempts }
        break
      } catch (e) {
        // 各通道失败原因全留（此前只留最后一槽，health 里看不出前面
        // 哪条通道为什么挂，排查只能靠猜——同 12-19 诊断截断教训）。
        attempts.push({
          vendor: ch.vendor, model: ch.model,
          reason: describeArbitrationError(e),
        })
        slotCall = {
          verdict: 'uncertain', confidence: null,
          reason: `仲裁调用失败: ${attempts[attempts.length - 1].reason}`,
          model: ch.model, vendor: ch.vendor, attempts,
        }
      }
    }
    calls.push(slotCall)
    // 第一槽已不达标就不必花第二槽
    if (!decideSubjectiveArbitration([calls[0], calls[0]])) break
  }
  return { isCorrect: decideSubjectiveArbitration(calls) ? true : null, calls }
}
