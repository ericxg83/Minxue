/**
 * 2026-12-23 老师手机截图回归锁：后台侧栏占半屏、批改页三栏被裁。
 * 手机端（<=760px）必须：侧栏抽屉化、顶栏汉堡入口、三栏改单列、
 * 题号横向条、判定按钮大触控、弹窗不超屏。桌面端样式不动。
 */
import { readFileSync } from 'node:fs'
import test from 'node:test'
import assert from 'node:assert/strict'

const read = (p) => readFileSync(new URL('../' + p, import.meta.url), 'utf8')

test('手机端侧栏抽屉化 + 汉堡入口 + 遮罩', () => {
  const sidebar = read('src/workbench/components/layout/AppSidebar.vue')
  const header = read('src/workbench/components/layout/AppHeader.vue')
  const app = read('src/workbench/App.vue')
  assert.match(sidebar, /@media \(max-width: 760px\)[\s\S]*translateX\(-105%\)/)
  assert.match(sidebar, /is-mobile-open/)
  assert.match(header, /nav-toggle/)
  assert.match(header, /toggle-nav/)
  assert.match(app, /mobile-nav-backdrop/)
  // 手机不再弹「建议电脑」打断
  assert.match(app, /innerWidth >= 760 && window\.innerWidth < 1200/)
})

test('批改页手机单列：题号横条 + 卷面定高 + 判定大按钮', () => {
  assert.match(read('src/workbench/components/review/ReviewWorkspace.vue'),
    /@media \(max-width: 760px\)[\s\S]*\.three-panel \{ flex-direction: column; overflow-y: auto/)
  assert.match(read('src/workbench/components/review/QuestionNavPanel.vue'),
    /@media \(max-width: 760px\)[\s\S]*\.nav-list \{ display: flex; flex-direction: row;[\s\S]*overflow-x: auto/)
  assert.match(read('src/workbench/components/review/PaperViewerPanel.vue'),
    /@media \(max-width: 760px\)[\s\S]*\.paper-viewer \{[^}]*height: 36vh/)
  const detail = read('src/workbench/components/review/QuestionDetailPanel.vue')
  assert.match(detail, /@media \(max-width: 760px\)[\s\S]*\.ops-panel \{ width: 100%/)
  assert.match(detail, /\.ops-btn \{ min-height: 56px/)
  assert.match(read('src/workbench/components/review/ReviewTopBar.vue'),
    /@media \(max-width: 760px\)[\s\S]*\.top-bar-right \{ flex-wrap: wrap; overflow-x: visible/)
})

test('全局手机：弹窗/抽屉不超屏、触控高度', () => {
  const theme = read('src/workbench/styles/workbench-theme.css')
  assert.match(theme, /@media \(max-width: 760px\)[\s\S]*\.el-dialog \{ width: calc\(100vw - 24px\) !important/)
  assert.match(theme, /\.el-drawer \{ width: 100vw !important/)
  assert.match(theme, /\.workbench-content \.el-button \{ min-height: 44px/)
})

test('发版后旧页面点路由 chunk 失效自动刷新一次', () => {
  const router = read('src/workbench/router/index.js')
  assert.match(router, /router\.onError/)
  assert.match(router, /vite:preloadError/)
  assert.match(router, /wb-chunk-reload:/)
})

test('工作台入口注销SW + 发版后旧标签自动更新（诊断页停旧版事故）', () => {
  const main = read('src/workbench/main.js')
  assert.match(main, /getRegistrations\(\)[\s\S]*unregister\(\)/)
  assert.match(main, /wb-stale-reload:/)
  assert.match(main, /workbench\.html\?_v=/)
  assert.match(main, /addEventListener\('hashchange', check\)/)
})

test('手机批改判定区吸底常驻', () => {
  const detail = read('src/workbench/components/review/QuestionDetailPanel.vue')
  assert.match(detail, /\.ops-panel \{ display: contents; \}/)
  assert.match(detail, /\.ops-actions \{ order: 5; position: sticky; bottom: 0;/)
})

test('长列表预览弹窗限高滚动、按钮常驻（诊断三开关）', () => {
  const theme = read('src/workbench/styles/workbench-theme.css')
  assert.match(theme, /\.el-message-box \{ display: flex; flex-direction: column; max-height: calc\(100vh - 48px\)/)
  assert.match(theme, /\.el-message-box__content \{ flex: 1 1 auto; min-height: 0; overflow-y: auto; \}/)
  assert.match(theme, /\.el-message-box__btns \{ flex: none; \}/)
  assert.match(theme, /\.el-dialog \{ display: flex; flex-direction: column; max-height: calc\(100vh - 48px\)/)
  assert.match(theme, /\.el-dialog__body \{ flex: 1 1 auto; min-height: 0; overflow-y: auto;/)
  assert.match(read('src/workbench/views/DiagnosisWorkbench.vue'), /customClass: 'diag-switch-preview'/)
})
