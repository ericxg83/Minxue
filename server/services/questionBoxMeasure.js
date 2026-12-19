/**
 * 题目定位框「实测量」服务（2026-09-20）。
 *
 * ── 为什么必须有这一步 ──
 * 主 OCR（buildOCRPrompt）里的 block_coordinates / text_bbox **不是量出来的**。
 * 实测（server/_probe_bbox_prompt_ab.mjs / _probe_bbox_realprompt.mjs /
 * _probe_bbox_realprompt2.mjs，同一张第 1 页原图）：
 *   · 真实长 OCR prompt            → 8 题 y=126,276,426,…（等差恒 150，height 全 150，x 全 78）
 *   · 把「必须实际测量」提到 prompt 最前 → 仍然 8 题 y=128,246,364,…（等差恒 118，照抄 schema 示例平铺整页）
 * 也就是说：重 prompt 下模型把坐标字段当样板填，**怎么写都量不准**。
 * 只有把它拆成一次「只为量框」的短调用才准（同图实测：8 题落点与真实题界一致）。
 *
 * 因此本模块独立成一次轻量视觉调用：输入页图 + 该页题目清单，
 * 输出每题的纵向区间（题号行上沿 → 下一题题号行上沿），即把整页内容区**按题切段**。
 * 让模型给「切段边界」而不是「外接矩形」，是因为它擅长判断「下一题从哪一行开始」，
 * 而外接矩形需要它同时估左右与上下四个量，实测更容易糊。
 *
 * ── 并排题（2026-09-20 补充）──
 * 「按题切段」隐含一个前提：题目自上而下**互不重叠**。但真卷里有左右并排的题
 * （实测第 3 页：17、18 两道解答题并排在同一行，左边一题右边一题）。
 * 要求"段与段首尾相接、互不重叠"时，模型只能把其中一道挤到下一行去 ——
 * 结果那道题的框画到了【下一道题】身上（实测 q18 的框落在 q19 的正文区）。
 * 所以 prompt 里显式允许并排题共用同一纵向带（区间相等/重叠）。
 *
 * [2026-12-19晚改] 全宽共用带被老师实测否掉：周末卷16第10/11题左右并排
 * 计算小题共用整段大框互相串入（top/bottom/anchor 完全相同）。现按答案行
 * 锚点 x（left/right/center）确定性横向分框：左题只框左半、右题只框右半，
 * 分界取两锚点之间；锚点 x 无区分时退模型 x_left/x_right，再退带中点。
 * 单列题不切（同带判定须上下沿接近且锚点 y 接近，上下叠题不误切）。
 *
 * 坐标系与全仓一致：归一化 0-1000（x 相对图宽，y 相对图高）。
 */

import sharp from 'sharp'
import { analyzePageLayout } from './pageLayout.js'

/** 送模型前降采样：量框只需要版面结构，不需要看清字，压到 1000px 省 token */
const MEASURE_WIDTH = Number(process.env.BBOX_MEASURE_WIDTH) || 1400 // 1000px下解答题题干行与手写过程分不清，段上沿常落到题干下方（2026-12-16）

export const MEASURE_PROMPT = `你是版面切段器。图中是一页作业/试卷的照片（含手写笔迹、批改痕迹、装订阴影）。
页面正文被分成若干道题，题目自上而下排列。

请给出每一道题的【纵向区间】，输出 0-1000 归一化整数 y 坐标（相对整张图片高度，原点在左上角）。

规则：
- 某题的 y_top = 该题【题号所在那一行】文字的上沿；
- 某题的 y_bottom = 【下一题题号所在那一行】的上沿；最后一题的 y_bottom = 正文内容结束处（不含页码页脚）。
- 页眉标题、"一、选择题"这类栏目名、页码页脚，都不属于任何一段。

【并排题：共用纵向带，但必须左右分段】
如果两道题是【左右并排】的（题号在同一行、一左一右，各自往下展开），
那么这两题的 y_top 与 y_bottom 必须【完全相同】—— 允许不同题的纵向区间相等或重叠，
但 x_left/x_right 必须分开：左题只给左半段（如 60..500）、右题只给右半段（如 500..960），
分界落在两题之间的空白竖沟上，绝不许两题都给全宽（60..960）互相串入。
绝对不要为了"让每段互不重叠"而把其中一道并排的题挤到下一行去：
那样会让它的框画到【下一道题】身上，比"框大一点"严重得多。
单列题（独占一行）的 x_left/x_right 给正文全宽（约 60..960），不要切半。

【最关键的一条：边界必须落在空白带上】
你给出的每一个 y 值，都是要用来在图上画一条横向分隔线的。
把这条线画上去时，它【不允许压到任何一个字】—— 必须正好落在两行文字之间的空白缝隙里。
如果某个 y 值画出来的线从某一行文字中间穿过，那它就是错的，必须往上或往下挪到最近的空白处。
输出前请逐段自查这一条。

【硬禁止】
- 不得按题数把整页平均分配（例如 8 道题就每段 125 高、间距恒定）；
- 不得所有题共用同一个高度；
- 不得套用整页框（0~1000）。
必须是在图上逐题看出来的真实位置。

只输出 JSON，不要任何解释：
{"segments":[{"no":1,"y_top":0,"y_bottom":0,"x_left":60,"x_right":960}]}`

/** 纵向区间允许的逆序容差（模型给的整数会有几格抖动；同一道题的相邻小问偶发标反） */
const ORDER_TOLERANCE = 40

/**
 * 把模型输出归一成 `{segments:[...]}`（纯函数，便于回归测试）。
 *
 * [2026-11-06 修复] 此前的解析是 `/\{[\s\S]*\}/` + `obj.segments`，只认对象包裹。
 * 实测一模卷 21 页里有 2 页（徐汇 p1、p4）模型返回**裸数组**：
 *   ```json [ {"no":1,"y_top":148,"y_bottom":302}, ... ] ```
 * 抠 `{...}` 得到 `{"no":1,...},{"no":2,...}`（丢掉外层方括号）⇒ JSON.parse 失败
 * ⇒ 判「返回不可解析」⇒ 整页 8 道题全都没有裁片图（老师看到题目没配图，且不报错）。
 * 段元素字段（no / y_top / y_bottom）本来就对，只是没被包进 segments。
 *
 * @param {any} content 模型原始输出（字符串 / 对象 / 数组）
 * @returns {{segments:Array}|object|null} 归一后的对象；认不出返回 null
 */
export function normalizeMeasureObj (content) {
  if (content && typeof content === 'object') {
    return Array.isArray(content) ? { segments: content } : content
  }
  if (typeof content !== 'string') return null
  const asSegments = (v) => (Array.isArray(v) ? { segments: v } : null)

  // ① 剥掉 ```json 围栏后按**整串**解析：裸数组与标准对象都能吃，最不容易误伤
  const fenced = content.match(/```(?:json)?\s*([\s\S]*?)```/i)
  const whole = (fenced ? fenced[1] : content).trim()
  try {
    const v = JSON.parse(whole)
    const segs = asSegments(v)
    if (segs) return segs
    if (v && Array.isArray(v.segments)) return v
  } catch { /* 落到下面按片段抠 */ }

  // ② 前后带解释文字的对象包裹
  const mo = content.match(/\{[\s\S]*\}/)
  if (mo) {
    try {
      const v = JSON.parse(mo[0])
      if (v && Array.isArray(v.segments)) return v
    } catch { /* 继续 */ }
  }
  // ③ 前后带解释文字的裸数组
  const ma = content.match(/\[[\s\S]*\]/)
  if (ma) {
    try {
      const segs = asSegments(JSON.parse(ma[0]))
      if (segs) return segs
    } catch { /* 继续 */ }
  }
  return null
}

/**
 * 退化输出闸门（纯函数，便于回归测试）。
 *
 * 允许「并排题共用同一纵向带」（这是放宽 prompt 的目的，区间可以相等/重叠），
 * 但不允许另外四种退化：
 *   ① 段数与题目数不符（模型少给/多给）；
 *   ② 题号 no 不连续（[2026-09-20 泛化] 实测 14 题页模型返回「缺 no:2、两个 no:13」，
 *      段数恰好凑对、内容却错乱 —— 此时 sorted[i] 与题目清单无法对齐，必须整页作废）；
 *   ③ 坐标非数值 / 模型给出的区间越出页面（如 y_bottom=1420，由组装层剔除）；
 *   ④ 纵向整体乱序（第 i+1 题排到第 i 题上面去了；容差 40 放过「相邻小题互换」，
 *      拦下「模型整体错乱」—— 错乱时差值通常数百）；
 *   ⑤ 所有题共用一个带（= 整页占位框，正是主 OCR 那种失效模式）。
 *
 * @param {Array<{no:any,y_top:any}>} segs 模型返回的 segments
 * @param {number} expected 该页题目数
 * @returns {{ok:true, sorted:Array}|{ok:false, error:string}}
 */
export function validateMeasureSegments (segs, expected) {
  if (!Array.isArray(segs) || segs.length === 0) return { ok: false, error: '返回不可解析' }
  if (segs.length !== expected) {
    return { ok: false, error: `段数不符：期望 ${expected} 实得 ${segs.length}` }
  }
  // ── ② 题号必须连续（1..N 或 0..N-1，允许整体偏移）──
  // 段数与题数相等但 no 重复/缺失 → 无法把段映射回题目 → 整页作废
  const nos = segs.map(s => Number(s.no))
  if (nos.some(n => !Number.isFinite(n))) return { ok: false, error: '题号非数值' }
  const sortedNos = [...nos].sort((a, b) => a - b)
  const base = sortedNos[0]
  const consecutive = sortedNos.every((n, i) => n === base + i)
  // 栏目重启卷（选择1-5/填空1-4/计算1-2）：模型常把 no 写成印刷题号（重复），
  // 旧闸门整页作废→连环重试打爆通道冷却。段数对且输出顺序自上而下单调时，
  // 按输出顺序配题本身就是对的（段序=卷面序），no 标签不可信也不需要。
  // 输出顺序不单调又标签重复 → 配对无据，仍整页作废。
  let sorted
  if (consecutive) {
    sorted = [...segs].sort((a, b) => Number(a.no) - Number(b.no))
  } else {
    const outTops = segs.map(x => Number(x.y_top))
    const monotonic = outTops.every((t, i) => Number.isFinite(t) && (i === 0 || t >= outTops[i - 1] - ORDER_TOLERANCE))
    if (!monotonic) return { ok: false, error: `题号不连续且段序不单调（缺/重）：实得 ${nos.join(',')}` }
    sorted = [...segs]
  }
  const tops = sorted.map(s => Number(s.y_top))
  if (tops.some(t => !Number.isFinite(t))) return { ok: false, error: '坐标非数值' }
  // 页脚横条/塌缩段闸门（2026-12-19 周末卷16第9/10/11题框成页脚横条）：
  // 段上沿落进页脚区（≥935）或段高不足一行（<18）= 模型把末尾题压到页脚，
  // 旧校验只查单调性，横条单调递增照样过。整页作废重试，宁可无框不画错框。
  for (let i = 0; i < sorted.length; i++) {
    const t = Number(sorted[i].y_top), b = Number(sorted[i].y_bottom)
    if (Number.isFinite(b) && (t >= 935 || b - t < 18)) {
      return { ok: false, error: `第 ${i + 1} 段塌缩/落页脚（${t}..${b}），作废重试` }
    }
  }
  for (let i = 1; i < tops.length; i++) {
    if (tops[i] < tops[i - 1] - ORDER_TOLERANCE) {
      return { ok: false, error: `纵向区间乱序：第 ${i + 1} 题 y_top=${tops[i]} 高于第 ${i} 题 y_top=${tops[i - 1]}` }
    }
  }
  if (expected >= 3 && new Set(tops.map(t => Math.round(t / 8))).size === 1) {
    return { ok: false, error: '所有题共用同一纵向带（疑似整页占位）' }
  }
  return { ok: true, sorted }
}


/**
 * 量框前题目排序（2026-12-19 周末卷16第8/9/10题串题修复）。
 * 题号在栏目间重启（如选择1-5、填空1-4、计算1-2）时，按题号数值排序会把
 * 卷面顺序打乱，模型按卷面切的段再按下标配题 → 框整体串题（第10题框到
 * 卷面上部选择区）。有重复题号时信任调用方/入库的卷面顺序，不排序；
 * 题号唯一时才按题号升序（防调用方传序是 question_ids 乱序，2026-12-16实测）。
 */
export function orderQuestionsForMeasure (list) {
  const arr = [...(list || [])]
  const nums = arr.map(q => parseFloat(String(q?.question_number ?? '').replace(/[^0-9.]/g, '')))
  const finite = nums.filter(n => Number.isFinite(n) && n > 0)
  if (new Set(finite).size !== finite.length) return arr
  return arr.sort((a, b) => {
    const na = parseFloat(String(a.question_number).replace(/[^0-9.]/g, '')) || 0
    const nb = parseFloat(String(b.question_number).replace(/[^0-9.]/g, '')) || 0
    if (na !== nb) return na - nb
    return String(a.sub_no || '').localeCompare(String(b.sub_no || ''), undefined, { numeric: true })
  })
}

/** 框序闸门：按卷面题序，框上沿必须自上而下（并排题容差40）。逆序=段题配错，整批作废不入缓存。 */
export function validateBoxOrder (boxes, list, tolerance = 40) {
  let prev = -Infinity
  for (const q of list || []) {
    const b = boxes?.[q.id]
    if (!b) continue
    if (b.y < prev - tolerance) return { ok: false, error: `框序逆序：题${q.question_number}框上沿${b.y}高于上一题${prev}，段题配对错位` }
    prev = Math.max(prev, b.y)
  }
  return { ok: true }
}

/**
 * 量框重试等待（2026-12-19 整链冷却实锤）：步骤级限流冷却 60s，旧重试只等 8s，
 * 重试时全链仍在冷却、每步都被跳过，重试必然白跑。错误文案带「剩 Ns」时，
 * 等到冷却结束再重试（+2s 余量，上限 75s 防无限等）；无冷却信息走旧退避。
 */
/**
 * 成品框闸门（平铺/中位之后再查一遍）：平铺边界补偿能把末尾题压成
 * height=12 的页脚横条，validateBoxOrder 只查上沿单调、横条照样过。
 * 任一框塌缩（高<20）或上沿落页脚区（≥935）→ 整批作废不入缓存，
 * 前端按失败重试；宁可暂时无框，也不展示错位框。
 */
export function validateFinalBoxes (boxes, list) {
  for (const q of list || []) {
    const b = boxes?.[q.id]
    if (!b) continue
    if (!(b.height >= 20) || b.y >= 935) {
      return { ok: false, error: `成品框塌缩/落页脚：题${q.question_number} y=${b.y} h=${b.height}` }
    }
  }
  return { ok: true }
}

/**
 * 答案行锚点归一（2026-12-19晚周末卷16映射错乱实锤后补）：
 * 锚点闸门没拦住的三种形态——①调用方没传（PC image模式旧代码不传）；
 * ②传了但 bbox 解析严格（越界/字段名不同/0-1坐标系）被前端丢光，entries<3不判；
 * ③锚点是主OCR平铺占位（y等差恒定），与错框同源自证。
 * 这里统一：容忍字段名/字符串/0-1坐标系；等差占位锚点整批丢弃（无据不拦，
 * 但也不许拿占位当证据放行——靠多测分歧闸与框序闸兜底）。
 */
export function extractAnchorY (bbox) {
  let b = bbox
  if (typeof b === 'string') { try { b = JSON.parse(b) } catch { return null } }
  if (!b || typeof b !== 'object') return null
  let y = Number(b.y ?? b.y_min ?? b.top ?? b.yMin)
  if (!Number.isFinite(y)) return null
  if (y > 0 && y <= 1.5) y = y * 1000 // 0-1 坐标系
  if (y < 0 || y > 1000) return null
  return Math.round(y)
}

export function normalizeAnchors (raw) {
  const out = {}
  for (const [id, v] of Object.entries(raw || {})) {
    const y = (v && typeof v === 'object') ? extractAnchorY(v) : extractAnchorY({ y: v })
    if (y != null) out[id] = y
  }
  const ys = Object.values(out).sort((a, b) => a - b)
  if (ys.length >= 4) {
    const diffs = ys.slice(1).map((y, i) => y - ys[i])
    // 平铺占位：间距几乎恒定（主OCR照抄schema等差平铺的特征）
    if (Math.max(...diffs) - Math.min(...diffs) <= 3 && diffs[0] > 20) return {}
  }
  return out
}


/** 答案行锚点横向范围：retryAlign/marks bbox 的 left/right/center（容忍字段名/0-1坐标系）。 */
export function extractAnchorBox (bbox) {
  let b = bbox
  if (typeof b === 'string') { try { b = JSON.parse(b) } catch { return null } }
  if (!b || typeof b !== 'object') return null
  const y = extractAnchorY(b)
  if (y == null) return null
  const scale = (v) => { const n = Number(v); if (!Number.isFinite(n)) return null; return Math.round(n > 0 && n <= 1.5 ? n * 1000 : n) }
  let left = scale(b.left ?? b.x_min ?? b.xMin ?? b.x)
  let right = scale(b.right ?? b.x_max ?? b.xMax)
  const width = scale(b.width ?? b.w)
  if (left != null && right == null && width != null) right = left + width
  if (left == null && right != null && width != null) left = right - width
  let center = scale(b.center ?? b.cx ?? b.centerX)
  if (center == null && left != null && right != null) center = Math.round((left + right) / 2)
  if (center == null) center = left ?? right
  if (left == null) left = center
  if (right == null) right = center
  const inRange = (v) => v == null || (v >= -50 && v <= 1050)
  if (!inRange(left) || !inRange(right) || !inRange(center)) return { y, left: null, right: null, center: null }
  return { y, left, right, center }
}

export function normalizeAnchorBoxes (raw) {
  const out = {}
  for (const [id, v] of Object.entries(raw || {})) {
    const box = (v && typeof v === 'object') ? extractAnchorBox(v) : extractAnchorBox({ y: v })
    if (box) out[id] = box
  }
  const ys = Object.values(out).map(b => b.y).sort((a, b) => a - b)
  if (ys.length >= 4) {
    const diffs = ys.slice(1).map((y, i) => y - ys[i])
    if (Math.max(...diffs) - Math.min(...diffs) <= 3 && diffs[0] > 20) return {} // 平铺占位整批丢弃
  }
  return out
}

const boxLeft = (b) => Number.isFinite(b?.left) ? b.left : b.x
const boxRight = (b) => Number.isFinite(b?.right) ? b.right : b.x + b.width
export function withLeftRight (boxes) {
  for (const b of Object.values(boxes || {})) {
    if (!b) continue
    b.left = Math.round(boxLeft(b)); b.right = Math.round(boxRight(b))
    b.x = b.left; b.width = Math.max(1, b.right - b.left)
  }
  return boxes
}

/**
 * 同行并排小题横向分框（2026-12-19晚周末卷16第10/11题实锤）：
 * 同一纵向带（上下沿接近、重叠过半）且锚点 y 接近 = 左右并排，
 * 按锚点 center 排序分界（锚点间有空沟取沟中点，x 无区分退模型
 * 已给的左右段，再退带中点），左题只框左半、右题只框右半。
 * 单列上下叠题上下沿/锚点 y 都拉开，不进同一簇，不误切。
 */
export function splitSideBySideBoxes (boxes, anchorBoxes) {
  const anchors = normalizeAnchorBoxes(anchorBoxes)
  const ids = Object.keys(boxes || {}).filter(id => boxes[id])
  const sorted = [...ids].sort((a, b) => boxes[a].y - boxes[b].y)
  const clusters = []
  for (const id of sorted) {
    const b = boxes[id]
    const cluster = clusters[clusters.length - 1]
    const head = cluster ? boxes[cluster[0]] : null
    const overlap = head ? Math.min(head.y + head.height, b.y + b.height) - Math.max(head.y, b.y) : 0
    if (head && Math.abs(b.y - head.y) <= 40 && overlap >= Math.min(head.height, b.height) * 0.6) cluster.push(id)
    else clusters.push([id])
  }
  for (const cluster of clusters) {
    if (cluster.length < 2) continue
    const anchorYs = cluster.map(id => anchors[id]?.y).filter(Number.isFinite)
    const centers = cluster.map(id => anchors[id]?.center).filter(Number.isFinite)
    const anchorYClose = anchorYs.length === cluster.length && Math.max(...anchorYs) - Math.min(...anchorYs) <= 60
    const centersApart = centers.length === cluster.length && Math.max(...centers) - Math.min(...centers) >= 120
    const modelSplit = cluster.every(id => boxRight(boxes[id]) - boxLeft(boxes[id]) < 700)
    if (!anchorYClose && !centersApart && !modelSplit) continue // 无据不切，防上下叠题误切
    const order = [...cluster].sort((a, b) => {
      const ca = anchors[a]?.center, cb = anchors[b]?.center
      if (Number.isFinite(ca) && Number.isFinite(cb) && Math.abs(ca - cb) >= 60) return ca - cb
      return cluster.indexOf(a) - cluster.indexOf(b)
    })
    const spanLeft = Math.min(...order.map(id => boxLeft(boxes[id])))
    const spanRight = Math.max(...order.map(id => boxRight(boxes[id])))
    const bounds = []
    for (let i = 0; i < order.length - 1; i++) {
      const L = anchors[order[i]], R = anchors[order[i + 1]]
      let bound
      if (L && R && Number.isFinite(L.center) && Number.isFinite(R.center) && R.center - L.center >= 120) {
        bound = (Number.isFinite(L.right) && Number.isFinite(R.left) && L.right < R.left)
          ? Math.round((L.right + R.left) / 2) : Math.round((L.center + R.center) / 2)
      } else if (boxRight(boxes[order[i]]) < boxLeft(boxes[order[i + 1]]) + 40 && boxRight(boxes[order[i]]) - spanLeft >= 120) {
        bound = Math.round((boxRight(boxes[order[i]]) + boxLeft(boxes[order[i + 1]])) / 2) // 模型已分段，取其分界
      } else {
        bound = Math.round(spanLeft + (spanRight - spanLeft) * (i + 1) / order.length)
      }
      bounds.push(Math.max(spanLeft + 100, Math.min(spanRight - 100, bound)))
    }
    order.forEach((id, i) => {
      const left = i === 0 ? spanLeft : bounds[i - 1]
      const right = i === order.length - 1 ? spanRight : bounds[i]
      boxes[id] = { ...boxes[id], x: left, width: right - left, left, right }
    })
  }
  return withLeftRight(boxes)
}

/** 并排闸门：锚点 x 明显分开的同行两题，框完全相同/全宽共用/横向大面积重叠 → 整批作废。 */
export function validateSideBySideBoxes (boxes, anchorBoxes) {
  const anchors = normalizeAnchorBoxes(anchorBoxes)
  const ids = Object.keys(boxes || {}).filter(id => boxes[id] && Number.isFinite(anchors[id]?.center))
  for (let i = 0; i < ids.length; i++) for (let j = i + 1; j < ids.length; j++) {
    const a = boxes[ids[i]], b = boxes[ids[j]]
    if (Math.abs(a.y - b.y) > 40) continue
    const overlapY = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y)
    if (overlapY < Math.min(a.height, b.height) * 0.6) continue
    if (Math.abs(anchors[ids[i]].center - anchors[ids[j]].center) < 180) continue
    const overlapX = Math.min(boxRight(a), boxRight(b)) - Math.max(boxLeft(a), boxLeft(b))
    const narrower = Math.min(boxRight(a) - boxLeft(a), boxRight(b) - boxLeft(b))
    if (overlapX > narrower * 0.5) {
      return { ok: false, error: `同行并排题框未左右分开（锚点x ${anchors[ids[i]].center}/${anchors[ids[j]].center}，框 ${boxLeft(a)}..${boxRight(a)} 与 ${boxLeft(b)}..${boxRight(b)}），整批作废` }
    }
    for (const id of [ids[i], ids[j]]) {
      const c = anchors[id].center, bx = boxes[id]
      if (c < boxLeft(bx) - 60 || c > boxRight(bx) + 60) {
        return { ok: false, error: `并排题框罩不住本题锚点x（${c} 不在 ${boxLeft(bx)}..${boxRight(bx)}），整批作废` }
      }
    }
  }
  return { ok: true }
}

/**
 * 按锚点重排题序：题目清单顺序（入库序/retryAlign序）本身可能与卷面序不一致，
 * 段按下标配题、框序闸又按同一清单序检查 = 同源自证，错位永远查不出来。
 * 锚点（答案行实测y）覆盖≥80%且非占位时，以锚点序为卷面序（并排题锚点
 * 接近，稳定排序保原相对序）。覆盖不足不重排（无据不动）。
 */
export function orderQuestionsByAnchors (list, anchors) {
  const arr = [...(list || [])]
  const boxes = normalizeAnchorBoxes(anchors)
  const covered = arr.filter(q => boxes[q.id])
  if (covered.length < 3 || covered.length < arr.length * 0.8) return arr
  return arr
    .map((q, i) => ({ q, i, y: boxes[q.id] ? boxes[q.id].y : 10000 + i, cx: boxes[q.id]?.center ?? 500 }))
    .sort((a, b) => (Math.abs(a.y - b.y) <= 40 ? (a.cx - b.cx) || (a.i - b.i) : a.y - b.y))
    .map(x => x.q)
}

/**
 * 锚点闸门（2026-12-19晚周末卷16实锤）：量框"成功"也可能是段题配错——
 * 第7题框落在选择区、第11题框罩住整个计算区，框序单调/高度/页脚闸门全过，
 * 还入了缓存。段框必须罩住本题答案行（容差40）；且按锚点序（真实卷面序）
 * 框上沿必须单调——大框罩住锚点也掩盖不了映射非单调（第11题框跑到
 * 第10题框上方）。单个锚点偏（OCR答案行本身偏）不误杀整批。
 */
export function validateAnchorBoxes (boxes, anchors) {
  const entries = Object.entries(normalizeAnchors(anchors)).filter(([id]) => boxes?.[id])
  if (entries.length < 3) return { ok: true, anchors: entries.length }
  const outside = entries.filter(([id, y]) => {
    const b = boxes[id]
    return y < b.y - 40 || y > b.y + b.height + 40
  })
  if (outside.length > 1 && outside.length > entries.length / 5) {
    return { ok: false, anchors: entries.length, error: `段题配对与答案行锚点不符：${outside.length}/${entries.length} 题框罩不住本题答案行，整批作废` }
  }
  const byAnchor = [...entries].sort((a, b) => a[1] - b[1])
  let drops = 0, maxDrop = 0, prevTop = -Infinity
  for (const [id] of byAnchor) {
    const top = boxes[id].y
    if (top < prevTop - 40) { drops++; maxDrop = Math.max(maxDrop, prevTop - top) }
    prevTop = Math.max(prevTop, top)
  }
  if (drops >= 2 || maxDrop > 120) {
    return { ok: false, anchors: entries.length, error: `框序与答案行锚点序不一致（映射非单调，最大逆序${Math.round(maxDrop)}），段题配错整批作废` }
  }
  return { ok: true, anchors: entries.length }
}

/**
 * 多测分歧闸：各测段题映射不一致时逐题取中位会拼出非单调的"科学怪人"框
 * （每测各自单调、拼起来错乱）。>1/3 题各测上沿极差>100且无两测接近
 * （≤40）→ 整批作废重试，不许中位硬拼。
 */
export function measureRunsDisagree (runsBoxes, list) {
  const runs = (runsBoxes || []).filter(b => b && Object.keys(b).length)
  if (runs.length < 2) return false
  let bad = 0, total = 0
  for (const q of list || []) {
    const tops = runs.map(r => r[q.id]?.y).filter(v => Number.isFinite(v))
    if (tops.length < 2) continue
    total++
    const spread = Math.max(...tops) - Math.min(...tops)
    const sorted = [...tops].sort((a, b) => a - b)
    const hasPair = sorted.some((t, i) => i > 0 && t - sorted[i - 1] <= 40)
    if (spread > 100 && !hasPair) bad++
  }
  return total >= 3 && bad > total / 3
}

/** 通道类失败（限流冷却/502/额度）：同请求内再测只会再打一轮全链、续冷却，立即停。 */
export function isChannelMeasureError (err) {
  return /冷却|限流|429|502|503|额度|quota|rate.?limit|unavailable/i.test(String(err || ''))
}

/** 错误文案里最大的冷却剩余秒数（多通道各报一个，重试须等最晚的那个）。 */
export function maxCooldownLeftSec (err) {
  const ms = [...String(err || '').matchAll(/剩\s*(\d+)\s*s/g)].map(m => Number(m[1]))
  return ms.length ? Math.max(...ms) : 0
}

export function measureRetryWaitMs (lastErr, attempt) {
  const base = 8000 * Math.max(0, attempt - 1)
  const left = maxCooldownLeftSec(lastErr)
  if (!left) return base
  return Math.min(75000, Math.max(base, (left + 2) * 1000))
}

/** 两测框位是否基本一致（每题上下沿差 ≤tol）：一致时第三测对中位无贡献，可省一次通道调用。 */
export function measureBoxesAgree (a, b, tol = 12) {
  const ids = Object.keys(a || {})
  if (!ids.length || ids.length !== Object.keys(b || {}).length) return false
  return ids.every(id => {
    const x = a[id], y = b[id]
    if (!y || Math.abs(x.y - y.y) > tol || Math.abs((x.y + x.height) - (y.y + y.height)) > tol) return false
    const horiz = [boxLeft(x), boxLeft(y), boxRight(x), boxRight(y)]
    return !horiz.every(Number.isFinite) || (Math.abs(horiz[0] - horiz[1]) <= tol * 3 && Math.abs(horiz[2] - horiz[3]) <= tol * 3)
  })
}

/** 缓存签名：题集/题号/页图任一变化，旧框作废重测，不再永久命中错框。 */
export function measureCacheSignature (list, imageUrl) {
  const raw = (list || []).map(q => `${q.id}:${q.question_number ?? ''}:${q.sub_no ?? ''}`).join('|') + '@' + String(imageUrl || '')
  let h = 5381
  for (let i = 0; i < raw.length; i++) h = ((h << 5) + h + raw.charCodeAt(i)) >>> 0
  return h.toString(36) + ':' + (list || []).length
}

/**
 * 调一次视觉模型，量出该页各题的纵向区段。
 * @param {Object} p
 * @param {Buffer} p.imageBuffer 页图
 * @param {Array<{id:string, question_number:number|string, sub_no?:string, content?:string}>} p.questions
 * @param {string} [p.onlyVendor] 只走指定视觉通道（失败即失败）
 * @param {boolean} [p.freeOnly] 只走免费视觉通道（写入侧补测用，不碰付费 key）—— 见
 *        config/ai.js 的 FREE_VL_CHANNELS；魔搭耗尽时最多回退到 SenseNova/ZenMux 免费档
 * @param {boolean} [p.noBackup] 禁止弱免费备份供应商（SenseNova/ZenMux 等），仅魔搭 + 强模型白名单
 * @param {boolean} [p.strongBackupOnly] 配合 noBackup：魔搭耗尽时只允许降级到 STRONG_VL_FALLBACK_VENDORS
 *        （HuihuiyunGemini 付费高质量），跳过免费弱模型。代价：免费通道失败时改走付费 gemini（按 token 计费）。
 *        用于「蓝色画框」追求定位精度、且接受失败路径付费的场景（2026-09-22）。
 * @param {Array}  [p.vendorChain] 显式供应商链（2026-09-22 魔搭失守后推荐用法，最高优先级）：
 *        形如 [{vendor:'SenseNova', model:'deepseek-flash'}, ...]，按序只试链内通道。
 *        生产调用方（index.js / worker.js 的复核页画框）已改传 WORKBOOK_OCR_VENDOR_CHAIN
 *        （deepseek-flash 主 1.7-2.1s + qwen3.8-flash 兜），替代原 noBackup+strongBackupOnly
 *        （魔搭欠费禁用后后者只会落 gemini-3.7-flash，绕开了矩阵评测的场景三赢家）。
 * @returns {Promise<{boxes: Object<string,{x,y,width,height}>, raw: Object|null, error?: string}>}
 */
export async function measurePageQuestionBoxes ({ imageBuffer, questions, anchorBoxes = null, onlyVendor = null, textLeft = 60, textRight = 960, freeOnly = false, noBackup = false, strongBackupOnly = false, vendorChain = null, maxAttempts = 4, extraInstruction = '' }) {
  const list = (questions || []).filter(q => q && q.id)
  if (!list.length) return { boxes: {}, raw: null, error: '无题目' }

  const jpeg = await sharp(imageBuffer).resize({ width: MEASURE_WIDTH, fit: 'inside' }).jpeg({ quality: 82 }).toBuffer()
  const imageDataURL = 'data:image/jpeg;base64,' + jpeg.toString('base64')

  // 栏目重启消歧（2026-12-19）：印刷题号会重复（选择1-5、填空1-4…），
  // 清单以「卷面第 i 题」为唯一身份，印刷题号只作定位参考，题干片段核对是哪道。
  const hint = list.map((q, i) => `卷面第${i + 1}题（印刷题号 ${q.question_number ?? '?'}${q.sub_no ? '(' + q.sub_no + ')' : ''}）：${String(q.content || '').replace(/\s+/g, ' ').slice(0, 42)}`).join('\n')
  const userText = `本题共 ${list.length} 道题，自上而下依次是：\n${hint}\n\n请按这个顺序输出 ${list.length} 个纵向区段，segments 的 no 填卷面序号 1..${list.length}（不是印刷题号——栏目重启时印刷题号会重复，填重复题号会被判作废）。每段先核对题干片段与该行印刷文字对得上再定边界；最后几题也必须框住各自题干+作答，绝不许把末尾题压到页脚「第X页 共Y页」那一行。⛔ 每段必须对准清单里对应的题号行：输出前逐段核对，段的 y_top 必须落在该题号所在行上沿，不得整体下移一题（2026-12-16 实测第9、11题框偏到下一题）。栏目名（如「二、填空题」）不是题目，不要给它分段；栏目名同一行或题号行上方的手写演算属于紧随其后的那道题，并入该题段，绝不单独成段——单独成段会让后面每题框整体上移一题（2026-12-17 实测谭轶轩Day03第1-3题框连环上移）。⛔ 每段必须包含该题印刷题干：题干下方的手写解题过程属于本题，下一段只能从下一题印刷题号行开始；只含手写过程、不含印刷题干的段是错的（2026-12-16 实测填空题手写过程被切成下一题的薄条段、第5题段漏题干只剩作答区）。解答题尤其注意：印刷题干在手写过程上方，段上沿必须在印刷题干第一行之上，不许从手写过程第一行起切。⛔ 左右并排小题（如解答题1的两个计算小题并排）y_top/y_bottom 相同，但 x_left/x_right 必须左右分开，左题只框左半、右题只框右半，绝不许两题全宽共用。⛔ 多行题干（如填空题题干占两行）段的 y_top 必须落在该题第一行上沿，不许从第二行起切——漏掉第一行会让后面每题整体下移一题（2026-12-16 实测第10题漏首行、第11/12题连环偏位）。${extraInstruction ? '\n' + extraInstruction : ''}`

  const callOnce = async () => {
    const { callVisionCompletion } = await import('../config/ai.js')
    let content
    try {
      const r = await callVisionCompletion({
        imageDataURL,
        systemPrompt: MEASURE_PROMPT,
        userText,
        temperature: 0.1,
        maxTokens: 2048,
        ...(onlyVendor ? { onlyVendor } : {}),
        ...(freeOnly ? { freeOnly: true } : {}),
        ...(noBackup ? { noBackup: true } : {}),
        ...(strongBackupOnly ? { strongBackupOnly: true } : {}),
        ...(vendorChain ? { vendorChain } : {}),
      })
      content = r.content
    } catch (e) {
      return { error: String(e?.message || e).slice(0, 600) } // 保留各通道失败明细，别截成只剩链尾
    }
    const obj = normalizeMeasureObj(content)
    return { obj, rawText: typeof content === 'string' ? content.slice(0, 400) : '' }
  }

  // [2026-09-20 泛化] 模型对 11+ 题的页面输出不稳定 —— 实测同一页两次调用，
  // 一次「返回不可解析」、一次完全正常。因此**失败重试一次**（两次封顶，防接口无限翻倍）。
  // 重试失败的原始文本保留在 rawText 里，便于线上归因。
  let lastErr = ''
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (attempt > 1) await new Promise(r => setTimeout(r, measureRetryWaitMs(lastErr, attempt))) // 冷却剩多久等多久（2026-12-19：8s 重试撞 60s 冷却全链跳过）
    const r = await callOnce()
    if (r.error) {
      lastErr = r.error
      // 通道类失败（全链冷却/502/额度）同请求内重试只会等冷却后再打一轮全链、
      // 把刚到期的通道再打进冷却（2026-12-19晚自打限流实锤）。立即返回，
      // 由端点 retryAfter + 前端定时重试，等通道真恢复再来。
      if (isChannelMeasureError(r.error)) break
      continue
    }
    const { obj, rawText } = r
    const segs = obj?.segments
    if (!Array.isArray(segs) || segs.length === 0) {
      lastErr = '返回不可解析' + (rawText ? `：${rawText.replace(/\s+/g, ' ').slice(0, 120)}` : '')
      continue
    }

    // ── 退化输出闸门（纯函数，回归测试 test/questionBoxMeasure.test.mjs 锁定）──
    const gate = validateMeasureSegments(segs, list.length)
    if (!gate.ok) { lastErr = gate.error; continue }
    const sorted = gate.sorted

  // ── 吸附用的行段：必须用【未合并】的原始行段，不能用 bands ──
    // [2026-09-20 修复] analyzePageLayout 的 bands 做过「相邻行带合并」：行距紧的版面
    // 会把好几行文字粘成一条大带（实测卷1第1页 68..129 含 3 行、卷2第2页 638..750 含 7 行，
    // 因为行间距 5~6px 小于合并阈值）。拿这种大带的边缘吸附 = 把边界拽到几十个坐标之外。
    // [2026-09-20 泛化修复] rawBands 同样会混进【大块墨迹带】（图形/整段手写/整页表格线/
    // 阴影被误判成墨）：实测 aa5edadd 第1页存在覆盖 120..732、300..1000 的带，
    // 把模型给出的**正确**边界全部拽坏 —— 6 个 y_top 被吸到 120、3 个被吸到 1000，
    // 而模型原始区间（146..208..259..317..370..426..582 单调相接）本身完全合理。
    // 模型原值留着，比被拽坏强。
    // [2026-09-20 泛化-修正] 上限取 2.5×lineHeight 太紧 —— 卷2第2页行距极密
    // （lineHeight=15），一条正常的「底部三行粘连带」(657..702, 高45) 被滤掉，
    // 模型边界 685 落在带内却无带可吸 → 压字。上限放宽到 max(6×lineHeight, 120)
    // 只排除「整页级背景大带」（aa5edadd 的 120..1000 高 880 仍会被滤），
    // 中等带（≤ 6 行文字）留作吸附锚点；幅度上限 maxSnap 单独兜底。
    let bands = []
    let maxSnap = 40
    try {
      const layout = await analyzePageLayout(imageBuffer, { workWidth: 400 })
      const rawB = layout.rawBands?.length ? layout.rawBands : (layout.bands || [])
      const lineH = Math.max(8, layout.lineHeight || 12)
      const maxBandH = Math.max(Math.round(lineH * 6), 120)
      bands = rawB.filter(b => (b.bottom - b.top) <= maxBandH)
      // 兜底上限：正常一行高约 1 个 lineHeight，留 3 行余量防病态输入
      maxSnap = Math.round(lineH * 3)
    } catch { /* 版面分析失败就不吸附，不影响主流程 */ }

    const snapToGap = (y) => {
      if (!bands.length) return y
      for (let i = 0; i < bands.length; i++) {
        const b = bands[i]
        if (y > b.top && y < b.bottom) {
          // 落在某一行文字内部 → 推到更近的那条边（空白缝）
          const cand = (y - b.top) <= (b.bottom - y) ? b.top : b.bottom
          return Math.abs(cand - y) <= maxSnap ? cand : y
        }
      }
      return y
    }

    // ── 组装 + 局部剔除 ──
    // [2026-09-20 泛化] 模型偶尔给个别题越出页面的坐标（如 y_bottom=1420，常见于
    // 页面底部的大题）或几乎零高的区间。**逐条剔除**这些段对应的题（前端对该题不画框），
    // 其余题照常出框 —— 比「整页作废、一个框都不出」强。
    // 但坏段超过半数 → 模型整体没看懂版面 → 整页作废。
    const boxes = {}
    let bad = 0
    let badDetail = []
    for (let i = 0; i < list.length; i++) {
      const seg = sorted[i]
      const rawTop = Number(seg.y_top)
      const rawBottom = Number(seg.y_bottom)
      if (!Number.isFinite(rawTop) || !Number.isFinite(rawBottom)) { bad++; badDetail.push(`${i + 1}:坐标非数值`); continue }
      // 模型编造越出页面 / 区间不足一行 → 这条不要
      if (rawTop < -10 || rawTop > 1010 || rawBottom < -10 || rawBottom > 1010 || (rawBottom - rawTop) < 12) {
        bad++; badDetail.push(`${i + 1}:[${rawTop}..${rawBottom}]`); continue
      }
      let top = clamp(snapToGap(rawTop))
      let bottom = clamp(snapToGap(rawBottom))
      // [2026-09-20 泛化-修复] 吸附把 top/bottom **独立**推格，可能各自吸到相邻两条带的
      // 边缘导致区间塌缩。实测 q21 原始 688..716（完全合理）被吸成 702..704（高 2）。
      // ⇒ 吸附不得让区间塌到 < 原高 60%；退化就用模型原值（模型原区间是本条的唯一可信输入）。
      const rawH = rawBottom - rawTop
      if (bottom - top < Math.max(12, rawH * 0.6)) {
        top = clamp(rawTop)
        bottom = clamp(rawBottom)
      }
      if (bottom - top < 12) { bad++; badDetail.push(`${i + 1}:区间退化${top}..${bottom}`); continue }
      // 横向范围：仅同带并排段采信模型 x_left/x_right（单列题模型切半会截题，
      // 一律全宽）；最终分界由 splitSideBySideBoxes 按锚点 x 确定性收口。
      const sameBand = sorted.some((o, j) => j !== i && Math.abs(Number(o.y_top) - rawTop) <= 40)
      let left = clamp(textLeft), right = clamp(textRight)
      const mxL = Number(seg.x_left), mxR = Number(seg.x_right)
      if (sameBand && Number.isFinite(mxL) && Number.isFinite(mxR) && mxR - mxL >= 120 && mxL >= 0 && mxR <= 1000) {
        left = clamp(mxL); right = clamp(mxR)
      }
      boxes[list[i].id] = { x: left, y: top, width: right - left, height: bottom - top, left, right }
    }
    if (bad > 0) badDetail = badDetail.slice(0, 5).join(', ')
    if (bad > 0 && (list.length - bad) / list.length < 0.5) {
      lastErr = `模型有效段不足一半（${list.length - bad}/${list.length}）：${badDetail}`
      continue
    }
    if (bad > 0) console.warn(`[questionBoxMeasure] ${list.length} 题剔除 ${bad} 条退化段（${badDetail}），其余 ${list.length - bad} 条正常出框`)
    return { boxes: splitSideBySideBoxes(boxes, anchorBoxes), raw: obj }
  }

  // 两次尝试都失败
  return { boxes: {}, raw: null, rawText: lastErr, error: lastErr || '两次视觉调用均失败' }
}

/**
 * 多测择优（2026-12-19晚实锤）：量框能返回但段题配对不稳定，中位拼框被
 * 框序闸整批拒绝 → 整请求失败、等前端重试、老师等6分半无框。闸门不放松，
 * 改为一次请求内多测：每测单独过全部闸门并打分（锚点覆盖/框序单调/段高/
 * 并排分框/覆盖率），中位拼框也只是一个候选；选过闸且分最高者。一测被拒
 * 自动换通道顺序/提示再测（预算内），全测不合格才失败无框。
 */
export function scoreMeasureBoxes (boxesIn, list, anchorBoxes = null) {
  const boxes = {}
  for (const [id, b] of Object.entries(boxesIn || {})) {
    if (!b) continue
    const left = Number.isFinite(b.left) ? b.left : (Number.isFinite(b.x) ? b.x : 60)
    const right = Number.isFinite(b.right) ? b.right : left + (Number.isFinite(b.width) ? b.width : 900)
    boxes[id] = { ...b, x: left, width: right - left, left, right }
  }
  splitSideBySideBoxes(boxes, anchorBoxes)
  const anchors = normalizeAnchorBoxes(anchorBoxes)
  const anchorYs = Object.fromEntries(Object.entries(anchors).map(([id, b]) => [id, b.y]))
  const present = (list || []).filter(q => boxes[q.id])
  const coverage = list?.length ? present.length / list.length : 0
  // 锚点覆盖：框罩住本题答案行（±40）的比例；无锚点时以覆盖率作代理，不虚高
  const anchored = present.filter(q => Number.isFinite(anchorYs[q.id]))
  const anchorRatio = anchored.length
    ? anchored.filter(q => anchorYs[q.id] >= boxes[q.id].y - 40 && anchorYs[q.id] <= boxes[q.id].y + boxes[q.id].height + 40).length / anchored.length
    : coverage
  // 框序单调：逆序次数与最大逆序幅度
  let prev = -Infinity, inversions = 0, maxDrop = 0
  for (const q of list || []) {
    const b = boxes[q.id]; if (!b) continue
    if (b.y < prev - 40) { inversions++; maxDrop = Math.max(maxDrop, prev - b.y) }
    prev = Math.max(prev, b.y)
  }
  const monoScore = Math.max(0, 20 - inversions * 6 - maxDrop / 15)
  // 段高合理：≥20、不落页脚、非整页大框
  const heightRatio = present.length
    ? present.filter(q => { const b = boxes[q.id]; return b.height >= 20 && b.height <= 650 && b.y < 935 }).length / present.length
    : 0
  // 并排分框：锚点x分开的同带题对是否左右分开且罩住各自锚点x
  let sidePairs = 0, sideGood = 0
  const ids = present.map(q => q.id).filter(id => Number.isFinite(anchors[id]?.center))
  for (let i = 0; i < ids.length; i++) for (let j = i + 1; j < ids.length; j++) {
    const a = boxes[ids[i]], b = boxes[ids[j]]
    if (Math.abs(a.y - b.y) > 40) continue
    if (Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y) < Math.min(a.height, b.height) * 0.6) continue
    if (Math.abs(anchors[ids[i]].center - anchors[ids[j]].center) < 180) continue
    sidePairs++
    const overlapX = Math.min(boxRight(a), boxRight(b)) - Math.max(boxLeft(a), boxLeft(b))
    const narrower = Math.min(boxRight(a) - boxLeft(a), boxRight(b) - boxLeft(b))
    const centersIn = [ids[i], ids[j]].every(id => anchors[id].center >= boxLeft(boxes[id]) - 60 && anchors[id].center <= boxRight(boxes[id]) + 60)
    if (overlapX <= narrower * 0.5 && centersIn) sideGood++
  }
  const sideRatio = sidePairs ? sideGood / sidePairs : 1
  const parts = {
    coverage: Math.round(coverage * 25),
    anchor: Math.round(anchorRatio * 30),
    monotonic: Math.round(monoScore),
    heights: Math.round(heightRatio * 15),
    sideBySide: Math.round(sideRatio * 10),
  }
  const score = parts.coverage + parts.anchor + parts.monotonic + parts.heights + parts.sideBySide
  const gates = [validateBoxOrder(boxes, list), validateFinalBoxes(boxes, list),
    validateAnchorBoxes(boxes, anchorYs), validateSideBySideBoxes(boxes, anchorBoxes)]
  const failed = gates.find(g => !g.ok)
  const ok = !failed && coverage >= 0.5 && present.length > 0
  return { boxes, score, parts, ok, error: ok ? null : (failed?.error || `有效框不足一半（${present.length}/${list?.length || 0}）`) }
}

/** 中位拼框候选（原端点平铺逻辑下沉）：逐题中位+边界共识平铺，并排对跳过平铺。 */
export function combineMeasureRuns (runsBoxes, list, anchorBoxes = null) {
  const runs = (runsBoxes || []).filter(b => b && Object.keys(b).length)
  if (runs.length < 2) return null
  const med = (arr) => { const a = [...arr].sort((x, y) => x - y); return a[Math.floor(a.length / 2)] }
  const anchors = normalizeAnchorBoxes(anchorBoxes)
  const boxes = {}
  for (const q of list || []) {
    const got = runs.map(r => r[q.id]).filter(Boolean)
    if (!got.length) continue
    const y = med(got.map(b => b.y)), bottom = med(got.map(b => b.y + b.height))
    const left = med(got.map(b => boxLeft(b))), right = med(got.map(b => boxRight(b)))
    boxes[q.id] = { x: left, y, width: Math.max(80, right - left), height: Math.max(12, bottom - y), left, right }
  }
  const orderedQs = (list || []).filter(q => boxes[q.id])
  const ordered = orderedQs.map(q => boxes[q.id])
  const orig = ordered.map(b => ({ y: b.y, bottom: b.y + b.height }))
  const sideBySidePair = (i) => Math.abs(orig[i].y - orig[i + 1].y) <= 40
    && (Math.abs((anchors[orderedQs[i].id]?.y ?? -999) - (anchors[orderedQs[i + 1].id]?.y ?? 999)) <= 60
      || Math.abs((anchors[orderedQs[i].id]?.center ?? 0) - (anchors[orderedQs[i + 1].id]?.center ?? 0)) >= 120
      || boxRight(ordered[i]) <= boxLeft(ordered[i + 1]) + 40)
  const bounds = orig.slice(0, -1).map((o, i) => {
    if (sideBySidePair(i)) return null
    const perRun = runs.map(run => {
      const a = run[orderedQs[i].id], b = run[orderedQs[i + 1].id]
      return a && b ? Math.round(((a.y + a.height + 56) + b.y) / 2) : null
    }).filter(v => v != null)
    return perRun.length ? med(perRun) : Math.round((o.bottom + orig[i + 1].y) / 2)
  })
  for (let i = 0; i < ordered.length; i++) {
    const top = i > 0 && bounds[i - 1] != null ? bounds[i - 1] : orig[i].y
    const bottom = i < ordered.length - 1 && bounds[i] != null ? bounds[i] : orig[i].bottom
    ordered[i].y = Math.max(0, top - 4); ordered[i].height = Math.max(12, bottom - top + 8)
  }
  return splitSideBySideBoxes(boxes, anchorBoxes)
}

/**
 * 通道链轮换：末位（百炼）永远垫底不提前；其余免费步按 variant 轮换首选，
 * 上一测错误里点名的失败/冷却通道降到免费步末尾（避开刚失败通道，
 * 链内冷却跳过机制照常生效）。不新增付费通道。
 */
export function rotateMeasureChain (chain, variant = 0, lastError = '') {
  const steps = [...(chain || [])]
  if (steps.length < 3) return steps
  const pinned = steps[steps.length - 1]
  let free = steps.slice(0, -1)
  const off = ((variant % free.length) + free.length) % free.length
  free = [...free.slice(off), ...free.slice(0, off)]
  const err = String(lastError || '')
  if (err) {
    const failed = free.filter(s => s.model && err.includes(s.model))
    if (failed.length && failed.length < free.length) {
      free = [...free.filter(s => !failed.includes(s)), ...failed]
    }
  }
  return [...free, pinned]
}

/**
 * 一次请求内多测择优编排。measureFn(variant, lastError) 由端点注入
 * （换通道顺序/提示在此发生）；本函数负责打分、早停、预算与择优。
 * 早停：两测过闸且框位一致（中位稳定）；或已测≥3且最佳分≥92。
 * 全通道冷却立即停（防自打限流），等前端按 retryAfter 再来。
 */
export async function measureBestOf ({ measureFn, list, anchorBoxes = null, maxRuns = 4, deadlineMs = 170000, now = Date.now }) {
  const started = now()
  const attempts = []
  const okRuns = []
  let lastError = ''
  for (let i = 0; i < maxRuns; i++) {
    if (i > 0 && now() - started > deadlineMs) break
    let r
    try { r = await measureFn(i, lastError) } catch (e) { r = { boxes: {}, error: String(e?.message || e) } }
    if (!r || r.error || !Object.keys(r.boxes || {}).length) {
      lastError = r?.error || '未量到框'
      attempts.push({ run: i + 1, score: 0, ok: false, error: String(lastError).slice(0, 300) })
      if (maxCooldownLeftSec(lastError)) break
      continue
    }
    const scored = scoreMeasureBoxes(r.boxes, list, anchorBoxes)
    attempts.push({ run: i + 1, score: scored.score, ok: scored.ok, error: scored.error, parts: scored.parts })
    if (scored.ok) okRuns.push({ run: i + 1, boxes: scored.boxes, score: scored.score })
    else lastError = scored.error
    if (okRuns.length >= 2 && measureBoxesAgree(okRuns[okRuns.length - 2].boxes, okRuns[okRuns.length - 1].boxes)) break
    if (attempts.length >= 3 && okRuns.length && Math.max(...okRuns.map(x => x.score)) >= 92) break
  }
  const candidates = okRuns.map(x => ({ label: `run${x.run}`, boxes: x.boxes, score: x.score, rank: x.score }))
  if (okRuns.length >= 2 && !measureRunsDisagree(okRuns.map(x => x.boxes), list)) {
    const combined = combineMeasureRuns(okRuns.map(x => x.boxes), list, anchorBoxes)
    if (combined) {
      const scored = scoreMeasureBoxes(combined, list, anchorBoxes)
      attempts.push({ run: 'median', score: scored.score, ok: scored.ok, error: scored.error, parts: scored.parts })
      // 中位边界历史上更稳（漏末行少），同分附近优先；但拼坏被闸拒时绝不采用
      if (scored.ok) candidates.push({ label: 'median', boxes: scored.boxes, score: scored.score, rank: Math.min(100, scored.score + 2) })
    }
  }
  if (!candidates.length) {
    const informative = [...attempts].sort((a, b) => String(b.error || '').length - String(a.error || '').length)[0]
    return { boxes: {}, error: informative?.error || lastError || '多测均未量到合格框', attempts, picked: null, score: 0 }
  }
  candidates.sort((a, b) => b.rank - a.rank)
  const best = candidates[0]
  return { boxes: best.boxes, error: null, attempts, picked: best.label, score: best.score }
}

const clamp = (v) => Math.max(0, Math.min(1000, Number.isFinite(v) ? v : 0))
