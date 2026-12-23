<template>
  <div class="nav-panel">
    <div class="nav-header">
      <span class="nav-title">题目列表</span>
      <span class="nav-stats">
        <span class="stat-attention">需处理 {{ store.paperLoading ? '加载中…' : store.needsAttentionCount }}</span>
        <!-- [B2-7 已删除留痕] 只读标注：本次会话在本卷删过几题，复盘时不再信息黑洞 -->
        <span
          v-if="store.sessionExcludedCount > 0"
          class="stat-excluded"
          title="本次会话在本卷「删除本题」的数量（换卷清零，历史会话的删除不计入）"
        >已删除 {{ store.sessionExcludedCount }}</span>
      </span>
    </div>

    <!-- 状态优先导航（2026-09-27 交互重构）：连续批改的主线是"从待处理清到零"，
         所以列表第一屏默认只给待处理的题；已确认的收进「已确认」页，不打断主线。
         过滤只改显示，不重排 store.allQuestions —— 题目序号、卷标/页标、跳转索引
         全部保持原卷顺序，业务逻辑零改动。 -->
    <div class="nav-filter" role="tablist">
      <button type="button" role="tab" class="nav-filter-tab"
        :class="{ active: store.navFilter === 'todo', danger: todoCount > 0 }"
        :aria-selected="store.navFilter === 'todo'"
        @click="store.navFilter = 'todo'">
        待处理 <span class="nav-filter-count">{{ store.paperLoading ? '—' : todoCount }}</span>
      </button>
      <button type="button" role="tab" class="nav-filter-tab"
        :class="{ active: store.navFilter === 'done' }"
        :aria-selected="store.navFilter === 'done'"
        @click="store.navFilter = 'done'">
        已确认 <span class="nav-filter-count">{{ store.paperLoading ? '—' : doneCount }}</span>
      </button>
      <button type="button" role="tab" class="nav-filter-tab"
        :class="{ active: store.navFilter === 'all' }"
        :aria-selected="store.navFilter === 'all'"
        @click="store.navFilter = 'all'">
        全部 <span class="nav-filter-count">{{ store.paperLoading ? '—' : store.allQuestions.length }}</span>
      </button>
      <!-- [B2-6 置信阈值收纳] 低频高级参数从常驻 footer 收进「筛选」popover，
           左栏底部空间还给题队列 -->
      <el-popover placement="bottom-end" :width="230" trigger="click">
        <template #reference>
          <button type="button" class="nav-filter-gear" title="筛选与置信阈值">⚙</button>
        </template>
        <div class="nav-filter-pop">
          <div class="nav-filter-row">
            <span class="threshold-label">置信阈值</span>
            <span class="threshold-value">{{ threshold.toFixed(2) }}</span>
          </div>
          <el-slider
            v-model="threshold"
            :min="0.5"
            :max="1.0"
            :step="0.05"
            size="small"
            @input="onThresholdChange"
          />
          <div class="nav-filter-hint">低于阈值的 AI 判定按「待处理」口径，需人工确认。</div>
        </div>
      </el-popover>
    </div>

    <div class="nav-list" ref="listEl" v-if="store.allQuestions.length > 0">
      <template v-if="visibleItems.length > 0">
      <div
        v-for="{ q, idx } in visibleItems"
        :key="q.id"
        class="nav-item"
        :class="{
          active: idx === store.currentReviewIndex,
          'paper-start': paperLabels[idx] && idx > 0
        }"
        @click="onSelect(idx)"
      >
        <StatusIcon :state="store.getAiState(q)" :size="18" />
        <span class="item-label">{{ idx + 1 }}. {{ typeLabel(q) }}</span>
        <!-- 多小问（题组）：显示「第10题(2)」原题出处小标，避免同大题两问被当成两道独立题 -->
        <span
          v-if="subLabel(q)"
          class="item-sub-tag"
          :title="`原卷第 ${q.question_number} 题第 ${q.sub_no} 问`"
        >{{ subLabel(q) }}</span>
        <span
          v-if="paperLabels[idx]"
          class="item-paper-tag"
        >{{ paperLabels[idx] }}</span>
        <!-- [2026-09-27 视觉降噪] 每行的「难度N」彩色签与「95」置信度灰签已删：
             难度是复核时的二次信息，置信度仅低置信才有行动意义——
             低置信时仍以警告色小签出现，正常置信的行完全安静 -->
        <span
          v-if="store.getAiState(q) === 'exception' || store.getAiState(q) === 'blank'"
          class="item-confidence"
          :class="store.getAiState(q) === 'exception' ? 'exception' : 'blank'"
        >{{ stateLabel(q) }}</span>
        <span
          v-else-if="store.getAiState(q) === 'processing'"
          class="item-confidence processing">处理中</span>
        <span
          v-else-if="q.confidence != null && q.confidence < store.confidenceThreshold"
          class="item-confidence low"
        >{{ Math.round(q.confidence * 100) }}</span>
        <!-- 参考答案存疑（图题视觉推理等）：AI 已判出正误，但参考本身要老师核一遍。
             它正是这题出现在「待处理」页签里的原因，行上必须说清楚。 -->
        <span
          v-if="answerRiskText(q)"
          class="item-answer-risk"
          :title="answerRiskText(q)"
        >⚠ 参考答案</span>
        <span
          v-for="risk in (q.wrong_book_risks || [])"
          :key="risk"
          class="item-wrong-book-risk"
          :class="risk"
          :title="riskHint(risk)"
        >{{ riskLabel(risk) }}</span>
      </div>
      </template>
      <div v-else class="nav-filtered-empty">
        <template v-if="store.navFilter === 'todo'">没有待处理的题<br /><span>切「全部」可回看整卷</span></template>
        <template v-else-if="store.navFilter === 'done'">还没有已确认的题</template>
      </div>
    </div>

    <div class="nav-empty" v-else>
      <span>{{ store.paperLoading ? '正在加载本卷题目…' : '请选择学生和试卷' }}</span>
    </div>
  </div>
</template>

<script setup>
import { ref, computed, watch, nextTick } from 'vue'
import { useReviewStore } from '../../stores/reviewStore'
import StatusIcon from './StatusIcon.vue'
import { getReviewStateLabel, getAnswerRiskPendingText } from '../../../utils/reviewDecision'
// 「第N页」页标的唯一实现（含"同页只标首次出现"规则，有单测）
import { buildRetryAnswerPageLabels } from '../../../utils/retryAnswerPageLabel'

const store = useReviewStore()
const threshold = ref(store.confidenceThreshold)

// ── 状态优先导航（2026-09-27 交互重构）──
// 三个页签：待处理 / 已确认 / 全部，计数与 reviewStore.questionConfirmationMap
// （6 态同源口径）完全一致 —— 「待处理」= pending/exception/processing，
// 与上下文条「还差 N 题」、needsAttentionCount 是同一个数，不会出现两个口径打架。
// [B1-4] 页签状态已入 store（store.navFilter）：上下文条「还差 N 题」的跳转与这里
// 的页签同源，不再是两套语义。默认仍为「全部」——状态过滤只能由老师主动点击触发，
// 不能当默认遮罩（打开已复核完的卷时列表不能是空的）。
// 只过滤显示、不重排数组：idx 仍是 store.allQuestions 的真实下标，
// jumpToQuestion / 卷标 / 页标 / paper-start 分隔全部原样生效。
const todoCount = computed(() => store.reviewProgress.unconfirmed)
const doneCount = computed(() => store.reviewProgress.confirmed)
const visibleItems = computed(() => {
  const all = store.allQuestions
  if (store.navFilter === 'all') return all.map((q, idx) => ({ q, idx }))
  const wantConfirmed = store.navFilter === 'done'
  const map = store.questionConfirmationMap
  const items = []
  all.forEach((q, idx) => {
    if (!!map[q.id] === wantConfirmed) items.push({ q, idx })
  })
  return items
})

// [B1-6] 判定自动前进 / 翻题 / 页签切换后，当前题行滚动到可视区：
// 连续批改时队列位置在推进，老师不用在长列表里找"我现在改到哪了"。
const listEl = ref(null)
watch(
  () => [store.currentReviewIndex, store.navFilter],
  async () => {
    await nextTick()
    listEl.value?.querySelector('.nav-item.active')?.scrollIntoView({ block: 'nearest' })
  },
  { immediate: true }
)

// 状态文案走同源函数：exception 桶里"学生未作答"与"AI 判不出"是两回事，
// 旧版一律写死「未识别答案」，会让答案明明已识别的题看着像 OCR 故障。
const stateLabel = (q) => getReviewStateLabel(q, store.confidenceThreshold)

// 「参考答案存疑」小签（2026-10-10）：这类题 AI 已判出正误（终态），旧口径下它不会
// 出现在「待处理」页签里、行上也没有任何标记 —— 老师看不出为什么它现在要核对。
// 文案与待处理判据同源（needsHumanAttention），老师复核 / 改答案后自动消失。
const answerRiskText = (q) => getAnswerRiskPendingText(q, store.confidenceThreshold)

// 题目归属试卷序号标签（仅每卷首题显示）
// 三种来源：
// 1. paper（重练卷）：按【答卷图】真实页码标「第N页」（见下）
// 2. 多试卷聚合模式：按 questionToTaskMap 映射到任务序号
// 3. 单任务多图（一次上传多张试卷）：按题目 page_number 映射到页序号
//
// [2026-09-14 bc94558 曾把 paper 模式页标整个关掉]，两个原因：
// ① 那时候页码源是 q.page_number = 【原始作业】页码，与重练答卷图不是同一套编号；
// ② 重练题目按卷面顺序（选择→填空→解答分块）排，逐段换页标注会 1→2→1 乱跳。
// [2026-09-15 P1 恢复] 两个原因现在都不成立了：
// ① 页码源换成 retryAlign[].pageNumber（逐页 OCR 时写死的【答卷图】页码，
//    f717242 起才有），由 store.retryAnswerPageMap 换算成与中央页指示器一致的索引；
// ② 规则改成「同一页只在首次出现处标一次」（实现在 utils/retryAnswerPageLabel.js，
//    有单测），不再"换页即标注"，页码即使交错也不会打出重复跳号。
// 仍然守住的底线：无对位记录（matchedBy='none'，图上没痕迹）的题**不标** —— 不猜；
// 答卷只有 1 页时也不标（没有"页"可言，页信息由中央指示器承载）。
const paperLabels = computed(() => {
  if (store.source === 'paper') {
    return buildRetryAnswerPageLabels(
      store.allQuestions,
      store.retryAnswerPageMap,
      store.currentPaperPages.length
    )
  }
  const map = store.questionToTaskMap
  if (map && Object.keys(map).length > 0) {
    const taskIds = [...new Set(Object.values(map))]
    const taskOrder = store.studentTasks
      .filter(t => taskIds.includes(t.id))
      .map(t => t.id)
    const labels = []
    let currentPaperId = null
    for (const q of store.allQuestions) {
      const tid = map[q.id]
      const isFirst = tid !== currentPaperId
      if (isFirst) currentPaperId = tid
      const paperIdx = taskOrder.indexOf(tid)
      labels.push(isFirst && paperIdx >= 0 ? `卷${paperIdx + 1}` : '')
    }
    return labels
  }
  // 单任务多图：同一个任务里的多页（一次上传的多张图片），每页首题标注「第N页」，
  // 按上传顺序（page_number）编号。注意与 case 1 的「卷N」区分——
  // 这些是同一个任务的页，不是多份独立试卷，用「第N页」避免让人误以为被拆成多份。
  const pages = store.currentPaperPages
  if (pages.length > 1) {
    const pageOrder = pages.map(p => p.page_number)
    const labels = []
    let currentPage = null
    for (const q of store.allQuestions) {
      const pn = q.page_number || 1
      const isFirst = pn !== currentPage
      if (isFirst) currentPage = pn
      const pageIdx = pageOrder.indexOf(pn)
      labels.push(isFirst && pageIdx >= 0 ? `第${pageIdx + 1}页` : '')
    }
    return labels
  }
  return []
})

// 题型中文映射表（question_type 字段合法值）
const TYPE_MAP = { choice: '选择题', fill: '填空题', answer: '解答题', judge: '判断题' }

// 把 question_type 归一为合法值。AI 老 prompt 偶发会把整个枚举字符串
// "choice/fill/judge/answer" 整段塞进 question_type，导致前端显示为 "1.?"
// 乱码。出现这种"枚举字符串"或含 '/' 的值时，按题目内容启发式兜底：
//   有 options → choice；含"对/错/√/×"或判断题标记 → judge；含"____"空格 → fill；其它 → answer
const normalizeType = (q) => {
  const t = String(q?.question_type || '').trim().toLowerCase()
  if (TYPE_MAP[t]) return t
  // 旧脏数据：整个枚举字符串 / 多个值拼接 / 空 / null
  const isEnumString = t.includes('/') || t.includes('|') || t.includes(',')
  if (isEnumString || !t) {
    if (Array.isArray(q?.options) && q.options.length > 0) return 'choice'
    const content = String(q?.content || '')
    if (/_{2,}|（\s*）|\(\s*\)|□/.test(content)) return 'fill'
    if (/(对|错|正确|错误|√|×|✓|✗)/.test(content) && content.length < 60) return 'judge'
    return 'answer'
  }
  return t
}

const typeLabel = (q) => {
  // 兼容老数据：把"choice/fill/judge/answer"这种枚举串也走一遍归一
  return TYPE_MAP[normalizeType(q)] || '?'
}

// 多小问（题组）：sub_no 非空时显示「第10题(2)」原题出处小标
const subLabel = (q) => {
  const subNo = q?.sub_no == null ? '' : String(q.sub_no).trim()
  if (!subNo) return ''
  const no = q.question_number != null ? String(q.question_number).trim() : ''
  return no ? `第${no}题(${subNo})` : `(${subNo})`
}

// 错题本入册风险标签（后端 GET /api/questions/task/:taskId 在每道题上算 wrong_book_risks）
// 让复核老师看到"这题虽判错/未作答，但会被错题本挡"——需现场处理。
// 2026-09-11：此前后端只报 missing_figure，任何「不完整」的题都显示「⚠ 缺图」，
// 导致题干压根没图的题被打上缺图标签。现在后端按 checkQuestionCompleteness 的真实
// 缺项细分，每种缺项给对应的处置指引——别再退化成一个万能「缺图」筐。
const RISK_LABELS = {
  missing_figure: '⚠ 缺图',
  missing_options: '⚠ 缺选项',
  invalid_type: '⚠ 题型缺失',
  low_confidence: '⚠ 低置信'
}
const RISK_HINTS = {
  missing_figure: '题干引用了图（如图/图示/见图）但没有配图，错题本不会收。点「编辑」补配图后会自动入册。',
  missing_options: '选择题没有选项，错题本不会收。点「编辑」补上选项后会自动入册。',
  invalid_type: '题目类型为空或非法，错题本不会收。点「编辑」选定题型后会自动入册。',
  low_confidence: 'AI 判错但把握不足 (<0.8)，错题本暂不收。点「标错」(W) 即强入。'
}
const riskLabel = (r) => RISK_LABELS[r] || r
const riskHint = (r) => RISK_HINTS[r] || ''

const onSelect = (idx) => {
  store.jumpToQuestion(idx)
}

const onThresholdChange = (val) => {
  store.confidenceThreshold = val
}
</script>

<style scoped>
.nav-panel {
  width: 260px;
  display: flex;
  flex-direction: column;
  background: #fff;
  border-right: 1px solid var(--wb-border);
  flex-shrink: 0;
}
.nav-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 14px 16px;
  border-bottom: 1px solid var(--wb-border);
  flex-shrink: 0;
}
.nav-title {
  font-size: 15px;
  font-weight: 600;
  color: var(--wb-text);
}
.nav-stats {
  font-size: 13px;
}
.stat-attention {
  color: var(--wb-danger);
  font-weight: 600;
  white-space: nowrap;
}

/* ── 状态优先导航页签 ── */
.nav-filter {
  display: flex;
  gap: 4px;
  padding: 8px 12px;
  border-bottom: 1px solid var(--wb-border);
  flex-shrink: 0;
}
.nav-filter-tab {
  flex: 1;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  padding: 4px 0;
  border: 1px solid transparent;
  border-radius: var(--wb-radius-sm);
  background: transparent;
  color: var(--wb-text-secondary);
  font-size: 12px;
  cursor: pointer;
  transition: background 0.15s, color 0.15s;
}
.nav-filter-tab:hover { background: var(--wb-bg); }
.nav-filter-tab.active {
  background: var(--wb-primary-mist);
  border-color: var(--wb-primary-soft);
  color: var(--wb-primary);
  font-weight: 600;
}
.nav-filter-tab.danger:not(.active) { color: var(--wb-danger); font-weight: 600; }
.nav-filter-count {
  font-size: 11px;
  font-variant-numeric: tabular-nums;
  opacity: 0.85;
}
.nav-filtered-empty {
  padding: 32px 16px;
  text-align: center;
  color: var(--wb-text-tertiary);
  font-size: 13px;
  line-height: 1.9;
}
.nav-filtered-empty span { font-size: 12px; opacity: 0.8; }
.nav-list {
  flex: 1;
  overflow-y: auto;
  padding: 4px 0;
}
.nav-item {
  display: flex;
  align-items: center;
  padding: 10px 16px;
  cursor: pointer;
  font-size: 14px;
  border-left: 3px solid transparent;
  transition: background 0.15s;
  gap: 8px;
}
.nav-item.paper-start {
  border-top: 1px dashed var(--wb-border);
  margin-top: 2px;
}
.nav-item.paper-start:first-child {
  border-top: none;
}
.nav-item:hover {
  background: var(--wb-bg);
}
.nav-item.active {
  background: var(--wb-primary-mist);
  border-left-color: var(--wb-primary);
}
.item-label {
  flex: 1;
  color: var(--wb-text);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.item-sub-tag {
  flex-shrink: 0;
  padding: 1px 6px;
  font-size: 10px;
  color: var(--wb-primary);
  background: var(--wb-primary-soft);
  border-radius: 5px;
  white-space: nowrap;
}
.item-confidence {
  font-size: 11px;
  color: var(--wb-text-tertiary);
  background: var(--wb-bg-hover);
  padding: 0 6px;
  border-radius: var(--wb-radius-sm);
}
.item-confidence.low {
  color: var(--wb-warning);
  background: var(--wb-warning-soft);
}
.item-confidence.exception {
  color: var(--wb-accent);
  background: var(--wb-accent-soft);
}
.item-confidence.processing {
  color: var(--wb-processing);
  background: var(--wb-processing-soft);
}
.item-paper-tag {
  font-size: 10px;
  padding: 0 5px;
  border-radius: var(--wb-radius-xs);
  white-space: nowrap;
  color: var(--wb-primary);
  background: var(--wb-primary-mist);
  border: 1px solid var(--wb-primary-soft);
  flex-shrink: 0;
}
.item-wrong-book-risk {
  font-size: 10px;
  padding: 0 5px;
  border-radius: var(--wb-radius-xs);
  white-space: nowrap;
  flex-shrink: 0;
  border: 1px solid transparent;
}
/* 硬挡：必须补数据才会入册 */
.item-wrong-book-risk.missing_figure,
.item-wrong-book-risk.missing_options,
.item-wrong-book-risk.invalid_type {
  color: var(--wb-danger);
  background: var(--wb-danger-soft);
}
/* 软挡：老师一句话即可放行 */
.item-wrong-book-risk.low_confidence {
  color: var(--wb-warning);
  background: var(--wb-warning-soft);
}
/* 参考答案存疑（2026-10-10）：软提示，与「低置信」同色系 —— 都是"请老师看一眼" */
.item-answer-risk {
  font-size: 10px;
  padding: 0 5px;
  border-radius: var(--wb-radius-xs);
  white-space: nowrap;
  flex-shrink: 0;
  color: var(--wb-warning);
  background: var(--wb-warning-soft);
}
.nav-empty {
  flex: 1;
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--wb-text-tertiary);
  font-size: 13px;
}
/* ── 置信阈值（[B2-6] 收进筛选 popover）── */
.threshold-label {
  font-size: 12px;
  color: var(--wb-text-tertiary);
  white-space: nowrap;
}
.threshold-value {
  font-size: 12px;
  color: var(--wb-text-secondary);
  min-width: 36px;
  text-align: right;
}
.nav-filter-gear {
  flex: 0 0 auto;
  padding: 4px 8px;
  border: 1px solid transparent;
  border-radius: var(--wb-radius-sm);
  background: transparent;
  color: var(--wb-text-tertiary);
  font-size: 13px;
  cursor: pointer;
  transition: background 0.15s, color 0.15s;
}
.nav-filter-gear:hover { background: var(--wb-bg); color: var(--wb-text-secondary); }
.nav-filter-pop { display: flex; flex-direction: column; gap: 8px; }
.nav-filter-row { display: flex; justify-content: space-between; align-items: center; }
.nav-filter-hint { font-size: 12px; color: var(--wb-text-tertiary); }
/* [B2-7 已删除留痕] */
.stat-excluded {
  color: var(--wb-text-tertiary);
  margin-left: 8px;
  white-space: nowrap;
}

@media (max-width: 760px) {
  .nav-panel { width: 100%; flex: 0 0 auto; border-right: 0; border-bottom: 1px solid var(--wb-border); }
  .nav-header { padding: 10px 12px 6px; }
  .nav-filter { padding: 6px 12px; }
  .nav-filter-tab { min-height: 40px; font-size: 13px; }
  .nav-list { display: flex; flex-direction: row; gap: 8px; overflow-x: auto; overflow-y: hidden; padding: 8px 12px 12px; -webkit-overflow-scrolling: touch; }
  .nav-item { flex: 0 0 auto; min-height: 48px; padding: 8px 12px; border: 1px solid var(--wb-border); border-left: 1px solid var(--wb-border); border-radius: 10px; }
  .nav-item.active { border-color: var(--wb-primary); }
  .item-label { flex: 0 0 auto; }
  .item-paper-tag, .item-confidence, .item-answer-risk, .item-wrong-book-risk { display: none; }
}


@media (max-width: 760px) {
  .nav-header { padding: 8px 12px 2px; }
  .nav-filter-tab { min-height: 36px; }
  .nav-item { min-height: 42px; padding: 6px 10px; }
  .nav-list { padding: 6px 12px 10px; }
}


@media (max-width: 760px) {
  .nav-header { display: none; }
  .nav-filter { padding: 6px 12px 0; border-bottom: 0; }
  .nav-filter-tab { min-height: 34px; font-size: 13px; }
  .nav-item { min-height: 38px; font-size: 13px; border-radius: 999px; }
}

</style>
