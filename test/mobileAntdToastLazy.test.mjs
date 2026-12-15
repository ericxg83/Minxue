/**
 * mobileAntdToastLazy.test.mjs —— 移动端首屏不预载 antd-mobile 回归锁（2026-12-15）
 *
 * 背景：StudentSwitcher / WorksheetPicker / ImageCropper 被 App 静态导入，
 * 三者只为 Toast.show 静态 import antd-mobile，把整个 antd-mobile chunk
 * （JS+CSS gzip 约 151KB，占首屏预载约 38%）拖进首屏。改为经
 * src/utils/antdToast.js 动态 import，用到时才加载。
 * 其余 antd-mobile 静态导入都在懒加载页（PrintPreview/RetryTask/WeeklyReport）。
 *
 * 锁的是导入方式；真实预载清单须构建后看 dist/index.html。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf-8')

const STATIC_COMPONENTS = [
  'src/components/StudentSwitcher/index.jsx',
  'src/components/WorksheetPicker/index.jsx',
  'src/components/ImageCropper/index.jsx',
]

test('App 静态导入链上的组件不得静态 import antd-mobile', () => {
  for (const rel of STATIC_COMPONENTS) {
    const src = read(rel)
    assert.ok(
      !/^import .* from 'antd-mobile'/m.test(src),
      `${rel} 不得静态导入 antd-mobile，否则整包回到首屏预载`
    )
    assert.ok(
      src.includes("import { showAntdToast } from '../../utils/antdToast'"),
      `${rel} 应经 antdToast 动态加载 Toast`
    )
    assert.ok(!src.includes('Toast.show('), `${rel} 不应再直调 Toast.show`)
  }
})

test('antdToast helper 动态 import 且失败不打断主流程', () => {
  const helper = read('src/utils/antdToast.js')
  assert.ok(helper.includes("import('antd-mobile')"), 'helper 须动态 import antd-mobile')
  assert.ok(helper.includes('.catch('), 'helper 须兜住 chunk 加载失败')
})
