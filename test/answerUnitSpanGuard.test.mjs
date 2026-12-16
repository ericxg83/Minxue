// 回归测试：单元题号上界闸（2026-10-10「第十八章 实数」假红叉事故）
//
// 事故背景（任务 a7c984ac「第 20 章 二次根式 · 数学」）：
//   卷面第 1 页 13 道题（题号 7~19），标题被 OCR 读成「第十八章 实数」
//   （实际内容全是二次根式，属第 20 章）。答案册 abf39957「八上数学_上海作业」
//   有 52 个单元，同一题号横跨几十个单元 —— 覆盖率判据在题 7~19 上有 15 个
//   单元都能"命中 7~9 题"，无法区分。
//   结果第 1 页被锚到 `20.2(4)`（二次根式的运算(4)），而该单元答案池题号
//   **只到 15**：
//     · 题 16/17/19 查不到键 → 走「答案库无匹配」→ 报「缺少参考答案，无法自动判定」
//       （老师看到的就是"这份试卷有多处没有参考答案"）；
//     · 题 7/11/12/13 查到了键，但那是**另一套卷**的答案：
//         卷面题11「化简 √(12y²/x⁴)」→ 池给 `x=√3/15`，真答案 `2√3y/x²`
//         卷面题12「化简 √(36a²b)」→ 池给 `x>5+√10`，真答案 `-6a√b`
//         卷面题13「计算 (√3-1)/(√3+1)」→ 池给 `-√15/15`，真答案 `2-√3`
//       ⇒ 3 道学生**答对了**的题被判错（假红叉），且 UI 上参考答案有内容、
//         置信度 0.95，老师完全看不出异常。
//   同任务第 2 页（题 20~24）却正确锚到了「第20章测试(一)」—— 两页本属同一单元。
//
// 修复：题号上界越界的单元不是本页的单元。凡是按"覆盖率/答案指纹"竞选单元的
//   通道，一律先过 unitQuestionSpan 的上界检查。
//
// 本测试锁定：
//   ① 上界越界的单元必须被排除，即便它的答案指纹命中数最高；
//   ② 上界够用的单元必须能被正常选中（不许把闸写成"全部拒绝"）；
//   ③ 越界排除不得误伤"题号范围本来就小于本页"的合法场景 ——
//     单元池上界 ≥ 本页最大题号时才需要排除，单元池上界恰好等于本页最大题号必须放行。
//
// ── 2026-12-16 口径变更（锁迁移，闸本身未动）──────────────────────────────
// 原锁经 searchUnitByStudentAnswers（学生答案指纹反推）实测上界闸；该通道已于
// b12bed3 有意停用：searchByAnswerFingerprint 无条件 return null —— 拿学生答案
// 反找参考答案再判分是循环判对（学生写错的答案恰与同单元另一题答案相似即判对），
// 违反答案准确性底线，⛔ 切勿为让本锁变绿而复活指纹反推。
// 现改：① 指纹通道恒 null（停用锁，防复活）；② 上界闸改锁到仍存活的
// 结构指纹通道（pickAnswerUnit → inferUnitByStructureFingerprint，题号+小题
// 结构反查，不看学生答案）做行为实测；③ 覆盖率兜底通道的上界闸做源码锁。
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pickAnswerUnit, searchByAnswerFingerprint, searchUnitByStudentAnswers } from '../server/worker.js'

const WORKER_SRC = readFileSync(resolve(import.meta.dirname, '..', 'server/worker.js'), 'utf8')

/** 构造 answersByUnit：unitKey → section(Map) → qKey → row */
const buildAnswersByUnit = (spec) => {
  const map = new Map()
  for (const [unitKey, rows] of Object.entries(spec)) {
    const sec = new Map()
    const qMap = new Map()
    for (const [qKey, answer] of Object.entries(rows)) qMap.set(qKey, { answer })
    sec.set('(null)', qMap)
    map.set(unitKey, sec)
  }
  return map
}

/** 事故现场页形：题 7~19，其中 7、11 带小题（结构指纹需要 ≥2 道多小题题） */
const PAGE_QUESTIONS = [
  { question_number: 7, sub_no: '1', question_type: 'answer', content: '计算', student_answer: '' },
  { question_number: 7, sub_no: '2', question_type: 'answer', content: '计算', student_answer: '' },
  { question_number: 11, sub_no: '1', question_type: 'answer', content: '计算', student_answer: '' },
  { question_number: 11, sub_no: '2', question_type: 'answer', content: '计算', student_answer: '' },
  { question_number: 12, question_type: 'answer', content: '计算', student_answer: '' },
  { question_number: 13, question_type: 'answer', content: '计算', student_answer: '' },
  { question_number: 19, question_type: 'answer', content: '计算', student_answer: '' },
]

// 结构与本页完全吻合（7/11 双小题 + 12/13），只是题号上界不同
const structRows = (maxKey) => ({
  '7|1': 'a', '7|2': 'b', '11|1': 'c', '11|2': 'd', '12|': 'e', '13|': 'f', [maxKey]: 'g',
})
// 上界够大但结构不符（无小题拆分）—— 结构指纹通道的陪跑候选，
// 保证 answersByUnit.size > 1（单单元会走直返捷径，测不到闸）
const dummyRows = { '7|': 'a', '11|': 'b', '12|': 'c', '13|': 'd', '19|': 'e', '26|': 'f' }

const pick = (abu) => pickAnswerUnit(abu, null, PAGE_QUESTIONS, null, null, null, null)

test('题号上界越界的单元不得被选为本页单元（事故核心回归，结构指纹通道）', () => {
  // `20.2(4)`：结构与本页吻合、覆盖率 4/5，但题号只到 15，装不下题 19
  const abu = buildAnswersByUnit({
    '20.2(4)': structRows('15|'),
    // 正确答案所在单元：题号到 19，装得下整页
    '第20章测试(一)': structRows('19|'),
  })
  assert.equal(pick(abu), '第20章测试(一)',
    '题 7~19 的页绝不能被题号只到 15 的 20.2(4) 抢走 —— 那会让答对的题被判错')

  // 判别性场景：合法单元不在场时，越界单元也不得被将就采用
  //（无上界闸时它会以结构吻合 + 覆盖率 0.8 被选中 ⇒ 本断言能验红闸的缺失）
  const abuNoLegal = buildAnswersByUnit({
    '20.2(4)': structRows('15|'),
    '无关单元': dummyRows,
  })
  assert.equal(pick(abuNoLegal), null,
    '只有越界候选时必须弃权转人工，绝不硬挑装不下整页的单元')
})

test('上界恰好等于本页最大题号时必须放行（不许把闸写成"全部拒绝"）', () => {
  const abu = buildAnswersByUnit({
    '刚好到19': structRows('19|'),
    '无关单元': dummyRows,
  })
  assert.equal(pick(abu), '刚好到19',
    '上界 == 本页最大题号(19) 是合法的，必须能被结构指纹选中')

  const abu18 = buildAnswersByUnit({
    '只到18': structRows('18|'),
    '无关单元': dummyRows,
  })
  assert.equal(pick(abu18), null,
    '上界 18 < 19 即越界：结构再吻合也不得采用')
})

test('全部候选都越界时返回 null（交回待审，绝不静默错挂）', () => {
  const abu = buildAnswersByUnit({
    '只到15': structRows('15|'),
    // 上界 18 同样越界，且结构更弱（无 11 的小题）—— 无闸时只到15 会胜出
    '只到18': { '7|1': 'a', '7|2': 'b', '18|': 'g' },
  })
  assert.equal(pick(abu), null,
    '所有单元都装不下本页时应交回"待人工"通道，而不是硬挑一个最像的')
})

test('⛔ 答案指纹通道已停用：恒 null，防复活（2026-12-16 停用锁）', () => {
  // 即便学生答案与答案库某行逐字全等，也不得反找参考答案（循环判对）
  const abu = buildAnswersByUnit({
    '某单元': { '7|': '-3', '11|': '2y√3/x²', '12|': '-6a√b', '13|': '2-√3', '19|': 'x=5' },
  })
  const secMap = abu.get('某单元')
  assert.equal(searchByAnswerFingerprint('2y√3/x²', 'answer', secMap, new Set()), null,
    '指纹通道已停用：学生答案全等命中也不得返回参考答案行')
  assert.equal(searchByAnswerFingerprint('-6a√b', 'fill', secMap, new Set()), null)
  // 依赖指纹的整页反推同步失效：多题全等命中也不得反推单元
  const qs = [
    { question_number: 11, question_type: 'answer', student_answer: '2y√3/x²' },
    { question_number: 12, question_type: 'answer', student_answer: '-6a√b' },
    { question_number: 13, question_type: 'answer', student_answer: '2-√3' },
  ]
  assert.equal(searchUnitByStudentAnswers(qs, abu, null), null,
    'searchUnitByStudentAnswers 依赖已停用的指纹通道，必须恒 null（单元定位走标题/结构指纹）')
})

test('覆盖率兜底通道的上界闸仍在位（源码锁，2026-12-16）', () => {
  const covAt = WORKER_SRC.indexOf('const covPageSpan = pageQuestionSpan(questions)')
  assert.ok(covAt > 0, '未找到覆盖率兜底的上界闸锚点')
  assert.ok(
    WORKER_SRC.slice(covAt, covAt + 300).includes('covPageSpan.max > span.max'),
    '覆盖率兜底竞选前必须先过题号上界闸（越界单元不参与竞选）')
  const fpAt = WORKER_SRC.indexOf('const fpPageMax')
  assert.ok(fpAt > 0, '未找到结构指纹的上界闸锚点')
  assert.ok(
    WORKER_SRC.slice(fpAt, fpAt + 300).includes('fpPageMax > span.max'),
    '结构指纹竞选前必须先过题号上界闸')
})
