/**
 * appAuth.test.mjs —— 应用内单口令回归锁（2026-12-15 负责人拍板）
 *
 * 锁口径：未登录 401、health/auth 放行、设置码错误拒绝、设置后不能重复设置、
 * 登录发 httpOnly cookie、错误口令限速、改口令后旧 cookie 失效、
 * 生产未设置口令 fail-closed、APP_AUTH_DISABLED 仅非生产有效。
 * 设置码明文不在仓库，测试注入校验替身。
 */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import { createAppAuth } from '../server/routes/auth.js'

function memoryQuery() {
  let row = null
  return async (sql, params = []) => {
    if (/CREATE TABLE/.test(sql)) return { rows: [], rowCount: 0 }
    if (/^SELECT/.test(sql.trim())) return { rows: row ? [row] : [], rowCount: row ? 1 : 0 }
    if (/INSERT INTO app_auth/.test(sql)) {
      if (row) return { rows: [], rowCount: 0 }
      row = { password_hash: params[0], salt: params[1], session_secret: params[2] }
      return { rows: [], rowCount: 1 }
    }
    if (/UPDATE app_auth/.test(sql)) {
      row = { password_hash: params[0], salt: params[1], session_secret: params[2] }
      return { rows: [], rowCount: 1 }
    }
    throw new Error(`unexpected sql: ${sql}`)
  }
}

async function startApp(env) {
  const app = express()
  app.use(express.json())
  const auth = createAppAuth({
    queryFn: memoryQuery(),
    env,
    failureDelayMs: 0,
    setupCodeVerifier: (code) => code === 'test-setup-code',
  })
  app.use('/api/auth', auth.router)
  app.use('/api', auth.middleware)
  app.get('/api/health', (req, res) => res.json({ status: 'ok' }))
  app.get('/api/students', (req, res) => res.json([{ name: '测试学生' }]))
  app.post('/api/students', (req, res) => res.json({ ok: true }))
  const server = app.listen(0)
  await new Promise((r) => server.once('listening', r))
  return { server, base: `http://127.0.0.1:${server.address().port}` }
}

const post = (base, path, body, headers = {}) => fetch(`${base}${path}`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', ...headers },
  body: JSON.stringify(body),
})

let prod
before(async () => { prod = await startApp({ NODE_ENV: 'production' }) })
after(() => prod.server.close())

test('生产未设置口令 fail-closed：数据接口 401，health 与 auth/me 放行', async () => {
  const students = await fetch(`${prod.base}/api/students`)
  assert.equal(students.status, 401)
  assert.equal((await students.json()).code, 'AUTH_NOT_CONFIGURED')

  const health = await fetch(`${prod.base}/api/health`)
  assert.equal(health.status, 200)

  const me = await fetch(`${prod.base}/api/auth/me`)
  assert.deepEqual(await me.json(), { configured: false, authenticated: false })

  // 自动化脚本通道：设置码作 Bearer 服务令牌，未设置口令时也可用（每日生成不中断）
  assert.equal((await fetch(`${prod.base}/api/students`, {
    headers: { Authorization: 'Bearer test-setup-code' },
  })).status, 200)
  assert.equal((await fetch(`${prod.base}/api/students`, {
    headers: { Authorization: 'Bearer wrong-code' },
  })).status, 401)
})

test('设置码错误拒绝；正确设置码完成首次设置并发 httpOnly cookie', async () => {
  const bad = await post(prod.base, '/api/auth/setup', {
    setupCode: 'wrong', password: 'password123', confirmPassword: 'password123',
  })
  assert.equal(bad.status, 401)

  const short = await post(prod.base, '/api/auth/setup', {
    setupCode: 'test-setup-code', password: 'short', confirmPassword: 'short',
  })
  assert.equal(short.status, 400)

  const ok = await post(prod.base, '/api/auth/setup', {
    setupCode: 'test-setup-code', password: 'password123', confirmPassword: 'password123',
  })
  assert.equal(ok.status, 200)
  const cookie = ok.headers.get('set-cookie')
  assert.match(cookie, /minxue_session=/)
  assert.match(cookie, /HttpOnly/)
  assert.match(cookie, /Max-Age=2592000/)
  const { token } = await ok.json()
  assert.ok(token)
  prod.cookie = cookie.split(';')[0]
  prod.token = token
})

test('设置后不能重复设置；未登录 401；cookie 与 Bearer 均可访问', async () => {
  const again = await post(prod.base, '/api/auth/setup', {
    setupCode: 'test-setup-code', password: 'another123', confirmPassword: 'another123',
  })
  assert.equal(again.status, 409)

  assert.equal((await fetch(`${prod.base}/api/students`)).status, 401)
  assert.equal((await fetch(`${prod.base}/api/students`, {
    headers: { Cookie: prod.cookie },
  })).status, 200)
  assert.equal((await fetch(`${prod.base}/api/students`, {
    headers: { Authorization: `Bearer ${prod.token}` },
  })).status, 200)

  const me = await fetch(`${prod.base}/api/auth/me`, { headers: { Cookie: prod.cookie } })
  assert.deepEqual(await me.json(), { configured: true, authenticated: true })
})

test('登录：错口令 401，对口令发 cookie；改口令后旧 cookie 失效', async () => {
  const bad = await post(prod.base, '/api/auth/login', { password: 'wrong-password' })
  assert.equal(bad.status, 401)

  const ok = await post(prod.base, '/api/auth/login', { password: 'password123' })
  assert.equal(ok.status, 200)
  assert.match(ok.headers.get('set-cookie'), /HttpOnly/)

  const changed = await post(prod.base, '/api/auth/change-password', {
    currentPassword: 'password123', password: 'newpassword456', confirmPassword: 'newpassword456',
  })
  assert.equal(changed.status, 200)

  assert.equal((await fetch(`${prod.base}/api/students`, {
    headers: { Cookie: prod.cookie },
  })).status, 401)
  assert.equal((await post(prod.base, '/api/auth/login', { password: 'password123' })).status, 401)
  assert.equal((await post(prod.base, '/api/auth/login', { password: 'newpassword456' })).status, 200)
})

test('错误口令限速：15 分钟内失败 10 次后 429', async () => {
  const { server, base } = await startApp({ NODE_ENV: 'production' })
  try {
    await post(base, '/api/auth/setup', {
      setupCode: 'test-setup-code', password: 'password123', confirmPassword: 'password123',
    })
    for (let i = 0; i < 10; i++) {
      assert.equal((await post(base, '/api/auth/login', { password: 'wrong' })).status, 401)
    }
    assert.equal((await post(base, '/api/auth/login', { password: 'password123' })).status, 429)
  } finally {
    server.close()
  }
})

test('恢复码重设口令并使旧会话失效', async () => {
  const reset = await post(prod.base, '/api/auth/reset', {
    recoveryCode: 'test-setup-code', password: 'resetpass789', confirmPassword: 'resetpass789',
  })
  assert.equal(reset.status, 200)
  assert.equal((await post(prod.base, '/api/auth/login', { password: 'newpassword456' })).status, 401)
  assert.equal((await post(prod.base, '/api/auth/login', { password: 'resetpass789' })).status, 200)
})

test('APP_AUTH_DISABLED 仅非生产有效，生产绝不放行', async () => {
  const dev = await startApp({ NODE_ENV: 'development', APP_AUTH_DISABLED: '1' })
  try {
    assert.equal((await fetch(`${dev.base}/api/students`)).status, 200)
  } finally {
    dev.server.close()
  }
  const prodDisabled = await startApp({ NODE_ENV: 'production', APP_AUTH_DISABLED: '1' })
  try {
    assert.equal((await fetch(`${prodDisabled.base}/api/students`)).status, 401)
  } finally {
    prodDisabled.server.close()
  }
})
