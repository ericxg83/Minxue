/**
 * 后端暂停大白话回归锁（2026-12-29 夜间轮）
 * Render 免费带宽用满暂停后，上游回英文 HTML「Service Suspended」，
 * 前端解析 JSON 失败只显示英文状态字、还重试三次干等。
 * 锁：代理把暂停页翻译成带 code 的大白话 JSON；普通 503 HTML 原样透传；
 * httpCore 认 BACKEND_SUSPENDED 不重试。
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import assert from 'node:assert/strict'
import { onRequest } from '../functions/api/[[path]].js'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const ctx = () => ({ request: new Request('https://minxue.pages.dev/api/health') })

test('上游 Service Suspended 页 → 大白话 JSON + BACKEND_SUSPENDED', async () => {
  const orig = globalThis.fetch
  globalThis.fetch = async () => new Response(
    '<html><head><title>Service Suspended</title></head><body>This service has been suspended by its owner.</body></html>',
    { status: 503, headers: { 'content-type': 'text/html; charset=utf-8' } })
  try {
    const res = await onRequest(ctx())
    assert.equal(res.status, 503)
    const body = await res.json()
    assert.equal(body.code, 'BACKEND_SUSPENDED')
    assert.match(body.error, /数据没有丢/)
    assert.equal(res.headers.get('cache-control'), 'no-store')
  } finally { globalThis.fetch = orig }
})

test('普通 503 HTML 不误报暂停，原样透传', async () => {
  const orig = globalThis.fetch
  globalThis.fetch = async () => new Response('<html>Bad Gateway page</html>',
    { status: 503, headers: { 'content-type': 'text/html' } })
  try {
    const res = await onRequest(ctx())
    assert.equal(res.status, 503)
    assert.match(await res.text(), /Bad Gateway page/)
  } finally { globalThis.fetch = orig }
})

test('正常 JSON 响应不受影响', async () => {
  const orig = globalThis.fetch
  globalThis.fetch = async () => new Response(JSON.stringify({ ok: true }),
    { status: 200, headers: { 'content-type': 'application/json' } })
  try {
    const res = await onRequest(ctx())
    assert.equal(res.status, 200)
    assert.deepEqual(await res.json(), { ok: true })
  } finally { globalThis.fetch = orig }
})

test('httpCore 认 BACKEND_SUSPENDED 且不重试', () => {
  const src = readFileSync(join(ROOT, 'src/services/httpCore.js'), 'utf8')
  assert.match(src, /errorBody\?\.code === 'BACKEND_SUSPENDED'/)
  assert.match(src, /const retryable = !suspended && RETRYABLE_STATUS\.has\(response\.status\)/)
})

test('后端暂停时工作台常驻轮询退避5分钟，手动刷新不拦', () => {
  const store = readFileSync(join(ROOT, 'src/workbench/stores/notificationStore.js'), 'utf8')
  assert.match(store, /SUSPENDED_BACKOFF_MS = 5 \* 60_000/)
  assert.match(store, /fetchSummary\(false\)/)
  assert.match(store, /fetchInProgress\(false\)/)
  assert.match(store, /async function fetchSummary\(force = true\)/)
  const banner = readFileSync(join(ROOT, 'src/workbench/components/layout/QuotaBanner.vue'), 'utf8')
  assert.match(banner, /document\.hidden \|\| Date\.now\(\) < suspendedUntil/)
  assert.match(banner, /e\.code === 'BACKEND_SUSPENDED'/)
})

test('后端暂停时学生端自动轮询统一退避，手动操作不拦', () => {
  const core = readFileSync(join(ROOT, 'src/services/httpCore.js'), 'utf8')
  assert.match(core, /BACKEND_SUSPENDED_BACKOFF_MS = 5 \* 60_000/)
  assert.match(core, /export function isBackendSuspended\(\)/)
  assert.match(core, /if \(suspended\) noteBackendSuspended\(\)/)
  // 成功一次即清退避，恢复不被旧标记挡住
  assert.match(core, /backendSuspendedUntil = 0/)
  const polling = readFileSync(join(ROOT, 'src/hooks/usePolling.js'), 'utf8')
  assert.match(polling, /!isBackendSuspended\(\)/)
  const notif = readFileSync(join(ROOT, 'src/services/notificationService.js'), 'utf8')
  assert.match(notif, /if \(isBackendSuspended\(\)\) return/)
})

test('后端暂停时任务类轮询不空转，重解析续查停转圈明示', () => {
  const review = readFileSync(join(ROOT, 'src/workbench/stores/reviewStore.js'), 'utf8')
  assert.match(review, /e\?\.code === 'BACKEND_SUSPENDED'/)
  assert.match(review, /系统后端暂停中，AI 重算暂时查不到结果/)
  assert.match(review, /keepInflight: true/)
  for (const f of [
    'src/workbench/views/CuratedQuestionsWorkbench.vue',
    'src/workbench/views/PaperBankWorkbench.vue',
    'src/workbench/views/WorksheetManagement.vue',
  ]) {
    const src = readFileSync(join(ROOT, f), 'utf8')
    assert.match(src, /isBackendSuspended/, f)
    assert.match(src, /if \(isBackendSuspended\(\)\) return/, f)
  }
  // 练习册修复轮询走原生 fetch 不经 httpCore，须认响应 code
  const ws = readFileSync(join(ROOT, 'src/workbench/views/WorksheetManagement.vue'), 'utf8')
  assert.match(ws, /j\?\.code === 'BACKEND_SUSPENDED'/)
})

test('周报直连请求暂停期明示后端暂停，不报笼统失败', () => {
  const gen = readFileSync(join(ROOT, 'src/utils/weeklyReportGenerator.js'), 'utf8')
  assert.match(gen, /err\?\.error \|\| '获取周统计数据失败'/)
  assert.match(gen, /err\?\.error \|\| '获取学生周统计失败'/)
  const view = readFileSync(join(ROOT, 'src/workbench/views/WeeklyReportWorkbench.vue'), 'utf8')
  assert.match(view, /else ElMessage\.error\(data\.error \|\| '获取学生周统计失败'\)/)
})

test('后端暂停时通知面板15秒轮询不空转，首次打开与手动重试不拦', () => {
  const panel = readFileSync(join(ROOT, 'src/components/NotificationsPanel.jsx'), 'utf8')
  assert.match(panel, /import \{ isBackendSuspended \} from '\.\.\/services\/httpCore'/)
  assert.match(panel, /setInterval\(\(\) => \{ if \(isBackendSuspended\(\)\) return; load\(\) \}, 15000\)/)
})

test('后端暂停时学生任务轮询与批改详情量框重试不空转、不烧次数', () => {
  const task = readFileSync(join(ROOT, 'src/services/taskService.js'), 'utf8')
  assert.match(task, /isBackendSuspended/)
  assert.match(task, /if \(isBackendSuspended\(\)\) \{\s*\n\s*timerId = setTimeout\(poll, 60_000\)/)
  const sheet = readFileSync(join(ROOT, 'src/components/GradingDetailSheet.jsx'), 'utf8')
  assert.match(sheet, /import \{ isBackendSuspended \} from '\.\.\/services\/httpCore'/)
  assert.match(sheet, /if \(isBackendSuspended\(\)\) \{\s*\n\s*timer = setTimeout\(\(\) => attempt\(tries\), 60_000\)/)
})
