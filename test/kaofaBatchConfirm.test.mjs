/**
 * 考法库批量确认/忽略回归锁（2026-12-15，考法库激活第一步）
 * 语义必须与单条 confirm/ignore 一致：confirm 只收 draft→active，
 * ignore 只收 draft+auto→archived；已收录考法不得被批量操作顺带改动。
 * 内容收录与否由老师勾选决定，服务端不得自动确认任何一条。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const ROUTE = readFileSync(resolve(ROOT, 'server/routes/teachingQuestionTypes.js'), 'utf8')
const VUE = readFileSync(resolve(ROOT, 'src/workbench/views/QuestionBankWorkbench.vue'), 'utf8')

test('批量接口：confirm 只动 draft，ignore 只动 draft+auto', () => {
  assert.match(ROUTE, /router\.post\('\/batch'/)
  assert.match(ROUTE, /status = 'active'[\s\S]{0,200}status = 'draft' RETURNING id/)
  assert.match(ROUTE, /status = 'archived'[\s\S]{0,200}status = 'draft' AND source = 'auto' RETURNING id/)
  assert.match(ROUTE, /skipped/, '未处理到的 id 须如实回报 skipped，不得假装全成功')
})

test('前端：待确认列表有勾选与批量栏，且批量前二次确认', () => {
  assert.match(VUE, /checkedIds/)
  assert.match(VUE, /批量确认收录/)
  assert.match(VUE, /teaching-question-types\/batch/)
  assert.match(VUE, /ElMessageBox\.confirm\(action==='confirm'/, '批量操作前必须让老师再确认一次')
})
