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

【语篇空位+集中选项行（完形/选词）：一段只罩本空一行】
如果题目是语篇里编号的空位（如空5、空6…）、选项集中排在语篇下方，
每段 y_top = 【本空所在那一行】的上沿，y_bottom = 【下一个空所在行】的上沿
（本空是语篇最后一空时 y_bottom = 语篇结束、选项区开始处）。
一段绝不许罩入相邻空位所在行，更不许把段画到下方选项区去罩选项行——
选项行与空行之间隔着别的空，单框罩两处必然吞掉中间行；宁可只罩本空一行。
stem_head 抄本段 y_top 所在行空前空后的语篇原文并保留空号标记（如 __5__），不是选项文字；另填 blank_no=本段 y_top 所在行里印的空号数字（照卷面读，不是清单空号；段落在下一空行就填下一空号）。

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
{"segments":[{"no":1,"printed_no":1,"blank_no":null,"y_top":0,"y_bottom":0,"x_left":60,"x_right":960,"stem_head":"本段y_top所在行卷面原文前30字（完形保留空号标记如__14__，blank_no填该行印的空号数字，非完形填null）"}]}`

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
  // stem_head 里模型常写 LaTeX（\sqrt、\frac），\s \f… 在 JSON 里是非法/误义转义，
  // 整串 parse 失败 ⇒「返回不可解析」白烧一测（2026-12-27 谭期末复习3两页实锤）。
  // 先原样 parse，失败再把非法转义的反斜杠翻倍重试；合法转义（\" \\ \n \uXXXX）不动。
  const parseLoose = (s) => {
    try { return JSON.parse(s) } catch { /* 修非法转义再试 */ }
    const repaired = s.replace(/\\(u(?![0-9a-fA-F]{4})|[^"\\/bfnrtu])/g, '\\\\$1')
    return JSON.parse(repaired)
  }

  // ① 剥掉 ```json 围栏后按**整串**解析：裸数组与标准对象都能吃，最不容易误伤
  const fenced = content.match(/```(?:json)?\s*([\s\S]*?)```/i)
  const whole = (fenced ? fenced[1] : content).trim()
  try {
    const v = parseLoose(whole)
    const segs = asSegments(v)
    if (segs) return segs
    if (v && Array.isArray(v.segments)) return v
  } catch { /* 落到下面按片段抠 */ }

  // ② 前后带解释文字的对象包裹
  const mo = content.match(/\{[\s\S]*\}/)
  if (mo) {
    try {
      const v = parseLoose(mo[0])
      if (v && Array.isArray(v.segments)) return v
    } catch { /* 继续 */ }
  }
  // ③ 前后带解释文字的裸数组
  const ma = content.match(/\[[\s\S]*\]/)
  if (ma) {
    try {
      const segs = asSegments(parseLoose(ma[0]))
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

/**
 * 段跨邻题闸（2026-12-27 陆晨曦U6完形卷实锤）：Q5段罩空5-8四行、
 * Q6罩空6-9、Q8整段落到选项区。顺序题段下沿越过下下题段顶 =
 * 一段吞了≥2道邻题，整批作废重测（并排题同带下沿相等、段顶接近，
 * 不触发：要求下下题段顶比本段顶低>40才算纵向顺序邻题）。
 */
export function segmentSpanIssue (sorted) {
  for (let i = 0; i + 2 < (sorted || []).length; i++) {
    const top = Number(sorted[i].y_top), bottom = Number(sorted[i].y_bottom)
    const next2Top = Number(sorted[i + 2].y_top)
    if (Number.isFinite(top) && Number.isFinite(bottom) && Number.isFinite(next2Top)
      && next2Top > top + 40 && bottom > next2Top + 8) {
      return `第 ${i + 1} 段跨邻题（${top}..${bottom} 罩入第 ${i + 3} 段顶 ${next2Top}），作废重试`
    }
  }
  return null
}

/**
 * 完形段落选项区闸（2026-12-27 U6卷实锤）：段本身只罩选项行时段跨邻题闸
 * 不触发（每段一选项行、顺序整齐），但 stem_head 会是选项文字
 * （A. we B. you C. she…）而非空行语篇原文。清单题干空位多数时，
 * 半数以上段首是 A/B/C 选项行形态 = 整批段落选项区，作废重测，
 * 宁可无框不展示错框。普通选择题段首是题干句，不触发。
 */
export function optionsHeadIssue (segs, list) {
  const arr = list || []
  if (!arr.length) return null
  const blankLike = arr.filter(q => /_{2,}|（\s*）|\(\s*\)/.test(String(q?.content || ''))).length
  if (blankLike < Math.ceil(arr.length / 2)) return null
  const reported = (segs || []).filter(sg => String(sg?.stem_head || '').trim())
  if (reported.length < 3) return null
  const optHead = reported.filter(sg => /(^|\s)A[.、．)]/.test(sg.stem_head) && /(^|\s)B[.、．)]/.test(sg.stem_head) && /(^|\s)C[.、．)]/.test(sg.stem_head)).length
  if (optHead * 2 >= reported.length) return `完形段首${optHead}/${reported.length}是选项行文字（段落选项区、本空语篇行在框外），作废重试`
  return null
}

export function validateMeasureSegments (segs, expected, list = null) {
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
  // 旧校验只查单调性，横条单调递增照样过。
  // 2026-12-26 陈昊煜英语卷实锤：20 段只有第 20 段落页脚（935..960），
  // 整页作废后模型每测都把末段压页脚、确定性失败连环重试，整页永远无框。
  // 大页（≥8 段）塌缩段占比 ≤1/4 时只剔除塌缩段、其余段照常出框
  // （与组装层局部剔除同口径，段题按下标映射不变）；小页或占比超限
  // 说明模型整体丢尾，仍整页作废重试，宁可无框不画错框。
  const droppedIndices = []
  for (let i = 0; i < sorted.length; i++) {
    const t = Number(sorted[i].y_top), b = Number(sorted[i].y_bottom)
    if (Number.isFinite(b) && (t >= 935 || b - t < 18)) droppedIndices.push(i)
  }
  if (droppedIndices.length) {
    const salvageable = expected >= 8 && droppedIndices.length * 4 <= expected
    if (!salvageable) {
      const i = droppedIndices[0]
      const t = Number(sorted[i].y_top), b = Number(sorted[i].y_bottom)
      return { ok: false, error: `第 ${i + 1} 段塌缩/落页脚（${t}..${b}），作废重试` }
    }
  }
  for (let i = 1; i < tops.length; i++) {
    if (tops[i] < tops[i - 1] - ORDER_TOLERANCE) {
      return { ok: false, error: `纵向区间乱序：第 ${i + 1} 题 y_top=${tops[i]} 高于第 ${i} 题 y_top=${tops[i - 1]}` }
    }
  }
  const spanIssue = segmentSpanIssue(sorted)
  if (spanIssue) return { ok: false, error: spanIssue }
  const optIssue = optionsHeadIssue(sorted, list)
  if (optIssue) return { ok: false, error: optIssue }
  if (expected >= 3 && new Set(tops.map(t => Math.round(t / 8))).size === 1) {
    return { ok: false, error: '所有题共用同一纵向带（疑似整页占位）' }
  }
  // 题干核对闸（2026-12-26 陆晨曦12/23英语卷实锤）：段整体上移一行
  // （Q1只罩题干漏选项、Q2罩Q1选项行、Q3罩Q2题干），答案行锚点与框
  // 同源错位，锚点闸/框序闸全放行并入缓存。子集模式已有 stem_head
  // 核对，普通模式补同口径：模型逐段报段首题干原文，与清单该题题干
  // 对不上、尤其整批对上上一题 = 段题错位，作废换提示重试。
  // 全不报 stem_head 的旧通道不可核、放行（不整页无框）；报了就须
  // 命中≥1/3（完形/公式题段首未必是题干句，全中闸会误杀，子集同口径）。
  let stemReported = 0, stemHits = 0
  if (Array.isArray(list) && list.length === expected) {
    const dropped = new Set(droppedIndices)
    let reported = 0, hits = 0, prevHits = 0
    sorted.forEach((sg, i) => {
      if (dropped.has(i) || !String(sg.stem_head || '').trim()) return
      reported++
      const own = stemHeadMatchScore(sg.stem_head, list[i]?.content)
      const prev = i > 0 ? stemHeadMatchScore(sg.stem_head, list[i - 1]?.content) : 0
      if (own > 0 && own >= prev) hits++
      else if (prev > own) prevHits++
    })
    // 完形空号核对（2026-12-27 U6整体上移一行实锤）：题干带 __N__ 空号、
    // stem_head 抄本空行原文应带同一空号；整批空号差一=段整体上移/下移
    // 一行，题干文字核对因语篇共用文本查不出，空号是确定性判据。
    let blankReported = 0, blankMismatch = 0
    sorted.forEach((sg, i) => {
      if (dropped.has(i)) return
      const ownBlank = String(list[i]?.content || '').match(/__(\d+)__/)?.[1]
      const headBlank = String(sg.stem_head || '').match(/__(\d+)__/)?.[1]
      if (ownBlank && headBlank) { blankReported++; if (ownBlank !== headBlank) blankMismatch++ }
    })
    if (blankReported >= 3 && blankMismatch * 2 >= blankReported) {
      return { ok: false, error: `完形空号核对：${blankMismatch}/${blankReported}段stem_head空号与本题不符（疑段整体移行），作废重试` }
    }
    if (reported > 0 && prevHits >= 3 && prevHits > hits) {
      return { ok: false, error: `题干核对：${prevHits}段段首对上上一题题干（疑段整体上移一行），作废重试` }
    }
    // 报<3不走命中率闸（2026-12-27谭Day02第2页实锤）：单题页纯公式
    // 题干 stem_head 与存量公式写法对不上命中0/1，四测确定性作废整页
    // 无框。本闸防多段整体上移，1-2段无整批上移可查（prevHits闸同为
    // ≥3才触发），配对由段数/框序/锚点/部分框闸兜底。
    if (reported >= 3 && hits < Math.ceil(reported / 3)) {
      return { ok: false, error: `题干核对：段首题干仅命中${hits}/${reported}，段题配对不可信，作废重试` }
    }
    stemReported = reported; stemHits = hits
  }
  const blankShifts = sorted.map((sg, i) => deriveBlankShift(sg.stem_head, list?.[i]?.content, list?.[i - 1]?.content, list?.[i + 1]?.content, sg.blank_no))
  return { ok: true, sorted, droppedIndices, stemReported, stemHits, blankShifts }
}

/**
 * 是否信段不信锚点（2026-12-26 陆晨曦12/23两轮实锤）：题干核对过闸
 * 只证明段题配对大体对（命中≥1/3），但成品仍被逐行上移的锚点整行
 * 上拉。判据收窄：题干过闸 且 半数以上锚点落在自身段顶上方>10
 * （正常答案行锚点应在段内；整批在段外上方=锚点是上一行行顶）。
 * 锚点在段内时不信段，锚点平铺救援（漏题干上扩）照常。
 */
export function stemTrustSegments ({ stemReported = 0, stemHits = 0, boxes = {}, list = [], anchorBoxes = null } = {}) {
  if (stemReported < 3 || stemHits < Math.ceil(stemReported / 3)) return false
  const anchors = normalizeAnchorBoxes(anchorBoxes)
  const present = (list || []).filter(q => boxes?.[q.id] && Number.isFinite(anchors[q.id]?.y))
  if (present.length < 3) return false
  const above = present.filter(q => anchors[q.id].y < boxes[q.id].y - 10).length
  return above * 2 >= present.length
}

/**
 * 子集量框段闸门（2026-12-26 陈昊煜英语卷三轮实锤）。
 *
 * 老卷题目 page_number 全缺失/全为 1：30 题全挂第 1 页，卷面第 1 页
 * 实际只有其中一段。按全清单量框，模型被迫给不在本页的题编段，尾部
 * 必然塌缩落页脚，整页确定性失败。子集模式清单=整卷题目，只切本页题。
 *
 * 配题凭据三轮修正：①段号 no=清单序号（模型看题干清单认题）；
 * ②印刷题号 printed_no 与系统题号可恒定错位（本卷完形印刷空格 4..13，
 * 提取时系统题号重编 1..10，错位 +3；按印刷号配题框整体错位 3 题，
 * 云浏览器点验实锤）；③每段题干首行 stem_head 须与清单该题题干对得上
 * （空格号差异归一掉）。候选配题三种（段号子集/印刷连续窗口/印刷唯一
 * 命中子集），逐个过「印刷序列严格递增 + 印刷与系统题号偏移恒定 +
 * 题干首行逐段对得上」，恰一种候选通过才放行，多解歧义/无解作废。
 * 段高≥18、上沿<935、塌缩落页脚整批作废；段数 2..清单数。
 */
const stemTokens = (v) => String(v ?? '')
  .toLowerCase()
  .replace(/__\d+__/g, ' ')
  .match(/[a-z]+|\d+(?:\.\d+)?|[\u4e00-\u9fff]/g) || []
// 题干首行与清单题干的最长连续公共词元段字数（0=不算命中）。
// 2026-12-26 22:00轮复现旧口径必漏：提示词要求 stem_head 前20字，旧核对
// 要6词元连续窗且≥8字——英文20字约4词元、还带题号（存量题干无题号），
// 窗口=全部词元必对不上；中文6词元=6字被≥8整批跳过。一字不差命中0，
// 量框反复作废重试（陆晨曦卷约13分钟）。改最长公共段：≥3词元且≥8字
// （含数字词元≥6字，数字辨识度高）；段首题号词元先剔（题号不在题干里）。
// 模板化公共前缀靠分数比较判错位：与上一题对得更长才算上移，不靠一刀切。
const stemHeadMatchScore = (head, content) => {
  const h = stemTokens(head)
  while (h.length && /^\d+(?:\.\d+)?$/.test(h[0])) h.shift()
  const c = stemTokens(content).slice(0, 600)
  if (h.length < 3 || c.length < 3) return 0
  let best = { chars: 0, tokens: 0, digit: false }
  let prev = new Array(c.length + 1).fill(null)
  for (let i = 1; i <= h.length; i++) {
    const cur = new Array(c.length + 1).fill(null)
    for (let j = 1; j <= c.length; j++) {
      if (h[i - 1] !== c[j - 1]) continue
      const p = prev[j - 1] || { chars: 0, tokens: 0, digit: false }
      cur[j] = { chars: p.chars + h[i - 1].length, tokens: p.tokens + 1, digit: p.digit || /\d/.test(h[i - 1]) }
      if (cur[j].chars > best.chars || (cur[j].chars === best.chars && cur[j].tokens > best.tokens)) best = cur[j]
    }
    prev = cur
  }
  if (best.tokens < 3) return 0
  return (best.chars >= 8 || (best.chars >= 6 && best.digit)) ? best.chars : 0
}
const stemHeadMatches = (head, content) => stemHeadMatchScore(head, content) > 0
// 空号 shift 推导：stem_head 带 __N__ 直接差；模型常不抄空号标记
// （子集/完形提示此前没要求保留，陈Q11/Q13 shift恒0修正未生效实锤），
// 退回文本判据：stem_head 与下一题题干对得比本题长=段落下一空行(+1)，
// 与上一题对得更长=段落上一空行(-1)。
const deriveBlankShift = (head, own, prev, next, blankNo) => {
  const segBlank = Number(String(blankNo ?? '').match(/\d+/)?.[0])
  const ownB = Number(String(own || '').match(/_{2,}\s*(\d+)\s*_{2,}/)?.[1])
  if (Number.isFinite(segBlank) && segBlank > 0 && Number.isFinite(ownB)) return segBlank - ownB
  const ownBlank = Number(String(own || '').match(/__(\d+)__/)?.[1])
  const headBlank = Number(String(head || '').match(/__(\d+)__/)?.[1])
  if (Number.isFinite(ownBlank) && Number.isFinite(headBlank)) return headBlank - ownBlank
  if (!Number.isFinite(ownBlank) || !String(head || '').trim()) return 0
  const ownScore = stemHeadMatchScore(head, own)
  const nextScore = next ? stemHeadMatchScore(head, next) : 0
  const prevScore = prev ? stemHeadMatchScore(head, prev) : 0
  // 共用语篇题干大面积重叠，文本推导须显著胜出才算移行，否则误判整批作废（陈卷7/10误判整卷无框实锤）
  if (nextScore >= ownScore + 8 && nextScore >= 12 && nextScore >= prevScore) return 1
  if (prevScore >= ownScore + 8 && prevScore >= 12 && prevScore > nextScore) return -1
  return 0
}

export function validateSubsetMeasureSegments (segs, list) {
  const arr = list || []
  if (!Array.isArray(segs) || segs.length < 2) {
    return { ok: false, error: `子集段数不足：实得 ${Array.isArray(segs) ? segs.length : 0}` }
  }
  if (segs.length > arr.length) {
    return { ok: false, error: `子集段数超过清单：期望至多 ${arr.length} 实得 ${segs.length}` }
  }
  const mainNo = (v) => {
    const m = String(v ?? '').match(/^\s*(\d+(?:\.\d+)?)/)
    return m ? parseFloat(m[1]) : NaN
  }
  const printedSeq = segs.map(s => mainNo(s.printed_no))
  if (printedSeq.some(n => !Number.isFinite(n))) {
    return { ok: false, error: `子集段缺印刷题号（printed_no）：实得 ${segs.map(s => s.printed_no ?? '缺').join(',')}` }
  }
  if (!printedSeq.every((n, i) => i === 0 || n > printedSeq[i - 1])) {
    return { ok: false, error: `子集段印刷题号不严格递增：模型报 ${printedSeq.join(',')}` }
  }
  // 塌缩/落页脚小段（完形单行段高<18 实锤）占比≤1/4 时只丢该段、
  // 其余照常配题（与普通模式大页剔除同口径）；超限说明模型整体丢尾。
  const usable = []
  let collapsed = 0
  for (const s of segs) {
    const t = Number(s.y_top), b = Number(s.y_bottom)
    if (!Number.isFinite(t) || !Number.isFinite(b)) return { ok: false, error: '坐标非数值' }
    if (t >= 935 || b - t < 18 || b > 1010 || t < -10) { collapsed++; continue }
    usable.push(s)
  }
  if (collapsed && (usable.length < 2 || collapsed * 4 > segs.length)) {
    return { ok: false, error: `子集段塌缩/落页脚 ${collapsed}/${segs.length} 段超限，作废重试` }
  }
  segs = usable
  const printedSeq2 = segs.map(s => mainNo(s.printed_no))
  const tops = segs.map(s => Number(s.y_top))
  for (let i = 1; i < tops.length; i++) {
    if (tops[i] < tops[i - 1] - ORDER_TOLERANCE) {
      return { ok: false, error: `子集纵向区间乱序：印刷题号${segs[i].printed_no} y_top=${tops[i]} 高于上一段 ${tops[i - 1]}` }
    }
  }
  const subsetSpanIssue = segmentSpanIssue(segs)
  if (subsetSpanIssue) return { ok: false, error: '子集' + subsetSpanIssue }
  const subsetOptIssue = optionsHeadIssue(segs, arr)
  if (subsetOptIssue) return { ok: false, error: '子集' + subsetOptIssue }
  const listPrinted = arr.map(q => mainNo(q?.question_number))
  // 候选配题：{segs: 参与配题的段, indices: 对应清单下标}
  const candidates = []
  const nos = segs.map(s => Number(s.no))
  if (nos.every((n, i) => Number.isInteger(n) && n >= 1 && n <= arr.length && (i === 0 || n > nos[i - 1]))) {
    candidates.push({ segs, indices: nos.map(n => n - 1) })
  }
  for (let start = 0; start + segs.length <= arr.length; start++) {
    if (printedSeq2.every((n, i) => listPrinted[start + i] === n)) {
      candidates.push({ segs, indices: segs.map((_, i) => start + i) })
    }
  }
  const hitIdx = printedSeq2.map(n => {
    const hits = listPrinted.map((v, i) => (v === n ? i : -1)).filter(i => i >= 0)
    return hits.length === 1 ? hits[0] : -1
  })
  const mapped = hitIdx.map((idx, i) => ({ idx, seg: segs[i] })).filter(x => x.idx >= 0)
  if (mapped.length >= 2 && mapped.length * 2 >= segs.length
    && mapped.every((x, i) => i === 0 || x.idx > mapped[i - 1].idx)) {
    candidates.push({ segs: mapped.map(x => x.seg), indices: mapped.map(x => x.idx) })
  }
  // 候选评分：印刷偏移恒定是硬条件；题干命中不必全中（完形段首是短文、
  // 选项段报选项行，线上实锤最佳候选命中 9/10 与 5/15，全中闸整页无框），
  // 但须过门槛（小页全中、大页≥1/3）且为唯一最佳，错位候选命中显著更低。
  const scored = []
  const seen = new Set()
  for (const cand of candidates) {
    const key = cand.indices.join(',')
    if (seen.has(key)) continue
    seen.add(key)
    const offsets = cand.segs.map((sg, i) => {
      const qn = listPrinted[cand.indices[i]]
      return Number.isFinite(qn) ? mainNo(sg.printed_no) - qn : null
    }).filter(v => v !== null)
    // 偏移恒定还不够：幅度须小（2026-12-27陈昊煜卷第6页实锤：卷面印刷
    // 45-50不在系统30题内，模型配给系统28-33、偏移恒定17、stem_head照抄
    // 清单题干命中，误框罩住无关题选项行并入缓存）。已知合法错位是完形
    // 空格号重编+3；偏移>10说明本页段落是清单外的另一节，宁可无框不画错框。
    const offsetOk = !offsets.length || (offsets.every(v => v === offsets[0]) && Math.abs(offsets[0]) <= 10)
    const scores = cand.segs.map((sg, i) => stemHeadMatchScore(sg.stem_head, arr[cand.indices[i]]?.content))
    const stemHits = scores.filter(v => v > 0).length
    const stemScore = scores.reduce((a, b) => a + b, 0)
    scored.push({ ...cand, offsetOk, stemHits, stemScore })
  }
  const eligible = scored.filter(c => {
    if (!c.offsetOk) return false
    // 印刷题号与清单连续精确对上（偏移0）本身是强配题证据：完形stem_head
    // 是语篇行、题干命中天然低（U6二次打开配题无解实锤），门槛降到1/4；
    // 偏移候选仍须1/3，错位配题不放宽。
    const exactPrinted = c.offsetOk && c.segs.every((sg, i) => mainNo(sg.printed_no) === listPrinted[c.indices[i]])
    const need = c.segs.length <= 4 ? c.segs.length : (exactPrinted ? Math.max(1, Math.ceil(c.segs.length / 5)) : Math.max(3, Math.ceil(c.segs.length / 3)))
    return c.stemHits >= need
  }).sort((a, b) => (b.stemHits - a.stemHits) || (b.stemScore - a.stemScore))
  if (eligible.length && (eligible.length === 1 || eligible[0].stemHits > eligible[1].stemHits || eligible[0].stemScore > eligible[1].stemScore)) {
    // 子集完形空号核对（普通模式已有、子集此前缺）：整批空号不符≥半数
    // =段整体移行作废重测；个别不符记 blankShifts 供行带吸附锚定修正。
    const blankShifts = eligible[0].segs.map((sg, i) => deriveBlankShift(sg.stem_head, arr[eligible[0].indices[i]]?.content, arr[eligible[0].indices[i] - 1]?.content, arr[eligible[0].indices[i] + 1]?.content, sg.blank_no))
    const blankReported = eligible[0].segs.filter(sg => String(sg.stem_head || '').trim()).length
    const blankMismatch = blankShifts.filter(v => v !== 0).length
    if (blankReported >= 3 && blankMismatch * 2 >= blankReported) {
      return { ok: false, error: `子集完形空号核对：${blankMismatch}/${blankReported}段stem_head空号与本题不符（疑段整体移行），作废重试` }
    }
    return { ok: true, sorted: eligible[0].segs, indices: eligible[0].indices, droppedIndices: [], stemHits: eligible[0].stemHits, stemReported: eligible[0].segs.filter(sg => sg.stem_head).length, blankShifts }
  }
  if (eligible.length > 1) {
    return { ok: false, error: `子集段配题多解歧义（候选清单下标 ${eligible.map(g => g.indices.join('/')).join(' | ')}），作废重试` }
  }
  const bestStemHits = scored.length ? Math.max(...scored.map(c => c.stemHits)) : 0
  // 本页无清单题终局（2026-12-27陈昊煜卷第5页实锤：卷面印刷39-50整段
  // 不在系统题号1-33内、题干命中0/12，本页内容根本没被提取进系统；
  // 旧口径当普通失败，前端连环重试整页无框白烧通道）。印刷序列整段落在
  // 清单题号范围外且无候选过闸 = 本页没有清单题，端点据此前缀终局无框、
  // 不重试。合法错位（完形+3）印刷序列与清单范围有交叠，不触发。
  const finitePrinted = listPrinted.filter(Number.isFinite)
  if (segs.length >= 3 && finitePrinted.length
    && (printedSeq2[0] > Math.max(...finitePrinted) || printedSeq2[printedSeq2.length - 1] < Math.min(...finitePrinted))) {
    return { ok: false, error: `子集本页无清单题：印刷题号 ${printedSeq2.join(',')} 不在清单题号 ${Math.min(...finitePrinted)}-${Math.max(...finitePrinted)} 内，题干首行最佳命中 ${bestStemHits}/${segs.length}` }
  }
  return { ok: false, error: `子集段配题无解：段号 ${nos.join(',')}，印刷题号 ${printedSeq2.join(',')}，题干首行最佳命中 ${bestStemHits}/${segs.length}` }
}

/**
 * 子集跨页覆盖（2026-12-27陈昊煜卷第4页实锤）：系统30题已在第1-3页
 * 全部出框，第4页卷面是未提取的阅读题，子集量框仍把Q1-Q10重复配到
 * 第4页并入缓存（老师点Q1-Q10会看到别页误框）。整卷题已在其他页
 * 全部有框时，本页必无清单题，不再量框。只认当前版（subsetV=7）缓存
 * 条目作覆盖证据，旧版误框不算；本页自己的框不算别页覆盖。
 */
export function subsetPageAlreadyCovered (qs, entries, pageNumber) {
  const ids = (qs || []).map(q => q?.id).filter(Boolean)
  if (!ids.length) return false
  const covered = new Set()
  for (const e of entries || []) {
    if (!e || e.subsetV !== 7 || Number(e.page) === Number(pageNumber)) continue
    for (const id of Object.keys(e.boxes || {})) covered.add(id)
  }
  return ids.every(id => covered.has(id))
}

/**
 * 子集框页码表（2026-12-27 陈昊煜卷实锤）：题目 page_number 全挂第1页，
 * 点第2页的题页面不自动翻、老师手动翻页才触发该页量框。量框缓存里
 * 本就知道每题的框在哪一页，回传给前端作点题翻页依据。只认当前版
 * （subsetV=7）缓存，旧版误框页码不算；本页刚量出的框覆盖同题旧记录。
 */
export function subsetBoxPages (entries, currentPage = null, currentBoxes = null) {
  const map = {}
  for (const e of entries || []) {
    if (!e || e.subsetV !== 7 || !Number.isFinite(Number(e.page))) continue
    for (const id of Object.keys(e.boxes || {})) map[id] = Number(e.page)
  }
  if (currentPage != null) {
    for (const id of Object.keys(currentBoxes || {})) map[id] = Number(currentPage)
  }
  return map
}

/**
 * 试卷分类 → 每类一套量框逻辑（2026-12-27 用户定：先分类、按类别各给
 * 一套逻辑，不要一套逻辑硬套所有卷）。此前分类判断散落在端点与各闸门里
 * （子集量法/并排分框/题干核对/答案行标记/弱检出兜底），出问题分不清
 * 这张卷走的哪套。此表是唯一分类口径：量框前用数据/页面形态可判的
 * 特征分类（页码数据是否齐全、图页数、锚点横向形态、题干形态），
 * 分类结果随诊断与响应回传（paperClass），日志里能看见是哪一类、
 * 走了哪套逻辑。形态类（并排/选项紧贴/坏框个别题）量框前数不出存量
 * 卷数，靠 paperClass 诊断今后计数；数据类存量已量化（2026-12-26
 * 实测：多页图 326 卷、全挂第1页 11 卷/192 题、页码部分缺失 2 卷，
 * 其余 313 卷页码齐全）。
 */
export const BOX_PAPER_CLASSES = {
  'regular-single-column': {
    label: '规整单栏（页码齐全）',
    logic: '按页取题清单量框，段题题干核对+锚点闸+顺序平铺',
    check: '题干命中/框序/锚点/部分框四闸',
    degrade: '一测被拒换通道重测；弱检出多测一致+题干强命中兜底出框，不整页干等',
  },
  'page-data-all-first': {
    label: '页码缺失全挂第1页',
    logic: '子集量法：清单=整卷题，只切本页真有的连续一段，印刷题号+题干双核配题',
    check: '连续子集/印刷偏移≤10/题干命中闸',
    degrade: '本页无清单题或整卷已在别页出框=终局无框不重试；宁可无框不画错框',
  },
  'page-data-partial': {
    label: '页码部分缺失',
    logic: '有题挂的页按页取题量框；无题挂的页/超出题目最大页码的页走子集量法（清单=整卷题，只切本页真有的连续一段），不再报该页没有题目',
    check: '有题页同规整单栏四闸；无题页同子集类连续子集/印刷偏移/题干命中闸',
    degrade: '整卷已在别页出框=终局无框不重试；页码回填方案未定前不擅自改数据',
  },
  'side-by-side': {
    label: '并排题左右分界',
    logic: '同纵向带+锚点x真分开才左右分框，分界取锚点间空沟中点；非真并排恢复全宽',
    check: '并排闸：左右分开且罩住各自锚点x',
    degrade: '分不开整批作废重测，不全宽共用一框',
  },
  'tight-options': {
    label: '选项行紧贴下一题（选择题密排）',
    logic: '题干核对信段：段须含本题题干+完整选项行，分界不被答案行标记上拉、合并带不外扩侵入邻题',
    check: '题干命中闸（段上移一行整批对上上一题即作废）',
    degrade: '段题对不上作废重测，不入缓存错框',
  },
  'passage-cloze-options': {
    label: '语篇空位+集中选项行（完形/选词）',
    // 2026-12-27 19:19 用户批准新口径：英语照收，完形/阅读语篇题定位框
    // 降级框整段语篇（或空号行大概位置），不追求一空一行精确；单选/词转/
    // 句转精确框。内部仍逐空量行过闸（配题/缓存证据不变），展示层把连续
    // 完形组并成整段语篇框（applyPassageBoxPolicy），偏一行不再是失败。
    logic: '内部逐空量本空行过闸；展示层连续完形组（≥3空）统一框整段语篇（组内框并集），不罩语篇下方集中选项区',
    check: '段跨邻题闸（段下沿越过下下段顶作废）+题干核对（stem_head须是空行语篇原文、非选项文字）',
    degrade: '跨邻空/整段落选项区整批作废重测；展示整段语篇框，单空偏一行不连环重试',
  },
  'bad-box-items': {
    label: '坏框个别题（只罩答案行/大片空白）',
    logic: '弱检出逐题看：多测一致+题干强命中时其余题照常出框，个别坏框不连累整页',
    check: '部分框检出（只罩答案行/大片空白/切答案行）',
    degrade: '坏框题宁可无框或弱检出兜底，绝不整页无框连环重试',
  },
  'retry-paper': {
    label: '错题重练卷（调用方传卷面题序）',
    logic: '按调用方卷面编号与顺序量框，覆盖原题号防段题错位',
    check: '同规整单栏四闸',
    degrade: '同规整单栏',
  },
}

/**
 * 量框前分类。输入均为量框前可判特征：图页数、整卷题目页码分布、
 * 本页题量、答案行锚点横向形态、题干是否选择题形态、是否重练卷。
 * 主类按数据形态优先（页码数据决定取题方式），形态特征记 traits
 * （一张卷可同时并排+选择题密排，traits 决定叠加哪套分框/核对逻辑）。
 */
export function classifyBoxPaper ({ imageCount = 1, allQuestions = [], pageQuestions = [], anchorBoxes = null, paperMode = false } = {}) {
  const all = allQuestions || []
  const pages = all.map(q => Number(q?.page_number || 1)).filter(Number.isFinite)
  const maxPage = pages.length ? Math.max(...pages) : 1
  const anchors = normalizeAnchorBoxes(anchorBoxes)
  const anchorList = Object.values(anchors)
  const traits = []
  // 并排形态：存在锚点x真分开且纵向接近的一对
  let sideBySide = false
  for (let i = 0; i < anchorList.length && !sideBySide; i++) {
    for (let j = i + 1; j < anchorList.length; j++) {
      if (Math.abs(anchorList[i].y - anchorList[j].y) <= 60 && anchorsTrulySideBySide(anchorList[i], anchorList[j])) { sideBySide = true; break }
    }
  }
  if (sideBySide) traits.push('side-by-side')
  // 选择题密排形态：本页题干多数带 A/B/C/D 选项形态
  const pageQs = pageQuestions?.length ? pageQuestions : all
  const choiceLike = pageQs.filter(q => /(^|\s)A[.、．)]/.test(String(q?.content || '')) && /(^|\s)B[.、．)]/.test(String(q?.content || ''))).length
  if (pageQs.length >= 3 && choiceLike >= Math.ceil(pageQs.length / 2)) traits.push('tight-options')
  // 语篇空位形态：题干多数带空位标记（完形/选词，选项集中排版）。
  // 2026-12-27 实锤：选项集中在语篇下方时选项文字不在题干 content 里，
  // choiceLike=0（陈昊煜周末卷六 blankLike29/30、choiceLike0，traits 空，
  // 完形类没识别、量法没生效，框落选项区/下移吞邻空）。改认英文语篇：
  // 空位多数 + 英文词占优（数学填空中文题干不触发）。
  const blankLike = pageQs.filter(q => /_{2,}|（\s*）|\(\s*\)/.test(String(q?.content || ''))).length
  const englishLike = pageQs.filter(q => {
    const s = String(q?.content || '')
    const latin = (s.match(/[A-Za-z]{2,}/g) || []).length
    const cjk = (s.match(/[\u4e00-\u9fff]/g) || []).length
    return latin >= 4 && latin * 2 > cjk
  }).length
  if (pageQs.length >= 3 && blankLike >= Math.ceil(pageQs.length / 2)
    && (choiceLike >= Math.ceil(pageQs.length / 2) || englishLike >= Math.ceil(pageQs.length / 2))) traits.push('passage-cloze-options')
  let kind
  if (paperMode) kind = 'retry-paper'
  else if (imageCount >= 2 && all.length >= 4 && maxPage <= 1) kind = 'page-data-all-first'
  else if (imageCount >= 2 && all.length >= 4 && maxPage < imageCount) kind = 'page-data-partial'
  else if (traits.includes('passage-cloze-options')) kind = 'passage-cloze-options'
  else if (sideBySide) kind = 'side-by-side'
  else if (traits.includes('tight-options')) kind = 'tight-options'
  else kind = 'regular-single-column'
  return {
    kind,
    label: BOX_PAPER_CLASSES[kind].label,
    logic: BOX_PAPER_CLASSES[kind].logic,
    traits,
    features: { imageCount, totalQuestions: all.length, pageQuestions: pageQs.length, maxQuestionPage: maxPage, choiceLike, blankLike, englishLike },
  }
}


/**
 * 是否走子集量法（2026-12-28 部分缺失2卷处理）：全挂第1页恒走子集；
 * 部分缺失卷有题挂的页按页量（保20项已验口径），无题挂的页或页号
 * 超出题目最大页码的页——本页真题被挂在别页，按页取题只会报无题/
 * 漏框——改走子集（整卷清单只切本页连续一段，配题闸同全挂类）。
 */
export function shouldSubsetMeasure ({ kind, pageNumber = 1, pageQuestionCount = 0, maxQuestionPage = 1 } = {}) {
  if (kind === 'page-data-all-first') return true
  if (kind !== 'page-data-partial') return false
  return pageQuestionCount <= 0 || Number(pageNumber) > Number(maxQuestionPage || 1)
}

/**
 * 行带吸附（2026-12-27 四卷点验实锤后定版）：模型段界与真实文字行带
 * 差一行/多一行是残留失败的共同形态（U6完形整体上移一行、陈完形框
 * 跨3-4行、单选含上题选项行/漏选项行、周末卷16 Q4罩标题行）。
 * 不再靠调闸阈值碰运气：成品框按类别吸附到墨迹行带——
 * 完形类一段只罩本空单行带（框内多带时取与框中心最近的带，
 * 平铺填满的相邻行带一律切掉）；选择类一段=题干带+选项带两带
 * （三带去首带=上题选项行，一带补下一带=漏选项行）；
 * 题号重启处首带与次带间有间隙=章节标题带，排除。
 * 无行带/形态不符原样返回，不整页无框。
 */
export async function computePageLineBands (imageBuffer) {
  try {
    const layout = await analyzePageLayout(imageBuffer, { workWidth: 400 })
    const rawB = layout.rawBands?.length ? layout.rawBands : (layout.bands || [])
    const lineH = Math.max(8, layout.lineHeight || 12)
    const maxBandH = Math.max(Math.round(lineH * 6), 120)
    return { bands: rawB.filter(b => (b.bottom - b.top) <= maxBandH), maxSnap: Math.round(lineH * 3) }
  } catch { return { bands: [], maxSnap: 40 } }
}

export function snapBoxesToLineBands (boxes, list, bands = [], opts = {}) {
  const blankShifts = opts.blankShifts || {} // id->stem_head空号-本题空号（+1=段落下一空行，框须上移一带）
  const clean = (bands || []).filter(b => Number.isFinite(b?.top) && Number.isFinite(b?.bottom) && b.bottom > b.top && b.bottom - b.top <= 60)
    .sort((a, b) => a.top - b.top)
  if (!clean.length || !boxes) return boxes
  const present = (list || []).filter(q => boxes[q.id])
  if (present.length < 3) return boxes
  const blankLike = present.filter(q => /__\d+__|_{4,}/.test(String(q?.content || ''))).length // 编号空/长空=语篇空位，单选短空不算
  const englishLike = present.filter(q => { const t = String(q?.content || ''); const latin = (t.match(/[A-Za-z]{2,}/g) || []).length; const cjk = (t.match(/[\u4e00-\u9fff]/g) || []).length; return latin >= 4 && latin * 2 > cjk }).length
  const choiceLike = present.filter(q => /(^|\s)A[.、．)]/.test(String(q?.content || '')) && /(^|\s)B[.、．)]/.test(String(q?.content || ''))).length
  // 单选填空题干也带空位+英文：选项在题干里=选择形态优先（U6/陈完形
  // 选项集中排版不在题干、choiceLike=0，不受影响）
  // 2026-12-27 10:16 点验实锤：陆单选卷 choiceLike=0/englishLike=1/9
  // （选项未进 content、题干短英文词<4），被误判非选择类、两带吸附
  // 没生效，Q6漏选项/Q7Q8框只落选项行。未编号空位（___无数字）+
  // 英文词≥2 多数 = 单选；完形空位带编号 __N__，据此区分不误判。
  const numberedBlank = present.filter(q => /__\d+__/.test(String(q?.content || ''))).length
  const unnumberedBlank = present.filter(q => /_{2,}/.test(String(q?.content || '')) && !/__\d+__/.test(String(q?.content || ''))).length
  const latin2 = present.filter(q => ((String(q?.content || '').match(/[A-Za-z]{2,}/g) || []).length >= 2)).length
  const latin1 = present.filter(q => ((String(q?.content || '').match(/[A-Za-z]{2,}/g) || []).length >= 1)).length
  // 未编号长空单选/完形几何区分（2026-12-27 18:58 health实数）：陆单选
  // 8题content皆长空+英文词≥4被整页认完形，原始段本是完整题干+选项
  // （段高56..103），吸附塌成单行（Q5-Q6只题干、Q7-Q8只选项）；真U6
  // 完形段高21..28只罩本空行。段高≥45多数=题干+选项两带型单选，
  // 不许再认完形；编号空完形（陈）段高不受此限。
  const tallBoxes = present.filter(q => (boxes[q.id]?.height || 0) >= 45).length
  const isChoicePage = choiceLike >= Math.ceil(present.length / 2)
    || (unnumberedBlank >= Math.ceil(present.length / 2) && latin1 >= Math.ceil(present.length / 2)
      && numberedBlank < Math.ceil(present.length / 2)
      && (tallBoxes >= Math.ceil(present.length / 2) || englishLike < Math.ceil(present.length / 2)))
  const isClozePage = !isChoicePage && blankLike >= Math.ceil(present.length / 2) && englishLike >= Math.ceil(present.length / 2)
  const isChoice = isChoicePage
  const isCloze = isClozePage && !isChoice
  const bandsIn = (b) => clean.filter(bd => bd.bottom > b.y + 4 && bd.top < b.y + b.height - 4)
  // 顺序吸附（2026-12-27 10:16 实锤）：单选 Q6 补选项带后，Q7 框顶
  // 仍含 Q6 选项带、Q8 只落选项行——逐题独立吸附选错带。按卷面序
  // 维护上一题吸附后下沿，本题只在下沿之后选带，级联错位一次收口；
  // 完形同理只选上一空带之后的带，防下移吞邻空/错行。
  // 混合页逐题分类（2026-12-27陈第2页实锤：完形7题+选择8题同页，
  // 整页多数判据isCloze=false，完形吸附/碰撞兜底整页没触发，Q13/Q16
  // 下移多轮修不掉）：编号空+英文语篇的题逐题走完形吸附。
  // 空号未编号型（2026-12-27 U6/陈实锤）：content空位是长下划线无__N__，
  // 旧clozeQ全灭→U6整页完形被误判单选两带吸附（框罩上一行+本行）、
  // 陈混合页完形吸附/双上移从未触发。逐题认完形须认本题语篇句本身：
  // 长空+英文词≥4（语篇句）。不得再要求整页englishLike过半——陈第2页
  // 完形7题+选择8题混合页，englishLike至多7/15<过半，整页门槛使
  // clozeCount恒0、Q13/Q16下移多轮够不着（13:04点验实锤，health
  // 陈页1 clozeCount=10/10编号空、U6 clozeCount=8/8整页完形均已认满，
  // 唯混合页未编号型漏认）。陆单选题干短英文词<4不误判，
  // 阅读选择题干无长空不误判，数学填空中文题干英文词<4不误判。
  const clozeQ = (q) => {
    const t = String(q?.content || '')
    const latin = (t.match(/[A-Za-z]{2,}/g) || []).length
    if (/__\d+__/.test(t)) return latin >= 2 || englishLike >= Math.ceil(present.length / 2)
    // 未编号长空：单选页整页不认完形（段高证据见上）；混合页选择题
    // 段高<45仍可能误认，但编号空完形双上移已按编号占比触发（见下），
    // 不再靠选择题是否误认完形决定双上移。
    return !isChoicePage && /_{4,}/.test(t) && latin >= 4 && (boxes[q.id]?.height || 0) < 52
  }
  if (opts.diag) { opts.diag.present = present.length; opts.diag.clozeCount = present.filter(clozeQ).length; opts.diag.isChoice = isChoice; opts.diag.isClozePage = isClozePage; opts.diag.blankLike = blankLike; opts.diag.englishLike = englishLike; opts.diag.numberedBlank = numberedBlank }
  // 逐题锚点证据（2026-12-27 15:03换方法：不再叠形态规则）。
  // 锚点=retryAlign答案行位置，是逐题身份证据；整批锚点系统性偏移时
  // （半数以上落在段顶上方>10，stemTrustSegments同判据）整批不用，
  // 防期末复习3型锚点上拉。锚点可信时：完形选锚点所在带（治中心选带
  // 下移一行）、选择/细框与锚点带取并集（治只题干/只选项/细线）。
  const anchors = normalizeAnchorBoxes(opts.anchorBoxes)
  const anchoredPresent = present.filter(q => Number.isFinite(anchors[q.id]?.y))
  const anchorAbove = anchoredPresent.filter(q => anchors[q.id].y < boxes[q.id].y - 10).length
  const anchorTrust = anchoredPresent.length >= 3 && anchorAbove * 2 < anchoredPresent.length
  if (opts.diag) { opts.diag.anchorTrust = anchorTrust; opts.diag.anchored = anchoredPresent.length }
  const anchorBandOf = (q) => {
    if (!anchorTrust) return null
    const ay = anchors[q.id]?.y
    if (!Number.isFinite(ay)) return null
    // 锚点带落页脚区（≥935）不是答案行（期末复习3 Q15锚点993落996..1000
    // 页边带）：不认锚点带，防完形选带/并集把框拉到页脚。
    const band = clean.find(bd => ay >= bd.top - 6 && ay <= bd.bottom + 6)
      || [...clean].sort((x, y) => Math.abs((x.top + x.bottom) / 2 - ay) - Math.abs((y.top + y.bottom) / 2 - ay))
        .find(bd => Math.abs((bd.top + bd.bottom) / 2 - ay) <= 45) || null
    return band && band.top < 935 ? band : null
  }
  const origTops = Object.fromEntries(present.map(q => [q.id, boxes[q.id].y]))
  const origHeights = present.map(q => boxes[q.id].height).sort((x, y) => x - y)
  const medianBoxH = origHeights[Math.floor(origHeights.length / 2)] || 0
  let prevBottom = -Infinity
  let prevOrigBottom = -Infinity
  let prevOrigHeight = 0
  let prevClozeBand = null // {idx, box} 完形同带碰撞兜底
  present.forEach((q, idx) => {
    const origBottom = boxes[q.id].y + boxes[q.id].height
    const b = boxes[q.id]
    // 完形不带 prevBottom 过滤：一题错位会级联把下一题的本空带滤掉
    // （陈 Q13 型）；中心选带本身防串行。单选/标题类保留顺序约束。
    const inside = clozeQ(q) ? bandsIn(b) : bandsIn(b).filter(bd => bd.bottom > prevBottom + 4) // 合并带(CD+下题题干)top在prevBottom上但bottom在其下，须保留靠钳制排除CD，过滤掉则钳制够不着
    if (!inside.length) {
      // 完形框落在合并大带内（陈Q16型：525..610两空行+手写并一带被
      // ≤60过滤，框525..568罩两空行）：收成合并带顶起的典型行高单行。
      if (clozeQ(q)) {
        const merged = (bands || []).find(bd => bd.bottom - bd.top > 60 && bd.top <= b.y + 8 && bd.bottom >= b.y + b.height - 8)
        if (merged) {
          const hs = clean.map(bd => bd.bottom - bd.top).sort((x, y) => x - y)
          const med = hs[Math.floor(hs.length / 2)] || 24
          b.y = Math.max(0, Math.round(merged.top - 3)); b.height = Math.round(med + 6)
          // 合并带同框碰撞（2026-12-27 18:44 health实数：陈空18/19同落
          // 417..447合并带420..492）：编号空连续同顶必有一空错位，后空
          // 落合并带后首个干净带（493带=空19本行，旧回放Q16回490）。
          // 未编号选择题同顶不走此路，防选择组误移。
          if (prevClozeBand && prevClozeBand.box.y === b.y && /__\d+__/.test(String(q?.content || ''))) {
            const target = clean.find(bd => bd.top > merged.top + 30 && bd.top - merged.top <= 90)
            if (target) { b.y = Math.max(0, Math.round(target.top - 3)); b.height = Math.round(target.bottom + 3) - b.y }
          }
          prevClozeBand = { idx: -1, box: b }
          prevBottom = b.y + b.height; prevOrigBottom = origBottom; return
        }
      }
      if (clozeQ(q) || isChoice) prevBottom = Math.max(prevBottom, b.y + b.height); prevOrigBottom = origBottom; prevOrigHeight = b.height; return
    }
    if (clozeQ(q)) {
      // 顺序选带（2026-12-27 陈子集完形实锤）：按框中心选带时框整体
      // 下移一行就选到下一空行（Q11/Q16），子集页首题无上一题下沿
      // 约束更甚。改选上一题下沿之后、贴近本框上沿的最早一带：
      // 本空行要么在框顶、要么在框顶上方一行内（框下移型），
      // 页眉等远带以 bottom>b.y-45 排除；找不到才退回中心最近带。
      // 选带回退中心最近（2026-12-27 10:41 点验实锤）：fe90d13 顺序
      // 选最早带在平铺高框下选到上一行，U6 Q5-Q8 整体上移两行、
      // 陈 Q4/Q8 由过变错，严格劣于中心法。顺序约束只保留
      // prevBottom 过滤（不选上一题已占带），选带认框中心。
      const center = b.y + b.height / 2
      let band = [...inside].sort((x, y) => Math.abs((x.top + x.bottom) / 2 - center) - Math.abs((y.top + y.bottom) / 2 - center))[0]
      const aBand = anchorBandOf(q) // 锚点带与中心带相邻时认锚点（逐题证据优先于形态）
      if (aBand && Math.abs(aBand.top - band.top) <= 70) band = aBand
      // 空号锚定修正（陈子集页Q11/Q13实锤）：stem_head空号比本题大1=
      // 段实际落在下一空行，单行下移框形态与正确框不可区分，唯空号可判；
      // 选带上移一带（小1则下移一带），无邻带不修正。
      const shift = Number(blankShifts[q.id]) || 0
      // 幂等：量测/评分/读缓存三处吸附同一框，shift 只许应用一次
      // （框上 shiftApplied 标记随缓存保存），否则修正后又上移一带。
      if (shift !== 0 && b.shiftApplied !== shift) {
        const bi = clean.indexOf(band)
        const target = clean[bi - Math.sign(shift)]
        if (target && Math.abs(target.top - band.top) <= 70) { band = target; b.shiftApplied = shift }
      }
      // 合并行带（手写连笔把两行墨迹并成一带，Q13跨两行型）：
      // 带高远超典型行高时下沿收回典型行高，不吞下一行。
      const heights = clean.map(bd => bd.bottom - bd.top).sort((x, y) => x - y)
      const medianH = heights[Math.floor(heights.length / 2)] || 24
      const bandBottom = (band.bottom - band.top > medianH * 1.7 && medianH >= 12)
        ? band.top + medianH + 4 : band.bottom
      b.y = Math.max(0, Math.round(band.top - 3)); b.height = Math.round(bandBottom + 3) - b.y
      // 同带碰撞兜底（陈Q13/Q16实锤：空号证据缺失shift=0、框下移一行与
      // 下一空同选一带）：连续两空同选一带时前空必是下移型（本空行在
      // 上一带），前框上移一带。shift已修正/合并带收行不走此路。
      const bandIdx = clean.indexOf(band)
      if (prevClozeBand && prevClozeBand.idx === bandIdx && bandIdx > 0
        && clean[bandIdx].top - clean[bandIdx - 1].top <= 45) {
        const t = clean[bandIdx - 1]
        prevClozeBand.box.y = Math.max(0, Math.round(t.top - 3))
        prevClozeBand.box.height = Math.round(t.bottom + 3) - prevClozeBand.box.y
      }
      prevClozeBand = { idx: bandIdx, box: b }
      prevBottom = b.y + b.height; prevOrigBottom = origBottom; prevOrigHeight = origBottom - origTops[q.id]
      return
    }
    if (isChoice && !clozeQ(q)) {
      let use = inside
      // 首带已在上一题原框下沿内=上题选项续行（单选Q8含Q7 C/D实锤：
      // prevBottom 约束在吸附序异常时失效时兜底），三带以上才丢首带。
      if (use.length >= 3 && (use[0].bottom <= prevOrigBottom + 4 || use[0].bottom <= prevBottom + 4)) use = use.slice(1) // 首带已在上一题吸附框内=上题选项续行
      if (use.length >= 3) {
        // 选项分两行（A/B行+C/D行）时第三带是选项续行，须并入，
        // 否则 C/D 行被下一题当首带（陆单选 Q8 顶部含 Q7 C/D 实锤）。
        // 判据：第三带完整落在原框内且与第二带间隙紧（下题题干带
        // 只会被平铺边界部分切入、不会完整落在框内）。
        // 题干折两带时选项续行是第四带（陆单选 Q7 漏 C/D 实锤：
        // 只并第三带=AB 行，CD 行被 Q8 含入）。逐带续并：完整落框内
        // 且与上一带间隙紧才并，上限四带。
        let n = 2
        while (n < Math.min(use.length, 4) && use[n].bottom <= b.y + b.height + 4 && use[n].top - use[n - 1].bottom <= 28) n++
        use = use.slice(0, n)
      }
      if (use.length === 1) {
        const next = clean.find(bd => bd.top >= use[0].bottom)
        if (next && next.top - use[0].bottom <= 30) use = [use[0], next]
      }
      // 上题框高离群（陆单选Q7框高259 vs 中位70，平铺罩满）且本题首带
      // 紧贴上题下沿：首带是上题选项续行溢入（Q8含Q7 C/D实锤，行带
      // 合并钳制够不着），丢首带后按一带补下一带收口。
      // 间隙门槛16漏触发（2026-12-27 20:13点验单选Q8仍含Q7 C/D：
      // health实数Q7框560..808、CD带826..842，间隙18）：放宽到24，
      // 上题框高离群（>1.8中位）仍是硬门，正常相邻题不误丢首带。
      if (use.length >= 2 && medianBoxH > 0 && prevOrigHeight > medianBoxH * 1.8 && use[0].top - prevOrigBottom <= 24 && use[0].top >= prevOrigBottom - 4) {
        // 丢掉的首带是上题选项续行，须回填上题下沿（2026-12-27 20:22
        // 点验Q7漏C/D与Q8多含互错：只丢带不回填，CD行两框都不含，
        // 锚点并集又把Q8上沿拉回CD带；回填后顺序钳制以Q7新下沿为准）。
        const prevBox = idx > 0 ? boxes[present[idx - 1].id] : null
        if (prevBox && use[0].bottom + 3 > prevBox.y + prevBox.height) prevBox.height = Math.round(use[0].bottom + 3) - prevBox.y
        use = use.slice(1)
      }
      if (use.length === 1) {
        const next = clean.find(bd => bd.top >= use[0].bottom)
        if (next && next.top - use[0].bottom <= 30) use = [use[0], next]
      }
      if (use.length >= 2) {
        let top = Math.max(0, Math.round(use[0].top - 3))
        // 首带与上题选项续行合并成一带（单选Q8含Q7 C/D实锤）：带丢不掉，
        // 上沿钳到上一题吸附下沿之下，视觉上排除上题选项行。
        if (idx > 0 && Number.isFinite(prevBottom) && top < prevBottom) top = Math.round(prevBottom)
        // 吸附不许把框顶下移>60（2027-01-01勾股卷第2页实锤）：数学填空+
        // 解答混合页被误判单选页，高框内只有页脚/邻题墨迹带，吸附把
        // Q8顶310→423、Q10顶750→935落页脚整批作废。真单选吸附只微调
        // 题干/选项带（顶移小），下移过头=选错带，保留平铺原框。
        // 同理高框（>100，解答题作答区）不许被吸附收窄到原高60%以下
        // （Q9框110→38、180→90，答案锚点全落框外整批作废）。
        const origH = origBottom - origTops[q.id]
        const newH = Math.round(use[use.length - 1].bottom + 3) - top
        // 守卫只认中文题干：真英语单选框顶下移排除上题CD行、收窄含
        // 本题题干+选项是正确吸附（陆单选s8顶237→307），不得误伤。
        const qt = String(q?.content || '')
        const cjk = (qt.match(/[\u4e00-\u9fff]/g) || []).length
        const latin = (qt.match(/[A-Za-z]{2,}/g) || []).length
        const chineseStem = cjk >= 2 && cjk >= latin
        if (!chineseStem || (top - origTops[q.id] <= 60 && !(origH > 100 && newH < origH * 0.6))) { b.y = top; b.height = newH }
      }
      prevBottom = b.y + b.height; prevOrigBottom = origBottom; prevOrigHeight = origBottom - origTops[q.id]
      return
    }
    // 题号重启标题带排除（周末卷16 Q4型）：新大题第1题框内首带与
    // 次带间有间隙，首带是章节标题，上沿落次带上方。
    const prevNo = Number(present[idx - 1]?.question_number), curNo = Number(q.question_number)
    if (idx > 0 && curNo === 1 && prevNo > 1 && inside.length >= 2
      && inside[0].bottom - inside[0].top >= 10 && inside[1].bottom - inside[1].top >= 10
      && inside[1].top - inside[0].bottom >= 2 && inside[0].top <= b.y + 16) {
      b.y = Math.round(inside[1].top - 3); b.height = Math.max(12, Math.round(inside[inside.length - 1].bottom + 3) - b.y)
    }
  })
  // 非完形锚点并集：锚点带在框外（只题干锚点在下/只选项锚点在上/
  // Day03细线锚点在下）时框扩到锚点带，完整题干+选项/题干+答案行。
  // 扩幅封顶180防锚点异常罩整页；完形已认锚点带不走此路。
  if (anchorTrust) {
    for (const q of present) {
      if (clozeQ(q)) continue
      const b = boxes[q.id], aBand = anchorBandOf(q)
      if (!aBand || (!isChoice && b.height >= 16)) continue // 数学平铺框不扩（周末卷16/Day08回归），只治单选完整性与细线
      const top = Math.min(b.y, Math.round(aBand.top - 3))
      const bottom = Math.max(b.y + b.height, Math.round(aBand.bottom + 3))
      if (bottom - top <= 180 && (top < b.y || bottom > b.y + b.height)) { b.y = top; b.height = bottom - top }
    }
  }
  // 单选顺序钳制（2026-12-27 19:40 点验单选Q8上扩含Q7 C/D）：锚点
  // 并集在逐题吸附之后可把上沿重新拉进上一题，吸附内钳制够不着。
  // 选择页按卷面序上沿不得越上一题下沿，越界只收上沿不动车下沿。
  if (isChoice) {
    let prevChoiceBottom = -Infinity
    for (const q of present) {
      if (clozeQ(q)) continue
      const b = boxes[q.id]
      if (b.y < prevChoiceBottom && b.y + b.height > prevChoiceBottom + 20) {
        b.height = Math.round(b.y + b.height - prevChoiceBottom); b.y = Math.round(prevChoiceBottom)
      }
      prevChoiceBottom = Math.max(prevChoiceBottom, b.y + b.height)
    }
  }
  // 完形同顶重复框修复（2026-12-27 19:10 health实数：U6 Q3/Q4同落278、
  // Q6/Q7同落376，原始段本逐行递增，吸附/降级成品同框）：连续完形框
  // 同顶必有一空下移，前框上移一干净带（后框本行不动，不级联下移整批）；
  // 同行双空原框顶相同且带序相同亦只移前框一带，风险限于该对。
  {
    const clozeSeq = present.filter(clozeQ)
    for (let i = 1; i < clozeSeq.length; i++) {
      const prev = boxes[clozeSeq[i - 1].id], cur = boxes[clozeSeq[i].id]
      if (!prev || !cur || Math.abs(prev.y - cur.y) > 2) continue
      const bi = clean.findIndex(bd => Math.abs(bd.top - 3 - prev.y) <= 4)
      const target = bi > 0 ? clean[bi - 1] : null
      if (target && clean[bi].top - target.top <= 45) {
        prev.y = Math.max(0, Math.round(target.top - 3))
        prev.height = Math.round(target.bottom + 3) - prev.y
      }
    }
  }
  // 完形连续框重叠双上移（陈Q13/Q16实锤：Q16框387..421与Q17框
  // 417..447重叠、Q18/Q19框同落525合并带，整批自Q16起下移一行；
  // 同带碰撞只移前空、下一空行带合并时inside为空，兜底够不着）。
  // 连续编号空框重叠且原框顶不同（同行双空正确框顶相同不触发）=
  // 两框都下移一带，各上移一带（含合并带序列）。
  // 冻结恢复b627834行为（2026-12-27 13:32-13:42点验更差：U6全偏上、
  // 陈Q11也败、单选Q8框为Q7 CD、Day03 Q3败）：双上移只许混合页，
  // 撤78a后编号空页扩口径，不再叠新吸附规则。b627时仅陈Q13/Q16败、
  // 其余全过，该残留如实保留待另案，不以扩口径换回归。
  // 双上移门槛（2026-12-27 18:59残留）：陈混合页选择题亦长空+英文被
  // 误认完形，present.some(!clozeQ)恒假、双上移永不触发，Q11/Q13/Q16
  // 下移多轮修不掉。改认编号空部分占比：陈8/15触发；U6编号0或全编号
  // 整页不触发（平铺高框自然重叠防误伤），单选编号0不触发。
  if (present.some(q => !clozeQ(q)) || (numberedBlank >= 3 && numberedBlank < present.length)) {
    const allBands = (bands || []).filter(bd => Number.isFinite(bd?.top) && bd.bottom > bd.top).sort((x, y) => x.top - y.top)
    const clozePresent = present.filter(clozeQ)
    const shifted = new Set()
    const upOne = (q) => {
      if (shifted.has(q.id)) return
      const b = boxes[q.id], center = b.y + b.height / 2
      const band = allBands.filter(bd => bd.top >= b.y - 8 && bd.top <= b.y + b.height)
        .sort((x, y) => Math.abs(x.top - b.y) - Math.abs(y.top - b.y))[0]
        || [...allBands].sort((x, y) => Math.abs((x.top + x.bottom) / 2 - center) - Math.abs((y.top + y.bottom) / 2 - center))[0]
      const target = band && allBands[allBands.indexOf(band) - 1]
      if (target && band.top - target.top <= 70) {
        b.y = Math.max(0, Math.round(target.top - 3))
        b.height = Math.round(target.bottom + 3) - b.y
        shifted.add(q.id)
      }
    }
    for (let i = 1; i < clozePresent.length; i++) {
      const prev = boxes[clozePresent[i - 1].id], cur = boxes[clozePresent[i].id]
      if (cur.y < prev.y + prev.height - 2 && origTops[clozePresent[i].id] !== origTops[clozePresent[i - 1].id]) {
        upOne(clozePresent[i - 1]); upOne(clozePresent[i])
      }
    }
  }
  // 细框无锚点下扩（2026-12-27 15:07点验：Q15回退细条/Day03细线，
  // health锚点实数全0，锚点并集够不着）：非完形框高<16必是塌缩细条，
  // 向下并入紧邻一带（题干带），封顶90防罩邻题；正常框高≥16不触发，
  // U6完形/周末卷16平铺框不走此路。
  for (let qi = 0; qi < present.length; qi++) {
    const q = present[qi]
    if (clozeQ(q) || isChoice) continue
    const b = boxes[q.id]
    if (!b) continue
    // 近页脚框上扩（2026-12-27 18:49点验Q15仍败）：18:45版框顶≥910
    // 高<40漏触发——框落902..927题干下第一带（顶902）或高40..55页脚
    // 条都够不着。放宽顶≥895高<55，上扩含上方50内最近带（合并大带
    // 被clean滤掉时认全带表），封顶高120；正确末题框顶≤874不触发，
    // 周末卷16末题顶701、U6完形/单选不走此路。
    const allBandsThin = (bands || []).filter(bd => Number.isFinite(bd?.top) && bd.bottom > bd.top && bd.bottom - bd.top <= 120).sort((x, y) => x.top - y.top)
    if (b.y >= 895 && b.height < 55) {
      const above = [...allBandsThin].reverse().find(bd => bd.bottom <= b.y + 4 && b.y - bd.bottom <= 50 && bd.top < 935)
      if (above && b.y + b.height - (above.top - 3) <= 120) {
        const bottom = b.y + b.height; b.y = Math.max(0, Math.round(above.top - 3)); b.height = Math.round(bottom) - b.y; continue
      }
    }
    // 细框下扩阈值16→24（Day03 Q3细线高≥16漏触发）：只数学非选择，
    // 下沿不越下一题原框顶，防罩邻题；正常框高≥24不触发。目标带认
    // 全带表：题干带与手写合并成>60大带被clean滤掉时，旧版找不到
    // 紧邻带、细线不扩（18:49点验Day03仍细线）。
    if (b.height >= 24) continue
    const nextQTop = present[qi + 1] ? boxes[present[qi + 1].id]?.y : null
    const next = allBandsThin.find(bd => bd.top >= b.y + b.height - 4 && bd.top - (b.y + b.height) <= 40)
    if (next && next.bottom + 3 - b.y <= 130 && (nextQTop == null || next.bottom + 3 <= nextQTop + 30)) b.height = Math.round(next.bottom + 3) - b.y
  }
  // 并排题纵跨邻行钳制（期末复习3 Q7/Q8 型）：同顶一对的下沿不得
  // 贴到下一对上沿，留 6 间隙，防罩入下一行题干上半。
  const sorted = present.map(q => boxes[q.id]).filter(Boolean).sort((a, b) => a.y - b.y)
  for (const b of sorted) {
    if (!sorted.some(x => x !== b && Math.abs(x.y - b.y) <= 10 && Math.abs((x.left ?? x.x) - (b.left ?? b.x)) > 100)) continue // 只钳并排对，普通平铺不钳
    const nextTop = sorted.map(x => x.y).filter(y => y > b.y + 10).sort((a, c) => a - c)[0]
    if (nextTop != null && b.y + b.height > nextTop - 6 && b.height > 24) b.height = Math.max(20, nextTop - 6 - b.y)
  }
  return boxes
}

/**
 * 语篇框展示口径（2026-12-27 19:19 用户批准）：完形/选词等语篇空位题
 * 不再追求一空一行精确框——连续完形组（≥3 空）在展示层统一框整段
 * 语篇（组内内部框并集，老师点任一空都看到整段+空号大概位置）；
 * 单选/词转/句转/数学保持精确框不动。只作用于回前端的克隆框：
 * 内部框、评分闸、缓存证据仍是逐空行框，整段框不进 partialBoxIssues
 * 高度离群闸（混合页完形整段高 vs 选择题高会被误判吞邻行整批拒绝）。
 * 认完形口径与 snapBoxesToLineBands.clozeQ 同源：编号空+英文，或
 * 未编号长空+英文词≥4 且非单选页（段高≥45 多数=单选两带型不认）。
 * 阅读选择题题干+选项本身可精确框、语篇不在题干内无法定位整段，
 * 保持精确框（不降级成整组题目区，避免误伤单选）。
 */
export function applyPassageBoxPolicy (boxes, list, bands = []) {
  if (!boxes || !list?.length) return boxes
  const present = list.filter(q => boxes[q.id])
  if (present.length < 3) return boxes
  const latinOf = (q) => (String(q?.content || '').match(/[A-Za-z]{2,}/g) || []).length
  const numberedBlank = present.filter(q => /__\d+__/.test(String(q?.content || ''))).length
  const unnumberedBlank = present.filter(q => /_{2,}/.test(String(q?.content || '')) && !/__\d+__/.test(String(q?.content || ''))).length
  const latin2 = present.filter(q => latinOf(q) >= 2).length
  const latin1 = present.filter(q => latinOf(q) >= 1).length
  const tallBoxes = present.filter(q => (boxes[q.id]?.height || 0) >= 45).length
  const choiceLike = present.filter(q => /(^|\s)A[.、．)]/.test(String(q?.content || '')) && /(^|\s)B[.、．)]/.test(String(q?.content || ''))).length
  const englishLike = present.filter(q => { const t = String(q?.content || ''); const latin = latinOf(q); const cjk = (t.match(/[\u4e00-\u9fff]/g) || []).length; return latin >= 4 && latin * 2 > cjk }).length
  const englishPageLike = present.filter(q => { const t = String(q?.content || ''); const latin = latinOf(q); const cjk = (t.match(/[\u4e00-\u9fff]/g) || []).length; return latin >= 1 && cjk === 0 }).length // 短英文单选也认，数学AB/CD+中文不认
  const isChoicePage = choiceLike >= Math.ceil(present.length / 2)
    || (unnumberedBlank >= Math.ceil(present.length / 2) && latin1 >= Math.ceil(present.length / 2)
      && numberedBlank < Math.ceil(present.length / 2)
      && (tallBoxes >= Math.ceil(present.length / 2) || englishLike < Math.ceil(present.length / 2)))
    // 题干无空无选项字样但整页英文+高框=单选两带型（21:25 Q8守卫够不着）；
    // 完形框短（<45）不触发，整段口径不回退。
    || (latin2 >= Math.ceil(present.length / 2) && tallBoxes >= Math.ceil(present.length / 2) && numberedBlank < Math.ceil(present.length / 2))
  const isPassageQ = (q) => {
    if (boxes[q.id]?.passageBox) return false // 已是整段框不二次估界（幂等）
    const t = String(q?.content || '')
    // 题干带 A/B 选项=选择题精确框，绝不并入语篇组（2026-12-27 19:40
    // 点验陈混合页选择题被整段框并入：选择长空+英文误认完形）。
    if (/(^|\s)A[.、．)]/.test(t) && /(^|\s)B[.、．)]/.test(t)) return false
    if (/__\d+__/.test(t)) return latinOf(q) >= 2 || englishLike >= Math.ceil(present.length / 2)
    return !isChoicePage && /_{4,}/.test(t) && latinOf(q) >= 4 && (boxes[q.id]?.height || 0) < 52
  }
  // 整段边界收窄（2026-12-27 19:40 点验：陈整段截篇首+多含下一大题、
  // U6 整段多含下一大题）：不再取内部框并集——末空框下探选项区/下一
  // 大题时并集下沿跟着罩进去，首空框在篇首下方时上沿截断篇首。
  // 改按组首/尾空框顶+组内行距估界：上沿=首空顶上扩约1.5行距含篇首，
  // 下沿=尾空顶下扩约2.2行距；再以组前后邻题框钳制（不越上一题下沿、
  // 不罩下一题上沿），邻题不在清单时行距估界兜底。
  let group = []
  let groupStart = -1
  const flush = (endIdx) => {
    // 相邻两大题语篇空在清单里连续会被并成一组（2026-12-27 19:55
    // 点验 U6 I+II、陈 IV+V 整段罩下一大题）：篇内空距约一行距，
    // 跨大题隔着选项区/词框/标题，空距明显更大——按大空距切段，
    // 每段各自整段框。切错段内大空距也只是分段框，仍是大概位置。
    if (group.length >= 3) {
      const allTops = group.map(q => boxes[q.id].y)
      const allDiffs = allTops.slice(1).map((y, i) => y - allTops[i]).filter(d => d >= 12 && d <= 80).sort((a, b) => a - b)
      const medSpacing = allDiffs.length ? allDiffs[Math.floor(allDiffs.length / 2)] : 28
      // 阈值60误切篇内大空距（2026-12-27 20:04点验U6：空8顶376→空9顶468
      // 空距92，I篇被切成1-8段整段截断、9-10段<3空丢弃；跨大题空10顶498
      // →II空11顶798空距300）。篇内段落/框偏空距可达~90，跨大题隔选项区
      // +标题通常>150，阈值抬到120/4倍行距。
      const gapLimit = Math.min(135, Math.max(90, medSpacing * 4)) // 封顶135：陈篇内空距122不切（08:47切成前/后半实锤），跨大题149仍切；medSpacing43时4倍172罩下一大题
      // 空距单判据不够（2026-12-27 20:13点验：阈值120后陈IV整段回退
      // 罩V，跨大题空距落在60..120与U6篇内92重叠）：跨大题常换空号
      // 形态（完形编号空__14__→选词/填句未编号长空），形态变化且空距
      // >60即切；同形态篇内大空距不切，跨大题大空距>120仍切。
      const blankKind = (q) => /__\d+__/.test(String(q?.content || '')) ? 'n' : 'u'
      const segments = []
      let seg = [group[0]], segStart = groupStart
      for (let i = 1; i < group.length; i++) {
        const gap = allTops[i] - allTops[i - 1]
        if (gap > gapLimit || (gap > 50 && blankKind(group[i]) !== blankKind(group[i - 1]))) { segments.push([seg, segStart, groupStart + i]); seg = []; segStart = groupStart + i }
        seg.push(group[i])
      }
      segments.push([seg, segStart, endIdx])
      for (const [segGroup, segStartIdx, segEndIdx] of segments) {
      if (segGroup.length < 3) continue
      const group = segGroup
      const groupStart = segStartIdx
      const endIdx = segEndIdx
      const tops = group.map(q => boxes[q.id].y)
      const sortedTops = [...tops].sort((a, b) => a - b)
      const diffs = sortedTops.slice(1).map((y, i) => y - sortedTops[i]).filter(d => d >= 12 && d <= 80).sort((a, b) => a - b)
      const spacing = diffs.length ? diffs[Math.floor(diffs.length / 2)] : 28
      // 首尾认极值不认清单序（个别空框顶塌缩/清单序乱时末空顶偏小，
      // 整段下界跟着截断漏尾）。
      const firstTop = sortedTops[0], lastTop = sortedTops[sortedTops.length - 1]
      const lastBottom = Math.max(...group.map(q => boxes[q.id].y + (boxes[q.id].height || spacing)))
      const prevQ0 = list.slice(0, groupStart).reverse().find(q => boxes[q.id])
      // 首段无前题钳制时上沿多扩含大题说明+词框（09:10陈IV顶232切说明/词框带154..235）；有前题仍1.5行距防罩上一大题
      let top = firstTop - (prevQ0 ? Math.min(70, Math.max(24, spacing * 1.5)) : Math.min(135, Math.max(70, spacing * 4)))
      if (!prevQ0) top = Math.max(top, 120) // 扩顶不罩页眉区
      // 下界再收（2026-12-27 19:47 点验整段仍罩下一大题）：2.2 倍行距
      // 估界在行距 25–30 时下探 55–66，下一大题标题就在这段里。下沿
      // 只认末空行本身+小空隙（语篇尾句漏一截可接受，大概位置口径），
      // 末空框下探时以 1.25 倍行距封顶，绝不罩下一大题。
      let bottom = Math.min(lastBottom + 6, lastTop + Math.max(34, spacing * 1.25))
      bottom = Math.max(bottom, Math.min(lastBottom, lastTop + spacing))
      const prevQ = list.slice(0, groupStart).reverse().find(q => boxes[q.id])
      const nextQ = list.slice(endIdx).find(q => boxes[q.id])
      if (prevQ) top = Math.max(top, boxes[prevQ.id].y + boxes[prevQ.id].height + 2)
      // 说明/词框行带在估界顶上方被切（09:27陈英文说明首行105..143在顶152外、
      // U6 II词框带657..747在顶744外）：贴顶的大行带整带纳入，带顶须≥100防罩页眉、
      // 且在上一段下沿下方防罩上一大题。
      const headBand = [...(bands || [])].filter(bd => bd.top >= 100 && bd.bottom - bd.top >= 30 && bd.top < top - 30 && bd.bottom >= top - 15 && (!prevQ || bd.top > boxes[prevQ.id].y + boxes[prevQ.id].height + 2)).sort((a, c) => c.top - a.top)[0]
      if (headBand) {
        top = Math.max(prevQ ? boxes[prevQ.id].y + boxes[prevQ.id].height + 2 : 100, headBand.top - 2)
        // 说明带上方紧贴上一大题选项行带时顶边压其底边也算罩入（09:52陈IV顶103
        // 压选项带60..103底边）：顶界钳到上一行带底边下方、说明带顶上方。
        const aboveBand = [...(bands || [])].filter(bd => bd.bottom <= headBand.top && bd !== headBand).sort((a, c) => c.bottom - a.bottom)[0]
        if (aboveBand) top = Math.min(headBand.top, Math.max(top, aboveBand.bottom + 2))
      }
      // 集中选项区纳入整段（2026-12-27 20:22点验U6漏(7)-(10)选项尾：
      // 末空顶498→II首空顶798空距300，中间是本大题集中选项区+II标题/
      // 篇首；空距>180才扩，下沿停在下一大题首空顶上方120含选项尾、
      // 不罩II（上方90实测含II标题+中文说明行，2026-12-27 20:33点验）。
      // 陈IV→V空距约117（无集中选项区）不扩，整段不回退。
      if (nextQ && boxes[nextQ.id].y - lastTop > 180) bottom = Math.max(bottom, boxes[nextQ.id].y - 140)
      // 子集清单无下一大题时末空框下探会罩标题（20:43点验仍含II标题）：整段下沿封顶末空顶+160
      bottom = Math.min(bottom, lastTop + 160)
      if (nextQ && boxes[nextQ.id].y > lastTop) bottom = Math.min(bottom, boxes[nextQ.id].y - 2)
      top = Math.round(Math.max(0, Math.min(top, firstTop)))
      bottom = Math.round(Math.max(bottom, top + spacing))
      const left = Math.min(40, ...group.map(q => boxes[q.id].left ?? boxes[q.id].x ?? 60)) // 整段左右各扩：09:27陈右沿960切词尾、U6左沿60切手写题号
      const right = Math.max(985, ...group.map(q => boxes[q.id].right ?? ((boxes[q.id].x ?? 60) + (boxes[q.id].width ?? 900))))
      const assignSeg = (q) => {
        const b = boxes[q.id]
        b.y = Math.round(top); b.height = Math.round(bottom - top)
        b.left = Math.round(left); b.right = Math.round(right)
        if (Number.isFinite(b.x)) b.x = Math.round(left)
        if (Number.isFinite(b.width)) b.width = Math.round(right - left)
        b.passageBox = true
      }
      for (const q of group) assignSeg(q)
      }
    }
    group = []; groupStart = -1
  }
  list.forEach((q, i) => {
    if (boxes[q.id] && isPassageQ(q)) { if (!group.length) groupStart = i; group.push(q); return }
    // 段内漏认空桥接（2026-12-27 20:13点验U6 Q6截断、Q5/Q7/Q8整段
    // 过）：个别空因题干带选项字样/框高≥52被isPassageQ排除，组被
    // 切断、该空内部框截断与同段整段框不一致。前后同形态语篇空夹着、
    // 框顶在前后空顶之间的空位英文题同属本段，桥接并组；陈混合页
    // 选择题前后形态不同（编号完形→未编号填句）不桥接，精确框不动。
    if (group.length && boxes[q.id] && /_{2,}/.test(String(q?.content || '')) && latinOf(q) >= 2) {
      const prev = group[group.length - 1]
      const next = list.slice(i + 1).find(x => boxes[x.id] && isPassageQ(x))
      const kind = (x) => /__\d+__/.test(String(x?.content || '')) ? 'n' : 'u'
      if (next && kind(prev) === kind(next)
        && boxes[q.id].y > boxes[prev.id].y && boxes[q.id].y < boxes[next.id].y) { group.push(q); return }
    }
    flush(i)
  })
  flush(list.length)
  // 展示层顺序守卫（2026-12-27 19:47 点验：单选Q8上扩、Day03错位在
  // 缓存/无行带路径够不着吸附内钳制）：本函数三路展示全过，在此收口。
  // 同列才守卫（左右并排题横向不重叠不误钳）；幂等，二次打开不变。
  const xOverlap = (a, b) => {
    const al = a.left ?? a.x ?? 60, ar = a.right ?? ((a.x ?? 60) + (a.width ?? 900))
    const bl = b.left ?? b.x ?? 60, br = b.right ?? ((b.x ?? 60) + (b.width ?? 900))
    return Math.min(ar, br) - Math.max(al, bl) > Math.min(ar - al, br - bl) * 0.5
  }
  {
    // 不以 isChoicePage 为门：单选题干可能不带空/选项字样、判定为假时
    // Q8 上扩守卫够不着（2026-12-27 19:55 点验）。同列重叠钳制对
    // 数学平铺框不触发（上沿=上一题下沿），并排题横向不重叠不误钳。
    // 不按清单序追prev（题号重启/子集序下prev未必是上一题），逐框找
    // 同列、上方、底边伸进本框的邻框取最深底边钳制；下沿只须越过
    // 邻框底边（旧+20门槛在Q8框高小、重叠约一行时够不着，20:04点验
    // 单选Q8仍含Q7 C/D）。并排同顶不触发（邻框顶须严格在上方）。
    const heights = present.map(q => boxes[q.id].height || 0).sort((a, b) => a - b)
    const medianH = heights[Math.floor(heights.length / 2)] || 0
    const origH = new Map(present.map(q => [q.id, boxes[q.id].height || 0])) // 守卫钳上题后其框高变小，离群判定须认原始高
    for (const q of present) {
      const b = boxes[q.id]
      if (b.passageBox) continue
      let clampTop = null, extendBox = null
      for (const oq of present) {
        if (oq === q) continue
        const o = boxes[oq.id]
        if (o.passageBox || o.y >= b.y || !xOverlap(o, b)) continue
        // 守卫只治英语单选C/D串行（20:51点验数学Q7-Q9/周末卷16Q5被钳成细条）：
        // 数学题干中文无英文证据不钳，保数学精确框。
        const engPair=(latinOf(oq)>=1&&latinOf(q)>=1&&/_{2,}/.test(String(oq.content||''))&&/_{2,}/.test(String(q.content||'')))||englishLike>=Math.ceil(present.length/2)||/(^|\s)[AB][.、．)]/.test(String(oq.content||''))||/(^|\s)[AB][.、．)]/.test(String(q.content||''))
        if(!engPair){
          // Day03数学上沿串上题手写：单栏页小重叠钳到上题下沿；并排页
          // 全宽框横向重叠是假象不钳，钳后成细条也不钳（保数学精确框）。
          const oBottom0=o.y+o.height, remain=b.y+b.height-oBottom0
          const sideBySidePage=present.some((x,i)=>present.some((y,j)=>j>i&&Math.abs(boxes[x.id].y-boxes[y.id].y)<=10&&Math.abs((boxes[x.id].left??boxes[x.id].x??60)-(boxes[y.id].left??boxes[y.id].x??60))>100))
          if(!sideBySidePage&&oBottom0-b.y>=6&&oBottom0-b.y<=75&&remain>=b.height*0.45&&(remain>=36||oBottom0-b.y<=12)) clampTop=Math.max(clampTop??0,oBottom0) // Day03手写串入多轮未钳（21:55点验）：重叠6..75
          continue
        }
        const oBottom = o.y + o.height
        if (oBottom - b.y >= 12 && oBottom < b.y + b.height - 8) clampTop = Math.max(clampTop ?? 0, oBottom)
        // 缓存路径无行带吸附（2026-12-27 20:33点验Q8仍含Q7 C/D）：
        // 上题框高离群且下沿紧贴本题上沿上方时，C/D续行带落在间隙+
        // 本题框顶（Q7下沿808、CD带826..842、Q8顶823），回填上题
        // 下沿到续行带底、本题上沿钳到该处，CD只归上题。
        // 吸附已正确时 Q7下沿845、Q8顶854，oBottom+37=882会把Q8自身题干
        // 误当续行钳掉（离线回放实锤）：本题顶已在上题下沿下方时，续行带
        // 须贴本题框顶（钳移≤24，实数823→845）；本题顶与上题重叠时续行
        // 带在上题下沿下方，钳移可达45。两形态分开判，正确框不误钳。
        else if (medianH > 0 && (origH.get(oq.id) || o.height) > medianH * 1.4 && b.y - oBottom >= -20 && b.y - oBottom <= 40 && b.y < 875 // 顶已880离C/D不许续行钳再下移，二次不漂移
          && oBottom + 37 > b.y && oBottom + 37 - b.y <= (b.y < oBottom ? 45 : 24) && oBottom + 37 < b.y + b.height - 8
          && (clampTop == null || oBottom + 37 > clampTop)) { clampTop = oBottom + 37; extendBox = o }
      }
      if (clampTop != null) {
        if (extendBox && clampTop > extendBox.y + extendBox.height) extendBox.height = Math.round(clampTop - extendBox.y)
        b.height = Math.round(b.y + b.height - clampTop)
        b.y = Math.round(clampTop)
        // 钳上沿后框高明显小于同页中位=下沿原本截在题干（21:03点验Q8
        // 845..889漏自身选项891..917）：下沿补到中位高、封顶下一题上沿。
        // 吸附已回填上题下沿时走重叠钳制分支（extendBox为空）同样须补，
        // 否则Q8只排除C/D仍漏自身选项（21:07点验仍上移一行）。
        if (medianH > 0 && b.height < medianH * 0.85) {
          const nextTop = Math.min(...present.filter(oq => oq !== q && boxes[oq.id].y > b.y && xOverlap(boxes[oq.id], b)).map(oq => boxes[oq.id].y), 1000)
          // 末题无下一题顶（21:33点验Q8是本页末题，旧补齐只认55内近邻题顶、
          // 永不触发，选项带一直在框外）：按中位高估下沿封顶932。
          const wantBottom = nextTop < 1000
            ? (nextTop - (b.y + b.height) <= 55 ? nextTop : b.y + b.height)
            : (b.y + b.height >= 860 ? Math.min(932, b.y + Math.ceil(medianH * 1.15)) : b.y + b.height)
          if (wantBottom > b.y + b.height) b.height = Math.round(wantBottom - b.y)
        }
      } else if (isChoicePage && medianH > 0 && b.height <= medianH * 1.25) {
        // 单选几何兜底（21:25点验Q8仍含Q7 C/D漏自身选项）：题干形态
        // 证据不足/上题高未达1.4倍离群时守卫不触发。错位框的几何签名
        // 是下沿与下一题顶之间留着一整行选项空隙（889→920），正确框
        // 下沿贴下一题顶（920→920）不触发。据此整体下移一行：上沿落
        // 上题下沿+37（C/D带后），下沿补到下一题顶（含自身选项）。
        const prev = present.filter(oq => oq !== q && !boxes[oq.id].passageBox && boxes[oq.id].y < b.y && xOverlap(boxes[oq.id], b))
          .sort((a, c) => (boxes[c.id].y + boxes[c.id].height) - (boxes[a.id].y + boxes[a.id].height))[0]
        const rawNextTop = Math.min(...present.filter(oq => oq !== q && boxes[oq.id].y > b.y && xOverlap(boxes[oq.id], b)).map(oq => boxes[oq.id].y), 1000)
        if (prev) {
          const o = boxes[prev.id], oBottom = o.y + o.height
          // 上题下沿已含C/D带（845）时本题顶在下沿+9；未含（808）时在+37。
          const targetTop = oBottom > b.y + 12 ? oBottom + 9 : oBottom + 37
          const shift = targetTop - b.y
          // 末题无下一题顶：以中位高估目标下沿，错位签名仍是下沿下方留选项空隙
          const nextTop = rawNextTop < 1000 ? rawNextTop : (b.y + b.height >= 860 ? Math.min(932, targetTop + Math.ceil(medianH * 1.15)) : b.y + b.height)
          const bottomGap = nextTop - (b.y + b.height)
          if ((origH.get(prev.id) || o.height) > medianH * 1.15 && b.y - oBottom >= -45 && b.y - oBottom <= 40
            && shift >= 12 && shift <= 62 && bottomGap >= 20 && bottomGap <= 75) {
            if (targetTop > oBottom + 9) o.height = Math.round(targetTop - o.y)
            b.y = Math.round(targetTop)
            b.height = Math.round(nextTop - b.y)
          }
        }
      }
    }
  }
  {
    // 数学框下沿串邻题（21:25点验期末复习3 Q9罩Q11/Q12、Q10含Q11行、
    // Q15细条在题干下方）：并排/单栏数学框下沿越过下一行题顶一截即
    // 钳到下一行顶上方；末题细条与上一题之间留着题干空隙则上扩含题干。
    // 英语选择不走（Q7下沿含C/D本就越过Q8错位顶，钳了丢选项）。
    for (const q of present) {
      const b = boxes[q.id]
      // 数学题干含AB/CD等拉丁记号，latin>=2会把数学误跳过钳制（21:33
      // 点验Q9/Q10/Q15/Day03多轮修不掉）：只跳真英文语篇题。数学填空未编号空多会误判单选页（22:07点验Q15上扩被跳过），只认选项字样/真英文多数。
      const cjkQ = (String(q?.content || '').match(/[\u4e00-\u9fff]/g) || []).length
      const footerStrip = b.y >= 925 && b.height <= 36 // 页脚细条签名不被英文/单选门跳过（22:15点验Q15仍930..954：题干纯公式无中文被门挡）
      if (!footerStrip && (b.passageBox || (isChoicePage && (choiceLike >= Math.ceil(present.length / 2) || englishPageLike >= Math.ceil(present.length / 2))) || (latinOf(q) >= 2 && cjkQ === 0) || (latinOf(q) >= 4 && latinOf(q) * 2 > cjkQ))) continue // 真单选/纯英文题下沿含选项贴下一题顶，数学钳会切选项；数学AB/CD记号有中文不跳（21:55回归实锤）
      const prevBottom0 = Math.max(...present.filter(oq => oq !== q && boxes[oq.id].y < b.y - 10 && xOverlap(boxes[oq.id], b)).map(oq => boxes[oq.id].y + boxes[oq.id].height), 0)
      if (b.height > 75 && prevBottom0 > b.y + 6 && prevBottom0 - b.y <= 60 && b.y + b.height - prevBottom0 >= 24) { // 只钳过高框，正常数学框重叠不动（细条回退教训）
        b.height = Math.round(b.y + b.height - prevBottom0 - 2); b.y = Math.round(prevBottom0 + 2)
      }
      const nextTop = Math.min(...present.filter(oq => oq !== q && boxes[oq.id].y > b.y + 10 && xOverlap(boxes[oq.id], b)).map(oq => boxes[oq.id].y), 1000)
      // 只钳真罩进下一行的下沿（越过下一题顶2以上）；下沿恰贴下一题顶
      // 是平铺分界本身，钳掉6会切本题末行（2026-12-28 00:00点验单选
      // a279901e Q8 845..920被钳成845..914，自身选项带891..917被切）。
      if (nextTop < 1000 && b.y + b.height > nextTop + 2 && nextTop - 6 - b.y >= 24) {
        b.height = Math.round(nextTop - 6 - b.y)
      }
      // 并排填空过高框收高（2026-12-28 00:00点验期末复习3 Q9/Q10）：
      // 段上沿是模型按题号行定的印刷行顶（原始段692..720），手写在
      // 印刷行下方。旧口径把上沿下移收高（692→712→724→725）方向反了，
      // 框落到印刷行下方的手写/下一行区、印刷9/10行在框外上方。
      // 收高只收下沿、上沿不动：Q9/Q10 692..774→692..712，Q7/Q8
      // 660..686→660..680 不变。不动全宽大题/选择题（上方已跳真英文）。
      const bw=(b.right??960)-(b.left??60)
      if (bw<600 && b.height>75 && nextTop<1000 && b.y+b.height>=nextTop-12) {
        b.height = 62
      }
      if (bw<600 && b.height>20 && nextTop<1000 && b.y+b.height>=nextTop-32) { const oneLine=present.some(oq=>oq!==q&&((boxes[oq.id].right??960)-(boxes[oq.id].left??60))<600&&boxes[oq.id].y<=b.y&&boxes[oq.id].height>=20&&boxes[oq.id].height<=32); b.height = oneLine ? (b.height<=32 ? 26 : 20) : Math.min(b.height, 40) } // 并排单行原高26收20成细线压标题行（04:35期末Q7），单行保26；过高框仍收20防罩手写
      if (b.y >= 895 && b.height < 36) {
        const prevBottom = Math.max(...present.filter(oq => oq !== q && boxes[oq.id].y < b.y && xOverlap(boxes[oq.id], b)).map(oq => boxes[oq.id].y + boxes[oq.id].height), 0)
        // Q15实数930..960、Q13下沿930贴住：prevBottom门把上扩挡死，
        // 题干带874..901在上方。页脚细条签名（顶≥925高≤36）直接上扩55，
        // 与邻框重叠也认本题题干优先，封顶912不含页脚。
        if ((prevBottom > 0 && b.y - prevBottom >= 10) || b.y >= 925) {
          const bottom = Math.min(b.y + b.height, 912)
          b.y = Math.round(b.y >= 925 ? b.y - 55 : Math.max(prevBottom + 2, b.y - 55))
          b.height = Math.round(bottom - b.y)
        }
      }
    }
  }
  {
    // 数学细框错位（Day03 Q3 细条在题干上方）：下沿扩到下一题上沿前，
    // 含题干+演算区；下一题同顶（并排）/距离过远不扩，防罩邻题。
    for (let i = 0; i < present.length - 1; i++) {
      const b = boxes[present[i].id], next = boxes[present[i + 1].id]
      if (b.passageBox || b.height >= 24 || ((b.right??960)-(b.left??60))<600) continue // 并排半栏收高后不被细框扩高撑回（22:47 Q10）
      if (xOverlap(b, next) && next.y - b.y >= 36 && next.y - b.y <= 140) {
        b.height = Math.round(next.y - 6 - b.y)
      }
    }
  }
  {
    // 上沿贴上一题下沿的视觉串行（22:26点验：单选Q8框864..962、CD带
    // 835..859、题干867起，画面仍读作含CD；Day03 Q3框467..493、上题
    // 下沿461、手写带460..465、题干469起）：框顶与同列上一题下沿间隙
    // <8时下移到下沿+8，贴本题题干带、不贴上一行。并排同顶/整段不动，
    // 下移后高度不足24不移（保细框含题干）。
    const medianBoxH = [...present.map(q => boxes[q.id].height || 0)].sort((a, b) => a - b)[Math.floor(present.length / 2)] || 0
    for (const q of present) {
      const b = boxes[q.id]
      if (b.passageBox) continue
      if (present.some(oq => oq !== q && Math.abs(boxes[oq.id].y - b.y) <= 10)) continue // 并排同顶行不移
      let prevBottom = 0, prevHeight = 0
      for (const oq of present) {
        if (oq === q || boxes[oq.id].passageBox || boxes[oq.id].y >= b.y || !xOverlap(boxes[oq.id], b)) continue
        const ob = boxes[oq.id].y + boxes[oq.id].height
        if (ob > prevBottom) { prevBottom = ob; prevHeight = boxes[oq.id].height || 0 }
      }
      const gapWant = (medianBoxH > 0 && prevHeight > medianBoxH * 2.2) ? 9 : (b.height >= 90 ? (b.y + b.height >= 950 ? 18 : 8) : 10) // 05:00点验：e189 Q8顶870离C/D带859共11画面仍含C/D，贴页底高框拉18→880离带21；非贴页底高框保持8防切题干，Day03小框10不变
      // 高框门槛90漏掉a279 Q8（高75、上题Q7高285离群、框顶845贴Q7下沿、
      // 离C/D带826..842仅3，画面读作含C/D）：上题框高离群时高≥60也治；
      // 上题不离群不治（e189 Q7高62、上题高62，框顶800即题干带799起，
      // 下移会切题干）。只许下移不许上移，防间隙已足时反向漂移。
      const tallEnough = (b.height >= 90 && b.height <= 110 && prevHeight >= medianBoxH && prevHeight <= medianBoxH * 1.2) || (b.height <= 30 && prevHeight <= 40) || (b.height >= 60 && medianBoxH > 0 && prevHeight > medianBoxH * 2.2) // 小框只治上题同为小行（Day03上题高34）；上题高66的a279末小题不移防二次漂移
      // 下移不许越过本题题干带顶（2026-12-28点验：Q8顶被拉到880、题干带
      // 867..923被切，Q7下沿862含C/D带835..859本无误）：以prevBottom之后
      // 第一行带顶-2为上限，间隙凑不满也不切题干。
      const stemBand = (bands || []).filter(band => Number.isFinite(band?.top)).sort((a, b) => a.top - b.top).find(band => band.top >= prevBottom)
      const gapTop = (choiceLike >= Math.ceil(present.length / 2) || englishPageLike >= Math.ceil(present.length / 2)) ? prevBottom + gapWant : (stemBand ? Math.min(prevBottom + gapWant, stemBand.top - 2) : prevBottom + gapWant) // 单选顶865贴题干带867画面读作含C/D（08:11点验），间隙18顶880曾20/20过；数学仍认题干带上限防切题干
      if (prevBottom > 0 && b.y - prevBottom >= 0 && b.y - prevBottom < gapWant && tallEnough
        && gapTop > b.y && b.y + b.height - gapTop >= (b.height <= 30 ? 15 : 24)) {
        b.height = Math.round(b.y + b.height - gapTop); b.y = Math.round(gapTop)
      }
    }
  }
  // 微内缩已删（2026-12-28 00:00点验三处仍错）：内缩切题干顶
  // （Day03 469→472切题干带469..486、Q9/Q10 724..744→725..743），
  // 且单栏小框内缩二次不幂等（a279 Q9 923→926逐轮漂移）。框边与
  // 坐标一致靠前端box-sizing:border-box+内阴影，不靠坐标内缩凑。
  // 页脚封顶（20:43点验Q15框底含页脚空白）：近页脚题下沿不越912（932仍含页脚行）
  for (const q of present) { const b=boxes[q.id]; if (!(choiceLike >= Math.ceil(present.length / 2) || englishPageLike >= Math.ceil(present.length / 2)) && !b.passageBox && b.y>=820 && b.y+b.height>925) b.height=Math.max(24,912-b.y) } // 单选末题选项贴页脚不封（Q8下沿920）；数学填空误判单选页不豁免
  // Q15下沿912仍罩页脚行（02:41点验含“第1页，共4页”，题干带874..901）：近页脚单行框下沿封904贴题干，不动高框演算区
  const hasSideBySide = present.some(q => present.some(oq => oq !== q && Math.abs(boxes[oq.id].y - boxes[q.id].y) <= 10 && (boxes[oq.id].left ?? 60) !== (boxes[q.id].left ?? 60))) // 并排填空页才封，单选末题选项贴页脚不封
  for (const q of present) { const b=boxes[q.id]; if (hasSideBySide && !(choiceLike >= Math.ceil(present.length / 2) || englishPageLike >= Math.ceil(present.length / 2)) && !b.passageBox && b.y>=840 && b.height<=70 && b.y+b.height>904) b.height=Math.max(12,904-b.y) }
  // 展示层错框就地修（2026-12-28 08:11点验，snap16重测新框）：不靠整批作废
  // 重测（重测方差大、旧卷无框循环），缓存/实测两路展示都过此处。
  for (const q of present) {
    const b = boxes[q.id]
    if (b.passageBox) continue
    // 无并排伙伴右半框整宽化（周末卷15 Q22漏「22.计算」）：左沿拉回60
    const bl = b.left ?? b.x ?? 60, bw0 = (b.right ?? 960) - bl
    if (bl >= 430 && bw0 <= 520 && !present.some(oq => oq !== q && Math.abs(boxes[oq.id].y - b.y) <= 10 && ((boxes[oq.id].left ?? boxes[oq.id].x ?? 60) < 430))) {
      b.left = 60; if (b.x != null) b.x = 60; if (b.width != null) b.width = (b.right ?? 960) - 60
    }
    // 页眉框上沿下移（周末卷15 Q7框60..201含页眉切题干）：顶<75且高>90，
    // 下移到顶下方第一条实质行带顶-3（页眉带在顶上方/紧贴顶不认）
    if (b.y < 75 && b.height > 60 && (bands || []).length) { // 期中复习7 Q10 38..115高77同型
      const stem = [...bands].filter(bd => bd.top > b.y + 25 && bd.top < b.y + b.height - 30).sort((a, c) => a.top - c.top)[0]
      if (stem) { const bottom = b.y + b.height; b.y = Math.max(0, Math.round(stem.top - 3)); b.height = Math.round(bottom) - b.y }
    }
    // 并排页全宽填空框收高（期末复习3 Q9/Q10重测成全宽高框罩Q11行）：
    // 本页有并排对、本题填空短题干、框高>55且下沿贴下一行顶，收26
    const bw = (b.right ?? 960) - (b.left ?? 60)
    if (hasSideBySide && bw >= 600 && b.y >= 600 && b.height > 55 && /_{2,}|填空/.test(String(q?.content || ''))) {
      const nextTop = Math.min(...present.filter(oq => oq !== q && boxes[oq.id].y > b.y + 10).map(oq => boxes[oq.id].y), 1000)
      if (nextTop < 1000 && b.y + b.height >= nextTop - 12) b.height = 26
    }
  }
  // 并排填空行高统一（08:47期末复习3：Q7/Q8高26细条、Q9/Q10高88罩下一行）：
  // 同顶半栏对，填空高框收26贴印刷行；单行26扩到下一行顶（封顶32）含题干。
  for (const q of present) {
    const b = boxes[q.id]; if (b.passageBox) continue
    const bw2 = (b.right ?? 960) - (b.left ?? 60)
    const pair = present.some(oq => oq !== q && Math.abs(boxes[oq.id].y - b.y) <= 10 && Math.abs((boxes[oq.id].left ?? 60) - (b.left ?? 60)) > 100)
    if (!pair || bw2 >= 600) continue
    if (b.height > 55 && /_{2,}|填空/.test(String(q?.content || ''))) b.height = 26
    else if (b.height === 26) { const nt = Math.min(...present.filter(oq => boxes[oq.id].y > b.y + 10).map(oq => boxes[oq.id].y), 1000); if (nt < 1000 && nt - b.y >= 28 && nt - b.y <= 40) b.height = Math.min(32, nt - b.y) }
  }
  // 单选相邻高框下沿贴C/D带底（08:47 a279 Q7 560..845截C/D带826..842、
  // Q8 845..920）：上题下沿扩17含C/D，本题顶下移35离带含自身题干/选项。
  if (choiceLike >= Math.ceil(present.length / 2) || englishPageLike >= Math.ceil(present.length / 2)) {
    for (let i = 1; i < present.length; i++) {
      const prev = boxes[present[i - 1].id], cur = boxes[present[i].id]
      const pb = prev.y + prev.height
      if (!prev.passageBox && !cur.passageBox && prev.height > 150 && cur.height >= 55 && cur.y - pb >= -2 && cur.y - pb <= 18 && cur.y + cur.height >= 920) {
        const ext = pb < 830 ? 37 : 17, target = pb + (pb < 830 ? 72 : 35); prev.height += ext; cur.height -= (target - cur.y); cur.y = target // 上题下沿未含C/D（808）先扩37含带再离35
      } else if (!prev.passageBox && !cur.passageBox && cur.y >= 860 && cur.y - pb > 12 && cur.y - pb <= 30 && cur.y + cur.height >= 920) {
        prev.height += (cur.y - 12) - pb // e189 Q7下沿862离C/D带底859仅3画面读作截断，扩到868含稳；Q8顶880不动
      }
    }
  }
  // 并排右栏左沿恰在分栏线500时含左栏手写尾部（04:00点验期末复习3 Q8
  // 左沿侵入Q7列）：右栏左沿内缩15。只认恰500，二次运行515不漂移。
  for (const q of present) { const b=boxes[q.id]; if (!b.passageBox && (b.left??b.x)===500 && present.some(oq=>oq!==q&&Math.abs(boxes[oq.id].y-b.y)<=10&&(boxes[oq.id].left??60)<500)) { b.left=515; if (b.x!=null) b.x=515; if (b.width!=null) b.width=Math.max(24,(b.right??960)-515) } }
  // 并排数学框下沿切手写（09:27期末复习3 Q7 660..692过扁、Q15 884..904切手写图形）：
  // 题干完整但下沿贴手写，末尾小扩6/4含手写上部，不罩下一行题干（下一行顶在692、扩6只到698手写区）。
  for (const q of present) { const b=boxes[q.id]; if (b.passageBox || !hasSideBySide) continue; const bw3=(b.right??960)-(b.left??60); if (bw3<600 && b.height===32) b.height+=6; else if (b.y>=840 && b.height<=32 && b.y+b.height<=904) b.height+=4 }
  return boxes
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
  // 题号解析只取首段数字+括号小题号：旧口径把「5(3)」剥成53，陈昊煜
  // Day07第2页[5(3),6]被排成[6,5(3)]，模型按清单序给段、段序逆序闸
  // 每测必拒、整页无框（2026-12-21实锤 seg y_top 158/57）。
  const keyOf = (q) => {
    const s = String(q?.question_number ?? '')
    const main = parseFloat((s.match(/^\s*(\d+(?:\.\d+)?)/) || [])[1])
    const subInLabel = (s.match(/[(（]\s*(\d+)\s*[)）]/) || [])[1]
    const sub = subInLabel != null ? Number(subInLabel)
      : (Number.isFinite(parseFloat(q?.sub_no)) ? parseFloat(q.sub_no) : 0)
    return { main, sub }
  }
  const keys = arr.map(keyOf)
  const finite = keys.filter(k => Number.isFinite(k.main) && k.main > 0)
  const sig = finite.map(k => `${k.main}(${k.sub})`)
  if (new Set(sig).size !== sig.length) return arr // 题号重启（重复）保卷面序
  return arr.sort((a, b) => {
    const ka = keyOf(a), kb = keyOf(b)
    if (ka.main !== kb.main) return (ka.main || 0) - (kb.main || 0)
    return ka.sub - kb.sub
  })
}

/** 语篇空识别（与 applyPassageBoxPolicy 同源）：编号空+英文，或未编号长空+英文且段高<52。 */
export function isPassageBlankQ (q, box) {
  const t = String(q?.content || '')
  const latin = (t.match(/[A-Za-z]{2,}/g) || []).length
  if (/__\d+__/.test(t)) return latin >= 2
  return /_{4,}/.test(t) && latin >= 4 && (box?.height || 0) < 52
}

/** 框序闸门：按卷面题序，框上沿必须自上而下（并排题容差40）。逆序=段题配错，整批作废不入缓存。
 * 语篇口径（2026-12-27 19:36 陈第2页整页无框实锤）：完形内部逐空偏一行
 * 展示整段已不算失败，内部框逆序/下移不得连累整页——语篇空不参与
 * 框序判定、不更新 prev（其后选择题只与选择题比序）；单选/数学闸不变。 */
export function validateBoxOrder (boxes, list, tolerance = 40) {
  let prev = -Infinity
  for (const q of list || []) {
    const b = boxes?.[q.id]
    if (!b || isPassageBlankQ(q, b)) continue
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
export function validateFinalBoxes (boxes, list, opts = {}) {
  for (const q of list || []) {
    const b = boxes?.[q.id]
    if (!b) continue
    // 语篇空细行框（陈Q15 h=16）展示并整段，不因单空细行整批作废；落页脚仍拦。
    if (isPassageBlankQ(q, b)) {
      if (b.y >= 935) return { ok: false, error: `成品框塌缩/落页脚：题${q.question_number} y=${b.y} h=${b.height}` }
      continue
    }
    if (!(b.height >= 20) || b.y >= 935) {
      return { ok: false, error: `成品框塌缩/落页脚：题${q.question_number} y=${b.y} h=${b.height}` }
    }
    // 页眉框（2026-12-28周末卷15第2页Q7/Q8框落页眉未框题干）：框顶进
    // 页眉区（<45）整批作废重测，正常首题题干带都在页眉下方。
    // 例外（2027-01-01陈昊煜勾股卷第2页实锤）：本页首题题干真贴页顶
    // （四测段顶25..30一致、答案锚点40就在框顶附近、框高212），旧闸
    // 把对框整批作废、每开重测四轮整页无框。锚点证据齐才豁免：首题+
    // 框顶≥15+框高≥60+锚点落在框顶-10..+80；无锚点/锚点远在下方
    // （真页眉框形态）照拦。
    if (b.y < 45 && !opts.allowHeaderRightHalf) {
      const ay = opts.anchorYs?.[q.id]
      const topAnchored = q === (list || [])[0] && b.y >= 15 && b.height >= 60
        && Number.isFinite(ay) && ay >= b.y - 10 && ay <= b.y + 80
      if (!topAnchored) return { ok: false, error: `成品框落页眉：题${q.question_number} y=${b.y}` } // 降级历史框展示层就地修，不许每开重测回退循环（期中复习7 Q10 y=38）
    }
    // 无并排伙伴的右半框（同日周末卷15第3页Q22框仅右半漏「22.计算」）：
    // 左沿≥430且宽≤520、又无同顶左栏伙伴=整宽题被切右半，作废重测；
    // 真并排右栏有同顶伙伴，不误伤。
    const bl = b.left ?? b.x ?? 60, bw = (b.right ?? bl + (b.width || 0)) - bl
    if (!opts.allowHeaderRightHalf && bl >= 430 && bw <= 520 && !(list || []).some(oq => oq !== q && boxes?.[oq.id] && Math.abs(boxes[oq.id].y - b.y) <= 10 && ((boxes[oq.id].left ?? boxes[oq.id].x ?? 60) < 430))) {
      return { ok: false, error: `成品框仅右半：题${q.question_number} left=${bl} w=${bw}` }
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
  // 答案行高度（2026-12-21 谭轶轩Day03实锤）：锚点 y 只是答案行上沿，
  // 没高度后端不知道答案行下沿在哪，平铺分界切到锚点上方把答案行划进
  // 下一框（Q2下沿249<锚点257、Q5下沿453<锚点480，score96虚高放行）。
  // 高度只认合理行高（≤200），整段大框的高度不作答案行证据。
  let height = scale(b.height ?? b.h)
  if (height == null && Number.isFinite(Number(b.y_max ?? b.bottom))) {
    const bot = scale(b.y_max ?? b.bottom)
    if (bot != null && bot > y) height = bot - y
  }
  if (!(height > 0 && height <= 200)) height = null
  const inRange = (v) => v == null || (v >= -50 && v <= 1050)
  if (!inRange(left) || !inRange(right) || !inRange(center)) return { y, left: null, right: null, center: null, height }
  return { y, left, right, center, height }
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
 * 锚点 x 是否真分开（2026-12-19晚周末卷16第8/9题误切实锤）：
 * 第8/9题是上下顺序题，锚点都是通用全宽（left130/right870/center500），
 * 却被「锚点 y 接近/模型已切半」误判并排切成左右半框。并排切分只认
 * 锚点 x 本身的证据：center 差足够大，或锚点区间不重叠且 center 有区分；
 * 任一锚点是通用全宽（宽≥560）一律不算真并排，模型切半不作证据。
 */
export function anchorsTrulySideBySide (a, b) {
  if (!a || !b || !Number.isFinite(a.center) || !Number.isFinite(b.center)) return false
  const aw = Number.isFinite(a.left) && Number.isFinite(a.right) ? a.right - a.left : 0
  const bw = Number.isFinite(b.left) && Number.isFinite(b.right) ? b.right - b.left : 0
  if (aw >= 560 || bw >= 560) return false // 通用全宽锚点，不是并排证据
  const diff = Math.abs(a.center - b.center)
  const nonOverlap = Number.isFinite(a.left) && Number.isFinite(a.right) && Number.isFinite(b.left) && Number.isFinite(b.right)
    && (a.right < b.left || b.right < a.left)
  return diff >= 180 || (nonOverlap && diff >= 110)
}

/**
 * 同行并排小题横向分框（2026-12-19晚周末卷16第10/11题实锤）：
 * 同一纵向带（上下沿接近、重叠过半）且锚点 x 真分开 = 左右并排，
 * 按锚点 center 排序分界（锚点间有空沟取沟中点），左题只框左半、
 * 右题只框右半。锚点 x 未真分开的同带簇（通用全宽锚点的上下顺序题
 * 被模型切半）恢复全宽，绝不切半。
 */
export function splitSideBySideBoxes (boxes, anchorBoxes) {
  const anchors = normalizeAnchorBoxes(anchorBoxes)
  const ids = Object.keys(boxes || {}).filter(id => boxes[id])
  const origLeft = Object.fromEntries(ids.map(id => [id, boxLeft(boxes[id])]))
  const origRight = Object.fromEntries(ids.map(id => [id, boxRight(boxes[id])]))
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
    const spanLeft0 = Math.min(...cluster.map(id => boxLeft(boxes[id])))
    const spanRight0 = Math.max(...cluster.map(id => boxRight(boxes[id])))
    const truly = cluster.slice(1).every((id, i) => anchorsTrulySideBySide(anchors[cluster[i]], anchors[id]))
    if (!truly) {
      // 非真并排：模型切的左右半框恢复全宽（跨度不足时借通用锚点全宽补齐）
      let left = spanLeft0, right = spanRight0
      if (right - left < 700) {
        for (const id of cluster) {
          const a = anchors[id]
          if (a && Number.isFinite(a.left) && Number.isFinite(a.right) && a.right - a.left >= 500) {
            left = Math.min(left, a.left); right = Math.max(right, a.right)
          }
        }
      }
      for (const id of cluster) boxes[id] = { ...boxes[id], x: left, width: right - left, left, right }
      continue
    }
    const order = [...cluster].sort((a, b) => (anchors[a].center - anchors[b].center) || (cluster.indexOf(a) - cluster.indexOf(b)))
    const spanLeft = spanLeft0
    const spanRight = spanRight0
    const bounds = []
    for (let i = 0; i < order.length - 1; i++) {
      const L = anchors[order[i]], R = anchors[order[i + 1]]
      let bound = (Number.isFinite(L.right) && Number.isFinite(R.left) && L.right < R.left)
        ? Math.round((L.right + R.left) / 2) : Math.round((L.center + R.center) / 2)
      // 锚点沟中点偏右实锤（期末复习3分界579探入右题开头）：模型段x界
      // 更靠左时信模型界，不让锚点把分界推过右题题号。
      const modelBound = Math.round((boxRight(boxes[order[i]]) + boxLeft(boxes[order[i + 1]])) / 2)
      if (modelBound > spanLeft + 100 && modelBound < bound) bound = modelBound
      bounds.push(Math.max(spanLeft + 100, Math.min(spanRight - 100, bound)))
    }
    order.forEach((id, i) => {
      const left = i === 0 ? spanLeft : bounds[i - 1]
      const right = i === order.length - 1 ? spanRight : bounds[i]
      boxes[id] = { ...boxes[id], x: left, width: right - left, left, right }
    })
  }
  // 同带一全宽一右半（2026-12-27 期末复习3 Q9整框横贯罩入同行Q10）：
  // 锚点未判真并排时全宽恢复把左题右界放回全宽、罩入右题。右题框左界
  // 本身就是分界证据：左题右界钳到右题左界-4。两题都切半（周末卷16
  // Q8/Q9误切型）不触发，仍按非真并排恢复全宽。
  for (const idL of ids) {
    for (const idR of ids) {
      if (idL === idR) continue
      const L = boxes[idL], R = boxes[idR]
      const overlap = Math.min(L.y + L.height, R.y + R.height) - Math.max(L.y, R.y)
      if (overlap < Math.min(L.height, R.height) * 0.5) continue
      if (origRight[idL] >= 850 && origLeft[idR] >= boxLeft(L) + 250 && boxRight(L) > origLeft[idR] + 40 && boxRight(R) > origLeft[idR] + 200) {
        const right = origLeft[idR] - 4
        boxes[idL] = { ...L, x: boxLeft(L), width: right - boxLeft(L), left: boxLeft(L), right }
        if (boxLeft(boxes[idR]) < origLeft[idR]) {
          const rr = boxRight(boxes[idR])
          boxes[idR] = { ...boxes[idR], x: origLeft[idR], width: rr - origLeft[idR], left: origLeft[idR], right: rr }
        }
      }
    }
  }
  return withLeftRight(boxes)
}

/**
 * 顺序题确定性平铺上扩（2026-12-19晚周末卷16第8/9/10/11题实锤）：
 * 模型框整体下移、只罩作答行漏印刷题干（第10/11题 top755、题干约702），
 * 靠提示词改不稳。顺序相邻题之间不许留未覆盖的空白带：分界吸附到
 * 上一题下沿附近的墨迹间隙（pageLayout bands 的行间空白），无墨迹带时
 * 分界贴上一题下沿（留白大部归下一题，保证含题干首行），下一题上沿
 * 随之上扩、上一题下沿吸附到分界前。真并排题作一个单元整体平铺。
 */
export function tileSequentialBoxes (boxes, list, anchorBoxes = null, bands = [], opts = {}) {
  // 题干核对已证明段题配对（stemVerified）时锚点与段冲突信段：锚点逐行
  // 上移型（2026-12-26陆晨曦12/23）平铺锚点上下限会把对的分界整行上拉。
  const trustSegments = opts.trustSegments === true
  const anchors = normalizeAnchorBoxes(anchorBoxes)
  const present = (list || []).filter(q => boxes?.[q.id])
  if (present.length < 2) return withLeftRight(boxes)
  const isSidePair = (qa, qb) => {
    const a = boxes[qa.id], b = boxes[qb.id]
    const overlap = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y)
    return Math.abs(a.y - b.y) <= 40 && overlap >= Math.min(a.height, b.height) * 0.6
      && anchorsTrulySideBySide(anchors[qa.id], anchors[qb.id])
  }
  const units = []
  for (const q of present) {
    const last = units[units.length - 1]
    if (last && isSidePair(last[last.length - 1], q)) last.push(q)
    else units.push([q])
  }
  const unitTop = (u) => Math.min(...u.map(q => boxes[q.id].y))
  const unitBottom = (u) => Math.max(...u.map(q => boxes[q.id].y + boxes[q.id].height))
  // 框序逆序（段题配错）不平铺：平铺会把逆序搅成塌缩框、掩盖真实归因，
  // 原样交给框序/锚点闸拒绝再测。
  for (let i = 1; i < units.length; i++) {
    if (unitTop(units[i]) < unitTop(units[i - 1]) - 40) return withLeftRight(boxes)
  }
  const unitAnchor = (u, pick) => {
    const ys = u.map(q => anchors[q.id]?.y).filter(Number.isFinite)
    return ys.length ? pick(...ys) : null
  }
  // 精确锚点答案行下沿：带行高且非通用全宽（宽<560）的锚点是 OCR 实测
  // 答案行，分界不得切到其下沿上方（2026-12-21 谭轶轩Day03 Q2/Q5 答案行
  // 被划进下一框）。通用全宽粗锚点（周末卷16，锚点比真实行低30~50）
  // 不设此下限，仍走锚点-55粗定位，防题干首行串上一框的老问题复发。
  const unitAnchorBottom = (u) => {
    const bs = u.map(q => anchors[q.id])
      .filter(a => a && Number.isFinite(a.height) && Number.isFinite(a.left) && Number.isFinite(a.right) && a.right - a.left < 560)
      .map(a => a.y + a.height)
    return bs.length ? Math.max(...bs) : null
  }
  const cleanBands = (bands || [])
    .filter(b => Number.isFinite(b?.top) && Number.isFinite(b?.bottom) && b.bottom > b.top && b.bottom - b.top <= 140)
    .sort((a, b) => a.top - b.top)
  const boundaries = []
  const boundaryExpand = []
  for (let i = 0; i < units.length - 1; i++) {
    const prevBottom = unitBottom(units[i])
    const nextTop = unitTop(units[i + 1])
    const gap = nextTop - prevBottom
    // 名义分界：留白大部归下一题（题干在留白里），重叠时取中点。
    // 例外：上下框在合并带内小幅重叠（≤28，本函数上一轮±12外扩的成品，
    // 见下方外扩注释），重叠是外扩产物不是模型段重叠，分界钉在重叠
    // 中点且不再做间隙吸附，否则二次平铺会把分界吸到带边间隙逐轮漂移。
    const midOverlap = (prevBottom + nextTop) / 2
    const expandedBand = gap < 0 && gap >= -28
      ? cleanBands.find(b => b.top < midOverlap && midOverlap < b.bottom && b.bottom - b.top >= 28 && b.bottom - b.top <= 60)
      : null
    let nominal = expandedBand ? midOverlap
      : gap > 8 ? prevBottom + Math.max(4, Math.min(28, gap * 0.25)) : (prevBottom + nextTop) / 2
    const prevAnchor = unitAnchor(units[i], Math.max)
    const nextAnchor = unitAnchor(units[i + 1], Math.min)
    // 墨迹间隙吸附：分界落在行间空白带上；取上一题答案行之后、
    // 下一题答案行之前最早一条足够宽的空白带（题间空白通常宽于行距，
    // 最早的宽空白带就在下一题题干首行上方），把被上一框吞掉的
    // 下一题首行还给下一题。
    // 锚点是粗坐标（周末卷16实测锚点比真实答案行低30~50、且为20的倍数），
    // 旧约束「分界必须在上一题锚点+4之下」把三条分界全顶到锚点+4
    // （524/564/624），下一题题干首行整行留在上一框、或上沿切进题干。
    // 锚点只作粗定位：分界可到锚点上方55内（与锚点闸±40同量级再留行高），
    // 真分界由墨迹间隙定（择优见下）。
    // 上一题有效上沿用已修正的分界（模型上沿本身可能切进题干，
    // 拿它+24当下限会把真分界挡在外面：q7模型上沿524+24=548>真分界545）
    const effPrevTop = boundaries.length ? boundaries[boundaries.length - 1] : unitTop(units[i])
    // 精确下限只在与下一题锚点有足够纵向空间（≥60）时启用：锚点间距
    // 极小（如谭轶轩Day03 Q2/Q3 锚点257/256）说明锚点本身噪声大，
    // 硬顶分界会把下一题整段吞掉，此时只靠部分框检出扣分/拒绝。
    const prevAnchorBottom = unitAnchorBottom(units[i])
    // 下限顶到锚点上沿+18（锚点块上沿在答案行上方约一行，+8时分界265仍切Q2答案行），不顶答案块下沿：2026-12-21实测锚点
    // 高42~137是整块答案区而非一行，顶到下沿-6把分界推过下一题题干+首段
    // 作答（Q5分界570串Q6题干两行）。锚点上沿在答案区内，分界在其上方
    // 必切答案；其下方多远由模型名义分界与墨迹间隙定。
    // 锚点间距极小（谭轶轩Day03 Q2/Q3 锚点257/256）时下限照样启用：
    // 下限顶锚点上沿+18不会吞下一题（顶-6/+8时分界253/265仍切Q2答案行、score100虚高）；
    // 真正挡路的是拿下一题锚点-4当分界
    // 上限——锚点重叠时该上限在上一题答案行上方，须一并放开（见下 hi）。
    // 下限启用须有据（2026-12-21陈昊煜Day07第1页原始段界实锤）：模型四测
    // 分界一致235/约302，锚点上沿235/315正落在下一题题干行上（锚点块实为
    // 下一题区域），下限253/336把下一题题干整行划进上一框。锚点落在模型
    // 本题段内、或墨迹行带罩住锚点上沿（谭轶轩Day03答案行型）才启用下限；
    // 锚点在段外且无行带证明是本题答案墨迹时，下限作废、信模型分界。
    const anchorInBand = prevAnchor != null && cleanBands.some(b => b.top <= prevAnchor && prevAnchor < b.bottom)
    const preciseFloor = (prevAnchorBottom != null && prevAnchor != null && (prevAnchor < nextTop - 6 || anchorInBand)) ? prevAnchor + 18 : null
    const anchorOverlap = preciseFloor != null && nextAnchor != null && nextAnchor - prevAnchor < 60
    const candidates = []
    for (let k = 0; k < cleanBands.length - 1; k++) {
      const start = cleanBands[k].bottom, end = cleanBands[k + 1].top
      const width = end - start, mid = (start + end) / 2
      // 模型段间留了未认领条带（gap≥16，条带里是栏目题这类不属于
      // 任一段的行）时，条带边缘的2宽真空白缝也作候选：周末卷16
      // Q9段底678/Q10段顶702、标题带612..700与Q10题干702间只有
      // 700..702两宽空白，旧宽≥4门槛把它排除、分界684横切标题字。
      if (width < 4 && !(gap >= 16 && Math.abs(mid - nominal) <= 45)) continue
      if (mid < nominal - 115 || mid > nominal + 45) continue
      // 窄间隙（宽<8，行距级）不得把分界从模型名义分界拖走>40：2026-12-21
      // 陆晨曦Day08 Q4/Q5模型三测分界430/435/430一致，粗锚点预期360把
      // 分界吸附到379..385的6宽行距间隙382，Q4末尾两行作答串进Q5框。
      // 远距离吸附只认宽间隙（题间空白，如周末卷16 q9分界680宽空白上移62）。
      if (width < 8 && Math.abs(mid - nominal) > 40) continue
      if (mid <= effPrevTop + 24 || mid >= unitBottom(units[i + 1]) - 24) continue
      if (!trustSegments && prevAnchor != null && mid <= prevAnchor - 55) continue
      // 精确下限是答案墨迹下沿的代理：锚点上沿之后真实墨迹间隙（宽≥8）
      // 本身证明分界不切墨迹，可越过下限上移——陈昊煜Day07 Q2锚点235、
      // 下限253切进Q3题干，答案行与Q3题干间隙在253上方（2026-12-21）。
      // 间隙须在锚点上沿+4之下（锚点上方间隙会把答案行划进下一框，谭卷Q5型）。
      if (!trustSegments && preciseFloor != null && mid <= preciseFloor && !(width >= 8 && mid > prevAnchor + 4)) continue
      if (!trustSegments && nextAnchor != null && !anchorOverlap && mid >= nextAnchor - 4) continue
      candidates.push({ mid, width, start, end })
    }
    let chosenFromBand = false
    // 分界压在墨迹行上（2026-12-22周末卷16实锤：第9题下沿与第10题
    // 上沿共同横切「三、解答题」标题行）且近旁（≤18）就有空白间隙时，
    // 直接吸附到最近间隙——不切字优先于锚点预期择优（旧择优因名义
    // 分界更接近粗锚点预期而拒绝吸附，分界留在标题字中间）。合并带
    // 内真分界（谭卷271距间隙38、Day08 430距间隙24）距离超阈不吸附，
    // 仍走下方择优+外扩取舍。
    const nominalBand = cleanBands.find(b => b.top < nominal && nominal < b.bottom)
    if (nominalBand && candidates.length && !expandedBand) {
      const near = [...candidates].sort((a, b) => Math.abs(a.mid - nominal) - Math.abs(b.mid - nominal))[0]
      // 只认贴着模型段边的间隙（间隙远边≈下一段顶，或近边≈上一段底）：
      // 名义分界落在下一题题干行带内时最近间隙在题干两行之间，吸附
      // 会把题干首行串进上一框（旧回归实锤），那种靠下方择优上移。
      const hugsSegEdge = Math.abs(near.end - nextTop) <= 2 || Math.abs(near.start - prevBottom) <= 2
      // 段间未认领条带型放宽（2026-12-22 18:00轮实锤：模型段Q9底664/675、
      // Q10顶699/695，名义分界673/680压进612..700合并带、真空白缝700..702
      // 距名义21~28，旧≤18/≤20双门槛全挡、成品681横切标题）：分界压带内、
      // 空白缝贴带底、段间留条带≥16时吸附到缝，不切字优先。
      const stripEdge = gap >= 16 && near.start >= nominalBand.bottom - 2 && Math.abs(near.mid - nominal) <= 45
      if ((hugsSegEdge && Math.abs(near.mid - nominal) <= 18) || stripEdge) { nominal = near.mid; chosenFromBand = true }
    }
    if (!trustSegments && candidates.length && !expandedBand && !chosenFromBand) {
      // 候选间隙择优：最早宽间隙会选到上一题内部行距（q6/q7实测选458、
      // 上一题整行468..486串进q7框）。真分界应同时接近模型名义分界与
      // 「上一题锚点上方约一行半」（锚点比真实答案行低30~50，分界在
      // 答案行之下、下一题首行之上，约锚点-30），两距离和最小者胜。
      const maxW = Math.max(...candidates.map(c => c.width))
      if (prevAnchor != null) {
        // 精确锚点时分界预期在答案行下沿之下约一行内，不再用粗锚点的-30。
        // 预期钳在名义分界±45内（2026-12-21陈昊煜Day07第2页实锤：锚点10在
        // 页顶、预期22离名义155太远，间隙81与146同分取早者，分界切进本题
        // 作答、后两行串下一框；钳后真间隙146胜出）。
        // 只钳精确锚点预期：粗锚点预期远低于名义是框下移吞首行的信号
        // （q9/q10型预期625/名义742，钳后间隙724胜680切题干），不钳。
        const expect = preciseFloor != null
          ? Math.max(nominal - 45, Math.min(nominal + 45, prevAnchor + 12))
          : prevAnchor - 30
        // 间隙越宽越像题间空白（2026-12-21陈昊煜Day07第2页：间隙106/115/146
        // 同分取早者106切进作答，且二次平铺分界逐轮上爬57；真间隙129..163
        // 宽34，宽度奖励后胜出且重平铺稳定）。奖励封顶防超宽空白带喧宾夺主。
        // 名义分界距离多加0.25权重（2026-12-21周末卷16 Q3/Q4/Q5实锤）：
        // 间隙落在expect与nominal之间时两距离和恒定（=nominal-expect），
        // 择优只剩宽度奖励——Q3选项上方间隙343宽11以0.5分胜真分界378宽10，
        // Q3漏选项、Q4框装选项+大题标题、Q5串Q4，模型原始段283..378/
        // 402..432本来是对的。加权后平局偏向模型名义分界；救援型上移
        // （q6/q7名义524→间隙490）仍过下方吸附阈值，不受影响。
        const score = (c) => Math.abs(c.mid - expect) + Math.abs(c.mid - nominal) * 1.25 - Math.min(c.width, 40) * 0.5
        const chosen = [...candidates].sort((a, b) => score(a) - score(b))[0]
        // 名义分界本身更接近锚点预期时不吸附（候选多为下一题内部行距，
        // 吸附反而把分界推进下一题题干）；同分取间隙（落在空白缝不压字）
        if (score(chosen) <= Math.abs(nominal - expect) + 6) { nominal = chosen.mid; chosenFromBand = true }
      } else {
        nominal = (candidates.find(c => c.width >= Math.max(8, maxW * 0.55)) || candidates[0]).mid
        chosenFromBand = true
      }
    }
    let lo = effPrevTop + 24, hi = unitBottom(units[i + 1]) - 24
    // 粗锚点下限不得把分界顶进下一段题干（2026-12-23谭轶轩期末复习3
    // Q14/Q15实锤：锚点整体放大Q14锚点956，下限901；末题下沿补草图
    // 延伸到960后hi不再挡住下限，二次平铺分界901切掉Q15题干874..901
    // 整行、题干落框外）。锚点落在下一段顶下方本身即不可信作下限，
    // 封顶下一段顶+4。
    // 封顶 nextTop 不加4（2026-12-27 18:18点验期末复习3 Q15页脚/周末卷16
    // 回退实锤）：+4时每平铺一次分界下移4（量框→打分→中位→打分多次平铺
    // 棘轮），Q15上沿872→876→880逐轮推向页脚。封顶段顶后平铺幂等。
    if (!trustSegments && prevAnchor != null) lo = Math.max(lo, Math.min(prevAnchor - 55, nextTop))
    // 精确下限只救「名义分界在锚点上方、答案行被划进下一框」型
    // （旧谭卷分界249<锚点257）；名义分界已在锚点+12之下时下限
    // （锚点+18）只会把分界再推进下一题题干——2026-12-22实锤：
    // 谭卷名义271、下限275、外扩12下沿287串Q3整行题干。此时信
    // 模型名义分界；锚点重叠型外扩同步减半（见 boundaryExpand）。
    if (!trustSegments && preciseFloor != null && !chosenFromBand && nominal < prevAnchor + 12) lo = Math.max(lo, preciseFloor)
    if (!trustSegments && nextAnchor != null && !anchorOverlap) hi = Math.min(hi, nextAnchor - 4)
    if (boundaries.length) lo = Math.max(lo, boundaries[boundaries.length - 1] + 20)
    boundaries.push(Math.round(lo <= hi ? Math.max(lo, Math.min(hi, nominal)) : nominal))
    boundaryExpand.push(anchorOverlap ? 6 : 12)
  }
  // 首题上沿补齐被切的行带（2026-12-21陈昊煜Day07第7题：模型上沿50切进
  // 题干上方手写首行行带32..53，只剩下半行）：上沿落在行带内时上提到该带
  // 上沿-4，只补这一带、不连环上吞页眉。高>60的带是卷头/标题/题图合并带
  // （2026-12-22周末卷16实锤：47..129卷头合并带，模型段顶152本来对，
  // 多次平铺+中位拼框-4把上沿推进带内127，旧版整带吞到43包卷头姓名栏
  // 与栏目题），不整带吞；补到的位置也不越上一带下沿（-4落进上一带时
  // 下一轮平铺会再吞上一带逐轮上爬，陈昊煜Day07带0..30/32..53型）。
  // 合并带（高>28）里上沿距带底还有一整行以上时不补：带内多为栏目题在上、
  // 题干在下，模型段顶本就落在两者之间（2026-12-22周末卷16带133..178、
  // 段顶150，补到131把「一、选择题」栏目题包进第1题框）；上沿切进带内
  // 最后一行（距带底≤24）才整带补，保题干首行完整优先于排除栏目题。
  const firstBand = cleanBands.find(b => b.top < unitTop(units[0]) && unitTop(units[0]) < b.bottom
    && b.bottom - b.top <= 60 && (b.bottom - b.top <= 28 || unitTop(units[0]) >= b.bottom - 24))
  // 首题上沿小幅上补（2026-12-22陆晨曦Day08实锤：模型段顶150/成品顶146
  // 横穿首行手写上部，题干+手写行浅色未进墨迹行带、firstBand补不到；
  // 答案锚点170，框顶距锚点仅24——题干行+手写行至少约36，顶太贴锚点
  // 必切首行；上补到130仍切手写顶部，手写写在题干行上方、行顶约锚点-50）。
  // 上补目标锚点-50、单次封顶12，二次平铺收敛不逐轮上爬；
  // 不越过上方已有行带（页眉/标题行不吞）。框顶已在目标上方不补。
  const firstAnchor = unitAnchor(units[0], Math.min)
  const bandAboveFirst = firstBand
    ? [...cleanBands].reverse().find(b => b.bottom <= firstBand.top)
    : null
  let firstTop = firstBand
    ? Math.max(0, firstBand.top - 4, bandAboveFirst ? bandAboveFirst.bottom + 1 : 0)
    : unitTop(units[0])
  if (!trustSegments && !firstBand && firstAnchor != null && firstTop > firstAnchor - 50) {
    // 上沿已在某行带内（多为高>60合并带，见上）时不再上补：往上补只会
    // 更深地吞进卷头/标题带；不在带内才按上一带下沿作屏障小幅上补。
    const containingBand = cleanBands.find(b => b.top < firstTop && firstTop < b.bottom)
    if (!containingBand) {
      const prevBand = [...cleanBands].reverse().find(b => b.bottom <= firstTop)
      firstTop = Math.max(firstAnchor - 50, firstTop - 12, prevBand ? prevBand.bottom + 2 : 0, 0)
    }
  }
  // 分界切进合并带时上下框各小幅外扩12（2026-12-22 06:00轮三卷逐题
  // 复检：Day08分界430落在413..452合并带，Q4末行与Q5题干行纵向重叠，
  // 任一单分界必切一行——只外扩下沿到带底时Q4串Q5整行题干、Q5上沿
  // 切自身题干上半；谭轶轩Day03 Q2/Q3合并带253..302高49不外扩时两题
  // 各切自身手写行）。成品框只画当前题：宁可邻行露一截，不切本题行；
  // 外扩封顶12不扩到带边（扩到带边±3曾互串整行，22:00轮实锤）。
  // 分界落在空白间隙时不外扩，不引入普遍串题。
  const tops = units.map((u, i) => i === 0 ? firstTop : boundaries[i - 1])
  const bottoms = units.map((u, i) => i === units.length - 1 ? unitBottom(u) : boundaries[i])
  boundaries.forEach((bd, i) => {
    // 只认多行合并带（高28..60）：单行带内分界多是精确下限有意落点
    // （谭轶轩Day03 Q5分界498落在答案行480..502内），外扩反而串行；
    // 高>60多为标题+题图墨迹合并（周末卷16带612..700），外扩只会
    // 多串标题/题图，不外扩。
    const band = cleanBands.find(b => b.top < bd && bd < b.bottom && b.bottom - b.top >= 28 && b.bottom - b.top <= 60)
    if (!band) return
    // 锚点重叠型（谭卷Q2/Q3）外扩减半为6：±12时下沿287串Q3整行
    // 题干、上沿263切Q2手写下缘（2026-12-22实锤）；分界回模型271
    // 后±6下沿277只露题干上截、上沿265贴手写下缘。
    // 题干核对已证明段题配对（tight-options 类，2026-12-27 陆晨曦12/23
    // Q7/Q8实锤：段本身已含本题题干+完整选项行，±12外扩只会让Q8上沿
    // 876侵入Q7选项行下半、两框重叠24）时不再外扩，信段分界。
    if (trustSegments) return
    const amt = boundaryExpand[i] ?? 12
    bottoms[i] = Math.max(bottoms[i], Math.min(band.bottom + 3, bd + amt))
    tops[i + 1] = Math.min(tops[i + 1], Math.max(band.top - 3, bd - amt))
  })
  // 段间栏目题不划给下一题（2026-12-22周末卷16实锤：第3/4题分界378在
  // 「二、填空题」带383..403上方、模型第4题段顶402本就在栏目题下方、
  // 题干带409..424紧跟其后，平铺把栏目题整行包进第4题框，与第1/10题
  // 栏目题在框外不一致）。窄认：单行带下沿贴模型段顶（段顶在带底
  // 上方6内至下方2内，模型是故意把栏目题留在段外）、带下紧跟题干带；
  // 模型漏题干首行型段顶在题干带下方更远，不触发、照常上扩救援。
  // 上一题下沿仍停分界，栏目题留两框之间不切字。
  boundaries.forEach((bd, i) => {
    const nextTop = unitTop(units[i + 1])
    // 模型段间须留未认领条带≥16（第4题段间378..402）；段 contiguous 时
    // 带内是下一题题干首行被模型上沿切进（第8题段顶564切题干553..568），
    // 排除会漏题干，绝不触发。
    if (nextTop - unitBottom(units[i]) < 16) return
    // 对称型（2026-12-23周末卷16 Q9实锤：模型段Q9底675/Q10顶705，
    // 段间30是「三、解答题」，标题与Q9线段图墨迹合并成612..700大带、
    // 带底贴下一段顶，分界吸附带底空白缝701后标题整行罩进Q9框底部）：
    // 合并带贯穿模型段底、带底贴下一段顶、成品下沿已被拉到带底时，
    // 下沿信模型段底（封顶带底-30：标题行高约28，-22时下沿678仍切标题字上部，2026-12-23云浏览器实锤；封顶防二次平铺逐轮下漂罩回标题），
    // 标题留两框之间。上一题手写延伸进条带型模型段底会罩住手写、
    // 段间无此条带，不触发。
    const prevBottom = unitBottom(units[i])
    // 模型段本身吞标题型（2026-12-23 06:20轮run2段Q9 625..718/Q10顶745，
    // 段底已在带底700下方、成品701罩标题整行且score100被选）同认：
    // 判据落在成品框与带的关系上，不要求段底在带内。
    const mergedBottom = cleanBands.find(b => b.bottom - b.top > 28
      && b.top < bottoms[i] - 40 && b.bottom - unitTop(units[i]) > 40
      && b.bottom <= tops[i + 1] + 2 && b.bottom >= tops[i + 1] - 6
      && bottoms[i] >= b.bottom)
    if (mergedBottom) bottoms[i] = Math.min(prevBottom + 3, mergedBottom.bottom - 30)
    const title = cleanBands.find(b => b.top >= bd + 4 && b.bottom - b.top >= 12 && b.bottom - b.top <= 28
      && nextTop >= b.bottom - 6 && nextTop <= b.bottom + 2 && bottoms[i] <= b.top && tops[i + 1] < b.bottom)
    if (!title) {
      // 栏目题与下一题题干墨迹被手写连成大带型（2026-12-23谭轶轩
      // 「期末复习3」Q7实锤：模型段Q6底638、Q7/Q8顶662，段间24是
      // 「二、填空题」，墨迹带640..719连续无空白缝，单行带判据不中，
      // 平铺把上沿拉到638整行包进栏目题）：段间留条带≥16、条带内
      // 墨迹起于上一段底附近且连续贯穿到模型段顶下方>28（栏目题+
      // 题干合并）、成品上沿被拉到模型段顶上方>8时，信模型段顶——
      // 模型是故意把栏目题留在段外。漏题干首行救援型段间无此条带
      // （上一段底已吞首行、gap小），不触发。
      const merged = cleanBands.find(b => b.top >= unitBottom(units[i]) - 2 && b.top < nextTop
        && b.bottom > nextTop + 28 && bottoms[i] <= b.top + 2)
      if (merged && tops[i + 1] < nextTop - 8) tops[i + 1] = nextTop
      return
    }
    const stem = cleanBands.find(b => b.top >= title.bottom + 2 && b.top <= title.bottom + 14)
    if (stem) tops[i + 1] = title.bottom + 1
  })
  // 末题下沿补齐紧贴框下的学生作答墨迹（2026-12-23谭轶轩「期末复习3」
  // Q15实锤：模型段865..900只罩题干单行，学生手画三角形草图在框外
  // 下方，墨迹带902..927/929..936/938..957紧贴框下沿902连续向下，
  // 页脚与草图同带；首题上沿有补行带、末题下沿此前无对应补齐）。
  // 窄认：第一条带紧贴下沿（带顶≤下沿+6且带底越过下沿）、后续带
  // 间隙≤6连续、总延伸≥18（单条页脚带不补）且封顶90/975；带间
  // 空白>6即停（周末卷16末题下沿827、下一带844间隙17不补）。
  {
    const last = units.length - 1
    let cur = bottoms[last]
    let extended = cur
    for (const b of cleanBands) {
      if (b.bottom <= cur) continue
      if (b.top > cur + 6) break
      if (b.bottom > bottoms[last] + 90 || b.bottom > 975) break
      extended = b.bottom
      cur = b.bottom
    }
    if (extended - bottoms[last] >= 18) bottoms[last] = extended + 3
  }
  // 题号重启处章节标题排除（2026-12-27周末卷16 Q4实锤：填空第1题段顶
  // 落在「二、填空题」标题行、框罩标题整行）：上一题题号>1、本题题号=1
  // 说明新大题开始，框内第一行带与第二行带之间有间隙时第一带是标题、
  // 上沿落到第二带（题干）上方。题号不重启的普通多行题干不触发。
  units.forEach((u, i) => {
    if (!i) return
    const prevNo = Number(units[i - 1][0]?.question_number), curNo = Number(u[0]?.question_number)
    if (!(curNo === 1 && prevNo > 1)) return
    const inside = cleanBands.filter(b => b.bottom > tops[i] && b.top < bottoms[i])
    if (inside.length >= 2 && inside[0].bottom - inside[0].top <= 30
      && inside[1].top - inside[0].bottom >= 3 && inside[0].top <= tops[i] + 14) {
      tops[i] = Math.max(tops[i], inside[1].top - 2)
    }
  })
  // 末题页脚收紧（2026-12-27期末复习3 Q15框下沿多含页脚）：框底带在
  // 页脚区且与上一带间隙>8，页脚不是作答，下沿收回上一带下沿+3。
  // 草图与页脚同带/紧贴（间隙≤8）不收，保草图完整。
  {
    const last = units.length - 1
    const inside = cleanBands.filter(b => b.bottom > tops[last] && b.top < bottoms[last])
    if (inside.length >= 2) {
      const foot = inside[inside.length - 1], above = inside[inside.length - 2]
      if (foot.top >= 920 && foot.top - above.bottom > 8 && bottoms[last] > foot.top) {
        bottoms[last] = above.bottom + 3
      }
    }
  }
  units.forEach((u, i) => {
    const top = tops[i]
    const bottom = bottoms[i]
    for (const q of u) {
      const b = boxes[q.id]
      b.y = Math.max(0, Math.round(top))
      b.height = Math.max(12, Math.round(bottom) - b.y)
    }
  })
  return withLeftRight(boxes)
}

/**
 * 部分框检出（题干缺失型，2026-12-19晚 score100 给了部分框实锤）：
 * ①顺序相邻框之间留白未覆盖>40（下一题上沿下移漏题干）；
 * ②通用全宽锚点却只框半宽（误切并排）；
 * ③框高明显小于锚点间距（只罩答案行）。
 * 评分按检出数扣完整性分；平铺/恢复全宽后仍残留的整批拒绝再测。
 */
export function partialBoxIssues (boxes, list, anchorBoxes = null, bands = []) {
  const anchors = normalizeAnchorBoxes(anchorBoxes)
  const present = (list || []).filter(q => boxes?.[q.id])
  const issues = []
  for (let i = 0; i < present.length - 1; i++) {
    const a = boxes[present[i].id], b = boxes[present[i + 1].id]
    if (anchorsTrulySideBySide(anchors[present[i].id], anchors[present[i + 1].id]) && Math.abs(a.y - b.y) <= 40) continue
    const gap = b.y - (a.y + a.height)
    if (gap > 40) issues.push(`题${present[i + 1].question_number}上沿距上一题下沿留白${Math.round(gap)}未覆盖（疑漏题干）`)
  }
  present.forEach((q, i) => {
    const b = boxes[q.id], a = anchors[q.id]
    if (a && Number.isFinite(a.left) && Number.isFinite(a.right) && a.right - a.left >= 500
      && boxRight(b) - boxLeft(b) < (a.right - a.left) * 0.68) {
      issues.push(`题${q.question_number}通用全宽锚点却只框${Math.round(boxRight(b) - boxLeft(b))}宽（误切半）`)
    }
    // 精确锚点（带行高、非通用全宽）答案行被框下沿切掉（2026-12-21
    // 谭轶轩Day03 Q2/Q5：下沿在锚点上方、答案行划进下一框，锚点闸±40
    // 容差放行、score虚高）。粗锚点（通用全宽/无行高）不查，防误杀周末卷16型。
    // 只查下沿切到锚点上沿+4上方：锚点高42~137是整块答案区（2026-12-21实测），
    // 下沿落在锚点上沿后真实墨迹间隙（陈昊煜Day07 Q2型）不算切答案；
    // 下沿在锚点块内不等于切答案，拿块下沿当判据会误杀合格框（Q6下沿675<块底711）。
    // 锚点可信才查切答案（与平铺精确下限同口径，2026-12-21陈昊煜Day07第1页：
    // 锚点235/315落在下一题题干行、无行带罩住，框下沿235/296被判切答案两处
    // 残留整批拒绝、整页无框）：锚点在下一框上沿上方、或行带罩住锚点才可信。
    const nextTop = i < present.length - 1 ? boxes[present[i + 1].id].y : Infinity
    const anchorInBand = a && (!(bands || []).length || (bands || []).some(bd => bd.top <= a.y && a.y < bd.bottom))
    if (a && Number.isFinite(a.height) && Number.isFinite(a.left) && Number.isFinite(a.right)
      && a.right - a.left < 560 && b.y + b.height < a.y + 4
      && (a.y < nextTop - 6 || anchorInBand)) {
      issues.push(`题${q.question_number}框下沿${Math.round(b.y + b.height)}切掉本题答案行（锚点上沿${a.y}）`)
    }
    // 粗锚点（通用全宽/无行高）下沿远在锚点上方（2026-12-22周末卷16
    // 实锤）：模型段整体上移一题（Q4段365..405装Q3选项+大题标题、
    // Q5段装Q4题干），锚点闸±40容差全放行、score98压过对齐测86被
    // 选中，Q4/Q5本题题干整行落在框外。粗锚点比真实答案行低30~50，
    // 正常框下沿距锚点≤约20（Q7/Q8实测18/20）；下沿<锚点-25多为
    // 段题错位。只扣完整性分不进残留拒绝（粗锚点偏差本身可达此量级，
    // 拿它整批拒绝会整页无框），多测择优靠扣分选对齐测。
    if (a && Number.isFinite(a.y)
      && !(Number.isFinite(a.height) && Number.isFinite(a.left) && Number.isFinite(a.right) && a.right - a.left < 560)
      && b.y + b.height < a.y - 25) {
      issues.push(`题${q.question_number}框下沿${Math.round(b.y + b.height)}远在粗锚点${a.y}上方（疑段题错位，粗锚点仅扣分）`)
    }
    // 大片空白框（2026-12-21陈昊煜Day07第7题实锤：框罩页面下半空白、
    // 题干作答全在框外，锚点闸±40与段高闸全放行）：框高≥160而墨迹行带
    // 覆盖<32%判部分框，多测择优扣完整性分优先选真框；单处只扣分不整批
    // 拒绝（学生少写的解答题留白大也可能命中，宁扣分不无框）。
    const inkBands = (bands || []).filter(bd => Number.isFinite(bd?.top) && Number.isFinite(bd?.bottom) && bd.bottom > bd.top && bd.bottom - bd.top <= 140)
    if (inkBands.length && b.height >= 40) {
      const ink = inkBands.reduce((sum, bd) => sum + Math.max(0, Math.min(bd.bottom, b.y + b.height) - Math.max(bd.top, b.y)), 0)
      // 零墨迹细条框（2026-12-21陈昊煜Day07第7题新形态：巨框被扣分后
      // 模型改给空白细条、高<160躲过上条）：印刷题干必有墨迹，框高≥40
      // 而框内墨迹<8（一行字都罩不住）必是错位到空白区。只扣分不整批
      // 拒绝，多测择优优先选罩住题干的真框，防全测被拒无框。
      if (ink < 8) {
        issues.push(`题${q.question_number}框高${Math.round(b.height)}框内几乎无墨迹（仅${Math.round(ink)}，疑框错位到空白区）`)
      } else if (b.height >= 160 && ink / b.height < 0.32) {
        issues.push(`题${q.question_number}框高${Math.round(b.height)}墨迹覆盖仅${Math.round(ink / b.height * 100)}%（大片空白，疑框错位到空白区）`)
      }
    }
    if (a && Number.isFinite(a.y)) {
      const diffs = []
      if (i > 0 && Number.isFinite(anchors[present[i - 1].id]?.y)) diffs.push(a.y - anchors[present[i - 1].id].y)
      if (i < present.length - 1 && Number.isFinite(anchors[present[i + 1].id]?.y)) diffs.push(anchors[present[i + 1].id].y - a.y)
      const spacing = Math.min(...diffs.filter(d => d > 0), Infinity)
      if (Number.isFinite(spacing) && spacing >= 90 && b.height < spacing * 0.42) {
        issues.push(`题${q.question_number}框高${Math.round(b.height)}明显小于锚点间距${Math.round(spacing)}（只罩答案行）`)
      }
    }
  })
  // 同页框高离群闸（2026-12-27点验实锤）：完形/选择类整页题型整齐、框高
  // 应相近；框高数倍于中位=吞邻行/罩标题（陈Q13上吞15空、周末卷16 Q4
  // 罩章节标题、陆单选Q5/Q7含上一题选项行），远小于中位=漏选项行
  // （陆Q6只罩题干）。只认空位/选择形态占多数的整齐页，解答题高度本就
  // 参差不查。极端离群（>2.2倍）是硬检出进残留拒绝/缓存复核；中等离群
  // 只扣完整性分择优（合法两行题干不整页无框）。
  if (present.length >= 5) {
    const uniform = present.filter(q => /_{2,}|（\s*）|\(\s*\)/.test(String(q?.content || ''))
      || /(^|\s)A[.、．)]/.test(String(q?.content || ''))).length
    if (uniform * 2 >= present.length) {
      const hs = present.map(q => boxes[q.id].height).sort((a, b) => a - b)
      const med = hs[Math.floor(hs.length / 2)]
      if (med >= 18) for (const q of present) {
        const h = boxes[q.id].height
        if (h > Math.max(med * 2.2, med + 56)) issues.push(`题${q.question_number}框高${Math.round(h)}明显大于同页中位${Math.round(med)}疑吞邻行`)
        else if (h > Math.max(med * 1.5, med + 32)) issues.push(`题${q.question_number}框高${Math.round(h)}明显大于同页中位${Math.round(med)}疑含额外行`)
        else if (h < Math.min(med * 0.55, med - 22)) issues.push(`题${q.question_number}框高${Math.round(h)}明显小于同页中位${Math.round(med)}疑漏选项行`)
      }
    }
  }
  return issues
}

/**
 * 稳定框缓存（2026-12-27用户定：已通过核对闸的框按题保留，升版/重测不许
 * 无条件作废好框——同一张卷上一轮全过、升版重测变差不可接受）。
 * 旧口径每修一处就升缓存键版本、整页作废重测，量测方差让好框变差框。
 * 新口径：单一稳定键 refinedBoxesStable，条目带逐题证据（evidence：
 * score/picked/stemVerified/写入时残留检出）；读时按当前闸复核，硬检出
 * 才重测，中等离群/弱检出不作废已过闸好框；用户点重新量框(force)照常
 * 重测。旧版本键条目仍可读、过闸即迁移进稳定键，不整页重测。
 */
export const BOX_CACHE_STABLE_KEY = 'refinedBoxesStable'
// 吸附版本闸（2026-12-27 13:25点验：78a吸附逻辑回滚后前端仍错——78a期间
// 量测/回退/无bands写回把吸附后错框持久化进条目，bands齐全时读时吸附
// 对已错单带框幂等、detail与前端同错不自愈）。条目无当前snapV=吸附口径
// 不可信，失效重测一次（重测失败仍走历史框回退不整页无框）；新写回一律
// 打snapV，之后命中秒出。升版只在吸附口径作废时用，不作日常升版。
// 2026-12-27 13:43冻结恢复b627：snapV 2→3，仅清3f761fb/03507b8期写回
// 错框缓存（首开重测一次、失败历史框回退），吸附规则本身回到b627口径。
// 2026-12-27 14:11紧急回滚aaf9ae1恢复98b08ca行为：snapV 4→5，仅清
// aaf9ae1期写回错框缓存，不再叠吸附规则。
export const BOX_SNAP_VERSION = 16 // 2026-12-28 周末卷15页眉/右半错框+单选Q8顶切题干，旧缓存首开重测一次
export function cacheEntrySnapCurrent (entry = {}) {
  return entry?.snapV === BOX_SNAP_VERSION
}
export const BOX_CACHE_LEGACY_KEYS = ['refinedBoxesV77', 'refinedBoxesV69', 'refinedBoxesV76', 'refinedBoxesV68', 'refinedBoxesV75', 'refinedBoxesV67']
export function pickCachedBoxEntry (result, pageNumber) {
  for (const k of [BOX_CACHE_STABLE_KEY, ...BOX_CACHE_LEGACY_KEYS]) {
    const all = result?.[k]
    const entry = all && typeof all === 'object' ? all[pageNumber] : null
    if (entry && entry.boxes && Object.keys(entry.boxes).length) return { entry, source: k }
  }
  return { entry: null, source: null }
}
/** 缓存复核硬检出：中等离群/弱检出/信段锚点类不作废好框，其余残留硬拒。 */
export function isHeightOutlierIssue (x) {
  return /框高\d+明显[大小]于同页中位/.test(String(x || ''))
}
/** 缓存条目是否锚点可疑兜底采用（两测一致+同侧签名坐实锚点坐标系坏）：
 * 新条目带 anchorSuspect 标记，旧条目只有 evidence.picked=runN-noanchor。
 * 这类框与坏锚点必然冲突，读缓存时不得再拿锚点闸拒它——2026-12-27
 * 期末复习3第1页实锤：好框每次打开被拒、重测约70秒失败再回退同一批框。 */
export function cacheEntryAnchorSuspect (entry = {}) {
  return entry.anchorSuspect === true || /-noanchor$/.test(String(entry.evidence?.picked || ''))
}
export function hardPartialIssues (issues, entry = {}) {
  if (entry.degradedPartial === true) return [] // 降级兜底框：同一残留不许读时清掉再无框循环，硬闸(锚点/框序/并排)端点另查
  return (issues || []).filter(x => {
    // 框高离群只扣分择优/逐题提示，绝不作废好框（2026-12-27期末复习3
    // 第1页：Q15框高87/中位32草图页脚型，离群硬检出凑残留整批拒绝、
    // 前端重试5次约7分钟整页无框）。吞邻行靠扣分选紧框，不靠整页拒绝。
    if (isHeightOutlierIssue(x) || x.includes('几乎无墨迹') || x.includes('粗锚点仅扣分')) return false
    if (entry.weakPartial === true && isWeakPartialIssue(x)) return false
    if ((entry.stemVerified === true || cacheEntryAnchorSuspect(entry)) && (x.includes('切掉本题答案行') || x.includes('只罩答案行'))) return false
    return true
  })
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
    if (!anchorsTrulySideBySide(anchors[ids[i]], anchors[ids[j]])) continue // 通用全宽锚点不算并排，不误拦顺序题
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
    .map((q, i) => ({ q, i, y: boxes[q.id] ? boxes[q.id].y : 10000 + i, cx: boxes[q.id]?.center ?? 500, box: boxes[q.id] }))
    // 同带只认锚点 x 真分开的并排题（左右序）；顺序题锚点间距可只有 40
    // （2026-12-19 21:20 周末卷16实锤：填空锚点 440/480/520/560 两两差40，
    // 旧「差≤40算同带」把 480 排在 440 前、560 排在 520 前，段按下标配题
    // 两两互换，平铺因框序逆序中止，只剩答案行部分框被闸拒绝、无框）。
    .sort((a, b) => {
      // 锚点 y 微差（≤12，同一行噪声级）不许翻转题序：2026-12-21 谭轶轩Day03
      // 实锤 Q2/Q3 锚点 257/256 差1px，非真并排却被排成 1,3,2，平铺把两题
      // 纵向带互换、框串题。微差时真并排按左右序，否则保清单相对序。
      if (Math.abs(a.y - b.y) <= 12) {
        return anchorsTrulySideBySide(a.box, b.box)
          ? (a.cx - b.cx) || (a.i - b.i)
          : (a.i - b.i)
      }
      return (Math.abs(a.y - b.y) <= 40 && anchorsTrulySideBySide(a.box, b.box)
        ? (a.cx - b.cx) || (a.i - b.i)
        : (a.y - b.y) || (a.cx - b.cx) || (a.i - b.i))
    })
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
  // 2题页（陈昊煜Day07第2页只有5(3)/6两题）旧口径 entries<3 整闸停用，
  // 第7题框落空白细条、答案行锚点在页顶远在框外仍入缓存永久命中。
  // 2锚点时只拦极端偏离（锚点距框>120，远超OCR答案行本身偏差量级），
  // 小偏仍放行不误杀；1锚点无据不判。
  if (entries.length === 2) {
    const far = entries.filter(([id, y]) => {
      const b = boxes[id]
      return y < b.y - 120 || y > b.y + b.height + 120
    })
    if (far.length) return { ok: false, anchors: 2, error: `2题页段题配对与答案行锚点极端不符：${far.length}/2 题框远离本题答案行，整批作废` }
    return { ok: true, anchors: 2 }
  }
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
export async function measurePageQuestionBoxes ({ imageBuffer, questions, anchorBoxes = null, onlyVendor = null, textLeft = 60, textRight = 960, freeOnly = false, noBackup = false, strongBackupOnly = false, vendorChain = null, maxAttempts = 4, extraInstruction = '', timeoutMs = 60000, subsetMode = false }) {
  const list = (questions || []).filter(q => q && q.id)
  if (!list.length) return { boxes: {}, raw: null, error: '无题目' }

  const jpeg = await sharp(imageBuffer).resize({ width: MEASURE_WIDTH, fit: 'inside' }).jpeg({ quality: 82 }).toBuffer()
  const imageDataURL = 'data:image/jpeg;base64,' + jpeg.toString('base64')

  // 栏目重启消歧（2026-12-19）：印刷题号会重复（选择1-5、填空1-4…），
  // 清单以「卷面第 i 题」为唯一身份，印刷题号只作定位参考，题干片段核对是哪道。
  const hint = list.map((q, i) => `卷面第${i + 1}题（印刷题号 ${q.question_number ?? '?'}${q.sub_no ? '(' + q.sub_no + ')' : ''}）：${String(q.content || '').replace(/\s+/g, ' ').slice(0, 42)}`).join('\n')
  // 子集模式（2026-12-26）：清单是整卷题目、页码数据缺失，本页只有其中
  // 连续一段。只切本页真能找到题干的题，段号=清单序号并逐段报印刷题号
  // 核对；不在本页的题绝不编段（编段尾部塌缩落页脚、整页作废）。
  const subsetHead = subsetMode
    ? `清单共 ${list.length} 道题（整卷题目，页码记录缺失），自上而下依次是：\n${hint}\n\n⛔ 本页只包含清单中的一部分题（连续一段），其余题在别的页上。请只给本页真能找到印刷题干的题切段，按自上而下顺序输出：segments 每段必须填 no=清单序号（卷面第几题，按题干片段认题）、printed_no=该段题号行上印的印刷题号数字、stem_head=本段 y_top 所在行在卷面上的原文前30字（照卷面抄、不许照抄清单题干；完形保留空号标记如 __14__ 并填 blank_no=该行印的空号数字；不是选项行；配题核对用，印刷题号与清单题号可能整体错位）；不在本页的题不要输出段，绝不许为了凑数给不存在的题编段、更不许把段压到页脚。段数应少于 ${list.length}（除非全卷题都在本页）。`
    : `本题共 ${list.length} 道题，自上而下依次是：\n${hint}\n\n请按这个顺序输出 ${list.length} 个纵向区段，segments 的 no 填卷面序号 1..${list.length}（不是印刷题号——栏目重启时印刷题号会重复，填重复题号会被判作废）；每段必须填 stem_head=该段 y_top 所在行起、卷面上该题题干句的原文前30字（不含题号）（照卷面抄，不是选项行；段首若是上一题的选项行，说明段整体上移一行，必须把 y_top 下移到本题题号行再抄）。`
  const userText = `${subsetHead}每段先核对题干片段与该行印刷文字对得上再定边界；最后几题也必须框住各自题干+作答，绝不许把末尾题压到页脚「第X页 共Y页」那一行。⛔ 每段必须对准清单里对应的题号行：输出前逐段核对，段的 y_top 必须落在该题号所在行上沿，不得整体下移一题（2026-12-16 实测第9、11题框偏到下一题）。栏目名（如「二、填空题」）不是题目，不要给它分段；栏目名同一行或题号行上方的手写演算属于紧随其后的那道题，并入该题段，绝不单独成段——单独成段会让后面每题框整体上移一题（2026-12-17 实测谭轶轩Day03第1-3题框连环上移）。⛔ 每段必须包含该题印刷题干：题干下方的手写解题过程属于本题，下一段只能从下一题印刷题号行开始；只含手写过程、不含印刷题干的段是错的（2026-12-16 实测填空题手写过程被切成下一题的薄条段、第5题段漏题干只剩作答区）。解答题尤其注意：印刷题干在手写过程上方，段上沿必须在印刷题干第一行之上，不许从手写过程第一行起切。⛔ 左右并排小题（如解答题1的两个计算小题并排）y_top/y_bottom 相同，但 x_left/x_right 必须左右分开，左题只框左半、右题只框右半，绝不许两题全宽共用。⛔ 多行题干（如填空题题干占两行）段的 y_top 必须落在该题第一行上沿，不许从第二行起切——漏掉第一行会让后面每题整体下移一题（2026-12-16 实测第10题漏首行、第11/12题连环偏位）。⛔ 选择题的选项行属于本题、必须在段内：段只罩题干一行、选项落在下一段里是错的（2026-12-26 实测英语单选每段只切一行、框整体上移一行）；下一段只能从下一题题号行开始。${extraInstruction ? '\n' + extraInstruction : ''}`

  const callOnce = async () => {
    const { callVisionCompletion } = await import('../config/ai.js')
    let content, vendor = null, model = null
    try {
      const r = await callVisionCompletion({
        imageDataURL,
        systemPrompt: MEASURE_PROMPT,
        userText,
        temperature: 0.1,
        maxTokens: 2048,
        // 量框是老师等着看的同步交互：单通道超时封顶 60s（旧默认 180s，
        // 一步挂死整页等几分钟，2026-12-22 实测 210s 超时靠前端重试）；
        // 超时即换链内下一通道，不影响异步 OCR 的 180s 口径。
        timeout: timeoutMs,
        ...(onlyVendor ? { onlyVendor } : {}),
        ...(freeOnly ? { freeOnly: true } : {}),
        ...(noBackup ? { noBackup: true } : {}),
        ...(strongBackupOnly ? { strongBackupOnly: true } : {}),
        ...(vendorChain ? { vendorChain } : {}),
      })
      content = r.content; vendor = r.vendorName || null; model = r.model || null
    } catch (e) {
      return { error: String(e?.message || e).slice(0, 600) } // 保留各通道失败明细，别截成只剩链尾
    }
    const obj = normalizeMeasureObj(content)
    return { obj, vendor, model, rawText: typeof content === 'string' ? content.slice(0, 400) : '' }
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
    const { obj, rawText, vendor, model } = r
    const segs = obj?.segments
    if (!Array.isArray(segs) || segs.length === 0) {
      lastErr = '返回不可解析' + (rawText ? `：${rawText.replace(/\s+/g, ' ').slice(0, 120)}` : '')
      continue
    }

    // ── 退化输出闸门（纯函数，回归测试 test/questionBoxMeasure.test.mjs 锁定）──
    const gate = subsetMode
      ? validateSubsetMeasureSegments(segs, list)
      : validateMeasureSegments(segs, list.length, list)
    if (!gate.ok) { lastErr = gate.error; continue }
    const sorted = gate.sorted
    // 段→清单题映射：普通模式段序=清单序；子集模式段号=清单序号
    const segListIdx = subsetMode ? gate.indices : sorted.map((_, i) => i)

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

    const snapToGap = (y) => snapBoundaryToGap(y, bands, maxSnap)

    // ── 组装 + 局部剔除 ──
    // [2026-09-20 泛化] 模型偶尔给个别题越出页面的坐标（如 y_bottom=1420，常见于
    // 页面底部的大题）或几乎零高的区间。**逐条剔除**这些段对应的题（前端对该题不画框），
    // 其余题照常出框 —— 比「整页作废、一个框都不出」强。
    // 但坏段超过半数 → 模型整体没看懂版面 → 整页作废。
    const boxes = {}
    let bad = 0
    let badDetail = []
    const droppedSegs = new Set(gate.droppedIndices || [])
    for (let i = 0; i < sorted.length; i++) {
      const li = segListIdx[i]
      // 塌缩/落页脚段已在闸门判定可剔除：该题不出框，其余照常（2026-12-26）
      if (droppedSegs.has(i)) { bad++; badDetail.push(`${li + 1}:塌缩/落页脚剔除`); continue }
      const seg = sorted[i]
      const rawTop = Number(seg.y_top)
      const rawBottom = Number(seg.y_bottom)
      if (!Number.isFinite(rawTop) || !Number.isFinite(rawBottom)) { bad++; badDetail.push(`${li + 1}:坐标非数值`); continue }
      // 模型编造越出页面 / 区间不足一行 → 这条不要
      if (rawTop < -10 || rawTop > 1010 || rawBottom < -10 || rawBottom > 1010 || (rawBottom - rawTop) < 12) {
        bad++; badDetail.push(`${li + 1}:[${rawTop}..${rawBottom}]`); continue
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
      if (bottom - top < 12) { bad++; badDetail.push(`${li + 1}:区间退化${top}..${bottom}`); continue }
      // 横向范围：仅同带并排段采信模型 x_left/x_right（单列题模型切半会截题，
      // 一律全宽）；最终分界由 splitSideBySideBoxes 按锚点 x 确定性收口。
      const normAnchors = normalizeAnchorBoxes(anchorBoxes)
      const sameBand = sorted.some((o, j) => j !== i && Math.abs(Number(o.y_top) - rawTop) <= 40
        && anchorsTrulySideBySide(normAnchors[list[li].id], normAnchors[list[segListIdx[j]].id])) // 锚点x未真分开不采信模型切半（第8/9题误切）
      let left = clamp(textLeft), right = clamp(textRight)
      const mxL = Number(seg.x_left), mxR = Number(seg.x_right)
      if (sameBand && Number.isFinite(mxL) && Number.isFinite(mxR) && mxR - mxL >= 120 && mxL >= 0 && mxR <= 1000) {
        left = clamp(mxL); right = clamp(mxR)
      }
      boxes[list[li].id] = { x: left, y: top, width: right - left, height: bottom - top, left, right }
    }
    if (bad > 0) badDetail = badDetail.slice(0, 5).join(', ')
    if (bad > 0 && (sorted.length - bad) / sorted.length < 0.5) {
      lastErr = `模型有效段不足一半（${sorted.length - bad}/${sorted.length}）：${badDetail}`
      continue
    }
    if (bad > 0) console.warn(`[questionBoxMeasure] ${sorted.length} 题剔除 ${bad} 条退化段（${badDetail}），其余 ${sorted.length - bad} 条正常出框`)
    const stemVerified = !subsetMode && stemTrustSegments({ stemReported: gate.stemReported, stemHits: gate.stemHits, boxes, list, anchorBoxes })
    const blankShiftsById = {}
    ;(gate.blankShifts || []).forEach((v, i) => { if (v) blankShiftsById[list[segListIdx[i]].id] = v })
    return { boxes: snapBoxesToLineBands(subsetMode ? withLeftRight(splitSideBySideBoxes(boxes, anchorBoxes)) : tileSequentialBoxes(splitSideBySideBoxes(boxes, anchorBoxes), list, anchorBoxes, bands, { trustSegments: stemVerified }), list, bands, { blankShifts: blankShiftsById, anchorBoxes }), raw: obj, bands, vendor, model, subsetIndices: subsetMode ? segListIdx : null, stemVerified, stemHits: gate.stemHits || 0, stemReported: gate.stemReported || 0, blankShifts: blankShiftsById }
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
/**
 * 段界落行带内时推到更近的带边（空白缝不压字）。吸附幅度封顶12：
 * 落在单行带内距带边≤约8，距边更远说明落在多行合并带内部（如
 * 2026-12-21陆晨曦Day08 Q4/Q5真分界430落在413..452合并带内，
 * 旧版吸到带顶413，平铺再吸附382，Q4末尾两行串进Q5）——
 * 此时模型原值比带边可信，不吸附。
 */
export function snapBoundaryToGap (y, bands, maxSnap = 40) {
  if (!bands?.length) return y
  const cap = Math.min(maxSnap, 12)
  for (const b of bands) {
    if (y > b.top && y < b.bottom) {
      const cand = (y - b.top) <= (b.bottom - y) ? b.top : b.bottom
      return Math.abs(cand - y) <= cap ? cand : y
    }
  }
  return y
}

/**
 * 弱部分框检出（2026-12-27谭轶轩Day02实锤）：「只罩答案行」靠锚点间距推断、
 * 「大片空白」靠墨迹覆盖推断，两条都是疑似级——作答区大片留白、下一题锚点
 * 落在作答区深处时都会误报。单测仍按残留拒绝（防真错位），但多测一致+
 * 题干强命中时只扣分不整页无框（见 measureBestOf 兜底）。误切半/留白未
 * 覆盖/切掉答案行是硬检出，不在此列。
 */
export function isWeakPartialIssue (x) {
  return String(x || '').includes('只罩答案行') || String(x || '').includes('大片空白')
}

export function scoreMeasureBoxes (boxesIn, list, anchorBoxes = null, bands = [], opts = {}) {
  const boxes = {}
  for (const [id, b] of Object.entries(boxesIn || {})) {
    if (!b) continue
    const left = Number.isFinite(b.left) ? b.left : (Number.isFinite(b.x) ? b.x : 60)
    const right = Number.isFinite(b.right) ? b.right : left + (Number.isFinite(b.width) ? b.width : 900)
    boxes[id] = { ...b, x: left, width: right - left, left, right }
  }
  const trustSegments = opts.trustSegments === true
  const anchorIssue = (x) => x.includes('切掉本题答案行') || x.includes('粗锚点仅扣分') || x.includes('只罩答案行')
  const rawIssues = partialBoxIssues(boxes, list, anchorBoxes, bands).filter(x => !trustSegments || !anchorIssue(x)) // 修复前部分框检出，扣完整性分；题干核对通过时锚点类检出不扣（锚点已证上移）
  // 二次平铺必须带同一页墨迹行带：无行带时精确下限把已吸附到间隙的
  // 分界重新顶回锚点+18切下一题题干（2026-12-21陈昊煜Day07实锤）。
  // 子集模式不平铺（2026-12-26 陈昊煜完形卷实锤：模型段690..715是对的，
  // 平铺把分界推到741、末题下沿补墨迹拉到890罩住整块选项行）。
  // 子集段本身已过连续/题干/偏移闸，信模型段界，只做并排分框。
  if (!opts.skipTile) tileSequentialBoxes(splitSideBySideBoxes(boxes, anchorBoxes), list, anchorBoxes, bands, { trustSegments })
  else splitSideBySideBoxes(boxes, anchorBoxes)
  snapBoxesToLineBands(boxes, list, bands, { blankShifts: opts.blankShifts || {}, anchorBoxes }) // 行带吸附收口：完形单带/单选两带/标题带排除
  const residualIssues = partialBoxIssues(boxes, list, anchorBoxes, bands).filter(x => !trustSegments || !anchorIssue(x)) // 修复后仍残留 → 闸门拒绝
  const anchors = normalizeAnchorBoxes(anchorBoxes)
  const anchorYs = Object.fromEntries(Object.entries(anchors).map(([id, b]) => [id, b.y]))
  const present = (list || []).filter(q => boxes[q.id])
  const coverage = list?.length ? present.length / list.length : 0
  // 锚点覆盖：框罩住本题答案行（±40）的比例；无锚点时以覆盖率作代理，不虚高
  const anchored = present.filter(q => Number.isFinite(anchorYs[q.id]))
  const anchorRatio = trustSegments ? coverage : anchored.length
    ? anchored.filter(q => anchorYs[q.id] >= boxes[q.id].y - 40 && anchorYs[q.id] <= boxes[q.id].y + boxes[q.id].height + 40).length / anchored.length
    : coverage
  // 框序单调：逆序次数与最大逆序幅度
  let prev = -Infinity, inversions = 0, maxDrop = 0
  for (const q of list || []) {
    const b = boxes[q.id]; if (!b) continue
    if (b.y < prev - 40) { inversions++; maxDrop = Math.max(maxDrop, prev - b.y) }
    prev = Math.max(prev, b.y)
  }
  const monoScore = Math.max(0, 15 - inversions * 5 - maxDrop / 20)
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
    if (!anchorsTrulySideBySide(anchors[ids[i]], anchors[ids[j]])) continue
    sidePairs++
    const overlapX = Math.min(boxRight(a), boxRight(b)) - Math.max(boxLeft(a), boxLeft(b))
    const narrower = Math.min(boxRight(a) - boxLeft(a), boxRight(b) - boxLeft(b))
    const centersIn = [ids[i], ids[j]].every(id => anchors[id].center >= boxLeft(boxes[id]) - 60 && anchors[id].center <= boxRight(boxes[id]) + 60)
    if (overlapX <= narrower * 0.5 && centersIn) sideGood++
  }
  const sideRatio = sidePairs ? sideGood / sidePairs : 1
  const parts = {
    coverage: Math.round(coverage * 20),
    anchor: Math.round(anchorRatio * 25),
    monotonic: Math.round(monoScore),
    heights: Math.round(heightRatio * 10),
    sideBySide: Math.round(sideRatio * 10),
    // 完整性：题干缺失型部分框（留白未覆盖/误切半/只罩答案行）逐处扣分，
    // 部分框不得再拿满分100（2026-12-19晚实锤）；修复后残留另走闸门拒绝。
    // 同文案问题只扣一处（并排共用分界，见下方 gatingResidual 注释）
    completeness: Math.round(20 * Math.max(0, 1 - new Set(rawIssues).size * 0.35)),
  }
  const score = parts.coverage + parts.anchor + parts.monotonic + parts.heights + parts.sideBySide + parts.completeness
  const gates = [validateBoxOrder(boxes, list), validateFinalBoxes(boxes, list, { anchorYs }),
    ...(trustSegments ? [] : [validateAnchorBoxes(boxes, anchorYs)]), validateSideBySideBoxes(boxes, anchorBoxes)]
  const failed = gates.find(g => !g.ok)
  // 零墨迹只扣完整性分、不进残留拒绝计数：行带检出对浅色印刷题干可能
  // 整行漏检（2026-12-21陈昊煜Day07第1/2题正常框墨迹=0），拿它凑满
  // ≥2残留会把每测都拒掉整页无框；多测择优靠扣分选真框即可。
  // 粗锚点错位检出同理只扣分不拒绝（见 partialBoxIssues）；同一问题
  // 文案重复出现只算一处：并排两题共用同一分界、同题号（周末卷16
  // Q10/Q11均为题1）下沿切答案行文案逐字相同，旧口径计2处残留把
  // 对齐测整批误拒、错位测反而胜出（2026-12-22实锤）。
  const gatingResidual = [...new Set(residualIssues.filter(x => !x.includes('几乎无墨迹') && !x.includes('粗锚点仅扣分') && !isHeightOutlierIssue(x)))] // 框高离群只扣分不整批拒绝（期末复习3整页无框实锤）
  const partialFailed = gatingResidual.length >= 2 || gatingResidual.some(x => x.includes('误切半'))
  const ok = !failed && !partialFailed && coverage >= 0.5 && present.length > 0
  return { boxes, score, parts, ok, residualIssues, gatingResidual, gateFailed: !!failed, coverage, error: ok ? null : (failed?.error || (partialFailed ? `部分框未修回：${residualIssues.join('；')}` : `有效框不足一半（${present.length}/${list?.length || 0}）`)) }
}

/** 中位拼框候选（原端点平铺逻辑下沉）：逐题中位+边界共识平铺，并排对跳过平铺。 */
export function combineMeasureRuns (runsBoxes, list, anchorBoxes = null, bands = [], opts = {}) {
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
    && anchorsTrulySideBySide(anchors[orderedQs[i].id], anchors[orderedQs[i + 1].id])
  const bounds = orig.slice(0, -1).map((o, i) => {
    if (sideBySidePair(i)) return null
    const pairs = runs.map(run => {
      const a = run[orderedQs[i].id], b = run[orderedQs[i + 1].id]
      return a && b ? { aBottom: a.y + a.height, bTop: b.y } : null
    }).filter(Boolean)
    // 段间栏目题条带（周末卷16第3/4题：各测下沿378/上沿404、栏目题带
    // 383..403在两框之间）：单分界拼框会把上沿拉回栏目题上方再包进来，
    // 上下界分开取各测中位，保留栏目题在两框之间的证据给平铺窄规则。
    const titleRuns = pairs.filter(p => (bands || []).some(bd => (bd.top >= p.aBottom + 2
      && bd.bottom <= p.bTop + 2 && bd.bottom >= p.bTop - 6 && bd.bottom - bd.top >= 12 && bd.bottom - bd.top <= 28)
      // 合并大带型（2026-12-23期末复习3 Q7：段间24栏目题墨迹与题干
      // 连成640..719大带）：同平铺窄规则，上下界分开保留条带证据。
      || (p.bTop - p.aBottom >= 16 && bd.top >= p.aBottom - 2 && bd.top < p.bTop && bd.bottom > p.bTop + 28)
      // 下沿合并型（2026-12-23周末卷16 Q9：标题与上一题图墨迹合并
      // 612..700、带底贴下一段顶）：上下界分开，防拼框把下沿拉回标题。
      || (p.bTop - p.aBottom >= 16 && bd.bottom - bd.top > 28
        && bd.top < p.aBottom - 40 && bd.bottom <= p.bTop + 2 && bd.bottom >= p.bTop - 6)))
    if (pairs.length && titleRuns.length * 2 >= pairs.length) {
      return { bottom: med(pairs.map(p => p.aBottom)), top: med(pairs.map(p => p.bTop)) + 4 }
    }
    const perRun = pairs.map(p => {
      const gapRun = p.bTop - p.aBottom // 留白大部归下一题含题干，不取中点（中点仍漏题干首行）
      return Math.round(gapRun > 8 ? p.aBottom + Math.max(4, Math.min(28, gapRun * 0.25)) : (p.aBottom + p.bTop) / 2)
    })
    const bound = perRun.length ? med(perRun) : Math.round((o.bottom + orig[i + 1].y) / 2)
    return { bottom: bound, top: bound }
  })
  for (let i = 0; i < ordered.length; i++) {
    const top = i > 0 && bounds[i - 1] != null ? bounds[i - 1].top : orig[i].y
    const bottom = i < ordered.length - 1 && bounds[i] != null ? bounds[i].bottom : orig[i].bottom
    // 首题上沿不-4：各测上沿已平铺定版，-4会把上沿推进上方卷头合并带，
    // 随后平铺整带吞入包卷头（2026-12-22周末卷16上沿131→127→43实锤）；
    // 题间分界-4是邻行露一截的外扩，保留。
    // 并排第二题不-4：单元上沿由第一题分界定，第二题单独-4会把单元
    // 上沿再拉高4（2026-12-23期末复习3 Q8上沿658探进栏目题下沿，
    // Q7本已662）；正常分界型第一题已-4，单元上沿不变。
    const topAdj = i === 0 || (i > 0 && sideBySidePair(i - 1)) ? top : top - 4
    ordered[i].y = Math.max(0, topAdj); ordered[i].height = Math.max(12, bottom + 4 - topAdj)
  }
  return snapBoxesToLineBands(tileSequentialBoxes(splitSideBySideBoxes(boxes, anchorBoxes), list, anchorBoxes, bands, { trustSegments: opts.trustSegments === true }), list, bands, { anchorBoxes })
}

/**
 * 通道链轮换：全链按 variant 轮换首选（百炼额度2026-12-21已重置，
 * 同页实测其量框质量后决定去留，不再垫底钉死），上一测错误里点名的
 * 失败/冷却通道降到链尾（避开刚失败通道，链内冷却跳过机制照常生效）。
 */
export function rotateMeasureChain (chain, variant = 0, lastError = '') {
  const steps = [...(chain || [])]
  if (steps.length < 3) return steps
  const off = ((variant % steps.length) + steps.length) % steps.length
  let rotated = [...steps.slice(off), ...steps.slice(0, off)]
  const err = String(lastError || '')
  if (err) {
    const failed = rotated.filter(s => s.model && err.includes(s.model))
    if (failed.length && failed.length < rotated.length) {
      rotated = [...rotated.filter(s => !failed.includes(s)), ...failed]
    }
  }
  return rotated
}

/**
 * 一次请求内多测择优编排。measureFn(variant, lastError) 由端点注入
 * （换通道顺序/提示在此发生）；本函数负责打分、早停、预算与择优。
 * 早停：两测过闸且框位一致（中位稳定）；或已测≥3且最佳分≥92。
 * 全通道冷却立即停（防自打限流），等前端按 retryAfter 再来。
 */
// attempts 诊断错误上限（2026-12-19）：旧 300 字把「各通道」摘要截在中段，
// health 看不到尾部通道失败原因；放宽到能容纳完整各通道摘要（≤1500）+主错误，
// 仍封顶防 health 膨胀（冷却即停轮，失败 attempts 通常只有 1 条）。
export const ATTEMPT_ERROR_MAX = 1600
export async function measureBestOf ({ measureFn, list, anchorBoxes = null, maxRuns = 4, deadlineMs = 170000, now = Date.now, subsetMode = false }) {
  // 子集模式（2026-12-26 老卷页码缺失）：清单是整卷题，本页只有连续一段，
  // 覆盖率/完整性按本测实际出框的子集算（子集本身已过连续+印刷题号闸），
  // 否则 10/30 框永远判覆盖不足、整页无框。普通模式口径不变。
  const scoreListOf = (boxes) => subsetMode
    ? (list || []).filter(q => boxes?.[q.id])
    : list
  const started = now()
  const attempts = []
  const okRuns = []
  const anchorGateRuns = [] // 只被锚点闸拒的测（锚点本身可疑时兜底，见下）
  const weakPartialRuns = [] // 只被弱部分框检出拒的测（多测一致+题干强命中时兜底，见下）
  const partialRuns = [] // 只因部分框残留被拒的测（硬闸全过）：全测如此时降级兜底出框
  let pageBands = [] // 同一页图行带各测相同，任一测带回即可供打分/拼框二次平铺
  let lastError = ''
  // 单测执行+记账（结果按 run 序入账，并行首对也保持确定性）。
  // durationMs/vendor/model 进 attempts（2026-12-22）：量框 63–213s 无从归因
  // 是哪测、哪通道慢，health 此前只有分数没有耗时。
  const runOne = async (i, errForVariant) => {
    const t0 = now()
    let r
    try { r = await measureFn(i, errForVariant) } catch (e) { r = { boxes: {}, error: String(e?.message || e) } }
    return { i, r, durationMs: Math.max(0, now() - t0) }
  }
  const record = ({ i, r, durationMs }) => {
    const diag = { durationMs, vendor: r?.vendor || null, model: r?.model || null }
    if (!r || r.error || !Object.keys(r.boxes || {}).length) {
      lastError = r?.error || '未量到框'
      attempts.push({ run: i + 1, score: 0, ok: false, error: String(lastError).slice(0, ATTEMPT_ERROR_MAX), ...diag })
      return
    }
    if (Array.isArray(r.bands) && r.bands.length) pageBands = r.bands
    const scored = scoreMeasureBoxes(r.boxes, scoreListOf(r.boxes), anchorBoxes, pageBands, { skipTile: subsetMode, trustSegments: r.stemVerified === true, blankShifts: r.blankShifts || {} })
    // 诊断（2026-12-21）：模型原始段界进 attempts，health 可见段本身下移还是
    // 平铺分界推过下一题题干（陈昊煜Day07第2/3、7/8分界一线之差无据可查）。
    const rawSegs = Array.isArray(r.raw?.segments)
      ? r.raw.segments.map(s => [Math.round(Number(s.y_top)), Math.round(Number(s.y_bottom))])
      : null
    attempts.push({ run: i + 1, score: scored.score, ok: scored.ok, error: scored.error, parts: scored.parts, rawSegs, stemHits: r.stemHits ?? null, stemReported: r.stemReported ?? null, stemVerified: r.stemVerified === true, blankShifts: r.blankShifts || {}, blankNos: Array.isArray(r.raw?.segments) ? r.raw.segments.map(x => x.blank_no ?? null) : null, ...diag })
    if (scored.ok) okRuns.push({ run: i + 1, boxes: scored.boxes, score: scored.score, parts: scored.parts, stemHits: r.stemHits ?? null, stemReported: r.stemReported ?? null, stemVerified: r.stemVerified === true, blankShifts: r.blankShifts || {} })
    else {
      lastError = scored.error
      if (/罩不住本题答案行/.test(scored.error || '')) anchorGateRuns.push({ run: i + 1, boxes: scored.boxes, score: scored.score, stemStrong: (r.stemReported || 0) >= 3 && (r.stemHits || 0) * 3 >= (r.stemReported || 0) * 2 })
      // 弱部分框兜底候选：残留全是弱检出、其余评分项满分（覆盖/锚点/
      // 单调/段高/并排无一扣分）、题干强命中（报≥3且命中≥2/3）。单测
      // 不放行——题干是模型自报，真错位框也可能自报对；须多测一致互证。
      const stemStrong = (r.stemReported || 0) >= 3 && (r.stemHits || 0) * 3 >= (r.stemReported || 0) * 2
      const restFull = scored.parts.coverage === 20 && scored.parts.anchor === 25
        && scored.parts.monotonic === 15 && scored.parts.heights === 10 && scored.parts.sideBySide === 10
      if (stemStrong && restFull && scored.gatingResidual?.length
        && scored.gatingResidual.every(isWeakPartialIssue)) {
        weakPartialRuns.push({ run: i + 1, boxes: scored.boxes, score: scored.score, residual: scored.gatingResidual })
      }
      if (!scored.gateFailed && scored.coverage >= 0.5 && scored.gatingResidual?.length) {
        partialRuns.push({ run: i + 1, boxes: scored.boxes, score: scored.score, parts: scored.parts, residual: scored.gatingResidual, stemVerified: r.stemVerified === true, stemStrong, blankShifts: r.blankShifts || {} })
      }
    }
  }
  // 锚点系统性缩放签名：框外锚点≥3且≥80%同侧（段题配错是两侧乱偏）。
  const anchorSuspectSig = (boxes) => {
    const anchors = normalizeAnchorBoxes(anchorBoxes)
    let below = 0, above = 0
    for (const q of list || []) {
      const b = boxes[q.id], a = anchors[q.id]
      if (!b || !a) continue
      if (a.y > b.y + b.height + 40) below++
      else if (a.y < b.y - 40) above++
    }
    const outside = below + above
    return outside >= 3 && Math.max(below, above) / outside >= 0.8
      ? { outside, same: Math.max(below, above) } : null
  }
  const hasAgreeingPartner = (run) => anchorGateRuns.some(o => o !== run && measureBoxesAgree(run.boxes, o.boxes, 20))
  const shouldStop = () => {
    if (attempts.some(a => maxCooldownLeftSec(a.error))) return true // 全通道冷却不陪绑再测
    // 子集闸门错误确定性复现（2026-12-26 线上四测同错、整链被打进
    // 429/403 冷却）：同错连犯两次即停，前端按 retryAfter 再来。
    if (subsetMode && attempts.length >= 2 && !okRuns.length) {
      const [a, b] = attempts.slice(-2)
      if (a.error && a.error === b.error) return true
      // 本页无清单题两测同证即停（印刷序列可略有出入，前缀同即同结论）
      if (String(a.error || '').startsWith('子集本页无清单题')
        && String(b.error || '').startsWith('子集本页无清单题')) return true
    }
    // 子集两测同类闸门失败即停（U6首开1.5-2分钟实锤：配题无解错误文案
    // 每测段号不同、同错判据永不触发，测满4轮串行白等；两测都子集闸拒
    // 且无合格测，继续测只烧通道，停测走历史框兜底/前端稍后重试）。
    if (subsetMode && attempts.length >= 2 && !okRuns.length
      && attempts.slice(-2).every(a => String(a.error || '').startsWith('子集'))) return true
    // 已有合格/降级候选且耗时超60秒即停（首开速度铁律：不再为共识
    // 串行测满4轮到90-120秒；候选已过硬闸，择优口径不变）。
    if (now() - started > 60000 && (okRuns.length || partialRuns.length)) return true
    // 子集首测合格+题干强命中单测停（完形completeness恒0、五项难满分，
    // 强证据早停够不着；过闸+分≥86+命中≥2/3即停）。
    if (subsetMode && okRuns.length === 1) {
      const x = okRuns[0]
      if (x.score >= 86 && x.stemReported >= 5 && x.stemHits * 3 >= x.stemReported * 2) return true
    }
    // 锚点可疑已坐实（≥2测只被锚点闸拒、框位一致、缩放签名齐）立即停测
    // 走下方兜底（2026-12-22晚）：旧口径测满4轮——锚点整体放大时正常测
    // 永远过不了锚点闸，白等两轮串行调用（整页可超前端210s超时、首次
    // 请求失败靠重试才出框）；更糟的是照锚点把段拉到页脚的坏测可能过闸
    // 被选中。停测后兜底判据不变，不放宽任何闸门。
    if (anchorGateRuns.length >= 2 &&
      anchorGateRuns.some(r => hasAgreeingPartner(r) && anchorSuspectSig(r.boxes) && (!okRuns.length || r.stemStrong))) return true
    // 弱部分框兜底已坐实（≥2测只被弱检出拒、框位一致）立即停测走兜底：
    // 旧口径测满4轮全被同一弱检出拒（谭Day02四测score86、约78秒），
    // 前端再连环重试整页无框，白烧通道额度。
    if (!okRuns.length && weakPartialRuns.length >= 2 &&
      weakPartialRuns.some(r => weakPartialRuns.some(o => o !== r && measureBoxesAgree(r.boxes, o.boxes, 20)))) return true
    // 首测强证据单测早停（2026-12-27首开70-95秒实锤：单测9-28秒、串行两测
    // 20-46秒+撞车重试）。判据须齐：过闸+五项满分（completeness除外，英语
    // 卷恒0）+题干自报全命中且报≥3。弱证据仍两测互证，闸门不放宽。
    if (okRuns.length === 1) {
      const x = okRuns[0], p = x.parts || {}
      if (p.coverage === 20 && p.anchor === 25 && p.monotonic === 15 && p.heights === 10 && p.sideBySide === 10
        && x.stemReported >= 5 && x.stemHits === x.stemReported ) return true // health锚点实数全0（前端未传marks），锚点门槛使早停永不触发、U6首生成>120秒重试；题干全命中报≥5+高分即强证据
    }
    if (okRuns.length >= 2) {
      const [a, b] = okRuns.slice(-2)
      if (measureBoxesAgree(a.boxes, b.boxes)) return true
      // 两测都高分且框位基本一致（±20）也早停（2026-12-22 提速）：旧口径
      // ±12 一致才停，差 13–20px 就多测一轮串行视觉调用（实测整页
      // 63–213s 的大头）；中位拼框与共识罚分照常，离群测（偏一题
      // >40px）不在此列、仍测第三轮定共识。
      if (a.score >= 92 && b.score >= 92 && measureBoxesAgree(a.boxes, b.boxes, 20)) return true
    }
    // 两测过闸但框位不一致（>20）不许靠高分早停（2026-12-27周末卷16实锤：
    // run1段界对score93、run3段整体下移约36 score100，3测早停后两测中位
    // 取上中位=下移测，Q4罩标题/Q5串Q6/Q7切题干）。不一致就测满轮次
    // 让第三测过闸定共识；一致或已有同意对才早停。
    // 子集降级已坐实早停（陈卷首开61-180秒实锤）：2测partial且题干强命中+
    // 残留全留白/框高离群，降级判据已齐，再测只是串行白等。
    if (subsetMode && !okRuns.length && partialRuns.length >= 2
      && partialRuns.filter(r => r.stemStrong === true && r.residual.every(x => x.includes('留白') || isHeightOutlierIssue(x))).length >= 2) return true
    if (attempts.length >= 3 && okRuns.length && Math.max(...okRuns.map(x => x.score)) >= 92
      && okRuns.some((x, i) => okRuns.some((y, j) => j > i && measureBoxesAgree(x.boxes, y.boxes, 20)))) return true
    return false
  }
  // 串行测（2026-12-19 实锤：并行同打一条链→全通道 429 冷却陪绑，
  // test/aiVendorChainGuard F4 锁定，不得并行）。
  for (let i = 0; i < maxRuns; i++) {
    if (shouldStop()) break
    if (i > 0 && now() - started > deadlineMs) break
    record(await runOne(i, lastError))
  }
  const candidates = okRuns.map(x => ({ label: `run${x.run}`, boxes: x.boxes, score: x.score, rank: x.score, stemVerified: x.stemVerified === true, blankShifts: x.blankShifts || {} }))
  // 中位拼框只认同意对或≥3测过闸（两测不一致时上中位恒等于偏下那测，
  // 周末卷16回归实锤）；两测不一致且无第三测时选单测最高分，不拼。
  const medianEligible = okRuns.length >= 3
    || (okRuns.length === 2 && measureBoxesAgree(okRuns[0].boxes, okRuns[1].boxes, 20))
  if (!subsetMode && medianEligible && !measureRunsDisagree(okRuns.map(x => x.boxes), list)) { // 子集不拼中位：combineMeasureRuns内部平铺会拉长末框罩选项（2026-12-26实锤）
    const medianTrust = okRuns.filter(x => x.stemVerified).length * 2 >= okRuns.length
    const combined = combineMeasureRuns(okRuns.map(x => x.boxes), list, anchorBoxes, pageBands, { trustSegments: medianTrust })
    if (combined) {
      const scored = scoreMeasureBoxes(combined, scoreListOf(combined), anchorBoxes, pageBands, { skipTile: subsetMode, trustSegments: medianTrust })
      attempts.push({ run: 'median', score: scored.score, ok: scored.ok, error: scored.error, parts: scored.parts })
      // 中位边界历史上更稳（漏末行少），同分附近优先；但拼坏被闸拒时绝不采用
      if (scored.ok) candidates.push({ label: 'median', boxes: scored.boxes, score: scored.score, rank: Math.min(100, scored.score + 2), stemVerified: medianTrust })
    }
  }
  // 弱部分框兜底（2026-12-27谭轶轩Day02实锤）：四测段界几乎一致、题干
  // 命中5-6/6、其余评分项满分，只因「题1框高43明显小于锚点间距140」+
  // 「题2框高174墨迹覆盖仅10%」两条弱检出凑满≥2残留整批拒绝，前端
  // 连环重试整页无框。题2实为作答区大片留白（题干带231..246、作答
  // 墨迹385起）、题1锚点间距被题2作答区锚点280拉大，框本身是对的。
  // 判据须齐：≥2测只被弱检出拒（硬检出/锚点闸/框序闸一律不兜底）+
  // 两测框位一致（±20独立互证）+每测题干强命中与其余项满分（record
  // 处已筛）。齐了采用分最高测，attempts留痕，不静默放行。
  if (!candidates.length && weakPartialRuns.length >= 2) {
    const tries = weakPartialRuns
      .filter(r => weakPartialRuns.some(o => o !== r && measureBoxesAgree(r.boxes, o.boxes, 20)))
      .sort((a, b) => b.score - a.score)
    if (tries.length) {
      const pick = tries[0]
      attempts.push({ run: 'weak-partial-consensus', score: pick.score, ok: true, error: `弱部分框检出（${pick.residual.join('；')}）但多测框位一致且题干强命中，兜底采用run${pick.run}` })
      candidates.push({ label: `run${pick.run}-weakpartial`, boxes: pick.boxes, score: pick.score, rank: pick.score, weakPartial: true })
    }
  }
  // 锚点坐标系可疑兜底（2026-12-22谭轶轩期末复习3实锤）：原图核对末题
  // 题干约88%、页脚约91%，模型三测段界865..900是对的；答案行锚点却整体
  // 放大（末题993、偏移随题号20→128递增），锚点闸把对框整批作废、前端
  // 重试8次无框。判据须三条齐：①≥2测只被锚点闸拒；②其中两测框位一致
  // （±20，独立测互相印证段界）；③框外锚点几乎全在同一侧（系统性缩放
  // 签名，段题配错是两侧乱偏）。齐了才丢锚点重打分，其余闸门照常全过
  // 才采用；attempts 留痕，不静默放行。
  // 2026-12-27同页复发：顺坏锚点整体下移的测反而「合格」99分，旧口径
  // 只在无合格测时兜底，下移测被选中入缓存（Q7框罩印刷9/11题）。两测
  // 一致+同侧签名+题干强命中坐实锚点可疑时，兜底压过顺锚点的合格测。
  if (anchorGateRuns.length >= 2) {
    // 逐个试有一一致伙伴的测（分高优先）：旧口径只试第一对，该对残留/
    // 闸门不过就整页失败等前端重试，另一测本可过（2026-12-22晚）。
    const tries = anchorGateRuns.filter(r => hasAgreeingPartner(r) && (!candidates.length || r.stemStrong)).sort((a, b) => b.score - a.score)
    for (const pair of tries) {
      const sig = anchorSuspectSig(pair.boxes)
      if (sig) {
        const { outside, same } = sig
        // 直接采用该测已平铺/并排分框的成品框（再丢锚点重平铺会把并排题
        // 竖切成上下全宽框）；只复核非锚点闸门与非锚点残留。
        const gates = [validateBoxOrder(pair.boxes, list), validateFinalBoxes(pair.boxes, list), validateSideBySideBoxes(pair.boxes, anchorBoxes)]
        const failed = gates.find(g => !g.ok)
        const residual = [...new Set(partialBoxIssues(pair.boxes, list, anchorBoxes, pageBands)
          .filter(x => !x.includes('几乎无墨迹') && !x.includes('粗锚点仅扣分') && !x.includes('切掉本题答案行') && !x.includes('只罩答案行') && !isHeightOutlierIssue(x)))]
        const ok = !failed && residual.length < 2 && !residual.some(x => x.includes('误切半'))
        attempts.push({ run: 'anchor-suspect', score: pair.score, ok, error: ok ? `锚点坐标系可疑（框外${outside}个同侧${same}个、两测框位一致），丢锚点闸采用run${pair.run}` : (failed?.error || `部分框未修回：${residual.join('；')}`) })
        if (ok) { candidates.push({ label: `run${pair.run}-noanchor`, boxes: pair.boxes, score: pair.score, anchorSuspect: true, stemVerified: pair.stemVerified === true, rank: candidates.length ? Math.max(...candidates.map(c => c.rank)) + 1 : pair.score }); break }
      }
    }
  }
  // 降级兜底（2026-12-27铁律：闸门不许造成整页无框干等）：全测只因
  // 部分框残留被拒、硬闸（框序/锚点/并排/末框）全过时，采用最佳测出框
  // 并留痕，页面有框可看；错框风险靠扣分择优+逐题残留证据，不靠无框。
  const degradedTries = partialRuns.filter(r => (partialRuns.some(o => o !== r && measureBoxesAgree(r.boxes, o.boxes, 20))
    && (r.stemStrong === true || r.residual.some(x => !isWeakPartialIssue(x))))
    // 子集完形（陈周末卷六第2页实锤）：三测段界互差>20无同意对、残留全是
    // 留白未覆盖/框高离群，但题干命中15/15——段题配对可信，降级采用最佳测
    // 带blankShifts入缓存（锚定修正错行），否则回退旧错框且每次打开重测65-180秒。
    || (subsetMode && r.stemStrong === true && r.residual.every(x => x.includes('留白') || isHeightOutlierIssue(x)))
    // 旧卷后页（2026-12-28周末卷15第3页实锤）：多测硬闸全过、覆盖过半，
    // 只因墨迹/留白等非弱残留被拒且测间框位互差>20无同意对，旧判据整页
    // 无框、前端30秒后重测同一失败循环。非弱残留多测互证已量到本页，
    // 降级采用最佳测入缓存出框；全弱残留仍不放行（防真错位靠自报）。
    || (partialRuns.length >= 2 && r.residual.some(x => !isWeakPartialIssue(x)))
    // 数学解答页（2027-01-01勾股卷第2页实锤）：单测硬闸全过、残留全是
    // 弱检出（作答区大片空白墨迹覆盖低）、题干强命中5/6、锚点分≥20
    // （答案行大多罩住，独立于模型自报的证据），另一测被锚点闸拒、
    // 无同意对，旧判据整页无框每开重测。证据齐降级采用，不靠自报放行。
    || (attempts.length >= 2 && r.stemStrong === true && r.score >= 70 && (r.parts?.anchor ?? 0) >= 20
      && r.residual.every(isWeakPartialIssue)))
  if (!candidates.length && degradedTries.length) {
    const pick = [...degradedTries].sort((a, b) => b.score - a.score)[0]
    attempts.push({ run: 'degraded-partial', score: pick.score, ok: true, error: `全测部分框残留（${pick.residual.join('；')}），硬闸全过，降级采用run${pick.run}出框不整页无框` })
    candidates.push({ label: `run${pick.run}-degraded`, boxes: pick.boxes, score: pick.score, rank: pick.score, degradedPartial: true, stemVerified: pick.stemVerified, blankShifts: pick.blankShifts || {} })
  }
  if (!candidates.length) {
    const informative = [...attempts].sort((a, b) => String(b.error || '').length - String(a.error || '').length)[0]
    return { boxes: {}, error: informative?.error || lastError || '多测均未量到合格框', attempts, picked: null, score: 0, bands: pageBands }
  }
  // 共识偏离罚分（2026-12-21陆晨曦Day08实锤）：run2模型段整体下移一题
  // （Q4段355..510吞Q5题干），却因无部分框检出拿满分100，压过两测一致
  // 的96分与中位98分被选中，Q4/Q5/Q6连环串题。单测打分看不出段题配错，
  // 多测共识能：与中位拼框任一题上沿偏离>20的候选按偏离扣rank，
  // 离群测不得靠满分压过共识。
  const medianCand = candidates.find(c => c.label === 'median')
  if (medianCand) {
    for (const c of candidates) {
      if (c === medianCand) continue
      let maxDev = 0
      for (const q of list || []) {
        const a = c.boxes[q.id], b = medianCand.boxes[q.id]
        if (a && b) maxDev = Math.max(maxDev, Math.abs(a.y - b.y))
      }
      if (maxDev > 20) c.rank -= (maxDev - 20) / 2
    }
  }
  candidates.sort((a, b) => b.rank - a.rank)
  const best = candidates[0]
  return { boxes: best.boxes, error: null, attempts, picked: best.label, score: best.score, bands: pageBands, blankShifts: best.blankShifts || {}, stemVerified: best.stemVerified === true, anchorSuspect: best.anchorSuspect === true, weakPartialAccepted: best.weakPartial === true, degradedPartialAccepted: best.degradedPartial === true }
}

const clamp = (v) => Math.max(0, Math.min(1000, Number.isFinite(v) ? v : 0))
