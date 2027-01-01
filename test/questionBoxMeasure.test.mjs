/**
 * 复核页定位框「实测」管线的退化输出闸门测试。
 *
 * 判据本体：`server/services/questionBoxMeasure.js` 的 `validateMeasureSegments`。
 *
 * 样本取自库内真实数据（2026-09-20 实测）：
 *   · 卷1 第3页（5636fc30）—— 17、18 两道解答题**左右并排**，模型正确返回
 *     两者 y_top/y_bottom 完全相同（83..206 / 86..205）。**必须放行**。
 *   · 主 OCR 的失效模式 —— 整页 8 题 y 等差恒 150、height 全同，**必须拦下**。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { validateMeasureSegments, normalizeMeasureObj, orderQuestionsForMeasure, validateBoxOrder, measureCacheSignature } from '../server/services/questionBoxMeasure.js'

const seg = (no, yTop, yBottom) => ({ no, y_top: yTop, y_bottom: yBottom })

test('并排题共用同一纵向带 → 放行（2026-09-20 卷1第3页真实样本）', () => {
  const segs = [
    seg(17, 86, 205), seg(18, 86, 205),
    seg(19, 205, 438), seg(20, 438, 600), seg(21, 600, 930),
  ]
  const r = validateMeasureSegments(segs, 5)
  assert.equal(r.ok, true)
  assert.equal(r.sorted.length, 5)
  // 17/18 的区间相等，是本次放宽的目的，不能被判成退化
  assert.deepEqual([r.sorted[0].y_top, r.sorted[1].y_top], [86, 86])
})

test('单栏连续分区 → 放行（2026-09-20 卷2第2页真实样本）', () => {
  const segs = [
    seg(13, 48, 125), seg(14, 125, 206), seg(15, 206, 267), seg(16, 267, 339),
    seg(17, 339, 416), seg(18, 416, 502), seg(19, 502, 563), seg(20, 563, 660),
    seg(21, 660, 714), seg(22, 714, 752), seg(23, 752, 818), seg(24, 818, 866),
    seg(25, 866, 914), seg(26, 914, 960),
  ]
  assert.equal(validateMeasureSegments(segs, 14).ok, true)
})

test('段数不符 → 拦下', () => {
  const segs = [seg(1, 100, 200), seg(2, 200, 300)]
  const r = validateMeasureSegments(segs, 3)
  assert.equal(r.ok, false)
  assert.match(r.error, /段数不符：期望 3 实得 2/)
})

test('空/非数组 → 拦下', () => {
  assert.equal(validateMeasureSegments([], 1).ok, false)
  assert.equal(validateMeasureSegments(null, 1).ok, false)
  assert.equal(validateMeasureSegments({ segments: [] }, 1).ok, false)
})

test('坐标非数值 → 拦下', () => {
  const r = validateMeasureSegments([seg(1, 'abc', 200)], 1)
  assert.equal(r.ok, false)
  assert.match(r.error, /非数值/)
})

test('纵向整体乱序 → 拦下（第 2 题排到第 1 题上面）', () => {
  const segs = [seg(1, 400, 500), seg(2, 100, 200), seg(3, 600, 700)]
  const r = validateMeasureSegments(segs, 3)
  assert.equal(r.ok, false)
  assert.match(r.error, /乱序/)
})

test('容差内的轻微逆序 → 放行（模型整数抖动）', () => {
  // 第 2 题比第 1 题高 6（< ORDER_TOLERANCE=8），不算乱序
  const segs = [seg(1, 106, 200), seg(2, 100, 160), seg(3, 300, 400)]
  assert.equal(validateMeasureSegments(segs, 3).ok, true)
})

test('所有题 y_top 完全相同 → 拦下（整页占位失效模式）', () => {
  const segs = Array.from({ length: 8 }, (_, i) => seg(i + 1, 500, 500 + (i + 1) * 20))
  const r = validateMeasureSegments(segs, 8)
  assert.equal(r.ok, false)
  assert.match(r.error, /共用同一纵向带/)
})

test('已知边界：「等差均分」型占位本闸门【拦不住】，是有意为之', () => {
  // 主 OCR 的典型占位产物：8 题 y 等差恒 150、height 全同（2026-09-20 A/B 实测值）。
  // 本闸门**放行**它，因为「数值完全均匀」在两种情形下无法区分：
  //   ① 模型偷懒按题数均分（坏）；② 卷面本身每行一题、行距均匀，正确测量结果就是均匀的（好）。
  // 若强行拦下，会误伤 ② 那类密集单行卷面 → 整页一个框都不出。
  // 所以防御手段是 prompt 本身（短调用会真的去量，见 _probe_measure_v2.mjs），不是这条闸门。
  // 若将来要补，只能引入与数值无关的信号（例如回读页图墨迹核对），不要在这里加阈值。
  const segs = Array.from({ length: 8 }, (_, i) => seg(i + 1, 60 + i * 110, 60 + i * 110 + 110)) // 等差均分但在页内（原样本末段top=1176已越页，现被页脚闸拦）
  assert.equal(validateMeasureSegments(segs, 8).ok, true)
})

test('题数 < 3 时不套用「共用同一带」闸门（单/双题页无统计意义）', () => {
  const segs = [seg(1, 0, 1000)]
  assert.equal(validateMeasureSegments(segs, 1).ok, true)
  const two = [seg(1, 0, 500), seg(2, 0, 500)]
  assert.equal(validateMeasureSegments(two, 2).ok, true)
})

test('按 no 排序后再判乱序（模型可能乱序返回数组）', () => {
  const segs = [seg(3, 600, 700), seg(1, 100, 200), seg(2, 300, 400)]
  const r = validateMeasureSegments(segs, 3)
  assert.equal(r.ok, true)
  assert.deepEqual(r.sorted.map(s => s.no), [1, 2, 3])
})

// ── [2026-09-20 泛化] 新增闸门：题号连续性 + 逆序容差放宽 ──

test('题号不连续（缺 no:2、两个 no:13）→ 拦下（2026-09-20 590fc5b6 第1页真实样本）', () => {
  // 14 题页模型返回缺 no:2、两个 no:13 —— 段数恰好凑成 14 骗过了旧闸门，
  // 但 sorted[i] 与题目清单无法对齐。必须整页作废。
  const segs = [
    seg(1, 203, 275), seg(3, 275, 346), seg(4, 346, 438), seg(5, 438, 549),
    seg(6, 549, 585), seg(7, 585, 621), seg(8, 621, 668), seg(9, 668, 704),
    seg(10, 704, 740), seg(11, 740, 776), seg(14, 812, 848), seg(12, 848, 884),
    seg(13, 884, 920), seg(13, 776, 812),
  ]
  const r = validateMeasureSegments(segs, 14)
  assert.equal(r.ok, false)
  assert.match(r.error, /题号不连续/)
})

test('题号从 0 开始（兼容整体偏移）→ 放行', () => {
  const segs = [seg(0, 100, 200), seg(1, 200, 300), seg(2, 300, 400)]
  assert.equal(validateMeasureSegments(segs, 3).ok, true)
})

test('相邻小题互换（逆序 29 < 容差 40）→ 放行（2026-09-20 007113e4 第4页真实样本）', () => {
  // q23 被拆成两条记录，模型把两条标反：no:3 给了下面那段(468..507)、no:4 给了上面那段(439..468)。
  // 逆序量 29 < 40 → 放行。两条框仍然各自盖住 23 题的小问区域，没画到别的题。
  const segs = [seg(1, 143, 205), seg(2, 143, 205), seg(3, 468, 507), seg(4, 439, 468), seg(5, 712, 742), seg(6, 742, 770)]
  assert.equal(validateMeasureSegments(segs, 6).ok, true)
})

test('模型整体错乱（逆序 108 > 容差 40）→ 拦下（2026-09-20 590fc5b6 第1页残留形态）', () => {
  // 即使题号连续，但第 13 题的 y_top=884 在第 12 题的 776 之下（差 108）→ 整体错乱，必须拦。
  const segs = [
    seg(1, 203, 275), seg(2, 275, 346), seg(3, 346, 438), seg(4, 438, 549),
    seg(5, 549, 585), seg(6, 585, 621), seg(7, 621, 668), seg(8, 668, 704),
    seg(9, 704, 740), seg(10, 740, 776), seg(11, 776, 812), seg(12, 884, 920),
    seg(13, 776, 812), seg(14, 812, 848),
  ]
  const r = validateMeasureSegments(segs, 14)
  assert.equal(r.ok, false)
  assert.match(r.error, /乱序/)
})


// ── 2026-11-06：模型返回裸数组导致整页无配图（徐汇一模 p1/p4 实测）────────────
test('裸数组（无 segments 包裹）→ 归一成 segments', () => {
  // 徐汇一模 p1 真实形状：6 段，元素字段是 no / y_top / y_bottom
  const raw = '```json\n[ {"no": 1, "y_top": 148, "y_bottom": 302}, {"no": 2, "y_top": 302, "y_bottom": 376}, {"no": 3, "y_top": 376, "y_bottom": 470}, {"no": 4, "y_top": 470, "y_bottom": 560}, {"no": 5, "y_top": 560, "y_bottom": 700}, {"no": 6, "y_top": 700, "y_bottom": 880} ]\n```'
  const obj = normalizeMeasureObj(raw)
  assert.ok(obj && Array.isArray(obj.segments), '裸数组必须被归一成 segments')
  assert.equal(obj.segments.length, 6)
  // 归一后必须能直接过闸门（修复前这里恒判「返回不可解析」）
  assert.equal(validateMeasureSegments(obj.segments, 6).ok, true)
})

test('裸数组前后带解释文字 → 仍能解析', () => {
  const raw = '下面是切段结果：\n[{"no":1,"y_top":100,"y_bottom":200},{"no":2,"y_top":200,"y_bottom":300}]\n以上。'
  const obj = normalizeMeasureObj(raw)
  assert.equal(obj?.segments?.length, 2)
})

test('标准对象包裹 / 围栏 → 解析不变', () => {
  assert.equal(normalizeMeasureObj('{"segments":[{"no":1,"y_top":1,"y_bottom":9}]}').segments.length, 1)
  assert.equal(normalizeMeasureObj('```json\n{"segments":[{"no":1,"y_top":1,"y_bottom":9}]}\n```').segments.length, 1)
  // 已是对象/数组时不得改形状
  assert.equal(normalizeMeasureObj({ segments: [{ no: 1 }] }).segments.length, 1)
  assert.equal(normalizeMeasureObj([{ no: 1 }, { no: 2 }]).segments.length, 2)
})

test('stem_head 带 LaTeX 反斜杠（\\sqrt 非法 JSON 转义）→ 修复后解析（2026-12-27 谭期末复习3实锤）', () => {
  // 模型原文：stem_head 里写 \sqrt，JSON 里 \s 是非法转义，整串 parse 失败
  // ⇒「返回不可解析」白烧一测、老师页面还看到 ```json 原文报错。
  const raw = '```json {"segments":[{"no":1,"y_top":165,"y_bottom":215,"x_left":60,"x_right":960,"stem_head":"在二次根式 \\sqrt{11xy}、\\sqrt{x}"},{"no":2,"y_top":215,"y_bottom":300,"stem_head":"化简 \\frac{1}{2}"}]} ```'
  const obj = normalizeMeasureObj(raw)
  assert.ok(obj && Array.isArray(obj.segments), 'LaTeX 反斜杠不得整批作废')
  assert.equal(obj.segments.length, 2)
  assert.match(obj.segments[0].stem_head, /sqrt/)
  // 合法转义不得被修复逻辑改坏
  const ok = normalizeMeasureObj('{"segments":[{"no":1,"y_top":1,"y_bottom":9,"stem_head":"a\\nb \\u6839"}]}')
  assert.equal(ok.segments[0].stem_head, 'a\nb 根')
})

test('认不出的输出 → null（不许瞎猜）', () => {
  assert.equal(normalizeMeasureObj('抱歉，我无法识别这张图'), null)
  assert.equal(normalizeMeasureObj(''), null)
  assert.equal(normalizeMeasureObj(null), null)
  // 对象但 segments 不是数组 → 不伪造
  assert.equal(normalizeMeasureObj('{"segments":"oops"}'), null)
})

// 2026-12-19 周末卷16第8/9/10题串题回归
test('题号栏目重启（重复题号）→ 保卷面序不排序', () => {
  const qs=[1,2,3,4,5,1,2,3,4,1,2].map((n,i)=>({id:'q'+i,question_number:n}))
  assert.deepEqual(orderQuestionsForMeasure(qs).map(q=>q.id), qs.map(q=>q.id))
})
test('题号唯一乱序 → 按题号升序', () => {
  const qs=[4,5,1,2,6,3].map(n=>({id:'q'+n,question_number:n}))
  assert.deepEqual(orderQuestionsForMeasure(qs).map(q=>q.question_number),[1,2,3,4,5,6])
})
test('小题号标签5(3)不剥成53：第2页[5(3),6]保序、乱序也排对', () => {
  const qs=[{id:'a',question_number:'5(3)'},{id:'b',question_number:'6'}]
  assert.deepEqual(orderQuestionsForMeasure(qs).map(q=>q.id),['a','b'])
  assert.deepEqual(orderQuestionsForMeasure([...qs].reverse()).map(q=>q.id),['a','b'])
  const page1=[1,2,3,4,'5(1)','5(2)'].map((n,i)=>({id:'q'+i,question_number:n}))
  assert.deepEqual(orderQuestionsForMeasure(page1).map(q=>q.id), page1.map(q=>q.id))
})
test('框序逆序（第10题框到卷面上部）→ 闸门拦下不入缓存', () => {
  const qs=[8,9,10].map(n=>({id:'q'+n,question_number:n}))
  const boxes={q8:{y:600},q9:{y:700},q10:{y:150}}
  assert.equal(validateBoxOrder(boxes,qs).ok,false)
  assert.equal(validateBoxOrder({q8:{y:500},q9:{y:600},q10:{y:700}},qs).ok,true)
})
test('缓存签名随题集/页图变化', () => {
  const a=[{id:'q1',question_number:1}]
  assert.notEqual(measureCacheSignature(a,'u1'),measureCacheSignature(a,'u2'))
  assert.notEqual(measureCacheSignature(a,'u1'),measureCacheSignature([{id:'q2',question_number:1}],'u1'))
  assert.equal(measureCacheSignature(a,'u1'),measureCacheSignature(a,'u1'))
})

import { measureRetryWaitMs, measureBoxesAgree } from '../server/services/questionBoxMeasure.js'

test('量框重试等待：冷却剩 Ns 就等到冷却结束，不再 8s 白重试', () => {
  assert.equal(measureRetryWaitMs('通道 Bailian:qwen3.8-flash 瞬时限流冷却中（剩 52s），跳过', 2), 54000)
  assert.equal(measureRetryWaitMs('段数不符', 2), 8000)
  assert.equal(measureRetryWaitMs('剩 999s', 2), 75000) // 上限防无限等
})

test('两测框位一致判定：上下沿差≤12 一致，缺题/差大不一致', () => {
  const a = { q1: { y: 100, height: 80 }, q2: { y: 200, height: 60 } }
  assert.equal(measureBoxesAgree(a, { q1: { y: 108, height: 76 }, q2: { y: 195, height: 66 } }), true)
  assert.equal(measureBoxesAgree(a, { q1: { y: 150, height: 80 }, q2: { y: 200, height: 60 } }), false)
  assert.equal(measureBoxesAgree(a, { q1: { y: 100, height: 80 } }), false)
})

import { validateFinalBoxes, maxCooldownLeftSec } from '../server/services/questionBoxMeasure.js'
// 2026-12-19晚 周末卷16第7-11题错框回归
test('印刷题号重复（栏目重启）+段序单调 → 按输出顺序配题不作废', () => {
  const segs = [1,2,3,4,5,1,2,3].map((no,i)=>({no, y_top:100+i*90, y_bottom:190+i*90}))
  const g = validateMeasureSegments(segs, 8)
  assert.equal(g.ok, true)
  assert.deepEqual(g.sorted.map(s=>s.y_top), segs.map(s=>s.y_top))
})
test('印刷题号重复且段序不单调 → 作废', () => {
  const segs = [{no:1,y_top:500,y_bottom:600},{no:1,y_top:100,y_bottom:200},{no:2,y_top:700,y_bottom:800}]
  assert.equal(validateMeasureSegments(segs,3).ok,false)
})
test('末尾段压到页脚横条 → 作废重试', () => {
  const segs = [{no:1,y_top:100,y_bottom:300},{no:2,y_top:300,y_bottom:600},{no:3,y_top:948,y_bottom:962}]
  assert.equal(validateMeasureSegments(segs,3).ok,false)
  const thin = [{no:1,y_top:100,y_bottom:300},{no:2,y_top:300,y_bottom:600},{no:3,y_top:700,y_bottom:712}]
  assert.equal(validateMeasureSegments(thin,3).ok,false)
})
test('成品框塌缩/页脚横条 → 闸门拦下不入缓存', () => {
  const qs=[9,10,11].map(n=>({id:'q'+n,question_number:n}))
  assert.equal(validateFinalBoxes({q9:{y:700,height:80},q10:{y:948,height:12},q11:{y:962,height:12}},qs).ok,false)
  assert.equal(validateFinalBoxes({q9:{y:700,height:80},q10:{y:790,height:70},q11:{y:870,height:60}},qs).ok,true)
})
test('多通道冷却取最大值等重试', () => {
  assert.equal(maxCooldownLeftSec('gemini剩 60s kimi剩 60s deepseek剩 52s'),60)
  assert.equal(measureRetryWaitMs('a剩 52s b剩 60s',2),62000)
  assert.equal(maxCooldownLeftSec('段数不符'),0)
})
import { validateAnchorBoxes, isChannelMeasureError } from '../server/services/questionBoxMeasure.js'
test('锚点闸门：段题配错（框罩不住本题答案行）→ 整批作废', () => {
  // 周末卷16形态：第7题框落选择区、第11题框罩整个计算区，锚点在各自答案行
  const boxes = { q7:{y:150,height:80}, q8:{y:300,height:60}, q9:{y:880,height:40}, q10:{y:920,height:30}, q11:{y:700,height:180} }
  const anchors = { q7:520, q8:600, q9:660, q10:760, q11:860 }
  assert.equal(validateAnchorBoxes(boxes, anchors).ok, false)
  const good = { q7:{y:480,height:90}, q8:{y:570,height:70}, q9:{y:640,height:60}, q10:{y:700,height:110}, q11:{y:810,height:110} }
  assert.equal(validateAnchorBoxes(good, anchors).ok, true)
  // 锚点不足3个不判；单个锚点偏（OCR答案行本身偏）不误杀整批
  assert.equal(validateAnchorBoxes(boxes, { q7:520 }).ok, true)
  // 2题页（陈昊煜Day07第2页）：框落空白细条、锚点远在框外>120 → 作废；
  // 小偏（≤120）放行不误杀
  assert.equal(validateAnchorBoxes({ q7:{y:800,height:40}, q8:{y:60,height:700} }, { q7:120, q8:700 }).ok, false)
  assert.equal(validateAnchorBoxes({ q7:{y:60,height:200}, q8:{y:300,height:400} }, { q7:120, q8:700 }).ok, true)
  assert.equal(validateAnchorBoxes(good, { ...anchors, q7:100 }).ok, true)
})
test('通道类失败判定：冷却/502/额度停重试，段数不符可重试', () => {
  assert.equal(isChannelMeasureError('通道 SenseNova:kimi-k3 瞬时限流冷却中（剩 52s）'), true)
  assert.equal(isChannelMeasureError('gemini 502 Bad Gateway'), true)
  assert.equal(isChannelMeasureError('段数不符：期望 11 实得 9'), false)
  assert.equal(isChannelMeasureError('返回不可解析'), false)
})

import { normalizeAnchors, extractAnchorY, orderQuestionsByAnchors, measureRunsDisagree } from '../server/services/questionBoxMeasure.js'
// 2026-12-19晚 周末卷16映射错乱回归：栏目重启11题（选择1-3/填空1-6/解答1-2）
const RESTART11 = [1,2,3,1,2,3,4,5,6,1,2].map((n,i)=>({id:'q'+(i+1),question_number:n}))
const ANCH11 = { q1:150,q2:210,q3:275,q4:360,q5:420,q6:475,q7:535,q8:595,q9:655,q10:745,q11:855 }
const GOOD11 = Object.fromEntries(RESTART11.map((q,i)=>[q.id,{y:ANCH11[q.id]-25,height:55}]))
test('重启11题：清单序被打乱时按锚点序重排回卷面序', () => {
  const scrambled = [RESTART11[6],RESTART11[7],RESTART11[8],RESTART11[9],RESTART11[10],RESTART11[0],RESTART11[1],RESTART11[2],RESTART11[3],RESTART11[4],RESTART11[5]]
  assert.deepEqual(orderQuestionsByAnchors(scrambled, ANCH11).map(q=>q.id), RESTART11.map(q=>q.id))
  // 锚点覆盖不足不重排
  assert.deepEqual(orderQuestionsByAnchors(scrambled, {q1:150}).map(q=>q.id), scrambled.map(q=>q.id))
})
test('锚点间距40的顺序题不算同带：周末卷16实锤锚点序须严格按y（并排对仍左→右）', () => {
  // 2026-12-19 21:20 health detail 实锤：清单序锚点 150/210/310/480/440/560/520/620/680/820/820，
  // 旧同带容差40把 480/440、560/520 两对顺序题当同带保原序，段题两两互换。
  const wide = (y) => ({ y, left: 130, right: 870, center: 500 })
  const anchors = {
    q1: wide(150), q2: { y: 210, left: 130, right: 680, center: 405 }, q3: wide(310),
    q4: wide(480), q5: wide(440), q6: wide(560), q7: wide(520), q8: wide(620), q9: wide(680),
    q10: { y: 820, left: 130, right: 480, center: 305 }, q11: { y: 820, left: 480, right: 870, center: 675 },
  }
  assert.deepEqual(orderQuestionsByAnchors(RESTART11, anchors).map(q => q.id),
    ['q1', 'q2', 'q3', 'q5', 'q4', 'q7', 'q6', 'q8', 'q9', 'q10', 'q11'])
  // 并排题锚点y差25（手写行错位）仍按左右序，不被y序翻转
  const sideOffset = { ...anchors, q10: { ...anchors.q10, y: 845 }, q11: { ...anchors.q11, y: 820 } }
  assert.deepEqual(orderQuestionsByAnchors(RESTART11, sideOffset).map(q => q.id).slice(-2), ['q10', 'q11'])
})
test('锚点y微差不翻转题序：谭轶轩Day03 Q2/Q3锚点257/256差1px保清单序', () => {
  const list = [1,2,3,4,5,6].map(n=>({id:'q'+n,question_number:n}))
  const anchors = {
    q1:{y:196,left:139,right:252,center:196},
    q2:{y:257,left:135,right:269,center:202},
    q3:{y:256,left:268,right:323,center:296},
    q4:{y:272,left:487,right:573,center:530},
    q5:{y:480,left:371,right:691,center:531},
    q6:{y:574,left:196,right:722,center:459},
  }
  assert.deepEqual(orderQuestionsByAnchors(list, anchors).map(q=>q.id),
    ['q1','q2','q3','q4','q5','q6'])
})
test('重启11题：实锤错乱映射（7框选择区/9大框/11框填空区）被锚点闸拦下', () => {
  const bad = { ...GOOD11, q7:{y:120,height:60}, q8:{y:190,height:30}, q9:{y:630,height:300}, q10:{y:570,height:55}, q11:{y:395,height:170} }
  assert.equal(validateAnchorBoxes(bad, ANCH11).ok, false)
  assert.equal(validateAnchorBoxes(GOOD11, ANCH11).ok, true)
})
test('锚点归一：0-1坐标/字段名/字符串可解析，平铺占位整批丢弃', () => {
  assert.equal(extractAnchorY({y_min:0.535}), 535)
  assert.equal(extractAnchorY('{"top":420}'), 420)
  assert.deepEqual(normalizeAnchors({a:100,b:250,c:400,d:550,e:700}), {}) // 等差150平铺占位
  assert.deepEqual(normalizeAnchors({a:0.15,b:0.36,c:0.655}), {a:150,b:360,c:655})
})
test('多测映射分歧：各测配题不一致不许中位硬拼，一致/小抖动放行', () => {
  const runA = GOOD11
  const runB = Object.fromEntries(RESTART11.map((q,i)=>[q.id,{y:GOOD11[RESTART11[(i+5)%11].id].y,height:55}])) // 整体错位5题的另一套映射
  const runC = Object.fromEntries(RESTART11.map(q=>[q.id,{y:GOOD11[q.id].y+8,height:55}]))
  assert.equal(measureRunsDisagree([runA,runB], RESTART11), true)
  assert.equal(measureRunsDisagree([runA,runC], RESTART11), false)
  assert.equal(measureRunsDisagree([runA], RESTART11), false)
})

import { extractAnchorBox, normalizeAnchorBoxes, splitSideBySideBoxes, validateSideBySideBoxes, MEASURE_PROMPT } from '../server/services/questionBoxMeasure.js'
// 2026-12-19晚 周末卷16第10/11题：同为解答题1左右并排计算小题，
// health实证 top=702 bottom=857 anchor=820 完全相同、全宽共用互相串入。
const SIDE_BOXES = () => ({
  q9: { x: 60, y: 600, width: 900, height: 90 },
  q10: { x: 60, y: 702, width: 900, height: 155 },
  q11: { x: 60, y: 702, width: 900, height: 155 },
})
const SIDE_ANCHORS = {
  q9: { y: 655, left: 120, right: 420, center: 270 },
  q10: { y: 820, left: 150, right: 380, center: 265 },
  q11: { y: 820, left: 620, right: 850, center: 735 },
}
test('并排小题横向分框：左题只框左半、右题只框右半，单列题不切', () => {
  const boxes = splitSideBySideBoxes(SIDE_BOXES(), SIDE_ANCHORS)
  assert.equal(boxes.q10.left, 60)
  assert.ok(boxes.q10.right >= 380 && boxes.q10.right <= 620, `q10右界${boxes.q10.right}应在两锚点之间`)
  assert.equal(boxes.q11.left, boxes.q10.right)
  assert.equal(boxes.q11.right, 960)
  assert.deepEqual([boxes.q9.left, boxes.q9.right], [60, 960]) // 单列全宽不误切
  assert.equal(validateSideBySideBoxes(boxes, SIDE_ANCHORS).ok, true)
})
test('并排闸门：锚点x明显分开却全宽共用/框完全相同 → 拒绝', () => {
  assert.equal(validateSideBySideBoxes(SIDE_BOXES(), SIDE_ANCHORS).ok, false)
})
test('单列上下叠题不误切：上下沿与锚点y拉开时保持全宽', () => {
  const boxes = {
    a: { x: 60, y: 100, width: 900, height: 80 },
    b: { x: 60, y: 190, width: 900, height: 80 },
    c: { x: 60, y: 280, width: 900, height: 80 },
  }
  const anchors = { a: { y: 140, left: 100, right: 300, center: 200 }, b: { y: 235, left: 600, right: 800, center: 700 }, c: { y: 325, left: 100, right: 300, center: 200 } }
  const out = splitSideBySideBoxes(boxes, anchors)
  for (const id of ['a', 'b', 'c']) assert.deepEqual([out[id].left, out[id].right], [60, 960])
  assert.equal(validateSideBySideBoxes(out, anchors).ok, true)
})
test('锚点横向解析：x/width、x_min/x_max、0-1坐标系、left/right/center', () => {
  assert.deepEqual(extractAnchorBox({ y: 820, x: 150, width: 230 }), { y: 820, left: 150, right: 380, center: 265, height: null })
  assert.deepEqual(extractAnchorBox({ y: 0.82, x_min: 0.62, x_max: 0.85 }), { y: 820, left: 620, right: 850, center: 735, height: null })
  assert.equal(normalizeAnchorBoxes(SIDE_ANCHORS).q11.center, 735)
})
test('量框提示词要求并排左右分段、单列全宽', () => {
  assert.match(MEASURE_PROMPT, /x_left\/x_right 必须分开/)
  assert.match(MEASURE_PROMPT, /单列题.*全宽/)
})

import { scoreMeasureBoxes, measureBestOf, rotateMeasureChain } from '../server/services/questionBoxMeasure.js'
// 2026-12-19晚 多测择优回归：量框返回但段题配对不稳定被闸整批拒绝、等6分半无框
const REVERSED11 = () => ({ ...Object.fromEntries(Object.entries(GOOD11).map(([k, v]) => [k, { ...v }])), q7: { y: 405, height: 55 } })
test('打分：正常框过闸高分，逆序框被拒且分更低，parts五项齐全', () => {
  const good = scoreMeasureBoxes(GOOD11, RESTART11, ANCH11)
  const bad = scoreMeasureBoxes(REVERSED11(), RESTART11, ANCH11)
  assert.equal(good.ok, true)
  assert.equal(bad.ok, false)
  assert.match(bad.error, /逆序|锚点/)
  assert.ok(good.score > bad.score, `${good.score} 应高于 ${bad.score}`)
  assert.deepEqual(Object.keys(good.parts).sort(), ['anchor', 'completeness', 'coverage', 'heights', 'monotonic', 'sideBySide'])
})
test('多测择优：首测逆序被拒、次测正常 → 同请求内采用正常测，不整请求失败', async () => {
  const runs = [{ boxes: REVERSED11() }, { boxes: GOOD11 }, { boxes: Object.fromEntries(Object.entries(GOOD11).map(([k, v]) => [k, { y: v.y + 5, height: v.height }])) }]
  let calls = 0
  const r = await measureBestOf({ list: RESTART11, anchorBoxes: ANCH11, measureFn: async () => runs[calls++] })
  assert.equal(r.error, null)
  assert.ok(r.picked, '应有采用测')
  assert.equal(r.attempts[0].ok, false)
  assert.ok(Math.abs(r.boxes.q7.y - GOOD11.q7.y) <= 30, `q7框上沿${r.boxes.q7.y}应贴近正常测${GOOD11.q7.y}`)
  assert.equal(Object.keys(r.boxes).length, 11)
})
test('多测择优：两测高分基本一致早停少测一轮，attempts带耗时与通道', async () => {
  let calls = 0
  const shifted = Object.fromEntries(Object.entries(GOOD11).map(([k, v]) => [k, { ...v, y: v.y + 16 }]))
  const runs = [{ boxes: GOOD11, vendor: 'Bailian', model: 'qwen3.8-flash' }, { boxes: shifted, vendor: 'HuihuiyunGemini', model: 'gemini-3.8-flash' }]
  const r = await measureBestOf({ list: RESTART11, anchorBoxes: ANCH11, measureFn: async () => runs[calls++] })
  assert.equal(calls, 2, '两测差16px且都高分应早停，不测第三轮')
  assert.equal(r.error, null)
  assert.ok(r.attempts.slice(0, 2).every(a => Number.isFinite(a.durationMs) && a.vendor && a.model))
})

test('多测择优：全测不合格才失败无框（最多4测），attempts记录每测得分与拒绝原因', async () => {
  let calls = 0
  const r = await measureBestOf({ list: RESTART11, anchorBoxes: ANCH11, measureFn: async () => { calls++; return { boxes: REVERSED11() } } })
  assert.equal(calls, 4)
  assert.deepEqual(r.boxes, {})
  assert.ok(r.error)
  assert.equal(r.attempts.length, 4)
  assert.ok(r.attempts.every(a => a.ok === false && a.error && Number.isFinite(a.score)))
})
test('多测择优：全通道冷却立即停轮不陪绑；链轮换百炼永远垫底、失败通道降位', async () => {
  let calls = 0
  const r = await measureBestOf({ list: RESTART11, anchorBoxes: ANCH11, measureFn: async () => { calls++; return { boxes: {}, error: '通道冷却中（剩52s）' } } })
  assert.equal(calls, 1) // 冷却立即停，绝不陪绑再测
  assert.deepEqual(r.boxes, {})
  const chain = [{ vendor: 'HuihuiyunGemini', model: 'gemini-3.8-flash' }, { vendor: 'SenseNova', model: 'kimi-k3' }, { vendor: 'ZenMux', model: 'z-ai/glm-4.6v-flash-free' }, { vendor: 'Bailian', model: 'qwen3.8-flash' }]
  // 百炼重置后不再垫底钉死：全链轮换，variant0 以链首（百炼）为首选
  const bailianFirst = [chain[3], chain[0], chain[1], chain[2]]
  assert.equal(rotateMeasureChain(bailianFirst, 0)[0].vendor, 'Bailian')
  assert.equal(rotateMeasureChain(chain, 1)[0].model, 'kimi-k3') // 换首选通道
  const demoted = rotateMeasureChain(chain, 0, 'gemini-3.8-flash 限流冷却中（剩30s）')
  assert.notEqual(demoted[0].model, 'gemini-3.8-flash') // 避开刚失败通道
  assert.equal(demoted.at(-1).model, 'gemini-3.8-flash') // 失败通道降链尾
})

import { anchorsTrulySideBySide, tileSequentialBoxes, partialBoxIssues, combineMeasureRuns } from '../server/services/questionBoxMeasure.js'
// 2026-12-19晚 周末卷16第8/9题误切+第10/11题下移漏题干、score100实锤回归
const GENERIC = (y) => ({ y, left: 130, right: 870, center: 500 })
test('通用全宽锚点上下题不切半：模型切的左右半框恢复全宽', () => {
  const boxes = {
    q8: { x: 60, y: 560, width: 450, height: 70, left: 60, right: 510 },
    q9: { x: 510, y: 575, width: 450, height: 55, left: 510, right: 960 },
  }
  const anchors = { q8: GENERIC(600), q9: GENERIC(655) }
  assert.equal(anchorsTrulySideBySide(anchors.q8, anchors.q9), false)
  const out = splitSideBySideBoxes(boxes, anchors)
  assert.deepEqual([out.q8.left, out.q8.right], [60, 960])
  assert.deepEqual([out.q9.left, out.q9.right], [60, 960])
  assert.equal(validateSideBySideBoxes(out, anchors).ok, true) // 顺序题不被并排闸误拦
})
test('框下移上扩含题干：分界吸附墨迹间隙，上一框吞掉的下一题首行还回', () => {
  const list = [{ id: 'q9', question_number: 9 }, { id: 'q10', question_number: 10 }]
  const boxes = {
    q9: { x: 60, y: 600, width: 900, height: 130, left: 60, right: 960 }, // 下沿730吞了第10题题干首行
    q10: { x: 60, y: 755, width: 900, height: 102, left: 60, right: 960 }, // top755漏题干(约702)
  }
  const anchors = { q9: GENERIC(655), q10: { y: 820, left: 150, right: 380, center: 265 } }
  const bands = [
    { top: 640, bottom: 658 }, { top: 702, bottom: 720 }, // 第9题作答行 / 第10题题干首行
    { top: 728, bottom: 744 }, { top: 812, bottom: 830 },
  ]
  const out = tileSequentialBoxes(boxes, list, anchors, bands)
  assert.ok(out.q10.y <= 702, `q10上沿${out.q10.y}应上扩到题干首行702之上`)
  assert.equal(out.q9.y + out.q9.height, out.q10.y) // 平铺无留白无重叠
  assert.ok(out.q9.y + out.q9.height > 655, 'q9仍罩住本题作答行')
})
test('真并排仍左右分且整体上扩：第10/11题下移后上沿回到题干、左右不串', () => {
  const list = [{ id: 'q9', question_number: 9 }, { id: 'q10', question_number: 10 }, { id: 'q11', question_number: 11 }]
  const boxes = {
    q9: { x: 60, y: 600, width: 900, height: 90, left: 60, right: 960 },
    q10: { x: 60, y: 755, width: 900, height: 102, left: 60, right: 960 },
    q11: { x: 60, y: 755, width: 900, height: 102, left: 60, right: 960 },
  }
  const bands = [{ top: 640, bottom: 658 }, { top: 702, bottom: 720 }, { top: 812, bottom: 830 }]
  const split = splitSideBySideBoxes(boxes, SIDE_ANCHORS)
  assert.ok(split.q10.right <= 620 && split.q11.left === split.q10.right, '真并排左右分开')
  const out = tileSequentialBoxes(split, list, SIDE_ANCHORS, bands)
  assert.ok(out.q10.y <= 702 && out.q11.y <= 702, `10/11上沿${out.q10.y}/${out.q11.y}应含题干702`)
  assert.equal(out.q10.y, out.q11.y)
  assert.ok(out.q10.right <= 620 && out.q11.left >= 380, '平铺不破坏左右分框')
})
test('评分惩罚部分框：误切半+留白未覆盖不得满分，修复后框全宽平铺', () => {
  const list = [{ id: 'q8', question_number: 8 }, { id: 'q9', question_number: 9 }, { id: 'q10', question_number: 10 }]
  const boxes = {
    q8: { x: 60, y: 560, width: 450, height: 45, left: 60, right: 510 },
    q9: { x: 510, y: 575, width: 450, height: 40, left: 510, right: 960 },
    q10: { x: 60, y: 755, width: 900, height: 102, left: 60, right: 960 },
  }
  const anchors = { q8: GENERIC(595), q9: GENERIC(655), q10: { y: 820, left: 150, right: 380, center: 265 } }
  assert.ok(partialBoxIssues(boxes, list, anchors).length >= 2)
  const r = scoreMeasureBoxes(boxes, list, anchors)
  assert.ok(r.score < 100, `部分框得分${r.score}不得满分`)
  assert.ok(r.parts.completeness < 20)
  assert.deepEqual([r.boxes.q8.left, r.boxes.q8.right], [60, 960])
  assert.deepEqual([r.boxes.q9.left, r.boxes.q9.right], [60, 960])
  assert.ok(r.boxes.q10.y < 755, 'q10上沿已上扩')
})
test('部分框修不回整批拒绝：通用锚点只框左半且无跨度可恢复', () => {
  const list = [{ id: 'a', question_number: 1 }, { id: 'b', question_number: 2 }]
  const boxes = {
    a: { x: 60, y: 100, width: 450, height: 80, left: 60, right: 510 },
    b: { x: 60, y: 300, width: 450, height: 80, left: 60, right: 510 },
  }
  const anchors = { a: GENERIC(140), b: GENERIC(340) }
  const r = scoreMeasureBoxes(boxes, list, anchors)
  assert.equal(r.ok, false)
  assert.match(r.error, /部分框|误切半/)
  assert.ok(r.score < 100)
})

test('attempts 诊断错误不截断各通道摘要（2026-12-19：旧300字截在SenseNova处）', async () => {
  const tail = 'Bailian:qwen3.8-flash 额度耗尽垫底跳过'
  const longError = `所有视觉模型均不可用：403；各通道：${'SenseNova:kimi-k3 限流冷却中（剩25s）跳过 | '.repeat(20)}${tail}`
  const r = await measureBestOf({ list: RESTART11, anchorBoxes: ANCH11, measureFn: async () => ({ boxes: {}, error: longError }) })
  assert.ok(r.attempts[0].error.includes(tail), 'attempts 须保留尾部通道原因')
  assert.ok(r.error.includes(tail), 'health error 须保留尾部通道原因')
  assert.ok(r.attempts[0].error.length <= 1600, '仍封顶防 health 膨胀')
})
test('粗锚点不顶分界：周末卷16第7/8/9题首行还回本题（真实锚点/行带实锤）', () => {
  // 实测：锚点520/560/620/680比真实行低30~50，旧约束分界=锚点+4
  // (524/564/624)，第7题首行(495..)与第9题首行(573..)被切掉/串上一框。
  const list = [6, 7, 8, 9].map(n => ({ id: 'q' + n, question_number: n }))
  const boxes = {
    q6: { x: 60, y: 439, width: 900, height: 85, left: 60, right: 960 },
    q7: { x: 60, y: 524, width: 900, height: 40, left: 60, right: 960 },
    q8: { x: 60, y: 564, width: 900, height: 60, left: 60, right: 960 },
    q9: { x: 60, y: 624, width: 900, height: 77, left: 60, right: 960 },
  }
  const anchors = { q6: GENERIC(520), q7: GENERIC(560), q8: GENERIC(620), q9: GENERIC(680) }
  // 原图 analyzePageLayout 实测行带（节选）
  const bands = [
    { top: 439, bottom: 454 }, { top: 463, bottom: 466 }, { top: 468, bottom: 486 },
    { top: 495, bottom: 543 }, { top: 547, bottom: 550 }, { top: 553, bottom: 568 },
    { top: 573, bottom: 600 }, { top: 607, bottom: 610 }, { top: 612, bottom: 700 },
  ]
  const out = tileSequentialBoxes(boxes, list, anchors, bands)
  assert.ok(out.q7.y <= 495, `q7上沿${out.q7.y}应含题干首行495`)
  assert.ok(out.q8.y > 543 && out.q8.y <= 553, `q8上沿${out.q8.y}应在q7末行543与q8行553之间`)
  assert.ok(out.q9.y > 568 && out.q9.y <= 606, `q9上沿${out.q9.y}应含首行且不串q8（浏览器实测606含首行）`)
  assert.equal(out.q7.y + out.q7.height, out.q8.y)
  assert.equal(out.q8.y + out.q8.height, out.q9.y)
})
test('间隙择优不选上一题内部行距：模型分界467时真分界490胜出', () => {
  // 2026-12-19 23:03实测：模型分界467（q6行468..486串进q7框），
  // 候选间隙458（q6内部）与490（真分界）同宽，最早宽间隙选错。
  const list = [6, 7].map(n => ({ id: 'q' + n, question_number: n }))
  const boxes = {
    q6: { x: 60, y: 439, width: 900, height: 28, left: 60, right: 960 },
    q7: { x: 60, y: 467, width: 900, height: 81, left: 60, right: 960 },
  }
  const anchors = { q6: GENERIC(520), q7: GENERIC(560) }
  const bands = [
    { top: 439, bottom: 454 }, { top: 463, bottom: 466 }, { top: 468, bottom: 486 },
    { top: 495, bottom: 543 },
  ]
  const out = tileSequentialBoxes(boxes, list, anchors, bands)
  assert.ok(out.q7.y >= 486 && out.q7.y <= 495, `q7上沿${out.q7.y}应在q6行486与q7首行495之间`)
})

test('精确锚点分界不切答案行：谭轶轩Day03 Q5型下沿453<锚点480被顶回答案行下', () => {
  // 2026-12-21实锤：Q5锚点480（精确答案行），平铺分界453把答案行划进Q6框。
  const list = [5, 6].map(n => ({ id: 'q' + n, question_number: n }))
  const boxes = {
    q5: { x: 60, y: 380, width: 900, height: 73, left: 60, right: 960 },
    q6: { x: 60, y: 453, width: 900, height: 140, left: 60, right: 960 },
  }
  const anchors = {
    q5: { y: 480, left: 150, right: 420, center: 285, height: 22 },
    q6: { y: 560, left: 150, right: 420, center: 285, height: 22 },
  }
  const bands = [{ top: 440, bottom: 452 }, { top: 480, bottom: 502 }, { top: 520, bottom: 540 }]
  const out = tileSequentialBoxes(boxes, list, anchors, bands)
  assert.ok(out.q5.y + out.q5.height >= 474, `q5下沿${out.q5.y + out.q5.height}不得切到锚点上沿480上方`)
  assert.equal(out.q5.y + out.q5.height, out.q6.y)
  assert.deepEqual(partialBoxIssues(out, list, anchors).filter(x => x.includes('切掉')), [])
  // 切掉答案行的框被部分框检出（多测择优扣分/残留拒绝的依据）
  const cut = { q5: { x: 60, y: 380, width: 900, height: 73, left: 60, right: 960 }, q6: { x: 60, y: 453, width: 900, height: 140, left: 60, right: 960 } }
  assert.ok(partialBoxIssues(cut, list, anchors).some(x => x.includes('切掉本题答案行')))
  // 通用全宽粗锚点带行高也不设精确下限（周末卷16型不误顶）
  const coarse = { q5: { ...anchors.q5, left: 130, right: 870, center: 500 }, q6: { ...anchors.q6, left: 130, right: 870, center: 500 } }
  assert.deepEqual(partialBoxIssues(cut, list, coarse).filter(x => x.includes('切掉')), [])
})

test('锚点重叠时精确下限仍生效：谭轶轩Day03 Q2/Q3锚点257/256分界不切Q2答案', () => {
  const list = [2, 3].map(n => ({ id: 'q' + n, question_number: n }))
  const boxes = {
    q2: { x: 60, y: 220, width: 900, height: 29, left: 60, right: 960 },
    q3: { x: 60, y: 249, width: 900, height: 68, left: 60, right: 960 },
  }
  const anchors = {
    q2: { y: 257, left: 135, right: 269, center: 202, height: 46 },
    q3: { y: 256, left: 268, right: 323, center: 296, height: 55 },
  }
  const bands = [{ top: 222, bottom: 240 }, { top: 255, bottom: 268 }, { top: 275, bottom: 292 }]
  const out = tileSequentialBoxes(boxes, list, anchors, bands)
  assert.ok(out.q2.y + out.q2.height > 268, `q2下沿${out.q2.y + out.q2.height}应罩住答案行255..268`)
  assert.ok(out.q3.y <= 275, `q3上沿${out.q3.y}应含题干首行275`)
})

test('精确下限不切下一题题干：陈昊煜Day07 Q2/Q3型墨迹间隙越过下限上移', () => {
  // 2026-12-21实锤：Q2锚点235（精确，宽265高55），旧分界=下限253切进
  // Q3题干（题干约250起）；Q2答案墨迹与Q3题干间隙在242..250。
  const list = [2, 3].map(n => ({ id: 'q' + n, question_number: n }))
  const boxes = {
    q2: { x: 60, y: 175, width: 900, height: 78, left: 60, right: 960 },
    q3: { x: 60, y: 253, width: 900, height: 83, left: 60, right: 960 },
  }
  const anchors = {
    q2: { y: 235, left: 165, right: 430, center: 298, height: 55 },
    q3: { y: 315, left: 165, right: 280, center: 223, height: 30 },
  }
  const bands = [{ top: 228, bottom: 242 }, { top: 250, bottom: 268 }, { top: 275, bottom: 292 }, { top: 315, bottom: 330 }]
  const out = tileSequentialBoxes(boxes, list, anchors, bands)
  assert.ok(out.q3.y <= 250, `q3上沿${out.q3.y}应含题干250，不得被下限253切掉`)
  assert.ok(out.q2.y + out.q2.height > 242, 'q2仍罩住答案墨迹242')
  assert.deepEqual(partialBoxIssues(out, list, anchors).filter(x => x.includes('切掉')), [])
})

test('大片空白框检出：陈昊煜Day07第7题型巨框罩空白扣完整性分', () => {
  const list = [7, 8].map(n => ({ id: 'q' + n, question_number: n }))
  const bands = [{ top: 80, bottom: 100 }, { top: 110, bottom: 140 }, { top: 200, bottom: 230 }, { top: 300, bottom: 360 }]
  const blank = {
    q7: { x: 60, y: 480, width: 900, height: 420, left: 60, right: 960 },
    q8: { x: 60, y: 60, width: 900, height: 300, left: 60, right: 960 },
  }
  assert.ok(partialBoxIssues(blank, list, null, bands).some(x => x.includes('大片空白') || x.includes('几乎无墨迹')))
  // 正常框墨迹覆盖足不误报；无行带不查（不拿缺数据扣分）
  const good = { q7: { x: 60, y: 60, width: 900, height: 180, left: 60, right: 960 }, q8: blank.q8 }
  assert.deepEqual(partialBoxIssues(good, list, null, bands).filter(x => x.includes('大片空白')), [])
  assert.deepEqual(partialBoxIssues(blank, list, null).filter(x => x.includes('大片空白')), [])
})

test('零墨迹细条框检出：高<160的空白细条不再躲过大片空白检出', () => {
  const list = [7, 8].map(n => ({ id: 'q' + n, question_number: n }))
  const bands = [{ top: 80, bottom: 100 }, { top: 110, bottom: 140 }, { top: 200, bottom: 230 }, { top: 300, bottom: 360 }]
  // 陈昊煜Day07第7题新形态：框落空白细条（高60<160），题干作答全在框外
  const strip = {
    q7: { x: 60, y: 400, width: 900, height: 60, left: 60, right: 960 },
    q8: { x: 60, y: 60, width: 900, height: 300, left: 60, right: 960 },
  }
  assert.ok(partialBoxIssues(strip, list, null, bands).some(x => x.includes('几乎无墨迹')))
  // 正常小框罩住一行题干（墨迹≥8）不误报；无行带不查
  const good = { q7: { x: 60, y: 70, width: 900, height: 50, left: 60, right: 960 }, q8: strip.q8 }
  assert.deepEqual(partialBoxIssues(good, list, null, bands).filter(x => x.includes('几乎无墨迹')), [])
  assert.deepEqual(partialBoxIssues(strip, list, null).filter(x => x.includes('几乎无墨迹')), [])
})

test('零墨迹只扣分不拒整测：浅色印刷漏检行带时正常框仍过闸', () => {
  const list = [1, 2].map(n => ({ id: 'q' + n, question_number: n }))
  const boxes = {
    q1: { x: 60, y: 108, width: 900, height: 62, left: 60, right: 960 },
    q2: { x: 60, y: 170, width: 900, height: 83, left: 60, right: 960 },
  }
  const bandsFar = [{ top: 600, bottom: 620 }, { top: 700, bottom: 730 }]
  const r = scoreMeasureBoxes(boxes, list, null, bandsFar)
  assert.equal(r.ok, true)
  assert.ok(r.parts.completeness < 20, '零墨迹应扣完整性分')
})

test('切卷藏旧图：PaperViewerPanel 新图到达前不显示旧图与框', async () => {
  const { readFileSync } = await import('node:fs')
  const src = readFileSync(new URL('../src/workbench/components/review/PaperViewerPanel.vue', import.meta.url), 'utf8')
  assert.ok(src.includes("visibility: imgLoaded.value ? 'visible' : 'hidden'")) // imgStyle 计算属性内（与 layer 同盒）
  assert.ok(src.includes('v-if="imgLoaded && showBbox'))
  assert.ok(src.includes('试卷图加载中'))
  assert.ok(/watch\(\(\) => store\.currentPageImage[\s\S]{0,200}imgLoaded\.value = false/.test(src))
})

test('量框诊断带模型原始段界与墨迹行带（分界取证）', async () => {
  const list = [1, 2].map(n => ({ id: 'q' + n, question_number: n }))
  const boxes = {
    q1: { x: 60, y: 100, width: 900, height: 80, left: 60, right: 960 },
    q2: { x: 60, y: 200, width: 900, height: 80, left: 60, right: 960 },
  }
  const bands = [{ top: 110, bottom: 130 }, { top: 210, bottom: 230 }]
  const r = await measureBestOf({
    list, maxRuns: 1,
    measureFn: async () => ({ boxes, bands, raw: { segments: [{ no: 1, y_top: 98, y_bottom: 182 }, { no: 2, y_top: 198, y_bottom: 282 }] } }),
  })
  assert.deepEqual(r.attempts[0].rawSegs, [[98, 182], [198, 282]])
  assert.deepEqual(r.bands, bands)
})

test('锚点落在下一题题干行时精确下限作废：陈昊煜Day07第1页原始段界实测', () => {
  // 2026-12-21 health原始段界四测一致：Q2 183..235、Q3 235..290、Q4 315..425；
  // 锚点Q2=235/Q3=315正落在下一题题干行，行带266起（浅色印刷漏检）；
  // 旧下限253/336把Q3/Q4题干整行划进上一框。
  const list = [2, 3, 4].map(n => ({ id: 'q' + n, question_number: n }))
  const boxes = {
    q2: { x: 60, y: 183, width: 900, height: 52, left: 60, right: 960 },
    q3: { x: 60, y: 235, width: 900, height: 55, left: 60, right: 960 },
    q4: { x: 60, y: 315, width: 900, height: 110, left: 60, right: 960 },
  }
  const anchors = {
    q2: { y: 235, left: 165, right: 430, center: 298, height: 55 },
    q3: { y: 315, left: 165, right: 280, center: 223, height: 30 },
    q4: { y: 355, left: 160, right: 710, center: 435, height: 100 },
  }
  const bands = [
    { top: 266, bottom: 293 }, { top: 295, bottom: 315 }, { top: 323, bottom: 334 },
    { top: 338, bottom: 356 }, { top: 368, bottom: 420 },
  ]
  const out = tileSequentialBoxes(boxes, list, anchors, bands)
  assert.ok(out.q3.y <= 240, `q3上沿${out.q3.y}应含题干235，不得被下限253切掉`)
  assert.ok(out.q4.y <= 320, `q4上沿${out.q4.y}应含题干323，不得被下限336切掉`)
  assert.ok(out.q2.y + out.q2.height >= 230, 'q2仍罩住本题作答')
})

test('第2页分界吸附真间隙+首题上沿补行带：陈昊煜Day07第7/8题实测', () => {
  // 2026-12-21 health：原始段[50,155][155,530]，锚点Q7=10（页顶）/Q8=450；
  // 旧预期22致间隙81与146同分取81，Q7只剩题干行、作答串Q8；上沿50切手写首行。
  const list = [{ id: 'q7', question_number: '5(3)' }, { id: 'q8', question_number: 6 }]
  const boxes = {
    q7: { x: 60, y: 50, width: 900, height: 105, left: 60, right: 960 },
    q8: { x: 60, y: 155, width: 900, height: 375, left: 60, right: 960 },
  }
  const anchors = {
    q7: { y: 10, left: 500, right: 800, center: 650, height: 150 },
    q8: { y: 450, left: 350, right: 600, center: 475, height: 100 },
  }
  const bands = [
    { top: 0, bottom: 30 }, { top: 32, bottom: 53 }, { top: 60, bottom: 79 },
    { top: 83, bottom: 101 }, { top: 111, bottom: 114 }, { top: 116, bottom: 129 },
    { top: 163, bottom: 176 }, { top: 184, bottom: 195 }, { top: 201, bottom: 212 },
    { top: 220, bottom: 231 }, { top: 236, bottom: 248 }, { top: 407, bottom: 432 },
  ]
  const out = tileSequentialBoxes(boxes, list, anchors, bands)
  assert.ok(out.q7.y <= 36, `q7上沿${out.q7.y}应补齐手写首行行带32..53`)
  assert.ok(out.q8.y >= 130 && out.q8.y <= 163, `q8上沿${out.q8.y}应在Q7作答129与Q8题干163之间`)
  // 二次平铺（中位拼框/打分都会再平铺）分界不得逐轮上爬（旧版106→81→57）
  const again = tileSequentialBoxes(JSON.parse(JSON.stringify(out)), list, anchors, bands)
  assert.equal(again.q8.y, out.q8.y)
})

test('首题上沿距锚点太近小幅上补：陆晨曦Day08 Q1顶146切首行手写回归', () => {
  // 2026-12-22 health实测：段顶150/成品顶146横穿首行手写，题干行未进
  // 行带（首带180..195），锚点170。上补到锚点-50=120保首行完整（130仍切手写顶部，2026-12-22复检），
  // 二次平铺收敛不逐轮上爬；上方有标题行带时不越带吞标题。
  const list = [1, 2].map(n => ({ id: 'q' + n, question_number: n }))
  const boxes = {
    q1: { x: 60, y: 146, width: 900, height: 51, left: 60, right: 960 },
    q2: { x: 60, y: 197, width: 900, height: 30, left: 60, right: 960 },
  }
  const anchors = {
    q1: { y: 170, left: 92, right: 937, center: 515, height: 70 },
    q2: { y: 250, left: 92, right: 937, center: 515, height: 45 },
  }
  const bands = [{ top: 180, bottom: 195 }, { top: 199, bottom: 216 }]
  // 管线内平铺多次（解析/打分/中位），单次封顶12、逐次收敛到目标
  let out = JSON.parse(JSON.stringify(boxes))
  for (let i = 0; i < 3; i++) out = tileSequentialBoxes(out, list, anchors, bands)
  assert.ok(out.q1.y <= 122, `q1上沿${out.q1.y}应上补到120附近保首行手写完整`)
  const again = tileSequentialBoxes(JSON.parse(JSON.stringify(out)), list, anchors, bands)
  assert.equal(again.q1.y, out.q1.y, '二次平铺首题上沿不得逐轮上爬')
  const withTitle = tileSequentialBoxes(JSON.parse(JSON.stringify(boxes)), list, anchors,
    [{ top: 118, bottom: 140 }, ...bands])
  assert.ok(withTitle.q1.y >= 142, `q1上沿${withTitle.q1.y}不得越过标题行带118..140`)
})

test('首题框不吞卷头合并带：周末卷16第1题上沿43包卷头回归', () => {
  // 2026-12-22 health实测：模型原始段顶152（两测一致）、锚点150，
  // 行带47..129为卷头+姓名栏+栏目题合并带、133..178为第1题题干带；
  // 多次平铺上沿稳定131，中位拼框-4推进合并带127后旧版整带吞到43。
  const list = [1, 2, 3].map(n => ({ id: 'q' + n, question_number: n }))
  const bands = [[0, 13], [19, 24], [32, 39], [47, 129], [133, 178], [180, 203],
    [205, 227], [229, 283], [287, 308], [313, 338], [349, 373]]
    .map(([top, bottom]) => ({ top, bottom }))
  const anchors = {
    q1: { y: 150, left: 130, right: 870, center: 500, height: 60 },
    q2: { y: 210, left: 130, right: 680, center: 405, height: 100 },
    q3: { y: 310, left: 130, right: 870, center: 500, height: 100 },
  }
  const raw = {
    q1: { x: 60, y: 152, width: 900, height: 51, left: 60, right: 960 },
    q2: { x: 60, y: 203, width: 900, height: 81, left: 60, right: 960 },
    q3: { x: 60, y: 284, width: 900, height: 94, left: 60, right: 960 },
  }
  let out = JSON.parse(JSON.stringify(raw))
  for (let i = 0; i < 4; i++) out = tileSequentialBoxes(out, list, anchors, bands)
  assert.ok(out.q1.y >= 148 && out.q1.y <= 155, `q1上沿${out.q1.y}应贴模型段顶152、栏目题下方`)
  const med = combineMeasureRuns([out, JSON.parse(JSON.stringify(out))], list, anchors, bands)
  assert.ok(med.q1.y >= 148 && med.q1.y <= 155, `中位拼框q1上沿${med.q1.y}不得吞卷头/栏目题合并带`)
  // 上沿已被推进合并带内时也不整带吞、不再上补
  const pushed = JSON.parse(JSON.stringify(raw)); pushed.q1.y = 127; pushed.q1.height = 76
  const out2 = tileSequentialBoxes(pushed, list, anchors, bands)
  assert.ok(out2.q1.y >= 127, `q1上沿${out2.q1.y}不得整带吞到43`)
})

test('试卷图加载失败自动重试：PaperViewerPanel不留老师手动点', async () => {
  const { readFileSync } = await import('node:fs')
  const src = readFileSync(new URL('../src/workbench/components/review/PaperViewerPanel.vue', import.meta.url), 'utf8')
  assert.ok(src.includes('正在自动重试'))
  assert.ok(/imgRetryCount\.value >= 2/.test(src), '自动重试封顶2次后才显示失败')
  assert.ok(src.includes('20000'), '20秒没到达才自动重试（12秒同址重发打断在途下载、首开22秒实锤后放宽）')
  assert.ok(/onImgError[\s\S]{0,400}scheduleImgRetry\(\)/.test(src), '三址回退都失败后才同址重试/报错')
})

test('锚点落在下一题题干行时不判切答案：陈昊煜Day07第1页整页无框回归', () => {
  const list = [2, 3, 4].map(n => ({ id: 'q' + n, question_number: n }))
  const boxes = {
    q2: { x: 60, y: 170, width: 900, height: 65, left: 60, right: 960 },
    q3: { x: 60, y: 235, width: 900, height: 61, left: 60, right: 960 },
    q4: { x: 60, y: 296, width: 900, height: 128, left: 60, right: 960 },
  }
  const anchors = {
    q2: { y: 235, left: 165, right: 430, center: 298, height: 55 },
    q3: { y: 315, left: 165, right: 280, center: 223, height: 30 },
    q4: { y: 355, left: 160, right: 710, center: 435, height: 100 },
  }
  const bands = [{ top: 266, bottom: 293 }, { top: 295, bottom: 315 }, { top: 323, bottom: 334 }]
  assert.deepEqual(partialBoxIssues(boxes, list, anchors, bands).filter(x => x.includes('切掉')), [])
})

test('窄行距间隙不得远拖分界：陆晨曦Day08 Q4/Q5分界382串作答回归', () => {
  // 2026-12-21 health实测：模型三测Q4/Q5分界430/435/430，粗锚点Q4=390
  // 预期360，旧版吸附379..385的6宽行距间隙→分界382，Q4末尾两行
  // (-4x=-15、x=15/4)串进Q5框。窄间隙远拖>40须拒绝，信模型名义分界。
  const list = [1, 2, 3, 4, 5, 6].map(n => ({ id: 'q' + n, question_number: n }))
  const segs = [[150, 198], [198, 245], [245, 295], [325, 430], [430, 535], [535, 710]]
  const boxes = {}
  segs.forEach((s, i) => { boxes['q' + (i + 1)] = { x: 60, y: s[0], width: 900, height: s[1] - s[0], left: 60, right: 960 } })
  const ay = [170, 250, 305, 390, 585, 725], ah = [70, 45, 45, 185, 130, 95]
  const anchors = {}
  ay.forEach((y, i) => { anchors['q' + (i + 1)] = { y, left: 92, right: 937, center: 515, height: ah[i] } })
  const bands = [[180, 195], [199, 216], [238, 263], [289, 295], [298, 317], [326, 379], [385, 411], [413, 452], [456, 467], [478, 497], [505, 518], [529, 533], [535, 574], [576, 595], [604, 630], [642, 647], [649, 655], [668, 683], [717, 739], [758, 762], [818, 827], [886, 889]]
    .map(b => ({ top: b[0], bottom: b[1] }))
  const out = tileSequentialBoxes(boxes, list, anchors, bands)
  // 分界430落在413..452合并带内：上下各外扩12（2026-12-22复检：只扩
  // 下沿到带底时Q4串Q5整行题干、Q5切自身题干上半）。Q4下沿442保末行
  // x=15/4完整且不串整行题干，Q5上沿418保自身题干完整。
  assert.ok(out.q4.y + out.q4.height >= 440 && out.q4.y + out.q4.height < 452, `q4下沿${out.q4.y + out.q4.height}应外扩到442附近保末行、不串Q5整行题干`)
  assert.ok(out.q5.y >= 410 && out.q5.y < 430, `q5上沿${out.q5.y}应外扩到418附近保自身题干，不得切题干上半、不得被窄间隙拖到382`)
  const again = tileSequentialBoxes(JSON.parse(JSON.stringify(out)), list, anchors, bands)
  assert.equal(again.q5.y, out.q5.y, '二次平铺上沿须稳定')
  assert.equal(again.q4.y + again.q4.height, out.q4.y + out.q4.height, '二次平铺下沿须稳定')
})

test('离群满分测不得压过共识：陆晨曦Day08 run2段下移score100回归', async () => {
  // 2026-12-21 health实测三测原始段：run1/run3一致（Q4/Q5分界428/430），
  // run2段整体下移（Q4 355..510吞Q5题干）却score100被选中连环串题。
  const list = [1, 2, 3, 4, 5, 6].map(n => ({ id: 'q' + n, question_number: n }))
  const mk = (segs) => {
    const boxes = {}
    segs.forEach((s, i) => { boxes['q' + (i + 1)] = { x: 60, y: s[0], width: 900, height: s[1] - s[0], left: 60, right: 960 } })
    return { boxes, bands, raw: { segments: segs.map(s => ({ y_top: s[0], y_bottom: s[1] })) } }
  }
  const bands = [[180, 195], [199, 216], [238, 263], [289, 295], [298, 317], [326, 379], [385, 411], [413, 452], [456, 467], [478, 497], [505, 518], [529, 533], [535, 574], [576, 595], [604, 630], [642, 647], [649, 655], [668, 683], [717, 739], [758, 762], [818, 827], [886, 889]]
    .map(b => ({ top: b[0], bottom: b[1] }))
  const runs = [
    mk([[148, 195], [195, 243], [243, 325], [325, 428], [428, 532], [532, 715]]),
    mk([[140, 195], [195, 240], [240, 310], [355, 510], [510, 558], [558, 725]]),
    mk([[150, 195], [195, 240], [240, 325], [325, 430], [430, 535], [535, 710]]),
  ]
  const ay = [170, 250, 305, 390, 585, 725], ah = [70, 45, 45, 185, 130, 95]
  const anchors = {}
  ay.forEach((y, i) => { anchors['q' + (i + 1)] = { y, left: 92, right: 937, center: 515, height: ah[i] } })
  let calls = 0
  const r = await measureBestOf({ list, anchorBoxes: anchors, measureFn: async () => runs[calls++] })
  assert.notEqual(r.picked, 'run2', `离群测不得被选中，实际picked=${r.picked}`)
  assert.ok(r.boxes.q5.y >= 410 && r.boxes.q5.y < 430, `q5上沿${r.boxes.q5.y}应在共识分界430上方12内保自身题干完整`)
  assert.ok(r.boxes.q4.y + r.boxes.q4.height >= 440 && r.boxes.q4.y + r.boxes.q4.height < 452, `q4下沿${r.boxes.q4.y + r.boxes.q4.height}应外扩保末行不切行、不串Q5整行题干`)
  assert.ok(r.boxes.q6.y >= 520 && r.boxes.q6.y <= 550, `q6上沿${r.boxes.q6.y}应在535附近，不得串Q6题干`)
})

test('合并带内真分界不吸附带边：陆晨曦Day08分界430被吸413再拖382回归', async () => {
  const { snapBoundaryToGap } = await import('../server/services/questionBoxMeasure.js')
  const bands = [{ top: 180, bottom: 195 }, { top: 413, bottom: 452 }]
  assert.equal(snapBoundaryToGap(430, bands, 40), 430, '合并带内距边17不得吸附')
  assert.equal(snapBoundaryToGap(192, bands, 40), 195, '单行带内小幅吸附照常')
  assert.equal(snapBoundaryToGap(300, bands, 40), 300, '带外不吸附')
})
test('间隙择优平局偏向模型分界：周末卷16 Q3漏选项/Q4装标题/Q5串题回归', () => {
  // 2026-12-21 18:00轮云浏览器逐题实锤+health attempts/bands原样：模型原始段
  // Q3 283..378（含选项349..373）、Q4 402..432 本来是对的，平铺却把分界拖到
  // 344/406——间隙在expect(锚点-30)与nominal之间时两距离和恒定，Q3选项上方
  // 间隙343宽11靠宽度奖励以0.5分胜真分界378宽10。名义距离加权1.25后回正。
  const segs = [[152,200],[200,283],[283,378],[402,432],[432,462],[462,492],[492,545],[545,605],[605,665]]
  const anchorsY = [150,210,310,440,480,520,560,620,680]
  const heights = [60,100,100,40,40,40,60,60,60]
  const list = segs.map((_, i) => ({ id: 'q' + (i + 1), question_number: i + 1 }))
  const boxes = Object.fromEntries(segs.map(([t, b], i) => ['q' + (i + 1), { x: 60, y: t, width: 900, height: b - t, left: 60, right: 960 }]))
  const anchors = Object.fromEntries(anchorsY.map((y, i) => ['q' + (i + 1), { y, left: 130, right: 870, center: 500, height: heights[i] }]))
  const bands = [[47,129],[133,178],[180,203],[205,227],[229,283],[287,308],[313,338],[349,373],[383,403],[409,424],[426,430],[433,437],[439,454],[460,465],[469,486],[495,542],[553,568],[572,600],[612,700]]
    .map(([top, bottom]) => ({ top, bottom }))
  const out = tileSequentialBoxes(boxes, list, anchors, bands)
  assert.ok(out.q3.y + out.q3.height >= 373 && out.q3.y + out.q3.height <= 383, `q3下沿${out.q3.y + out.q3.height}须含选项行349..373且不包栏目题383`)
  // 2026-12-22 16:00轮残留：第4题框含「二、填空题」栏目题整行（分界378、
  // 栏目题带383..403、模型段顶402、题干409）。上沿应落栏目题下方。
  assert.ok(out.q4.y >= 404 && out.q4.y <= 409, `q4上沿${out.q4.y}应在栏目题403与本题题干409之间（旧378包栏目题）`)
  const again = tileSequentialBoxes(JSON.parse(JSON.stringify(out)), list, anchors, bands)
  assert.equal(again.q4.y, out.q4.y, '二次平铺q4上沿须稳定、不再包栏目题')
  const med = combineMeasureRuns([out, JSON.parse(JSON.stringify(out))], list, anchors, bands)
  assert.ok(med.q4.y >= 404 && med.q4.y <= 409, `中位拼框q4上沿${med.q4.y}不得把栏目题包回来`)
  assert.ok(med.q3.y + med.q3.height <= 383, `中位拼框q3下沿${med.q3.y + med.q3.height}不得包栏目题`)
  assert.ok(out.q4.y + out.q4.height >= 430 && out.q4.y + out.q4.height <= 439, `q4下沿${out.q4.y + out.q4.height}应罩本题409..430且不串q5题干439`)
  assert.equal(out.q5.y, out.q4.y + out.q4.height)
  assert.ok(out.q5.y + out.q5.height >= 454 && out.q5.y + out.q5.height <= 469, `q5下沿${out.q5.y + out.q5.height}应罩本题439..454且不串q6行469`)
})

test('两整行合并带小幅外扩：谭轶轩Day03 Q2/Q3互串整行与切手写回归', () => {
  // 2026-12-21 22:00轮云浏览器逐题+health原样：合并带253..302高49
  // （Q2演算行+Q3题干行），分界约277。扩到带边±3曾互串整行（Q2下沿
  // 305/Q3上沿250）；完全不外扩时两题各切自身手写行（2026-12-22复检）。
  // 现上下各外扩12：保本题行完整、邻行只露一截。
  const list = [1, 2, 3, 4, 5, 6].map(n => ({ id: 'q' + n, question_number: n }))
  const segs = [[145, 218], [218, 270], [270, 325], [325, 385], [425, 545], [545, 720]]
  const boxes = {}
  segs.forEach((s, i) => { boxes['q' + (i + 1)] = { x: 60, y: s[0], width: 900, height: s[1] - s[0], left: 60, right: 960 } })
  const ay = [196, 257, 256, 272, 480, 574], ah = [45, 46, 55, 42, 95, 137]
  const al = [139, 135, 268, 487, 371, 196], ar = [252, 269, 323, 573, 691, 722]
  const anchors = {}
  ay.forEach((y, i) => { anchors['q' + (i + 1)] = { y, left: al[i], right: ar[i], center: (al[i] + ar[i]) / 2, height: ah[i] } })
  const bands = [[225, 244], [253, 302], [317, 371], [383, 386], [396, 409], [420, 433], [439, 450], [456, 480], [484, 495], [497, 505], [508, 514], [529, 533], [540, 591], [595, 608], [614, 660], [689, 700], [908, 912]]
    .map(b => ({ top: b[0], bottom: b[1] }))
  const out = tileSequentialBoxes(boxes, list, anchors, bands)
  // 2026-12-22 12:00轮云浏览器实锤：±12外扩+精确下限275成品下沿287
  // 串Q3整行题干、上沿263切Q2手写下缘。锚点重叠（257/256）时下限
  // 作废信模型分界271、外扩减半6：下沿277只露题干上截、上沿265。
  assert.ok(out.q2.y + out.q2.height > 272 && out.q2.y + out.q2.height <= 280, `q2下沿${out.q2.y + out.q2.height}应≈277只露Q3题干上截、不串整行（旧287串整行）`)
  assert.ok(out.q3.y >= 262 && out.q3.y <= 268, `q3上沿${out.q3.y}应≈265贴Q2手写下缘、不切手写（旧263切下缘）`)
  const again = tileSequentialBoxes(JSON.parse(JSON.stringify(out)), list, anchors, bands)
  assert.equal(again.q3.y, out.q3.y, '二次平铺上沿须稳定')
  assert.equal(again.q2.y + again.q2.height, out.q2.y + out.q2.height, '二次平铺下沿须稳定')
})

test('段整体上移一题的错位测不得胜过对齐测：周末卷16 Q4/Q5题干落框外实锤', async () => {
  // 2026-12-22云浏览器逐题复检+health attempts实测：run1段对齐
  // (Q3 284..378含选项、Q4 402..432)却因并排Q10/Q11同文案残留
  // 计2处被整批误拒；run2段上移一题(Q4 365..405装选项+标题、
  // Q5装Q4题干)锚点闸±40全放行score98被选中，Q4/Q5题干整行框外。
  const nos = [1, 2, 3, 1, 2, 3, 4, 5, 6, 1, 1]
  const list = nos.map((n, i) => ({ id: 'q' + (i + 1), question_number: n }))
  const ay = [150, 210, 310, 440, 480, 520, 560, 620, 680, 820, 820]
  const anchors = {}
  ay.forEach((y, i) => {
    anchors['q' + (i + 1)] = i < 9
      ? { y, left: 130, right: 870, center: 500, height: 60 }
      : { y, left: i === 9 ? 130 : 480, right: i === 9 ? 480 : 870, center: i === 9 ? 305 : 675, height: 120 }
  })
  const bands = [[0,13],[19,24],[32,39],[47,129],[133,178],[180,203],[205,227],[229,283],[287,308],[313,338],[349,373],[383,403],[409,424],[426,430],[433,437],[439,454],[460,465],[469,486],[495,542],[553,568],[572,600],[612,700],[702,816],[818,827],[844,857],[964,1000]]
    .map(b => ({ top: b[0], bottom: b[1] }))
  const mk = (segs) => {
    const boxes = {}
    segs.forEach((s, i) => { boxes['q' + (i + 1)] = { x: 60, y: s[0], width: 900, height: s[1] - s[0], left: 60, right: 960 } })
    return { boxes, bands, raw: { segments: segs.map(s => ({ y_top: s[0], y_bottom: s[1] })) } }
  }
  const aligned = mk([[152,200],[200,284],[284,378],[402,432],[432,462],[462,492],[492,546],[546,606],[606,678],[702,818],[702,818]])
  const shifted = mk([[145,185],[185,255],[255,330],[365,405],[405,440],[440,475],[475,535],[535,595],[595,675],[715,885],[715,885]])
  const runs = [aligned, shifted, aligned]
  const r = await measureBestOf({ list, anchorBoxes: anchors, measureFn: async (i) => runs[Math.min(i, runs.length - 1)] })
  assert.equal(r.attempts[0].ok, true, `对齐测不得被并排同文案残留误拒：${r.attempts[0].error}`)
  assert.ok(r.attempts[1].score < r.attempts[0].score, `错位测${r.attempts[1].score}分须低于对齐测${r.attempts[0].score}分`)
  assert.ok(r.boxes.q4.y > 373 && r.boxes.q4.y <= 409, `q4上沿${r.boxes.q4.y}应含本题题干409且不装Q3选项349..373`)
  assert.ok(r.boxes.q5.y <= 439, `q5上沿${r.boxes.q5.y}应含本题题干439..454`)
  assert.ok(r.boxes.q3.y + r.boxes.q3.height >= 373, `q3下沿${r.boxes.q3.y + r.boxes.q3.height}应含选项行349..373`)
})

test('分界不横切栏目题：周末卷16 Q9下沿/Q10上沿切「三、解答题」标题回归', () => {
  // 2026-12-22 12:00轮云浏览器+health原样：Q9框606..682、Q10框682起，
  // 共同横切标题行；墨迹带612..700（Q9线段图+被圈标题合并），
  // Q10题干带702..816，两带间真空白仅700..702。模型段Q9 606..678、
  // Q10 702..818本来把标题留在段间条带，平铺名义分界684落进标题字。
  const nos = [1, 2, 3, 1, 2, 3, 4, 5, 6, 1, 1]
  const list = nos.map((n, i) => ({ id: 'q' + (i + 1), question_number: n }))
  const segs = [[152,200],[200,284],[284,378],[402,432],[432,462],[462,492],[492,546],[546,606],[606,678],[702,818],[702,818]]
  const boxes = {}
  segs.forEach((s, i) => { boxes['q' + (i + 1)] = { x: 60, y: s[0], width: 900, height: s[1] - s[0], left: 60, right: 960 } })
  const ay = [150, 210, 310, 440, 480, 520, 560, 620, 680, 820, 820]
  const anchors = {}
  ay.forEach((y, i) => {
    anchors['q' + (i + 1)] = i < 9
      ? { y, left: 130, right: 870, center: 500, height: 60 }
      : { y, left: i === 9 ? 130 : 480, right: i === 9 ? 480 : 870, center: i === 9 ? 305 : 675, height: 120 }
  })
  const bands = [[0,13],[19,24],[32,39],[47,129],[133,178],[180,203],[205,227],[229,283],[287,308],[313,338],[349,373],[383,403],[409,424],[426,430],[433,437],[439,454],[460,465],[469,486],[495,542],[553,568],[572,600],[612,700],[702,816],[818,827],[844,857],[964,1000]]
    .map(b => ({ top: b[0], bottom: b[1] }))
  const out = tileSequentialBoxes(boxes, list, anchors, bands)
  // 2026-12-23 06:00轮云浏览器+health原样（picked run3段Q9 610..675、
  // Q10 705..825）：分界吸附带底空白缝后Q9下沿701把「三、解答题」
  // 整行罩进框内底部。模型段底本在标题上方、段间条带≥16，成品下沿
  // 应信模型段底、标题留两框之间（与Q4上沿排除栏目题对称）。
  assert.ok(out.q9.y + out.q9.height >= 665 && out.q9.y + out.q9.height <= 672, `q9下沿${out.q9.y + out.q9.height}应在标题行上方（旧701罩标题整行、682切标题字）`)
  assert.ok(out.q10.y >= 700 && out.q10.y <= 702, `q10上沿${out.q10.y}应在标题带下空白700..702、含题干702`)
  const again = tileSequentialBoxes(JSON.parse(JSON.stringify(out)), list, anchors, bands)
  assert.equal(again.q10.y, out.q10.y, '二次平铺分界须稳定')
  assert.equal(again.q9.y + again.q9.height, out.q9.y + out.q9.height, '二次平铺q9下沿须稳定、不逐轮下漂罩回标题')
  const med = combineMeasureRuns([out, JSON.parse(JSON.stringify(out))], list, anchors, bands)
  assert.ok(med.q9.y + med.q9.height <= 672, `中位拼框q9下沿${med.q9.y + med.q9.height}不得把标题包回来`)
  assert.ok(med.q10.y >= 700 && med.q10.y <= 702, `中位拼框q10上沿${med.q10.y}应在标题下方`)
  // 2026-12-22 18:00轮实测变体：模型段Q9 604..664/Q10 699..824（另一测
  // 605..675/695..820），名义分界673/680压进612..700带、真缝700..702
  // 距名义21~28，成品681横切标题。段间条带型须吸附到缝。
  for (const [q9, q10] of [[[604, 664], [699, 824]], [[605, 675], [695, 820]], [[625, 718], [745, 880]]]) {
    const v = JSON.parse(JSON.stringify(boxes))
    v.q9.y = q9[0]; v.q9.height = q9[1] - q9[0]
    v.q10.y = q10[0]; v.q10.height = q10[1] - q10[0]
    v.q11.y = q10[0]; v.q11.height = q10[1] - q10[0]
    const vo = tileSequentialBoxes(v, list, anchors, bands)
    assert.ok(vo.q9.y + vo.q9.height <= 672, `变体q9下沿${vo.q9.y + vo.q9.height}应在标题行上方、不罩标题也不切标题字`)
    assert.ok(vo.q10.y >= 700 && vo.q10.y <= 702, `变体q10上沿${vo.q10.y}应在标题带下空白700..702`)
  }
})

test('锚点坐标系整体放大：两测一致且只被锚点闸拒 → 丢锚点采用（2026-12-22谭轶轩期末复习3）', async () => {
  const list = Array.from({ length: 15 }, (_, i) => ({ id: 'q' + (i + 1), question_number: i + 1 }))
  const segs = [[165,224],[224,300],[300,357],[357,418],[418,527],[527,636],[660,694],[660,694],[694,720],[694,720],[720,774],[774,804],[804,832],[832,866],[866,900]]
  const ay = [185,272,372,451,526,626,747,747,792,792,835,883,920,956,993]
  const anchors = {}
  ay.forEach((y, i) => { const side = i === 6 || i === 8 ? [194, 574] : i === 7 || i === 9 ? [574, 974] : [194, 970]; anchors['q' + (i + 1)] = { y, left: side[0], right: side[1], center: (side[0] + side[1]) / 2, height: 35 } })
  const mkBoxes = (shift) => {
    const boxes = {}
    segs.forEach((s, i) => { boxes['q' + (i + 1)] = { x: 60, y: s[0] + shift, width: 900, height: s[1] - s[0], left: 60, right: 960 } })
    return boxes
  }
  const r = await measureBestOf({
    list, anchorBoxes: anchors, maxRuns: 2,
    measureFn: async (variant) => ({ boxes: mkBoxes(variant * 3), bands: [], vendor: 'Bailian', model: 'qwen3.8-flash' }),
  })
  assert.ok(Object.keys(r.boxes).length === 15, `应出15框，error=${r.error}`)
  assert.match(r.picked, /noanchor/)
  assert.ok(r.attempts.some(a => a.run === 'anchor-suspect' && a.ok))
  assert.equal(r.boxes.q7.y, r.boxes.q8.y, '并排题须同带')
  assert.ok(r.boxes.q7.right <= r.boxes.q8.left + 1, '并排题须左右分开，不得竖切全宽')
  // 对照：两测框位不一致（段题配错型）不得丢锚点放行
  const r2 = await measureBestOf({
    list, anchorBoxes: anchors, maxRuns: 2,
    measureFn: async (variant) => ({ boxes: mkBoxes(variant * 80), bands: [], vendor: 'Bailian', model: 'qwen3.8-flash' }),
  })
  assert.equal(Object.keys(r2.boxes).length, 0)
  // 早停（2026-12-22晚）：锚点可疑两测坐实后不再测满4轮——旧口径白等
  // 两轮串行调用，整页可超前端210s超时、首次请求失败靠重试才出框。
  let calls = 0
  const r3 = await measureBestOf({
    list, anchorBoxes: anchors, maxRuns: 4,
    measureFn: async (variant) => { calls++; return { boxes: mkBoxes(variant * 3), bands: [], vendor: 'Bailian', model: 'qwen3.8-flash' } },
  })
  assert.equal(calls, 2, `锚点可疑坐实应2测停测，实际${calls}测`)
  assert.equal(Object.keys(r3.boxes).length, 15)
  assert.match(r3.picked, /noanchor/)
  // 2026-12-27同页复发：正确测被锚点闸拒、一测顺坏锚点整体下移反而
  // 「合格」99分（Q7框690罩住印刷9/11题）、第三测又回到正确段界。
  // 旧兜底只在无合格测时触发，下移测被选中入缓存。两测一致+锚点
  // 系统性同侧+题干强命中坐实锚点可疑后，兜底须压过顺锚点的测。
  const shifted = [[175,225],[225,303],[303,357],[357,471],[471,582],[582,690],[690,771],[690,771],[759,810],[759,810],[810,850],[850,874],[874,927],[927,960]]
  const mkShifted = () => {
    const boxes = {}
    shifted.forEach((s, i) => { boxes['q' + (i + 1)] = { x: 60, y: s[0], width: 900, height: s[1] - s[0], left: 60, right: 960 } })
    return boxes
  }
  const seq = [mkBoxes(0), mkShifted(), mkBoxes(3)]
  const r4 = await measureBestOf({
    list, anchorBoxes: anchors, maxRuns: 4,
    measureFn: async (variant) => ({ boxes: seq[variant], bands: [], vendor: 'Bailian', model: 'qwen3.8-flash', stemHits: 15, stemReported: 15 }),
  })
  assert.match(r4.picked, /noanchor/, `锚点可疑坐实须压过顺锚点下移测，picked=${r4.picked}`)
  assert.ok(r4.boxes.q7.y < 680, `q7上沿${r4.boxes.q7.y}应在题干行660一带，不得下移690罩9/11题`)
  assert.equal(Object.keys(r4.boxes).length, 15)
})

test('段间栏目题与题干墨迹合并成大带：上沿信模型段顶不包栏目题（2026-12-23谭轶轩期末复习3 Q7）', () => {
  // 2026-12-23 00:00轮云浏览器+health原样：模型段Q6 528..638、Q7/Q8
  // 662..695，段间24是「二、填空题」栏目题；手写把栏目题与Q7-Q10题干
  // 墨迹连成640..719大带，旧栏目题排除只认单行带，平铺把Q7/Q8上沿
  // 拉到638整行包进栏目题。模型段顶662本就在栏目题下方，应信段顶。
  const segs = [[165,227],[227,304],[304,358],[358,418],[418,528],[528,638],[662,695],[662,695],[695,720],[695,720],[720,775],[775,805],[805,835],[835,865],[865,900]]
  const ay = [185,272,372,451,526,626,747,747,792,792,835,883,920,956,993]
  const list = segs.map((_, i) => ({ id: 'q' + (i + 1), question_number: i + 1 }))
  const boxes = Object.fromEntries(segs.map(([t, b], i) => ['q' + (i + 1), { x: 60, y: t, width: 900, height: b - t, left: 60, right: 960 }]))
  const anchors = {}
  ay.forEach((y, i) => { const side = i === 6 || i === 8 ? [194, 574] : i === 7 || i === 9 ? [574, 974] : [194, 970]; anchors['q' + (i + 1)] = { y, left: side[0], right: side[1], center: (side[0] + side[1]) / 2, height: 35 } })
  const bands = [[612,629],[632,636],[640,719],[724,777],[780,863],[867,872],[874,901],[902,927]]
    .map(([top, bottom]) => ({ top, bottom }))
  const out = tileSequentialBoxes(boxes, list, anchors, bands)
  assert.ok(out.q7.y >= 660 && out.q7.y <= 665, `q7上沿${out.q7.y}应在栏目题下方模型段顶662附近（旧638包栏目题）`)
  assert.equal(out.q8.y, out.q7.y, '并排q7/q8上沿须一致')
  assert.ok(out.q6.y + out.q6.height <= 642, `q6下沿${out.q6.y + out.q6.height}不得包栏目题640`)
  assert.ok(out.q7.y + out.q7.height >= 693 && out.q7.y + out.q7.height <= 697, `q7下沿${out.q7.y + out.q7.height}应贴695不串q9`)
  const again = tileSequentialBoxes(JSON.parse(JSON.stringify(out)), list, anchors, bands)
  assert.equal(again.q7.y, out.q7.y, '二次平铺q7上沿须稳定、不再包栏目题')
  const med = combineMeasureRuns([out, JSON.parse(JSON.stringify(out))], list, anchors, bands)
  assert.ok(med.q7.y >= 660 && med.q7.y <= 665, `中位拼框q7上沿${med.q7.y}不得把栏目题包回来`)
  assert.ok(med.q6.y + med.q6.height <= 644, `中位拼框q6下沿${med.q6.y + med.q6.height}不得包栏目题`)
})

test('末题下沿补齐紧贴框下的草图墨迹（2026-12-23谭轶轩期末复习3 Q15）', () => {
  // 云浏览器+health原样：模型段Q15 870..905只罩题干单行，学生手画
  // 三角形草图在框外下方，墨迹带902..927/929..936/938..957紧贴
  // 框下沿连续向下。成品下沿须罩住草图带957。
  const segs = [[165,225],[225,300],[300,355],[355,415],[415,525],[525,635],[660,695],[660,695],[695,720],[695,720],[720,775],[775,805],[805,835],[835,876],[870,905]]
  const ay = [185,272,372,451,526,626,747,747,792,792,835,883,920,956,993]
  const list = segs.map((_, i) => ({ id: 'q' + (i + 1), question_number: i + 1 }))
  const boxes = Object.fromEntries(segs.map(([t, b], i) => ['q' + (i + 1), { x: 60, y: t, width: 900, height: b - t, left: 60, right: 960 }]))
  const anchors = {}
  ay.forEach((y, i) => { const side = i === 6 || i === 8 ? [194, 574] : i === 7 || i === 9 ? [574, 974] : [194, 970]; anchors['q' + (i + 1)] = { y, left: side[0], right: side[1], center: (side[0] + side[1]) / 2, height: 35 } })
  const bands = [[640,719],[724,777],[780,863],[867,872],[874,901],[902,927],[929,936],[938,957],[996,1000]]
    .map(([top, bottom]) => ({ top, bottom }))
  const out = tileSequentialBoxes(boxes, list, anchors, bands)
  assert.ok(out.q15.y + out.q15.height >= 957, `q15下沿${out.q15.y + out.q15.height}须罩住草图带938..957（旧902草图框外）`)
  assert.ok(out.q15.y + out.q15.height <= 975, `q15下沿${out.q15.y + out.q15.height}不得吞页边带996..1000`)
  const again = tileSequentialBoxes(JSON.parse(JSON.stringify(out)), list, anchors, bands)
  assert.equal(again.q15.y + again.q15.height, out.q15.y + out.q15.height, '二次平铺q15下沿须稳定不逐轮下爬')
  const med = combineMeasureRuns([out, JSON.parse(JSON.stringify(out))], list, anchors, bands)
  assert.ok(med.q15.y + med.q15.height >= 957, `中位拼框q15下沿${med.q15.y + med.q15.height}不得丢草图`)
  // 对照：末题下方只有隔空白的页脚带（周末卷16型下沿827/下一带844）
  // 不得补齐吞页脚。
  const footBands = [[874,901],[920,935]].map(([top, bottom]) => ({ top, bottom }))
  const footBoxes = Object.fromEntries(segs.map(([t, b], i) => ['q' + (i + 1), { x: 60, y: t, width: 900, height: b - t, left: 60, right: 960 }]))
  const foot = tileSequentialBoxes(footBoxes, list, anchors, footBands)
  assert.ok(foot.q15.y + foot.q15.height < 920, `只有页脚带时q15下沿${foot.q15.y + foot.q15.height}不得吞页脚920`)
})

test('放大锚点下限不顶分界进末题题干：期末复习3 Q14/Q15双次平铺', () => {
  // 2026-12-23新版自检实锤：量框内层平铺+打分二次平铺，Q14锚点956
  // （整体放大）下限901，末题补草图下沿960后hi不再挡，成品Q15
  // 901..960题干874..901整行落框外。分界须停在题干上方。
  const segs = [[165,220],[220,295],[295,355],[355,415],[415,525],[525,635],[660,695],[660,695],[695,720],[695,720],[720,775],[775,805],[805,835],[835,865],[865,900]]
  const ay = [185,272,372,451,526,626,747,747,792,792,835,883,920,956,993]
  const list = segs.map((_, i) => ({ id: 'q' + (i + 1), question_number: i + 1 }))
  const boxes = Object.fromEntries(segs.map(([t, b], i) => ['q' + (i + 1), { x: 60, y: t, width: 900, height: b - t, left: 60, right: 960 }]))
  const anchors = {}
  ay.forEach((y, i) => { const side = i === 6 || i === 8 ? [194, 574] : i === 7 || i === 9 ? [574, 974] : [194, 970]; anchors['q' + (i + 1)] = { y, left: side[0], right: side[1], center: (side[0] + side[1]) / 2, height: 35 } })
  const bands = [[612,629],[632,636],[640,719],[724,777],[780,863],[867,872],[874,901],[902,927],[929,936],[938,957],[996,1000]]
    .map(([top, bottom]) => ({ top, bottom }))
  const once = tileSequentialBoxes(boxes, list, anchors, bands)
  const twice = tileSequentialBoxes(JSON.parse(JSON.stringify(once)), list, anchors, bands)
  for (const [label, out] of [['一次', once], ['二次', twice]]) {
    assert.ok(out.q15.y <= 874, `${label}平铺q15上沿${out.q15.y}须在题干带874上方（旧901题干框外）`)
    assert.ok(out.q15.y + out.q15.height >= 957, `${label}平铺q15下沿${out.q15.y + out.q15.height}须罩住草图957`)
    assert.ok(out.q14.y + out.q14.height <= 876, `${label}平铺q14下沿${out.q14.y + out.q14.height}不得吞Q15题干`)
  }
})

test('大页单段落页脚 → 只剔除该段其余放行（2026-12-26 陈昊煜英语卷第20段935..960整页无框连环重试）', () => {
  const segs = Array.from({ length: 20 }, (_, i) => seg(i + 1, 40 + i * 44, 40 + (i + 1) * 44))
  segs[19] = seg(20, 935, 960)
  const r = validateMeasureSegments(segs, 20)
  assert.equal(r.ok, true)
  assert.deepEqual(r.droppedIndices, [19])
  assert.equal(r.sorted.length, 20)
})

test('大页塌缩段占比超四分之一 → 仍整页作废（模型整体丢尾）', () => {
  const segs = Array.from({ length: 11 }, (_, i) => seg(i + 1, 60 + i * 70, 60 + (i + 1) * 70))
  segs[8] = seg(9, 935, 950); segs[9] = seg(10, 948, 962); segs[10] = seg(11, 960, 974)
  assert.equal(validateMeasureSegments(segs, 11).ok, false)
})

test('无塌缩段时 droppedIndices 为空', () => {
  const segs = Array.from({ length: 10 }, (_, i) => seg(i + 1, 60 + i * 80, 60 + (i + 1) * 80))
  const r = validateMeasureSegments(segs, 10)
  assert.equal(r.ok, true)
  assert.deepEqual(r.droppedIndices, [])
})

test('弱部分框多测一致兜底：谭Day02作答区大片留白+锚点间距拉大不再整页无框（2026-12-27实锤）', async () => {
  // 真实数据：4测段界几乎一致、题干命中5-6/6，score86只因两条弱启发式
  // （题1框高43<锚点间距140的0.42、题2框高174墨迹10%）被整批拒绝，
  // 前端连环重试整页无框。题2实为作答区大片留白、题1锚点间距被题2
  // 作答区锚点(280)拉大，框本身是对的。
  const nos = ['1', '2', '3(1)', '3(2)', '4', '5']
  const list = nos.map((n, i) => ({ id: 'q' + (i + 1), question_number: n }))
  const segs = [[152, 206], [230, 420], [448, 560], [565, 665], [670, 775], [780, 920]]
  const anchors = {
    q1: { y: 140, left: 600, right: 650, center: 625, height: 40 },
    q2: { y: 280, left: 200, right: 700, center: 450, height: 100 },
    q3: { y: 485, left: 520, right: 570, center: 545, height: 40 },
    q4: { y: 580, left: 100, right: 900, center: 500, height: 60 },
    q5: { y: 680, left: 100, right: 900, center: 500, height: 60 },
    q6: { y: 880, left: 100, right: 900, center: 500, height: 60 },
  }
  const bands = [[51, 171], [173, 225], [231, 246], [385, 388], [415, 418], [428, 465], [469, 480], [484, 507], [508, 512], [516, 548], [550, 561], [567, 585], [589, 604], [617, 640], [645, 653], [670, 690], [694, 713], [717, 720], [775, 820], [831, 839], [884, 901], [910, 929]]
    .map(([top, bottom]) => ({ top, bottom }))
  const mkBoxes = () => Object.fromEntries(segs.map(([t, b], i) => ['q' + (i + 1), { x: 60, y: t, width: 900, height: b - t, left: 60, right: 960 }]))
  // 单测仍被弱启发式拒绝（不单测放行，防真错位框靠题干自报过闸）
  const one = await measureBestOf({ list, anchorBoxes: anchors, maxRuns: 1, measureFn: async () => ({ boxes: mkBoxes(), bands, stemHits: 6, stemReported: 6 }) })
  assert.equal(one.picked, null)
  assert.match(one.error, /部分框未修回/)
  // 题干命中弱（2/6）多测一致也不兜底
  const weakStem = await measureBestOf({ list, anchorBoxes: anchors, maxRuns: 4, measureFn: async () => ({ boxes: mkBoxes(), bands, stemHits: 2, stemReported: 6 }) })
  assert.equal(weakStem.picked, null)
  // 题干强命中+两测一致 → 兜底采用，两测即停不白烧后两测
  let calls = 0
  const r = await measureBestOf({ list, anchorBoxes: anchors, maxRuns: 4, measureFn: async () => { calls++; return { boxes: mkBoxes(), bands, stemHits: 5, stemReported: 6 } } })
  assert.ok(r.picked, '弱部分框兜底应采用')
  assert.equal(r.weakPartialAccepted, true)
  assert.equal(calls, 2, '两测一致即停')
  assert.equal(Object.keys(r.boxes).length, 6)
  assert.ok(r.boxes.q2.y <= 231 && r.boxes.q2.y + r.boxes.q2.height >= 400, '题2框罩住题干与作答区')
})

test('试卷分类：页码全挂第1页走子集类，页码齐全走规整类，部分缺失单独成类', async () => {
  const { classifyBoxPaper, BOX_PAPER_CLASSES } = await import('../server/services/questionBoxMeasure.js')
  const mk = (pages) => pages.map((p, i) => ({ id: 'q' + i, page_number: p, content: '题干' }))
  // 陈昊煜英语卷形态：6页图、30题全挂第1页
  const subset = classifyBoxPaper({ imageCount: 6, allQuestions: mk(Array(30).fill(1)) })
  assert.equal(subset.kind, 'page-data-all-first')
  assert.match(subset.logic, /子集/)
  // 页码齐全多页卷
  const regular = classifyBoxPaper({ imageCount: 3, allQuestions: mk([1, 1, 2, 2, 3, 3]) })
  assert.equal(regular.kind, 'regular-single-column')
  // 页码部分缺失：4页图题目只挂到第2页
  const partial = classifyBoxPaper({ imageCount: 4, allQuestions: mk([1, 1, 2, 2, 2, 2]) })
  assert.equal(partial.kind, 'page-data-partial')
  // 单页卷不误判子集
  assert.equal(classifyBoxPaper({ imageCount: 1, allQuestions: mk([1, 1, 1, 1, 1]) }).kind, 'regular-single-column')
  // 重练卷优先
  assert.equal(classifyBoxPaper({ imageCount: 2, allQuestions: mk([1, 1, 1, 1]), paperMode: true }).kind, 'retry-paper')
  // 每类都有判定逻辑/核对/降级说明，不许空类
  for (const [kind, c] of Object.entries(BOX_PAPER_CLASSES)) {
    assert.ok(c.label && c.logic && c.check && c.degrade, kind)
  }
})

test('试卷分类形态特征：并排锚点与选择题密排记 traits', async () => {
  const { classifyBoxPaper } = await import('../server/services/questionBoxMeasure.js')
  const qs = [1, 2, 3, 4].map(n => ({ id: 'q' + n, page_number: 1, content: `Choose. A. one B. two C. three D. four` }))
  const anchors = {
    q1: { y: 200, left: 80, right: 300, center: 190 },
    q2: { y: 205, left: 560, right: 780, center: 670 },
    q3: { y: 400, left: 80, right: 300, center: 190 },
    q4: { y: 600, left: 80, right: 300, center: 190 },
  }
  const r = classifyBoxPaper({ imageCount: 1, allQuestions: qs, pageQuestions: qs, anchorBoxes: anchors })
  assert.ok(r.traits.includes('side-by-side'))
  assert.ok(r.traits.includes('tight-options'))
})

test('题干核对信段时合并带不外扩：陆晨曦12/23 Q8上沿不侵入Q7选项行', () => {
  // 实锤成品：Q7框797..900、Q8上沿876，两框重叠24（±12外扩产物）。
  // 段本身已含题干+完整选项且题干核对通过时，分界信段、不外扩。
  const list = [7, 8].map(n => ({ id: 'q' + n, question_number: n }))
  const boxes = {
    q7: { x: 60, y: 797, width: 900, height: 91, left: 60, right: 960 },
    q8: { x: 60, y: 888, width: 900, height: 92, left: 60, right: 960 },
  }
  const bands = [{ top: 797, bottom: 820 }, { top: 845, bottom: 888 }, { top: 895, bottom: 920 }, { top: 930, bottom: 960 }]
  const trusted = tileSequentialBoxes(structuredClone(boxes), list, null, bands, { trustSegments: true })
  assert.ok(trusted.q8.y >= trusted.q7.y + trusted.q7.height,
    `信段时两框不得重叠：q7下沿${trusted.q7.y + trusted.q7.height} q8上沿${trusted.q8.y}`)
  assert.ok(trusted.q8.y <= 895, 'q8仍含本题题干首行895')
  assert.ok(trusted.q7.y + trusted.q7.height >= 888, 'q7仍含选项行下沿888')
})

test('语篇空位分类与段跨邻题闸：U6完形Q5罩空5-8作废、紧框放行', async () => {
  const { classifyBoxPaper, validateMeasureSegments, segmentSpanIssue } = await import('../server/services/questionBoxMeasure.js')
  const qs = [5, 6, 7, 8].map(n => ({ id: 'q' + n, page_number: 1, content: `Passage ____ ${n}. A. one B. two C. three D. four` }))
  const r = classifyBoxPaper({ imageCount: 1, allQuestions: qs, pageQuestions: qs })
  assert.equal(r.kind, 'passage-cloze-options')
  assert.ok(r.traits.includes('passage-cloze-options'))
  const spanning = [
    { no: 1, y_top: 300, y_bottom: 430 }, { no: 2, y_top: 340, y_bottom: 470 },
    { no: 3, y_top: 380, y_bottom: 510 }, { no: 4, y_top: 420, y_bottom: 540 },
  ]
  assert.ok(segmentSpanIssue(spanning))
  assert.equal(validateMeasureSegments(spanning, 4).ok, false)
  const tight = spanning.map((sg, i) => ({ no: i + 1, y_top: 300 + i * 40, y_bottom: 338 + i * 40 }))
  assert.equal(segmentSpanIssue(tight), null)
  assert.equal(validateMeasureSegments(tight, 4).ok, true)
  assert.match(MEASURE_PROMPT, /语篇空位\+集中选项行/)
})

test('并排一全宽一右半：左题右界钳到右题左界前，不罩入同行邻题', () => {
  const boxes = {
    q9: { x: 60, y: 600, width: 900, height: 60, left: 60, right: 960 },
    q10: { x: 540, y: 605, width: 420, height: 55, left: 540, right: 960 },
  }
  const out = splitSideBySideBoxes(boxes, { q9: GENERIC(630), q10: GENERIC(632) })
  assert.ok(out.q9.right <= 536, `q9右界${out.q9.right}不得罩入q10`)
  assert.equal(out.q10.left, 540)
})

test('完形类认英文语篇：选项不在题干里choiceLike=0也识别，数学填空不误判', async () => {
  const { classifyBoxPaper } = await import('../server/services/questionBoxMeasure.js')
  // 陈昊煜周末卷六实锤：blankLike29/30、choiceLike0，traits曾为空
  const cloze = Array.from({ length: 10 }, (_, i) => ({ id: 'c' + i, page_number: 1, content: `The passage continues here and blank ____ ${i + 1} is in this English sentence` }))
  const r = classifyBoxPaper({ imageCount: 6, allQuestions: cloze, pageQuestions: cloze })
  assert.ok(r.traits.includes('passage-cloze-options'), JSON.stringify(r))
  assert.equal(r.features.choiceLike, 0)
  const math = Array.from({ length: 6 }, (_, i) => ({ id: 'm' + i, page_number: 1, content: `计算下列各式的值并填空（ ）第${i + 1}题` }))
  const r2 = classifyBoxPaper({ imageCount: 1, allQuestions: math, pageQuestions: math })
  assert.ok(!r2.traits.includes('passage-cloze-options'), JSON.stringify(r2))
})

test('完形段落选项区闸：段首是选项行文字整批作废，段首语篇原文放行', async () => {
  const { validateMeasureSegments, optionsHeadIssue } = await import('../server/services/questionBoxMeasure.js')
  const list = [5, 6, 7, 8].map(n => ({ id: 'q' + n, question_number: n, content: `Passage sentence with blank ____ ${n} inside it` }))
  // U6实锤形态：每段一选项行、顺序整齐、段跨邻题闸不触发
  const optSegs = list.map((q, i) => ({ no: i + 1, y_top: 600 + i * 40, y_bottom: 638 + i * 40, stem_head: 'A. we B. you C. she D. they' }))
  assert.ok(optionsHeadIssue(optSegs, list))
  assert.equal(validateMeasureSegments(optSegs, 4, list).ok, false)
  const okSegs = list.map((q, i) => ({ no: i + 1, y_top: 300 + i * 40, y_bottom: 338 + i * 40, stem_head: 'Passage sentence with blank' }))
  assert.equal(optionsHeadIssue(okSegs, list), null)
  assert.equal(validateMeasureSegments(okSegs, 4, list).ok, true)
})

test('两测不一致不拼中位不早停：周末卷16下移测不得靠上中位胜出', async () => {
  const { measureBestOf } = await import('../server/services/questionBoxMeasure.js')
  const list = [1, 2, 3].map(n => ({ id: 'q' + n, question_number: n, content: '题' + n }))
  const mk = (base) => Object.fromEntries(list.map((q, i) => [q.id, { x: 60, y: base + i * 100, width: 900, height: 90, left: 60, right: 960 }]))
  let calls = 0
  const seq = [mk(100), mk(100), mk(136), mk(100)] // run2锚点闸拒由error模拟，run3下移36，run4回正
  const r = await measureBestOf({
    list, maxRuns: 4,
    measureFn: async () => { calls++; if (calls === 2) return { boxes: {}, error: '段题配对与答案行锚点不符：6/11 题框罩不住本题答案行，整批作废' }; return { boxes: structuredClone(seq[calls - 1]), stemHits: 3, stemReported: 3 } },
  })
  assert.equal(calls, 4, '两测不一致须测满轮次定共识，不得3测早停')
  assert.ok(Math.abs(r.boxes.q1.y - 100) <= 20, `q1上沿${r.boxes.q1.y}应回正到100附近，不得取下移测136`)
})

test('同页框高离群闸：完形吞邻行/选择漏选项检出，整齐框放行', async () => {
  const { partialBoxIssues } = await import('../server/services/questionBoxMeasure.js')
  const cloze = Array.from({ length: 8 }, (_, i) => ({ id: 'c' + i, question_number: i + 1, content: `Passage blank ____ ${i + 1} in English sentence` }))
  const boxes = Object.fromEntries(cloze.map((q, i) => [q.id, { x: 60, y: 100 + i * 40, width: 900, height: 36, left: 60, right: 960 }]))
  boxes.c3 = { ...boxes.c3, y: 180, height: 110 } // 上吞邻空行型（陈Q13）
  const issues = partialBoxIssues(boxes, cloze, null, [])
  assert.ok(issues.some(x => x.includes('题4') && x.includes('吞邻行')), JSON.stringify(issues))
  const choice = Array.from({ length: 8 }, (_, i) => ({ id: 's' + i, question_number: i + 1, content: `Stem ${i + 1} A. go B. goes C. went D. gone` }))
  const cboxes = Object.fromEntries(choice.map((q, i) => [q.id, { x: 60, y: 100 + i * 70, width: 900, height: 62, left: 60, right: 960 }]))
  cboxes.s5 = { ...cboxes.s5, height: 28 } // 只罩题干漏选项（陆Q6）
  const cissues = partialBoxIssues(cboxes, choice, null, [])
  assert.ok(cissues.some(x => x.includes('题6') && x.includes('漏选项')), JSON.stringify(cissues))
  const okBoxes = Object.fromEntries(cloze.map((q, i) => [q.id, { x: 60, y: 100 + i * 40, width: 900, height: 36, left: 60, right: 960 }]))
  assert.deepEqual(partialBoxIssues(okBoxes, cloze, null, []), [])
})

test('稳定缓存：好框跨版本保留，硬不合格才重测，旧版条目可迁移', async () => {
  const { pickCachedBoxEntry, hardPartialIssues } = await import('../server/services/questionBoxMeasure.js')
  const good = { sig: 's', boxes: { q1: { y: 1, height: 30 } }, evidence: { gateVersion: 1 } }
  const legacy = { sig: 's', boxes: { q1: { y: 2, height: 30 } } }
  assert.equal(pickCachedBoxEntry({ refinedBoxesStable: { 1: good }, refinedBoxesV77: { 1: legacy } }, 1).entry, good)
  const mig = pickCachedBoxEntry({ refinedBoxesV76: { 2: legacy } }, 2)
  assert.equal(mig.entry, legacy); assert.equal(mig.source, 'refinedBoxesV76')
  assert.deepEqual(hardPartialIssues(['题4框高110明显大于同页中位36疑吞邻行', '题5框高60明显大于同页中位36疑含额外行', '题1框高43明显小于锚点间距140（只罩答案行）'], { weakPartial: true }), []) // 2026-12-27: 离群只扣分不作废好框
})

test('框高离群只扣分不整批拒绝；全测部分框残留时降级兜底出框不无框循环', async () => {
  const { scoreMeasureBoxes, measureBestOf, hardPartialIssues } = await import('../server/services/questionBoxMeasure.js')
  // 期末复习3第1页型：填空整齐页末题框高87/中位32（草图+页脚），
  // 旧口径离群硬检出凑残留整批拒绝、前端重试5次约7分钟整页无框。
  const list = Array.from({ length: 8 }, (_, i) => ({ id: 'f' + i, question_number: i + 1, content: `填空题（ ）${i + 1}` }))
  const boxes = Object.fromEntries(list.map((q, i) => [q.id, { x: 60, y: 100 + i * 40, width: 900, height: 32, left: 60, right: 960 }]))
  boxes.f7 = { ...boxes.f7, height: 87 }
  boxes.f3 = { ...boxes.f3, y: 200, height: 110 } // 吞邻行型离群
  const scored = scoreMeasureBoxes(structuredClone(boxes), list, null, [])
  assert.equal(scored.ok, true, `离群只扣分不得整批拒绝：${scored.error}`)
  assert.ok(scored.score < 100, '离群须扣完整性分择优')
  assert.deepEqual(hardPartialIssues(['题15框高87明显大于同页中位32疑含额外行', '题4框高110明显大于同页中位36疑吞邻行', '题6框高28明显小于同页中位62疑漏选项行'], {}), [], '离群不得作废已过闸好框')
  // 全测只因部分框残留（留白未覆盖×2）被拒：降级采用最佳测出框，
  // 不许整页无框等前端无限重试；降级条目缓存复核不被同一残留清掉。
  const gapBoxes = Object.fromEntries(list.map((q, i) => [q.id, { x: 60, y: 100 + i * 110, width: 900, height: 32, left: 60, right: 960 }]))
  const fullAnchors = Object.fromEntries(list.map((q, i) => [q.id, { y: 140 + i * 40, left: 200, right: 700, center: 450, height: 20 }])) // 答案行被下沿切掉型残留×8
  const r = await measureBestOf({ list, subsetMode: true, maxRuns: 2, measureFn: async () => ({ boxes: structuredClone(gapBoxes) }) })
  assert.ok(Object.keys(r.boxes).length === 8, `须降级出框：${r.error}`)
  assert.equal(r.degradedPartialAccepted, true)
  assert.deepEqual(hardPartialIssues(['题2上沿距上一题下沿留白78未覆盖（疑漏题干）'], { degradedPartial: true }), [])
})

test('锚点可疑采用的框入缓存后读时不被锚点闸拒（期末复习3每次打开重测70秒型）', async () => {
  const { hardPartialIssues, cacheEntryAnchorSuspect } = await import('../server/services/questionBoxMeasure.js')
  const anchorIssues = ['题7框下沿695切掉本题答案行（锚点上沿747）', '题7框高35明显小于锚点间距121（只罩答案行）', '题4框下沿418远在粗锚点451上方（疑段题错位，粗锚点仅扣分）']
  // 新条目带 anchorSuspect 标记；旧条目只有 evidence.picked=run1-noanchor
  assert.equal(cacheEntryAnchorSuspect({ anchorSuspect: true }), true)
  assert.equal(cacheEntryAnchorSuspect({ evidence: { picked: 'run1-noanchor' } }), true)
  assert.equal(cacheEntryAnchorSuspect({ evidence: { picked: 'run1' } }), false)
  assert.equal(cacheEntryAnchorSuspect({}), false)
  assert.deepEqual(hardPartialIssues(anchorIssues, { evidence: { picked: 'run1-noanchor' } }), [], '锚点已坐实可疑，锚点派生残留不得作废缓存好框')
  assert.ok(hardPartialIssues(anchorIssues, {}).length > 0, '普通条目锚点残留仍硬拒')
})

test('行带吸附：完形框收成单行带、单选框收成题干+选项两带、标题带排除', async () => {
  const { snapBoxesToLineBands } = await import('../server/services/questionBoxMeasure.js')
  // 陈周末卷六型：完形框跨3行带（上一空行/本空行/下一行），收成本空单带
  const cloze = [11, 13, 16].map(n => ({ id: 'c' + n, question_number: n, content: `The passage blank __${n}__ in this English sentence here` }))
  const cbands = [100, 140, 180, 220, 260, 300, 340, 380, 420].map(t => ({ top: t, bottom: t + 24 }))
  const cboxes = {
    c11: { x: 60, y: 96, width: 900, height: 112, left: 60, right: 960 }, // 罩100/140/180三带
    c13: { x: 60, y: 216, width: 900, height: 112, left: 60, right: 960 },
    c16: { x: 60, y: 336, width: 900, height: 112, left: 60, right: 960 },
  }
  const cout = snapBoxesToLineBands(structuredClone(cboxes), cloze, cbands)
  for (const q of cloze) assert.ok(cout[q.id].height <= 32, `${q.id}完形框须收成单行带高，实得${cout[q.id].height}`)
  // 陆单选型：Q5含上题选项行（三带）→去首带；Q6只罩题干（一带）→补选项带；Q7含上题选项→去首带
  const choice = [4, 5, 6, 7, 8].map(n => ({ id: 's' + n, question_number: n, content: `Stem number ${n} here A. go B. goes C. went D. gone` }))
  const sbands = [60, 100, 140, 180, 220, 260, 300, 340, 380].map(t => ({ top: t, bottom: t + 24 }))
  const sboxes = {
    s4: { x: 60, y: 56, width: 900, height: 72, left: 60, right: 960 },
    s5: { x: 60, y: 96, width: 900, height: 112, left: 60, right: 960 }, // 上题选项100+题干140+选项180
    s6: { x: 60, y: 216, width: 900, height: 32, left: 60, right: 960 }, // 只罩题干220，选项260在框外
    s7: { x: 60, y: 256, width: 900, height: 112, left: 60, right: 960 }, // 上题选项260+题干300+选项340
    s8: { x: 60, y: 376, width: 900, height: 32, left: 60, right: 960 },
  }
  const sout = snapBoxesToLineBands(structuredClone(sboxes), choice, sbands)
  assert.ok(sout.s5.y >= 132, `s5上沿${sout.s5.y}不得含上题选项带100`)
  assert.ok(sout.s6.y + sout.s6.height >= 284, `s6下沿${sout.s6.y + sout.s6.height}须含选项带260..284`)
  assert.ok(sout.s7.y >= 292, `s7上沿${sout.s7.y}不得含上题选项带260`)
})

test('完形空号核对闸：stem_head空号与本题不符整批上移作废，相符放行', async () => {
  const { validateMeasureSegments } = await import('../server/services/questionBoxMeasure.js')
  const list = [5, 6, 7, 8].map(n => ({ id: 'q' + n, question_number: n, content: `Passage sentence blank __${n}__ continues here today` }))
  const shifted = list.map((q, i) => ({ no: i + 1, y_top: 300 + i * 40, y_bottom: 338 + i * 40, stem_head: `Passage sentence blank __${q.question_number - 1}__ continues` }))
  assert.equal(validateMeasureSegments(shifted, 4, list).ok, false, '空号整体差一须作废')
  const ok = list.map((q, i) => ({ no: i + 1, y_top: 300 + i * 40, y_bottom: 338 + i * 40, stem_head: `Passage sentence blank __${q.question_number}__ continues` }))
  assert.equal(validateMeasureSegments(ok, 4, list).ok, true)
})

test('行带吸附顺序收口：单选未编号空识别+级联选带、并排下沿钳制', async () => {
  const { snapBoxesToLineBands } = await import('../server/services/questionBoxMeasure.js')
  // 陆单选实锤形态：选项不在content、题干短英文未编号空，choiceLike=0
  const choice = [4, 5, 6, 7, 8].map(n => ({ id: 's' + n, question_number: n, content: `He ___ to school ${n}` }))
  const bands = [60, 100, 140, 180, 220, 260, 300, 340, 380, 420].map(t => ({ top: t, bottom: t + 24 }))
  const boxes = {
    s4: { x: 60, y: 56, width: 900, height: 72, left: 60, right: 960 },
    s5: { x: 60, y: 96, width: 900, height: 112, left: 60, right: 960 },
    s6: { x: 60, y: 216, width: 900, height: 32, left: 60, right: 960 },
    s7: { x: 60, y: 256, width: 900, height: 152, left: 60, right: 960 },
    s8: { x: 60, y: 376, width: 900, height: 72, left: 60, right: 960 },
  }
  const out = snapBoxesToLineBands(structuredClone(boxes), choice, bands)
  assert.ok(out.s6.y + out.s6.height >= 284, 's6须补选项带')
  assert.ok(out.s7.y >= 292, `s7上沿${out.s7.y}不得含s6选项带260`)
  assert.ok(out.s8.y >= 372 && out.s8.y + out.s8.height >= 444, 's8题干+选项两带')
  // 并排 Q7/Q8 下沿贴 Q9/Q10 上沿 -> 钳制留间隙
  const side = [7, 8, 9, 10].map(n => ({ id: 't' + n, question_number: n, content: `填空题${n}` }))
  const sboxes2 = {
    t7: { x: 60, y: 660, width: 400, height: 35, left: 60, right: 460 },
    t8: { x: 500, y: 660, width: 400, height: 35, left: 500, right: 900 },
    t9: { x: 60, y: 695, width: 400, height: 29, left: 60, right: 460 },
    t10: { x: 500, y: 695, width: 400, height: 29, left: 500, right: 900 },
  }
  const sout2 = snapBoxesToLineBands(structuredClone(sboxes2), side, [{ top: 662, bottom: 686 }, { top: 697, bottom: 721 }])
  assert.ok(sout2.t7.y + sout2.t7.height <= 689, '并排下沿须与下一行留间隙')
})

test('行带吸附续修：完形顺序选带防下移、合并带收高、单选选项两行并入', async () => {
  const { snapBoxesToLineBands } = await import('../server/services/questionBoxMeasure.js')
  // 陈子集完形型：框整体下移一行（框顶=下一空行顶），顺序选带须回本空行
  const cloze = [11, 12, 13].map(n => ({ id: 'c' + n, question_number: n, content: `Passage blank __${n + 3}__ in this English sentence` }))
  const cbands = [100, 135, 170, 205, 240].map(t => ({ top: t, bottom: t + 24 }))
  const cboxes = {
    c11: { x: 60, y: 132, width: 900, height: 40, left: 60, right: 960 }, // 框顶贴本空行135
    c12: { x: 60, y: 205, width: 900, height: 40, left: 60, right: 960 }, // 下移一行：本空170，框顶205
    c13: { x: 60, y: 202, width: 900, height: 40, left: 60, right: 960 }, // 本空205
  }
  const cout = snapBoxesToLineBands(structuredClone(cboxes), cloze, cbands)
  assert.ok(Math.abs(cout.c11.y - 132) <= 3, `c11须落135带，实得${cout.c11.y}`)
  // c12下移与c13同选205带碰撞：前空上移一带回本空170带（陈Q13/Q16兜底）
  assert.ok(Math.abs(cout.c12.y - 167) <= 3, `c12同带碰撞须上移回170带，实得${cout.c12.y}`)
  assert.ok(Math.abs(cout.c13.y - 202) <= 3, `c13须落205带，实得${cout.c13.y}`)
  // 合并行带：205..253两行并一带，框高须收回典型行高不跨两行
  const mbands = [{ top: 100, bottom: 124 }, { top: 135, bottom: 159 }, { top: 170, bottom: 194 }, { top: 205, bottom: 253 }, { top: 275, bottom: 299 }]
  const mboxes = structuredClone(cboxes); mboxes.c13.height = 66
  const mout = snapBoxesToLineBands(mboxes, cloze, mbands)
  assert.ok(mout.c13.height <= 36, `合并带框高须收紧，实得${mout.c13.height}`)
  // 单选选项两行型：Q7题干+AB行+CD行三带完整在框内须全并入，Q8不含CD行
  const choice = [6, 7, 8].map(n => ({ id: 's' + n, question_number: n, content: `He ___ to school ${n}` }))
  const sbands = [100, 135, 170, 205, 240, 275, 310].map(t => ({ top: t, bottom: t + 24 }))
  const sboxes = {
    s6: { x: 60, y: 97, width: 900, height: 100, left: 60, right: 960 },
    s7: { x: 60, y: 167, width: 900, height: 110, left: 60, right: 960 }, // 题干170+AB205+CD240
    s8: { x: 60, y: 237, width: 900, height: 100, left: 60, right: 960 }, // 框顶含上题CD行240
  }
  const sout = snapBoxesToLineBands(structuredClone(sboxes), choice, sbands)
  assert.ok(sout.s7.y + sout.s7.height >= 264, `s7须含CD行240..264，下沿${sout.s7.y + sout.s7.height}`)
  assert.ok(sout.s8.y >= 272, `s8上沿${sout.s8.y}不得含上题CD行240`)
})

test('行带吸附回退：完形平铺高框中心选带不整体上移、单选四带续并、二次吸附幂等', async () => {
  const { snapBoxesToLineBands } = await import('../server/services/questionBoxMeasure.js')
  // U6型：语篇前2行非空行，平铺框高70罩上一行+本空行，中心在本空行。
  // fe90d13顺序选最早带使Q5-Q8整体上移两行（10:41点验），须回中心选带。
  const bands = Array.from({ length: 13 }, (_, i) => ({ top: 100 + i * 35, bottom: 124 + i * 35 }))
  const cloze = [1, 2, 3, 4, 5, 6, 7, 8].map(n => ({ id: 'q' + n, question_number: n, content: `Passage blank __${n}__ in English sentence here` }))
  const boxes = {}
  cloze.forEach((q, i) => { boxes[q.id] = { x: 60, y: 132 + i * 35, width: 900, height: 70, left: 60, right: 960 } })
  const out = snapBoxesToLineBands(structuredClone(boxes), cloze, bands)
  cloze.forEach((q, i) => assert.equal(out[q.id].y, 167 + i * 35, `${q.id}须落本空行带`))
  const out2 = snapBoxesToLineBands(structuredClone(out), cloze, bands)
  cloze.forEach(q => assert.equal(out2[q.id].y, out[q.id].y, '二次吸附须幂等'))
  // 单选Q7题干两带+AB+CD四带须全并入，Q8不含CD行
  const choice = [6, 7, 8].map(n => ({ id: 's' + n, question_number: n, content: `He ___ to school ${n}` }))
  const sb = [100, 135, 170, 205, 240, 275, 310, 345].map(t => ({ top: t, bottom: t + 24 }))
  const sboxes = {
    s6: { x: 60, y: 97, width: 900, height: 70, left: 60, right: 960 },
    s7: { x: 60, y: 167, width: 900, height: 140, left: 60, right: 960 },
    s8: { x: 60, y: 237, width: 900, height: 110, left: 60, right: 960 },
  }
  const sout = snapBoxesToLineBands(structuredClone(sboxes), choice, sb)
  assert.ok(sout.s7.y + sout.s7.height >= 299, `s7须含CD行275..299，下沿${sout.s7.y + sout.s7.height}`)
  assert.ok(sout.s8.y >= 307, `s8上沿${sout.s8.y}不得含CD行275`)
})

test('空号锚定修正+合并带收行+单选续并间隙：陈子集页与陆单选实数回放', async () => {
  const { snapBoxesToLineBands, validateSubsetMeasureSegments } = await import('../server/services/questionBoxMeasure.js')
  // 陈周末卷六第2页 health 实数（2026-12-27 10:49 measured）：bands 与框
  const bands = [[0,56],[60,103],[105,143],[154,163],[167,191],[193,235],[240,259],[261,280],[283,300],[311,321],[326,366],[371,388],[390,418],[420,492],[493,514],[525,610],[625,657],[662,683],[685,809],[811,859],[872,910],[916,929]].map(([top,bottom]) => ({ top, bottom }))
  const cloze = [11,12,13,16].map(n => ({ id: 'c' + n, question_number: n, content: `Passage blank __${n + 3}__ in this English sentence here` }))
  const boxes = {
    c11: { x: 60, y: 280, width: 900, height: 23, left: 60, right: 960 }, // 落空15行283..300，本空14行261..280
    c12: { x: 60, y: 323, width: 900, height: 46, left: 60, right: 960 },
    c13: { x: 60, y: 387, width: 900, height: 34, left: 60, right: 960 }, // 落空17行390..418，本空16行371..388
    c16: { x: 60, y: 525, width: 900, height: 43, left: 60, right: 960 }, // 合并带525..610内罩两空行
  }
  const out = snapBoxesToLineBands(structuredClone(boxes), cloze, bands, { blankShifts: { c11: 1, c13: 1 } })
  assert.equal(out.c11.y, 258, 'c11空号+1须上移一带落261带')
  assert.equal(out.c13.y, 368, 'c13空号+1须上移一带落371带')
  assert.ok(out.c16.y === 522 && out.c16.height <= 36, `c16合并带须收成带顶单行，实得${out.c16.y}+${out.c16.height}`)
  // 子集空号闸：整批不符作废、个别不符记shift
  const list = [11,12,13,14].map(n => ({ id: 'q' + n, question_number: n, content: `Passage blank __${n + 3}__ continues here` }))
  const mk = (headOff) => list.map((q, i) => ({ no: i + 1, printed_no: q.question_number + 3, y_top: 100 + i * 40, y_bottom: 130 + i * 40, stem_head: `Passage blank __${q.question_number + 3 + headOff(i)}__ continues` }))
  assert.equal(validateSubsetMeasureSegments(mk(() => 1), list).ok, false, '子集整批空号差一须作废')
  const one = validateSubsetMeasureSegments(mk(i => i === 0 ? 1 : 0), list)
  assert.equal(one.ok, true); assert.deepEqual(one.blankShifts, [1, 0, 0, 0])
  // 单选CD行与AB行间隙22（>旧16）：完整落框内须续并，Q8不含CD
  const choice = [6, 7, 8].map(n => ({ id: 's' + n, question_number: n, content: `He ___ to school ${n}` }))
  const sb = [{top:100,bottom:124},{top:135,bottom:159},{top:170,bottom:194},{top:205,bottom:229},{top:251,bottom:275},{top:310,bottom:334},{top:345,bottom:369}]
  const sboxes = {
    s6: { x: 60, y: 97, width: 900, height: 70, left: 60, right: 960 },
    s7: { x: 60, y: 167, width: 900, height: 115, left: 60, right: 960 },
    s8: { x: 60, y: 248, width: 900, height: 125, left: 60, right: 960 },
  }
  const sout = snapBoxesToLineBands(structuredClone(sboxes), choice, sb)
  assert.ok(sout.s7.y + sout.s7.height >= 275, `s7须含CD行251..275，下沿${sout.s7.y + sout.s7.height}`)
  assert.ok(sout.s8.y >= 307, `s8上沿${sout.s8.y}不得含CD行251`)
})

test('空号shift无标记推导+吸附幂等：stem_head不带空号靠邻题文本判移行', async () => {
  const { snapBoxesToLineBands, validateSubsetMeasureSegments } = await import('../server/services/questionBoxMeasure.js')
  const list = [
    { id: 'q11', question_number: 11, content: 'A company called Trees found a clever solution __14__ for planting' },
    { id: 'q12', question_number: 12, content: 'create the walls of the school building __15__ with recycled material' },
    { id: 'q13', question_number: 13, content: 'They had to mix the soil __16__ before planting seeds' },
    { id: 'q14', question_number: 14, content: 'amazed by the results __17__ the students cheered loudly' },
    { id: 'q15', question_number: 15, content: 'finally the garden opened __18__ for every student nearby' },
  ]
  // 模型 stem_head 不抄空号标记（子集提示此前未要求保留，shift恒0实锤）：
  // q11段实际落在空15行，stem_head抄的是下一题行原文
  const segs = list.map((q, i) => ({ no: i + 1, printed_no: q.question_number, y_top: 100 + i * 40, y_bottom: 130 + i * 40,
    stem_head: i === 0 ? 'create the walls of the school building with recycled' : q.content.replace(/__\d+__/g, '').slice(0, 45) }))
  const gate = validateSubsetMeasureSegments(segs, list)
  assert.equal(gate.ok, true)
  assert.equal(gate.blankShifts[0], 1, 'stem_head对上下一题须推导shift+1')
  // 吸附幂等：同一框吸附两次（量测/评分/读缓存）只上移一带
  const bands = [{top:261,bottom:280},{top:283,bottom:300},{top:311,bottom:321},{top:326,bottom:366}]
  const cloze = [11,12,13].map(n => ({ id: 'c' + n, question_number: n, content: `Passage blank __${n + 3}__ in this English sentence` }))
  const boxes = { c11: { x:60,y:280,width:900,height:23,left:60,right:960 }, c12: { x:60,y:311,width:900,height:10,left:60,right:960 }, c13: { x:60,y:326,width:900,height:40,left:60,right:960 } }
  const once = snapBoxesToLineBands(structuredClone(boxes), cloze, bands, { blankShifts: { c11: 1 } })
  const twice = snapBoxesToLineBands(structuredClone(once), cloze, bands, { blankShifts: { c11: 1 } })
  assert.equal(once.c11.y, 258); assert.equal(twice.c11.y, 258, '二次吸附不得再上移一带')
})

test('子集完形降级采用：题干强命中+残留全留白，无同意对也出框带blankShifts', async () => {
  const { measureBestOf } = await import('../server/services/questionBoxMeasure.js')
  const list = [11,12,13,14].map(n => ({ id: 'd' + n, question_number: n, content: `English passage sentence blank __${n + 3}__ here` }))
  const mk = (off) => ({ boxes: Object.fromEntries(list.map((q, i) => [q.id, { x: 60, y: 100 + i * 100 + off, width: 900, height: 24, left: 60, right: 960 }])),
    bands: list.map((q, i) => ({ top: 100 + i * 100 + off, bottom: 124 + i * 100 + off })),
    stemHits: 4, stemReported: 4, blankShifts: { d11: 1 } })
  let calls = 0
  const r = await measureBestOf({ list, subsetMode: true, measureFn: async () => mk((calls++) * 30) })
  assert.ok(!r.error, `子集降级须出框不整页无框：${r.error}`)
  assert.equal(r.degradedPartialAccepted, true)
  assert.deepEqual(r.blankShifts, { d11: 1 }, '降级测blankShifts须带出入缓存锚定修正')
})

test('blank_no段首行空号推导shift+单选合并带上沿钳制+子集降级早停', async () => {
  const { snapBoxesToLineBands, validateSubsetMeasureSegments, measureBestOf } = await import('../server/services/questionBoxMeasure.js')
  const list = [11,12,13,14].map(n => ({ id: 'q' + n, question_number: n, content: `Passage blank __${n + 3}__ continues here` }))
  const segs = list.map((q, i) => ({ no: i + 1, printed_no: q.question_number + 3, y_top: 100 + i * 40, y_bottom: 130 + i * 40, blank_no: q.question_number + 3 + (i === 0 ? 1 : 0), stem_head: q.content }))
  const gate = validateSubsetMeasureSegments(segs, list)
  assert.equal(gate.ok, true); assert.deepEqual(gate.blankShifts, [1, 0, 0, 0], 'blank_no比本题空号大1须shift+1')
  // 单选Q8首带=Q7 CD行与Q8题干合并带：上沿钳到Q7吸附下沿之下
  const choice = [7, 8, 9].map(n => ({ id: 's' + n, question_number: n, content: `He ___ to school ${n}` }))
  const sb = [{top:100,bottom:124},{top:135,bottom:159},{top:170,bottom:194},{top:205,bottom:255},{top:265,bottom:289},{top:330,bottom:354},{top:365,bottom:389}]
  const sboxes = {
    s7: { x:60,y:97,width:900,height:100,left:60,right:960 },
    s8: { x:60,y:202,width:900,height:90,left:60,right:960 },
    s9: { x:60,y:327,width:900,height:65,left:60,right:960 },
  }
  const sout = snapBoxesToLineBands(structuredClone(sboxes), choice, sb)
  assert.ok(sout.s8.y >= 197, `s8上沿${sout.s8.y}须钳到s7下沿之下排除CD行`)
  // 子集降级坐实2测早停，不测满4轮
  const dlist = [11,12,13,14].map(n => ({ id: 'd' + n, question_number: n, content: `English passage sentence blank __${n + 3}__ here` }))
  let calls = 0
  const mk = (off) => ({ boxes: Object.fromEntries(dlist.map((q, i) => [q.id, { x:60,y:100+i*100+off,width:900,height:24,left:60,right:960 }])),
    bands: dlist.map((q, i) => ({ top:100+i*100+off, bottom:124+i*100+off })), stemHits: 4, stemReported: 4, blankShifts: { d11: 1 } })
  const r = await measureBestOf({ list: dlist, subsetMode: true, measureFn: async () => mk((calls++) * 30) })
  assert.ok(!r.error); assert.equal(calls, 2, `子集降级坐实须2测早停，实测${calls}测`)
})

test('提示词示例含blank_no字段+blank_no字符串解析+单选合并带钳制', async () => {
  const { MEASURE_PROMPT, snapBoxesToLineBands, validateSubsetMeasureSegments } = await import('../server/services/questionBoxMeasure.js')
  assert.ok(MEASURE_PROMPT.includes('"blank_no"'), 'JSON示例须含blank_no字段否则模型照示例不填')
  const list = [11,12,13,14].map(n => ({ id:'q'+n, question_number:n, content:`Passage blank ___${n+3}___ continues here` }))
  const segs = list.map((q,i)=>({ no:i+1, printed_no:q.question_number+3, y_top:100+i*40, y_bottom:130+i*40, blank_no:`__${q.question_number+3+(i===0?1:0)}__`, stem_head:q.content }))
  const gate = validateSubsetMeasureSegments(segs, list)
  assert.equal(gate.ok, true); assert.deepEqual(gate.blankShifts, [1,0,0,0])
  // Q7 CD行与Q8题干合并一带205..255，Q7吸附下沿229，Q8上沿须钳到229下
  const choice=[7,8,9].map(n=>({id:'s'+n,question_number:n,content:`He ___ to school ${n}`}))
  const sb=[{top:100,bottom:124},{top:135,bottom:159},{top:170,bottom:194},{top:205,bottom:255},{top:265,bottom:289},{top:330,bottom:354},{top:365,bottom:389}]
  const sboxes={s7:{x:60,y:97,width:900,height:135,left:60,right:960},s8:{x:60,y:202,width:900,height:90,left:60,right:960},s9:{x:60,y:327,width:900,height:65,left:60,right:960}}
  const out=snapBoxesToLineBands(structuredClone(sboxes),choice,sb)
  assert.ok(out.s8.y>=out.s7.y+out.s7.height-1, `s8上沿${out.s8.y}须在s7下沿${out.s7.y+out.s7.height}之下`)
})

test('缓存无bands读时现算行带+完形同带碰撞：陆单选Q8与陈Q13回放', async () => {
  const { snapBoxesToLineBands, computePageLineBands } = await import('../server/services/questionBoxMeasure.js')
  assert.equal(typeof computePageLineBands, 'function', '缓存读时须能现算行带否则吸附空转')
  assert.deepEqual((await computePageLineBands(Buffer.alloc(0))).bands, [], '坏图算不出带须空数组不抛错整页无框')
  // 陈Q13型：c13框落空17行390带与c14同带，shift证据缺失时碰撞兜底上移371带
  const bands = [[326,366],[371,388],[390,418],[420,450]].map(([top,bottom])=>({top,bottom}))
  const cloze = [12,13,14].map(n=>({id:'c'+n,question_number:n,content:`Passage blank __${n+3}__ in English sentence`}))
  const boxes = { c12:{x:60,y:323,width:900,height:46,left:60,right:960}, c13:{x:60,y:387,width:900,height:34,left:60,right:960}, c14:{x:60,y:387,width:900,height:34,left:60,right:960} }
  const out = snapBoxesToLineBands(structuredClone(boxes), cloze, bands, { blankShifts: {} })
  assert.equal(out.c13.y, 368, `c13同带碰撞须回371带，实得${out.c13.y}`)
  assert.equal(out.c14.y, 387, 'c14本空390带不许被带偏')
})

test('混合页完形重叠双上移+单选上题框高离群丢首带：health实数回放', async () => {
  const { snapBoxesToLineBands } = await import('../server/services/questionBoxMeasure.js')
  // 陈第2页 health 2026-12-27T04:23:09 实数：完形14-20+选择21-28混合页，
  // blankShifts只有1题，Q16框387..421/Q17框417..447重叠、Q18/Q19同落525合并带
  const chenBands = [[261,280],[283,300],[311,321],[326,366],[371,388],[390,418],[420,492],[493,514],[525,610],[625,657]].map(([top,bottom])=>({top,bottom}))
  const chenList = [14,15,16,17,18,19,20,21,22].map(n=>({id:'q'+n,question_number:n,content:n<=20?`passage __${n}__ word word word word`:'choice question word word word word'}))
  const chenBoxes = {q14:{y:258,height:25,left:60,right:960},q15:{y:323,height:46,left:60,right:960},q16:{y:387,height:34,left:60,right:960},q17:{y:417,height:30,left:60,right:960},q18:{y:516,height:40,left:60,right:960},q19:{y:522,height:30,left:60,right:960},q20:{y:596,height:29,left:60,right:960},q21:{y:659,height:27,left:60,right:960},q22:{y:682,height:30,left:60,right:960}}
  const cout = snapBoxesToLineBands(structuredClone(chenBoxes), chenList, chenBands, { blankShifts: {} })
  assert.equal(cout.q16.y, 368, `Q13(空16)须回371带，实得${cout.q16.y}`)
  assert.equal(cout.q19.y, 490, `Q16(空19)须回493带，实得${cout.q19.y}`)
  assert.equal(cout.q14.y, 258, 'Q11本空行不许被带偏')
  // 陆单选 health 实数：Q7框560..819高259离群，Q8框823..889首带826=C/D行
  const sBands = [[644,672],[675,812],[826,842],[857,886],[891,917],[927,940]].map(([top,bottom])=>({top,bottom}))
  const sList = [5,6,7,8,9].map(n=>({id:'s'+n,question_number:n,content:'stem ___ word word'}))
  const sBoxes = {s5:{y:452,height:83,left:60,right:960},s6:{y:535,height:25,left:60,right:960},s7:{y:560,height:259,left:60,right:960},s8:{y:823,height:66,left:60,right:960},s9:{y:889,height:54,left:60,right:960}}
  const sout = snapBoxesToLineBands(structuredClone(sBoxes), sList, sBands)
  assert.ok(sout.s8.y >= 845, `Q8须排除826 C/D带，实得${sout.s8.y}`)
  assert.ok(sout.s8.y + sout.s8.height >= 917, 'Q8须含857题干+891选项带')
})

test('U6整页完形不双上移+混合页低englishLike逐题完形：12:35点验回退修复', async () => {
  const { snapBoxesToLineBands } = await import('../server/services/questionBoxMeasure.js')
  // U6型：整页完形，带高40>行距25吸附后自然重叠，双上移曾误伤Q5-Q8
  const uBands = [100,125,150,175,200,225].map(top=>({top,bottom:top+40}))
  const uList = [1,2,3,4,5,6].map(n=>({id:'u'+n,question_number:n,content:`passage __${n}__ word word word word`}))
  const uBoxes = Object.fromEntries(uList.map((q,i)=>[q.id,{y:97+i*25,height:46,left:60,right:960}]))
  const uout = snapBoxesToLineBands(structuredClone(uBoxes), uList, uBands)
  assert.equal(uout.u5.y, 197, `U6 Q5须留本空带，实得${uout.u5.y}`)
  assert.equal(uout.u6.y, 222, `U6 Q6须留本空带，实得${uout.u6.y}`)
  // 陈混合页型：15题中选择8题题干无英文，整页englishLike=7<8，逐题仍须认完形
  const chenBands = [[261,280],[283,300],[311,321],[326,366],[371,388],[390,418],[420,492],[493,514],[525,610],[625,657],[660,680],[690,710],[720,740],[750,770],[780,800]].map(([top,bottom])=>({top,bottom}))
  const chenList = [14,15,16,17,18,19,20].map(n=>({id:'q'+n,question_number:n,content:`passage __${n}__ word word word word`}))
    .concat([21,22,23,24,25,26,27,28].map(n=>({id:'q'+n,question_number:n,content:'选择题题干'})))
  const chenBoxes = {q14:{y:258,height:25,left:60,right:960},q15:{y:323,height:46,left:60,right:960},q16:{y:387,height:34,left:60,right:960},q17:{y:417,height:30,left:60,right:960},q18:{y:516,height:40,left:60,right:960},q19:{y:522,height:30,left:60,right:960},q20:{y:596,height:29,left:60,right:960}}
  for (let n=21;n<=28;n++) chenBoxes['q'+n]={y:655+(n-21)*30,height:25,left:60,right:960}
  const cout = snapBoxesToLineBands(structuredClone(chenBoxes), chenList, chenBands, { blankShifts: {} })
  assert.equal(cout.q16.y, 368, `混合页Q13(空16)须回371带，实得${cout.q16.y}`)
  assert.equal(cout.q19.y, 490, `混合页Q16(空19)须回493带，实得${cout.q19.y}`)
})

test('空号未编号完形逐题认：U6整页+陈混合页12:46点验回放', async () => {
  const { snapBoxesToLineBands } = await import('../server/services/questionBoxMeasure.js')
  // 真U6 health 18:56实数：14段段高21..28长空无__N__、englishLike=14，
  // 完形单带本空行不变（旧夹具447..960实为陆单选误标U6，18:59更正：
  // 单选段高56..103认选择见18:59测试，U6段高<45认完形）。
  const uBands = [[36,68],[69,128],[143,159],[167,184],[189,206],[212,229],[240,251],[259,278],[281,300],[310,325],[328,347],[349,371],[379,394],[396,418],[428,445],[657,747],[912,925],[929,949]].map(([top,bottom])=>({top,bottom}))
  const ud = [[164,187],[186,209],[256,281],[278,303],[307,328],[325,350],[346,374],[376,397],[393,421],[425,448],[780,805],[805,830],[830,855],[855,880]]
  const uList = ud.map((_,i)=>({id:'u'+(i+1),question_number:i+1,content:'passage sentence ______ word word word word'}))
  const uBoxes = Object.fromEntries(ud.map(([t,b],i)=>['u'+(i+1),{y:t,height:b-t,left:60,right:960}]))
  const diag = {}
  const uout = snapBoxesToLineBands(structuredClone(uBoxes), uList, uBands, { diag })
  assert.equal(diag.clozeCount, 14, `U6未编号完形须逐题认满14，实得${diag.clozeCount}`)
  assert.equal(uout.u5.y, 307, `U6 Q5须留本空行，实得${uout.u5.y}`)
  assert.ok(uout.u5.height <= 30, `U6 Q5须单行高，实得${uout.u5.height}`)
  assert.equal(uout.u8.y, 376, `U6 Q8须留本空行，实得${uout.u8.y}`)
  // 陈混合页真实构成：完形7题长空无编号+选择8题中文题干无长空，
  // englishLike=7/15不过半（旧夹具选择题全英文使englishLike=15掩盖漏认，
  // 13:04点验Q13/Q16仍下移实锤）。逐题认语篇句后clozeCount须=7。
  const chenBands = [[261,280],[283,300],[311,321],[326,366],[371,388],[390,418],[420,492],[493,514],[525,610],[625,657],[660,680],[690,710],[720,740],[750,770],[780,800]].map(([top,bottom])=>({top,bottom}))
  const chenList = [14,15,16,17,18,19,20].map(n=>({id:'q'+n,question_number:n,content:'passage sentence ______ word word word word'}))
    .concat([21,22,23,24,25,26,27,28].map(n=>({id:'q'+n,question_number:n,content:'根据短文内容选择最恰当的答案'})))
  const chenBoxes = {q14:{y:258,height:25,left:60,right:960},q15:{y:323,height:46,left:60,right:960},q16:{y:387,height:34,left:60,right:960},q17:{y:417,height:30,left:60,right:960},q18:{y:516,height:40,left:60,right:960},q19:{y:522,height:30,left:60,right:960},q20:{y:596,height:29,left:60,right:960}}
  for (let n=21;n<=28;n++) chenBoxes['q'+n]={y:655+(n-21)*30,height:25,left:60,right:960}
  const cdiag = {}
  const cout = snapBoxesToLineBands(structuredClone(chenBoxes), chenList, chenBands, { blankShifts: {}, diag: cdiag })
  assert.equal(cdiag.englishLike, 7, `陈混合页englishLike须为7/15不过半，实得${cdiag.englishLike}`)
  assert.equal(cdiag.clozeCount, 7, `陈混合页完形须认7题，实得${cdiag.clozeCount}`)
  assert.equal(cout.q16.y, 368, `陈Q13(空16)须回371带，实得${cout.q16.y}`)
  assert.equal(cout.q19.y, 490, `陈Q16(空19)须回493带，实得${cout.q19.y}`)
})

test('冻结恢复b627：编号空页不双上移（陈Q13/Q16残留）+U6本空行+Q15不变 13:43回放', async () => {
  const { snapBoxesToLineBands } = await import('../server/services/questionBoxMeasure.js')
  const bands=[[0,56],[60,103],[105,143],[154,163],[167,191],[193,235],[240,259],[261,280],[283,300],[311,321],[326,366],[371,388],[390,418],[420,492],[493,514],[525,610],[625,657],[662,683],[685,809],[811,859],[872,910],[916,929]].map(([top,bottom])=>({top,bottom}))
  const list=[14,15,16,17,18,19,20,21,22,23,24,25,26,27,28].map((n,i)=>({id:'q'+n,question_number:n,content:i<8?`passage __${n}__ word word word word`:'passage sentence ______ word word word word'}))
  const boxes={q14:{y:258,height:25,left:60,right:960},q15:{y:323,height:46,left:60,right:960},q16:{y:387,height:34,left:60,right:960},q17:{y:417,height:30,left:60,right:960},q18:{y:516,height:40,left:60,right:960},q19:{y:522,height:30,left:60,right:960},q20:{y:596,height:29,left:60,right:960},q21:{y:659,height:27,left:60,right:960},q22:{y:682,height:30,left:60,right:960},q23:{y:682,height:30,left:60,right:960},q24:{y:682,height:30,left:60,right:960},q25:{y:808,height:34,left:60,right:960},q26:{y:808,height:34,left:60,right:960},q27:{y:869,height:44,left:60,right:960},q28:{y:869,height:44,left:60,right:960}}
  const diag={}
  const out=snapBoxesToLineBands(structuredClone(boxes),list,bands,{blankShifts:{},diag})
  assert.equal(diag.numberedBlank,8)
  // 18:59编号空部分占比触发双上移：陈Q13/Q16回本空带（旧冻结残留已修）
  assert.equal(out.q16.y,368,`陈Q13须回371带实得${out.q16.y}`)
  assert.equal(out.q19.y,490,`陈Q16须回493带实得${out.q19.y}`)
  assert.equal(out.q14.y,258)
  // 真U6 health 18:56实数：段高21..28未编号完形，numbered=0双上移不触发
  // （旧夹具447..960实为陆单选卷数据误标U6，18:59已按实数更正）
  const uBands=[[36,68],[69,128],[143,159],[167,184],[189,206],[212,229],[240,251],[259,278],[281,300],[310,325],[328,347],[349,371],[379,394],[396,418],[428,445],[657,747],[912,925],[929,949]].map(([top,bottom])=>({top,bottom}))
  const ud=[[164,187],[186,209],[256,281],[278,303],[307,328],[325,350],[346,374],[376,397],[393,421],[425,448],[780,805],[805,830],[830,855],[855,880]]
  const uList=ud.map((_,i)=>({id:'u'+(i+1),question_number:i+1,content:'passage sentence ______ word word word word'}))
  const uBoxes=Object.fromEntries(ud.map(([t,b],i)=>['u'+(i+1),{y:t,height:b-t,left:60,right:960}]))
  const udiag={}
  const uout=snapBoxesToLineBands(structuredClone(uBoxes),uList,uBands,{diag:udiag})
  assert.equal(udiag.numberedBlank,0)
  assert.equal(uout.u5.y,307); assert.equal(uout.u6.y,325); assert.equal(uout.u7.y,346); assert.equal(uout.u8.y,376)
  // 期末复习3 Q15 health实数899..930，bands含页脚938..957，吸附不得落页脚
  const qBands=[[780,863],[867,872],[874,901],[902,927],[929,936],[938,957],[996,1000]].map(([top,bottom])=>({top,bottom}))
  const qList=[13,14,15].map(n=>({id:'m'+n,question_number:n,content:'数学题干'}))
  const qBoxes={m13:{y:813,height:30,left:60,right:960},m14:{y:843,height:30,left:60,right:960},m15:{y:899,height:31,left:60,right:960}}
  const qout=snapBoxesToLineBands(structuredClone(qBoxes),qList,qBands)
  assert.ok(qout.m15.y<=874,`Q15须含874题干带实得${qout.m15.y}`)
  assert.ok(qout.m15.y+qout.m15.height<=936,`Q15下沿不得入页脚实得${qout.m15.y+qout.m15.height}`)
})

test('snapV闸：冻结清错框缓存，snapV≤2条目失效重测，新条目命中 13:43', async () => {
  const { cacheEntrySnapCurrent, BOX_SNAP_VERSION } = await import('../server/services/questionBoxMeasure.js')
  assert.equal(cacheEntrySnapCurrent({ boxes: { a: { y: 1 } } }), false, '无snapV旧条目（含78a写回错框）不得命中')
  assert.equal(cacheEntrySnapCurrent({ snapV: 1 }), false)
  assert.equal(cacheEntrySnapCurrent({ snapV: 2 }), false, '3f761fb/03507b8期snapV2错框条目须失效')
  assert.equal(cacheEntrySnapCurrent({ snapV: 3 }), false, '98b08ca期snapV3条目须失效重测')
  assert.equal(cacheEntrySnapCurrent({ snapV: 4 }), false, 'aaf9ae1期snapV4错框条目须失效')
  assert.equal(cacheEntrySnapCurrent({ snapV: BOX_SNAP_VERSION }), true)
  assert.equal(cacheEntrySnapCurrent(null), false)
})

test('多测择优：首测强证据单测早停，弱证据仍两测互证', async () => {
  let calls = 0
  const strong = await measureBestOf({ list: RESTART11, anchorBoxes: ANCH11, measureFn: async () => { calls++; return { boxes: GOOD11, stemHits: 11, stemReported: 11 } } })
  assert.equal(calls, 1, '过闸+五项满分+题干全命中应单测停')
  assert.equal(strong.error, null)
  calls = 0
  const weak = await measureBestOf({ list: RESTART11, anchorBoxes: ANCH11, measureFn: async () => { calls++; return { boxes: GOOD11, stemHits: 5, stemReported: 11 } } })
  assert.ok(calls >= 2, '题干未全命中不得单测停')
  assert.equal(weak.error, null)
})

test('逐题锚点证据：完形认锚点带/单选并集/Day03细线，整批锚点偏移不用 15:03', async () => {
  const { snapBoxesToLineBands } = await import('../server/services/questionBoxMeasure.js')
  const bands = [100,140,180,220,260,300,340,380].map(top=>({top,bottom:top+24}))
  // 完形框下移一行，锚点在本空行
  const cloze=[1,2,3].map(n=>({id:'c'+n,question_number:n,content:'passage ______ word word word word'}))
  const cboxes={c1:{y:137,height:30,left:60,right:960},c2:{y:217,height:30,left:60,right:960},c3:{y:257,height:30,left:60,right:960}}
  const cout=snapBoxesToLineBands(structuredClone(cboxes),cloze,bands,{anchorBoxes:{c1:{y:150},c2:{y:190},c3:{y:270}}})
  assert.equal(cout.c2.y,177,'锚点带180须胜中心带220')
  // 单选只题干（锚点选项行在下）/只选项（锚点题干行在上）并集完整
  const choice=[1,2,3].map(n=>({id:'s'+n,question_number:n,content:'choose ______ word'}))
  const sboxes={s1:{y:97,height:30,left:60,right:960},s2:{y:217,height:30,left:60,right:960},s3:{y:337,height:14,left:60,right:960}}
  const sout=snapBoxesToLineBands(structuredClone(sboxes),choice,bands,{anchorBoxes:{s1:{y:150},s2:{y:190},s3:{y:390}}})
  assert.ok(sout.s1.y+sout.s1.height>=164,'只题干须扩到锚点选项带')
  assert.ok(sout.s2.y<=177,'只选项须扩回锚点题干带')
  assert.ok(sout.s3.y+sout.s3.height>=404,'细线须扩到锚点答案带')
  // 整批锚点在段顶上方=系统性偏移，锚点证据整批不用
  const diag={}
  snapBoxesToLineBands(structuredClone(cboxes),cloze,bands,{anchorBoxes:{c1:{y:60},c2:{y:140},c3:{y:220}},diag})
  assert.equal(diag.anchorTrust,false)
})

test('细框无锚点下扩+无锚点强证据早停 15:20', async () => {
  const { snapBoxesToLineBands } = await import('../server/services/questionBoxMeasure.js')
  const bands=[100,140,180].map(top=>({top,bottom:top+24}))
  const list=[1,2,3].map(n=>({id:'m'+n,question_number:n,content:'数学题干'}))
  const out=snapBoxesToLineBands({m1:{y:97,height:12,left:60,right:960},m2:{y:137,height:30,left:60,right:960},m3:{y:177,height:30,left:60,right:960}},list,bands)
  assert.ok(out.m1.y+out.m1.height>=164,'细条须下扩含题干带')
  assert.equal(out.m3.height,30,'正常框不扩')
  let calls=0
  const r=await measureBestOf({list:RESTART11,anchorBoxes:null,measureFn:async()=>{calls++;return{boxes:GOOD11,stemHits:11,stemReported:11}}})
  assert.equal(calls,1,'无锚点强证据应单测停治U6>120秒')
  assert.equal(r.error,null)
})

test('U6二次打开子集配题无解+首开慢 15:35：精确印刷降门槛/两测早停/子集单测停', async () => {
  const { validateSubsetMeasureSegments, measureBestOf } = await import('../server/services/questionBoxMeasure.js')
  // 印刷1-8精确对清单，stem_head语篇行仅2段命中题干（旧门槛3无解）
  const list=[1,2,3,4,5,6,7,8].map(n=>({id:'u'+n,question_number:n,content:`unique${n} passage sentence blank ______ here`}))
  const segs=list.map((q,i)=>({no:i+1,printed_no:i+1,y_top:100+i*40,y_bottom:130+i*40,stem_head:i<2?q.content:'other passage line without match'}))
  const gate=validateSubsetMeasureSegments(segs,list)
  assert.equal(gate.ok,true,`精确印刷+命中2/8须配题成功：${gate.error}`)
  // 子集两测同类失败早停，不测满4轮
  let calls=0
  const fail=await measureBestOf({list,subsetMode:true,measureFn:async()=>{calls++;return{boxes:{},error:`子集段配题无解：段号 ${calls}`}}})
  assert.equal(calls,2,`子集两测失败须早停，实测${calls}`)
  assert.ok(fail.error)
  // 子集首测合格强命中单测停
  calls=0
  const boxes=Object.fromEntries(list.map((q,i)=>[q.id,{x:60,y:100+i*60,width:900,height:30,left:60,right:960}]))
  const ok=await measureBestOf({list,subsetMode:true,measureFn:async()=>{calls++;return{boxes:structuredClone(boxes),stemHits:6,stemReported:8}}})
  assert.equal(calls,1,`子集强命中须单测停，实测${calls}`)
  assert.equal(ok.error,null)
})

test('残留窄修 15:43：完形锚点不下移/单选并集扩幅/细框并两带/snapV8', async () => {
  const { snapBoxesToLineBands, BOX_SNAP_VERSION } = await import('../server/services/questionBoxMeasure.js')
  assert.equal(BOX_SNAP_VERSION,16)
  const bands=[100,140,180,220,260,300].map(top=>({top,bottom:top+24}))
  const cloze=[1,2,3].map(n=>({id:'c'+n,question_number:n,content:'passage sentence with blank ______ and more english words here'}))
  const cout=snapBoxesToLineBands({c1:{y:100,height:24,left:60,right:960},c2:{y:140,height:24,left:60,right:960},c3:{y:180,height:24,left:60,right:960}},cloze,bands,{anchorBoxes:{c1:{y:150},c2:{y:190},c3:{y:230}}})
  assert.ok(cout.c1.y>=97,'回滚后锚点相邻带口径恢复b0202')
  const list=[1,2,3].map(n=>({id:'m'+n,question_number:n,content:'数学题干'}))
  const out=snapBoxesToLineBands({m1:{y:97,height:10,left:60,right:960},m2:{y:220,height:30,left:60,right:960},m3:{y:260,height:30,left:60,right:960}},list,bands)
  assert.ok(out.m1.y+out.m1.height>=144,'细框下扩一带恢复b0202口径')
})

test('平铺幂等：多次平铺分界不棘轮下移（2026-12-27 18:18期末复习3 Q15页脚/周末卷16回退）', async () => {
  const { tileSequentialBoxes, snapBoxesToLineBands, scoreMeasureBoxes } = await import('../server/services/questionBoxMeasure.js')
  const segs = [[168,225],[225,300],[300,357],[357,418],[418,525],[525,635],[662,692],[662,692],[692,720],[692,720],[720,775],[775,805],[805,835],[835,868],[868,905]]
  const ay = [185,272,372,451,526,626,747,747,792,792,835,883,920,956,993]
  const list = segs.map((_, i) => ({ id: 'q' + (i + 1), question_number: i + 1, content: '数学填空 ______' }))
  let boxes = Object.fromEntries(segs.map(([t, b], i) => ['q' + (i + 1), { x: 60, y: t, width: 900, height: b - t, left: 60, right: 960 }]))
  const anchors = {}
  ay.forEach((y, i) => { const side = i === 6 || i === 8 ? [194, 574] : i === 7 || i === 9 ? [574, 974] : [194, 970]; anchors['q' + (i + 1)] = { y, left: side[0], right: side[1], center: (side[0] + side[1]) / 2, height: 35 } })
  const bands = [[640,719],[724,777],[780,863],[867,872],[874,901],[902,927],[929,936],[938,957],[996,1000]].map(([top, bottom]) => ({ top, bottom }))
  let prevTop = null
  for (let pass = 1; pass <= 6; pass++) {
    boxes = tileSequentialBoxes(boxes, list, anchors, bands)
    boxes = snapBoxesToLineBands(boxes, list, bands, { anchorBoxes: anchors })
    boxes = scoreMeasureBoxes(boxes, list, anchors, bands, {}).boxes
    assert.ok(boxes.q15.y <= 874, `第${pass}轮q15上沿${boxes.q15.y}须在题干带874上方，不逐轮下移`)
    assert.ok(boxes.q15.y + boxes.q15.height >= 957, `第${pass}轮q15下沿须罩草图957`)
    if (prevTop != null) assert.equal(boxes.q15.y, prevTop, `第${pass}轮q15上沿须与上轮一致（幂等）`)
    prevTop = boxes.q15.y
  }
})

test('残留窄修 18:45：Q15页脚上扩/Day03细线下扩/陈合并带同框后空下移', async () => {
  const { snapBoxesToLineBands } = await import('../server/services/questionBoxMeasure.js')
  // Q15页脚细条920..950，题干带874..901在上方，上扩含题干；正确框868不触发
  const maths=[13,14,15].map(n=>({id:'m'+n,question_number:n,content:'数学填空'}))
  const mbands=[[780,863],[874,901],[902,927],[938,957]].map(([top,bottom])=>({top,bottom}))
  const mout=snapBoxesToLineBands({m13:{y:780,height:60,left:60,right:960},m14:{y:843,height:25,left:60,right:960},m15:{y:920,height:30,left:60,right:960}},maths,mbands)
  assert.ok(mout.m15.y<=874,`Q15须上扩含题干带874，实得${mout.m15.y}`)
  // Day03细线高20（旧阈值16漏触发）下扩含题干带，不越下一题顶
  const dbands=[100,140,180,220].map(top=>({top,bottom:top+24}))
  const dout=snapBoxesToLineBands({m13:{y:97,height:20,left:60,right:960},m14:{y:220,height:30,left:60,right:960},m15:{y:260,height:30,left:60,right:960}},maths,dbands)
  assert.ok(dout.m13.y+dout.m13.height>=144,'Day03细线须下扩含题干带')
  assert.ok(dout.m13.y+dout.m13.height<=224,'下扩不得罩下一题')
  // 陈空18/19同落合并带420..492，后空下移493带；U6型整页完形不误伤由既有回放锁
  const cloze=[18,19,20].map(n=>({id:'c'+n,question_number:n,content:`passage __${n}__ word word word word`}))
  const cbands=[[371,388],[390,418],[420,492],[493,514],[525,610]].map(([top,bottom])=>({top,bottom}))
  const cout=snapBoxesToLineBands({c18:{y:417,height:30,left:60,right:960},c19:{y:417,height:30,left:60,right:960},c20:{y:522,height:30,left:60,right:960}},cloze,cbands)
  assert.equal(cout.c19.y,490,`空19须下移493带，实得${cout.c19.y}`)
})

test('残留窄修 18:59：单选段高认选择不塌单行/U6完形不变/陈双上移/Q15/Day03', async () => {
  const { snapBoxesToLineBands } = await import('../server/services/questionBoxMeasure.js')
  // 陆单选 health 18:58 实数：8题长空+英文、原始段完整题干+选项段高56..103，
  // 旧版整页认完形塌单行（Q5只题干678..705、Q7只选项832..862）
  const bands=[[11,45],[53,71],[75,98],[99,124],[128,152],[156,178],[182,206],[210,235],[240,263],[268,291],[296,319],[325,349],[353,405],[422,437],[450,471],[480,495],[507,525],[537,552],[567,582],[595,614],[625,640],[655,679],[681,702],[715,735],[739,762],[777,797],[799,826],[835,859],[867,923],[931,959]].map(([top,bottom])=>({top,bottom}))
  const segs=[[445,502],[502,558],[558,615],[615,672],[672,728],[728,785],[785,888],[888,965]]
  const list=segs.map((_,i)=>({id:'s'+(i+1),question_number:i+1,content:'passage sentence ______ word word word word'}))
  const boxes=Object.fromEntries(segs.map(([t,b],i)=>['s'+(i+1),{x:60,y:t,width:900,height:b-t,left:60,right:960}]))
  const diag={}
  const out=snapBoxesToLineBands(structuredClone(boxes),list,bands,{diag})
  assert.equal(diag.isChoice,true,'段高≥45多数未编号长空须认单选')
  assert.equal(diag.clozeCount,0,'单选不得认完形')
  assert.ok(out.s5.y<=682&&out.s5.y+out.s5.height>=735,`Q5须含题干681+选项735，实得${out.s5.y}..${out.s5.y+out.s5.height}`)
  assert.ok(out.s7.y<=800&&out.s7.y+out.s7.height>=859,`Q7须含题干799+选项859，实得${out.s7.y}..${out.s7.y+out.s7.height}`)
  assert.ok(out.s8.y<=888&&out.s8.y+out.s8.height>=959,`Q8须含题干+选项959，实得${out.s8.y}..${out.s8.y+out.s8.height}`)
  const out2=snapBoxesToLineBands(structuredClone(out),list,bands)
  assert.ok(out2.s5.y+out2.s5.height>=735&&out2.s7.y+out2.s7.height>=859,'二次吸附不得塌回单行')
  // 真U6 health 18:56 实数：段高21..28完形单行不变
  const ub=[[36,68],[69,128],[143,159],[167,184],[189,206],[212,229],[240,251],[259,278],[281,300],[310,325],[328,347],[349,371],[379,394],[396,418],[428,445],[657,747],[912,925],[929,949]].map(([top,bottom])=>({top,bottom}))
  const ud=[[164,187],[186,209],[256,281],[278,303],[307,328],[325,350],[346,374],[376,397],[393,421],[425,448],[780,805],[805,830],[830,855],[855,880]]
  const ulist=ud.map((_,i)=>({id:'u'+(i+1),question_number:i+1,content:'passage sentence ______ word word word word'}))
  const uboxes=Object.fromEntries(ud.map(([t,b],i)=>['u'+(i+1),{x:60,y:t,width:900,height:b-t,left:60,right:960}]))
  const udiag={}
  const uout=snapBoxesToLineBands(structuredClone(uboxes),ulist,ub,{diag:udiag})
  assert.equal(udiag.isChoice,false,'U6段高<45不得认单选')
  assert.equal(uout.u5.y,307); assert.equal(uout.u8.y,376)
  // U6 19:10 health同顶重复框实数：Q3/Q4同278、Q6/Q7同376，前框上移一带
  const dup=[[164,187],[209,232],[278,303],[278,303],[307,328],[376,397],[376,397],[393,421],[468,498],[498,524],[798,826],[826,856],[856,886],[886,912]]
  const dupBoxes=Object.fromEntries(dup.map(([t,b],i)=>['u'+(i+1),{x:60,y:t,width:900,height:b-t,left:60,right:960}]))
  const dupOut=snapBoxesToLineBands(structuredClone(dupBoxes),ulist,ub)
  assert.ok(dupOut.u3.y<dupOut.u4.y,`U6 Q3/Q4不得同框，实得${dupOut.u3.y}/${dupOut.u4.y}`)
  assert.ok(dupOut.u6.y<dupOut.u7.y,`U6 Q6/Q7不得同框，实得${dupOut.u6.y}/${dupOut.u7.y}`)
  assert.equal(dupOut.u5.y,307,'U6 Q5本空行不许带偏')
  // 陈混合页：选择题亦长空误认完形时，编号空部分占比触发双上移
  const chenBands=[[261,280],[283,300],[311,321],[326,366],[371,388],[390,418],[420,492],[493,514],[525,610],[625,657],[660,680],[690,710],[720,740],[750,770],[780,800]].map(([top,bottom])=>({top,bottom}))
  const chenList=[14,15,16,17,18,19,20].map(n=>({id:'q'+n,question_number:n,content:`passage __${n}__ word word word word`}))
    .concat([21,22,23,24,25,26,27,28].map(n=>({id:'q'+n,question_number:n,content:'passage sentence ______ word word word word'})))
  const chenBoxes={q14:{y:258,height:25,left:60,right:960},q15:{y:323,height:46,left:60,right:960},q16:{y:387,height:34,left:60,right:960},q17:{y:417,height:30,left:60,right:960},q18:{y:516,height:40,left:60,right:960},q19:{y:522,height:30,left:60,right:960},q20:{y:596,height:29,left:60,right:960}}
  for(let n=21;n<=28;n++)chenBoxes['q'+n]={y:655+(n-21)*30,height:25,left:60,right:960}
  const cout=snapBoxesToLineBands(structuredClone(chenBoxes),chenList,chenBands,{blankShifts:{}})
  assert.equal(cout.q16.y,368,`陈Q13须回371带，实得${cout.q16.y}`)
  assert.equal(cout.q19.y,490,`陈Q16须回493带，实得${cout.q19.y}`)
  assert.equal(cout.q14.y,258,'陈Q11本空行不许带偏')
  // Q15框落902题干下带/920页脚条上扩含874题干带；正确框868不触发
  const maths=[13,14,15].map(n=>({id:'m'+n,question_number:n,content:'数学填空'}))
  const mbands=[[780,863],[874,901],[902,927],[938,957]].map(([top,bottom])=>({top,bottom}))
  for(const [y,h] of [[902,25],[920,45]]){
    const mout=snapBoxesToLineBands({m13:{y:780,height:60,left:60,right:960},m14:{y:843,height:25,left:60,right:960},m15:{y,height:h,left:60,right:960}},maths,mbands)
    assert.ok(mout.m15.y<=874,`Q15 y=${y}须上扩含题干带，实得${mout.m15.y}`)
  }
  const okOut=snapBoxesToLineBands({m13:{y:780,height:60,left:60,right:960},m14:{y:843,height:25,left:60,right:960},m15:{y:868,height:37,left:60,right:960}},maths,mbands)
  assert.equal(okOut.m15.y,868,'Q15正确框不许上扩')
  // Day03细线下扩认合并大带（题干+手写140..220），不越下一题顶240
  const dbands=[[100,124],[140,220],[240,264]].map(([top,bottom])=>({top,bottom}))
  const dout=snapBoxesToLineBands({m13:{y:97,height:20,left:60,right:960},m14:{y:240,height:30,left:60,right:960},m15:{y:280,height:30,left:60,right:960}},maths,dbands)
  assert.ok(dout.m13.y+dout.m13.height>=220,`Day03细线须下扩含合并题干带，实得下沿${dout.m13.y+dout.m13.height}`)
  assert.ok(dout.m13.y+dout.m13.height<=244,'下扩不得罩下一题')
})

test('语篇口径2026-12-27：完形展示整段语篇，单选/数学精确框不动', async () => {
  const { applyPassageBoxPolicy } = await import('../server/services/questionBoxMeasure.js')
  // U6未编号完形8空：偏一行也并整段，点任一空同框罩语篇
  const uList = Array.from({length:8},(_,i)=>({id:'u'+(i+1),question_number:i+1,content:'passage sentence ______ word word word word'}))
  const uBoxes = Object.fromEntries(uList.map((q,i)=>[q.id,{x:60,y:164+i*25,width:900,height:23,left:60,right:960}]))
  const uOut = applyPassageBoxPolicy(structuredClone(uBoxes), uList)
  for (const q of uList) { assert.ok(uOut[q.id].y<164&&uOut[q.id].y>=120,'整段上沿须上扩含篇首'); assert.ok(uOut[q.id].y+uOut[q.id].height>=164+7*25+23&&uOut[q.id].y+uOut[q.id].height<=164+7*25+34,'下沿只末空行+小空隙'); assert.equal(uOut[q.id].passageBox,true) }
  // 陈混合页：编号完形7空并整段，后面选择8题精确框不动
  const chenList = [14,15,16,17,18,19,20].map(n=>({id:'q'+n,question_number:n,content:`passage __${n}__ word word word word`}))
    .concat([21,22,23,24].map(n=>({id:'q'+n,question_number:n,content:'choose ______ word word'})))
  const chenBoxes = {}
  chenList.forEach((q,i)=>{ chenBoxes[q.id]={x:60,y:258+i*30,width:900,height:i<7?25:56,left:60,right:960} })
  const cOut = applyPassageBoxPolicy(structuredClone(chenBoxes), chenList)
  assert.ok(cOut.q14.y<258&&cOut.q14.y>=258-135,'陈整段上沿须含篇首'); assert.equal(cOut.q20.y,cOut.q14.y); assert.ok(cOut.q20.y+cOut.q20.height>=258+6*30+25&&cOut.q20.y+cOut.q20.height<=258+6*30+38,'下沿不罩下一大题')
  assert.equal(cOut.q21.y,258+7*30,'混合页选择题精确框不许并入语篇'); assert.equal(cOut.q21.passageBox,undefined)
  // 陆单选段高≥45两带型：整页不认完形，精确框不动
  const sList = Array.from({length:8},(_,i)=>({id:'s'+(i+1),question_number:i+1,content:'choose ______ word word word word'}))
  const sBoxes = Object.fromEntries(sList.map((q,i)=>[q.id,{x:60,y:100+i*70,width:900,height:60,left:60,right:960}]))
  const sOut = applyPassageBoxPolicy(structuredClone(sBoxes), sList)
  sList.forEach((q,i)=>assert.equal(sOut[q.id].y,100+i*70,'单选精确框不许并整段'))
  // 数学/词转句转（无语篇空）不动；完形组<3不并
  const mList = [1,2,3].map(n=>({id:'m'+n,question_number:n,content:'数学填空 ______'}))
  const mBoxes = Object.fromEntries(mList.map((q,i)=>[q.id,{x:60,y:100+i*40,width:900,height:30,left:60,right:960}]))
  const mOut = applyPassageBoxPolicy(structuredClone(mBoxes), mList)
  mList.forEach((q,i)=>assert.equal(mOut[q.id].y,100+i*40))
  const twoList = uList.slice(0,2).concat(mList)
  const twoBoxes = {u1:{y:100,height:23,left:60,right:960},u2:{y:125,height:23,left:60,right:960},...structuredClone(mBoxes)}
  const twoOut = applyPassageBoxPolicy(structuredClone(twoBoxes), twoList)
  assert.equal(twoOut.u1.y,100); assert.equal(twoOut.u2.y,125,'完形组<3不并整段')
  // 幂等：整段框再过口径不变（缓存读时/二次打开）
  const again = applyPassageBoxPolicy(structuredClone(uOut), uList)
  assert.deepEqual(again.u5, uOut.u5)
})

test('语篇口径闸门2026-12-27：陈第2页完形逆序/细行不整页无框，数学逆序仍拦', async () => {
  const { validateBoxOrder, validateFinalBoxes } = await import('../server/services/questionBoxMeasure.js')
  const list = [14,15,16,17,18,19].map(n=>({id:'q'+n,question_number:n,content:`passage __${n}__ word word word`}))
    .concat([{id:'q20',question_number:20,content:'choose word word'}])
  const boxes = {q14:{y:258,height:25},q15:{y:308,height:16},q16:{y:340,height:25},q17:{y:387,height:25},q18:{y:450,height:25},q19:{y:490,height:25},q20:{y:387,height:56}}
  assert.equal(validateBoxOrder(boxes,list).ok,true,'完形下移490后选择387不许整批逆序拒绝')
  assert.equal(validateFinalBoxes(boxes,list).ok,true,'完形细行h16不许整批塌缩拒绝')
  const mList=[1,2].map(n=>({id:'m'+n,question_number:n,content:'数学题'}))
  assert.equal(validateBoxOrder({m1:{y:490,height:30},m2:{y:387,height:30}},mList).ok,false,'数学逆序仍拦')
  assert.equal(validateFinalBoxes({m1:{y:308,height:16}},mList).ok,false,'数学细框仍拦')
})

test('语篇整段边界收窄2026-12-27：不罩下一大题/选择不并入/含篇首', async () => {
  const { applyPassageBoxPolicy } = await import('../server/services/questionBoxMeasure.js')
  // 陈型：完形7空末空框下探到700、其后选择题带A/B选项在500、组前题下沿180
  const list=[{id:'p0',question_number:13,content:'上一大题'}]
    .concat([14,15,16,17,18,19,20].map(n=>({id:'q'+n,question_number:n,content:`passage __${n}__ word word word word`})))
    .concat([{id:'q21',question_number:21,content:'choose ______ word word A. one B. two C. three D. four'}])
  const boxes={p0:{y:120,height:60,left:60,right:960},q21:{y:500,height:56,left:60,right:960}}
  list.slice(1,8).forEach((q,i)=>{boxes[q.id]={y:258+i*30,height:i===6?262:25,left:60,right:960}})
  const out=applyPassageBoxPolicy(structuredClone(boxes),list)
  assert.ok(out.q14.y<258&&out.q14.y>=213,'上沿含篇首不截断')
  assert.ok(out.q14.y+out.q14.height<=498,`下沿不得罩下一大题选择题，实得${out.q14.y+out.q14.height}`)
  assert.equal(out.q21.y,500,'选择题精确框不并入'); assert.equal(out.q21.passageBox,undefined)
  // U6型：末空框下探、下一大题不在清单，行距估界兜底不罩太远
  const uList=Array.from({length:8},(_,i)=>({id:'u'+(i+1),question_number:i+1,content:'passage sentence ______ word word word word'}))
  const uBoxes=Object.fromEntries(uList.map((q,i)=>[q.id,{y:164+i*25,height:i===7?300:23,left:60,right:960}]))
  const uOut=applyPassageBoxPolicy(structuredClone(uBoxes),uList)
  assert.ok(uOut.u1.y+uOut.u1.height<=164+7*25+34,'无邻题时下沿只末空行+小空隙不罩下一大题')
})

test('展示顺序守卫2026-12-27：单选Q8不上扩/Day03细框扩到下一题前/并排不误钳', async () => {
  const { applyPassageBoxPolicy } = await import('../server/services/questionBoxMeasure.js')
  const sList = Array.from({length:8},(_,i)=>({id:'s'+(i+1),question_number:i+1,content:'choose ______ word word word word'}))
  const sBoxes = Object.fromEntries(sList.map((q,i)=>[q.id,{x:60,y:100+i*70,width:900,height:60,left:60,right:960}]))
  sBoxes.s8.y = sBoxes.s7.y + 45 // Q8上扩含Q7 C/D行
  const sOut = applyPassageBoxPolicy(structuredClone(sBoxes), sList)
  assert.ok(sOut.s8.y >= sBoxes.s7.y + 60, 'Q8上沿钳到Q7下沿')
  assert.equal(sOut.s8.y + sOut.s8.height, sBoxes.s8.y + 60, 'Q8下沿不动')
  const mList=[1,2,3,4].map(n=>({id:'m'+n,question_number:n,content:'数学题'+n}))
  const mBoxes={m1:{y:100,height:60,left:60,right:960},m2:{y:170,height:14,left:60,right:960},m3:{y:260,height:60,left:60,right:960},m4:{y:260,height:60,left:500,right:960}}
  mBoxes.m3.right=500
  const mOut=applyPassageBoxPolicy(structuredClone(mBoxes),mList)
  assert.equal(mOut.m2.y+mOut.m2.height,254,'Day03细框下沿扩到下一题前含题干')
  assert.equal(mOut.m4.y,260,'并排题不误钳')
})

test('语篇跨大题切段+单选守卫无门2026-12-27：I/II不并组、Q8题干无空选项也钳', async () => {
  const { applyPassageBoxPolicy } = await import('../server/services/questionBoxMeasure.js')
  // U6型：I篇8空(164起行距25)后隔选项区，II篇8空(520起)连续清单
  const list = Array.from({length:16},(_,i)=>({id:'u'+(i+1),question_number:i+1,content:'passage sentence ______ word word word word'}))
  const boxes = {}
  list.forEach((q,i)=>{ boxes[q.id]={y:i<8?164+i*25:520+(i-8)*25,height:23,left:60,right:960} })
  const out = applyPassageBoxPolicy(structuredClone(boxes), list)
  assert.ok(out.u5.y+out.u5.height < 520, `I篇整段不得罩II篇，实得下沿${out.u5.y+out.u5.height}`)
  assert.ok(out.u13.y >= 520-45 && out.u13.y < 520, 'II篇整段含篇首')
  assert.notEqual(out.u5.y, out.u13.y, '两大题不得同框')
  // 单选型：题干无空无A/B字样（isChoicePage为假），Q8上扩仍钳
  const sList = Array.from({length:8},(_,i)=>({id:'s'+(i+1),question_number:i+1,content:'choose the best answer word word'}))
  const sBoxes = Object.fromEntries(sList.map((q,i)=>[q.id,{y:100+i*70,height:60,left:60,right:960}]))
  sBoxes.s8.y = sBoxes.s7.y + 45
  const sOut = applyPassageBoxPolicy(structuredClone(sBoxes), sList)
  assert.ok(sOut.s8.y >= sBoxes.s7.y + 60, 'Q8上沿钳到Q7下沿（无选择页门）')
})

test('U6篇内大空距不切段+单选Q8小重叠钳制2026-12-27', async () => {
  const { applyPassageBoxPolicy } = await import('../server/services/questionBoxMeasure.js')
  // health实数U6顶：空8=376→空9=468空距92(篇内)，空10=498→II空11=798空距300(跨大题)
  const tops=[164,209,237,256,278,307,346,376,468,498,798,826,856,886]
  const list=tops.map((_,i)=>({id:'u'+(i+1),question_number:i+1,content:'passage sentence ______ word word word word'}))
  const boxes=Object.fromEntries(list.map((q,i)=>[q.id,{y:tops[i],height:25,left:60,right:960}]))
  const out=applyPassageBoxPolicy(structuredClone(boxes),list)
  assert.equal(out.u9.y,out.u5.y,'空9须与I篇同整段框不截断')
  assert.ok(out.u5.y+out.u5.height>=498,'整段下沿须含空9-10末段')
  assert.ok(out.u5.y+out.u5.height<798,'整段不得罩II篇')
  assert.notEqual(out.u11.y,out.u5.y,'II篇独立整段框')
  // 单选Q8：框高小、与Q7重叠一行，下沿只越Q7底边15（旧+20门槛漏钳）
  const sList=Array.from({length:8},(_,i)=>({id:'s'+(i+1),question_number:i+1,content:'choose the best answer word word'}))
  const sBoxes=Object.fromEntries(sList.map((q,i)=>[q.id,{y:100+i*70,height:60,left:60,right:960}]))
  sBoxes.s8={y:sBoxes.s7.y+35,height:40,left:60,right:960}
  const sOut=applyPassageBoxPolicy(structuredClone(sBoxes),sList)
  assert.ok(sOut.s8.y>=sBoxes.s7.y+60,'Q8上沿钳到Q7下沿排除C/D行')
  assert.equal(sOut.s7.y,sBoxes.s7.y,'Q7不动')
})

test('陈形态切段+U6漏认回填+单选Q8间隙18丢CD带2026-12-27', async () => {
  const { applyPassageBoxPolicy, snapBoxesToLineBands } = await import('../server/services/questionBoxMeasure.js')
  // 陈型：IV编号空14-21(顶258起行距30)隔90到V未编号长空22-28，空距<120
  // 旧阈值不切整段罩V；形态变化+空距>60切段。段后选择题精确框不并入。
  const chenList=[14,15,16,17,18,19,20,21].map(n=>({id:'q'+n,question_number:n,content:`passage __${n}__ word word word word`}))
    .concat([22,23,24,25,26,27,28].map(n=>({id:'q'+n,question_number:n,content:'complete sentence ______ word word word word'})))
    .concat([{id:'q29',question_number:29,content:'choose ______ word word A. one B. two'}])
  const chenBoxes={}
  chenList.forEach((q,i)=>{ chenBoxes[q.id]={y:i<8?258+i*30:558+(i-8)*30,height:i===15?56:25,left:60,right:960} })
  const cOut=applyPassageBoxPolicy(structuredClone(chenBoxes),chenList)
  assert.ok(cOut.q14.y+cOut.q14.height<558,`IV整段不得罩V，实得下沿${cOut.q14.y+cOut.q14.height}`)
  assert.notEqual(cOut.q22.y,cOut.q14.y,'V独立整段框')
  assert.equal(cOut.q29.y,558+7*30,'段后选择题精确框不并入')
  // U6型：Q6题干带A/B选项被漏认、内部框截断，框顶在段核心跨度内回填整段
  const tops=[164,209,237,256,278,307,346,376,468,498]
  const uList=tops.map((_,i)=>({id:'u'+(i+1),question_number:i+1,content:i===5?'passage ______ word word A. one B. two':'passage sentence ______ word word word word'}))
  const uBoxes=Object.fromEntries(uList.map((q,i)=>[q.id,{y:tops[i],height:i===5?180:25,left:60,right:960}]))
  const uOut=applyPassageBoxPolicy(structuredClone(uBoxes),uList)
  assert.equal(uOut.u6.y,uOut.u5.y,'漏认空Q6须回填同段整段框不截断')
  assert.equal(uOut.u6.height,uOut.u5.height)
  assert.ok(uOut.u5.y+uOut.u5.height>=498,'整段含末段')
  // 单选真实行带/框(health实数)：Q7框560..808高离群，CD带826..842间隙18，
  // Q8框823..889。丢CD带后Q8上沿落自身题干带857前。
  const sList=Array.from({length:9},(_,i)=>({id:'s'+(i+1),question_number:i+1,content:'choose ______ word word'}))
  const sTops=[[35,130],[165,80],[245,158],[425,53],[478,47],[525,35],[560,248],[823,66],[889,54]]
  const sBoxes=Object.fromEntries(sList.map((q,i)=>[q.id,{y:sTops[i][0],height:sTops[i][1],left:60,right:960}]))
  const sBands=[[428,450],[454,475],[644,672],[675,812],[826,842],[857,886],[891,917],[927,940]].map(([top,bottom])=>({top,bottom}))
  const sOut=snapBoxesToLineBands(structuredClone(sBoxes),sList,sBands)
  assert.ok(sOut.s8.y>842,`Q8上沿须排除Q7 C/D带826..842，实得${sOut.s8.y}`)
  assert.ok(sOut.s8.y<=857,'Q8须含自身题干带857')
})

test('U6集中选项尾纳入整段+单选CD带回填Q7锚点不拉回Q8 2026-12-27', async () => {
  const { applyPassageBoxPolicy, snapBoxesToLineBands } = await import('../server/services/questionBoxMeasure.js')
  // U6实数顶：I空1-10末空498，II首空798空距300=集中选项区，下界须含
  // (7)-(10)选项尾且停在II上方；陈型空距117不扩（见上一测试整段<558）。
  const tops=[164,209,237,256,278,307,346,376,468,498,798,826,856,886]
  const list=tops.map((_,i)=>({id:'u'+(i+1),question_number:i+1,content:'passage sentence ______ word word word word'}))
  const boxes=Object.fromEntries(list.map((q,i)=>[q.id,{y:tops[i],height:25,left:60,right:960}]))
  const out=applyPassageBoxPolicy(structuredClone(boxes),list)
  assert.ok(out.u5.y+out.u5.height>=650,`整段须含集中选项尾，实得下沿${out.u5.y+out.u5.height}`)
  assert.ok(out.u5.y+out.u5.height<=660,'整段不得含II标题行（20:43点验678仍含标题，下沿封顶658）')
  assert.equal(out.u6.y,out.u5.y); assert.equal(out.u6.height,out.u5.height)
  // 单选health实数+锚点：Q7框560..808、CD带826..842、Q8框823..920，
  // Q8锚点落CD带。丢带回填Q7下沿845，锚点并集拉回后顺序钳制收口。
  const sList=Array.from({length:9},(_,i)=>({id:'s'+(i+1),question_number:i+1,content:'choose ______ word word'}))
  const sTops=[[35,130],[165,80],[245,158],[425,53],[478,47],[525,35],[560,248],[823,97],[920,23]]
  const sBoxes=Object.fromEntries(sList.map((q,i)=>[q.id,{y:sTops[i][0],height:sTops[i][1],left:60,right:960}]))
  const sBands=[[428,450],[454,475],[644,672],[675,812],[826,842],[857,886],[891,917],[927,940]].map(([top,bottom])=>({top,bottom}))
  const anchors=Object.fromEntries(sList.map((q,i)=>[q.id,{y:sTops[i][0]+10}]))
  anchors.s7={y:700}; anchors.s8={y:834}
  const sOut=snapBoxesToLineBands(structuredClone(sBoxes),sList,sBands,{anchorBoxes:anchors})
  assert.ok(sOut.s7.y+sOut.s7.height>=845,`Q7须含C/D带，实得下沿${sOut.s7.y+sOut.s7.height}`)
  assert.ok(sOut.s8.y>=845,`Q8须排除C/D带，实得上沿${sOut.s8.y}`)
  assert.ok(sOut.s8.y<=857,'Q8须含自身题干带857')
})

test('U6整段不含II标题+单选缓存路径Q8排除CD 2026-12-27', async () => {
  const { applyPassageBoxPolicy } = await import('../server/services/questionBoxMeasure.js')
  // 缓存框（无行带吸附）：Q7框560..808、Q8框823..889，CD带826..842在Q8框顶
  const sList=Array.from({length:9},(_,i)=>({id:'s'+(i+1),question_number:i+1,content:'choose ______ word word'}))
  const sTops=[[35,130],[165,80],[245,158],[425,53],[478,47],[525,35],[560,248],[823,66],[889,54]]
  const sBoxes=Object.fromEntries(sList.map((q,i)=>[q.id,{y:sTops[i][0],height:sTops[i][1],left:60,right:960}]))
  const sOut=applyPassageBoxPolicy(structuredClone(sBoxes),sList)
  assert.ok(sOut.s7.y+sOut.s7.height>=845,`Q7须回填含C/D带，实得下沿${sOut.s7.y+sOut.s7.height}`)
  assert.ok(sOut.s8.y>=845&&sOut.s8.y<=885,`Q8须排除C/D且含自身题干，实得上沿${sOut.s8.y}`)
  const again=applyPassageBoxPolicy(structuredClone(sOut),sList)
  assert.equal(again.s8.y,sOut.s8.y,'二次打开幂等不漂移')
})
test('U6下沿封顶+Q8子集守卫+Q15页脚封顶 2026-12-27', async () => {
  const { applyPassageBoxPolicy } = await import('../server/services/questionBoxMeasure.js')
  const tops=[164,209,237,256,278,307,346,376,468,498,828,856,886,912]
  const list=tops.map((_,i)=>({id:'u'+i,content:'the __'+(i+1)+'__ word ____ english text here'}))
  const boxes={}; tops.forEach((y,i)=>boxes['u'+i]={y,height:26,left:60,right:960})
  const out=applyPassageBoxPolicy(structuredClone(boxes),list)
  assert.ok(out.u5.y+out.u5.height<=658,`整段下沿封顶658实得${out.u5.y+out.u5.height}`)
  const sList=[5,6,7,8].map(n=>({id:'s'+n,content:'choose the best answer ____ english stem '+n}))
  const sBoxes={s5:{y:300,height:150,left:60,right:960},s6:{y:460,height:150,left:60,right:960},s7:{y:560,height:248,left:60,right:960},s8:{y:823,height:97,left:60,right:960}}
  const sOut=applyPassageBoxPolicy(structuredClone(sBoxes),sList)
  assert.ok(sOut.s8.y>=845&&sOut.s8.y<=885,`Q8排除CD实得${sOut.s8.y}`)
  const mList=[{id:'m15',content:'math'},{id:'m1',content:'a'},{id:'m2',content:'b'}]
  const mBoxes={m15:{y:872,height:88,left:60,right:960},m1:{y:100,height:30,left:60,right:960},m2:{y:200,height:30,left:60,right:960}}
  const mOut=applyPassageBoxPolicy(structuredClone(mBoxes),mList)
  assert.ok(mOut.m15.y+mOut.m15.height<=912,'Q15不含页脚')
})

test('数学框不被英语守卫钳成细条 2026-12-27', async () => {
  const { applyPassageBoxPolicy } = await import('../server/services/questionBoxMeasure.js')
  const list=[{id:'a',content:'计算下列各式的值'},{id:'b',content:'化简求值并写出过程'},{id:'c',content:'解方程组'}]
  const boxes={a:{y:100,height:80,left:60,right:500},b:{y:150,height:60,left:60,right:500},c:{y:300,height:40,left:60,right:500}}
  const out=applyPassageBoxPolicy(structuredClone(boxes),list)
  assert.equal(out.b.y,150,'数学框上沿不得被钳'); assert.equal(out.b.height,60)
})

test('单选Q8钳上沿后下沿补齐自身选项 2026-12-27', async () => {
  const { applyPassageBoxPolicy } = await import('../server/services/questionBoxMeasure.js')
  const sList=Array.from({length:9},(_,i)=>({id:'s'+(i+1),question_number:i+1,content:'choose ______ word word'}))
  const sTops=[[35,130],[165,80],[245,158],[425,53],[478,47],[525,35],[560,248],[823,66],[920,23]]
  const sBoxes=Object.fromEntries(sList.map((q,i)=>[q.id,{y:sTops[i][0],height:sTops[i][1],left:60,right:960}]))
  const sOut=applyPassageBoxPolicy(structuredClone(sBoxes),sList)
  assert.ok(sOut.s8.y>=845&&sOut.s8.y<=885,`Q8排除CD实得上沿${sOut.s8.y}`)
  assert.ok(sOut.s8.y+sOut.s8.height>=917,`Q8须含自身选项带891..917，实得下沿${sOut.s8.y+sOut.s8.height}`)
  assert.ok(sOut.s8.y+sOut.s8.height<=920,'Q8不罩下一题')
  const again=applyPassageBoxPolicy(structuredClone(sOut),sList)
  assert.equal(again.s8.y,sOut.s8.y,'二次打开上沿不漂移')
  assert.ok(again.s8.y+again.s8.height>=917,'二次打开仍含选项')
  // 吸附已正确形态：Q7下沿已含CD=845、Q8=854..920，守卫不得把自身题干误钳
  const okBoxes=structuredClone(sBoxes); okBoxes.s7.height=285; okBoxes.s8={y:854,height:66,left:60,right:960}
  const okOut=applyPassageBoxPolicy(structuredClone(okBoxes),sList)
  assert.equal(okOut.s8.y,880,'吸附正确框统一顶880离C/D（08:47 Q7截C/D续修）'); assert.equal(okOut.s8.y+okOut.s8.height,920)
  // 吸附已回填Q7但Q8仍823..889：重叠钳制后下沿同样补齐自身选项
  const ovBoxes=structuredClone(sBoxes); ovBoxes.s7.height=285
  const ovOut=applyPassageBoxPolicy(structuredClone(ovBoxes),sList)
  assert.ok(ovOut.s8.y>=845&&ovOut.s8.y<=885,`重叠形态Q8排除CD实得${ovOut.s8.y}`)
  assert.ok(ovOut.s8.y+ovOut.s8.height>=917,'重叠形态Q8须含自身选项')
  // Q8顶与Q7下沿重叠形态：806..872含CD+题干漏选项，钳到845并补下沿
  const upBoxes=structuredClone(sBoxes); upBoxes.s8={y:806,height:66,left:60,right:960}
  const upOut=applyPassageBoxPolicy(structuredClone(upBoxes),sList)
  assert.ok(upOut.s8.y>=845&&upOut.s8.y<=885,`上移形态Q8排除CD实得${upOut.s8.y}`)
  assert.ok(upOut.s8.y+upOut.s8.height>=917,'上移形态Q8须含自身选项')
})

test('短英文单选Q8/Day03上沿串手写 2026-12-27 21:16点验', async () => {
  const { applyPassageBoxPolicy, snapBoxesToLineBands } = await import('../server/services/questionBoxMeasure.js')
  // 题干只有1个英文词+空位：旧latin2门使吸附isChoice=false、展示守卫
  // engPair=false，Q8框823..889含Q7 C/D漏自身选项多轮修不掉。
  const sList=Array.from({length:9},(_,i)=>({id:'s'+(i+1),question_number:i+1,content:'______ word'}))
  const sTops=[[35,130],[165,80],[245,158],[425,53],[478,47],[525,35],[560,248],[823,66],[920,23]]
  const sBoxes=Object.fromEntries(sList.map((q,i)=>[q.id,{y:sTops[i][0],height:sTops[i][1],left:60,right:960}]))
  const sOut=applyPassageBoxPolicy(structuredClone(sBoxes),sList)
  assert.ok(sOut.s8.y>=845&&sOut.s8.y<=885,`短英文Q8须排除CD，实得${sOut.s8.y}`)
  assert.ok(sOut.s8.y+sOut.s8.height>=917,'短英文Q8须含自身选项')
  const bands=[[428,450],[454,475],[644,672],[675,812],[826,842],[857,886],[891,917],[927,940]].map(([top,bottom])=>({top,bottom}))
  const diag={}
  const snapped=snapBoxesToLineBands(structuredClone(sBoxes),sList,bands,{diag})
  assert.equal(diag.isChoice,true,'短英文未编号空+高框须认单选')
  assert.ok(snapped.s8.y>842&&snapped.s8.y<=857,'吸附Q8排除CD含题干')
  // Day03单栏数学：Q3上沿侵入Q2手写区（重叠20），钳到Q2下沿；
  // 并排页/钳后细条不钳由既有数学细条测试锁。
  const mList=[1,2,3,4].map(n=>({id:'m'+n,content:'化简下列各式'}))
  const mBoxes={m1:{y:100,height:80,left:60,right:960},m2:{y:190,height:70,left:60,right:960},m3:{y:240,height:70,left:60,right:960},m4:{y:330,height:50,left:60,right:960}}
  const mOut=applyPassageBoxPolicy(structuredClone(mBoxes),mList)
  assert.ok(mOut.m3.y>=260,'Day03 Q3上沿须钳到上题下沿不串手写')
  assert.ok(mOut.m3.y+mOut.m3.height<=330,'Day03 Q3不罩下一题')
})

test('21:25点验续修：Q8几何兜底/Day03小重叠/数学下沿串题/Q15细条', async () => {
  const { applyPassageBoxPolicy } = await import('../server/services/questionBoxMeasure.js')
  // Q8：上题高未达1.4倍中位、题干无空，旧守卫不触发；下沿889与下一题顶920
  // 留31选项空隙=错位签名，整体下移含自身选项。正确框下沿贴下一题顶不移。
  const sList=Array.from({length:9},(_,i)=>({id:'s'+(i+1),content:'choose best answer'}))
  const sTops=[[35,90],[135,90],[235,90],[335,90],[435,90],[525,35],[560,248],[823,66],[920,23]]
  // 中位90，Q7高248>1.4倍会走旧路；把Q7改短到110（<1.4倍）验几何兜底
  sTops[6]=[698,110]
  const sBoxes=Object.fromEntries(sList.map((q,i)=>[q.id,{y:sTops[i][0],height:sTops[i][1],left:60,right:960}]))
  const sOut=applyPassageBoxPolicy(structuredClone(sBoxes),sList)
  assert.ok(sOut.s8.y>=845&&sOut.s8.y<=885,`Q8几何兜底排除CD实得${sOut.s8.y}`)
  assert.ok(sOut.s8.y+sOut.s8.height>=917,'Q8含自身选项')
  const okBoxes=structuredClone(sBoxes); okBoxes.s8={y:854,height:66,left:60,right:960}
  const okOut=applyPassageBoxPolicy(structuredClone(okBoxes),sList)
  assert.equal(okOut.s8.y,854,'正确框不许几何误移')
  // Day03小重叠8：旧门槛12漏钳
  const mList=[1,2,3,4].map(n=>({id:'m'+n,content:'化简下列各式'}))
  const mBoxes={m1:{y:100,height:80,left:60,right:960},m2:{y:190,height:70,left:60,right:960},m3:{y:252,height:70,left:60,right:960},m4:{y:340,height:50,left:60,right:960}}
  const mOut=applyPassageBoxPolicy(structuredClone(mBoxes),mList)
  assert.ok(mOut.m3.y>=260,'Day03小重叠须钳到上题下沿')
  // 期末复习3并排：Q9下沿罩下一行、Q10含下一行、Q15细条在题干下方
  const fList=[7,8,9,10,11,12,14,15].map(n=>({id:'f'+n,content:'数学填空题'}))
  const fBoxes={
    f7:{y:300,height:30,left:60,right:500},f8:{y:300,height:30,left:500,right:960},
    f9:{y:350,height:150,left:60,right:500},f10:{y:350,height:80,left:500,right:960},
    f11:{y:410,height:30,left:60,right:500},f12:{y:410,height:30,left:500,right:960},
    f14:{y:800,height:68,left:60,right:960},f15:{y:905,height:25,left:60,right:960}}
  const fOut=applyPassageBoxPolicy(structuredClone(fBoxes),fList)
  assert.ok(fOut.f9.y+fOut.f9.height<=404,`Q9下沿不得罩下一行实得${fOut.f9.y+fOut.f9.height}`)
  assert.ok(fOut.f10.y+fOut.f10.height<=404,'Q10下沿不得含下一行')
  assert.ok(fOut.f15.y<=874,`Q15细条须上扩含题干实得${fOut.f15.y}`)
  assert.ok(fOut.f15.y+fOut.f15.height<=912,'Q15不含页脚')
  assert.equal(fOut.f7.y,300); assert.equal(fOut.f8.y,300,'并排正确框不动')
})

test('21:33点验续修：Q8末题无下一题顶/数学拉丁记号误跳钳制', async () => {
  const { applyPassageBoxPolicy } = await import('../server/services/questionBoxMeasure.js')
  // Q8是本页末题（清单只有8题）：旧夹具多塞s9下一题，下沿补齐/几何兜底
  // 都认下一题顶，线上永不触发。末题按中位高估下沿含自身选项。
  const sList=Array.from({length:8},(_,i)=>({id:'s'+(i+1),content:'choose ______ word word'}))
  const sTops=[[35,130],[165,80],[245,158],[425,53],[478,47],[525,35],[560,248],[823,66]]
  const sBoxes=Object.fromEntries(sList.map((q,i)=>[q.id,{y:sTops[i][0],height:sTops[i][1],left:60,right:960}]))
  const sOut=applyPassageBoxPolicy(structuredClone(sBoxes),sList)
  assert.ok(sOut.s8.y>=845&&sOut.s8.y<=885,`末题Q8排除CD实得${sOut.s8.y}`)
  assert.ok(sOut.s8.y+sOut.s8.height>=917,`末题Q8须含自身选项实得下沿${sOut.s8.y+sOut.s8.height}`)
  const again=applyPassageBoxPolicy(structuredClone(sOut),sList)
  assert.equal(again.s8.y,sOut.s8.y,'末题二次打开不漂移')
  assert.ok(again.s8.y+again.s8.height>=917,'末题二次仍含选项')
  // 上题下沿已含C/D=845、Q8仍823..889末题形态
  const ov=structuredClone(sBoxes); ov.s7.height=285
  const ovOut=applyPassageBoxPolicy(structuredClone(ov),sList)
  assert.ok(ovOut.s8.y>=845&&ovOut.s8.y<=885,`已含CD形态Q8排除CD实得${ovOut.s8.y}`)
  assert.ok(ovOut.s8.y+ovOut.s8.height>=917,'已含CD形态Q8含自身选项')
  // 数学题干含AB/CD拉丁记号：旧latin>=2门跳过下沿钳/Q15上扩
  const fList=[7,8,9,10,11,12,14,15].map(n=>({id:'f'+n,content:'如图 AB CD 为线段 求下列各式的值'}))
  const fBoxes={
    f7:{y:300,height:30,left:60,right:500},f8:{y:300,height:30,left:500,right:960},
    f9:{y:320,height:180,left:60,right:500},f10:{y:325,height:105,left:500,right:960},
    f11:{y:410,height:30,left:60,right:500},f12:{y:410,height:30,left:500,right:960},
    f14:{y:800,height:88,left:60,right:960},f15:{y:905,height:25,left:60,right:960}}
  const fOut=applyPassageBoxPolicy(structuredClone(fBoxes),fList)
  assert.equal(fOut.f9.y,320,'并排收高只收下沿、上沿认段顶印刷行不下移（00:00点验方向纠正）')
  assert.ok(fOut.f9.y+fOut.f9.height<=404,'Q9下沿不得罩下一行')
  assert.ok(fOut.f10.y+fOut.f10.height<=404,'Q10下沿不得含下一行')
  assert.ok(fOut.f15.y<=895,`Q15细条须上扩含题干实得${fOut.f15.y}`)
  assert.ok(fOut.f15.y+fOut.f15.height<=912,'Q15不含页脚')
})

test('21:42点验续修：health实数展示框回放+展示框诊断入health', async () => {
  const { applyPassageBoxPolicy } = await import('../server/services/questionBoxMeasure.js')
  const fs = await import('node:fs')
  // 单选health实数（9题含Q9）：Q8内部845..920本应排除CD带826..842
  const sList=Array.from({length:9},(_,i)=>({id:'s'+(i+1),content:'choose ______ word'}))
  const sTops=[[35,165],[165,245],[245,403],[425,478],[478,525],[525,560],[560,845],[845,920],[920,943]]
  const sBoxes=Object.fromEntries(sList.map((q,i)=>[q.id,{y:sTops[i][0],height:sTops[i][1]-sTops[i][0],left:60,right:960}]))
  const sOut=applyPassageBoxPolicy(structuredClone(sBoxes),sList)
  assert.ok(sOut.s8.y>842,`Q8展示框顶须在CD带下实得${sOut.s8.y}`)
  assert.ok(sOut.s8.y+sOut.s8.height>=917,'Q8展示框含自身选项')
  // 期末复习3 health实数15题：Q9/Q10 692..774下一行780，Q15 930..960页脚细条
  const fList=Array.from({length:15},(_,i)=>({id:'f'+(i+1),content:'如图 AB CD 求值'}))
  const fTops=[[158,224,60,960],[226,301,60,960],[305,414,60,960],[414,466,60,960],[466,583,60,960],[583,639,60,960],[660,686,60,500],[660,686,500,960],[692,774,60,500],[692,774,500,960],[780,875,60,960],[875,904,60,960],[904,930,60,960],[864,904,60,960],[930,960,60,960]]
  const fBoxes=Object.fromEntries(fList.map((q,i)=>[q.id,{y:fTops[i][0],height:fTops[i][1]-fTops[i][0],left:fTops[i][2],right:fTops[i][3]}]))
  const fOut=applyPassageBoxPolicy(structuredClone(fBoxes),fList)
  assert.ok(fOut.f9.y+fOut.f9.height<=780,`Q9展示框不得罩下一行实得${fOut.f9.y+fOut.f9.height}`)
  assert.ok(fOut.f10.y+fOut.f10.height<=780,'Q10展示框不得罩下一行')
  assert.ok(fOut.f15.y<=876,`Q15须上扩含题干带874实得${fOut.f15.y}`)
  assert.ok(fOut.f15.y+fOut.f15.height<=912,'Q15不含页脚')
  const again=applyPassageBoxPolicy(structuredClone(fOut),fList)
  assert.equal(again.f15.y,fOut.f15.y,'Q15二次打开不漂移')
  // 诊断须记展示框，health才能区分变换/前端/时序
  const idx=fs.readFileSync(new URL('../server/index.js',import.meta.url),'utf8')
  assert.ok(idx.includes('displayDetail: diagDetail(cachedDisplayBoxes)'),'缓存路须记展示框诊断')
  assert.ok(idx.includes('displayDetail: diagDetail(measuredDisplayBoxes)'),'实测路须记展示框诊断')
  assert.ok(idx.includes('boxes: cachedDisplayBoxes')&&idx.includes('boxes: measuredDisplayBoxes'),'回前端须与诊断同一展示框')
})

test('21:55点验续修：同页静默刷新/诊断历史40/Day03小重叠/数学下沿贴下一行', async () => {
  const { applyPassageBoxPolicy } = await import('../server/services/questionBoxMeasure.js')
  const fs = await import('node:fs')
  // Day03：上题下沿压本题顶8（手写串入），钳后留足高度
  const dList=[{id:'d1',content:'计算下列各式'},{id:'d2',content:'化简下列各式'},{id:'d3',content:'求下列各式的值'}]
  const dBoxes={d1:{y:100,height:60,left:60,right:960},d2:{y:152,height:64,left:60,right:960},d3:{y:240,height:60,left:60,right:960}}
  const dOut=applyPassageBoxPolicy(structuredClone(dBoxes),dList)
  assert.ok(dOut.d2.y>=160,`Day03上沿须钳到上题下沿实得${dOut.d2.y}`)
  // 数学下沿贴下一行顶（774 vs 780差6）也钳到下一行上方
  const mList=Array.from({length:4},(_,i)=>({id:'m'+(i+1),content:'如图 AB CD 求值'}))
  const mBoxes={m1:{y:600,height:40,left:60,right:500},m2:{y:600,height:40,left:500,right:960},m3:{y:692,height:82,left:60,right:500},m4:{y:780,height:60,left:60,right:960}}
  const mOut=applyPassageBoxPolicy(structuredClone(mBoxes),mList)
  assert.ok(mOut.m3.y+mOut.m3.height<=774,`数学下沿不得贴下一行顶实得${mOut.m3.y+mOut.m3.height}`)
  const store=fs.readFileSync(new URL('../src/workbench/stores/reviewStore.js',import.meta.url),'utf8')
  assert.ok(store.includes('同页已出框也静默刷新'),'同页旧框不刷新锁')
  const srv=fs.readFileSync(new URL('../server/index.js',import.meta.url),'utf8')
  assert.ok(srv.includes('_refineBoxesHistory.length > 40'),'诊断历史40条锁')
})

test('22:07点验续修：数学填空误判单选页/Q9Q10并排过高/Q15页脚', async () => {
  const { applyPassageBoxPolicy } = await import('../server/services/questionBoxMeasure.js')
  // 真实形态：15题中9题带未编号空+AB/CD记号，旧门误判单选页跳过数学钳制
  const list=Array.from({length:15},(_,i)=>({id:'f'+(i+1),content:i<9?'如图 AB CD 求 ______ 的值':'计算下列各式'}))
  const tops=[[158,224,60,960],[226,301,60,960],[305,414,60,960],[414,466,60,960],[466,583,60,960],[583,639,60,960],[660,686,60,500],[660,686,500,960],[692,774,60,500],[692,774,500,960],[780,875,60,960],[875,904,60,960],[904,930,60,960],[864,904,60,960],[930,960,60,960]]
  const boxes=Object.fromEntries(list.map((q,i)=>[q.id,{y:tops[i][0],height:tops[i][1]-tops[i][0],left:tops[i][2],right:tops[i][3]}]))
  const out=applyPassageBoxPolicy(structuredClone(boxes),list)
  assert.ok(out.f9.y===692&&out.f9.y+out.f9.height<=712,`Q9并排过高只收下沿认段顶实得${out.f9.y}..${out.f9.y+out.f9.height}`)
  assert.ok(out.f10.y===692&&out.f10.y+out.f10.height<=712,'Q10并排过高只收下沿认段顶')
  assert.ok(out.f15.y<=876&&out.f15.y+out.f15.height<=912,`Q15须上扩含题干不含页脚实得${out.f15.y}..${out.f15.y+out.f15.height}`)
  const again=applyPassageBoxPolicy(structuredClone(out),list)
  assert.equal(again.f15.y,out.f15.y,'Q15二次不漂移')
})

test('22:15点验续修：Q15纯公式题干页脚细条/Q9Q10并排62收高', async () => {
  const { applyPassageBoxPolicy } = await import('../server/services/questionBoxMeasure.js')
  const list=Array.from({length:15},(_,i)=>({id:'f'+(i+1),content:i===14?'AB CD ______':(i<9?'如图 AB CD 求 ______ 的值':'计算下列各式')}))
  const tops=[[158,224,60,960],[226,301,60,960],[305,414,60,960],[414,466,60,960],[466,614,60,960],[620,654,60,960],[660,686,60,500],[660,686,500,960],[712,774,60,500],[712,774,500,960],[780,858,60,960],[875,904,60,960],[904,928,60,960],[864,904,60,960],[930,954,60,960]]
  const boxes=Object.fromEntries(list.map((q,i)=>[q.id,{y:tops[i][0],height:tops[i][1]-tops[i][0],left:tops[i][2],right:tops[i][3]}]))
  const out=applyPassageBoxPolicy(structuredClone(boxes),list)
  assert.ok(out.f9.height<=52&&out.f10.height<=52,`Q9/Q10并排须收高实得${out.f9.height}/${out.f10.height}`)
  assert.ok(out.f15.y<=876&&out.f15.y+out.f15.height<=912,`Q15须上扩含题干不含页脚实得${out.f15.y}..${out.f15.y+out.f15.height}`)
  const again=applyPassageBoxPolicy(structuredClone(out),list)
  assert.equal(again.f15.y,out.f15.y,'Q15二次不漂移')
  assert.equal(again.f9.height,out.f9.height,'Q9二次不漂移')
})

test('22:26点验续修：Q8/Day03上沿间隙/Q9Q10并排贴题干', async () => {
  const { applyPassageBoxPolicy } = await import('../server/services/questionBoxMeasure.js')
  // 单选实数：Q7 800..862（含CD带835..859），Q8 864..962（题干867..923、选项931..959）
  const sList=Array.from({length:8},(_,i)=>({id:'s'+(i+1),content:'choose ______ word'}))
  const sTops=[[447,498],[504,555],[564,617],[622,682],[682,738],[738,800],[800,862],[864,962]]
  const sBoxes=Object.fromEntries(sList.map((q,i)=>[q.id,{y:sTops[i][0],height:sTops[i][1]-sTops[i][0],left:60,right:960}]))
  const sOut=applyPassageBoxPolicy(structuredClone(sBoxes),sList)
  assert.ok(sOut.s8.y===880&&sOut.s8.y+sOut.s8.height>=959,`Q8上沿880离C/D带859共21含自身选项实得${sOut.s8.y}..${sOut.s8.y+sOut.s8.height}`)
  // 期末复习3实数：Q9/Q10 712..764（题干724起），Q15已过不回退
  const fList=Array.from({length:15},(_,i)=>({id:'f'+(i+1),content:i<9?'如图 AB CD 求 ______ 的值':'计算下列各式'}))
  const fTops=[[158,224,60,960],[226,301,60,960],[305,408,60,960],[414,460,60,960],[466,614,60,960],[620,654,60,960],[660,686,60,500],[660,686,500,960],[712,764,60,500],[712,764,500,960],[780,858,60,960],[875,904,60,960],[904,928,60,960],[864,904,60,960],[875,912,60,960]]
  const fBoxes=Object.fromEntries(fList.map((q,i)=>[q.id,{y:fTops[i][0],height:fTops[i][1]-fTops[i][0],left:fTops[i][2],right:fTops[i][3]}]))
  const fOut=applyPassageBoxPolicy(structuredClone(fBoxes),fList)
  assert.ok(fOut.f9.y===712&&fOut.f9.height<=20&&fOut.f10.y===712&&fOut.f10.height<=20&&fOut.f7.height===26,`Q9/Q10收高认段顶不下移实得${fOut.f9.y}+${fOut.f9.height}/${fOut.f10.y}+${fOut.f10.height}`)
  assert.ok(fOut.f15.y<=876&&fOut.f15.y+fOut.f15.height<=912,'Q15不回退')
  const again=applyPassageBoxPolicy(structuredClone(fOut),fList)
  assert.equal(again.f9.y,fOut.f9.y,'Q9二次不漂移')
  // Day03实数：Q2 433..461，Q3 467..493（题干469..486）
  const dList=[{id:'d1',content:'计算下列各式'},{id:'d2',content:'化简下列各式'},{id:'d3',content:'求下列各式的值'},{id:'d4',content:'计算下列各式'}]
  const dBoxes={d1:{y:407,height:26,left:60,right:960},d2:{y:433,height:28,left:60,right:960},d3:{y:467,height:26,left:60,right:960},d4:{y:493,height:49,left:60,right:960}}
  const dOut=applyPassageBoxPolicy(structuredClone(dBoxes),dList)
  assert.ok(dOut.d3.y===471&&dOut.d3.y+dOut.d3.height>=486,`Day03 Q3上沿离上题下沿461共10实得${dOut.d3.y}..${dOut.d3.y+dOut.d3.height}`)
})

test('22:47点验续修：间隙守卫不切Q5/Q7题干', async () => {
  const { applyPassageBoxPolicy } = await import('../server/services/questionBoxMeasure.js')
  const list=Array.from({length:8},(_,i)=>({id:'s'+(i+1),content:'choose ______ word'}))
  const tops=[[447,498],[504,555],[564,617],[622,682],[682,738],[738,800],[800,862],[864,962]]
  const boxes=Object.fromEntries(list.map((q,i)=>[q.id,{y:tops[i][0],height:tops[i][1]-tops[i][0],left:60,right:960}]))
  const out=applyPassageBoxPolicy(structuredClone(boxes),list)
  assert.equal(out.s5.y,682,'Q5题干首行不得被间隙守卫切掉')
  assert.equal(out.s7.y,800,'Q7题干首行不得被间隙守卫切掉')
  assert.ok(out.s8.y===880,'Q8上沿880离C/D带859共21（04:35点验864画面仍含C/D）')
})

test('00:00点验续修：三处残留health实数回放+前端百分比/切题刷新锁', async () => {
  const { applyPassageBoxPolicy } = await import('../server/services/questionBoxMeasure.js')
  const fs = await import('node:fs')
  const mk=(tops,contents)=>{const list=tops.map((t,i)=>({id:'q'+i,content:contents[i]}));const boxes=Object.fromEntries(list.map((q,i)=>[q.id,{y:tops[i][0],height:tops[i][1]-tops[i][0],left:tops[i][2]??60,right:tops[i][3]??960}]));return [list,boxes]}
  // a279901e单选：Q8 detail845..920、C/D带826..842、题干857..886、选项891..917
  // 旧展示845..914（数学钳切选项+框顶贴Q7下沿）；新须850..920
  let [l,b]=mk([[35,165],[165,245],[245,403],[425,478],[478,525],[525,560],[560,845],[845,920],[920,943]],Array.from({length:9},(_,i)=>i===0?'听力选择':'选词填空 ______ 中文说明'))
  let out=applyPassageBoxPolicy(structuredClone(b),l)
  assert.ok(out.q7.y>842&&out.q7.y<=857&&out.q7.y+out.q7.height>=917,`a279 Q8须排除C/D含题干选项实得${out.q7.y}..${out.q7.y+out.q7.height}`)
  assert.equal(out.q4.y,478,'a279 Q5上沿不回退'); assert.equal(out.q5.y,525,'a279 Q6上沿不回退'); assert.equal(out.q6.y,560,'a279 Q7上沿不回退')
  let again=applyPassageBoxPolicy(structuredClone(out),l)
  assert.deepEqual(l.map(q=>[again[q.id].y,again[q.id].height]),l.map(q=>[out[q.id].y,out[q.id].height]),'a279二次打开不漂移')
  // e189f32f单选过项：Q5-Q7上沿不变，Q8上沿880含选项959
  ;[l,b]=mk([[447,498],[504,555],[564,617],[622,682],[682,738],[738,800],[800,862],[864,962]],Array.from({length:8},()=>'choose ______ word'))
  out=applyPassageBoxPolicy(structuredClone(b),l)
  assert.deepEqual([out.q4.y,out.q5.y,out.q6.y],[682,738,800],'e189 Q5-Q7不回退')
  assert.ok(out.q7.y===880&&out.q7.y+out.q7.height>=959,'e189 Q8上沿880含选项')
  // 21ee22d9期末复习3：Q9/Q10 detail692..774印刷行在段顶，旧展示725..743落手写区
  ;[l,b]=mk([[158,224],[226,301],[305,414],[414,466],[466,583],[583,639],[660,686,60,500],[660,686,500,960],[692,774,60,500],[692,774,500,960],[780,875],[875,904],[904,930],[864,904],[930,960]],Array.from({length:15},(_,i)=>i<9?'如图 AB CD 求 ______ 的值':'计算下列各式'))
  out=applyPassageBoxPolicy(structuredClone(b),l)
  assert.ok(out.q8.y===692&&out.q8.y+out.q8.height<=720&&out.q9.y===692&&out.q9.y+out.q9.height<=720,`Q9/Q10须认段顶印刷行实得${out.q8.y}..${out.q8.y+out.q8.height}`)
  assert.deepEqual([out.q6.y,out.q6.y+out.q6.height,out.q7.y,out.q7.y+out.q7.height,out.q7.left],[660,698,660,698,515],'期末复习3 Q7单行扩32含题干/Q8左沿515避Q7手写尾部')
  assert.ok(out.q14.y<=876&&out.q14.y+out.q14.height<=912,'期末复习3 Q15不回退')
  again=applyPassageBoxPolicy(structuredClone(out),l)
  assert.deepEqual(l.map(q=>[again[q.id].y,again[q.id].height]),l.map(q=>[out[q.id].y,out[q.id].height]),'21ee二次打开不漂移')
  // e88090a4 Day03：Q3 detail467..493、手写带460..465、题干469..486，旧展示472切题干顶
  ;[l,b]=mk([[153,203],[203,285],[285,378],[407,433],[433,467],[467,493],[493,548],[548,606],[606,670],[701,832,60,480],[701,832,480,960]],Array.from({length:11},()=>'计算下列各式'))
  out=applyPassageBoxPolicy(structuredClone(b),l)
  assert.ok(out.q5.y===477&&out.q5.y+out.q5.height>=486,`Day03 Q3上沿477离手写带465共12实得${out.q5.y}..${out.q5.y+out.q5.height}`)
  again=applyPassageBoxPolicy(structuredClone(out),l)
  assert.deepEqual(l.map(q=>[again[q.id].y,again[q.id].height]),l.map(q=>[out[q.id].y,out[q.id].height]),'e880二次打开不漂移')
  // 前端：叠加框百分比定位（基准=图片渲染盒，不靠自然尺寸换算）
  const panel=fs.readFileSync(new URL('../src/workbench/components/review/PaperViewerPanel.vue',import.meta.url),'utf8')
  assert.ok(panel.includes("top: (bbox.y / 10) + '%'"),'叠加框须百分比定位')
  assert.ok(!panel.includes("top: (bbox.y / 1000 * nH)"),'叠加框不得再按自然尺寸换算像素')
  // 切题全路径静默刷新（上一题/下一题/判定前进此前绕过刷新拿旧框）
  const store=fs.readFileSync(new URL('../src/workbench/stores/reviewStore.js',import.meta.url),'utf8')
  assert.ok((store.match(/切题静默刷新定位框/g)||[]).length>=3,'next/prev/advance须触发静默刷新')
})

test('定位框百分比基准恒等于img渲染盒：layer显式同步宽高+切图清旧尺寸', async () => {
  const fs = await import('node:fs')
  const panel = fs.readFileSync(new URL('../src/workbench/components/review/PaperViewerPanel.vue', import.meta.url), 'utf8')
  // layer 显式宽高 = img 渲染盒，不靠 absolute 收缩包裹（受包含块封顶、
  // 与 img 脱钩时百分比基准偏小、框按比例上移越靠页底越明显）
  assert.ok(panel.includes('width: imgNaturalW.value + \'px\', height: imgNaturalH.value + \'px\''), 'imageLayerStyle 宽高须=图片自然尺寸')
  assert.ok(panel.includes('width: 100%;\n  height: 100%;'), 'img 须填满 layer，框%恒等于图片%')
  assert.ok(!panel.includes('offsetWidth'), '不得量渲染盒回写尺寸，基准脱钩致Q7/Q8串行')
  assert.ok(panel.includes(':style="imgStyle"'), 'img 须绑定 imgStyle 与 layer 同盒')
  // 切图清旧尺寸，防上一张图尺寸残留作百分比基准/jumpToBbox 依据
  const watchAt = panel.indexOf('watch(() => store.currentPageImage')
  const watchBody = panel.slice(watchAt, watchAt + 700)
  assert.ok(watchBody.includes('imgNaturalW.value = 0') && watchBody.includes('imgNaturalH.value = 0'), '切图须清旧自然尺寸')
  // 叠加框仍百分比、jumpToBbox 仍自然像素+zoom（滚动定位不改坏）
  assert.ok(panel.includes("top: (bbox.y / 10) + '%'"), '叠加框须百分比定位')
  assert.ok(panel.includes('const bboxTop = (bbox.y / 1000) * nH'), 'jumpToBbox 须保持自然像素换算')
})

test('02:41点验续修：a279 Q8间隙9/Q15页脚封904', async () => {
  const { applyPassageBoxPolicy } = await import('../server/services/questionBoxMeasure.js')
  const mk=(tops,contents)=>{const list=tops.map((t,i)=>({id:'q'+i,content:contents[i]}));const boxes=Object.fromEntries(list.map((q,i)=>[q.id,{y:tops[i][0],height:tops[i][1]-tops[i][0],left:tops[i][2]??60,right:tops[i][3]??960}]));return [list,boxes]}
  let [l,b]=mk([[35,165],[165,245],[245,403],[425,478],[478,525],[525,560],[560,845],[845,920],[920,943]],Array.from({length:9},(_,i)=>i===0?'听力选择':'选词填空 ______ 中文说明'))
  let out=applyPassageBoxPolicy(structuredClone(b),l)
  assert.ok(out.q7.y>=854&&out.q7.y<=857&&out.q7.y+out.q7.height>=917,`a279 Q8上沿须离C/D带842至少12且不切题干857实得${out.q7.y}..${out.q7.y+out.q7.height}`)
  ;[l,b]=mk([[447,498],[504,555],[564,617],[622,682],[682,738],[738,800],[800,862],[864,962]],Array.from({length:8},()=>'choose ______ word'))
  out=applyPassageBoxPolicy(structuredClone(b),l)
  assert.equal(out.q7.y,880,'e189 Q8上沿880离C/D带859共21')
  ;[l,b]=mk([[158,224],[226,301],[305,414],[414,466],[466,583],[583,639],[660,686,60,500],[660,686,500,960],[692,774,60,500],[692,774,500,960],[780,875],[875,904],[904,930],[864,904],[875,920]],Array.from({length:15},(_,i)=>i<9?'如图 AB CD 求 ______ 的值':'计算下列各式'))
  out=applyPassageBoxPolicy(structuredClone(b),l)
  assert.ok(out.q14.y<=876&&out.q14.y+out.q14.height<=908&&out.q14.y+out.q14.height>=901,`Q15须含题干901不含页脚实得${out.q14.y}..${out.q14.y+out.q14.height}`)
  assert.ok(out.q8.y===692&&out.q9.y===692,'Q9/Q10不回退')
  const again=applyPassageBoxPolicy(structuredClone(out),l)
  assert.deepEqual(l.map(q=>[again[q.id].y,again[q.id].height]),l.map(q=>[out[q.id].y,out[q.id].height]),'二次不漂移')
})

test('03:10点验续修：e189 Q8上沿间隙8离C/D带11', async () => {
  const { applyPassageBoxPolicy } = await import('../server/services/questionBoxMeasure.js')
  const list=Array.from({length:8},(_,i)=>({id:'q'+i,content:'choose ______ word'}))
  const tops=[[447,498],[504,555],[564,617],[622,682],[682,738],[738,800],[800,862],[864,962]]
  const boxes=Object.fromEntries(list.map((q,i)=>[q.id,{y:tops[i][0],height:tops[i][1]-tops[i][0],left:60,right:960}]))
  const out=applyPassageBoxPolicy(structuredClone(boxes),list)
  assert.deepEqual([out.q4.y,out.q5.y,out.q6.y],[682,738,800],'Q5-Q7不回退')
  assert.equal(out.q7.y,880,'Q8顶880离C/D带835..859共21')
  assert.ok(out.q7.y+out.q7.height>=959,'Q8含自身选项931..959')
  const again=applyPassageBoxPolicy(structuredClone(out),list)
  assert.deepEqual(list.map(q=>[again[q.id].y,again[q.id].height]),list.map(q=>[out[q.id].y,out[q.id].height]),'二次不漂移')
})

test('03:33点验续修：定位框按img渲染盒像素定位+尺寸持续同步', async () => {
  const fs = await import('node:fs')
  const panel = fs.readFileSync(new URL('../src/workbench/components/review/PaperViewerPanel.vue', import.meta.url), 'utf8')
  assert.ok(panel.includes("left: (bx / 10) + '%'") && panel.includes("top: (bbox.y / 10) + '%'"), '框须百分比定位，基准=填满图片的layer')
  assert.ok(!panel.includes('ResizeObserver') && !panel.includes('offsetWidth'), '不得量渲染盒/持续同步回写，04:26 Q7缺C/D、Q8含C/D系基准脱钩')
  const { applyPassageBoxPolicy } = await import('../server/services/questionBoxMeasure.js')
  const mk=(tops,contents)=>{const list=tops.map((t,i)=>({id:'q'+i,content:contents[i]}));const boxes=Object.fromEntries(list.map((q,i)=>[q.id,{y:tops[i][0],height:tops[i][1]-tops[i][0],left:tops[i][2]??60,right:tops[i][3]??960}]));return [list,boxes]}
  let [l,b]=mk([[447,498],[504,555],[564,617],[622,682],[682,738],[738,800],[800,862],[864,962]],Array.from({length:8},()=>'choose ______ word'))
  let out=applyPassageBoxPolicy(structuredClone(b),l)
  assert.deepEqual([out.q4.y,out.q5.y,out.q6.y,out.q7.y],[682,738,800,880],'单选Q5-Q8上沿不回退')
  ;[l,b]=mk([[158,224],[226,301],[305,414],[414,466],[466,583],[583,639],[660,686,60,500],[660,686,500,960],[692,774,60,500],[692,774,500,960],[780,875],[875,904],[904,930],[864,904],[875,920]],Array.from({length:15},(_,i)=>i<9?'如图 AB CD 求 ______ 的值':'计算下列各式'))
  out=applyPassageBoxPolicy(structuredClone(b),l)
  assert.deepEqual([out.q6.y,out.q6.height,out.q6.left,out.q6.right],[660,38,60,500],'期末Q7左半框单行扩32')
  assert.deepEqual([out.q7.y,out.q7.height,out.q7.left,out.q7.right],[660,38,515,960],'期末Q8右半框单行扩32')
  assert.ok(out.q8.y===692&&out.q9.y===692&&out.q14.y+out.q14.height<=908,'Q9/Q10/Q15不回退')
})

test('04:26点验续修：单选Q7含C/D/Q8不串C/D（前端结构基准+Q8顶864）', async () => {
  const fs = await import('node:fs')
  const panel = fs.readFileSync(new URL('../src/workbench/components/review/PaperViewerPanel.vue', import.meta.url), 'utf8')
  // layer=自然尺寸、img填满、框百分比：框%恒等于图片%，不量渲染盒
  assert.ok(panel.includes('width: imgNaturalW.value') && panel.includes('width: 100%;'), 'layer自然尺寸+img填满')
  assert.ok(!panel.includes('offsetWidth') && !panel.includes('ResizeObserver'), '无渲染盒测量回写')
  const { applyPassageBoxPolicy } = await import('../server/services/questionBoxMeasure.js')
  const mk=(tops,contents)=>{const list=tops.map((t,i)=>({id:'q'+i,content:contents[i]}));const boxes=Object.fromEntries(list.map((q,i)=>[q.id,{y:tops[i][0],height:tops[i][1]-tops[i][0],left:tops[i][2]??60,right:tops[i][3]??960}]));return [list,boxes]}
  // e189 health实数：Q7 800..862含C/D带835..859，Q8题干867..923选项931..959
  let [l,b]=mk([[447,498],[504,555],[564,617],[622,682],[682,738],[738,800],[800,862],[864,962]],Array.from({length:8},()=>'choose ______ word'))
  let out=applyPassageBoxPolicy(structuredClone(b),l)
  assert.deepEqual([out.q6.y,out.q6.y+out.q6.height],[800,868],'Q7下沿扩868含稳C/D带859')
  assert.deepEqual([out.q7.y,out.q7.y+out.q7.height],[880,962],'Q8顶880离C/D带21、含选项959')
  const again=applyPassageBoxPolicy(structuredClone(out),l)
  assert.deepEqual(l.map(q=>[again[q.id].y,again[q.id].height]),l.map(q=>[out[q.id].y,out[q.id].height]),'二次不漂移')
  // 过项回归：期末复习3 Q7/Q8/Q9/Q10/Q15、Day03 Q3
  ;[l,b]=mk([[158,224],[226,301],[305,414],[414,466],[466,583],[583,639],[660,686,60,500],[660,686,500,960],[692,774,60,500],[692,774,500,960],[780,875],[875,904],[904,930],[864,904],[875,920]],Array.from({length:15},(_,i)=>i<9?'如图 AB CD 求 ______ 的值':'计算下列各式'))
  out=applyPassageBoxPolicy(structuredClone(b),l)
  assert.deepEqual([out.q6.y,out.q6.y+out.q6.height,out.q7.left],[660,698,515],'期末Q7/Q8单行扩32')
  assert.ok(out.q8.y===692&&out.q9.y===692&&out.q14.y+out.q14.height<=908,'期末Q9/Q10/Q15不回退')
  ;[l,b]=mk([[153,203],[203,285],[285,378],[407,433],[433,467],[467,493],[493,548],[548,606],[606,670],[701,832,60,480],[701,832,480,960]],Array.from({length:11},()=>'计算下列各式'))
  out=applyPassageBoxPolicy(structuredClone(b),l)
  assert.equal(out.q5.y,477,'Day03 Q3顶477离手写带465共12')
})

test('04:51点验续修：Q8间隙8/期末Q7单行扩32/Day03间隙10', async () => {
  const { applyPassageBoxPolicy } = await import('../server/services/questionBoxMeasure.js')
  const mk=(tops,contents)=>{const list=tops.map((t,i)=>({id:'q'+i,content:contents[i]}));const boxes=Object.fromEntries(list.map((q,i)=>[q.id,{y:tops[i][0],height:tops[i][1]-tops[i][0],left:tops[i][2]??60,right:tops[i][3]??960}]));return [list,boxes]}
  // health实数04:37：单选Q8展示864..962离C/D带859仅5画面仍含C/D
  let [l,b]=mk([[447,498],[504,555],[564,617],[622,682],[682,738],[738,800],[800,862],[864,962]],Array.from({length:8},()=>'choose ______ word'))
  let out=applyPassageBoxPolicy(structuredClone(b),l)
  assert.deepEqual([out.q4.y,out.q5.y,out.q6.y,out.q6.y+out.q6.height],[682,738,800,868],'Q5-Q7不回退(Q7下沿扩868)')
  assert.deepEqual([out.q7.y,out.q7.y+out.q7.height],[880,962],'Q8顶880离C/D带21含选项959')
  // 期末复习3 Q7 660..686收20成细线压标题行，单行保26；Q9过高仍收20
  ;[l,b]=mk([[158,224],[226,301],[305,414],[414,466],[466,583],[583,639],[660,686,60,500],[660,686,500,960],[692,774,60,500],[692,774,500,960],[780,875],[875,904],[904,930],[864,904],[875,920]],Array.from({length:15},(_,i)=>i<9?'如图 AB CD 求 ______ 的值':'计算下列各式'))
  out=applyPassageBoxPolicy(structuredClone(b),l)
  assert.deepEqual([out.q6.y,out.q6.y+out.q6.height,out.q7.y,out.q7.y+out.q7.height,out.q7.left],[660,698,660,698,515],'Q7/Q8单行扩32')
  assert.ok(out.q8.y===692&&out.q8.height<=20&&out.q9.height<=20&&out.q14.y+out.q14.height<=908,'Q9/Q10/Q15不回退')
  // Day03 Q3 473..493离手写带465共8画面仍含手写，拉10→477
  ;[l,b]=mk([[153,203],[203,285],[285,378],[407,433],[433,467],[467,493],[493,548],[548,606],[606,670],[701,832,60,480],[701,832,480,960]],Array.from({length:11},()=>'计算下列各式'))
  out=applyPassageBoxPolicy(structuredClone(b),l)
  assert.deepEqual([out.q5.y,out.q5.y+out.q5.height],[477,493],'Day03 Q3顶477')
  const again=applyPassageBoxPolicy(structuredClone(out),l)
  assert.deepEqual(l.map(q=>[again[q.id].y,again[q.id].height]),l.map(q=>[out[q.id].y,out[q.id].height]),'二次不漂移')
})

test('05:18点验续修：贴页底高框Q8间隙18顶880，过项不回退', async () => {
  const { applyPassageBoxPolicy } = await import('../server/services/questionBoxMeasure.js')
  const mk=(tops,contents)=>{const list=tops.map((t,i)=>({id:'q'+i,content:contents[i]}));const boxes=Object.fromEntries(list.map((q,i)=>[q.id,{y:tops[i][0],height:tops[i][1]-tops[i][0],left:tops[i][2]??60,right:tops[i][3]??960}]));return [list,boxes]}
  // health实数05:03：Q8展示870..962离C/D带835..859共11画面仍含C/D
  let [l,b]=mk([[447,498],[504,555],[564,617],[622,682],[682,738],[738,800],[800,862],[870,962]],Array.from({length:8},()=>'choose ______ word'))
  let out=applyPassageBoxPolicy(structuredClone(b),l)
  assert.deepEqual([out.q4.y,out.q5.y,out.q6.y,out.q6.y+out.q6.height],[682,738,800,868],'Q5-Q7不回退(Q7下沿扩868)')
  assert.deepEqual([out.q7.y,out.q7.y+out.q7.height],[880,962],'Q8顶880离C/D带21含选项959')
  const again=applyPassageBoxPolicy(structuredClone(out),l)
  assert.deepEqual(l.map(q=>[again[q.id].y,again[q.id].height]),l.map(q=>[out[q.id].y,out[q.id].height]),'二次不漂移')
  // 过项回归：期末复习3 Q7/Q8/Q9/Q10/Q15、Day03 Q3
  ;[l,b]=mk([[158,224],[226,301],[305,414],[414,466],[466,583],[583,639],[660,686,60,500],[660,686,500,960],[692,774,60,500],[692,774,500,960],[780,875],[875,904],[904,930],[864,904],[875,920]],Array.from({length:15},(_,i)=>i<9?'如图 AB CD 求 ______ 的值':'计算下列各式'))
  out=applyPassageBoxPolicy(structuredClone(b),l)
  assert.deepEqual([out.q6.y,out.q6.y+out.q6.height,out.q7.left],[660,698,515],'期末Q7/Q8不回退')
  assert.ok(out.q8.y===692&&out.q9.y===692&&out.q14.y+out.q14.height<=908,'期末Q9/Q10/Q15不回退')
  ;[l,b]=mk([[153,203],[203,285],[285,378],[407,433],[433,467],[467,493],[493,548],[548,606],[606,670],[701,832,60,480],[701,832,480,960]],Array.from({length:11},()=>'计算下列各式'))
  out=applyPassageBoxPolicy(structuredClone(b),l)
  assert.equal(out.q5.y,477,'Day03 Q3不回退')
})

test('部分缺失卷：无题页走子集量法，有题页按页量不回退', async () => {
  const { shouldSubsetMeasure } = await import('../server/services/questionBoxMeasure.js')
  // 全挂第1页恒子集
  assert.equal(shouldSubsetMeasure({ kind: 'page-data-all-first', pageNumber: 1, pageQuestionCount: 30, maxQuestionPage: 1 }), true)
  // 部分缺失：4页图题只挂到第2页，第3/4页无题挂 -> 子集（不再报无题）
  assert.equal(shouldSubsetMeasure({ kind: 'page-data-partial', pageNumber: 3, pageQuestionCount: 0, maxQuestionPage: 2 }), true)
  assert.equal(shouldSubsetMeasure({ kind: 'page-data-partial', pageNumber: 4, pageQuestionCount: 0, maxQuestionPage: 2 }), true)
  // 部分缺失有题挂的页按页量，保已验口径
  assert.equal(shouldSubsetMeasure({ kind: 'page-data-partial', pageNumber: 2, pageQuestionCount: 4, maxQuestionPage: 2 }), false)
  assert.equal(shouldSubsetMeasure({ kind: 'page-data-partial', pageNumber: 1, pageQuestionCount: 2, maxQuestionPage: 2 }), false)
  // 规整/重练/语篇类不走子集，哪怕本页无题（真无题终局）
  assert.equal(shouldSubsetMeasure({ kind: 'regular-single-column', pageNumber: 3, pageQuestionCount: 0, maxQuestionPage: 3 }), false)
  assert.equal(shouldSubsetMeasure({ kind: 'retry-paper', pageNumber: 2, pageQuestionCount: 0, maxQuestionPage: 1 }), false)
  assert.equal(shouldSubsetMeasure({ kind: 'passage-cloze-options', pageNumber: 2, pageQuestionCount: 0, maxQuestionPage: 1 }), false)
})

test('分类诊断计数：审计清扫含主类/形态/子集覆盖/部分空页且只给计数', async () => {
  const src = await (await import('node:fs/promises')).readFile(new URL('../server/services/pageNumberAuditSweep.js', import.meta.url), 'utf8')
  for (const k of ['classCounts', 'subsetBoxCoverage', 'partialEmptyPages', 'tightOptions', 'passageCloze', 'fullyBoxed', 'partlyBoxed', 'unboxed']) {
    assert.ok(src.includes(k), k)
  }
  // health 免登录：诊断不得带学生/卷名/完整任务id；卷号只许 left(id,8)
  // 前缀样本（2027-01-02 与 orphanSamples 同口径，供逐卷点验定位）
  assert.ok(!/student|task_name|task_id AS|t\.id AS/.test(src.replace(/q\.task_id|sb\.id|tp\.id/g, '')), '只给计数+前缀')
  assert.ok(src.includes("left(c.id::text, 8)"), '样本只带卷号前缀')
  assert.ok(!/'task',\s*c\.id::text/.test(src), '不得下发完整卷号')
  const idx = await (await import('node:fs/promises')).readFile(new URL('../server/index.js', import.meta.url), 'utf8')
  assert.ok(idx.includes('shouldSubsetMeasure'), '量框入口须用子集判定（含部分缺失无题页）')
})

test('08:06点验续修：Q8顶不切题干带/页眉框与右半框成品闸', async () => {
  const { applyPassageBoxPolicy, validateFinalBoxes } = await import('../server/services/questionBoxMeasure.js')
  const list = [5,6,7,8].map(n=>({id:'q'+n,question_number:n,content:'choose ______ word A. one B. two C. three D. four'}))
  const boxes = { q5:{x:60,y:682,width:900,height:56,left:60,right:960}, q6:{x:60,y:738,width:900,height:62,left:60,right:960}, q7:{x:60,y:800,width:900,height:62,left:60,right:960}, q8:{x:60,y:864,width:900,height:98,left:60,right:960} }
  const bands = [{top:799,bottom:826},{top:835,bottom:859},{top:867,bottom:923},{top:931,bottom:959}]
  const out = applyPassageBoxPolicy(structuredClone(boxes), list, bands)
  assert.ok(out.q7.y+out.q7.height>=859,'Q7下沿含C/D带')
  assert.equal(out.q8.y,880,'Q8顶880离C/D带（865画面读作含C/D，08:41改回）')
  assert.ok(out.q8.y+out.q8.height>=959,'Q8含自身选项')
  const m = [{id:'a',question_number:7},{id:'b',question_number:22}]
  assert.equal(validateFinalBoxes({a:{x:60,y:30,width:900,height:40,left:60,right:960}}, m).ok,false,'页眉框拦')
  // 2027-01-01勾股卷第2页：首题真贴页顶（段顶28/锚点40/框高212）不许整批作废；
  // 无锚点、锚点远在下方（真页眉框）、非首题贴顶仍拦。
  const topList = [6,7].map(n=>({id:'q'+n,question_number:n}))
  const topBoxes = { q6:{x:60,y:28,width:900,height:212,left:60,right:960}, q7:{x:60,y:240,width:900,height:70,left:60,right:960} }
  assert.equal(validateFinalBoxes(topBoxes, topList, { anchorYs:{ q6:40, q7:260 } }).ok,true,'首题贴页顶+锚点证据豁免')
  assert.equal(validateFinalBoxes(topBoxes, topList).ok,false,'无锚点证据仍拦')
  assert.equal(validateFinalBoxes(topBoxes, topList, { anchorYs:{ q6:300, q7:260 } }).ok,false,'锚点远在下方=真页眉框仍拦')
  assert.equal(validateFinalBoxes({ q6:{x:60,y:100,width:900,height:140,left:60,right:960}, q7:{x:60,y:28,width:900,height:212,left:60,right:960} }, topList, { anchorYs:{ q6:150, q7:40 } }).ok,false,'非首题贴顶仍拦')
  // 2027-01-01勾股卷第2页全形态回放：数学填空+解答混合页误判单选页，
  // 吸附曾把Q8顶310→423、Q9框110→38、Q10顶750→935落页脚整批作废；
  // 修后框位保留平铺形态，只剩空白作答区墨迹覆盖残留（可降级共识出框）。
  const { scoreMeasureBoxes } = await import('../server/services/questionBoxMeasure.js')
  const contents = ['在△ABC中，∠C=90°，AC=3，BC=4，则AB=____','若直角三角形两直角边为6、8，则斜边为____','在△DEF中，DE=5，EF=12，DF=13，则∠E=____度','如图，AC=8，求BN的长','求证：△ABN≌△CBN','如图，在△ABC中，AB=AC，D为BC中点，求证AD⊥BC']
  const mList = [6,7,8,9,9,10].map((n,i)=>({id:'m'+i,question_number:n,content:contents[i]}))
  const segs = [[30,240],[240,310],[310,420],[460,570],[570,750],[750,980]]
  const mBoxes = Object.fromEntries(mList.map((q,i)=>[q.id,{x:60,y:segs[i][0],width:900,height:segs[i][1]-segs[i][0],left:60,right:960}]))
  const anchorsY = [40,260,470,680,760,900], ah = [100,120,130,null,null,100]
  const anchorBoxes = Object.fromEntries(mList.map((q,i)=>[q.id,{y:anchorsY[i],left:80,right:980,center:530,height:ah[i]}]))
  const mBands = [[0,79],[244,266],[426,441],[467,484],[486,503],[505,522],[531,602],[606,619],[630,677],[687,690],[938,981],[983,1000]].map(([top,bottom])=>({top,bottom}))
  const scored = scoreMeasureBoxes(structuredClone(mBoxes), mList, anchorBoxes, mBands, {})
  assert.ok(!/落页脚|落页眉/.test(scored.error || ''), `不得再被页眉/页脚闸整批作废，实得${scored.error}`)
  assert.equal(scored.boxes.m5.y, 750, 'Q10顶保留750不落页脚')
  assert.equal(scored.boxes.m2.y, 310, 'Q8顶保留310不被吸附下移')
  assert.ok(scored.boxes.m3.height >= 80 && scored.boxes.m4.height >= 150, 'Q9两问框不被吸附收窄')
  // 单测部分框（残留全弱检出）+后续测失败：降级采用出框，不整页无框
  const { measureBestOf } = await import('../server/services/questionBoxMeasure.js')
  let calls = 0
  const best = await measureBestOf({
    list: mList, anchorBoxes, maxRuns: 4,
    measureFn: async () => (++calls === 1
      ? { boxes: structuredClone(mBoxes), bands: mBands, stemHits: 5, stemReported: 6 }
      : { boxes: {}, error: '通道失败' }),
  })
  assert.equal(best.degradedPartialAccepted, true, `单测弱残留应降级出框，实得${best.error}`)
  assert.equal(best.boxes.m5.y, 750)
  assert.equal(validateFinalBoxes({b:{x:500,y:300,width:460,height:60,left:500,right:960}}, m).ok,false,'无伙伴右半框拦')
  const pair=[{id:'a',question_number:7},{id:'b',question_number:8}]
  assert.equal(validateFinalBoxes({a:{x:60,y:300,width:440,height:26,left:60,right:500},b:{x:515,y:300,width:445,height:26,left:515,right:960}}, pair).ok,true,'真并排右栏不误伤')
})

test('08:41点验续修：陈IV/V切段/右半整宽/页眉下移/全宽填空收高/Q8顶880', async () => {
  const { applyPassageBoxPolicy } = await import('../server/services/questionBoxMeasure.js')
  // 陈p2 health实数：IV编号14-21顶280..565，V未编号22-28顶622..869，旧整段216..919罩V/VI
  const chenList=[14,15,16,17,18,19,20,21].map(n=>({id:'q'+n,question_number:n,content:`passage __${n}__ word word word word`}))
    .concat([22,23,24,25,26,27,28].map(n=>({id:'q'+n,question_number:n,content:'complete sentence ______ word word word word'})))
  const chenTops=[280,323,323,368,490,490,522,565,622,622,622,622,659,808,869]
  const chenBoxes=Object.fromEntries(chenList.map((q,i)=>[q.id,{x:60,y:chenTops[i],width:900,height:30,left:60,right:960}]))
  const cOut=applyPassageBoxPolicy(structuredClone(chenBoxes),chenList)
  assert.ok(cOut.q14.y+cOut.q14.height<622,`IV整段不得罩V实得下沿${cOut.q14.y+cOut.q14.height}`)
  assert.notEqual(cOut.q22.y,cOut.q14.y,'V独立段')
  // 周末卷15 Q7页眉框60..201 + Q22右半框；期末Q9全宽填空高框罩下一行
  const mList=[{id:'a',question_number:7,content:'计算 ______'},{id:'b',question_number:8,content:'计算 ______'},{id:'c',question_number:22,content:'计算下列各式'},{id:'d',question_number:9,content:'填空 ______'},{id:'e',question_number:10,content:'填空 ______'},{id:'f',question_number:11,content:'计算'}]
  const mBoxes={a:{x:60,y:60,width:900,height:141,left:60,right:960},b:{x:60,y:201,width:900,height:74,left:60,right:960},c:{x:500,y:300,width:460,height:80,left:500,right:960},d:{x:60,y:692,width:900,height:82,left:60,right:960},e:{x:60,y:692,width:900,height:82,left:60,right:960},f:{x:60,y:780,width:900,height:60,left:60,right:960}}
  // 并排对须同顶不同左：d/e同顶全宽不算，另加左栏伙伴用c改同顶? 用独立页验全宽收高
  const bands=[{top:41,bottom:58},{top:75,bottom:92},{top:109,bottom:199}]
  const mOut=applyPassageBoxPolicy(structuredClone(mBoxes),mList,bands)
  assert.ok(mOut.a.y>=72,`Q7上沿下移出页眉实得${mOut.a.y}`)
  assert.equal(mOut.c.left,60,'Q22右半整宽含22.计算')
  const sideList=[{id:'l',question_number:7,content:'填空 ______'},{id:'r',question_number:8,content:'填空 ______'},{id:'n9',question_number:9,content:'填空 ______'},{id:'n11',question_number:11,content:'计算'}]
  const sideBoxes={l:{x:60,y:660,width:440,height:26,left:60,right:500},r:{x:515,y:660,width:445,height:26,left:515,right:960},n9:{x:60,y:692,width:900,height:82,left:60,right:960},n11:{x:60,y:780,width:900,height:60,left:60,right:960}}
  const sOut=applyPassageBoxPolicy(structuredClone(sideBoxes),sideList)
  assert.equal(sOut.n9.height,26,'全宽填空高框收26不罩Q11')
  // Q8顶880（865画面读作含C/D）
  const s8List=[5,6,7,8].map(n=>({id:'s'+n,question_number:n,content:'choose ______ word A. one B. two'}))
  const s8Boxes={s5:{x:60,y:682,width:900,height:56,left:60,right:960},s6:{x:60,y:738,width:900,height:62,left:60,right:960},s7:{x:60,y:800,width:900,height:62,left:60,right:960},s8:{x:60,y:864,width:900,height:98,left:60,right:960}}
  const s8Out=applyPassageBoxPolicy(structuredClone(s8Boxes),s8List,[{top:835,bottom:859},{top:867,bottom:923},{top:931,bottom:959}])
  assert.equal(s8Out.s8.y,880,'Q8顶880离C/D带')
  assert.ok(s8Out.s8.y+s8Out.s8.height>=959,'Q8含自身选项')
})

test('08:47点验续修：完形篇内122不切/并排行高/单选Q7下沿/降级页眉闸', async () => {
  const { applyPassageBoxPolicy, validateFinalBoxes } = await import('../server/services/questionBoxMeasure.js')
  // 陈IV tops含篇内空距122（368→490），V形态变空距57：IV整段、V独立
  const chenList=[14,15,16,17,18,19,20,21].map(n=>({id:'q'+n,question_number:n,content:`passage __${n}__ word word word word`}))
    .concat([22,23,24,25,26,27,28].map(n=>({id:'q'+n,question_number:n,content:'complete sentence ______ word word word word'})))
  const chenTops=[280,323,323,368,490,490,522,565,622,622,622,622,659,808,869]
  const chenBoxes=Object.fromEntries(chenList.map((q,i)=>[q.id,{x:60,y:chenTops[i],width:900,height:30,left:60,right:960}]))
  const cOut=applyPassageBoxPolicy(structuredClone(chenBoxes),chenList)
  assert.equal(cOut.q14.y,cOut.q21.y,'IV篇内122不切整段')
  assert.ok(cOut.q14.y+cOut.q14.height<622,'IV不罩V')
  assert.notEqual(cOut.q22.y,cOut.q14.y,'V独立段')
  // 期末复习3 health实数：Q7/Q8 660..686半栏、Q9/Q10 692..780半栏填空
  const mList=[7,8,9,10,11].map(n=>({id:'m'+n,question_number:n,content:'填空 ______ 计算'}))
  const mBoxes={m7:{x:60,y:660,width:440,height:26,left:60,right:500},m8:{x:515,y:660,width:445,height:26,left:515,right:960},m9:{x:60,y:692,width:440,height:88,left:60,right:500},m10:{x:515,y:692,width:445,height:88,left:515,right:960},m11:{x:60,y:864,width:900,height:40,left:60,right:960}}
  const mOut=applyPassageBoxPolicy(structuredClone(mBoxes),mList)
  assert.equal(mOut.m7.height,38,'Q7扩32含题干+6含手写不细条')
  assert.equal(mOut.m9.height,26,'Q9收26不罩下一行')
  assert.equal(mOut.m10.height,26,'Q10收26不罩下一行')
  // a279单选 Q7 560..845截C/D、Q8 845..920
  const sList=[5,6,7,8].map(n=>({id:'s'+n,question_number:n,content:'choose ______ word A. one B. two C. three D. four'}))
  const sBoxes={s5:{x:60,y:453,width:900,height:82,left:60,right:960},s6:{x:60,y:535,width:900,height:25,left:60,right:960},s7:{x:60,y:560,width:900,height:285,left:60,right:960},s8:{x:60,y:845,width:900,height:75,left:60,right:960}}
  const sOut=applyPassageBoxPolicy(structuredClone(sBoxes),sList)
  assert.ok(sOut.s7.y+sOut.s7.height>=859,'Q7下沿含C/D带')
  assert.equal(sOut.s8.y,880,'Q8顶880离C/D含自身选项')
  assert.ok(sOut.s8.y+sOut.s8.height>=917,'Q8含自身选项')
  // 降级历史框页眉闸豁免、塌缩仍拦
  assert.equal(validateFinalBoxes({a:{x:60,y:38,width:900,height:77,left:60,right:960}},[{id:'a',question_number:10}],{allowHeaderRightHalf:true}).ok,true)
  assert.equal(validateFinalBoxes({a:{x:60,y:38,width:900,height:10,left:60,right:960}},[{id:'a',question_number:10}],{allowHeaderRightHalf:true}).ok,false)
})

test('09:10点验续修：陈完形顶含说明词框/单选Q7下沿扩868/前端二次秒出缓存', async () => {
  const { applyPassageBoxPolicy } = await import('../server/services/questionBoxMeasure.js')
  const chenList=[14,15,16,17,18,19,20,21].map(n=>({id:'q'+n,question_number:n,content:`passage __${n}__ word word word word`}))
    .concat([22,23,24,25,26,27,28].map(n=>({id:'q'+n,question_number:n,content:'complete sentence ______ word word word word'})))
  const chenTops=[280,323,323,368,490,490,522,565,622,622,622,622,659,808,869]
  const chenBoxes=Object.fromEntries(chenList.map((q,i)=>[q.id,{x:60,y:chenTops[i],width:900,height:30,left:60,right:960}]))
  const cOut=applyPassageBoxPolicy(structuredClone(chenBoxes),chenList)
  assert.ok(cOut.q14.y<=154,`IV顶须含说明/词框带154..235实得${cOut.q14.y}`)
  assert.ok(cOut.q14.y+cOut.q14.height<622,'IV不罩V')
  assert.ok(cOut.q22.y>=600,'V顶不被首段扩顶罩入')
  const sList=[5,6,7,8].map(n=>({id:'s'+n,question_number:n,content:'choose ______ word A. one B. two C. three D. four'}))
  const sBoxes={s5:{x:60,y:682,width:900,height:56,left:60,right:960},s6:{x:60,y:738,width:900,height:62,left:60,right:960},s7:{x:60,y:800,width:900,height:62,left:60,right:960},s8:{x:60,y:880,width:900,height:82,left:60,right:960}}
  const sOut=applyPassageBoxPolicy(structuredClone(sBoxes),sList)
  assert.equal(sOut.s7.y+sOut.s7.height,868,'Q7下沿扩868含稳C/D带859')
  assert.equal(sOut.s8.y,880,'Q8顶880不动')
  const again=applyPassageBoxPolicy(structuredClone(sOut),sList)
  assert.deepEqual([again.s7.y+again.s7.height,again.s8.y],[868,880],'二次不漂移')
  const fs=await import('node:fs')
  const store=fs.readFileSync(new URL('../src/workbench/stores/reviewStore.js',import.meta.url),'utf8')
  assert.ok(store.includes('refineBoxCache.has(key)'),'前端二次打开走同会话框缓存')
})

test('09:27点验续修：陈说明首行/U6词框带纳入整段/期末Q7Q15下沿含手写', async () => {
  const { applyPassageBoxPolicy } = await import('../server/services/questionBoxMeasure.js')
  const chenList=[14,15,16,17,18,19,20,21].map(n=>({id:'q'+n,question_number:n,content:`passage __${n}__ word word word word`}))
    .concat([22,23,24,25,26,27,28].map(n=>({id:'q'+n,question_number:n,content:'complete sentence ______ word word word word'})))
  const chenTops=[280,323,323,368,490,490,522,565,622,622,622,622,659,808,869]
  const chenBoxes=Object.fromEntries(chenList.map((q,i)=>[q.id,{x:60,y:chenTops[i],width:900,height:30,left:60,right:960}]))
  const chenBands=[{top:60,bottom:103},{top:105,bottom:143},{top:154,bottom:235},{top:240,bottom:605}]
  const cOut=applyPassageBoxPolicy(structuredClone(chenBoxes),chenList,chenBands)
  assert.ok(cOut.q14.y<=105,`IV顶须含英文说明首行105..143实得${cOut.q14.y}`)
  assert.ok(cOut.q14.y>103,`IV顶不压上一大题选项带60..103底边实得${cOut.q14.y}`)
  assert.ok(cOut.q14.y+cOut.q14.height<622,'IV不罩V')
  assert.equal(cOut.q14.right,985,'右沿扩985不切词尾')
  assert.equal(cOut.q14.left,40,'左沿扩40不切手写题号')
  // U6: I段1-10顶164..425，II段11-14顶778..847，词框带657..747在II顶744外
  const uList=[1,2,3,4,5,6,7,8,9,10].map(n=>({id:'u'+n,question_number:n,content:`passage __${n}__ word word word word`}))
    .concat([11,12,13,14].map(n=>({id:'u'+n,question_number:n,content:'choose word ______ word word word word'})))
  const uTops=[164,186,209,237,237,256,307,346,376,425,778,801,824,847]
  const uBoxes=Object.fromEntries(uList.map((q,i)=>[q.id,{x:60,y:uTops[i],width:900,height:23,left:60,right:960}]))
  const uOut=applyPassageBoxPolicy(structuredClone(uBoxes),uList,[{top:69,bottom:128},{top:143,bottom:445},{top:657,bottom:747},{top:778,bottom:870}])
  assert.ok(uOut.u11.y<=657,`II顶须含说明词框带657..747实得${uOut.u11.y}`)
  assert.ok(uOut.u1.y>=100,'I顶不罩页眉')
  assert.ok(uOut.u1.y+uOut.u1.height<uOut.u11.y,'I不罩II')
  // 期末复习3 health实数 Q7/Q8 660..692 Q9/Q10 692..718 Q15 884..904
  const mList=[7,8,9,10,15].map(n=>({id:'m'+n,question_number:n,content:'填空 ______ 计算'}))
  const mBoxes={m7:{x:60,y:660,width:440,height:32,left:60,right:500},m8:{x:515,y:660,width:445,height:32,left:515,right:960},m9:{x:60,y:692,width:440,height:26,left:60,right:500},m10:{x:515,y:692,width:445,height:26,left:515,right:960},m15:{x:60,y:884,width:900,height:20,left:60,right:960}}
  const mOut=applyPassageBoxPolicy(structuredClone(mBoxes),mList)
  assert.equal(mOut.m7.y+mOut.m7.height,698,'Q7下沿扩698含手写上部')
  assert.equal(mOut.m9.height,26,'Q9不回退罩下一行')
  assert.equal(mOut.m15.y+mOut.m15.height,908,'Q15下沿扩908含手写不含页脚')
  const again=applyPassageBoxPolicy(structuredClone(mOut),mList)
  assert.deepEqual([again.m7.y+again.m7.height,again.m15.y+again.m15.height],[698,908],'二次不漂移')
})
