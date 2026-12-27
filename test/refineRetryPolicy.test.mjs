// 回归测试：定位框量框失败的重试节奏与状态可见（2026-12-21 夜间队列①）。
//
// 事故背景：老师 2026-12-20 截图报陈昊煜 Day07 卷线框等几分钟才出现、页面无
// 生成中/失败提示。旧逻辑：失败后每 ≥15 秒重试最多 20 次、error 文案被丢弃、
// 界面只在 image 模式显示一句「生成失败已暂时隐藏」，最坏连环等 12-23 分钟。
//
// 锁住的判据：
//   ① 前 3 次重试照常（最短 15 秒且不早于后端冷却），之后拉长到 60/120 秒；
//   ② 自动重试上限 10 次，到顶停自动重试（界面给手动「重新量框」）；
//   ③ store 保留后端 error 文案/重试次数/下次重试时刻并导出，手动重试清定时器；
//   ④ 卷面显示「定位框生成中…已等 N 秒」与失败原因+第几次重试+手动按钮，
//      image 与 paper 两种模式都显示（不再只 image）。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { refineRetryDelayMs, refineCanAutoRetry, refineShouldWaitForRetry, REFINE_MAX_AUTO_RETRIES } from '../src/utils/refineRetry.js'

const ROOT = resolve(import.meta.dirname, '..')
const storeSrc = readFileSync(resolve(ROOT, 'src/workbench/stores/reviewStore.js'), 'utf8')
const panelSrc = readFileSync(resolve(ROOT, 'src/workbench/components/review/PaperViewerPanel.vue'), 'utf8')
const apiSrc = readFileSync(resolve(ROOT, 'src/services/apiService.js'), 'utf8')

test('重试节奏：前3次照常、之后拉长、后端冷却优先', () => {
  assert.equal(refineRetryDelayMs(1, null), 15_000)
  assert.equal(refineRetryDelayMs(3, null), 15_000)
  assert.equal(refineRetryDelayMs(4, null), 60_000)
  assert.equal(refineRetryDelayMs(6, null), 60_000)
  assert.equal(refineRetryDelayMs(7, null), 120_000)
  assert.equal(refineRetryDelayMs(10, null), 120_000)
  // 后端冷却比下限长时等冷却结束，不撞冷却空转
  assert.equal(refineRetryDelayMs(1, 45_000), 45_000)
  assert.equal(refineRetryDelayMs(5, 90_000), 90_000)
  // 后端冷却比下限短时按下限
  assert.equal(refineRetryDelayMs(5, 5_000), 60_000)
})

test('自动重试上限10次，到顶停自动重试', () => {
  assert.equal(REFINE_MAX_AUTO_RETRIES, 10)
  assert.equal(refineCanAutoRetry(0), true)
  assert.equal(refineCanAutoRetry(9), true)
  assert.equal(refineCanAutoRetry(10), false)
  assert.equal(refineCanAutoRetry(20), false)
})

test('store：保留失败原因/次数/下次重试时刻，手动重试清定时器并导出', () => {
  assert.match(storeSrc, /refineError/)
  assert.match(storeSrc, /refineNextRetryAt/)
  assert.match(storeSrc, /refineStartedAt/)
  assert.match(storeSrc, /retryRefinedBoxes/)
  assert.match(storeSrc, /refineRetryDelayMs/)
  // 旧的 20 次无提示连环重试不得回来
  assert.doesNotMatch(storeSrc, /_retries.*<=\s*20/)
})

test('卷面：生成中已等秒数、失败原因与手动重新量框，两种模式都显示', () => {
  assert.match(panelSrc, /定位框生成中/)
  assert.match(panelSrc, /已等/)
  assert.match(panelSrc, /重新量框/)
  assert.match(panelSrc, /refineError/)
  // 旧提示只在 image 模式显示，paper 模式失败时老师什么都看不到
  assert.doesNotMatch(panelSrc, /source === 'image' && store\.refineStatus === 'error'/)
})

test('手动重新量框常驻：框已生成也能点，且带 force 跳缓存真重测', () => {
  // 2026-12-21：此前按钮只在失败时出现，成功出框后框不对只能等缓存升版；
  // 且手动重试不带 force 时后端直接回同一套缓存框，点了等于没点。
  assert.match(panelSrc, /refineStatus === 'done'[\s\S]{0,200}框不对？重新量框/)
  assert.match(storeSrc, /refineForceNext = true/)
  assert.match(storeSrc, /force \? \{ \.\.\.req\.opts, force: true \}/)
  // 量框中防重复触发，避免叠发打通道
  assert.match(storeSrc, /retryRefinedBoxes = \(\) => \{\s*\n\s*if \(refineStatus\.value === 'loading'\) return/)
  assert.match(apiSrc, /opts\.force === true\) body\.force = true/)
})

test('同页失败后切题不立刻重测：等定时器到点或手动重新量框', () => {
  // 2026-12-24 实测：谭轶轩《期末复习Day02》量框失败约1分钟后，切题又立刻
  // 触发整轮重测，绕过重试间隔。未到重试时刻/已到顶都须等；定时器到点放行。
  const now = 1_000_000
  assert.equal(refineShouldWaitForRetry({ status: 'error', nextRetryAt: now + 15_000, now }), true)
  assert.equal(refineShouldWaitForRetry({ status: 'error', nextRetryAt: null, now }), true)
  assert.equal(refineShouldWaitForRetry({ status: 'error', nextRetryAt: now - 1, now }), false)
  assert.equal(refineShouldWaitForRetry({ status: 'loading', nextRetryAt: now + 15_000, now }), false)
  assert.equal(refineShouldWaitForRetry({ status: 'done', nextRetryAt: null, now }), false)
  assert.match(storeSrc, /refineShouldWaitForRetry\(\{/)
})

test('失败长提示不挤压分页：页码条可换行、页码不折行、提示可断行', () => {
  // 2026-12-24 实测：长失败原因把「第1/2页」挤成竖排且末尾截断。
  assert.match(panelSrc, /\.page-bar \{[^}]*flex-wrap: wrap/)
  assert.match(panelSrc, /\.page-bar \{[^}]*min-height: 40px/)
  assert.doesNotMatch(panelSrc, /\.page-bar \{[^}]*\n  height: 40px;/)
  assert.match(panelSrc, /\.page-indicator \{[^}]*white-space: nowrap/)
  assert.match(panelSrc, /\.bbox-hint \{[^}]*overflow-wrap: anywhere/)
})

test('旧卷后页: 量到框带硬残留也写degradedPartial,下次缓存命中不重测90秒', () => {
  const idx = readFileSync(new URL('../server/index.js', import.meta.url), 'utf8')
  assert.match(idx, /degradedPartial: r\.degradedPartialAccepted === true \|\| hardPartialIssues\(partialBoxIssues/)
})
test('旧卷后页: inflight轮询续等不重置已等秒数', () => {
  assert.match(storeSrc, /refineResumeStartedAt = refineStartedAt\.value/)
  assert.match(storeSrc, /refineStartedAt\.value = refineResumeStartedAt \|\| Date\.now\(\)/)
})
test('旧卷后页: 降级框读时不被框序/并排硬闸拒,缓存未命中留诊断', () => {
  const idx = readFileSync(new URL('../server/index.js', import.meta.url), 'utf8')
  assert.match(idx, /degradedAccept \|\| validateBoxOrder/)
  assert.match(idx, /degradedAccept \|\| validateSideBySideBoxes/)
  assert.match(idx, /'cache-miss'/)
  assert.match(idx, /force跳缓存/)
})

test('旧卷后页多测非弱残留无同意对也降级出框不无框循环', async () => {
  const src = readFileSync(new URL('../server/services/questionBoxMeasure.js', import.meta.url), 'utf8')
  assert.match(src, /partialRuns\.length >= 2 && r\.residual\.some\(x => !isWeakPartialIssue\(x\)\)/)
})

test('旧卷缓存写回: refinedBoxesStable父键不存在时先补父对象再写页条目', () => {
  const idx = readFileSync(new URL('../server/index.js', import.meta.url), 'utf8')
  assert.match(idx, /jsonb_set\(jsonb_set\(coalesce\(result/)
  assert.match(idx, /jsonb_typeof\(result -> 'refinedBoxesStable'\) = 'object'/)
})
