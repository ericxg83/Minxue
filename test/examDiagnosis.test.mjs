import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  splitIntoSegments, computeRedYellow, masteryIndicators,
  poolConflicts, validateImportPaper, isDailyReviewExamName, ERROR_CODES,
} from '../server/services/examDiagnosisService.js'

// 上海期末卷典型结构：选择6 + 填空12 + 解答7 = 25 题
const paper = [
  ...Array.from({ length: 6 }, (_, i) => ({ question_no: i + 1, question_type: 'choice' })),
  ...Array.from({ length: 12 }, (_, i) => ({ question_no: i + 7, question_type: 'fill' })),
  ...Array.from({ length: 7 }, (_, i) => ({ question_no: i + 19, question_type: 'answer' })),
]

test('拆段：段1选择+前填空约10题，段2剩余填空+前2解答，段3剩余解答，原序不乱', () => {
  const [s1, s2, s3] = splitIntoSegments(paper)
  assert.equal(s1.length, 10)
  assert.deepEqual(s1.map(q => q.question_no), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10])
  assert.deepEqual(s2.map(q => q.question_no), [11, 12, 13, 14, 15, 16, 17, 18, 19, 20])
  assert.deepEqual(s3.map(q => q.question_no), [21, 22, 23, 24, 25])
})

test('拆段：填空在前的27题卷按原卷顺序连续拆10/10/7，不按题型重组', () => {
  const yangpu = [
    ...Array.from({ length: 12 }, (_, i) => ({ question_no: i + 1, question_type: 'fill' })),
    ...Array.from({ length: 6 }, (_, i) => ({ question_no: i + 13, question_type: 'choice' })),
    ...Array.from({ length: 9 }, (_, i) => ({ question_no: i + 19, question_type: 'answer' })),
  ]
  const segs = splitIntoSegments(yangpu)
  assert.deepEqual(segs.map(s => s.length), [10, 10, 7])
  assert.deepEqual(segs[0].map(q => q.question_no), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10])
  assert.deepEqual(segs[2].map(q => q.question_no), [21, 22, 23, 24, 25, 26, 27])
})

test('拆段：题型异常时三等分兜底，每段非空', () => {
  const qs = Array.from({ length: 9 }, (_, i) => ({ question_no: i + 1, question_type: 'answer' }))
  const segs = splitIntoSegments(qs)
  assert.deepEqual(segs.map(s => s.length), [3, 3, 3])
  assert.deepEqual(splitIntoSegments([]), [[], [], []])
})

test('红黄灯：丢分+旧池高频=红灯双证；全对+旧池高频=黄灯；Top2优先红灯', () => {
  const results = [
    { knowledgePoint: '二次根式', correct: false }, { knowledgePoint: '二次根式', correct: false },
    { knowledgePoint: '一元二次方程', correct: false },
    { knowledgePoint: '直角三角形', correct: true }, { knowledgePoint: '直角三角形', correct: true },
    { knowledgePoint: '实数', correct: false },
    { knowledgePoint: '未判定考点', correct: null },
  ]
  const { red, yellow, top2 } = computeRedYellow(results, { '二次根式': 9, '一元二次方程': 5, '直角三角形': 7, '实数': 1 })
  assert.deepEqual(red.map(r => r.knowledgePoint), ['二次根式', '一元二次方程'])
  assert.ok(red.every(r => r.dual))
  assert.deepEqual(yellow.map(r => r.knowledgePoint), ['直角三角形'])
  assert.deepEqual(top2.map(r => r.knowledgePoint), ['二次根式', '一元二次方程'])
})

test('红黄灯：红灯不足2个时按丢分补且标单证', () => {
  const { top2 } = computeRedYellow(
    [{ knowledgePoint: '有理数', correct: false }, { knowledgePoint: '一元一次方程', correct: false }],
    { '有理数': 4 }
  )
  assert.equal(top2.length, 2)
  assert.equal(top2[0].dual, true)
  assert.equal(top2[1].dual, false)
})

test('掌握度分源：三指标不合并，原题回访不计，样本不足明示', () => {
  const events = [
    ...Array.from({ length: 6 }, () => ({ sourceKind: 'homework', correct: true })),
    { sourceKind: 'diagnosis', correct: false }, { sourceKind: 'retest', correct: true },
    { sourceKind: 'training', correct: true }, { sourceKind: 'training', correct: true },
    { sourceKind: 'original_retry', correct: true },
    { sourceKind: 'diagnosis', correct: null },
  ]
  const m = masteryIndicators(events)
  assert.equal(m.daily.total, 6); assert.equal(m.daily.sampleEnough, true)
  assert.equal(m.exam.total, 2); assert.equal(m.exam.sampleEnough, false)
  assert.equal(m.transfer.total, 2); assert.equal(m.transfer.rate, 100)
})

test('三池隔离：同题跨池冲突，同池不冲突', () => {
  const used = [{ resourceQuestionId: 'a', pool: 'diagnosis' }, { resourceQuestionId: 'b', pool: 'training' }]
  assert.deepEqual(poolConflicts(used, ['a', 'c'], 'training'), ['a'])
  assert.deepEqual(poolConflicts(used, ['b'], 'training'), [])
})

test('导入校验：缺来源区/学年报错，解答只有结论 warning，缺答案报错', () => {
  const bad = validateImportPaper({ name: 'x', grade: '八年级', questions: [{ questionNo: 19, questionType: 'answer', content: '计算', answer: '2', knowledgePoint: '二次根式' }] })
  assert.ok(bad.errors.some(e => e.includes('来源区')))
  assert.ok(bad.warnings.some(w => w.reason.includes('推导')))
  const noAns = validateImportPaper({ name: 'x', district: '松江区', schoolYear: '2025-2026第一学期', grade: '八年级', questions: [{ questionNo: 1, questionType: 'choice', content: 'q', answer: '' }] })
  assert.ok(noAns.errors.some(e => e.includes('参考答案')))
  const ok = validateImportPaper({
    name: '松江八上期末', district: '松江区', schoolYear: '2025-2026第一学期', grade: '八年级', pool: 'diagnosis',
    questions: [{ questionNo: 19, questionType: 'answer', content: '计算√8', answer: '2√2', analysis: '√8=√(4×2)=2√2，所以结果为2√2', knowledgePoint: '二次根式' }],
  })
  assert.deepEqual(ok.errors, [])
  assert.deepEqual(ok.warnings, [])
})

test('每日复习卷命名与错因快码词表', () => {
  assert.ok(isDailyReviewExamName('期末复习 Day13'))
  assert.ok(isDailyReviewExamName('Day09 复习'))
  assert.ok(!isDailyReviewExamName('松江八上期末·诊断第1段'))
  assert.deepEqual(ERROR_CODES, ['计算', '概念', '模型审题', '推理漏解'])
})

test('合并接入锁：组卷入口读停发开关、重练选题排除冻结池', async () => {
  const { readFile } = await import('node:fs/promises')
  const index = await readFile(new URL('../server/index.js', import.meta.url), 'utf8')
  assert.ok(index.includes('dailyReviewStoppedGate'))
  assert.equal((index.match(/DAILY_REVIEW_STOPPED/g) || []).length, 2)
  const weakness = await readFile(new URL('../server/services/weaknessService.js', import.meta.url), 'utf8')
  assert.ok(weakness.includes("COALESCE(wq.pool_status, 'active') <> 'frozen'"))
})

test('简单路线：无新诊断页，段卷进组卷历史，Top3在原学习诊断页，三池不拦组卷', async () => {
  const { readFileSync, existsSync } = await import('node:fs')
  assert.equal(existsSync(new URL('../src/workbench/views/DiagnosisWorkbench.vue', import.meta.url)), false)
  const router = readFileSync(new URL('../src/workbench/router/index.js', import.meta.url), 'utf8')
  assert.match(router, /path: '\/diagnosis',\s*redirect:/) // 旧链接重定向原学习诊断页，不白屏、不新开页
  const weekly = readFileSync(new URL('../src/workbench/views/WeeklyReportWorkbench.vue', import.meta.url), 'utf8')
  assert.match(weekly, /弱项 Top3：先攻这三个/)
  assert.match(weekly, /挂起区/)
  const seed = readFileSync(new URL('../server/services/diagnosisPaperSeed.js', import.meta.url), 'utf8')
  assert.match(seed, /期末真卷'.*第\$\{segmentNo\}段/s)
  assert.match(seed, /GENERATED_EXAMS/)
  const route = readFileSync(new URL('../server/routes/diagnosis.js', import.meta.url), 'utf8')
  assert.doesNotMatch(route, /三池隔离：.*409/)
})

test('弱项队列：Top3+挂起最多2，排序地基>考频>丢分，0丢分不冒充', async () => {
  const { computeWeaknessRanking, weaknessQueueState, conquerTier, canAttackAllFive, semesterScopeForGrade, kpInScope } =
    await import('../server/services/examDiagnosisService.js')
  const freq = {
    '直角三角形': { count: 9, lastAt: '2026-12-20' },
    '实数': { count: 3, lastAt: '2026-12-21' },
    '二次根式': { count: 5, lastAt: '2026-12-22' },
    '一元二次方程': { count: 4, lastAt: '2026-12-23' },
    '线段与角': { count: 8, lastAt: '2026-12-24' },
    '一次函数的图象和性质': { count: 12, lastAt: '2026-12-24' },
    '相似三角形及其应用': { count: 11, lastAt: '2026-12-24' },
    '平行四边形的判定': { count: 10, lastAt: '2026-12-24' },
    '勾股定理': { count: 6, lastAt: '2026-12-24' },
  }
  // 年级写法归一化：初二/八年级/8年级 同一八上范围；范围外考点不进队列
  for (const g of ['初二', '八年级', '8年级', '8']) assert.ok(semesterScopeForGrade(g), g)
  assert.ok(kpInScope('二次根式的性质与化简', semesterScopeForGrade('初二')))
  assert.ok(kpInScope('勾股定理', semesterScopeForGrade('八年级')))
  assert.ok(!kpInScope('一次函数的图象和性质', semesterScopeForGrade('八年级')))
  const scope = semesterScopeForGrade('初二')
  const { top3, suspended, ranking } = computeWeaknessRanking([], freq, scope)
  assert.ok(ranking.every(i => !/一次函数|相似|平行四边形|线段与角/.test(i.knowledgePoint)), '范围外不入列')
  // 同数据打乱输入顺序结果一致（排序可复现，不靠插入序）
  const shuffled = Object.fromEntries(Object.entries(freq).reverse())
  const again = computeWeaknessRanking([], shuffled, scope)
  assert.deepEqual(again.ranking.map(i => i.knowledgePoint), ranking.map(i => i.knowledgePoint))
  assert.equal(top3[0].knowledgePoint, '实数') // 地基优先于考频
  assert.equal(top3.length, 3)
  assert.equal(suspended.length, 2)
  assert.ok(top3.every(i => i.lostCount === 0 && i.oldFreq >= 3 && i.source === '已有错题'))
  assert.equal(weaknessQueueState({ knowledgePoint: 'x' }, { x: { lastSetResult: 'wrong' } }).state, 'promote')
  assert.equal(weaknessQueueState({ knowledgePoint: 'x' }, { x: { testedSetsMissed: 2 } }).state, 'archived')
  assert.equal(conquerTier({ explained: true, similarNewCorrect: 2 }).tier, 'initial')
  assert.equal(conquerTier({ nextPaperCorrect: true }).tier, 'confirmed')
  assert.ok(canAttackAllFive({ remainingScoreGain: 8, clearedHomeworkDays: 4 }))
  assert.ok(!canAttackAllFive({ remainingScoreGain: 7, clearedHomeworkDays: 9 }))
})

test('段卷预览右上角同二维码、攻克文案确认版、解答留白无横线', async () => {
  const { readFileSync } = await import('node:fs')
  const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8')
  const preview = read('src/workbench/components/review/RetryPaperPreview.vue')
  assert.match(preview, /qrContent/)
  assert.match(preview, /generateQRDataUrl\(props\.qrContent/)
  assert.match(preview, /rpp-qr/)
  assert.doesNotMatch(preview, /\.rpp-ans-line \{[^}]*border-bottom/s)
  const grade = read('src/workbench/views/GradeCenterWorkbench.vue')
  assert.match(grade, /:qr-content="buildRetryTaskUrl\(previewTask\.id\)"/)
  const weekly = read('src/workbench/views/WeeklyReportWorkbench.vue')
  assert.match(weekly, /攻克标准：一次讲解 \+ 2 道同类新题独立做对 = 初步攻克；下一套真卷同类题做对 = 确认攻克/)
  assert.doesNotMatch(weekly, /连续 2 次得分率/)
  const serverPdf = read('server/services/wrongRetryPdfService.js')
  assert.doesNotMatch(serverPdf, /\.ans-line \{[^}]*border-bottom/)
})

test('学生诊断页三层UI：Top3真卡+挂起灰条+已攻克折叠，其余折叠更多诊断', async () => {
  const { readFileSync } = await import('node:fs')
  const weekly = readFileSync(new URL('../src/workbench/views/WeeklyReportWorkbench.vue', import.meta.url), 'utf8')
  assert.match(weekly, /dx-counts/) // 顶部小计数 攻克中/挂起/已确认掌握
  assert.match(weekly, /攻克中 <b>\{\{ weaknessTop3\.length \}\}/)
  assert.match(weekly, /dx-cards/) // Top3 三张真卡
  assert.match(weekly, /padStart\(2, '0'\)/) // 编号 01/02/03
  assert.match(weekly, /看错题/)
  assert.match(weekly, /继续攻克 = 三个真动作直达/) // 继续攻克改真动作：抽屉/组卷/标已讲解
  assert.match(weekly, /openKpDrawer\(item\)/)
  assert.match(weekly, /openKpRetry\(item\)/)
  assert.match(weekly, /toggleExplained\(item\)/)
  assert.match(weekly, /dx-suspended__row/) // 挂起灰底紧凑条
  assert.match(weekly, /本周期错题去向/) // 已攻克折叠底部（题数口径改名）
  assert.match(weekly, /更多诊断（走势 · 错因 · 知识点 · 重练）/) // 其余折叠
  // Top3 在折叠区之前（不与走势/错因抢首屏）
  assert.ok(weekly.indexOf('dx-top3') < weekly.indexOf('dx-more'))
  assert.match(weekly, /min-height:44px/) // 手机按钮触控高度
})

test('诊断页点验五修：范围过滤/排序稳定/看错题带考点/返回保留选人/规则确认版', async () => {
  const { readFileSync } = await import('node:fs')
  const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8')
  const weekly = read('src/workbench/views/WeeklyReportWorkbench.vue')
  assert.match(weekly, /openKpDrawer\(item\)/) // 看错题抽屉带考点，不跳档案页
  assert.match(weekly, /filterKpPendingWrong/) // 与卡上待处理同口径
  assert.match(weekly, /q\.studentId = id/) // 选人写回地址栏，返回不丢
  assert.match(weekly, /每轮只攻 Top3（排序：地基＞考频＞丢分＞可修复）/) // ? 提示确认版
  assert.doesNotMatch(weekly, /待复查|间隔复查/)
  const detail = read('src/workbench/views/StudentDetailWorkbench.vue')
  assert.match(detail, /:initial-kp="String\(route\.query\.kp/)
  const wrong = read('src/workbench/views/WrongBookCenterRedesign.vue')
  assert.match(wrong, /initialKp/)
  assert.match(wrong, /setSearchQuery\(kp0\)/)
  const store = read('src/workbench/stores/wrongBookStore.js')
  assert.match(store, /q\.knowledge_point/) // 搜索认知识点，不只题干
  const agg = read('server/services/diagnosisAggregateService.js')
  assert.match(agg, /semesterScopeForGrade\(stuRows\[0\]\?\.grade\)/)
  assert.doesNotMatch(agg, /SEMESTER_SCOPE\[/)
})

test('看错题考点精确过滤+规则文案确认版（2026-12-28 复点残留）', async () => {
  const { readFileSync } = await import('node:fs')
  const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8')
  const store = read('src/workbench/stores/wrongBookStore.js')
  assert.match(store, /kpExact/) // 精确过滤状态
  assert.match(store, /primary !== kpExact\.value/) // 完全相等，不做文本包含
  assert.match(store, /debouncedSearchQuery\.value !== kpExact\.value/) // 考点名展示不触发宽匹配
  const wrong = read('src/workbench/views/WrongBookCenterRedesign.vue')
  assert.match(wrong, /setKpExact\(kp0\)/)
  assert.match(wrong, /精确匹配 · 待处理去重，与诊断卡待处理数同一口径/) // 条数同口径
  const weekly = read('src/workbench/views/WeeklyReportWorkbench.vue')
  assert.match(weekly, /排序：地基＞考频＞丢分＞可修复/)
  assert.match(weekly, /其余最多 2 个挂起/)
  assert.match(weekly, /一次讲解 \+ 2 道同类新题独立做对 = 初步攻克；下一套真卷同类题做对 = 确认攻克/)
  assert.doesNotMatch(weekly, /连续两次做对|待复测|待复查|间隔复查/)
})
