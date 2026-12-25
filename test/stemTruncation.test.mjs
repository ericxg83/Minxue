// 跨页题干截断（2026-12-24 截图事故）回归锁：
// 普通试卷逐页并行 OCR 无跨页衔接，后半截独立入库、半句题干无参考答案。
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import {
  detectTruncatedStem, stemLooksUnfinished, canStitchFragment,
  stitchCrossPagePageResults,
} from '../server/utils/stemCompleteness.js'
import {
  validateRecoveredStem, shouldAttemptStemVision, STEM_VISION_COOLDOWN_MS,
  classifyStemVisionFailure, stemVisionRetryHint,
} from '../server/services/stemTruncationSweep.js'

const FRAGMENT = '行速度的5倍.若小海不会错过这辆公交车，则小海到A站之间的距离不能超过__m.'

test('截图片段判截断，完整题干不误报', () => {
  assert.equal(detectTruncatedStem(FRAGMENT).truncated, true)
  assert.equal(detectTruncatedStem('小海步行去A站，公交车的速度是小海步行速度的5倍。若小海不会错过这辆公交车，则小海到A站之间的距离不能超过__m。').truncated, false)
  assert.equal(detectTruncatedStem('假设导火线的燃烧速度为0.9cm/s，导火线的长度最少是__cm。').truncated, false)
  assert.equal(detectTruncatedStem('解下列不等式：(1) 4/3x-2≥(6-2x)/3').truncated, false)
  assert.equal(detectTruncatedStem('Mary went __ after she finished __ her work.').truncated, false)
  assert.equal(detectTruncatedStem('则x的值为__。').truncated, true)
  assert.equal(detectTruncatedStem('').truncated, false)
})

test('上一题未完结判据', () => {
  assert.equal(stemLooksUnfinished('小海步行去A站，公交车的速度是小海步'), true)
  assert.equal(stemLooksUnfinished('导火线的长度最少是__cm。'), false)
  assert.equal(stemLooksUnfinished('求x的值。'), false)
})

test('缝合判据：片段截断+上题未完结+上题无学生答案才缝', () => {
  const prev = { content: '小海步行去A站，公交车的速度是小海步', student_answer: '' }
  const frag = { content: FRAGMENT, student_answer: '120' }
  assert.equal(canStitchFragment(prev, frag), true)
  // 上题已有学生答案 = 完整题，绝不缝
  assert.equal(canStitchFragment({ ...prev, student_answer: '18' }, frag), false)
  // 上题已完结不缝
  assert.equal(canStitchFragment({ content: '求x的值。', student_answer: '' }, frag), false)
  // 片段本身完整不缝
  assert.equal(canStitchFragment(prev, { content: '假设导火线长为__cm。' }), false)
  // 模型显式标记仍可缝（旧口径）
  assert.equal(canStitchFragment({ content: '求x的值。' }, { content: '续文', continues_previous_page: true }), true)
})

test('逐页缝合：片段并回上页末题并从本页移除，学生答案回填', () => {
  const pageResults = [
    { pageNumber: 1, pageQuestions: [
      { question_number: 8, content: '计算：(-2)³+4。', student_answer: '-4' },
      { question_number: 9, content: '小海步行去A站，公交车的速度是小海步', student_answer: '' },
    ] },
    { pageNumber: 2, pageQuestions: [
      { question_number: 10, content: FRAGMENT, student_answer: '120' },
      { question_number: 10, content: '假设导火线的燃烧速度为0.9cm/s，导火线的长度最少是__cm。', student_answer: '18' },
    ] },
  ]
  assert.equal(stitchCrossPagePageResults(pageResults), 1)
  assert.equal(pageResults[1].pageQuestions.length, 1)
  const merged = pageResults[0].pageQuestions[1]
  assert.match(merged.content, /小海步行速度的5倍/)
  assert.equal(merged.student_answer, '120')
  assert.equal(merged._cross_page_merged, true)
})

test('视觉找回题干校验：须不截断、更长、以片段尾巴收尾', () => {
  const full = '小海步行去A站，公交车的速度是小海步行速度的5倍。若小海不会错过这辆公交车，则小海到A站之间的距离不能超过__m。'
  assert.equal(validateRecoveredStem(full, FRAGMENT), true)
  assert.equal(validateRecoveredStem(FRAGMENT, FRAGMENT), false)
  assert.equal(validateRecoveredStem('完全无关的一道题，长度足够长足够长足够长。', FRAGMENT), false)
  assert.equal(validateRecoveredStem('', FRAGMENT), false)
})

test('视觉找回冷却：失败后同题6小时不重复打、后面的题轮得到', () => {
  const attemptedAt = new Map()
  const now = 1_000_000_000
  // 没试过的题可以试
  assert.equal(shouldAttemptStemVision('q1', attemptedAt, now), true)
  attemptedAt.set('q1', now)
  // 冷却内同题跳过（每10分钟一轮不再重复打最前2道）
  assert.equal(shouldAttemptStemVision('q1', attemptedAt, now + 10 * 60_000), false)
  assert.equal(shouldAttemptStemVision('q1', attemptedAt, now + STEM_VISION_COOLDOWN_MS - 1), false)
  // 冷却到期可再试；别的题不受影响
  assert.equal(shouldAttemptStemVision('q1', attemptedAt, now + STEM_VISION_COOLDOWN_MS), true)
  assert.equal(shouldAttemptStemVision('q2', attemptedAt, now + 10 * 60_000), true)
  // 源码锁：冷却跳过不占名额、尝试/失败计数进诊断
  const sweep = readFileSync(new URL('../server/services/stemTruncationSweep.js', import.meta.url), 'utf8')
  assert.match(sweep, /visionCooldownSkipped\+\+/)
  assert.match(sweep, /visionAttempted\+\+/)
  assert.match(sweep, /visionFailed\+\+/)
})

test('源码锁：视觉找回失败落库轮转，重启不清零', () => {
  const sweep = readFileSync(new URL('../server/services/stemTruncationSweep.js', import.meta.url), 'utf8')
  // 候选最旧优先；失败更新 updated_at 排队尾（内存冷却重启清零也不回队头）
  assert.match(sweep, /ORDER BY updated_at ASC/)
  assert.doesNotMatch(sweep, /ORDER BY updated_at DESC\n\s+LIMIT/)
  assert.match(sweep, /visionFailed\+\+[\s\S]{0,400}SET updated_at = NOW\(\)/)
})

test('源码锁：试卷管线缝合+求解闸+清扫排程齐全', () => {
  const worker = readFileSync(new URL('../server/worker.js', import.meta.url), 'utf8')
  assert.match(worker, /stitchCrossPagePageResults\(pageResults\)/)
  assert.match(worker, /source: 'stem-truncated'/)
  const index = readFileSync(new URL('../server/index.js', import.meta.url), 'utf8')
  assert.match(index, /scheduleStemTruncationSweep\(\)/)
  assert.match(index, /stemTruncationSweep: getStemTruncationSweepDiagnostics\(\)/)
})

test('同卷完整版孪生题：半截重复题逐字后缀命中完整题，无关题不误报', async () => {
  const { findCompleteTwin } = await import('../server/utils/stemCompleteness.js')
  const frag = { id: 'frag', content: FRAGMENT, student_answer: '120' }
  const twin = {
    id: 'twin',
    content: '一辆公交车从A站出发开往B站，小海步行去A站，公交车行驶速度是小海步行速度的5倍.若小海不会错过这辆公交车，则小海到A站之间的距离不能超过__m.',
    student_answer: '120', answer: '120',
  }
  const other = { id: 'other', content: '假设导火线的燃烧速度为0.9cm/s，爆破人员点燃后跑开的速度为6m/s，导火线的长度最少是__cm。' }
  assert.equal(findCompleteTwin(frag, [other, twin])?.id, 'twin')
  assert.equal(findCompleteTwin(frag, [other]), null)
  // 片段本身完整不去重
  assert.equal(findCompleteTwin({ id: 'x', content: twin.content }, [twin]), null)
  // 孪生题本身截断不算完整版
  assert.equal(findCompleteTwin(frag, [{ id: 'y', content: FRAGMENT }]), null)
})

test('源码锁：去重分支+残留blank清理+原因常显', () => {
  const sweep = readFileSync(new URL('../server/services/stemTruncationSweep.js', import.meta.url), 'utf8')
  assert.match(sweep, /findCompleteTwin\(q, siblings\)/)
  assert.match(sweep, /dedupedFragmentId/)
  const unjudged = readFileSync(new URL('../server/services/unjudgedRejudgeSweep.js', import.meta.url), 'utf8')
  assert.match(unjudged, /staleBlankCleared/)
  assert.match(unjudged, /residualForms/)
  // health 免登录：临时目标审计不得把学生姓名/题干原文带回 health
  assert.doesNotMatch(unjudged, /targetAudit|student_name|content_head|Mary went/)
  const panel = readFileSync(new URL('../src/workbench/components/review/QuestionDetailPanel.vue', import.meta.url), 'utf8')
  assert.match(panel, /v-if="q\.answer_exception_reason \|\| q\.analysis"/)
  const choice = readFileSync(new URL('../server/services/choiceAnswerLetterSweep.js', import.meta.url), 'utf8')
  assert.match(choice, /letterOrNormalized/)
  assert.match(choice, /placeholderWithdrawn/)
})

test('视觉找回失败三分类：抛错/空返回/校验不过，成功不计失败', () => {
  assert.equal(classifyStemVisionFailure(null, FRAGMENT, true), 'exception')
  assert.equal(classifyStemVisionFailure(null, FRAGMENT), 'empty')
  assert.equal(classifyStemVisionFailure('  ', FRAGMENT), 'empty')
  // 找回了但尾巴对不上（找错题）→ invalidTailMismatch
  assert.equal(classifyStemVisionFailure('假设导火线的燃烧速度为0.9cm/s，爆破人员点燃后跑开的速度为6m/s，为了确保点火后爆破人员能够跑到离爆破点120m外安全地带，导火线的长度最少是__cm。', FRAGMENT), 'invalidTailMismatch')
  assert.equal(classifyStemVisionFailure('太短了', FRAGMENT), 'invalidTooShort')
  assert.equal(classifyStemVisionFailure('则小海到A站之间的距离不能超过__m，且公交车行驶速度是小海步行速度的5倍，若小海不会错过这辆公交车请写出全部的计算过程与最终的数值结果', FRAGMENT), 'invalidStillTruncated')
  // 找回完整题干且尾巴对上 → 成功，不算失败
  const full = '一辆公交车从A站出发，小海步行去A站，公交车行驶速度是小海步行' + FRAGMENT
  assert.equal(classifyStemVisionFailure(full, FRAGMENT), null)
  const sweep = readFileSync(new URL('../server/services/stemTruncationSweep.js', import.meta.url), 'utf8')
  assert.match(sweep, /visionFailReasons/)
})

test('视觉找回校验不过带纠正提示重试：三类毛病各有提示，抛错不重试、空返回换裁剪图重试', () => {
  for (const r of ['invalidTooShort', 'invalidStillTruncated', 'invalidTailMismatch']) {
    const hint = stemVisionRetryHint(r, '上次抄的半截')
    assert.match(hint, /上次/)
    assert.match(hint, /结尾必须逐字以给定的后半截收尾/)
  }
  assert.equal(stemVisionRetryHint('exception', 'x'), '')
  // 空返回（2026-12-26 06:00 轮）：双页没定位到题，换放大裁剪图重试
  const emptyHint = stemVisionRetryHint('empty', '')
  assert.match(emptyHint, /返回了空/)
  assert.match(emptyHint, /结尾必须逐字以给定的后半截收尾/)
  const sweep = readFileSync(new URL('../server/services/stemTruncationSweep.js', import.meta.url), 'utf8')
  assert.match(sweep, /visionRetried\+\+/)
  assert.match(sweep, /visionRetryRecovered\+\+/)
  assert.match(sweep, /firstFail === 'empty'/)
  // 找回题判定落点计数：judged0 时分得清转待人工/未答/预算跳过
  assert.match(sweep, /recoveredDispositions/)
  assert.match(sweep, /answeredUnjudged/)
  // 重试仍须过同一校验闸才写回，不放宽
  assert.match(sweep, /retryStem && validateRecoveredStem\(retryStem, q\.content\)/)
})

test('跨页裁剪拼图：上一页下半+本页上半，高度减半；单页不裁', async () => {
  const sharp = (await import('sharp')).default
  const { buildCrossPageCrop } = await import('../server/services/stemTruncationSweep.js')
  const page = (r, g, b) => sharp({
    create: { width: 100, height: 200, channels: 3, background: { r, g, b } },
  }).jpeg().toBuffer()
  const cropped = await buildCrossPageCrop([await page(255, 0, 0), await page(0, 0, 255)])
  const meta = await sharp(cropped).metadata()
  // 每页取 55%（110px）竖拼 + 24px 间隔，整图高度远小于两整页 424px
  assert.equal(meta.width, 100)
  assert.equal(meta.height, 110 + 24 + 110)
  assert.equal(await buildCrossPageCrop([await page(0, 255, 0)]), null)
  const sweep = readFileSync(new URL('../server/services/stemTruncationSweep.js', import.meta.url), 'utf8')
  // 重试必须换裁剪图，不再送同一张整页拼图；实际裁了才计数
  assert.match(sweep, /crop: true,/)
  assert.match(sweep, /visionRetryCropped\+\+/)
})

test('视觉找回选页：页码对不上退回数组相邻页，第1页不硬凑下一页', async () => {
  const { selectStemVisionImages } = await import('../server/services/stemTruncationSweep.js')
  const imgs = [1, 2, 3].map(n => ({ page_number: n, image_url: `u${n}` }))
  // 正常：上一页+本页
  assert.deepEqual(selectStemVisionImages(imgs, 2).images.map(i => i.image_url), ['u1', 'u2'])
  assert.equal(selectStemVisionImages(imgs, 2).fallback, false)
  // 图片页码编号整体错位（0 起）：精确匹配只剩本页，退回数组相邻页
  const zeroBased = [0, 1, 2].map(n => ({ page_number: n, image_url: `z${n}` }))
  const fb = selectStemVisionImages(zeroBased, 2)
  assert.deepEqual(fb.images.map(i => i.image_url), ['z0', 'z1'])
  assert.equal(fb.fallback, true)
  // 第 1 页片段（10:00 轮实锤 prevPageMissing 全是 pageNo=1、图片[1,2]）：
  // 单页必然空返回/仍截断，改送前两页一起找，校验闸不变
  assert.deepEqual(selectStemVisionImages(imgs, 1).images.map(i => i.image_url), ['u1', 'u2'])
  assert.equal(selectStemVisionImages(imgs, 1).fallback, true)
  // 只有一张图：如实单页
  assert.equal(selectStemVisionImages([{ page_number: 5, image_url: 'only' }], 5).images.length, 1)
  const sweep = readFileSync(new URL('../server/services/stemTruncationSweep.js', import.meta.url), 'utf8')
  assert.match(sweep, /visionSinglePage\+\+/)
  assert.match(sweep, /visionPageFallback\+\+/)
})

test('视觉找回单页原因分类：任务单图/选页缺上一页/下载丢页，单页不重试且重试复用已下载图', async () => {
  const { classifyStemSinglePage } = await import('../server/services/stemTruncationSweep.js')
  assert.equal(classifyStemSinglePage({ totalImages: 1, wantedPages: 1, fetchedPages: 1 }), 'taskSingleImage')
  assert.equal(classifyStemSinglePage({ totalImages: 4, wantedPages: 1, fetchedPages: 1 }), 'prevPageMissing')
  assert.equal(classifyStemSinglePage({ totalImages: 4, wantedPages: 2, fetchedPages: 1 }), 'fetchDropped')
  assert.equal(classifyStemSinglePage({ totalImages: 4, wantedPages: 2, fetchedPages: 2 }), null)
  const sweep = readFileSync(new URL('../server/services/stemTruncationSweep.js', import.meta.url), 'utf8')
  assert.match(sweep, /visionSinglePageReasons/)
  assert.match(sweep, /visionRetrySkippedSinglePage\+\+/)
  // 单页跳过重试、双页才重试；重试复用首试 buffers 不重新下载
  assert.match(sweep, /first\.pages <= 1/)
  assert.match(sweep, /prefetched: \{/)
  assert.match(sweep, /buffers: first\.buffers/)
})

test('单页诊断带页码数字：分清题目页码=1/图片编号对不上/选页漏选，只出数字', () => {
  const sweep = readFileSync(new URL('../server/services/stemTruncationSweep.js', import.meta.url), 'utf8')
  assert.match(sweep, /visionSinglePageSamples/)
  assert.match(sweep, /imagePageNos/)
  assert.match(sweep, /pageNo: first\.pageNo/)
  assert.match(sweep, /totalImages: first\.totalImages/)
})

test('视觉找回抛错分类：配额/超时/未配置/空内容/HTTP，只出类别', async () => {
  const { classifyStemVisionException } = await import('../server/services/stemTruncationSweep.js')
  assert.equal(classifyStemVisionException(new Error('模型当日配额已用尽（跳过）')), 'quotaOrRateLimit')
  assert.equal(classifyStemVisionException(new Error('request timeout after 60s')), 'timeout')
  assert.equal(classifyStemVisionException(new Error('视觉供应商 X 未启用（缺少环境变量 Y）')), 'notConfigured')
  assert.equal(classifyStemVisionException(new Error('返回空内容')), 'emptyContent')
  assert.equal(classifyStemVisionException(new Error('upstream 503')), 'http503')
  assert.equal(classifyStemVisionException(new Error('something else')), 'other')
  // 2026-12-25 12:00 轮 other 实锤：通道真实文案用「额度/耗尽/冷却」，
  // 网络层与全通道失败也须有类别，不再笼统 other。
  assert.equal(classifyStemVisionException(new Error('通道 X 额度已耗尽（冷却中），跳过')), 'quotaOrRateLimit')
  assert.equal(classifyStemVisionException(new Error('通道 X 瞬时限流冷却中（剩 30s），跳过')), 'quotaOrRateLimit')
  assert.equal(classifyStemVisionException(new Error('fetch failed: ECONNRESET')), 'timeout')
  assert.equal(classifyStemVisionException(new Error('所有视觉模型（A + B）均不可用：未知错误')), 'allProvidersFailed')
  // 2026-12-25 14:00 轮 other 复发：结构化字段（status/code/stepErrors）
  // 与英文额度文案、拼图层错误此前不认；百炼步漏关思考模式。
  assert.equal(classifyStemVisionException(new Error('All available accounts exhausted')), 'quotaOrRateLimit')
  assert.equal(classifyStemVisionException(Object.assign(new Error('Request failed'), { response: { status: 503 } })), 'http503')
  assert.equal(classifyStemVisionException(Object.assign(new Error('boom'), { code: 'ECONNABORTED' })), 'timeout')
  assert.equal(classifyStemVisionException(new Error('Input buffer contains unsupported image format')), 'imageProcessing')
  const wrapped = new Error('所有视觉模型（A + B）均不可用：未知错误')
  wrapped.stepErrors = [
    { step: 'HuihuiyunGemini:gemini-3.8-flash', message: 'All available accounts exhausted', skipped: false },
    { step: 'Bailian:qwen3.8-flash', message: 'Request failed with status code 503', skipped: false },
  ]
  assert.equal(classifyStemVisionException(wrapped), 'quotaOrRateLimit')
  const { recordStemVisionException } = await import('../server/services/stemTruncationSweep.js')
  const stats = { visionExceptionReasons: {}, visionExceptionStepReasons: {} }
  recordStemVisionException(stats, wrapped)
  assert.equal(stats.visionExceptionStepReasons['HuihuiyunGemini:gemini-3.8-flash:quotaOrRateLimit'], 1)
  assert.equal(stats.visionExceptionStepReasons['Bailian:qwen3.8-flash:http503'], 1)
  const sweep = readFileSync(new URL('../server/services/stemTruncationSweep.js', import.meta.url), 'utf8')
  assert.match(sweep, /visionExceptionReasons/)
  assert.match(sweep, /vendor: 'Bailian', model: 'qwen3.8-flash', extraBody: \{ enable_thinking: false \}/)
})

test('题干清扫诊断带 running/startedAt：运行中 health 不再是 null', async () => {
  const { getStemTruncationSweepDiagnostics } = await import('../server/services/stemTruncationSweep.js')
  const diag = getStemTruncationSweepDiagnostics()
  assert.equal(typeof diag.running, 'boolean')
  assert.ok('startedAt' in diag)
  const sweep = readFileSync(new URL('../server/services/stemTruncationSweep.js', import.meta.url), 'utf8')
  assert.match(sweep, /durationMs/)
})

test('坏图剔除+拼图失败降级：错误页不进拼图层，整道题不白占名额', async () => {
  const sharp = (await import('sharp')).default
  const { filterDecodableImageBuffers, stitchWithCropFallback } = await import('../server/services/stemTruncationSweep.js')
  const good = await sharp({ create: { width: 40, height: 60, channels: 3, background: { r: 255, g: 255, b: 255 } } }).jpeg().toBuffer()
  const html = Buffer.from('<html>403 Forbidden</html>')
  const r = await filterDecodableImageBuffers([html, good])
  assert.equal(r.buffers.length, 1)
  assert.equal(r.dropped, 1)
  // 双页拼图抛错 → 降级裁剪拼图
  const fb = await stitchWithCropFallback([good, good],
    async () => { throw new Error('Input buffer contains unsupported image format') },
    async () => good)
  assert.equal(fb.cropped, true)
  assert.equal(fb.fallback, true)
  // 裁剪也失败 → 本页单图，不抛错
  const fb2 = await stitchWithCropFallback([good, good],
    async () => { throw new Error('too tall') },
    async () => { throw new Error('too tall') })
  assert.equal(fb2.stitched, good)
  const sweep = readFileSync(new URL('../server/services/stemTruncationSweep.js', import.meta.url), 'utf8')
  assert.match(sweep, /if \(!res\.ok\)/)
  assert.match(sweep, /visionImageDropped/)
})

test('图片下载超时重试+丢页原因：5xx/网络重试一次，4xx不重试', async () => {
  const { fetchStemImageBuffer } = await import('../server/services/stemTruncationSweep.js')
  const okRes = { ok: true, status: 200, arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer }
  // 5xx 后成功
  let n = 0
  const r1 = await fetchStemImageBuffer('x', { fetchFn: async () => (++n === 1 ? { ok: false, status: 503 } : okRes) })
  assert.equal(r1.buffer.length, 3)
  assert.equal(r1.retried, true)
  // 403 链接过期不重试
  n = 0
  const r2 = await fetchStemImageBuffer('x', { fetchFn: async () => { n++; return { ok: false, status: 403 } } })
  assert.equal(r2.buffer, null)
  assert.equal(r2.dropReason, 'http403')
  assert.equal(n, 1)
  // 网络失败两次记 network
  const r3 = await fetchStemImageBuffer('x', { fetchFn: async () => { throw new Error('fetch failed') } })
  assert.equal(r3.dropReason, 'network')
  assert.equal(r3.retried, true)
  const sweep = readFileSync(new URL('../server/services/stemTruncationSweep.js', import.meta.url), 'utf8')
  assert.match(sweep, /visionFetchDropReasons/)
  assert.match(sweep, /AbortSignal\.timeout/)
})

test('截断原因变体：原图已丢/单页明示需补拍，前缀匹配不掉池', async () => {
  const {
    STEM_TRUNCATED_REASON, STEM_TRUNCATED_REASON_IMAGE_LOST,
    STEM_TRUNCATED_REASON_SINGLE_IMAGE, isStemTruncatedReason,
    stemTruncatedReasonForEvidence,
  } = await import('../server/utils/stemCompleteness.js')
  assert.ok(STEM_TRUNCATED_REASON_IMAGE_LOST.startsWith(STEM_TRUNCATED_REASON))
  assert.ok(STEM_TRUNCATED_REASON_SINGLE_IMAGE.startsWith(STEM_TRUNCATED_REASON))
  assert.match(STEM_TRUNCATED_REASON_IMAGE_LOST, /原图已丢，需补拍/)
  assert.match(STEM_TRUNCATED_REASON_SINGLE_IMAGE, /缺上一页，需补拍/)
  assert.equal(isStemTruncatedReason(STEM_TRUNCATED_REASON), true)
  assert.equal(isStemTruncatedReason(STEM_TRUNCATED_REASON_IMAGE_LOST), true)
  assert.equal(isStemTruncatedReason('缺少参考答案，无法自动判定'), false)
  assert.equal(isStemTruncatedReason(null), false)
  // 证据选文案：404 优先，其次任务单图，无证据不猜回基础原因
  assert.equal(stemTruncatedReasonForEvidence({ fetchDropReasons: { http404: 2 } }),
    STEM_TRUNCATED_REASON_IMAGE_LOST)
  assert.equal(stemTruncatedReasonForEvidence({ singlePageWhy: 'taskSingleImage' }),
    STEM_TRUNCATED_REASON_SINGLE_IMAGE)
  assert.equal(stemTruncatedReasonForEvidence({ fetchDropReasons: { network: 1 }, singlePageWhy: 'fetchDropped' }),
    STEM_TRUNCATED_REASON)
  assert.equal(stemTruncatedReasonForEvidence(), STEM_TRUNCATED_REASON)
  // 已实锤变体不被无证据重试降级（2026-12-26 00:00 轮）
  const { resolveStemTruncatedReason } = await import('../server/utils/stemCompleteness.js')
  assert.equal(resolveStemTruncatedReason(STEM_TRUNCATED_REASON_IMAGE_LOST, { fetchDropReasons: { network: 1 } }),
    STEM_TRUNCATED_REASON_IMAGE_LOST)
  assert.equal(resolveStemTruncatedReason(STEM_TRUNCATED_REASON_SINGLE_IMAGE, {}),
    STEM_TRUNCATED_REASON_SINGLE_IMAGE)
  assert.equal(resolveStemTruncatedReason(STEM_TRUNCATED_REASON_IMAGE_LOST, null),
    STEM_TRUNCATED_REASON_IMAGE_LOST)
  // 新证据指向另一变体才改写；无变体无证据回基础文案
  assert.equal(resolveStemTruncatedReason(STEM_TRUNCATED_REASON_SINGLE_IMAGE, { fetchDropReasons: { http404: 1 } }),
    STEM_TRUNCATED_REASON_IMAGE_LOST)
  assert.equal(resolveStemTruncatedReason(STEM_TRUNCATED_REASON, { fetchDropReasons: { network: 1 } }),
    STEM_TRUNCATED_REASON)
  assert.equal(resolveStemTruncatedReason('缺少参考答案，无法自动判定', null), STEM_TRUNCATED_REASON)
  // 清扫落库走证据文案且不降级已有变体（源码锁）
  const sweep = readFileSync(new URL('../server/services/stemTruncationSweep.js', import.meta.url), 'utf8')
  assert.match(sweep, /resolveStemTruncatedReason\(q\.answer_exception_reason, visionEvidence\)/)
  assert.match(sweep, /markedImageLost/)
  assert.match(sweep, /reasonVariants/)
})

test('已实锤需补拍变体不再送视觉找回，名额顺延给基础截断题', async () => {
  const {
    STEM_TRUNCATED_REASON, STEM_TRUNCATED_REASON_IMAGE_LOST,
    STEM_TRUNCATED_REASON_SINGLE_IMAGE, isStemTruncatedNeedsReshootReason,
  } = await import('../server/utils/stemCompleteness.js')
  assert.equal(isStemTruncatedNeedsReshootReason(STEM_TRUNCATED_REASON_IMAGE_LOST), true)
  assert.equal(isStemTruncatedNeedsReshootReason(STEM_TRUNCATED_REASON_SINGLE_IMAGE), true)
  // 基础文案还能靠原图找回，不许误跳；无关原因/null 也不跳
  assert.equal(isStemTruncatedNeedsReshootReason(STEM_TRUNCATED_REASON), false)
  assert.equal(isStemTruncatedNeedsReshootReason('缺少参考答案，无法自动判定'), false)
  assert.equal(isStemTruncatedNeedsReshootReason(null), false)
  // 清扫须在消耗视觉名额前跳过变体题并计数暴露（源码锁）
  const sweep = readFileSync(new URL('../server/services/stemTruncationSweep.js', import.meta.url), 'utf8')
  assert.match(sweep, /visionSkippedNeedsReshoot/)
  const skipAt = sweep.indexOf('isStemTruncatedNeedsReshootReason(q.answer_exception_reason)')
  const budgetAt = sweep.indexOf('visionBudget--')
  assert.ok(skipAt > 0 && budgetAt > skipAt, '变体跳过判断须在 visionBudget-- 之前')
})

test('视觉找回须返回上一页前半原文且与题干开头一致，只抄后半截不写回', async () => {
  const { isStemFrontConsistent } = await import('../server/services/stemTruncationSweep.js')
  const full = '一辆公交车从A站出发，小海步行去A站，公交车行驶速度是小海步行' + FRAGMENT
  // front 与题干开头一致（容忍题号/标点差异）才算数
  assert.equal(isStemFrontConsistent('一辆公交车从A站出发，小海步行去A站', full), true)
  assert.equal(isStemFrontConsistent('9. 一辆公交车从A站出发', full), true)
  // front 缺失/太短/与题干无关一律不算
  assert.equal(isStemFrontConsistent('', full), false)
  assert.equal(isStemFrontConsistent(null, full), false)
  assert.equal(isStemFrontConsistent('假设导火线的燃烧速度为0.9cm/s', full), false)
  // 整段抄进 front 充数（04:00 首扫 front 与整题等长）不算前半
  assert.equal(isStemFrontConsistent(full, full, FRAGMENT), false)
  assert.equal(isStemFrontConsistent(full.slice(0, -3), full, FRAGMENT), false)
  // 完整题干校验过了但 front 缺失 → invalidFrontMissing（带纠正提示重试）
  assert.equal(classifyStemVisionFailure(full, FRAGMENT, false, ''), 'invalidFrontMissing')
  assert.equal(classifyStemVisionFailure(full, FRAGMENT, false, '一辆公交车从A站出发，小海步行去A站'), null)
  // 未传 front 的旧调用不查前半（兼容既有分类口径）
  assert.equal(classifyStemVisionFailure(full, FRAGMENT), null)
  assert.match(stemVisionRetryHint('invalidFrontMissing', '上次抄的'), /前半/)
  // 提示词须要求 front、写回与重试都过前半校验、长度样本只出数字（源码锁）
  const sweep = readFileSync(new URL('../server/services/stemTruncationSweep.js', import.meta.url), 'utf8')
  assert.match(sweep, /"front":"上一页上这道题前半部分的原文"/)
  assert.match(sweep, /isStemFrontConsistent\(recoveredFront, recoveredStem, q\.content\)/)
  assert.match(sweep, /isStemFrontConsistent\(retry\.front, retryStem, q\.content\)/)
  assert.match(sweep, /visionLengthSamples/)
  assert.match(sweep, /invalidFrontMissing: 0/)
  assert.match(sweep, /不许把完整题干抄进 front/)
  assert.match(sweep, /recTruncated/)
  assert.match(sweep, /tailMatch/)
})
