// 标记停课刷新消失回归锁（2026-12-10）
//
// 事故：学生列表页「标记停课」点了显示成功、已停课能看到人，一刷新就没了。
// 根因：StudentsWorkbench 传的是下划线 { enrollment_status }，而 apiService.updateStudent
// 只转发驼峰 enrollmentStatus，下划线字段被 JSON.stringify 静默丢掉；服务端 PUT 收到
// 空更新照样返回 200，前端又是乐观更新，于是当场看着成功、数据库根本没改。
// 线上实测：老师新标记的 2 人不在库里，已停课仍只有 2026-10-17 的 1 人。
//
// 本锁三层都钉住，任一层退回旧写法都判红：
//   ① 列表页调用方必须用驼峰 enrollmentStatus
//   ② apiService 必须同时兼容驼峰与下划线，不得再静默丢字段
//   ③ 服务端 PUT 必须同时认驼峰与下划线别名
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const listVue = readFileSync(path.join(ROOT, 'src/workbench/views/StudentsWorkbench.vue'), 'utf8')
const apiService = readFileSync(path.join(ROOT, 'src/services/apiService.js'), 'utf8')
const server = readFileSync(path.join(ROOT, 'server/index.js'), 'utf8')

test('学生列表标记停课：调用方不得再传下划线 enrollment_status', () => {
  assert.doesNotMatch(
    listVue,
    /updateStudent\([^)]*\{\s*enrollment_status/,
    'StudentsWorkbench 又传 enrollment_status → 会被 apiService 丢掉，停课不落库'
  )
  assert.match(listVue, /updateStudent\(student\.id, \{ enrollmentStatus \}\)/)
})

test('apiService.updateStudent：驼峰与下划线两种写法都必须转发', () => {
  const start = apiService.indexOf('export const updateStudent')
  assert.notEqual(start, -1, '未找到 updateStudent')
  const segment = apiService.slice(start, start + 900)
  assert.match(
    segment,
    /enrollmentStatus:\s*updates\.enrollmentStatus \?\? updates\.enrollment_status/,
    'updateStudent 未做下划线兼容 → 换个调用方写法就会再次静默丢字段'
  )
})

test('服务端 PUT /students/:id：必须认下划线别名 enrollment_status', () => {
  const start = server.indexOf("app.put('/api/students/:id'")
  assert.notEqual(start, -1, '未找到 PUT /api/students/:id')
  const segment = server.slice(start, start + 900)
  assert.match(segment, /enrollment_status/, '服务端未认 enrollment_status 别名')
  assert.match(segment, /enrollmentStatusCamel \?\? enrollmentStatusSnake/)
})
