import { useCallback, useEffect, useState } from 'react'
import {
  fetchAuthMe,
  setupPassword,
  loginWithPassword,
  resetPassword,
  isTransientAuthError,
  UNAUTHORIZED_EVENT,
} from '../services/authClient'

const styles = {
  page: {
    minHeight: '100dvh', display: 'flex', alignItems: 'center', justifyContent: 'center',
    padding: '24px 16px', background: 'linear-gradient(160deg, #eef2ff 0%, #f8fafc 60%)',
    fontFamily: 'inherit', boxSizing: 'border-box',
  },
  card: {
    width: '100%', maxWidth: 400, background: '#fff', borderRadius: 16,
    padding: '32px 28px', boxShadow: '0 12px 40px rgba(79, 70, 229, 0.12)',
    boxSizing: 'border-box',
  },
  brand: { fontSize: 22, fontWeight: 700, color: '#4f46e5', margin: '0 0 4px' },
  sub: { fontSize: 14, color: '#64748b', margin: '0 0 24px', lineHeight: 1.6 },
  label: { display: 'block', fontSize: 14, fontWeight: 600, color: '#334155', margin: '16px 0 6px' },
  input: {
    width: '100%', height: 48, fontSize: 16, padding: '0 14px', boxSizing: 'border-box',
    border: '1px solid #cbd5e1', borderRadius: 10, outline: 'none',
  },
  button: {
    width: '100%', height: 48, marginTop: 24, fontSize: 16, fontWeight: 600,
    color: '#fff', background: '#6366f1', border: 'none', borderRadius: 10, cursor: 'pointer',
  },
  link: {
    display: 'block', margin: '16px auto 0', fontSize: 14, color: '#6366f1',
    background: 'none', border: 'none', cursor: 'pointer', padding: 8,
  },
  error: {
    marginTop: 16, padding: '10px 14px', fontSize: 14, lineHeight: 1.5,
    color: '#b91c1c', background: '#fef2f2', borderRadius: 10,
  },
  hint: { fontSize: 14, color: '#64748b', lineHeight: 1.6, margin: '8px 0 0' },
}

/** 登录门：未登录不渲染主应用（不发任何数据请求）。mode: loading|setup|login|forgot|error|authed */
export default function LoginGate({ children }) {
  const [mode, setMode] = useState('loading')
  const [code, setCode] = useState('')
  const [password, setPassword] = useState('')
  const [confirm, setConfirm] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  const check = useCallback(async (attempt = 0) => {
    setMode('loading')
    setError(attempt > 0 ? `系统正在唤醒，自动重试第 ${attempt} 次…` : '')
    try {
      const me = await fetchAuthMe()
      setError('')
      setMode(me.authenticated ? 'authed' : me.configured ? 'login' : 'setup')
    } catch (err) {
      // 与工作台同口径：冷启动/重启/网络抖动自动重试（每 5 秒、最多 12 次），
      // 不让老师手动点「重新连接」；网关类状态码（429/502/503/504）同样重试。
      if (isTransientAuthError(err) && attempt < 12) {
        await new Promise(r => setTimeout(r, 5000))
        return check(attempt + 1)
      }
      setError(err.message)
      setMode('error')
    }
  }, [])

  useEffect(() => { check() }, [check])

  useEffect(() => {
    const onUnauthorized = () => { setPassword(''); setMode('login') }
    window.addEventListener(UNAUTHORIZED_EVENT, onUnauthorized)
    return () => window.removeEventListener(UNAUTHORIZED_EVENT, onUnauthorized)
  }, [])

  if (mode === 'authed') return children

  const submit = async (e) => {
    e.preventDefault()
    if (busy) return
    setError('')
    if ((mode === 'setup' || mode === 'forgot') && password !== confirm) {
      setError('两次输入的口令不一致')
      return
    }
    setBusy(true)
    try {
      if (mode === 'setup') await setupPassword(code.trim(), password, confirm)
      else if (mode === 'forgot') await resetPassword(code.trim(), password, confirm)
      else await loginWithPassword(password)
      setCode(''); setPassword(''); setConfirm('')
      setMode('authed')
    } catch (err) {
      setError(err.message)
      if (err.code === 'ALREADY_CONFIGURED') setMode('login')
      if (err.code === 'AUTH_NOT_CONFIGURED') setMode('setup')
    } finally {
      setBusy(false)
    }
  }

  const titles = {
    loading: ['敏学', '正在打开，请稍等…'],
    setup: ['首次设置口令', '这是第一次使用登录。输入设置码，再给自己定一个口令（至少 8 位），以后打开系统输这个口令即可。'],
    login: ['敏学', '输入口令进入系统。这台设备会记住 30 天。'],
    forgot: ['重设口令', '输入恢复码（就是首次设置用的设置码），再定一个新口令。'],
    error: ['敏学', '暂时连不上服务器。'],
  }
  const [title, sub] = titles[mode]

  return (
    <div style={styles.page}>
      <div style={styles.card}>
        <p style={styles.brand}>{title}</p>
        <p style={styles.sub}>{mode === 'loading' && error ? error : sub}</p>
        {mode === 'error' && (
          <>
            {error && <div style={styles.error}>{error}</div>}
            <button style={styles.button} onClick={() => check()}>重新连接</button>
          </>
        )}
        {(mode === 'setup' || mode === 'login' || mode === 'forgot') && (
          <form onSubmit={submit}>
            {(mode === 'setup' || mode === 'forgot') && (
              <>
                <label style={styles.label} htmlFor="auth-code">{mode === 'setup' ? '设置码' : '恢复码'}</label>
                <input
                  id="auth-code" style={styles.input} value={code} autoComplete="off"
                  onChange={(e) => setCode(e.target.value)} required
                />
              </>
            )}
            <label style={styles.label} htmlFor="auth-password">{mode === 'login' ? '口令' : '新口令（至少 8 位）'}</label>
            <input
              id="auth-password" style={styles.input} type="password" value={password}
              autoComplete={mode === 'login' ? 'current-password' : 'new-password'}
              onChange={(e) => setPassword(e.target.value)} required autoFocus={mode === 'login'}
            />
            {(mode === 'setup' || mode === 'forgot') && (
              <>
                <label style={styles.label} htmlFor="auth-confirm">再输入一次口令</label>
                <input
                  id="auth-confirm" style={styles.input} type="password" value={confirm}
                  autoComplete="new-password"
                  onChange={(e) => setConfirm(e.target.value)} required
                />
                <p style={styles.hint}>请把口令和设置码记好：口令忘了，凭设置码可以重设。</p>
              </>
            )}
            {error && <div style={styles.error}>{error}</div>}
            <button style={{ ...styles.button, opacity: busy ? 0.6 : 1 }} type="submit" disabled={busy}>
              {busy ? '请稍等…' : mode === 'setup' ? '设置并进入' : mode === 'forgot' ? '重设并进入' : '进入系统'}
            </button>
            {mode === 'login' && (
              <button type="button" style={styles.link} onClick={() => { setError(''); setMode('forgot') }}>
                忘记口令？
              </button>
            )}
            {mode === 'forgot' && (
              <button type="button" style={styles.link} onClick={() => { setError(''); setMode('login') }}>
                返回登录
              </button>
            )}
          </form>
        )}
      </div>
    </div>
  )
}
