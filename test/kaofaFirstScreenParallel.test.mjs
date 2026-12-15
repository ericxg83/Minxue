/**
 * kaofaFirstScreenParallel.test.mjs —— 考法库首屏请求并行 + 去重回归锁（2026-12-15）
 *
 * 背景：QuestionBankWorkbench onMounted 原先串行 await 目录→考点排序→分支列表→统计，
 * 3-4 个往返叠加；带 ?sub=similar / ?kpId= 进页时 applyRouteQuery 还先加载一遍、
 * onMounted 分支再加载一遍（重复请求）。改为 applyRouteQuery({load:false}) 只同步状态，
 * onMounted 用 Promise.all 并行发全部首屏请求；watch 路径仍走 applyRouteQuery() 默认加载（铁律 13）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const vue = fs.readFileSync(path.join(ROOT, 'src', 'workbench', 'views', 'QuestionBankWorkbench.vue'), 'utf-8')
const mount = vue.slice(vue.indexOf('onMounted(async()=>{'))

test('onMounted 首屏请求并行发，不串行 await', () => {
  assert.ok(mount.includes('applyRouteQuery({load:false})'), 'onMounted 须以 load:false 同步状态，避免与分支重复加载')
  assert.ok(
    mount.includes('Promise.all([loadTree(),loadKpRank(),branch,needSummary?loadSummary():null].filter(Boolean))'),
    '目录/考点排序/分支/统计须 Promise.all 并行'
  )
  assert.ok(!mount.includes('await loadKpRank()'), '不得回到串行 await loadKpRank()')
  assert.ok(!mount.includes('await loadSummary()'), '不得回到串行 await loadSummary()')
})

test('applyRouteQuery 默认仍加载（watch 同页改 query 路径，铁律 13）', () => {
  assert.ok(vue.includes('function applyRouteQuery({load=true}={})'), 'applyRouteQuery 默认 load=true')
  assert.ok(
    vue.includes('watch(()=>[route.query.kpId,route.query.line,route.query.sub],()=>applyRouteQuery())'),
    'watch 须保留且走默认加载'
  )
})

test('分支与统计口径不变：kaofa 必拉统计，kp 选了考点不拉统计', () => {
  assert.ok(mount.includes("const needSummary=activeLine.value==='kaofa'||!selectedKpId.value"))
  assert.ok(mount.includes("subMode.value==='similar'?loadSimilarGroups():loadTypes()"))
  assert.ok(mount.includes('selectedKpId.value?loadKpWorkbench():null'))
})
