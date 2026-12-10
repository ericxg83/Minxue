// judgements history / coverage 新接口的最小自检（不连数据库）。
//
// server/index.js 无法独立 import（import 即启动服务并连库），因此这里从源码中
// 切出 /api/judgements/history 与 /api/judgements/coverage 两段 handler 原文，
// 用桩 app/query/TABLES 加载后直接调用，验证真实 handler 的行为：
//   · history：按 question_id 分组、保持 created_at 升序、空入参短路不查库
//   · coverage：withoutJudgements = totalPending - withJudgements、缺 studentId 返回 400
// 另静态断言 getStudentMastery 的 SELECT 已包含 km.history 列。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const serverDir = join(dirname(fileURLToPath(import.meta.url)), '..')
const indexSrc = readFileSync(join(serverDir, 'index.js'), 'utf8')

function loadHandlers(queryImpl) {
  const start = indexSrc.indexOf("app.post('/api/judgements/history'")
  const end = indexSrc.indexOf('// Wrong Questions')
  assert.ok(start > 0 && end > start, '应能在 index.js 中定位 judgements history/coverage 两段 handler')
  const segment = indexSrc.slice(start, end)
  const handlers = {}
  const app = {
    post: (path, fn) => { handlers[`POST ${path}`] = fn },
    get: (path, fn) => { handlers[`GET ${path}`] = fn }
  }
  const TABLES = { JUDGEMENTS: 'judgements', WRONG_QUESTIONS: 'wrong_questions' }
  const query = (...args) => queryImpl(...args)
  new Function('app', 'query', 'TABLES', 'console', segment)(app, query, TABLES, console)
  return handlers
}

function fakeRes() {
  return {
    statusCode: 200,
    body: null,
    status(code) { this.statusCode = code; return this },
    json(payload) { this.body = payload; return this }
  }
}

test('history: 按题分组且保持升序，无记录的题不出现在 history 中', async () => {
  const rows = [
    { question_id: 'q1', is_correct: false, source: 'ai_ocr', created_at: '2026-09-03T00:00:00Z' },
    { question_id: 'q1', is_correct: false, source: 'ai_ocr', created_at: '2026-10-11T00:00:00Z' },
    { question_id: 'q1', is_correct: true, source: 'manual_review', created_at: '2026-12-09T00:00:00Z' },
    { question_id: 'q2', is_correct: false, source: 'ai_ocr', created_at: '2026-09-20T00:00:00Z' }
  ]
  const handlers = loadHandlers(async () => ({ rows }))
  const res = fakeRes()
  await handlers['POST /api/judgements/history'](
    { body: { studentId: 's1', questionIds: ['q1', 'q2', 'q3'] } }, res
  )
  assert.equal(res.body.success, true)
  assert.equal(res.body.judgements.length, 4)
  assert.equal(res.body.history.q1.length, 3)
  assert.deepEqual(
    res.body.history.q1.map(r => r.created_at),
    ['2026-09-03T00:00:00Z', '2026-10-11T00:00:00Z', '2026-12-09T00:00:00Z']
  )
  assert.equal(res.body.history.q2.length, 1)
  assert.equal(res.body.history.q3, undefined)
})

test('history: 空入参短路返回空结果且不查库', async () => {
  let queried = false
  const handlers = loadHandlers(async () => { queried = true; return { rows: [] } })
  const res = fakeRes()
  await handlers['POST /api/judgements/history']({ body: { studentId: 's1', questionIds: [] } }, res)
  assert.deepEqual(res.body, { success: true, judgements: [], history: {} })
  assert.equal(queried, false)
})

test('coverage: 返回总数/有记录/无记录（差值）', async () => {
  const handlers = loadHandlers(async () => ({ rows: [{ total_pending: 10, with_judgements: 7 }] }))
  const res = fakeRes()
  await handlers['GET /api/judgements/coverage']({ query: { studentId: 's1' } }, res)
  assert.equal(res.body.success, true)
  assert.equal(res.body.totalPending, 10)
  assert.equal(res.body.withJudgements, 7)
  assert.equal(res.body.withoutJudgements, 3)
})

test('coverage: 缺 studentId 返回 400', async () => {
  const handlers = loadHandlers(async () => ({ rows: [] }))
  const res = fakeRes()
  await handlers['GET /api/judgements/coverage']({ query: {} }, res)
  assert.equal(res.statusCode, 400)
})

test('getStudentMastery 的 SELECT 包含 km.history', () => {
  const svc = readFileSync(join(serverDir, 'services', 'knowledgeMasteryService.js'), 'utf8')
  assert.ok(svc.includes('km.history'), 'getStudentMastery 应 SELECT km.history')
})
