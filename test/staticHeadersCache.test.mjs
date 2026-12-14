/**
 * staticHeadersCache.test.mjs —— 静态资源缓存策略回归锁（2026-12-14）
 *
 * 背景：首屏约 482KB 带 hash 的 JS/CSS 此前被全站 no-cache 覆盖，
 * 每次打开都要逐个回源验证。hash 资源改 immutable 长期缓存，
 * HTML/SW/manifest 保持不缓存以保证新版立即可见。
 * Cloudflare _headers 多规则命中会合并同名头，窄规则必须先 ! 摘除再重设。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const headers = fs.readFileSync(path.join(ROOT, 'public/_headers'), 'utf-8')

function block(pattern) {
  const lines = headers.split('\n')
  const start = lines.findIndex((l) => l.trim() === pattern)
  assert.notEqual(start, -1, `缺少 ${pattern} 规则`)
  const body = []
  for (let i = start + 1; i < lines.length; i++) {
    if (lines[i].trim() === '' || !lines[i].startsWith(' ')) break
    body.push(lines[i].trim())
  }
  return body
}

test('全站入口保持 no-cache，新版立即可见', () => {
  assert.ok(block('/*').includes('Cache-Control: no-cache, must-revalidate'))
})

test('hash 静态资源 immutable 长期缓存，且先摘除宽规则的值', () => {
  const body = block('/assets/*')
  const detach = body.indexOf('! Cache-Control')
  const set = body.indexOf('Cache-Control: public, max-age=31536000, immutable')
  assert.notEqual(detach, -1)
  assert.notEqual(set, -1)
  assert.ok(detach < set, '! Cache-Control 必须在重设之前')
})

test('SW 与 manifest 不被长期缓存', () => {
  assert.ok(block('/sw.js').includes('Cache-Control: no-store'))
  assert.ok(block('/manifest.webmanifest').includes('Cache-Control: no-cache'))
  assert.ok(block('/registerSW.js').includes('Cache-Control: no-cache'))
})
