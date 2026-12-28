/**
 * workbenchFirstScreenParallel.test.mjs —— 工作台三页首屏请求并行回归锁（2026-12-15）
 *
 * 背景：11:00 轮首屏串行审计的后续。学习诊断（学生名单→全班统计）、
 * 好题甄选（章节树→列表）、周末班课件（两棵树→学生名单）首屏各串行多等一个往返，
 * 而这些请求互不依赖（统计只看周期、列表首屏未选章节、学生名单与树无关）。
 * 改为 Promise.all 并行；依赖顺序的后处理（?studentId=、applyKpIdsFromQuery）
 * 仍等全部回来再跑。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const read = (name) =>
  fs.readFileSync(path.join(ROOT, 'src', 'workbench', 'views', name), 'utf-8')

test('学习诊断：学生名单与全班统计并行，?studentId= 处理在后', () => {
  const vue = read('WeeklyReportWorkbench.vue')
  const mount = vue.slice(vue.indexOf('onMounted(async () => {'))
  assert.ok(
    mount.includes('await Promise.all([loadStudents(), loadSummary(), loadClassWeakness()])'),
    '学生名单与全班统计须 Promise.all 并行'
  )
  assert.ok(!mount.includes('await loadStudents()\n  await loadSummary()'), '不得回到串行')
  assert.ok(
    mount.indexOf('Promise.all([loadStudents(), loadSummary(), loadClassWeakness()])') <
      mount.indexOf('requestedStudentId'),
    '?studentId= 处理须在两者都回来之后'
  )
})

test('好题甄选：章节树与列表并行', () => {
  const vue = read('CuratedQuestionsWorkbench.vue')
  const mount = vue.slice(vue.indexOf('onMounted(async () => {'))
  assert.ok(
    mount.includes('await Promise.all([loadChapterTree(), load()])'),
    '章节树与列表须 Promise.all 并行'
  )
  assert.ok(!mount.includes('await loadChapterTree()\n  await load()'), '不得回到串行')
})

test('周末班课件：两棵树与学生名单并行，applyKpIdsFromQuery 在后', () => {
  const vue = read('WeekendHandout.vue')
  const mount = vue.slice(vue.indexOf('onMounted(async () => {'))
  assert.ok(
    mount.includes('await Promise.all([loadChapterTree(), loadKpTree(), loadStudents()])'),
    '章节树/考点树/学生名单须 Promise.all 并行'
  )
  assert.ok(
    mount.indexOf('Promise.all([loadChapterTree(), loadKpTree(), loadStudents()])') <
      mount.indexOf('applyKpIdsFromQuery()'),
    'applyKpIdsFromQuery 须在全部回来之后'
  )
  // 停课过滤口径不变（抽函数时不得丢）
  assert.ok(vue.includes("s.enrollment_status !== 'paused'"), '停课学生过滤须保留')
})

test('试卷题库：卷列表与题目列表并行，甄选消费/轮询判定在后', () => {
  const vue = read('PaperBankWorkbench.vue')
  const mount = vue.slice(vue.lastIndexOf('onMounted(async () => {'))
  assert.ok(
    mount.includes('await Promise.all([loadPapers(), loadQuestions()])'),
    '卷列表与题目列表须 Promise.all 并行（题目查询只看筛选默认值，不读 papers）'
  )
  assert.ok(
    mount.indexOf('Promise.all([loadPapers(), loadQuestions()])') <
      mount.indexOf('consumeCuratedExport()'),
    'consumeCuratedExport 须在两者都回来之后'
  )
  assert.ok(
    mount.indexOf('consumeCuratedExport()') < mount.indexOf('anyParsing()'),
    '解析/审计轮询判定须在卷列表回来之后'
  )
})
