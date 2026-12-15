/**
 * 回归测试（2026-09-24）：教师工作台「AI 重解析」——超时 与 答案准确性 双口径。
 *
 * ── 事故形态 ──
 * 老师在 PC 批改中心点「AI 重解析」，转圈 150 秒后弹出
 *   「重算超过 150 秒仍未完成（数据库或答案引擎响应过慢），请稍后重试或人工填写答案」
 *
 * ── 根因（等待不可控）──
 * 重解析接口（同步 HTTP，老师点了按钮在等）直接复用了**后台异步批改**口径的
 * generateAnswerForQuestion。该函数在「答案引擎降级」时会并行补采 3 路做投票，
 * 而 429 会把全局 AI 信号量压到并发 1 → 3 路退化成串行 → 单题实测 140–230s
 * （见 worker.js 该处注释），必然撞穿接口的 150s 兜底。
 *
 * ── 修法定调：准确性优先，不是「更快拿到一个答案」──
 * 参考答案必须准确，**不接受弱模型的答案**。弱模型单次采样是掷骰子
 * （实测同题连出 ±5/±10/±10），多路投票只是从若干次随机采样里挑多数派 ——
 * 那仍是「抖出来的答案」，不是「算出来的答案」，当标准答案比留空更危险。
 * ⇒ 重解析走 strictPrimary：**只打主模型，拿不到就失败，绝不降级备用模型**。
 * ⇒ 顺带把等待压回兜底内（不降级 ⇒ 不触发投票，只剩主模型一条链）。
 * ⇒ 「关掉投票以加速」这个后门**必须不存在**，否则就是给降级答案放行。
 *
 * ⚠️ 静态断言的两条铁律（2026-09-23 convert-route 事故教训）：
 *    · 扫违规前必须先剥注释，否则注释里的反例会造成假红、注释里的正例会造成假绿；
 *    · 切路由体必须以「下一个同级 app.<method>(」为界，不能按固定长度或关键字截断。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))
const serverDir = join(here, '..', 'server')
const read = (p) => readFileSync(join(serverDir, p), 'utf8')

/** 剥掉 // 行注释与 /* *\/ 块注释，避免注释文本污染静态断言 */
function stripComments(src) {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .map((line) => line.replace(/^\s*\/\/.*$/, ''))
    .join('\n')
}

/** 切出某个路由 handler 的源码体：以「下一个同级 app.<method>(」为界 */
function routeBody(src, routeLiteral) {
  const start = src.indexOf(routeLiteral)
  assert.ok(start >= 0, `未找到路由 ${routeLiteral}`)
  const rest = src.slice(start + 1)
  const next = rest.search(/\napp\.(post|get|put|patch|delete|use)\(/)
  const end = next < 0 ? src.length : start + 1 + next
  return stripComments(src.slice(start, end))
}

const aiSrc = stripComments(read('config/ai.js'))
const workerSrc = stripComments(read('worker.js'))
const indexSrc = read('index.js')

// ── ① 答案引擎：严格模式（只打主模型）+ 单次超时可下调 ────────────────────────
assert.ok(
  /strictPrimary\s*=\s*false/.test(aiSrc),
  'callAnswerEngineCompletion 必须支持 strictPrimary（默认 false，异步批改链路不受影响）'
)
assert.ok(
  /breakerOn\s*\|\|\s*!fallback\s*\|\|\s*strictPrimary/.test(aiSrc),
  '严格模式下模型池必须只剩主模型，不得再带 FALLBACK_MODELS'
)
{
  // 严格模式必须在「备用供应商兜底循环」之前就返回，否则仍会掉进 Huihuiyun 等弱模型
  assert.ok(
    /if\s*\(strictPrimary\)\s*\{[\s\S]{0,300}?return\s*\{[^}]*primary-unavailable/.test(aiSrc),
    '严格模式必须在备用供应商循环前 return（provider=primary-unavailable），绝不碰弱模型'
  )
  const guardAt = aiSrc.indexOf('if (strictPrimary)')
  const backupAt = aiSrc.indexOf('for (const spec of ANSWER_ENGINE.FALLBACK_VENDORS)')
  assert.ok(guardAt >= 0 && backupAt >= 0 && guardAt < backupAt, '严格模式拦截必须位于备用供应商循环之前')
}
{
  const hits = aiSrc.match(/timeout:\s*timeoutMs\s*\|\|\s*ANSWER_ENGINE\.TIMEOUT_MS/g) || []
  assert.equal(hits.length, 2, `主链 + 备用链共 2 处必须使用 timeoutMs 覆盖，实际 ${hits.length} 处`)
}

// ── ② worker：透传严格模式 / 可关整轮重试 / 后门必须不存在 ────────────────────
assert.ok(
  /async\s*\(\s*questionContent\s*,\s*retryCount\s*=\s*0\s*,\s*opts\s*=\s*\{\}\s*\)/.test(workerSrc),
  'generateAnswerForQuestion 必须接受第三个 opts 参数（默认 {}，保证批改链路零变化）'
)
assert.ok(
  /strictPrimary:\s*opts\.strictPrimary/.test(workerSrc),
  'solveOnce 必须把 opts.strictPrimary 透传给答案引擎'
)
assert.ok(
  /timeoutMs:\s*opts\.timeoutMs/.test(workerSrc),
  'solveOnce 必须把 opts.timeoutMs 透传给答案引擎'
)
// ⚠️ 参数名是 `model`，不是 `modelOverride`（2026-09-24 实测踩坑）：
//   写 modelOverride 会被静默忽略 ⇒ 实际打的是全局主模型 deepseek-flash，
//   再配上点名的供应商域名就是 404（"Bailian:deepseek-flash 404 Model not exist"），
//   10 道题全白跑，且现象看起来像「模型没权限」而不是「参数名写错」，极难定位。
assert.ok(
  /model:\s*opts\.modelOverride/.test(workerSrc),
  '点名模型必须传 `model`（引擎只认这个键名）'
)
assert.equal(
  /modelOverride:\s*opts\.modelOverride/.test(workerSrc),
  false,
  '不得写成 modelOverride: opts.modelOverride —— 该键不存在，引擎收到 undefined 会静默退回全局主模型'
)
assert.ok(
  /vendorOverride:\s*opts\.vendorOverride/.test(workerSrc),
  'solveOnce 必须把 opts.vendorOverride 透传（只换 model 换不了供应商 → 跨供应商 404）'
)
assert.ok(
  /opts\.maxRetries\s*\?\?\s*AI_CONFIG\.MAX_RETRIES/.test(workerSrc),
  'maxRetries 必须用 ?? 兜底（用 || 会把合法的 0 翻成 MAX_RETRIES，超时预算被重试吃光）'
)
assert.ok(
  /generateAnswerForQuestion\(questionContent,\s*retryCount\s*\+\s*1,\s*opts\)/.test(workerSrc),
  '网络重试这一跳必须透传 opts，否则重试时丢失严格模式'
)
// 后门：不得存在「关掉补采投票」的开关 —— 那等于给弱模型的单次随机采样放行
assert.equal(
  /opts\.consensus/.test(workerSrc),
  false,
  '不得提供 opts.consensus 开关：降级时关掉投票 = 把弱模型的一次随机采样当标准答案'
)

// ── ③ 批改链路主调用点：不得传 opts（保持原口径）────────────────────────────
{
  const batchCalls = workerSrc.match(/generateAnswerForQuestion\([^)]*\)/g) || []
  // 批改主流程调用绝不能带 strictPrimary/consensus —— 那会把「后台可降级可投票」的
  // 批改口径改成同步口径，属于改动外溢。带图题新增的 { imageDataURL } 视觉入参是允许的（2026-09-24）。
  const badOpts = batchCalls.filter((c) => /strictPrimary\s*:|consensus\s*:/.test(c))
  assert.equal(
    badOpts.length,
    0,
    `批改链路调用 generateAnswerForQuestion 不得带 strictPrimary/consensus，否则改动外溢到批改主流程：${badOpts.join(' | ')}`
  )
  // 带图题必须真的走视觉：批内调用点须出现 imageDataURL 入参
  assert.ok(
    /generateAnswerForQuestion\([^)]*imageDataURL/.test(workerSrc),
    '批改链路带配图题必须把 imageDataURL 传给 generateAnswerForQuestion 走视觉求解'
  )
}

// ── ④ 重解析路由本体 ─────────────────────────────────────────────────────────
// 2026-12-10：求解核心抽到 services/recomputeAnswerCore.js（端点与自动补扫共用），
// 路由体只剩 DEADLINE 与 outcome 映射。断言范围 = 路由体 + 核心全文（剥注释），
// 通道链常量块从核心文件取。
const coreSrc = read('services/recomputeAnswerCore.js')
const body = routeBody(indexSrc, "app.post('/api/questions/:id/recompute-answer'")
  + '\n' + stripComments(coreSrc)

const moduleBlockStart = coreSrc.indexOf('export const RECOMPUTE_ENGINE_TIMEOUT_MS')
assert.ok(moduleBlockStart >= 0, '未找到模块级共享通道链常量（RECOMPUTE_ENGINE_TIMEOUT_MS）')
const blockedAt = coreSrc.indexOf('export const RECOMPUTE_BLOCKED_MODELS', moduleBlockStart)
assert.ok(blockedAt >= 0, '未找到模块级 RECOMPUTE_BLOCKED_MODELS')
const moduleBlock = stripComments(
  coreSrc.slice(moduleBlockStart, coreSrc.indexOf('\n', blockedAt) + 1)
)
const scope = moduleBlock + '\n' + body

assert.ok(
  /strictPrimary:\s*true/.test(body),
  '重解析必须走严格模式（只打主模型），拿不到就失败，不接受弱模型答案'
)
assert.ok(
  /maxRetries:\s*0/.test(body),
  '重解析必须关闭整轮递归重试（HTTP 层 429 退避保留），否则超时预算被重试吃光'
)
assert.ok(/timeoutMs:\s*channelTimeoutMs/.test(body), '每级超时必须取 min(本级预算, 链剩余总预算)，不能共用一个常量或无封顶串行')
{
  // 不硬编码数值，改为断言**不变量**（改预算时不用改测试，但破坏了预算关系会当场红）：
  //   ① 两级串行最坏必须小于接口总兜底；
  //   ② 主链预算不得低于 90s —— 2026-09-24 实测：qwen3.8-flash 单请求（conc=1）
  //      实测出答案耗时 67.2s / 116.7s，批量 p50≈70s、p90≈122s。
  //      原设 45s 依据「正常档 9–13s」是错的（那只是简单题）⇒ 难题会被当场掐断，
  //      再掉回易撞 429 的免费慢通道，**等于主备互换白做**。
  // 2026-10-15 常量提取后常量定义在模块级块（scope 前段），预算不变量改在 scope 上断言。
  const num = (src, re) => { const m = src.match(re); return m ? Number(m[1].replace(/_/g, '')) : NaN }
  const primary = num(scope, /RECOMPUTE_ENGINE_TIMEOUT_MS\s*=\s*([\d_]+)/)
  const fallback = num(scope, /RECOMPUTE_SLOW_ENGINE_TIMEOUT_MS\s*=\s*([\d_]+)/)
  const deadline = num(scope, /DEADLINE_MS\s*=\s*([\d_]+)/)
  assert.ok(
    Number.isFinite(primary) && Number.isFinite(fallback) && Number.isFinite(deadline),
    `三个超时常量必须都能解析出来，实际 ${primary}/${fallback}/${deadline}`
  )
  assert.ok(
    primary + fallback < deadline,
    `两级串行最坏 ${primary / 1000}s + ${fallback / 1000}s 必须小于总兜底 ${deadline / 1000}s`
  )
  assert.ok(
    primary >= 90_000,
    `主链预算 ${primary / 1000}s 过小：实测 qwen3.8-flash 单请求出答案最长 116.7s，难题会被掐断`
  )
  assert.ok(
    fallback >= 45_000,
    `备用链预算 ${fallback / 1000}s 过小：kimi-k3 拒绝要约 25–30s、出答案 22–74s，给太短等于没有备用`
  )
}
// 绝不能靠关投票来「加速」——那会给降级答案放行
assert.equal(
  /consensus\s*:\s*false/.test(body),
  false,
  '重解析不得用 consensus:false 换速度：那等于接受弱模型的单次随机采样结果'
)
// 拿不到答案必须如实说明「是刻意不用弱模型」，而不是笼统的「AI 没给出有效答案」
assert.ok(
  /primary-model-unavailable/.test(body),
  '主模型拿不到答案时必须返回 primary-model-unavailable，并说明不会用备用弱模型顶替'
)
assert.ok(
  /empty-input/.test(body),
  '题干为空必须单独识别（那不是引擎忙，重算多少次都没答案），别让老师反复点'
)
// 超时后不得再写库（核心抽取后经 shouldAbort 回调注入，语义不变）
assert.ok(
  /shouldAbort\(\)[\s\S]{0,200}?outcome: 'aborted'/.test(body),
  '写库前必须拦截已超时的请求：兜底 timer 中断不了在途引擎调用，会导致「老师看到失败、库里却写了答案」'
)
// 参考答案换了，旧风险标注必须清掉/换新
assert.ok(
  /ai_answer_risk_reason\s*=\s*\$4/.test(body),
  '写库必须一并处理 ai_answer_risk_reason，否则重解析成功了页面还挂着「⚠ 参考答案不可信」'
)
assert.ok(
  /isDegradedAnswerEngine\(result\??\.engine,\s*result\??\.expectedProvider\)/.test(body),
  '降级标尺必须用「本次点名的通道」：拿全局主模型当标尺会把一次成功的点名调用误判成降级'
)

// ── ⑤ 换模型：点名实测合格的强模型，deepseek-flash 必须被硬拦 ────────────────
// 依据 `_三模型对比-缺答案求解-20260923.md`：deepseek-flash 可判正确率 33%（+2/10 非 JSON），
// kimi-k3 与 qwen3.8-flash 并列 71%（排除歧义题 100%）。
// 2026-10-15：链定义在模块级，以下断言全部跑在 scope（模块块 + 路由体）上。
assert.ok(/RECOMPUTE_CHAIN\s*=\s*\[/.test(scope), '重解析必须显式定义通道链，不能沿用全局主模型')
assert.ok(/'qwen3\.8-flash'/.test(scope), '重解析首选必须是 qwen3.8-flash（付费快通道）')
assert.ok(/'kimi-k3'/.test(scope), '重解析兜底必须是 kimi-k3（免费慢通道）')
{
  // 付费在前、免费在后（2026-09-24 用户拍板反转）：
  // 原顺序「免费在前」是为省额度，但 kimi-k3 作为**同步接口第一级**频繁撞 429，
  // 触发 RETRY_DELAYS_429=[3000,5000] 退避 —— 老师点按钮要白等 8s 才开始算，
  // 之后还要再等它 22–74s，体验不可接受。
  // ⚠️ 429 退避在异步批改链路里无所谓（后台跑），在同步交互里是致命的。
  const kimiAt = scope.indexOf("'kimi-k3'")
  const qwenAt = scope.indexOf("'qwen3.8-flash'")
  assert.ok(
    kimiAt >= 0 && qwenAt >= 0 && qwenAt < kimiAt,
    'qwen3.8-flash（付费快通道）必须排在 kimi-k3（免费、易撞 429 退避）之前'
  )
}
{
  // 硬闸：deepseek-flash 禁止用于解析答案（用户明确要求记录并拦住）
  assert.ok(
    /RECOMPUTE_BLOCKED_MODELS\s*=\s*\[\s*'deepseek-flash'\s*\]/.test(scope),
    '必须显式声明 deepseek-flash 为禁用模型（实测可判正确率仅 33%）'
  )
  assert.ok(/blocked-model-config/.test(body), '命中禁用模型必须报错拒绝执行，绝不静默放行')
  // 链体内不得出现 deepseek-flash（scope 已剥注释，不会被注释里的反例污染）；
  // 链体切片取「RECOMPUTE_CHAIN = [」到「RECOMPUTE_BLOCKED_MODELS」之间，模块级定义天然有界。
  const chainStart = scope.indexOf('RECOMPUTE_CHAIN = [')
  assert.ok(chainStart >= 0, '未找到 RECOMPUTE_CHAIN 定义')
  const chain = scope.slice(chainStart, scope.indexOf('RECOMPUTE_BLOCKED_MODELS', chainStart))
  assert.equal(
    /'deepseek-flash'/.test(chain),
    false,
    '通道链内绝不能出现 deepseek-flash：它禁止用于解析答案'
  )
}

// ── ⑥ 「AI 自述不会」不是答案，绝不能写库 ──────────────────────────────────
// 实测（2026-09-24 探针 _diag_recompute_bailian_0924）：kimi-k3 对无图不可判的题
// 会诚实返回「待人工补充」。它非空，能穿过 `!answer.trim()` 检查 ⇒ 一旦写库就成了
// 「标准答案」，再拿它判学生：学生写的 -4 对不上「待人工补充」⇒ 做对的题被判错。
assert.ok(
  /validateAIAnswer\(normalized/.test(body),
  '重解析必须用 validateAIAnswer 校验（与批改链路同口径），「待人工补充」不得当答案'
)
assert.ok(
  /ai-declined/.test(body),
  'AI 自述不会时必须返回 ai-declined：那是终态，别让老师反复重试白烧额度'
)

// ──  带图题视觉读图求解（2026-09-24 接入）─────────────────────────────────
// 目标：带配图题不再走「纯文字必然拒答」，而是把图交给多模态强模型看图求解。
// 铁律不变：只点名实测合格的强模型、绝不降级弱模型；视觉产出同样过 validateAIAnswer。
{
  // worker.solveOnce 必须有视觉分支，且走 callVisionCompletion 的显式 vendorChain（不降级）
  assert.ok(
    /if\s*\(imageDataURL\)[\s\S]{0,600}?callVisionCompletion\(\s*\{[\s\S]{0,400}?vendorChain:\s*chain/.test(workerSrc),
    'generateAnswerForQuestion 必须在 imageDataURL 存在时走 callVisionCompletion + 显式 vendorChain（不降级弱模型）'
  )
  // 视觉降级时不得触发多路投票（那会重复起多次视觉调用，成本/延迟不可控），
  // 由共识条件里的 !imageDataURL 闸把守
  assert.ok(
    /ANSWER_QUALITY\.CONSENSUS_ENABLED\s*&&\s*!imageDataURL/.test(workerSrc),
    '视觉求解不得参与多路投票补采（共识条件必须含 !imageDataURL）'
  )
  // 默认视觉强模型链必须存在，且不得含 deepseek-flash（铁律 40）
  assert.ok(
    /ANSWER_SOLVE_VISION_VENDOR_CHAIN\s*=\s*\[/.test(aiSrc),
    'ai.js 必须导出 ANSWER_SOLVE_VISION_VENDOR_CHAIN 视觉强模型链'
  )
  {
    const cs = aiSrc.indexOf('ANSWER_SOLVE_VISION_VENDOR_CHAIN = [')
    const chain = aiSrc.slice(cs, aiSrc.indexOf(']', cs) + 1)
    assert.equal(/deepseek-flash/.test(chain), false, '视觉求解链绝不能含 deepseek-flash（禁止用于解析答案）')
    assert.ok(/qwen3\.8-flash/.test(chain), '视觉求解链首选必须是 qwen3.8-flash')
  }
}
{
  // 重解析路由：带图题走 planRecomputeChain 选出的视觉通道 + 传 imageUrl + 独立视觉预算
  // 2026-12-10 Bailian 月度额度耗尽事故后改口径：不再只跑第一级（主通道额度耗尽时
  // 带图题整段瘫痪），改走链内全部视觉通道、配额耗尽的供应商跳过、总预算封顶。
  assert.ok(/planRecomputeChain\(hasFigure\)/.test(body), '带图题重解析必须经 planRecomputeChain 选链（视觉过滤 + 配额跳过）')
  assert.ok(/'deepseek-v4-pro'/.test(scope), '重解析链尾必须有免费强模型 deepseek-v4-pro 兜底（主通道额度耗尽时不至于无路可走）')
  assert.ok(/RECOMPUTE_CHAIN_BUDGET_MS/.test(body), '整条链串行总时长必须封顶，不得撞穿端点 DEADLINE')
  // 2026-12-15 两道数轴题：Bailian 额度耗尽时带图题只剩 kimi 一级，它失败整题无答案
  assert.ok(/'gemini-3\.8-flash'/.test(scope), '重解析链必须有第三视觉通道 gemini-3.8-flash 兜底')
  assert.ok(/reserveMs/.test(body), '每级必须给后续通道预留预算，慢通道不得吃光总预算饿死兜底')
  // 2026-12-15 数轴题：占位串存进 answer 时页面显示空、重算却报 already-has-answer
  assert.ok(/PLACEHOLDER_ANSWERS/.test(scope), '占位串不得算已有答案，必须能直接重算覆盖')
  assert.ok(/imageUrl:\s*q\.geometry_image_url/.test(body), '带图题重解析必须把配图 URL 交给求解链路')
  assert.ok(/visionVendorChain:/.test(body), '带图题重解析必须显式点名视觉通道链（单级、不降级）')
  // 不变量：视觉单级预算 < 总兜底（否则带图题必然撞穿 DEADLINE）
  // 2026-10-15：视觉预算常量提取到模块级（RECOMPUTE_VISION_TIMEOUT_MS），路由体仅别名引用。
  const m = scope.match(/RECOMPUTE_VISION_TIMEOUT_MS\s*=\s*Number\(process\.env\.[^)]*\)\s*\|\|\s*([\d_]+)/)
  const deadline = body.match(/DEADLINE_MS\s*=\s*([\d_]+)/)
  assert.ok(m && deadline, 'RECOMPUTE_VISION_TIMEOUT_MS 与 DEADLINE_MS 必须都能解析')
  const vision = Number(m[1].replace(/_/g, ''))
  const dl = Number(deadline[1].replace(/_/g, ''))
  assert.ok(vision < dl, `视觉单级 ${vision / 1000}s 必须小于总兜底 ${dl / 1000}s（留余量给取图/写库/结算）`)
}
{
  // 前端 timeout 必须严格大于后端 DEADLINE（否则前端先断开、后端还在跑并可能已写库）
  const apiSrc = stripComments(readFileSync(join(here, '..', 'src', 'services', 'apiService.js'), 'utf8'))
  const fn = apiSrc.slice(apiSrc.indexOf('recomputeQuestionAnswer'), apiSrc.indexOf('recomputeQuestionAnswer') + 700)
  const feTimeout = Number((fn.match(/timeout:\s*([\d_]+)/) || [])[1]?.replace(/_/g, ''))
  const beDeadline = Number((body.match(/DEADLINE_MS\s*=\s*([\d_]+)/) || [])[1]?.replace(/_/g, ''))
  assert.ok(
    Number.isFinite(feTimeout) && Number.isFinite(beDeadline) && feTimeout > beDeadline,
    `前端 recomputeQuestionAnswer timeout(${feTimeout}) 必须严格大于后端 DEADLINE_MS(${beDeadline})`
  )
}

// ── ⑦ 解析补全端点（2026-11-06 口径）：与重解析同链同闸 + 参考答案联动 ──
// 旧承诺「只写 analysis」已废：老师点「解析」后参考答案必须同步，否则还要再走一遍
// 「AI 重解析」才能批改对错。现在锁的是「怎么联动才安全」：唯一写答案实现、字段读全、
// AI 不得冒充人工改判、已有解析可零引擎反填（带闸）、响应契约与前端同步字段齐全。
{
  const anaBody = routeBody(indexSrc, "app.post('/api/questions/:id/ensure-analysis'")
  // 同链：不得在端点内另起炉灶重新定义通道链（必须引用模块级共享常量，防配置分叉）
  assert.equal(
    /RECOMPUTE_CHAIN\s*=\s*\[/.test(anaBody),
    false,
    'ensure-analysis 不得在端点内重新定义通道链 —— 必须引用模块级共享常量（同链同预算）'
  )
  assert.ok(/strictPrimary:\s*true/.test(anaBody), '解析补全必须走严格模式（只打主模型），不接受弱模型产出')
  assert.ok(/maxRetries:\s*0/.test(anaBody), '解析补全必须关闭整轮递归重试（HTTP 层 429 退避保留）')
  assert.ok(
    /validateAIAnswer\(normalized/.test(anaBody),
    '解析必须跟着一道真解出来的题走：validateAIAnswer 拦「待人工补充」，其解析是废话不得落库'
  )
  assert.ok(/ai-declined/.test(anaBody), 'AI 自述不会时必须返回 ai-declined（终态），别让老师反复重试白烧额度')
  assert.ok(/blocked-model-config/.test(anaBody), '命中禁用模型必须报错拒绝执行，绝不静默放行')
  assert.ok(/empty-question-content/.test(anaBody), '题干为空必须单独识别并给可行动文案')
  // ⛔ SELECT 字段必须读全：11-04 的自动对齐分支只查 answer/analysis，却拿
  //    q.student_answer / q.is_correct 去判等与结算 ⇒ 恒为 undefined，等于用
  //    「没有学生答案」重判一次并可能写进错题本。
  const selStart = anaBody.indexOf('SELECT')
  // ⛔ 锚点缺失必须直接判红，不能用 `selStart >= 0 && ...slice(...)` 短路
  //   （test/sourceLockFailClosed.test.mjs 的 fail-open 元判据会拦，且那种写法
  //    在锚点被改名后会让整把锁静默失效）。
  if (selStart < 0) assert.fail('解析补全端点未找到 SELECT（源码锁锚点失效）')
  const selEnd = anaBody.indexOf('FROM', selStart)
  if (selEnd < 0) assert.fail('解析补全端点未找到 FROM（源码锁锚点失效）')
  const selectPart = anaBody.slice(selStart, selEnd)
  assert.ok(selectPart, '解析补全端点必须显式 SELECT 题目字段')
  for (const col of ['student_answer', 'is_correct', 'answer_source', 'confidence', 'review_status', 'geometry_image_url']) {
    assert.ok(selectPart.includes(col), `解析补全 SELECT 必须读出 ${col}（判等 / 结算 / 完整性检查要用）`)
  }

  // 写参考答案必须收敛到唯一实现：引擎新解与「已有解析反填」两条路径各写一份
  // 结算逻辑就是下一次判题口径分叉的入口。
  assert.ok(anaBody.includes('const syncReferenceAnswer = async'), '写参考答案必须收敛到端点内唯一实现')
  assert.equal(
    anaBody.split('SET answer = ').length - 1, 1,
    '写 answer 的 UPDATE 只能有一处，禁止两条路径各写一份'
  )
  assert.equal(
    anaBody.split('syncReferenceAnswer({').length - 1, 2,
    '引擎新解与已有解析反填两条路径都必须走同一个写答案实现'
  )
  assert.ok(anaBody.includes('judgeAnswer(q.student_answer'), '重判必须用真实学生答案，不能拿 undefined 判等')
  assert.ok(anaBody.includes('manualOverride: false'), 'AI 自动补答案必须显式声明非人工触发')
  assert.equal(
    anaBody.includes('manualOverride: true'), false,
    'manualOverride=true 会让 AI 自动补答案推翻老师已下的人工结论'
  )
  assert.ok(anaBody.includes('answer_exception_reason = NULL'), '补答案必须一并清掉旧的缺图 / 验算异常标注')

  // 已有解析但参考答案为空：必须能零引擎反填，且抽取要过与回填脚本同款的三道闸
  assert.ok(anaBody.includes('if (!storedAnswer)'), '已有解析但参考答案为空时必须尝试反填')
  assert.ok(anaBody.includes('extractAnswerFromExistingAnalysis'), '已有解析反填必须走独立抽取分支（不烧引擎）')
  for (const gate of ['normalizeGeneratedAnswer', 'validateAIAnswer', 'isNarrativeAnswer', 'validateArithmeticAnswer']) {
    assert.ok(anaBody.includes(gate), `已有解析反填必须过 ${gate} 闸（宁可不填也不填错）`)
  }

  // 响应契约：前端靠这些字段同步 store、清缓存、给「可以直接批改对错了」反馈
  for (const key of ['answer_synced', 'answer_sync_source', 'is_correct', 'existing_answer']) {
    assert.ok(anaBody.includes(key), `响应必须带 ${key}（前端据此同步页面，否则「库里有、页面空」）`)
  }
  // 引擎答案与已有参考答案打架时：自动对齐写库，但必须把矛盾透出给老师，不得静默
  assert.ok(
    /answer_mismatch/.test(anaBody),
    '引擎答案与已有参考答案不一致时必须返回 answer_mismatch 供前端提示，不得静默'
  )
  // 超时后不得写库（与重解析同款防护）
  assert.ok(
    /if\s*\(finished\)\s*\{[\s\S]{0,200}?放弃写库/.test(anaBody),
    '解析补全写库前必须拦截已超时的请求'
  )
  // 前端 timeout 必须严格大于本端点 DEADLINE（否则前端先断开、后端还在跑并可能已写库）
  const anaApiSrc = stripComments(readFileSync(join(here, '..', 'src', 'services', 'apiService.js'), 'utf8'))
  const anaFn = anaApiSrc.slice(
    anaApiSrc.indexOf('ensureQuestionAnalysis'),
    anaApiSrc.indexOf('ensureQuestionAnalysis') + 700
  )
  const feAna = Number((anaFn.match(/timeout:\s*([\d_]+)/) || [])[1]?.replace(/_/g, ''))
  const beAna = Number((anaBody.match(/DEADLINE_MS\s*=\s*([\d_]+)/) || [])[1]?.replace(/_/g, ''))
  assert.ok(
    Number.isFinite(feAna) && Number.isFinite(beAna) && feAna > beAna,
    `前端 ensureQuestionAnalysis timeout(${feAna}) 必须严格大于后端 DEADLINE_MS(${beAna})`
  )
}

console.log('✅ recomputeAnswerTimeout: 全部通过（重解析=点名强模型链 + 带图题视觉求解 + deepseek-flash 硬拦 + 批改链路零回归 + 解析补全联动参考答案且口径安全）')
