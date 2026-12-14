/**
 * 应用内单口令：/api/auth/* 路由 + 全 /api 鉴权中间件（2026-12-15）。
 *
 * 中间件罩住全部 /api/*，仅放行 /api/health 与 /api/auth/*。
 * 未设置口令时除放行项外全拒（fail-closed），不给「还没设口令先裸奔」的窗口。
 * 本地开发可用 APP_AUTH_DISABLED=1 关闭（仅非 production 生效，生产绝不放行）。
 */
import express from 'express'
import {
  SESSION_COOKIE,
  SESSION_TTL_MS,
  MIN_PASSWORD_LENGTH,
  hashPassword,
  verifyPassword,
  verifySetupCode,
  newSessionSecret,
  signSessionToken,
  verifySessionToken,
  LoginRateLimiter,
  parseCookies,
  clientIp,
  createAppAuthStore,
} from '../services/appAuthService.js'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

export function createAppAuth({ queryFn, env = process.env, failureDelayMs = 500, setupCodeVerifier = verifySetupCode } = {}) {
  const store = createAppAuthStore(queryFn)
  const limiter = new LoginRateLimiter()
  const authDisabled = () => env.APP_AUTH_DISABLED === '1' && env.NODE_ENV !== 'production'

  // 鉴权行缓存 30s：每个请求都查 Neon 会给全部接口加一次跨境往返。
  // 单实例部署，设置/重设/改口令在本进程内主动失效缓存，旧会话立即作废。
  let cache = { row: undefined, at: 0 }
  const getRow = async () => {
    if (cache.row !== undefined && Date.now() - cache.at < 30_000) return cache.row
    const row = await store.get()
    cache = { row, at: Date.now() }
    return row
  }
  const invalidate = () => { cache = { row: undefined, at: 0 } }

  const tokenFromReq = (req) => {
    const auth = req.headers?.authorization || ''
    if (auth.startsWith('Bearer ')) return { token: auth.slice(7), via: 'bearer' }
    const cookie = parseCookies(req.headers?.cookie)[SESSION_COOKIE]
    return cookie ? { token: cookie, via: 'cookie' } : { token: null, via: null }
  }

  const isAuthenticated = async (req) => {
    const row = await getRow()
    if (!row) return false
    return verifySessionToken(tokenFromReq(req).token, row.session_secret)
  }

  const issueSession = (req, res, sessionSecret) => {
    const token = signSessionToken(sessionSecret)
    const isHttps = req.secure
      || req.headers?.['x-forwarded-proto'] === 'https'
      || env.NODE_ENV === 'production'
    // 生产前端跨域直连后端（pages.dev → onrender.com）：Lax cookie 跨站 fetch 不发送，
    // 须 SameSite=None; Secure。本地 http 开发用 Lax。Bearer 通道为等价兜底。
    const attrs = [
      `${SESSION_COOKIE}=${encodeURIComponent(token)}`,
      'Path=/',
      'HttpOnly',
      `Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`,
      isHttps ? 'SameSite=None' : 'SameSite=Lax',
    ]
    if (isHttps) attrs.push('Secure', 'Partitioned')
    res.setHeader('Set-Cookie', attrs.join('; '))
    return token
  }

  const clearSession = (res) => {
    res.setHeader('Set-Cookie', `${SESSION_COOKIE}=; Path=/; HttpOnly; Max-Age=0; SameSite=Lax`)
  }

  const validateNewPassword = (password, confirm) => {
    if (!password || String(password).length < MIN_PASSWORD_LENGTH) {
      return `口令至少 ${MIN_PASSWORD_LENGTH} 位`
    }
    if (confirm !== undefined && password !== confirm) return '两次输入的口令不一致'
    return null
  }

  const router = express.Router()

  router.get('/me', async (req, res) => {
    try {
      if (authDisabled()) return res.json({ configured: true, authenticated: true, authDisabled: true })
      const row = await getRow()
      res.json({
        configured: Boolean(row),
        authenticated: row ? await isAuthenticated(req) : false,
      })
    } catch (err) {
      console.error('[appAuth] /me 失败:', err.message)
      res.status(503).json({ error: '登录状态暂时查不到，请稍后重试', code: 'AUTH_UNAVAILABLE' })
    }
  })

  router.post('/setup', async (req, res) => {
    const ip = clientIp(req)
    try {
      if (await getRow()) {
        return res.status(409).json({ error: '口令已经设置过了，如忘记请用恢复码重设', code: 'ALREADY_CONFIGURED' })
      }
      if (limiter.isBlocked(ip)) {
        return res.status(429).json({ error: '尝试次数太多，请 15 分钟后再试', code: 'RATE_LIMITED' })
      }
      const { setupCode, password, confirmPassword } = req.body || {}
      const pwError = validateNewPassword(password, confirmPassword)
      if (pwError) return res.status(400).json({ error: pwError, code: 'WEAK_PASSWORD' })
      if (!setupCodeVerifier(setupCode)) {
        limiter.recordFailure(ip)
        await sleep(failureDelayMs)
        return res.status(401).json({ error: '设置码不对，请核对后重试', code: 'BAD_SETUP_CODE' })
      }
      const { salt, passwordHash } = hashPassword(password)
      const sessionSecret = newSessionSecret()
      const created = await store.createIfAbsent({ passwordHash, salt, sessionSecret })
      invalidate()
      if (!created) {
        return res.status(409).json({ error: '口令已经设置过了，如忘记请用恢复码重设', code: 'ALREADY_CONFIGURED' })
      }
      limiter.clear(ip)
      const token = issueSession(req, res, sessionSecret)
      res.json({ ok: true, token })
    } catch (err) {
      console.error('[appAuth] /setup 失败:', err.message)
      res.status(503).json({ error: '设置暂时失败，请稍后重试', code: 'AUTH_UNAVAILABLE' })
    }
  })

  router.post('/login', async (req, res) => {
    const ip = clientIp(req)
    try {
      const row = await getRow()
      if (!row) {
        return res.status(409).json({ error: '还没有设置口令，请先完成首次设置', code: 'AUTH_NOT_CONFIGURED' })
      }
      if (limiter.isBlocked(ip)) {
        return res.status(429).json({ error: '口令输错太多次，请 15 分钟后再试', code: 'RATE_LIMITED' })
      }
      const { password } = req.body || {}
      if (!verifyPassword(password, row.salt, row.password_hash)) {
        limiter.recordFailure(ip)
        await sleep(failureDelayMs)
        return res.status(401).json({ error: '口令不对，请重试', code: 'BAD_PASSWORD' })
      }
      limiter.clear(ip)
      const token = issueSession(req, res, row.session_secret)
      res.json({ ok: true, token })
    } catch (err) {
      console.error('[appAuth] /login 失败:', err.message)
      res.status(503).json({ error: '登录暂时失败，请稍后重试', code: 'AUTH_UNAVAILABLE' })
    }
  })

  router.post('/reset', async (req, res) => {
    const ip = clientIp(req)
    try {
      if (limiter.isBlocked(ip)) {
        return res.status(429).json({ error: '尝试次数太多，请 15 分钟后再试', code: 'RATE_LIMITED' })
      }
      const { recoveryCode, password, confirmPassword } = req.body || {}
      const pwError = validateNewPassword(password, confirmPassword)
      if (pwError) return res.status(400).json({ error: pwError, code: 'WEAK_PASSWORD' })
      if (!setupCodeVerifier(recoveryCode)) {
        limiter.recordFailure(ip)
        await sleep(failureDelayMs)
        return res.status(401).json({ error: '恢复码不对，请核对后重试', code: 'BAD_SETUP_CODE' })
      }
      const { salt, passwordHash } = hashPassword(password)
      const sessionSecret = newSessionSecret()
      const row = await getRow()
      if (row) await store.update({ passwordHash, salt, sessionSecret })
      else await store.createIfAbsent({ passwordHash, salt, sessionSecret })
      invalidate()
      limiter.clear(ip)
      const token = issueSession(req, res, sessionSecret)
      res.json({ ok: true, token })
    } catch (err) {
      console.error('[appAuth] /reset 失败:', err.message)
      res.status(503).json({ error: '重设暂时失败，请稍后重试', code: 'AUTH_UNAVAILABLE' })
    }
  })

  router.post('/change-password', async (req, res) => {
    const ip = clientIp(req)
    try {
      const row = await getRow()
      if (!row) {
        return res.status(409).json({ error: '还没有设置口令，请先完成首次设置', code: 'AUTH_NOT_CONFIGURED' })
      }
      if (limiter.isBlocked(ip)) {
        return res.status(429).json({ error: '尝试次数太多，请 15 分钟后再试', code: 'RATE_LIMITED' })
      }
      const { currentPassword, password, confirmPassword } = req.body || {}
      if (!verifyPassword(currentPassword, row.salt, row.password_hash)) {
        limiter.recordFailure(ip)
        await sleep(failureDelayMs)
        return res.status(401).json({ error: '当前口令不对', code: 'BAD_PASSWORD' })
      }
      const pwError = validateNewPassword(password, confirmPassword)
      if (pwError) return res.status(400).json({ error: pwError, code: 'WEAK_PASSWORD' })
      const { salt, passwordHash } = hashPassword(password)
      const sessionSecret = newSessionSecret()
      await store.update({ passwordHash, salt, sessionSecret })
      invalidate()
      limiter.clear(ip)
      const token = issueSession(req, res, sessionSecret)
      res.json({ ok: true, token })
    } catch (err) {
      console.error('[appAuth] /change-password 失败:', err.message)
      res.status(503).json({ error: '改口令暂时失败，请稍后重试', code: 'AUTH_UNAVAILABLE' })
    }
  })

  router.post('/logout', (req, res) => {
    clearSession(res)
    res.json({ ok: true })
  })

  // 自动化脚本通道：设置码同时可作 Bearer 服务令牌（期末复习每日生成等本机任务
  // 无浏览器登录态）。设置码本身即恢复码、权限等同口令持有者，脚本侧须妥善保管；
  // 校验走 scrypt 哈希，验证过的令牌指纹缓存在内存，避免每请求重复 scrypt。
  const serviceTokenCache = new Set()
  const isServiceToken = (token) => {
    if (!token) return false
    const fp = Buffer.from(token).toString('base64')
    if (serviceTokenCache.has(fp)) return true
    if (setupCodeVerifier(token)) {
      serviceTokenCache.add(fp)
      return true
    }
    return false
  }

  /** 罩住全部 /api（挂载点为 /api，req.path 不含 /api 前缀）。 */
  const middleware = async (req, res, next) => {
    if (authDisabled()) return next()
    if (req.path === '/health' || req.path.startsWith('/auth/')) return next()
    try {
      const { token, via } = tokenFromReq(req)
      if (via === 'bearer' && isServiceToken(token)) return next()
      const row = await getRow()
      if (!row || !verifySessionToken(token, row.session_secret)) {
        return res.status(401).json({
          error: row ? '请先登录' : '系统尚未设置口令，请先完成首次设置',
          code: row ? 'UNAUTHORIZED' : 'AUTH_NOT_CONFIGURED',
        })
      }
      // cookie 是环境凭证：跨站表单可能借它发请求。写操作要求 Origin 在白名单内
      // （与 CORS 同口径）；Bearer 是显式凭证，不受此限。
      if (via === 'cookie' && !['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
        const origin = req.headers?.origin
        const allowed = (env.ALLOWED_ORIGIN || '').split(',').map((s) => s.trim()).filter((s) => s && s !== '*')
        const okOrigin = !origin
          || origin === 'https://minxue.pages.dev'
          || /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)
          || allowed.includes(origin)
        if (!okOrigin) {
          return res.status(403).json({ error: '请求来源不被允许', code: 'BAD_ORIGIN' })
        }
      }
      return next()
    } catch (err) {
      console.error('[appAuth] 中间件失败:', err.message)
      return res.status(503).json({ error: '登录校验暂时不可用，请稍后重试', code: 'AUTH_UNAVAILABLE' })
    }
  }

  return { router, middleware, _invalidateCache: invalidate }
}
