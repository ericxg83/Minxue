/**
 * 2026-12-23 14:00 轮回归锁：后端重启/冷启动期边缘层回 429/502/503/504，
 * 登录门自动重试此前只认无状态码的网络错，工作台落到手动「重新连接」
 * （14:03 后端重启实测）；手机端登录门此前根本没有自动重试。
 * 两端统一走 isTransientAuthError，每 5 秒重试最多 12 次，401 等真错误不重试。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8')

test('isTransientAuthError：无状态码与网关类状态码可重试，真错误不重试', () => {
  const s = read('src/services/authClient.js')
  assert.match(s, /export const isTransientAuthError = \(err\) =>\s*!err\?\.status \|\| \[408, 429, 502, 503, 504\]\.includes\(err\.status\)/)
})

test('工作台登录门：暂态错误自动重试、手动按钮不把事件当 attempt', () => {
  const s = read('src/workbench/components/LoginGate.vue')
  assert.match(s, /if \(isTransientAuthError\(err\) && attempt < 12\)/)
  assert.doesNotMatch(s, /if \(!err\.status && attempt < 12\)/)
  assert.match(s, /@click="check\(\)"/)
  assert.match(s, /mode\.value === 'loading' && error\.value \? error\.value/)
})

test('手机端登录门：补自动重试与工作台同口径', () => {
  const s = read('src/components/LoginGate.jsx')
  assert.match(s, /const check = useCallback\(async \(attempt = 0\) => \{/)
  assert.match(s, /if \(isTransientAuthError\(err\) && attempt < 12\)/)
  assert.match(s, /系统正在唤醒，自动重试第 \$\{attempt\} 次/)
  assert.match(s, /onClick=\{\(\) => check\(\)\}/)
})
