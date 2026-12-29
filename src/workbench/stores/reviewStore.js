import { defineStore } from 'pinia'
import { ref, computed } from 'vue'
import { getStudents, getWrongQuestionsByStudent, getQuestionsByTask, getTasksByStudent, getTaskById, updateTaskStatus, recalculateTaskStats, getLatestJudgements, clearStudentCaches, updateQuestionReviewStatus, addWrongQuestions, getGeneratedExamsByStudent, getQuestionsByIds, gradeGeneratedExam, refineQuestionBoxes, getGatePendingItems, sweepGatePending, recropFigures, getRecomputeAnswerStatus } from '../../services/apiService'
import { LIFECYCLE_STATUS } from './lifecycleStore'
import { checkQuestionCompleteness, COMPLETENESS_CODES } from '../../utils/questionCompleteness.js'
import { TASK_TYPE, getReviewConfig } from '../config/reviewConfig'
import {
  RETRY_PAPER_STATE,
  resolveRetryPaperState,
  isPendingReview as isPendingReviewState,
  isReviewed as isReviewedState,
  canOpenReview as canOpenPaperReview,
  RETRY_STATE_TO_TASK_STATUS,
  isRetryPaperTask,
} from '../utils/retryPaperState'
import { REVIEW_STATUS, DEFAULT_CONFIDENCE_THRESHOLD, getReviewState, needsWrongBookDecision, effectiveIsCorrect as resolveEffectiveIsCorrect, needsHumanAttention, buildAnalysisSyncPatch } from '../../utils/reviewDecision'
// 闸1 门禁分层（2026-09-23 P2）：只自动放行「系统没补上」，绝不放行「低置信度需人拍板」
import { splitWrongGateList, classifyWrongGateItem, WRONG_GATE_AUTO_SKIP_REASON, WRONG_GATE_AUTO_FLAG, WRONG_GATE_CODE_LABELS } from '../../domain/wrongGateTier.js'
// 闸1（L0 卷级自动完成）判据唯一口径（2026-09-23 三层分流）：
//   L0 已判出 → 自动复核；L1 系统侧缺口 → 先补再判，不拦老师；L2 真判不出 → 留人工。
import { resolvePaperAutoComplete } from '../../domain/paperReviewDecision.js'
import { readAutoAdvance, readAutoNextPaper, writeAutoAdvance, writeAutoNextPaper } from '../utils/reviewPrefs'
// 重练卷排卷与卷面编号的唯一口径（与服务端 worker.js 判题侧同源）。
// 批改页题目列表必须按【卷面顺序】排列，否则老师看到的第 N 题 ≠ 学生卷面第 N 题。
import { buildRetryPaperOrder } from '../../utils/retryPaperOrder'
import { parseBbox } from '../../utils/questionBbox'
import { ossPaperUrl } from '../../utils/ossThumb'
import { refineRetryDelayMs, refineCanAutoRetry, refineShouldWaitForRetry } from '../../utils/refineRetry'

export const useReviewStore = defineStore('review', () => {
  // 学生列表
  const students = ref([])
  const currentStudent = ref(null)
  
  // 错题列表（从 wrong_questions 表）
  const wrongQuestions = ref([])
  
  // 当前试卷的所有题目（从 questions 表）
  const allQuestions = ref([])
  const currentTaskId = ref(null)

  // 当前选中的试卷（task 对象，含 image_url）
  const currentTask = ref(null)
  const paperLoading = ref(false)
  let selectGeneration = 0

  // AI 置信度阈值（低于此值标记为"待确认"）—— 与移动端同源
  const confidenceThreshold = ref(DEFAULT_CONFIDENCE_THRESHOLD)

  // 当前学生的已完成任务列表
  const studentTasks = ref([])
  
  // 当前审核的题目索引
  const currentReviewIndex = ref(0)

  // 多试卷聚合：题目 → 所属任务映射（image 模式，pending 任务聚合）
  const questionToTaskMap = ref({})
  
  // 审核状态
  const reviewStatus = ref('idle') // idle, reviewing, completed

  // 该学生全部待复核试卷已完成 → 展示空状态
  const reviewAllDone = ref(false)

  // 错题拦截弹窗状态
  const wrongGateVisible = ref(false)
  const wrongGateList = ref([]) // [{ questionId, index, source, reason, issues? }]

  // 人工复核写入在途请求。人工标「错」时后端会顺带强入错题本，若不等这些请求落库
  // 就拿本地旧快照算门禁，会出现「库里已经入册、界面还问要不要加入」的假象。
  // 完成复核前统一 await，保证门禁以库为准。
  const pendingReviewWrites = new Set()
  const trackReviewWrite = (promise) => {
    pendingReviewWrites.add(promise)
    const drop = () => pendingReviewWrites.delete(promise)
    promise.then(drop, drop)
    return promise
  }
  // 人工标「错」但后端强入错题本失败时的通知队列。
  // 后端 PUT /questions/:id 会在响应 question.wrong_book_sync 回传 status/reason/message，
  // 以前只在服务端 console 打日志，老师点完「错」完全不知道没进错题本。
  // store 只负责收集，弹提示由 UI 层（ReviewTopBar）消费，避免 store 依赖 UI 组件库。
  const wrongBookNotices = ref([]) // [{ questionId, index, status, reason, message, issues, at }]

  // 「完成复核」落库失败的通知（逐题改到最后一道触发的自动完成路径用）。
  // 与 wrongBookNotices 同样：store 只收集，弹提示由 UI 层消费。
  // 存在的意义是杜绝「假成功」——落库失败时界面必须让老师看到失败，
  // 而不是显示已复核却什么都没写进去（2026-09-14 错题再测-0911 事故）。
  // 存对象并带 at：连续两次同样原因的失败也要各弹一次（用纯字符串会被 watch 去重）。
  const saveError = ref(null) // { message, at }

  // 「零人工项自动完成复核」的通知（2026-09-20 方案A）。
  // 进入一份试卷时若满足条件（待判/未判定/处理中=0 且无未入册错题门禁），
  // store 延迟自动 completeTaskReview 并记录本次是自动完成，UI 层（ReviewTopBar）
  // 消费后弹轻提示。老师仍可翻看刚复核完的卷面、留底或跳下一份。
  const autoReviewNotice = ref(null) // { taskName, at }

  // P2 门禁分层（2026-09-23）：系统侧缺项被自动记为 wrong_no_book 的次数汇总，
  // 供 UI 弹一条轻提示（「N 道题因题目元素缺失未入错题本，已自动记录」），
  // 让老师知道有这件事发生，而不是"悄悄少了题"。
  const autoGateResolved = ref(null) // { count, at, issues }
  const clearAutoGateResolved = () => { autoGateResolved.value = null }

  // [2026-10-30 默认全加] 完成复核时低置信等未入册错题被自动加入错题本的次数汇总，
  // 供 UI 弹一条轻提示。弹窗（wrongGateVisible）从此只承载「自动加入失败」的异常题。
  const autoGateAdded = ref(null) // { count, at }
  const clearAutoGateAdded = () => { autoGateAdded.value = null }

  // ReviewTopBar 触发「去编辑」时记录的待编辑题目，QuestionDetailPanel 监听后打开编辑面板
  const pendingEditQuestionId = ref(null)

  // ── 闸1 欠账显性化（2026-09-27）────────────────────────
  // P2 分层把系统侧缺项（缺图/缺选项/缺答案/题型未定）的错题自动记
  // wrong_no_book 放行、不拦卷，但闭环前提是「有人去补图」。
  // 此前只有一条瞬时 toast，错过即无人知晓 ⇒ 错题事实上沉底。
  // 现在：
  //   ① 卷内常驻标识：gateSkippedQuestions（后端 gate_auto_skipped 标记，
  //      不依赖错题本快照，已复核卷重进也能看到）；
  //   ② 全局待补清单：pendingGateGroups（跨学生，后端 gate-pending 端点）。
  // 两者都不参与拦卷判定（paperAutoComplete 口径不变）。
  const gateSkippedQuestions = computed(() =>
    allQuestions.value
      .map((q, idx) => ({ q, idx }))
      .filter(({ q }) => q.gate_auto_skipped === true)
  )

  const pendingGateGroups = ref([]) // [{ studentId, studentName, items:[{questionId,taskId,...}] }]
  const pendingGateLoaded = ref(false) // 首次拉取完成前顶栏显「待补入 —」不显假 0
  const pendingGateTotal = computed(() =>
    pendingGateGroups.value.reduce((n, g) => n + g.items.length, 0)
  )
  const loadGatePending = async () => {
    try {
      const { groups } = await getGatePendingItems()
      pendingGateGroups.value = groups
      pendingGateLoaded.value = true
    } catch (e) {
      // 只读展示性数据：拉取失败不清旧值、不阻断批改（与铁律 #11 不冲突：
      // 它不承担写入结果，拦卷/入册判据另有同源后端门禁）
      console.warn('[gatePending] 拉取待补入清单失败:', e?.message || e)
      pendingGateLoaded.value = true
    }
  }
  const removeGatePendingItem = (questionId) => {
    pendingGateGroups.value = pendingGateGroups.value
      .map(g => ({ ...g, items: g.items.filter(it => it.questionId !== questionId) }))
      .filter(g => g.items.length > 0)
  }

  // 「一键补入」：请后端对「元素已齐但尚未入册」的欠账跑一次兜底清扫（幂等、经置信度闸）。
  // 补图/补答案的批量脚本直接写库不触发 PUT 补入钩子，靠这个清扫兜底。
  // 成功后刷新清单 + 当前学生错题本快照（否则界面还问要不要加入）。
  const runGateSweep = async () => {
    const r = await sweepGatePending()
    await loadGatePending()
    const studentId = currentStudent.value?.id
    if (studentId) { clearStudentCaches(studentId); await loadWrongQuestions(studentId) }
    return r
  }

  // 配图「补裁」：请后端对「有合格框却无图」的题重跑生产裁图（像素收紧、判非图形自动丢弃）。
  // 裁出图后题会转完整 → 再跑一次补入清扫→自动入错题本。一次完成“补裁+补入”链。
  const runFigureRecrop = async () => {
    const r = await recropFigures({ dryRun: false })
    if (r.cropped > 0 || r.inherited > 0) await sweepGatePending() // 新补/新继承的图可能让题变完整 → 自动补入
    await loadGatePending()
    const studentId = currentStudent.value?.id
    if (studentId) { clearStudentCaches(studentId); await loadWrongQuestions(studentId) }
    return r
  }

  // 「补全即补入」成功通知（QuestionDetailPanel 保存后消费后端 gate_requeue 回传）。
  // 与 wrongBookNotices 同款：store 只收集，弹窗由 UI 层（ReviewTopBar）消费。
  const gateRequeueNotice = ref(null) // { questionId, at }
  const clearGateRequeueNotice = () => { gateRequeueNotice.value = null }

  // ── 撤销上一笔：仅回退前端内存状态，不反向写库 ──
  // 元素：{ questionId, prevStatus, wqSnapshot }
  const reviewUndoStack = ref([])
  const canUndo = computed(() => reviewUndoStack.value.length > 0)

  // ── [P0-1 判定即过 2026-09-27] 判定后自动前进的会话级开关（默认开）──
  // 关闭后判定只落库，不自动跳题、不自动完成复核（退回手动模式，作为即时回滚开关）。
  // [2026-11-26] 落 localStorage：此前是裸 ref(true)，老师为某卷特殊关掉后一刷新又变回「开」，
  // 设置像没生效一样（判据本身不变，只是起点读本机上次选择）。
  const autoAdvanceEnabled = ref(readAutoAdvance())
  const setAutoAdvance = (enabled) => {
    autoAdvanceEnabled.value = Boolean(enabled)
    writeAutoAdvance(autoAdvanceEnabled.value)
  }

  // ── [2026-11-26 负责人拍板] 完成复核后自动接下一份（默认开）──
  // 之前「完成复核」后必须再点「▶ 下一份」，一天十几份卷就多十几次操作。
  // 与 autoAdvanceEnabled 同型：老师可随时在顶栏「⋯ 更多」关掉，且都落 localStorage，
  // 关掉后刷新仍保持关闭，不会像没生效。
  const autoNextPaperEnabled = ref(readAutoNextPaper())
  const setAutoNextPaper = (enabled) => {
    autoNextPaperEnabled.value = Boolean(enabled)
    writeAutoNextPaper(autoNextPaperEnabled.value)
  }

  // ── [B2-7 已删除留痕] 本次会话对当前卷执行「删除本题」的次数 ──
  // 只读标注用（左栏「已删除 N」），不做业务判断；换卷清零，历史会话的删除不计入。
  const sessionExcludedCount = ref(0)

  // ── [B2-3 快捷键速查] 速查浮层显隐（UI 状态与 wrongGateVisible 同放 store，便于
  // QuestionDetailPanel 的 ? 键与 ReviewTopBar 的「更多」菜单跨组件触发同一浮层）──
  const shortcutsVisible = ref(false)

  // ── [④ 撤销 snackbar] 判定后底部可撤销提示（UI 状态，与 shortcutsVisible 同放 store）──
  // 形如 { text, questionId }：判定成功时设置，撤销 / 换卷 / 手动关闭时清空。
  // 「撤销」按钮、⌘Z/Ctrl+Z、以及提示条本体都读它；不改变任何落库事实。
  const undoHint = ref(null)

  // ── [⑤ ⌘K 命令面板] 显隐（UI 状态，与 shortcutsVisible 同放 store，便于跨组件触发）──
  const commandPaletteVisible = ref(false)

  // ── [B1-4] 左栏状态过滤页签状态入 store ──
  // 上下文条「还差 N 题」的跳转必须与左栏页签同源：点击 = 切「待处理」+ 跳第一道
  // 未确认题。默认仍是「全部」（状态过滤只能由老师主动触发，不能当默认遮罩）。
  const navFilter = ref('all')

  // 撤销最近一次人工判定（正确/错误/排除）
  // - 恢复该题的 review_status（原为空则清空）
  // - 恢复该题对应错题记录的上一生命周期状态
  // - 不调用任何 API：避免产生反向写库，保证「撤销不改变已落库事实」
  const undoLastReview = () => {
    const last = reviewUndoStack.value.pop()
    if (!last) return false
    const q = allQuestions.value.find(item => item.id === last.questionId)
    if (q) {
      if (last.prevStatus) q.review_status = last.prevStatus
      else delete q.review_status
    }
    if (last.wqSnapshot) {
      const idx = wrongQuestions.value.findIndex(w => w.id === last.wqSnapshot.id)
      if (idx >= 0) wrongQuestions.value[idx] = { ...last.wqSnapshot }
    } else {
      // 判定前本地没有错题记录 → 这一笔（人工标错）触发了入册。撤销时把这条内存记录
      // 一并撤掉，否则「撤销」后界面仍显示已入册，与老师的操作意图相反。
      // 仅回退内存，不反向写库——与撤销的整体语义一致。
      const created = wrongQuestions.value.findIndex(w => w.question_id === last.questionId)
      if (created >= 0) wrongQuestions.value.splice(created, 1)
    }
    undoHint.value = null
    return true
  }

  // ── 批改工作台：场景模式（homework 题目校对 / paper 错题重练）──
  const taskType = ref(TASK_TYPE.HOMEWORK)
  const reviewConfig = computed(() => getReviewConfig(taskType.value))
  // 数据来源：image=学生上传图片 | paper=生成的练习卷
  const source = computed(() => reviewConfig.value.source)

  // ── 多页试卷查看 ──
  // 当前试卷（exam/task）对应的页图任务列表；currentTask 上挂载 _pageTasks（paper 模式）
  const currentPageIndex = ref(0)
  // 页图列表：image 模式 = 从 task.images JSONB 构建；paper 模式 = 该 exam 关联的答题卡 task 行
  const currentPaperPages = computed(() => {
    const t = currentTask.value
    if (!t) return []
    if (source.value === 'paper') {
      const rows = Array.isArray(t._pageTasks) ? t._pageTasks : []
      // [2026-09-13 修复] 重练答卷一次上传多页时后端只落 1 行 task（页图在 images JSONB
      // 里，image_url 仅第 1 页）。此前按 task 行数归拢页图 → 第 2 页被吞掉，
      // 老师看不到也翻不了页（错题再测-0911 实锤：1 行 task × 2 页 images）。
      // 现在把行内 images 展开成页；retryAlign 明细由后端逐页标注 pageNumber，
      // 定位框按「当前页码 ↔ 记录 pageNumber」过滤（见 currentRetryAlignBoxes），
      // 旧数据记录无 pageNumber → 一律视为第 1 页（旧管线只 OCR 首页）。
      const pages = []
      for (const row of rows) {
        let imgs = row.images
        if (typeof imgs === 'string') {
          try { imgs = JSON.parse(imgs) } catch { imgs = null }
        }
        if (Array.isArray(imgs) && imgs.length > 1) {
          imgs.forEach((img, i) => {
            pages.push({
              ...row,
              id: `${row.id}::p${img.page_number || i + 1}`,
              image_url: img.image_url || row.image_url,
              page_number: img.page_number || i + 1,
            })
          })
        } else {
          pages.push(row)
        }
      }
      return pages.length > 0 ? pages : (t.image_url ? [t] : [])
    }
    // image 模式：从 task.images JSONB 构建页图列表（支持多页上传）
    const imgs = t.images || []
    if (Array.isArray(imgs) && imgs.length > 0) {
      return imgs.map(img => ({ ...img, id: img.id || `page-${img.page_number}` }))
    }
    return t.image_url ? [{ image_url: t.image_url, page_number: 1 }] : []
  })
  // 当前页图 URL。
  // 注意：**无页图时返回 null，不要返回空串** —— 空串会被绑到 <img src=""> 上，
  // 浏览器按当前页面地址发一次请求、解码失败后触发 @error，页面显示「图片加载失败」。
  // paper（错题重练）模式下没有学生答卷就是这种情形（24 份重练卷里 23 份如此），
  // 那是「本来就没图」，不是「图挂了」，必须让 UI 能区分（2026-09-12 修复）。
  const currentPageImage = computed(() => {
    // 多页练习册/多图任务：使用当前题目自身的 image_url
    const q = allQuestions.value[currentReviewIndex.value]
    if (q?.image_url && source.value === 'image') {
      return q.image_url
    }
    const pages = currentPaperPages.value
    if (pages.length === 0) return currentTask.value?.image_url || null
    const idx = Math.min(currentPageIndex.value, pages.length - 1)
    return pages[idx]?.image_url || null
  })
  const setPageIndex = (i) => {
    if (i >= 0 && i < currentPaperPages.value.length) {
      currentPageIndex.value = i
      // 换页 → 该页的实测定位框可能还没取过
      ensureRefinedBoxes()
    }
  }

  // ── 重练答卷定位框（paper 模式专用）──
  // slim 判题管线把「卷面题 ↔ 学生答案 ↔ 答卷图坐标」的对位明细写在
  // task.result.retryAlign（见 worker.js processSlimGrading；tasks.result 是 merge 写入）。
  // 题目行自身的 block_coordinates / text_bbox 属于【原始作业图】，与重练答卷图
  // 不是同一张图，拿它画框必然错位 —— 这正是过去 paper 模式干脆一律不画框的原因。
  // 因此 paper 模式只认 retryAlign 里的坐标；取不到就优雅降级（不画），绝不乱画。
  // [2026-09-13 多页] 对位记录带 pageNumber（逐页 OCR）；旧记录无该字段视为第 1 页。
  const parsePageAlignRecords = (page) => {
    if (!page?.result) return []
    let obj = page.result
    if (typeof obj === 'string') {
      try { obj = JSON.parse(obj) } catch { return [] }
    }
    const arr = obj?.retryAlign
    return Array.isArray(arr) ? arr : []
  }

  const currentRetryAlignBoxes = computed(() => {
    if (source.value !== 'paper') return {}
    const pages = currentPaperPages.value
    if (pages.length === 0) return {}
    const page = pages[Math.min(currentPageIndex.value, pages.length - 1)]
    const records = parsePageAlignRecords(page)
    const pageNum = page?.page_number || 1
    const map = {}
    for (const r of records) {
      if (!r || !r.questionId) continue
      if (Number(r.pageNumber || 1) !== Number(pageNum || 1)) continue
      map[r.questionId] = {
        text_bbox: r.text_bbox || null,
        image_bbox: r.image_bbox || null,
        block_coordinates: r.block_coordinates || null,
      }
    }
    return map
  })

  // [2026-10-15] 当前题「定位框落在哪一页」诊断 —— 只陈述事实，不替老师改判定。
  //
  // 背景：syncPageForCurrentQuestion 的「同 origQ 借用」**只借页码、不借框**
  //   （借框 = 把 A 题的框画到 B 题头上，违反「绝不乱画」红线；2026-10-15 实测
  //    321afd64 与 38802d84 是两道内容不同的题，只是题号字段都标成 11(1)，
  //    借框必然画错）。于是老师会遇到「翻到了正确页、但没蓝框」——
  //    过去这是静默的（PaperViewerPanel 取不到框就不画），老师只能对着空白图猜。
  //  这里把「该题的框实际记在哪一页 / 有没有痕迹」算出来交给 UI 说人话。
  //
  // 返回 null = 无需提示（当前页已有框 / 非 paper / 单页）；否则 { kind, pageNumber, pageIndex }：
  //   'otherPage' → 框记在别的页（对位存疑：老师看的页与框记录的页不一致）
  //   'noTrace'   → 有对位记录但无框（学生未作答 / 图上没痕迹）
  //   'noRecord'  → 完全没有对位记录（旧数据 / 未走对位管线）
  const currentQuestionBoxHint = computed(() => {
    if (source.value !== 'paper') return null
    const q = allQuestions.value[currentReviewIndex.value]
    if (!q) return null
    const pages = currentPaperPages.value
    if (pages.length <= 1) return null
    // 当前页已经有框 → 老师看得到，无需提示
    if (currentRetryAlignBoxes.value?.[q.id]) return null
    for (let i = 0; i < pages.length; i++) {
      const hit = parsePageAlignRecords(pages[i]).find(r => r?.questionId === q.id)
      if (!hit) continue
      const hasBox = !!(hit.text_bbox || hit.image_bbox || hit.block_coordinates)
      // pageIndex 不能直接用容器序号 i：单行 task 展开多页时每页都带着同一份
      // retryAlign（...row 展开），第 2 页的记录在第 1 页容器里就先被找到，
      // i=0 会让「跳到第 2 页看框」跳回当前页（2026-12-27 谭Day02实锤）。
      // 容器页码与记录页码不一致时按记录页码找真页；一致时容器即真页
      // （多行 task 各行 page_number 都可能是 1，容器序号才分得清）。
      const hitPageNumber = Number(hit.pageNumber || 1)
      const byPageNumber = pages.findIndex(p => Number(p?.page_number || 1) === hitPageNumber)
      const pageIndex = Number(pages[i]?.page_number || 1) === hitPageNumber
        ? i
        : (byPageNumber >= 0 ? byPageNumber : i)
      return {
        kind: hasBox ? 'otherPage' : 'noTrace',
        pageNumber: hitPageNumber,
        pageIndex,
        matchedBy: hit.matchedBy || null,
      }
    }
    return { kind: 'noRecord' }
  })

  // ── 重练卷「答卷覆盖度」：哪些题在整份答卷图上没有任何作答痕迹 ──
  // [2026-09-15] 缺页黑洞（错题再测-0911 陈昊煜实锤：16 题只识别到 11 题）：
  //   答卷少拍一页时，那几题在图上没有任何痕迹，最终落成「AI 未判定」
  //   （exception，需要老师逐题处理）。老师看到的是 6 道"AI 判定失败"，
  //   而真因（漏拍一页 / 学生该页空着没做）在界面上完全不可见 ——
  //   左栏页标又被 bc94558 关掉了（paper 模式不渲染页标），于是没有任何线索。
  //   这里把对位明细的覆盖情况算出来，交给 UI 给一句人话。
  //
  // 判据：retryAlign 每条对应一道卷面题，matchedBy 由 alignRetryAnswers 产出：
  //   'number' / 'position' → 对上了 OCR 答案；'none' → 卷面有、没对到任何答案。
  //   worker.js 对该值的注释就是「学生未作答，或整页漏识别」—— 正是要提示的两种情况。
  //   注意**不能**用「有没有 retryAlign 记录」当判据：记录是每道卷面题都有的，
  //   unmatched 的那几条同样在数组里（只是 matchedBy='none'、无页码无坐标）。
  //   旧记录若缺该字段，退化为「无页码 + 无定位框 + 无学生答案」三者皆缺。
  //
  // 只提示、绝不作判定：不把缺痕迹的题改判成 blank，判定留给老师。
  const isUnmatchedOnPaper = (r) => {
    if (!r) return false
    if (r.matchedBy) return r.matchedBy === 'none'
    return !r.pageNumber
      && !r.text_bbox && !r.image_bbox && !r.block_coordinates
      && !String(r.studentAnswer || '').trim()
  }

  const retryCoverage = computed(() => {
    if (source.value !== 'paper') return null
    const t = currentTask.value
    const rows = Array.isArray(t?._pageTasks) ? t._pageTasks : []
    if (rows.length === 0) return null
    const total = allQuestions.value.length
    if (total === 0) return null

    // 多页 / 多行 task：任一页上对到了答案就不算缺失
    const matchedIds = new Set()
    let anyAlign = false
    for (const row of rows) {
      for (const r of parsePageAlignRecords(row)) {
        if (!r?.questionId) continue
        anyAlign = true
        if (!isUnmatchedOnPaper(r)) matchedIds.add(r.questionId)
      }
    }
    // 整卷都没有对位明细（旧数据 / 未走对位管线）→ 无从判断，不提示
    if (!anyAlign) return null

    const missingLabels = allQuestions.value
      .map((q, i) => (matchedIds.has(q.id) ? null : (q._paperLabel || String(i + 1))))
      .filter(Boolean)
    if (missingLabels.length === 0) return null
    return {
      total,
      matched: total - missingLabels.length,
      missingCount: missingLabels.length,
      missingLabels,
      pageCount: currentPaperPages.value.length,
    }
  })

  // ── 每题在【答卷图】上的页码（1-based，与中央查看器「第 x / y 页」同一套编号）──
  // 左侧题目列表的「第N页」页标数据源（2026-09-15 P1 恢复页标）。
  //
  // 为什么不能再用 q.page_number：那是【原始作业】的页码，与重练答卷图不是同一套编号，
  // 这正是 bc94558 当年把 paper 模式页标整个关掉的原因之一（标出来会 1→2→1 乱跳）。
  // 唯一可信来源是对位明细 retryAlign[].pageNumber（= 该答案所在的答卷页，
  // 由 worker.js 逐页 OCR 时写死）。
  //
  // 两个必须做的换算 / 过滤：
  //   ① 换算成 currentPaperPages 的**索引**：多行 task 时（学生分两次上传，每行各 1 张图）
  //      两行 images 的 page_number 都是 1，直接拿 pageNumber 当页标会串页；
  //      索引才与中央页指示器一致。
  //   ② 无对位记录（matchedBy='none'，即图上没痕迹）的题**不标** —— 不猜页码。
  // 只在答卷有多页时才返回（单页没有"页"可言）。
  const retryAnswerPageMap = computed(() => {
    if (source.value !== 'paper') return {}
    const pages = currentPaperPages.value
    if (pages.length <= 1) return {}
    const map = {}
    pages.forEach((page, idx) => {
      const pageNum = page?.page_number || 1
      for (const r of parsePageAlignRecords(page)) {
        if (!r?.questionId) continue
        if (isUnmatchedOnPaper(r)) continue
        // 旧记录无 pageNumber → 视为第 1 页（旧管线只 OCR 首页），与定位框同款兼容
        if (Number(r.pageNumber || 1) !== Number(pageNum || 1)) continue
        if (map[r.questionId] == null) map[r.questionId] = idx + 1
      }
    })
    return map
  })
  
  // 所有题目（用于显示完整题号导航 1~N）
  const studentAllQuestions = computed(() => {
    return allQuestions.value
  })

  // 当前审核的题目（优先显示有 review_status 的，即需要人工复核的）
  const currentReviewQuestion = computed(() => {
    if (allQuestions.value.length === 0) return null
    return allQuestions.value[currentReviewIndex.value] || null
  })

  // 题目确认状态：与 6 态判定（getReviewState）同源。
  // [2026-09-13 修复] 旧实现只看 review_status / confidence 阈值，与 6 态口径不一致：
  // AI 错误（is_correct=false，无论置信度）和未作答（blank，终态无需确认）在界面上
  // 是终态（红 X / 未作答标签），进度条却把它们算成「未确认」→ 出现
  // 「还差 N 题但左侧列表找不到哪 N 题」的幽灵差（错题再测-0911 实锤 15/17）。
  // 现在统一：需要老师处理的只有 pending / exception / processing 三态
  //（与 needsAttentionCount 完全同一集合），其余（correct/wrong/blank）都算已确认。
  // 低置信 AI 错误的风险由完成复核时的错题门禁（prepareWrongGate）兜底，不靠进度条。
  //
  // [2026-10-10 补] 判据收敛到 reviewDecision.js#needsHumanAttention（唯一口径）：
  // 除上述三态外，**「AI 已判但参考答案存疑」（ai_answer_risk_reason 非空）也算待处理** ——
  // 这类题是终态（AI 判错红 X），老师会翻页即过，但题面写着「建议核对参考答案」，
  // 必须让老师看见（负责人要求）。needsAttentionCount 走同一函数，两个数永远一致。
  const questionConfirmationMap = computed(() => {
    const map = {}
    for (const q of allQuestions.value) {
      map[q.id] = !needsHumanAttention(q, confidenceThreshold.value)
    }
    return map
  })

  // 复审进度
  const reviewProgress = computed(() => {
    const total = allQuestions.value.length
    const confirmed = Object.values(questionConfirmationMap.value).filter(Boolean).length
    return { total, confirmed, unconfirmed: total - confirmed, percent: total ? Math.round(confirmed / total * 100) : 0 }
  })

  // 当前试卷中「判定为错但未成功入册」的错题列表
  // - 判定为错：人工标 wrong，或 AI 判错且人工未覆盖（review_status 为空且 is_correct===false）
  // - 未入册：wrongQuestions（已按 is_complete=TRUE 过滤）中无对应记录
  // 每条附带：
  //   source: 'manual'（老师已标错，后端 PUT 时已尝试强入，出现在这里只可能是入册失败）
  //           | 'ai'（AI 判错、老师未逐题确认，需要老师决定入不入册）
  //   reason: 'complete'（可以加入错题本）| 'incomplete'（题目元素不完整，需先编辑）
  //
  // 未分层前的原始清单（含系统侧缺项）。仅供 prepareWrongGate 做自动放行，
  // **不要**直接给 UI 消费——UI 一律用 unresolvedWrongQuestions（已滤掉自动放行项）。
  const rawUnresolvedWrongQuestions = computed(() => {
    const inBook = new Set(wrongQuestions.value.map(wq => wq.question_id))
    return allQuestions.value
      .map((q, idx) => ({ question: q, index: idx }))
      .filter(({ question: q }) => {
        return needsWrongBookDecision(q, inBook.has(q.id))
      })
      .map(({ question: q, index }) => {
        const { isComplete, codes: completenessCodes } = checkQuestionCompleteness(q)
        // ⚠️ 喂给分层判据的必须是**机器 code**，不是中文文案（2026-10-10 修复）。
        // 后端 GET /questions/task/:id 已按入册闸同款函数算好 wrong_book_risks
        // （含 low_confidence，且 blank 已排除），优先用它；拿不到时（如重练卷走
        // /questions/batch）退回 checkQuestionCompleteness().codes。
        // 用中文 issues 会让分层结论整体反向：真缺元素被当未知项拦卷、
        // 完整但低置信因 codes=[] 被当"系统性漏入"自动放行（详见 wrongGateTier.js）。
        const codes = Array.isArray(q.wrong_book_risks) ? q.wrong_book_risks : completenessCodes
        return {
          questionId: q.id,
          index,
          source: q.review_status === REVIEW_STATUS.WRONG ? 'manual' : 'ai',
          reason: isComplete ? 'complete' : 'incomplete',
          // 未作答终态（2026-09-23）：批改管线给空题写 confidence=0，
          // 天生命中 low_confidence。分层时需据此把该 code 摘掉——否则整卷被拦，
          // 而老师对空题本就无事可拍板（见 src/domain/wrongGateTier.js）。
          answerSource: q.answer_source || null,
          // codes：分层判据（唯一消费方 splitWrongGateList）
          codes,
          // issues：仅展示用中文标签，与 codes 一一对应（不参与任何判定）
          issues: codes.map(c => WRONG_GATE_CODE_LABELS[c] || c)
        }
      })
  })

  // ⚠️ P2（2026-09-23）后本列表**只含需要人工拍板的题**：
  //   系统侧缺项（缺图/缺选项/题型非法）在 prepareWrongGate 里被自动记 wrong_no_book
  //   并移出本列表，故这里不再出现。分层判据见 src/domain/wrongGateTier.js。
  const unresolvedWrongQuestions = computed(() =>
    rawUnresolvedWrongQuestions.value.filter(item => !classifyWrongGateItem(item).autoResolvable)
  )

  // 加载学生列表
  const loadStudents = async () => {
    try {
      const result = await getStudents(false)
      const list = result.data || result || []
      students.value = Array.isArray(list) ? list : []
    } catch (e) {
      console.error('加载学生列表失败:', e)
      students.value = []
    }
  }

  // 加载试卷的所有题目
  // URL 归一化：去掉查询串、协议与 host，仅保留末段路径（OSS object key/文件名）。
  // 用于把题目 image_url 与 task.images 的 image_url 做鲁棒匹配——
  // 两者可能因 resolveUrl（CDN/签名）导致 host、query 不同，但对象路径稳定。
  const normalizeUrlKey = (u) => {
    if (!u || typeof u !== 'string') return ''
    const noQuery = u.split('?')[0]
    const seg = noQuery.split('/').filter(Boolean)
    return seg.slice(-2).join('/') || noQuery
  }

  // 回填 page_number：部分批改管线（如练习册路径）未给题目写入 page_number，
  // 导致分卷排序 / 卷N标注 / 中央页图同步全部塌缩到"第1页"。
  // 用题目 image_url 匹配 task.images 的上传顺序，为缺失页号的题目补上有效页号。
  const backfillPageNumbers = (list) => {
    if (list.every(q => q.page_number != null)) return
    const imgs = currentTask.value?.images
    if (!Array.isArray(imgs) || imgs.length <= 1) return
    const keyToPage = new Map()
    imgs.forEach((img, i) => {
      const k = normalizeUrlKey(img?.image_url)
      if (k) keyToPage.set(k, img.page_number || i + 1)
    })
    if (keyToPage.size === 0) return
    for (const q of list) {
      if (q.page_number != null) continue
      const k = normalizeUrlKey(q.image_url)
      if (k && keyToPage.has(k)) q.page_number = keyToPage.get(k)
    }
  }

  const loadQuestions = async (taskId) => {
    if (!taskId) return
    currentTaskId.value = taskId
    try {
      const questions = await getQuestionsByTask(taskId, false)
      const list = Array.isArray(questions) ? questions : []
      // 缺失页号时按 image_url 回填，保证多卷任务能正确分卷
      backfillPageNumbers(list)
      // 排序：先按 page_number（图片上传顺序，卷1在卷2前），再按 sort_order/sequence
      // （服务端已按 page_number + 版面 y 坐标返回，此处稳定排序不破坏页内顺序）
      allQuestions.value = list.sort((a, b) => {
        const aPage = a.page_number || 1
        const bPage = b.page_number || 1
        if (aPage !== bPage) return aPage - bPage
        const aOrder = a.sort_order || a.sequence || 0
        const bOrder = b.sort_order || b.sequence || 0
        return aOrder - bOrder
      })
    } catch (e) {
      console.error('加载题目数据失败:', e)
      allQuestions.value = []
    }
  }

  let wrongLoadedForStudentId = null
  // 加载错题数据
  const loadWrongQuestions = async (studentId) => {
    if (!studentId) return
    try {
      const data = await getWrongQuestionsByStudent(studentId, false)
      wrongQuestions.value = (Array.isArray(data) ? data : []).map(wq => ({
        ...wq,
        lifecycle_status: wq.lifecycle_status || LIFECYCLE_STATUS.NEW
      }))
      wrongLoadedForStudentId = studentId
    } catch (e) {
      console.error('加载错题数据失败:', e)
      wrongQuestions.value = []
    }
  }

  // 初始化数据
  const initData = async () => {
    // 加载学生列表
    await loadStudents()

    // 默认选择第一个学生（无论是否有错题）
    const firstStudent = students.value[0]
    if (firstStudent) {
      setCurrentStudent(firstStudent)
      // 并行加载：已完成任务 + 错题数据，减少串行等待
      await Promise.all([
        loadStudentTasks(firstStudent.id),
        loadWrongQuestions(firstStudent.id)
      ])
      // 自动选择第一份待复核试卷；无则展示空状态
      await autoSelectPendingTask()
    }
  }

  // 自动选择第一份「待复核」试卷。
  // 无待复核试卷时，不自动打开已复核试卷，而是清空当前上下文并展示空状态。
  // 已复核试卷仍可通过顶部「选择试卷」下拉手动查看。
  // 注意：paper 模式下「待复核」必须按 _reviewState 判定 —— 未交卷的卷（ISSUED）
  // 不能自动选中，否则又回到「老师进到无图的批改页」的老问题。
  const autoSelectPendingTask = async () => {
    const firstPending = studentTasks.value.find(isPendingReviewTask)
    if (firstPending) {
      await selectTask(firstPending)
      return firstPending
    }
    // 无待复核 → 空状态：清空当前试卷 / 题目，避免残留已复核试卷
    currentTask.value = null
    allQuestions.value = []
    paperLoading.value = false
    currentReviewIndex.value = 0
    questionToTaskMap.value = {}
    reviewAllDone.value = true
    return null
  }

  // 从批改中心点开另一份卷进门时同步清旧卷（2026-12-24 02:00 云浏览器
  // 实测：URL 已是新学生/新卷，页面却整屏显示上一份卷的题目与判定按钮，
  // 加载窗口内误点会对上一名学生误判）。根因是 ReviewWorkspace onMounted
  // 先 await 学生/任务列表、之后 selectTask 才清旧题。进门第一件事先清，
  // 且 paperLoading 立即为真，空态显加载中而不是「请选择学生和试卷」。
  // 目标与当前卷一致（返回同一份）时不清，保留现场。
  const clearStalePaperOnEntry = (requestedStudentId, requestedTaskId) => {
    const studentDiffers = requestedStudentId
      && String(currentStudent.value?.id || '') !== String(requestedStudentId)
    const taskDiffers = requestedTaskId
      && String(currentTask.value?.id || currentTaskId.value || '') !== String(requestedTaskId)
    if (!studentDiffers && !taskDiffers) return false
    selectGeneration += 1
    // 学生也换了时连姓名一起清（复检残留：加载瞬间下拉仍显上一名学生）
    if (studentDiffers) {
      currentStudent.value = null
      studentTasks.value = []
      wrongQuestions.value = []
    }
    currentTask.value = null
    currentTaskId.value = null
    allQuestions.value = []
    questionToTaskMap.value = {}
    currentReviewIndex.value = 0
    reviewAllDone.value = false
    paperLoading.value = true
    return true
  }

  // 设置当前学生
  const setCurrentStudent = (student) => {
    currentStudent.value = student
    // 切学生先清上一份卷的任务/题目/计数，加载中不串旧学生名与旧需处理数
    selectGeneration += 1
    currentTask.value = null
    currentTaskId.value = null
    allQuestions.value = []
    studentTasks.value = []
    paperLoading.value = true
    currentReviewIndex.value = 0
    reviewStatus.value = 'reviewing'
    reviewAllDone.value = false
  }

  // 下一题
  const nextQuestion = () => {
    if (currentReviewIndex.value < allQuestions.value.length - 1) {
      currentReviewIndex.value++
      syncPageForCurrentQuestion()
      ensureRefinedBoxes() // 切题静默刷新定位框，与jumpToQuestion同口径防旧框
      return true
    }
    return false
  }

  // 上一题
  const prevQuestion = () => {
    if (currentReviewIndex.value > 0) {
      currentReviewIndex.value--
      syncPageForCurrentQuestion()
      ensureRefinedBoxes() // 切题静默刷新定位框，与jumpToQuestion同口径防旧框
      return true
    }
    return false
  }

  // [P0-1 判定即过 2026-09-27] 前进到下一个未确认题（纸面题号顺序，环绕一圈）。
  // 与 nextQuestion 的盲进 index+1 不同：回看/改判后判定不会把老师带到已确认的题上。
  // exclude 会把当前题移出列表、currentReviewIndex 已指向补位的下一题 → 从当前索引起找；
  // 其余判定从下一索引起找（刚判过的题此时必为已确认态，即使被环回到也会被跳过）。
  // 全卷已确认 → 停留原地返回 false，由调用方触发完成流程。
  const advanceToNextUnconfirmed = (excludeRemovedCurrent = false) => {
    const len = allQuestions.value.length
    if (len === 0) return false
    const start = excludeRemovedCurrent ? currentReviewIndex.value : currentReviewIndex.value + 1
    for (let step = 0; step < len; step++) {
      const idx = ((start + step) % len + len) % len
      const candidate = allQuestions.value[idx]
      if (!candidate || questionConfirmationMap.value[candidate.id]) continue
      currentReviewIndex.value = idx
      syncPageForCurrentQuestion()
      ensureRefinedBoxes() // 切题静默刷新定位框，与jumpToQuestion同口径防旧框
      return true
    }
    return false
  }

  // 跳转到指定题目
  const jumpToQuestion = (idx) => {
    if (idx >= 0 && idx < allQuestions.value.length) {
      currentReviewIndex.value = idx
      syncPageForCurrentQuestion()
      ensureRefinedBoxes() // 点题时若量框曾失败，重新触发（2026-12-16 框消失）
    }
  }

  // [B1-4] 上下文条「还差 N 题」单一入口：切左栏「待处理」页签（同源口径）+ 跳第一道未确认题。
  // 与 advanceToNextUnconfirmed 的区别：那是判定流的"过"（从当前题往下找），
  // 这是主动导航（永远从卷首找第一道未确认题）。
  const jumpToFirstUnconfirmed = () => {
    navFilter.value = 'todo'
    const idx = allQuestions.value.findIndex(q => !questionConfirmationMap.value[q.id])
    if (idx >= 0) jumpToQuestion(idx)
  }

  // 题目切换时同步页面索引：使 PaperViewerPanel 显示当前题目所在页的图片
  const syncPageForCurrentQuestion = () => {
    const q = allQuestions.value[currentReviewIndex.value]
    if (!q) return
    // paper（重练）模式：q.page_number 是【原始作业】的页码，与重练答卷图的页码
    // 不是同一套编号，拿它翻答卷页会跳错页。
    //
    // 三级定位（信任度从高到低）：
    //   ① 直查：q 自己的「matchedBy='number'」对位记录 → 这是 OCR 读到了题号 + 答案，
    //      唯一能信的「题 ↔ 页」直接信号。
    //   ② 同 origQ 借用：自己没 number 匹配（matchedBy='position' / 'none' / 无记录）时，
    //      找「其它题、同 origQ、number 匹配」的页码借用。现实：同 origQ 的题通常
    //      落在同一页（slim 管线把同题号的题分到不同页 = 至少一边判错），借 number
    //      匹配的页能纠正 position/none 错位（2026-10-15 实测：321afd64 origQ=11(1)
    //      matchedBy=position pgNum=1 → 实际在 p2，相同 origQ 的 38802d84 matchedBy=number
    //      pgNum=2 才是真位置，老师点「19、解答题」应该去 p2 而不是被引到 p1）。
    //   ③ 最近邻兜底：①② 都拿不到时，按卷面顺序找最近的有框题推断页码（仅翻页，
    //      不画框——保持既有「无框不画」降级）。
    if (source.value === 'paper') {
      const pages = currentPaperPages.value
      if (pages.length <= 1) return

      // ① 直查：q 自己的 number 匹配
      const directIdx = pages.findIndex(p => {
        const pageNum = p?.page_number || 1
        return parsePageAlignRecords(p).some(
          r => r?.questionId === q.id
            && r.matchedBy === 'number'
            && Number(r.pageNumber || 1) === Number(pageNum || 1)
        )
      })
      if (directIdx >= 0) {
        if (directIdx !== currentPageIndex.value) setPageIndex(directIdx)
        return
      }

      // ② 同 origQ 借用：找「其它题、同 origQ、number 匹配」的页
      const qOrigQ = String(q.question_number || '')
        + (q.sub_no != null && String(q.sub_no).trim() ? `(${String(q.sub_no).trim()})` : '')
      if (qOrigQ) {
        const sameOrigQPageIdxs = new Set()
        for (const other of allQuestions.value) {
          if (!other || other.id === q.id) continue
          const oOrigQ = String(other.question_number || '')
            + (other.sub_no != null && String(other.sub_no).trim() ? `(${String(other.sub_no).trim()})` : '')
          if (oOrigQ !== qOrigQ) continue
          for (let pi = 0; pi < pages.length; pi++) {
            const pageNum = pages[pi]?.page_number || 1
            const hit = parsePageAlignRecords(pages[pi]).some(
              r => r?.questionId === other.id
                && r.matchedBy === 'number'
                && Number(r.pageNumber || 1) === Number(pageNum || 1)
            )
            if (hit) { sameOrigQPageIdxs.add(pi); break }
          }
        }
        if (sameOrigQPageIdxs.size > 0) {
          // 数据预期：同 origQ 的 number 匹配都落在同一页；若有分歧（数据脏），
          // 取「与当前页最近」的那一张，避免把老师从正确页拖走。
          const cur = currentPageIndex.value
          const picked = [...sameOrigQPageIdxs].sort((a, b) => Math.abs(a - cur) - Math.abs(b - cur))[0]
          if (picked !== currentPageIndex.value) setPageIndex(picked)
          return
        }
      }

      // ③ 最近邻兜底：按卷面顺序找最近的有框题推断页码（仅翻页、不画框）
      const pageMap = retryAnswerPageMap.value // qId → 1-based 答卷页索引（仅含有框题）
      const n = allQuestions.value.length
      const cur = currentReviewIndex.value
      const pageOf = (i) => (i >= 0 && i < n) ? pageMap[allQuestions.value[i].id] : null
      const prevP = pageOf(cur - 1)
      const nextP = pageOf(cur + 1)
      let fallback = null
      // 本题自己在页码表里（position 对位、痕迹页明确）就去本题的页，
      // 别被邻题页码带走（2026-12-27 谭Day02：第7题痕迹在第2页，
      // 兜底只看邻题把老师留在第1页，还弹「框在第2页」横幅）。
      // 同 origQ 借用仍排在前面：那是为纠正 position 误判留的（2026-10-15）。
      const selfP = pageOf(cur)
      if (selfP != null) {
        fallback = selfP
      } else if (prevP != null && nextP != null && prevP === nextP) {
        fallback = prevP
      } else {
        for (let d = 1; d < n && fallback == null; d++) {
          const f = pageOf(cur + d)
          if (f != null) { fallback = f; break }
          const b = pageOf(cur - d)
          if (b != null) { fallback = b; break }
        }
      }
      if (fallback != null) {
        const fIdx = Number(fallback) - 1
        if (fIdx >= 0 && fIdx < pages.length && fIdx !== currentPageIndex.value) {
          setPageIndex(fIdx)
        }
      }
      return
    }
    const pages = currentPaperPages.value
    // 老卷页码缺失（2026-12-26 陈昊煜英语卷：多页图、题目全挂第1页）：
    // page_number 无据，点题自动跳回第1页会把老师从第2页拽走、该页
    // 子集量框的框也看不见。形态坐实时不自动翻页，老师手动翻页看框。
    if (pages.length >= 2 && allQuestions.value.length >= 4
      && allQuestions.value.every(x => Number(x.page_number || 1) <= 1)) {
      // 但后端量框缓存知道本题框在哪一页时（refinedBoxPages），点题就翻过去
      // （2026-12-27 陈昊煜卷：点第2页题留在第1页、手动翻页才出框）。
      // 不知道（该页还没量过）仍不猜、不翻，保原口径不拽走老师。
      const boxPage = refinedBoxPagesTaskId.value === currentTask.value?.id
        ? Number(refinedBoxPages.value[q.id] || 0) : 0
      const boxIdx = boxPage > 0 ? pages.findIndex(p => Number(p.page_number || 1) === boxPage) : -1
      if (boxIdx >= 0 && boxIdx !== currentPageIndex.value) setPageIndex(boxIdx)
      return
    }
    const pageNum = q.page_number || 1
    const idx = pages.findIndex(p => p.page_number === pageNum)
    if (idx >= 0 && idx !== currentPageIndex.value) {
      // [2026-09-20 修复] 此前这里是直接写 currentPageIndex.value，绕过了 setPageIndex 内的
      // ensureRefinedBoxes() → 只有第 1 页取到了后端实测框，切到第 2~4 页仍画旧口径的
      // block_coordinates 占位框（= 「第 1 题的框画到第 2~5 题上」那个现象）。
      // 切页必须走同一个入口，否则「取实测框」这一步会被静默跳过。
      setPageIndex(idx)
    }
  }

  // 审核错题（统一入口，按 taskType 分支业务逻辑）
  const reviewQuestion = (questionId, result, metadata = {}) => {
    const question = allQuestions.value.find(q => q.id === questionId)
    if (!question) return

    // [闸1 欠账即时清零2026-10-10] 判定「前」先把这道题是否欠账捕获下来。
    // 为什么要前置：拍板成功后后端会把 gate_auto_skipped 置false（它已不再是
    // 「自动放行且未入册」），此时再问「这题欠不欠账」永远答 false ⇒ 角标不减、
    // 老师看到「⚠ 待补入 2」点进去却是空的（负责人 11:32 实测）。
    // 唯一口径仍是 gate_auto_skipped（← 后端 isGateAutoSkippedRow），不另立判据。
    const wasGateDebt = question.gate_auto_skipped === true

    // ── 完整逻辑（完整性校验 + 错题本同步） ──
    // 完整性检查 — 标记"错误"时，不完整的题目不进错题本
    if (result === REVIEW_STATUS.WRONG) {
      const { isComplete, issues } = checkQuestionCompleteness(question)
      if (!isComplete) {
        return { blocked: true, issues, questionId }
      }
    }

    // 撤销快照：在变更前记录该题与错题记录的上一状态。
    // 撤销仅回退前端内存状态，不产生反向写库。
    const wq = wrongQuestions.value.find(w => w.question_id === questionId)
    reviewUndoStack.value.push({
      questionId,
      prevStatus: question.review_status || null,
      wqSnapshot: wq ? { ...wq } : null
    })
    // 限制栈深度，避免长时间批改无界增长
    if (reviewUndoStack.value.length > 20) reviewUndoStack.value.shift()

    // Store manual review status on the question
    question.review_status = result

    // 「排除」语义：老师认为这题不该出现在本份试卷里（OCR 错把一行识别成两行、
    // 两道题识别成同一道、识别失败的残段等）。前端从 allQuestions 中立即移除，
    // 后端 getQuestionsByTask 也会过滤掉，下一次进入该任务这题不再出现。
    // review_status 仍写库为 'exclude'，作为软删除标记并让 taskStats 不计入总数。
    if (result === REVIEW_STATUS.EXCLUDE) {
      sessionExcludedCount.value++
      const idx = allQuestions.value.findIndex(q => q.id === questionId)
      if (idx >= 0) {
        allQuestions.value.splice(idx, 1)
        // 删除前面的题 → 索引回退；删除的就是当前题 → 保持不变（nextQuestion 会跳）；
        // 删除后面的题 → 不变
        if (idx < currentReviewIndex.value) currentReviewIndex.value--
        // 数组变空 / currentReviewIndex 越界 → clamp 到合法区间
        if (currentReviewIndex.value >= allQuestions.value.length) {
          currentReviewIndex.value = Math.max(0, allQuestions.value.length - 1)
        }
      }
    }

    // 持久化 review_status 到数据库
    // 错题本同步（correct/exclude/wrong_no_book → 移除；wrong → 强入）在后端
    // PUT /questions/:id 的 hasReviewStatus 分支统一处理，前端不再持有错题本写责任，
    // 避免绕过 new→review_1→mastered 状态机造成"假掌握"。
    //
    // 标「错」落库后必须重拉本地错题本：wrongQuestions 是进入试卷时的旧快照，
    // 不刷新就会出现"库里已入册、门禁还问要不要加入"的假象（点击后又提示已在错题本中）。
    trackReviewWrite(
      updateQuestionReviewStatus(questionId, result, metadata)
        .then(async (data) => {
          // [闸1 欠账即时清零 2026-10-10] 拍板成功 → 这道题不再是「自动放行且未入册」，
          // 顶栏角标必须当场减，不能等下次进页面才收敛（否则「角标还在、点进去空」）。
          // 只动本地展示性缓存，不承担任何写入判据（权威判据在后端 gate-pending 端点）。
          if (wasGateDebt) {
            question.gate_auto_skipped = false
            removeGatePendingItem(questionId)
          }
          if (result === REVIEW_STATUS.WRONG) {
            // 后端回传的强入结果：只在「没入成」时提醒老师，added/already_exists 静默通过
            const sync = data?.question?.wrong_book_sync
            if (sync && (sync.status === 'skipped' || sync.status === 'failed')) {
              const idx = allQuestions.value.findIndex(item => item.id === questionId)
              wrongBookNotices.value.push({
                questionId,
                index: idx,
                status: sync.status,
                reason: sync.reason,
                message: sync.message || '未能加入错题本',
                issues: Array.isArray(sync.issues) ? sync.issues : [],
                at: Date.now()
              })
            }
            // 标「错」落库后必须重拉本地错题本：wrongQuestions 是进入试卷时的旧快照，
            // 不刷新就会出现"库里已入册、门禁还问要不要加入"的假象（点击后又提示已在错题本中）。
            if (currentStudent.value?.id) {
              clearStudentCaches(currentStudent.value.id)
              await loadWrongQuestions(currentStudent.value.id)
            }
          }
        })
        .catch(e => {
          // [2026-10-04 修复] 判定写库失败必须回滚本地状态并提示，杜绝「假成功」：
          // 此前 .catch 只 console.error，老师看到已判定（review_status 已在内存置好）
          // 就继续批改，完成复核后库里该题判定仍是 null、错题强入也没发生
          // —— 与 2026-09-14「假成功」事故同源的逐题层版本。
          // 回滚用 reviewUndoStack 栈顶快照（本判定刚 push 的 prevStatus）。
          console.error(`review_status 持久化失败 q=${questionId.substring(0, 8)}:`, e?.message || e)
          const q = allQuestions.value.find(item => item.id === questionId)
          if (q) {
            const last = reviewUndoStack.value[reviewUndoStack.value.length - 1]
            if (last && last.questionId === questionId) {
              if (last.prevStatus) q.review_status = last.prevStatus
              else delete q.review_status
            }
          }
          saveError.value = {
            message: e?.response?.data?.error || e?.message || '判定保存失败，请重试',
            at: Date.now()
          }
        })
    )

    // [P0-1 判定即过 2026-09-27] 判定落库成功后自动前进到下一个未确认题（环绕一圈）。
    // 开关关闭时退回手动模式：只落库，不跳题、不触发完成流程。
    if (!autoAdvanceEnabled.value) return
    if (!advanceToNextUnconfirmed(result === REVIEW_STATUS.EXCLUDE)) {
      // 全卷已确认 → 自动完成复核 + 进入下一份（内部先走 prepareWrongGate 错题门禁）
      reviewStatus.value = 'completed'
      // 延迟触发自动保存和跳转，让 UI 先更新
      // [2026-10-04 修复] 闭包捕获当时这份卷：300ms 内老师可能已切到下一份 / 手动
      // 点了「下一份」/ 改了下拉。若不校验，定时器会去 persistTaskCompletion 一份
      // 「已经不是当前卷」的新卷（无声完成并跳走），或与手动 completeTaskReview
      // 对同一卷双跑（paper 模式 gradeGeneratedExam 执行两次）。
      const task = currentTask.value
      setTimeout(() => autoCompleteAndAdvance(task), 300)
    }
  }

  // 仅写入 source_type（留给错题重练模式标记复核来源）
  // 自动完成复核并跳转到下一份试卷
  const autoCompleteAndAdvance = async (capturedTask) => {
    // [2026-10-04 守卫] 触发时校验「仍是判定时那份卷、且尚未完成复核」：
    // 300ms 内切卷（currentTask 已换）或该卷已被手动完成（status==='reviewed'）
    // 都必须早退，否则会误完成新卷 / 双跑 gradeGeneratedExam。
    if (!currentTask.value) return
    if (capturedTask && currentTask.value.id !== capturedTask.id) return
    if (capturedTask?.status === 'reviewed') return
    // 门禁：存在未入册错题则拦截，弹清单等用户处理（不标记复核、不跳转）
    // 先等在途复核写入落库 + 以库中错题本为准重拉，避免用旧快照误报
    const list = await prepareWrongGate()
    // prepareWrongGate 要等在途写入+重拉错题本（网络耗时），期间老师可能已切卷：
    // 复检卷身份，变了就放弃本次自动完成（回原卷时 selectTask 会重新触发），
    // 否则会拿新卷/新学生去结算旧卷，闪现「保存失败：studentId 与试卷归属不一致」。
    if (capturedTask && currentTask.value?.id !== capturedTask.id) return
    if (list.length > 0) {
      openWrongGate(list)
      return
    }
    // 落库失败必须中断：不标记本地已复核、不跳下一份，并把错误交给 UI 提示。
    // 否则老师看到的「已复核」只是内存状态，库里仍是待复核（假成功）。
    const persistAll = async (tasks) => {
      for (const task of tasks) {
        await persistTaskCompletion(task)
      }
    }
    // 聚合模式：一次性完成所有待复核任务
    const isAggregated = source.value === 'image' && Object.keys(questionToTaskMap.value).length > 0
    if (isAggregated) {
      const pending = studentTasks.value.filter(isPendingReviewTask)
      try {
        await persistAll(pending)
      } catch (e) {
        console.error('自动完成复核保存失败:', e)
        saveError.value = { message: e?.response?.data?.error || e?.message || '保存失败，请重试', at: Date.now() }
        return
      }
      if (currentStudent.value?.id) {
        clearStudentCaches(currentStudent.value.id)
      }
      await loadStudentTasks(currentStudent.value.id)
      allQuestions.value = []
      questionToTaskMap.value = {}
      currentTask.value = null
      currentReviewIndex.value = 0
      reviewAllDone.value = true
      return
    }
    // 原有单试卷流程（结算捕获的那份卷，不用可能已切换的 currentTask）
    const taskToPersist = capturedTask || currentTask.value
    try {
      await persistTaskCompletion(taskToPersist)
    } catch (e) {
      console.error('自动完成复核保存失败:', e)
      saveError.value = { message: e?.response?.data?.error || e?.message || '保存失败，请重试', at: Date.now() }
      return
    }
    // 结算期间切了卷：落库已完成，但不要再动本地列表/自动跳下一份把老师拽走
    if (currentTask.value?.id !== taskToPersist.id) return
    markTaskReviewedLocally(taskToPersist)
    if (currentStudent.value?.id) {
      clearStudentCaches(currentStudent.value.id)
    }
    // 刷新任务列表
    await loadStudentTasks(currentStudent.value.id)
    // 确保刚复核的试卷始终在 studentTasks 中
    if (currentTask.value && !studentTasks.value.some(t => t.id === currentTask.value.id)) {
      studentTasks.value.push({ ...currentTask.value })
      const sorter = { done: 0, reviewed: 1 }
      studentTasks.value.sort((a, b) => (sorter[a.status] ?? 99) - (sorter[b.status] ?? 99))
    }
    // 自动进入下一份试卷（跨学生全局队列，不再限于当前学生）；全球都没有 → 空状态
    const result = await goNextTaskGlobal()
    if (!result.ok) {
      reviewAllDone.value = true
    }
  }

  // 加载当前学生的已完成任务列表（含 done 和 reviewed）
  const loadStudentTasks = async (studentId) => {
    // paper 模式：练习卷列表映射为统一的 studentTasks 语义
    if (source.value === 'paper') {
      return loadStudentPapers(studentId)
    }
    try {
      const tasks = await getTasksByStudent(studentId, false)
      // 纳入 done 和 reviewed，按 status 排序：done 优先
      const sorter = { done: 0, reviewed: 1 }
      // 就地打「自动复核」派生标记，保持对象引用不变（别处仍在 mutate 这些 task）
      const list = (tasks || [])
        .filter(t => t.status === 'done' || t.status === 'reviewed')
        // ⛔ 重练卷答卷不进「作业批改」队列（2026-09-24 修复）。
        //    它属于「错题重练」入口（paper 模式，以 generated_exams 为源、答卷只作附件）；
        //    漏这一步会让该学生的重练卷出现在本页试卷下拉里 —— 选中后按 task_id 拉题目
        //    必然为空（题目挂在原作业 task 上），左栏空白、右栏无内容，只剩中间一张卷面图。
        //    全库曾污染 17 条 / 8 名学生，其中 3 名学生还会被 autoSelectPendingTask 自动打开。
        //    判据统一走 isRetryPaperTask，与批改中心同源。
        .filter(t => !isRetryPaperTask(t))
      for (const t of list) t._autoReviewed = readAutoReviewed(t)
      studentTasks.value = list.sort((a, b) => (sorter[a.status] ?? 99) - (sorter[b.status] ?? 99))
    } catch (e) {
      console.error('加载学生任务失败:', e)
      studentTasks.value = []
    }
  }

  // 按 taskId 直接定位：先 fetch task 详情反查 student_id，再切换学生并选中 task。
  // 用于 Dashboard / 其他入口只传 taskId 不传 studentId 的场景：
  // 老逻辑默认选第一个学生并从其 studentTasks 里 find(taskId)，task 在其他学生下时找不到，
  // 会落到 autoSelectPendingTask 选错学生的任务——这就是 Dashboard 圈出的 BUG 根因。
  const loadTaskById = async (taskId) => {
    try {
      const task = await getTaskById(taskId)
      if (!task) { paperLoading.value = false; return false }

      if (students.value.length === 0) {
        await loadStudents()
      }

      const targetStudentId = task.student_id || task.studentId
      const student = students.value.find(s => String(s.id) === String(targetStudentId))

      if (student && (!currentStudent.value || String(currentStudent.value.id) !== String(student.id))) {
        setCurrentStudent(student)
        await Promise.all([
          loadStudentTasks(student.id),
          loadWrongQuestions(student.id)
        ])
      }

      await selectTask(task)
      return true
    } catch (e) {
      console.error('[reviewStore] loadTaskById 失败:', e)
      paperLoading.value = false
      return false
    }
  }

  // 按 generated_exam_id 归拢答题卡页图（每张上传照片一行 task），按交卷时间升序。
  // 这是判断「学生有没有交卷」的唯一依据 —— 不看 exam.status。
  // loadStudentPapers 与跨学生待复核队列共用，避免两处各归拢一套。
  const collectPagesByExam = (tasks) => {
    const pagesByExam = {}
    for (const t of (tasks || [])) {
      const gid = t.generated_exam_id
      if (!gid) continue
      ;(pagesByExam[gid] = pagesByExam[gid] || []).push(t)
    }
    for (const gid of Object.keys(pagesByExam)) {
      pagesByExam[gid].sort((a, b) => new Date(a.created_at) - new Date(b.created_at))
    }
    return pagesByExam
  }

  // generated_exam + 答卷 task 行 → 统一 studentTask 语义（纯函数）。
  // loadStudentPapers 与跨学生待复核队列共用同一映射：paper 模式的队列归属
  // （_reviewState）与可批改性判据只此一份，另写一套必然漂移。
  const mapExamToStudentTask = (exam, pages) => {
    const reviewState = resolveRetryPaperState(exam, pages)
    return {
      // 统一 task 语义（复用 topbar/缩略图/完成逻辑）
      id: exam.id,
      original_name: exam.name || '未命名练习卷',
      status: RETRY_STATE_TO_TASK_STATUS[reviewState],
      // 权威字段：paper 模式一律以 _reviewState 判定队列归属与可批改性，
      // status 只是给下游排序/镜像用的派生值。
      _reviewState: reviewState,
      // 本卷还有几道 AI 给不出结论的题（口径：server/utils/questionResultCaliber.js
      // 的 unjudged，与移动端分数同源）。老师拍板后据此区分「已确认 / 待确认」。
      _unjudgedCount: Number(exam.not_answered_count || 0),
      image_url: pages[0]?.image_url || '',
      // paper 专属：题目 ID 列表 + 多页图任务
      _questionIds: exam.question_ids || [],
      // 卷主人随卷走：结算 gradeGeneratedExam 必须用卷主 id，不能拿
      // currentStudent 凑——切卷竞态下当前学生已换人，服务端守卫会报
      // 「studentId 与试卷归属不一致」闪现保存失败（2026-12-21 实测）。
      student_id: exam.student_id || pages[0]?.student_id || null,
      _pageTasks: pages,
      _isPaper: true,
      // 「自动复核」派生标记：paper 模式标记落在其中一张答卷任务上
      _autoReviewed: pages.some(readAutoReviewed),
    }
  }

  // paper 模式：加载练习卷（generated_exams），映射为统一 task 结构
  //
  // [2026-09-12 修复] 状态口径统一走 utils/retryPaperState.resolveRetryPaperState()：
  //   以前写死 `status = exam.status === 'graded' ? 'reviewed' : 'done'`，
  //   而 exam.status 全库 24 份都是 'ungraded'（连已批完那份也是），于是**从未有学生答卷**
  //   的卷也被标成 'done'＝待复核，老师点进去中间栏无图、左右栏是原始作业的旧判定。
  //   现在：无答卷 → ISSUED，不进 pendingTasks，卡片照常可见但不给复核入口。
  const loadStudentPapers = async (studentId) => {
    try {
      const [exams, tasks] = await Promise.all([
        getGeneratedExamsByStudent(studentId, false),
        getTasksByStudent(studentId, false)
      ])
      const pagesByExam = collectPagesByExam(tasks)
      // 排序权重：待复核在前，已确认次之，其余沉底
      const sorter = { done: 0, reviewed: 1 }
      studentTasks.value = (Array.isArray(exams) ? exams : [])
        .map(exam => mapExamToStudentTask(exam, pagesByExam[exam.id] || []))
        .sort((a, b) => (sorter[a.status] ?? 99) - (sorter[b.status] ?? 99))
    } catch (e) {
      console.error('加载练习卷失败:', e)
      studentTasks.value = []
    }
  }

  // 待复核试卷（status === 'done'）
  // paper 模式下必须按 _reviewState 判定：只有「学生已交卷且 AI 批完」的卷才算待复核，
  // 未交卷的卷（ISSUED）不能落进来 —— 这是本次修复的核心（李哲瀚 错题再测-0911 就是这种）。
  // 2026-09-17：PENDING_CONFIRM（已出结果、剩几道待老师定）同样进队列 ——
  // 它是老师现在就该动手的（见 utils/retryPaperState.js 的 isPendingReview）。
  const isPendingReviewTask = (t) => {
    if (t._reviewState) return isPendingReviewState(t._reviewState)
    if (t.status !== 'done') return false
    // 普通作业零待确认题不进队列：点进去只会弹「无需人工处理，已自动完成」。
    // 已知为 0 才排除，缺失保守保留；历史下拉仍可查看。
    const known = t.needs_attention_count ?? t.unjudged_count ?? t.result?.pendingCount ?? t.result?.pending_count
    return !(known != null && Number(known) === 0)
  }

  const isReviewedTask = (t) =>
    t._reviewState ? isReviewedState(t._reviewState) : t.status === 'reviewed'

  // ── 「自动复核」标记（2026-09-24）─────────────────────────
  // worker 批改收尾若判定本卷零人工项会直接把 task 推进到 reviewed，并写
  // tasks.result.autoReviewed=true（server/services/autoReviewService.js）。
  // 这里只做「是谁复核的」展示取数，不参与任何队列/权限判定：
  //   · image 模式：task 自身的 result
  //   · paper 模式：列表项是 exam，标记挂在其答卷任务（_pageTasks）上
  const parseResultObject = (raw) => {
    if (!raw) return {}
    if (typeof raw === 'string') {
      try { return JSON.parse(raw) } catch { return {} }
    }
    return raw
  }
  const readAutoReviewed = (t) => parseResultObject(t?.result).autoReviewed === true

  // 本地把卷标为「已复核」。
  // paper 模式的权威字段是 _reviewState，status 只是派生镜像；两处必须一起改，
  // 否则会出现 status='reviewed' 但 _reviewState 仍是 pending_review 的撕裂状态，
  // 下一次 loadStudentPapers 之前「已复核」列表会是空的。
  //
  // [2026-09-17] 老师拍板后若本卷仍有未判定题，状态是「待确认」而不是「已确认」——
  // 与 resolveRetryPaperState 的判定保持一致（exam 已结算 + 答卷 task 已 reviewed
  // 才算终态；真实来源是服务端，这里只是本地镜像，下次加载会重新对齐）。
  const markTaskReviewedLocally = (task) => {
    if (!task) return
    task.status = 'reviewed'
    if (task._reviewState) {
      task._reviewState = Number(task._unjudgedCount || 0) > 0
        ? RETRY_PAPER_STATE.PENDING_CONFIRM
        : RETRY_PAPER_STATE.REVIEWED
    }
  }

  const pendingTasks = computed(() => studentTasks.value.filter(isPendingReviewTask))

  // 已复核试卷（status === 'reviewed'）
  const reviewedTasks = computed(() => studentTasks.value.filter(isReviewedTask))

  // 已出卷但学生还没交卷的重练卷。
  // 这批卷**不进批改队列**，但必须在老师侧可见 —— 否则「待复核 24 → 1」会被误读成
  // 待办丢了。批改中心用它的数量跟老师对齐「数量守恒」。
  const issuedPapers = computed(() =>
    studentTasks.value.filter(t => t._reviewState === RETRY_PAPER_STATE.ISSUED)
  )

  // 当前卷是否允许进入批改视图。
  // paper 模式：学生没交卷（或 AI 还在跑）→ 不允许，UI 必须渲染「不可复核」空态。
  // image 模式 / 非纸卷：不受此限，恒为 true（保持原有作业批改行为不变）。
  const currentPaperReviewable = computed(() => {
    const t = currentTask.value
    if (!t || !t._reviewState) return true
    return canOpenPaperReview(t._reviewState)
  })

  // 当前卷的 paper 状态（image 模式为 null）
  const currentPaperState = computed(() => currentTask.value?._reviewState || null)

  // 其他待复核页（同一份练习卷的其他答题卡页图，不是其他试卷）
  const otherPendingPages = computed(() => {
    const t = currentTask.value
    if (!t || source.value !== 'paper') return []
    const pages = Array.isArray(t._pageTasks) ? t._pageTasks : []
    if (pages.length <= 1) return []
    return pages.filter((_, i) => i !== currentPageIndex.value)
  })

  // 预取下一份待复核卷的题目进缓存，切过去时少等一趟；失败静默不打扰。
  const prefetchNextPendingTask = () => {
    try {
      const list = studentTasks.value.filter(isPendingReviewTask)
      const idx = list.findIndex(t => String(t.id) === String(currentTask.value?.id))
      const next = list[idx + 1] || list[0]
      if (next && String(next.id) !== String(currentTask.value?.id) && !next._isPaper) {
        getQuestionsByTask(next.id, false).catch(() => {})
        // 下一份图延迟预取且走压缩出图：此前进卷即下下一份原图（1.3MB 级），
        // 与当前首图抢带宽（首开 22 秒的共犯）。等当前图先到再预取。
        if (next.image_url) setTimeout(() => { const img = new Image(); img.src = ossPaperUrl(next.image_url) }, 4000)
      }
    } catch { /* 预取失败不影响当前页 */ }
  }

  // 选择试卷 → 加载题目 + 判定数据 + 错题数据
  const selectTask = async (task) => {
    const generation = ++selectGeneration
    paperLoading.value = true
    allQuestions.value = []
    currentTask.value = task
    currentReviewIndex.value = 0
    currentPageIndex.value = 0
    // 二次打开首帧错段（2026-12-27陈卷Q16实锤）：切卷/重开先清旧框，
    // 否则页码重置第1页、旧第2页框还画在第1页图上。框页码表一并清，
    // 本页量框响应会回传新表再自动翻页。
    refinedBoxes.value = {}
    refinedBoxPages.value = {}
    refinedBoxPagesTaskId.value = null
    refinedPageKey.value = null
    refineStatus.value = 'idle'
    refineError.value = null
    refineNextRetryAt.value = null
    reviewStatus.value = 'reviewing'
    reviewAllDone.value = false
    // 手动选卷 = 队列状态未知（老师可能刚刷新过列表）→ 重置「全局已搜尽」，
    // 否则顶栏「下一份」会带着上一轮搜尽的结论一直置灰。
    globalQueueExhausted.value = false
    questionToTaskMap.value = {}
    // [P0-4 撤销诚实化 2026-09-27] 撤销栈只对当前卷的内存状态有意义：换卷即清空，
    // 避免上一卷的判定快照在跨卷后仍可"撤销"——那会回退到错误题甚至错误学生的数据。
    reviewUndoStack.value = []
    undoHint.value = null
    // [B2-7 已删除留痕] 删除计数随换卷清零
    sessionExcludedCount.value = 0
    // [B1-4] 页签状态随换卷回默认「全部」（默认口径不能当遮罩，见 QuestionNavPanel 注释）
    navFilter.value = 'all'

    // paper 模式：学生还没交卷（或 AI 还在跑）→ **不拉题目**。
    // 这批题目的 is_correct / confidence / review_status 全部属于**原始作业**，
    // 拉进来渲染 = 拿过期数据冒充本次重练结果（2026-09-12 事故：老师看到
    // 「AI 错误 12 / 未判定 7」其实是原始作业的状态）。空态由 UI 层渲染卷面预览。
    if (source.value === 'paper' && task?._reviewState && !canOpenPaperReview(task._reviewState)) {
      allQuestions.value = []
      currentTaskId.value = null
      if (currentStudent.value?.id) {
        await loadWrongQuestions(currentStudent.value.id)
      }
      if (generation === selectGeneration) paperLoading.value = false
      return
    }

    // 切页提速（2026-12-23）：题目与错题本并行拉；同一学生错题本已加载不重拉整份
    // （旧逻辑串行 题目→判定→整份错题本，每切一页都等三趟网络）。
    const sid = currentStudent.value?.id
    const wrongPromise = (sid && wrongLoadedForStudentId !== sid)
      ? loadWrongQuestions(sid).then(() => { wrongLoadedForStudentId = sid })
      : Promise.resolve()
    if (source.value === 'paper') {
      await loadPaperQuestions(task)
    } else {
      await loadQuestions(task.id)
    }
    if (sid && allQuestions.value.length > 0) {
      await mergeJudgements(sid, allQuestions.value)
    }
    syncPageForCurrentQuestion()
    ensureRefinedBoxes()
    await wrongPromise
    prefetchNextPendingTask()

    // [2026-09-20 方案A] 零人工项自动完成复核：
    // 试卷加载完（题目 + 错题本就绪）后，若整卷无需老师处理（无待判/未判定/处理中、
    // 无未入册错题门禁、paper 已可复核），延迟自动完成——等价于老师点「完成复核」。
    if (generation !== selectGeneration) return
    paperLoading.value = false
    maybeAutoCompleteReview()
  }

  // paper 模式：按练习卷 question_ids 拉取题目，保持 question_ids 顺序
  const loadPaperQuestions = async (task) => {
    const ids = task?._questionIds || []
    currentTaskId.value = task?.id || null
    if (ids.length === 0) {
      allQuestions.value = []
      return
    }
    try {
      const fetched = await getQuestionsByIds(ids, currentStudent.value?.id)
      const list = Array.isArray(fetched) ? fetched : []
      // 第 1 步：还原分块前的相对顺序（= question_ids 顺序）
      const base = list.slice().sort((a, b) => {
        const ai = ids.indexOf(a.id)
        const bi = ids.indexOf(b.id)
        return (ai < 0 ? 9999 : ai) - (bi < 0 ? 9999 : bi)
      })
      // 第 2 步：按【卷面顺序】重排（选择题 → 填空题 → 解答题，块内保持上面顺序）。
      // 2026-09-13 事故：此前直接按 question_ids 顺序展示，而打印卷是分块排的，
      // 老师批改页的第 1 题并不是学生卷面的第 1 题 →「题号根本对不上」。
      const paperOrder = buildRetryPaperOrder(base)
      for (const item of paperOrder) {
        // 卷面编号（'3' / '4(1)'）挂到题目上，供列表与定位框显示
        item.question._paperLabel = item.label
        item.question._paperIndex = item.paperIndex
      }
      allQuestions.value = paperOrder.map((it) => it.question)
    } catch (e) {
      console.error('加载练习卷题目失败:', e)
      allQuestions.value = []
    }
  }

  // 从 judgements 表合并 confidence 到 questions
  const mergeJudgements = async (studentId, questions) => {
    try {
      const qIds = questions.map(q => q.id).filter(Boolean)
      if (qIds.length === 0) return
      const result = await getLatestJudgements(studentId, qIds)
      const judgements = result.judgements || []
      if (!Array.isArray(judgements) || judgements.length === 0) return

      const judgeMap = {}
      for (const j of judgements) {
        if (j.question_id) judgeMap[j.question_id] = j
      }

      for (const q of questions) {
        const j = judgeMap[q.id]
        // ⚠️ 只在 judgement 真的带置信度时才覆盖（2026-10-09 修复）：
        //    人工类 judgement（manual_review 结算、pc_edit、pc_rejudge、workbook_to_ai_regrade）
        //    根本不下置信度，confidence 恒为 NULL。旧实现无条件 `q.confidence = j.confidence`，
        //    等于用 NULL 把题目自带的 0.95 抹掉 ⇒ getReviewState 的 confirmed 判据
        //    （confidence >= threshold）落空，题目从「AI判对」掉进「待复核」。
        //    用户截图实例：学生 $\frac{5}{2}$ / 参考「2又1/2小时」，库里 is_correct=true、
        //    confidence=0.95，页面却显示待复核（学生答案与参考答案明明等值）。
        //    全库实测 349 条命中「最新 judgement 的 confidence 为 NULL 且 is_correct=true」，
        //    其中 41 条 review_status 为空 ⇒ 这 41 条被凭空判成待复核，老师被迫逐题重点一遍。
        //    不做反向覆盖（null 不许覆盖非 null），因为置信度只可能来自 AI 判定；
        //    人工结论走 is_correct，不表达为置信度。
        if (j && j.confidence != null) {
          q.confidence = j.confidence
        }
        // ⚠️ 不再用 judgement.is_correct 兜底覆盖题目状态：
        //    questions 表才是最终判题权威（Step 7 重判后写回），judgements 是审计流水，
        //    历史上还存在"答案生成前写早了的脏 ai_ocr 记录"。用它兜底会把错题显示成判定正确。
        //    这里只合并 confidence，is_correct 一律以 questions 表为准。
      }
    } catch (e) {
      console.error('合并判定数据失败:', e)
    }
  }

  // ── 批改工作台：场景模式控制 ──

  // 设置当前批改场景（保留接口，当前仅 homework）
  const setTaskType = (type) => {
    taskType.value = type || TASK_TYPE.HOMEWORK
  }

  // 退出批改时重置为默认模式
  const resetReviewMode = () => {
    taskType.value = TASK_TYPE.HOMEWORK
    currentPageIndex.value = 0
    // 退出批改只重置页码不清框，二次打开首帧旧第2页框画在第1页图上
    // （21:25点验陈卷落地Q16错段，selectTask清框够不着此路径）。
    refinedBoxes.value = {}
    refinedBoxPages.value = {}
    refinedBoxPagesTaskId.value = null
    refinedPageKey.value = null
    refineStatus.value = 'idle'
    refineError.value = null
    refineNextRetryAt.value = null
    // store 是单例：不重置会把「全局队列已搜尽」带进下一次进入，
    // 顶栏「下一份」开局就是灰的（老师没有任何操作却点不了）。
    globalQueueExhausted.value = false
  }

  // ── 「AI 重解析」在途任务表（2026-09-25）────────────────────────────
  // 此前 loading / 计时 / 结论横幅都是 QuestionDetailPanel 的组件级 ref，有两个问题：
  //   ① 老师离开批改页再回来，组件重建后 loading 消失（后端其实还在跑并会写库），
  //     表现为「离开页面它就不算了」；
  //   ② 状态不分题：A 题在算，切到 B 题按钮也显示「正在重解析」。
  // 改为 store 级、按题目 ID 建档：跨切题、跨页面导航存续，不同题互不串扰，
  // 且允许多题同时在算。组件卸载后进行中的 Promise 仍会把结果写回这里。
  const recomputeJobs = ref({}) // questionId -> { loading, elapsed, notice: {type, text} | null }
  let recomputeTickTimer = null
  const ensureRecomputeTick = () => {
    if (recomputeTickTimer) return
    // 单一秒表给所有在途题计时，全部结束即停，不留空转 interval
    recomputeTickTimer = setInterval(() => {
      for (const job of Object.values(recomputeJobs.value)) {
        if (job.loading) job.elapsed += 1
      }
    }, 1000)
  }
  const stopRecomputeTickIfIdle = () => {
    if (recomputeTickTimer && !Object.values(recomputeJobs.value).some(job => job.loading)) {
      clearInterval(recomputeTickTimer)
      recomputeTickTimer = null
    }
  }
  const recomputeJobFor = (questionId) => {
    if (questionId == null) return null
    return recomputeJobs.value[questionId] || null
  }

  // ── 「离开页面也不丢」：在途标记落 localStorage + 回来续上（2026-10-10）──────
  // 起因（负责人实测反馈）：「点了重解析，一离开这个页面它就停了。」
  // 实测结论：服务端**不会**因客户端断开而停（Express 处理器照旧跑完并写库），
  // 页面内 SPA 路由切换也不会中断在途 fetch —— 丢的是**整页重载/关标签页/WebView
  // 挂起**之后的结果反馈：store 被清空 ⇒ 按钮退回「AI 重解析」，后端算完写库了也
  // 没人告诉老师，看着就像「停了」。修法见 server/index.js 的 RECOMPUTE_JOBS。
  const RECOMPUTE_INFLIGHT_KEY = 'wb_recompute_inflight_v1'
  const RECOMPUTE_RESUME_POLL_MS = 4000
  const RECOMPUTE_RESUME_MAX_MS = 6 * 60 * 1000
  const readRecomputeInflight = () => {
    try {
      const raw = localStorage.getItem(RECOMPUTE_INFLIGHT_KEY)
      const obj = raw ? JSON.parse(raw) : {}
      return obj && typeof obj === 'object' ? obj : {}
    } catch { return {} }
  }
  const writeRecomputeInflight = (map) => {
    try { localStorage.setItem(RECOMPUTE_INFLIGHT_KEY, JSON.stringify(map)) } catch { /* 隐私模式等，尽力而为 */ }
  }
  const markRecomputeInflight = (questionId) => {
    const m = readRecomputeInflight()
    m[questionId] = Date.now()
    writeRecomputeInflight(m)
  }
  const clearRecomputeInflight = (questionId) => {
    const m = readRecomputeInflight()
    if (m[questionId]) { delete m[questionId]; writeRecomputeInflight(m) }
  }
  const resumeTimers = new Map() // questionId -> intervalId
  const stopResumeTimer = (questionId) => {
    const t = resumeTimers.get(questionId)
    if (t) { clearInterval(t); resumeTimers.delete(questionId) }
  }

  const beginRecomputeJob = (questionId) => {
    recomputeJobs.value[questionId] = { loading: true, elapsed: 0, notice: null }
    markRecomputeInflight(questionId)
    ensureRecomputeTick()
  }
  /**
   * 收尾一次重解析。
   *
   * ⚠️ `keepInflight` 的存在理由（2026-10-10 实测踩到）：**整页重载时浏览器会中止
   * 在途 fetch**，其 rejection 会在页面拆掉前跑进 catch → 若这里无条件清标记，
   * 标记就在「离开页面」的同一瞬间被清掉，续查功能等于没做（实测：重载后标记变成
   * `{}`，续查直接空转）。
   * ⇒ 只有**真的拿到答案**时才清标记；失败/中止一律留着，交给服务端在途登记表裁决
   *   （resumeRecomputeJobs 查到 running 就继续等、failed 就出结论、null 才清）。
   */
  const finishRecomputeJob = (questionId, notice, { keepInflight = false } = {}) => {
    const job = recomputeJobs.value[questionId]
    if (job) {
      job.loading = false
      if (notice) job.notice = notice
    }
    if (!keepInflight) {
      clearRecomputeInflight(questionId)
      stopResumeTimer(questionId)
    }
    stopRecomputeTickIfIdle()
  }
  // 重解析结果落到「当前题目列表」里的对象：按 ID 现查而不是沿用发起时持有的引用 ——
  // 老师中途切到别的学生/试卷时 allQuestions 已重载，旧引用改了也白改。
  // 列表里找不到（如已切走）就不改本地对象，答案已在库里，回来重新拉题自然能看到。
  const applyRecomputeAnswer = (questionId, resp) => {
    if (!resp?.answer) return
    const q = allQuestions.value.find(item => String(item.id) === String(questionId))
    if (!q) return
    q.answer = resp.answer
    if (resp.analysis) q.analysis = resp.analysis
    if (typeof resp.is_correct !== 'undefined') q.is_correct = resp.is_correct
    // 练习册答案库直查命中时后端写的是 answer_source='worksheet'（响应带 source='worksheet'）。
    // 无条件写 'ai' 会把可信的官方答案标成「AI 解答」—— 2026-11-06 直查提前到
    // 「答案为空也查」之后这条路径更常用，标签不能再错。
    q.answer_source = resp.source === 'worksheet' ? 'worksheet' : 'ai'
  }

  // 「解析补全」成功后的本地同步（2026-11-06 扩展）。
  // ⛔ 旧版只写 analysis：后端 11-04 起已经会把参考答案一并写库并重判，但页面读的是
  //   store 里的这个对象 ⇒ 库里有了、界面还显示空答案 + 旧的「缺配图」警告，
  //   老师以为没生效，又去点一遍「AI 重解析」（用户报障的「不同步」就是这一截）。
  //   凡是后端写库时动过的列，这里必须同步：answer / ai_answer / is_correct /
  //   异常标注 / 风险标注。漏清 answer_exception_reason 会让红条挂在已补好的答案上。
  // 与 applyRecomputeAnswer 同款「按 ID 现查」防切学生误写；列表里找不到就不改
  // 本地对象（弹窗自己的 localAnalysis 兜底展示），结果已在库里，回来重新拉题自然可见。
  // 入参兼容旧的字符串形态（只传解析文本）。
  const applyGeneratedAnalysis = (questionId, result) => {
    const payload = typeof result === 'string' ? { analysis: result } : (result || {})
    // 映射判据走共享实现（src/utils/reviewDecision），禁止在本 store 另写一份：
    // 后端多清一列、这里漏同步一列，就会复辟「库里有答案页面却还是空」。
    const patch = buildAnalysisSyncPatch(payload)
    if (Object.keys(patch).length === 0) return
    const q = allQuestions.value.find(item => String(item.id) === String(questionId))
    if (!q) return
    Object.assign(q, patch)
  }

  /**
   * 「离开页面再回来」时续上在途的重解析（2026-10-10）。
   *
   * 场景：老师点了「AI 重解析」，随后整页重载 / 关掉标签页 / WebView 被挂起。
   * 服务端其实照旧跑完并写库（Express 不受客户端断开影响，已用最小脚本实测），
   * 但前端那次 fetch 的响应没人接了、store 也被清空 ⇒ 按钮退回「AI 重解析」，
   * 老师看着就像「它停了」。这里读 localStorage 的在途标记，逐题问服务端：
   *   running → 恢复「AI 计算中」并按 4s 轮询，直到有结论（最多 6 分钟）
   *   done    → 直接落答案 + 结论横幅（服务端把落库结果一并返回）
   *   failed  → 给出失败结论，不让老师干等
   *   null    → 服务端没在跑（进程重启过 / 从没点过），清掉标记退回普通按钮
   * 幂等：同一题已在轮询就不再起第二个。
   */
  const resumeRecomputeJobs = async () => {
    const markers = readRecomputeInflight()
    for (const questionId of Object.keys(markers)) {
      if (resumeTimers.has(questionId)) continue
      const startedAt = Number(markers[questionId]) || 0
      if (!startedAt || Date.now() - startedAt > RECOMPUTE_RESUME_MAX_MS) {
        clearRecomputeInflight(questionId)
        continue
      }
      const job = recomputeJobs.value[questionId]
      if (!job || !job.loading) {
        recomputeJobs.value[questionId] = {
          loading: true,
          elapsed: Math.round((Date.now() - startedAt) / 1000),
          notice: null
        }
      }
      ensureRecomputeTick()
      let busy = false
      const poll = async () => {
        if (busy) return
        busy = true
        let status = null
        try {
          const resp = await getRecomputeAnswerStatus(questionId)
          status = resp?.job || null
        } catch (e) {
          busy = false
          // 老后端没有这个接口（404）：退回修复前的行为，别让按钮永远转圈。
          // 前后端不同步是常态（后端无热重载），这里必须自己兜住。
          if (e?.status === 404) { finishRecomputeJob(questionId, null); return }
          // 后端暂停（免费额度用完）：别每4秒空转、按钮永远转圈。停轮询明示，
          // 保留在途标记——恢复后刷新页面还能续查结果（6分钟窗口内）。
          if (e?.code === 'BACKEND_SUSPENDED') {
            finishRecomputeJob(questionId, {
              type: 'warning',
              text: '系统后端暂停中，AI 重算暂时查不到结果，数据没有丢。恢复后刷新页面可继续查看，或人工填写答案'
            }, { keepInflight: true })
            stopResumeTimer(questionId)
            return
          }
          return // 网络抖动：下一轮再试，绝不把「查不到」当成「算完了」
        }
        busy = false
        if (!status) { finishRecomputeJob(questionId, null); return }
        if (status.status === 'running') {
          if (Date.now() - startedAt > RECOMPUTE_RESUME_MAX_MS) {
            finishRecomputeJob(questionId, {
              type: 'warning',
              text: 'AI 重算超过 6 分钟仍未返回结论，可能已中断。请刷新页面查看，或人工填写答案'
            })
          }
          return
        }
        if (status.status === 'done') {
          const result = status.result || {}
          const answer = String(result.answer || '').trim()
          if (answer) applyRecomputeAnswer(questionId, { answer, analysis: result.analysis, is_correct: result.is_correct })
          finishRecomputeJob(questionId, {
            type: answer ? 'success' : 'warning',
            text: answer ? `AI 重算完成：${answer.slice(0, 40)}` : 'AI 重算已结束，但没有写入新答案'
          })
          return
        }
        // failed（或 running 超时后兜底到这里）：服务端登记为失败。若老师已经手填了
        // 参考答案，就别再弹「请人工填写」——那是他已经做过的事。
        const failedResult = status.result || {}
        if (String(failedResult.answer || '').trim()) { finishRecomputeJob(questionId, null); return }
        finishRecomputeJob(questionId, {
          type: 'warning',
          text: 'AI 重算没有拿到可信答案（可能图不清晰、条件不足或需人工判读）。这是终态，请人工填写'
        })
      }
      resumeTimers.set(questionId, setInterval(poll, RECOMPUTE_RESUME_POLL_MS))
      poll()
    }
  }

  // 获取人工复核进度
  const getManualReviewProgress = () => {
    const total = allQuestions.value.length
    if (total === 0) return { reviewed: 0, total: 0, percent: 0 }
    const reviewed = allQuestions.value.filter(q => q.review_status).length
    return { reviewed, total, percent: Math.round((reviewed / total) * 100) }
  }

  // 获取题目状态
  const getQuestionReviewStatus = (question) => {
    return question.review_status || null
  }

  // ── 6 态语义判定（用于左侧图标 / 顶部统计）──────────────────────
  // 返回：correct（AI判对）| wrong（AI判错）| pending（待复核）| exception（AI未判定）| blank（未作答）| processing（处理中）
  // 优先用既有人工复核结果，其次 AI 判定字段。
  // 题目的 6 态判定 —— 实现见 src/utils/reviewDecision.js，移动端复核页共用同一函数
  const getAiState = (q) => getReviewState(q, confidenceThreshold.value)

  // 6 态数量汇总（用于顶部统计）
  const aiStateStats = computed(() => {
    const stats = { correct: 0, wrong: 0, pending: 0, exception: 0, blank: 0, processing: 0 }
    for (const q of allQuestions.value) {
      stats[getAiState(q)]++
    }
    return stats
  })

  // 需要老师处理的题数（待复核 + 异常 + 处理中 + 参考答案存疑）。
  // blank（未作答）不算：未作答等同不会已是统计口径，老师无需逐题点击确认（2026-09-13）。
  // [2026-10-10] 判据与左栏「待处理」页签（questionConfirmationMap）共用
  // reviewDecision.js#needsHumanAttention —— 顶部「需处理 N」与页签计数必须同源，
  // 否则又是「两个数字打架」（本仓反复踩过的口径漂移）。
  const needsAttentionCount = computed(() =>
    allQuestions.value.filter((q) => needsHumanAttention(q, confidenceThreshold.value)).length
  )

  // ── 「下一份 / 上一份」跨学生队列（2026-10-14 负责人反馈）──────────────
  // 原实现在当前学生的 pendingTasks 里导航：批改完一张卷再点「下一份」，
  // 永远落在同一个学生的其他卷上 —— 待复核队列被「当前学生」这个隐形筛子
  // 限制住了（负责人原话：「这里应该不限制具体某一个人」）。
  // 现在：同一来源（作业批改走 tasks / 错题重练走 generated_exams）下跨全部
  // 学生取「待复核」卷，顺序与批改中心列表同口径（同状态按上传/交卷时间新的在前）。
  //
  // 数据来源：当前学生直接用已加载的 studentTasks（completeTaskReview 会刷新，
  // 是新鲜快照）；其余学生走 apiService 的 5~10 分钟缓存 —— 单用户系统里
  // 别的学生的任务状态不会因本次复核变化，与批改中心每次进页面全量拉取同口径。
  // ⛔ 判据不另写一套：作业批改复用 isPendingReviewTask + isRetryPaperTask，
  //    重练复用 resolveRetryPaperState + mapExamToStudentTask（与 loadStudentPapers 同一映射）。

  // 全局队列已搜尽（点过一次「下一份」一无所获）→ 顶栏按钮置灰，避免空转点击。
  // 手动选卷（selectTask）会重置：老师可能刚刷新过列表，队列状态未知。
  const globalQueueExhausted = ref(false)

  // 队列内任务的时间权重：作业批改按上传时间，重练按最后一次交卷时间
  // （与批改中心卡片 createdAt 同口径）。
  const taskQueueTime = (t) => {
    if (source.value === 'paper') {
      const pages = Array.isArray(t._pageTasks) ? t._pageTasks : []
      return new Date(pages[pages.length - 1]?.created_at || 0).getTime()
    }
    return new Date(t.created_at || 0).getTime()
  }

  // 跨学生待复核队列：[{ student, task }]，时间新的在前。
  const buildGlobalPendingQueue = async () => {
    if (students.value.length === 0) await loadStudents()
    const queue = []
    const currentStudentId = currentStudent.value?.id
    const collect = (student, tasks) => {
      for (const t of (tasks || [])) {
        if (isPendingReviewTask(t)) queue.push({ student, task: t })
      }
    }
    // 当前学生：studentTasks 已是最新鲜快照
    if (currentStudent.value) collect(currentStudent.value, studentTasks.value)

    const others = students.value.filter(s => String(s.id) !== String(currentStudentId))
    // 并发上限 4：与批改中心同口径（Neon 连接池 max=10，全并行容易自我压垮）
    for (let i = 0; i < others.length; i += 4) {
      const chunk = others.slice(i, i + 4)
      await Promise.all(chunk.map(async (student) => {
        try {
          if (source.value === 'paper') {
            const [exams, tasks] = await Promise.all([
              getGeneratedExamsByStudent(student.id, true),
              getTasksByStudent(student.id, true)
            ])
            const pagesByExam = collectPagesByExam(tasks)
            collect(student, (Array.isArray(exams) ? exams : [])
              .map(exam => mapExamToStudentTask(exam, pagesByExam[exam.id] || [])))
          } else {
            const tasks = await getTasksByStudent(student.id, true)
            // 与 loadStudentTasks 同口径：只取 done、排除重练卷答卷
            collect(student, (tasks || []).filter(t => t.status === 'done' && !isRetryPaperTask(t)))
          }
        } catch (e) {
          // 单个学生拉取失败不拖垮整条队列（该学生的卷这轮翻不到，下次点会重试）
          console.warn('[globalQueue] 拉取学生任务失败:', student.id, e?.message || e)
        }
      }))
    }

    queue.sort((a, b) => taskQueueTime(b.task) - taskQueueTime(a.task))
    return queue
  }

  // 当前卷在全局队列里的位置；不在队列（刚复核完 / 空态）返回 -1
  const currentQueueIndex = (queue) => queue.findIndex(it =>
    it.task.id === currentTask.value?.id &&
    String(it.student.id) === String(currentStudent.value?.id)
  )

  // 把某名学生的某份卷设为当前卷。跨学生时先切换学生上下文（任务列表 + 错题本），
  // 再用该学生新鲜列表里的同 id 任务选中，保证 paper 模式字段（_reviewState 等）齐全。
  const openTaskForStudent = async (student, task) => {
    if (String(student.id) !== String(currentStudent.value?.id)) {
      setCurrentStudent(student)
      await loadStudentTasks(student.id)
      await loadWrongQuestions(student.id)
      const fresh = studentTasks.value.find(t => String(t.id) === String(task.id))
      await selectTask(fresh || task)
    } else {
      await selectTask(task)
    }
  }

  // 「下一份」：全局队列里当前卷的下一份。契约是「给一份还没审的卷」——
  // 只要队列里还有卷就不该回「已经是最后一份」，所以当前卷在队尾时循环回队首
  // （老师从下拉框/深链打开一份较旧的卷时，队首可能有更新的未审卷）。
  // 当前卷不在队列（刚复核完 / 空态）时取队列第一份（与旧实现 nextTask 的
  // idx=-1 → pendingTasks[0] 同口径）。
  // 返回 { ok:true, task, student, switched } 或 { ok:false, reason:'all-done'|'last' }。
  const goNextTaskGlobal = async () => {
    const queue = await buildGlobalPendingQueue()
    const idx = currentQueueIndex(queue)
    let target = idx >= 0 ? queue[idx + 1] : queue[0]
    if (!target && idx === queue.length - 1) target = queue[0] // 队尾 → 循环回队首
    // 队列里仅剩当前这一卷（打开着还没审）→ 没有"下一份"：
    // 不能重载当前卷冒充跳转（界面看着没变化，老师以为按钮失灵）。
    if (target && target.task.id === currentTask.value?.id &&
        String(target.student.id) === String(currentStudent.value?.id)) {
      target = null
    }
    if (!target) {
      globalQueueExhausted.value = true
      return { ok: false, reason: queue.length === 0 ? 'all-done' : 'last' }
    }
    globalQueueExhausted.value = false
    const switched = String(target.student.id) !== String(currentStudent.value?.id)
    await openTaskForStudent(target.student, target.task)
    return { ok: true, task: target.task, student: target.student, switched }
  }

  // [B2-1 快捷键 T/Shift+T] 「上一份」：与 goNextTaskGlobal 完全同口径的反向导航，
  // 回看上一份不必再回到顶栏下拉重选。当前卷不在队列（刚复核完）时无上一份 ——
  // 已复核的卷可从试卷下拉手动回看。
  const goPrevTaskGlobal = async () => {
    const queue = await buildGlobalPendingQueue()
    const idx = currentQueueIndex(queue)
    const target = idx > 0 ? queue[idx - 1] : null
    if (!target) return { ok: false, reason: 'first' }
    globalQueueExhausted.value = false
    const switched = String(target.student.id) !== String(currentStudent.value?.id)
    await openTaskForStudent(target.student, target.task)
    return { ok: true, task: target.task, student: target.student, switched }
  }

  // 持久化「完成复核」：按数据来源分支落库
  // - image：刷新任务统计 + 标记 task=reviewed
  // - paper：按各题正误调用 gradeGeneratedExam（掌握度进阶 + 标记 exam=graded）
  //
  // [2026-09-14 修复] 核心状态写入不再静默失败。
  //   旧实现对 gradeGeneratedExam / updateTaskStatus 一律 `.catch(console.error)`，
  //   于是后端报错时前端照常弹「试卷复核完成，已保存」并把本地 task 乐观标成
  //   reviewed，但库里状态根本没变 → 左侧列表仍是「待复核」、移动端仍是「待完成」；
  //   更糟的是每次重试都会把 wrong_questions 的 lifecycle / practice_count 重复
  //   推进一遍（已经推进过的那部分 SQL 先提交了），制造假掌握。
  //   （2026-09-14 错题再测-0911 事故）
  //   现在：核心写入异常一律向上抛 → completeTaskReview 不标记本地已复核 →
  //   UI 弹「保存失败」，老师能立刻知道并重试，而不是被假成功误导。
  const persistTaskCompletion = async (task) => {
    if (!task) return
    if (source.value === 'paper') {
      const results = allQuestions.value
        .map(q => {
          // [2026-11-04 空题新口径] 学生未作答且老师没碰过 ⇒ notAttempted，
          //   服务端按 skip 结算：不计错误次数、不动掌握档位、留在错题册等下次重印。
          //   老师明确判过的空题（对/错/不入册）不带此标记，按老师的结论结算——
          //   确认「他就是不会」时手动标「错」仍会正常扣分（裁量权保留）。
          const notAttempted = q.answer_source === 'blank' && !q.review_status
          return {
            questionId: q.id,
            // [2026-11-05] 空题的 questions.is_correct 已改为 null（零信号），
            //   但结算仍要按「本次没答对 + notAttempted」送进 finalize 才能留下
            //   wrong_book_action='skip' 审计；这里给的是**结算信号**，不是题目行的
            //   AI 结论（两者语义分离，见 server/utils/retryBlankCaliber.js）。
            //   不这么写，filter 会把空题整个丢掉，结算审计口径就断了。
            isCorrect: notAttempted ? false : effectiveIsCorrect(q),
            skipWrongBook: q.review_status === REVIEW_STATUS.WRONG_NO_BOOK,
            notAttempted
          }
        })
        .filter(r => r.isCorrect != null)
      // 结算学生 = 卷主（task.student_id 随卷走），不是 currentStudent：
      // 切卷竞态下当前学生可能已是别人，拿他结算本卷必被服务端守卫拦下。
      const ownerId = task.student_id || task.studentId || currentStudent.value?.id
      // 结果只取本卷题目：allQuestions 若已被切卷换成另一份卷的题，
      // 混送会被服务端「results 含不在本卷内的题目」拦下；全对不上说明
      // 已切卷，抛错中止（不标记 reviewed），回原卷可重新完成。
      const ownQids = new Set((Array.isArray(task._questionIds) ? task._questionIds : [])
        .map(x => String(typeof x === 'object' && x ? x.id : x)))
      const ownResults = ownQids.size > 0
        ? results.filter(r => ownQids.has(String(r.questionId)))
        : results
      if (ownQids.size > 0 && allQuestions.value.length > 0 && ownResults.length === 0) {
        throw new Error('试卷已切换，本次完成已取消，请回到原卷重新确认')
      }
      if (ownResults.length > 0 && ownerId) {
        await gradeGeneratedExam(task.id, ownerId, ownResults)
      }
      // [2026-09-17] 老师拍板也要落到**答卷 task** 上（普通批改任务就是这么做的：
      // 确认后 task.status → reviewed）。重练卷的状态判定
      // （utils/retryPaperState.js resolveRetryPaperState）用「答卷 task 是否 reviewed」
      // 区分「已确认 / 待确认」—— 不写它，老师点完确认下次加载又回到「待确认」，
      // 卷子永远躺在待办里点不掉。
      // 注意 task.id 是 exam.id（paper 模式的 task 是卷的镜像），答卷 task 在 _pageTasks 里。
      const sheets = Array.isArray(task._pageTasks) ? task._pageTasks : []
      const latestSheet = sheets[sheets.length - 1]
      if (latestSheet?.id) {
        await updateTaskStatus(latestSheet.id, 'reviewed')
      }
      return
    }
    // image 模式：统计是派生数据，刷新失败不阻塞复核结论；
    // 但 task 状态是复核结论本身，必须写成功，失败即抛出。
    await recalculateTaskStats(task.id).catch(e =>
      console.warn('刷新统计数据失败（不影响复核结论）:', e.message)
    )
    await updateTaskStatus(task.id, 'reviewed')
  }

  // 结合人工复核结果得到每题最终正误（供 paper 提交）
  const effectiveIsCorrect = (q) => resolveEffectiveIsCorrect(q)

  // 完成任务复核：将试卷标记为 reviewed，清理缓存
  const completeTaskReview = async () => {
    if (!currentTask.value) return

    // 聚合模式：一次性完成所有待复核任务（所有试卷一起复核完成）
    const isAggregated = Object.keys(questionToTaskMap.value).length > 0
    if (isAggregated) {
      const pending = studentTasks.value.filter(isPendingReviewTask)
      for (const task of pending) {
        await persistTaskCompletion(task)
      }
      if (currentStudent.value?.id) {
        clearStudentCaches(currentStudent.value.id)
        await loadStudentTasks(currentStudent.value.id)
      }
      allQuestions.value = []
      questionToTaskMap.value = {}
      currentTask.value = null
      currentReviewIndex.value = 0
      reviewAllDone.value = true
      return
    }

    // 原有单试卷逻辑（捕获点击时那份卷；结算期间切卷则只落库、不动本地列表）
    const taskToPersist = currentTask.value
    await persistTaskCompletion(taskToPersist)
    if (currentTask.value?.id !== taskToPersist.id) return
    markTaskReviewedLocally(taskToPersist)
    if (currentStudent.value?.id) {
      clearStudentCaches(currentStudent.value.id)
      await loadStudentTasks(currentStudent.value.id)
    }
    // 确保刚复核的试卷始终在 studentTasks 中（即使服务端返回有延迟）
    if (taskToPersist && !studentTasks.value.some(t => t.id === taskToPersist.id)) {
      studentTasks.value.push({ ...taskToPersist })
      const sorter = { done: 0, reviewed: 1 }
      studentTasks.value.sort((a, b) => (sorter[a.status] ?? 99) - (sorter[b.status] ?? 99))
    }
    // 复核完成后停在当前 task（status='reviewed'），由老师自己点「▶ 下一份」
    // 手动跳到下一份待复核试卷（2026-10-18 留底为答案库下线后，这里只剩这一个去处）。
    // 不自动跳转，题目列表保留以便翻看刚复核完的题。
  }

  // ── 闸1（L0 卷级自动完成）判定（2026-09-23 三层分流）────────
  // 唯一口径在 src/domain/paperReviewDecision.js。这里只负责把 store 的
  // 响应式数据喂进去，不在本文件内重写任何判据。
  //
  // 三分层与各自的拦截点（务必分清，不要互相替代）：
  //   L0 已判出（is_correct 非空 / blank / 老师已定）→ 本判据放行 → 自动完成复核
  //   L1 系统侧缺口（缺图/缺选项/缺答案）→ prepareWrongGate 自动记 wrong_no_book
  //      （闸1 入册门禁 via wrongGateTier.js），**不入本判据**
  //   L2 真判不出（AI未判定 / 处理中 / 低置信需人拍板入册）→ 留人工
  const paperAutoComplete = computed(() =>
    resolvePaperAutoComplete(allQuestions.value, unresolvedWrongQuestions.value)
  )

  // ── [2026-09-20 方案A] 零人工项自动完成复核 ──────────────
  //
  // 进入一份试卷后，若整卷不存在任何「需要老师处理」的项，延迟自动调用
  // completeTaskReview() —— 与老师手动点「完成复核」逐字节等价：
  //   persistTaskCompletion（结算早已在批完时完成，此处只写 reviewed）+ 本地镜像。
  //
  // ── 2026-09-23 三层分流（L0/L1/L2）──
  // 判据全部收敛到 src/domain/paperReviewDecision.js（唯一口径，带回归测试）。
  // 老师的目的：「AI 已经判定是正确是错误，那就应该自动复核」。实测近 14 天
  // 43 份停在 done 的卷里，真正需拍板的只有 9 题（5%）——其余 183 题是
  // 未作答 83 / 缺少参考答案 58 / 答案与题不匹配 27 / 无原因 6，
  // 全是终态或系统侧缺口，却把整卷拦下让老师点一次「本次不加入」。
  // 现在：已判出（is_correct 非空，含低置信）+ blank → 不再拦卷。
  //
  // 判定条件（全部满足才自动，任何一条不满足就保持人工）：
  //   1. 非聚合模式（questionToTaskMap 为空）——聚合是老师主动批量处理，不动；
  //   2. currentPaperReviewable（paper 模式学生已交卷且 AI 批完）；
  //   3. needsAttentionCount === 0（待判 / AI未判定 / 处理中 全为 0）——冗余保护，
  //      与条件 4 的 L2 判据同源；
  //   4. paperAutoComplete.canAutoComplete（**L0 判据**：整卷无未判出题 +
  //      无待老师拍板的错题）。⚠️ 系统侧缺项（缺图/缺选项/缺答案）不进这里 ——
  //      它们由 prepareWrongGate 自动记 wrong_no_book 后放行（L1 先补再判）；
  //   5. 无在途人工复核写入（pendingReviewWrites 为空）——老师在逐题点，不动；
  //   6. 当前卷未复核（status !== 'reviewed'）；
  //   7. 题目非空（空卷不自动完成，避免误关）。
  //
  // 失败处理与手动路径一致：completeTaskReview 抛错 → saveError 上抛 UI 弹错，
  // 不标记本地已复核（假成功防护，2026-09-14 事故教训）。
  const maybeAutoCompleteReview = () => {
    const task = currentTask.value
    if (!task || task.status === 'reviewed') return
    if (Object.keys(questionToTaskMap.value).length > 0) return
    if (!currentPaperReviewable.value) return
    if (needsAttentionCount.value > 0) return
    if (!paperAutoComplete.value.canAutoComplete) return
    if (pendingReviewWrites.size > 0) return
    if (allQuestions.value.length === 0) return

    // 延迟触发：让题目列表/统计先渲染一帧，再自动完成（与逐题点完的 300ms 同款节奏）
    setTimeout(() => {
      // 触发前再校验一次（延迟窗口内老师可能已开始操作或已切卷）
      if (currentTask.value !== task) return
      if (task.status === 'reviewed') return
      if (Object.keys(questionToTaskMap.value).length > 0) return
      if (!currentPaperReviewable.value) return
      if (needsAttentionCount.value > 0) return
      if (!paperAutoComplete.value.canAutoComplete) return
      if (pendingReviewWrites.size > 0) return

      completeTaskReview()
        .then(() => {
          autoReviewNotice.value = {
            taskName: task.original_name || task.name || '本卷',
            at: Date.now(),
          }
        })
        .catch((e) => {
          // 与手动路径同一出口：落库失败必须让老师看到，绝不静默（铁律 #11）
          console.error('零人工项自动完成复核失败:', e)
          saveError.value = {
            message: e?.response?.data?.error || e?.message || '保存失败，请重试',
            at: Date.now(),
          }
        })
    }, 300)
  }

  // ── 错题拦截门禁 ──────────────────────────────────────────

  // 返回当前试卷未入册错题清单（供按钮点击 / 自动完成时校验）
  const getUnresolvedWrong = () => unresolvedWrongQuestions.value

  // 弹门禁前的准备动作：等在途的复核写入落库（人工标错的「强入错题本」在后端同链路执行），
  // 再按当前学生重拉一次错题本，最后才计算清单。
  // 不做这一步，门禁会用进入试卷时的旧快照判断，把已经入册的题再问一遍"是否加入"。
  //
  // ── P2 门禁分层（2026-09-23）──────────────────────────────
  // 原来只要清单非空就**整份卷**弹窗。实测 14 天中位每卷只有 1 题需要拍板，
  // 却有 51 份卷要点 —— 成本在「弹窗次数」不在「每题难度」。
  //
  // 现按 src/domain/wrongGateTier.js 分层：
  //   · 系统侧缺项（missing_figure/missing_options/invalid_type）
  //     → 自动记 wrong_no_book（保留"确实判错了"的事实）后**不拦卷**。
  //       理由：补题目元素不归老师做，拦下来老师也只能点"本次不加入"，
  //       等于用一次点击记录一次系统故障。
  //   · low_confidence / 未知 code
  //     → 仍进 blocking（分类逻辑不变：autoResolvable=false 的语义是「不许按
  //       不加入静默放行」）。但 blocking 的处置已变：
  //       [2026-10-30 负责人裁决] 原来弹窗逐题问「加入/本次不加入」，实测老师的
  //       答案恒为「加入」，弹窗退化为纯仪式 ⇒ 改为**默认自动加入错题本**
  //       （复用既有 addQuestionToBook 链路，服务端校验完整性），只有加入失败/
  //       被跳过的题才留在返回值里弹窗处理。加错可逆（错题本可移出、卷内可标对）。
  //
  // 写库失败必须上抛（铁律 #11）：绝不能让"自动放行"变成"静默丢弃"。
  const prepareWrongGate = async () => {
    if (pendingReviewWrites.size > 0) {
      await Promise.allSettled([...pendingReviewWrites])
    }
    const studentId = currentStudent.value?.id
    if (studentId) {
      clearStudentCaches(studentId)
      await loadWrongQuestions(studentId)
    }
    const { blocking, autoResolvable } = splitWrongGateList(rawUnresolvedWrongQuestions.value)

    // 系统侧缺项：自动记为「本次不加入」，留痕但不拦卷
    if (autoResolvable.length > 0) {
      let resolvedCount = 0
      for (const item of autoResolvable) {
        try {
          // gateAuto:true 是「来源=系统自动放行」的显式标记（见 wrongGateTier.js）。
          // 必须带：手动弹窗的「不加入原因」下拉里也有 recognition_error，
          // 不带标记的话后端无法区分「系统放行」与「老师手动否决」，
          // 「补全即补入」就会把老师的明确否决自动拉回（红线）。
          await markWrongNoBook(item.questionId, WRONG_GATE_AUTO_SKIP_REASON, {
            [WRONG_GATE_AUTO_FLAG]: true
          })
          resolvedCount++
        } catch (e) {
          // 单题失败不能吞：把它退回 blocking，让老师看到并处理（fail-closed）
          console.error(`[WrongGate] 自动放行失败，退回人工处理 qid=${item.questionId}:`, e)
          blocking.push({ ...item, gateClass: { ...item.gateClass, why: '自动放行写库失败，需人工处理' } })
        }
      }
      if (resolvedCount > 0) {
        autoGateResolved.value = {
          count: resolvedCount,
          at: Date.now(),
          issues: [...new Set(autoResolvable.flatMap(i => i.gateClass?.autoIssues || []))],
        }
      }
    }

    // ── [2026-10-30 默认全加] blocking 处置：自动加入，失败才弹窗 ──
    // 老师对这类题的决策实测恒为「加入错题本」⇒ 逐题弹窗问已无意义。
    // 复用弹窗按钮同一条入册链路 addQuestionToBook（同一件事只准一个实现），
    // 服务端对不完整题会 skipped，不会把残题塞进错题本。
    if (blocking.length > 0) {
      let autoAddedCount = 0
      for (const item of blocking) {
        try {
          const result = await addQuestionToBook(item.questionId)
          const added = result?.added?.length || 0
          const already = result?.alreadyExists?.length || 0
          if (added > 0 || already > 0) {
            autoAddedCount++
          } else {
            // skipped：题目元素不完整等，服务端拒收 → 留给老师（fail-closed）
            console.warn(`[WrongGate] 自动加入被跳过，退回人工处理 qid=${item.questionId}:`, result)
          }
        } catch (e) {
          // 单题失败不能吞：留在清单里让老师看到并处理（fail-closed）
          console.error(`[WrongGate] 自动加入失败，退回人工处理 qid=${item.questionId}:`, e)
        }
      }
      if (autoAddedCount > 0) {
        autoGateAdded.value = { count: autoAddedCount, at: Date.now() }
      }
      // 以库为准重算：加入成功的题已进 wrongQuestions，会从未决清单自然消失；
      // 剩下的才是真正需要老师处理的异常（缺元素 / 入册失败）。
      return splitWrongGateList(rawUnresolvedWrongQuestions.value).blocking
    }
    return blocking
  }

  // UI 消费完提示后清空队列（避免重复弹、也避免长时间批改无界增长）
  const clearWrongBookNotices = () => {
    wrongBookNotices.value = []
  }

  // 弹出错题拦截清单
  const openWrongGate = (list) => {
    wrongGateList.value = Array.isArray(list) ? list : []
    wrongGateVisible.value = true
  }

  // 弹窗中单题是否已成功入册（用于显示「已加入 ✓」）
  const isQuestionInBook = (questionId) =>
    wrongQuestions.value.some(wq => wq.question_id === questionId)

  // 保留错误事实，但明确记录本次不进入错题本
  // extraMeta：调用方附加的 judgement metadata。自动放行路径必须传
  // { gateAuto: true } —— 这是「补全即补入」区分「系统自动放行」与
  // 「老师手动否决」的唯一依据（手动下拉里也有 recognition_error 这个码）。
  const markWrongNoBook = async (questionId, reason, extraMeta = {}) => {
    const question = allQuestions.value.find(q => q.id === questionId)
    if (!question) return false
    const previousStatus = question.review_status ?? null
    question.review_status = REVIEW_STATUS.WRONG_NO_BOOK
    try {
      await updateQuestionReviewStatus(questionId, REVIEW_STATUS.WRONG_NO_BOOK, {
        wrongBookAction: 'skip',
        skipReason: reason || 'other',
        ...extraMeta
      })
      // 系统自动放行路径（带 gateAuto 标记）：本地同步置位卷内常驻标识，
      // 让「缺元素未入册」徒章当场出现，不用等重进页面拿后端标记。
      // 手动「不加入」写不出 gateAuto，永远不置位（红线，见 wrongGateTier.js）。
      if (extraMeta && extraMeta[WRONG_GATE_AUTO_FLAG] === true) {
        question.gate_auto_skipped = true
      }
      return true
    } catch (error) {
      question.review_status = previousStatus
      throw error
    }
  }

  // 将一道题加入错题本（仅对完整题有效；不完整题服务端会跳过）
  const addQuestionToBook = async (questionId) => {
    const studentId = currentStudent.value?.id
    if (!studentId || !questionId) return null
    const result = await addWrongQuestions(studentId, [questionId])
    if (studentId) {
      clearStudentCaches(studentId)
      await loadWrongQuestions(studentId)
    }
    // 把服务端的 added / skipped / alreadyExists 结果回传给调用方，
    // 让 UI 能区分"已加入 / 题不完整 / 已在错题本"，不再出现点了没反应
    return result
  }

  // ReviewTopBar 触发「去编辑」：跳到该题并通知详情面板打开编辑
  const focusQuestionForEdit = (questionId) => {
    const idx = allQuestions.value.findIndex(q => q.id === questionId)
    if (idx >= 0) {
      jumpToQuestion(idx)
      pendingEditQuestionId.value = questionId
    }
    wrongGateVisible.value = false
  }

  // ── 题目定位框「实测」（2026-09-20） ──────────────────────────────
  // 主 OCR 的 block_coordinates 是模型照抄 schema 示例平铺整页的产物（同一页 8 题
  // y 等差恒 150、height 全同），直接画会把第 1 题的框画到第 2~5 题上。
  // 后端按页做一次轻量「只为量框」的视觉调用并缓存（tasks.result.refinedBoxes），
  // 这里只负责取回来给 PaperViewerPanel 用；取不到就**不画**（不退回占位框 ——
  // 占位框会把邻题的框画到本题上，比不画严重得多，见 PaperViewerPanel.getDisplayBox）。
  const refinedBoxes = ref({})        // { [questionId]: {x,y,width,height} }
  // 子集卷（题目页码全挂第1页）每题框所在页：后端量框响应回传（只认新版
  // 子集缓存），点跨页题据此自动翻页；带 taskId 防切卷串用（2026-12-27）。
  const refinedBoxPages = ref({})     // { [questionId]: pageNumber }
  const refinedBoxPagesTaskId = ref(null)
  const refineStatus = ref('idle')    // idle | loading | done | error
  const refinedPageKey = ref(null)    // `${taskId}|${pageNumber}`，避免重复请求
  // 量框状态可见（2026-12-21）：老师报线框等几分钟没提示。失败原因/已失败次数/
  // 下次自动重试时刻/本次开始时刻都留给卷面显示，不再把 error 文案丢掉。
  const refineError = ref(null)       // 后端失败原因（人话），成功/切页清掉
  const refineFailedCount = ref(0)    // 当前页已连续失败次数
  const refineNextRetryAt = ref(null) // 下次自动重试的 epoch ms；null=不再自动重试
  const refineStartedAt = ref(null)   // 本次量框开始 epoch ms（卷面显示已等秒数）
  let refineRetryTimer = null
  let refineForceNext = false // 手动「重新量框」置位：下一次请求带 force 跳过后端缓存真重测
  let refineRefreshAt = 0 // 同页框静默刷新节流（见 ensureRefinedBoxes 同 key 分支）
  let refineResumeStartedAt = null // inflight轮询续等不重置已等秒数（旧卷后页计时反复归零实锤）
  const prefetchedRefineKeys = new Set() // 已预取过的下一页 key，只预取一页、不重试
  const refineBoxCache = new Map() // 同会话已出框页缓存：二次打开先出框再静默刷新，不闪「生成中」（09:10期中复习7二次非即时）

  /** 组装某一页的量框请求参数；组不出来返回 null（clearBoxes=当前页应清框） */
  const buildRefineRequest = (pageIndex) => {
    if (source.value !== 'image' && source.value !== 'paper') return null
    const pages = currentPaperPages.value
    const page = pages.length ? pages[Math.min(pageIndex, pages.length - 1)] : null
    const pageNumber = Number(page?.page_number || 1)

    // [2026-10-09] paper（错题重练）也走「实测切段」量框。
    //   重练卷的题目记录挂在【原始作业 task】上，题目行自带的坐标属于原作业图，与答卷图
    //   不是同一张图 —— 所以 paper 模式过去只认 retryAlign（判题对位时存下的【答卷 OCR
    //   答案行】坐标）。但那是「学生答案的位置」：答案写在题干括号里的选择题会整体偏移
    //   （实测第 3 题的框压到了下一个栏目「二、填空题」上，老师看到的就是「框不对应这道题」）。
    //   改为在答卷图上按题切段实测（与 image 模式同一套 questionBoxMeasure），框住整道题，
    //   填空/选择都准。题源 = 该页题目 id，按 retryAlign 的卷面顺序取。
    let reqTaskId = currentTask.value?.id
    let paperQuestionIds = null
    let paperQuestionLabels = null
    let anchorYs = null
    let anchorBoxes = null
    if (source.value === 'paper') {
      // 页图任务 id（currentPaperPages 展开行内 images 时 id 会带 `::pN` 后缀）
      reqTaskId = String(page?.id || '').split('::')[0]
      if (!reqTaskId) return { clearBoxes: true }
      const recs = parsePageAlignRecords(page)
      const onPage = recs.filter(r => r && r.questionId && Number(r.pageNumber || 1) === pageNumber)
      paperQuestionIds = onPage.map(r => r.questionId)
      // 卷面编号必须一起传：题目记录带的是【原始作业题号】，与卷面编号不同，
      // 不传会让模型按原题号找行、切段整体错位（见 server/index.js 的注释）。
      paperQuestionLabels = onPage.map(r => (r.label === undefined ? null : r.label))
      // 答案行锚点：retryAlign 对位框的 y（OCR 实测答案位置），后端核段框配对
      anchorYs = {}
      anchorBoxes = {}
      for (const r of onPage) {
        // 锚点解析放宽（2026-12-19晚：严格parseBbox把越界/字段差异的锚点丢光，
        // 后端锚点闸门entries<3形同虚设，映射错乱框直接放行）
        const bb = parseBbox(r.text_bbox, { allowOutOfRange: true }) || parseBbox(r.block_coordinates, { allowOutOfRange: true }) || parseBbox(r.image_bbox, { allowOutOfRange: true })
        if (bb && Number.isFinite(bb.y)) {
          const scale = (v) => (v <= 1.5 && v > 0 ? Math.round(v * 1000) : v)
          anchorYs[r.questionId] = scale(bb.y)
          const left = scale(bb.x ?? 0), right = scale((bb.x ?? 0) + (bb.width ?? 0))
          anchorBoxes[r.questionId] = { y: anchorYs[r.questionId], left, right, center: Math.round((left + right) / 2), height: scale(bb.height ?? 0) || null }
        }
      }
      if (!paperQuestionIds.length) return { clearBoxes: true }
    } else if (source.value === 'image') {
      // image模式此前不传锚点→后端锚点闸门无据不判（映射错乱实锤）。
      // 用本页题目行坐标作锚点；平铺占位锚点后端会识别丢弃，不误杀。
      anchorYs = {}
      anchorBoxes = {}
      for (const q of allQuestions.value || []) {
        if (Number(q.page_number || 1) !== pageNumber) continue
        const bb = parseBbox(q.text_bbox, { allowOutOfRange: true }) || parseBbox(q.block_coordinates, { allowOutOfRange: true }) || parseBbox(q.image_bbox, { allowOutOfRange: true })
        if (bb && Number.isFinite(bb.y)) {
          const scale = (v) => (v <= 1.5 && v > 0 ? Math.round(v * 1000) : v)
          anchorYs[q.id] = scale(bb.y)
          const left = scale(bb.x ?? 0), right = scale((bb.x ?? 0) + (bb.width ?? 0))
          anchorBoxes[q.id] = { y: anchorYs[q.id], left, right, center: Math.round((left + right) / 2), height: scale(bb.height ?? 0) || null }
        }
      }
    }
    if (!reqTaskId) return null
    return {
      key: `${reqTaskId}|${pageNumber}|${source.value}`,
      reqTaskId,
      pageNumber,
      opts: paperQuestionIds ? { questionIds: paperQuestionIds, questionLabels: paperQuestionLabels, anchorYs, anchorBoxes } : { anchorYs, anchorBoxes },
    }
  }

  const clearRefineRetryTimer = () => {
    if (refineRetryTimer) { clearTimeout(refineRetryTimer); refineRetryTimer = null }
  }

  // 当前页量到框后预取下一页（只预取一页、失败不重试）：后端按页缓存，
  // 老师翻到下一页时直接命中缓存秒出框，不再现场等量框。
  const mergeRefinedBoxPages = (taskId, boxPages) => {
    if (!boxPages || typeof boxPages !== 'object' || !Object.keys(boxPages).length) return
    if (refinedBoxPagesTaskId.value !== taskId) {
      refinedBoxPagesTaskId.value = taskId
      refinedBoxPages.value = {}
    }
    refinedBoxPages.value = { ...refinedBoxPages.value, ...boxPages }
  }

  const prefetchNextPageBoxes = () => {
    const pages = currentPaperPages.value
    if (!pages.length || currentPageIndex.value + 1 >= pages.length) return
    const next = buildRefineRequest(currentPageIndex.value + 1)
    if (!next || next.clearBoxes || next.key === refinedPageKey.value) return
    if (prefetchedRefineKeys.has(next.key)) return
    prefetchedRefineKeys.add(next.key)
    refineQuestionBoxes(next.reqTaskId, next.pageNumber, next.opts)
      .then(r => { mergeRefinedBoxPages(next.reqTaskId, r?.boxPages); if (r?.boxes && Object.keys(r.boxes).length) refineBoxCache.set(next.key, r.boxes) }).catch(() => {})
  }

  /** 取当前页的实测定位框；同一页只请求一次，失败按节奏自动重试并显示原因 */
  const ensureRefinedBoxes = async () => {
    const req = buildRefineRequest(currentPageIndex.value)
    if (!req) return
    if (req.clearBoxes) { refinedBoxes.value = {}; return }
    const { key } = req
    if (refinedPageKey.value === key && refineStatus.value === 'done') {
      // 同页已出框也静默刷新（2026-12-27 21:55点验：后端展示框已修对、
      // 画面仍是旧框——同 key 直接返回使开着的页面永远拿不到新框）。
      // 不清框不置loading（无闪烁），3秒节流防切题连点打爆缓存接口；
      // 刷新失败/空框保留旧框，不让老师看无框。
      if (Date.now() - refineRefreshAt < 500) return // 节流太长切题先看到旧框（22:15 Q8后端框已对画面仍旧）
      refineRefreshAt = Date.now()
      refineQuestionBoxes(req.reqTaskId, req.pageNumber, req.opts).then(r => {
        if (refinedPageKey.value !== key) return
        mergeRefinedBoxPages(req.reqTaskId, r?.boxPages)
        if (r?.boxes && Object.keys(r.boxes).length) { refinedBoxes.value = r.boxes; refineBoxCache.set(key, r.boxes) }
      }).catch(() => {})
      return
    }
    if (refineBoxCache.has(key) && !refineForceNext) {
      refinedPageKey.value = key
      refinedBoxes.value = refineBoxCache.get(key)
      refineStatus.value = 'done'
      refineError.value = null
      refineRefreshAt = Date.now()
      refineQuestionBoxes(req.reqTaskId, req.pageNumber, req.opts).then(r => {
        if (refinedPageKey.value !== key) return
        mergeRefinedBoxPages(req.reqTaskId, r?.boxPages)
        if (r?.boxes && Object.keys(r.boxes).length) { refinedBoxes.value = r.boxes; refineBoxCache.set(key, r.boxes) }
      }).catch(() => {})
      return
    }
    if (refinedPageKey.value === key && refineStatus.value !== 'error') return
    // 同页已失败：切题/切页回来不立刻重测，等重试定时器到点（或已到顶只许
    // 手动「重新量框」）；否则每次切题都绕过间隔触发整轮约1分钟量框。
    if (refinedPageKey.value === key && refineShouldWaitForRetry({
      status: refineStatus.value, nextRetryAt: refineNextRetryAt.value,
    })) return
    if (refinedPageKey.value !== key) {
      // 切页/切卷：上一页的失败计数与待重试定时器作废，从零开始
      clearRefineRetryTimer()
      refineFailedCount.value = 0
      refineError.value = null
      refineNextRetryAt.value = null
    }
    refinedPageKey.value = key
    refinedBoxes.value = {}
    refineStatus.value = 'loading'
    refineStartedAt.value = refineResumeStartedAt || Date.now()
    refineResumeStartedAt = null
    // 手动重测才带 force（跳后端缓存）；自动重试/预取不带，不自打通道
    const force = refineForceNext
    refineForceNext = false
    let boxes = {}, error = null, retryAfterMs = null, boxPages = null, inflight = false
    try {
      ;({ boxes, error, retryAfterMs, boxPages, inflight } = await refineQuestionBoxes(req.reqTaskId, req.pageNumber, force ? { ...req.opts, force: true } : req.opts))
    } catch (e) {
      error = e?.message || '定位框生成失败'
    }
    // 期间老师可能已经切页/切卷，结果作废
    if (refinedPageKey.value !== key) return
    mergeRefinedBoxPages(req.reqTaskId, boxPages)
    // 二次打开初始框错位（2026-12-27陈卷实锤）：选中题停留在第2页题、
    // 页码重置第1页，初始框画在第1页卷首。boxPages已知选中题框所在页
    // 且不在当前页时自动翻过去（与点题翻页同口径），不让老师复点恢复。
    {
      const selQ = currentReviewQuestion.value
      const selPage = selQ && refinedBoxPagesTaskId.value === req.reqTaskId
        ? Number(refinedBoxPages.value[selQ.id] || 0) : 0
      const pages = currentPaperPages.value
      const selIdx = selPage > 0 ? pages.findIndex(p => Number(p.page_number || 1) === selPage) : -1
      if (selIdx >= 0 && selIdx !== currentPageIndex.value && !(selQ.id in (boxes || {}))) {
        setPageIndex(selIdx)
        return
      }
    }
    // 后端同页量框进行中（多为预取下一页与点题撞车，2026-12-27陈昊煜卷
    // 第2页实锤）：不是失败，不涨失败计数、不弹「生成失败」，保持生成中
    // 状态等它量完再取缓存。旧口径把撞车算失败重试，老师等数分钟看假失败。
    if (inflight) {
      refineStatus.value = 'loading'
      refineError.value = null
      const delay = Math.min(Math.max(retryAfterMs || 3000, 2000), 5000) // 撞车轮询3秒取缓存，旧30秒干等是首开70-95秒共犯
      refineNextRetryAt.value = Date.now() + delay
      clearRefineRetryTimer()
      refineRetryTimer = setTimeout(() => {
        refineRetryTimer = null
        if (refinedPageKey.value === key) { refineResumeStartedAt = refineStartedAt.value; refinedPageKey.value = null; ensureRefinedBoxes() }
      }, delay)
      return
    }
    refinedBoxes.value = boxes || {}
    if (boxes && Object.keys(boxes).length) refineBoxCache.set(key, boxes)
    if (!error) {
      refineStatus.value = 'done'
      refineError.value = null
      refineFailedCount.value = 0
      refineNextRetryAt.value = null
      prefetchNextPageBoxes()
      return
    }
    // 失败：原因留给卷面显示；前3次照常重试、之后拉长间隔（见 utils/refineRetry），
    // 到顶停自动重试，老师可点「重新量框」手动再来，不再无提示连环等十几分钟。
    refineStatus.value = 'error'
    refineError.value = error
    refineFailedCount.value += 1
    if (refineCanAutoRetry(refineFailedCount.value)) {
      const delay = refineRetryDelayMs(refineFailedCount.value, retryAfterMs)
      refineNextRetryAt.value = Date.now() + delay
      clearRefineRetryTimer()
      refineRetryTimer = setTimeout(() => {
        refineRetryTimer = null
        if (refinedPageKey.value === key) ensureRefinedBoxes()
      }, delay)
    } else {
      refineNextRetryAt.value = null
    }
  }

  /**
   * 手动「重新量框」：清待重试定时器与失败计数，立刻重测当前页。
   * 框已生成但老师看不对时也可用（2026-12-21）：带 force 跳过后端缓存真重测，
   * 否则只会把同一套缓存错框原样拿回来。量框中不重复触发。
   */
  const retryRefinedBoxes = () => {
    if (refineStatus.value === 'loading') return
    clearRefineRetryTimer()
    refineFailedCount.value = 0
    refineNextRetryAt.value = null
    refineError.value = null
    refineForceNext = true
    if (refineStatus.value === 'error') refineStatus.value = 'idle'
    refinedPageKey.value = null
    ensureRefinedBoxes()
  }

  return {
    students,
    currentStudent,
    wrongQuestions,
    allQuestions,
    currentReviewIndex,
    currentTaskId,
    reviewStatus,
    studentAllQuestions,
    currentReviewQuestion,
    loadStudents,
    loadWrongQuestions,
    loadQuestions,
    initData,
    clearStalePaperOnEntry,
    setCurrentStudent,
    nextQuestion,
    prevQuestion,
    advanceToNextUnconfirmed,
    autoAdvanceEnabled,
    setAutoAdvance,
    // [2026-11-26] 完成复核后自动接下一份（默认开，落 localStorage）
    autoNextPaperEnabled,
    setAutoNextPaper,
    jumpToQuestion,
    jumpToFirstUnconfirmed,
    navFilter,
    reviewQuestion,
    getManualReviewProgress,
    getQuestionReviewStatus,
    // 5 态语义判定
    getAiState,
    aiStateStats,
    needsAttentionCount,
    paperAutoComplete,
    // 新增
    currentTask,
    paperLoading,
    confidenceThreshold,
    studentTasks,
    questionConfirmationMap,
    reviewProgress,
    loadStudentTasks,
    selectTask,
    loadTaskById,
    autoSelectPendingTask,
    // 「下一份 / 上一份」跨学生全局队列（2026-10-14，不再限于当前学生）
    goNextTaskGlobal,
    goPrevTaskGlobal,
    globalQueueExhausted,
    completeTaskReview,
    autoCompleteAndAdvance,
    otherPendingPages,
    pendingTasks,
    reviewedTasks,
    // 重练卷状态口径（paper 模式）
    issuedPapers,
    currentPaperState,
    currentPaperReviewable,
    // 复核完成门禁 / 空状态
    reviewAllDone,
    wrongGateVisible,
    wrongGateList,
    wrongBookNotices,
    clearWrongBookNotices,
    saveError,
    // [2026-09-20 方案A] 零人工项自动完成复核的通知（UI 层消费后弹轻提示）
    autoReviewNotice,
    // [2026-09-23 P2] 门禁分层：系统侧缺项被自动记 wrong_no_book 的汇总（UI 层消费后弹轻提示）
    autoGateResolved,
    clearAutoGateResolved,
    autoGateAdded,
    clearAutoGateAdded,
    pendingEditQuestionId,
    // 闸1 欠账显性化（2026-09-27）：卷内常驻标识 + 全局待补清单 + 补入成功通知
    gateSkippedQuestions,
    COMPLETENESS_CODES,
    pendingGateGroups,
    pendingGateTotal,
    pendingGateLoaded,
    loadGatePending,
    removeGatePendingItem,
    runGateSweep,
    runFigureRecrop,
    gateRequeueNotice,
    clearGateRequeueNotice,
    unresolvedWrongQuestions,
    getUnresolvedWrong,
    prepareWrongGate,
    openWrongGate,
    addQuestionToBook,
    markWrongNoBook,
    focusQuestionForEdit,
    isQuestionInBook,
    // 批改工作台：场景模式
    taskType,
    reviewConfig,
    source,
    setTaskType,
    resetReviewMode,
    // 「AI 重解析」在途任务（按题目 ID 建档，跨切题/跨页面存续）
    recomputeJobFor,
    beginRecomputeJob,
    finishRecomputeJob,
    resumeRecomputeJobs,
    applyRecomputeAnswer,
    applyGeneratedAnalysis,
    // 多页试卷查看
    currentPageIndex,
    currentPaperPages,
    currentPageImage,
    setPageIndex,
    // 重练答卷定位框（paper 模式，来自 task.result.retryAlign）
    currentRetryAlignBoxes,
    // 当前题「定位框落在哪一页」诊断（同 origQ 借用只翻页不借框 → 会出现翻对页但没框）
    currentQuestionBoxHint,
    // 题目定位框「实测」（image 模式，来自 POST /questions/task/:id/refine-boxes）
    refinedBoxes,
    refineStatus,
    refineError,
    refineFailedCount,
    refineNextRetryAt,
    refineStartedAt,
    ensureRefinedBoxes,
    retryRefinedBoxes,
    // 重练答卷覆盖度（卷面题数 vs 答卷图上有记录的题数），供缺页/缺题提示使用
    retryCoverage,
    // 每题在答卷图上的页码（1-based 索引），供左侧列表「第N页」页标使用
    retryAnswerPageMap,
    // 撤销上一笔（仅回退前端内存状态，不反向写库）
    canUndo,
    undoLastReview,
    // [B2] 已删除留痕 / 快捷键速查浮层
    // （autoAdvanceEnabled 已在本返回对象上方导出过，此处的重复键于 2026-09-30 移除）
    sessionExcludedCount,
    shortcutsVisible,
    undoHint,
    commandPaletteVisible,
    // 多试卷聚合映射（左栏卷标签使用；当前由 selectTask 清空置空）
    questionToTaskMap
  }
})
