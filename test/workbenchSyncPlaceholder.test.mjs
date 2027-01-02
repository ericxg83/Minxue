/**
 * 2026-12-23 复检三残留回归锁：
 * 1) 批改中心同步中不显占位零；2) 切卷/切学生先清旧计数；
 * 3) 首开图走 OSS 1600 宽、当前页优先预取、重试节奏收紧；
 * 4) 队列总题数与详情同口径（实时题目行数）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8')

test('批改中心同步未完成显同步中/chip占位，不显0', () => {
  const s = read('src/workbench/views/GradeCenterWorkbench.vue')
  assert.match(s, /const syncing = computed\(\(\) => loading\.value && !hasLoaded\.value\)/)
  assert.match(s, /待处理队列同步中/)
  assert.match(s, /count: countsSyncing\.value \? '—' : pendingCount\.value/)
  assert.match(s, /count: countsSyncing\.value \? '—' : completedUnjudgedCount\.value/)
})

test('切卷/切学生先清旧题目计数，加载中明示', () => {
  const store = read('src/workbench/stores/reviewStore.js')
  assert.match(store, /const paperLoading = ref\(false\)/)
  assert.match(store, /selectGeneration \+= 1[\s\S]*?allQuestions\.value = \[\][\s\S]*?paperLoading\.value = true/)
  assert.match(store, /const generation = \+\+selectGeneration[\s\S]*?paperLoading\.value = true[\s\S]*?allQuestions\.value = \[\]/)
  const nav = read('src/workbench/components/review/QuestionNavPanel.vue')
  assert.match(nav, /store\.paperLoading \? '加载中…' : store\.needsAttentionCount/)
})

test('点开另一份卷进门先清旧卷，不串显上一份整屏内容', () => {
  // 2026-12-24 02:00 云浏览器实测：URL 已是新学生/新卷，页面整屏仍是
  // 上一份卷题目+判定按钮（onMounted 先等列表、selectTask 后清）。
  const store = read('src/workbench/stores/reviewStore.js')
  assert.match(store, /const clearStalePaperOnEntry = \(requestedStudentId, requestedTaskId\)/)
  assert.match(store, /clearStalePaperOnEntry[\s\S]*?allQuestions\.value = \[\][\s\S]*?paperLoading\.value = true/)
  const ws = read('src/workbench/components/review/ReviewWorkspace.vue')
  const clearAt = ws.indexOf('store.clearStalePaperOnEntry(requestedStudentId, requestedTaskId)')
  const loadAt = ws.indexOf('await store.loadStudents()')
  assert.ok(clearAt > 0 && loadAt > clearAt, '清旧卷必须在等学生列表之前同步执行')
  assert.match(store, /if \(studentDiffers\) \{\s*currentStudent\.value = null/)
})

test('首开图 OSS w1280 webp + 当前页优先 + 20秒看门狗不打断在途下载', () => {
  const s = read('src/workbench/components/review/PaperViewerPanel.vue')
  assert.match(s, /const variants = \[ossPaperUrl\(raw\), raw, `\/api\/proxy-image\?redirect=1&url=\$\{encodeURIComponent\(raw\)\}`\]/) // 第三址签名跳转直连不转发字节（2026-12-30 降耗）
  assert.match(s, /fetchpriority="high"/)
  assert.match(s, /\}, 20000\)/)
  // 缩略图走小图不下原图抢首图带宽
  assert.match(s, /ossThumbUrl\(page\.image_url\)/)
  assert.match(s, /ossThumbUrl\(t\.image_url\)/)
  const store = read('src/workbench/stores/reviewStore.js')
  assert.match(store, /setTimeout\(\(\) => \{ const img = new Image\(\); img\.src = ossPaperUrl\(next\.image_url\) \}, 4000\)/)
  assert.doesNotMatch(store, /img\.src = next\.image_url/)
  const thumb = read('src/utils/ossThumb.js')
  assert.match(thumb, /resize,w_\$\{w\}\/format,webp\/quality,q_80/)
  assert.doesNotMatch(s, /watch\(\(\) => store\.currentPaperPages, \(\) => prefetchPageImages/)
  assert.match(s, /试卷图到达后定位框自动显示/)
})

test('队列总题数实时题目行口径，与详情一致', () => {
  const server = read('server/index.js')
  assert.match(server, /AS question_count_live/)
  const view = read('src/workbench/views/GradeCenterWorkbench.vue')
  assert.match(view, /task\.question_count_live \?\? task\.question_count/)
  assert.match(view, /exam\.question_ids\?\.length \|\| exam\.total_count/)
})

test('详情加载中完成按钮/待补入不显字面0', () => {
  const top = read('src/workbench/components/review/ReviewTopBar.vue')
  assert.match(top, /if \(store\.paperLoading\) return `\$\{label\}（加载中…）`/)
  assert.match(top, /store\.paperLoading \|\| !store\.pendingGateLoaded \? '待补入 —'/)
  const store = read('src/workbench/stores/reviewStore.js')
  assert.match(store, /const pendingGateLoaded = ref\(false\)/)
  assert.match(store, /pendingGateLoaded\.value = true/)
})

test('首页今日新增/待消化同步未完成显—不闪0', () => {
  const s = read('src/workbench/views/DashboardWorkbench.vue')
  assert.match(s, /count: notiStore\.summaryLoaded \? wrongCount\.value : '—'/)
  assert.match(s, /const retryOverviewLoaded = ref\(false\)/)
  assert.match(s, /count: retryOverviewLoaded\.value \? undigestedCount\.value : '—'/)
  assert.match(s, /retryOverviewLoaded\.value = true/)
})
