/**
 * Pure judgment functions for comparing student answers against reference answers.
 * Extracted from worker.js so both the worker and the rejudge endpoint can share them.
 */

/**
 * 收窄过程型答案到最终结果，避免 "=√4=2" 与 "2" 直接比对失败。
 * 优先级：最右 = 右侧 → 分号末段 → 逗号末段。
 */
function narrowToFinalAnswer(s) {
  if (s == null) return ''
  let str = String(s).trim()
  // Full-width ＝ → half-width = (before = check)
  str = str.replace(/＝/g, '=')
  if (str.includes('=')) str = str.slice(str.lastIndexOf('=') + 1).trim()
  else if (str.includes(';') || str.includes('；')) str = str.split(/[;；]/).pop().trim()
  else if (str.includes(',') || str.includes('，')) str = str.split(/[,，]/).pop().trim()
  // "答:" (answer marker) 之后才是最终答案，取其后内容
  // e.g. "4/9 答:占全班4/9。" → "占全班4/9。"
  const ansIdx = str.search(/答[:：]/)
  if (ansIdx >= 0) {
    const beforeAns = str.slice(0, ansIdx).trim()
    const afterAns = str.slice(ansIdx + 1).replace(/^[:：]/, '').trim()
    // 当 "答:" 后是短叙述残句（无分数、≤6 字符，如 "还剩1元。"，学生笔误留下的
    // 中间过程残句），而 "=" 已收窄出含数字的完整结果（如 "35(元)"）时，
    // 真实答案在收窄结果里，保留收窄结果，避免把正确过程答案误判为错。
    // 反之 "答:" 后是完整答案（如 "多看12页，少看1/16。"）时保留 "答:" 内容。
    const isNarrativeResidue = afterAns.length <= 6 && !afterAns.includes('/')
    if (isNarrativeResidue && /\d/.test(beforeAns)) str = beforeAns
    else str = afterAns
  }
  // 切点残渣清理（2026-10-10，用户截图题 #3/#4）：
  // 上面按"最后一个 ="切分时，切点往往落在推导过程的**中间一行**里，
  // 于是那一行的计算结果（"40．"）会连同下一行的最终结论一起被留下：
  //   "∴ x-60 = 100-60 = 40．\n一个为100cm，一个为40cm"
  //   → 切出 "40．\n一个为100cm，一个为40cm"
  // 逗号切分时 "40．" 变成独立一段，段数与参考（"100 cm，40 cm"两段）对不上，
  // 逐项比对与数字兜底依次失效 ⇒ 学生答案完全正确却判错。
  //
  // 判据收窄到「切完仍≥2 行、首行是纯数字（可带句点/逗号）」：
  // 单行答案、没有换行的答案都不动；首行含文字（如 "∴ 该方程两根相同"）也不动。
  // 全库 2941 条里只命中 5 条、实际翻转 2 条，且**零判对→判错**。
  if (!str.includes(String.fromCharCode(0xFF1A)) && !str.includes(':')) {
    const lines = str.split(/\r?\n/).map(l => l.trim()).filter(Boolean)
    if (lines.length >= 2 && /^[0-9]+[.．、,，]?$/.test(lines[0])) {
      str = lines.slice(1).join('\n')
    }
  }
  return str
}

/**
 * OCR 模型有时把老师红笔批语（"计算错误""正确""×"…）当成"标准答案"抄进 answer 字段。
 * 这类值不是答案，是批改痕迹。写库前用它判定，命中就当脏答案丢弃、交给 AI 重解。
 * 判断题(judge)的"正确/错误/√/×"是合法答案，白名单排除，不误伤。
 */
const GRADING_COMMENT_WORDS = ['计算错误', '解答错误', '错误', '正确', '对', '错', '×', 'x', 'X', '√', '✓', '略', '过程略', '见解析', '不唯一']
export function isGradingCommentAnswer(answer, questionType) {
  const raw = String(answer ?? '').trim()
  if (raw === '') return false // 空值交给下游生成，不在此判
  if (!GRADING_COMMENT_WORDS.includes(raw)) return false
  const qt = String(questionType || '').toLowerCase()
  const isJudge = qt === 'judge' || qt.includes('判断')
  if (isJudge && ['正确', '错误', '对', '√', '×'].includes(raw)) return false
  return true
}

/**
 * 判题域硬规则的第一道闸门：识别"无法自动核对"的参考答案。
 *
 * isGradingCommentAnswer 只拦整串就是批改痕迹的脏答案（answer === '略'），
 * 但真实答案里这类内容多半是嵌在正常答案中间的：
 *   · "(1)证明略；(2)70°"          —— 第 1 小题无从核对
 *   · "$\frac{31}{15}$ (答案不唯一)" —— 参考值只是其中一个合法解
 *   · "证明：∠BDC=∠BDE…；, 8"      —— 证明过程 + 一个数值混在一串里
 * 这些答案拿去逐串比对，结论既可能假错（学生写了另一个合法解）也可能假对
 * （学生只碰巧命中了后半段的数值）。判不出就必须判不出，不能落 true/false：
 * false 会把题送进错题本与掌握度，true 会让真错题从复核视野里消失。
 *
 * @returns {string|null} 命中时返回原因码（见 UNJUDGED_REASONS），否则 null
 */
const UNVERIFIABLE_REFERENCE_PATTERNS = [
  /(?:过程|证明|解答|步骤|作图|画图|推导|说明|计算)略/,
  /^\s*略\s*[。.；;]?\s*$/,
  /见(?:解析|答案|课本|详解|教材|上文|下文)/,
  /不唯一/,
  /^\s*证明[:：]/,
  /[；;，,]\s*证明[:：]/
]

/**
 * 「等式（即 中文结论）」形态的参考答案（2026-10-10 用户截图题 #11）。
 *   "DA² = DB·DC（即 DA 是 DB、DC 的比例中项）"
 *
 * 判等层对这类参考**无从核对**：收窄后只剩括号里的中文叙述，而学生写的也是中文
 * 结论句，字面 / 公式 / 量纲三条通道会同时失效 ⇒ 恒判错。本质是「判不出」，
 * 必须落到 unrecognized 转人工，否则正确证明被判错、进错题本与掌握度。
 *
 * 判据收窄到「括号内以 即/也就是 开头，且后面跟字母或汉字（叙述）」：
 * 满库 3341 条参考只命中 1 条；而 "23/20（即 1又3/20）"、
 * "点B表示3/4（即0.75）" 这类括号内是**数字换算**的答案不命中
 * （"即"后跟数字），仍走原数值比对。
 *
 * ⚠️ 「即」后必须允许字母：`（即 DA 是…）` 的 "即" 后面是空格+字母 D，
 * 写成只认中文会漏掉这条唯一的目标样本。
 */
const PROSE_PAREN_EXPLAIN_RE = /[（(]\s*(?:即|也就是|也就是说)\s*[一-龥A-Za-z]/

/**
 * 几何证明「结论」形态的参考答案（2026-10-10，与上一条同源的第二种写法）。
 *   "AD是线段AF、AB的比例中项"        —— 纯中文结论
 *
 * 与「等式（即中文结论）」互为镜像：答案册有时写等式（AD²=AF·AB）、
 * 有时写中文结论（AD 是…的比例中项），二者是**同一个结论的两种表述**。
 * 学生写哪种都可能，于是字面比对必然对不上：
 *   · 学生写等式、参考写中文 → 公式通道不认中文
 *   · 学生写中文、参考写等式 → 字面通道不等，公式通道也不认中文
 * 判等层没有能力判定"等式 a²=bc" 与"a 是 b、c 的比例中项"等价 ⇒ 属判不出。
 *
 * 判据收窄到「线段名 + 是 + 线段名 + …的比例中项」这一种固定句式，
 * 不泛化到所有含"比例中项"的答案（数值答案里的"比例"是另一回事）。
 * ⚠️ 开头允许省略「线段」二字：答案册两种写法都有 ——
 *   "线段DA是线段DB、DC的比例中项" 与 "AD是线段AF、AB的比例中项"。
 */
const GEOMETRY_PROSE_CONCLUSION_RE = /^(?:线段)?\s*[A-Za-z]{1,3}\s*是\s*线段/

// 供 detectUnverifiableReference 逐条匹配（与上面的表保持同一份判据）
UNVERIFIABLE_REFERENCE_PATTERNS.push(PROSE_PAREN_EXPLAIN_RE, GEOMETRY_PROSE_CONCLUSION_RE)

/**
 * 学生侧的中文几何结论 × 参考侧的纯等式 —— 判不出（2026-10-10，全库 82859a8c）。
 *
 * 与 GEOMETRY_PROSE_CONCLUSION_RE 是同一问题的两个方向：
 *   · 那一条拦「参考是中文结论」；这一条拦「参考是纯等式、学生写中文结论」。
 *
 * 「参考是纯等式」的判据刻意严格：整串只允许数学符号与字母数字，
 * **不得含任何汉字**（"AD²=AF·AB"✓ / "AD²=AF·AB（即…）"✗已被上一条拦 / "比例为2:3"✗）。
 * 这样 "2 mm"、"x=3"、"3, 4" 等普通答案都不会命中。
 */
function isProseConclusionAgainstEquation(studentAnswer, referenceAnswer) {
  const ref = String(referenceAnswer ?? '').trim()
  if (!ref) return false
  // 参考必须含等号、且整串无汉字（"AD²=AF·AB" 命中；含叙述的一律不命中）
  if (!/[=＝]/.test(ref)) return false
  if (/[一-龥]/.test(ref)) return false
  // 学生侧必须出现中文结论句
  const stu = String(studentAnswer ?? '')
  if (!/[一-龥]/.test(stu)) return false
  return /(?:线段)?\s*[A-Za-z]{1,3}\s*是\s*线段\s*[A-Za-z]{1,3}/.test(stu)
}

/**
 * AI 自述不会的占位参考（2026-12-17）：整串就是这些 = 没有参考答案，
 * 不是可比对的值。此前各调用点逐个加闸仍有漏（judgeAnswer 本身不拦，
 * 实测学生 x=2 对「-」判错、学生写「待人工补充」对同串判对）。
 * 在判题入口统一拦：判不出转人工，宁可留空不猜（优先级1）。
 * 「无解」是合法数学答案，不在此列；真实负数「-3」不受影响。
 */
export const PLACEHOLDER_REFERENCE_ANSWERS = new Set([
  '-', '—', '–', '--', '待人工补充', '待补充', '人工补充', '需人工补充',
  '此为主观题，无唯一标准答案', '不确定', '无法确定', '无法唯一确定',
  '无法判断', '不能确定', '无法给出', '无法作答', '暂无答案', '无答案',
  '未知', '待定', 'n/a', 'null', 'undefined',
])
// 2026-12-17 16:00 轮：引擎自述不会不止六种写法。存量脚本实测见过
// 「无法唯一确定，填待人工补充」「无法确定，需人工补充题目内容后再作答」
// 「需依据具体图形确定，故此处标记为待人工补充」等整句元话语；此前整串
// 精确匹配全漏，学生 x=2 对它们判错、学生写同串判对，且不进补扫池。
// 元话语子串命中即占位（转人工/补扫，宁可多人工不误判）；合法结论
// 「无解/无实数根/暂无实根/未知数x=2」不含下列子串，不误伤。
export const PLACEHOLDER_REFERENCE_META_PATTERN =
  '待人工补充|需人工|人工补充|待补充|无法唯一确定|无法确定|无法判断|无法作答|无法给出|不能确定|缺少条件|题目不完整|信息不足'
const PLACEHOLDER_REFERENCE_META_RE = new RegExp(PLACEHOLDER_REFERENCE_META_PATTERN)
export function isPlaceholderReference(referenceAnswer) {
  const raw = String(referenceAnswer ?? '').trim()
  if (!raw) return false
  const bare = raw.replace(/[。.；;，,、\s]+$/u, '').toLowerCase()
  return PLACEHOLDER_REFERENCE_ANSWERS.has(bare) || PLACEHOLDER_REFERENCE_META_RE.test(raw)
}
// SQL 侧同一口径（补扫/重判/缓存坑位共用，禁止各写一份清单漂移）：
// 去尾标点后整串在占位集内，或含元话语子串。includeSubjective=false
// 用于补扫池（主观题占位是终态，不捞去重算）。
export function placeholderReferenceSql(column, { includeSubjective = true } = {}) {
  const values = [...PLACEHOLDER_REFERENCE_ANSWERS]
    .filter(v => includeSubjective || v !== '此为主观题，无唯一标准答案')
    .map(v => `'${v.replace(/'/g, "''")}'`).join(', ')
  return `(lower(regexp_replace(btrim(${column}), '[。.；;，,、[:space:]]+$', '')) IN (${values}) OR ${column} ~ '${PLACEHOLDER_REFERENCE_META_PATTERN}')`
}

/**
 * 开放题题干识别（2026-12-21 用户截图：04-1214 第1题「写出一个符合要求
 * 的方程」，学生 3x²-3x=0 满足全部条件却被判错）。
 * 根因：判题只看参考答案文本——参考带「（答案不唯一）」时上道闸能拦，
 * 但参考只存其中一个合法解（如 x²-3x+2=0）时无任何标记，学生写另一个
 * 合法解就被逐字比对判错。题干才是开放性的权威信号，必须进判题闸门：
 * 开放题只许判对（与参考一致或条件验算通过），其余一律判不出转人工，
 * 绝不判错。SQL 侧同口径见 unjudgedRejudgeSweep 的开放题清扫。
 */
export const OPEN_ENDED_STEM_PATTERN =
  '(写出|给出|举出|任写|构造)一个[^。；]{0,30}(符合|满足|方程|式子|分数|整数|例子|反例|函数|多项式|单项式)|不唯一'
const OPEN_ENDED_STEM_RE = new RegExp(OPEN_ENDED_STEM_PATTERN)
export function isOpenEndedStem(stem) {
  const t = String(stem ?? '').trim()
  return !!t && OPEN_ENDED_STEM_RE.test(t)
}

function parseSimpleNumber(v) {
  const t = String(v ?? '').trim()
  if (!t) return null
  const m = t.match(/^([+-]?\d+(?:\.\d+)?)(?:\/(\d+(?:\.\d+)?))?$/)
  if (!m) return null
  const n = Number(m[1]) / (m[2] ? Number(m[2]) : 1)
  return Number.isFinite(n) ? n : null
}

/**
 * 「写出一个一元二次方程：有一个根是 r、一次项系数是 b」条件验算。
 * 学生方程 ax²+bx+c=0 满足 a≠0、一次项系数=b、代入 x=r 得 0 才判对；
 * 解析不了/不满足一律返回 false（调用方转人工，不判错，防 OCR 误读）。
 */
export function verifyQuadraticConstruction(studentAnswer, stem) {
  const t = String(stem ?? '')
  if (!/一元二次方程/.test(t)) return false
  const rootM = t.match(/根是\s*([+-]?\d+(?:\.\d+)?(?:\/\d+)?)/)
  const coefM = t.match(/一次项系数是\s*([+-]?\d+(?:\.\d+)?(?:\/\d+)?)/)
  if (!rootM || !coefM) return false
  const root = parseSimpleNumber(rootM[1])
  const wantB = parseSimpleNumber(coefM[1])
  if (root == null || wantB == null) return false
  const stu = String(studentAnswer ?? '')
    .replace(/²/g, '^2').replace(/³/g, '^3')
    .replace(/[\s$]/g, '').replace(/＝/g, '=').replace(/[−－]/g, '-')
  const m = stu.match(/^([+-]?(?:\d+(?:\.\d+)?(?:\/\d+)?)?)x\^2(?:([+-](?:\d+(?:\.\d+)?(?:\/\d+)?)?)x)?(?:([+-]\d+(?:\.\d+)?(?:\/\d+)?))?=0$/)
  if (!m) return false
  const coef = (v, dflt) => {
    if (v === undefined || v === '') return dflt
    if (v === '+') return 1
    if (v === '-') return -1
    return parseSimpleNumber(v)
  }
  const a = coef(m[1], 1)
  const b = m[2] === undefined ? 0 : coef(m[2], 1)
  const c = m[3] === undefined ? 0 : parseSimpleNumber(m[3])
  if (a == null || b == null || c == null || a === 0) return false
  if (Math.abs(b - wantB) > 1e-9) return false
  return Math.abs(a * root * root + b * root + c) < 1e-9
}

/**
 * 证明类题干识别（2026-12-21 同卷第4题求证 Δ>0：学生推导多处错误、
 * 结论方向碰巧对）。证明题判的是过程，结论对≠证明对：末行结论通道
 * 与主观题自动判对都不得放行证明题，一律转人工看过程；过程对但
 * 结论写法不同同样不自动判错。SQL 侧同口径见清扫 proofAutoCorrect。
 */
export const PROOF_STEM_PATTERN = '求证|证明|试说明|说明理由|论证'
const PROOF_STEM_RE = new RegExp(PROOF_STEM_PATTERN)
export function isProofStem(stem) {
  const t = String(stem ?? '').trim()
  return !!t && PROOF_STEM_RE.test(t)
}

export function detectUnverifiableReference(referenceAnswer) {
  const raw = String(referenceAnswer ?? '').trim()
  if (!raw) return null
  return UNVERIFIABLE_REFERENCE_PATTERNS.some(re => re.test(raw))
    ? 'unverifiable_reference'
    : null
}

// 「答案册原文就是一个占位符」的形态（整串只有这些字，去标点后判）。
// 与上面 UNVERIFIABLE_REFERENCE_PATTERNS 的区别：那些是"任意位置命中"，
// 这里是"整串就是它" —— 用来把「参考答案为「略」」和「参考答案是一整段证明」区分开。
const BARE_PLACEHOLDER_RE = /^(?:略|过程略|证明略|解答略|画图略|作图略|图略|见解析|见答案|见课本|见详解|见教材|答案不唯一|不唯一|略解)$/

/**
 * 「无法自动比对的参考答案」的**精确中文说明**（2026-09-22）。
 *
 * 为什么需要它：`UNJUDGED_REASONS.unverifiable_reference` 是一句把三种完全不同的
 * 情况糊在一起的文案「参考答案无法自动核对（含略/见解析/答案不唯一）」。老师看到
 * 一道题答案是「证明：(1) ∵在△ABC中…」整段证明，却被提示"含略"，会以为系统把答案
 * 读丢了、或者以为答案是空的 —— 而**参考答案其实好好地显示着**，只是没法逐字比对。
 *
 * 因此这里按答案册原文分三档给出准确说明，直接写进 questions.answer_exception_reason：
 *   · 整串就是「略」类占位符 → 明确说"参考答案为「略」（答案册原答案）"
 *   · 一整段证明/解答过程     → 明确说"是证明过程，无法逐字比对"
 *   · 其余含「见解析/不唯一」 → 说明含哪类表述
 * 三档都保留"请人工核对"的动作指引。
 *
 * @param {string} referenceAnswer 答案册/答案引擎给出的参考答案原文
 * @returns {string} 可直接展示的中文说明
 */
export function describeUnverifiableReference(referenceAnswer) {
  const raw = String(referenceAnswer ?? '').trim()
  if (!raw) return UNJUDGED_REASONS.no_reference_answer
  // 去标点后判「整串就是占位符」：答案册里常写成「略。」「略；」等
  const bare = raw.replace(/[。.；;，,\s、]+/g, '')
  if (BARE_PLACEHOLDER_RE.test(bare)) {
    return `参考答案为「${raw}」（答案册原答案），无从自动比对，请人工核对`
  }
  // 「等式（即 中文结论）」单独一档（2026-10-10）：它是**结论**不是过程，
  // 说成"整段证明过程"会让老师以为答案是空的；实际是"等式+中文解释"双写形态，
  // 逐字比对与公式比对都判不出，只能人工核对。
  if (PROSE_PAREN_EXPLAIN_RE.test(raw)) {
    return '参考答案是「等式（即中文结论）」形态，无法自动比对，请人工核对'
  }
  // 几何证明的纯中文结论（"AD是线段AF、AB的比例中项"）：与上面的「等式（即…）」
  // 是同一结论的两种表述，判等层无法判定两者等价，只能人工核对。
  if (GEOMETRY_PROSE_CONCLUSION_RE.test(raw)) {
    return '参考答案，几何证明的中文结论（与等式互为表述），无法自动比对，请人工核对'
  }
  if (PROOF_HEAD_RE.test(raw) || raw.length >= LONG_REF_LEN) {
    return '参考答案是整段证明/解答过程（答案册原答案），无法逐字自动比对，请人工核对'
  }
  return '参考答案含「见解析/答案不唯一」等表述（答案册原答案），无法自动比对，请人工核对'
}

// ── 参考答案与卷面题是否同一道题（2026-09-16 事故沉淀）────────────────
// 练习册管线只按「题号|小问」取答案，从不校验取到的答案是不是这道题的。
// 一旦卷面题与答案册不同源（老师随机组题）或答案册单元归属错位（上一单元的尾巴
// 混进本单元），就会拿别的题的答案去判分 → 假红叉，且老师看不出来。
// 这里只做「一眼可判的硬冲突」，判不出的一律放行（不拦截 = 不比现在差）。
// 选项字母 A–D 与带圈数字 ①–⑩（多选题常见，与 A–J 等价）都算合法选项形态；
// 允许用「或」连接多个选项（如 ①或②或③、A或B）。整段解答/解析因含其他字符不会命中 → 仍拒。
const CHOICE_REF_RE = /^[A-Da-d①-⑩](?:或?[A-Da-d①-⑩])*$/
const JUDGE_REF_RE = /^(√|×|对|错|正确|错误|T|F|t|f)$/
const PROOF_HEAD_RE = /^\s*(解|证明|答|求|解析)\s*[:：]/
const LONG_REF_LEN = 40

/** 参考答案是不是一整段解答/证明（而不是一个可比对的值） */
export function isProofLikeReference(referenceAnswer) {
  const s = String(referenceAnswer ?? '').trim()
  if (!s) return false
  return s.length >= LONG_REF_LEN || PROOF_HEAD_RE.test(s)
}

/**
 * 卷面题型与参考答案形态是否明显对不上。
 *
 * @param {object} p
 * @param {string} p.sheetType 卷面题型（choice / fill / judge / answer…），取 OCR 后的有效题型
 * @param {string} p.referenceAnswer 答案库取到的参考答案
 * @param {string} [p.answerType] 答案库该行自身的题型（answer_type），印刷/人工权威。
 *   优先用它当形态判据——OCR 题型常误判（同一填空/解答题有时被误认成 choice），
 *   用 OCR 当判据会把本可对答案误拒（2026-09-21 复核减负根因）。缺失时回退 sheetType，保持旧行为。
 * @returns {'reference_mismatch'|null}
 */
export function detectReferenceMismatch({ sheetType, referenceAnswer, answerType } = {}) {
  const ref = String(referenceAnswer ?? '').trim()
  if (!ref) return null
  // 优先信任答案库 answer_type（权威），OCR 题型不稳定时不再误伤合法答案
  const authority = (answerType && String(answerType).trim()) || sheetType
  const t = String(authority || '')
  if (t === 'choice') return CHOICE_REF_RE.test(ref) ? null : 'reference_mismatch'
  if (t === 'judge') return JUDGE_REF_RE.test(ref) ? null : 'reference_mismatch'
  // 填空：参考答案是一整段解答/证明 → 必是另一道题（如"解：由题知，∵EG//BC…"）
  if (t === 'fill') return isProofLikeReference(ref) ? 'reference_mismatch' : null
  return null
}

/**
 * "AI 未判定"的原因码与展示文案。写入 questions.answer_exception_reason，
 * 直接给老师看，因此存的是可读中文而不是裸码。
 *
 * 这些原因只是判题域的可观测标注，不构成第二套判定依据 ——
 * 错题本、掌握度、诊断一律只看 is_correct，不得读原因反推正误。
 */
export const UNJUDGED_REASONS = Object.freeze({
  no_reference_answer: '缺少参考答案，无法自动判定',
  stem_truncated: '题干疑似跨页截断（缺前半条件），待人工补全题干',
  unverifiable_reference: '参考答案无法自动核对（含略/见解析/答案不唯一）',
  // 2026-10-23 文案改口（负责人截图 #20：学生 3/4、参考 3/4，却标「主观题需人工判定」）。
  // 旧文案是「解答题一律不自动判、直接转人工」那条旧规则的化石：它把**题型**说成了
  // 需要人工的原因，读起来像「解答题天生无法自动批改」。而现行实现是**先判等**，
  // 只有「判不出等价」或「识别置信度不足」才回落人工（见 worker.js 的 SUBJECTIVE_TYPES 分支）。
  // 老师要的是「为什么这题轮到我」，所以文案只描述事实：AI 核过、没能确认一致。
  subjective: '解答题已自动核对，未能确认与参考答案一致，请人工核对',
  low_confidence: '识别置信度不足，需人工确认',
  exact_match_suspect: '填空题学生答案与参考答案逐字相同，请人工确认是学生写的（防空题识别补全）',
  position_match: '答案靠位置对位（题号没对上），请人工确认这份答案属于本题',
  reference_mismatch: '参考答案与本题不匹配，已转为人工判定',
  // 任务整体失败/中止（2026-09-22）：此时题目连参考答案都没来得及生成，
  // 若不给原因，复核页只会显示一片空白，老师看不出"是系统没跑完"还是"答案丢了"。
  task_unfinished: '批改未完成，参考答案尚未生成，请重新提交该作业'
})

/**
 * 扫描一批"标准答案"里的脏值，供所有"把答案提升为可信答案源"的入口共用。
 * 答案源一旦盖章 teacher_verified，会去判全班同类题，脏答案将放大成成片误判。
 * rows 兼容 questions(question_number/question_type) 与 resource_answers(question_no/answer_type)。
 */
export function findDirtyAnswers(rows) {
  const dirty = []
  for (const row of rows || []) {
    const raw = (row.answer ?? '').toString().trim()
    const type = row.question_type ?? row.answer_type
    let reason = null
    if (raw === '') reason = '空答案'
    else if (isGradingCommentAnswer(raw, type)) reason = '疑似批改文字'
    else if (/=\s*$/.test(raw)) reason = '答案疑似被截断'
    if (reason) {
      dirty.push({ question_no: row.question_no ?? row.question_number ?? null, answer: raw, reason })
    }
  }
  return dirty
}

/**
 * 从解答题学生答案的"答:"句中提取最终数值结果序列。
 *
 * 背景（2026-09-11 用户截图：两道最小公倍数解答题被误判为错）：
 *   · 题#11 学生答案 "解: 答: 最小公倍数是16\n4、8和16"，参考 "16"——OCR 把题干
 *     数字"4、8和16"混进答案字段，数字集合兜底因学生多出 4、8 而比对失败；
 *   · 短除法两小问 "解:2|18 30…=90 答:最小公倍数是90 解:3|42 63…=126
 *     答:42和63最小公倍数是126"，参考 "90,126"——收窄逻辑只取最后一个
 *     "="/"答:" 后的内容，只能捞出 126，与参考 2 段对不上。
 * 共同根因：判题不认识"答:……是N"这一最终结论句式。
 *
 * 提取规则：按每个"答:"切分；每句到下一个"解:"为止；取句中最后一个
 * "是/为/等于/=" 后面的数值（含 4/9 分数形态）。任何一句提取不出数值结果
 * 即整体放弃（返回空数组），宁可走保守路径也不猜测。
 * 只作为"判对"的补充通道，提取结果与参考段数一致且逐段等值才算对；
 * 学生真答错时提取值与参考不等，仍落到原有判错路径。
 *
 * ── 叙述式答句（2026-10-23，用户截图 #17）──────────────────────────────
 * 「答：点A比点B高19.8m，点A比点C高34.7m」这类结论句**不含**「是/为/等于/=」，
 * 旧实现直接 return [] ⇒ 通道失效，整题落到 `extractAndCompare` 的数值集合兜底；
 * 而学生答案里的过程数字（4.2 / 15.6 / 30.5）把集合撑大 ⇒ 与参考 {19.8, 34.7}
 * 对不上 ⇒ **正确答案被判错**（假红叉进错题本、污染掌握度）。
 *
 * 新增分支只在「原规则一个匹配都没有」时才走，且判据刻意收窄：
 *   · 答句按 ，、； 切成 ≥2 个分句；
 *   · 每个分句**恰好一个数字**（分句里出现多个数字 = 过程/题干混入，整体放弃，不猜）；
 *   · 提取结果仍要与参考段数相等、逐段等值（由调用方判），才可能判对。
 * 因此「点A比点B高19.8m，比点C高30.5m」这类真答错仍判错（值不等，通道不出声）。
 */
function extractAnswerStatementResults(s) {
  const str = String(s || '')
  if (!/答[:：]/.test(str)) return []
  const clauses = str.split(/答[:：]/).slice(1)
  const results = []
  for (const rawClause of clauses) {
    const clause = rawClause.split(/解[:：]/)[0]
    const matches = [
      ...clause.matchAll(/(?:是|为|等于|=)\s*([0-9]+(?:\.[0-9]+)?(?:\s*\/\s*[0-9]+)?)/g)
    ]
    if (matches.length === 0) {
      // 叙述式答句兜底：逐分句取唯一数字（见函数头注释）
      const segs = clause.split(/[，,；;]/).map(t => t.trim()).filter(Boolean)
      if (segs.length < 2) return []
      const segVals = []
      for (const seg of segs) {
        const nums = [...seg.matchAll(/[0-9]+(?:\.[0-9]+)?/g)].map(m => m[0])
        if (nums.length !== 1) return []
        segVals.push(nums[0])
      }
      results.push(...segVals)
      continue
    }
    results.push(matches[matches.length - 1][1].replace(/\s+/g, ''))
  }
  return results
}

/**
 * 全角 → 半角。judgeService 内部多处 inline 同一变换（含 ＝→=），
 * 新代码统一走这个 helper；既有 inline 不动，保持最小修改。
 */
function toHalfWidth(s) {
  return String(s ?? '').replace(/[！-～]/g, ch => String.fromCharCode(ch.charCodeAt(0) - 0xFEE0))
}

// 解声明右侧的"值"：到空白/等号/分隔符/行尾为止（LaTeX 值内部无空格时完整保留）
const SOLUTION_VALUE_RE = '[^\\s=＝，,;；\\n]+'

/**
 * 从学生答案提取「方程解的集合」（2026-10-13 用户截图题 #11）：
 *   学生 "x²-4x+4+x=2\nx²-3x+2=0\n(x-2)(x-1)=0\nx₁=2\nx₂=1" vs 参考 "x=1或x=2"
 *   —— 最终解其实完全一致，但判等层三个通道全挂（详见 judgeAnswer 内注释），
 *   整题被判主观题转人工。
 *
 * 两级形态，强形态优先，抓不到就返回空数组（通道不触发，行为与现状一致）：
 *   ① 下标解声明 x₁=/x₂=/x1=/x2=（任意位置）——学生写最终答案的标准形态；
 *      过程行不会误命中："x²-4x+4+x=2" 的 x 后跟 ²/+，"(x-2)(x-1)=0" 的 x 后跟 -，都不匹配；
 *   ② 末 3 个非空行内的行首 x=（x 前只允许行首/空白/∴/标点），且**必须顶到行尾**——
 *      排除 "…+x=2" 这类过程行尾残渣，也排除 "x = -m ± √k" / "y = -1/3(x+3)²"
 *      这类公式型答案（答案本体是等式，x= 后面还有内容，锚定后不认）。
 *      强形态不加行尾锚定：学生常把多个解写一行（"x₁=2，x₂=1"）。
 */
function extractStudentSolutionSet(s, variable = null) {
  const str = toHalfWidth(s)
  if (!str) return []
  const V = variable || 'x|y'

  // ± 合并写法（2026-12-15 补学生侧）：学生写 x=2±√2、参考写两根，是同一解集。
  // 参考侧已有展开，学生侧缺失时解集通道不触发、落到数字袋子被新闸拦下误判错。
  // 只认整串恰好一个 ± 且剥掉变量声明后两支都是纯数学式（与参考侧同判据）。
  {
    const t = str.replace(/\$/g, '').trim()
    const idx = t.indexOf('±')
    if (idx >= 0 && t.indexOf('±', idx + 1) < 0 && !/[,，;；]|或/.test(t)) {
      const stripVar = (x) => x.replace(/^[a-zA-Z]\s*_?[1-9₁-₉]?\s*=\s*/, '').trim()
      const plus = stripVar(t.replace(/±/g, '+'))
      const minus = stripVar(t.replace(/±/g, '-'))
      if (plus.length <= 24 && minus.length <= 24 &&
          isPureMathFragment(plus) && isPureMathFragment(minus)) {
        return [plus.replace(/\s+/g, ''), minus.replace(/\s+/g, '')]
      }
    }
  }

  // 值尾部标点必须剥：`x₁=5 x₂=-4.` 若原样收进集合会变成 `-4.`，
  // 与参考的 `-4` 判不上 ⇒ 通道失效、正确学生被判错（2026-10-21 全库对比实测 6c476498）。
  // 值内部的空格要**抹掉而不是截断**：学生/OCR 常写 `x₁ = 1 + √10/2`，
  // 旧值正则遇空格即停，只抓到 `1` ⇒ 与参考的两支配不上 ⇒ 答对判错（2026-10-22 截图 #23）。
  const cleanValue = (v) => {
    let out = String(v ?? '').replace(/\$+/g, '').replace(/\s+/g, '').replace(/[。；;，,]+$/, '')
    if (/[^.]\.$/.test(out)) out = out.replace(/\.$/, '')
    return out
  }

  const subscript = []
  // 值取到「下一个下标声明 / 分隔符 / 中文叙述 / 行尾」为止：既能容纳 `1 + √10/2` 里的空格，
  // 又不会在 `x₁=2 x₂=-5/3` 这种无逗号写法里把 x₁ 的值吃成 `2x₂=-5/3`，
  // 也不会把 `x₄=-1 ∴原方程的解为…` 的叙述尾巴收进值里。
  const subscriptRe = new RegExp(
    `(?:${V})\\s*_?[1-9₁-₉]\\s*=\\s*(.+?)(?=\\s*(?:${V})\\s*_?[1-9₁-₉]\\s*=|[,，;；。\\n]|[\\u4e00-\\u9fff∴]|$)`, 'g')
  let m
  while ((m = subscriptRe.exec(str)) !== null) {
    const v = cleanValue(m[1])
    if (v) subscript.push(v)
  }
  // 去重（保序）：学生常把解在过程末尾和结论句各写一遍
  // （`…，x₁=2，x₂=1，∴原方程的根为x₁=2，x₂=1`）——不去重会提取出 4 个解，
  // 与参考答案的 2 个长度不等 ⇒ 解集合通道不触发 ⇒ 正确学生被判错（2026-10-21 实测）。
  if (subscript.length > 0) return [...new Set(subscript)]

  // 无下标形态（2026-10-22）：`x=2/3√3或x=-2/3√3`、`x=1，x=2`。
  // 参考答案补全成两根后，这类写法原先只抓得到行尾一个解 ⇒ 与参考的 2 个长度不等
  // ⇒ 解集通道不触发 ⇒ 答对的学生被判错（783308b3 实测：补答案前 true、补后 false）。
  // 只在**下标形态抓不到**时才走这里，且要求按 或/和/与 拆出的段里至少 2 段落成「变量=值」。
  {
    const alt = []
    const altRe = new RegExp(`(?:^|[\\s∴，,。;；])(?:${V})\\s*=\\s*([^\\s=＝，,;；\\n或]+)\\s*[。.，,；;）)】]*$`)
    for (const seg of str.split(/或|和|与/)) {
      const mm = seg.match(altRe)
      if (mm) alt.push(cleanValue(mm[1]))
    }
    if (alt.length >= 2) return [...new Set(alt)]
  }

  const tailLines = str.split(/\n/).map(l => l.trim()).filter(Boolean).slice(-3)
  const lineStart = []
  const lineStartRe = new RegExp(`(?:^|[\\s∴，,。;；])(?:${V})\\s*=\\s*(${SOLUTION_VALUE_RE})[。.，,；;）)】\\s]*$`, 'g')
  for (const line of tailLines) {
    lineStartRe.lastIndex = 0
    while ((m = lineStartRe.exec(line)) !== null) lineStart.push(cleanValue(m[1]))
  }
  return [...new Set(lineStart)]
}

/**
 * 从参考答案提取解集合：先按"或/和/与/及/、/逗号"拆段（"x=1或x=2" → 两段），
 * 每段内抓 x=/x₁=/x₂= 声明，且**必须顶到段尾**（"x = 1 + √2" 这种带尾巴的
 * 公式段不认，防止学生漏写尾巴也被放过去）。抓不到 → 空数组（通道不触发）。
 */
function extractReferenceSolutionSet(s, variable = null) {
  const str = toHalfWidth(s)
  if (!str) return []

  // ── ± 合并写法（2026-10-22 用户截图 #23）────────────────────────────────
  // 参考答案 `(2±√10)/2` 就是两个根，学生却写 `x₁=1+√10/2, x₂=1-√10/2`（同一个解集）。
  // 不展开 ⇒ 解集通道抓不到参考值（整串没有 "x="）⇒ 落到单值收窄 ⇒ 学生末尾那根
  // `1-√10/2` 与带 ± 的整串比不相等 ⇒ 明明答对却判错。
  // 只在整串**恰好一个 ±** 且两支都是纯数学式时展开，避免误伤 `√(2±3)` 这类内含式。
  {
    const idx = str.indexOf('±')
    if (idx >= 0 && str.indexOf('±', idx + 1) < 0) {
      const stripVar = (t) => t.replace(/^[a-zA-Z]\s*_?[1-9₁-₉]?\s*=\s*/, '').trim()
      const plus = stripVar(str.replace(/±/g, '+'))
      const minus = stripVar(str.replace(/±/g, '-'))
      if (plus.length <= 24 && minus.length <= 24 &&
          isPureMathFragment(plus) && isPureMathFragment(minus)) {
        return [plus, minus]
      }
    }
  }

  const V = variable || 'x|y'
  const vals = []
  // 值用 `.+?` 到段尾而不是「不含空格的 token」：参考答案也会写成 `x₁ = 1 + √10/2`，
  // 遇空格截断会把值抓成 `1`，与学生的 `1+√10/2` 对不上（同学生侧 2026-10-22 修复）。
  const re = new RegExp(`(?:${V})\\s*(?:_?[1-9₁-₉])?\\s*=\\s*(.+?)[。.，,；;）)】\\s]*$`, 'g')
  for (const seg of str.split(/或|和|与|及|、|，|,|\|/)) {
    re.lastIndex = 0
    let m
    while ((m = re.exec(seg)) !== null) {
      const v = String(m[1]).replace(/\$+/g, '').replace(/\s+/g, '')
      if (v) vals.push(v)
    }
  }
  // 去重（保序）：参考答案常同时给出「x=1 或 x=1」这类重复写法，不去重会让解集长度
  // 与学生侧对不上，通道失效（同 extractStudentSolutionSet 的 2026-10-21 修复）。
  return [...new Set(vals)]
}

/**
 * 参考答案是否是「解集形态」：整串就是 `x=1 或 x=2` / `x₁=1，x₂=-1/2`。
 *
 * 判据要点：必须以「变量=」开头，且分隔符后**紧跟**另一个「变量=」——中间不夹
 * 「对称轴/顶点坐标」这类文字。反例（必须不命中）：
 *   `y=(x-2)²-4，对称轴：x=2，顶点坐标：(2,-4)` —— 这是配方题的完整作答，
 *   却被 extractReferenceSolutionSet 抓出一个 `x=2`（对称轴），若按多解题处理会误判。
 * 只服务一处：解集形态的参考禁止走「取最后一个 = 右侧」的单答案收窄（见 judgeAnswer）。
 */
function isSolutionSetReference(s) {
  const t = toHalfWidth(String(s ?? '')).replace(/\$/g, '').trim()
  // ± 合并写法同样是「完整给出两个根」：`(2±√10)/2`、`x=2±√2`。
  // 学生给了两个根却与这两支配不上 ⇒ 确实是错解，可以给终局判错（见 matchSolutionSets）。
  if (t.split('±').length === 2 && isPureMathFragment(t)) return true
  return /^(?:x|y)\s*_?[1-9₁-₉]?\s*=\s*[^，,;；或]+\s*(?:，|,|;|；|或)\s*(?:x|y)\s*_?[1-9₁-₉]?\s*=/.test(t)
}

/**
 * 方程「解集合」**无序**配对。返回 true / false / null（null = 不作判断）。
 *
 * 两个根没有顺序语义：`x₁=2+√2, x₂=2-√2` 与 `x₁=2-√2, x₂=2+√2` 是同一个解集。
 * 判等层原先只有「按序逐段」通道，顺序相反的正确答案会被下面的多空符号早退闸
 * （2-√2 对 2+√2：去符号后结构相同、负号个数不同 ⇒ 认定符号写反）直接kill。
 *
 * @param {object} opts
 *   decideFalse  配对失败时是否下「错」的结论。只有在参考答案本身是解集形态
 *                （isSolutionSetReference）时才允许 —— 那说明两侧都完整给出了根，
 *                数量相等却配不上，确实是错解。false 时一律返回 null 交给原路径。
 */
function matchSolutionSets(studentAnswer, referenceAnswer, questionType, { decideFalse = false } = {}) {
  // 只在参考只含**一个变量**的根时限定变量：换元题的学生答案里同时有 y₁/y₂（辅助元）
  // 和 x₁..x₄（真正的根），不限定就把 y 的值混进 x 的解集 ⇒ 集合长度对不上 ⇒ 通道失效
  // （8ee17d64 实测：(x²+3x)²-2(x²+3x)-8=0，学生四个根全对却被判错）。
  const refVars = new Set(
    [...String(referenceAnswer ?? '').matchAll(/[a-zA-Z]\s*_?[1-9₁-₉]/g)].map(m => m[0][0]))
  const variable = refVars.size === 1 ? [...refVars][0] : null
  const studentSolutions = extractStudentSolutionSet(studentAnswer, variable)
  const referenceSolutions = extractReferenceSolutionSet(referenceAnswer, variable)
  if (!studentSolutions.length || studentSolutions.length !== referenceSolutions.length) return null

  const paired = new Array(referenceSolutions.length).fill(false)
  for (const sv of studentSolutions) {
    let hit = -1
    for (let i = 0; i < referenceSolutions.length; i++) {
      if (paired[i]) continue
      // sv/rv 都是 "=" 右侧的裸值（不含 x= 形态）⇒ 不会再次触发本通道，递归深度有界
      if (judgeAnswer(sv, referenceSolutions[i], questionType).isCorrect === true) {
        hit = i
        break
      }
    }
    if (hit < 0) return decideFalse && isSolutionSetReference(referenceAnswer) ? false : null
    paired[hit] = true
  }
  return true
}

/**
 * 解答题「可自动判错」的窄闸（2026-12-15，负责人截图：期末复习 Day04 第 6 题
 * 用配方法解 2x²-8x-1=0，学生两根 (4±√22)/2、参考两根 2±3√2/2，
 * 识别置信度 100%，系统却挂「AI未判定」让她人工点）。
 *
 * slim 管线对主观题原本只放行判对：judgeAnswer 的 false 多半只是「没能证明
 * 等价」（证明/叙述/过程型参考），拿它自动判错会造假红叉。但下面这种形态
 * 的 false 是**算出来的不等**，不是判不出：
 *   · 参考本身是完整解集形态（x₁=…，x₂=… / ± 合并写法，isSolutionSetReference）；
 *   · 学生答案是**干净的最终解集**（整串就是 x₁=…，x₂=…，或过程末行如此；
 *     过程里试写的中间根不算数，避免拿试错行当最终答案）且根数与参考相等；
 *   · 两侧每个根都能求成有限数值（纯数值闭式，含参数/求不出值一律不算）；
 *   · 两组数值排序后确实对不上。
 * 四条全满足才返回 true。少写一根、多写一根、含参数、参考是过程/证明，
 * 全部返回 false，继续转人工 —— 不放宽原有不对称，只补这一格。
 */
export function isDecisiveSolutionSetMismatch(studentAnswer, referenceAnswer) {
  if (!isSolutionSetReference(referenceAnswer)) return false
  const refVars = new Set(
    [...String(referenceAnswer ?? '').matchAll(/[a-zA-Z]\s*_?[1-9₁-₉]/g)].map(m => m[0][0]))
  const variable = refVars.size === 1 ? [...refVars][0] : null

  // 干净最终解集：按分隔符切段后，每段都必须是「变量[下标]=值」声明
  // （允许 $ 包裹、∴ 前缀、尾句点）。整串不干净时只看最后一行——
  // 过程 + 末行结论是常见写法，末行干净且声明齐全才认。
  const declRe = /^\s*\$?\s*∴?\s*[a-zA-Z]\s*_?[1-9₁-₉]?\s*=\s*\S.*\$?\s*[。.]?\s*$/
  const isCleanSolutionText = (text) => {
    const segs = String(text ?? '').split(/[,，;；\n]/).map(t => t.trim()).filter(Boolean)
    return segs.length > 0 && segs.every(seg => declRe.test(seg))
  }
  const rawStudent = String(studentAnswer ?? '').trim()
  const lastLine = rawStudent.split(/\n/).map(t => t.trim()).filter(Boolean).pop() || ''
  // 末行自带完整解集时以末行为准：过程里试写的 x₁/x₂ 即使也长得像声明，
  // 也不能盖过学生最后写下的结论行。
  const lastLineDecls = (lastLine.match(/[a-zA-Z]\s*_?[1-9₁-₉]?\s*=/g) || []).length
  const candidate = (isCleanSolutionText(lastLine) && (lastLineDecls >= 2 || lastLine.includes('±')))
    ? lastLine
    : isCleanSolutionText(rawStudent) ? rawStudent
    : (isCleanSolutionText(lastLine) ? lastLine : null)
  if (!candidate) return false

  // 学生用 ± 合并写法（x=(4±√22)/2）时展开成两根，与参考侧同口径
  let studentSolutions
  if (candidate.split('±').length === 2) {
    const stripVar = (t) => t.replace(/^\s*\$?\s*∴?\s*[a-zA-Z]\s*_?[1-9₁-₉]?\s*=\s*/, '')
      .replace(/\$\s*[。.]?\s*$/, '').trim()
    studentSolutions = [stripVar(candidate.replace(/±/g, '+')),
      stripVar(candidate.replace(/±/g, '-'))]
  } else {
    studentSolutions = extractStudentSolutionSet(candidate, variable)
  }
  const referenceSolutions = extractReferenceSolutionSet(referenceAnswer, variable)
  if (studentSolutions.length < 2 ||
      studentSolutions.length !== referenceSolutions.length) return false
  const studentVals = studentSolutions.map(evalMathValue)
  const referenceVals = referenceSolutions.map(evalMathValue)
  if (studentVals.some(v => v == null) || referenceVals.some(v => v == null)) return false
  const byValue = (a, b) => a - b
  studentVals.sort(byValue)
  referenceVals.sort(byValue)
  return studentVals.some((v, i) =>
    Math.abs(v - referenceVals[i]) > 1e-9 * Math.max(1, Math.abs(v), Math.abs(referenceVals[i])))
}

export function normalizeQuestionType(rawType, options = []) {
  const type = String(rawType || '').trim().toLowerCase()
  if (['choice', 'select', 'multiple_choice', 'single_choice', '\u9009\u62e9', '\u9009\u62e9\u9898', '\u5355\u9009', '\u5355\u9009\u9898', '\u591a\u9009', '\u591a\u9009\u9898'].includes(type)) return 'choice'
  if (['judge', '\u5224\u65ad', '\u5224\u65ad\u9898', 'true_false', 'true/false'].includes(type)) return 'judge'
  if (['fill', 'blank', '\u586b\u7a7a', '\u586b\u7a7a\u9898'].includes(type)) return 'fill'
  if (['answer', 'solution', '\u89e3\u7b54', '\u89e3\u7b54\u9898', '\u8ba1\u7b97', '\u8ba1\u7b97\u9898'].includes(type)) return 'answer'
  if (Array.isArray(options) && options.length >= 2) return 'choice'
  return type || 'answer'
}

export function normalizeChoiceAnswer(value) {
  let answer = String(value ?? '').trim()
    .replace(/[\uFF01-\uFF5E]/g, ch => String.fromCharCode(ch.charCodeAt(0) - 0xFEE0))
    .toUpperCase()
    .replace(/^[\s\uFF08(\[\u3010\u300C\u300E]+|[\s\uFF09)\]\u3011\u300D\u300F]+$/g, '')
    .replace(/[.\uFF0E\u3001,\uFF0C;\uFF1B:\uFF1A\s]+/g, '')

  const prefixes = ['ANSWER', 'SELECT', 'OPTION', '\u7B54\u6848', '\u9009\u62E9', '\u9009', '\u4E3A', '\u662F']
  let changed = true
  while (changed) {
    changed = false
    for (const prefix of prefixes) {
      if (answer.startsWith(prefix)) {
        answer = answer.slice(prefix.length).replace(/^[?:]/, '')
        changed = true
        break
      }
    }
  }
  if (!/^[A-H]+$/.test(answer)) return ''
  return [...new Set(answer)].sort().join('')
}

/**
 * 选择题选项字母的宽松提取。
 *
 * 参考答案里的选项字母被各种噪声包着，两个来源都脏：
 *  · 答案库（AI 解析答案页）："A（21/2）**" / "(D) 2√5/5" / "**B**" / "B选项"
 *  · AI 现场生成答案（答案库没命中时）："选项 C" / "为选项D" / "sin∠CAB = 3/5，选(B)"
 * normalizeChoiceAnswer 对这些一律返回空串，于是退化成整串字面比较——
 * 学生写 "D"、参考答案存成 "为选项D"，选对了却判错。
 *
 * 五级降级：严格归一 → 去 markdown 后严格归一 → 取开头的选项字母 →
 * 找"选/答案为"这类选项标记词后面的字母 → 全串只有一个被括号括起来的字母。
 * 每级都要求字母不与其它字母数字相连，"AC = 8" 这类填空答案不会被误读成选项。
 */
export function extractChoiceLetters(value) {
  const strict = normalizeChoiceAnswer(value)
  if (strict) return strict

  const cleaned = String(value ?? '')
    .replace(/[！-～]/g, ch => String.fromCharCode(ch.charCodeAt(0) - 0xFEE0))
    .replace(/[*_`~]/g, '')
    .trim()
  const relaxed = normalizeChoiceAnswer(cleaned)
  if (relaxed) return relaxed

  const upper = cleaned.toUpperCase()

  // "……，选(B)" / "答案为 D" / "应选 C 项"：标记词后面紧跟的字母
  const marked = upper.match(
    /(?:正确答案|答案|应选|故选|选项|选)\s*(?:为|是)?\s*[:：]?\s*[(\[【]?\s*([A-H])\s*[)\]】]?(?![A-Z0-9])/)
  if (marked) return marked[1]

  // 选择题 AI 解析答案的综述形态："B正确；C错误；D错误" / "B 正确，D 正确，C 错误"。
  // 必须在 headMatch 之前：综述串以某个答案字母开头时（如 "B正确，D正确"），
  // headMatch 会"巧合命中"首字母就 return，漏掉 D 等其他正确答案字母。
  // "字母 + 错误"不算答案；字母要求不与其它字母/数字相连，避免误伤"运算正确"/"C1正确"。
  const correctLetters = [
    ...upper.matchAll(/(?<![A-Z0-9])([A-H])\s*(?:正确|是对的?|√|✓)(?![A-Z0-9])/gi)
  ].map(m => m[1])
  if (correctLetters.length > 0) {
    return [...new Set(correctLetters)].sort().join('')
  }

  const head = upper.replace(/^(?:ANSWER|正确答案|答案|答|选择|选项|选|为|是)\s*[:：]?\s*/, '')
  const headMatch = head.match(/^[(\[【]?\s*([A-H])\s*[)\]】]?/)
  if (headMatch && !/^[A-Z0-9]/.test(head.slice(headMatch[0].length))) return headMatch[1]

  // 全串只有一个被括号括起来的字母："(A) 12米"
  const bracketed = [...upper.matchAll(/[(\[【]\s*([A-H])\s*[)\]】]/g)].map(m => m[1])
  const uniq = [...new Set(bracketed)]
  if (uniq.length === 1) return uniq[0]

  return ''
}

/**
 * 选项内容 → 选项字母（2026-12-15 六年级周末卷 15 第 5 题截图）。
 *
 * AI 现场解答选择题时常只给出选项**内容**（如两个正方形周长和算出 `m+n`），
 * 不给字母。原样存成参考答案后，复核页显示「参考答案 m+n」而不是「A」，
 * 且判题时学生选 A 与 `m+n` 字面不等 ⇒ 选对判错。
 *
 * 本函数把内容与选项表逐项归一比对：剥选项前缀（"A. "）、LaTeX 定界符
 * （选项常存成 `$m+n$`）、空格与尾标点（normalizeAnswer 同口径）。
 * 只在**唯一命中**一个选项时返回字母；命中多个（选项内容重复）或
 * 一个都不命中返回 ''，宁可保留原样交人工，也不猜。
 */
export function matchChoiceOptionLetter(text, options) {
  let opts = options
  if (typeof opts === 'string') { try { opts = JSON.parse(opts) } catch { return '' } }
  if (!Array.isArray(opts) || opts.length < 2) return ''
  const normalizeOptionText = (v) => normalizeAnswer(
    String(v ?? '').trim()
      .replace(/^(?:正确答案|答案|应选|故选|选)\s*(?:为|是)?\s*[:：]?\s*/, '')
      .replace(/^[A-Ha-h][.、:：)）]\s*/, '')
      // LaTeX 根号 / 上标与 Unicode 写法互认：\sqrt{2} ≡ √2，x² ≡ x^2
      .replace(/\\sqrt\{([^}]+)\}/g, '√$1')
      .replace(/²/g, '^2').replace(/³/g, '^3')
  ).replace(/\s+/g, '')
  const target = normalizeOptionText(text)
  if (!target) return ''
  const hits = []
  opts.forEach((opt, idx) => {
    if (normalizeOptionText(opt) === target) hits.push(String.fromCharCode(65 + idx))
  })
  return hits.length === 1 ? hits[0] : ''
}

/**
 * 选择题参考答案形态分类（2026-12-24 截图事故：双空选择题
 * "Mary went __ after she finished __ her work."，选项 C=swimming, doing、
 * D=swimming, to do，模型只回第一个空的词 "swimming"，共识投票 2/3 压过
 * 字母 C，原样入库后学生选 C 被判错）。
 *
 * kind：
 *  · letter    自带单个选项字母（"选项 C"、"A（m+n）"）
 *  · multi     多选字母串（"AB"），合法形态不收窄
 *  · mapped    非字母但与某选项**全文**唯一对应（"m+n"→A、
 *              "swimming, doing"→C），可映射成字母
 *  · word_bank 纯英文单词且选项全是纯单词（英语选词填空词框），
 *              合法形态保持存单词，不强转字母
 *  · partial   只是某选项的**一部分**（"swimming" 是 C、D 两项的前半），
 *              不唯一、不可映射 —— 形态错误，绝不入库、绝不据此判错
 *  · invalid   与选项表对不上（"m+3n"、自造词），形态错误同上
 */
export function classifyChoiceReference(answer, options) {
  const raw = String(answer ?? '').trim()
  if (!raw) return { kind: 'invalid', letter: '' }
  const letters = extractChoiceLetters(raw)
  if (letters.length === 1) return { kind: 'letter', letter: letters }
  if (letters.length > 1) return { kind: 'multi', letter: letters }
  let opts = options
  if (typeof opts === 'string') { try { opts = JSON.parse(opts) } catch { opts = null } }
  const mapped = matchChoiceOptionLetter(raw, opts)
  if (mapped) {
    const stripPrefix = (v) => String(v ?? '').trim().replace(/^[A-Ha-h][.、:：)）]\s*/, '')
    const pureWord = (v) => /^[A-Za-z][A-Za-z'-]*$/.test(stripPrefix(v))
    if (pureWord(raw) && Array.isArray(opts) && opts.every(pureWord)) {
      return { kind: 'word_bank', letter: mapped }
    }
    return { kind: 'mapped', letter: mapped }
  }
  // 部分匹配：答案恰是某选项按分隔符切开的一段（双空题只答了第一空），
  // 或选项以「答案+分隔符」开头。只认分段相等，不做任意子串猜测。
  if (Array.isArray(opts) && opts.length >= 2) {
    const normSeg = (v) => String(v ?? '').trim().toLowerCase().replace(/\s+/g, ' ')
      .replace(/^[A-Ha-h][.、:：)）]\s*/, '').replace(/[。.]$/, '')
    const target = normSeg(raw)
    if (target) {
      for (const opt of opts) {
        const segments = String(opt ?? '').split(/[,，、;；/]/).map(normSeg).filter(Boolean)
        if (segments.length >= 2 && segments.includes(target)) {
          return { kind: 'partial', letter: '' }
        }
      }
    }
  }
  return { kind: 'invalid', letter: '' }
}

/**
 * 选择题参考答案 → 规范字母（生成层与存量清扫共用同一判据）。
 * 先认答案里自带的字母（"选项 C"、"A（m+n）"），没有字母再拿选项内容
 * 对选项表全文唯一命中才映射（"m+n" → A、"swimming, doing" → C）。
 * 纯英文单词形态（英语选词填空词框答案）不强转，保持存单词；
 * 多选（字母 >1 个）不收窄。部分匹配/对不上返回 ''——调用方必须拒收
 * （转重算/待人工），绝不原样入库（2026-12-24 事故前是原样保留）。
 */
export function normalizeChoiceReferenceAnswer(answer, options) {
  const { kind, letter } = classifyChoiceReference(answer, options)
  return (kind === 'letter' || kind === 'mapped') ? letter : ''
}

function normalizeAnswer(str) {
  if (str === null || str === undefined) return ''
  let s = String(str)

  // LaTeX 定界符与 $ 剥离（2026-10-15）：学生/参考两侧常带 $...$、\(...\)、\[...\] 包裹，
  // 不剥则同值答案因定界符判错（全库漂移清查实测 10+ 条：a7f0d817/4261eea7/086c3fd6 等）。
  // 两侧同剥，纯形态归一，无数值语义变化。
  s = s.replace(/\$|\\\(|\\\)|\\\[|\\\]/g, '')

  // Full-width to half-width (includes letters, digits, punctuation)
  s = s.replace(/[！-～]/g, ch => String.fromCharCode(ch.charCodeAt(0) - 0xFEE0))

  // 数学减号类的 Unicode 变体（U+2212 −、– — ― ‐ ‑）统一为 ASCII '-'。
  // OCR 与手写识别输出的是排版减号而非键盘减号；不归一的话两侧保留不同字符，
  // isMathEquivalent 又会因非法运算符直接抛错（实测 5 例因此判错）。
  s = s.replace(/[−–—―‐‑]/g, '-')

  // Chinese comma（、→ ,）
  s = s.replace(/、/g, ',')

  // Full-width space to regular space
  s = s.replace(/　/g, ' ')

  // Trim
  s = s.trim()

  // Case normalization (letters only)
  s = s.toUpperCase()

  // LaTeX fraction MUST run AFTER toUpperCase (because toUpperCase changes \frac to \FRAC)
  // Convert LaTeX fraction back to standard form: \FRAC{n}{d} → n/d (after toUpperCase)
  // IMPORTANT: must add spaces around the fraction so mixed number rule can match "36 5/14"
  // ⚠️ 2026-09-22 修正：本行必须排在「尾标点剥离」之前。整串就是 `\frac{3}{2}` 时，
  //    尾标点剥离会先吃掉收尾的 `}`（`}` 在剥离字符集里），把串变成 `\frac{3}{2`，
  //    下面的 `{...}{...}` 再也匹配不上 → 分数不转换 → parseValueWithUnit 把
  //    `\FRAC{3}{2` 读成 32，与 1.5 永远对不上（实测：学生答 \frac{3}{2}、参考 1又1/2 判错）。
  // ⚠️ 已知边界（2026-09-16）：`[^}]+` 不匹配嵌套参数（`\FRAC{\SQRT{15}}{4}` 原样保留）。
  //    这是**故意不修**的：它只影响字面相等快路径，判对由 isMathEquivalent 兜住
  //    （该分支已用 expandLatexCommands 支持嵌套，同批 5 条误判因此全部判对）。
  //    要动这里请先确认不破坏混合数规则（`2\FRAC{1}{3}` → `2 1/3` → `2+1/3`）。
  s = s.replace(/\\FRAC\{([^}]+)\}\{([^}]+)\}/gi, ' $1/$2 ')
  // LaTeX \pm 与 ± 同一形态（2026-12-15）：不归一则 $\pm 10$ 与 ±10 判不上
  s = s.replace(/\\PM/g, '±')

  // Remove parentheses around units: "4.8(时)" → "4.8时"
  // (must run BEFORE trailing punctuation strip, otherwise the closing paren is
  //  stripped first and the unit inside is lost, e.g. "4.8(时)" → "4.8(H")
  // ⛔ 2026-12-15 答案准确性排查：只剥「单位」形态的括号。旧实现剥所有括号，
  // 2(x+3) 被剥成 2x+3、(a-b)^2 被剥成 a-b^2，与错误答案字面相等判对。
  // 括号内含数字/运算符/变量的保留原样，交给 isMathEquivalent 按数学语义比。
  s = s.replace(/[（(]([^）)]+)[）)]/g, (m, inner) => {
    const t = inner.trim()
    const isUnit = /^[A-Za-z°%]{1,4}$/.test(t) ||
      /^(时|小時|小时|分|分钟|秒|米|厘米|毫米|千米|公里|克|千克|公斤|升|毫升|元|角|度|个|人|本|张|件|天|年|月|日)$/.test(t)
    return isUnit ? inner : m
  })

  // Strip trailing common punctuation。
  // 但不得把纯符号答案吃空：'>' '<' '=' 是"用 > < = 填空"的合法答案，被剥成空串后
  // 与参考答案永远比不上（实测学生与标准逐字相同仍判错 7 例）。
  // 仅当被剥掉的内容含比较/等号符号时才保留原串，避免 ',' '。' 这类纯标点被当成答案。
  const tailStripped = s.replace(/[.,;:!?，。；：！？、）)\]}>"'《》「」『』]+$/g, '')
  s = (tailStripped === '' && /[><=≥≤≠≈]/.test(s)) ? s : tailStripped

  // LaTeX fraction 转换已上移至「尾标点剥离」之前（见上方注释），此处只留混合数说明：
  // `2\FRAC{1}{3}` → `2 1/3` → `2+1/3`

  // Unit synonym replacement (Chinese → symbolic); longer patterns first
  const unitPairs = [
    ['小时', 'H'], ['小時', 'H'],
    ['分钟', 'MIN'], ['分鐘', 'MIN'],
    ['秒钟', 'S'], ['秒鐘', 'S'],
    ['厘米', 'CM'], ['毫米', 'MM'],
    ['千米', 'KM'], ['公里', 'KM'],
    ['千克', 'KG'], ['公斤', 'KG'],
    ['毫升', 'ML'],
    ['度', '°'],
    ['时', 'H'], ['時', 'H'],
    ['米', 'M'],
    ['分', 'MIN'], ['秒', 'S'],
    ['克', 'G'], ['升', 'L'],
  ]
  for (const [cn, sym] of unitPairs) {
    s = s.replace(new RegExp(cn, 'g'), sym)
  }

  // 上/下标数字分数（OCR 对手写分数的实际输出形态）：¹⁴/₁₅ → 14/15、1¹¹/₁₂ → 1 11/12、
  // 5¹/₅₀ → 5 1/50。此前只认 ½¼¾ 这类单字符分数，导致学生用上下标写对了也判错。
  // 只在出现上标或下标数字时改写，纯 ASCII 分数交给下面既有规则；
  // 且要求必须带分数线，避免误伤 "2³"、"x²" 这类指数（把 2³ 变成 23 会造成假判对）。
  const SUP_DIGITS = '⁰¹²³⁴⁵⁶⁷⁸⁹'
  const SUB_DIGITS = '₀₁₂₃₄₅₆₇₈₉'
  s = s.replace(
    /(\d*)\s*([⁰¹²³⁴⁵⁶⁷⁸⁹]+|\d+)\s*[/⁄]\s*([₀₁₂₃₄₅₆₇₈₉]+|\d+)/g,
    (matched, whole, num, den) => {
      const hasSpecial = [...num].some(c => SUP_DIGITS.includes(c)) || [...den].some(c => SUB_DIGITS.includes(c))
      if (!hasSpecial) return matched
      const n = [...num].map(c => (SUP_DIGITS.includes(c) ? SUP_DIGITS.indexOf(c) : c)).join('')
      const d = [...den].map(c => (SUB_DIGITS.includes(c) ? SUB_DIGITS.indexOf(c) : c)).join('')
      return whole ? ` ${whole} ${n}/${d} ` : ` ${n}/${d} `
    }
  )

  // Unicode fraction symbols → /n form (must run BEFORE mixed-fraction rules)
  // ½→1/2, ⅓→1/3, ⅔→2/3, ¼→1/4, ¾→3/4, ⅕→1/5, ⅖→2/5, ⅗→3/5, ⅘→4/5,
  // ⅙→1/6, ⅚→5/6, ⅐→1/7, ⅛→1/8, ⅜→3/8, ⅝→5/8, ⅞→7/8, ⅑→1/9, ⅒→1/10
  // Insert space before Unicode fraction when preceded by digit (so "218¾" → "218 ¾")
  s = s.replace(/(\d)([½⅓⅔¼¾⅕⅖⅗⅘⅙⅚⅐⅛⅜⅝⅞⅑⅒])/g, '$1 $2')
  const unicodeFracs = {
    '½': '1/2', '⅓': '1/3', '⅔': '2/3', '¼': '1/4', '¾': '3/4',
    '⅕': '1/5', '⅖': '2/5', '⅗': '3/5', '⅘': '4/5',
    '⅙': '1/6', '⅚': '5/6', '⅐': '1/7',
    '⅛': '1/8', '⅜': '3/8', '⅝': '5/8', '⅞': '7/8',
    '⅑': '1/9', '⅒': '1/10',
  }
  for (const [sym, frac] of Object.entries(unicodeFracs)) {
    s = s.replace(new RegExp(sym, 'g'), frac)
  }

  // LaTeX 运算符: \div → /, \times → *, \cdot → *
  s = s.replace(/\\div/gi, '/')
  s = s.replace(/\\times/gi, '*')
  s = s.replace(/\\cdot/gi, '*')
  // Unicode 乘除符号统一：×/✕/✖ → *（乘），÷ → /
  // OCR/模型常把乘号输出成 ×/✕/✖，统一为 * 便于与 LaTeX \times 一致比较。
  s = s.replace(/[×✕✖]/g, '*')
  s = s.replace(/÷/g, '/')
  // LaTeX display markers $ $ \( \) → 移除
  s = s.replace(/\$|\\[()]/g, '')

  // Mixed number with space: "146 3/4" → "146+3/4" (before whitespace removal)
  s = s.replace(/(\d+)\s+(\d+\/\d+)/g, '$1+$2')

  // Convert Chinese mixed fraction to standard form: "12又1/3" → "12+1/3"
  s = s.replace(/(\d+)又([+-]?\d+\/\d+)/g, '$1+$2')

  // Remove all whitespace
  s = s.replace(/\s+/g, '')

  return s
}

/**
 * 单位换算基准表：把常见单位统一换算到基准值。
 * 时间→秒，长度→米，重量→克，容量→毫升，角度→度。
 * 用于 "120秒" vs "2分钟"、"3千米" vs "3000米" 这类跨单位等值判定。
 */
const UNIT_BASE = {
  H: 3600, MIN: 60, S: 1,
  KM: 1000, M: 1, CM: 0.01, MM: 0.001,
  KG: 1000, G: 1,
  L: 1000, ML: 1,
  '°': 1,
}

/**
 * 把"数值+单位"解析为换算到基准后的纯数值；解析失败返回 null。
 *
 * ⚠️ 单位正则允许**中文叙述前缀**（2026-10-10，用户截图题 #10 零件厚度 2mm）。
 * 原正则 `^([0-9.]+)\s*([A-Z°]+)$` 要求以数字开头，于是：
 *   参考 "2 mm"        → 命中 → 2 × 0.001 = 0.002（毫米基准）
 *   学生"零件的厚度为2mm" → 不命中 → 剥非数字字符 → 2（**裸值，无单位**）
 * 同一个 2mm 被换算到两个不同基准 ⇒ isNumericEquivalent 恒 false ⇒ 正确解答判错。
 *
 * 放宽后要求「以 数值+已知单位结尾」，前缀只能是**不含数字与运算符**的叙述文字，
 * 这样 "零件的厚°为2MM" 也能命中单位分支。
 * 仍然只在 `UNIT_BASE` 里有该单位时才换算，所以 "∛2DM"、"√15X" 这类
 * 把字母当变量/根号的写法不会被误当单位（全库仅 3 条命中，已逐条核过）。
 */
function parseValueWithUnit(s) {
  const m = String(s).match(/^[^0-9+\-*/().]*?([0-9]+(?:\.[0-9]+)?)\s*([A-Z°]+)$/)
  if (m && UNIT_BASE[m[2]]) {
    return parseFloat(m[1]) * UNIT_BASE[m[2]]
  }
  // 百分号是数值语义不是装饰：50% = 0.5。旧实现剥掉 % 把 50% 读成 50，
  // 与参考 50 判对、与 1/2 判错（2026-12-15 排查）。先换算再剥字符。
  const pct = String(s).replace(/(\d+(?:\.\d+)?)\s*%/g, '($1/100)')
  // 纯表达式（可能含 +-*/() 与分数），剥离非数字/运算符字符
  let expr = pct.replace(/[^0-9+\-*/().]/g, '')
  if (!expr) return null
  expr = expr.replace(/^[+\-*/]+|[+\-*/]+$/g, '')
  if (!expr) return null
  try {
    const v = eval(expr)
    return isFinite(v) ? v : null
  } catch {
    return null
  }
}

/**
 * 判断一个答案（收窄到最终答案后）是不是**符号表达式**（含变量字母）。
 *
 * 背景：`parseValueWithUnit` 会把非数字/运算符字符全部剥掉再 eval，字母与正负号一起被吃：
 *   `-a-2b` → `2`、`a-2b` → `2`（前导负号被"前导运算符残渣"规则一并剥掉）、`2a+3b` → `23`。
 * 于是含变量的参考答案在数值通道里退化成一个数字，任何"数字碰巧相同"的作答都会判对
 * （2026-10-23 用户截图 #33：化简 √a²+√(a+b)²-|b-a|，参考 -a-2b，学生写成 a-2b ⇒ 判对）。
 * 符号等价必须由 isMathEquivalent（代入测试值逐点比）判定，数值通道对它没有判据力。
 *
 * 判据刻意收窄，避免误伤"带单位/带中文叙述"的数值答案：
 *   · 连续字母不算（cm/kg/min/ml、AB=∠ 两端字母、sin/cos 这类函数名）；
 *   · 字母的左右邻居必须是数学符号（数字、运算符、括号、等号、空格、边界…），
 *     「a的值为 3」里贴汉字的不算（那是叙述，不是表达式）；
 *   · 数字后紧跟的单字母单位（5 m / 4.8h / 5kg 已由连续字母覆盖）不算变量。
 */
const UNIT_SINGLE_LETTERS = new Set(['m', 's', 'g', 'h', 't', 'l'])
function isSymbolicAnswer(value) {
  const text = narrowToFinalAnswer(String(value ?? '')) || String(value ?? '')
  const chars = [...text]
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i]
    if (!/[A-Za-z]/.test(ch)) continue
    const prev = chars[i - 1] ?? ''
    const next = chars[i + 1] ?? ''
    if (/[A-Za-z]/.test(prev) || /[A-Za-z]/.test(next)) continue
    const mathNeighbor = (c) => c === '' || /[0-9+\-−–—*\/^()（）\[\]【】{}｛｝|=<>≤≥√·.．,，。:：;；\s%°⁰¹²³⁴⁵⁶⁷⁸⁹₀₁₂₃₄₅₆₇₈₉π]/.test(c)
    if (!mathNeighbor(prev) || !mathNeighbor(next)) continue
    const prevOfPrev = chars[i - 2] ?? ''
    const unitAfterNumber = UNIT_SINGLE_LETTERS.has(ch.toLowerCase()) &&
      (/[0-9]/.test(prev) || (/\s/.test(prev) && /[0-9]/.test(prevOfPrev)))
    if (unitAfterNumber) continue
    return true
  }
  return false
}

/**
 * 「纯数值型」：除数字、运算符、括号、百分号、根号外没有任何字符（LaTeX 命令、汉字、
 * 变量字母都不算）。用于区分「学生确实只写了个数」与「学生用了别的写法」。
 */
function isPurelyNumericAnswer(value) {
  const text = narrowToFinalAnswer(String(value ?? '')) || String(value ?? '')
  const rest = text.replace(/[0-9\s+\-−–—×÷*\/^().,，。:：;；=<>≤≥%√∛°\[\]{}（）²³⁴⁵⁶⁷⁸⁹⁰¹]/g, '')
  return rest === ''
}

/**
 * 数值通道（parseValueWithUnit 的"剥字母再 eval" + extractAndCompare 的数字集合）是否适用。
 *
 * 这两条通道都只认数字，字母、正负号、算子全部丢弃：
 *   `-a-2b` → 2、`a-2b` → 2（前导负号被"前导运算符残渣"规则一并剥掉）、`2a+3b` → 23。
 * 于是含变量的参考答案会退化成一袋数字，任何"数字碰巧相同"的作答都判对
 * （2026-10-23 用户截图 #33 就是这条通道：参考 -a-2b，学生写成 a-2b 判对）。
 *
 * 只在**形态不对称**时禁用：
 *   · 一侧是符号表达式、另一侧是「纯数值」（学生只写了个数）⇒ 数值通道没有判据力，
 *     一律不放行（`2` / `x=8` / `0` 与 `-a-2b`、`5≤x≤8`、`-5≤x≤0` 不能再判对）；
 *   · 两侧都是符号表达式时**保留**原行为 —— 大量正确答案依赖它容忍 ²/^2、LaTeX、
 *     Unicode 上标等写法差异（全库审计：整片拦掉会翻转 123 条，其中多数是真对的答案）；
 *   · 非纯数值的另一侧（LaTeX 命令、带单位的汉字叙述、`\ge 2` 这类）也不拦，
 *     避免把"学生漏写变量名但值写对"的填空题误判成错。
 */
function blocksNumericFallback(a, b) {
  const symA = isSymbolicAnswer(a)
  const symB = isSymbolicAnswer(b)
  if (symA === symB) return false
  const plain = symA ? b : a
  return isPurelyNumericAnswer(plain)
}

/**
 * Pure numeric equivalence check that strips units/letters and compares values.
 * Handles "37/3km" vs "12+1/3KM", "1/2" vs "0.5", "4.8H" vs "4.8小时",
 * and cross-unit equivalents like "120秒" vs "2分钟" / "3千米" vs "3000米".
 * Uses a sanitizing regex (no eval of arbitrary code, no variables).
 */
function isNumericEquivalent(a, b) {
  // 符号表达式 vs 纯数值：数值永远不可能相等（判据见 blocksNumericFallback）
  if (blocksNumericFallback(a, b)) return false
  // ⛔ 2026-12-15 答案准确性排查：数值通道剥字符会吃掉关系符号与变量，
  // x>2 与 x<2、x≠2 与 x=2、2x 与 x2、|-3| 与 -3 都曾判对。
  // 关系符号两侧必须一致；绝对值符号一侧有一侧无不放行；
  // 两侧都含变量时数值通道无判据力，交给 isMathEquivalent。
  const rel = (t) => (String(t).match(/[<>=≤≥≠]/g) || []).sort().join('')
  if (rel(a) !== rel(b)) return false
  if (String(a).includes('|') !== String(b).includes('|')) return false
  if (isSymbolicAnswer(a) && isSymbolicAnswer(b)) return false
  const numA = parseValueWithUnit(a)
  const numB = parseValueWithUnit(b)
  if (numA == null || numB == null) return false
  return Math.abs(numA - numB) < 1e-9
}

/** Normalize judge (true/false) answer to a canonical form: 'T' or 'F' */
function normalizeJudgeAnswer(str) {
  if (!str) return ''
  const s = String(str).trim()
  // Correct/True indicators
  if (/^[✓√✔vV]$/.test(s)) return 'T'       // checkmark variants
  if (/^(正确|对|是|true|yes|T)$/i.test(s)) return 'T'
  // Wrong/False indicators
  if (/^[✗✘×xX]$/.test(s)) return 'F'       // cross variants
  if (/^(错误|错|否|false|no|F)$/i.test(s)) return 'F'
  return s.toUpperCase()
}

/**
 * √ → **0.5。支持嵌套括号：√(7(a-b)) → ((7*(a-b)))**0.5。
 * 原先用 /√\(([^()]*)\)/ 只能吃不含括号的内容，√(7(a-b)) 整个留着 √ 字符，
 * eval 必然抛错 → 判"不等"，学生把二次根式化简对了也算错。
 * 语义保持不变：√ 后面不带括号时只吃数字（"√2m" 仍是 √2·m，不是 √(2m)）。
 */
function convertSqrtToPower(s) {
  let out = ''
  let i = 0
  while (i < s.length) {
    if (s[i] !== '√') { out += s[i]; i++; continue }
    let j = i + 1
    while (j < s.length && /\s/.test(s[j])) j++
    if (s[j] === '(') {
      let depth = 0
      let k = j
      for (; k < s.length; k++) {
        if (s[k] === '(') depth++
        else if (s[k] === ')' && --depth === 0) break
      }
      if (k < s.length) {
        out += '((' + convertSqrtToPower(s.slice(j + 1, k)) + '))**0.5'
        i = k + 1
        continue
      }
    }
    const num = /^[0-9]+(?:\.[0-9]+)?/.exec(s.slice(j))
    if (num) {
      out += '((' + num[0] + '))**0.5'
      i = j + num[0].length
      continue
    }
    out += s[i]
    i++
  }
  return out
}

/**
 * 读取一个 LaTeX 命令参数：`{...}`（花括号配对，支持嵌套）或单个字符。
 * TeX 允许 `\frac12` 这种不带括号的单字符参数，也必须支持。
 * @returns {{content: string, end: number}|null} 解析不出来返回 null
 */
function readLatexArg(s, index) {
  let i = index
  while (i < s.length && /\s/.test(s[i])) i++
  if (s[i] === '{') {
    let depth = 0
    let j = i
    for (; j < s.length; j++) {
      if (s[j] === '{') depth++
      else if (s[j] === '}') { depth--; if (depth === 0) break }
    }
    if (j >= s.length) return null
    return { content: s.slice(i + 1, j), end: j + 1 }
  }
  if (i < s.length) return { content: s[i], end: i + 1 }
  return null
}

/**
 * LaTeX → JS 表达式的递归展开（\frac \dfrac \tfrac \sqrt \times \cdot \div \left \right ^{...}）。
 *
 * 2026-09-16 修复（用户截图：学生答 -1/4√15、参考 -√15/4，数学等价却判错）：
 * 原实现用 `\{([^{}]*)\}` 取参数，**参数里只要嵌套一层花括号就整个匹配不上**：
 *   `\frac{\sqrt{15}}{4}`、`\frac{3\sqrt{2}}{4}`、`\sqrt{\frac{1}{2}}`、`x^{2}`、`10^{2}`
 * 未转换的 `\frac` 连同反斜杠留在表达式里 → new Function 抛 SyntaxError →
 * 数学等价分支**恒为 false** ⇒ 这类卷子无论学生写得多对都判错。
 * 递归解析同时补上了原实现缺的 `\times`/`\cdot`/`\div`/`\left`/`\right` 与 `^{...}`。
 *
 * 混合数语义保持不变：`2\frac{1}{3}` 是真混合数（7/3），不是 2×(1/3)——
 * 算成 2/3 会在学生写 7/3、参考写 2\frac{1}{3} 时造成假判对。
 */
function expandLatexCommands(input, depth = 0) {
  const src = String(input ?? '')
  if (depth > 6) return src
  let out = ''
  let i = 0
  while (i < src.length) {
    if (src[i] === '\\') {
      const rest = src.slice(i)
      // \frac / \dfrac / \tfrac
      let m = /^\\([dt]?frac)(?![a-zA-Z])/.exec(rest)
      if (m) {
        const arg1 = readLatexArg(src, i + m[0].length)
        const arg2 = arg1 ? readLatexArg(src, arg1.end) : null
        if (arg2) {
          const num = expandLatexCommands(arg1.content, depth + 1)
          const den = expandLatexCommands(arg2.content, depth + 1)
          // 紧邻的整数是混合数的整数部分（`2\frac{1}{3}`），不是乘数
          const mix = /(?<![\d.])(\d+)\s*$/.exec(out)
          if (mix) {
            const whole = mix[1]
            const n = Number(arg1.content.trim())
            const d = Number(arg2.content.trim())
            const isProper = Number.isFinite(n) && Number.isFinite(d) && n < d
            out = out.slice(0, out.length - mix[0].length) +
              (isProper ? `((${whole})+(${num})/(${den}))` : `((${whole})*(${num})/(${den}))`)
          } else {
            out += `((${num})/(${den}))`
          }
          i = arg2.end
          continue
        }
        out += src[i]; i++; continue
      }
      // \sqrt[n]{x} / \sqrt{x} / \sqrt2
      m = /^\\sqrt(?![a-zA-Z])/.exec(rest)
      if (m) {
        let j = i + m[0].length
        let degree = '2'
        const opt = /^\s*\[([^\]]*)\]/.exec(src.slice(j))
        if (opt) { degree = opt[1].trim(); j += opt[0].length }
        const arg1 = readLatexArg(src, j)
        if (arg1) {
          const inner = expandLatexCommands(arg1.content, depth + 1)
          out += degree === '2' ? `((${inner}))**0.5` : `((${inner}))**((1)/(${degree}))`
          i = arg1.end
          continue
        }
        out += src[i]; i++; continue
      }
      m = /^\\(?:times|cdot)(?![a-zA-Z])/.exec(rest)
      if (m) { out += '*'; i += m[0].length; continue }
      m = /^\\div(?![a-zA-Z])/.exec(rest)
      if (m) { out += '/'; i += m[0].length; continue }
      // \left \right 只是定界符尺寸标记，不改变数学含义；\left. \right. 是占位点
      m = /^\\(?:left|right)(?![a-zA-Z])/.exec(rest)
      if (m) {
        i += m[0].length
        if (src[i] === '.') i++
        continue
      }
      out += src[i]; i++; continue
    }
    if (src[i] === '^') {
      // ^{...} / ^2 / ^-4：带符号必须包成 **(-4)，因为 `10**-4` 是 JS 语法错误
      let k = i + 1
      let sign = ''
      if (src[k] === '+' || src[k] === '-') { if (src[k] === '-') sign = '-'; k++ }
      const arg1 = readLatexArg(src, k)
      if (arg1 && (src[k] === '{' || /^[0-9a-zA-Z]$/.test(arg1.content))) {
        out += `**(${sign}${expandLatexCommands(arg1.content, depth + 1)})`
        i = arg1.end
        continue
      }
    }
    out += src[i]
    i++
  }
  return out
}

/**
 * 单字母变量贴左括号的隐式乘号：`y(y-x²)` → `y*(y-x²)`、`a(b+c)` → `a*(b+c)`。
 *
 * 2026-12-10 负责人截图：因式分解 y²-x²y，学生写 `(y-x²)y`、参考 `y(y-x²)`，
 * 乘法交换律下完全等价却判错。根因是 prepareMathExpr 只补了 `2(`、`)x`、`) (`，
 * 唯独漏了「字母(」——`y(y-x**2)` 被 JS 当函数调用，代入变量后抛 TypeError，
 * 数学等价分支恒 false。`x(x+1)` vs `x²+x`、`a(b+c)` vs `(b+c)a` 同样全挂。
 *
 * 判据收窄，防误伤函数/坐标形态：
 *   · 字母前不得是字母（sin(/cos(/tan(/log( 的末字母前都有字母，不动）；
 *   · f/g 是函数名惯例（f(x-1)），不作变量乘法处理；
 *   · 括号内须含运算符（+ - * / 或已转换的 **），且不含逗号——
 *     `f(2)`、`A(1,2)`、`P(x,y)` 这类函数值/坐标形态不碰。
 */
function insertLetterParenMultiplication(s) {
  let out = ''
  for (let i = 0; i < s.length; i++) {
    out += s[i]
    if (!/[a-zA-Z]/.test(s[i])) continue
    if (/[a-zA-Z]/.test(s[i - 1] ?? '')) continue
    if ('fFgG'.includes(s[i])) continue
    let j = i + 1
    while (j < s.length && /\s/.test(s[j])) j++
    if (s[j] !== '(') continue
    let depth = 0
    let k = j
    for (; k < s.length; k++) {
      if (s[k] === '(') depth++
      else if (s[k] === ')' && --depth === 0) break
    }
    if (k >= s.length) continue
    const inner = s.slice(j + 1, k)
    if (inner.includes(',') || inner.includes('，')) continue
    if (!/[+\-*/]/.test(inner)) continue
    out += '*'
  }
  return out
}

/**
 * 把数学表达式改写成可被 JS eval 的形式（去等式左边、^→**、√→**0.5、补隐式乘号）。
 */
function prepareMathExpr(input) {
  let s = String(input ?? '')
  // $/\(...\)/\[...\] 定界符剥离（2026-10-15）——⚠️ 必须与 normalizeAnswer 各补一份：
  // prepareMathExpr 不在 normalizeAnswer 下游（isMathEquivalent 直接收原始答案串），
  // 残留的 $ 会让 new Function 抛 SyntaxError → 数学等价分支恒 false
  // （9351e223/086c3fd6 实测，同 851 行 ×/÷ 的「各补一份」教训）。
  s = s.replace(/\$|\\\(|\\\)|\\\[|\\\]/g, '')
  // 全角括号/逗号归一（2026-12-15）：括号不再全剥后，中文括号表达式靠数学等价比，
  // 不归一则 new Function 抛错恒判不等（因式分解 LaTeX vs 中文括号实测）。
  s = s.replace(/（/g, '(').replace(/）/g, ')').replace(/，/g, ',')
  // Strip equation prefix: "y = 2x - 4" → "2x - 4", "f(x)=..." → "..."
  const eqIdx = s.indexOf('=')
  if (eqIdx > 0) s = s.substring(eqIdx + 1)
  s = s.trim()
  // 数学减号类 Unicode 变体 → ASCII '-'（同 normalizeAnswer，避免 eval 因非法运算符抛错）
  s = s.replace(/[−–—―‐‑]/g, '-')
  // LaTeX 命令递归展开（\frac \sqrt \times \cdot \div \left \right ^{...}）。
  // 2026-09-16 修复：此前用 `\{([^{}]*)\}` 取参数，参数里嵌套一层花括号就整个匹配不上，
  // 未转换的 `\frac` 连同反斜杠留在表达式里 → new Function 抛 SyntaxError →
  // 数学等价分支恒 false。实测 `\frac{\sqrt{15}}{4}`（-√15/4）、`\frac{3\sqrt{2}}{4}`、
  // `x^{2}`、`\frac{-b+\sqrt{b^2-4ac}}{2a}` 全部无法求值。
  // 混合数语义由 expandLatexCommands 内部保留（`2\frac{1}{3}` = 7/3）。
  s = expandLatexCommands(s)
  // ^ → **  (exponentiation)：处理 LaTeX 之外残留的 `^`（如 `x^(2)`）
  s = s.replace(/\^/g, '**')
  // Unicode 乘号 / 除号 → ASCII（2026-09-15）。
  // OCR 与教材排版都用 ×/÷，而 prepareMathExpr 原本只归一 LaTeX 的 \times/\cdot，
  // 残留的 `×` 会让 new Function 抛 SyntaxError → 数学等价分支恒为 false。
  // normalizeAnswer 里有同一份归一，但 prepareMathExpr 不在它的下游，必须各补一份：
  // 实测 `judgeAnswer('5×10²','500')` 判错、`('5*10^2','500')` 判对，差别只在这个 ×。
  s = s.replace(/[×✕✖]/g, '*')
  s = s.replace(/÷/g, '/')
  // Unicode 上标数字 → **N（OCR 常见 x² y³ 这类手写形态；否则 ² 不是合法 JS 标识符 → eval 抛错 → 数学等价失败）
  // 2026-09-01 用户截图：题#11 答案含 "x²" 上标，原 prepareMathExpr 不处理，
  //   isMathEquivalent 走 eval 抛错 → 整个数学等价分支 false。
  // 2026-09-15 用户截图补两点缺口：
  //   ① 基底原来只认「字母 / 右括号」，**数字基底漏了** ⇒ 科学记数法 `5×10²`（=500）、
  //      `-3.6×10⁻⁴` 全部无法求值，与参考答案永远对不上（实测这批卷子 4/4 判错）；
  //   ② 上标可能带正负号（`10⁻⁴`）。带符号必须包成 `10**(-4)`，
  //      因为 `10**-4` 是 JS 语法错误（幂运算符右侧不允许一元负号）。
  s = s.replace(/([a-zA-Z\)\d])([⁺⁻]?[⁰¹²³⁴⁵⁶⁷⁸⁹]+)/g, (_, base, sup) => {
    const supMap = {
      '⁰': '0', '¹': '1', '²': '2', '³': '3', '⁴': '4',
      '⁵': '5', '⁶': '6', '⁷': '7', '⁸': '8', '⁹': '9',
      '⁻': '-', '⁺': '+'
    }
    let n = ''
    for (const c of sup) n += supMap[c] ?? c
    return /^[+\-]/.test(n) ? `${base}**(${n})` : `${base}**${n}`
  })
  // 用 **0.5 而非 Math.sqrt，避免后续 toLowerCase 把 Math 变成 math 导致 ReferenceError。
  s = convertSqrtToPower(s)
  // Insert * for implicit multiplication: "2x" → "2*x", "2(" → "2*(", ")(" → ")*("
  // 先处理"数字 空格 ( " 的形式（"2 √5"→"2 ((5))**0.5" 后是 "2 ("）：必须在 (\d)([a-zA-Z(]) 之前，
  // 否则 "2 (" 因中间有空格而漏插 *，生成 "2 ((" 的非法 JS → eval 抛错 → 误判不等。
  s = s.replace(/(\d)\s+\(/g, '$1*(')
  // 数字与字母之间带空格的隐式乘号（2026-09-15）：OCR 常见 "1/2 x²"。
  // 与下一行无空格规则同构；缺它时表达式在每个测试点抛错（旧计数缺陷下假 true）。
  s = s.replace(/(\d)\s+([a-zA-Z])/g, '$1*$2')
  s = s.replace(/(\d)([a-zA-Z(])/g, '$1*$2')
  s = s.replace(/([a-zA-Z)])(\d)/g, '$1*$2')
  s = s.replace(/\)\(/g, ')*(')
  // 右括号与字母/数字之间的隐式乘号（2026-09-15）：\frac{1}{3}x² 转成 "(1)/(3)x**2" 后，
  // `)x` 之间漏插 * → 代入变量后变成 "(3)(v)" 被 JS 当函数调用 → 运行时 TypeError。
  // 此前该形态在每个测试点都抛错，却因 isMathEquivalent 的计数缺陷被判"等价"；
  // 计数缺陷修复后暴露，必须补上才能真正求值。
  s = s.replace(/\)([a-zA-Z])/g, ')*$1')
  s = s.replace(/\)(\d)/g, ')*$1')
  // 单字母变量贴左括号：y(y-x²) / a(b+c) / x(x+1)（判据见 insertLetterParenMultiplication）
  s = insertLetterParenMultiplication(s)
  // ── 一元符号 + 幂运算必须加括号（2026-09-16）──
  // JS 语法规定一元运算符不能直接做幂运算的左操作数：
  //   `-x**2`、`-((15))**0.5/4` 都是 SyntaxError
  //   （"Unary operator used immediately before exponentiation expression"）
  // 而整条数学等价分支靠 new Function 求值 ⇒ 这类表达式**一律求不出值** →
  // 数学等价恒 false。实测：`-√15/4` 与 `-\frac{\sqrt{15}}{4}` 展开后正是这个形态，
  // 学生把答案写对（-1/4√15）也判错；`-x²` 这类含负号的幂答案同样全中招。
  // 修复：把「一元符号 + 幂表达式」整体包一层括号，`-x**2` → `-(x**2)`，语义不变。
  s = wrapUnaryPowerExpr(s)
  return s
}

/** 跳过空白，返回第一个非空白字符的下标 */
function skipWsAt(s, i) {
  let j = i
  while (j < s.length && /\s/.test(s[j])) j++
  return j
}

/** 从 i 开始吃掉一个「原子」（括号组 / 数字 / 标识符），返回结束下标；失败返回 -1 */
function mathAtomEnd(s, i) {
  const start = skipWsAt(s, i)
  if (s[start] === '(') {
    let depth = 0
    for (let j = start; j < s.length; j++) {
      if (s[j] === '(') depth++
      else if (s[j] === ')') { depth--; if (depth === 0) return j + 1 }
    }
    return -1
  }
  let j = start
  while (j < s.length && /[0-9.]/.test(s[j])) j++
  if (j > start) return j
  while (j < s.length && /[A-Za-z0-9_]/.test(s[j])) j++
  return j > start ? j : -1
}

/** i 处的 +/- 是否是一元运算符（前一个非空白字符是运算符/左括号/开头） */
function isUnarySignAt(s, i) {
  let j = i - 1
  while (j >= 0 && /\s/.test(s[j])) j--
  if (j < 0) return true
  return '+-*/(^,:<>='.includes(s[j])
}

/** 若 i 处开始是一个 `原子 ** 原子` 幂表达式，返回其结束下标；否则 -1 */
function powerExprEnd(s, i) {
  const a = mathAtomEnd(s, i)
  if (a < 0) return -1
  const k = skipWsAt(s, a)
  if (s.slice(k, k + 2) !== '**') return -1
  return mathAtomEnd(s, k + 2)
}

/** 把「一元符号 + 幂表达式」包成括号：`-x**2` → `-(x**2)`。见 prepareMathExpr 末尾注释。 */
function wrapUnaryPowerExpr(expr) {
  let s = String(expr ?? '')
  for (let pass = 0; pass < 4; pass++) {
    let changed = false
    let out = ''
    let i = 0
    while (i < s.length) {
      if ((s[i] === '-' || s[i] === '+') && isUnarySignAt(s, i)) {
        const end = powerExprEnd(s, i + 1)
        if (end > 0) {
          out += s[i] + '(' + s.slice(i + 1, end) + ')'
          i = end
          changed = true
          continue
        }
      }
      out += s[i]
      i++
    }
    s = out
    if (!changed) break
  }
  return s
}

/**
 * Check if two math expressions are numerically equivalent
 * by substituting test values for variables and comparing results.
 * Handles implicit multiplication, ^ exponentiation, and equation prefix.
 */
function isMathEquivalent(expr1, expr2) {
  if (!expr1 || !expr2) return false

  // 两个"单字母"答案（如 "B" vs "D"）不应判为数学等价。
  // 变量赋值逻辑会对两边代入相同测试值 → 不同字母也会恒等，导致误判相等。
  // 这类通常是选择题/判断题的选项字母，靠严格匹配，数学等价不该接手。
  const singleLetter = (s) => /^[a-zA-Z]$/.test(String(s).trim())
  if (singleLetter(expr1) && singleLetter(expr2) && String(expr1).trim().toUpperCase() !== String(expr2).trim().toUpperCase()) {
    return false
  }

  // ⛔ 2026-12-15 答案准确性排查：prepareMathExpr 无条件剥等号左侧，
  // x=2 与 y=2、AB=3 与 BC=3、sinA=1/2 与 cosA=1/2 都曾判对。
  // 两侧都有等号时左侧必须一致（y 与 f(x) 视为同一函数记号放行）；
  // 仅一侧有等号时才剥（学生写裸值、参考写 x=裸值）。
  const lhsOf = (t) => {
    const str = String(t).replace(/\$|\\\(|\\\)/g, '')
    const i = str.indexOf('=')
    if (i <= 0) return null
    // 不等式不是等式：左侧含关系符号时不走本闸（关系符号由数值通道闸处理）
    if (/[<≤≥≠]/.test(str.slice(0, i))) return null
    return str.slice(0, i).replace(/\s+/g, '').toLowerCase()
  }
  const lhs1 = lhsOf(expr1); const lhs2 = lhsOf(expr2)
  if (lhs1 && lhs2 && lhs1 !== lhs2) {
    const fnNames = new Set(['y', 'f(x)'])
    if (!(fnNames.has(lhs1) && fnNames.has(lhs2))) return false
  }

  try {
    let e1 = prepareMathExpr(expr1).toLowerCase()
    let e2 = prepareMathExpr(expr2).toLowerCase()

    // Extract single-letter variables (not adjacent to another letter, exclude e/pi)
    const allText = e1 + ' ' + e2
    const varSet = new Set()
    const varRe = /(?<![a-z])([a-df-z])(?![a-z])/gi
    let m
    while ((m = varRe.exec(allText)) !== null) {
      varSet.add(m[1].toLowerCase())
    }
    // Remove common function-name letters that slip through
    const funcLetters = new Set(['s', 'i', 'n', 'c', 'o', 't', 'a', 'g', 'l', 'e', 'x', 'p', 'r', 'm', 'u', 'v'])
    for (const fl of funcLetters) {
      if (varSet.has(fl)) {
        // Only remove if the letter ONLY appears in function words, not as standalone variable
        // Keep if it appears as standalone
        const standaloneRe = new RegExp(`(?<![a-z])${fl}(?![a-z])`, 'g')
        const inE1 = (e1.match(standaloneRe) || []).length
        const inE2 = (e2.match(standaloneRe) || []).length
        if (inE1 === 0 && inE2 === 0) varSet.delete(fl)
      }
    }

    if (varSet.size === 0) {
      // No variables — compare as literal numbers
      const fn1 = new Function(`"use strict"; return (${e1})`)
      const fn2 = new Function(`"use strict"; return (${e2})`)
      return Math.abs(fn1() - fn2()) < 1e-9
    }

    // Test with diverse values; all must match
    // 注意：若所有测试点都因表达式非法而跳过（continue），说明两边根本不是可评估的
    // 数学表达式，此时应判"不等"而非"相等"，否则会把含中文/乱字符的答案误判为对。
    // ⚠️ 每个变量必须代入**互不相同**的值（2026-12-10 修复）。
    // 原实现一轮里所有变量共用同一个 v，于是 `x-y` 与 `0`、`x/y` 与 `1`、
    // `a-b` 与 `0` 在每个测试点都"恒等"⇒ 真错答案被数学等价分支放行。
    // 现在按变量序号从值表里错位取值（每轮整体轮转），同一轮内各变量取值两两不同；
    // 恒等式（交换律/分配律展开等）在任意取值下仍成立，不受影响。
    const testVals = [2, 3, 5, -1, 0.5, 7, -2, 0.25, 11, -3]
    const varList = [...varSet]
    let evaluatedCount = 0
    for (let round = 0; round < testVals.length; round++) {
      let s1 = e1; let s2 = e2
      for (let vi = 0; vi < varList.length; vi++) {
        const vn = varList[vi]
        const v = testVals[(round + vi * 3) % testVals.length]
        const re = new RegExp(`(?<![a-z])(${vn})(?![a-z])`, 'g')
        s1 = s1.replace(re, `(${v})`)
        s2 = s2.replace(re, `(${v})`)
      }
      try {
        const fn1 = new Function(`"use strict"; return (${s1})`)
        const fn2 = new Function(`"use strict"; return (${s2})`)
        // 2026-09-15 用户截图：学生答 "y = -2 + bx + c"（含未定义变量 bx）被判对，且对任意参考都成立。
        // 根因：evaluatedCount++ 原先在 fn1()/fn2() 调用之前自增——表达式语法合法但引用了
        // 未定义标识符（如 bx）时，new Function 构造成功、计数 +1、随后调用抛 ReferenceError
        // 进 catch。10 个测试点全部如此 → evaluatedCount=10 → return true ⇒ 含不可求值
        // 变量的学生答案与任何参考答案都"数学等价"（实测 'bx + c' vs '随便什么文字' 判对）。
        // 修复：只有双侧都成功求出有限数值才算"有效测试点"；求不出值或结果非有限数一律跳过。
        // 该改动只会把"从未真正比较过"的 true 翻成 false（保守判错交人工），不产生新的放水。
        const v1 = fn1(); const v2 = fn2()
        if (typeof v1 !== 'number' || typeof v2 !== 'number' ||
            !Number.isFinite(v1) || !Number.isFinite(v2)) continue
        evaluatedCount++
        if (Math.abs(v1 - v2) > 1e-9) return false
      } catch {
        continue // skip test values that cause math errors (e.g. division by zero)
      }
    }
    return evaluatedCount > 0
  } catch {
    return false
  }
}

/**
 * 从答案串里扫出所有「y = <表达式>」的主体（2026-10-23，用户截图 #23）。
 *
 * 参考常用「或」连接多个解（"y = 1/2x² - x - 3/2 或 y = -1/2x² + x + 3/2"），
 * 学生常把两个解连写在一行（"… y=1/2(x-1)²-2 y=-1/2(x-1)²+2"）——
 * 整串交给 isMathEquivalent 读不懂「或」和第二个 y=，而 narrowToFinalAnswer
 * 只保留最后一个 "=" 右侧 ⇒ 会丢掉一个解。
 *
 * 每个主体已剥掉尾部的标点与「或」连接词。不含 y= 时返回空数组（通道不触发）。
 */
function scanYExpressions(text) {
  const s = String(text ?? '')
  const hits = []
  const re = /(?:^|[^a-zA-Z])y\s*=/g
  let m
  while ((m = re.exec(s)) !== null) hits.push(m.index + m[0].lastIndexOf('y'))
  const out = []
  for (let i = 0; i < hits.length; i++) {
    const eq = s.indexOf('=', hits[i])
    if (eq < 0) continue
    const end = i + 1 < hits.length ? hits[i + 1] : s.length
    const body = s.slice(eq + 1, end)
      .replace(/[。；;，,]\s*$/, '')
      .replace(/\s*或\s*$/, '')
      .trim()
    if (body) out.push(body)
  }
  return out
}

/**
 * 求表达式的数值；含变量或求不出来返回 null。
 */
function evalMathValue(input) {
  const expr = prepareMathExpr(input).toLowerCase()
  if (!expr) return null
  // 只接受纯数值表达式：留有字母说明含变量/函数名，比例判定不该猜
  if (/[a-z]/.test(expr.replace(/\*\*/g, ''))) return null
  try {
    const v = new Function(`"use strict"; return (${expr})`)()
    return typeof v === 'number' && isFinite(v) ? v : null
  } catch {
    return null
  }
}

/**
 * 把 "√3:√2" 这类比例逐段求值；段数不足或有一段求不出数值返回 null。
 */
function parseRatioValues(input) {
  const parts = String(input ?? '').split(/[:：]/).map(x => x.trim()).filter(Boolean)
  if (parts.length < 2) return null
  const vals = parts.map(evalMathValue)
  return vals.some(v => v == null) ? null : vals
}

/**
 * 比例答案的等值判定："√6:2" 与 "√3:√2" 是同一个比。
 * 逐段求值后按首项归一再比，段数必须相等且都能求出数值。
 * 之前这类答案只能整串字面比较，学生把比化简成另一种等价写法就判错。
 */
function isRatioEquivalent(a, b) {
  const va = parseRatioValues(a)
  const vb = parseRatioValues(b)
  if (!va || !vb || va.length !== vb.length || !va[0] || !vb[0]) return false
  return va.every((v, i) => Math.abs(v / va[0] - vb[i] / vb[0]) < 1e-9)
}

/**
 * 剥掉参考答案里的空位叙述壳："第一空为 (7√(2m))/4" → "(7√(2m))/4"。
 * AI 生成多空填空题答案时爱加这层前缀，逐项比对时它会让每一项都对不上。
 */
const BLANK_LABEL_RE = /^第\s*[一二三四五六七八九十百\d]+\s*(?:个)?\s*(?:空格|空|题|问)\s*(?:为|是|填|应填)?\s*[:：]?\s*/
function stripBlankLabel(value) {
  return String(value ?? '').trim().replace(BLANK_LABEL_RE, '').trim()
}

/**
 * 剥掉多空答案前的序号壳："(1) ="/"（2）<"/"1) "/"② "/"一、"。
 * AI 解析多空填空题（"用 > < = 填空"的两个空）常写成 "(1) =; (2) <"，
 * 学生端直接填 "=, <" —— 序号壳不剥掉，逐项比对必失败，且符号答案
 * 没数字给 extractAndCompare 兜底，整题直接判错。
 * 与 stripBlankLabel 互补：前者剥"第N空为"叙述壳，本函数剥"(N)"序号壳。
 */
const SEQUENCE_LABEL_RE = /^\s*(?:[（(\[【]\s*)?(?:[①-⑨]|[一二三四五六七八九十]|\d+)\s*[)）\]】.,。、]\s*/
function stripSequenceLabel(value) {
  return String(value ?? '').replace(SEQUENCE_LABEL_RE, '').trim()
}

// 答案开头的叙述性脚手架："答案为"/"答:"/"解："/"结果是" 等，AI 现场生成填空/解答答案时爱加。
// 只吃「行首」的闭集词 —— "底角的余弦值等于 3/4" 这类把"等于"用在句中的真答案不受影响（正则锚定 ^）。
const ANSWER_SCAFFOLD_RE = /^\s*(?:正确答案|标准答案|答案|答|解|结果)\s*(?:为|是|应为|应该是|等于)?\s*[:：]?\s*/
// 裸引导词（"为 512/125"、"即 √6/2"）：仅当其后紧跟数学形态字符时才剥，避免误伤"为难"这类正文。
const BARE_LEAD_RE = /^\s*(?:为|即|应为|故得|故|所以)\s+?(?=[\d\-+.（(√\\a-zA-Z])/
// 剥完必须仍含数字/字母/数学符号，否则视为纯叙述答案（如"答案是对的"），原样返回不动。
const HAS_MEANINGFUL_RE = /[\d a-zA-Z√\\/^_(){}.]/

/**
 * 剥掉 AI 生成答案开头的叙述脚手架，只保留答案本体。保守策略：
 *   · 只吃行首闭集词，句中同形词不动（"底角的余弦值等于 3/4 或 1/3" 保持原样）；
 *   · 裸引导词需其后紧跟数学字符才剥；
 *   · 结果为空或不含任何数学/字母内容时，判定为纯叙述答案，原样返回。
 * 仅用于写入端（normalizeGeneratedAnswer），不改动存量答案。
 */
export function stripAnswerScaffolding(value) {
  const original = String(value ?? '').trim()
  if (!original) return original
  let out = original.replace(ANSWER_SCAFFOLD_RE, '')
  if (out === original) out = original.replace(BARE_LEAD_RE, '')
  out = out.trim()
  if (!out || !HAS_MEANINGFUL_RE.test(out)) return original
  return out
}

/**
 * 参考答案的「解析截断」：答案库里大量参考答案是"答案 + 解析"粘在一串，
 * 例如 '-1/4 解析：设直线 AB 与 y 轴交于点 D…'、'-1 或 -6 解析：∵二次函数…'。
 * 整串拿去逐串比对必然判错，学生写对也错（近 30 天实测 16 例假错）。
 *
 * 只做一件事：在第一个解析性标记处截断，其余情况原样返回。
 * 四道保守闸门（缺一不可），避免把正常长答案切坏：
 *   ① 截断后片段非空、长度 ≤ 20 字符
 *   ② 片段本身不含任何解析性标记
 *   ③ 片段含数字/字母/数学符号（纯叙述残句如"不对"不算答案）
 *   ④ 被切掉的尾巴 ≥ 8 字符（确有解析内容，不是顺手切了个逗号）
 *
 * 只用于「多看一种参考写法」——判等仍以原串结果为准，不因此放宽判错。
 */
const REF_EXPLAIN_MARKER = /(?:解析|详解|说明|思路|分析|点评|因为|所以|可知|由此)/

/** 是否含中日韩文字/全角标点（用于判断片段是不是「纯数学式」） */
const CJK_TEXT_RE = /[\u3000-\u303f\u4e00-\u9fff\uff00-\uffef]/

/**
 * 片段是否是一个「纯数学式」：不含中文、含数字、只由数字/字母/运算符/LaTeX/数学符号组成。
 * 用于链式等式截断的取舍——含中文的片段（如「设 x=a 所以」）不能当答案。
 */
function isPureMathFragment(value) {
  const v = String(value ?? '').trim()
  if (!v || CJK_TEXT_RE.test(v)) return false
  if (!/[0-9]/.test(v)) return false
  return /^[0-9A-Za-z\\{}()[\]+\-*/^_.,;:!?\s√∛±×÷·%°'"=<>≤≥≠≈|]+$/.test(v)
}

/**
 * 「链式等式」取末段：答案册导出的参考答案常是整段推导粘在一串，末段才是答案，
 * 例如 `解：原式=\sqrt{15}-\frac{3}{2}\sqrt{15}+\frac{1}{4}\sqrt{15}=-\frac{\sqrt{15}}{4}.`
 * 整串拿去比对必然判错——学生写对 `-1/4√15` 也判错（2026-09-16 用户截图）。
 *
 * 判据（必须同时满足，全部为保守方向）：
 *   ① 至少 3 段（`A=B=C`，2 段只是普通方程，不是推导链）
 *   ② 首段必须是叙述前缀（含中文）—— 排除 `y=x^2+2x=0` 这类**普通方程**：
 *      否则会把方程末段当答案，学生写个末段数字就被放行（实测该形态确会放水）
 *   ③ 末段是纯数学式且长度 ≤ 20、不含 `=`（取的就是最后一段）
 *   ④ 倒数第二段也是纯数学式（排除 `解：设x=a 所以 x=2` 这类夹杂叙述的假链）
 *   ⑤ 被切掉的尾巴 ≥ 8 字符（确有推导内容，不是顺手切了个标点）
 *
 * 全库回测（1268 题）：命中 14 条，翻转成判对 4 条且**全部真阳性、零放水**。
 */
function truncateChainedEquation(raw) {
  const parts = String(raw).split('=')
  if (parts.length < 3) return null
  if (!CJK_TEXT_RE.test(parts[0])) return null
  const tail = parts[parts.length - 1].replace(/[。.，,；;：:\s]+$/, '').trim()
  const prev = parts[parts.length - 2].trim()
  if (!tail || tail.length > 20) return null
  if (!isPureMathFragment(tail) || !isPureMathFragment(prev)) return null
  if (raw.length - tail.length < 8) return null
  return tail
}

export function sanitizeReferenceAnswer(value) {
  const raw = String(value ?? '').trim()
  if (!raw) return raw
  const m = REF_EXPLAIN_MARKER.exec(raw)
  if (m && m.index > 0) {
    const candidate = raw.slice(0, m.index).replace(/[，,；;。、：:\s]+$/, '').trim()
    if (candidate &&
        candidate.length <= 20 &&
        !REF_EXPLAIN_MARKER.test(candidate) &&
        /[0-9A-Za-z√∛±><=≥≤≠≈+\-*/^]|[①-⑳]/.test(candidate) &&
        raw.length - candidate.length >= 8) {
      return candidate
    }
  }
  const chained = truncateChainedEquation(raw)
  if (chained) return chained
  return raw
}

/**
 * Compare student answer against reference answer with tolerance.
 * Returns { isCorrect: boolean, unrecognized: boolean }
 */

// 上下标字符与 ^/_ 写法等价归一（2026-12-17 用户截图：学生 (y-5)²=31、
// 参考 (y-5)^2=31 显示完全一致却判错——LHS 形态闸把 ² 与 ^2 当不同左侧）。
const SUPERSCRIPT_MAP = { '⁰':'0','¹':'1','²':'2','³':'3','⁴':'4','⁵':'5','⁶':'6','⁷':'7','⁸':'8','⁹':'9','⁻':'-','⁺':'+' }
const SUBSCRIPT_MAP = { '₀':'0','₁':'1','₂':'2','₃':'3','₄':'4','₅':'5','₆':'6','₇':'7','₈':'8','₉':'9','₋':'-','₊':'+' }
export function normalizeMathScripts(t) {
  return String(t ?? '')
    .replace(/[⁰¹²³⁴⁵⁶⁷⁸⁹⁻⁺]+/g, run => '^' + [...run].map(c => SUPERSCRIPT_MAP[c]).join(''))
    .replace(/[₀₁₂₃₄₅₆₇₈₉₋₊]+/g, run => '_' + [...run].map(c => SUBSCRIPT_MAP[c]).join(''))
}

// 不等式反写与集合换序的等价规范形（2026-12-17 排查）：
//   x>2 与 2<x、-2<x<5 与 5>x>-2、{1,2} 与 {2,1} 此前一律判错——
//   关系符号/花括号让数值与数学等价通道都无判据力，只剩字面比对。
// 只做「规范形相等 → 判对」一条窄通道：规范形不同不短路判错，
// 仍走原通道。操作数纯数值时按值归一（x>0.5 与 1/2<x 同形），
// 含变量时只做轻清理字面比（x+1>3 与 3<1+x 不在此通道放行）。
function canonicalOperand(raw) {
  let t = normalizeMathScripts(String(raw ?? ''))
    .replace(/[！-～]/g, ch => String.fromCharCode(ch.charCodeAt(0) - 0xFEE0))
    .replace(/−/g, '-')
    .replace(/[\s$]/g, '')
    .replace(/度$/, '°')
  if (!t) return null
  // 纯数值操作数（无字母）按值归一；带 ° 的先剥角度符再求值、保留标记
  const deg = t.endsWith('°')
  const core = deg ? t.slice(0, -1) : t
  if (!/[a-zA-Zπ]/.test(core)) {
    const v = evalMathValue(core)
    if (v != null) return `n:${Math.round(v * 1e9) / 1e9}${deg ? '°' : ''}`
  }
  return `s:${t}`
}

function canonicalInequality(raw) {
  let t = String(raw ?? '').trim()
    .replace(/<=/g, '≤').replace(/>=/g, '≥')
    .replace(/＜/g, '<').replace(/＞/g, '>')
  // 不等式组大括号/且连接（2026-12-20 06:00 排查）：{x>1,x<5} 对
  // 1<x<5、x>1且x<5 对 {x>1,x<5} 此前判错。同变量的上下界合并成
  // 与连写不等式相同的规范形（冗余界取最紧、等值时严格界胜）；
  // 任一段不是「变量与纯数比较」一律不进（{1,2} 仍走集合通道）。
  {
    const group = t.match(/^\{([^{}]*)\}$/) ||
      (t.includes('且') ? [null, t.replace(/且/g, ',')] : null)
    if (group) {
      const parts = group[1].split(/[,，]/).map(s => s.trim()).filter(Boolean)
      let variable = null; let lo = null; let hi = null; let ok = parts.length > 0
      for (const part of parts) {
        const m = part.replace(/[\s$]/g, '').match(
          /^(?:([a-zA-Z])([<≤>≥])(-?\d+(?:\.\d+)?)|(-?\d+(?:\.\d+)?)([<≤>≥])([a-zA-Z]))$/)
        if (!m) { ok = false; break }
        const v = m[1] || m[6]
        if (variable && variable !== v) { ok = false; break }
        variable = v
        // 归一成「界 op 变量」：lo 侧 op 为 < 或 ≤，hi 侧 op 为 > 或 ≥
        const bound = m[1]
          ? { value: Number(m[3]), strict: m[2] === '<' || m[2] === '>', isLo: m[2] === '>' || m[2] === '≥' }
          : { value: Number(m[4]), strict: m[5] === '<' || m[5] === '>', isLo: m[5] === '<' || m[5] === '≤' }
        if (bound.isLo) {
          if (!lo || bound.value > lo.value ||
              (bound.value === lo.value && bound.strict)) lo = bound
        } else if (!hi || bound.value < hi.value ||
            (bound.value === hi.value && bound.strict)) hi = bound
      }
      if (ok && variable && (lo || hi)) {
        const loPart = lo ? `n:${lo.value}${lo.strict ? '<' : '≤'}` : ''
        const hiPart = hi ? `${hi.strict ? '<' : '≤'}n:${hi.value}` : ''
        return `${loPart}s:${variable}${hiPart}`
      }
      if (t.startsWith('{')) return null
    }
  }
  // 含等号/不等号/分隔/连接词/中文叙述（「度」除外）一律不进此通道
  if (!/[<>≤≥]/.test(t) || /[=≠,，;；]|或|且/.test(t)) return null
  if (/[\u4e00-\u9fa5]/.test(t.replace(/度/g, ''))) return null
  const parts = t.split(/([<>≤≥])/)
  if (parts.length < 3 || parts.length % 2 === 0) return null
  const operands = []
  const ops = []
  for (let i = 0; i < parts.length; i++) {
    if (i % 2 === 0) {
      const c = canonicalOperand(parts[i])
      if (!c) return null
      operands.push(c)
    } else ops.push(parts[i])
  }
  const ltFamily = ops.every(op => op === '<' || op === '≤')
  const gtFamily = ops.every(op => op === '>' || op === '≥')
  if (!ltFamily && !gtFamily) return null
  if (gtFamily) {
    operands.reverse()
    const flip = { '>': '<', '≥': '≤' }
    const flipped = ops.reverse().map(op => flip[op])
    return operands.map((o, i) => (i === 0 ? o : flipped[i - 1] + o)).join('')
  }
  return operands.map((o, i) => (i === 0 ? o : ops[i - 1] + o)).join('')
}

function canonicalSet(raw) {
  let t = String(raw ?? '').trim().replace(/[\s$]/g, '')
  let prefix = ''
  const prefixMatch = t.match(/^([a-zA-Z])(=|∈)/)
  if (prefixMatch) {
    prefix = prefixMatch[1] + prefixMatch[2]
    t = t.slice(prefixMatch[0].length)
  }
  if (t === '∅') return `${prefix}{}`
  const m = t.match(/^\{([^{}]*)\}$/) || t.match(/^｛([^{}｛｝]*)｝$/)
  if (!m) return null
  const inner = m[1].trim()
  if (!inner) return `${prefix}{}`
  // 元素含括号（有序对等）时逗号切分不可靠，不进此通道
  if (/[()（）]/.test(inner)) return null
  const elems = inner.split(/[,，]/).map(canonicalOperand)
  if (elems.some(e => !e)) return null
  return `${prefix}{${[...new Set(elems)].sort().join(',')}}`
}

// 一次方程移项/倍乘等价（2026-12-20 排查）：y=2x+1 对 y-2x=1、x+y=5 对
// y=5-x、2x+2y=10 对 x+y=5、3x-2y=6 对 y=3x/2-3 此前一律判错——等式左侧
// 闸与数学等价通道都只认同形。窄口径：两侧都是单等式、整串只含单字母变量
// 与四则/括号、每侧能解析成一次多项式（变量乘变量、除以变量、二次幂一律
// 拒绝解析），两侧「左-右」系数向量成非零比例才判对；恒等式（差为零向量，
// 如 x=x）与无变量等式不进通道。不同不短路判错，仍走原通道。
function linearEquationVector(raw) {
  let t = normalizeMathScripts(String(raw ?? ''))
    .replace(/[！-～]/g, ch => String.fromCharCode(ch.charCodeAt(0) - 0xFEE0))
    .replace(/[−–—]/g, '-').replace(/[·•×]/g, '*').replace(/÷/g, '/')
    .replace(/[\s$]/g, '')
  if ((t.match(/=/g) || []).length !== 1) return null
  if (!/^[a-zA-Z0-9+\-*/().=^]+$/.test(t)) return null
  const parseSide = (s) => {
    let i = 0
    const isConst = (p) => [...p.keys()].every(k => k === '')
    const add = (a, b, sign = 1) => {
      const out = new Map(a)
      for (const [k, v] of b) out.set(k, (out.get(k) || 0) + sign * v)
      return out
    }
    const scale = (a, f) => new Map([...a].map(([k, v]) => [k, v * f]))
    // 单项式键合并（2026-12-20 扩到二次）：x·x=x^2、x·y=xy，总次数>2 拒绝，
    // 供一元二次方程与根的列举互认；一次方程等价的比例判据不变。
    const mulKey = (ka, kb) => {
      const exps = new Map()
      for (const k of [ka, kb]) {
        if (!k) continue
        for (const m of k.matchAll(/([a-zA-Z])(?:\^(\d+))?/g)) {
          exps.set(m[1], (exps.get(m[1]) || 0) + Number(m[2] || 1))
        }
      }
      let degree = 0
      for (const e of exps.values()) degree += e
      if (degree > 2) throw new Error('degree>2')
      return [...exps.keys()].sort()
        .map(v => exps.get(v) === 1 ? v : `${v}^${exps.get(v)}`).join('')
    }
    const mul = (a, b) => {
      if (isConst(a)) return scale(b, a.get('') || 0)
      if (isConst(b)) return scale(a, b.get('') || 0)
      const out = new Map()
      for (const [ka, va] of a) {
        for (const [kb, vb] of b) {
          const k = mulKey(ka, kb)
          out.set(k, (out.get(k) || 0) + va * vb)
        }
      }
      return out
    }
    function expr() {
      let p = term()
      while (s[i] === '+' || s[i] === '-') {
        const sign = s[i++] === '+' ? 1 : -1
        p = add(p, term(), sign)
      }
      return p
    }
    function term() {
      let p = factor()
      for (;;) {
        if (s[i] === '*') { i++; p = mul(p, factor()) }
        else if (s[i] === '/') {
          i++
          const d = factor()
          if (!isConst(d) || !(d.get('') || 0)) throw new Error('div')
          p = scale(p, 1 / d.get(''))
        } else if (/[a-zA-Z(]/.test(s[i] || '')) p = mul(p, factor())
        else return p
      }
    }
    function factor() {
      if (s[i] === '+') { i++; return factor() }
      if (s[i] === '-') { i++; return scale(factor(), -1) }
      let p = atom()
      if (s[i] === '^') {
        i++
        const e = factor()
        if (!isConst(e)) throw new Error('pow')
        const exp = e.get('') || 0
        if (isConst(p)) {
          const v = Math.pow(p.get('') || 0, exp)
          if (!isFinite(v)) throw new Error('pow')
          p = new Map([['', v]])
        } else if (exp === 2) p = mul(p, p)
        else if (exp !== 1) throw new Error('pow')
      }
      return p
    }
    function atom() {
      if (s[i] === '(') {
        i++
        const p = expr()
        if (s[i] !== ')') throw new Error('paren')
        i++
        return p
      }
      const num = s.slice(i).match(/^(?:\d+(?:\.\d+)?|\.\d+)/)
      if (num) { i += num[0].length; return new Map([['', Number(num[0])]]) }
      if (/[a-zA-Z]/.test(s[i] || '')) return new Map([[s[i++], 1]])
      throw new Error('atom')
    }
    const p = expr()
    if (i !== s.length) throw new Error('trailing')
    return p
  }
  try {
    const [lhs, rhs] = t.split('=')
    const l = parseSide(lhs); const r = parseSide(rhs)
    const diff = new Map(l)
    for (const [k, v] of r) diff.set(k, (diff.get(k) || 0) - v)
    for (const [k, v] of diff) if (Math.abs(v) < 1e-12) diff.delete(k)
    if (![...diff.keys()].some(k => k !== '')) return null
    return diff
  } catch {
    return null
  }
}
function isLinearEquationEquivalent(a, b) {
  const va = linearEquationVector(a); const vb = linearEquationVector(b)
  if (!va || !vb) return false
  const keys = [...new Set([...va.keys(), ...vb.keys()])]
  const pivot = keys.find(k => Math.abs(va.get(k) || 0) > 1e-12)
  if (!pivot || Math.abs(vb.get(pivot) || 0) < 1e-12) return false
  const ratio = (vb.get(pivot) || 0) / (va.get(pivot) || 0)
  return keys.every(k => Math.abs((vb.get(k) || 0) - ratio * (va.get(k) || 0)) <
    1e-9 * Math.max(1, Math.abs(vb.get(k) || 0)))
}

// 命名量等式决定性裁决（2026-12-20 06:00 排查）：AB=2CD 对 AB=CD/2、
// AB=2 对 AB=2CD、∠A=2∠B 对 ∠A=∠B/2 此前全判对——连续大写字母不算
// 符号变量（isSymbolicAnswer 把线段名当单位/函数名放过），数字袋只提取
// 两边的系数 2 就放行。窄口径：两侧都是「命名量（线段 AB/角 ∠A/三角形
// △ABC）出现在等号两边」的纯等式时，把每个命名量换成占位单字母后按
// 系数向量比例裁决（成比例判对、不成比例判错，不再落数字袋）；比值式
// AB/CD=2 先交叉相乘。裸两字母线段名反写同名（BA=AB），角名 ∠ABC 与
// ∠CBA 同名（顶点居中），三角形名顺序保留（对应关系不可换）。
// 一侧是命名量关系、另一侧是命名量等于纯数（AB=2 对 AB=2CD）确凿不等。
// 形态不合一律返回 null 走原通道。
function namedQuantityEquationVerdict(a, b) {
  const norm = (v) => String(v ?? '').replace(/[\s$]/g, '')
    .replace(/[−–—]/g, '-').replace(/[·•×]/g, '*').replace(/÷/g, '/')
    .replace(/²/g, '^2').replace(/³/g, '^3')
  const tokenRe = /∠[A-Z]{1,3}|△[A-Z]{3}|[A-Z]{2,}/g
  const tokenKey = (tok) => {
    if (tok.startsWith('∠') && tok.length === 4) {
      const [, x, y, z] = tok
      return `∠${y}${[x, z].sort().join('')}`
    }
    if (/^[A-Z]{2}$/.test(tok)) return [...tok].sort().join('')
    return tok
  }
  const parse = (raw) => {
    const t = norm(raw)
    if ((t.match(/=/g) || []).length !== 1) return null
    if (!/^[∠△A-Za-z0-9+\-*/().=^]+$/.test(t)) return null
    const [lhs, rhs] = t.split('=')
    const hasToken = (s) => /∠[A-Z]{1,3}|△[A-Z]{3}|[A-Z]{2,}/.test(s)
    const TOK = '(?:∠[A-Z]{1,3}|△[A-Z]{3}|[A-Z]{2,})'
    // 比值式 AB/CD=2、单字母量 A=2CD / A=CD/2 同属命名量关系
    const named = (hasToken(lhs) && hasToken(rhs)) ||
      new RegExp(`^${TOK}/${TOK}=`).test(t) ||
      new RegExp(`^[A-Z]=-?\\d*(?:\\.\\d+)?${TOK}$`).test(t) ||
      new RegExp(`^[A-Z]=${TOK}/-?\\d+(?:\\.\\d+)?$`).test(t)
    return { t, named }
  }
  const pa = parse(a); const pb = parse(b)
  if (!pa || !pb) return null
  const tokenEqualsNumber = (p, other) =>
    !p.named && other.named &&
    /^(?:∠[A-Z]{1,3}|△[A-Z]{3}|[A-Z]{2,})=-?\d+(?:\.\d+)?$/.test(p.t)
  if (tokenEqualsNumber(pa, pb) || tokenEqualsNumber(pb, pa)) return false
  if (!pa.named || !pb.named) return null
  const usedLower = new Set((pa.t + pb.t).match(/[a-z]/g) || [])
  const pool = [...'abcdefghijklmnopqrstuvwxyz'].filter(c => !usedLower.has(c))
  const map = new Map()
  const substitute = (t) => t.replace(tokenRe, (tok) => {
    const key = tokenKey(tok)
    if (!map.has(key)) {
      if (map.size >= pool.length) throw new Error('pool')
      map.set(key, pool[map.size])
    }
    return map.get(key)
  })
  let ta; let tb
  try { ta = substitute(pa.t); tb = substitute(pb.t) } catch { return null }
  // 比值式交叉相乘：a/b=2、a/b=c、a/b=c/d
  const cross = (t) => {
    const m = t.match(/^([a-zA-Z])\/([a-zA-Z])=(.+)$/)
    if (!m) return t
    const [, x, y, rhs] = m
    if (/^-?\d+(?:\.\d+)?(?:\/\d+(?:\.\d+)?)?$/.test(rhs)) return `${x}=(${rhs})*${y}`
    if (/^[a-zA-Z]$/.test(rhs)) return `${x}=${rhs}*${y}`
    const m2 = rhs.match(/^([a-zA-Z])\/([a-zA-Z])$/)
    if (m2) return `${x}*${m2[2]}=${m2[1]}*${y}`
    return t
  }
  ta = cross(ta); tb = cross(tb)
  const va = linearEquationVector(ta); const vb = linearEquationVector(tb)
  if (!va || !vb) return null
  const keys = [...new Set([...va.keys(), ...vb.keys()])]
  const pivot = keys.find(k => Math.abs(va.get(k) || 0) > 1e-12)
  if (!pivot || Math.abs(vb.get(pivot) || 0) < 1e-12) return false
  const ratio = (vb.get(pivot) || 0) / (va.get(pivot) || 0)
  return keys.every(k => Math.abs((vb.get(k) || 0) - ratio * (va.get(k) || 0)) <
    1e-9 * Math.max(1, Math.abs(vb.get(k) || 0)))
}

// 反比例函数两种写法互认（2026-12-20 06:00 排查）：y=6/x 对 xy=6、
// y=k/x 对 xy=k 此前判错（除以变量被多项式解析拒绝）。窄口径：两侧都
// 解析成同一对变量的乘积等于同一常数（数值或单字母 k），常数不同
// 确凿判错，形态不合返回 null。
function inverseProportionVerdict(a, b) {
  const parse = (raw) => {
    const t = String(raw ?? '').replace(/[\s$]/g, '').replace(/[−–—]/g, '-')
    const K = '(-?\\d+(?:\\.\\d+)?(?:/\\d+(?:\\.\\d+)?)?|[a-zA-Z])'
    let m = t.match(new RegExp(`^([a-zA-Z])=${K}/([a-zA-Z])$`))
    if (m && m[1] !== m[3]) return { vars: [m[1], m[3]].sort().join(''), k: m[2] }
    m = t.match(new RegExp(`^([a-zA-Z])([a-zA-Z])=${K}$`))
    if (m && m[1] !== m[2]) return { vars: [m[1], m[2]].sort().join(''), k: m[3] }
    m = t.match(new RegExp(`^${K}=([a-zA-Z])([a-zA-Z])$`))
    if (m && m[2] !== m[3]) return { vars: [m[2], m[3]].sort().join(''), k: m[1] }
    return null
  }
  const pa = parse(a); const pb = parse(b)
  if (!pa || !pb || pa.vars !== pb.vars) return null
  const kv = (k) => {
    if (/^[a-zA-Z]$/.test(k)) return `s:${k}`
    const [n, d] = k.split('/')
    return `n:${Math.round((Number(n) / (d ? Number(d) : 1)) * 1e9) / 1e9}`
  }
  return kv(pa.k) === kv(pb.k)
}

// 一元二次方程与根的列举互认（2026-12-20 排查）：学生 x=1或x=2 对参考
// x²-3x+2=0、学生无实数根 对参考 x²+1=0 此前一律判错（x²=4 对 x=±2
// 靠 ± 通道已通，一般式/因式式漏）。窄口径：方程侧须解析成单变量二次
// 多项式（a≠0），根集按求根公式确切算出；列举侧须是纯数值根集
// （x=1或x=2、x₁=1，x₂=2、x=-2±√5、1或2、重根单值）或无实数根叙述，
// 变量标号不一致不放行。只判对，根集不同不短路（x=2 对 x²=4 仍判错）。
function quadraticEquationRoots(raw) {
  const diff = linearEquationVector(raw)
  if (!diff) return null
  const vars = new Set()
  for (const k of diff.keys()) {
    if (!k) continue
    const m = k.match(/^([a-zA-Z])(?:\^2)?$/)
    if (!m) return null
    vars.add(m[1])
  }
  if (vars.size !== 1) return null
  const v = [...vars][0]
  const a = diff.get(`${v}^2`) || 0
  if (Math.abs(a) < 1e-12) return null
  const b = diff.get(v) || 0
  const c = diff.get('') || 0
  const disc = b * b - 4 * a * c
  if (disc < -1e-9 * Math.max(1, b * b, Math.abs(4 * a * c))) {
    return { var: v, roots: [] }
  }
  const sq = Math.sqrt(Math.max(0, disc))
  const roots = sq < 1e-12
    ? [-b / (2 * a)]
    : [(-b - sq) / (2 * a), (-b + sq) / (2 * a)].sort((x, y) => x - y)
  return { var: v, roots }
}
function rootSetValues(raw) {
  const t = String(raw ?? '').trim().replace(/[\s$]/g, '')
  if (/^(?:方程)?(?:无实数根|没有实数根|无实数解|无解)$/.test(t)) {
    return { prefix: '', roots: [] }
  }
  if (t.includes('°') || t.includes('%')) return null
  const outerPrefix = (t.match(/^([a-zA-Z])(?:_?\d+|[₁₂])?=/) || [])[1] || ''
  const vs = canonicalValueSet(t)
  if (vs && vs.vals) {
    const roots = vs.vals.split('|').map(Number)
    if (roots.every(isFinite)) {
      return { prefix: vs.prefix || outerPrefix, roots: roots.sort((x, y) => x - y) }
    }
  }
  // x₁=1，x₂=2 逗号列举：每段都须带同一变量标号（防坐标 (1,2) 混入）
  const parts = t.split(/[,，;；]/)
  if (parts.length < 2) return null
  const roots = []
  let prefix = ''
  for (const part of parts) {
    const m = part.match(/^([a-zA-Z])(?:_?\d+|[₁₂])?=(.+)$/)
    if (!m) return null
    if (prefix && prefix !== m[1]) return null
    prefix = m[1]
    const c = canonicalOperand(m[2])
    if (!c || !c.startsWith('n:')) return null
    roots.push(Number(c.slice(2)))
  }
  return roots.every(isFinite)
    ? { prefix, roots: roots.sort((x, y) => x - y) } : null
}
function isQuadraticRootsEquivalent(studentAnswer, referenceAnswer) {
  // 单向：只认「学生给根集、参考存方程形态」。反向（参考是根、学生只写
  // 过程方程无最终解声明）是既有锁定的不放行口径（judgeService.test
  // solution-set never widens），不得借此通道判对。
  const eq = quadraticEquationRoots(referenceAnswer)
  if (!eq) return false
  const set = rootSetValues(studentAnswer)
  if (!set) return false
  if (set.prefix && set.prefix !== eq.var) return false
  if (eq.roots.length !== set.roots.length) return false
  return eq.roots.every((r, i) =>
    Math.abs(r - set.roots[i]) <= 1e-9 * Math.max(1, Math.abs(r)))
}


// ± 形态与「A或B」列举、特殊角三角比、下标写法等价（2026-12-17 排查）：
//   ±2 对 2或-2、sin30° 对 1/2、x₁=2 对 x1=2 此前一律判错。
// 同为「规范形相等 → 判对」窄通道：不同不短路，仍走原通道。
// ±/或通道只认纯数值操作数（百分号除外，50% 对 50 的形态闸不得绕过）；
// 三角比只认 0/30/45/60/90° 确切值且须带角度标记（无标记可能是弧度，不猜）。
function canonicalValueSet(raw) {
  let t = String(raw ?? '').trim().replace(/\\pm/gi, '±').replace(/[\s$]/g, '')
  if (!t || t.includes('%')) return null
  const prefixOf = (v) => (v.match(/^([a-zA-Z])(?:_?\d+)?=/) || [])[1] || ''
  const stripPrefix = (v) => v.replace(/^[a-zA-Z](?:_?\d+)?=/, '')
  const numOf = (v) => {
    const c = canonicalOperand(stripPrefix(v))
    if (!c || !c.startsWith('n:')) return null
    return c.slice(2)
  }
  const prefix = prefixOf(t)
  t = stripPrefix(t)
  if (t.startsWith('±')) {
    // ± 只绑紧跟的第一项：±2+1={3,-1}、±√5-2={√5-2,-√5-2}，此前整串
    // 求值再取正负读成 ±3/±(√5-2) 假判对（2026-12-20 排查）。按 ± 换
    // + / - 两支分别求值，±(2+1) 两支为 +(2+1)/-(2+1) 仍正确。
    const rest = t.slice(1)
    const vals = [numOf(`+${rest}`), numOf(`-${rest}`)]
    if (vals.some(v => v == null)) return null
    return { prefix, vals: [...new Set(vals)].sort().join('|') }
  }
  // 内含单个 ± 的纯数值合并写法（2026-12-20 排查）：2±1、-2±1、(2±√10)/2
  // 与「3或1」「1+√10/2或1-√10/2」是同一解集，此前纯数值支判错（符号支
  // 2±√2 走别的通道已通）。两支都须能算成纯数值，含字母/π 不进此通道。
  if ((t.match(/±/g) || []).length === 1 && !/或|和|[,，;；]/.test(t)) {
    const vals = [numOf(t.replace('±', '+')), numOf(t.replace('±', '-'))]
    if (vals.some(v => v == null)) return null
    return { prefix, vals: [...new Set(vals)].sort().join('|') }
  }
  if (/或|和/.test(t)) {
    const parts = t.split(/或|和/)
    if (parts.length !== 2) return null
    const vals = parts.map(numOf)
    if (vals.some(v => v == null)) return null
    const prefixes = [...new Set(parts.map(prefixOf).filter(Boolean))]
    if (prefixes.length > 1) return null
    return { prefix: prefixes[0] || '', vals: [...new Set(vals)].sort().join('|') }
  }
  const v = numOf(t)
  return v == null ? null : { prefix, vals: v }
}

const SPECIAL_TRIG_VALUES = {
  sin: { 0: 0, 30: 1 / 2, 45: Math.SQRT1_2, 60: Math.sqrt(3) / 2, 90: 1 },
  cos: { 0: 1, 30: Math.sqrt(3) / 2, 45: Math.SQRT1_2, 60: 1 / 2, 90: 0 },
  tan: { 0: 0, 30: Math.sqrt(3) / 3, 45: 1, 60: Math.sqrt(3) },
}
function canonicalTrigValue(raw) {
  const t = String(raw ?? '').trim().replace(/[\s$]/g, '').toLowerCase()
  const m = t.match(/^(sin|cos|tan)(²|\^2)?\(?(\d+(?:\.\d+)?)(?:°|度)\)?$/)
  if (!m) return null
  const v = SPECIAL_TRIG_VALUES[m[1]][Number(m[3])]
  if (v == null) return null
  const val = m[2] ? v * v : v
  return Math.round(val * 1e9) / 1e9
}
function canonicalNumericValue(raw) {
  const t = String(raw ?? '').trim()
  if (!t || t.includes('%') || t.includes('°')) return null
  const c = canonicalOperand(t.replace(/^[a-zA-Z]=/, ''))
  if (!c || !c.startsWith('n:')) return null
  const n = parseFloat(c.slice(2))
  return isFinite(n) ? Math.round(n * 1e9) / 1e9 : null
}

// 纯中文数字解析（2026-12-19 20:46 用户拍板放行：两百=200、一万=10000
// 互认，测过再上线）。只认整串规范写法：零一二两三四五六七八九十百千万亿
// + 点后逐位小数 + 负号。口语省位（一百二/一千二/二百五，省掉的位是
// 猜的）与连写数字（一二三）一律返回 null 不裁决，宁可留人工不猜。
// 「两」只作量级前数字（两百/两千/两万）或单独成数（两、两点五），
// 五十两/一百两里的「两」是质量单位，不得读成 52/102。
export function parseChineseNumeral(raw) {
  const t = String(raw ?? '').trim().replace(/[\s$]/g, '')
  if (!t) return null
  let sign = 1
  let body = t
  if (body.startsWith('负')) { sign = -1; body = body.slice(1) }
  if (!body) return null
  const DIGITS = { '零': 0, '〇': 0, '一': 1, '二': 2, '两': 2, '三': 3, '四': 4, '五': 5, '六': 6, '七': 7, '八': 8, '九': 9 }
  const SMALL = { '十': 10, '百': 100, '千': 1000 }
  const BIG = { '万': 1e4, '亿': 1e8 }
  let intPart = body
  let fracVal = 0
  const dotAt = body.indexOf('点')
  if (dotAt >= 0) {
    intPart = body.slice(0, dotAt)
    const frac = body.slice(dotAt + 1)
    if (!intPart || !frac || ![...frac].every(c => c in DIGITS)) return null
    fracVal = Number('0.' + [...frac].map(c => DIGITS[c]).join(''))
  }
  if (!intPart) return null
  const chars = [...intPart]
  let total = 0
  let section = 0
  let lastDigit = null
  let lastSmall = Infinity
  let lastBig = Infinity
  let afterZeroPlaceholder = false
  let sawUnit = false
  for (let i = 0; i < chars.length; i++) {
    const c = chars[i]
    if (c in DIGITS) {
      if (c === '两') {
        const next = chars[i + 1]
        const soleDigit = chars.length === 1
        if (!soleDigit && !['百', '千', '万', '亿'].includes(next)) return null
      }
      const d = DIGITS[c]
      if (lastDigit != null) {
        // 一千零五：零占位后可跟一位非零数字；其余连写数字不猜
        if (lastDigit === 0 && d > 0 && afterZeroPlaceholder) {
          lastDigit = d
          continue
        }
        return null
      }
      lastDigit = d
      if (d === 0 && sawUnit) afterZeroPlaceholder = true
      continue
    }
    if (c in SMALL) {
      const u = SMALL[c]
      if (u >= lastSmall) return null
      const d = lastDigit == null ? (u === 10 ? 1 : null) : lastDigit
      if (d == null || d === 0) return null
      section += d * u
      lastDigit = null
      lastSmall = u
      sawUnit = true
      afterZeroPlaceholder = false
      continue
    }
    if (c in BIG) {
      const u = BIG[c]
      if (u >= lastBig) return null
      const sectionTotal = section + (lastDigit ?? 0)
      if (sectionTotal === 0) return null
      total += sectionTotal * u
      section = 0
      lastDigit = null
      lastSmall = Infinity
      lastBig = u
      sawUnit = true
      afterZeroPlaceholder = false
      continue
    }
    return null
  }
  if (lastDigit != null) {
    // 一百二/一千二/二百五：末位数字紧跟百/千且无零占位，是口语省位
    // （120 还是 102 靠猜），不裁决；一千零五/二十三/十五是规范写法。
    if ((lastSmall === 100 || lastSmall === 1000) && !afterZeroPlaceholder) return null
    section += lastDigit
  }
  const value = sign * (total + section + fracVal)
  return Number.isFinite(value) ? Math.round(value * 1e9) / 1e9 : null
}

// 几何定义结论与定义等式互认（2026-12-20 12:00 轮排查）：OC平分∠AOB
// 对 ∠AOC=∠BOC / ∠AOC=∠AOB/2、M是AB的中点 对 AM=MB / AM=AB/2
// 此前全判错（M是线段AB的中点对 AB=2AM 还被散文结论闸转人工）。
// 窄口径：两侧都解析成同一角平分线/同一中点（顶点、平分射线、两边
// 或线段端点、中点字母全对上）才判对；对不上返回 null 走原通道，
// 不凭这一条判错（AM=MC 与 M 是 AB 中点并不矛盾）。
function geometryDefinitionKey(raw) {
  const t = String(raw ?? '').trim().replace(/[\s$]/g, '')
    .replace(/[−–—]/g, '-').replace(/＝/g, '=').replace(/[。.；;]$/g, '')
  let m = t.match(/^(?:射线)?([A-Z])([A-Z])(?:是|为)?∠([A-Z])([A-Z])([A-Z])的?(?:角)?平分线$/) ||
    t.match(/^(?:射线)?([A-Z])([A-Z])平分∠([A-Z])([A-Z])([A-Z])$/)
  if (m) {
    const [, v1, ray, s1, v2, s2] = m
    if (v1 !== v2 || ray === s1 || ray === s2 || s1 === s2) return null
    return `bis:${v1}:${ray}:${[s1, s2].sort().join('')}`
  }
  m = t.match(/^∠([A-Z])([A-Z])([A-Z])的?(?:角)?平分线(?:是|为)(?:射线)?([A-Z])([A-Z])$/)
  if (m) {
    const [, s1, v, s2, v1, ray] = m
    if (v1 !== v || ray === s1 || ray === s2 || s1 === s2) return null
    return `bis:${v}:${ray}:${[s1, s2].sort().join('')}`
  }
  // ∠AOC=∠BOC：两角同顶点、共用一条边，共用边即平分线
  m = t.match(/^∠([A-Z])([A-Z])([A-Z])=∠([A-Z])([A-Z])([A-Z])$/)
  if (m) {
    const [, a1, v1, a2, b1, v2, b2] = m
    if (v1 !== v2) return null
    const armsA = [a1, a2]; const armsB = [b1, b2]
    const shared = armsA.filter(x => armsB.includes(x))
    if (shared.length !== 1) return null
    const ray = shared[0]
    const sides = [armsA.find(x => x !== ray), armsB.find(x => x !== ray)]
    if (sides.includes(undefined) || sides[0] === sides[1]) return null
    return `bis:${v1}:${ray}:${sides.sort().join('')}`
  }
  // ∠AOC=∠AOB/2、∠AOC=1/2∠AOB、2∠AOC=∠AOB 及左右互换
  const halfForms = [
    /^∠([A-Z])([A-Z])([A-Z])=∠([A-Z])([A-Z])([A-Z])\/2$/,
    /^∠([A-Z])([A-Z])([A-Z])=(?:1\/2)∠([A-Z])([A-Z])([A-Z])$/,
    /^∠([A-Z])([A-Z])([A-Z])\/2=∠([A-Z])([A-Z])([A-Z])$/,
    /^(?:1\/2)∠([A-Z])([A-Z])([A-Z])=∠([A-Z])([A-Z])([A-Z])$/,
  ]
  for (const re of halfForms) {
    m = t.match(re)
    if (!m) continue
    // 前两式小角在左、整角在右；后两式相反，统一成小角/整角
    const swap = re === halfForms[2] || re === halfForms[3]
    const small = swap ? m.slice(4, 7) : m.slice(1, 4)
    const whole = swap ? m.slice(1, 4) : m.slice(4, 7)
    if (small[1] !== whole[1]) return null
    const ray = [small[0], small[2]].find(x => x !== whole[0] && x !== whole[2])
    const sideInSmall = [small[0], small[2]].find(x => x === whole[0] || x === whole[2])
    if (!ray || !sideInSmall || whole[0] === whole[2]) return null
    return `bis:${whole[1]}:${ray}:${[whole[0], whole[2]].sort().join('')}`
  }
  m = t.match(/^2∠([A-Z])([A-Z])([A-Z])=∠([A-Z])([A-Z])([A-Z])$/) ||
    t.match(/^∠([A-Z])([A-Z])([A-Z])=2∠([A-Z])([A-Z])([A-Z])$/)
  if (m) {
    const wholeFirst = t.startsWith('∠')
    const small = wholeFirst ? m.slice(4, 7) : m.slice(1, 4)
    const whole = wholeFirst ? m.slice(1, 4) : m.slice(4, 7)
    if (small[1] !== whole[1]) return null
    const ray = [small[0], small[2]].find(x => x !== whole[0] && x !== whole[2])
    const sideInSmall = [small[0], small[2]].find(x => x === whole[0] || x === whole[2])
    if (!ray || !sideInSmall || whole[0] === whole[2]) return null
    return `bis:${whole[1]}:${ray}:${[whole[0], whole[2]].sort().join('')}`
  }
  // 中点散文：M是AB的中点 / M是线段AB的中点 / AB的中点是M / 点M为AB中点
  m = t.match(/^(?:点)?([A-Z])(?:是|为)(?:线段)?([A-Z])([A-Z])的?中点$/) ||
    t.match(/^(?:线段)?([A-Z])([A-Z])的?中点(?:是|为)(?:点)?([A-Z])$/)
  if (m) {
    const isFirst = /^(?:点)?[A-Z](?:是|为)/.test(t)
    const mid = isFirst ? m[1] : m[3]
    const ends = isFirst ? [m[2], m[3]] : [m[1], m[2]]
    if (ends[0] === ends[1] || ends.includes(mid)) return null
    return `mid:${ends.sort().join('')}:${mid}`
  }
  // AM=MB：两线段共用中点字母，另两字母即端点
  m = t.match(/^([A-Z])([A-Z])=([A-Z])([A-Z])$/)
  if (m) {
    const left = [m[1], m[2]]; const right = [m[3], m[4]]
    const shared = left.filter(x => right.includes(x))
    if (shared.length !== 1) return null
    const mid = shared[0]
    const ends = [left.find(x => x !== mid), right.find(x => x !== mid)]
    if (ends.includes(undefined) || ends[0] === ends[1]) return null
    return `mid:${ends.sort().join('')}:${mid}`
  }
  // AM=AB/2、AM=1/2AB、AB=2AM、2AM=AB 及左右互换
  const midHalf = [
    /^([A-Z])([A-Z])=([A-Z])([A-Z])\/2$/,
    /^([A-Z])([A-Z])=(?:1\/2)([A-Z])([A-Z])$/,
    /^([A-Z])([A-Z])\/2=([A-Z])([A-Z])$/,
    /^(?:1\/2)([A-Z])([A-Z])=([A-Z])([A-Z])$/,
    /^([A-Z])([A-Z])=2([A-Z])([A-Z])$/,
    /^2([A-Z])([A-Z])=([A-Z])([A-Z])$/,
  ]
  for (let i = 0; i < midHalf.length; i++) {
    m = t.match(midHalf[i])
    if (!m) continue
    // i<2 半段在左整段在右；i>=2 整段在左半段在右（2AM=AB 半段带系数在左）
    const half = (i < 2 || i === 5) ? [m[1], m[2]] : [m[3], m[4]]
    const whole = (i < 2 || i === 5) ? [m[3], m[4]] : [m[1], m[2]]
    const mid = half.find(x => x !== whole[0] && x !== whole[1])
    const endInHalf = half.find(x => x === whole[0] || x === whole[1])
    if (!mid || !endInHalf || whole[0] === whole[1]) return null
    return `mid:${[...whole].sort().join('')}:${mid}`
  }
  return null
}

export function judgeAnswer(studentAnswer, referenceAnswer, questionType, options, context) {
  const rawAnswer = String(studentAnswer || '').trim()
  const hasAnswer = rawAnswer !== '' && rawAnswer !== '未作答'

  if (!hasAnswer) {
    return { isCorrect: null, unrecognized: true }
  }

  if (!referenceAnswer) {
    // No reference answer: mark as pending for manual review instead of assuming correct
    return { isCorrect: null, unrecognized: true }
  }

  // 参考答案本身无法自动核对（"证明略""见解析""答案不唯一"…）→ 判不出，交人工。
  // 必须在任何比对之前拦下：往下走只会得到一个没有依据的 true/false。
  if (isPlaceholderReference(referenceAnswer)) {
    return { isCorrect: null, unrecognized: true }
  }
  // 开放题闸门（2026-12-21）：题干要求「写出一个…」时参考只是合法解之一，
  // 与参考不一致不等于错。条件能验算（如一元二次方程构造）或与参考
  // （去掉「答案不唯一」尾注后）一致才判对，其余判不出转人工，绝不判错。
  const stem = context?.stem ?? context?.content ?? null
  if (isOpenEndedStem(stem)) {
    if (verifyQuadraticConstruction(rawAnswer, stem)) {
      return { isCorrect: true, unrecognized: false }
    }
    const norm = (v) => String(v ?? '').replace(/[（(]\s*答案不唯一\s*[）)]/g, '')
      .replace(/[\s$]/g, '').replace(/＝/g, '=').toLowerCase()
    if (norm(rawAnswer) && norm(rawAnswer) === norm(referenceAnswer)) {
      return { isCorrect: true, unrecognized: false }
    }
    return { isCorrect: null, unrecognized: true }
  }
  if (detectUnverifiableReference(referenceAnswer)) {
    return { isCorrect: null, unrecognized: true }
  }

  // 纯中文数字与阿拉伯数字互认（2026-12-19 20:46 用户拍板放行，此前
  // 两百对 200、一万对 10000 全判错）：两侧都是整串确切数值形态（纯数 /
  // 数+已知单位 / 标号=数 / 百分之X / X分之Y），且至少一侧是中文数字，
  // 才按数值裁决。标号须一致、单位须同量纲（一侧裸数一侧带单位不裁决，
  // 维持既有宽容口径）；解析不了的中文写法（口语省位等）不进此闸。
  {
    const CN_UNITS = {
      '毫米': ['len', 0.1], '厘米': ['len', 1], '分米': ['len', 10], '米': ['len', 100],
      '千米': ['len', 100000], '公里': ['len', 100000],
      '平方厘米': ['area', 1], '平方分米': ['area', 100], '平方米': ['area', 10000],
      '平方千米': ['area', 1e10], '平方公里': ['area', 1e10], '公顷': ['area', 1e8],
      '立方厘米': ['vol', 1], '毫升': ['vol', 1], '立方分米': ['vol', 1000],
      '升': ['vol', 1000], '立方米': ['vol', 1e6],
      '克': ['mass', 1], '千克': ['mass', 1000], '公斤': ['mass', 1000],
      '斤': ['mass', 500], '两': ['mass', 50], '吨': ['mass', 1e6],
      '秒': ['time', 1], '分钟': ['time', 60], '小时': ['time', 3600], '天': ['time', 86400],
      '元': ['money', 100], '角': ['money', 10], '分': ['money', 1],
      '度': ['angle', 1], '°': ['angle', 1],
    }
    const valueForm = (v) => {
      let t = String(v ?? '').trim().replace(/[\s$]/g, '').replace(/＝/g, '=').replace(/[−－]/g, '-')
      let label = null
      const lm = t.match(/^([A-Za-z]{1,3}(?:_\d+|[₀-₉]+)?)=(.+)$/)
      if (lm) { label = lm[1]; t = lm[2] }
      let m = t.match(/^百分之(.+)$/)
      if (m) {
        const n = parseChineseNumeral(m[1])
        return n == null ? null : { label, cn: true, dim: null, base: n / 100 }
      }
      m = t.match(/^(.+)分之(.+)$/)
      if (m) {
        const den = parseChineseNumeral(m[1]); const num = parseChineseNumeral(m[2])
        return den == null || num == null || den === 0
          ? null : { label, cn: true, dim: null, base: num / den }
      }
      m = t.match(/^(负?[零〇一二两三四五六七八九十百千万亿点]+)(.*)$/)
      if (m) {
        let n = parseChineseNumeral(m[1])
        let suffix = m[2]
        // 五十两/一百两：末尾「两」是质量单位不是数字位，退一位重读
        if (n == null && m[1].length > 1 && m[1].endsWith('两')) {
          n = parseChineseNumeral(m[1].slice(0, -1))
          suffix = '两' + m[2]
        }
        if (n == null) return null
        if (!suffix) return { label, cn: true, dim: null, base: n }
        const u = CN_UNITS[suffix]
        if (u) return { label, cn: true, dim: u[0], base: n * u[1] }
        // 量词尾巴（五个人/三道题）：同量词才可比，量词不同不裁决
        if (/^(?:个月|星期|年|月|周|[个只人次道题本张条块瓶盒袋双对套组班年级岁])$/.test(suffix)) {
          return { label, cn: true, dim: `count:${suffix}`, base: n }
        }
        if (suffix === '个人') return { label, cn: true, dim: 'count:人', base: n }
        return null
      }
      m = t.match(/^(-?\d[\d,]*(?:\.\d+)?(?:\/\d+(?:\.\d+)?)?)(%|.*)$/)
      if (m) {
        const [a, b] = m[1].replace(/,/g, '').split('/')
        let n = b ? Number(a) / Number(b) : Number(a)
        if (!Number.isFinite(n)) return null
        if (m[2] === '%') return { label, cn: false, dim: null, base: n / 100 }
        if (!m[2]) return { label, cn: false, dim: null, base: n }
        const u = CN_UNITS[m[2]]
        if (u) return { label, cn: false, dim: u[0], base: n * u[1] }
        if (/^(?:个月|星期|年|月|周|[个只人次道题本张条块瓶盒袋双对套组班年级岁])$/.test(m[2])) {
          return { label, cn: false, dim: `count:${m[2]}`, base: n }
        }
        if (m[2] === '个人') return { label, cn: false, dim: 'count:人', base: n }
        return null
      }
      return null
    }
    const sF = valueForm(studentAnswer); const rF = valueForm(referenceAnswer)
    if (sF && rF && (sF.cn || rF.cn) && sF.label === rF.label &&
        sF.dim === rF.dim) {
      return { isCorrect: Math.abs(sF.base - rF.base) < 1e-9, unrecognized: false }
    }
  }

  // 学生用中文叙述写几何结论、参考用等式（2026-10-10，全库 82859a8c）：
  //   参考 "AD²=AF·AB"   —— 判等层完全可核对
  //   学生 "∴ 线段AD是线段AF、AB的比例中项" —— 与该等式等价（比例中项定义）
  // 但判等层无法验证「等式 ⇔ 中文结论」这个几何等价：写等式判对、写中文判错，
  // 而**正确的中文结论与错误的中文结论同样无法区分**（把比例中项的对象写反
  // 也是一句读得通的中文）。这正是「判不出」而非「判错」的定义。
  //
  // 判据要求两侧形态互补且都极窄：
  //   · 参考是**纯等式**（无中文叙述、无"即"字解释）
  //   · 学生答案里出现「是线段…的比例中项」这类中文结论
  // 缺任一条都不生效；学生若写纯等式（与参考逐字相同）仍走原通道判对。
  // 几何定义结论与定义等式确凿等价（角平分线/中点，见
  // geometryDefinitionKey）：须在散文结论闸之前，定义等式可核对，
  // 不是无法验证的中文结论。只判对，对不上走原通道。
  {
    const sGeoDef = geometryDefinitionKey(studentAnswer)
    if (sGeoDef && sGeoDef === geometryDefinitionKey(referenceAnswer)) {
      return { isCorrect: true, unrecognized: false }
    }
  }

  // 百分点与 % 不是一回事（2026-12-20 12:00 轮排查）：增加了5个百分点
  // 对 增加了5%、5个百分点 对 5% 此前数字袋假判对。两侧一为百分点、
  // 一为 % 且去掉该词后其余逐字相同，确凿判错。
  {
    const ppCore = (v) => String(v ?? '').trim().replace(/[\s$]/g, '')
      .replace(/个百分点$/, '').replace(/百分点$/, '')
    const pctCore = (v) => String(v ?? '').trim().replace(/[\s$]/g, '')
      .replace(/%$/, '')
    const sRaw = String(studentAnswer ?? ''); const rRaw = String(referenceAnswer ?? '')
    if ((sRaw.includes('百分点') && rRaw.includes('%') && !rRaw.includes('百分点') &&
         ppCore(sRaw) === pctCore(rRaw)) ||
        (rRaw.includes('百分点') && sRaw.includes('%') && !sRaw.includes('百分点') &&
         ppCore(rRaw) === pctCore(sRaw))) {
      return { isCorrect: false, unrecognized: false }
    }
  }

  // 百分数比较/到与了/序数与数量/前后/量名标签假判对窄拦 +
  // 半价折扣/半年/角的分类/坐标轴方程/绝对值方程解集/一刻钟表
  // 假判错互认（2026-12-20 14:00 轮探针）：形态确凿才裁决。
  {
    const clean = (v) => String(v ?? '').trim().replace(/[\s$]/g, '').replace(/＝/g, '=')
    const sT = clean(studentAnswer); const rT = clean(referenceAnswer)
    // 甲比乙多5% 对 乙比甲少5%（百分数基准不同，不等价）、
    // 甲比乙多5% 对 甲比乙少5% 此前数字袋假判对；绝对量互换
    // （甲比乙多5 对 乙比甲少5）等价，不在此拦。
    const pctCmp = (t) => {
      const m = t.match(/^(.{1,8}?)比(.{1,8}?)(多|少)(\d+(?:\.\d+)?)%$/)
      return m ? { a: m[1], b: m[2], dir: m[3], pct: Number(m[4]) } : null
    }
    const sPc = pctCmp(sT); const rPc = pctCmp(rT)
    if (sPc && rPc && sPc.pct > 0 && sPc.a !== sPc.b &&
        ((sPc.a === rPc.a && sPc.b === rPc.b && sPc.dir !== rPc.dir) ||
         (sPc.a === rPc.b && sPc.b === rPc.a))) {
      return { isCorrect: false, unrecognized: false }
    }
    // 上升到5℃ 对 上升了5℃：到=终值、了=增量，同动词同数同单位判错。
    const toLe = (t) => {
      const m = t.match(/^(上升|下降|增加|减少|提高|降低|增长)(到|了)(-?\d+(?:\.\d+)?)(℃|度|%|元|米|厘米|千克|克|人|个)?$/)
      return m ? { verb: m[1], kind: m[2], num: m[3], unit: m[4] || '' } : null
    }
    const sTl = toLe(sT); const rTl = toLe(rT)
    if (sTl && rTl && sTl.verb === rTl.verb && sTl.num === rTl.num &&
        sTl.unit === rTl.unit && sTl.kind !== rTl.kind) {
      return { isCorrect: false, unrecognized: false }
    }
    // 第5天 对 5天（序数≠数量）、5天后 对 5天前（方向相反）判错。
    const ordQty = (t) => {
      const m = t.match(/^(第)?(\d+)(天|次|个|题|名|组|排|列|行|页|章|节|年|月|周|小时|分钟|秒)$/)
      return m ? { ord: !!m[1], num: m[2], unit: m[3] } : null
    }
    const sOq = ordQty(sT); const rOq = ordQty(rT)
    if (sOq && rOq && sOq.num === rOq.num && sOq.unit === rOq.unit && sOq.ord !== rOq.ord) {
      return { isCorrect: false, unrecognized: false }
    }
    const foreAft = (t) => {
      const m = t.match(/^(\d+(?:\.\d+)?)(天|小时|分钟|秒|年|月|周)(前|后)$/)
      return m ? { num: m[1], unit: m[2], dir: m[3] } : null
    }
    const sFa = foreAft(sT); const rFa = foreAft(rT)
    if (sFa && rFa && sFa.num === rFa.num && sFa.unit === rFa.unit && sFa.dir !== rFa.dir) {
      return { isCorrect: false, unrecognized: false }
    }
    // 量名标签不同同值假判对：x的系数是3 对 x的次数是3、
    // 常数项是5 对 一次项系数是5、与x轴交点 对 与y轴交点。
    const termLabel = (t) => {
      const m = t.match(/^([a-zA-Z]的)?(常数项|一次项系数|二次项系数|三次项系数|系数|次数|指数|底数)(?:是|为)?(-?\d+(?:\.\d+)?(?:\/\d+(?:\.\d+)?)?)$/)
      return m ? { prefix: m[1] || '', label: m[2], val: m[3] } : null
    }
    const sTerm = termLabel(sT); const rTerm = termLabel(rT)
    if (sTerm && rTerm && sTerm.prefix === rTerm.prefix &&
        sTerm.label !== rTerm.label && sTerm.val === rTerm.val) {
      return { isCorrect: false, unrecognized: false }
    }
    const axisPoint = (t) => {
      const m = t.match(/^与([xy])轴(?:的)?交点(?:是|为)?(.+)$/)
      return m ? { axis: m[1], rest: m[2] } : null
    }
    const sAp = axisPoint(sT); const rAp = axisPoint(rT)
    if (sAp && rAp && sAp.axis !== rAp.axis && sAp.rest === rAp.rest) {
      return { isCorrect: false, unrecognized: false }
    }
    // 半价=五折、打八折=降价20%：折扣形态按现价占比裁决，
    // 至少一侧是半价/降价形态（纯折数互比已通，不重复裁决）。
    const CN_DIGIT = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 }
    const discount = (t) => {
      if (t === '半价') return { val: 0.5, special: true }
      let m = t.match(/^降价(\d+(?:\.\d+)?)%$/)
      if (m) return { val: 1 - Number(m[1]) / 100, special: true }
      m = t.match(/^降价百分之(.+)$/)
      if (m) { const n = parseChineseNumeral(m[1]); return n == null ? null : { val: 1 - n / 100, special: true } }
      m = t.match(/^(?:打)?([一二三四五六七八九])([一二三四五六七八九])?折$/)
      if (m) return { val: (CN_DIGIT[m[1]] + (m[2] ? CN_DIGIT[m[2]] / 10 : 0)) / 10, special: false }
      m = t.match(/^(\d+(?:\.\d+)?)%$/)
      if (m) return { val: Number(m[1]) / 100, special: false }
      m = t.match(/^(0\.\d+)$/)
      if (m) return { val: Number(m[1]), special: false }
      return null
    }
    const sDisc = discount(sT); const rDisc = discount(rT)
    if (sDisc && rDisc && (sDisc.special || rDisc.special)) {
      return { isCorrect: Math.abs(sDisc.val - rDisc.val) < 1e-9, unrecognized: false }
    }
    // 半年=6个月（一年半=18个月已通，漏的是裸半年）。
    const monthDur = (t) => {
      if (t === '半年') return { months: 6, half: true }
      let m = t.match(/^(\d+)年半$/)
      if (m) return { months: Number(m[1]) * 12 + 6, half: true }
      m = t.match(/^(\d+)年$/)
      if (m) return { months: Number(m[1]) * 12, half: false }
      m = t.match(/^(\d+)个?月$/)
      if (m) return { months: Number(m[1]), half: false }
      return null
    }
    const sDur = monthDur(sT); const rDur = monthDur(rT)
    if (sDur && rDur && (sDur.half || rDur.half)) {
      return { isCorrect: sDur.months === rDur.months, unrecognized: false }
    }
    // 角的分类与范围/等式：α是钝角 对 90°<α<180°、α是直角 对 α=90°。
    const angleClass = (t) => {
      let m = t.match(/^([αβγθ]|[A-Z]|∠[A-Z]{1,3})是(锐角|直角|钝角|平角|周角)$/)
      if (m) return { var: m[1], cls: m[2] }
      m = t.match(/^(-?\d+)°<([αβγθ]|[A-Z]|∠[A-Z]{1,3})<(-?\d+)°$/)
      if (m) {
        const lo = Number(m[1]); const hi = Number(m[3])
        const cls = lo === 0 && hi === 90 ? '锐角' : lo === 90 && hi === 180 ? '钝角' : null
        return cls ? { var: m[2], cls } : null
      }
      m = t.match(/^([αβγθ]|[A-Z]|∠[A-Z]{1,3})=(\d+)°$/)
      if (m) {
        const cls = { 90: '直角', 180: '平角', 360: '周角' }[Number(m[2])]
        return cls ? { var: m[1], cls } : null
      }
      return null
    }
    const sAc = angleClass(sT); const rAc = angleClass(rT)
    if (sAc && rAc && sAc.var === rAc.var &&
        (sT.includes('是') || rT.includes('是'))) {
      return { isCorrect: sAc.cls === rAc.cls, unrecognized: false }
    }
    // 坐标轴与方程：x轴 对 y=0、y轴 对 x=0 判对（x轴 对 x=0 维持判错）。
    const axisEq = (t) => {
      const m = t.match(/^(?:直线)?(x轴|y轴|y=0|x=0)$/)
      return m ? { x: m[1] === 'x轴' || m[1] === 'y=0' } : null
    }
    const sAx = axisEq(sT); const rAx = axisEq(rT)
    if (sAx && rAx && (sT.includes('轴') || rT.includes('轴'))) {
      return { isCorrect: sAx.x === rAx.x, unrecognized: false }
    }
    // 绝对值方程解集：|x-1|=2 对 x=3或x=-1、|x+1|=2 对 x=1或x=-3。
    const absEq = (t) => {
      const m = t.match(/^\|([a-zA-Z])([+-]\d+(?:\.\d+)?)?\|=(\d+(?:\.\d+)?)$/)
      if (!m) return null
      const center = m[2] ? -Number(m[2]) : 0
      const dist = Number(m[3])
      return { var: m[1], sols: dist === 0 ? [center] : [center - dist, center + dist] }
    }
    const rootList = (t) => {
      const parts = t.split('或')
      if (parts.length < 1 || parts.length > 2) return null
      const items = parts.map(p => {
        const m = p.match(/^([a-zA-Z])=(-?\d+(?:\.\d+)?)$/)
        return m ? { var: m[1], val: Number(m[2]) } : null
      })
      if (items.some(x => !x) || items.some(x => x.var !== items[0].var)) return null
      return { var: items[0].var, sols: items.map(x => x.val) }
    }
    const sAbs = absEq(sT); const rAbs = absEq(rT)
    const sRoots = rootList(sT); const rRoots = rootList(rT)
    const absPair = sAbs && rRoots ? [sAbs, rRoots] : rAbs && sRoots ? [rAbs, sRoots] : null
    if (absPair && absPair[0].var === absPair[1].var) {
      const a = [...absPair[0].sols].sort((x, y) => x - y)
      const b = [...absPair[1].sols].sort((x, y) => x - y)
      return {
        isCorrect: a.length === b.length && a.every((v, i) => Math.abs(v - b[i]) < 1e-9),
        unrecognized: false,
      }
    }
    // 一刻钟表：8点一刻=8:15、差一刻8点=7:45、9点三刻=9:45。
    const clockTime = (t) => {
      let m = t.match(/^(\d{1,2})点(一刻|三刻)$/)
      if (m) return { mins: Number(m[1]) * 60 + (m[2] === '一刻' ? 15 : 45), special: true }
      m = t.match(/^差一刻(\d{1,2})点$/)
      if (m) return { mins: Number(m[1]) * 60 - 15, special: true }
      m = t.match(/^(\d{1,2}):(\d{2})$/)
      if (m) return { mins: Number(m[1]) * 60 + Number(m[2]), special: false }
      return null
    }
    const sClock = clockTime(sT); const rClock = clockTime(rT)
    if (sClock && rClock && (sClock.special || rClock.special)) {
      return { isCorrect: sClock.mins === rClock.mins, unrecognized: false }
    }
  }

  // 奇偶/∈∉/余角补角/货币/平移方向/路程位移假判对窄拦 +
  // 分数单位量/度电中文数/节日日期/英文数词/打/万分之/字母比式
  // 假判错互认（2026-12-20 16:00 轮探针）：形态确凿才裁决。
  // 注：2x=4 对 x=2 是既有锁定等价口径，不在此改；8时 对 8小时
  // 方向有歧义（小学「时」亦作时长单位），只拦参考为时刻、
  // 学生写成时长的一向。
  {
    const clean = (v) => String(v ?? '').trim().replace(/[\s]/g, '').replace(/＝/g, '=')
    const sT = clean(studentAnswer); const rT = clean(referenceAnswer)
    // 5是奇数 对 5是偶数（裸奇数/偶数已判错，带数带「是」此前数字袋判对）。
    const parity = (t) => {
      const m = t.match(/^(\d+)是(奇数|偶数)$/)
      return m ? { num: m[1], label: m[2] } : null
    }
    const sPar = parity(sT); const rPar = parity(rT)
    if (sPar && rPar && sPar.num === rPar.num && sPar.label !== rPar.label) {
      return { isCorrect: false, unrecognized: false }
    }
    // 2∈A 对 2∉A 此前判对（x∈R 对 x∉R 已判错，数字元素漏拦）。
    const member = (t) => {
      const m = t.match(/^(.{1,6})(∈|∉)(.{1,6})$/)
      return m ? { left: m[1], sym: m[2], right: m[3] } : null
    }
    const sMem = member(sT); const rMem = member(rT)
    if (sMem && rMem && sMem.left === rMem.left && sMem.right === rMem.right &&
        sMem.sym !== rMem.sym) {
      return { isCorrect: false, unrecognized: false }
    }
    // ∠B的余角为60° 对 ∠B的补角为60° 此前判对（裸余角是30°已判错）。
    const supComp = (t) => {
      const m = t.match(/^(∠[A-Z]{1,3}的)?(余角|补角)(?:是|为)(.+)$/)
      return m ? { prefix: m[1] || '', label: m[2], rest: m[3] } : null
    }
    const sSc = supComp(sT); const rSc = supComp(rT)
    if (sSc && rSc && sSc.prefix === rSc.prefix && sSc.label !== rSc.label &&
        sSc.rest === rSc.rest) {
      return { isCorrect: false, unrecognized: false }
    }
    // 参考是时刻（8时/8时30分）、学生写时长（8小时/8小时30分）判错；
    // 反向（参考时长、学生写N时）有小学时长用法歧义，不拦。
    const clockForm = rT.match(/^(\d{1,2})时(?:(\d{1,2})分)?$/)
    const durForm = sT.match(/^(\d+)小时(?:(\d+)分(?:钟)?)?$/)
    if (clockForm && durForm && Number(clockForm[1]) === Number(durForm[1]) &&
        Number(clockForm[2] || 0) === Number(durForm[2] || 0)) {
      return { isCorrect: false, unrecognized: false }
    }
    // 货币不同种同额假判对：¥5 对 $5、€5 对 £5、5美元 对 5欧元。
    // clean 保留 $¥€£（上游 clean 会剥 $，故本块自备）。
    const curSym = (t) => {
      const m = t.match(/^([¥$€£])(\d+(?:\.\d+)?)$/)
      return m ? { sym: m[1], num: m[2] } : null
    }
    const sCur = curSym(sT); const rCur = curSym(rT)
    if (sCur && rCur && sCur.num === rCur.num && sCur.sym !== rCur.sym) {
      return { isCorrect: false, unrecognized: false }
    }
    const curName = (t) => {
      const m = t.match(/^(\d+(?:\.\d+)?)(美元|欧元|英镑|日元|韩元|人民币|港币|澳元|加元)$/)
      return m ? { num: m[1], name: m[2] } : null
    }
    const sCn = curName(sT); const rCn = curName(rT)
    if (sCn && rCn && sCn.num === rCn.num && sCn.name !== rCn.name) {
      return { isCorrect: false, unrecognized: false }
    }
    // 左移/上移短式方向相反此前判对（向左平移长式已判错）。
    const shift = (t) => {
      const m = t.match(/^(?:向)?(左|右|上|下)(?:平移|移)(\d+(?:\.\d+)?)(?:个单位)?$/)
      return m ? { dir: m[1], num: m[2] } : null
    }
    const sSh = shift(sT); const rSh = shift(rT)
    if (sSh && rSh && sSh.num === rSh.num && sSh.dir !== rSh.dir) {
      return { isCorrect: false, unrecognized: false }
    }
    // 路程是10米 对 位移是10米 此前判对（物理量名不同）。
    const distLabel = (t) => {
      const m = t.match(/^(路程|位移)(?:是|为)?(.+)$/)
      return m ? { label: m[1], rest: m[2] } : null
    }
    const sDl = distLabel(sT); const rDl = distLabel(rT)
    if (sDl && rDl && sDl.label !== rDl.label && sDl.rest === rDl.rest) {
      return { isCorrect: false, unrecognized: false }
    }
    // 分数单位量：3/4小时=45分钟、3/4千克=750克、1/2天=12小时此前判错
    // （1/2米=50厘米已通）。至少一侧分数形态才裁决，不覆盖既有单位逻辑。
    const UNIT_FACTOR = {
      天: ['time', 86400], 周: ['time', 604800], 小时: ['time', 3600],
      分钟: ['time', 60], 分: ['time', 60], 秒: ['time', 1],
      吨: ['mass', 1e6], 千克: ['mass', 1000], 克: ['mass', 1],
      千米: ['len', 1000], 米: ['len', 1], 厘米: ['len', 0.01], 毫米: ['len', 0.001],
      升: ['vol', 1000], 毫升: ['vol', 1],
    }
    const quantity = (t) => {
      let m = t.match(/^(\d+)\/(\d+)(小时|分钟|千克|千米|厘米|毫米|毫升|天|周|分|秒|吨|克|米|升)$/)
      if (m && Number(m[2]) !== 0) {
        const [dim, f] = UNIT_FACTOR[m[3]]
        return { dim, val: Number(m[1]) / Number(m[2]) * f, frac: true }
      }
      m = t.match(/^(\d+(?:\.\d+)?)(小时|分钟|千克|千米|厘米|毫米|毫升|天|周|分|秒|吨|克|米|升)$/)
      if (m) {
        const [dim, f] = UNIT_FACTOR[m[2]]
        return { dim, val: Number(m[1]) * f, frac: false }
      }
      return null
    }
    const sQ = quantity(sT); const rQ = quantity(rT)
    if (sQ && rQ && sQ.dim === rQ.dim && (sQ.frac || rQ.frac)) {
      return { isCorrect: Math.abs(sQ.val - rQ.val) < 1e-9, unrecognized: false }
    }
    // 一度电=1kWh 此前判错（2度电已通，漏中文数词）。
    const kwh = (t) => {
      let m = t.match(/^([一二两三四五六七八九十]+)度电$/)
      if (m) { const n = parseChineseNumeral(m[1]); return n == null ? null : { val: n, cn: true } }
      m = t.match(/^(\d+(?:\.\d+)?)(?:kWh|千瓦时|度电)$/)
      if (m) return { val: Number(m[1]), cn: false }
      return null
    }
    const sKw = kwh(sT); const rKw = kwh(rT)
    if (sKw && rKw && (sKw.cn || rKw.cn)) {
      return { isCorrect: sKw.val === rKw.val, unrecognized: false }
    }
    // 节日与日期互认：元旦=1月1日、国庆节=10月1日等此前判错。
    const FESTIVAL = {
      元旦: '1月1日', 情人节: '2月14日', 妇女节: '3月8日', 植树节: '3月12日',
      劳动节: '5月1日', 青年节: '5月4日', 儿童节: '6月1日', 建军节: '8月1日',
      教师节: '9月10日', 国庆节: '10月1日', 圣诞节: '12月25日',
    }
    const festPair = FESTIVAL[sT] && /^\d+月\d+日$/.test(rT) ? [FESTIVAL[sT], rT]
      : FESTIVAL[rT] && /^\d+月\d+日$/.test(sT) ? [FESTIVAL[rT], sT] : null
    if (festPair) {
      return { isCorrect: festPair[0] === festPair[1], unrecognized: false }
    }
    // 英文数词与数字互认：twenty=20、twenty-one=21、a dozen=12此前判错。
    const EN_ONES = {
      zero: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7,
      eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12, thirteen: 13,
      fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19,
    }
    const EN_TENS = {
      twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90,
    }
    const enNumber = (t) => {
      // 数词短语靠空格分词（one hundred），不能用已剥空格的 sT/rT。
      const low = String(t ?? '').trim().toLowerCase().replace(/\s+/g, ' ')
      if (low === 'a dozen' || low === 'dozen') return 12
      const words = low.replace(/-/g, ' ').split(' ').filter(Boolean)
      if (!words.length || words.length > 4) return null
      let total = 0; let current = 0; let saw = false
      for (const w of words) {
        if (w in EN_ONES) { current += EN_ONES[w]; saw = true }
        else if (w in EN_TENS) { current += EN_TENS[w]; saw = true }
        else if (w === 'hundred' && current > 0) { current *= 100; saw = true }
        else if (w === 'thousand' && current > 0) { total += current * 1000; current = 0; saw = true }
        else if (w === 'and' && saw) { /* one hundred and five */ }
        else return null
      }
      return saw ? total + current : null
    }
    const plainNum = (t) => {
      const m = t.match(/^(-?\d+(?:\.\d+)?)(?:个|只|元|人)?$/)
      return m ? Number(m[1]) : null
    }
    const sEn = enNumber(studentAnswer); const rEn = enNumber(referenceAnswer)
    const sPn = plainNum(sT); const rPn = plainNum(rT)
    if (sEn != null && rPn != null) return { isCorrect: sEn === rPn, unrecognized: false }
    if (rEn != null && sPn != null) return { isCorrect: rEn === sPn, unrecognized: false }
    // 打（dozen）中文数：一打=12、两打=24、半打=6此前判错。
    const dozen = (t) => {
      if (t === '半打') return 6
      const m = t.match(/^([一二两三四五六七八九十]+)打$/)
      if (!m) return null
      const n = parseChineseNumeral(m[1])
      return n == null ? null : n * 12
    }
    const sDz = dozen(sT); const rDz = dozen(rT)
    if (sDz != null && rPn != null) return { isCorrect: sDz === rPn, unrecognized: false }
    if (rDz != null && sPn != null) return { isCorrect: rDz === sPn, unrecognized: false }
    // 万分之五=0.05%=0.0005 此前判错（千分之已通）。
    const perMyriad = (t) => {
      const m = t.match(/^万分之(.+)$/)
      if (!m) return null
      const n = /^\d+(?:\.\d+)?$/.test(m[1]) ? Number(m[1]) : parseChineseNumeral(m[1])
      return n == null ? null : n / 10000
    }
    const pctOrNum = (t) => {
      let m = t.match(/^(-?\d+(?:\.\d+)?)%$/)
      if (m) return Number(m[1]) / 100
      m = t.match(/^(-?\d+(?:\.\d+)?)$/)
      return m ? Number(m[1]) : null
    }
    const sPm = perMyriad(sT); const rPm = perMyriad(rT)
    const sPct = pctOrNum(sT); const rPct = pctOrNum(rT)
    if (sPm != null && rPct != null) {
      return { isCorrect: Math.abs(sPm - rPct) < 1e-12, unrecognized: false }
    }
    if (rPm != null && sPct != null) {
      return { isCorrect: Math.abs(rPm - sPct) < 1e-12, unrecognized: false }
    }
    // 字母比式与分式：a:b 对 a/b 此前判错（数字2:3 对 2/3已通）；
    // 顺序互换判错。
    const letterRatio = (t) => {
      const m = t.match(/^([a-zA-Z]):([a-zA-Z])$/)
      return m ? [m[1], m[2]] : null
    }
    const letterFrac = (t) => {
      const m = t.match(/^([a-zA-Z])\/([a-zA-Z])$/)
      return m ? [m[1], m[2]] : null
    }
    const ratioFracPair = letterRatio(sT) && letterFrac(rT) ? [letterRatio(sT), letterFrac(rT)]
      : letterRatio(rT) && letterFrac(sT) ? [letterRatio(rT), letterFrac(sT)] : null
    if (ratioFracPair) {
      const [ratio, frac] = ratioFracPair
      return { isCorrect: ratio[0] === frac[0] && ratio[1] === frac[1], unrecognized: false }
    }
  }

  // 公因数/公倍数、溶质/溶剂/溶液、边长/周长、坡度/坡角、图上/实际
  // 距离与同数异单位假判对窄拦 + 非负非正/pH/英文序数/阶乘/同义术语
  // 假判错互认（2026-12-20 18:00 轮探针）：形态确凿才裁决。
  // 注：质因数对因数是更具体说法、折扣对降价说法有歧义、x₁/x₂
  // 互换是同一组根，均不拦；一亩/一盏茶/一学期是近似或不定长，不放行。
  {
    const clean = (v) => String(v ?? '').trim().replace(/[\s]/g, '').replace(/＝/g, '=')
    const sT = clean(studentAnswer); const rT = clean(referenceAnswer)
    // 同值异量名：公因数是6 对 公倍数是6、溶质质量是5g 对 溶液质量是5g、
    // 边长是5 对 周长是5、坡度是1:2 对 坡角是1:2、图上距离1cm 对
    // 实际距离1cm 此前判对。标签须两侧都在表内且不同、余部全同才判错；
    // 同义标签（公因数/公约数、平均数/算术平均数）先归一，不误拦。
    const LABEL_ALIAS = { 公约数: '公因数', 最大公约数: '最大公因数', 算术平均数: '平均数' }
    const LABELS = [
      '最大公因数', '最小公倍数', '公因数', '公倍数', '公约数', '最大公约数',
      '溶质质量', '溶剂质量', '溶液质量', '溶质', '溶剂', '溶液',
      '边长', '周长', '坡度', '坡角', '图上距离', '实际距离',
      '算术平均数', '平均数',
    ]
    const labeled = (t) => {
      for (const label of LABELS) {
        if (t.startsWith(label)) {
          const rest = t.slice(label.length).replace(/^(?:是|为|=|:|：)/, '')
          if (rest) return { label: LABEL_ALIAS[label] || label, rest }
        }
      }
      return null
    }
    const sLab = labeled(sT); const rLab = labeled(rT)
    if (sLab && rLab && sLab.label !== rLab.label && sLab.rest === rLab.rest) {
      return { isCorrect: false, unrecognized: false }
    }
    // 同数异单位：5N 对 5Pa、5℃ 对 5K、5mol 对 5g 此前判对
    // （5A 对 5V、5J 对 5W 已判错）。同义单位先归一（千克=kg、米=m、
    // 分钟=min、升=L、平方米=m²、℃=°C），归一后仍不同且数值相同判错；
    // 数值不同不裁决（5000g=5kg、0℃=273.15K 等换算留给既有逻辑）。
    const UNIT_ALIAS = {
      千克: 'kg', 克: 'g', 毫克: 'mg', 吨: 't', 千米: 'km', 米: 'm',
      厘米: 'cm', 毫米: 'mm', 分钟: 'min', 小时: 'h', 秒: 's',
      升: 'L', 毫升: 'mL', 平方米: 'm²', 平方厘米: 'cm²', 立方米: 'm³',
      '°C': '℃', 摄氏度: '℃',
    }
    const KNOWN_UNITS = new Set([
      'kg', 'g', 'mg', 't', 'km', 'm', 'cm', 'mm', 'min', 'h', 's',
      'L', 'mL', 'm²', 'cm²', 'm³', 'cm³', 'N', 'Pa', 'W', 'J', 'V',
      'A', 'Ω', 'Hz', 'K', '℃', 'mol', 'km/h', 'm/s', '元', '角',
      ...Object.keys(UNIT_ALIAS),
    ])
    const unitQuantity = (t) => {
      const m = t.match(/^(-?\d+(?:\.\d+)?)(.+)$/)
      if (!m || !KNOWN_UNITS.has(m[2])) return null
      return { num: Number(m[1]), unit: UNIT_ALIAS[m[2]] || m[2] }
    }
    const sUq = unitQuantity(sT); const rUq = unitQuantity(rT)
    if (sUq && rUq && sUq.num === rUq.num && sUq.unit !== rUq.unit) {
      return { isCorrect: false, unrecognized: false }
    }
    // 同义术语整串互认：质数=素数、互质=互素、平均数=算术平均数、
    // 最大公因数=最大公约数、公因数=公约数此前部分判错。
    const SYNONYMS = [
      ['质数', '素数'], ['互质', '互素'], ['平均数', '算术平均数'],
      ['最大公因数', '最大公约数'], ['公因数', '公约数'],
    ]
    for (const [x, y] of SYNONYMS) {
      if ((sT === x && rT === y) || (sT === y && rT === x)) {
        return { isCorrect: true, unrecognized: false }
      }
    }
    // 数的分类与不等式/定义短语：非负数 对 ≥0/x≥0/大于等于0的数、
    // 非正数、正数、负数同理；钝角/互余/互补/等边/等腰/直角三角形
    // 的标准定义短语整串互认。锐角「小于90°的角」不完整，不放行。
    const DEFINITIONS = {
      非负数: ['≥0', 'x≥0', '大于等于0的数', '不小于0的数'],
      非正数: ['≤0', 'x≤0', '小于等于0的数', '不大于0的数'],
      正数: ['>0', 'x>0', '大于0的数'],
      负数: ['<0', 'x<0', '小于0的数'],
      钝角: ['大于90°小于180°的角', '大于90度小于180度的角'],
      互余: ['两角和为90°', '和为90°', '两个角的和为90°'],
      互补: ['两角和为180°', '和为180°', '两个角的和为180°'],
      等边三角形: ['三边相等的三角形', '三条边都相等的三角形'],
      等腰三角形: ['两边相等的三角形', '有两边相等的三角形'],
      直角三角形: ['有一个角是直角的三角形', '有一个直角的三角形'],
      熔化: ['由固态变为液态', '固态变为液态'],
      凝固: ['由液态变为固态', '液态变为固态'],
      汽化: ['由液态变为气态', '液态变为气态'],
      液化: ['由气态变为液态', '气态变为液态'],
      升华: ['由固态直接变为气态', '固态直接变为气态'],
      凝华: ['由气态直接变为固态', '气态直接变为固态'],
      第一象限: ['x>0,y>0'], 第二象限: ['x<0,y>0'],
      第三象限: ['x<0,y<0'], 第四象限: ['x>0,y<0'],
    }
    const defMatch = (a, b) => (DEFINITIONS[a] || []).includes(b)
    if (defMatch(sT, rT) || defMatch(rT, sT)) {
      return { isCorrect: true, unrecognized: false }
    }
    // pH 与酸碱性：pH<7 对 酸性、pH>7 对 碱性、pH=7 对 中性此前判错。
    const PH = { 酸性: 'pH<7', 酸性溶液: 'pH<7', 碱性: 'pH>7', 碱性溶液: 'pH>7', 中性: 'pH=7', 中性溶液: 'pH=7' }
    const phPair = PH[sT] && /^pH[<>=]7$/.test(rT) ? [PH[sT], rT]
      : PH[rT] && /^pH[<>=]7$/.test(sT) ? [PH[rT], sT] : null
    if (phPair) return { isCorrect: phPair[0] === phPair[1], unrecognized: false }
    // 英文序数与中文序数互认：first 对 第一/第1、1st 对 第一此前判错
    // （1st 对 first 已通）。中文序数只认一至二十的整串形态。
    const EN_ORDINAL = {
      first: 1, second: 2, third: 3, fourth: 4, fifth: 5, sixth: 6,
      seventh: 7, eighth: 8, ninth: 9, tenth: 10, eleventh: 11,
      twelfth: 12, thirteenth: 13, fourteenth: 14, fifteenth: 15,
      sixteenth: 16, seventeenth: 17, eighteenth: 18, nineteenth: 19,
      twentieth: 20,
    }
    const ordinalValue = (raw) => {
      const t = clean(raw)
      const low = t.toLowerCase()
      if (low in EN_ORDINAL) return EN_ORDINAL[low]
      let m = low.match(/^(\d+)(?:st|nd|rd|th)$/)
      if (m) return Number(m[1])
      m = t.match(/^第([一二三四五六七八九十]+|\d+)$/)
      if (m) return /^\d+$/.test(m[1]) ? Number(m[1]) : parseChineseNumeral(m[1])
      return null
    }
    const sOrd = ordinalValue(studentAnswer); const rOrd = ordinalValue(referenceAnswer)
    if (sOrd != null && rOrd != null) {
      return { isCorrect: sOrd === rOrd, unrecognized: false }
    }
    // 裸 hundred/thousand 与数字互认：hundred=100、a thousand=1000
    // 此前判错（one hundred 已通）。
    const bareScale = (raw) => {
      const low = String(raw ?? '').trim().toLowerCase().replace(/\s+/g, ' ')
      if (low === 'hundred' || low === 'a hundred') return 100
      if (low === 'thousand' || low === 'a thousand') return 1000
      return null
    }
    const plainNumber = (t) => {
      const m = t.match(/^(-?\d+(?:\.\d+)?)$/)
      return m ? Number(m[1]) : null
    }
    const sBs = bareScale(studentAnswer); const rBs = bareScale(referenceAnswer)
    const sPn2 = plainNumber(sT); const rPn2 = plainNumber(rT)
    if (sBs != null && rPn2 != null) return { isCorrect: sBs === rPn2, unrecognized: false }
    if (rBs != null && sPn2 != null) return { isCorrect: rBs === sPn2, unrecognized: false }
    // 阶乘与确切值：5!=120、0!=1 此前判错。只认 0–10 的整串阶乘。
    const factorial = (t) => {
      const m = t.match(/^(\d+)!$/) || t.match(/^(\d+)！$/)
      if (!m || Number(m[1]) > 10) return null
      let v = 1
      for (let i = 2; i <= Number(m[1]); i++) v *= i
      return v
    }
    const sFact = factorial(sT); const rFact = factorial(rT)
    if (sFact != null && rPn2 != null) return { isCorrect: sFact === rPn2, unrecognized: false }
    if (rFact != null && sPn2 != null) return { isCorrect: rFact === sPn2, unrecognized: false }
    // 卤素单质化学式与中文名：Cl₂ 对 氯气、Br₂ 对 溴、I₂ 对 碘此前
    // 判错（O₂/H₂/N₂ 已通）。下标先归一，大小写敏感防 CO/Co 混。
    const HALOGEN = { Cl2: '氯气', Br2: '溴', I2: '碘' }
    const deSub = (t) => t.replace(/[₀₁₂₃₄₅₆₇₈₉]/g, (c) => '₀₁₂₃₄₅₆₇₈₉'.indexOf(c))
    const sHal = HALOGEN[deSub(sT)]; const rHal = HALOGEN[deSub(rT)]
    if (sHal && /^[\u4e00-\u9fff]+$/.test(rT)) {
      return { isCorrect: sHal === rT, unrecognized: false }
    }
    if (rHal && /^[\u4e00-\u9fff]+$/.test(sT)) {
      return { isCorrect: rHal === sT, unrecognized: false }
    }
    // 传统确切时长：一礼拜=7天、一时辰=2小时此前判错。
    const TRAD_TIME = { 一礼拜: '7天', 一时辰: '2小时' }
    const tradPair = TRAD_TIME[sT] ? [TRAD_TIME[sT], rT]
      : TRAD_TIME[rT] ? [TRAD_TIME[rT], sT] : null
    if (tradPair && /^\d+(?:天|小时|分钟)$/.test(tradPair[1])) {
      return { isCorrect: tradPair[0] === tradPair[1], unrecognized: false }
    }
  }

  // 最高/最低温、同比/环比、各类率、进出口额同值异标签与胜负/对错
  // 互换假判对窄拦 + 平年闰年/季节英文/毛钱/对折/点半/差N分/标准
  // 大气压/沸点熔点假判错互认（2026-12-20 20:00 轮探针 127+31 项）：
  // 形态确凿才裁决，标签只认表内、余部全同才判错。
  {
    const clean = (v) => String(v ?? '').trim().replace(/[\s]/g, '').replace(/＝/g, '=')
    const sT = clean(studentAnswer); const rT = clean(referenceAnswer)
    const LABELS = [
      '最高温度', '最低温度', '最高气温', '最低气温', '最高温', '最低温',
      '同比增长', '环比增长', '同比下降', '环比下降', '增长率', '降低率', '下降率',
      '不合格率', '合格率', '优良率', '出勤率', '缺勤率', '成活率', '死亡率',
      '含盐率', '含水率', '未命中率', '命中率', '发芽率', '出粉率', '出油率',
      '进口额', '出口额',
    ]
    const labeled = (t) => {
      for (const label of LABELS) {
        if (t.startsWith(label)) {
          const rest = t.slice(label.length).replace(/^(?:是|为|=|:|：)/, '')
          if (rest) return { label, rest }
        }
      }
      return null
    }
    const sLab = labeled(sT); const rLab = labeled(rT)
    if (sLab && rLab && sLab.label !== rLab.label && sLab.rest === rLab.rest) {
      return { isCorrect: false, unrecognized: false }
    }
    // 胜负/赢输/对错两段互换：胜3场负2场 对 胜2场负3场、赢3场输2场
    // 对 赢2场输3场、对3题错2题 对 对2题错3题此前判对（数字袋相同）。
    // 两侧同标签集才按归属裁决，顺序换归属同仍判对。
    const pairMap = (t) => {
      const m = t.match(/^(胜|负|赢|输|对|错)(\d+)(?:场|题)?(胜|负|赢|输|对|错)(\d+)(?:场|题)?$/)
      if (!m || m[1] === m[3]) return null
      return { [m[1]]: Number(m[2]), [m[3]]: Number(m[4]) }
    }
    const sPair = pairMap(sT); const rPair = pairMap(rT)
    if (sPair && rPair) {
      const keys = Object.keys(sPair)
      if (keys.length === 2 && keys.every(k => k in rPair)) {
        return { isCorrect: keys.every(k => sPair[k] === rPair[k]), unrecognized: false }
      }
    }
    // 平年=365天、闰年=366天此前判错（平年有365天已通，漏整串）。
    const YEAR_DAYS = { 平年: '365天', 闰年: '366天' }
    const yearPair = YEAR_DAYS[sT] ? [YEAR_DAYS[sT], rT]
      : YEAR_DAYS[rT] ? [YEAR_DAYS[rT], sT] : null
    if (yearPair && /^\d+天$/.test(yearPair[1])) {
      return { isCorrect: yearPair[0] === yearPair[1], unrecognized: false }
    }
    // 季节英文与中文互认：spring 对 春天、summer/autumn/fall/winter
    // 同理此前判错（Monday/January 已通）。
    const SEASONS = {
      spring: ['春天', '春'], summer: ['夏天', '夏'],
      autumn: ['秋天', '秋'], fall: ['秋天', '秋'], winter: ['冬天', '冬'],
    }
    const sSeason = SEASONS[sT.toLowerCase()]; const rSeason = SEASONS[rT.toLowerCase()]
    if (sSeason && /^[\u4e00-\u9fff]{1,2}$/.test(rT)) {
      return { isCorrect: sSeason.includes(rT), unrecognized: false }
    }
    if (rSeason && /^[\u4e00-\u9fff]{1,2}$/.test(sT)) {
      return { isCorrect: rSeason.includes(sT), unrecognized: false }
    }
    // 毛钱与角/元互认：一毛钱=1角、五毛钱=5角此前判错（一毛/五毛已通）。
    const maoValue = (t) => {
      const m = t.match(/^([一二三四五六七八九十\d]+)毛钱?$/)
      if (!m) return null
      const n = /^\d+$/.test(m[1]) ? Number(m[1]) : parseChineseNumeral(m[1])
      return n == null ? null : n / 10
    }
    const moneyValue = (t) => {
      const m = t.match(/^(-?\d+(?:\.\d+)?)(元|角)$/)
      return m ? Number(m[1]) * (m[2] === '角' ? 0.1 : 1) : null
    }
    const sMao = maoValue(sT); const rMao = maoValue(rT)
    const sMoney = moneyValue(sT); const rMoney = moneyValue(rT)
    if (sMao != null && rMoney != null) {
      return { isCorrect: Math.abs(sMao - rMoney) < 1e-9, unrecognized: false }
    }
    if (rMao != null && sMoney != null) {
      return { isCorrect: Math.abs(rMao - sMoney) < 1e-9, unrecognized: false }
    }
    // 对折=五折=50% 此前判错（五折对50%已通）。
    const foldValue = (t) => {
      if (t === '对折') return 0.5
      const m = t.match(/^([一二三四五六七八九十\d]+(?:\.\d+)?)折$/)
      if (m) {
        const n = /^\d/.test(m[1]) ? Number(m[1]) : parseChineseNumeral(m[1])
        return n == null ? null : n / 10
      }
      const p = t.match(/^(\d+(?:\.\d+)?)%$/)
      return p ? Number(p[1]) / 100 : null
    }
    const sFold = foldValue(sT); const rFold = foldValue(rT)
    if ((sT === '对折' || rT === '对折') && sFold != null && rFold != null) {
      return { isCorrect: Math.abs(sFold - rFold) < 1e-9, unrecognized: false }
    }
    // 点半与差N分时刻互认：八点半=8:30、差五分八点=7:55、
    // 差一刻九点=8:45 此前判错（八点一刻/差一刻8点已通）。
    const clockValue = (t) => {
      let m = t.match(/^(\d{1,2}):(\d{2})$/)
      if (m) return Number(m[1]) * 60 + Number(m[2])
      m = t.match(/^([一二三四五六七八九十\d]+)点半$/)
      if (m) {
        const h = /^\d+$/.test(m[1]) ? Number(m[1]) : parseChineseNumeral(m[1])
        return h == null ? null : h * 60 + 30
      }
      m = t.match(/^差([一二三四五六七八九十\d]+)(?:分钟|分)([一二三四五六七八九十\d]+)点$/)
      if (m) {
        const n = /^\d+$/.test(m[1]) ? Number(m[1]) : parseChineseNumeral(m[1])
        const h = /^\d+$/.test(m[2]) ? Number(m[2]) : parseChineseNumeral(m[2])
        return n == null || h == null ? null : h * 60 - n
      }
      m = t.match(/^差一刻(?:钟)?([一二三四五六七八九十\d]+)点$/)
      if (m) {
        const h = /^\d+$/.test(m[1]) ? Number(m[1]) : parseChineseNumeral(m[1])
        return h == null ? null : h * 60 - 15
      }
      return null
    }
    const sClock = clockValue(sT); const rClock = clockValue(rT)
    if (sClock != null && rClock != null &&
        (/点半|差/.test(sT) || /点半|差/.test(rT))) {
      return { isCorrect: sClock === rClock, unrecognized: false }
    }
    // 标准大气压=760mmHg/760毫米汞柱此前判错。只认确切值，
    // 1.013×10⁵Pa 是近似值不放行。
    const isStdAtm = (t) => /^(?:1|一|一个)?标准大气压$/.test(t)
    const mmHgValue = (t) => {
      const m = t.match(/^(\d+(?:\.\d+)?)(?:mmHg|毫米汞柱)$/)
      return m ? Number(m[1]) : null
    }
    if (isStdAtm(sT) && mmHgValue(rT) != null) {
      return { isCorrect: mmHgValue(rT) === 760, unrecognized: false }
    }
    if (isStdAtm(rT) && mmHgValue(sT) != null) {
      return { isCorrect: mmHgValue(sT) === 760, unrecognized: false }
    }
    // 水的沸点=100℃、冰的熔点/水的凝固点=0℃ 此前判错（标准大气压下）。
    const PHASE_TEMP = { 水的沸点: 100, 冰的熔点: 0, 水的凝固点: 0, 水的冰点: 0 }
    const tempValue = (t) => {
      const m = t.match(/^(-?\d+(?:\.\d+)?)(?:℃|°C|摄氏度)$/)
      return m ? Number(m[1]) : null
    }
    if (sT in PHASE_TEMP && tempValue(rT) != null) {
      return { isCorrect: PHASE_TEMP[sT] === tempValue(rT), unrecognized: false }
    }
    if (rT in PHASE_TEMP && tempValue(sT) != null) {
      return { isCorrect: PHASE_TEMP[rT] === tempValue(sT), unrecognized: false }
    }
  }

  // 概率/频率标签 + 中文分数（概率为三分之一 对 1/3 此前判错；
  // 概率为1/3、概率是50% 已通，漏的是标签后接中文分数）。至少一侧
  // 带标签、两侧都解析成确切数值才裁决。
  {
    const probValue = (v) => {
      let t = String(v ?? '').trim().replace(/[\s$]/g, '')
      const labeled = /^(?:概率|频率)(?:为|是)?/.test(t)
      t = t.replace(/^(?:概率|频率)(?:为|是)?/, '')
      let m = t.match(/^百分之(.+)$/)
      if (m) { const n = parseChineseNumeral(m[1]); return n == null ? null : { labeled, val: n / 100 } }
      m = t.match(/^(.+)分之(.+)$/)
      if (m) {
        const den = parseChineseNumeral(m[1]); const num = parseChineseNumeral(m[2])
        return den == null || num == null || den === 0 ? null : { labeled, val: num / den }
      }
      m = t.match(/^(-?\d+(?:\.\d+)?)(%|\/(-?\d+(?:\.\d+)?))?$/)
      if (m) {
        const val = m[2] === '%' ? Number(m[1]) / 100
          : m[3] != null ? Number(m[1]) / Number(m[3]) : Number(m[1])
        return Number.isFinite(val) ? { labeled, val } : null
      }
      return null
    }
    const sProb = probValue(studentAnswer); const rProb = probValue(referenceAnswer)
    if (sProb && rProb && (sProb.labeled || rProb.labeled) &&
        (/分之/.test(String(studentAnswer)) || /分之/.test(String(referenceAnswer)))) {
      return { isCorrect: Math.abs(sProb.val - rProb.val) < 1e-9, unrecognized: false }
    }
  }

  // 半径与直径互认（半径是3cm 对 直径是6cm 此前判错）：两侧都带
  // 半径/直径标签、单位写法一致才按直径=2×半径裁决。
  {
    const rdParse = (v) => {
      const m = String(v ?? '').trim().replace(/[\s$]/g, '')
        .match(/^(半径|直径)(?:为|是)?(-?\d+(?:\.\d+)?(?:\/\d+(?:\.\d+)?)?)(cm|mm|dm|m|厘米|毫米|分米|米)?$/)
      if (!m) return null
      const [a, b] = m[2].split('/')
      const n = b ? Number(a) / Number(b) : Number(a)
      return { kind: m[1], val: m[1] === '直径' ? n / 2 : n, unit: m[3] || '' }
    }
    const sRd = rdParse(studentAnswer); const rRd = rdParse(referenceAnswer)
    if (sRd && rRd && sRd.unit === rRd.unit && sRd.kind !== rRd.kind) {
      return { isCorrect: Math.abs(sRd.val - rRd.val) < 1e-9, unrecognized: false }
    }
  }

  // 冗余或不等式（x>2或x>5 对 x>2、x<2或x<5 对 x<5 此前判错；
  // 且的冗余界已通、或漏）。同变量同方向两射线取较弱界，只判对。
  {
    const rayOr = (v) => {
      const parts = String(v ?? '').trim().replace(/[\s$]/g, '').split('或')
      if (parts.length !== 2) return null
      const rays = parts.map(p => {
        const m = p.match(/^([a-zA-Z])(>|<|≥|≤)(-?\d+(?:\.\d+)?(?:\/\d+(?:\.\d+)?)?)$/)
        if (!m) return null
        const [a, b] = m[3].split('/')
        return { var: m[1], op: m[2], val: b ? Number(a) / Number(b) : Number(a), raw: m[3] }
      })
      if (rays.some(r => !r) || rays[0].var !== rays[1].var) return null
      const lower = rays.every(r => r.op === '>' || r.op === '≥')
      const upper = rays.every(r => r.op === '<' || r.op === '≤')
      if (!lower && !upper) return null
      const weak = lower
        ? rays.reduce((w, r) => (r.val < w.val || (r.val === w.val && r.op === '≥') ? r : w))
        : rays.reduce((w, r) => (r.val > w.val || (r.val === w.val && r.op === '≤') ? r : w))
      return canonicalInequality(`${weak.var}${weak.op}${weak.raw}`)
    }
    const sRay = rayOr(studentAnswer); const rRay = rayOr(referenceAnswer)
    if ((sRay && sRay === canonicalInequality(referenceAnswer)) ||
        (rRay && rRay === canonicalInequality(studentAnswer))) {
      return { isCorrect: true, unrecognized: false }
    }
  }

  // 单调性叙述标点/「的」差异、点在象限标签、第N个列举
  // （当x>1时，y随x增大而增大 对 当x>1时y随x的增大而增大、
  // 点A在第一象限 对 第一象限、第1个是3，第2个是5 对 3,5 此前判错）。
  {
    const monoCanon = (v) => String(v ?? '').trim().replace(/[\s$，,、；;]/g, '')
      .replace(/随([a-zA-Z])的(增大|减小)/g, '随$1$2')
    const sMono = monoCanon(studentAnswer); const rMono = monoCanon(referenceAnswer)
    if (sMono && sMono === rMono && /随[a-zA-Z](?:增大|减小)而/.test(sMono)) {
      return { isCorrect: true, unrecognized: false }
    }
    const quadCanon = (v) => String(v ?? '').trim().replace(/[\s$]/g, '')
      .replace(/^(?:点)?[A-Z](?:点)?在(?=第[一二三四]象限$)/, '')
      .replace(/^点在(?=第[一二三四]象限$)/, '')
    const sQuad = quadCanon(studentAnswer); const rQuad = quadCanon(referenceAnswer)
    if (sQuad === rQuad && /^第[一二三四]象限$/.test(sQuad)) {
      return { isCorrect: true, unrecognized: false }
    }
    const ordinalList = (v) => {
      const t = String(v ?? '').trim().replace(/[\s$]/g, '')
      const parts = t.split(/[，,；;、]/).filter(Boolean)
      if (parts.length < 2) return null
      const items = parts.map(p => {
        const m = p.match(/^第(\d+)个(?:是|为)?(-?\d+(?:\.\d+)?(?:\/\d+(?:\.\d+)?)?)$/)
        return m ? { n: Number(m[1]), val: m[2] } : null
      })
      if (items.some(x => !x)) return null
      items.sort((x, y) => x.n - y.n)
      if (items.some((x, i) => x.n !== i + 1)) return null
      return items.map(x => x.val).join(',')
    }
    const sOrd = ordinalList(studentAnswer); const rOrd = ordinalList(referenceAnswer)
    const bareList = (v) => String(v ?? '').trim().replace(/[\s$]/g, '').replace(/[，、]/g, ',')
    if ((sOrd && sOrd === bareList(referenceAnswer)) ||
        (rOrd && rOrd === bareList(studentAnswer))) {
      return { isCorrect: true, unrecognized: false }
    }
  }

  if (isProseConclusionAgainstEquation(studentAnswer, referenceAnswer)) {
    return { isCorrect: null, unrecognized: true }
  }

  // 不等式反写 / 集合换序等价（规范形见 canonicalInequality/canonicalSet）：
  // 只认规范形相等判对，不同不短路，仍走原通道决定判错或转人工。
  {
    const sIneq = canonicalInequality(studentAnswer)
    if (sIneq && sIneq === canonicalInequality(referenceAnswer)) {
      return { isCorrect: true, unrecognized: false }
    }
    const sSet = canonicalSet(studentAnswer)
    if (sSet && sSet === canonicalSet(referenceAnswer)) {
      return { isCorrect: true, unrecognized: false }
    }
    // 一次方程移项/倍乘等价（y=2x+1 对 y-2x=1、x+y=5 对 y=5-x，
    // 规范形见 linearEquationVector）：只判对，不同不短路。
    if (isLinearEquationEquivalent(studentAnswer, referenceAnswer)) {
      return { isCorrect: true, unrecognized: false }
    }
    // 命名量等式（AB=2CD 对 AB=CD/2 曾被数字袋假判对）与反比例
    // （y=6/x 对 xy=6 曾假判错）决定性裁决：形态确凿时不再落兜底通道。
    const namedVerdict = namedQuantityEquationVerdict(studentAnswer, referenceAnswer)
    if (namedVerdict !== null) return { isCorrect: namedVerdict, unrecognized: false }
    const inverseVerdict = inverseProportionVerdict(studentAnswer, referenceAnswer)
    if (inverseVerdict !== null) return { isCorrect: inverseVerdict, unrecognized: false }
    // 一元二次方程与根的列举互认（学生根集对参考方程形态）：只判对，
    // 根集不同不短路；反向过程方程不放行（见函数内口径）。
    if (isQuadraticRootsEquivalent(studentAnswer, referenceAnswer)) {
      return { isCorrect: true, unrecognized: false }
    }
    // 对称轴/斜率标签（2026-12-20 排查）：对称轴为直线x=1 对 x=1、
    // 斜率k=2 对 k=2 此前判错（量名表只认数值尾巴，方程尾巴漏）。
    // 剥标签后与对侧（同样剥）逐字相等才判对，不同不短路。
    {
      const stripAxisLabel = (v) => String(v ?? '').trim().replace(/[\s$]/g, '')
        .replace(/^(?:对称轴)(?:为|是)?(?:直线)?/, '')
        .replace(/^斜率(?=[a-zA-Z]=)/, '')
      const sAxis = stripAxisLabel(studentAnswer)
      const rAxis = stripAxisLabel(referenceAnswer)
      if (sAxis && sAxis === rAxis &&
          (sAxis !== String(studentAnswer).trim().replace(/[\s$]/g, '') ||
           rAxis !== String(referenceAnswer).trim().replace(/[\s$]/g, ''))) {
        return { isCorrect: true, unrecognized: false }
      }
    }
    // 纯数值幂按值裁决（2026-12-20 排查）：(-1)^2024 对 1、1^100 对 1、
    // 2^10 对 1024 此前判错。整串「底数^整数指数」才进；无括号负号在幂外
    // （-2^2=-4，不得读成 (-2)^2）；0 的非正指数无定义不裁决。
    {
      const SUPD = '⁰¹²³⁴⁵⁶⁷⁸⁹'
      const purePow = (v) => {
        const t = String(v ?? '').trim().replace(/[\s$]/g, '').replace(/[−–—]/g, '-')
        const m = t.match(/^(-?)\((-?\d+(?:\.\d+)?(?:\/\d+(?:\.\d+)?)?)\)(?:\^(-?\d+)|\^\((-?\d+)\)|(⁻?[⁰¹²³⁴⁵⁶⁷⁸⁹]+))$/) ||
          t.match(/^(-?)(\d+(?:\.\d+)?)(?:\^(-?\d+)|\^\((-?\d+)\)|(⁻?[⁰¹²³⁴⁵⁶⁷⁸⁹]+))$/)
        if (!m) return null
        const [a, b] = m[2].split('/')
        const base = b ? Number(a) / Number(b) : Number(a)
        const exp = m[5] != null
          ? Number((m[5].startsWith('⁻') ? '-' : '') +
              [...m[5].replace('⁻', '')].map(c => SUPD.indexOf(c)).join(''))
          : Number(m[3] ?? m[4])
        if (!isFinite(base) || !isFinite(exp) || Math.abs(exp) > 10000) return null
        if (base === 0 && exp <= 0) return null
        const val = (m[1] ? -1 : 1) * Math.pow(base, exp)
        return isFinite(val) ? val : null
      }
      const sPow = purePow(studentAnswer); const rPow = purePow(referenceAnswer)
      if (sPow != null || rPow != null) {
        const sVal = sPow ?? canonicalNumericValue(studentAnswer)
        const rVal = rPow ?? canonicalNumericValue(referenceAnswer)
        if (sVal != null && rVal != null) {
          const eq = Math.abs(sVal - rVal) <= 1e-9 * Math.max(1, Math.abs(sVal), Math.abs(rVal))
          return { isCorrect: eq, unrecognized: false }
        }
      }
    }
    // x≠c 与双严格射线互认（2026-12-20 排查）：x≠2 对 x>2或x<2 此前判错。
    // 只判对；x≥2或x≤2（全体实数）射线带等号，不在此放行。
    {
      const cleanNeq = (v) => String(v ?? '').trim().replace(/[\s$]/g, '').replace(/[−–—]/g, '-')
      const neqForm = (v) => {
        const t = cleanNeq(v)
        let m = t.match(/^([a-zA-Z])≠(-?\d+(?:\.\d+)?(?:\/\d+(?:\.\d+)?)?)$/)
        if (m) return { var: m[1], val: m[2] }
        m = t.match(/^(-?\d+(?:\.\d+)?(?:\/\d+(?:\.\d+)?)?)≠([a-zA-Z])$/)
        return m ? { var: m[2], val: m[1] } : null
      }
      const rayPair = (v) => {
        const parts = cleanNeq(v).split('或')
        if (parts.length !== 2) return null
        const cs = parts.map(p => canonicalInequality(p))
        return cs.every(Boolean) ? [...cs].sort().join('|') : null
      }
      for (const [mine, other] of [[studentAnswer, referenceAnswer], [referenceAnswer, studentAnswer]]) {
        const neq = neqForm(mine)
        if (!neq) continue
        const expected = [canonicalInequality(`${neq.var}>${neq.val}`),
          canonicalInequality(`${neq.var}<${neq.val}`)].sort().join('|')
        if (rayPair(other) === expected) return { isCorrect: true, unrecognized: false }
      }
    }
    // ±2 与 2或-2 是同一组值；纯数值单值也走同一规范形（±0 与 0）
    const sVals = canonicalValueSet(studentAnswer)
    const rVals = canonicalValueSet(referenceAnswer)
    if (sVals && rVals && sVals.vals === rVals.vals &&
        (!sVals.prefix || !rVals.prefix || sVals.prefix === rVals.prefix) &&
        (/±|或|和/.test(String(studentAnswer)) || /±|或|和/.test(String(referenceAnswer)))) {
      return { isCorrect: true, unrecognized: false }
    }
    // 特殊角三角比与确切值互认（sin30° 与 1/2、tan60° 与 √3）
    const sTrig = canonicalTrigValue(studentAnswer)
    const rTrig = canonicalTrigValue(referenceAnswer)
    if ((sTrig != null && (sTrig === rTrig || sTrig === canonicalNumericValue(referenceAnswer))) ||
        (rTrig != null && rTrig === canonicalNumericValue(studentAnswer))) {
      return { isCorrect: true, unrecognized: false }
    }
    // 两侧都是三角式：确切值都可算且不等 → 确凿不等（sin30° 对 cos30°/tan30°
    // 此前只剩角度数字相同被数字袋放行判对，2026-12-18 06:00 轮实测）。
    // 非特殊角同函数不同角（0–90° 单调）、同角不同函数（45° 除外 sin=cos）亦确凿不等。
    {
      const trigForm = (v) => {
        const m = String(v ?? '').trim().replace(/[\s$]/g, '').toLowerCase()
          .match(/^(sin|cos|tan)(²|\^2)?\(?(\d+(?:\.\d+)?)(?:°|度)\)?$/)
        return m ? { fn: m[1], sq: !!m[2], ang: Number(m[3]) } : null
      }
      const sTf = trigForm(studentAnswer); const rTf = trigForm(referenceAnswer)
      if (sTf && rTf) {
        if (sTrig != null && rTrig != null && sTrig !== rTrig) {
          return { isCorrect: false, unrecognized: false }
        }
        const inRange = (f) => f.ang > 0 && f.ang < 90
        if (inRange(sTf) && inRange(rTf) && sTf.sq === rTf.sq &&
            ((sTf.fn === rTf.fn && sTf.ang !== rTf.ang) ||
             (sTf.ang === rTf.ang && sTf.fn !== rTf.fn && sTf.ang !== 45))) {
          return { isCorrect: false, unrecognized: false }
        }
      }
    }
    // 既有假判对（2026-12-17 实测）：sin30° 对 30、√2 对 2 被数字袋兜底放行。
    // 三角式对角度数、根式对被开方数是确凿不等，窄拦不放行。
    {
      const trigAngle = (v) => {
        const m = String(v ?? '').trim().replace(/[\s$]/g, '').toLowerCase()
          .match(/^(?:sin|cos|tan)(?:²|\^2)?\(?(\d+(?:\.\d+)?)(?:°|度)\)?$/)
        return m ? Number(m[1]) : null
      }
      const bareAngleNum = (v) => {
        const m = String(v ?? '').trim().replace(/[\s$]/g, '').match(/^(\d+(?:\.\d+)?)(?:°|度)?$/)
        return m ? Number(m[1]) : null
      }
      const sAng = trigAngle(studentAnswer); const rAng = trigAngle(referenceAnswer)
      if ((sAng != null && sTrig !== bareAngleNum(referenceAnswer) && bareAngleNum(referenceAnswer) === sAng) ||
          (rAng != null && rTrig !== bareAngleNum(studentAnswer) && bareAngleNum(studentAnswer) === rAng)) {
        return { isCorrect: false, unrecognized: false }
      }
      const radicand = (v) => {
        const m = String(v ?? '').trim().replace(/[\s$]/g, '').match(/^√(\d+(?:\.\d+)?)$/)
        return m ? Number(m[1]) : null
      }
      const sRad = radicand(studentAnswer); const rRad = radicand(referenceAnswer)
      if ((sRad != null && bareAngleNum(referenceAnswer) === sRad && Math.sqrt(sRad) !== sRad) ||
          (rRad != null && bareAngleNum(studentAnswer) === rRad && Math.sqrt(rRad) !== rRad)) {
        return { isCorrect: false, unrecognized: false }
      }
      // 同类假判对（2026-12-17 22:00 轮实测）：数字袋/剥字通道丢掉上标、π、√ 的语义，
      // 2³ 对 2、(-3)² 对 -3、5⁰ 对 5、2π 对 2、2√2 对 2 全判对。
      // 纯幂式/系数·π/系数·√n 对裸底数/裸系数且实际值不等 → 确凿不等，窄拦。
      const SUP = '⁰¹²³⁴⁵⁶⁷⁸⁹'
      const supVal = (v) => {
        const t = String(v ?? '').trim().replace(/[\s$]/g, '').replace(/[−–—]/g, '-')
        let m = t.match(/^\((-?\d+(?:\.\d+)?)\)([⁰¹²³⁴⁵⁶⁷⁸⁹]+)$/) ||
          t.match(/^(-?\d+(?:\.\d+)?)([⁰¹²³⁴⁵⁶⁷⁸⁹]+)$/)
        if (m) {
          const base = Number(m[1])
          const exp = Number([...m[2]].map(c => SUP.indexOf(c)).join(''))
          return { bare: base, actual: Math.pow(base, exp) }
        }
        m = t.match(/^(-?\d+(?:\.\d+)?)(π|√(\d+(?:\.\d+)?))$/)
        if (m) {
          const coeff = Number(m[1])
          const actual = m[2] === 'π' ? coeff * Math.PI : coeff * Math.sqrt(Number(m[3]))
          return { bare: coeff, actual }
        }
        return null
      }
      const sSup = supVal(studentAnswer); const rSup = supVal(referenceAnswer)
      const bareEq = (sup, other) => {
        const m = String(other ?? '').trim().replace(/[\s$]/g, '').replace(/[−–—]/g, '-')
          .match(/^(-?\d+(?:\.\d+)?)$/)
        const o = m ? Number(m[1]) : null
        return sup && o != null && o === sup.bare && Math.abs(sup.actual - o) > 1e-9
      }
      if (bareEq(sSup, referenceAnswer) || bareEq(rSup, studentAnswer)) {
        return { isCorrect: false, unrecognized: false }
      }
    }
    // 纯数值绝对值与千分位写法等价（2026-12-17 22:00 轮实测假判错）：
    // |-2| 对 2、|-1/2| 对 1/2、1,000 对 1000。此前数字袋把 1,000 拆成两段、
    // 绝对值符号两侧不一致被拦。只认整串纯数值形态，规范值相等才判对。
    {
      const canonPlain = (v) => {
        const t = String(v ?? '').trim().replace(/[\s$]/g, '').replace(/[−–—]/g, '-')
        let m = t.match(/^\|(-?\d+(?:\.\d+)?(?:\/\d+(?:\.\d+)?)?)\|$/)
        if (m) {
          const [a, b] = m[1].split('/')
          const n = b ? Number(a) / Number(b) : Number(a)
          return isFinite(n) ? Math.round(Math.abs(n) * 1e9) / 1e9 : null
        }
        m = t.match(/^-?\d{1,3}(?:,\d{3})+(?:\.\d+)?$/)
        if (m) return Math.round(Number(t.replace(/,/g, '')) * 1e9) / 1e9
        return null
      }
      const sPlain = canonPlain(studentAnswer); const rPlain = canonPlain(referenceAnswer)
      if ((sPlain != null && (sPlain === rPlain || sPlain === canonicalNumericValue(referenceAnswer))) ||
          (rPlain != null && rPlain === canonicalNumericValue(studentAnswer))) {
        return { isCorrect: true, unrecognized: false }
      }
    }
    // 等式反写等价（2026-12-18 轮实测假判错）：x=2 与 2=x、AB=5 与 5=AB、
    // x+1=3 与 3=x+1 此前被单等式左侧闸判错。两侧都是单等式且交换左右后
    // 逐侧规范形相等才判对（x=2 对 2=y 不放行）；不同不短路。
    {
      const eqSides = (v) => {
        const t = String(v ?? '').trim()
        if (/[,，;；]|或|且/.test(t) || (t.match(/=/g) || []).length !== 1 || /[<≤≥≠]/.test(t)) return null
        const [l, r] = t.split('=')
        const cl = canonicalOperand(l); const cr = canonicalOperand(r)
        return cl && cr ? [cl, cr] : null
      }
      const sEq = eqSides(studentAnswer); const rEq = eqSides(referenceAnswer)
      if (sEq && rEq && sEq[0] === rEq[1] && sEq[1] === rEq[0] && sEq[0] !== sEq[1]) {
        return { isCorrect: true, unrecognized: false }
      }
    }
    // 带标号等式组左侧变量不同是确凿不等（x=2或x=-2 对 y=2或y=-2 此前判对）：
    // 两侧每段都带单字母标号且标号集合不同 → 判错；裸值一侧不拦。
    {
      const labelSet = (v) => {
        const segs = String(v ?? '').split(/[,，;；]|或/).map(x => x.trim()).filter(Boolean)
        if (!segs.length) return null
        const labels = segs.map(seg => (seg.match(/^([a-zA-Z])(?:_?\d+|[₀-₉]+)?\s*=/) || [])[1])
        return labels.some(l => !l) ? null : [...new Set(labels)].sort().join('')
      }
      const sLabels = labelSet(studentAnswer); const rLabels = labelSet(referenceAnswer)
      if (sLabels && rLabels && sLabels !== rLabels) {
        return { isCorrect: false, unrecognized: false }
      }
    }
    // 下标写法互认：x₁=2 与 x1=2、H₂O 与 H2O 是同一个记号
    if (/[₀-₉]|_\d/.test(String(studentAnswer)) || /[₀-₉]|_\d/.test(String(referenceAnswer))) {
      const cleanSub = (v) => normalizeMathScripts(String(v ?? ''))
        .replace(/[\s$]/g, '').replace(/_(?=\d)/g, '')
      if (cleanSub(studentAnswer) && cleanSub(studentAnswer) === cleanSub(referenceAnswer)) {
        return { isCorrect: true, unrecognized: false }
      }
    }
    // 单位量纲假判对（2026-12-18 轮实测）：5平方米 对 5米、5cm³ 对 5cm²、
    // 30° 对 30′、5元 对 5角 此前判对（剥字通道只剩数字）；50角 对 5元 判错。
    // 两侧都是「纯数值+已知单位」整串时按量纲+换算裁决：同量纲换算相等判对，
    // 否则判错。一侧裸数（5cm 对 5）不拦，维持既有宽容口径。
    {
      const UNITS = {
        mm: ['len', 0.1], '毫米': ['len', 0.1], cm: ['len', 1], '厘米': ['len', 1],
        dm: ['len', 10], '分米': ['len', 10], m: ['len', 100], '米': ['len', 100],
        km: ['len', 100000], '千米': ['len', 100000], '公里': ['len', 100000],
        'mm²': ['area', 0.01], '平方毫米': ['area', 0.01], 'cm²': ['area', 1], '平方厘米': ['area', 1],
        'dm²': ['area', 100], '平方分米': ['area', 100], 'm²': ['area', 10000], '平方米': ['area', 10000],
        'km²': ['area', 1e10], '平方千米': ['area', 1e10], '平方公里': ['area', 1e10],
        '公顷': ['area', 1e8],
        'mm³': ['vol', 0.001], '立方毫米': ['vol', 0.001], 'cm³': ['vol', 1], '立方厘米': ['vol', 1],
        ml: ['vol', 1], '毫升': ['vol', 1], 'dm³': ['vol', 1000], '立方分米': ['vol', 1000],
        l: ['vol', 1000], '升': ['vol', 1000], 'm³': ['vol', 1e6], '立方米': ['vol', 1e6],
        g: ['mass', 1], '克': ['mass', 1], kg: ['mass', 1000], '千克': ['mass', 1000],
        '公斤': ['mass', 1000], '斤': ['mass', 500], '两': ['mass', 50],
        '里': ['len', 50000], '公分': ['len', 1], '打': ['count', 12], '个': ['count', 1],
        t: ['mass', 1e6], '吨': ['mass', 1e6],
        '秒': ['time', 1], s: ['time', 1], '分钟': ['time', 60], min: ['time', 60],
        '小时': ['time', 3600], h: ['time', 3600],
        '天': ['time', 86400], '周': ['time', 604800], '星期': ['time', 604800],
        '元': ['money', 1], '角': ['money', 0.1],
        '°': ['angle', 1], '度': ['angle', 1], '′': ['angle', 1 / 60], '″': ['angle', 1 / 3600],
        // 物理 SI 前缀单位（2026-12-18 18:00 轮实测）：1kW 对 1000W、
        // 1kV 对 1000V、500mA 对 0.5A、2kJ 对 2000J 此前全判错
        w: ['power', 1], '瓦': ['power', 1], kw: ['power', 1000], '千瓦': ['power', 1000],
        v: ['volt', 1], '伏': ['volt', 1], kv: ['volt', 1000], '千伏': ['volt', 1000], mv: ['volt', 0.001], '毫伏': ['volt', 0.001],
        a: ['current', 1], '安': ['current', 1], ma: ['current', 0.001], '毫安': ['current', 0.001],
        'Ω': ['resist', 1], '欧': ['resist', 1], 'kΩ': ['resist', 1000], '千欧': ['resist', 1000],
        j: ['energy', 1], '焦': ['energy', 1], kj: ['energy', 1000], '千焦': ['energy', 1000],
        hz: ['freq', 1], '赫兹': ['freq', 1], khz: ['freq', 1000], mhz: ['freq', 1e6],
        pa: ['pressure', 1], '帕': ['pressure', 1], kpa: ['pressure', 1000], '千帕': ['pressure', 1000],
      }
      const withUnit = (v) => {
        const t = String(v ?? '').trim().replace(/[\s$]/g, '')
          .replace(/\^2/g, '²').replace(/\^3/g, '³')
        const m = t.match(/^(-?\d+(?:\.\d+)?)?([a-zA-Z°′″²³Ω\u4e00-\u9fa5]+)$/)
        if (!m) return null
        const u = UNITS[m[2].toLowerCase()] || UNITS[m[2]]
        // 裸单位（cm² 对 平方厘米）按 1 个单位裁决；单位须在已知表内，
        // 普通字母答案（x、y）不在表内不受影响
        if (u) return { dim: u[0], base: Number(m[1] ?? 1) * u[1], bare: m[1] == null }
        // 中文数字前缀整串（一千克 对 1000克、一斤 对 500克、两里 对 1千米
        // 此前判错，2026-12-19 04:00 轮实测）：仅当剩余整串是已知单位才裁决
        const cn = t.match(/^([一二两三四五六七八九十])(.+)$/)
        if (cn) {
          const cu = UNITS[cn[2].toLowerCase()] || UNITS[cn[2]]
          const n = { '一': 1, '二': 2, '两': 2, '三': 3, '四': 4, '五': 5, '六': 6, '七': 7, '八': 8, '九': 9, '十': 10 }[cn[1]]
          if (cu) return { dim: cu[0], base: n * cu[1], bare: false }
        }
        return null
      }
      const sU = withUnit(studentAnswer); const rU = withUnit(referenceAnswer)
      // 一侧裸单位一侧带数值（cm 对 1cm）不裁决，避免把漏写数值放行
      if (sU && rU && sU.bare === rU.bare) {
        const eq = sU.dim === rU.dim && Math.abs(sU.base - rU.base) < 1e-9
        return { isCorrect: eq, unrecognized: false }
      }
    }
    // 带分数粘连假判对（2026-12-18 轮实测）：1 1/2 对 11/2（带分数空格
    // 被剥字通道粘连）。注：2:3 对 2/3 是 2026-10-23 用户截图定的既有口径
    // （a:b 的比值即 a/b 算对），不在此拦。
    {
      const frac = (v) => {
        const m = String(v ?? '').trim().replace(/[\s$]/g, '').match(/^(-?\d+)\/(-?\d+)$/)
        return m ? [m[1], m[2]] : null
      }
      const sF = frac(studentAnswer); const rF = frac(referenceAnswer)
      const mixed = (v) => {
        const m = String(v ?? '').trim().match(/^(-?\d+)\s+(\d+)\/(\d+)$/)
        return m ? m : null
      }
      const glued = (mix, f) => mix && f && f[0] === mix[1] + mix[2] && f[1] === mix[3] &&
        Math.abs((Number(mix[1]) + Number(mix[2]) / Number(mix[3])) - Number(f[0]) / Number(f[1])) > 1e-9
      if (glued(mixed(studentAnswer), rF) || glued(mixed(referenceAnswer), sF)) {
        return { isCorrect: false, unrecognized: false }
      }
    }
    // 负指数/立方根/点标号假判对与角名反写/度分秒假判错（2026-12-18 02:00 轮实测）：
    //   10⁻¹ 对 10、³√8 对 8 与 √8、A(2,3) 对 B(2,3) 此前判对；
    //   ∠ABC 对 ∠CBA、1°30′ 对 1.5°、³√8 对 2 此前判错。
    // 全部整串窄形态：能算出确切值/确切记号才裁决，不同形态不短路。
    {
      const clean = (v) => String(v ?? '').trim().replace(/[\s$]/g, '').replace(/[−–—]/g, '-')
      const SUPD = '⁰¹²³⁴⁵⁶⁷⁸⁹'
      // 负指数纯数值幂：10⁻¹、2^-2、(1/2)⁻¹、(-2)⁻¹
      const negPow = (v) => {
        const t = clean(v)
        let m = t.match(/^\((-?\d+(?:\.\d+)?(?:\/\d+(?:\.\d+)?)?)\)(?:⁻([⁰¹²³⁴⁵⁶⁷⁸⁹]+)|\^-(\d+))$/) ||
          t.match(/^(-?\d+(?:\.\d+)?)(?:⁻([⁰¹²³⁴⁵⁶⁷⁸⁹]+)|\^-(\d+))$/)
        if (!m) return null
        const [a, b] = m[1].split('/')
        const base = b ? Number(a) / Number(b) : Number(a)
        const exp = m[2] ? Number([...m[2]].map(c => SUPD.indexOf(c)).join('')) : Number(m[3])
        if (!base || !exp) return null
        const val = Math.pow(base, -exp)
        return isFinite(val) ? Math.round(val * 1e9) / 1e9 : null
      }
      // 立方根纯数值：³√8、∛8、2∛8（系数只认 ∛ 写法，2³√8 有歧义不进）
      const cubeRoot = (v) => {
        const t = clean(v)
        const m = t.match(/^(?:³√|∛)(-?\d+(?:\.\d+)?)$/) ||
          t.match(/^(-?\d+(?:\.\d+)?)∛(-?\d+(?:\.\d+)?)$/)
        if (!m) return null
        const coeff = m[2] != null ? Number(m[1]) : 1
        const rad = Number(m[2] != null ? m[2] : m[1])
        return Math.round(coeff * Math.cbrt(rad) * 1e9) / 1e9
      }
      const sqrtVal = (v) => {
        const m = clean(v).match(/^√(\d+(?:\.\d+)?)$/)
        return m ? Math.round(Math.sqrt(Number(m[1])) * 1e9) / 1e9 : null
      }
      for (const [mine, other] of [[studentAnswer, referenceAnswer], [referenceAnswer, studentAnswer]]) {
        const exact = negPow(mine) ?? cubeRoot(mine)
        if (exact == null) continue
        const otherVal = canonicalNumericValue(other) ?? cubeRoot(other) ?? sqrtVal(other) ?? negPow(other)
        if (otherVal != null) {
          return { isCorrect: exact === otherVal, unrecognized: false }
        }
      }
      // 角名反写：∠ABC 与 ∠CBA 是同一个角（顶点居中、两边可换）；
      // ∠ACB 顶点不同，不在此放行。带 =数值 后缀时数值须规范相等。
      const angleName = (v) => {
        const m = clean(v).match(/^∠([A-Z])([A-Z])([A-Z])(?:=(.+))?$/)
        if (!m) return null
        const outer = [m[1], m[3]].sort().join('')
        const suffix = m[4] ? canonicalOperand(m[4]) : ''
        return suffix === null ? null : `∠${outer[0]}${m[2]}${outer[1]}${suffix}`
      }
      const sAngName = angleName(studentAnswer); const rAngName = angleName(referenceAnswer)
      if (sAngName && sAngName === rAngName) {
        return { isCorrect: true, unrecognized: false }
      }
      // 度分秒：1°30′ 与 1.5°/90′。只在带角度标记的两侧之间裁决，
      // 裸数一侧（90 对 1°30′）含义不明不拦。
      const dms = (v) => {
        const m = clean(v).match(/^(-?\d+(?:\.\d+)?)°(?:(\d+(?:\.\d+)?)[′'])?(?:(\d+(?:\.\d+)?)[″"])?$/)
        if (!m || (m[2] == null && m[3] == null)) return null
        const sign = Number(m[1]) < 0 ? -1 : 1
        const deg = Math.abs(Number(m[1])) + Number(m[2] || 0) / 60 + Number(m[3] || 0) / 3600
        return Math.round(sign * deg * 1e9) / 1e9
      }
      const markedDeg = (v) => {
        const t = clean(v)
        let m = t.match(/^(-?\d+(?:\.\d+)?(?:\/\d+(?:\.\d+)?)?)(?:°|度)$/)
        if (m) {
          const [a, b] = m[1].split('/')
          return Math.round((b ? Number(a) / Number(b) : Number(a)) * 1e9) / 1e9
        }
        m = t.match(/^(-?\d+(?:\.\d+)?)[′']$/)
        if (m) return Math.round(Number(m[1]) / 60 * 1e9) / 1e9
        m = t.match(/^(-?\d+(?:\.\d+)?)[″"]$/)
        if (m) return Math.round(Number(m[1]) / 3600 * 1e9) / 1e9
        return dms(v)
      }
      const sDms = dms(studentAnswer); const rDms = dms(referenceAnswer)
      if (sDms != null || rDms != null || /[′″]/.test(clean(studentAnswer)) || /[′″]/.test(clean(referenceAnswer))) {
        const sDeg = markedDeg(studentAnswer); const rDeg = markedDeg(referenceAnswer)
        if (sDeg != null && rDeg != null) {
          return { isCorrect: Math.abs(sDeg - rDeg) < 1e-9, unrecognized: false }
        }
      }
      // 点标号不同是确凿不等：A(2,3) 对 B(2,3) 此前判对（坐标相同掩盖标号）。
      // 只认大写单字母+纯数值坐标；一侧无标号（(2,3)）维持既有宽容。
      const pointLabel = (v) => {
        const m = clean(v).match(/^([A-Z])\((-?\d+(?:\.\d+)?(?:\/\d+)?)[,，](-?\d+(?:\.\d+)?(?:\/\d+)?)\)$/)
        return m ? m[1] : null
      }
      const sPt = pointLabel(studentAnswer); const rPt = pointLabel(referenceAnswer)
      if (sPt && rPt && sPt !== rPt) {
        return { isCorrect: false, unrecognized: false }
      }
    }
    // 括号类型/负被开方数假判对与线段名反写/·乘号假判错（2026-12-18 04:00 轮实测）：
    //   [1,2] 对 (1,2)、{1,2} 对 (1,2)、x∈[1,2] 对 x∈(1,2)、-√2 对 √-2 此前判对；
    //   AB=5 对 BA=5、AB∥CD 对 BA∥DC/CD∥AB、直线AB 对 直线BA、2·3 对 6、
    //   a·b 对 ab、AD²=AF·AB 对 AD²=AB·AF 此前判错。
    // 全部整串窄形态：括号只在元素集合相同（即否则会被判对）时因类型不同判错，
    // 元素不同不短路；射线AB 与 射线BA 方向不同，绝不互认。
    {
      const clean = (v) => String(v ?? '').trim().replace(/[\s$]/g, '').replace(/[−–—]/g, '-')
      // 负被开方数在实数内无意义：学生写 √-2 对 -√2 是确凿错误；
      // 参考写成 √-2 是参考本身坏了，转人工不判学生错。两侧逐字相同不拦。
      const negRadicand = (v) => /^√(?:-\d+(?:\.\d+)?|\(-\d+(?:\.\d+)?\))$/.test(clean(v))
      if (clean(studentAnswer) !== clean(referenceAnswer)) {
        if (negRadicand(referenceAnswer)) return { isCorrect: null, unrecognized: true }
        if (negRadicand(studentAnswer)) return { isCorrect: false, unrecognized: false }
      }
      // 括号列举：集合 {} 无序、区间/有序对 []/() 有序，括号类型本身是语义
      const bracketList = (v) => {
        const t = clean(v)
        const m = t.match(/^(点?[A-Za-z]|[a-zA-Z](?:=|∈))?([\(\[\{（【｛])([^\(\)\[\]\{\}（）【】｛｝]+)([\)\]\}）】｝])$/)
        if (!m || !/[,，]/.test(m[3])) return null
        const open = { '(': '(', '（': '(', '[': '[', '【': '[', '{': '{', '｛': '{' }[m[2]]
        const close = { ')': ')', '）': ')', ']': ']', '】': ']', '}': '}', '｝': '}' }[m[4]]
        if (!open || !close) return null
        const elems = m[3].split(/[,，]/).map(canonicalOperand)
        if (elems.some(e => !e)) return null
        return { prefix: m[1] || '', pair: open + close, elems }
      }
      const sBr = bracketList(studentAnswer); const rBr = bracketList(referenceAnswer)
      if (sBr && rBr) {
        const setEq = [...sBr.elems].sort().join(',') === [...rBr.elems].sort().join(',')
        const orderedEq = sBr.elems.join(',') === rBr.elems.join(',')
        const eq = sBr.pair === '{}' ? setEq : orderedEq
        // 前缀（点名/变量∈）两侧都有且不同是确凿不等：A(1,2)对B(1,2)、
        // x∈(1,2)对y∈(1,2)；一侧无前缀维持宽容（A(1,2)对(1,2)）。
        const sPre = sBr.prefix.replace(/^点/, ''); const rPre = rBr.prefix.replace(/^点/, '')
        if (sPre && rPre && sPre !== rPre) {
          return { isCorrect: false, unrecognized: false }
        }
        if (sBr.pair !== rBr.pair && setEq) {
          return { isCorrect: false, unrecognized: false }
        }
        if (sBr.pair === rBr.pair && eq) {
          return { isCorrect: true, unrecognized: false }
        }
        // 同括号元素不同此前不短路，掉进宽松通道假判对：(1,2)对(1,3)、
        // (x,2)对(y,2)、A(1,2)对A(1,3)（2026-12-20 08:00 轮实测）。
        // 元素全为纯数值/单字母时决定性判错；含表达式元素只在对应位
        // 纯数值不同时判错（(x+1,2)对(x+2,2) 不在此猜，仍走原通道）。
        if (sBr.pair === rBr.pair && !eq) {
          const simple = (e) => e.startsWith('n:') || /^s:[A-Za-z]$/.test(e)
          if ([...sBr.elems, ...rBr.elems].every(simple)) {
            return { isCorrect: false, unrecognized: false }
          }
          if (sBr.pair !== '{}' && sBr.elems.length === rBr.elems.length &&
              sBr.elems.some((e, i) => e.startsWith('n:') && rBr.elems[i].startsWith('n:') && e !== rBr.elems[i])) {
            return { isCorrect: false, unrecognized: false }
          }
        }
      }
      // 坐标元素为 x±n 形态时不同即确凿不等：(x+1,2) 对 (x+2,2) 此前
      // 假判对（2026-12-20 08:00 轮实测）；其余表达式元素不猜。
      if (sBr && rBr && sBr.pair === rBr.pair && sBr.elems.length === rBr.elems.length) {
        const lin = (e) => /^s:([a-z])([+-]\d+(?:\.\d+)?)$/.test(e) ? e : null
        if (sBr.elems.some((e, i) => lin(e) && lin(rBr.elems[i]) && e !== rBr.elems[i])) {
          return { isCorrect: false, unrecognized: false }
        }
      }
      // 下标变量和换序：x1+x2=5 对 x2+x1=5 此前判错（下标 Unicode 写法
      // 已通、纯数字下标写法未通）。整串窄形态，项排序后决定性裁决。
      const subSum = (v) => {
        const m = clean(v).match(/^([a-z]\d+(?:\+[a-z]\d+)+)(?:=(.+))?$/)
        if (!m) return null
        const suffix = m[2] ? canonicalOperand(m[2]) : ''
        return suffix === null ? null : `${m[1].split('+').sort().join('+')}=${suffix}`
      }
      const sSub = subSum(studentAnswer); const rSub = subSum(referenceAnswer)
      if (sSub && rSub) return { isCorrect: sSub === rSub, unrecognized: false }
      // ∠X=90° 与 ∠X为/是直角互认（2026-12-20 08:00 轮实测假判错）；
      // 三字母角名两边可换（∠ABC=∠CBA 同角）。
      const rightAngle = (v) => {
        const m = clean(v).match(/^∠([A-Z]{1,3})(?:=90°?|为直角|是直角|为90°?)$/)
        if (!m) return null
        return m[1].length === 3 ? m[1][1] + [m[1][0], m[1][2]].sort().join('') : m[1]
      }
      const sRA = rightAngle(studentAnswer); const rRA = rightAngle(referenceAnswer)
      if (sRA && rRA) return { isCorrect: sRA === rRA, unrecognized: false }
      // 线段名反写与平行/垂直/等长对称：AB 与 BA 是同一条线段，
      // AB∥CD 与 CD∥AB、BA∥DC 同义；射线方向不可换，不进此通道。
      const seg = (s) => [...s].sort().join('')
      const geoCanon = (v) => {
        const t = clean(v)
        let m = t.match(/^(直线|线段)([A-Z])([A-Z])$/)
        if (m) return `${m[1]}${seg(m[2] + m[3])}`
        m = t.match(/^△([A-Z]{3})(≌|∽)△([A-Z]{3})$/)
        if (m) return [m[1], m[3]].sort().join(m[2])
        m = t.match(/^([A-Z]{2}|[a-z])(∥|⊥)([A-Z]{2}|[a-z])$/)
        if (m) return [seg(m[1]), seg(m[3])].sort().join(m[2])
        m = t.match(/^([A-Z]{2})(=)([A-Z]{2})$/)
        if (m) return [seg(m[1]), seg(m[3])].sort().join(m[2])
        m = t.match(/^([A-Z]{2})([<≤≥>])([A-Z]{2})$/)
        if (m) {
          const flip = { '>': '<', '≥': '≤' }
          return flip[m[2]]
            ? `${seg(m[3])}${flip[m[2]]}${seg(m[1])}`
            : `${seg(m[1])}${m[2]}${seg(m[3])}`
        }
        m = t.match(/^([A-Z]{2})=(.+)$/)
        if (m) {
          const suffix = canonicalOperand(m[2])
          return suffix ? `${seg(m[1])}=${suffix}` : null
        }
        return null
      }
      const sGeo = geoCanon(studentAnswer); const rGeo = geoCanon(referenceAnswer)
      if (sGeo && sGeo === rGeo) {
        return { isCorrect: true, unrecognized: false }
      }
      // ·/• 是乘号：2·3 与 6、a·b 与 ab、AF·AB 与 AB·AF 同义。
      // 只认整串/等式两侧的纯乘积形态，因素可换序；其余不短路。
      if (/[·•×]/.test(clean(studentAnswer)) || /[·•×]/.test(clean(referenceAnswer))) {
        const dotCanon = (v) => {
          const t = clean(v).replace(/[·•]/g, '×')
          const sides = t.split('=')
          if (sides.length > 2) return null
          const canonSide = (side) => {
            if (!side.includes('×')) return side
            const factors = side.split('×')
            if (factors.some(f => !/^(?:[A-Za-z]{1,2}|\d+(?:\.\d+)?)$/.test(f))) return null
            return [...factors].sort().join('×')
          }
          const cs = sides.map(canonSide)
          return cs.some(c => c == null) ? null : cs.join('=')
        }
        const sDot = dotCanon(studentAnswer); const rDot = dotCanon(referenceAnswer)
        // 去乘号比对只认字母因素/系数乘字母（a·b 与 ab、2·x 与 2x），
        // 防 2·3 粘连成 23（数字×数字不去乘号）
        const stripDotOk = (t) => t && !/\d×\d/.test(t) &&
          (/^[A-Za-z×=]+$/.test(t) || /^\d+×[A-Za-z]/.test(t) || /^\d+[A-Za-z]/.test(t))
        const stripDot = (t) => {
          const u = t.replace(/×/g, '')
          return /^[A-Za-z]+$/.test(u) ? [...u].sort().join('') : u
        }
        if (sDot && rDot && (sDot === rDot ||
            (stripDotOk(sDot) && stripDotOk(rDot) &&
             stripDot(sDot) === stripDot(rDot)))) {
          return { isCorrect: true, unrecognized: false }
        }
        const sNum = canonicalOperand(clean(studentAnswer).replace(/[·•]/g, '×'))
        const rNum = canonicalOperand(clean(referenceAnswer).replace(/[·•]/g, '×'))
        if (sNum && rNum && sNum.startsWith('n:') && rNum.startsWith('n:')) {
          return { isCorrect: sNum === rNum, unrecognized: false }
        }
      }
      // 且连接/链式不等式/或并等号与单项式、角和换序等价（2026-12-18 06:00 轮实测假判错）：
      //   x>1且x<3 对 x<3且x>1 / 1<x<3、x≥2 对 x>2或x=2、xy 对 yx、a·b 对 ba、
      //   x·x 对 x²、∠A+∠B=90° 对 ∠B+∠A=90° 此前判错。整串窄形态，规范形相等才判对。
      {
        const normOps = (v) => clean(v).replace(/<=/g, '≤').replace(/>=/g, '≥')
          .replace(/＜/g, '<').replace(/＞/g, '>')
        const clauseCanon = (v) => {
          const t = normOps(v)
          if (t.includes('且')) {
            const cs = t.split('且').map(canonicalInequality)
            return cs.length >= 2 && cs.every(Boolean) ? [...cs].sort().join('&') : null
          }
          if (t.includes('或')) {
            const parts = t.split('或')
            if (parts.length !== 2) return null
            const parsed = parts.map(x => x.match(/^([a-zA-Z])(>|<|=)(.+)$/))
            if (parsed.some(x => !x)) return null
            const [a, b] = parsed
            if (a[1] !== b[1]) return null
            const boundA = canonicalOperand(a[3]); const boundB = canonicalOperand(b[3])
            if (!boundA || boundA !== boundB) return null
            const ops = [a[2], b[2]].sort().join('')
            if (ops === '=>') return canonicalInequality(`${a[1]}≥${a[3]}`)
            if (ops === '<=') return canonicalInequality(`${a[1]}≤${a[3]}`)
            return null
          }
          const parts = t.split(/([<>≤≥])/)
          if (parts.length === 5) {
            const lt = ['<', '≤'].includes(parts[1]) && ['<', '≤'].includes(parts[3])
            const gt = ['>', '≥'].includes(parts[1]) && ['>', '≥'].includes(parts[3])
            if (!lt && !gt) return null
            const c1 = canonicalInequality(parts[0] + parts[1] + parts[2])
            const c2 = canonicalInequality(parts[2] + parts[3] + parts[4])
            return c1 && c2 ? [c1, c2].sort().join('&') : null
          }
          return null
        }
        const sClause = clauseCanon(studentAnswer); const rClause = clauseCanon(referenceAnswer)
        const sIneq1 = canonicalInequality(studentAnswer); const rIneq1 = canonicalInequality(referenceAnswer)
        if ((sClause && (sClause === rClause || sClause === rIneq1)) ||
            (rClause && rClause === sIneq1)) {
          return { isCorrect: true, unrecognized: false }
        }
        // 单项式：系数+单字母因素（· 可有可无、上标指数），因素换序/同字母合并同义；
        // 单位串（cm/kg 等）与函数名不进此通道，防 cm 对 mc 之类误认。
        const UNITS = new Set(['cm', 'mm', 'km', 'dm', 'kg', 'mg', 'ml', 'sin', 'cos', 'tan', 'log'])
        const SUPD = '⁰¹²³⁴⁵⁶⁷⁸⁹'
        const monomialCanon = (v) => {
          const t = clean(v)
          const m = t.match(/^(-?\d+(?:\.\d+)?(?:\/\d+)?)?((?:[a-zA-Z](?:[⁰¹²³⁴⁵⁶⁷⁸⁹]+|\^\d+)?[·•]?)+)$/)
          if (!m) return null
          const lettersOnly = m[2].replace(/[^a-zA-Z]/g, '')
          if (UNITS.has(lettersOnly.toLowerCase())) return null
          // 函数名带角度字母（sinA/cotA）也不是单项式：此前 sinA 被拆成
          // s·i·n·A 与 nisA 字母袋相同判对（2026-12-18 10:00 轮实测）。
          if (/^(sin|cos|tan|cot|log|lg|ln)/.test(lettersOnly.toLowerCase())) return null
          const factors = [...m[2].matchAll(/([a-zA-Z])([⁰¹²³⁴⁵⁶⁷⁸⁹]+|\^(\d+))?/g)]
          if (!factors.length) return null
          const hasExp = factors.some(f => f[2])
          if (factors.length < 2 && !hasExp && !/[·•]/.test(t)) return null
          const expOf = (f) => !f[2] ? 1 : (f[3] ? Number(f[3])
            : Number([...f[2]].map(c => SUPD.indexOf(c)).join('')))
          const merged = {}
          for (const f of factors) merged[f[1]] = (merged[f[1]] || 0) + expOf(f)
          const coeff = m[1] ? canonicalOperand(m[1]) : 'n:1'
          if (!coeff) return null
          const body = Object.keys(merged).sort()
            .map(k => merged[k] === 1 ? k : `${k}^${merged[k]}`).join('')
          return `${coeff}|${body}`
        }
        const sMono = monomialCanon(studentAnswer); const rMono = monomialCanon(referenceAnswer)
        if (sMono && sMono === rMono) {
          return { isCorrect: true, unrecognized: false }
        }
        // 角/线段和换序：∠A+∠B、AB+CD 各项可换序，等式两侧可换；
        // ∠XYZ 顶点居中、两边排序（∠ABC 与 ∠CBA 同角）。
        const sumCanon = (v) => {
          const t = clean(v)
          if (!t.includes('+')) return null
          const termCanon = (term) => {
            let m = term.match(/^∠([A-Z])([A-Z])([A-Z])$/)
            if (m) return `∠${[m[1], m[3]].sort().join('')}${m[2]}`
            if (/^∠[A-Z]$/.test(term)) return term
            if (/^[A-Z]{2}$/.test(term)) return seg(term)
            return canonicalOperand(term)
          }
          const sideCanon = (side) => {
            const terms = side.split('+').map(termCanon)
            return terms.every(Boolean) ? [...terms].sort().join('+') : null
          }
          const sides = t.split('=')
          if (sides.length > 2) return null
          if (!/[∠]/.test(t) && !/[A-Z]{2}/.test(t)) return null
          const cs = sides.map(sideCanon)
          return cs.every(Boolean) ? [...cs].sort().join('=') : null
        }
        const sSum = sumCanon(studentAnswer); const rSum = sumCanon(referenceAnswer)
        if (sSum && sSum === rSum) {
          return { isCorrect: true, unrecognized: false }
        }
      }
    }
  }

  // 方向/旋转/角名/公因数公倍数标签假判对 + 短语值/中文分数/复合单位/
  // 方程解集假判错（2026-12-18 14:00 轮实测）：
  //   顺时针90° 对 逆时针90°、内角为60° 对 外角为60°、向东走5米 对
  //   向西走5米、最大公因数是6 对 最小公倍数是6、2的倒数 对 2 此前判对；
  //   4的平方根 对 ±2、4的算术平方根 对 2、2的倒数 对 1/2、二分之一 对
  //   1/2、百分之五十 对 50%、1小时30分 对 90分钟、2米50厘米 对
  //   250厘米、3元5角 对 3.5元、x²=4 对 x=±2、|x|=2 对 x=±2 此前判错。
  // 全部整串窄形态，解析不出的一侧不裁决。
  {
    const clean = (v) => String(v ?? '').trim().replace(/[\s$]/g, '').replace(/[−–—]/g, '-')
    const numVal = (t) => {
      let m = t.match(/^(-?\d+(?:\.\d+)?)$/)
      if (m) return Number(m[1])
      m = t.match(/^(-?\d+(?:\.\d+)?)\/(\d+(?:\.\d+)?)$/)
      if (m && Number(m[2]) !== 0) return Number(m[1]) / Number(m[2])
      m = t.match(/^(-?)√(\d+(?:\.\d+)?)$/)
      if (m) return (m[1] ? -1 : 1) * Math.sqrt(Number(m[2]))
      m = t.match(/^(-?\d+(?:\.\d+)?)%$/)
      if (m) return Number(m[1]) / 100
      return null
    }
    const valueSet = (v) => {
      const t = clean(v)
      let m = t.match(/^±(.+)$/)
      if (m) {
        const x = numVal(m[1])
        return x == null ? null : [x, -x]
      }
      if (t.includes('或')) {
        const parts = t.split('或').map(numVal)
        return parts.length >= 2 && parts.every(x => x != null) ? parts : null
      }
      const x = numVal(t)
      return x == null ? null : [x]
    }
    const setsEqual = (a, b) => {
      if (!a || !b) return null
      const norm = (s) => [...new Set(s.map(x => Math.round(x * 1e9) / 1e9))].sort((p, q) => p - q)
      const na = norm(a); const nb = norm(b)
      return na.length === nb.length && na.every((x, i) => x === nb[i])
    }
    // 旋转方向：顺时针为正、逆时针为负，按 mod 360 裁决
    // （顺时针90° 与 逆时针270° 同义判对、与逆时针90°判错）。
    const rotation = (v) => {
      const m = clean(v).match(/^(顺时针|逆时针)(?:旋转)?(\d+(?:\.\d+)?)(?:°|度)?$/)
      if (!m) return null
      const signed = (m[1] === '顺时针' ? 1 : -1) * Number(m[2])
      return ((signed % 360) + 360) % 360
    }
    const sRot = rotation(studentAnswer); const rRot = rotation(referenceAnswer)
    if (sRot != null && rRot != null) {
      return { isCorrect: sRot === rRot, unrecognized: false }
    }
    // 内角/外角、最大公因数(公约数)/最小公倍数：标签不同即确凿不等，
    // 标签相同按数值裁决。
    const labelled = (v) => {
      let m = clean(v).match(/^(内角|外角)(?:为|是|=|:|：)?(\d+(?:\.\d+)?)(?:°|度)?$/)
      if (m) return { group: '角', label: m[1], val: Number(m[2]) }
      m = clean(v).match(/^(最大公因数|最大公约数|最小公倍数)(?:为|是|=|:|：)?(\d+(?:\.\d+)?)$/)
      if (m) return { group: '公', label: m[1] === '最小公倍数' ? '最小公倍数' : '最大公因数', val: Number(m[2]) }
      return null
    }
    const sLab = labelled(studentAnswer); const rLab = labelled(referenceAnswer)
    if (sLab && rLab && sLab.group === rLab.group) {
      return { isCorrect: sLab.label === rLab.label && sLab.val === rLab.val, unrecognized: false }
    }
    // 向东/西/南/北/左/右/前/后/上/下走：方向不同即确凿不等（向左走5米
    // 对 向右走5米此前判对，2026-12-19 04:00 轮实测），方向相同按数值裁决。
    const walk = (v) => {
      const m = clean(v).match(/^向(东|西|南|北|左|右|前|后|上|下)(?:走|行|移动)?(\d+(?:\.\d+)?)(千米|米|km|m)?$/)
      if (!m) return null
      const metres = Number(m[2]) * ((m[3] === '千米' || m[3] === 'km') ? 1000 : 1)
      return { dir: m[1], val: metres }
    }
    const sWalk = walk(studentAnswer); const rWalk = walk(referenceAnswer)
    if (sWalk && rWalk) {
      return { isCorrect: sWalk.dir === rWalk.dir && sWalk.val === rWalk.val, unrecognized: false }
    }
    // 日常确切短语值（2026-12-19 04:00 轮实测）：一半 对 1/2、两成 对
    // 20%、半小时 对 30分钟、一刻钟 对 15分钟、half 对 1/2、a quarter
    // 对 1/4 此前判错。整串窄形态，值确切才裁决。
    {
      const phraseVal = (v) => {
        const t = clean(v).toLowerCase()
        if (t === '一半' || t === 'half') return { dim: 'ratio', val: 0.5 }
        if (t === 'aquarter') return { dim: 'ratio', val: 0.25 } // clean 已剥空格
        let m = t.match(/^([一二两三四五六七八九十])成$/)
        if (m) return { dim: 'ratio', val: { '一': 1, '二': 2, '两': 2, '三': 3, '四': 4, '五': 5, '六': 6, '七': 7, '八': 8, '九': 9, '十': 10 }[m[1]] / 10 }
        if (t === '半小时' || t === '半个小时') return { dim: 'time', val: 1800 }
        if (t === '一刻钟' || t === '一刻') return { dim: 'time', val: 900 }
        if (t === '半天') return { dim: 'time', val: 43200 }
        // 2026-12-19 06:00 轮：半斤 对 250克、一刻 对 15分钟、一旬 对
        // 10天、一世纪 对 100年此前判错。纯中文数字（两百/一万）已于
        // 2026-12-19 20:46 拍板放行，在 judgeAnswer 入口整串互认。
        if (t === '一旬') return { dim: 'time', val: 864000 }
        if (t === '一世纪') return { dim: 'year', val: 100 }
        if (t === '半斤') return { dim: 'mass', val: 250 }
        if (t === '半两') return { dim: 'mass', val: 25 }
        if (t === '半公斤') return { dim: 'mass', val: 500 }
        // 2026-12-19 08:00 轮：一年 对 12个月、一季度 对 3个月、
        // 一昼夜 对 24小时、一双 对 2只、一对 对 2个、一毛 对 0.1元、
        // 五毛 对 0.5元、一块钱 对 1元此前判错。整串确切短语才裁决。
        if (t === '一年') return { dim: 'month', val: 12 }
        if (t === '一季度') return { dim: 'month', val: 3 }
        if (t === '一昼夜') return { dim: 'time', val: 86400 }
        if (t === '一双' || t === '一对') return { dim: 'count', val: 2 }
        if (t === '一毛' || t === '一角钱') return { dim: 'money', val: 10 }
        if (t === '五毛') return { dim: 'money', val: 50 }
        if (t === '一块钱') return { dim: 'money', val: 100 }
        // 2026-12-19 14:00 轮：一打半 对 18个、一年半 对 18个月、
        // 一半的一半 对 1/4 此前判错。
        if (t === '一打半') return { dim: 'count', val: 18 }
        if (t === '一年半') return { dim: 'month', val: 18 }
        if (t === '一半的一半') return { dim: 'ratio', val: 0.25 }
        return null
      }
      const otherVal = (v, dim) => {
        const t = clean(v)
        if (dim === 'ratio') {
          if (t.endsWith('%')) return Number(t.slice(0, -1)) / 100
          const f = t.match(/^(-?\d+(?:\.\d+)?)\/(-?\d+(?:\.\d+)?)$/)
          if (f) return Number(f[2]) ? Number(f[1]) / Number(f[2]) : null
          const n = Number(t); return t !== '' && Number.isFinite(n) ? n : null
        }
        if (dim === 'mass') {
          const mm = t.match(/^(\d+(?:\.\d+)?)(克|千克|公斤|斤|两|吨)$/)
          return mm ? Number(mm[1]) * { '克': 1, '千克': 1000, '公斤': 1000, '斤': 500, '两': 50, '吨': 1e6 }[mm[2]] : null
        }
        if (dim === 'year') {
          const ym = t.match(/^(\d+(?:\.\d+)?)年$/)
          return ym ? Number(ym[1]) : null
        }
        if (dim === 'month') {
          const mm = t.match(/^(\d+(?:\.\d+)?)(个月|年)$/)
          return mm ? Number(mm[1]) * (mm[2] === '年' ? 12 : 1) : null
        }
        if (dim === 'count') {
          const mm = t.match(/^(\d+(?:\.\d+)?)(只|个|双|对)$/)
          return mm ? Number(mm[1]) * (['双', '对'].includes(mm[2]) ? 2 : 1) : null
        }
        if (dim === 'money') {
          const mm = t.match(/^(\d+(?:\.\d+)?)(元|角|毛|分)$/)
          return mm ? Number(mm[1]) * { '元': 100, '角': 10, '毛': 10, '分': 1 }[mm[2]] : null
        }
        const m = t.match(/^(\d+(?:\.\d+)?)(秒|分钟|分|小时|时|天)$/)
        if (!m) return null
        return Number(m[1]) * { '秒': 1, '分钟': 60, '分': 60, '小时': 3600, '时': 3600, '天': 86400 }[m[2]]
      }
      // 第一个N 对 最后一个N 此前判对（序位两端是确凿不等）
      const firstLast = (v) => {
        const m = clean(v).match(/^(第一个|最后一个)(.+)$/)
        return m ? { end: m[1], rest: m[2] } : null
      }
      const sFL = firstLast(studentAnswer); const rFL = firstLast(referenceAnswer)
      if (sFL && rFL && sFL.rest === rFL.rest) {
        return { isCorrect: sFL.end === rFL.end, unrecognized: false }
      }
      // 对立动词/方向前缀 + 相同数值尾巴是确凿不等（2026-12-19 06:00
      // 轮实测）：增加了5 对 减少了5、多5个 对 少5个、涨了5% 对 跌了5%、
      // 顺时针转30° 对 逆时针转30° 此前判对。同前缀不裁决走原通道。
      {
        // 2026-12-19 14:00 轮扩：赢了5场/输了5场、答对5题/答错5题、
        // 上车5人/下车5人、左转90°/右转90°、涨价5元/降价5元、
        // 借出5本/还回5本、出生于2010年/死亡于2010年、水深5米/水高5米
        // 此前全判对。
        const OPP = [['增加', '减少'], ['增多', '减少'], ['多', '少'], ['涨', '跌'],
          ['上升', '下降'], ['顺时针', '逆时针'], ['提前', '推迟'], ['早到', '晚到'],
          ['赢', '输'], ['答对', '答错'], ['上车', '下车'], ['左转', '右转'],
          ['涨价', '降价'], ['借出', '还回'], ['出生', '死亡'], ['水深', '水高'],
          // 2026-12-19 16:00 轮扩：开门/关门、进入/退出、开始/结束等
          // 对立动作 + 相同数值尾巴此前全判对。
          ['开门', '关门'], ['打开', '关闭'], ['点燃', '熄灭'], ['穿上', '脱下'],
          ['戴上', '摘下'], ['装入', '取出'], ['放入', '拿出'], ['升起', '落下'],
          ['抬起', '放下'], ['坐下', '站起'], ['睡着', '醒来'], ['出发', '到达'],
          ['离开', '回到'], ['进入', '退出'], ['开始', '结束']]
        const oppParse = (v) => {
          const t = clean(v)
          for (const [a, b] of OPP) {
            for (const p of [a, b]) {
              if (t.startsWith(p)) {
                const rest = t.slice(p.length)
                if (/^(?:了|转|于)?\d/.test(rest)) return { pair: `${a}/${b}`, p, rest }
              }
            }
          }
          return null
        }
        const sOpp = oppParse(studentAnswer); const rOpp = oppParse(referenceAnswer)
        if (sOpp && rOpp && sOpp.pair === rOpp.pair && sOpp.p !== rOpp.p && sOpp.rest === rOpp.rest) {
          return { isCorrect: false, unrecognized: false }
        }
      }
      // 比较方向互换是确凿不等（2026-12-19 16:00 轮实测）：男生比女生
      // 多5人 对 女生比男生多5人、甲比乙高5厘米 对 乙比甲高5厘米、
      // 3比2多1 对 2比3多1 此前判对。比较词与数值尾巴须完全相同才拦，
      // 「男生比女生多5人」对「女生比男生少5人」这类等价改写不拦。
      {
        const cmpParse = (v) => {
          const m = clean(v).match(/^(.+?)比(.+?)(多|少|高|矮|大|小|长|短|重|轻|快|慢)(\d.*)$/)
          return m ? { left: m[1], right: m[2], tail: m[3] + m[4] } : null
        }
        const sCmp = cmpParse(studentAnswer); const rCmp = cmpParse(referenceAnswer)
        if (sCmp && rCmp && sCmp.left !== sCmp.right &&
            sCmp.left === rCmp.right && sCmp.right === rCmp.left && sCmp.tail === rCmp.tail) {
          return { isCorrect: false, unrecognized: false }
        }
      }
      // 「了X」与「到原来的X」不是一回事（2026-12-19 18:00 轮实测）：
      // 减少了1/3 对 减少到原来的1/3、缩小了1/3 对 缩小到原来的1/3
      // 此前判对（剩2/3 与剩1/3）。唯一例外是减少类恰好一半：
      // 减少了50%/1/2 与减少到原来的50%/1/2 同义。百分数等价改写
      // 增长到原来的120%＝增长了20%、减少到原来的80%＝减少了20%
      // 此前判错，一并按值裁决。整串窄形态，尾巴须纯数值/%/分数/倍。
      {
        const UP = ['增加', '增长', '提高', '扩大']
        const DOWN = ['减少', '降低', '缩小', '下降']
        const chgParse = (v) => {
          const m = clean(v).match(/^(增加|增长|提高|扩大|减少|降低|缩小|下降)(了|到原来的|到)(.+)$/)
          if (!m || !/^[\d./%倍]+$/.test(m[3])) return null
          return { verb: m[1], kind: m[2] === '了' ? 'by' : 'to', tail: m[3] }
        }
        const sChg = chgParse(studentAnswer); const rChg = chgParse(referenceAnswer)
        if (sChg && rChg && sChg.verb === rChg.verb && sChg.kind !== rChg.kind) {
          const by = sChg.kind === 'by' ? sChg : rChg
          const to = sChg.kind === 'to' ? sChg : rChg
          const pct = (t) => { const m = t.match(/^(\d+(?:\.\d+)?)%$/); return m ? Number(m[1]) : null }
          const byPct = pct(by.tail); const toPct = pct(to.tail)
          if (byPct != null && toPct != null) {
            const equiv = UP.includes(by.verb)
              ? Math.abs(toPct - (100 + byPct)) < 1e-9
              : Math.abs(toPct - (100 - byPct)) < 1e-9
            return { isCorrect: equiv, unrecognized: false }
          }
          if (by.tail === to.tail) {
            const halfEquiv = DOWN.includes(by.verb) && (by.tail === '1/2')
            return { isCorrect: halfEquiv, unrecognized: false }
          }
        }
      }
      // 利率周期与样本/总体标签是语义（2026-12-19 18:00 轮实测）：
      // 年利率3% 对 月利率3%、日利率3% 对 月利率3%、样本容量50 对
      // 总体容量50 此前判对。同标签不裁决走原通道。
      {
        const rate = (v) => {
          const m = clean(v).match(/^(年|月|日)利率(.+)$/)
          return m && /\d/.test(m[2]) ? { p: m[1], rest: m[2] } : null
        }
        const sRate = rate(studentAnswer); const rRate = rate(referenceAnswer)
        if (sRate && rRate && sRate.rest === rRate.rest && sRate.p !== rRate.p) {
          return { isCorrect: false, unrecognized: false }
        }
        const pop = (v) => {
          const m = clean(v).match(/^(样本|总体)(.+)$/)
          return m && /\d/.test(m[2]) ? { p: m[1], rest: m[2] } : null
        }
        const sPop = pop(studentAnswer); const rPop = pop(referenceAnswer)
        if (sPop && rPop && sPop.rest === rPop.rest && sPop.p !== rPop.p) {
          return { isCorrect: false, unrecognized: false }
        }
      }
      // 每小时速度等价写法（2026-12-19 18:00 轮实测）：每小时60千米
      // 对 60千米/时、60km/h 对 每小时60千米此前判错（每分钟/每秒
      // 形态已有通道）。归一后整串相等才判对，不等不裁决。
      {
        const speedCanon = (v) => clean(v)
          .replace(/^每小时(?:行|走)?(\d+(?:\.\d+)?)(千米|公里|米)$/, '$1$2/时')
          .replace(/^(\d+(?:\.\d+)?)km\/h$/i, '$1千米/时')
          .replace(/公里/g, '千米')
        const sSp = speedCanon(studentAnswer); const rSp = speedCanon(referenceAnswer)
        if (sSp === rSp && /^\d+(?:\.\d+)?(?:千米|米)\/时$/.test(sSp)) {
          return { isCorrect: true, unrecognized: false }
        }
      }
      // 点/线段字母本身是语义：A点坐标5 对 B点坐标5、A点坐标(2,3) 对
      // B点坐标(2,3)、线段AB长5厘米 对 线段CD长5厘米此前判对；线段BA
      // 与 AB 同段不拦。
      {
        const pt = (v) => {
          const m = clean(v).match(/^([A-Z])点(.+)$/)
          return m && /\d/.test(m[2]) ? { id: m[1], rest: m[2] } : null
        }
        const sPt = pt(studentAnswer); const rPt = pt(referenceAnswer)
        if (sPt && rPt && sPt.rest === rPt.rest && sPt.id !== rPt.id) {
          return { isCorrect: false, unrecognized: false }
        }
        const seg = (v) => {
          const m = clean(v).match(/^线段([A-Z]{2})(.+)$/)
          return m && /\d/.test(m[2]) ? { id: m[1], rest: m[2] } : null
        }
        const sSeg = seg(studentAnswer); const rSeg = seg(referenceAnswer)
        if (sSeg && rSeg && sSeg.rest === rSeg.rest &&
            sSeg.id !== rSeg.id && sSeg.id !== rSeg.id.split('').reverse().join('')) {
          return { isCorrect: false, unrecognized: false }
        }
      }
      const sPh = phraseVal(studentAnswer); const rPh = phraseVal(referenceAnswer)
      if (sPh || rPh) {
        const ph = sPh || rPh
        const other = sPh && rPh ? (sPh.dim === rPh.dim ? rPh.val : null)
          : otherVal(sPh ? referenceAnswer : studentAnswer, ph.dim)
        if (other != null) return { isCorrect: Math.abs(ph.val - other) < 1e-9, unrecognized: false }
      }
    }
    // 「n的平方根/算术平方根/立方根/倒数/相反数/绝对值/平方/立方」短语值：
    // 与数值/±/或列举按值集合裁决（4的平方根 对 2 判错、 对 ±2 判对）。
    const phraseSet = (v) => {
      const m = clean(v).match(/^(-?\d+(?:\.\d+)?)的(算术平方根|平方根|立方根|倒数|相反数|绝对值|平方|立方)$/)
      if (!m) return null
      const n = Number(m[1])
      switch (m[2]) {
        case '平方根': return n < 0 ? null : [Math.sqrt(n), -Math.sqrt(n)]
        case '算术平方根': return n < 0 ? null : [Math.sqrt(n)]
        case '立方根': return [Math.cbrt(n)]
        case '倒数': return n === 0 ? null : [1 / n]
        case '相反数': return [-n]
        case '绝对值': return [Math.abs(n)]
        case '平方': return [n * n]
        case '立方': return [n * n * n]
        default: return null
      }
    }
    const sPhrase = phraseSet(studentAnswer); const rPhrase = phraseSet(referenceAnswer)
    if (sPhrase || rPhrase) {
      const eq = setsEqual(sPhrase || valueSet(studentAnswer), rPhrase || valueSet(referenceAnswer))
      if (eq != null) return { isCorrect: eq, unrecognized: false }
    }
    // 中文分数：二分之一、百分之五十、千分之五，与数值/分数/百分数裁决。
    const cnInt = (s) => {
      const D = { '零': 0, '一': 1, '二': 2, '三': 3, '四': 4, '五': 5, '六': 6, '七': 7, '八': 8, '九': 9 }
      if (/^[零一二三四五六七八九]$/.test(s)) return D[s]
      if (s === '百') return 100
      if (s === '千') return 1000
      let m = s.match(/^([一二三四五六七八九])?十([一二三四五六七八九])?$/)
      if (m) return (m[1] ? D[m[1]] : 1) * 10 + (m[2] ? D[m[2]] : 0)
      m = s.match(/^([一二三四五六七八九])百(?:([一二三四五六七八九])十([一二三四五六七八九])?|零([一二三四五六七八九]))?$/)
      if (m) return D[m[1]] * 100 + (m[2] ? D[m[2]] * 10 + (m[3] ? D[m[3]] : 0) : (m[4] ? D[m[4]] : 0))
      return null
    }
    const cnFraction = (v) => {
      const m = clean(v).match(/^([零一二三四五六七八九十百千]+)分之([零一二三四五六七八九十百]+)$/)
      if (!m) return null
      const den = cnInt(m[1]); const num = cnInt(m[2])
      return den && num != null ? num / den : null
    }
    const sCnF = cnFraction(studentAnswer); const rCnF = cnFraction(referenceAnswer)
    if (sCnF != null || rCnF != null) {
      const eq = setsEqual(sCnF != null ? [sCnF] : valueSet(studentAnswer),
        rCnF != null ? [rCnF] : valueSet(referenceAnswer))
      if (eq != null) return { isCorrect: eq, unrecognized: false }
    }
    // 复合单位：1小时30分、2米50厘米、3元5角、1千克500克。
    // 两侧都须整串解析为同一量纲的「数值+单位」序列，且至少一侧复合。
    const unitTotal = (v) => {
      const t = clean(v)
      const money = /元|角/.test(t)
      const UNITS = {
        '小时': ['time', 60], '时': ['time', 60], '分钟': ['time', 1], '秒': ['time', 1 / 60],
        // 2026-12-20 轮：1h30min 对 90min、2min30s 对 150s 此前判错（复合单位缺英文时分秒）。
        'h': ['time', 60], 'min': ['time', 1], 's': ['time', 1 / 60],
        '千米': ['len', 1000], 'km': ['len', 1000], '米': ['len', 1], 'm': ['len', 1],
        '分米': ['len', 0.1], 'dm': ['len', 0.1], '厘米': ['len', 0.01], 'cm': ['len', 0.01],
        '毫米': ['len', 0.001], 'mm': ['len', 0.001],
        '千克': ['mass', 1000], 'kg': ['mass', 1000], '克': ['mass', 1], 'g': ['mass', 1],
        // 2026-12-19 14:00 轮：1吨500千克 对 1500千克此前判错（复合单位缺吨/公斤/斤/两）。
        '吨': ['mass', 1e6], '公斤': ['mass', 1000], '斤': ['mass', 500], '两': ['mass', 50],
        '元': ['money', 100], '角': ['money', 10],
      }
      UNITS['分'] = money ? ['money', 1] : ['time', 1]
      const re = /(\d+(?:\.\d+)?)(小时|分钟|千米|分米|厘米|毫米|千克|公斤|min|km|dm|cm|mm|kg|时|分|秒|米|m|h|s|吨|斤|两|克|g|元|角)/g
      let total = 0; let dim = null; let count = 0; let consumed = ''
      for (const m of t.matchAll(re)) {
        const [d, factor] = UNITS[m[2]]
        if (dim && dim !== d) return null
        dim = d; total += Number(m[1]) * factor; count++; consumed += m[0]
      }
      return consumed === t && count >= 1 ? { dim, total, count } : null
    }
    const sUnit = unitTotal(studentAnswer); const rUnit = unitTotal(referenceAnswer)
    if (sUnit && rUnit && sUnit.dim === rUnit.dim && (sUnit.count >= 2 || rUnit.count >= 2)) {
      return { isCorrect: Math.abs(sUnit.total - rUnit.total) < 1e-9, unrecognized: false }
    }
    // x²=a、|x|=a 与 x=±b / x=b或x=-b / x=b 按解集裁决（变量须一致）。
    const eqSolutionSet = (v) => {
      const t = clean(v)
      let m = t.match(/^([a-zA-Z])(?:²|\^2)=(\d+(?:\.\d+)?)$/)
      if (m) return { var: m[1], set: [Math.sqrt(Number(m[2])), -Math.sqrt(Number(m[2]))] }
      m = t.match(/^\|([a-zA-Z])\|=(\d+(?:\.\d+)?)$/)
      if (m) return { var: m[1], set: [Number(m[2]), -Number(m[2])] }
      m = t.match(/^([a-zA-Z])=(.+)$/)
      if (m) {
        const inner = m[2].includes('或')
          ? m[2].split('或').map(s => {
              const mm = s.match(new RegExp(`^${m[1]}=(.+)$`))
              return numVal(mm ? mm[1] : s)
            })
          : (() => { const s = valueSet(m[2]); return s })()
        if (inner && inner.every(x => x != null)) return { var: m[1], set: inner }
      }
      return null
    }
    const sEq = eqSolutionSet(studentAnswer); const rEq = eqSolutionSet(referenceAnswer)
    const isSquareOrAbs = (v) => /^[a-zA-Z](?:²|\^2)=/.test(clean(v)) || /^\|[a-zA-Z]\|=/.test(clean(v))
    if (sEq && rEq && sEq.var === rEq.var && (isSquareOrAbs(studentAnswer) || isSquareOrAbs(referenceAnswer))) {
      const eq = setsEqual(sEq.set, rEq.set)
      if (eq != null) return { isCorrect: eq, unrecognized: false }
    }
  }

  // 根式/π/三角和、比式、或-且、中文量名假判对与多项式换序假判错
  // （2026-12-18 08:00 轮实测）：
  //   √2+√3 对 √5、2√2 对 √2、√3-√2 对 √2-√3、a:b=2:3 对 a:b=3:2、
  //   a:b:c=1:2:3 对 1:3:2、x=2或x=3 对 x=2且x=3、-(2) 对 2、
  //   周长为10 对 面积为10、半径为5 对 直径为5 此前判对；
  //   sin30°+cos60° 对 1、|-2|+|3| 对 5、π+π 对 2π、a:b=2:4 对 1:2、
  //   a²+b²=c² 对 b²+a²=c²、2x+3y=5 对 3y+2x=5、x₁+x₂=5 对 x₂+x₁=5、
  //   x₁x₂ 对 x₂x₁、第一象限 对 第1象限、弧AB 对 弧BA、⊙O 对 圆O、
  //   △ABC≌△DEF 对 △BAC≌△EDF 此前判错。全部整串窄形态。
  {
    const clean = (v) => String(v ?? '').trim().replace(/[\s$]/g, '').replace(/[−–—]/g, '-')
    // 纯数值式（含 √/π/特殊角三角/绝对值/-(n)）按确切值裁决：
    // 两侧都能算出确切值且至少一侧带特殊符号时，相等判对、不等判错。
    // 含 ≈/%/°/字母/中文的一律不进（近似值口径不擅自收紧）。
    const pureValue = (v) => {
      let t = clean(v).replace(/[·•]/g, '×')
      const hasAbs = t.includes('|')
      let hasTrig = false
      t = t.replace(/(sin|cos|tan)(²|\^2)?\(?(\d+(?:\.\d+)?)(?:°|度)\)?/gi, (m, fn, sq, ang) => {
        const val = SPECIAL_TRIG_VALUES[fn.toLowerCase()][Number(ang)]
        if (val == null) return m
        hasTrig = true
        return `(${sq ? val * val : val})`
      })
      let guard = 0
      while (t.includes('|') && guard++ < 5) {
        const nt = t.replace(/\|([^|]+)\|/g, (m, inner) => {
          const iv = evalMathValue(inner)
          return iv == null ? m : `(${Math.abs(iv)})`
        })
        if (nt === t) break
        t = nt
      }
      // 幂式亦须按值裁决：2^3 对 3^2、(-2)² 对 -2² 此前数字袋相同判对
      // （2026-12-18 10:00 轮实测）。纯数值幂两侧可算，相等判对、不等判错。
      const special = hasTrig || hasAbs || /[√π]/.test(t) || /^-\(/.test(clean(v)) ||
        /\^|[⁰¹²³⁴⁵⁶⁷⁸⁹]/.test(clean(v))
      t = t.replace(/π/g, '(3.141592653589793)')
      if (!/^[\d.+\-*/()√×÷^⁰¹²³⁴⁵⁶⁷⁸⁹⁻]+$/.test(t)) return null
      const val = evalMathValue(t)
      return val == null ? null : { val: Math.round(val * 1e9) / 1e9, special }
    }
    const sPure = pureValue(studentAnswer); const rPure = pureValue(referenceAnswer)
    if (sPure && rPure && (sPure.special || rPure.special)) {
      return { isCorrect: sPure.val === rPure.val, unrecognized: false }
    }
    // 比式：a:b=2:3 与 a:b=3:2 顺序即语义；a:b=2:4 与 1:2 同比判对；
    // b:a=3:2 与 a:b=2:3 按字母对位成比例亦判对。字母集合不同不裁决。
    const ratioEq = (v) => {
      const m = clean(v).match(/^([a-zA-Z甲乙丙丁](?::[a-zA-Z甲乙丙丁])+)=([\d.]+(?::[\d.]+)+)$/)
      if (!m) return null
      const letters = m[1].split(':')
      const vals = m[2].split(':').map(Number)
      if (letters.length !== vals.length || vals.some(x => !isFinite(x) || x === 0)) return null
      if (new Set(letters).size !== letters.length) return null
      return Object.fromEntries(letters.map((l, i) => [l, vals[i]]))
    }
    const sRatio = ratioEq(studentAnswer); const rRatio = ratioEq(referenceAnswer)
    if (sRatio && rRatio) {
      const keys = Object.keys(sRatio)
      if (keys.length === Object.keys(rRatio).length && keys.every(k => k in rRatio)) {
        const scale = sRatio[keys[0]] / rRatio[keys[0]]
        const eq = keys.every(k => Math.abs(sRatio[k] / rRatio[k] - scale) < 1e-9)
        return { isCorrect: eq, unrecognized: false }
      }
    }
    // 或/且连接词本身是语义：分段集合相同但连接词不同是确凿不等
    // （x=2或x=3 对 x=2且x=3、2或3 对 2且3）。
    const connectorSegs = (v) => {
      const t = clean(v)
      const hasOr = t.includes('或'); const hasAnd = t.includes('且')
      if (hasOr === hasAnd) return null
      const segs = t.split(hasOr ? '或' : '且')
      if (segs.length < 2 || segs.some(s => !s)) return null
      return { conn: hasOr ? '或' : '且', segs: [...segs].sort().join('|') }
    }
    const sConn = connectorSegs(studentAnswer); const rConn = connectorSegs(referenceAnswer)
    if (sConn && rConn && sConn.segs === rConn.segs && sConn.conn !== rConn.conn) {
      return { isCorrect: false, unrecognized: false }
    }
    // 中文量名不同是确凿不等（周长/面积/半径/直径…数值相同也掩盖不了）；
    // 量名相同不裁决，仍走原通道比数值与单位。
    // 2026-12-19 00:00 轮扩表：上底长/下底长、斜边长/直角边长（量名带「长」
    // 后缀此前匹配不上）、对边/邻边、增长量、本息、边心距、两根之和/积、
    // 商/余数、倒数/相反数/绝对值、平方根/算术平方根/立方根、底数/指数、
    // 系数/次数/项数/常数项、密度(g/cm³)/电压对电阻(Ω)/热量对温度(℃)
    // （单位字符此前不认）数值相同此前全判对。侧棱长对棱长、质因数对因数
    // 是泛称后缀放行，不拦。
    // 2026-12-19 02:00 轮扩表：单标签归属（男生20人 对 女生20人、
    // 甲队5分 对 乙队5分、上午5题 对 下午5题）此前判对；男同学=男生、
    // 早上=上午、傍晚=晚上同义归一防误伤。
    // 2026-12-19 06:00 轮扩表：第一名/最后一名、上限/下限、进口/出口、
    // 借入/借出、正数/负数、奇数/偶数、质数/合数、锐角/钝角/直角/平角、
    // 左眼/右眼、东边/西边、昨天/今天、去年/今年、爸爸/妈妈、哥哥/弟弟
    // 等数值相同此前全判对；父亲=爸爸、母亲=妈妈同义归一防误伤。
    // 2026-12-19 08:00 轮扩表：学科（语文90分 对 数学90分）、上/下学期、
    // 上/下册第N页、四季、男孩/女孩、老师/学生、城市/农村、室内/室外、
    // 课前/课后、左/右/前/后/里/外/上/下面、上/下半场、白天/夜晚、
    // 凸/凹透镜、实/虚像、串/并联、吸/放热、熔化/凝固、氧化/还原、
    // 植物/动物、显/隐性、阳/阴性、酸/碱性、导体/绝缘体、金属/非金属、
    // 等腰/等边三角形、平行四边形/矩形、圆柱/圆锥、长方体/正方体、
    // 一次/二次函数、正/反比例、内角和/外角和、中心/轴对称、
    // 必然/不可能事件、有理/无理数、单项/多项式、整/分式、被减数/减数、
    // 真/假分数、内/外心、内切/外接圆、切/割线、优/劣弧、初赛/决赛、
    // 放大/缩小等数值相同此前全判对；春天=春季、男孩=男生、教师=老师、
    // 夜晚=晚上同义归一防误伤。
    const quantityLabel = (v) => {
      // 2026-12-18 10:00 轮扩表：最大值/最小值、上底/下底、长/宽/高/底、
      // 母线/底面半径、公差/公比、首项/末项、期望/方差、平均数/中位数/众数、
      // 斜边/直角边、顶角/底角、概率/频率、利润率/增长率、单价/总价等
      // 数值相同此前全判对。同义量名归一（高度=高、长度=长、重量=质量、
      // 底边=底），防扩表误伤同义写法。
      // 2026-12-18 16:00 轮扩表：盈利/亏损、收入/支出、分子/分母、
      // 被除数/除数、和/差/积/商、横坐标/纵坐标、电压/电流、入射角/
      // 反射角、极大值/极小值、密度/压强、温度/湿度、功率/功、焦距/
      // 物距等数值相同此前全判对。盈利与利润同义归一，防误伤。
      const m = clean(v).match(/^(上学期|下学期|上半场|下半场|前半段|后半段|等腰三角形|等边三角形|直角三角形|锐角三角形|钝角三角形|平行四边形|正比例函数|反比例函数|一次函数|二次函数|内角和|外角和|中心对称|轴对称|必然事件|不可能事件|随机事件|凸透镜|凹透镜|语文|数学|英语|物理|化学|生物|地理|历史|道法|政治|体育|美术|音乐|科学|上册|下册|春季|夏季|秋季|冬季|春天|夏天|秋天|冬天|男孩|女孩|男人|女人|老师|教师|学生|城市|农村|国内|国外|室内|室外|课前|课后|饭前|饭后|考前|考后|白天|白昼|夜晚|左边|右边|前面|后面|里面|外面|上面|下面|实像|虚像|串联|并联|吸热|放热|熔化|凝固|汽化|液化|升华|凝华|氧化|还原|植物|动物|显性|隐性|阳性|阴性|酸性|碱性|导体|绝缘体|非金属|金属|放大|缩小|矩形|菱形|正方形|梯形|圆柱|圆锥|长方体|正方体|正比例|反比例|有理数|无理数|正整数|负整数|整数|分数|自然数|单项式|多项式|整式|分式|被减数|减数|真分数|假分数|内心|外心|重心|垂心|内切圆|外接圆|切线|割线|优弧|劣弧|初赛|决赛|先生|女士|第一名|最后一名|上限|下限|进口|出口|借入|借出|正数|负数|奇数|偶数|质数|合数|锐角|钝角|直角|平角|周角|左眼|右眼|东边|西边|南边|北边|昨天|今天|明天|去年|今年|明年|爸爸|妈妈|父亲|母亲|哥哥|弟弟|姐姐|妹妹|爷爷|奶奶|外公|外婆|两根之和|两根之积|算术平方根|最大公因数|最大公约数|最小公倍数|同类项系数|顶点坐标|交点坐标|中心坐标|额定电压|实际电压|额定电流|实际电流|溶质质量分数|相对原子质量|顺流速度|逆流速度|最高分|最低分|最高|最低|最长边|最短边|买入价|卖出价|月初|月末|年初|年末|起点|终点|上坡|下坡|上方|下方|标价|男同学|女同学|甲队|乙队|丙队|丁队|男生|女生|上午|下午|晚上|早上|中午|傍晚|样本平均数|总体平均数|角平分线长|加权平均数|内切圆半径|外接圆半径|中位线长|垂线段长|斜线段长|对角线长|底边长|额定功率|实际功率|样本容量|扇形面积|角平分线|平均速度|瞬时速度|原子序数|底面半径|同旁内角|圆面积|圆周长|中线长|高线长|母线长|割线长|切线长|中位线|垂线段|斜线段|对角线|弦心距|相似比|面积比|周长比|位似比|自变量|因变量|倾斜角|初速度|末速度|加速度|比热容|电功率|质子数|中子数|电子数|溶解度|表面积|侧面积|底面积|最大值|最小值|极大值|极小值|平均数|中位数|标准差|利润率|增长率|判别式|直角边|圆心角|圆周角|入射角|反射角|折射角|对顶角|邻补角|同位角|内错角|横坐标|纵坐标|被除数|摩擦力|高线|中线|坡度|坡角|仰角|俯角|余角|补角|组距|组数|拉力|压力|内能|电功|总体|容积|斜高|周长|面积|体积|长度|高度|宽度|深度|质量|重量|速度|时间|距离|路程|角度|半径|直径|弦长|弧长|上底|下底|母线|公差|公比|首项|末项|期望|方差|众数|极差|概率|频率|频数|单价|总价|进价|售价|原价|现价|成本|利润|盈利|亏损|收入|支出|本金|利息|利率|增长量|减少量|本息和|本息|边心距|侧棱|棱长|对边|邻边|内角|外角|余数|质因数|因数|倍数|倒数|相反数|绝对值|平方根|立方根|底数|指数|系数|次数|项数|常数项|税率|税额|电荷量|波速|声速|光速|坐标|斜率|截距|斜边|腰长|底边|底长|顶角|底角|投影|除数|分子|分母|电压|电流|电阻|功率|热量|温度|湿度|密度|压强|浮力|重力|振幅|波长|周期|焦距|物距|像距|长|宽|高|底|腰|和|差|积|商|功|棱|根)(?:长)?(?:为|是|=|:|：|第)?(-?\d+(?:\.\d+)?(?:\/\d+)?)([a-zA-Z°²³%Ω℃\u4e00-\u9fa5][a-zA-Z°²³%Ω℃/\u4e00-\u9fa5]*)?$/)
      if (!m) return null
      const SYN = { '高度': '高', '长度': '长', '宽度': '宽', '重量': '质量', '底边': '底', '底长': '底', '腰长': '腰', '盈利': '利润', '圆周长': '周长', '母线长': '母线', '中线长': '中线', '中位线长': '中位线', '角平分线长': '角平分线', '高线长': '高线', '垂线段长': '垂线段', '斜线段长': '斜线段', '割线长': '割线', '对角线长': '对角线', '底边长': '底', '最大公约数': '最大公因数', '本息和': '本息', '棱长': '棱', '男同学': '男生', '女同学': '女生', '早上': '上午', '傍晚': '晚上', '父亲': '爸爸', '母亲': '妈妈', '春天': '春季', '夏天': '夏季', '秋天': '秋季', '冬天': '冬季', '男孩': '男生', '女孩': '女生', '教师': '老师', '夜晚': '晚上', '白昼': '白天' }
      const val = m[2].includes('/') ? Number(m[2].split('/')[0]) / Number(m[2].split('/')[1]) : Number(m[2])
      return { label: SYN[m[1]] || m[1], val, unit: m[3] || '' }
    }
    const sQty = quantityLabel(studentAnswer); const rQty = quantityLabel(referenceAnswer)
    // 2026-12-18 22:00 轮扩表：中线/中位线/角平分线/高线、相似比/面积比/
    // 周长比、坡角/仰角/俯角、余角/补角、组距/组数、自变量/因变量、
    // 初/末/平均/瞬时速度、加速度、拉力/压力、比热容/内能、电功/电功率、
    // 额定/实际功率、质子数/中子数/电子数、原子序数、溶质质量分数/溶解度、
    // 样本/总体平均数、样本容量/总体、容积/体积、弦心距、斜高、扇形/圆面积
    // 等数值相同此前全判对。泛称后缀放行：一侧是泛称（面积/周长/半径/长/
    // 功率/速度/平均数…）且另一侧以它结尾时不拦（扇形面积对面积、内切圆
    // 半径对半径、额定功率对功率是同义泛称，不是确凿不等）。
    const GENERIC_QTY = ['面积', '周长', '半径', '长', '功率', '速度', '平均数', '质量', '角度', '距离', '时间', '体积', '温度', '频率', '概率', '功', '因数', '棱', '系数', '坐标', '电压', '电流']
    const genericSuffix = (a, b) =>
      !['加速度', '角速度'].includes(a) && !['加速度', '角速度'].includes(b) &&
      ((GENERIC_QTY.includes(a) && b.length > a.length && b.endsWith(a)) ||
      (GENERIC_QTY.includes(b) && a.length > b.length && a.endsWith(b)))
    if (sQty && rQty && sQty.label !== rQty.label) {
      if (!genericSuffix(sQty.label, rQty.label)) {
        return { isCorrect: false, unrecognized: false }
      }
      // 泛称同值同单位直接判对：额定电压为6V 对 电压为6V、额定功率为6W
      // 对 功率为6W 此前带单位时后续通道仍判错（无单位时判对）。
      if (Math.abs(sQty.val - rQty.val) < 1e-9 && sQty.unit === rQty.unit) {
        return { isCorrect: true, unrecognized: false }
      }
    }
    // 坐标标签本身是语义：顶点坐标为(2,3) 对 交点坐标为(2,3) 此前判对；
    // 泛称「坐标」对顶点坐标同值判对。项数对第N项同理（项数为10 对 第10项为10）。
    const coordLabel = (v) => {
      const m = clean(v).match(/^(顶点坐标|交点坐标|中心坐标|坐标)(?:为|是|=)?\((.+)\)$/)
      return m ? { label: m[1], rest: m[2] } : null
    }
    const sCoord = coordLabel(studentAnswer); const rCoord = coordLabel(referenceAnswer)
    if (sCoord && rCoord && sCoord.rest === rCoord.rest) {
      const generic = sCoord.label === '坐标' || rCoord.label === '坐标'
      return { isCorrect: generic || sCoord.label === rCoord.label, unrecognized: false }
    }
    const ordinalItem = (v) => /^第\d+项(?:为|是|=)?-?\d/.test(clean(v))
    if ((ordinalItem(studentAnswer) && ['项数', '首项', '末项', '公差', '公比'].includes(rQty?.label)) ||
        (ordinalItem(referenceAnswer) && ['项数', '首项', '末项', '公差', '公比'].includes(sQty?.label))) {
      return { isCorrect: false, unrecognized: false }
    }
    // 单标签归属本身是语义（2026-12-19 02:00 轮实测）：一班30人 对
    // 二班30人、A组5人 对 B组5人、A队5分B队3分互换、周一 对 星期二、
    // 第一天5页 对 第二天5页、他有5本 对 她有5本此前判对；
    // 一班30人 对 1班30人、周一 对 星期一、周日 对 星期天此前判错。
    // 全部整串窄形态，标签族不同不裁决（A队 对 甲队不猜同队）。
    {
      const CN_N = { '一': 1, '二': 2, '三': 3, '四': 4, '五': 5, '六': 6, '七': 7, '八': 8, '九': 9 }
      const cnOrdinal = (t) => {
        if (/^\d+$/.test(t)) return Number(t)
        if (t === '十') return 10
        let m = t.match(/^十([一二三四五六七八九])$/); if (m) return 10 + CN_N[m[1]]
        m = t.match(/^([一二三四五六七八九])十([一二三四五六七八九])?$/)
        if (m) return CN_N[m[1]] * 10 + (m[2] ? CN_N[m[2]] : 0)
        return CN_N[t] ?? null
      }
      const classGroup = (v) => {
        const m = clean(v).match(/^([一二三四五六七八九十]+|\d+)(班|组|队|年级)(?:为|是)?(\d+(?:\.\d+)?)([a-zA-Z%\u4e00-\u9fa5]*)$/)
        if (!m) return null
        const n = cnOrdinal(m[1]); if (n == null) return null
        return { key: `${n}${m[2]}`, val: Number(m[3]), unit: m[4] }
      }
      const sCG = classGroup(studentAnswer); const rCG = classGroup(referenceAnswer)
      if (sCG && rCG && (sCG.unit === rCG.unit || !sCG.unit || !rCG.unit)) {
        return { isCorrect: sCG.key === rCG.key && Math.abs(sCG.val - rCG.val) < 1e-9, unrecognized: false }
      }
      const latinGroup = (v) => {
        const m = clean(v).match(/^([A-Za-z])(队|组|班|地)(?:为|是)?(\d+(?:\.\d+)?)([a-zA-Z%\u4e00-\u9fa5]*)$/)
        return m ? { key: `${m[1].toUpperCase()}${m[2]}`, val: Number(m[3]), unit: m[4] } : null
      }
      const sLG = latinGroup(studentAnswer); const rLG = latinGroup(referenceAnswer)
      if (sLG && rLG && (sLG.unit === rLG.unit || !sLG.unit || !rLG.unit)) {
        return { isCorrect: sLG.key === rLG.key && Math.abs(sLG.val - rLG.val) < 1e-9, unrecognized: false }
      }
      const weekday = (v) => {
        const m = clean(v).match(/^(?:周|星期|礼拜)([一二三四五六日天])(.*)$/)
        if (!m) return null
        const day = (m[1] === '日' || m[1] === '天') ? 7 : CN_N[m[1]]
        return `${day}|${m[2]}`
      }
      const sWD = weekday(studentAnswer); const rWD = weekday(referenceAnswer)
      if (sWD && rWD) return { isCorrect: sWD === rWD, unrecognized: false }
      const ordinalRest = (v) => {
        const m = clean(v).match(/^第([一二三四五六七八九十]+|\d+)(天|次|个|组|排|列|行|章|象限|问)(.+)$/)
        if (!m) return null
        const n = cnOrdinal(m[1]); if (n == null) return null
        return { n, suffix: m[2], rest: m[3] }
      }
      const sOR = ordinalRest(studentAnswer); const rOR = ordinalRest(referenceAnswer)
      if (sOR && rOR && sOR.suffix === rOR.suffix && sOR.rest === rOR.rest) {
        return { isCorrect: sOR.n === rOR.n, unrecognized: false }
      }
      // 轴名本身是语义：x轴上5 对 y轴上5、横轴5 对 纵轴5 此前判对；
      // x轴上5 对 横轴上5 同义判对。前5名 对 后5名 此前判对。
      const axisVal = (v) => {
        const m = clean(v).match(/^([xyXY]|横|纵)轴(?:上)?(?:为|是|=)?(-?\d+(?:\.\d+)?(?:\/\d+)?)([a-zA-Z°%\u4e00-\u9fa5]*)$/)
        if (!m) return null
        const axis = (m[1] === '横' || m[1].toLowerCase() === 'x') ? 'x' : 'y'
        const num = m[2].includes('/') ? Number(m[2].split('/')[0]) / Number(m[2].split('/')[1]) : Number(m[2])
        return { axis, num, unit: m[3] }
      }
      const sAx = axisVal(studentAnswer); const rAx = axisVal(referenceAnswer)
      if (sAx && rAx && (sAx.unit === rAx.unit || !sAx.unit || !rAx.unit)) {
        return { isCorrect: sAx.axis === rAx.axis && Math.abs(sAx.num - rAx.num) < 1e-9, unrecognized: false }
      }
      const frontBack = (v) => {
        const m = clean(v).match(/^([前后])(\d+(?:\.\d+)?)(名|排|位|个)$/)
        return m ? { side: m[1], num: Number(m[2]), unit: m[3] } : null
      }
      const sFB = frontBack(studentAnswer); const rFB = frontBack(referenceAnswer)
      if (sFB && rFB && sFB.unit === rFB.unit) {
        return { isCorrect: sFB.side === rFB.side && Math.abs(sFB.num - rFB.num) < 1e-9, unrecognized: false }
      }
      const pronounHas = (v) => {
        const m = clean(v).match(/^(他|她|我|你|甲|乙|丙|丁)有(\d+(?:\.\d+)?)([a-zA-Z%\u4e00-\u9fa5]*)$/)
        return m ? { who: m[1], val: Number(m[2]), unit: m[3] } : null
      }
      const sPH = pronounHas(studentAnswer); const rPH = pronounHas(referenceAnswer)
      if (sPH && rPH && (sPH.unit === rPH.unit || !sPH.unit || !rPH.unit)) {
        return { isCorrect: sPH.who === rPH.who && Math.abs(sPH.val - rPH.val) < 1e-9, unrecognized: false }
      }
    }
    // 比值写法互认（2026-12-18 22:00 轮）：相似比是2:1 对 相似比为2、
    // 坡度为1:2 对 坡度为1/2、x:y=2:3 对 x/y=2/3 此前判错；
    // 标签不同（相似比2:1 对 面积比2）确凿不等。整串窄形态。
    {
      const numVal = (t) => {
        if (t.endsWith('%')) return Number(t.slice(0, -1)) / 100
        if (t.includes('/')) { const [a, b] = t.split('/'); return Number(b) ? Number(a) / Number(b) : null }
        const n = Number(t); return Number.isFinite(n) ? n : null
      }
      const ratioLabel = (v) => {
        const t = clean(v)
        let m = t.match(/^(相似比|面积比|周长比|位似比|坡度|比例尺)(?:为|是|=|:|：)?(-?\d+(?:\.\d+)?)(?:[:：])(-?\d+(?:\.\d+)?)$/)
        if (m) return Number(m[3]) ? { label: m[1], val: Number(m[2]) / Number(m[3]) } : null
        m = t.match(/^(相似比|面积比|周长比|位似比|坡度|比例尺)(?:为|是|=|:|：)?(-?\d+(?:\.\d+)?(?:\/\d+)?%?)$/)
        if (m) { const val = numVal(m[2]); return val == null ? null : { label: m[1], val } }
        return null
      }
      const sRatio = ratioLabel(studentAnswer); const rRatio = ratioLabel(referenceAnswer)
      if (sRatio && rRatio) {
        return { isCorrect: sRatio.label === rRatio.label && Math.abs(sRatio.val - rRatio.val) < 1e-9, unrecognized: false }
      }
      const letterRatio = (v) => {
        const t = clean(v)
        let m = t.match(/^([A-Za-z]{1,2})[:：]([A-Za-z]{1,2})=(-?\d+(?:\.\d+)?)[:：](-?\d+(?:\.\d+)?)$/)
        if (!m) m = t.match(/^([A-Za-z]{1,2})\/([A-Za-z]{1,2})=(-?\d+(?:\.\d+)?)\/(-?\d+(?:\.\d+)?)$/)
        if (!m || !Number(m[4])) return null
        return { a: m[1], b: m[2], val: Number(m[3]) / Number(m[4]) }
      }
      const sLR = letterRatio(studentAnswer); const rLR = letterRatio(referenceAnswer)
      if (sLR && rLR) {
        if (sLR.a === rLR.a && sLR.b === rLR.b) return { isCorrect: Math.abs(sLR.val - rLR.val) < 1e-9, unrecognized: false }
        if (sLR.a === rLR.b && sLR.b === rLR.a && sLR.val) return { isCorrect: Math.abs(1 / sLR.val - rLR.val) < 1e-9, unrecognized: false }
      }
      // 定义域/值域本身是语义：定义域为x>2 对 值域为x>2 此前判对；
      // 全体实数/实数集/R 同义，定义域是全体实数 对 定义域为R 此前判错。
      const domainLabel = (v) => {
        const m = clean(v).match(/^(定义域|值域)(?:为|是|=|:|：)?(.+)$/)
        if (!m) return null
        const rest = ['全体实数', '实数集', 'R'].includes(m[2]) ? 'R' : m[2]
        return { label: m[1], rest }
      }
      const sDom = domainLabel(studentAnswer); const rDom = domainLabel(referenceAnswer)
      if (sDom && rDom && sDom.rest === rDom.rest) {
        return { isCorrect: sDom.label === rDom.label, unrecognized: false }
      }
    }
    // 象限中文数字与阿拉伯数字互认、弧名反写、⊙O 与 圆O 互认
    const cnNum = { '一': '1', '二': '2', '三': '3', '四': '4' }
    const quadrant = (v) => {
      const m = clean(v).match(/^第([一二三四1-4])象限$/)
      return m ? `第${cnNum[m[1]] || m[1]}象限` : null
    }
    const sQuad = quadrant(studentAnswer); const rQuad = quadrant(referenceAnswer)
    if (sQuad && sQuad === rQuad) return { isCorrect: true, unrecognized: false }
    const arcCircle = (v) => {
      const t = clean(v)
      let m = t.match(/^(?:弧|⌒)([A-Z])([A-Z])$/)
      if (m) return `弧${[m[1], m[2]].sort().join('')}`
      m = t.match(/^(?:⊙|圆)([A-Z])$/)
      if (m) return `圆${m[1]}`
      return null
    }
    const sArc = arcCircle(studentAnswer); const rArc = arcCircle(referenceAnswer)
    if (sArc && sArc === rArc) return { isCorrect: true, unrecognized: false }
    // 全等/相似对应顶点同步换序：△ABC≌△DEF 与 △BAC≌△EDF 对应配对
    // 集合相同（A↔D、B↔E、C↔F）即同义；配对不同不短路。
    const triPairs = (v) => {
      const m = clean(v).match(/^(?:△|三角形)([A-Z]{3})(≌|全等于|全等|∽|相似于|相似)(?:△|三角形)([A-Z]{3})$/)
      if (!m) return null
      const pairs = [...m[1]].map((c, i) => [c, m[3][i]].sort().join('')).sort().join(',')
      return `${['≌', '全等于', '全等'].includes(m[2]) ? '≌' : '∽'}:${pairs}`
    }
    const sTri = triPairs(studentAnswer); const rTri = triPairs(referenceAnswer)
    if (sTri && sTri === rTri) return { isCorrect: true, unrecognized: false }
    // 升降方向/甲乙对位假判对与单位换算/缩写假判错
    // （2026-12-18 16:00 轮实测）：上升3℃ 对 下降3℃、温度升高3℃ 对
    // 温度降低3℃、甲5乙3 对 甲3乙5 此前判对；1公顷 对 10000平方米、
    // 1天 对 24小时、2周 对 14天、5m/s 对 18km/h、1万 对 10000、
    // 2.5万人 对 25000人、△ABC 对 △BCA、甲:乙=2:3 对 乙:甲=3:2、
    // Monday 对 Mon.、September 对 Sept.、colour 对 color、
    // 50分 对 0.5元、1年 对 12个月 此前判错。全部整串窄形态。
    {
      // 升/降方向本身是语义：方向相反确凿不等；同方向同值（上升=升高）判对
      const dirVal = (v) => {
        const m = clean(v).match(/^(?:温度)?(上升|升高|上涨|下降|降低|下跌)(-?\d+(?:\.\d+)?(?:\/\d+)?)([a-zA-Z°℃%\u4e00-\u9fa5]*)$/)
        if (!m) return null
        const up = ['上升', '升高', '上涨'].includes(m[1])
        const num = m[2].includes('/') ? Number(m[2].split('/')[0]) / Number(m[2].split('/')[1]) : Number(m[2])
        return { up, num, unit: m[3] }
      }
      const sDir = dirVal(studentAnswer); const rDir = dirVal(referenceAnswer)
      if (sDir && rDir && sDir.unit === rDir.unit) {
        if (sDir.up !== rDir.up) return { isCorrect: false, unrecognized: false }
        if (Math.abs(sDir.num - rDir.num) < 1e-9) return { isCorrect: true, unrecognized: false }
      }
      // 甲/乙/丙/丁带值对位：甲5乙3 与 甲3乙5 数字袋相同但归属互换；
      // 乙3甲5 与 甲5乙3 归属相同判对。标签集不同不裁决。
      const personVals = (v) => {
        const t = clean(v)
        const re = /([甲乙丙丁])(?:为|是|:|：)?(-?\d+(?:\.\d+)?(?:\/\d+)?)([a-zA-Z%\u4e00-\u9fa5]*?)(?=[,，、;；]?[甲乙丙丁](?:为|是|:|：)?-?\d|[,，、;；]?$)/g
        const map = {}; let consumed = ''
        for (const m of t.matchAll(re)) {
          if (m[1] in map) return null
          const num = m[2].includes('/') ? Number(m[2].split('/')[0]) / Number(m[2].split('/')[1]) : Number(m[2])
          map[m[1]] = { num, unit: m[3] }; consumed += m[0]
        }
        const stripped = t.replace(/[,，、;；]/g, '')
        return Object.keys(map).length >= 2 && consumed.replace(/[,，、;；]/g, '') === stripped ? map : null
      }
      const sPer = personVals(studentAnswer); const rPer = personVals(referenceAnswer)
      if (sPer && rPer) {
        const keys = Object.keys(sPer)
        if (keys.length === Object.keys(rPer).length && keys.every(k => k in rPer && sPer[k].unit === rPer[k].unit)) {
          const eq = keys.every(k => Math.abs(sPer[k].num - rPer[k].num) < 1e-9)
          return { isCorrect: eq, unrecognized: false }
        }
      }
      // 标签-数值多段对位（2026-12-18 20:00 轮实测）：长5宽3 对 长3宽5、
      // 上底3下底5 对 上底5下底3、男生20人女生15人 对 男生15人女生20人、
      // 语文90数学80 对 语文80数学90、第3排第5列 对 第5排第3列 此前判对
      // （数字袋相同、归属互换）；长为5，宽为3 对 宽为3，长为5 此前判错。
      // 甲乙对位的一般化：整串须被「标签+数值(+单位)」段完全消费、标签不重复，
      // 标签集相同才按标签逐一比值；标签集不同不裁决。
      const labeledVals = (v) => {
        const t = clean(v)
        const stripped = t.replace(/[,，、;；]/g, '')
        // 排/列/行数值在标签前：第3排第5列、3行5列
        const rc = [...t.matchAll(/第?(\d+(?:\.\d+)?)(排|列|行)/g)]
        if (rc.length >= 2 && rc.map(m => m[0]).join('') === stripped) {
          const map = {}
          for (const m of rc) { if (m[2] in map) return null; map[m[2]] = { num: Number(m[1]), unit: '' } }
          return map
        }
        const UNIT = '(?:厘米|毫米|千米|分米|千克|小时|分钟|平方米|平方厘米|立方厘米|人|个|只|条|本|张|页|分|元|角|米|克|秒|天|年|月|岁|倍|度|cm|mm|km|dm|kg|ml|mL|L|%|°)?'
        const re = new RegExp(`([\\u4e00-\\u9fa5]{1,4}?)(?:为|是|:|：)?(-?\\d+(?:\\.\\d+)?(?:\\/\\d+)?)(${UNIT})(?=[,，、;；]?[\\u4e00-\\u9fa5]{1,4}(?:为|是|:|：)?-?\\d|[,，、;；]?$)`, 'g')
        const map = {}; let consumed = ''
        for (const m of t.matchAll(re)) {
          const label = m[1]
          if (/^(为|是|的|了|和|与|或|且|第)$/.test(label) || label in map) return null
          const num = m[2].includes('/') ? Number(m[2].split('/')[0]) / Number(m[2].split('/')[1]) : Number(m[2])
          map[label] = { num, unit: m[3] || '' }; consumed += m[0]
        }
        return Object.keys(map).length >= 2 && consumed.replace(/[,，、;；]/g, '') === stripped ? map : null
      }
      const sLab = labeledVals(studentAnswer); const rLab = labeledVals(referenceAnswer)
      if (sLab && rLab) {
        const keys = Object.keys(sLab)
        if (keys.length === Object.keys(rLab).length &&
            keys.every(k => k in rLab && (sLab[k].unit === rLab[k].unit || !sLab[k].unit || !rLab[k].unit))) {
          return { isCorrect: keys.every(k => Math.abs(sLab[k].num - rLab[k].num) < 1e-9), unrecognized: false }
        }
      }
      // 「n的平方是25」对「n的立方是25」此前判对（运算名被剥字）；
      // 底数相同、运算不同且确切值不同是确凿不等（1的平方=1的立方不误拦）。
      const powerPhrase = (v) => {
        const m = clean(v).match(/^(-?\d+(?:\.\d+)?)的(算术平方根|平方根|立方根|平方|立方|倒数|相反数|绝对值)(?:是|为|=)(-?\d+(?:\.\d+)?(?:\/\d+)?)$/)
        if (!m) return null
        const base = Number(m[1])
        const val = m[3].includes('/') ? Number(m[3].split('/')[0]) / Number(m[3].split('/')[1]) : Number(m[3])
        const OPS = {
          '平方': x => x * x, '立方': x => x * x * x,
          '平方根': x => (x >= 0 ? Math.sqrt(x) : null),
          '算术平方根': x => (x >= 0 ? Math.sqrt(x) : null),
          '立方根': x => Math.cbrt(x), '倒数': x => (x !== 0 ? 1 / x : null),
          '相反数': x => -x, '绝对值': x => Math.abs(x),
        }
        return { base, op: m[2], val, calc: OPS[m[2]](base) }
      }
      const sPow = powerPhrase(studentAnswer); const rPow = powerPhrase(referenceAnswer)
      if (sPow && rPow && sPow.base === rPow.base) {
        if (sPow.op !== rPow.op && sPow.calc != null && rPow.calc != null &&
            Math.abs(sPow.calc - rPow.calc) > 1e-9) {
          return { isCorrect: false, unrecognized: false }
        }
        if (sPow.op === rPow.op && Math.abs(sPow.val - rPow.val) < 1e-9) {
          return { isCorrect: true, unrecognized: false }
        }
      }
      // 同义窄形态假判错：开口朝上=开口向上、y随x的增大而增大、
      // 对称轴为x=1 对 对称轴x=1、△ABC为等腰三角形、三成=30%、
      // x为正数 对 x>0、x不为0 对 x≠0、a平行于b 对 a∥b、AB与CD相等 对 AB=CD
      const synCanon = (v) => {
        let t = clean(v)
        t = t.replace(/开口朝(上|下|左|右)/, '开口向$1')
        t = t.replace(/^y随x的增大而(增大|减小)$/, 'y随x增大而$1')
        t = t.replace(/^对称轴(?:为|是)/, '对称轴')
        t = t.replace(/^坐标原点$/, '原点')
        t = t.replace(/^(△[A-Z]{3})(?:是|为)/, '$1是')
        return t
      }
      const sSyn = synCanon(studentAnswer); const rSyn = synCanon(referenceAnswer)
      if (sSyn === rSyn && (sSyn !== clean(studentAnswer) || rSyn !== clean(referenceAnswer))) {
        return { isCorrect: true, unrecognized: false }
      }
      const CN_DIGIT = { '一': 1, '二': 2, '三': 3, '四': 4, '五': 5, '六': 6, '七': 7, '八': 8, '九': 9 }
      const chengPct = (v) => {
        const t = clean(v)
        let m = t.match(/^([一二三四五六七八九])成([一二三四五六七八九])?$/)
        if (m) return CN_DIGIT[m[1]] * 10 + (m[2] ? CN_DIGIT[m[2]] : 0)
        m = t.match(/^(\d+(?:\.\d+)?)%$/)
        return m ? Number(m[1]) : null
      }
      const sCheng = chengPct(studentAnswer); const rCheng = chengPct(referenceAnswer)
      if (sCheng != null && rCheng != null && (/成/.test(clean(studentAnswer)) || /成/.test(clean(referenceAnswer)))) {
        return { isCorrect: Math.abs(sCheng - rCheng) < 1e-9, unrecognized: false }
      }
      const signCanon = (v) => {
        const t = clean(v)
        let m = t.match(/^([a-zA-Z])(?:为|是)?(正数|负数|非负数|非正数)$/)
        if (m) return `${m[1]}${{ '正数': '>0', '负数': '<0', '非负数': '≥0', '非正数': '≤0' }[m[2]]}`
        m = t.match(/^([a-zA-Z])(>|<|≥|≤|≠|不为|不等于)0$/)
        if (m) return `${m[1]}${['不为', '不等于'].includes(m[2]) ? '≠' : m[2]}0`
        return null
      }
      const sSign = signCanon(studentAnswer); const rSign = signCanon(referenceAnswer)
      if (sSign && rSign) return { isCorrect: sSign === rSign, unrecognized: false }
      const relCanon = (v) => {
        const t = clean(v)
        // // 是平行符号的常见写法（2026-12-20 10:00 轮实测 AB//CD 对
        // AB平行于CD、CD//AB 此前判错）；AB与CD平行/垂直同理。
        let m = t.match(/^([A-Z]{2}|[a-zA-Z]\d?)(∥|\/\/|平行于|平行|⊥|垂直于|垂直)([A-Z]{2}|[a-zA-Z]\d?)$/)
        if (m) {
          const side = (x) => (/^[A-Z]{2}$/.test(x) ? [...x].sort().join('') : x)
          return `${[side(m[1]), side(m[3])].sort().join('')}${['∥', '//', '平行于', '平行'].includes(m[2]) ? '∥' : '⊥'}`
        }
        m = t.match(/^([A-Z]{2}|[a-zA-Z]\d?)与([A-Z]{2}|[a-zA-Z]\d?)(平行|垂直)$/)
        if (m) {
          const side = (x) => (/^[A-Z]{2}$/.test(x) ? [...x].sort().join('') : x)
          return `${[side(m[1]), side(m[2])].sort().join('')}${m[3] === '平行' ? '∥' : '⊥'}`
        }
        m = t.match(/^(∠?[A-Z]{1,3})与(∠?[A-Z]{1,3})相等$/)
        if (m) return [m[1], m[2]].sort().join('=')
        m = t.match(/^(∠?[A-Z]{1,3})(?:=|等于)(∠?[A-Z]{1,3})$/)
        if (m && (m[1].startsWith('∠') || m[1].length === 2)) return [m[1], m[2]].sort().join('=')
        // 互余/互补与角和式互认（∠A+∠B=90° 对 ∠A与∠B互余 此前判错，
        // 换序亦判错）；三字母角名两边可换，裸「互余」不猜是哪两个角。
        const ang = (x) => x.length === 3 ? x[1] + [x[0], x[2]].sort().join('') : x
        m = t.match(/^∠([A-Z]{1,3})(?:与|和)∠([A-Z]{1,3})(互余|互补)$/)
        if (m) return `${[ang(m[1]), ang(m[2])].sort().join('+')}=${m[3] === '互余' ? 90 : 180}`
        m = t.match(/^∠([A-Z]{1,3})\+∠([A-Z]{1,3})=(90|180)°?$/)
        if (m) return `${[ang(m[1]), ang(m[2])].sort().join('+')}=${m[3]}`
        // 中点两种说法互认：M是AB中点 对 AB的中点是M 此前判错。
        m = t.match(/^([A-Z])是([A-Z]{2})的?中点$/)
        if (m) return `中点:${[...m[2]].sort().join('')}:${m[1]}`
        m = t.match(/^([A-Z]{2})的?中点是([A-Z])$/)
        if (m) return `中点:${[...m[1]].sort().join('')}:${m[2]}`
        return null
      }
      const sRel = relCanon(studentAnswer); const rRel = relCanon(referenceAnswer)
      if (sRel && rRel) return { isCorrect: sRel === rRel, unrecognized: false }
      // 文字不等式/集合换序/定义窄形态假判错（2026-12-19 00:00 轮实测）：
      // a大于或等于b 对 a≥b、集合{1,2} 对 {2,1}、正数 对 大于0的数、
      // 偶数 对 2的倍数此前判错。全部整串窄形态。
      const ineqCanon = (v) => {
        const m = clean(v).match(/^([a-zA-Z0-9]+)(大于或等于|大于等于|不小于|不少于|不低于|小于或等于|小于等于|不大于|不超过|不高于|大于|小于|超过|少于|高于|低于|≥|≤|>|<)([a-zA-Z0-9]+)$/)
        if (!m) return null
        const OPS = { '大于或等于': '≥', '大于等于': '≥', '不小于': '≥', '不少于': '≥', '不低于': '≥', '小于或等于': '≤', '小于等于': '≤', '不大于': '≤', '不超过': '≤', '不高于': '≤', '大于': '>', '超过': '>', '高于': '>', '小于': '<', '少于': '<', '低于': '<' }
        const op = OPS[m[2]] || m[2]
        const canon = (op === '<' || op === '≤')
          ? `${m[3]}${op === '<' ? '>' : '≥'}${m[1]}` : `${m[1]}${op}${m[3]}`
        return { canon, word: !!OPS[m[2]] }
      }
      const sIneq = ineqCanon(studentAnswer); const rIneq = ineqCanon(referenceAnswer)
      // 至少一侧是文字运算符才裁决，纯符号不等式（2x>4 对 x>2）留方程通道
      if (sIneq && rIneq && (sIneq.word || rIneq.word)) {
        return { isCorrect: sIneq.canon === rIneq.canon, unrecognized: false }
      }
      const setCanon = (v) => {
        const m = clean(v).match(/^(?:集合)?\{(-?\d+(?:\.\d+)?(?:[,，、]-?\d+(?:\.\d+)?)*)\}$/)
        return m ? m[1].split(/[,，、]/).map(Number).sort((x, y) => x - y).join(',') : null
      }
      const sSet = setCanon(studentAnswer); const rSet = setCanon(referenceAnswer)
      if (sSet && rSet) return { isCorrect: sSet === rSet, unrecognized: false }
      const DEF_CANON = {
        '正数': '正数', '大于0的数': '正数', '负数': '负数', '小于0的数': '负数',
        '非负数': '非负数', '大于或等于0的数': '非负数', '非正数': '非正数',
        '小于或等于0的数': '非正数', '偶数': '偶数', '2的倍数': '偶数',
        '奇数': '奇数',
      }
      const sDef = DEF_CANON[clean(studentAnswer)]; const rDef = DEF_CANON[clean(referenceAnswer)]
      if (sDef && rDef) return { isCorrect: sDef === rDef, unrecognized: false }
      // 裸三角形名顶点顺序任意：△ABC 与 △BCA/△ACB 是同一个三角形
      const triName = (v) => {
        const m = clean(v).match(/^(?:△|三角形)([A-Z]{3})$/)
        return m ? [...m[1]].sort().join('') : null
      }
      const sTriN = triName(studentAnswer); const rTriN = triName(referenceAnswer)
      if (sTriN && rTriN) return { isCorrect: sTriN === rTriN, unrecognized: false }
      // 速度单位换算：长度/时间全组合统一到 m/s（2026-12-20 扩：此前只认
      // m/s 与 km/h，60km/h 对 1km/min、300m/min 对 5m/s、36千米/时 对
      // 600米/分 全判错）。两侧都须带复合速率单位才裁决，裸数不进。
      const speedVal = (v) => {
        const m = clean(v).match(
          /^(-?\d+(?:\.\d+)?(?:\/\d+(?:\.\d+)?)?)(km|cm|mm|m|千米|公里|厘米|毫米|米)\/(h|min|s|小时|分钟|分|时|秒)$/i)
        if (!m) return null
        const [num, den] = m[1].split('/')
        const val = den ? Number(num) / Number(den) : Number(num)
        const LEN = { km: 1000, m: 1, cm: 0.01, mm: 0.001, '千米': 1000, '公里': 1000, '米': 1, '厘米': 0.01, '毫米': 0.001 }
        const TIME = { h: 3600, min: 60, s: 1, '小时': 3600, '时': 3600, '分钟': 60, '分': 60, '秒': 1 }
        const len = LEN[m[2].toLowerCase()] ?? LEN[m[2]]
        const time = TIME[m[3].toLowerCase()] ?? TIME[m[3]]
        return len && time ? val * len / time : null
      }
      const sSpd = speedVal(studentAnswer); const rSpd = speedVal(referenceAnswer)
      if (sSpd != null && rSpd != null) {
        return { isCorrect: Math.abs(sSpd - rSpd) <=
          1e-9 * Math.max(1, Math.abs(sSpd), Math.abs(rSpd)), unrecognized: false }
      }
      // 万/亿数量级：1万=10000、2.5万人=25000人、1亿=10000万；
      // 尾随单位须一致，一侧无数量级一侧有才进（防万一类词误伤）
      const wanVal = (v) => {
        const m = clean(v).match(/^(-?\d+(?:\.\d+)?)(万|亿)?([a-zA-Z%\u4e00-\u9fa5]*)$/)
        if (!m) return null
        const mult = m[2] === '万' ? 1e4 : m[2] === '亿' ? 1e8 : 1
        return { val: Number(m[1]) * mult, has: !!m[2], unit: m[3] }
      }
      const sWan = wanVal(studentAnswer); const rWan = wanVal(referenceAnswer)
      if (sWan && rWan && (sWan.has || rWan.has) && sWan.unit === rWan.unit) {
        return { isCorrect: Math.abs(sWan.val - rWan.val) < 1e-6, unrecognized: false }
      }
      // 钱的「分」只在对侧是元/角时认（50分=0.5元）；对侧是分钟仍走时间口径
      const fenMoney = (a, b) => {
        const m = clean(a).match(/^(\d+(?:\.\d+)?)分$/)
        const n = clean(b).match(/^(\d+(?:\.\d+)?)(元|角)$/)
        if (!m || !n) return null
        const other = Number(n[1]) * (n[2] === '元' ? 100 : 10)
        return Math.abs(Number(m[1]) - other) < 1e-9
      }
      const fenEq = fenMoney(studentAnswer, referenceAnswer) ?? fenMoney(referenceAnswer, studentAnswer)
      if (fenEq != null) return { isCorrect: fenEq, unrecognized: false }
      // 年与个月（1年=12个月）；年与天涉及平闰年不裁决
      const yearMonth = (a, b) => {
        const m = clean(a).match(/^(\d+(?:\.\d+)?)年$/)
        const n = clean(b).match(/^(\d+(?:\.\d+)?)个月$/)
        return m && n ? Math.abs(Number(m[1]) * 12 - Number(n[1])) < 1e-9 : null
      }
      const ymEq = yearMonth(studentAnswer, referenceAnswer) ?? yearMonth(referenceAnswer, studentAnswer)
      if (ymEq != null) return { isCorrect: ymEq, unrecognized: false }
      // 英文星期/月份缩写与英美拼写互认（整词窄表，不猜词义）
      const EN_SYN = {
        monday: 'monday', mon: 'monday', tuesday: 'tuesday', tue: 'tuesday', tues: 'tuesday',
        wednesday: 'wednesday', wed: 'wednesday', thursday: 'thursday', thu: 'thursday',
        thur: 'thursday', thurs: 'thursday', friday: 'friday', fri: 'friday',
        saturday: 'saturday', sat: 'saturday', sunday: 'sunday', sun: 'sunday',
        january: 'january', jan: 'january', february: 'february', feb: 'february',
        march: 'march', mar: 'march', april: 'april', apr: 'april', may: 'may',
        june: 'june', jun: 'june', july: 'july', jul: 'july', august: 'august', aug: 'august',
        september: 'september', sep: 'september', sept: 'september', october: 'october', oct: 'october',
        november: 'november', nov: 'november', december: 'december', dec: 'december',
        colour: 'color', color: 'color', favourite: 'favorite', favorite: 'favorite',
        neighbour: 'neighbor', neighbor: 'neighbor', behaviour: 'behavior', behavior: 'behavior',
        travelled: 'traveled', traveled: 'traveled', cancelled: 'canceled', canceled: 'canceled',
        // 2026-12-19 02:00 轮：单位缩写与全称、am/pm 写法此前判错
        kg: 'kg', kilogram: 'kg', kilograms: 'kg', g: 'g', gram: 'g', grams: 'g',
        cm: 'cm', centimeter: 'cm', centimeters: 'cm', centimetre: 'cm', centimetres: 'cm',
        mm: 'mm', millimeter: 'mm', millimeters: 'mm', millimetre: 'mm', millimetres: 'mm',
        m: 'm', meter: 'm', meters: 'm', metre: 'm', metres: 'm',
        km: 'km', kilometer: 'km', kilometers: 'km', kilometre: 'km', kilometres: 'km',
        l: 'l', liter: 'l', liters: 'l', litre: 'l', litres: 'l',
        ml: 'ml', milliliter: 'ml', milliliters: 'ml', millilitre: 'ml', millilitres: 'ml',
        min: 'min', minute: 'min', minutes: 'min', h: 'h', hour: 'h', hours: 'h',
        s: 's', second: 's', seconds: 's',
        am: 'am', 'a.m': 'am', pm: 'pm', 'p.m': 'pm',
      }
      const enCanon = (v) => EN_SYN[clean(v).toLowerCase().replace(/\.$/, '')] || null
      const sEn = enCanon(studentAnswer); const rEn = enCanon(referenceAnswer)
      if (sEn && rEn) return { isCorrect: sEn === rEn, unrecognized: false }
      // 称谓缩写与全称（2026-12-19 02:00 轮实测）：Mr. Smith 对
      // Mister Smith、Dr. Smith 对 Doctor Smith 此前判错；
      // Mrs./Miss/Ms 是不同称谓不互认。整串窄形态。
      const enTitle = (v) => {
        const m = clean(v).toLowerCase().match(/^(mr|mister|dr|doctor|mrs|miss|ms)\.?([a-z]+)$/)
        if (!m) return null
        const TITLE = { mr: 'mr', mister: 'mr', dr: 'dr', doctor: 'dr', mrs: 'mrs', miss: 'miss', ms: 'ms' }
        return `${TITLE[m[1]]}|${m[2]}`
      }
      const sTitle = enTitle(studentAnswer); const rTitle = enTitle(referenceAnswer)
      if (sTitle && rTitle) return { isCorrect: sTitle === rTitle, unrecognized: false }
      // 英文标签带值假判对与英中文互认假判错（2026-12-19 08:00 轮实测）：
      // boy5 对 girl5、north5 对 south5、maximum5 对 minimum5、
      // morning8 对 afternoon8 此前判对；Monday 对 周一、January 对 一月、
      // north 对 北、boy 对 男孩、father 对 爸爸、teacher 对 老师、
      // 角A 对 ∠A、横坐标 对 x坐标此前判错。整串窄表，两侧都在表内才裁决。
      {
        const BI = {
          monday: '周一', '周一': '周一', '星期一': '周一', tuesday: '周二', '周二': '周二', '星期二': '周二',
          wednesday: '周三', '周三': '周三', '星期三': '周三', thursday: '周四', '周四': '周四', '星期四': '周四',
          friday: '周五', '周五': '周五', '星期五': '周五', saturday: '周六', '周六': '周六', '星期六': '周六',
          sunday: '周日', '周日': '周日', '星期天': '周日', '星期日': '周日',
          january: '一月', '一月': '一月', february: '二月', '二月': '二月', march: '三月', '三月': '三月',
          april: '四月', '四月': '四月', may: '五月', '五月': '五月', june: '六月', '六月': '六月',
          july: '七月', '七月': '七月', august: '八月', '八月': '八月', september: '九月', '九月': '九月',
          october: '十月', '十月': '十月', november: '十一月', '十一月': '十一月', december: '十二月', '十二月': '十二月',
          north: '北', '北': '北', '北边': '北', south: '南', '南': '南', '南边': '南',
          east: '东', '东': '东', '东边': '东', west: '西', '西': '西', '西边': '西',
          boy: '男孩', '男孩': '男孩', '男生': '男孩', girl: '女孩', '女孩': '女孩', '女生': '女孩',
          man: '男人', '男人': '男人', woman: '女人', '女人': '女人',
          father: '爸爸', '爸爸': '爸爸', '父亲': '爸爸', mother: '妈妈', '妈妈': '妈妈', '母亲': '妈妈',
          teacher: '老师', '老师': '老师', '教师': '老师', student: '学生', '学生': '学生',
          morning: '上午', '上午': '上午', '早上': '上午', afternoon: '下午', '下午': '下午',
          evening: '晚上', '晚上': '晚上', '傍晚': '晚上', night: '夜晚', '夜晚': '夜晚',
          hot: '热', '热': '热', cold: '冷', '冷': '冷',
          left: '左', '左': '左', '左边': '左', right: '右', '右': '右', '右边': '右',
          maximum: '最大值', max: '最大值', '最大值': '最大值',
          minimum: '最小值', min: '最小值', '最小值': '最小值',
          '横坐标': 'x坐标', 'x坐标': 'x坐标', '纵坐标': 'y坐标', 'y坐标': 'y坐标',
          '无解': '无解', '无实数解': '无解', '无实数根': '无解', '没有实数解': '无解',
          '无数解': '无数解', '无数个解': '无数解', '无穷多解': '无数解', '无穷多个解': '无数解',
          '全体实数': '全体实数', 'x∈r': '全体实数', '所有实数': '全体实数',
          '第一象限': '第一象限', '一象限': '第一象限', '第1象限': '第一象限',
          '第二象限': '第二象限', '二象限': '第二象限', '第2象限': '第二象限',
          '第三象限': '第三象限', '三象限': '第三象限', '第3象限': '第三象限',
          '第四象限': '第四象限', '四象限': '第四象限', '第4象限': '第四象限',
          '东北方向': '东北', '东北': '东北', '北偏东45°': '东北', '东偏北45°': '东北',
          '东南方向': '东南', '东南': '东南', '南偏东45°': '东南', '东偏南45°': '东南',
          '西南方向': '西南', '西南': '西南', '南偏西45°': '西南', '西偏南45°': '西南',
          '西北方向': '西北', '西北': '西北', '北偏西45°': '西北', '西偏北45°': '西北',
        }
        const biCanon = (v) => BI[clean(v).toLowerCase()] || null
        const sBi = biCanon(studentAnswer); const rBi = biCanon(referenceAnswer)
        if (sBi && rBi) return { isCorrect: sBi === rBi, unrecognized: false }
        const enLabelVal = (v) => {
          const m = clean(v).toLowerCase().match(/^(boy|girl|man|woman|north|south|east|west|left|right|maximum|minimum|max|min|hot|cold|day|night|teacher|student|father|mother|morning|afternoon|evening)(-?\d+(?:\.\d+)?)([a-z%°]*)$/)
          if (!m) return null
          const label = BI[m[1]] || m[1]
          return { label, val: Number(m[2]), unit: m[3] }
        }
        const sELV = enLabelVal(studentAnswer); const rELV = enLabelVal(referenceAnswer)
        if (sELV && rELV && sELV.unit === rELV.unit) {
          return { isCorrect: sELV.label === rELV.label && Math.abs(sELV.val - rELV.val) < 1e-9, unrecognized: false }
        }
        const angleName = (v) => {
          const m = clean(v).match(/^(?:角|∠)([A-Z]{1,3})$/)
          return m ? m[1] : null
        }
        const sAng = angleName(studentAnswer); const rAng = angleName(referenceAnswer)
        if (sAng && rAng) return { isCorrect: sAng === rAng, unrecognized: false }
      }
      // 频数/频率、提前/推迟、点名坐标、增大到/增大了假判对与
      // 化学式↔中文名、英文序数假判错（2026-12-18 18:00 轮实测）：
      // 提前5分钟 对 推迟5分钟、点A(1,2) 对 点B(1,2)、增大到2倍 对
      // 增大了2倍 此前判对；CO₂ 对 二氧化碳、3rd 对 third 此前判错。
      // 提前/推迟方向本身是语义；同方向同值判对，形态（带不带「到」）
      // 不同不裁决。
      const earlyLate = (v) => {
        const m = clean(v).match(/^(提前|推迟|早到|晚到|迟到)(到)?(?:了)?(\d+(?:\.\d+)?(?:\/\d+)?)([a-zA-Z°%：:\u4e00-\u9fa5]*)$/)
        if (!m) return null
        const num = m[3].includes('/') ? Number(m[3].split('/')[0]) / Number(m[3].split('/')[1]) : Number(m[3])
        return { early: ['提前', '早到'].includes(m[1]), to: !!m[2], num, unit: m[4] }
      }
      const sEL = earlyLate(studentAnswer); const rEL = earlyLate(referenceAnswer)
      if (sEL && rEL && sEL.to === rEL.to && sEL.unit === rEL.unit) {
        if (sEL.early !== rEL.early) return { isCorrect: false, unrecognized: false }
        if (Math.abs(sEL.num - rEL.num) < 1e-9) return { isCorrect: true, unrecognized: false }
      }
      // 增大到 n 倍（变为 n 倍）与增大了 n 倍（变为 n+1 倍）不是一回事
      const growTo = (v) => {
        const m = clean(v).match(/^(增大|扩大|增加|提高|减少|缩小|降低)(到|了)(?:原来的)?(\d+(?:\.\d+)?)(倍|%|％)?$/)
        return m ? { verb: m[1], kind: m[2], num: Number(m[3]), unit: m[4] || '' } : null
      }
      const sGrow = growTo(studentAnswer); const rGrow = growTo(referenceAnswer)
      if (sGrow && rGrow && sGrow.verb === rGrow.verb && sGrow.unit === rGrow.unit) {
        if (sGrow.kind !== rGrow.kind) return { isCorrect: false, unrecognized: false }
        if (Math.abs(sGrow.num - rGrow.num) < 1e-9) return { isCorrect: true, unrecognized: false }
      }
      // 点名坐标：点A(1,2) 与 点B(1,2) 点名不同确凿不等（裸 A(1,2)
      // 对 B(1,2) 此前已判错，带「点」前缀此前被剥字放行）；
      // 点A(1,2) 与 A(1,2) 同名同坐标判对，坐标写法不同不短路。
      const pointCoord = (v) => {
        const m = clean(v).match(/^点?([A-Z])\(([^()]+)\)$/)
        return m ? { name: m[1], coord: m[2] } : null
      }
      const sPt = pointCoord(studentAnswer); const rPt = pointCoord(referenceAnswer)
      if (sPt && rPt) {
        if (sPt.name !== rPt.name) return { isCorrect: false, unrecognized: false }
        if (sPt.coord === rPt.coord) return { isCorrect: true, unrecognized: false }
      }
      // 化学式与中文名互认（整串窄表，下标归一、大小写敏感防 CO/Co 混）；
      // 两侧都在表内才裁决，表外不猜。
      const CHEM = {
        H2O: '水', '水': '水', CO2: '二氧化碳', '二氧化碳': '二氧化碳',
        CO: '一氧化碳', '一氧化碳': '一氧化碳', O2: '氧气', '氧气': '氧气',
        H2: '氢气', '氢气': '氢气', N2: '氮气', '氮气': '氮气',
        HCl: '盐酸', '盐酸': '盐酸', '氯化氢': '盐酸',
        NaOH: '氢氧化钠', '氢氧化钠': '氢氧化钠', 'Ca(OH)2': '氢氧化钙', '氢氧化钙': '氢氧化钙',
        CaCO3: '碳酸钙', '碳酸钙': '碳酸钙', Na2CO3: '碳酸钠', '碳酸钠': '碳酸钠',
        NaCl: '氯化钠', '氯化钠': '氯化钠', KCl: '氯化钾', '氯化钾': '氯化钾',
        CaO: '氧化钙', '氧化钙': '氧化钙', CuO: '氧化铜', '氧化铜': '氧化铜',
        Fe2O3: '氧化铁', '氧化铁': '氧化铁', MgO: '氧化镁', '氧化镁': '氧化镁',
        SO2: '二氧化硫', '二氧化硫': '二氧化硫', NH3: '氨气', '氨气': '氨气',
        CH4: '甲烷', '甲烷': '甲烷', C2H5OH: '乙醇', '乙醇': '乙醇', '酒精': '乙醇',
        H2SO4: '硫酸', '硫酸': '硫酸', HNO3: '硝酸', '硝酸': '硝酸',
        KNO3: '硝酸钾', '硝酸钾': '硝酸钾', AgNO3: '硝酸银', '硝酸银': '硝酸银',
        BaSO4: '硫酸钡', '硫酸钡': '硫酸钡', CuSO4: '硫酸铜', '硫酸铜': '硫酸铜',
        Fe: '铁', '铁': '铁', Cu: '铜', '铜': '铜', Al: '铝', '铝': '铝',
        Zn: '锌', '锌': '锌', Mg: '镁', '镁': '镁', Ca: '钙', '钙': '钙',
        Na: '钠', '钠': '钠', Ag: '银', '银': '银', Au: '金', '金': '金',
        Hg: '汞', '汞': '汞', Pb: '铅', '铅': '铅',
      }
      const SUBD = { '₀': '0', '₁': '1', '₂': '2', '₃': '3', '₄': '4', '₅': '5', '₆': '6', '₇': '7', '₈': '8', '₉': '9' }
      const chemCanon = (v) => CHEM[clean(v).replace(/[₀-₉]/g, (c) => SUBD[c])] || null
      const sChem = chemCanon(studentAnswer); const rChem = chemCanon(referenceAnswer)
      if (sChem && rChem) return { isCorrect: sChem === rChem, unrecognized: false }
      // 英文序数缩写与全称互认（1st/first … 21st/twenty-first，整词窄表）
      const ORD = {
        '1st': 1, first: 1, '2nd': 2, second: 2, '3rd': 3, third: 3,
        '4th': 4, fourth: 4, '5th': 5, fifth: 5, '6th': 6, sixth: 6,
        '7th': 7, seventh: 7, '8th': 8, eighth: 8, '9th': 9, ninth: 9,
        '10th': 10, tenth: 10, '11th': 11, eleventh: 11, '12th': 12, twelfth: 12,
        '13th': 13, thirteenth: 13, '14th': 14, fourteenth: 14, '15th': 15, fifteenth: 15,
        '16th': 16, sixteenth: 16, '17th': 17, seventeenth: 17, '18th': 18, eighteenth: 18,
        '19th': 19, nineteenth: 19, '20th': 20, twentieth: 20,
        '21st': 21, 'twenty-first': 21, twentyfirst: 21,
        '22nd': 22, 'twenty-second': 22, twentysecond: 22,
        '23rd': 23, 'twenty-third': 23, twentythird: 23,
        '30th': 30, thirtieth: 30, '31st': 31, 'thirty-first': 31, thirtyfirst: 31,
      }
      const ordCanon = (v) => ORD[clean(v).toLowerCase()] ?? null
      const sOrd = ordCanon(studentAnswer); const rOrd = ordCanon(referenceAnswer)
      if (sOrd != null && rOrd != null) return { isCorrect: sOrd === rOrd, unrecognized: false }
    }
    // 多项式/单项式换序：a²+b²=c² 与 b²+a²=c²、2x+3y=5 与 3y+2x=5、
    // x₁+x₂=5 与 x₂+x₁=5、x₁x₂ 与 x₂x₁。此前被单等式左侧闸判错。
    // 只认无括号/无分式/无函数的整串，项带符号排序、项内因素排序；
    // 单位串（cm/kg…）不进，防 cm 对 mc 误认。
    {
      const UNIT_WORDS = new Set(['cm', 'mm', 'km', 'dm', 'kg', 'mg', 'ml'])
      const termCanon = (term) => {
        const t = normalizeMathScripts(term).replace(/^\+/, '')
        const m = t.match(/^(-?\d+(?:\.\d+)?)?((?:[a-zA-Z](?:_\d+)?(?:\^\d+)?)+)?$/)
        if (!m || (!m[1] && !m[2])) return null
        const lettersOnly = (m[2] || '').replace(/[^a-zA-Z]/g, '')
        if (UNIT_WORDS.has(lettersOnly.toLowerCase())) return null
        const factors = m[2]
          ? [...m[2].matchAll(/[a-zA-Z](?:_\d+)?(?:\^\d+)?/g)].map(x => x[0]).sort().join('')
          : ''
        const coeff = m[1] ? canonicalOperand(m[1]) : 'n:1'
        return coeff ? `${coeff}|${factors}` : null
      }
      const sideCanon = (side) => {
        if (!side || /[()（）/√%°<>≤≥≠,，;；]/.test(side)) return null
        if (/sin|cos|tan|log/i.test(side)) return null
        const terms = side.match(/[+-]?[^+-]+/g)
        if (!terms || terms.join('') !== side) return null
        const cs = terms.map(termCanon)
        return cs.every(Boolean) ? [...cs].sort().join('+') : null
      }
      const polyCanon = (v) => {
        const t = clean(v)
        if (!/[a-zA-Z]/.test(t) || /或|且|[\u4e00-\u9fa5]/.test(t)) return null
        const sides = t.split('=')
        if (sides.length > 2) return null
        const cs = sides.map(sideCanon)
        return cs.every(Boolean) ? [...cs].sort().join('=') : null
      }
      const sPoly = polyCanon(studentAnswer); const rPoly = polyCanon(referenceAnswer)
      if (sPoly && sPoly === rPoly &&
          (/[+-]/.test(clean(studentAnswer)) || /[+-]/.test(clean(referenceAnswer)) ||
           /[₀-₉]/.test(clean(studentAnswer)) || /[₀-₉]/.test(clean(referenceAnswer)))) {
        return { isCorrect: true, unrecognized: false }
      }
    }
    // 函数名乱序/log/系数与下标假判对（2026-12-18 10:00 轮实测）：
    // sinA 对 nisA、cotA 对 tocA（字母袋相同）、log2/lg2 对 2（函数名被剥）、
    // 2a 对 a2（a2 是下标 a₂ 写法、不是 a·2，x1 下标口径同理）。
    {
      const trigFn = (v) => {
        const m = clean(v).match(/^(sin|cos|tan|cot)(²|\^2)?\(?([A-Z])\)?$/)
        return m ? { fn: m[1], sq: !!m[2], ang: m[3] } : null
      }
      const sTf = trigFn(studentAnswer); const rTf = trigFn(referenceAnswer)
      if (sTf && rTf && (sTf.fn !== rTf.fn || sTf.sq !== rTf.sq || sTf.ang !== rTf.ang)) {
        return { isCorrect: false, unrecognized: false }
      }
      const anagram = (tf, other) => {
        if (!tf) return false
        const m = clean(other).match(/^([a-z]{3})(²|\^2)?\(?([A-Z])\)?$/)
        return !!m && m[1] !== tf.fn && !!m[2] === tf.sq && m[3] === tf.ang &&
          [...m[1]].sort().join('') === [...tf.fn].sort().join('')
      }
      if (anagram(sTf, referenceAnswer) || anagram(rTf, studentAnswer)) {
        return { isCorrect: false, unrecognized: false }
      }
      // lg/ln/log 带底数按确切值裁决对裸数（lg100 对 2 判对、lg2 对 2 判错）；
      // 无底数 log 只拦裸数等于真数（log2 对 2），不猜底数判对。
      const logVal = (v) => {
        const t = clean(v)
        let m = t.match(/^(lg|ln)\(?(\d+(?:\.\d+)?)\)?$/)
        if (m) {
          const arg = Number(m[2])
          if (!(arg > 0)) return null
          return { val: m[1] === 'lg' ? Math.log10(arg) : Math.log(arg), arg, exact: true }
        }
        m = t.match(/^log([₀-₉]+)\(?(\d+(?:\.\d+)?)\)?$/)
        if (m) {
          const SUB = '₀₁₂₃₄₅₆₇₈₉'
          const base = Number([...m[1]].map(c => SUB.indexOf(c)).join(''))
          const arg = Number(m[2])
          if (!(base > 0 && base !== 1 && arg > 0)) return null
          return { val: Math.log(arg) / Math.log(base), arg, exact: true }
        }
        m = t.match(/^log\(?(\d+(?:\.\d+)?)\)?$/)
        return m ? { val: null, arg: Number(m[1]), exact: false } : null
      }
      const bare = (v) => {
        const m = clean(v).match(/^-?\d+(?:\.\d+)?$/)
        return m ? Number(m[0]) : null
      }
      const logJudge = (lv, other) => {
        const o = bare(other)
        if (!lv || o == null) return null
        if (lv.exact) return Math.abs(lv.val - o) < 1e-9
        return o === lv.arg ? false : null
      }
      const sLog = logJudge(logVal(studentAnswer), referenceAnswer)
      const rLog = logJudge(logVal(referenceAnswer), studentAnswer)
      if (sLog != null) return { isCorrect: sLog, unrecognized: false }
      if (rLog != null) return { isCorrect: rLog, unrecognized: false }
      const coeffSub = (a, b) => {
        const m1 = clean(a).match(/^(\d+)([a-zA-Z])$/)
        const m2 = clean(b).match(/^([a-zA-Z])(\d+)$/)
        return !!m1 && !!m2 && m1[1] === m2[2] && m1[2] === m2[1]
      }
      if (coeffSub(studentAnswer, referenceAnswer) || coeffSub(referenceAnswer, studentAnswer)) {
        return { isCorrect: false, unrecognized: false }
      }
    }
    // 方位角按方位角裁决（2026-12-18 10:00 轮）：北偏东30° 对北偏西30°、
    // 东偏北30° 此前判对；北偏东30° 与东偏北60° 是同一方向此前判错。
    {
      const bearing = (v) => {
        const m = clean(v).match(/^(北|南|东|西)偏(北|南|东|西)(\d+(?:\.\d+)?)°?$/)
        if (!m) return null
        const AZ = { '北': 0, '东': 90, '南': 180, '西': 270 }
        const diff = ((AZ[m[2]] - AZ[m[1]] + 540) % 360) - 180
        if (diff === 0 || Math.abs(diff) === 180) return null
        return ((AZ[m[1]] + Math.sign(diff) * Number(m[3])) % 360 + 360) % 360
      }
      const sBear = bearing(studentAnswer); const rBear = bearing(referenceAnswer)
      if (sBear != null && rBear != null) {
        return { isCorrect: Math.abs(sBear - rBear) < 1e-9, unrecognized: false }
      }
    }
    // 三角恒等/坐标轴同义/绝对值不等式等价（2026-12-18 10:00 轮假判错）：
    // sin²A+cos²A 对 1、tanA 对 sinA/cosA、cotA 对 1/tanA、
    // sin(90°-A) 对 cosA、x轴 对横轴、|x|<2 对 -2<x<2 此前判错。
    {
      const trigCanon = (v) => {
        const t = clean(v)
        let m = t.match(/^(sin|cos)(?:²|\^2)\(?([A-Z])\)?\+(sin|cos)(?:²|\^2)\(?([A-Z])\)?$/)
        if (m && m[1] !== m[3] && m[2] === m[4]) return { key: '1', composite: true }
        m = t.match(/^1-(sin|cos)(?:²|\^2)\(?([A-Z])\)?$/)
        if (m) return { key: `${m[1] === 'sin' ? 'cos' : 'sin'}²${m[2]}`, composite: true }
        m = t.match(/^(sin|cos)\(?([A-Z])\)?\/(sin|cos)\(?([A-Z])\)?$/)
        if (m && m[2] === m[4] && m[1] !== m[3]) {
          return { key: `${m[1] === 'sin' ? 'tan' : 'cot'}${m[2]}`, composite: true }
        }
        m = t.match(/^1\/(tan|cot)\(?([A-Z])\)?$/)
        if (m) return { key: `${m[1] === 'tan' ? 'cot' : 'tan'}${m[2]}`, composite: true }
        m = t.match(/^(sin|cos|tan|cot)\(90°-([A-Z])\)$/)
        if (m) {
          const SWAP = { sin: 'cos', cos: 'sin', tan: 'cot', cot: 'tan' }
          return { key: `${SWAP[m[1]]}${m[2]}`, composite: true }
        }
        m = t.match(/^(sin|cos|tan|cot)(²|\^2)?\(?([A-Z])\)?$/)
        if (m) return { key: `${m[1]}${m[2] ? '²' : ''}${m[3]}`, composite: false }
        if (t === '1') return { key: '1', composite: false }
        return null
      }
      const sTc = trigCanon(studentAnswer); const rTc = trigCanon(referenceAnswer)
      if (sTc && rTc && sTc.key === rTc.key && (sTc.composite || rTc.composite)) {
        return { isCorrect: true, unrecognized: false }
      }
      const axisCanon = (v) => {
        const t = clean(v).toLowerCase()
        if (t === 'x轴' || t === '横轴') return 'x轴'
        if (t === 'y轴' || t === '纵轴') return 'y轴'
        return null
      }
      const sAxis = axisCanon(studentAnswer); const rAxis = axisCanon(referenceAnswer)
      if (sAxis && rAxis) return { isCorrect: sAxis === rAxis, unrecognized: false }
      const absIneq = (v) => {
        const m = clean(v).match(/^\|([a-zA-Z])([+-]\d+(?:\.\d+)?)?\|(≤|<|≥|>)(\d+(?:\.\d+)?)$/)
        if (!m) return null
        const center = m[2] ? -Number(m[2]) : 0
        const r = Number(m[4])
        const fmt = (x) => String(Math.round(x * 1e9) / 1e9)
        if (m[3] === '<' || m[3] === '≤') {
          return { var: m[1], canon: canonicalInequality(`${fmt(center - r)}${m[3]}${m[1]}${m[3]}${fmt(center + r)}`), rays: null }
        }
        const op = m[3] === '>' ? '>' : '≥'
        return {
          var: m[1], canon: null,
          rays: [canonicalInequality(`${m[1]}${op}${fmt(center + r)}`),
            canonicalInequality(`${m[1]}${op === '>' ? '<' : '≤'}${fmt(center - r)}`)].sort().join('|'),
        }
      }
      const sAbs = absIneq(studentAnswer); const rAbs = absIneq(referenceAnswer)
      const absMatch = (abs, other) => {
        if (!abs) return false
        if (abs.canon) return canonicalInequality(other) === abs.canon
        const parts = clean(other).split('或')
        if (parts.length !== 2) return false
        const cs = parts.map(p => canonicalInequality(p))
        return cs.every(Boolean) && [...cs].sort().join('|') === abs.rays
      }
      if (absMatch(sAbs, referenceAnswer) || absMatch(rAbs, studentAnswer)) {
        return { isCorrect: true, unrecognized: false }
      }
      if (sAbs && rAbs && sAbs.var === rAbs.var) {
        return { isCorrect: false, unrecognized: false }
      }
    }
    // 两变量多项式展开等价（2026-12-18 10:00 轮假判错）：(a+b)² 对
    // a²+2ab+b² 此前判错——数学等价通道代入时 ab 连写字母拆不开。
    // 窄形态采样：整串多项式字符集、无函数名、无单位连写、无字母贴数字
    // （下标歧义）、至少两个变量；每变量代互不相同的值多轮全等才判对，
    // 不同不短路。等式两侧对应或交叉对应均可。
    {
      const polyExpr = (v) => {
        const t = clean(v)
        if (!/^[a-zA-Z0-9+\-*()^²³·.]+$/.test(t)) return null
        if (/sin|cos|tan|cot|log|lg|ln|exp/i.test(t)) return null
        if (/[a-zA-Z]\d/.test(t.replace(/[²³]/g, ''))) return null
        const UNIT_RUNS = new Set(['cm', 'mm', 'km', 'dm', 'kg', 'mg', 'ml', 'mc', 'mk', 'gk', 'lm'])
        const runs = t.match(/[a-zA-Z]{2,}/g) || []
        if (runs.some(r => UNIT_RUNS.has(r.toLowerCase()))) return null
        const vars = [...new Set(t.match(/[a-zA-Z]/g) || [])]
        if (vars.length < 2 || vars.some(x => x === 'e' || x === 'E')) return null
        const expr = t.replace(/²/g, '^2').replace(/³/g, '^3').replace(/·/g, '*')
          .replace(/\^/g, '**')
          .replace(/(\d)([a-zA-Z(])/g, '$1*$2')
          .replace(/([a-zA-Z])([a-zA-Z(])/g, '$1*$2')
          .replace(/([a-zA-Z])(\d)/g, '$1*$2')
          .replace(/\)([a-zA-Z\d(])/g, ')*$1')
        // 连写三字母以上需二次补乘号（abc → a*b*c）
        return { expr: expr.replace(/([a-zA-Z])([a-zA-Z])/g, '$1*$2'), vars }
      }
      const polySides = (v) => {
        const t = clean(v)
        const sides = t.split('=')
        if (sides.length > 2) return null
        const ps = sides.map(polyExpr)
        return ps.every(Boolean) ? ps : null
      }
      const sSides = polySides(studentAnswer); const rSides = polySides(referenceAnswer)
      if (sSides && rSides && sSides.length === rSides.length) {
        const vars = [...new Set([...sSides, ...rSides].flatMap(p => p.vars))]
        const testVals = [2, 3, 5, -1, 0.5, 7, -2, 0.25, 11, -3]
        const evalAt = (expr, round) => {
          let e = expr
          vars.forEach((vn, vi) => {
            const val = testVals[(round + vi * 3) % testVals.length]
            e = e.replace(new RegExp(`(?<![a-zA-Z])${vn}(?![a-zA-Z])`, 'g'), `(${val})`)
          })
          try {
            const out = new Function(`"use strict"; return (${e})`)()
            return typeof out === 'number' && Number.isFinite(out) ? out : null
          } catch { return null }
        }
        const sidesEq = (a, b) => {
          let evaluated = 0
          for (let round = 0; round < testVals.length; round++) {
            const va = evalAt(a.expr, round); const vb = evalAt(b.expr, round)
            if (va == null || vb == null) continue
            evaluated++
            if (Math.abs(va - vb) > 1e-9) return false
          }
          return evaluated >= 5
        }
        const direct = sSides.every((p, i) => sidesEq(p, rSides[i]))
        const crossed = sSides.length === 2 &&
          sidesEq(sSides[0], rSides[1]) && sidesEq(sSides[1], rSides[0])
        if (direct || crossed) return { isCorrect: true, unrecognized: false }
      }
    }
    // 分问对位/方向增减反义/日期时段/折扣/区间与一元一次等价
    // （2026-12-18 12:00 轮实测假判对）：(1)2 (2)3 对 (1)3 (2)2、
    // ①2 ②3 对 ①3 ②2、向右平移2个单位 对向左、增长20% 对减少20%、
    // 扩大2倍 对缩小2倍、3月5日 对5月3日、上午8时 对下午8时、
    // 当x=2时最大值为5 对当x=5时最大值为2 此前判对（数字袋相同）；
    // 假判错：区间 (1,2) 对 1<x<2、[2,+∞) 对 x≥2、∅ 对空集、
    // {x|x>2} 对 x>2、-x>2 对 x<-2、2x>4 对 x>2、x+1=3 对 x=2、
    // 八折 对 80%、九五折 对 95%、原点 对 (0,0)、直角 对 90°、
    // 全体实数 对 R、大于2 对 >2、不小于2 对 ≥2、doesn't 对 does not。
    {
      // 分问标签对位：标签集合相同、值多重集相同但逐问对不上 = 互换，判错；
      // 逐问全等判对；值形态等价但写法不同（如 1/2 对 0.5）不短路。
      const labeledParts = (v) => {
        const t = clean(v)
        const labelRe = /\((\d+)\)|（(\d+)）|([①-⑳])/g
        const hits = [...t.matchAll(labelRe)]
        if (hits.length < 2 || hits[0].index !== 0) return null
        const CIRCLED = '①②③④⑤⑥⑦⑧⑨⑩⑪⑫⑬⑭⑮⑯⑰⑱⑲⑳'
        const parts = new Map()
        for (let i = 0; i < hits.length; i++) {
          const label = hits[i][3] ? String(CIRCLED.indexOf(hits[i][3]) + 1) : (hits[i][1] || hits[i][2])
          const start = hits[i].index + hits[i][0].length
          const end = i + 1 < hits.length ? hits[i + 1].index : t.length
          const value = t.slice(start, end).replace(/^[：:、.．]/, '').replace(/[；;，,、]+$/, '')
          if (!value || parts.has(label)) return null
          parts.set(label, value)
        }
        return parts
      }
      const sParts = labeledParts(studentAnswer); const rParts = labeledParts(referenceAnswer)
      if (sParts && rParts && sParts.size === rParts.size &&
          [...sParts.keys()].every(k => rParts.has(k))) {
        const perLabelEq = [...sParts].every(([k, val]) => rParts.get(k) === val)
        if (perLabelEq) return { isCorrect: true, unrecognized: false }
        const multiset = (m) => [...m.values()].sort().join('|')
        if (multiset(sParts) === multiset(rParts)) {
          return { isCorrect: false, unrecognized: false }
        }
        // (1)x=2 (2)y=3 对 (1)x=3 (2)y=2：结构相同、数字总量相同但
        // 逐问数字对不上亦是互换；1/2 对 0.5 数字总量不同不短路。
        const shape = (m) => [...m.entries()].sort().map(([k, val]) =>
          `${k}:${val.replace(/\d+(?:\.\d+)?/g, '#')}`).join('|')
        const numsPerLabel = (m) => [...m.entries()].sort().map(([k, val]) =>
          `${k}:${(val.match(/\d+(?:\.\d+)?/g) || []).join(',')}`).join('|')
        const allNums = (m) => [...m.values()].flatMap(val =>
          val.match(/\d+(?:\.\d+)?/g) || []).sort().join(',')
        if (shape(sParts) === shape(rParts) && allNums(sParts) === allNums(rParts) &&
            numsPerLabel(sParts) !== numsPerLabel(rParts)) {
          return { isCorrect: false, unrecognized: false }
        }
      }
      // 整串元组裁决：方向/增减/时段/日期/极值点/折扣，元组不等即判错。
      const tupleOf = (v) => {
        const t = clean(v)
        let m = t.match(/^向(左|右|上|下)平移(\d+(?:\.\d+)?)个单位$/)
        if (m) return `平移|${m[1]}|${m[2]}`
        m = t.match(/^(增长|增加|提高|上升|减少|减小|降低|下降|扩大|缩小)了?(\d+(?:\.\d+)?(?:%|倍))$/)
        if (m) {
          const GROUP = { '增长': 'up', '增加': 'up', '提高': 'up', '上升': 'up',
            '减少': 'down', '减小': 'down', '降低': 'down', '下降': 'down',
            '扩大': 'expand', '缩小': 'shrink' }
          return `增减|${GROUP[m[1]]}|${m[2]}`
        }
        // 2026-12-19 12:00 轮：时段扩「点/半」并按分钟归一（凌晨2点
        // 对下午2点、上午8点对上午8时此前一判对一判错）；12 点的
        // 上午/晚上说法歧义，保留标签不归一。经纬/存取/前进后退/
        // 排号/高矮/零上零下数值相同此前全判对，一并整串元组裁决。
        m = t.match(/^(上午|下午|中午|晚上|凌晨|早上|傍晚)(\d{1,2})(?:点|时)(?:(\d{1,2})分|半)?$/) ||
            t.match(/^(上午|下午|中午|晚上|凌晨|早上|傍晚)(\d{1,2}):(\d{2})$/)
        if (m) {
          const h = Number(m[2]); const mins = m[0].endsWith('半') ? 30 : Number(m[3] || 0)
          if (h === 12 && ['上午', '早上', '晚上', '傍晚'].includes(m[1])) {
            return `时段|${m[1]}12|${mins}`
          }
          const hh = ['下午', '晚上', '傍晚', '中午'].includes(m[1])
            ? (h === 12 ? 12 : h + 12) : h % 12
          return `时段|${hh * 60 + mins}`
        }
        m = t.match(/^(东经|西经|北纬|南纬)(\d+(?:\.\d+)?)(?:度|°)?$/)
        if (m) return `经纬|${m[1]}|${Number(m[2])}`
        // 2026-12-19 14:00 轮：东经120° 对 120°W、北纬30° 对 30°S
        // 此前判对，120°E 与东经120° 此前判错。英文后缀归一到中文名。
        m = t.match(/^(\d+(?:\.\d+)?)°?([EWNS])$/)
        if (m) return `经纬|${{ E: '东经', W: '西经', N: '北纬', S: '南纬' }[m[2]]}|${Number(m[1])}`
        m = t.match(/^(存入|存款|取出|取款)(\d+(?:\.\d+)?)(元|万元)?$/)
        if (m) return `存取|${m[1].startsWith('存') ? '存' : '取'}|${Number(m[2])}|${m[3] || ''}`
        m = t.match(/^(前进|后退)(\d+(?:\.\d+)?)([\u4e00-\u9fa5a-zA-Z]*)$/)
        if (m) return `进退|${m[1]}|${Number(m[2])}|${m[3]}`
        m = t.match(/^第?(\d+)排第?(\d+)(?:号|个|座)?$/)
        if (m) return `排号|${Number(m[1])}|${Number(m[2])}`
        m = t.match(/^(高|矮)(\d+(?:\.\d+)?)(厘米|毫米|分米|米|cm|mm|dm|m)$/)
        if (m) return `高矮|${m[1]}|${Number(m[2])}|${m[3]}`
        m = t.match(/^(快|慢)(\d+(?:\.\d+)?)(分钟|小时|秒|分)$/)
        if (m) return `快慢|${m[1]}|${Number(m[2])}|${m[3]}`
        m = t.match(/^零(上|下)(\d+(?:\.\d+)?)(?:度|℃)?$/)
        if (m) return `温度|${m[1] === '下' ? -Number(m[2]) : Number(m[2])}`
        m = t.match(/^(-?\d+(?:\.\d+)?)℃$/)
        if (m) return `温度|${Number(m[1])}`
        // 2026-12-19 14:00 轮：零下5摄氏度 对 5℃、100摄氏度 对 -100℃
        // 此前判对，100摄氏度 对 100℃ 此前判错。
        m = t.match(/^零(上|下)(\d+(?:\.\d+)?)摄氏度$/)
        if (m) return `温度|${m[1] === '下' ? -Number(m[2]) : Number(m[2])}`
        m = t.match(/^(-?\d+(?:\.\d+)?)摄氏度$/)
        if (m) return `温度|${Number(m[1])}`
        m = t.match(/^(?:(\d{4})年)?(\d{1,2})月(\d{1,2})日$/)
        if (m) return `日期|${m[1] || ''}|${Number(m[2])}|${Number(m[3])}`
        m = t.match(/^当([a-zA-Z])=(-?\d+(?:\.\d+)?(?:\/\d+)?)时(最大值|最小值)(?:为|是|=)(-?\d+(?:\.\d+)?(?:\/\d+)?)$/) ||
            t.match(/^(最大值|最小值)(?:为|是|=)(-?\d+(?:\.\d+)?(?:\/\d+)?)[，,]?当([a-zA-Z])=(-?\d+(?:\.\d+)?(?:\/\d+)?)时$/)
        if (m) {
          return m[3] === '最大值' || m[3] === '最小值'
            ? `极值|${m[1]}|${m[2]}|${m[3]}|${m[4]}`
            : `极值|${m[3]}|${m[4]}|${m[1]}|${m[2]}`
        }
        return null
      }
      const sTuple = tupleOf(studentAnswer); const rTuple = tupleOf(referenceAnswer)
      if (sTuple && rTuple && sTuple.split('|')[0] === rTuple.split('|')[0]) {
        return { isCorrect: sTuple === rTuple, unrecognized: false }
      }
      // 折扣：八折=80%、九五折=95%，与百分数/小数/折扣互认。
      // 2026-12-19 12:00 轮扩「成」：5成=50%、八成=八折、三成五=35%
      // 此前判错（5折对5成本就相等、原判对是对的）。
      const discount = (v) => {
        const t = clean(v)
        const CN = { '一': 1, '二': 2, '三': 3, '四': 4, '五': 5, '六': 6, '七': 7, '八': 8, '九': 9 }
        const d = (x) => CN[x] ?? Number(x)
        let m = t.match(/^(?:打)?([一二三四五六七八九]|\d)([一二三四五六七八九]|\d)?折$/)
        if (m) return (d(m[1]) * 10 + (m[2] ? d(m[2]) : 0)) / 100
        m = t.match(/^([一二三四五六七八九]|\d)([一二三四五六七八九]|\d)?成$/) ||
            t.match(/^([一二三四五六七八九]|\d)成([一二三四五六七八九]|\d)$/)
        if (m) return (d(m[1]) * 10 + (m[2] ? d(m[2]) : 0)) / 100
        m = t.match(/^(\d+(?:\.\d+)?)%$/)
        if (m) return Number(m[1]) / 100
        m = t.match(/^0\.\d+$/)
        return m ? Number(t) : null
      }
      const sDisc = discount(studentAnswer); const rDisc = discount(referenceAnswer)
      const hasZhe = (v) => /[折成]$/.test(clean(v)) || /成[一二三四五六七八九\d]$/.test(clean(v))
      if (sDisc != null && rDisc != null && (hasZhe(studentAnswer) || hasZhe(referenceAnswer))) {
        return { isCorrect: Math.abs(sDisc - rDisc) < 1e-9, unrecognized: false }
      }
      // 固定同义：空集/全体实数/原点/直角平角周角。
      const fixedCanon = (v) => {
        const t = clean(v)
        if (t === '∅' || t === '空集') return '空集'
        if (t === '全体实数' || t === '一切实数' || t === 'R' || t === 'ℝ') return '全体实数|'
        const anyReal = t.match(/^([a-zA-Z])(?:为|取)任意实数$/)
        if (anyReal) return `全体实数|${anyReal[1]}`
        if (t === '原点' || t === '(0,0)' || t === '（0，0）') return '原点'
        if (t === '直角' || t === '90°' || t === '90度') return '直角'
        if (t === '平角' || t === '180°' || t === '180度') return '平角'
        if (t === '周角' || t === '360°' || t === '360度') return '周角'
        return null
      }
      const sFixed = fixedCanon(studentAnswer); const rFixed = fixedCanon(referenceAnswer)
      if (sFixed && rFixed) {
        const [sBase, sVar] = sFixed.split('|'); const [rBase, rVar] = rFixed.split('|')
        const eq = sBase === rBase && (!sVar || !rVar || sVar === rVar)
        return { isCorrect: eq, unrecognized: false }
      }
      // 时段与 24 小时制互认（下午3时=15时、晚上8时=20时）；
      // 2026-12-19 12:00 轮扩「点/半」与冒号时刻：下午3点=15:00、
      // 晚上8点=20:00、8点半=8:30、上午8点=8:00、凌晨2点=2:00
      // 此前判错。裸点 ≤12 对 +12 小时时刻不裁决（上午/下午不明，
      // 不把歧义写法判对），分钟不同则确凿不等。
      const clockOf = (v) => {
        const t = clean(v)
        let m = t.match(/^(上午|下午|中午|晚上|凌晨|早上|傍晚)(\d{1,2})(?:点|时)(?:(\d{1,2})分|半)?$/) ||
                t.match(/^(上午|下午|中午|晚上|凌晨|早上|傍晚)(\d{1,2}):(\d{2})$/)
        if (m) {
          const h = Number(m[2]); const mins = t.endsWith('半') ? 30 : Number(m[3] || 0)
          if (h === 12 && ['上午', '早上', '晚上', '傍晚'].includes(m[1])) return null
          const hh = ['下午', '晚上', '傍晚', '中午'].includes(m[1])
            ? (h === 12 ? 12 : h + 12) : h % 12
          return { kind: 'period', h: hh, min: hh * 60 + mins }
        }
        m = t.match(/^(\d{1,2}):(\d{2})$/)
        if (m) return { kind: 'colon', h: Number(m[1]), min: Number(m[1]) * 60 + Number(m[2]) }
        m = t.match(/^(\d{1,2})(?:点|时)(?:(\d{1,2})分|半)?$/)
        if (m) {
          const h = Number(m[1]); const mins = t.endsWith('半') ? 30 : Number(m[2] || 0)
          return { kind: 'bare', h, min: h * 60 + mins }
        }
        return null
      }
      const sClock = clockOf(studentAnswer); const rClock = clockOf(referenceAnswer)
      if (sClock && rClock && !(sClock.kind === 'colon' && rClock.kind === 'colon')) {
        const kinds = [sClock.kind, rClock.kind].sort().join('+')
        let verdict = null
        if (kinds === 'colon+period' || kinds === 'period+period') {
          verdict = sClock.min === rClock.min
        } else if (kinds === 'bare+period') {
          const bare = sClock.kind === 'bare' ? sClock : rClock
          if (bare.h >= 13) verdict = sClock.min === rClock.min
        } else if (kinds === 'bare+colon') {
          const bare = sClock.kind === 'bare' ? sClock : rClock
          const colon = sClock.kind === 'colon' ? sClock : rClock
          if (colon.h === bare.h) verdict = colon.min === bare.min
          else if (!(bare.h <= 12 && (colon.h === bare.h + 12 || (bare.h === 12 && colon.h === 0)))) {
            verdict = false
          }
        } else if (kinds === 'bare+bare') {
          if (sClock.h === rClock.h) verdict = sClock.min === rClock.min
          else if (!(Math.abs(sClock.h - rClock.h) === 12 &&
                     sClock.min % 60 === rClock.min % 60 &&
                     Math.min(sClock.h, rClock.h) <= 12)) {
            verdict = false
          }
        }
        if (verdict != null) return { isCorrect: verdict, unrecognized: false }
      }
      // 物品名本身是语义（2026-12-19 12:00 轮实测）：3个苹果对
      // 3个梨、5本数学书对5本语文书、2只鸡对2只鸭此前判对。
      // 同数量同量词、物品名互不包含才裁决（红苹果对苹果不拦）。
      const countedItem = (v) => {
        const m = clean(v).match(/^(\d+(?:\.\d+)?)(个|只|条|本|支|张|块|瓶|盒|袋|把|件|辆|台|部|棵|朵|匹|头|根|片|粒|颗)([\u4e00-\u9fa5]{1,4})$/)
        return m ? { num: Number(m[1]), unit: m[2], noun: m[3] } : null
      }
      const sItem = countedItem(studentAnswer); const rItem = countedItem(referenceAnswer)
      if (sItem && rItem && sItem.num === rItem.num && sItem.unit === rItem.unit &&
          sItem.noun !== rItem.noun &&
          !sItem.noun.includes(rItem.noun) && !rItem.noun.includes(sItem.noun)) {
        return { isCorrect: false, unrecognized: false }
      }
      // √ 尾置是畸形写法：5√ 对 √5 此前数字袋相同判对，确凿不等。
      const sqrtForm = (v) => {
        const t = clean(v)
        let m = t.match(/^√(\d+(?:\.\d+)?)$/); if (m) return { pre: true, num: Number(m[1]) }
        m = t.match(/^(\d+(?:\.\d+)?)√$/); if (m) return { pre: false, num: Number(m[1]) }
        return null
      }
      const sSqrt = sqrtForm(studentAnswer); const rSqrt = sqrtForm(referenceAnswer)
      if (sSqrt && rSqrt && sSqrt.num === rSqrt.num && sSqrt.pre !== rSqrt.pre) {
        return { isCorrect: false, unrecognized: false }
      }
      // 英文时间写法与数字时刻互认（2026-12-19 02:00 轮实测）：
      // eight o'clock 对 8:00、half past eight 对 8:30、a quarter to
      // eight 对 7:45、ten past eight 对 8:10、8 p.m. 对 20:00/晚上8时、
      // 8 a.m. 对 上午8时、noon 对 12:00 此前判错。整串窄形态；
      // 两侧都是纯数字时刻不裁决（留原通道）。
      {
        const HOUR_WORD = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6,
          seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12 }
        const MIN_WORD = { five: 5, ten: 10, fifteen: 15, twenty: 20, 'twenty-five': 25 }
        const hourOf = (t) => HOUR_WORD[t] ?? (/^\d{1,2}$/.test(t) ? Number(t) : null)
        const enTime = (v) => {
          const t = String(v ?? '').trim().toLowerCase().replace(/[’‘]/g, "'").replace(/\s+/g, ' ')
          if (t === 'noon') return { min: 720, en: true }
          if (t === 'midnight') return { min: 0, en: true }
          let m = t.match(/^(\d{1,2})(?::(\d{2}))? ?(a\.?m\.?|p\.?m\.?)$/)
          if (m) {
            let h = Number(m[1]) % 12
            if (m[3].startsWith('p')) h += 12
            return { min: h * 60 + Number(m[2] || 0), en: true }
          }
          m = t.match(/^([a-z]+|\d{1,2}) o'clock$/)
          if (m) { const h = hourOf(m[1]); return h == null ? null : { min: (h % 12) * 60, en: true } }
          m = t.match(/^half past ([a-z]+|\d{1,2})$/)
          if (m) { const h = hourOf(m[1]); return h == null ? null : { min: (h % 12) * 60 + 30, en: true } }
          m = t.match(/^(?:a )?quarter (past|to) ([a-z]+|\d{1,2})$/)
          if (m) {
            const h = hourOf(m[2]); if (h == null) return null
            return { min: m[1] === 'past' ? (h % 12) * 60 + 15 : ((h + 11) % 12) * 60 + 45, en: true }
          }
          m = t.match(/^([a-z-]+|\d{1,2}) (past|to) ([a-z]+|\d{1,2})$/)
          if (m) {
            const mins = MIN_WORD[m[1]] ?? (/^\d{1,2}$/.test(m[1]) ? Number(m[1]) : null)
            const h = hourOf(m[3])
            if (mins == null || h == null || mins >= 60) return null
            return { min: m[2] === 'past' ? (h % 12) * 60 + mins : ((h + 11) % 12) * 60 + (60 - mins), en: true }
          }
          m = clean(v).match(/^(上午|早上|下午|晚上|傍晚|中午|凌晨)(\d{1,2})(?:点|时)(?:(\d{1,2})分|半)?$/)
          if (m) {
            let h = Number(m[2]) % 12
            if (['下午', '晚上', '傍晚'].includes(m[1])) h += 12
            if (m[1] === '中午') h = Number(m[2]) === 12 ? 12 : Number(m[2]) + 12
            const mins = clean(v).endsWith('半') ? 30 : Number(m[3] || 0)
            return { min: h * 60 + mins, en: false }
          }
          m = t.match(/^(\d{1,2}):(\d{2})$/)
          if (m) return { min: Number(m[1]) * 60 + Number(m[2]), en: false }
          return null
        }
        const sET = enTime(studentAnswer); const rET = enTime(referenceAnswer)
        if (sET && rET && (sET.en || rET.en)) {
          return { isCorrect: sET.min === rET.min, unrecognized: false }
        }
      }
      // 大于/不小于/至少等中文不等词与符号互认。
      const wordIneq = (v) => {
        const t = clean(v)
        // 大于等于/小于等于裸式、量词尾巴（不超过5个/至少5人）、
        // N个以内/以下/以上（2026-12-20 12:00 轮实测全判错）
        let m = t.match(/^([a-zA-Z])?(大于或等于|大于等于|小于或等于|小于等于|大于|小于|不小于|不大于|不少于|不超过|不低于|不高于|超过|少于|高于|低于|至少|至多)(-?\d+(?:\.\d+)?(?:\/\d+)?)(?:个|人|次|道|题|本|张|条|块|瓶|盒|袋|双|对|套|组|班|岁|元)?$/)
        if (m) {
          const OP = { '大于': '>', '超过': '>', '高于': '>', '小于': '<', '少于': '<', '低于': '<', '不小于': '≥', '不少于': '≥', '不低于': '≥', '至少': '≥', '大于或等于': '≥', '大于等于': '≥', '不大于': '≤', '不超过': '≤', '不高于': '≤', '至多': '≤', '小于或等于': '≤', '小于等于': '≤' }
          return { var: m[1] || '', canon: `${OP[m[2]]}${m[3]}` }
        }
        m = t.match(/^(-?\d+(?:\.\d+)?(?:\/\d+)?)(?:个|人|次|道|题|本|张|条|块|瓶|盒|袋|双|对|套|组|班|岁|元)?(以内|以下|以上)$/)
        if (m) return { var: '', canon: `${m[2] === '以上' ? '≥' : '≤'}${m[1]}` }
        m = t.match(/^([a-zA-Z])?(>|<|≥|≤)(-?\d+(?:\.\d+)?(?:\/\d+)?)$/)
        return m ? { var: m[1] || '', canon: `${m[2]}${m[3]}` } : null
      }
      const sWord = wordIneq(studentAnswer); const rWord = wordIneq(referenceAnswer)
      if (sWord && rWord && (!sWord.var || !rWord.var || sWord.var === rWord.var) &&
          (/[一-鿿]/.test(clean(studentAnswer)) || /[一-鿿]/.test(clean(referenceAnswer)))) {
        return { isCorrect: sWord.canon === rWord.canon, unrecognized: false }
      }
      // 英语缩略与展开互认（整串）。
      const contraction = (v) => {
        const t = String(v ?? '').trim().toLowerCase().replace(/[’‘]/g, "'").replace(/\s+/g, ' ')
        const MAP = { "doesn't": 'does not', "don't": 'do not', "didn't": 'did not',
          "isn't": 'is not', "aren't": 'are not', "wasn't": 'was not', "weren't": 'were not',
          "can't": 'cannot', 'cannot': 'cannot', 'can not': 'cannot', "won't": 'will not',
          "wouldn't": 'would not', "couldn't": 'could not', "shouldn't": 'should not',
          "haven't": 'have not', "hasn't": 'has not', "i'm": 'i am', "you're": 'you are',
          "we're": 'we are', "they're": 'they are', "i've": 'i have', "we've": 'we have',
          "i'll": 'i will', "you'll": 'you will', "let's": 'let us',
          // 2026-12-19 02:00 轮：it's/she's/we'll/I'd 等此前未展开，
          // its 对 it's、well 对 we'll、id 对 I'd 被剥撇号假判对
          "it's": 'it is', "she's": 'she is', "he's": 'he is', "that's": 'that is',
          "there's": 'there is', "what's": 'what is', "here's": 'here is',
          "we'll": 'we will', "they'll": 'they will', "i'd": 'i would',
          "you'd": 'you would', "we'd": 'we would', "they'd": 'they would',
          "you've": 'you have', "they've": 'they have',
          "mustn't": 'must not', "needn't": 'need not' }
        return MAP[t] || null
      }
      const sContr = contraction(studentAnswer); const rContr = contraction(referenceAnswer)
      const plainEn = (v) => /^[a-z]+(?: [a-z]+)?$/i.test(String(v ?? '').trim())
      if ((sContr && (rContr || plainEn(referenceAnswer))) ||
          (rContr && plainEn(studentAnswer))) {
        const norm = (v, c) => c || String(v).trim().toLowerCase().replace(/\s+/g, ' ')
        return { isCorrect: norm(studentAnswer, sContr) === norm(referenceAnswer, rContr), unrecognized: false }
      }
      // 集合描述 {x|x>2} 与条件本身互认；条件不等式不同判错。
      const setBuilder = (v) => {
        const m = clean(v).match(/^\{([a-zA-Z])\|(.+)\}$/)
        return m ? { var: m[1], cond: m[2] } : null
      }
      const sSet = setBuilder(studentAnswer); const rSet = setBuilder(referenceAnswer)
      const setMatch = (sb, other) => {
        if (!sb) return null
        const oSet = setBuilder(other)
        const otherCond = oSet ? (oSet.var === sb.var ? oSet.cond : null) : clean(other)
        if (otherCond == null) return null
        const a = canonicalInequality(sb.cond); const b = canonicalInequality(otherCond)
        if (a && b) return a === b
        return sb.cond === otherCond ? true : null
      }
      const sSetRes = setMatch(sSet, referenceAnswer); const rSetRes = setMatch(rSet, studentAnswer)
      if (sSetRes != null) return { isCorrect: sSetRes, unrecognized: false }
      if (rSetRes != null) return { isCorrect: rSetRes, unrecognized: false }
      // 一元一次方程/不等式等价：2x>4 对 x>2、-x>2 对 x<-2、x+1=3 对 x=2。
      // 两侧均为单变量线性式才裁决；变量不同不裁决（x=2 对 y=2 仍走原闸）。
      const parseLinear = (expr) => {
        if (!expr || /[()（）^²³√%°]/.test(expr)) return null
        const terms = expr.match(/[+-]?[^+-]+/g)
        if (!terms || terms.join('') !== expr) return null
        let a = 0; let b = 0; let varName = null
        for (const term of terms) {
          let m = term.match(/^([+-]?\d+(?:\.\d+)?)(?:\/(\d+(?:\.\d+)?))?$/)
          if (m) { b += Number(m[1]) / (m[2] ? Number(m[2]) : 1); continue }
          m = term.match(/^([+-]?)(?:(\d+(?:\.\d+)?)(?:\/(\d+(?:\.\d+)?))?)?([a-zA-Z])(?:\/(\d+(?:\.\d+)?))?$/)
          if (!m) return null
          if (varName && varName !== m[4]) return null
          varName = m[4]
          const coeff = (m[2] ? Number(m[2]) / (m[3] ? Number(m[3]) : 1) : 1) /
            (m[5] ? Number(m[5]) : 1)
          a += (m[1] === '-' ? -1 : 1) * coeff
        }
        return { a, b, varName }
      }
      const linearCanon = (v) => {
        const t = clean(v)
        const m = t.match(/^(.+?)(<=|>=|≤|≥|<|>|=)(.+)$/)
        if (!m || /[<>=≤≥]/.test(m[1]) || /[<>=≤≥]/.test(m[3])) return null
        const L = parseLinear(m[1]); const R = parseLinear(m[3])
        if (!L || !R) return null
        const varName = L.varName || R.varName
        if (!varName || (L.varName && R.varName && L.varName !== R.varName)) return null
        const coeff = L.a - R.a
        if (Math.abs(coeff) < 1e-12) return null
        const bound = Math.round(((R.b - L.b) / coeff) * 1e9) / 1e9
        let op = m[2].replace('<=', '≤').replace('>=', '≥')
        if (coeff < 0 && op !== '=') {
          op = { '<': '>', '>': '<', '≤': '≥', '≥': '≤' }[op]
        }
        const simple = (L.varName === varName && L.a === 1 && L.b === 0 && !R.varName) ||
          (R.varName === varName && R.a === 1 && R.b === 0 && !L.varName)
        return { key: `${varName}|${op}|${bound}`, varName, op, bound, simple }
      }
      const sLin = linearCanon(studentAnswer); const rLin = linearCanon(referenceAnswer)
      if (sLin && rLin && sLin.varName === rLin.varName && (!sLin.simple || !rLin.simple)) {
        return { isCorrect: sLin.key === rLin.key, unrecognized: false }
      }
      // 区间记号与不等式互认：(1,2) 对 1<x<2、[2,+∞) 对 x≥2。
      // 两侧同为圆括号不裁决（可能是坐标点）；x∈(1,2) 明确是区间。
      const intervalOf = (v) => {
        const t = clean(v)
        const m = t.match(/^(?:[a-zA-Z]∈)?([[(])(-?\d+(?:\.\d+)?(?:\/\d+)?|-∞),(-?\d+(?:\.\d+)?(?:\/\d+)?|\+?∞)([\])])$/)
        if (!m) return null
        const num = (s) => s.includes('∞') ? (s.startsWith('-') ? -Infinity : Infinity)
          : (s.includes('/') ? Number(s.split('/')[0]) / Number(s.split('/')[1]) : Number(s))
        return { lo: num(m[2]), loInc: m[1] === '[', hi: num(m[3]), hiInc: m[4] === ']',
          explicit: t.includes('∈') || m[1] === '[' || m[4] === ']' }
      }
      const ineqInterval = (v) => {
        const t = clean(v)
        const num = (s) => s.includes('/') ? Number(s.split('/')[0]) / Number(s.split('/')[1]) : Number(s)
        let m = t.match(/^(-?\d+(?:\.\d+)?(?:\/\d+)?)(<|≤)[a-zA-Z](<|≤)(-?\d+(?:\.\d+)?(?:\/\d+)?)$/)
        if (m) return { lo: num(m[1]), loInc: m[2] === '≤', hi: num(m[3 + 1]), hiInc: m[3] === '≤' }
        m = t.match(/^(-?\d+(?:\.\d+)?(?:\/\d+)?)(>|≥)[a-zA-Z](>|≥)(-?\d+(?:\.\d+)?(?:\/\d+)?)$/)
        if (m) return { lo: num(m[4]), loInc: m[3] === '≥', hi: num(m[1]), hiInc: m[2] === '≥' }
        const lin = linearCanon(v)
        if (!lin || lin.op === '=') return null
        if (lin.op === '>' || lin.op === '≥') {
          return { lo: lin.bound, loInc: lin.op === '≥', hi: Infinity, hiInc: false }
        }
        return { lo: -Infinity, loInc: false, hi: lin.bound, hiInc: lin.op === '≤' }
      }
      const sInt = intervalOf(studentAnswer); const rInt = intervalOf(referenceAnswer)
      const intervalEq = (a, b) => a && b && a.lo === b.lo && a.hi === b.hi &&
        (a.lo === -Infinity || a.loInc === b.loInc) && (a.hi === Infinity || a.hiInc === b.hiInc)
      if (sInt && !rInt) {
        const other = ineqInterval(referenceAnswer)
        if (other) return { isCorrect: intervalEq(sInt, other), unrecognized: false }
      }
      if (rInt && !sInt) {
        const other = ineqInterval(studentAnswer)
        if (other) return { isCorrect: intervalEq(rInt, other), unrecognized: false }
      }
      if (sInt && rInt && (sInt.explicit || rInt.explicit)) {
        return { isCorrect: intervalEq(sInt, rInt), unrecognized: false }
      }
    }
  }

  // 干净解集数值对不上 = 算出来的不等（判据见 isDecisiveSolutionSetMismatch）。
  // 必须在多空/数字集合兜底之前收口：那些通道只认数字袋子，
  // 「x₁=3，x₂=2」对「x=2±1」曾被数字包含关系误判对。
  if (isDecisiveSolutionSetMismatch(studentAnswer, referenceAnswer)) {
    return { isCorrect: false, unrecognized: false }
  }

  // ⛔ 2026-12-15 答案准确性总闸：下游多条通道会剥等号左侧/±/百分号，
  // 单条通道修了还会被其它通道绕过（x=2 对 y=2、±3 对 3、50% 对 50 均实测判对）。
  // 在入口按原始串拦截形态不一致：
  //   · 单等式两侧左侧不同（x=2/y=2、AB=3/BC=3、sinA/cosA）→ 判错；
  //     多段/或连接不拦（a=2,b=3 与 b=3,a=2 是同一组解，逐段通道处理）。
  //   · ± 一侧有一侧无 → 判错（±3 是两个值，3 是一个值）。
  //   · 百分号一侧有一侧无且另一侧不是分数/小数等价形态时由数值通道换算，
  //     这里只拦「数字相同仅差 %」的形态（50% 对 50）。
  {
    const sRaw = String(studentAnswer).replace(/\\pm/gi, '±')
    const rRaw = String(referenceAnswer).replace(/\\pm/gi, '±')
    const singleEq = (t) => !/[,，;；]|或/.test(t) && (t.match(/=/g) || []).length === 1 && !/[<≤≥≠]/.test(t)
    if (singleEq(sRaw) && singleEq(rRaw)) {
      const lhs = (t) => normalizeMathScripts(t.slice(0, t.indexOf('='))).replace(/[\s$]/g, '').toLowerCase()
      const l1 = lhs(sRaw); const l2 = lhs(rRaw)
      const fnNames = new Set(['y', 'f(x)'])
      if (l1 && l2 && l1 !== l2 && !(fnNames.has(l1) && fnNames.has(l2))) {
        return { isCorrect: false, unrecognized: false }
      }
    }
    if (sRaw.includes('±') !== rRaw.includes('±')) {
      // 参考写成 x₁=..，x₂=.. 两根、学生写 ± 形态是等价的，不拦多段形态
      if (!/[,，;；]|或/.test(sRaw) && !/[,，;；]|或/.test(rRaw)) {
        return { isCorrect: false, unrecognized: false }
      }
    }
    const bareNum = (t) => /^\s*-?\d+(?:\.\d+)?\s*$/.test(t)
    const pctNum = (t) => /^\s*-?\d+(?:\.\d+)?\s*%\s*$/.test(t)
    // 只拦「数字相同仅差 %」（50% 对 50）；0.25 对 25% 是真等价，放行数值通道
    // 0 是例外：0% 与 0 本就是同一个值，不得误拦（2026-12-17 排查）
    if (parseFloat(sRaw) !== 0 &&
        ((pctNum(sRaw) && bareNum(rRaw) && parseFloat(sRaw) === parseFloat(rRaw)) ||
        (bareNum(sRaw) && pctNum(rRaw) && parseFloat(sRaw) === parseFloat(rRaw)))) {
      return { isCorrect: false, unrecognized: false }
    }
  }

  // 带标号的根 x₁=2023, x₂=1 对裸列参考 1，2023（2026-12-17 谭轶轩Day03第2题）：
  // 根的标号顺序不构成对错，按值集合比；裸列对裸列仍按空位顺序（3，5≠5，3）。
  {
    const labeled = [...normalizeMathScripts(String(studentAnswer)).matchAll(/[xX]_\d+\s*=\s*(-?\d+(?:\.\d+)?(?:\/\d+)?)/g)].map(m => m[1])
    const bareRef = String(referenceAnswer).trim().split(/[,，;；]/).map(v => v.trim()).filter(Boolean)
    if (labeled.length >= 2 && bareRef.length === labeled.length &&
        bareRef.every(v => /^-?\d+(?:\.\d+)?(?:\/\d+)?$/.test(v))) {
      const norm = (v) => { const [a,b] = v.split('/'); return b ? String(Number(a)/Number(b)) : String(Number(v)) }
      const setEq = [...labeled].map(norm).sort().join('|') === [...bareRef].map(norm).sort().join('|')
      return { isCorrect: setEq, unrecognized: false }
    }
  }

  // 多行过程答案：末行结论与参考等价即判对（2026-12-17 截图：配方法
  // 全过程末行 x=(2±√10)/2 与参考 x₁=1+√10/2,x₂=1-√10/2 等价，
  // 整串判等被过程行干扰判 false→主观题闸转未判定）。只认末行判对，
  // 末行判不出/判错不短路，仍走原通道。
  // 末行须是干净数学结论（剥 ∴/答：/解： 壳后无中文叙述）：中文叙述末行
  // （「答：面积为√5 cm²」对参考「半径√5 cm」）会被数字兜底放水假判对，
  // 量纲/语义区分在整串通道才有，末行通道不得绕过（2026-12-17 全量红项）。
  {
    const lines = String(studentAnswer).split(/\r?\n/).map(v => v.trim()).filter(Boolean)
    // 证明题禁用末行通道：过程错、结论碰巧对不得自动判对（2026-12-21 第4题）
    if (lines.length >= 2 && !isProofStem(context?.stem ?? context?.content)) {
      const lastLine = lines[lines.length - 1]
        .replace(/^[∴∵]\s*/, '')
        .replace(/^(?:答|解|结果)\s*[:：]\s*/, '')
      if (!/[\u4e00-\u9fa5]/.test(lastLine)) {
        const last = judgeAnswer(lastLine, referenceAnswer, questionType, options)
        if (last.isCorrect === true) return { isCorrect: true, unrecognized: false }
      }
    }
  }

  const normalizedType = normalizeQuestionType(questionType)
  const studentChoice = normalizeChoiceAnswer(studentAnswer)
  const referenceChoice = normalizeChoiceAnswer(referenceAnswer)
  if (studentChoice && referenceChoice) {
    return { isCorrect: studentChoice === referenceChoice, unrecognized: false }
  }

  if (normalizedType === 'choice') {
    // Choice: 严格字母匹配，case-insensitive，并去掉包裹的括号/全角括号
    //   学生答题 OCR 常把选项识别为 "(C)"/"（C）"/" C "(带括号)，参考答案常是裸 "C"。
    //   之前未去括号 → "(C)" !== "C" → 选对但判错（用户截图实例：题 17 学生选 C 判错）。
    //   修复后：(C) / （C） / C / c 都归一为 "C" 严格相等。
    // 参考答案带选项内容/markdown 残留时（"A（21/2）**"）先提取选项字母再比，
    // 否则 "A" vs "A（21/2）**" 会把选对判成错。
    const studentLetters = extractChoiceLetters(studentAnswer)
    const referenceLetters = extractChoiceLetters(referenceAnswer)
    if (studentLetters && referenceLetters) {
      return { isCorrect: studentLetters === referenceLetters, unrecognized: false }
    }
    // 选词填空类：学生写选项**文字**（name）、参考答案是**字母**（A），或反之。
    // 有选项表时按字母↔选项文字映射再比（2026-12-10 陆晨曦 6AU6 长城题：
    // options=[name,build,...]，学生 name、参考 A 被判错）。
    // 选项内容与字母互认走 matchChoiceOptionLetter：选项常存成 `$m+n$`、
    // 参考答案存成 `m+n`，旧的字面相等比对会把选 A 判错（2026-12-15 截图）。
    const letterTextMatch = (letter, text) =>
      !!letter && letter.length === 1 && matchChoiceOptionLetter(text, options) === letter
    if (letterTextMatch(referenceLetters, studentAnswer) ||
        letterTextMatch(studentLetters, referenceAnswer)) {
      return { isCorrect: true, unrecognized: false }
    }
    // 参考答案形态闸（2026-12-24 截图事故）：参考非字母、又不能与某选项
    // 全文唯一对应（如双空题只存了第一空的词 "swimming"，同时是 C、D
    // 两项的前半）时，这份参考根本不足以判对错 —— 判不出转待人工/重算，
    // 绝不拿学生字母与它字面比对判错。词框单词（全文唯一命中选项）与
    // 多选字母串不在此列，照常走下面的字面比对。
    if (!referenceLetters && !matchChoiceOptionLetter(referenceAnswer, options)) {
      return { isCorrect: null, unrecognized: true }
    }
    const cleanChoice = (s) => String(s || '').trim().toUpperCase().replace(/^[（(]|[)）]$/g, '')
    return { isCorrect: cleanChoice(studentAnswer) === cleanChoice(referenceAnswer), unrecognized: false }
  }

  if (normalizedType === 'judge') {
    // Judge: 同样去括号/全角括号（"（√）" / "(×)" → "√" / "×"），再走 T/F 归一化
    const cleanJudge = (s) => String(s || '').trim().replace(/^[（(]|[)）]$/g, '')
    const normStudent = normalizeJudgeAnswer(cleanJudge(studentAnswer))
    const normRef = normalizeJudgeAnswer(cleanJudge(referenceAnswer))
    return { isCorrect: normStudent === normRef, unrecognized: false }
  }

  // ── 参考答案「答案 + 解析」粘连时，多看一种写法 ──
  // 答案库里参考答案常是 '-1/4 解析：设直线 AB…'，整串比对必然判错。
  // 这里只用截断后的片段再判一次：命中即判对；不命中不回传 false，
  // 原串的判断结果仍是权威（放水风险因此只来自"片段被判对"，已被四道闸门限制）。
  // 递归只可能发生一层：sanitizeReferenceAnswer 对已截断的值按定义返回原值。
  const truncatedRef = sanitizeReferenceAnswer(referenceAnswer)
  if (truncatedRef !== String(referenceAnswer ?? '').trim()) {
    const retry = judgeAnswer(studentAnswer, truncatedRef, questionType)
    if (retry.isCorrect === true) return { isCorrect: true, unrecognized: false }
  }

  // ── 纯符号 / 列举型答案的恒等快路径（在一切收窄与语义兜底之前）──
  // 1) 轻清理后逐字相同：只去引号、空白、做全角转半角，不做任何语义猜测，因此不可能放水。
  //    覆盖 '“=”' vs '=' 这类参考答案被引号包裹的形态，以及 normalizeAnswer 尾部
  //    标点剥离会把 '>' '<' '=' 吃空、导致"学生与标准逐字相同却判错"的缺陷。
  // 2) 列举型答案只差分隔符："1.2.3.4.6.12" vs "1、2、3、4、6、12"、
  //    "①④⑤" vs "应为①、④、⑤"。两侧都 ≥3 段且每段都是纯整数/带圈数字时才生效，
  //    2 段的情况不放行（"3.5" 与 "3,5" 语义不同，必须留在原路径判断）。
  {
    const LITERAL_MEANINGFUL_RE = /[0-9A-Z√∛±><=≥≤≠≈+\-*/^()\[\]{}①-⑳]/
    const lightLiteral = (v) => normalizeMathScripts(String(v ?? ''))
      .replace(/[！-～]/g, ch => String.fromCharCode(ch.charCodeAt(0) - 0xFEE0))
      .replace(/["'“”‘’「」『』]/g, '')
      .replace(/\s+/g, '')
      .toUpperCase()
    const lightStudent = lightLiteral(studentAnswer)
    if (lightStudent && lightStudent === lightLiteral(referenceAnswer) &&
        LITERAL_MEANINGFUL_RE.test(lightStudent)) {
      return { isCorrect: true, unrecognized: false }
    }

    // 判断题形态映射（2026-10-15）：学生卷面答 √/×，参考答「正确/错误」——同一语义两种形态，
    // 整串恰好是单字符对错标记时归一后再比（全库漂移 2 条实测：ef85b049/655ab30f）。
    // ⚠️ 仅映射「整串就是 √/×/✓/✗」的极端形态，不做子串替换，防误伤含 × 的算式。
    const mapJudgeWord = (t) => {
      if (/^[√✓]$/.test(t)) return '正确'
      if (/^[×✗✘]$/.test(t)) return '错误'
      return t
    }
    const lsJudge = mapJudgeWord(lightStudent)
    const lrJudge = mapJudgeWord(lightLiteral(referenceAnswer))
    if (lsJudge !== lightStudent && lsJudge === lrJudge) {
      return { isCorrect: true, unrecognized: false }
    }

    // 纯汉字列举分隔符（2026-10-15）：「甲乙」vs「甲、乙」——两侧均为纯汉字+分隔符
    // （无数字/字母/数学符号，剥掉分隔符不会造成数值粘连）时剥除后再比（4a50d73e 实测）。
    // ⚠️ 字符集刻意排除数字/字母：有数字的串走既有通道，剥分隔符会造成 "3.5"="35" 型误判。
    const HAN_ONLY_RE = /^[\u4e00-\u9fa5、，,;；。：:]+$/
    const stripHanSep = (t) => String(t || '').replace(/[、，,;；。：:]/g, '')
    if (HAN_ONLY_RE.test(lightStudent) && HAN_ONLY_RE.test(lightLiteral(referenceAnswer)) &&
        stripHanSep(lightStudent) && stripHanSep(lightStudent) === stripHanSep(lightLiteral(referenceAnswer))) {
      return { isCorrect: true, unrecognized: false }
    }

    const CIRCLE_DIGITS = '①②③④⑤⑥⑦⑧⑨⑩⑪⑫⑬⑭⑮⑯⑰⑱⑲⑳'
    const SEQ_SHELL_RE = /^[（(]?\s*(?:应为|正确答案|标准答案|参考答案|答案)\s*(?:为|是)?\s*[:：]?\s*/
    const seqAtoms = (v) => {
      const t = String(v ?? '').trim()
        .replace(SEQ_SHELL_RE, '')
        // 相邻带圈数字之间补分隔符："①④⑤" → "①,④,⑤"
        .replace(new RegExp(`([${CIRCLE_DIGITS}])(?=[${CIRCLE_DIGITS}])`, 'g'), '$1,')
      return t.split(/[.、,，;；\s]+/).map(x => x.trim()).filter(Boolean)
    }
    const isSeqAtom = (x) => /^\d+$/.test(x) || (x.length === 1 && CIRCLE_DIGITS.includes(x))
    const seqNorm = (x) => {
      const i = CIRCLE_DIGITS.indexOf(x)
      return i >= 0 ? String(i + 1) : x
    }
    const studentAtoms = seqAtoms(studentAnswer)
    const refAtoms = seqAtoms(referenceAnswer)
    if (studentAtoms.length >= 3 && studentAtoms.length === refAtoms.length &&
        studentAtoms.every(isSeqAtom) && refAtoms.every(isSeqAtom) &&
        studentAtoms.every((x, i) => seqNorm(x) === seqNorm(refAtoms[i]))) {
      return { isCorrect: true, unrecognized: false }
    }
  }

  // Fill / answer / other: normalized comparison with tolerance
  // 先收窄过程型答案（如 "=√4=2" → "2"），再与参考答案比对

  // 学生答案与参考答案归一化后字面完全一致 → 必然正确，必须在任何收窄之前判。
  // narrowToFinalAnswer 只作用于学生侧（取最后一个 "=" 右侧），参考答案不收窄，
  // 于是 "x = -m ± √n" 与一模一样的参考答案会被比成 "-m±√n" vs "x=-m±√n" 而判错
  // （用户截图实例：填空题"(x+m)²=n 的解为"，学生与标准逐字符相同却报"AI 判定错误"）。
  // ± 这类符号无法数值化，下游 isMathEquivalent / extractAndCompare 也救不回来。
  // 归一化后为空串的不算（"。" 与 "，" 都会被 strip 成空串，不能因此判对）。
  const normStudentWhole = normalizeAnswer(studentAnswer)
  if (normStudentWhole && normStudentWhole === normalizeAnswer(referenceAnswer)) {
    return { isCorrect: true, unrecognized: false }
  }

  // 符号定向闸（2026-09-22）：-2 与 2、-1/2 与 1/2、x=-2 与 x=2、-√5 与 √5 这类
  // "只差一个负号"的答案，下游 extractAndCompare 的"排序后数字集合"兜底会判成对（放水）。
  // 实测 judgeAnswer('-2','2') / ('-1/2','1/2') / ('-3/4','3/4') / ('x=-2','x=2') 全部 true。
  // 根因有两处，但**都不能单独改**：① parseValueWithUnit 剥前导运算符时把前导负号一起剥了
  // （单独修对定向用例 9 条一条都修不掉，命中通道是②，且会在长解答题上误翻 2 条）；
  // ② extractNumericValues 完全不认符号（改它会让"学生写全了但语义判不出"的长解答
  // 从判对变判错，实测 43 条翻转里约 6 条是这类误杀）。
  // 因此这里只加一个**纯结构**的早退分支，完全不碰上面两个解析函数。
  // 判据故意收窄，三条同时满足才触发：
  //   ① 归一化后两侧不等
  //   ② 删掉所有正负号字符后两侧完全相同（结构上只差符号；长解答参考含汉字/多等号，必然不满足）
  //   ③ 负号数量不同（排除 "+5" vs "5" 这种只差正号的**等价**写法）
  // 并要求剥掉符号后至少有一个非零数字（排除 -0 与 0）。
  // 影响面实测：全库 1912 条只翻转 10 条、全部是「库内判对→实际学生答错」，0 条判错→判对；
  // 人工复核真值集（288 样本）假错/假对零变化；全量 npm test 0 失败。
  {
    const sAll = normalizeAnswer(studentAnswer)
    const rAll = normalizeAnswer(referenceAnswer)
    const noSign = (t) => String(t || '').replace(/[+\-−–—]/g, '')
    const minusCount = (t) => (String(t || '').match(/[-−–—]/g) || []).length
    const sBare = noSign(sAll)
    if (sAll && rAll && sAll !== rAll &&
        sBare && sBare === noSign(rAll) &&
        /[1-9]/.test(sBare) &&
        minusCount(sAll) !== minusCount(rAll)) {
      return { isCorrect: false, unrecognized: false }
    }
  }

  // Helper: 单个答案片段的归一化比较
  const normalizeAndCompare = (sAns, rAns) => {
    const sClean = stripSequenceLabel(stripBlankLabel(sAns))
    const rClean = stripSequenceLabel(stripBlankLabel(rAns))
    // 收窄后为空（片段本身就是 "=" 或以 "=" 结尾）时退回原片段，
    // 否则空格分片比较里的 "=" 片段永远与参考侧的 "=" 不等，整题被拖成错。
    const narrowed = narrowToFinalAnswer(sClean) || sClean
    const normS = normalizeAnswer(narrowed)
    const normR = normalizeAnswer(rClean)
    if (normS === normR) return true
    if (isNumericEquivalent(normS, normR)) return true
    if (isMathEquivalent(narrowed, rClean)) return true
    if (isRatioEquivalent(narrowed, rClean)) return true
    return false
  }

  // Helper: 单个答案片段的数值提取比较
  const extractAndCompare = (rawS, rawR) => {
    // 符号表达式 vs 纯数值：数字袋子没有判据力（'2' 与 '-a-2b' 曾判对）。
    // 判据与 isNumericEquivalent 共用 blocksNumericFallback。
    if (blocksNumericFallback(rawS, rawR)) return false
    // ⛔ 2026-12-15 答案准确性排查（189 组反例）：数字袋子丢符号/单位/顺序/运算符，
    // 5cm=5m、(1,2)=(2,1)、漏根 x=2 对 x=2或x=3、(x-3)(x+2) 对 (x+3)(x-2) 全判对。
    // 收紧为：两侧都含变量 → 不放行（等价交给 isMathEquivalent）；
    // 关系符号/±/绝对值符号两侧不一致 → 不放行；
    // 两侧都带单位且单位不同 → 不放行（换算等价由 isNumericEquivalent 判）；
    // 多段答案（逗号/分号/或分隔）必须段数相同且逐段有序等价，禁止无序集合翻盘
    // （解集无序已有 matchSolutionSets 专属通道）。
    if (isSymbolicAnswer(rawS) && isSymbolicAnswer(rawR)) return false
    const relOf = (t) => (String(t).match(/[<>=≤≥≠]/g) || []).sort().join('')
    if (relOf(rawS) !== relOf(rawR)) return false
    if (String(rawS).includes('±') !== String(rawR).includes('±')) return false
    if (String(rawS).includes('|') !== String(rawR).includes('|')) return false
    const unitOf = (t) => {
      const m = normalizeAnswer(t).match(/(CM|MM|KM|KG|ML|MIN|M|S|G|L|H|°)(?![A-Z])/)
      return m ? m[1] : null
    }
    const uS = unitOf(rawS); const uR = unitOf(rawR)
    if (uS && uR && uS !== uR) return false
    const segOf = (t) => String(t).split(/[,，;；]|或/).map(x => x.trim()).filter(Boolean)
    const segS = segOf(rawS); const segR = segOf(rawR)
    if (segS.length > 1 || segR.length > 1) {
      if (segS.length !== segR.length) return false
      // 带变量名的多段（a=2，b=3 与 b=3，a=2）按变量名对位，顺序可换；
      // 无名多空（3，5 与 5，3）顺序即空位，必须逐段有序。
      const kv = (seg) => {
        const m = seg.match(/^\s*([A-Za-z][A-Za-z0-9_]*)\s*=\s*(.+)$/)
        return m ? [m[1].toLowerCase(), m[2]] : null
      }
      const kvS = segS.map(kv); const kvR = segR.map(kv)
      if (kvS.every(Boolean) && kvR.every(Boolean)) {
        const mapR = new Map(kvR)
        return kvS.every(([k, v]) => mapR.has(k) && normalizeAndCompare(v, mapR.get(k)))
      }
      return segS.every((seg, i) => normalizeAndCompare(seg, segR[i]))
    }

    const extractNumericValues = (raw) => {
      let s = String(raw || '')
      s = s.replace(/\\div/gi, '/')
      s = s.replace(/\\times/gi, '*')
      s = s.replace(/\\cdot/gi, '*')
      // Unicode ÷/× 同样是运算符：不转换则 10÷2 与 2÷10 数字袋子相同判对
      s = s.replace(/÷/g, '/').replace(/[×✕✖]/g, '*')
      s = s.replace(/\$|\\[()]/g, '')
      s = s.replace(/[！-～]/g, ch => String.fromCharCode(ch.charCodeAt(0) - 0xFEE0))

      const vals = []

      // LaTeX 带分数：数字 + \frac{分子}{分母}
      s = s.replace(/(\d+(?:\.\d+)?)\\frac\{([^}]+)\}\{([^}]+)\}/gi, (match, whole, num, den) => {
        const wholeNum = parseFloat(whole)
        const numNum = parseInt(num, 10)
        const denNum = parseInt(den, 10)
        if (numNum < denNum) {
          vals.push(wholeNum + numNum / denNum)
          return ' '.repeat(match.length)
        }
        return match
      })

      // 普通 \frac{n}{d} → n/d
      s = s.replace(/\\frac\{([^}]+)\}\{([^}]+)\}/gi, '($1/$2)')

      // 真混合数
      const mixedRe = /(\d+(?:\.\d+)?)\s+(\d+)\s*\/\s*(\d+)/g
      let cleaned = s.replace(mixedRe, (match, whole, num, den) => {
        if (parseInt(num, 10) < parseInt(den, 10)) {
          vals.push(parseFloat(whole) + parseInt(num, 10) / parseInt(den, 10))
          return ' '.repeat(match.length)
        }
        return match
      })
      // 中文带分数 N又a/b（答案册与学生都常用）：必须整体当一个数 4+3/7。
      // 不识别时 `4又3/7` 会被拆成两个值（3/7 与整数 4），而下面的「集合语义兜底」
      // 允许参考答案比学生多 1 个值 → 学生只写 1/2 也会因 {0.5} ⊆ {0.5, 2} 被判对（放水）。
      // 实测：参考 2又1/2小时、学生 \(\frac{1}{2}\) 曾判对（真值应为错）。
      cleaned = cleaned.replace(/(\d+(?:\.\d+)?)\s*又\s*(\d+)\s*\/\s*(\d+)/g, (match, whole, num, den) => {
        vals.push(parseFloat(whole) + parseInt(num, 10) / parseInt(den, 10))
        return ' '.repeat(match.length)
      })
      // 分数
      cleaned = cleaned.replace(/(\d+(?:\.\d+)?)\s*\/\s*(\d+(?:\.\d+)?)/g, (match, n, d) => {
        vals.push(parseFloat(n) / parseFloat(d))
        return ' '.repeat(match.length)
      })
      // 数字
      const numRe = /\d+(?:\.\d+)?/g
      let nm
      while ((nm = numRe.exec(cleaned)) !== null) {
        vals.push(parseFloat(nm[0]))
      }
      return vals.filter(v => isFinite(v)).sort((a, b) => a - b)
    }
    const sNums = extractNumericValues(rawS)
    const rNums = extractNumericValues(rawR)
    if (sNums.length === 0 || rNums.length === 0) return false

    // 快速路径：严格长度匹配（保留原行为，避免误判）
    if (sNums.length === rNums.length &&
        sNums.every((v, i) => Math.abs(v - rNums[i]) < 1e-9)) {
      return true
    }

    // 集合语义兜底：解决"学生答 4.8 vs 参考 24/5 小时（即 4.8）"被误判为错的问题。
    // 参考答案常同时给出"分数+小数"两种等价写法（如 24/5 和 4.8 同一道题），
    // 提取后 rNums 会有重复值，sNums 只有 1 个，长度不一致判错。
    // ⛔ 2026-12-15 收紧：旧条件允许参考多 1 种数字，漏根（x=2 对 x=2或x=3）、
    // 漏一支（2 对 2或3）全被放行。现要求去重后两侧数字集合完全相同——
    // 参考多出的种类一律不放行，宁可转人工/判错交老师看，不假判对。
    const key = (v) => Math.round(v * 1e6) / 1e6
    const sSet = new Set(sNums.map(key))
    const rSet = new Set(rNums.map(key))
    if (sSet.size > 0 && sSet.size === rSet.size &&
        [...sSet].every(v => rSet.has(v))) {
      return true
    }
    return false
  }

  // 检测逗号/分号分隔的多答案
  const splitAnswers = (s) => {
    const str = String(s || '').trim()
    if (str.includes(',') || str.includes('，') || str.includes(';') || str.includes('；')) {
      return str.split(/[,，;；]/).map(a => a.trim()).filter(a => a)
    }
    return [str]
  }

  // 段级符号定向闸（2026-10-15）：多空逐段比对时 "3/5" vs "-3/5" 会被放水 ——
  // extractAndCompare 的 extractNumericValues **不认符号**（有意设计，见上方 9-22 注释），
  // 两段提出的数值集合同为 [0.6] → 该段判对。真实案例 10491c62：
  //   「-1 2/3的相反数是__，倒数是__」学生 "1 2/3；3/5"（第二空漏负号）、参考 "1 2/3，-3/5"
  //   → 逐段数值比对全等 → 整题判对 → 该进错题本的题没进。
  // 9-22 的**整串**符号闸在多空场景失灵：两侧分隔符不同（；vs ，），noSign(整串) 不相等
  // → 不触发。修法：同一判据（归一不等 + 去符号后相等 + 负号数不同 + 含非零数字）下沉到段级。
  // ⚠️ 归一后必须先统一分隔符（; → ,）：normalizeAnswer 不互转分号/逗号，不统一则
  // "2/3;3/5" 与 "2/3,-3/5" 的 noSign 永不相等，段级闸同样形同虚设（实测踩到）。
  const signOnlyMismatch = (sAns, rAns) => {
    const sAll = normalizeAnswer(sAns).replace(/;/g, ',')
    const rAll = normalizeAnswer(rAns).replace(/;/g, ',')
    if (!sAll || !rAll || sAll === rAll) return false
    const noSign = (t) => String(t || '').replace(/[+\-−–—]/g, '')
    const minusCount = (t) => (String(t || '').match(/[-−–—]/g) || []).length
    const sBare = noSign(sAll)
    return Boolean(sBare) && sBare === noSign(rAll) &&
      /[1-9]/.test(sBare) &&
      minusCount(sAll) !== minusCount(rAll)
  }

  // 宽松切分：把"和/与/及"也当分隔符。
  // AI 生成的多空答案常写成 "5√3 和 (5√6)/2"，学生写成 "5√3, (5/2)√6"——
  // 标点切分只能把参考答案切成 1 段，逐项比对根本进不去，整题判错。
  // 只在标准切分全部失败后当额外一轮，且要求两边段数相等、每段都等价，避免"和为12"这类被切坏。
  const splitAnswersLoose = (s) => String(s || '').trim()
    .split(/[,，;；]|和|与|及/).map(a => a.trim()).filter(a => a)

  // 按空格分割（用于比较符号等非数值多答案场景）
  const splitBySpace = (s) => {
    const str = String(s || '').trim()
    return str.split(/\s+/).map(a => a.trim()).filter(a => a)
  }

  // 解答题"列点作答"型：学生答案写成 "当x=0时, y=3; 当x=-1时, y=0" 这种
  // 键值叙述形态，参考却是裸数字列表 "3, 0"。
  // 按 ; 拆组，每组找所有 key=value（key 是字母/汉字），取最后一个 value 作为
  // 该组的结果（通常 y=xxx 是结果），组成 value 序列。
  // 必须 ≥2 组才触发，避免误伤学生只是顺手写了 "x=2" 的单点题。
  const extractKvGroupLastValues = (s) => {
    const groups = String(s || '').split(/[;；]/)
    const values = []
    for (const g of groups) {
      const trimmed = g.trim()
      if (!trimmed) continue
      const matches = [...trimmed.matchAll(/([a-zA-Z一-龥])\s*=\s*([^=;,，;；]+)/g)]
      if (matches.length === 0) continue
      values.push(matches[matches.length - 1][2].trim())
    }
    return values
  }

  // 键值叙述桥接：必须在 splitAnswers 多空分支之前插入——
  // "当x=0时, y=3; 当x=-1时, y=0" 走 splitAnswers 按 ,; 会切成 4 段
  // ("当x=0时", "y=3", "当x=-1时", "y=0")，参考 "3, 0" 是 2 段，
  // 段数不等直接跳过逐项比对 + 数字集合兜底多出 -1、x=… 等数字 → 全错。
  const studentKvValues = extractKvGroupLastValues(studentAnswer)
  const refKvValues = extractKvGroupLastValues(referenceAnswer)

  // 两边都是键值叙述 → 按顺序比对 value
  if (studentKvValues.length >= 2 && refKvValues.length >= 2 &&
      studentKvValues.length === refKvValues.length) {
    let allMatch = true
    for (let i = 0; i < studentKvValues.length; i++) {
      const sV = studentKvValues[i]
      const rV = refKvValues[i]
      const ns = normalizeAnswer(sV)
      const nr = normalizeAnswer(rV)
      if (ns !== nr && !isNumericEquivalent(ns, nr) && !isMathEquivalent(sV, rV)) {
        allMatch = false
        break
      }
    }
    if (allMatch) return { isCorrect: true, unrecognized: false }
  }

  // 学生是键值叙述、参考是裸数字列表（最常见："3, 0"）
  if (studentKvValues.length >= 2 && refKvValues.length === 0) {
    const refSegments = splitAnswers(referenceAnswer)
    if (refSegments.length === studentKvValues.length) {
      let allMatch = true
      for (let i = 0; i < studentKvValues.length; i++) {
        const sV = studentKvValues[i]
        const rV = refSegments[i].trim()
        const ns = normalizeAnswer(sV)
        const nr = normalizeAnswer(rV)
        if (ns !== nr && !isNumericEquivalent(ns, nr) && !isMathEquivalent(sV, rV)) {
          allMatch = false
          break
        }
      }
      if (allMatch) return { isCorrect: true, unrecognized: false }
    }
  }

  const studentParts = splitAnswers(studentAnswer)
  const refParts = splitAnswers(referenceAnswer)

  // ── 多小问分段比对通道（2026-10-15）──────────────────────────────────────
  // 学生按 (1)/(2)/… 编号或换行分步作答、参考一行顿号串（「依次为 17，2/3，5/2」）：
  // splitAnswers 切不开学生的编号+换行结构，逐段比对进不去，整题判错
  // （全库漂移 15 条：c82389d5/52e82d51/827803b7/93d06efb/41393c41/1c05a0ad/df9d5080 等）。
  // 提取规则：按换行或 (N) 组号切组（(x+1) 这类含变量的括号不误切，组号只认纯数字），
  // 每组剥组号前缀、narrow 到最后一个 = 右侧；参考段剥「依次为/分别是」类引导词。
  // 窄化约束：两侧值序列都 ≥2、段数相等、逐段 normalizeAndCompare/extractAndCompare
  // 全部成立才判对——过程数字污染会撑大序列导致段数不齐，天然进不了本通道。
  const extractMultiPartValues = (s) => {
    const text = String(s || '')
    if (!/\n/.test(text) && !/[（(]\d+[)）]/.test(text)) return []
    const rawParts = text.split(/\n+|(?=[（(]\d+[)）])/).map(x => x.trim()).filter(Boolean)
    if (rawParts.length < 2) return []
    const vals = []
    for (let p of rawParts) {
      const cleaned = p
        .replace(/^[（(]\d+[)）][.、：:]?\s*/, '')
        .replace(/^[①-⑳][.、：:]?\s*/, '')
      const narrowed = narrowToFinalAnswer(cleaned) || cleaned
      const norm = normalizeAnswer(narrowed)
      if (norm) vals.push(norm)
    }
    return vals
  }
  {
    const studentMp = extractMultiPartValues(studentAnswer)
    if (studentMp.length >= 2) {
      const refShellStripped = referenceAnswer.replace(/^(?:依次为|分别是|分别为|顺序为)\s*/, '')
      const refMp = extractMultiPartValues(refShellStripped)
      const refSegs = splitAnswers(refShellStripped).map(a => a.trim()).filter(Boolean)
      // 参考侧优先用编号提取；参考无编号时按顿号/逗号切段
      const target = refMp.length === studentMp.length ? refMp
        : (refSegs.length === studentMp.length ? refSegs : null)
      if (target) {
        const prefixShell = (t) => String(t || '').replace(/^(?:依次为|分别是|分别为|顺序为)\s*/, '')
        const allMatch = studentMp.every((sv, i) => {
          const rv = prefixShell(target[i])
          if (signOnlyMismatch(sv, rv)) return false
          return normalizeAndCompare(sv, rv) || extractAndCompare(sv, rv)
        })
        if (allMatch) return { isCorrect: true, unrecognized: false }
      }
    }
  }

  // ── 方程「解集合」无序配对（2026-10-22，必须先于按序通道）──────────────
  // 用户截图 #13：学生 `x₁=2-√2, x₂=2+√2`、参考 `x₁=2+√2, x₂=2-√2` —— 同一解集，
  // 书写顺序相反。按序配对时第一段 `2-√2` 去对 `2+√2`，正好命中下面「多空符号早退闸」
  // （去符号后结构相同、负号个数不同 ⇒ 认定学生符号写反）**直接判错**，
  // 根本走不到后面的解集通道。方程两根无顺序语义，故解集必须先判。
  // 只取 true 出口：配对不成立时不在此下结论（后面的按序通道仍是权威）。
  if (studentParts.length > 1 && refParts.length > 1 &&
      matchSolutionSets(studentAnswer, referenceAnswer, questionType) === true) {
    return { isCorrect: true, unrecognized: false }
  }

  // ── 多空符号早退闸（2026-10-15，10491c62 终极收口）──────────────────────
  // 为什么必须在逐段循环**之前**独立成闸：下方的数值兜底层全是「剥了再比」——
  //   · extractAndCompare / extractNumericValues 不认符号；
  //   · parseValueWithUnit 把分隔符剥掉后数字**直接拼接**（"2/3;3/5" 与 "2/3,-3/5"
  //     都变成 "23/35"，eval 同值）；
  //   · isMathEquivalent 整串兜底同样翻盘（"5/3;-3/5" vs "5/3,3/5" 实测判等）。
  // 逐段循环里的 signOnlyMismatch 只能拦「本循环自己的 true」，拦不住后面
  // 别的兜底通道重新判对。故这里一旦认定「某对应段只差符号」或「统一分隔符后
  // 整串只差符号」，直接判错收口，不再给任何兜底翻盘机会。
  // 触发条件刻意收窄：仅双方都多段且段数相等（多空题形态），单值场景走原有
  // 整串符号闸（1363 行附近），行为零变化。
  if (studentParts.length > 1 && studentParts.length === refParts.length) {
    const unified = (t) => normalizeAnswer(t).replace(/;/g, ',')
    const sU = unified(studentAnswer)
    const rU = unified(referenceAnswer)
    const noSign = (t) => String(t || '').replace(/[+\-−–—]/g, '')
    const minusCount = (t) => (String(t || '').match(/[-−–—]/g) || []).length
    const sBare = noSign(sU)
    const wholeSignOnly = Boolean(sBare) && sBare === noSign(rU) &&
      /[1-9]/.test(sBare) && minusCount(sU) !== minusCount(rU)
    if (wholeSignOnly || studentParts.some((sp, i) => signOnlyMismatch(sp, refParts[i]))) {
      return { isCorrect: false, unrecognized: false }
    }
  }

  // 多答案场景：逗号/分号分隔，逐个比较
  if (refParts.length > 1 && studentParts.length > 1) {
    if (studentParts.length === refParts.length) {
      const allCorrect = studentParts.every((sp, i) => {
        const rp = refParts[i]
        if (signOnlyMismatch(sp, rp)) return false
        return normalizeAndCompare(sp, rp) || extractAndCompare(sp, rp)
      })
      if (allCorrect) return { isCorrect: true, unrecognized: false }
    }
  }

  // 多答案场景：学生是「多行推导 + 末行结论」时，上面的 studentParts 取的是
  // **未收窄原串**，段数被推导过程撑大（"设一个为x，另一个为x-60．…一个为100cm，
  // 一个为40cm" → 4 段），与参考的 2 段对不上 ⇒ 逐项比对直接跳过（2026-10-10
  // 用户截图题 #3/#4）。这里补一轮收窄后重试：
  //   · 只在 narrowToFinalAnswer 确实削掉了内容（收窄前后段数不同）时才试，
  //     不改变任何既有形态的行为；
  //   · 仍要求「段数相等 + 逐段 normalizeAndCompare/extractAndCompare 都成立」，
  //     禁止数字集合包含这类宽松兜底放水；
  //   · 不命中不回传 false，权威结果仍是原路径。
  if (refParts.length > 1) {
    const narrowedForCompare = narrowToFinalAnswer(studentAnswer)
    if (narrowedForCompare && narrowedForCompare !== String(studentAnswer).trim()) {
      const narrowedParts = splitAnswers(narrowedForCompare)
      if (narrowedParts.length > 1 && narrowedParts.length === refParts.length &&
          narrowedParts.length !== studentParts.length) {
        const allCorrect = narrowedParts.every((sp, i) => {
          const rp = refParts[i]
          if (signOnlyMismatch(sp, rp)) return false
          return normalizeAndCompare(sp, rp) || extractAndCompare(sp, rp)
        })
        if (allCorrect) return { isCorrect: true, unrecognized: false }
      }
    }
  }

  // 多答案场景：学生或标准只有一方有逗号，仍然尝试数值整体比较。
  // ⚠️ 2026-10-15 收窄为「恰好一方多段」：原条件 `||` 让**双方都多段**的题也进这里，
  // 用无符号的数值集合整串比对翻盘 —— 段级 signOnlyMismatch 判 false 的
  // "5/3;-3/5" vs "5/3,3/5"（数值集合同为 [0.6,1.667]）在这里被判回 true
  // （10491c62 同源放水通道）。注释本意本就是「只有一方有逗号」，按本意改异或。
  if ((refParts.length > 1) !== (studentParts.length > 1)) {
    if (extractAndCompare(studentAnswer, referenceAnswer)) {
      return { isCorrect: true, unrecognized: false }
    }
  }

  // 多答案场景：空格分隔的比较符号/简单答案（如 "> , <" vs "> <"）
  const studentSpaceParts = splitBySpace(studentAnswer)
  const refSpaceParts = splitBySpace(referenceAnswer)
  if (refSpaceParts.length > 1 && studentSpaceParts.length > 1 &&
      studentSpaceParts.length === refSpaceParts.length) {
    const allCorrect = studentSpaceParts.every((sp, i) => {
      const rp = refSpaceParts[i]
      if (signOnlyMismatch(sp, rp)) return false
      return normalizeAndCompare(sp, rp) || extractAndCompare(sp, rp)
    })
    if (allCorrect) return { isCorrect: true, unrecognized: false }
  }

  // 多答案场景：逗号学生 vs 空格标准（如 "> , <" vs "> <"）
  if (studentParts.length > 1 && refSpaceParts.length > 1 &&
      studentParts.length === refSpaceParts.length) {
    const allCorrect = studentParts.every((sp, i) => {
      const rp = refSpaceParts[i]
      if (signOnlyMismatch(sp, rp)) return false
      return normalizeAndCompare(sp, rp) || extractAndCompare(sp, rp)
    })
    if (allCorrect) return { isCorrect: true, unrecognized: false }
  }

  // 多答案场景：学生用空格分隔、参考用 ; 或 , 分隔（如 "= <" vs "(1) =; (2) <"）。
  // splitBySpace 拆参考会把 "(1) =; (2) <" 拆成 5 段，与学生 2 段对不上；
  // splitAnswers 拆学生空格答案只出 1 段，与参考 2 段也对不上——两边互换才能命中。
  if (studentSpaceParts.length > 1 && refParts.length > 1 &&
      studentSpaceParts.length === refParts.length) {
    const allCorrect = studentSpaceParts.every((sp, i) => {
      const rp = refParts[i]
      if (signOnlyMismatch(sp, rp)) return false
      return normalizeAndCompare(sp, rp) || extractAndCompare(sp, rp)
    })
    if (allCorrect) return { isCorrect: true, unrecognized: false }
  }

  // 多答案场景：一侧用"和/与/及"连接（"5√3 和 (5√6)/2" vs "5√3, (5/2)√6"）。
  // 只用 normalizeAndCompare 逐项比，不接 extractAndCompare 的数字集合兜底——
  // 切分本身已经放宽了，再叠一层宽松兜底会把答错的题判对。
  // ⚠️ 仍需段级符号闸：normalizeAndCompare 内的 isNumericEquivalent 靠
  // parseValueWithUnit，剥前导运算符时连负号一起剥掉（9-22 已知），"3/5" vs "-3/5"
  // 会在此判对（2026-10-15 实测），必须先用 signOnlyMismatch 拦下。
  const studentLooseParts = splitAnswersLoose(studentAnswer)
  const refLooseParts = splitAnswersLoose(referenceAnswer)
  if (refLooseParts.length > 1 && studentLooseParts.length === refLooseParts.length) {
    if (studentLooseParts.every((sp, i) =>
      !signOnlyMismatch(sp, refLooseParts[i]) && normalizeAndCompare(sp, refLooseParts[i]))) {
      return { isCorrect: true, unrecognized: false }
    }
  }

  // 解答题"答:"句最终结果序列判定："答:最小公倍数是90 … 答:42和63最小公倍数是126"
  // vs 参考 "90,126"。学生明确写出的结论句是最高可信度的最终答案，
  // 过程数字（短除法中间值）和题干数字（OCR 混入）都不该拖垮它。
  // 只有"答:"句提取出的结果序列与参考段数一致且逐段等值才判对，防误判放行。
  const stmtResults = extractAnswerStatementResults(studentAnswer)
  if (stmtResults.length > 0) {
    const stmtRefSegments = splitAnswers(referenceAnswer)
    if (stmtRefSegments.length === stmtResults.length) {
      const allMatch = stmtRefSegments.every((rp, i) => {
        const ns = normalizeAnswer(stmtResults[i])
        const nr = normalizeAnswer(rp)
        return (ns !== '' && ns === nr) ||
          isNumericEquivalent(ns, nr) ||
          isMathEquivalent(stmtResults[i], rp)
      })
      if (allMatch) return { isCorrect: true, unrecognized: false }
    }
  }

  // ── 方程「解集合」通道（2026-10-13，用户截图题 #11）────────────────────
  // 学生写完整解题过程 + 最终解声明（x₁=2, x₂=1），参考只写 "x=1或x=2"：
  //   两侧最终解其实完全一致，但判等层三个通道全挂——
  //   ① narrowToFinalAnswer 把学生答案砍到最后一个 "=" 右侧只剩 "1"，丢掉 x₁=2；
  //   ② 数字集合兜底要求学生过程数字 {0,1,2,3,4} ⊆ 参考 {1,2}，必然失败；
  //   ③ extractAnswerStatementResults 只认"答:"句，学生没写"答:"。
  //   ⇒ judgeAnswer 返回 false ⇒ 主观题分支只放行 true ⇒ 整题转人工，老师白点一遍。
  //
  // 本通道把「最终解」从过程里抠出来做**无序集合**比对（"x=1或x=2" 无顺序语义），
  // 两侧集合非空、等大小、逐项配对成功才判 true；任一侧抓不到或数量不等都不出声。
  // 防放水靠集合大小相等 + 逐项 judgeAnswer 配对（错一个解/漏解/符号翻转都配不上）。
  //
  // ⚠️ 2026-10-21 收口（用户截图题 (6x-1)²=25）：原实现「配对失败」也不出声，把结论
  //   交给后面的单答案收窄 —— 而收窄是「取最后一个 = 右侧」，两侧都会收到同一个根上
  //   （学生 x₁=6, x₂=-2/3 → `-2/3`；参考 x=1 或 x=-2/3 → `-2/3`）⇒ **假判对**，
  //   学生第一个根算成 6 也照样绿灯、错题不进本。
  //   ⇒ 数量相等但配对失败时，只有在**参考答案本身是解集形态**（isSolutionSetReference）
  //     才判错。数量不等一律不出声：那可能是学生用 `x=1，x=-2/3` 这种不带下标的写法
  //     导致我们只抓到行尾一个解，判错会把正确学生打成假红叉（全库对比实测误伤 3 条）。
  {
    // 逻辑已抽到 matchSolutionSets（同一实现被上面提前的「解集先于按序」复用），
    // 此处保留原语义：配对成功判对；配对失败且参考本身是解集形态才判错。
    const hit = matchSolutionSets(studentAnswer, referenceAnswer, questionType, { decideFalse: true })
    if (hit !== null) return { isCorrect: hit, unrecognized: false }
  }

  // ── 「或」连接的多值参考答案 vs 学生分类讨论分支（2026-10-27，负责人截图 #14）──
  // 参考 "10或-10"、学生按 ± 分类讨论写完两支结论：
  //   ∵x=±3 y=±7
  //   ∴当x=3时y=-7
  //   ∴当x=-3时y=7
  //   x-y=3-(-7)=10 或
  //   =-3-7=-10
  // 既有通道全部够不着：splitAnswers/splitAnswersLoose 都不认「或」⇒ 参考永远 1 段，
  // 逐段/多空通道全部进不去；解集通道只认 x=/y= 形态；收窄只留最后一个 "=" 右侧
  // ⇒ 解答题分支只放行判对 ⇒ 学生明明两支都对，被挂「AI 未判定」转人工。
  //
  // 判据刻意窄（只放行判对，配不上不出声，仍走原路径）：
  //   · 参考含「或」，按或拆段后 ≥2 段、每段归一化后是纯数学片段且不含 '='
  //     （含等式的解集/函数族各有专属通道，不在此抢）；
  //   · 学生答案也含「或」，按或拆支，每支取最后一行最后一个 '=' 右侧的值
  //     （整支无 '=' 就用整支），任一支取不到值就整体放弃；
  //   · 两序列**支数相等**且能一一配对：归一化后逐字相等或 isMathEquivalent。
  //     两个判据都带符号（"-10" 配不上 "10"），只差负号的分支配不上 ⇒ 不判对。
  //   · 支数不相等（少写一支 / 多写一支）不判对 —— 分类讨论题缺一支即不完整。
  //   · 整句参考（2026-12-16）：AI 生成的参考常是「底角的余弦值等于 3/4 或 1/3」，
  //     第一段带叙述前缀进不了本通道，学生逆序写「1/3或3/4」被误判错（同序靠
  //     数字集合通道判对、纯数学「3/4或1/3」逆序本通道判对，唯独整句逆序假阴性）。
  //     允许参考段以「等于/为/是」收尾的叙述前缀抽尾值，护栏：前缀不得含数字
  //     （防「当x=1时值为 2」这类条件值被抽走条件）、等号/比较符号、否定
  //     （不等于/不是/不为）、比较词（大于/小于/超过/至少/至多）、「约」
  //     （约为/约等于是近似值，不得抽尾当精确值配对）。抽出的尾值仍须纯数学。
  {
    const refOrSegs = String(referenceAnswer ?? '').split('或').map(t => t.trim()).filter(Boolean)
    if (refOrSegs.length >= 2) {
      const canon = (v) => normalizeAnswer(v)
      const refSegValue = (seg) => {
        const v = canon(seg)
        if (v && isPureMathFragment(v) && !v.includes('=')) return v
        const m = seg.match(/^(.+(?:等于|为|是))\s*(.+)$/)
        if (!m) return v
        const prefix = m[1]
        if (/[0-9=<>≤≥≠]/.test(prefix)) return v
        if (/不等于|不是|不为|大于|小于|超过|至少|至多|约/.test(prefix)) return v
        return canon(m[2])
      }
      const refVals = refOrSegs.map(refSegValue)
      // 归一化后仍是纯数学片段才认：汉字叙述段（"综上" 等）不构成多值参考
      if (refVals.every(v => v && isPureMathFragment(v) && !v.includes('='))) {
        const stuOrBranches = String(studentAnswer ?? '').split('或').map(t => t.trim()).filter(Boolean)
        if (stuOrBranches.length === refOrSegs.length) {
          const branchValue = (branch) => {
            const lines = branch.split('\n').map(x => x.trim()).filter(Boolean)
            if (lines.length === 0) return ''
            const lastLine = lines[lines.length - 1]
            const i = lastLine.lastIndexOf('=')
            return i >= 0 ? lastLine.slice(i + 1) : lastLine
          }
          const stuVals = stuOrBranches.map(b => canon(branchValue(b)))
          if (stuVals.every(v => v && isPureMathFragment(v))) {
            const used = new Set()
            const allPaired = stuVals.every(sv => {
              for (let i = 0; i < refVals.length; i++) {
                if (used.has(i)) continue
                // 归一化逐字相等（带符号、带单位同形）或真实数学等价（1/2 ↔ 0.5）
                if (sv === refVals[i] || isMathEquivalent(sv, refVals[i])) {
                  used.add(i)
                  return true
                }
              }
              return false
            })
            if (allPaired && used.size === refVals.length) {
              return { isCorrect: true, unrecognized: false }
            }
          }
        }
      }
    }
  }

  // 单答案场景：标准比较流程
  // 双侧收窄：参考答案也走 narrowToFinalAnswer，去掉"a = ..., y = ..."这种过程噪声
  // 仅收窄到最后一个 "=" 右侧；收窄后为空时退回原串，避免误伤。
  // 2026-09-01 用户截图：题#11 学生"代入得 -1/4 = a, ∴函数表达式为 y = -1/4 x²"
  // 与参考"a = -1/4, y = -1/4 x²" 收窄到同段 "-1/4 x²" 才能字面相等判对。
  //
  // 键值叙述保护：学生答案是"列点作答"形态（"当x=0时, y=3; 当x=-1时, y=0"）
  // 时不要收窄，会把所有点压到最后 `=` 之后那个值，与参考答案按 "," 取末段
  // 偶然相等造成假判对（如 y=4 vs 3, 0 → 都收窄到 "0" → 字面相等判对）。
  // kv bridge 已经在 splitAnswers 之前尝试匹配过，未命中说明答错，直接判错更安全。
  const isKvNarrative = studentKvValues.length >= 2
  const narrowedStudent = isKvNarrative ? studentAnswer : narrowToFinalAnswer(studentAnswer)
  const narrowedRef = narrowToFinalAnswer(referenceAnswer) || referenceAnswer
  const normStudent = normalizeAnswer(narrowedStudent)
  const normRef = normalizeAnswer(narrowedRef)

  // String-level match（两边归一化后都为空不算命中：学生只写了标点/括号时
  // normalizeAnswer 会 strip 成空串，和同样被 strip 成空串的参考答案"相等"而误判为对）
  if (normStudent && normStudent === normRef) {
    return { isCorrect: true, unrecognized: false }
  }

  // 「只差标点/换行」的整串等价（2026-10-23，用户截图 #7 抛物线坐标题）：
  // 学生多行作答收窄后是 "B(1,4)\n是"，参考是 "B(1,4)，是" —— 同一结论，只差一个逗号和换行。
  // normalizeAnswer 刻意保留逗号（多答案语义），于是字面比较失败，整题落到数字集合兜底
  // （过程数字把集合撑大）⇒ 正确答案被判错并进错题本。
  //
  // 判据：去掉 ，,、；; 与空白后**逐字相同**，且两侧都含实质字符
  // （数字/拉丁字母/汉字）。后两条都是必须的：
  //   · 只去分隔符会让 "3,5"（多空答案）与 "35" 判成同一串；
  //   · 不要求实质字符会让纯标点答案（"，" / "。"）被判对——"纯标点不是答案"
  //     早就是既有口径（见 pure comparison-symbol 用例）。
  // 本题这类含字母/汉字（B(1,4)、是）的结论串不存在上述歧义。
  // 只返回 true，不接管判错。
  {
    const stripSeps = (t) => String(t ?? '').replace(/[，,、;；\s]+/g, '')
    const sS = stripSeps(narrowedStudent)
    const rS = stripSeps(referenceAnswer)
    if (sS && rS && sS === rS && /[0-9A-Za-z\u4e00-\u9fa5]/.test(sS)) {
      return { isCorrect: true, unrecognized: false }
    }
  }

  // ── 过程型答案的「只差负号」早退闸（2026-10-23，用户截图 #33）──────────────
  // 上面 1555 附近的整串符号闸比较的是**原始学生答案**：学生写了解题过程时整串永远
  // 不等于参考，闸门必然失效，随后 isNumericEquivalent 把字母与前导负号一起剥掉
  // （"a-2b" 与 "-a-2b" 都算成 2）⇒ 判对。
  // 截图题：化简 √a² + √(a+b)² - |b-a|，参考 -a-2b，学生把 |a+b| 展开成 +(a+b)：
  //   |a| + |a+b| - |b-a|
  //   -a + a - b - b + a =        ← 第二项应为 -a-b，写成 +a-b
  //   a - 2b
  // 收窄后 "a-2b" vs 参考 "-a-2b" 正是「去符号后结构相同、负号个数不同」，
  // 用它再跑一次同一判据（signOnlyMismatch 内含归一/统一分隔符）。
  // 方向只判错，不放对；两侧都是符号表达式时 isMathEquivalent 仍会先行给出等价结论。
  if (signOnlyMismatch(narrowedStudent, referenceAnswer)) {
    return { isCorrect: false, unrecognized: false }
  }

  // Pure numeric equivalence with unit tolerance
  if (isNumericEquivalent(normStudent, normRef)) {
    return { isCorrect: true, unrecognized: false }
  }

  // String mismatch — try mathematical equivalence
  if (isMathEquivalent(narrowedStudent, referenceAnswer)) {
    return { isCorrect: true, unrecognized: false }
  }

  // ── 多个函数表达式的「逐解配对」（2026-10-23，用户截图 #23）───────────────
  // 参考「y = 1/2x² - x - 3/2 或 y = -1/2x² + x + 3/2」，
  // 学生「… y=1/2(x-1)²-2 y=-1/2(x-1)²+2」（顶点式，两解连写一行）。
  // 单个表达式用 isMathEquivalent 已能判「顶点式 ↔ 一般式」等价（实测通过），
  // 但整串比较读不懂「或」与连写的第二个 y=，narrowToFinalAnswer 又只留最后一个解
  // ⇒ 两个解都对却判错。
  //
  // 这里把两侧的 y= 表达式逐个扫出，一一配对，**全部配对成功且数量相等**才判对：
  // 少写一个解（数量不等）不判对；某个解配不上也不判对。
  // 只返回 true，不接管判错。
  {
    const sExprs = scanYExpressions(studentAnswer)
    const rExprs = scanYExpressions(referenceAnswer)
    if (sExprs.length > 0 && sExprs.length === rExprs.length) {
      const matched = new Set()
      const allMatched = sExprs.every(se => {
        for (let i = 0; i < rExprs.length; i++) {
          if (matched.has(i)) continue
          if (isMathEquivalent(se, rExprs[i])) {
            matched.add(i)
            return true
          }
        }
        return false
      })
      if (allMatched && matched.size === rExprs.length) {
        return { isCorrect: true, unrecognized: false }
      }
    }
  }

  // 「比 ↔ 比值」等价（2026-10-23，用户截图 #7 位似面积比）：
  // 参考「1:4」、学生「1/4」—— 同一个结论的两种写法（a:b 的比值就是 a/b），
  // 但既有通道全挂：normalize 后字面不等；parseRatioValues 只认带冒号的一侧
  // （"1/4" split(':') 只有 1 段 → null，比例通道根本不进）；isNumericEquivalent /
  // isMathEquivalent 都读不懂 "1:4" ⇒ 正确答案被判错并进错题本。
  //
  // 判据刻意收窄：两侧各解析成两项 [a,b] / [a',b']，**逐项相等**才认。
  // 顺序不能反（「2:3」vs「3/2」不是同一件事），三项及以上的连比不匹配本规则
  // （仍走下方原有比例通道）。只返回 true，不接管判错。
  {
    const RATIO_PAIR_RE = /^([0-9]+(?:\.[0-9]+)?)\s*[:：∶]\s*([0-9]+(?:\.[0-9]+)?)$/
    const FRACTION_PAIR_RE = /^([0-9]+(?:\.[0-9]+)?)\s*\/\s*([0-9]+(?:\.[0-9]+)?)$/
    const toPair = (re, v) => {
      const m = String(v ?? '').trim().match(re)
      return m ? [Number(m[1]), Number(m[2])] : null
    }
    const pairEq = (p, q) => !!p && !!q &&
      Math.abs(p[0] - q[0]) < 1e-9 && Math.abs(p[1] - q[1]) < 1e-9
    const sAsFrac = toPair(FRACTION_PAIR_RE, studentAnswer)
    const rAsRatio = toPair(RATIO_PAIR_RE, referenceAnswer)
    const sAsRatio = toPair(RATIO_PAIR_RE, studentAnswer)
    const rAsFrac = toPair(FRACTION_PAIR_RE, referenceAnswer)
    if (pairEq(sAsFrac, rAsRatio) || pairEq(sAsRatio, rAsFrac)) {
      return { isCorrect: true, unrecognized: false }
    }
  }

  // 比例答案（"√6:2" vs "√3:√2"）：整串是一个比，比里各项的顺序有意义，
  // 两边都能逐段求出数值时以比例判定为最终结果——不能落到下面
  // extractAndCompare 的"排序后数字集合"兜底，那会把 2:3 和 3:2 判成对。
  if (parseRatioValues(studentAnswer) && parseRatioValues(referenceAnswer)) {
    return {
      isCorrect: isRatioEquivalent(studentAnswer, referenceAnswer),
      unrecognized: false
    }
  }

  // Fallback: compare numeric values from original input
  if (extractAndCompare(studentAnswer, referenceAnswer)) {
    return { isCorrect: true, unrecognized: false }
  }

  // Fallback: detect judge-like answers even when question_type is not 'judge'
  // (e.g. AI classified a judge question as "fill"). If student wrote √/×/✓/✗
  // and reference contains 正确/错误/对/错, try judge normalization.
  const rawStudent = String(studentAnswer || '').trim()
  const rawRef = String(referenceAnswer || '').trim()
  const isJudgeLikeStudent = /^[✓√✔✗✘×vVxX]$/.test(rawStudent) ||
    /^(正确|错误|对|错|true|false|yes|no|T|F)$/i.test(rawStudent)
  const isJudgeLikeRef = /(正确|错误|对|错|true|false|T|F)/i.test(rawRef)
  if (isJudgeLikeStudent && isJudgeLikeRef) {
    const jNorm = normalizeJudgeAnswer(rawStudent)
    const jRef = normalizeJudgeAnswer(rawRef)
    if (jNorm && jRef && jNorm === jRef) {
      return { isCorrect: true, unrecognized: false }
    }
  }

  return { isCorrect: false, unrecognized: false }
}

/**
 * 置信度确定性合成（2026-12-15 答案准确性底线）。
 * 模型自报 confidence 是模板值（实测整卷全 0.95），不能当可信信号。
 * 合成口径：空题终态 1；逐字相同可疑/双路分歧/位置对位 0（转人工）；
 * 其余取自报值但封顶 0.9，无自报值 0（转人工，不猜）。
 */
export function synthesizeConfidence({ selfReported, blank, exactMatchSuspect, conflict, matchedBy } = {}) {
  if (blank) return 1
  if (exactMatchSuspect || conflict || matchedBy === 'position') return 0
  const self = Number(selfReported)
  if (!Number.isFinite(self) || self <= 0) return 0
  return Math.min(self, 0.9)
}
