/**
 * 普通量框题干核对闸（2026-12-26 陆晨曦12/23英语卷实锤）：
 * Q1框只罩题干漏选项、Q2框罩Q1选项行、Q3框罩Q2题干——段整体上移一行，
 * 而答案行锚点与框同源错位，锚点闸/框序闸全放行并入缓存。
 * 子集模式已有 stem_head 核对，普通模式此前没有：模型逐段报段首题干原文，
 * 与清单该题题干对不上（尤其整批对上上一题）= 段题错位，作废重试。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { validateMeasureSegments } from '../server/services/questionBoxMeasure.js'

const list = [
  { id: 'q1', content: 'Would you mind ___ the window please it is cold outside' },
  { id: 'q2', content: 'The farmers on the farm are busy ___ apples on the trees' },
  { id: 'q3', content: 'We should keep the window ___ so that fresh air can come in' },
  { id: 'q4', content: 'My brother enjoys playing football with his classmates after school' },
]
const seg = (no, top, stem_head) => ({ no, y_top: top, y_bottom: top + 55, x_left: 60, x_right: 960, ...(stem_head ? { stem_head } : {}) })

test('段整体上移一行：stem_head 整批对上上一题 → 作废', () => {
  const segs = [
    seg(1, 439, 'Would you mind the window please'),
    seg(2, 472, 'A to close B close C closing D closest'),
    seg(3, 497, 'The farmers on the farm are busy'),
    seg(4, 527, 'We should keep the window so that'),
  ]
  const r = validateMeasureSegments(segs, 4, list)
  assert.equal(r.ok, false)
  assert.match(r.error, /题干核对/)
})

test('stem_head 与清单题干逐段对上 → 放行', () => {
  const segs = [
    seg(1, 439, 'Would you mind the window please'),
    seg(2, 497, 'The farmers on the farm are busy'),
    seg(3, 560, 'We should keep the window so that'),
    seg(4, 620, 'My brother enjoys playing football with'),
  ]
  assert.equal(validateMeasureSegments(segs, 4, list).ok, true)
})

test('模型全不报 stem_head（旧通道）→ 不可核，不整页作废', () => {
  const segs = [seg(1, 100), seg(2, 200), seg(3, 300), seg(4, 400)]
  assert.equal(validateMeasureSegments(segs, 4, list).ok, true)
})

test('报了 stem_head 但命中不足三分之一 → 作废重试', () => {
  const segs = [
    seg(1, 100, 'Would you mind the window please'),
    seg(2, 200, 'Choose the best answer below'),
    seg(3, 300, 'Read the passage and answer'),
    seg(4, 400, 'Complete the following sentences'),
  ]
  const r = validateMeasureSegments(segs, 4, list)
  assert.equal(r.ok, false)
  assert.match(r.error, /题干核对/)
})

test('不传清单（旧调用口径）→ 行为不变', () => {
  const segs = [seg(1, 100, 'anything here now'), seg(2, 200, 'whatever else here')]
  assert.equal(validateMeasureSegments(segs, 2).ok, true)
})

// ── 题干核对通过后锚点不得再上拉分界（2026-12-26 线上实锤续）──
// run3 原始段 [445,490][490,555]… 本是对的，答案行锚点却逐行上移
// （476/501/531…是上一行行顶），平铺 hi=下一锚点-4 把分界整行上拉，
// 成品框与改前逐数相同。stem_head 核对已证明段题配对，锚点与段冲突
// 时信段：平铺跳过锚点上下限，评分跳过锚点闸。
import { tileSequentialBoxes, scoreMeasureBoxes } from '../server/services/questionBoxMeasure.js'

const rawSegs = [[445, 490], [490, 555], [555, 615], [615, 670], [670, 730], [730, 785], [785, 885], [885, 960]]
const anchorYs = [445, 476, 501, 531, 590, 648, 710, 831]
const mkList = () => rawSegs.map((_, i) => ({ id: 'q' + (i + 1), question_number: i + 1, content: list[i % 4].content }))
const mkBoxes = () => Object.fromEntries(rawSegs.map((s, i) => ['q' + (i + 1), { x: 60, y: s[0], width: 900, height: s[1] - s[0], left: 60, right: 960 }]))
const mkAnchors = () => Object.fromEntries(anchorYs.map((y, i) => ['q' + (i + 1), { y, left: 60, right: 960, center: 510, height: 30 }]))
const bands = [[450, 471], [480, 495], [507, 525], [537, 552], [567, 582], [595, 614], [625, 640], [655, 679], [681, 702], [715, 735], [739, 762], [777, 797], [799, 826], [835, 859], [867, 923], [931, 959]].map(([top, bottom]) => ({ top, bottom }))

test('trustSegments 平铺：分界不被上移锚点整行上拉', () => {
  const out = tileSequentialBoxes(mkBoxes(), mkList(), mkAnchors(), bands, { trustSegments: true })
  // Q2 上沿应在自身题干行附近（490±15），不是 Q1 选项行 472
  assert.ok(out.q2.y >= 475, `q2.y=${out.q2.y}`)
  assert.ok(out.q3.y >= 540, `q3.y=${out.q3.y}`)
  assert.ok(out.q4.y >= 600, `q4.y=${out.q4.y}`)
})

test('trustSegments 评分：锚点闸不拒题干核对通过的框', () => {
  const r = scoreMeasureBoxes(mkBoxes(), mkList(), mkAnchors(), bands, { trustSegments: true })
  assert.equal(r.ok, true, r.error || '')
  assert.ok(r.boxes.q3.y >= 540, `q3.y=${r.boxes.q3.y}`)
})

import { stemTrustSegments } from '../server/services/questionBoxMeasure.js'
test('stemTrustSegments：题干过闸且锚点整批在段顶上方 → 信段', () => {
  assert.equal(stemTrustSegments({ stemReported: 8, stemHits: 4, boxes: mkBoxes(), list: mkList(), anchorBoxes: mkAnchors() }), true)
  // 锚点在段内（正常答案行）→ 不信段，锚点平铺照常救援
  const inside = Object.fromEntries(rawSegs.map((s, i) => ['q' + (i + 1), { y: s[0] + 20, left: 60, right: 960, center: 510, height: 30 }]))
  assert.equal(stemTrustSegments({ stemReported: 8, stemHits: 8, boxes: mkBoxes(), list: mkList(), anchorBoxes: inside }), false)
  // 题干命中不足 → 不信
  assert.equal(stemTrustSegments({ stemReported: 8, stemHits: 2, boxes: mkBoxes(), list: mkList(), anchorBoxes: mkAnchors() }), false)
})

// ── 命中率根因（2026-12-26 22:00轮复现）：提示词要求 stem_head 前20字，
// 旧核对却要6词元连续窗且≥8字：英文20字约4词元、带题号（存量题干无题号）
// 窗口=全部词元必对不上；中文6词元=6字被≥8整批跳过。一字不差也命中0。
test('英文 stem_head 按提示词报前20字带题号 → 命中放行', () => {
  const heads = ['1. Would you mind __', '2. The farmers on t', '3. We should keep th', '4. My brother enjoys']
  const segs = heads.map((h, i) => seg(i + 1, 100 + i * 60, h))
  const r = validateMeasureSegments(segs, 4, list)
  assert.equal(r.ok, true, r.error || '')
  assert.equal(r.stemHits, 4)
})

test('中文 stem_head 一字不差 → 命中放行', () => {
  const clist = [
    { id: 'c1', content: '已知二次函数图象经过点求解析式' },
    { id: 'c2', content: '如图在三角形中点为中点求证平行' },
    { id: 'c3', content: '计算下列各式的值并写出过程' },
  ]
  const segs = [
    seg(1, 100, '已知二次函数图象经过点求'),
    seg(2, 200, '如图在三角形中点为中点求'),
    seg(3, 300, '计算下列各式的值并写出过'),
  ]
  const r = validateMeasureSegments(segs, 3, clist)
  assert.equal(r.ok, true, r.error || '')
  assert.equal(r.stemHits, 3)
})

test('中文模板前缀相同但段上移一题 → 仍作废（与上一题对得更长）', () => {
  const clist = [
    { id: 'c1', content: '计算下列各式的值：根号十二加根号二十七' },
    { id: 'c2', content: '计算下列各式的值：根号十八减根号八' },
    { id: 'c3', content: '计算下列各式的值：根号五十除以根号二' },
    { id: 'c4', content: '计算下列各式的值：根号三乘以根号十二' },
  ]
  const segs = [
    seg(1, 100, '计算下列各式的值：根号十二加根号'),
    seg(2, 160, '计算下列各式的值：根号十二加根号'),
    seg(3, 220, '计算下列各式的值：根号十八减根号'),
    seg(4, 280, '计算下列各式的值：根号五十除以根'),
  ]
  const r = validateMeasureSegments(segs, 4, clist)
  assert.equal(r.ok, false)
  assert.match(r.error, /题干核对/)
})

test('单题页公式题干 stem_head 命中0 → 不整页作废（2026-12-27谭Day02第2页实锤）', () => {
  // 第2页只有印刷第6题，题干纯公式（根式化简），stem_head 与存量
  // content 的公式写法对不上命中0/1，四测确定性作废整页无框。
  // 题干核对闸防的是多段整体上移，1-2段无整批上移可查，配对由
  // 段数/框序/锚点/部分框闸兜底；报<3不走命中率闸。
  const flist = [{ id: 'f1', content: '化简：$\\sqrt{8-2\\sqrt{15}}$ 与 $\\sqrt{2-\\sqrt{3}}$' }]
  const r = validateMeasureSegments([seg(1, 120, '6. ★★☆ (1)√(8-2√15)')], 1, flist)
  assert.equal(r.ok, true, r.error || '')
  assert.equal(r.stemReported, 1)
  assert.equal(r.stemHits, 0)
  // 3段起命中率闸照常（防整批上移不放松）
  const r3 = validateMeasureSegments([
    seg(1, 100, 'Choose the best answer below'),
    seg(2, 200, 'Read the passage and answer'),
    seg(3, 300, 'Complete the following sentences'),
  ], 3, list.slice(0, 3))
  assert.equal(r3.ok, false)
  assert.match(r3.error, /题干核对/)
})
