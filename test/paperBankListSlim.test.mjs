/**
 * 试卷题库列表接口瘦身回归锁（2026-12-15）
 *
 * 背景：GET /paper-bank/papers 的 withSourceFiles 把原始 metadata jsonb
 * 原样展开下发，同时又把其中前端要用的键（zeroTypoAudit / coverageAudit /
 * ocrReviewSummary / sourceFiles / folderId / pdfTextLayer…）逐个提成顶层
 * 字段，同一批审计明细传两遍。实测 13 份卷列表约 37.5KB，metadata 一项
 * 占约 18KB（约一半），且随卷数线性增长。前端唯一消费者
 * PaperBankWorkbench 只读提取后的顶层字段，不读 paper.metadata。
 *
 * 本锁死两条：
 *   ① withSourceFiles 下发前必须剔除原始 metadata；
 *   ② 前端不出现 paper.metadata 读法（真要读时先改后端契约再改本锁）。
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'
import test from 'node:test'
import assert from 'node:assert/strict'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const read = (rel) => readFileSync(resolve(ROOT, rel), 'utf8')

const stripComments = (s) => String(s)
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .replace(/<!--[\s\S]*?-->/g, '')
  .replace(/^\s*\/\/.*$/gm, '')

function checkListSlim(routesSrc, viewSrc) {
  const bad = []
  const s = stripComments(routesSrc)
  const a = s.indexOf('const withSourceFiles')
  const b = s.indexOf('const folderInputError', a)
  const body = a < 0 || b < 0 ? '' : s.slice(a, b)
  if (!body) return ['找不到 withSourceFiles 函数体']
  if (!/const\s*\{\s*metadata:\s*_\w+,\s*\.\.\.rest\s*\}\s*=\s*r/.test(body)) {
    bad.push('withSourceFiles 未在下发前剔除原始 metadata（列表会重复传审计明细）')
  }
  if (/\.\.\.r\b/.test(body)) bad.push('withSourceFiles 仍展开 ...r，metadata 会被带出去')
  // 提取字段必须还在，瘦身不能把前端要用的顶层字段一起删掉
  for (const f of ['question_files', 'answer_files', 'ocr_review', 'zero_typo',
    'pdf_text_layer', 'coverage_audit', 'coverage_summary', 'folder_id']) {
    if (!new RegExp(`\\b${f}:`).test(body)) bad.push(`withSourceFiles 缺少顶层字段 ${f}`)
  }
  if (/\bpaper\.metadata\b|\bp\.metadata\b/.test(stripComments(viewSrc))) {
    bad.push('前端开始读 paper.metadata，与列表瘦身契约冲突')
  }
  return bad
}

test('列表接口不下发原始 metadata，提取字段齐全', () => {
  const bad = checkListSlim(
    read('server/routes/paperBank.js'),
    read('src/workbench/views/PaperBankWorkbench.vue'),
  )
  assert.deepEqual(bad, [])
})

test('反向自检：写坏的版本必须判红', () => {
  const routes = read('server/routes/paperBank.js')
  const view = read('src/workbench/views/PaperBankWorkbench.vue')
  const broken = routes.replace('...rest,', '...r,')
  assert.notEqual(broken, routes)
  assert.ok(checkListSlim(broken, view).length > 0, '展开 ...r 应判红')
  const brokenView = `${view}\nconst x = paper.metadata\n`
  assert.ok(checkListSlim(routes, brokenView).length > 0, '前端读 paper.metadata 应判红')
})
