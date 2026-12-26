/**
 * 老卷题目 page_number 全缺失/全为 1（2026-12-26 陈昊煜英语卷实锤：
 * 30 题全挂第 1 页、卷面第 1 页实际只有 Q1-Q10）时，量框清单混入不在
 * 本页的题，模型被迫给不存在的题编段、尾部塌缩落页脚，整页确定性无框。
 * 子集量框：只切本页真有的题，段号=清单序号、印刷题号逐段核对、
 * 段须为清单的连续子集，宁可无框不画错框。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { validateSubsetMeasureSegments, measureBestOf, scoreMeasureBoxes, subsetPageAlreadyCovered, subsetBoxPages } from '../server/services/questionBoxMeasure.js'

const list30 = Array.from({ length: 30 }, (_, i) => ({
  id: `q${i + 1}`, question_number: i + 1, content: `stem number ${i + 1} content here`,
}))
const seg = (no, top, bottom, printed = no) => ({ no, printed_no: printed, stem_head: `stem number ${no}`, y_top: top, y_bottom: bottom })

test('子集段：本页 Q1-Q10 连续子集、印刷题号对得上 → 放行', () => {
  const segs = Array.from({ length: 10 }, (_, i) => seg(i + 1, 60 + i * 85, 130 + i * 85))
  const r = validateSubsetMeasureSegments(segs, list30)
  assert.equal(r.ok, true)
  assert.deepEqual(r.indices, [0, 1, 2, 3, 4, 5, 6, 7, 8, 9])
})

test('子集段：第 2 页 Q11-Q20（清单中段）→ 放行', () => {
  const segs = Array.from({ length: 10 }, (_, i) => seg(11 + i, 60 + i * 85, 130 + i * 85))
  const r = validateSubsetMeasureSegments(segs, list30)
  assert.equal(r.ok, true)
  assert.equal(r.indices[0], 10)
})

test('子集段：印刷题号与清单对不上（段题错位）→ 拦下', () => {
  const segs = [seg(1, 60, 140, 1), seg(2, 150, 230, 3), seg(3, 240, 320, 4)]
  const r = validateSubsetMeasureSegments(segs, list30)
  assert.equal(r.ok, false)
  assert.match(r.error, /印刷题号/)
})

test('子集段：缺印刷题号 → 拦下（无据不配题）', () => {
  const segs = [{ no: 1, y_top: 60, y_bottom: 140 }, seg(2, 150, 230), seg(3, 240, 320)]
  assert.equal(validateSubsetMeasureSegments(segs, list30).ok, false)
})

test('子集段：跳一题但其余段题干/偏移都对 → 其余照常出框（缺口容忍）', () => {
  const segs = [seg(1, 60, 140), seg(2, 150, 230), seg(4, 240, 320)]
  const r = validateSubsetMeasureSegments(segs, list30)
  assert.equal(r.ok, true)
  assert.deepEqual(r.indices, [0, 1, 3])
})

test('子集段：塌缩/落页脚段 → 整批拦下（不剔除凑数）', () => {
  const segs = [seg(1, 60, 300), seg(2, 310, 600), seg(3, 940, 965)]
  assert.equal(validateSubsetMeasureSegments(segs, list30).ok, false)
})

test('子集段：印刷题号全越出清单且题干也对不上 → 拦下', () => {
  const segs = [31, 32, 33].map((n, i) => ({ no: i + 1, printed_no: n, stem_head: `stem number ${n}`, y_top: 60 + i * 300, y_bottom: 300 + i * 300 }))
  assert.equal(validateSubsetMeasureSegments(segs, list30).ok, false)
})

test('子集段：只有 1 段 → 拦下（证据太薄）', () => {
  assert.equal(validateSubsetMeasureSegments([seg(1, 60, 900)], list30).ok, false)
})

test('measureBestOf 子集模式：只出本页 10 题框也算合格（覆盖率按子集算）', async () => {
  const boxes = {}
  for (let i = 0; i < 10; i++) {
    boxes[`q${i + 1}`] = { x: 60, y: 60 + i * 85, width: 900, height: 75, left: 60, right: 960 }
  }
  let calls = 0
  const r = await measureBestOf({
    list: list30, subsetMode: true,
    measureFn: async () => { calls++; return { boxes: JSON.parse(JSON.stringify(boxes)) } },
  })
  assert.equal(r.error, null)
  assert.equal(Object.keys(r.boxes).length, 10)
  assert.ok(calls >= 1)
})

test('measureBestOf 非子集模式：10/30 框仍判覆盖不足（旧口径不变）', async () => {
  const boxes = {}
  for (let i = 0; i < 10; i++) {
    boxes[`q${i + 1}`] = { x: 60, y: 60 + i * 85, width: 900, height: 75, left: 60, right: 960 }
  }
  const r = await measureBestOf({
    list: list30,
    measureFn: async () => ({ boxes: JSON.parse(JSON.stringify(boxes)) }),
  })
  assert.ok(r.error)
  assert.equal(Object.keys(r.boxes).length, 0)
})

test('子集段：段号从1顺序编、印刷题号4起、题干对清单前段 → 按段号配题（印刷偏移恒定）', () => {
  const segs = Array.from({ length: 7 }, (_, i) => seg(i + 1, 60 + i * 120, 160 + i * 120, 4 + i))
  const r = validateSubsetMeasureSegments(segs, list30)
  assert.equal(r.ok, true)
  assert.deepEqual(r.indices, [0, 1, 2, 3, 4, 5, 6])
})

test('子集段：印刷题号多窗歧义且段号对不上 → 拦下', () => {
  const restart = [1, 2, 3, 1, 2, 3, 4].map((n, i) => ({ id: `r${i}`, question_number: n, content: `stem number ${i + 1} content here` }))
  const segs = [seg(1, 60, 300, 1), seg(2, 310, 600, 2), seg(3, 610, 900, 3)]
  // 段号1..3 与第一窗一致 → 放行配第一窗
  assert.deepEqual(validateSubsetMeasureSegments(segs, restart).indices, [0, 1, 2])
  const ambiguous = [seg(9, 60, 300, 1), seg(10, 310, 600, 2), seg(11, 610, 900, 3)]
  assert.equal(validateSubsetMeasureSegments(ambiguous, restart).ok, false)
})

test('measureBestOf 子集模式：同一闸门错误连犯两次早停，不四测打爆通道', async () => {
  let calls = 0
  const r = await measureBestOf({
    list: list30, subsetMode: true,
    measureFn: async () => { calls++; return { boxes: {}, error: '子集段印刷题号序列在清单中无连续窗口：模型报 4,5,6' } },
  })
  assert.equal(calls, 2)
  assert.ok(r.error)
})

test('子集段：印刷4-13、系统题号1-10错位3（线上实锤）→ 按段号+题干配清单前10题', () => {
  const list = [1,2,3,4,5,6,7,8,9,10,14,15,16].map(n => ({ id: `q${n}`, question_number: n, content: `stem number ${n} content here` }))
  const segs = Array.from({ length: 10 }, (_, i) => seg(i + 1, 40 + i * 92, 120 + i * 92, 4 + i))
  const r = validateSubsetMeasureSegments(segs, list)
  assert.equal(r.ok, true)
  // 系统题号比印刷空格号小3（提取时重编），段号+题干首行才是配题凭据
  assert.deepEqual(r.indices, [0, 1, 2, 3, 4, 5, 6, 7, 8, 9])
  assert.equal(r.sorted.length, 10)
})

test('子集段：印刷序列大半对不上清单 → 拦下', () => {
  const segs = [seg(1, 40, 200, 40), seg(2, 210, 400, 41), seg(3, 410, 600, 42), seg(4, 610, 900, 1)]
  assert.equal(validateSubsetMeasureSegments(segs, list30).ok, false)
})

test('子集段：题干首行与清单对不上（段题错配）→ 拦下', () => {
  const segs = [1, 2, 3].map(i => ({ no: i, printed_no: i, stem_head: '完全无关的文字内容啊', y_top: i * 200, y_bottom: i * 200 + 150 }))
  assert.equal(validateSubsetMeasureSegments(segs, list30).ok, false)
})

test('子集段：小页缺题干首行 → 拦下（无据不配题）', () => {
  const segs = [seg(1, 60, 300), seg(2, 310, 600), seg(3, 610, 900)]
  delete segs[0].stem_head
  assert.equal(validateSubsetMeasureSegments(segs, list30).ok, false)
})

test('子集段：大页题干命中过三分之一且为唯一最佳 → 放行（完形/选项段题干难报全，线上9/10与5/15实锤）', () => {
  const segs = Array.from({ length: 15 }, (_, i) => seg(11 + i, 30 + i * 62, 85 + i * 62, 14 + i))
  // 只有前5段报对题干句，其余报选项行（与清单题干对不上）
  for (let i = 5; i < 15; i++) segs[i].stem_head = `${14 + i}. A. option one B. option two`
  const r = validateSubsetMeasureSegments(segs, list30)
  assert.equal(r.ok, true)
  assert.deepEqual(r.indices, Array.from({ length: 15 }, (_, i) => 10 + i))
})

test('子集段：一小段塌缩（完形单行段高<18）只丢该段、其余照常配题', () => {
  const segs = Array.from({ length: 10 }, (_, i) => seg(i + 1, 40 + i * 92, 120 + i * 92))
  segs[7] = seg(8, 684, 694) // 高10塌缩
  const r = validateSubsetMeasureSegments(segs, list30)
  assert.equal(r.ok, true)
  assert.deepEqual(r.indices, [0, 1, 2, 3, 4, 5, 6, 8, 9])
})

test('子集打分不平铺：末题框不被下方选项行墨迹拉长（线上Q10框741..890罩选项实锤）', () => {
  const list = list30.slice(0, 10)
  const boxes = {}
  for (let i = 0; i < 10; i++) boxes[`q${i + 1}`] = { x: 60, y: 300 + i * 45, width: 900, height: 40, left: 60, right: 960 }
  const bands = []
  for (let y = 300; y < 920; y += 24) bands.push({ top: y, bottom: y + 18 })
  const r = scoreMeasureBoxes(JSON.parse(JSON.stringify(boxes)), list, null, bands, { skipTile: true })
  assert.equal(r.boxes.q10.y, 705)
  assert.ok(r.boxes.q10.y + r.boxes.q10.height <= 760, `末题下沿${r.boxes.q10.y + r.boxes.q10.height}被拉长`)
})

test('子集段：印刷45-50配系统28-33偏移17（2026-12-27陈昊煜卷第6页误框实锤）→ 拦下', () => {
  const list = [1,2,3,4,5,6,7,8,9,10,14,15,16,17,18,19,20,21,22,23,24,25,26,27,28,29,30,31,32,33]
    .map(n => ({ id: `q${n}`, question_number: n, content: `stem number ${n} content here` }))
  // 模型把卷面45-50题段配给清单28-33，stem_head照抄清单题干（命中），偏移恒定17
  const segs = [28,29,30,31,32,33].map((n, i) => seg(25 + i, 158 + i * 20, 179 + i * 20, 45 + i))
  segs.forEach((s, i) => { s.stem_head = `stem number ${28 + i}` })
  const r = validateSubsetMeasureSegments(segs, list)
  assert.equal(r.ok, false)
})

test('子集段：印刷39-50整段不在清单范围且题干对不上（第5页实锤）→ 本页无清单题终局', () => {
  const list = [1,2,3,4,5,6,7,8,9,10,14,15,16,17,18,19,20,21,22,23,24,25,26,27,28,29,30,31,32,33]
    .map(n => ({ id: `q${n}`, question_number: n, content: `stem number ${n} content here` }))
  const segs = Array.from({ length: 12 }, (_, i) => ({
    no: 39 + i, printed_no: 39 + i, stem_head: 'unrelated reading passage text', y_top: 60 + i * 70, y_bottom: 120 + i * 70,
  }))
  const r = validateSubsetMeasureSegments(segs, list)
  assert.equal(r.ok, false)
  assert.match(r.error, /^子集本页无清单题/)
})

test('子集跨页覆盖：整卷题已在其他页全部出框 → 本页不再量框（第4页重复配Q1-Q10实锤）', () => {
  const qs = list30
  const entries = [
    { page: 1, subsetV: 7, boxes: Object.fromEntries(qs.slice(0, 10).map(q => [q.id, {}])) },
    { page: 2, subsetV: 7, boxes: Object.fromEntries(qs.slice(10, 25).map(q => [q.id, {}])) },
    { page: 3, subsetV: 7, boxes: Object.fromEntries(qs.slice(25).map(q => [q.id, {}])) },
    // 旧版误框缓存（无 subsetV 标记）不算覆盖证据
    { page: 6, boxes: { q1: {} } },
  ]
  assert.equal(subsetPageAlreadyCovered(qs, entries, 4), true)
  assert.equal(subsetPageAlreadyCovered(qs, entries, 3), false) // 本页自己的框不算别页覆盖
  assert.equal(subsetPageAlreadyCovered(qs, entries.slice(0, 2), 4), false) // 还没全覆盖
})

test('子集框页码表：只认 subsetV=7 缓存、本页新框覆盖旧记录（点跨页题自动翻页依据）', () => {
  const entries = [
    { page: 1, subsetV: 7, boxes: { q1: {}, q2: {} } },
    { page: 2, subsetV: 7, boxes: { q11: {}, q12: {} } },
    { page: 6, boxes: { q30: {} } }, // 旧版误框不算
    { page: 3, subsetV: 6, boxes: { q26: {} } }, // 旧子集版不算
  ]
  assert.deepEqual(subsetBoxPages(entries), { q1: 1, q2: 1, q11: 2, q12: 2 })
  // 本页刚量出的框优先于缓存里同题的旧页记录
  assert.deepEqual(subsetBoxPages(entries, 3, { q11: {}, q26: {} }),
    { q1: 1, q2: 1, q11: 3, q12: 2, q26: 3 })
  assert.deepEqual(subsetBoxPages(null), {})
})
