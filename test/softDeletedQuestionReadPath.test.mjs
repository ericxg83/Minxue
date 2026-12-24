// 2026-12-24 跨页半截题二次自检：片段已软删，复核页仍显示半截题、
// 总题数15、列表16。根因：GET /questions/task 未过滤 deleted_at，
// question_count_live 未过滤 exclude，前端题目缓存30分钟不失效。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const index = readFileSync(new URL('../server/index.js', import.meta.url), 'utf8')
const api = readFileSync(new URL('../src/services/apiService.js', import.meta.url), 'utf8')

test('复核页题目接口过滤软删行', () => {
  const seg = index.slice(index.indexOf("app.get('/api/questions/task/:taskId'"))
  const start = seg.indexOf('WHERE q.task_id = $1')
  const where = seg.slice(start, seg.indexOf('ORDER BY', start))
  assert.match(where, /q\.deleted_at IS NULL/)
  assert.match(where, /review_status != 'exclude'/)
})

test('批量取题接口过滤软删行', () => {
  assert.match(index, /WHERE q\.id IN \(\$\{placeholders\}\) AND q\.deleted_at IS NULL/)
})

test('列表总题数与复核页同口径（软删+exclude 都不计）', () => {
  const lives = index.match(/question_count_live/g) || []
  assert.ok(lives.length >= 2)
  assert.match(index, /COUNT\(\*\) FILTER \(WHERE q\.review_status IS NULL OR q\.review_status != 'exclude'\)::int AS question_count_live/)
  assert.match(index, /AND \(q\.review_status IS NULL OR q\.review_status != 'exclude'\)\) AS question_count_live/)
})

test('前端题目缓存换键失效旧缓存且防御过滤软删', () => {
  assert.match(api, /questions_cache_v2_/)
  assert.match(api, /\.filter\(q => !q\.deleted_at\)/)
})
