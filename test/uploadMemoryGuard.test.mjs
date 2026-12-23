/**
 * 2026-12-23 16:00 轮回归锁：练习册/题库上传用 memoryStorage 整份进内存，
 * 单文件上限曾写 500MB，免费实例内存约 512MB，一份大文件就能把批改服务
 * 一起挤崩重启（后端当日多次重启、原因未定案，此为已确认的内存风险口）。
 * 练习册 PDF 50MB（与全局错误处理注释原口径一致）、题库单文件 20MB
 * （与截图单张上限同口径），超限由全局 MulterError 处理给人话提示。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8')

test('内存上传单文件上限不再是500MB', () => {
  for (const f of ['server/routes/worksheets.js', 'server/routes/paperBank.js', 'server/index.js']) {
    assert.doesNotMatch(read(f), /fileSize:\s*500\s*\*/, f)
  }
})

test('练习册PDF上限50MB、题库单文件上限20MB', () => {
  assert.match(read('server/routes/worksheets.js'), /limits: \{ fileSize: 50 \* 1024 \* 1024 \}/)
  assert.match(read('server/routes/paperBank.js'), /limits: \{ fileSize: 20 \* 1024 \* 1024 \}/)
})
