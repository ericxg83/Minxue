/**
 * 人工复核判定的唯一真相来源（移动端 React + PC 端 Vue 共用）
 *
 * 判定语义曾在两端各自实现，阈值不同（移动端 0.9 / PC 端 0.5），
 * 导致同一道题在手机上显示「待人工复核」而在 PC 上显示「AI判对」。
 * 状态判定与阈值必须只有一份实现。
 */

export const REVIEW_STATUS = Object.freeze({
  CORRECT: 'correct',
  WRONG: 'wrong',
  EXCLUDE: 'exclude',
  WRONG_NO_BOOK: 'wrong_no_book'
})

// 低于此置信度的 AI 判定需要人工确认
export const DEFAULT_CONFIDENCE_THRESHOLD = 0.5

export const WRONG_BOOK_SKIP_REASONS = Object.freeze([
  { value: 'image_polluted', label: '图片污染或无法辨认' },
  { value: 'recognition_error', label: 'OCR 或题目识别错误' },
  { value: 'duplicate', label: '重复题' },
  { value: 'low_training_value', label: '暂无训练价值' },
  { value: 'other', label: '其他原因' }
])

export const isWrongResult = question =>
  question?.review_status === REVIEW_STATUS.WRONG ||
  question?.review_status === REVIEW_STATUS.WRONG_NO_BOOK ||
  // 「未作答」是独立终态，不是 AI 判错：与 getReviewState / classifyReviewBucket
  // 的 blank 优先同源。重练卷空题按 2026-11-04 新口径属零信号（不计错、留册），
  // 而旧批改链路曾同时写下 answer_source='blank' + is_correct=false，
  // 会让 needsWrongBookDecision 把空题当成「判错待入册」塞进错题门禁。
  // 老师明确标错的空题走上面两条人工结论分支，仍算错（裁量权保留）。
  (question?.review_status == null && question?.is_correct === false && question?.answer_source !== 'blank')

export const needsWrongBookDecision = (question, isInBook) =>
  isWrongResult(question) &&
  question?.review_status !== REVIEW_STATUS.WRONG_NO_BOOK &&
  !isInBook

export const effectiveIsCorrect = question => {
  if (question?.review_status === REVIEW_STATUS.CORRECT) return true
  if (
    question?.review_status === REVIEW_STATUS.WRONG ||
    question?.review_status === REVIEW_STATUS.WRONG_NO_BOOK
  ) return false
  if (question?.review_status === REVIEW_STATUS.EXCLUDE) return null
  // ⛔ 2026-12-15 空题口径与服务端 classifyQuestionResult 同源：
  // is_correct=NULL + answer_source='blank' 是终态算错，不算未判定。
  const stu = String(question?.student_answer || '').trim()
  if (question?.is_correct == null && question?.answer_source === 'blank' &&
      (stu === '' || stu === '未作答')) return false
  return question?.is_correct ?? null
}

// 错题记录的生命周期终态。与 PC 端 lifecycleStore 的同名取值保持一致——
// 人工复核「其实做对了」必须是标记已掌握、保留错误次数与练习次数，
// 而不是把记录删掉：删掉等于这题从没错过，学习轨迹消失且再也不会进重练池。
export const WRONG_BOOK_LIFECYCLE = Object.freeze({
  MASTERED: 'mastered',
  EXCLUDED: 'excluded'
})

/**
 * 题目的复核状态（6 态，两端同源）
 * @returns {'correct'|'wrong'|'pending'|'exception'|'blank'|'processing'}
 */
export const getReviewState = (question, threshold = DEFAULT_CONFIDENCE_THRESHOLD) => {
  if (!question) return 'processing'

  // 人工已复核 → 以人工结论为最高优先级
  if (question.review_status === REVIEW_STATUS.CORRECT) return 'correct'
  if (
    question.review_status === REVIEW_STATUS.WRONG ||
    question.review_status === REVIEW_STATUS.WRONG_NO_BOOK
  ) return 'wrong'

  // blank（终态，2026-09-13）：学生未作答，**不需要老师逐题确认**。
  // 之前归入 exception（AI未判定）桶，老师被强制对每道空白题点一遍"确认"——
  // 但"未作答等同不会"在统计与重练池里早已是既定口径（weeklyReport 的 wrong 计数
  // 直接含 answer_source='blank'），复核页再让老师点一遍是纯冗余。
  // 未作答的题仍显示"未作答"标签（状态图标/导航角标/顶部统计），只是移出待办。
  // blank 残留防线（2026-12-24 跨页事故 #9）：answer_source='blank' 是
  // 旧管线残留、学生答案却真实在场（120）时，不得压成「未作答」终态——
  // 双答案齐全的题会因此永远不判定且不在任何待办里。blank 只认
  // 学生答案确实为空/未作答。
  const studentText = String(question.student_answer || '').trim()
  if (question.answer_source === 'blank' && (studentText === '' || studentText === '未作答')) return 'blank'

  // 处理中：AI 尚未出任何判定
  if (question.is_correct == null && question.confidence == null) return 'processing'

  // AI 异常：已经判过（有置信度）但给不出正误结论
  if (question.is_correct == null) return 'exception'

  // AI 错误：判定学生答案错误
  if (question.is_correct === false) return 'wrong'

  // AI 正确 + 已确认（人工复核 或 置信度达标）
  const manual = !!question.review_status
  const confirmed = manual || (question.confidence != null && question.confidence >= threshold)
  if (question.is_correct === true && confirmed) return 'correct'

  // 其余 → 待复核（置信度不足 / AI 不确定）
  return 'pending'
}

export const isExcluded = question => question?.review_status === REVIEW_STATUS.EXCLUDE

// 5 态的展示文案唯一真相来源（移动端 React + PC 端 Vue 共用）。
// exception 只是"AI 没给出正误结论"，不代表 OCR 失败——旧文案「未识别答案」会让老师
// 在学生答案明明已识别出来时误判为识别故障，因此聚合桶统一叫「AI未判定」。
//
// 2026-09-15 措辞收敛：`AI正确` / `AI错误` → `AI判对` / `AI判错`。
// 「AI正确」读起来像"AI 本身是对的"，而不是"AI 判定学生答对"，用户拿着
// 「学生 ±4 / 参考答案 ±2 / 勾选 AI正确」的截图来问"答案都不一样，AI 凭什么判对"，
// 就是被这个词坑的。「判对 / 判错」把主语明确成"一次判定"。
export const REVIEW_STATE_LABELS = Object.freeze({
  correct: 'AI判对',
  wrong: 'AI判错',
  pending: '待复核',
  exception: 'AI未判定',
  blank: '未作答',
  processing: '处理中'
})

/**
 * 单题的展示文案。exception 按 answer_source 细分：
 *   · blank      → 未作答（学生没写，OCR 没有可判内容）
 *   · 其他       → AI未判定（答案已识别，AI 拒绝给结论，需老师定）
 * 2026-09-13 起 blank 有独立终态，label 直接命中；下面的分支保留兼容
 * 仍把未作答映射进 exception 的旧调用方（如移动端未同步版本）。
 */
export const getReviewStateLabel = (question, threshold = DEFAULT_CONFIDENCE_THRESHOLD) => {
  const state = getReviewState(question, threshold)
  if (state === 'blank') return '未作答'
  const stuText = String(question?.student_answer || '').trim()
  if (state === 'exception' && question?.answer_source === 'blank' &&
      (stuText === '' || stuText === '未作答')) return '未作答'
  // wrong 状态细分：老师已复核 vs AI 自动判错。两种来源共用 'wrong' state 但语义不同，
  // 红 X 仍显示，但文案要让老师分清"这是历史结论（已复核）"还是"AI 当前判错"。
  // 2026-09-02：用户报 #18/#25/#26 填空题学生/参考字面一致却红 X，根因是 review_status='wrong'
  // 历史脏值（fix 判题函数不会重算 review_status），原"AI错误"文案让老师误以为是判题逻辑 bug。
  if (state === 'wrong') {
    const hasManualReview = question?.review_status === REVIEW_STATUS.WRONG ||
                            question?.review_status === REVIEW_STATUS.WRONG_NO_BOOK
    if (hasManualReview) {
      return question?.is_correct === true ? '已复核-AI翻案' : '已复核'
    }
  }
  // correct 状态同样要细分（2026-09-15）——与上面的 wrong 分支对称。
  // 老师复核改判「做对了」时，AI 原本判的可能是「错」(is_correct=false)，
  // 也可能根本没给结论 (is_correct=null)。旧实现让这两种都落回
  // REVIEW_STATE_LABELS.correct =「AI判对」，等于**把人工结论署上 AI 的名**。
  // 用户拿「学生 ±4 / 参考答案 ±2 / 勾选 AI正确」的截图来问「答案不一样为什么说 AI 判断正确」
  // 就是踩在这里：那条题 is_correct=false、review_status='correct'，页面却写「AI判对」。
  // 全库同类 81 条。人工推翻 AI 时，文案必须写明这结论是人下的。
  if (state === 'correct') {
    const hasManualReview = question?.review_status === REVIEW_STATUS.CORRECT
    if (hasManualReview && question?.is_correct !== true) {
      return '已复核-人工判对'
    }
  }
  return REVIEW_STATE_LABELS[state] || REVIEW_STATE_LABELS.pending
}

/**
 * 「AI未判定」的原因说明，供老师知道为什么这题要自己定。
 *
 * 原因由后端判题管线写入 questions.answer_exception_reason（复用既有列），
 * 是纯观测标注：展示层只读它，绝不用它推断正误 —— 正误只看 is_correct。
 * 只在 exception 状态且学生确实作答了的题上显示；未作答本身已经说明了一切。
 *
 * ── 自愈（2026-10-10）────────────────────────────────────────────────
 * `answer_exception_reason` 是一次性写入的**历史快照**，而配图是会事后补齐的
 * （`services/figureRelocateSweep.js` 只填空、不覆盖已有值）。于是补图之后那条
 * 「未采集到配图」仍在展示层原样弹出，与「图明明就在页面上」自相矛盾 ——
 * 实测全库 11 条该文案里有 10 条其实已经有图。
 *
 * 这里在**渲染时**按当前真实状态改写文案，不写库、不动判题数据：
 *   · 图已存在 → 改成「配图已补齐，点『AI 重解析』可重算」，并给出可执行动作；
 *   · 答案已存在 → 直接不显示（没有任何待老师做的事，挂红条纯属噪音）。
 * 判据只用展示层已有的字段，不新增接口。
 */
// 2026-12-26 08:00 轮 health 实锤：待人工 31 道中 1 道原因为空，页面只剩
// 「AI未判定」没有为什么，老师无从判断。空原因给明示兜底（与后端清扫
// 补写文案同字面，server/services/unjudgedRejudgeSweep.js）。
export const MISSING_UNJUDGED_REASON_TEXT = '系统未记录未判定原因，请人工核对'

export const getUnjudgedReasonText = (question, threshold = DEFAULT_CONFIDENCE_THRESHOLD) => {
  if (getReviewState(question, threshold) !== 'exception') return ''
  if (question?.answer_source === 'blank') return ''
  const reason = question?.answer_exception_reason
  const text = typeof reason === 'string' ? reason.trim() : ''

  // 自愈①：缺图类标注，且配图现已存在 —— 原文已与事实不符，改为可行动提示
  if (text.includes('未采集到配图')) {
    // 2026-12-28 点验实锤：geometry_image_url 还在、但指向已放弃的旧
    // 阿里存储（aliyuncs），图实际加载失败，页面却报「配图已补齐」误导
    // 老师点重解析。旧存储图址不算有图；有可用新图（R2/外链/矢量）才算补齐。
    const isLegacyFigureUrl = (url) => {
      const raw = String(url || '').trim()
      if (!raw) return false
      try { return new URL(raw).hostname.toLowerCase().endsWith('.aliyuncs.com') } catch { return raw.includes('.aliyuncs.com') }
    }
    const usableFigureUrl = [question?.geometry_image_url, question?.clean_geometry_image_url]
      .some((url) => url && String(url).trim() && !isLegacyFigureUrl(url))
    const hasFigure = usableFigureUrl || !!(question?.clean_geometry_svg && String(question.clean_geometry_svg).trim())
    if (hasFigure) {
      return '配图已补齐，可点「AI 重解析」重新计算答案'
    }
    if (isLegacyFigureUrl(question?.geometry_image_url)) {
      return '配图在旧存储、原图已不可用（旧存储已放弃），需补拍原图或人工填写参考答案'
    }
  }

  // 自愈②：参考答案已经拿到（后端补图重算或老师手填后落的库）—— 没有待办事项了
  const hasAnswer = !!(question?.answer && String(question.answer).trim())
  if (hasAnswer && text) {
    const decided = !!question?.review_status
    // 已下结论的题不该再挂「AI未判定」红条；未下结论的保留原文（老师仍需处理）
    if (decided) return ''
  }

  if (!text) {
    // 人工已下结论（含排除）不挂红条；其余空原因明示，不留空白
    return question?.review_status ? '' : MISSING_UNJUDGED_REASON_TEXT
  }
  return text
}

/**
 * 「AI 答案存疑」提示 —— 与 exception 不同：AI 已给出正误，但参考本身
 * 可能不可靠（图题视觉推理不擅长等）。
 *
 * 后端判题管线把 reason 写入 questions.ai_answer_risk_reason（独立列）。
 * 即使在 wrong 状态也展示给老师，避免老师把"AI 错误"信以为真。
 * 纯观测标注，不参与任何判定。
 */
export const getAiAnswerRiskText = (question) => {
  const reason = question?.ai_answer_risk_reason
  return typeof reason === 'string' ? reason.trim() : ''
}

/**
 * 「这道题还需要老师动手吗」—— 复核页左栏「待处理」页签 / 顶部「需处理 N」
 * 的**唯一判据**（2026-10-10）。
 *
 * 与 6 态的关系：pending / exception / processing 三态天然需要老师处理。
 * 「AI 已给出正误结论，但参考答案存疑」的处置按结论方向分流（2026-10-13 负责人裁决）：
 *   · AI 判错 + 存疑 → 仍进待处理。全库证据：AI 判错的历史翻案率 25%~50%
 *     （无标注 95/191、视觉存疑 3/12），参考答案可能真有错、学生可能其实对了，
 *     这是人工核对价值最高的场景。
 *   · AI 判对 + 存疑 → **不再进待处理**。全库证据：AI 判对 329/329 老师零翻案，
 *     其中带存疑标注的 27 题（多路 5 / 视觉 20 / 其他 2）也全部维持判对，
 *     逐题点确认是纯冗余。存疑文案仍在详情区展示（getAiAnswerRiskText 不动），
 *     老师翻到该题依然看得见「参考答案存疑」，只是不再被强制确认。
 *     多路投票按字面形式分票的噪音（如 2(b+c) vs 2b+2c、π-3 vs \pi-3 等价拆票）
 *     也随此裁决不再骚扰老师。
 *   · 未作答（blank）+ 存疑 → 不进待处理（未作答是终态，无可核对内容）。
 *
 * ⚠️ 人工已下结论（review_status 非空）或已排除的题不再计入。这不是可选项：
 * 后端只在「参考答案被人工改写」时才清 ai_answer_risk_reason
 * （见 server/index.js `PUT /api/questions/:id` 的 answerRewritten 分支），
 * 老师点「判错 / 判对」确认 AI 结论时该列**仍然留着** —— 若这里不看 review_status，
 * 这题会永远卡在「待处理」里清不掉，老师会以为系统坏了。
 *
 * @returns {boolean}
 */
export const needsHumanAttention = (question, threshold = DEFAULT_CONFIDENCE_THRESHOLD) => {
  if (!question) return false
  if (question.review_status === REVIEW_STATUS.EXCLUDE) return false
  const state = getReviewState(question, threshold)
  if (state === 'pending' || state === 'exception' || state === 'processing') return true
  // 走到这里说明是终态（correct / wrong / blank）：人工已下结论的不再打扰老师
  if (question.review_status) return false
  // AI 判错 + 参考答案存疑：唯一保留人工核对的终态场景（判错翻案率高，见函数头注释）
  if (state === 'wrong') return getAiAnswerRiskText(question) !== ''
  // AI 判对 / 未作答 + 存疑：不进待处理（2026-10-13 负责人裁决，判对历史零翻案）
  return false
}

/**
 * 题目列表行上「因参考答案存疑而需核对」的小签文案（与 needsHumanAttention 同源）。
 * 只在「确实因它进待处理」时返回文本 —— 老师复核 / 改答案后与待处理状态同步消失，
 * 避免「已确认的题还挂着 ⚠」这种自相矛盾。
 */
export const getAnswerRiskPendingText = (question, threshold = DEFAULT_CONFIDENCE_THRESHOLD) =>
  needsHumanAttention(question, threshold) ? getAiAnswerRiskText(question) : ''

/**
 * 参考答案的**来源** —— 纯展示，不参与任何判定（2026-09-14 P2 引入，2026-09-15 收敛为两档）。
 *
 * 为什么要让老师看见：批改页上「参考答案」和「学生答案」两栏长得一样，老师看不出
 * 参考答案是**练习册答案库**给的还是**系统自己算的**。错题再测-0911 事故里老师反复
 * 怀疑批改逻辑，实际是 AI 补的参考答案错了（`29`、`2`）。标出来，老师才会先怀疑答案、
 * 而不是先怀疑学生。
 *
 * 口径（2026-09-15 负责人确认）：**卷面上只印题目、不印答案**。参考答案只可能有两个来源：
 *   · `answer_source === 'worksheet'` → 答案库（练习册管线显式写入；该列语义混用，
 *     只有 'worksheet' 描述参考答案，'recognized'/'blank'/'teacher_input' 描述学生答案）
 *   · 其余 → AI 解答（答案引擎/判题链路求解所得。cache_id 非空是「确定由答案引擎补答案」
 *     的强信号；无 cache_id 的存量数据同样来自 AI 链路 —— 原来的「卷面印刷」兜底档
 *     前提不成立，已废除，不再给不确定的来源编造标签）
 */
export const REFERENCE_ANSWER_ORIGIN = Object.freeze({
  ANSWER_BANK: 'answer_bank',
  AI_GENERATED: 'ai_generated'
})

/**
 * `questions.analysis` 是否是「占位串」而非真解析。
 *
 * 背景（2026-10-14 定位）：`server/_regrade_workbook_to_ai_0922.mjs` 的 `callEngine`
 * 只返回引擎结果的 answer 字段，把引擎同时返回的 analysis 整个丢掉 ⇒ `newAnalysis`
 * 恒为 null ⇒ 脚本把 `'AI重批生成 <日期>'` 当占位写进 `question_cache.analysis` 与
 * `questions.analysis`。于是同一个脚本产出两种表现：
 *   · 缓存里留下占位串的题 → 「解析」按钮亮着，**点开是一句废话**（全库 210 条 / 27 卷）
 *   · 缓存里是 null 的题     → 「解析」按钮直接消失（老师看不到入口）
 *
 * 为什么必须识别而不是只判空：`hasAnalysis` 原本只判 `trim().length > 0`，占位串
 * 非空 ⇒ 按钮照样点亮。这不是显示 bug，是**数据缺陷漏到了 UI**，因此判据要认得占位串。
 *
 * 口径：整串匹配才算占位（含日期后缀变体），不做包含匹配 —— 真实解析里完全可能出现
 * 「AI重批生成」这几个字，误杀真解析比漏杀占位串更糟（老师看不到本来能看的解析）。
 */
const ANALYSIS_PLACEHOLDER_RE = /^AI重批生成\s*\d{4}-\d{2}-\d{2}$/

export const isAnalysisPlaceholder = (analysis) => {
  const t = String(analysis ?? '').trim()
  return t.length > 0 && ANALYSIS_PLACEHOLDER_RE.test(t)
}

/**
 * 这道题**有没有可看的解析**。解析入口（AnalysisSource）的唯一判据。
 *
 * ⛔ 不要退回成单纯的 `trim().length > 0`：那正是占位串能点亮按钮的原因。
 * 本函数是「解析入口是否渲染」的唯一真相来源，PC 端与移动端都应走它。
 */
export const hasUsableAnalysis = (question) => {
  const t = String(question?.analysis ?? '').trim()
  if (!t.length) return false
  return !isAnalysisPlaceholder(t)
}

/**
 * @returns {null | {key:string, label:string, hint:string, tone:'info'|'warning'}}
 *          null 表示无参考答案（异常态另有提示，这里不标来源）
 */
export const getReferenceAnswerOrigin = (question) => {
  if (!question) return null
  const answer = typeof question.answer === 'string' ? question.answer.trim() : ''
  if (!answer) return null

  if (question.answer_source === 'worksheet') {
    return {
      key: REFERENCE_ANSWER_ORIGIN.ANSWER_BANK,
      label: '答案库',
      tone: 'info',
      hint: '参考答案取自练习册答案库'
    }
  }
  return {
    key: REFERENCE_ANSWER_ORIGIN.AI_GENERATED,
    label: 'AI 解答',
    tone: 'warning',
    hint: '卷面不印答案，此参考答案由 AI 自动求解，仅供参考。若与您的判断不符，请直接改判。'
  }
}

/**
 * 「解析补全」响应 → 本地题目对象的同步补丁（唯一实现，PC store 与其它消费方共用）。
 *
 * 背景（2026-11-06 报障）：后端 ensure-analysis 已经把参考答案写库并重判，
 * 前端却只同步了 analysis ⇒ 库里有答案、页面参考答案栏仍空，还挂着旧的
 * 「未采集到配图」红条，老师以为没生效，又去点一遍「AI 重解析」。
 * 判据收敛到这里，避免后端写过的列在前端漏一项就复辟「不同步」。
 *
 * 只映射后端确实改过的列：answer / ai_answer / is_correct / 异常与风险标注。
 * ⛔ 绝不动 answer_source —— 后端没改它，擅自写 'ai' 会把答案库来源
 *    （'worksheet'）误标成 AI 解答（getReferenceAnswerOrigin 靠它出标签）。
 * @returns {Object} 空对象表示无需同步
 */
export const buildAnalysisSyncPatch = (resp) => {
  if (!resp || typeof resp !== 'object') return {}
  const patch = {}
  if (resp.analysis) patch.analysis = resp.analysis
  if (resp.answer_synced && resp.answer) {
    patch.answer = resp.answer
    patch.ai_answer = resp.answer
    patch.answer_exception = false
    patch.answer_exception_reason = null
    patch.ai_answer_risk_reason = null
    if ('is_correct' in resp) patch.is_correct = resp.is_correct
  }
  return patch
}

/**
 * 「重批改」(POST /api/questions/:id/rejudge) 响应 → 本地题目对象的同步补丁（唯一实现）。
 *
 * 背景（2026-11-06 报障「数学堂堂清04 #6」）：老师在**已完成复核**的卷上编辑学生答案，
 * 保存触发重批改，后端把 is_correct 从 false 翻成 true，并按人工改判口径解除了
 * review_status='wrong_no_book'。但前端只写了 `question.is_correct = resp.is_correct`，
 * 旧的 review_status 留在内存里 ⇒ 页面拼出一个库里根本不存在的状态：
 * 橙色「错误，本次不入册」+ 红 X +「已复核-AI翻案」，刷新才变绿。
 *
 * 判据不能在前端重写「判对了就清标记」——后端是否解除标记由 manualOverride 决定
 * （AI 自动重解析不得推翻老师结论）。所以只认后端回的**落库后判定快照**，
 * 有哪列覆盖哪列；`review_status: null` 必须照样写入，否则旧错标不会消失。
 *
 * @returns {Object} 空对象表示无需同步
 */
export const buildRejudgeSyncPatch = (resp) => {
  if (!resp || typeof resp !== 'object') return {}
  // question 是后端新增的判定快照；顶层 is_correct 是历史契约，
  // 兼容旧版后端 / 其它调用方只回一列的情形。
  const snap = (resp.question && typeof resp.question === 'object') ? resp.question : resp
  const patch = {}
  if ('is_correct' in snap) patch.is_correct = snap.is_correct
  if ('review_status' in snap) patch.review_status = snap.review_status
  if ('status' in snap) patch.status = snap.status
  if ('confidence' in snap) patch.confidence = snap.confidence
  return patch
}
