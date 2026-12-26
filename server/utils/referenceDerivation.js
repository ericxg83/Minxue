/**
 * 参考答案推导闸（2026-12-26 用户拍板 A：新生成的解答/证明类参考答案必须带推导）。
 *
 * 背景：解答/证明题参考形态普查 2267 道中 2073 道 answer 只有一句结论；
 * 推导本应存 analysis 字段，但生成链路从未校验 analysis 是否真有过程，
 * 模型只回结论时照样入库，判题只能拿学生过程跟一句结论比，结论算错也看不出。
 *
 * 口径：
 * - 只管「新生成」的解答/证明类（question_type=answer/proof，或题干含证明类措辞）。
 *   选择/填空/判断/作文/作图不管；印刷答案转录、老师手填、人工确认过的参考不管。
 * - 推导 = analysis 去掉结尾「答案为 X」标签段后，仍有实质步骤：
 *   正文长度达标且带步骤标记（等式/∵∴/因为所以/代入化简等）或多句。
 * - 不合格 ⇒ 生成结果拒收（answer 置空转人工/重算），宁可留空不猜；
 *   不放宽任何判题闸门。
 */

export const DERIVATION_MISSING_REASON = '参考答案只有结论无推导过程，已拒收转人工核对'

const PROOF_STEM_RE = /求证|证明|试说明|说明理由|论证/
const SOLUTION_TYPES = new Set(['answer', 'proof'])

/** 这道题新生成参考答案时是否必须带推导 */
export function needsReferenceDerivation({ questionType, content } = {}) {
  const t = String(questionType || '').toLowerCase()
  if (SOLUTION_TYPES.has(t)) return true
  // 题型缺失/误标时，证明类题干兜底（与 judgeService.isProofStem 同口径）
  if (!t || t === 'essay') return PROOF_STEM_RE.test(String(content || ''))
  return false
}

const FINAL_LABEL_RE = /(?:最终答案|最终结果|答案为|答案是|解得|因此|所以)\s*[:：]?\s*[^。；;\n]*[。；;]?\s*$/
const STEP_MARKER_RE = /=|∵|∴|因为|所以|代入|化简|移项|合并|展开|因式分解|由.+得|根据|利用|设|令|则|故/

/** analysis 是否含实质推导（不是只有结论复述） */
export function hasReferenceDerivation(analysis, answer) {
  const raw = String(analysis || '').trim()
  if (!raw) return false
  // 去掉结尾结论标签段，剩下的才是过程
  let body = raw.replace(FINAL_LABEL_RE, '').trim()
  // analysis 整段就是 answer 本身（或只多几个字）= 结论复述
  const ans = String(answer || '').trim()
  if (ans && body.replace(/[\s。；;，,]/g, '') === ans.replace(/[\s。；;，,]/g, '')) return false
  if (body.length < 10) return false
  if (STEP_MARKER_RE.test(body)) return true
  // 无标记但多句叙述（如证明的文字链）也算过程
  const sentences = body.split(/[。；;\n]/).filter(s => s.trim().length >= 4)
  return sentences.length >= 2
}

/**
 * 生成结果推导校验。返回 null=放行；字符串=拒收原因。
 * answer 为空/占位时不归本闸管（既有校验处理），避免原因串话。
 */
export function checkReferenceDerivation({ questionType, content, answer, analysis } = {}) {
  if (!needsReferenceDerivation({ questionType, content })) return null
  const ans = String(answer || '').trim()
  if (!ans || ans === '待人工补充' || ans === '-') return null
  return hasReferenceDerivation(analysis, ans) ? null : DERIVATION_MISSING_REASON
}
