/**
 * manualChunksSplit.test.mjs —— 两端分包隔离回归锁（2026-12-14）
 *
 * 背景：Vue 工作台首屏曾预载 react-core + antd-mobile(JS+CSS)，
 * 移动端也曾反过来预载 vue-core + element-plus。根因是两端共用的
 * helper（commonjsHelpers、lodash、@floating-ui、async-validator 等）
 * 被 Rollup 塞进某一端的 UI chunk，另一端取 helper 时连带整包。
 * 实测修复后工作台首屏 gzip 661KB → 464KB，移动端基本持平。
 *
 * 锁的是分包归置规则本身；真实预载清单须构建后看 dist 两个入口 HTML。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const config = fs.readFileSync(path.join(ROOT, 'vite.config.js'), 'utf-8')

test('commonjsHelpers 与两端共用 helper 独立 vendor-shared', () => {
  for (const marker of [
    'commonjsHelpers',
    'node_modules/lodash/',
    'node_modules/@floating-ui/',
    'node_modules/async-validator/',
    'node_modules/tslib/',
    'node_modules/@babel/runtime/'
  ]) {
    assert.ok(config.includes(marker), `缺少共用 helper 归置: ${marker}`)
  }
  assert.ok(config.includes("return 'vendor-shared'"))
})

test('@vueuse 随 element-plus，不进 vendor-shared（否则移动端预载 vue）', () => {
  const elementReturn = config.indexOf("return 'element-plus'")
  const elementBlock = config.slice(
    config.lastIndexOf('if (id.includes', elementReturn),
    elementReturn
  )
  assert.ok(elementBlock.includes('@vueuse'), '@vueuse 必须归 element-plus')
})

test('zustand 独立 chunk，不混进 vendor-utils（否则工作台预载 react）', () => {
  assert.ok(config.includes("return 'zustand'"))
  const utilsReturn = config.indexOf("return 'vendor-utils'")
  const utilsBlock = config.slice(
    config.lastIndexOf('if (id.includes', utilsReturn),
    utilsReturn
  )
  assert.ok(!utilsBlock.includes('zustand'), 'zustand 不得归 vendor-utils')
})
