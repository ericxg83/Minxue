/**
 * 应用内单口令前端客户端（移动端 React + 工作台 Vue 共用，2026-12-15）。
 *
 * 生产前端跨域直连后端，第三方 cookie 可能被浏览器拦：登录 token 同时存
 * localStorage 并以 Authorization: Bearer 发送，与 httpOnly cookie 等价。
 * installFetchAuth 给全部 API fetch 自动带凭证并拦截 401 回登录页，
 * 覆盖 httpCore 之外的裸 fetch 调用点。
 */

export const API_BASE = import.meta.env.VITE_API_URL || '/api'
const TOKEN_KEY = 'minxue_session_token'
export const UNAUTHORIZED_EVENT = 'minxue:unauthorized'

export const getToken = () => {
  try { return localStorage.getItem(TOKEN_KEY) } catch { return null }
}
const setToken = (token) => {
  try {
    if (token) localStorage.setItem(TOKEN_KEY, token)
    else localStorage.removeItem(TOKEN_KEY)
  } catch { /* 隐私模式下靠 cookie */ }
}

const isApiUrl = (url) => {
  const s = String(url || '')
  return s.startsWith(API_BASE) || s.startsWith('/api/')
}

let fetchInstalled = false
export function installFetchAuth() {
  if (fetchInstalled || typeof window === 'undefined') return
  fetchInstalled = true
  const originalFetch = window.fetch.bind(window)
  window.fetch = async (input, init = {}) => {
    const url = typeof input === 'string' ? input : input?.url
    if (!isApiUrl(url)) return originalFetch(input, init)
    const headers = new Headers(init.headers || (typeof input !== 'string' ? input.headers : undefined))
    const token = getToken()
    if (token && !headers.has('Authorization')) headers.set('Authorization', `Bearer ${token}`)
    const response = await originalFetch(input, { ...init, headers, credentials: 'include' })
    if (response.status === 401 && !String(url).includes('/auth/')) {
      setToken(null)
      window.dispatchEvent(new CustomEvent(UNAUTHORIZED_EVENT))
    }
    return response
  }
}

async function authRequest(path, body) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 65_000)
  try {
    const token = getToken()
    const response = await fetch(`${API_BASE}/auth${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      credentials: 'include',
      signal: controller.signal,
    })
    const data = await response.json().catch(() => ({}))
    if (!response.ok) {
      const err = new Error(data.error || '请求失败，请稍后重试')
      err.code = data.code
      err.status = response.status
      throw err
    }
    if (data.token) setToken(data.token)
    return data
  } catch (err) {
    if (err.name === 'AbortError') throw new Error('服务器唤醒较慢，请稍后再试一次')
    if (err instanceof TypeError) throw new Error('网络连接中断，请检查网络后重试')
    throw err
  } finally {
    clearTimeout(timer)
  }
}

export const fetchAuthMe = () => authRequest('/me')

/**
 * 登录门「暂时连不上」判据：无状态码（网络中断/唤醒超时）或网关类状态码
 * （408/429/502/503/504，后端冷启动/重启/边缘限流期常见）都应自动重试，
 * 不让老师手动点「重新连接」；401 等真错误不重试。
 * 2026-12-23 实测：后端 14:03 重启期 health 返回 429、工作台落到手动按钮。
 * 例外 BACKEND_SUSPENDED（2026-12-29）：后端暂停不是唤醒中，5 秒重试 12 次
 * 只会让老师干等约 1 分钟还误读「系统正在唤醒」；认到暂停码立即明示大白话，
 * 手动「重新连接」仍可点，恢复后点一次即进。
 */
export const isTransientAuthError = (err) =>
  err?.code !== 'BACKEND_SUSPENDED' &&
  (!err?.status || [408, 429, 502, 503, 504].includes(err.status))
export const setupPassword = (setupCode, password, confirmPassword) =>
  authRequest('/setup', { setupCode, password, confirmPassword })
export const loginWithPassword = (password) => authRequest('/login', { password })
export const resetPassword = (recoveryCode, password, confirmPassword) =>
  authRequest('/reset', { recoveryCode, password, confirmPassword })
export const logout = async () => {
  try { await authRequest('/logout', {}) } finally { setToken(null) }
}
