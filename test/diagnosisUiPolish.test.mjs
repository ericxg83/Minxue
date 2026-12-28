/**
 * diagnosisUiPolish.test.mjs — 学生诊断 UI 精修回归锁（2026-12-28 三方定版）
 * P0 流程：返回不丢位置 / Top3 三真动作 / 发家长唯一底部入口 / 问题学生上提
 * P1 手机：390 单列、44 热区、知识点卡片化、底部条安全区
 * P2：删重复卡（备课建议/下一步/发给家长卡/三态条）
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { filterKpPendingWrong, primaryKpOf } from '../src/workbench/components/diagnosis/kpWrongFilter.js'
import { buildUnifiedWeakness } from '../server/services/diagnosisAggregateService.js'
import { semesterScopeForGrade } from '../server/services/examDiagnosisService.js'

const weekly = readFileSync(new URL('../src/workbench/views/WeeklyReportWorkbench.vue', import.meta.url), 'utf8')

test('kp 精确过滤与卡上待处理同口径：去重/已掌握/科目/诊断卷/首标签', () => {
  const rows = [
    { id: '1', question_id: 'q1', subject: '数学', lifecycle_status: 'new', question: { knowledge_point: '实数' } },
    { id: '2', question_id: 'q1', subject: '数学', lifecycle_status: 'new', question: { knowledge_point: '实数' } },
    { id: '3', question_id: 'q2', subject: '数学', lifecycle_status: 'mastered', question: { knowledge_point: '实数' } },
    { id: '4', question_id: 'q3', subject: '英语', lifecycle_status: 'new', question: { knowledge_point: '实数' } },
    { id: '5', question_id: 'q4', subject: '数学', lifecycle_status: 'new', question: { knowledge_point: '实数', source_kind: 'diagnosis' } },
    { id: '6', question_id: 'q5', subject: '数学', lifecycle_status: 'new', question: { manual_tags: ['实数'], ai_tags: ['二次根式'] } },
    { id: '7', question_id: 'q6', subject: '数学', lifecycle_status: 'new', question: { knowledge_point: '实数分类' } },
  ]
  assert.deepEqual(filterKpPendingWrong(rows, '实数').map(r => r.id), ['1', '6'])
  assert.equal(primaryKpOf(rows[5]), '实数')
})

test('标已讲解只带 explainedAt，不改排序与入列', () => {
  const base = { scope: semesterScopeForGrade('初二'), wrongRows: [1, 2, 3].map(i => ({ kp: '实数', questionId: `q${i}`, lifecycle: 'new' })) }
  const a = buildUnifiedWeakness(base)
  const b = buildUnifiedWeakness({ ...base, explainedAtByKp: { 实数: '2026-12-28T00:00:00Z' } })
  assert.equal(a.top3[0].explainedAt, null)
  assert.equal(b.top3[0].explainedAt, '2026-12-28T00:00:00Z')
  assert.equal(b.top3[0].pendingCount, a.top3[0].pendingCount)
})

test('P0 流程锁：状态保存/抽屉组卷/底部唯一发家长/问题学生上提/删重复卡', () => {
  assert.match(weekly, /dx-ui-state-v1/) // 周期/展开/滚动保存
  assert.match(weekly, /moreOpenByStudent/)
  assert.match(weekly, /classScrollY/)
  assert.match(weekly, /el-drawer/) // 看错题抽屉不跳页
  assert.match(weekly, /RetryPaperPreviewDialog/) // 组同类卷继承学生+考点
  assert.match(weekly, /kind: 'weak-point', kpName: item\.knowledgePoint/)
  assert.match(weekly, /\/diagnosis\/explained/)
  assert.equal((weekly.match(/导出家长报告/g) || []).length, 1) // 发家长只剩底部一处
  assert.match(weekly, /dx-parent-bar/)
  assert.ok(weekly.indexOf('发现问题') < weekly.indexOf('全班高频弱项'), '问题学生列表须在高频弱项之前')
  for (const gone of ['备课建议（与 Top3 同口径）', '下一步做什么', 'output-bar']) {
    assert.ok(!weekly.includes(gone), `重复卡「${gone}」应已删除`)
  }
})

test('P1 手机锁：390 规则齐全', () => {
  assert.match(weekly, /@media\(max-width:760px\)/)
  assert.match(weekly, /padding:0 16px 96px/)
  assert.match(weekly, /env\(safe-area-inset-bottom\)/)
  assert.match(weekly, /dx-stickybar/)
  assert.match(weekly, /kp-cards/)
  assert.match(weekly, /\.knowledge-diagnosis :deep\(\.el-table\)\{display:none\}/)
  assert.match(weekly, /\.dx-help\{width:44px;height:44px\}/)
})

test('主区永不空白：懒加载重试+骨架+错误卡，刷新守卫时间窗', () => {
  const router = readFileSync(new URL('../src/workbench/router/index.js', import.meta.url), 'utf8')
  const main = readFileSync(new URL('../src/workbench/main.js', import.meta.url), 'utf8')
  assert.match(router, /defineAsyncComponent/)
  assert.match(router, /loadingComponent: RouteLoading/)
  assert.match(router, /errorComponent: RouteError/)
  assert.match(router, /attempt < 3/)
  assert.match(router, /component: lazyView\(\(\) => import\('\..\/views\/WeeklyReportWorkbench\.vue'\)\)/)
  assert.match(main, /Date\.now\(\) - last < 10000/)
  assert.doesNotMatch(main, /if \(sessionStorage\.getItem\('wb-chunk-reload'\)\) return/)
})

test('点验残留锁：返回全班常驻入口+题干走 MathRender 不露 LaTeX', () => {
  assert.match(weekly, /class="dx-back-class" @click="backToClass">‹ 全班/)
  assert.match(weekly, /label: '全班视角'/)
  assert.match(weekly, /watch\(\(\) => route\.query\.studentId/)
  assert.match(weekly, /<MathRender class="kp-drawer__stem" :content="stemOf\(wq\)" auto-detect \/>/)
  assert.doesNotMatch(weekly, /kp-drawer__stem">\{\{ stemOf/)
  const dialog = readFileSync(new URL('../src/workbench/components/diagnosis/RetryPaperPreviewDialog.vue', import.meta.url), 'utf8')
  assert.match(dialog, /<MathRender class="rp-row__stem" :content="item\.stem" auto-detect tag="span" force-inline \/>/)
  assert.doesNotMatch(dialog, /rp-row__stem">\{\{ item\.stem/)
})
