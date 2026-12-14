/**
 * 应用内单口令鉴权核心（2026-12-15 负责人拍板）。
 *
 * 单用户系统：一把口令守全部 /api。口令只存 scrypt 哈希（Neon app_auth 单行表），
 * 绝不存明文、绝不进仓库。首次设置/忘记口令凭一次性设置码（恢复码），
 * 代码里只有设置码的 scrypt 哈希，明文由负责人保管。
 *
 * 会话：HMAC 签名 token，密钥为 DB 中的 session_secret，设置/重设/改口令时轮换，
 * 旧 cookie 立即失效。token 同时经 httpOnly cookie 与响应体下发——
 * 生产前端跨域直连后端（pages.dev → onrender.com），第三方 cookie 可能被浏览器拦，
 * 前端以 Authorization: Bearer 作为等价通道（脚本自动化也走这条：登录换 token）。
 */
import crypto from 'node:crypto'

export const SESSION_COOKIE = 'minxue_session'
export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000
export const MIN_PASSWORD_LENGTH = 8

const SCRYPT = { N: 16384, r: 8, p: 1, dklen: 32 }

// 一次性设置码（恢复码）的 scrypt 哈希。明文不在代码/日志/仓库任何地方。
const SETUP_CODE_SALT = '0e29b374291664db7aa1b0b6ac232ec6'
const SETUP_CODE_HASH = '86bf2c14961d319b727a72cb43eb5b333d985d3664a44a7c1273f0915d0bfe3c'

const scryptHex = (value, saltHex) =>
  crypto.scryptSync(String(value), Buffer.from(saltHex, 'hex'), SCRYPT.dklen, {
    N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p,
  }).toString('hex')

const safeEqualHex = (a, b) => {
  const ba = Buffer.from(String(a || ''), 'hex')
  const bb = Buffer.from(String(b || ''), 'hex')
  return ba.length === bb.length && ba.length > 0 && crypto.timingSafeEqual(ba, bb)
}

export function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex')
  return { salt, passwordHash: scryptHex(password, salt) }
}

export function verifyPassword(password, salt, passwordHash) {
  if (!password || !salt || !passwordHash) return false
  return safeEqualHex(scryptHex(password, salt), passwordHash)
}

export function verifySetupCode(code) {
  if (!code) return false
  return safeEqualHex(scryptHex(code, SETUP_CODE_SALT), SETUP_CODE_HASH)
}

export const newSessionSecret = () => crypto.randomBytes(32).toString('hex')

export function signSessionToken(sessionSecret, now = Date.now()) {
  const payload = Buffer.from(JSON.stringify({ iat: now, exp: now + SESSION_TTL_MS })).toString('base64url')
  const sig = crypto.createHmac('sha256', sessionSecret).update(payload).digest('base64url')
  return `${payload}.${sig}`
}

export function verifySessionToken(token, sessionSecret, now = Date.now()) {
  if (!token || !sessionSecret) return false
  const [payload, sig] = String(token).split('.')
  if (!payload || !sig) return false
  const expected = crypto.createHmac('sha256', sessionSecret).update(payload).digest('base64url')
  const a = Buffer.from(sig)
  const b = Buffer.from(expected)
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return false
  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'))
    return typeof data.exp === 'number' && data.exp > now
  } catch {
    return false
  }
}

/** 登录失败限速：单 IP 15 分钟内最多 10 次失败。 */
export class LoginRateLimiter {
  constructor({ maxFailures = 10, windowMs = 15 * 60 * 1000 } = {}) {
    this.maxFailures = maxFailures
    this.windowMs = windowMs
    this.failures = new Map()
  }

  isBlocked(ip, now = Date.now()) {
    return this.recent(ip, now).length >= this.maxFailures
  }

  recordFailure(ip, now = Date.now()) {
    const list = this.recent(ip, now)
    list.push(now)
    this.failures.set(ip, list)
  }

  clear(ip) {
    this.failures.delete(ip)
  }

  recent(ip, now) {
    const list = (this.failures.get(ip) || []).filter((t) => now - t < this.windowMs)
    if (list.length === 0) this.failures.delete(ip)
    else this.failures.set(ip, list)
    return list
  }
}

export function parseCookies(header) {
  const out = {}
  for (const part of String(header || '').split(';')) {
    const idx = part.indexOf('=')
    if (idx > 0) out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim())
  }
  return out
}

export function clientIp(req) {
  const forwarded = req.headers?.['x-forwarded-for']
  if (forwarded) return String(forwarded).split(',')[0].trim()
  return req.ip || req.socket?.remoteAddress || 'unknown'
}

/**
 * app_auth 单行表存储。queryFn 与 server/config/neon.js 的 query 同签名，
 * 测试时可注入内存实现。只新建独立表，不动任何现有表结构与数据。
 */
export function createAppAuthStore(queryFn) {
  let ensured = null
  const ensureTable = () => {
    if (!ensured) {
      ensured = queryFn(`
        CREATE TABLE IF NOT EXISTS app_auth (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          password_hash TEXT NOT NULL,
          salt TEXT NOT NULL,
          session_secret TEXT NOT NULL,
          updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
        )`).catch((err) => { ensured = null; throw err })
    }
    return ensured
  }

  return {
    async get() {
      await ensureTable()
      const { rows } = await queryFn('SELECT password_hash, salt, session_secret FROM app_auth WHERE id = 1')
      return rows[0] || null
    },
    /** 首次设置专用：已存在则不覆盖，返回是否写入成功。 */
    async createIfAbsent({ passwordHash, salt, sessionSecret }) {
      await ensureTable()
      const { rowCount } = await queryFn(
        `INSERT INTO app_auth (id, password_hash, salt, session_secret)
         VALUES (1, $1, $2, $3) ON CONFLICT (id) DO NOTHING`,
        [passwordHash, salt, sessionSecret],
      )
      return rowCount > 0
    },
    async update({ passwordHash, salt, sessionSecret }) {
      await ensureTable()
      await queryFn(
        `UPDATE app_auth SET password_hash = $1, salt = $2, session_secret = $3, updated_at = now()
         WHERE id = 1`,
        [passwordHash, salt, sessionSecret],
      )
    },
  }
}
