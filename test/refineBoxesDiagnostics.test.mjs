// 回归锁：量框诊断必须覆盖 refine-boxes 每条出口（2026-12-16）。
// 此前只有真量框写 _lastRefineBoxes，命中缓存/无图/无题/下载失败/异常都不写，
// health.refineBoxes=null 分不清「没请求」还是「请求了没量成」，不变量核查无证据。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const ROOT = resolve(import.meta.dirname, '..')
const src = readFileSync(resolve(ROOT, 'server/index.js'), 'utf8').replace(/\r\n/g, '\n')

function refineBody() {
  const start = src.indexOf("app.post('/api/questions/task/:taskId/refine-boxes'")
  assert.ok(start > 0, '未找到 refine-boxes 端点')
  const end = src.indexOf("app.get('/api/questions/search'", start)
  assert.ok(end > start, '未找到 refine-boxes 端点结束标记')
  return src.slice(start, end)
}

test('refine-boxes: 每条出口都写诊断 outcome', () => {
  const body = refineBody()
  for (const outcome of ['cached', 'no-image', 'no-questions', 'image-download-failed', 'measure-failed', 'measured', 'exception']) {
    assert.ok(body.includes(`'${outcome}'`), `出口 ${outcome} 未写诊断，health 会误报 null`)
  }
  assert.ok(!body.includes('_lastRefineBoxes = {'), '端点内不得再直写诊断，统一走 recordRefineBoxesDiag')
})

test('refine-boxes: 诊断保留旧字段并带 outcome/cached', () => {
  const m = src.match(/const recordRefineBoxesDiag =[\s\S]*?\n\}/)
  assert.ok(m, '未找到 recordRefineBoxesDiag')
  for (const field of ['at:', 'page', 'outcome', 'cached', 'questions', 'boxes', 'error']) {
    assert.ok(m[0].includes(field), `诊断缺字段 ${field}`)
  }
})

test('refine-boxes: health 保留最近40条多页明细（第1页证据不被第2页覆盖）', () => {
  assert.ok(src.includes('refineBoxesHistory: getRefineBoxesHistory()'), 'health 未暴露 refineBoxesHistory')
  assert.ok(src.includes('_refineBoxesHistory.push(_lastRefineBoxes)'), '诊断未进历史环')
  assert.ok(src.includes('_refineBoxesHistory.length > 40'), '历史环未封顶40条')
  assert.ok(src.includes('task: String(taskId).slice(0, 8)'), '诊断未带任务短号，多页明细分不清哪份卷')
})

test('refine-boxes: 真量框出口也带任务短号且同页重复不刷满历史', () => {
  assert.ok(src.includes("'measured', { task: String(taskId).slice(0, 8)"), 'measured 出口漏带任务短号')
  assert.ok(src.includes('prev.task === task && prev.page === page'), '同页重复量框未去重')
})
