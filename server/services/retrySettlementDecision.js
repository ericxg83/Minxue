/**
 * 重练卷结算 · 单题决策（纯函数，2026-10-15）
 *
 * 为什么抽出来：结算里「这道题该入册 / 该推进 / 该跳过」的判定原来埋在
 * `gradingFinalizer.finalizeGeneratedExamResults` 的循环里，只能靠 grep 源码做锁——
 * 那种锁看不见语义变化（把 `isCorrect ? 0 : 1` 改回去依然全绿）。抽成纯函数后，
 * 全部组合可以被真跑覆盖，`test/retrySettlementEnrollGuard.test.mjs` 直接断言不变量。
 *
 * ⛔ 本文件锁定的语义红线（2026-10-15 负责人报障后确立）：
 *   **错题本的定义是「做错过的题」。学生答对一次，不构成错题 —— 无论它之前在不在册。**
 *
 * 历史缺陷（全库 47 条「我没有做错过这道题」）：
 *   结算在「错题行不存在」时无条件 INSERT，且 `errorCount = isCorrect ? 0 : 1`。
 *   于是学生答对的题会被凭空记成一条 `error_count = 0` 的错题。真实事故链：
 *     老师复核重练卷判「对」→ finalizeRejudgeResult 删掉整行（判对＝误判，本就该删）
 *     → 11 秒后本结算按卷面题单逐题跑，发现行没了 → 重新 INSERT，error_count = 0。
 *   两个写操作不原子、幂等键也不同源（`PUT /api/questions/:id` 调用
 *   finalizeRejudgeResult 时根本不传 settlementKey），所以「判对」对结算不可见。
 *   ⇒ 兜底只能落在结算这一侧：**答对 + 不在册 = 无错可记，跳过**。
 *
 * `error_count = 0` 全库只有结算的 INSERT 分支能写出来（其余四条入册路径
 * —— neonService.addWrongQuestions / addSelfContainedWrongQuestion /
 * PUT /wrong-questions/upsert / batch-upsert —— 全部写死 1）。
 * 所以「任何写入的 errorCount 都必须 ≥ 1」这一条不变量，就是这个 bug 的唯一签名。
 */
import { LIFECYCLE_STATUS, WRONG_STATUS } from '../config/neon.js'

/** 结算单题动作。skip = 不入册、不推进、不计入统计（但仍同步 questions.is_correct）。 */
export const RETRY_SETTLE_ACTION = {
  INSERT: 'insert',
  UPDATE: 'update',
  SKIP: 'skip'
}

/**
 * 掌握度状态机（2026-09-13 队列分层定稿）：
 *   NEW → REVIEW_1（累计答对 1 次）→ MASTERED（累计答对 2 次）；MASTERED 保持
 *   答错：NEW 保持原位；REVIEW_1 → NEW（假掌握回池）；MASTERED → REVIEW_1
 *   REVIEW_2 是历史兼容枚举（生产库 0 条），按 REVIEW_1 语义处理。
 *
 * ⛔ 与前端两份展示层实现必须逐字一致，勿单端改：
 *   - 移动端 src/pages/Grading/index.jsx 的 getNextLifecycle（仅预览统计，结算仍走服务端）
 *   - PC 端 src/workbench/stores/lifecycleStore.js 的 processReviewResult
 */
export const getNextLifecycle = (current, isCorrect) => {
  if (isCorrect) {
    switch (current) {
      case LIFECYCLE_STATUS.NEW:
      case LIFECYCLE_STATUS.REVIEW_2:
        return LIFECYCLE_STATUS.REVIEW_1
      case LIFECYCLE_STATUS.REVIEW_1:
        return LIFECYCLE_STATUS.MASTERED
      case LIFECYCLE_STATUS.MASTERED:
        return LIFECYCLE_STATUS.MASTERED
      default:
        return LIFECYCLE_STATUS.REVIEW_1
    }
  }
  if (current === LIFECYCLE_STATUS.MASTERED) return LIFECYCLE_STATUS.REVIEW_1
  if (current === LIFECYCLE_STATUS.REVIEW_1 || current === LIFECYCLE_STATUS.REVIEW_2) {
    return LIFECYCLE_STATUS.NEW
  }
  return current
}

/**
 * 人工改判「对 → 错」时的档位回退（2026-12-15 朱思诺 Day04 事故）。
 *
 * 病灶：重练结算判对即推进档位（new→review_1→mastered），老师事后改判为错时
 * finalizeRejudgeResult 只入册、不退档 —— 假推进留下来，下次答对就假掌握。
 * 回退口径 = 对当前档位施加一次「答错」迁移（review_1→new、mastered→review_1、
 * new 不动）：撤销那次假推进的同时计入这次真实判错，一步到位、不多退。
 * 纯函数供真跑测试锁定，落地方在 gradingFinalizer.finalizeRejudgeResult。
 */
export const demoteLifecycleOnManualFlip = (current) => getNextLifecycle(current, false)

/**
 * 单题决策。
 *
 * @param {object}  input
 * @param {?{id: string, lifecycle_status: ?string, error_count: ?number}} input.existing
 *        该生这道题在错题本里的现有行；null/undefined = 不在册
 * @param {boolean} input.isCorrect      本次重练该题的判定结果
 * @param {boolean} input.skipWrongBook  调用方声明「这道题不要进错题本」（仅在答错时有意义）
 * @param {boolean} input.notAttempted  重练卷空题（学生未作答且老师未明确判定，2026-11-04）
 * @param {?{rowTouchedSince: boolean}} input.reversal
 *        [2026-11-04 补交对账翻案] 调用方断言「该题在同一份卷的上次结算里被判错，
 *        本次补交判对」。rowTouchedSince=true 表示上次结算之后错题行又被别人动过
 *        （老师改判 / 另一份卷结算过）⇒ 保守模式：只回退 error_count，不推进生命周期。
 * @returns {{
 *   action: 'insert'|'update'|'skip',
 *   reason: string,
 *   previousLifecycle: string,
 *   nextLifecycle: string,
 *   status: ?string,       // 要写入的 wrong_questions.status；skip 时为 null
 *   errorCount: ?number,   // 要写入的 error_count；skip 时为 null
 *   countsAs: ?'mastered'|'upgraded'|'reset',  // 结算统计口径
 *   conservative: ?boolean // true = 落地方只回写 error_count，不写 lifecycle/status/practice_count
 * }}
 */
export function decideRetrySettlementItem({ existing = null, isCorrect = false, skipWrongBook = false, notAttempted = false, reversal = null } = {}) {
  const currentLifecycle = existing?.lifecycle_status || LIFECYCLE_STATUS.NEW

  const skip = (reason) => ({
    action: RETRY_SETTLE_ACTION.SKIP,
    reason,
    previousLifecycle: currentLifecycle,
    nextLifecycle: currentLifecycle,
    status: null,
    errorCount: null,
    countsAs: null
  })

  // ★ 2026-11-04 新口径（负责人确认）：重练卷空题 = 零信号，不产生任何结算动作。
  //   重练卷的空题混着两种来源：「不会而空」（有负信号）和「量大/没时间而空」（零信号），
  //   系统分不开；且这题本来就在错题册里（因旧错入卷），空题判错 = 对同一个旧错误
  //   二次惩罚、没有任何新证据。一刀切「空=不会」的实证代价：error_count 虚高会把
  //   没做的题推向周报再测卷选题前排（weeklyReport.js 选题排序：同难度内
  //   error_count 优先，前端取前 N），且完成率越低的学生被误扣越多。
  //   信号不丢：题留册、档位不动，下次重印还会出，学生真做一次信号自动补上；
  //   掌握度也只在做对时上升，skip 永远不会制造假掌握。
  //   notAttempted 由调用方按「answer_source='blank' 且老师未明确判定」推导；
  //   老师明确标「错」的空题不带此标记，仍走 wrong 分支（「他就是不会」的裁量权保留）。
  if (notAttempted && !isCorrect) return skip('blank_not_attempted')

  // 调用方显式声明不入册（学生空答/跳过），且本题确实没答对 —— 保持原语义。
  // 注意：`skipWrongBook` 只在答错时生效（答对本来就不该入册，见下一条）。
  if (skipWrongBook && !isCorrect) return skip('skip_wrong_book')

  // ★ 2026-11-04 补交对账翻案（负责人拍板「支持补交 + 自动对账翻案」）：
  //   同一份卷上次已结算为「错」、本次补交判「对」⇒ 撤销上次结算的虚增
  //   （那次「判错」来自未拍摄页面被按空白计错 / AI 误判，不是一次真实作答），
  //   并按正常判对路径推进。三条边界：
  //   1. 仅单向翻案：已结算「对」的题本次判错/仍错 ⇒ 由调用方分类维持首判，
  //      OCR 抖动不得借补交把掌握度降档。
  //   2. 上次结算后错题行被别人动过（老师改判 / 另一份卷结算过）⇒ 保守模式：
  //      只回退 error_count，不动 lifecycle/practice_count/status，防二次推进。
  //   3. 行已不存在（老师改判时整行删除）⇒ 无处落地，skip，不复活
  //      （与下方「答对 + 不在册 ⇒ skip」同一红线）。
  if (reversal && isCorrect) {
    if (!existing) return skip('reversal_without_existing_row')
    const conservative = reversal.rowTouchedSince === true
    const nextLifecycle = conservative ? currentLifecycle : getNextLifecycle(currentLifecycle, true)
    const status = nextLifecycle === LIFECYCLE_STATUS.MASTERED
      ? WRONG_STATUS.MASTERED
      : WRONG_STATUS.PENDING
    return {
      action: RETRY_SETTLE_ACTION.UPDATE,
      reason: conservative ? 'reversal_error_count_only' : 'reversal_wrong_to_correct',
      previousLifecycle: currentLifecycle,
      nextLifecycle,
      status,
      // 撤销上次判错的 +1，但守住 error_count ≥ 1 全局不变量
      errorCount: Math.max((existing.error_count || 1) - 1, 1),
      countsAs: conservative
        ? null
        : (nextLifecycle === LIFECYCLE_STATUS.MASTERED && currentLifecycle !== LIFECYCLE_STATUS.MASTERED
          ? 'mastered'
          : (nextLifecycle !== currentLifecycle ? 'upgraded' : null)),
      // true = 落地方只回写 error_count，不写 lifecycle/status/practice_count
      conservative
    }
  }

  // ★ 2026-10-15 修复：答对 + 不在错题本 ⇒ 没有错题可记，不得凭空建行。
  //   这条守卫就是「学生说我没做错过」的根治点，⛔ 不要改回无条件 INSERT。
  if (!existing && isCorrect) return skip('correct_without_existing_row')

  const nextLifecycle = getNextLifecycle(currentLifecycle, isCorrect)
  const status = nextLifecycle === LIFECYCLE_STATUS.MASTERED
    ? WRONG_STATUS.MASTERED
    : WRONG_STATUS.PENDING

  if (!existing) {
    // 走到这里必然是「答错且不在册」⇒ 真做错了，起始 error_count = 1。
    return {
      action: RETRY_SETTLE_ACTION.INSERT,
      reason: 'wrong_without_existing_row',
      previousLifecycle: currentLifecycle,
      nextLifecycle,
      status,
      errorCount: 1,
      countsAs: nextLifecycle !== currentLifecycle ? 'reset' : null
    }
  }

  if (isCorrect) {
    const countsAs = nextLifecycle === LIFECYCLE_STATUS.MASTERED && currentLifecycle !== LIFECYCLE_STATUS.MASTERED
      ? 'mastered'
      : (nextLifecycle !== currentLifecycle ? 'upgraded' : null)
    return {
      action: RETRY_SETTLE_ACTION.UPDATE,
      reason: 'correct_existing_row',
      previousLifecycle: currentLifecycle,
      nextLifecycle,
      status,
      // 推进生命周期，但错误次数保持原值（答对不加错）
      errorCount: existing.error_count || 1,
      countsAs
    }
  }

  // 答错且已在册：error_count 一定 +1
  return {
    action: RETRY_SETTLE_ACTION.UPDATE,
    reason: 'wrong_existing_row',
    previousLifecycle: currentLifecycle,
    nextLifecycle,
    status,
    errorCount: (existing.error_count || 1) + 1,
    countsAs: nextLifecycle !== currentLifecycle ? 'reset' : null
  }
}
