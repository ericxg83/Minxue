import { createApp } from 'vue'
import 'katex/dist/katex.min.css'
import ElementPlus from 'element-plus'
import 'element-plus/dist/index.css'
import './styles/workbench-theme.css'
import * as ElementPlusIconsVue from '@element-plus/icons-vue'
import zhCn from 'element-plus/dist/locale/zh-cn.mjs'
import { createPinia } from 'pinia'
import App from './App.vue'
import router from './router'
import { installFetchAuth } from '../services/authClient'

installFetchAuth()

// ── 禁用 PWA 缓存 + 发版后旧标签自动更新（2026-12-28 诊断页事故）──
// 移动端入口早已注销 SW，工作台入口漏了：旧 SW/旧标签在发版后靠
// hash 路由切换不整页刷新，懒加载的还是旧 chunk（assets 一年 immutable），
// 页面会停在上一版（如诊断简化版已上线却仍显复杂版）。
// ① 注销任何已注册 SW 并清缓存存储（与 src/main.jsx 同口径）；
// ② 定期/切路由/回前台时回源拿 workbench.html（no-cache）比对入口
//    chunk hash，变了就整页刷新一次拿新版，session 内防循环。
;(function disableServiceWorkerCache() {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return
  try {
    navigator.serviceWorker.getRegistrations().then(registrations => {
      registrations.forEach(registration => registration.unregister())
    })
  } catch { /* ignore */ }
  if (typeof window !== 'undefined' && window.caches) {
    window.caches.keys().then(keys => {
      keys.forEach(key => window.caches.delete(key))
    }).catch(() => { /* ignore */ })
  }
})()

;(function staleBuildGuard() {
  if (typeof window === 'undefined' || typeof document === 'undefined') return
  const entryOf = (html) => (String(html || '').match(/assets\/workbench-[A-Za-z0-9_-]+\.js/) || [])[0] || ''
  const currentEntry = () => {
    const scripts = Array.from(document.querySelectorAll('script[src]'))
    for (const s of scripts) {
      const m = String(s.getAttribute('src') || '').match(/assets\/workbench-[A-Za-z0-9_-]+\.js/)
      if (m) return m[0]
    }
    return ''
  }
  const mine = currentEntry()
  if (!mine) return
  let checking = false
  const check = async () => {
    if (checking || document.hidden) return
    checking = true
    try {
      const res = await fetch(`/workbench.html?_v=${Date.now()}`, { cache: 'no-store' })
      if (!res.ok) return
      const latest = entryOf(await res.text())
      if (!latest || latest === mine) return
      const key = `wb-stale-reload:${latest}`
      try {
        if (sessionStorage.getItem(key)) return
        sessionStorage.setItem(key, String(Date.now()))
      } catch { /* sessionStorage 不可用也照常刷新 */ }
      window.location.reload()
    } catch { /* 网络失败不打扰，下轮再查 */ } finally {
      checking = false
    }
  }
  window.addEventListener('hashchange', check)
  document.addEventListener('visibilitychange', check)
  window.setInterval(check, 60000)
  // 打开即查：发版后新开/刷新若拿到旧入口（SW/浏览器缓存），不等切路由
  check()
  // 懒加载 chunk 已被新版删除时动态 import 失败、主区空白只剩侧栏：
  // 捕获后整页刷新拿新版，session 内只刷一次防循环。
  const reloadForStaleChunk = (msg) => {
    if (!/Failed to fetch dynamically imported module|Importing a module script failed|error loading dynamically imported module/i.test(String(msg || ''))) return
    try {
      // 时间窗而非 session 一次性：发版窗口刷新后仍可能拿到旧入口，
      // 一次性耗尽会让主区永久空白（2026-12-28 事故）。10 秒内不重复即可。
      const last = Number(sessionStorage.getItem('wb-chunk-reload') || 0)
      if (Date.now() - last < 10000) return
      sessionStorage.setItem('wb-chunk-reload', String(Date.now()))
    } catch { /* ignore */ }
    window.location.reload()
  }
  window.addEventListener('error', (e) => reloadForStaleChunk(e.message))
  window.addEventListener('unhandledrejection', (e) => reloadForStaleChunk(e.reason?.message || e.reason))
})()

const app = createApp(App)

// 全局错误处理（2026-10-02 补护栏）：渲染函数抛错时 Vue 默认只写 console，
// 页面会静默冻结——成长中心孤儿页曾因此带病运行数月无人知晓。
// 这里在控制台保留完整信息的同时，每次会话向负责人弹一次可见提示。
import { ElMessage } from 'element-plus'
let workbenchErrorToastShown = false
app.config.errorHandler = (err, _instance, info) => {
  console.error(`[工作台异常] ${info}:`, err)
  if (!workbenchErrorToastShown) {
    workbenchErrorToastShown = true
    try {
      ElMessage.error(`页面出现异常（${info}），部分内容可能未更新，请刷新页面；详情见控制台`)
    } catch { /* 提示失败不影响主流程 */ }
  }
}

app.use(createPinia())
app.use(router)
app.use(ElementPlus, { locale: zhCn })

// 注册所有图标
for (const [key, component] of Object.entries(ElementPlusIconsVue)) {
  app.component(key, component)
}

app.mount('#workbench-app')

