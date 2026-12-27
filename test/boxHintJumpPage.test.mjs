/**
 * boxHintJumpPage.test.mjs — 「跳到第N页看框」跳回当前页回归锁（2026-12-27）
 *
 * 实锤：谭轶轩《期末复习Day02-1215》点第7题（卷面第6题，position 对位、
 * 痕迹在第2页），页面留在第1页并弹横幅「定位框记录在第 2 页」，
 * 点「跳到第 2 页看框」毫无反应，手动翻页才看到框。
 *
 * 根因两处：
 * ① currentQuestionBoxHint 的 pageIndex 直接用容器序号 i。单行 task 展开
 *    多页时每页都带着同一份 retryAlign，第2页的记录在第1页容器里先被
 *    找到，i=0 → 跳页按钮跳回当前页。
 * ② syncPageForCurrentQuestion 的最近邻兜底只看邻题页码，不看本题自己
 *    在 retryAnswerPageMap 里的页，本题痕迹页明确也被邻题带走。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const ROOT = resolve(import.meta.dirname, '..')
const store = readFileSync(resolve(ROOT, 'src/workbench/stores/reviewStore.js'), 'utf8')

test('boxHint pageIndex：容器页码与记录页码不一致时按记录页码找真页', () => {
  const seg = store.slice(store.indexOf('const currentQuestionBoxHint'), store.indexOf('const currentQuestionBoxHint') + 1800)
  assert.ok(seg.includes('hitPageNumber'), '必须读记录自己的 pageNumber')
  assert.ok(seg.includes('byPageNumber'), '必须按记录页码在 pages 里找真页序号')
  assert.ok(
    seg.includes('Number(pages[i]?.page_number || 1) === hitPageNumber'),
    '容器页码与记录一致时才用容器序号（多行 task 各行 page_number 可能都是 1）'
  )
  assert.ok(!seg.includes('pageIndex: i,'), '不得再把容器序号直接当 pageIndex')
})

test('syncPage 兜底：本题自己有痕迹页时先去本题的页，不被邻题带走', () => {
  const anchor = store.indexOf('③ 最近邻兜底：按卷面顺序')
  const seg = store.slice(anchor, anchor + 1600)
  assert.ok(seg.includes('const selfP = pageOf(cur)'), '兜底必须先查本题自己的页')
  assert.ok(seg.includes('fallback = selfP'), '本题页命中必须作为兜底页')
  const selfAt = seg.indexOf('const selfP = pageOf(cur)')
  const neighborAt = seg.indexOf('prevP === nextP')
  assert.ok(selfAt >= 0 && neighborAt > selfAt, '本题页优先于邻题推断')
})

test('子集卷点跨页题：页码全挂第1页时按后端框页码表翻页，不知道不猜', () => {
  const anchor = store.indexOf('老卷页码缺失（2026-12-26 陈昊煜英语卷')
  assert.ok(anchor >= 0)
  const seg = store.slice(anchor, anchor + 1200)
  assert.ok(seg.includes('refinedBoxPages.value[q.id]'), '必须查后端回传的框页码表')
  assert.ok(seg.includes('setPageIndex(boxIdx)'), '知道本题框在哪页就翻过去')
  // 不知道页码时仍不自动翻（防把老师从当前页拽走的原口径保留）
  assert.ok(seg.includes('return'), '无据时不翻页')
  // 量框响应里的 boxPages 必须被存下来，且切卷清掉防串卷
  assert.ok(store.includes('boxPages'), 'ensureRefinedBoxes 须接收 boxPages')
})

test('量框撞车：后端生成中(inflight)不算失败、不涨失败计数', () => {
  const api = readFileSync(resolve(ROOT, 'src/services/apiService.js'), 'utf8')
  assert.ok(api.includes('inflight'), 'apiService 须透传 inflight')
  const anchor = store.indexOf('const ensureRefinedBoxes')
  const seg = store.slice(anchor, anchor + 4600) // 21:55同页静默刷新加长函数，窗口随之扩
  assert.ok(seg.includes('inflight'), 'ensureRefinedBoxes 须识别 inflight')
  const inflightAt = seg.indexOf('if (inflight)')
  const failAt = seg.indexOf('refineFailedCount.value += 1')
  assert.ok(inflightAt >= 0 && failAt > inflightAt, 'inflight 分支须在失败计数之前返回/续等')
})

test('二次打开首帧：切卷先清旧定位框，旧页框不画到重置后的第1页', () => {
  const anchor = store.indexOf('const selectTask = async')
  const seg = store.slice(anchor, anchor + 1400)
  assert.ok(seg.includes('refinedBoxes.value = {}'), 'selectTask 须同步清旧框')
  assert.ok(seg.includes('refinedBoxPages.value = {}'), '框页码表须一并清防串卷')
  assert.ok(seg.includes('refinedPageKey.value = null'), '页 key 须清，防同 key 跳过取框')
})

test('二次打开首帧：退出批改resetReviewMode一并清旧定位框', () => {
  const anchor = store.indexOf('const resetReviewMode')
  const seg = store.slice(anchor, anchor + 900)
  assert.ok(seg.includes('refinedBoxes.value = {}'), 'resetReviewMode须清旧框')
  assert.ok(seg.includes('refinedPageKey.value = null'), 'resetReviewMode须清页key')
})
