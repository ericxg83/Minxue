import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { buildUnifiedWeakness, ratioDistribution, classWeaknessSummary } from '../server/services/diagnosisAggregateService.js'
import { semesterScopeForGrade } from '../server/services/examDiagnosisService.js'

const scope = semesterScopeForGrade('初二')
const wrong = (kp, id, extra = {}) => ({ kp, questionId: id, lifecycle: 'new', at: '2026-12-20', ...extra })

test('统一口径：pending去重与看错题列表一致，raw含已掌握重复', () => {
  const rows = [
    wrong('实数', 'q1'), wrong('实数', 'q1'), wrong('实数', 'q2'),
    wrong('实数', 'q3', { lifecycle: 'mastered' }), wrong('实数', 'q4', { isBlank: true }),
    wrong('一次函数', 'q5'), wrong('一次函数', 'q6'), wrong('一次函数', 'q7'),
  ]
  const u = buildUnifiedWeakness({ wrongRows: rows, scope })
  assert.equal(u.ranking.length, 1) // 范围外不入列
  assert.equal(u.top3[0].pendingCount, 3) // q1,q2,q4 去重待处理
  assert.equal(u.top3[0].rawCount, 5)
  assert.equal(u.top3[0].blankCount, 1)
})

test('边界：空/1个/5个弱项，Top3与挂起无交集', () => {
  assert.deepEqual(buildUnifiedWeakness({ scope }).top3, [])
  const one = buildUnifiedWeakness({ wrongRows: [wrong('实数','a'),wrong('实数','b'),wrong('实数','c')], scope })
  assert.equal(one.top3.length, 1); assert.equal(one.suspended.length, 0)
  const kps = ['实数','二次根式','一元二次方程','直角三角形','勾股定理','平方根']
  const rows = kps.flatMap((kp,i) => [0,1,2].map(j => wrong(kp, `${i}-${j}`)))
  const five = buildUnifiedWeakness({ wrongRows: rows, scope })
  assert.equal(five.top3.length, 3); assert.equal(five.suspended.length, 2)
  const overlap = five.top3.filter(t => five.suspended.some(s => s.knowledgePoint === t.knowledgePoint))
  assert.equal(overlap.length, 0)
  assert.equal(five.counts.attackingKp, 3); assert.equal(five.counts.suspendedKp, 2)
})

test('错因占比和=100，空题单列', () => {
  const d = ratioDistribution({ 计算: 1, 概念: 1, 空题未作答: 1 })
  assert.equal(d.reduce((s, r) => s + r.ratio, 0), 100)
  assert.ok(d.some(r => r.errorType === '空题未作答'))
  assert.deepEqual(ratioDistribution({}), [])
})

test('班级高频按受影响人数', () => {
  const s = classWeaknessSummary([
    { ranking: [{ knowledgePoint: '实数', pendingCount: 3 }] },
    { ranking: [{ knowledgePoint: '实数', pendingCount: 4 }, { knowledgePoint: '二次根式', pendingCount: 9 }] },
  ])
  assert.equal(s[0].knowledgePoint, '实数'); assert.equal(s[0].students, 2); assert.equal(s[0].pendingCount, 7)
})

test('真bug回归锁：statusDim列名/班级practiced/档案已掌握/前端不重排', () => {
  const weekly = readFileSync(new URL('../server/routes/weeklyReport.js', import.meta.url), 'utf8')
  assert.ok(!weekly.includes('added_at >= $1 AND created_at < $2'))
  assert.ok(weekly.includes('practicedCount: sRows.reduce'))
  assert.ok(weekly.includes('fetchUnifiedWeakness'))
  const detail = readFileSync(new URL('../src/workbench/views/StudentDetailWorkbench.vue', import.meta.url), 'utf8')
  assert.ok(detail.includes('mastery.value.filter'))
  assert.ok(!detail.includes('weakness.value.filter(w => w.mastery >= 80)'))
  const page = readFileSync(new URL('../src/workbench/views/WeeklyReportWorkbench.vue', import.meta.url), 'utf8')
  assert.ok(page.includes('全班高频弱项'))
  assert.ok(page.includes('已确认攻克考点'))
  assert.ok(!page.includes('title="重练战绩"'))
  assert.ok(page.includes('后端唯一排名，前端不重排'))
})

test('残留修复：年级写法补全+未知年级不放行，班级弱项带年级', async () => {
  const { kpInScope: inScope } = await import('../server/services/examDiagnosisService.js')
  for (const g of ['八上', '8上', '八下']) assert.ok(semesterScopeForGrade(g), g)
  assert.ok(!inScope('二次函数', semesterScopeForGrade('八上')))
  assert.ok(inScope('二次函数', semesterScopeForGrade('九上')))
  assert.equal(semesterScopeForGrade(''), null)
  assert.ok(!inScope('二次函数', null)) // 未知年级整段放行曾致班级混入范围外考点
  assert.deepEqual(buildUnifiedWeakness({ wrongRows: [wrong('二次函数','a'),wrong('二次函数','b'),wrong('二次函数','c')], scope: null }).ranking, [])
  const cls = classWeaknessSummary([
    { grade: '九上', ranking: [{ knowledgePoint: '二次函数', pendingCount: 3 }] },
    { grade: '初二', ranking: [{ knowledgePoint: '实数', pendingCount: 3 }] },
  ])
  assert.deepEqual(cls.find(c => c.knowledgePoint === '二次函数').grades, ['九上'])
})

test('残留修复：卡上pending与看错题列表同口径锁', () => {
  const store = readFileSync(new URL('../src/workbench/stores/wrongBookStore.js', import.meta.url), 'utf8')
  assert.ok(store.includes("wq.lifecycle_status || 'new') === 'mastered'"))
  assert.ok(store.includes("q.source_kind || '') === 'diagnosis'"))
  const api = readFileSync(new URL('../src/services/apiService.js', import.meta.url), 'utf8')
  assert.ok(api.includes('limit=500&offset='))
  assert.ok(api.includes('knowledge_point: dbQuestion.knowledge_point'))
  assert.ok(api.includes('wrong_questions_cache_v2_'))
  const idx = readFileSync(new URL('../server/index.js', import.meta.url), 'utf8')
  assert.ok(idx.includes("'knowledge_point', q.knowledge_point, 'source_kind', q.source_kind"))
  const agg = readFileSync(new URL('../server/services/diagnosisAggregateService.js', import.meta.url), 'utf8')
  assert.ok(agg.includes('q.is_complete = TRUE'))
  const weekly = readFileSync(new URL('../server/routes/weeklyReport.js', import.meta.url), 'utf8')
  assert.ok(weekly.includes("CASE WHEN wq.is_blank IS TRUE THEN '空题未作答'"))
  const page = readFileSync(new URL('../src/workbench/views/WeeklyReportWorkbench.vue', import.meta.url), 'utf8')
  assert.ok(page.includes('非按待处理数排序'))
  const list = readFileSync(new URL('../src/workbench/views/WrongBookCenterRedesign.vue', import.meta.url), 'utf8')
  assert.ok(list.includes('与诊断卡待处理数同一口径'))
  assert.ok(!list.includes('与此处待处理去重数可不同'))
})

test('残留复点：旧标签打开即查新版+chunk失效刷新，kpExact不受无关筛选影响', () => {
  const main = readFileSync(new URL('../src/workbench/main.js', import.meta.url), 'utf8')
  assert.ok(main.includes('打开即查'))
  assert.ok(main.includes('wb-chunk-reload'))
  assert.ok(main.includes('unhandledrejection'))
  const store = readFileSync(new URL('../src/workbench/stores/wrongBookStore.js', import.meta.url), 'utf8')
  for (const f of ['category', 'lifecycleStatus', 'time', 'tag']) {
    assert.ok(store.includes(`!kpExact.value && filters.value.${f}`), f)
  }
})
