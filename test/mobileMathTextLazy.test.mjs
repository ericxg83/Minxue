/**
 * mobileMathTextLazy.test.mjs —— 移动端首屏不预载 MathText(KaTeX) 回归锁（2026-12-15）
 *
 * 背景：默认首页不用 MathText，但错题本页、组卷历史页（经 ExamDetailModal→
 * GradingDetailSheet）、错题详情弹窗被 App 静态导入，把 mathText chunk
 * （gzip 约 81KB）+ katex 拖进首屏预载。三者改为 lazyWithRetry 后，
 * 点开对应 tab/弹窗时才加载。
 *
 * 锁的是 App 的导入方式；真实预载清单须构建后看 dist/index.html。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const app = fs.readFileSync(path.join(ROOT, 'src', 'App.jsx'), 'utf-8')

const LAZY = [
  ['WrongBookPage', './pages/WrongBookPage'],
  ['ExamPage', './pages/ExamPage'],
  ['WrongQuestionDetailModal', './components/WrongQuestionDetailModal']
]

test('含 MathText 的非首页页/弹窗不得被 App 静态导入', () => {
  for (const [name, mod] of LAZY) {
    assert.ok(
      !new RegExp(`^import ${name} from '${mod.replace(/\//g, '\\/')}'`, 'm').test(app),
      `${name} 不得静态导入，否则 MathText(KaTeX) 回到首屏预载`
    )
  }
})

test('三者经 lazyWithRetry 懒加载且用法包 Suspense', () => {
  for (const [name, mod] of LAZY) {
    assert.ok(
      app.includes(`const ${name} = lazyWithRetry(() => import('${mod}'))`),
      `${name} 应经 lazyWithRetry 懒加载`
    )
  }
  for (const key of ['page-wrongbook', 'page-exam', 'wrong-detail']) {
    assert.ok(
      app.includes(`<Suspense key='${key}' fallback={<LazyFallback />}>`),
      `${key} 用法须包 Suspense`
    )
  }
})
