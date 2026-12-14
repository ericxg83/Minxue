/**
 * directUpload.test.mjs —— 前端直传 OSS + 预热等够 + 轮询/列表瘦身回归锁（2026-12-12）
 *
 * 背景：上传卡顿排查结论——图片上海→Oregon→上海绕圈、预热 15s 等不完
 * 冷启动（实测约 23s）、列表 30s 轮询 + 完整 result JSONB 全量回传。
 * 用户批准 B（预热等够+可见状态）/ C 进阶版（直传上海 OSS，旧路径兜底）/
 * F（processing 时 5s 轮询 + 列表 result 摘要）。保活窗口未动。
 *
 * 锁的口径：
 *  ① 直传约束：单 key policy、大小区间、类型锁死、HEIC 不直传、key 归属核验；
 *  ② 去重三路径共用 findDedupTask/createTaskFromImages，不许直传另写一套；
 *  ③ 直传失败回退旧路径，409 去重信号不回退；
 *  ④ 列表 result 摘要保留前端实际读的字段（retryAlign 仅 wrong_retry）；
 *  ⑤ 预热 60s + onSlow 可见状态；有未完成任务 5s 轮询、否则 30s。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  validateDirectUploadFiles,
  buildPostPolicy,
  isDirectUploadKey,
  mergeDirectUploadCorsRules,
  summarizeTaskResult,
  DIRECT_UPLOAD_LIMITS,
} from '../server/services/directUploadService.js'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf-8')

// ── ① 直传文件校验 ──

test('正常 jpg/png/webp 通过且 Content-Type 按扩展名归一', () => {
  const r = validateDirectUploadFiles([
    { name: 'a.jpg', size: 500_000, type: '' },
    { name: 'b.PNG', size: 2048, type: 'image/png' },
    { name: 'c.webp', size: 3000 },
  ])
  assert.equal(r.ok, true)
  assert.deepEqual(r.files.map(f => f.contentType), ['image/jpeg', 'image/png', 'image/webp'])
})

test('HEIC 不走直传（需后端转码），返回 UNSUPPORTED 供前端回退', () => {
  const r = validateDirectUploadFiles([{ name: 'IMG_1.HEIC', size: 8_000_000, type: 'image/heic' }])
  assert.equal(r.ok, false)
  assert.equal(r.code, 'DIRECT_UPLOAD_UNSUPPORTED')
})

test('非图片扩展名/超限/过小/空清单一律拒绝', () => {
  assert.equal(validateDirectUploadFiles([{ name: 'a.pdf', size: 5000 }]).ok, false)
  assert.equal(validateDirectUploadFiles([{ name: 'a.jpg', size: 21 * 1024 * 1024 }]).ok, false)
  assert.equal(validateDirectUploadFiles([{ name: 'a.jpg', size: 100 }]).ok, false)
  assert.equal(validateDirectUploadFiles([]).ok, false)
  assert.equal(validateDirectUploadFiles(Array.from({ length: 21 }, (_, i) => ({ name: `${i}.jpg`, size: 5000 }))).ok, false)
})

// ── ① policy 约束 ──

test('POST policy 只授权单 key + 大小区间 + 类型锁死', () => {
  const p = buildPostPolicy({
    bucket: 'minxue-app-oss',
    key: 'images/s1/20261212/550e8400-e29b-41d4-a716-446655440000.jpg',
    contentType: 'image/jpeg',
    expiresAt: new Date('2026-12-12T01:00:00Z'),
  })
  assert.equal(p.expiration, '2026-12-12T01:00:00.000Z')
  assert.deepEqual(p.conditions, [
    { bucket: 'minxue-app-oss' },
    ['eq', '$key', 'images/s1/20261212/550e8400-e29b-41d4-a716-446655440000.jpg'],
    ['content-length-range', DIRECT_UPLOAD_LIMITS.MIN_FILE_SIZE, DIRECT_UPLOAD_LIMITS.MAX_FILE_SIZE],
    ['eq', '$Content-Type', 'image/jpeg'],
    ['eq', '$success_action_status', '200'],
  ])
})

test('complete 的 key 核验：形态 + 学生段必须一致', () => {
  const key = 'images/stu-1/20261212/550e8400-e29b-41d4-a716-446655440000.jpg'
  assert.equal(isDirectUploadKey(key, 'stu-1'), true)
  assert.equal(isDirectUploadKey(key, 'stu-2'), false, '别人的 key 不能冒充')
  assert.equal(isDirectUploadKey('images/stu-1/20261212/../../secret.jpg', 'stu-1'), false)
  assert.equal(isDirectUploadKey('paper-bank/vec/x/1.svg', 'stu-1'), false)
  assert.equal(isDirectUploadKey('images/stu-1/20261212/not-a-uuid.jpg', 'stu-1'), false)
  assert.equal(isDirectUploadKey(null, 'stu-1'), false)
})

// ── ① bucket CORS 合并：只加不删 ──

test('CORS 合并保留已有规则、追加直传规则；已覆盖则不写', () => {
  const existing = [{ allowedOrigin: ['https://example.com'], allowedMethod: ['GET'] }]
  const merged = mergeDirectUploadCorsRules(existing)
  assert.equal(merged.changed, true)
  assert.equal(merged.rules.length, 2)
  assert.deepEqual(merged.rules[0].allowedOrigin, existing[0].allowedOrigin, '已有规则 origin 不得改写/删除')
  assert.deepEqual(merged.rules[0].allowedMethod, existing[0].allowedMethod, '已有规则 method 不得改写/删除')
  assert.ok(merged.rules[1].allowedOrigin.includes('https://minxue.pages.dev'))
  assert.ok(merged.rules[1].allowedMethod.includes('POST'))

  const again = mergeDirectUploadCorsRules(merged.rules)
  assert.equal(again.changed, false, '已覆盖时不得重复写 bucket')

  const empty = mergeDirectUploadCorsRules([])
  assert.equal(empty.changed, true)
  assert.equal(empty.rules.length, 1)
})

// ── ④ 列表 result 摘要 ──

test('摘要保留前端实际读的字段，砍掉大字段', () => {
  const full = {
    progress: 100, questionCount: 20, wrongCount: 3, emptyCount: 1, pendingCount: 2,
    error: null, ocrTruncated: 0, figureMissingRefs: 1, autoReviewed: true,
    refinedBoxes: { q1: { x: 1 } }, retryAlign: [{ questionId: 'q1' }],
    rawOcrText: 'x'.repeat(5000),
  }
  const s = summarizeTaskResult(full, 'homework')
  assert.equal(s.questionCount, 20)
  assert.equal(s.wrongCount, 3)
  assert.equal(s.pendingCount, 2)
  assert.equal(s.autoReviewed, true)
  assert.equal(s.refinedBoxes, undefined, '大字段不进列表')
  assert.equal(s.rawOcrText, undefined)
  assert.equal(s.retryAlign, undefined, '普通作业不带 retryAlign')
})

test('wrong_retry 任务保留 retryAlign（复核页 paper 模式唯一来源）', () => {
  const s = summarizeTaskResult({ questionCount: 5, retryAlign: [{ questionId: 'q1', pageNumber: 1 }] }, 'wrong_retry')
  assert.deepEqual(s.retryAlign, [{ questionId: 'q1', pageNumber: 1 }])
})

test('摘要对 null/非对象原样返回，不抛错', () => {
  assert.equal(summarizeTaskResult(null, 'homework'), null)
  assert.equal(summarizeTaskResult(undefined, 'homework'), null)
})

// ── ②③⑤ 源码口径锁 ──

test('去重与建任务三路径共用同一 helper（直传不另写一套）', () => {
  const index = read('server/index.js')
  assert.ok(index.includes("app.post('/api/tasks/upload/presign'"))
  assert.ok(index.includes("app.post('/api/tasks/upload/complete'"))
  // presign/complete/旧 upload 都走 findDedupTask；建任务都走 createTaskFromImages
  assert.ok((index.match(/findDedupTask\(/g) || []).length >= 3, '旧 upload + presign + complete 三处调用')
  assert.ok((index.match(/createTaskFromImages\(/g) || []).length >= 2, '旧路径 + complete 两处调用')
  // complete 必须核验 key 归属与 HEAD 落盘
  assert.ok(index.includes('isDirectUploadKey(f?.key, resolvedStudentId)'))
  assert.ok(index.includes('headObjectMeta(f.key)'))
})

test('前端直传失败回退旧路径，409 去重信号不回退，HEIC 整批走旧路径', () => {
  const svc = read('src/services/taskService.js')
  assert.ok(svc.includes("'/tasks/upload/presign'"))
  assert.ok(svc.includes("'/tasks/upload/complete'"))
  assert.ok(svc.includes('uploadViaBackendMultipart'), '旧路径保留作兜底')
  assert.ok(svc.includes("err?.code === 'EXISTING_FAILED_TASK'"), '409 必须上抛不回退')
  assert.ok(svc.includes('files.some(isHeicFile)'), 'HEIC 整批走旧路径')
  assert.ok(svc.includes('Promise.all(uploads.map'), '多页并行直传')
})

test('预热等够 60s 且慢时有可见状态；选学生/打开暂存区提前预热', () => {
  const http = read('src/services/httpCore.js')
  assert.ok(http.includes('warmUpConnection(timeout = 60_000'), '预热超时必须是 60s（冷启动实测约 23s）')
  assert.ok(http.includes('onSlow'), '慢时回调 UI 显示唤醒状态')
  assert.ok(http.includes('export function warmUpInBackground()'))
  const flow = read('src/hooks/useUploadFlow.js')
  assert.ok(flow.includes('正在唤醒服务器'))
  assert.ok((flow.match(/warmUpInBackground\(\)/g) || []).length >= 3, '打开暂存区/重练暂存/拍照入口提前预热')
  const app = read('src/App.jsx')
  assert.ok(app.includes('warmUpInBackground()'), '选学生提前预热')
})

test('F：有未完成任务 5s 轮询、否则 30s；列表接口回摘要', () => {
  const app = read('src/App.jsx')
  assert.ok(app.includes('hasPendingTasks ? 5000 : 30000'))
  const index = read('server/index.js')
  assert.ok(index.includes('result: summarizeTaskResult(row.result, row.task_type)'))
})

test('签发字段名对齐 ali-oss：大写 Signature 必须映射成前端读的 signature', () => {
  const oss = read('server/services/ossService.js')
  assert.ok(oss.includes('Signature: signature'), 'ali-oss calculatePostSignature 返回大写 Signature')
  assert.ok(!oss.includes('const { policy, signature }'), '小写解构拿到 undefined，直传必被拒签（2026-12-14 实测）')
  const svc = read('src/services/taskService.js')
  assert.ok(svc.includes("form.append('signature', upload.signature)"), '前端表单字段与后端返回字段须一致')
})

test('CORS 探活在失败冷却之前：控制台改对后立刻自愈，冷却不续期', () => {
  const oss = read('server/services/ossService.js')
  const probeAt = oss.indexOf("method: 'OPTIONS'")
  const cooldownAt = oss.indexOf("err.code = 'DIRECT_CORS_COOLDOWN'")
  assert.ok(probeAt > 0 && cooldownAt > probeAt, '探活必须先于冷却快速失败')
  assert.ok(oss.includes("e?.code !== 'DIRECT_CORS_COOLDOWN'"), '冷却失败不得刷新失败时刻')
})
