// 回归锁：「解析补全」(/ensure-analysis) 带图分支必须与重算核心逐字同口径。
//
// 缺口背景：ensure-analysis 注释自称引擎求解「与 recompute-answer 逐字同口径」，
// 但 hasFigure 分支只传了 imageUrl/visionVendorChain/timeoutMs/maxRetries，
// 缺 vendorOverride/modelOverride/strictPrimary/figureRequired 四字段
// （正确形态见 server/services/recomputeAnswerCore.js 的 hasFigure 分支）：
//   ① 配图下载失败回退纯文字时，worker.js 文字分支读 vendorOverride/
//      modelOverride/strictPrimary——不传 ⇒ 丢「严格单通道」纪律，改跑默认
//      引擎全链（每级最长 150s），必然撞穿端点 210s 总兜底
//      （2026-10-30 q=32c286f1 实测，见 recomputeAnswerCore 注释）；
//   ② figureRequired 不传 ⇒ 题干明示引图的题图不可用时不快速失败，
//      烧完整条文字链才回「待人工补充」。
// 且 figure-unusable 在本端点此前无处理：循环不 break（换通道再烧一遍）、
// 落点被通用 503 primary-model-unavailable 吞掉；recompute 端点则是
// break + 400 figure-unusable 可行动文案。本锁把两处一并钉死。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const ROOT = resolve(import.meta.dirname, '..')
const read = (p) => readFileSync(resolve(ROOT, p), 'utf8').replace(/\r\n/g, '\n')

function ensureAnalysisBody() {
  const src = read('server/index.js')
  const start = src.indexOf("app.post('/api/questions/:id/ensure-analysis'")
  assert.ok(start > 0, '未找到 ensure-analysis 端点')
  const end = src.indexOf("app.get('/api/questions/:id/recompute-answer/status'", start)
  assert.ok(end > start, '未找到 ensure-analysis 端点结束标记')
  return src.slice(start, end)
}

test('ensure-analysis: hasFigure 分支必须透传四字段（与 recomputeAnswerCore 同口径）', () => {
  const body = ensureAnalysisBody()
  const hasFigureIdx = body.indexOf('hasFigure ? {')
  assert.ok(hasFigureIdx > 0, '未找到 hasFigure 引擎调用分支')
  const branchEnd = body.indexOf('} : {', hasFigureIdx)
  assert.ok(branchEnd > hasFigureIdx, 'hasFigure 分支未闭合到无图分支')
  const branch = body.slice(hasFigureIdx, branchEnd)
  for (const field of [
    'vendorOverride: ch.vendor',
    'modelOverride: ch.model',
    'strictPrimary: true',
    'figureRequired: isFigurePreflightSkipEnabled() && hasFigureReference(q)'
  ]) {
    assert.ok(branch.includes(field),
      `hasFigure 分支缺少 ${field}：与注释「与 recompute-answer 逐字同口径」不符，` +
      '配图回退纯文字时会丢严格单通道纪律 / 图不可用不快速失败')
  }
})

test('ensure-analysis: figure-unusable 必须 break 终态，不得换通道再烧一遍', () => {
  const body = ensureAnalysisBody()
  assert.ok(
    body.includes("if (r.source === 'figure-unusable') { figureUnusableReason = r.figureError; break }"),
    '循环内缺 figure-unusable break：无图可读换哪个模型都一样，继续试下一通道只是白烧额度与等待'
  )
})

test('ensure-analysis: figure-unusable 必须落为 400 可行动文案，且先于通用 503', () => {
  const body = ensureAnalysisBody()
  const unusableIdx = body.indexOf("error: 'figure-unusable'")
  assert.ok(unusableIdx > 0, '未处理 figure-unusable：老师会对无图可读的题反复点按钮白等')
  // res.status(400) 在响应对象里位于 error: 键之前，窗口向前扩 200 字符
  const resp = body.slice(Math.max(0, unusableIdx - 200), unusableIdx + 600)
  assert.ok(resp.includes('status(400)'), 'figure-unusable 应为 400（与 recompute 端点映射同口径，不是引擎忙 503）')
  assert.ok(resp.includes("reason: 'figure-unusable'"), '响应必须带 reason: figure-unusable（同 recompute 映射）')
  assert.ok(resp.includes('has_figure: hasFigure'), '响应必须带 has_figure（同 recompute 映射）')
  assert.ok(resp.includes('请重新补'), '文案必须给可行动动作（重新补图/人工填写）')
  // 顺序：figure-unusable 分支必须出现在通用 503（primary-model-unavailable）之前
  const genericIdx = body.indexOf("error: 'primary-model-unavailable'")
  assert.ok(genericIdx > unusableIdx, 'figure-unusable 必须先于通用 503 判定，否则会被兜底文案吞掉')
})
