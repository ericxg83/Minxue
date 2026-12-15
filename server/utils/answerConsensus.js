/**
 * 多路求解共识（self-consistency voting）—— 让「AI 给的答案」在被写进库之前先自证一致。
 *
 * 背景（2026-09-21 实测事故）
 *   题目：已知 x−2 的平方根是 ±2，2x+y+7 的立方根是 3，则 x²+y² 的平方根是____（正解 ±10）
 *   库内 answer = `±2√5`。追根因发现：答案引擎主供应商 SenseNova 的 pro/glm-5.2/
 *   sensenova-6.8 三个模型全部 `429 rpm exhausted`，代码在 3 模型 × 8s 重试后**直接降级**
 *   到兜底弱模型 `Huihuiyun:deepseek-v4-flash`，而该弱模型在**同一道题**上连续 4 次给出
 *   `±5 / ±10 / ±10 / ±10` —— 1 次错 3 次对，单次采样就等于掷骰子。
 *
 * 本模块只做一件事：把 N 路独立求解的答案归一化后投票，把「同题不同答」的不稳定性
 * 变成一个**可检测的分歧信号**，而不是让某一次随机采样直接变成标准答案。
 *
 * 判等口径（从严到宽，任一命中即视为同一答案）：
 *   ① 归一化字符串相等（全角/空格/±/最简根式/脚手架统一后逐字比）
 *   ② 数值等价（把 √、分数、小数、k√n、连乘式解析成浮点，容差 1e-9 相对）
 * 多空答案按**顺序**比对（教材约定「按空的顺序用逗号分隔」），顺序不同视为分歧 ——
 * 宁可多标一次分歧，也不要把「依次填 1,2」和「依次填 2,1」当成同一个答案。
 *
 * 纯函数、零副作用、不依赖数据库。
 */

// ── 归一化 ────────────────────────────────────────────────────────────────

// OCR / 各模型对同一数学符号的不同写法，统一到一套 ASCII 形态
const SYMBOL_FOLD = [
  [/[（]/g, '('], [/[）]/g, ')'], [/[【]/g, '('], [/[】]/g, ')'],
  [/[［\[]/g, '('], [/[］\]]/g, ')'],
  [/[＋﹢]/g, '+'], [/[－–—﹣−]/g, '-'], [/[×✕·⋅]/g, '*'], [/[÷／]/g, '/'],
  [/[＝]/g, '='], [/[＾]/g, '^'], [/[＊]/g, '*'], [/[．]/g, '.'], [/[％]/g, '%'],
  // 全角/变体不等号。2026-09-21 存量重跑实测：库内写 `＜`、模型写 `<`，归一化后仍是两个键，
  // 白报一次分歧（#192 旧="＜" 新="<"）。
  [/[＜]/g, '<'], [/[＞]/g, '>'], [/[≦]/g, '<='], [/[≧]/g, '>='], [/[≤]/g, '<='], [/[≥]/g, '>='],
  [/\\times|\\cdot/gi, '*'], [/\\div/gi, '/'],
  [/\\sqrt\s*\{([^{}]*)\}/gi, '√($1)'], [/\\sqrt\s*/gi, '√'],
  [/\\frac\s*\{([^{}]*)\}\s*\{([^{}]*)\}/gi, '($1)/($2)'],
  // LaTeX 角度：`45^\circ` / `45^{\circ}` → `45°`（2026-09-21 存量重跑实测补）
  [/\^?\s*\{?\s*\\circ\s*\}?/gi, '°'],
  [/∓/g, '±'], [/士/g, '±'],   // 「士」是 ± 的高频 OCR 误识
  [/[或和]/g, ','], [/[，；;、]/g, ','], [/[~〜]/g, ''],
  [/\s+/g, ''],
]

// 上标数字 → ^(n)：10² → 10^(2)、10⁻⁴ → 10^(-4)
const SUP_DIGITS = '⁰¹²³⁴⁵⁶⁷⁸⁹'
function foldSuperscripts(s) {
  return s.replace(/[⁺⁻]?[⁰¹²³⁴⁵⁶⁷⁸⁹]+/g, (m) => {
    let exp = ''
    for (const c of m) exp += c === '⁻' ? '-' : c === '⁺' ? '+' : String(SUP_DIGITS.indexOf(c))
    return `^(${exp})`
  })
}

/** 去掉模型爱写的语气脚手架（「答案为」「是」「记作」…）与包裹引号、尾部标点 */
function stripScaffolding(s) {
  return String(s ?? '')
    .replace(/^[“"「『']\s*/, '').replace(/\s*[”"」』']$/, '')
    // LaTeX 行内/行间公式定界符：`$x=-\frac{1}{2}$` 与 `x=-1/2` 是同一个答案。
    // 2026-09-21 存量重跑实测：库内混着带 $ 与不带 $ 两种写法，不剥就白报分歧。
    .replace(/\$\$?/g, '')
    .replace(/^(?:最终答案|答案|正确答案|所以|因此|故|应为|应该是|应该|是|为|记作|写作)\s*[是为：:]?\s*/, '')
    .replace(/\s*(?:为准|即可|为止)\s*$/, '')
    // 2026-09-21 存量重跑实测补：库内答案常被写成「18√7，与答案一致」「B（已核对）」这种
    // 「答案 + 自证尾巴」的形式。不剥掉就会把同一个答案判成两个值，白报一次分歧。
    .replace(/\s*[，,（(]\s*(?:与答案一致|和答案一致|答案一致|与解析一致|与标准答案一致|已核对|核对无误|正确|无误)\s*[）)]?\s*$/, '')
    .trim()
}

/**
 * 答案归一化键：用于**字符串级**比对。
 * 不做数学化简（那是 rationalizeAnswer 的活），只做「同一写法的不同外观」折叠。
 */
export function normalizeAnswerKey(answer) {
  let s = stripScaffolding(answer)
  if (!s) return ''
  // 带分数（混数）必须先于「去空白」处理：`1 6/7` = 13/7。
  // 2026-09-21 存量重跑实测 #49：SYMBOL_FOLD 里的 `\s+ → ''` 会把 `1 6/7` 压成 `16/7`，
  // 于是与模型写的 `13/7` 判成两个答案 —— 而这个 `16/7` 本身就是个**错值**。
  // 取舍：中文数学卷里「数字 空格 数字/数字」几乎只出现在带分数，
  // 乘法会写成 `2×1/2` 或 `2·1/2`，所以按带分数解释是安全的。
  s = s.replace(/(\d+)\s+(\d+)\s*\/\s*(\d+)/g, (m, w, n, d) => `${Number(w) * Number(d) + Number(n)}/${d}`)
  // 下标数字（x₁ / x₂ / a₃）→ 普通数字。2026-10-21 实测：
  // 同一次多路求解给出 `x = -1 或 x = -7` 与 `x₁=-1，x₂=-7`，本来是同一个解集，
  // 但剥「变量=」前缀的正则只认 `[a-zA-Z0-9/·*^()]`，下标 ₁ 不在其中 ⇒ 前缀剥不掉
  // ⇒ 归一化键变成 `x1=-1,x2=-7` vs `-1,-7` ⇒ 白报一次分歧（本题 2/3 vs 1/3）。
  // 下标在数学答案里只表示「第几个根 / 第几空」，折叠成普通数字不改变语义。
  const SUB_DIGITS = '₀₁₂₃₄₅₆₇₈₉'
  s = s.replace(/[₀-₉]/g, ch => String(SUB_DIGITS.indexOf(ch)))
  s = foldSuperscripts(s)
  for (const [re, to] of SYMBOL_FOLD) s = s.replace(re, to)
  // LaTeX 折叠把 `\sqrt{2}` 写成 `√(2)`，而卷面/中文解析写 `√2` —— 同一个数两个键。
  // 2026-10-22 实测：多路一致的两组答案因此被判成 majority（2/3 vs 1/3）白报分歧。
  // 只折叠**单个数字**的括号：`√(2+3)` 这类带运算的必须保留括号语义。
  s = s.replace(/√\((\d+(?:\.\d+)?)\)/g, '√$1').replace(/∛\((\d+(?:\.\d+)?)\)/g, '∛$1')
  // 指数形态统一：上标折叠产出的是 `x^(2)`，而模型常写 `x^2` —— 同一答案两个键。
  // 2026-09-21 存量重跑实测：`y=x²+2x` 与 `y=x^2+2x`、`S=-m²-4m+4` 与 `S=-m^2-4m+4`
  // 都被判成分歧（#167 / #111）。这条必须放在 SYMBOL_FOLD 之后，否则会先被 `\circ` 规则吃掉。
  s = s.replace(/\^(\d+)/g, '^($1)')
  // 尾部标点（保留无限小数省略号：0.31818... 的 ... 有信息）
  s = s.replace(/[。、,;:]+$/, '')
  if (/[^.]\.$/.test(s)) s = s.replace(/\.$/, '')
  // 去掉每个分空上的「变量/表达式=」前缀：`b=6,c=10` 与 `6,10` 是同一个答案。
  // 2026-09-21 存量对账实测：同一个正确答案，答案引擎写 `b=6，c=10`、强模型写 `6,10`，
  // 不折叠就会被当成"分歧"白报一次。
  // 2026-09-21 存量重跑补：前缀不止单个字母，`EA/AB = 1/2` 与 `1/2` 也属同一类
  // （题目问的就是这个比值，见 #159）。LHS 限定为「字母开头的字母数字/斜杠/乘号/括号」
  // 组成的式子，不吃掉 `AD²=AF·AB` 这类真正的等式关系答案。
  // 2026-10-22 补：同一道题多路分别写 `x₁=2+√2, x₂=2-√2` 与
  // `x_1=2+\sqrt{2}, x_2=2-\sqrt{2}`，值完全一致却报成「多数一致 2/3」——
  // 因为 LHS 字符类不含下划线，`x_1=` 这个前缀剥不掉，键里留着 `x_1=`。
  // 下标只是「第几个根」，与 `x1=` 同义，LHS 必须允许下划线。
  s = s.split(',').map(part => part.replace(/^[a-zA-Z][a-zA-Z0-9_/·*^()]*\s*=\s*/, '')).join(',')
  // 纯「三角形列表」的顶点顺序归一：`△BEO` 与 `△OBE` 是同一个三角形（#156）。
  // ⚠️ 只在**每一项都是单个三角形**时才生效 —— 相似符号 `△ABC∽△DEF` 的顶点顺序有语义
  //    （表示 A↔D、B↔E、C↔F 的对应关系），排序会把真的错答折成等价，绝不能碰。
  const triParts = s.split(',')
  if (triParts.length && triParts.every(p => /^△[A-Z]{3}$/.test(p))) {
    s = triParts.map(p => `△${[...p.slice(1)].sort().join('')}`).sort().join(',')
  }
  // ± 位置统一：把 `-10,10` / `10,-10` 这类等价写法折叠成 `±10` 的规范形态
  const pm = s.match(/^([+-]?[\d.]+),(-?[\d.]+)$/)
  if (pm && Math.abs(parseFloat(pm[1])) === Math.abs(parseFloat(pm[2]))) s = `±${Math.abs(parseFloat(pm[1]))}`
  return s
}

// ── 数值求值（支持 √ ∛ 分数 小数 幂 隐式乘法）──────────────────────────────

function tokenizeMath(s) {
  const tokens = []
  let i = 0
  while (i < s.length) {
    const c = s[i]
    if (/\d/.test(c) || (c === '.' && /\d/.test(s[i + 1] || ''))) {
      const m = /^\d*\.?\d+/.exec(s.slice(i))
      tokens.push({ t: 'num', v: parseFloat(m[0]) })
      i += m[0].length
      continue
    }
    if (c === '√') { tokens.push({ t: 'sqrt', n: 2 }); i += 1; continue }
    if (c === '∛') { tokens.push({ t: 'sqrt', n: 3 }); i += 1; continue }
    if ('+-*/^()'.includes(c)) { tokens.push({ t: c }); i += 1; continue }
    throw new Error(`unsupported token: ${c}`)
  }
  // 隐式乘法：2√5、3(1/2)、(1/2)(2/3)
  const out = []
  for (const cur of tokens) {
    const prev = out[out.length - 1]
    const prevEnds = prev && (prev.t === 'num' || prev.t === ')')
    const curStarts = cur.t === 'num' || cur.t === '(' || cur.t === 'sqrt'
    if (prevEnds && curStarts) out.push({ t: '*' })
    out.push(cur)
  }
  return out
}

function evaluateTokens(tokens) {
  let i = 0
  const peek = () => tokens[i]?.t
  const parseAtom = () => {
    const tk = tokens[i]
    if (!tk) throw new Error('unexpected end')
    if (tk.t === 'num') { i += 1; return tk.v }
    if (tk.t === '(') {
      i += 1
      const v = parseSum()
      if (peek() !== ')') throw new Error('missing )')
      i += 1
      return v
    }
    if (tk.t === 'sqrt') { i += 1; return Math.pow(parseAtom(), 1 / tk.n) }
    throw new Error(`unexpected ${tk.t}`)
  }
  const parsePower = () => {
    const base = parseAtom()
    if (peek() === '^') { i += 1; return Math.pow(base, parseUnary()) }
    return base
  }
  const parseUnary = () => {
    if (peek() === '+') { i += 1; return parseUnary() }
    if (peek() === '-') { i += 1; return -parseUnary() }
    return parsePower()
  }
  const parseProduct = () => {
    let v = parseUnary()
    while (peek() === '*' || peek() === '/') {
      const op = peek(); i += 1
      const r = parseUnary()
      v = op === '*' ? v * r : v / r
    }
    return v
  }
  const parseSum = () => {
    let v = parseProduct()
    while (peek() === '+' || peek() === '-') {
      const op = peek(); i += 1
      const r = parseProduct()
      v = op === '+' ? v + r : v - r
    }
    return v
  }
  const value = parseSum()
  if (i !== tokens.length) throw new Error('trailing tokens')
  return value
}

/** 单个数值表达式求值；解析不了返回 null（不抛） */
function evalNumber(expr) {
  const s = foldSuperscripts(String(expr).trim())
  if (!s || !/^[\d.+\-*/^()√∛]+$/.test(s)) return null
  try {
    const v = evaluateTokens(tokenizeMath(s))
    return Number.isFinite(v) ? v : null
  } catch {
    return null
  }
}

/**
 * 把答案解析成数值序列（多空答案 → 多个元素）。解析不了返回 null。
 * `±2√5` → [4.4721…, -4.4721…]（± 展开成两支，任一命中即等价）
 */
export function parseNumericValues(answer) {
  let s = normalizeAnswerKey(answer)
  if (!s) return null
  if (s.includes('±')) {
    const plus = s.replace(/±/g, '+')
    const minus = s.replace(/±/g, '-')
    const a = evalNumber(plus), b = evalNumber(minus)
    if (a === null || b === null) return null
    return [a, b]
  }
  const parts = s.split(',')
  const out = []
  for (const p of parts) {
    const v = evalNumber(p)
    if (v === null) return null
    out.push(v)
  }
  return out.length ? out : null
}

function nearlyEqual(a, b) {
  if (a === b) return true
  const scale = Math.max(1, Math.abs(a), Math.abs(b))
  return Math.abs(a - b) <= 1e-9 * scale
}

/**
 * 常见单位后缀。`1.75×10⁹ mL` 与 `1.75×10⁹` 是同一个答案（单位只是表述差异，#179）。
 * ⚠️ 必须成对判断：只有「剥掉单位后的主体相等」**且**「两侧单位相同，或有一侧压根没写单位」
 *    才算等价。`5cm` 与 `5m` 单位不同 → 保持为两个答案，绝不能因为都是"数字+单位"就折成一个。
 */
const UNIT_SUFFIX = /(?:平方厘米|立方厘米|平方米|立方米|厘米|毫米|分米|千米|毫升|千克|毫克|米|克|升|元|个|人|本|度|时|分|秒|天|mL|ml|cm|mm|km|kg|mg|m|g|L|s|h)$/

/**
 * 两个答案是否同一个答案。
 * ① 归一化字符串相等 → 是
 * ② 都能数值化 → 逐项比较：含 ± 的一侧按**无序集合**比（± 只是两支的写法），
 *    否则按**顺序**逐项比（多空答案「按空的顺序」是有语义的）
 * 其余 → 否。特别注意 `±10` 与 `10` **不等价** —— 「漏写 ±」正是平方根类题目的
 * 高频分歧点，必须算成不同答案才会被投票标出来。
 */
export function answersEquivalent(a, b) {
  const ka = normalizeAnswerKey(a)
  const kb = normalizeAnswerKey(b)
  if (!ka || !kb) return false
  if (ka === kb) return true
  // 仅差一个单位后缀 → 同一答案（见 UNIT_SUFFIX 注释里的成对条件）
  {
    const ua = ka.replace(UNIT_SUFFIX, '')
    const ub = kb.replace(UNIT_SUFFIX, '')
    if (ua && ub && ua === ub) {
      const sa = ka.slice(ua.length)
      const sb = kb.slice(ub.length)
      if (sa === sb || !sa || !sb) return true
    }
  }
  const na = parseNumericValues(a)
  const nb = parseNumericValues(b)
  if (!na || !nb || na.length !== nb.length) return false
  if (ka.includes('±') || kb.includes('±')) {
    const sa = [...na].sort((x, y) => x - y)
    const sb = [...nb].sort((x, y) => x - y)
    return sa.every((v, i) => nearlyEqual(v, sb[i]))
  }
  return na.every((v, i) => nearlyEqual(v, nb[i]))
}

/**
 * 投票。返回：
 *   verdict   unanimous（全一致）| majority（过半数）| split（无过半，含全不同）
 *   winner    多数派答案（原样保留，不归一化，便于直接入库）
 *   agreement 多数派占比
 *   groups    [{ answer, count, samples }] 按票数降序
 */
export function voteAnswers(answers) {
  const list = (answers || []).map(a => String(a ?? '').trim()).filter(Boolean)
  if (list.length === 0) return { verdict: 'empty', winner: null, agreement: 0, groups: [], total: 0 }

  const groups = []
  for (const a of list) {
    const hit = groups.find(g => answersEquivalent(g.answer, a))
    if (hit) { hit.count += 1; hit.samples.push(a) } else groups.push({ answer: a, count: 1, samples: [a] })
  }
  groups.sort((x, y) => y.count - x.count)
  const total = list.length
  const top = groups[0]
  const verdict = groups.length === 1 ? 'unanimous' : top.count > total / 2 ? 'majority' : 'split'
  // ⛔ 2026-12-15 答案准确性底线：split（无过半）没有胜者。
  // 旧实现仍返回并列第一组，调用方采纳任意一路自动判题结算，
  // 分歧答案判对还不进待处理、老师永远看不到。winner=null 后
  // 调用方保留原答案/留空转人工。
  return { verdict, winner: verdict === 'split' ? null : top.answer, agreement: top.count / total, groups, total }
}

/**
 * 把投票结果转成给老师看的一句话（写进 questions.ai_answer_risk_reason）。
 * 一致 / 单样本 返回 null —— 没有问题就不要制造噪音。
 *
 * ── 措辞人话化（2026-10-23 负责人要求「允许多种答案的，文案里要具体写明」）──────
 * 旧文案「参考答案存疑：多路求解多数一致（候选：…，求解通道 …）」是给排查人看的黑话：
 * 老师说「什么叫多路求解」「就这一道题难道有多个答案吗」—— 看不懂就等于没有提示。
 * 新文案做三件事：
 *   ① 把「多路求解」换成「不同模型给出的答案」，一眼能懂分歧从哪来；
 *   ② **具体列出每一种答案**（原样保留答案文本，不做归一化展示）；
 *   ③ 明写「若这几种都成立，学生写任一种都算对」—— 这正是老师最需要的判据：
 *      英语 begin to do / begin doing 这类双解、数学同一值的不同写法，都属于此列。
 * 注意文案只描述分歧事实，**不替老师断言哪种成立**（系统判不了语法），
 * 也不参与任何判定 —— 消费方只看 ai_answer_risk_reason 是否为空来标记「待核对」。
 */
export function describeConsensus(consensus, { engine = null } = {}) {
  if (!consensus || consensus.total < 2) return null
  if (consensus.verdict === 'unanimous') return null
  const groups = consensus.groups || []
  const list = groups
    .map(g => `${g.answer}（${g.count}/${consensus.total}）`)
    .join('、')
  const head = consensus.verdict === 'majority'
    ? `这道题不同模型给出了 ${groups.length} 种答案：${list}。若这几种写法都成立，学生写任一种都算对，请核对`
    : `这道题不同模型给出了 ${groups.length} 种答案、彼此不一致：${list}。请重点核对后再决定`
  const consistencyNote = Number.isFinite(consensus.selfConsistentCount) && Number.isFinite(consensus.sampleCount)
    ? `（其中与解析自洽 ${consensus.selfConsistentCount}/${consensus.sampleCount}）`
    : ''
  const engineNote = engine ? `。求解通道 ${engine}` : ''
  return `参考答案存疑：${head}${consistencyNote}${engineNote}`
}
