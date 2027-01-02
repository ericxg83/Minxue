/**
 * 工作台图标按需导入回归锁（2027-01-03 夜间轮）
 * main.js 曾 import * as ElementPlusIconsVue 并全局注册约290个图标，
 * 实际只用44个，全量图标把 element-plus 首屏包撑到 gzip 约315KB；
 * 改为使用处按名导入后降到约279KB。
 * 锁：①main.js 不再全量导入/注册图标；②工作台模板不再用
 * icon="Star" 这类靠全局注册解析的字符串图标（须 :icon 绑定导入组件）。
 */
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import assert from 'node:assert/strict'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

const vueFiles = (dir) => readdirSync(dir).flatMap((name) => {
  const p = join(dir, name)
  if (statSync(p).isDirectory()) return vueFiles(p)
  return name.endsWith('.vue') ? [p] : []
})

test('main.js 不全量导入 Element Plus 图标', () => {
  const main = readFileSync(join(ROOT, 'src/workbench/main.js'), 'utf8')
  assert.doesNotMatch(main, /import \* as \w+ from '@element-plus\/icons-vue'/)
  assert.doesNotMatch(main, /Object\.entries\(ElementPlusIconsVue\)/)
})

test('工作台模板无字符串 icon 属性（靠全局注册解析）', () => {
  const offenders = []
  for (const file of vueFiles(join(ROOT, 'src/workbench'))) {
    const src = readFileSync(file, 'utf8')
    // 只查模板里的 icon="PascalCase"（:icon 绑定与普通字符串属性不算）
    for (const m of src.matchAll(/(?<![:\w-])icon="([A-Z][A-Za-z]+)"/g)) {
      offenders.push(`${file.slice(ROOT.length + 1)}: icon="${m[1]}"`)
    }
  }
  assert.deepEqual(offenders, [])
})
