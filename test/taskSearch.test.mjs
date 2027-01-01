import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { matchesTaskSearch } from '../src/utils/taskSearch.js'

const ROOT = resolve(import.meta.dirname, '..')

test('卷号前缀能定位作业卡（health 审计样本口径）', () => {
  const item = { id: '3ca7bc9d-1111-2222-3333-444455556666', studentName: '甲', name: '作业' }
  assert.equal(matchesTaskSearch(item, '3ca7bc9d'), true)
  assert.equal(matchesTaskSearch(item, '3CA7BC9D'), true)
  assert.equal(matchesTaskSearch(item, '06447323'), false)
})

test('重练卡靠背后答卷 task id 命中（审计样本是 tasks 表 id）', () => {
  const item = { id: 'exam-id', studentName: '乙', name: '重练', taskIds: ['bf9a7f2b-aaaa'] }
  assert.equal(matchesTaskSearch(item, 'bf9a7f2b'), true)
})

test('学生名/卷名子串、空关键词全匹配', () => {
  const item = { id: 'x', studentName: '陈昊煜', name: '勾股定理作业' }
  assert.equal(matchesTaskSearch(item, '昊煜'), true)
  assert.equal(matchesTaskSearch(item, '勾股'), true)
  assert.equal(matchesTaskSearch(item, ''), true)
  assert.equal(matchesTaskSearch(item, '  '), true)
  assert.equal(matchesTaskSearch(null, 'x'), false)
})

test('批改中心接线：搜索框+列表与来源计数共用同一匹配口径', () => {
  const src = readFileSync(resolve(ROOT, 'src/workbench/views/GradeCenterWorkbench.vue'), 'utf8')
  assert.ok(src.includes('matchesTaskSearch'), '须引入 matchesTaskSearch')
  assert.ok(src.includes('搜卷号'), '须有卷号搜索框')
  assert.ok(src.includes('taskIds: pages.map'), '重练卡须带答卷 taskIds 供搜索')
  // 列表与来源 tab 计数都过搜索口径，徽标数与列表行数不分叉
  assert.match(src, /visibleTasks[\s\S]{0,300}matchesTaskSearch\(item, searchKeyword\.value\)/)
  assert.match(src, /sourceTabs[\s\S]{0,300}matchesTaskSearch\(item, searchKeyword\.value\)/)
})
