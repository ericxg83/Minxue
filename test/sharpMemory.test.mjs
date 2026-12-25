// sharp 原生内存收口回归锁（2026-12-25 20:00 轮）：
// 生产 rss 385MB / heapUsed 52MB，涨的全是原生内存，libvips 默认缓存
// 上限 50MB 从未配置。关缓存+并发钉 1，且 index.js 必须先于其它模块
// import 配置（进程级全局设置，晚了清扫/worker 已按默认跑）。
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { getSharpMemoryDiagnostics } from '../server/config/sharpMemory.js'

test('libvips 缓存已关、并发钉 1', () => {
  const d = getSharpMemoryDiagnostics()
  assert.equal(d.sharpCacheMaxMb, 0)
  assert.equal(d.sharpConcurrency, 1)
})

test('index.js 紧跟 loadEnv 后 import sharpMemory，先于路由与清扫模块', () => {
  const src = readFileSync(new URL('../server/index.js', import.meta.url), 'utf8')
  const loadEnvAt = src.indexOf("import './loadEnv.js'")
  const sharpAt = src.indexOf("from './config/sharpMemory.js'")
  const firstRouteAt = src.indexOf("from './routes/")
  assert.ok(loadEnvAt >= 0 && sharpAt > loadEnvAt, 'sharpMemory 须在 loadEnv 之后')
  assert.ok(firstRouteAt === -1 || sharpAt < firstRouteAt, 'sharpMemory 须先于路由模块')
  // health 须带原生内存估算与 sharp 配置，巡检才分得清涨的是哪一层
  assert.match(src, /nativeApproxMb/)
  assert.match(src, /getSharpMemoryDiagnostics\(\)/)
})
