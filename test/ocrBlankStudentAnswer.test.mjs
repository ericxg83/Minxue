import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(__dirname, '..')

// 2026-12-15 朱思诺期末复习 Day04 第 4 题事故：
// 填空横线空着，学生只在旁边写了代入两根的草稿，OCR 模型把推导出的
// (x-3)(x+2) 填进 student_answer，系统判对并假推进错题本档位，
// 老师手批才发现没答。根因是主 OCR 提示词对 student_answer 没有
// 「空题填 null / 草稿不算答案 / 不许推导补全」规则（练习册提示词有
// 「没有则填 null」，主提示词没有）。
// 本测试不调 AI，只断言两份提示词都含这条规则，防止重构时丢掉。

const RULE_MARKER = 'student_answer 空题与草稿隔离'
const BLANK_CLAUSE = '答题位置空着'
const NO_DERIVE_CLAUSE = '绝不能根据草稿推导出结果填进去'
const SCRATCH_CLAUSE = '草稿/演算过程（代入、列式、中间结果）不是学生答案'

test('buildOCRPrompt 含空题与草稿隔离规则', async () => {
  const { buildOCRPrompt } = await import(pathToFileURL(resolve(ROOT, 'server/config/ai.js')).href)
  const prompt = buildOCRPrompt()
  assert.ok(prompt.includes(RULE_MARKER), 'buildOCRPrompt 应包含空题与草稿隔离规则')
  assert.ok(prompt.includes(BLANK_CLAUSE), '应写明答题位置空着填 null')
  assert.ok(prompt.includes(NO_DERIVE_CLAUSE), '应禁止根据草稿推导补全 student_answer')
  assert.ok(prompt.includes(SCRATCH_CLAUSE), '应写明草稿/演算过程不是学生答案')
})

test('worker.js workbookPrompt 含同一条空题规则', () => {
  const src = readFileSync(resolve(ROOT, 'server/worker.js'), 'utf8')
  assert.ok(src.includes(NO_DERIVE_CLAUSE), 'workbookPrompt 应禁止根据草稿推导补全 student_answer')
  assert.ok(src.includes('答题位置空着填 null'), 'workbookPrompt 应写明答题位置空着填 null')
})
