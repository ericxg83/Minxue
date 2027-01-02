<template>
  <div class="grade-center wb-page wb-page--workspace">
    <a class="skip-link" href="#grade-main">跳到任务列表</a>
    <div class="wb-page__inner grade-workbench">
      <PageHeader
        eyebrow="教学工作 / 批改中心"
        title="作业批改"
        description="集中处理学生作业与错题重练"
      >
        <template #actions>
          <ActionButton :loading="loading" @click="() => loadData({ force: true })">
            <el-icon><Refresh /></el-icon>刷新
          </ActionButton>
        </template>
      </PageHeader>

      <!-- 本页任务分布：4 chip 轻量表达，点击切换 statusFilter（替代原 KpiStrip 4 KPI 行） -->
      <nav class="task-distribution" aria-label="本页任务分布">
        <button
          v-for="chip in taskDistribution"
          :key="chip.key"
          type="button"
          :class="['task-distribution__chip', `is-${chip.tone}`, { 'is-active': chip.active }]"
          :aria-pressed="chip.active"
          @click="chip.action()"
        >
          <strong>{{ chip.count }}</strong>
          <span>{{ chip.label }}</span>
        </button>
      </nav>
      <p v-if="statusFilter === 'active'" class="roster-line" role="status">
        <template v-if="syncing || showingCachedQueue || searchPending">待处理队列同步中…<template v-if="manualPending.questions && !showingCachedQueue">；待确认题 {{ manualPending.questions }} 道分布在 {{ manualPending.papers }} 份卷里，在「已完成有待定」里处理（那一格还含未作答等未判定卷，份数会更多）</template></template>
        <template v-else><template v-if="loading">正在刷新…；</template>待处理队列 {{ pendingCount }} 份 · 共 {{ queuePendingQuestions }} 道需处理（与点进去详情「需处理」同口径）<template v-if="manualPending.questions">；另有待确认题 {{ manualPending.questions }} 道分布在 {{ manualPending.papers }} 份卷里，在「已完成有待定」里处理、不在本队列（「已完成有待定」{{ completedUnjudgedCount }} 份还含未作答等未判定卷，所以比待确认分布的卷数多）</template></template>。
      </p>

      <FilterBar class="task-filters">
        <template #leading>
          <span class="queue-title">任务列表</span>
        </template>
        <input
          v-model="searchKeyword"
          class="task-search"
          type="search"
          placeholder="搜卷号 / 学生 / 卷名…"
          aria-label="按卷号、学生或卷名搜索"
        />
        <WorkbenchSelect
          v-model="studentId"
          :options="students.map(s => ({ label: s.name, value: s.id }))"
          clearable
          placeholder="全部学生"
          width="160px"
          aria-label="按学生筛选"
          @change="syncQuery"
        />
        <div class="filter-group" role="group" aria-label="任务来源">
          <span class="filter-group__label">来源</span>
          <div class="segment-control" role="tablist">
            <button
              v-for="item in sourceTabs"
              :key="item.key"
              type="button"
              :class="{ active: sourceFilter === item.key }"
              :aria-selected="sourceFilter === item.key"
              @click="sourceFilter = item.key"
            >
              {{ item.label }}<span>{{ item.count }}</span>
            </button>
          </div>
        </div>
        <div class="filter-group" role="group" aria-label="任务状态">
          <span class="filter-group__label">状态</span>
          <div class="segment-control" role="tablist">
            <button
              v-for="item in statusTabs"
              :key="item.key"
              type="button"
              :class="{ active: statusFilter === item.key }"
              :aria-selected="statusFilter === item.key"
              @click="statusFilter = item.key"
            >
              {{ item.label }}
            </button>
          </div>
        </div>
        <template #actions>
          <ActionButton
            v-if="hasNonDefaultFilter"
            variant="ghost"
            @click="clearFilters"
          >
            清除筛选
          </ActionButton>
        </template>
      </FilterBar>

      <section id="grade-main" class="workspace-grid" aria-label="批改任务工作区">
        <ContentCard class="task-queue" title="任务列表" description="按优先级排列，整行点击查看，进度用 Enter 打开" flush>
          <template #default>
          <div v-if="syncing" class="loading-state" role="status" aria-live="polite">
            <el-icon class="is-loading"><Loading /></el-icon>
            <strong>正在同步 AI 批改任务</strong>
            <span>正在读取学生作业与重练记录</span>
          </div>
          <div v-else-if="loadError && !hasLoaded" class="error-state" role="alert">
            <el-icon><WarningFilled /></el-icon>
            <strong>读不到任务列表</strong>
            <span>{{ loadError }}</span>
            <div class="error-state__actions">
              <ActionButton @click="loadData">重新加载</ActionButton>
              <ActionButton variant="ghost" @click="clearFilters">清除筛选重试</ActionButton>
            </div>
          </div>
          <ul v-else-if="visibleTasks.length" class="task-list">
            <li
              v-for="task in displayedTasks"
              v-memo="[
                task.workflowStatus,
                task.wrongCount,
                task.pendingCount,
                task.retryStats?.text,
                task.statusLabel,
                task.imageUrl,
                selectedTask?.key === task.key
              ]"
              :key="task.key"
              :class="['task-item', { active: selectedTask?.key === task.key }]"
              tabindex="0"
              role="button"
              :aria-pressed="selectedTask?.key === task.key"
              :aria-label="taskAriaLabel(task)"
              :data-task-key="task.key"
              @click="selectTask(task)"
              @keydown.enter.prevent="openTask(task)"
              @keydown.space.prevent="openTask(task)"
              @keydown.up.prevent="focusTaskPrev(task)"
              @keydown.down.prevent="focusTaskNext(task)"
            >
              <!-- 试卷小图（2026-10-08，负责人需求「处理任务时能认出卷子」）：
                   任务名多为「未命名作业 / 日常作业」，同一学生一周几份就撞脸，只能靠时间戳分辨。
                   小图只做**识别**，点击行为不变（仍走 selectTask → 右侧摘要 → 进复核）。
                   ⛔ 必须走 ossThumbUrl 出缩略图，不得直接引 imageUrl 原图：
                      真实上传图 0.4~1.3MB 一张，一屏几十行会把列表拖垮
                      （本仓 docs/workbench-week3-optimization.md 记过同类教训）。
                   ⛔ 只取首页一张，不做多页轮播 —— 列表要的是"认得出"，不是"看得完"。
                   加载失败时给 img 打 is-broken，由 CSS 隐掉它、露出底下的学生头像兜底。 -->
              <span class="task-lead">
                <el-avatar class="task-lead__avatar" :size="34" :src="task.studentAvatar">{{ task.studentName.slice(0, 1) }}</el-avatar>
                <img
                  v-if="task.imageUrl"
                  class="task-lead__thumb"
                  :src="ossThumbUrl(task.imageUrl)"
                  alt=""
                  loading="lazy"
                  decoding="async"
                  @error="onThumbError"
                />
              </span>
              <div class="task-copy">
                <div class="task-primary">
                  <strong>{{ task.studentName }}</strong>
                  <span class="task-type">{{ task.sourceLabel }}</span>
                </div>
                <div class="task-name">{{ task.name }}</div>
                <div class="task-meta">
                  <time>{{ task.timeLabel }}</time>
                  <span>{{ task.questionCount }} 题</span>
                  <!-- 重练卷：直接给出批改结果（口径同移动端/每日报告），不把整卷算成"待复核" -->
                  <span v-if="task.retryStats" class="task-result">{{ task.retryStats.text }}</span>
                  <span v-if="task.pendingCount">{{ task.pendingCount }} 待处理</span>
                </div>
              </div>
              <div class="task-state">
                <StatusTag :tone="task.tone">{{ task.statusLabel }}</StatusTag>
              </div>
            </li>
          </ul>
          <EmptyState
            v-else
            :title="allTasks.length === 0 ? '还没有任何作业任务' : '当前筛选下没有任务'"
            :description="emptyDescription"
          >
            <template #actions>
              <ActionButton @click="clearFilters">清除筛选</ActionButton>
            </template>
          </EmptyState>
          <!-- 分批渲染：任务列表动辄上百条，整表渲染 + 子像素滚动会卡；
               保留「加载更多」而不是无限滚动，老师能判断还剩多少。 -->
          <div v-if="visibleTasks.length > displayedTasks.length" class="task-more">
            <ActionButton variant="ghost" @click="showMoreTasks">
              再显示 {{ Math.min(TASK_PAGE_SIZE, visibleTasks.length - displayedTasks.length) }} 条
              <span class="task-more__rest">（还剩 {{ visibleTasks.length - displayedTasks.length }} 条）</span>
            </ActionButton>
          </div>
          </template>
        </ContentCard>

        <ContentCard class="task-inspector" title="任务摘要" description="确认任务状态后进入批改工作区" flush>
          <template v-if="selectedTask">
            <div class="preview-content">
              <div class="preview-heading">
                <div>
                  <span class="preview-student">{{ selectedTask.studentName }}</span>
                  <h2>{{ selectedTask.name }}</h2>
                </div>
                <StatusTag :tone="selectedTask.tone">{{ selectedTask.statusLabel }}</StatusTag>
              </div>

              <div class="ai-flow" aria-label="AI 批改流程">
                <div
                  v-for="step in flowSteps(selectedTask)"
                  :key="step.label"
                  :class="['flow-step', `is-${step.state}`]"
                >
                  <span class="flow-dot">
                    <el-icon v-if="step.state === 'done'"><Check /></el-icon>
                  </span>
                  <div>
                    <strong>{{ step.label }}</strong>
                    <small>{{ step.note }}</small>
                  </div>
                </div>
              </div>

              <dl class="ds-mini-stat-grid preview-stats">
                <MiniStat label="题目" :value="selectedTask.questionCount" unit="题" />
                <!-- 未交卷的重练卷没有本次结果（wrongCount=null）⇒ 显示「—」，
                     不能拿原作业的旧错题数冒充本次重练成绩。 -->
                <MiniStat
                  label="错题"
                  :value="selectedTask.wrongCount == null ? '—' : selectedTask.wrongCount"
                  :unit="selectedTask.wrongCount == null ? '' : '题'"
                  :tone="selectedTask.wrongCount > 0 ? 'danger' : 'default'"
                  emphasis
                />
                <MiniStat label="处理状态" :value="selectedTask.aiStatusLabel" />
              </dl>

              <div class="preview-actions">
                <!-- 识别异常的任务：直接给重试入口，不必进复核页（那里没有可复核内容） -->
                <ActionButton
                  v-if="selectedTask.workflowStatus === 'failed'"
                  :loading="retryingTaskKey === selectedTask.key"
                  @click="handleRetryTask(selectedTask)"
                >
                  重新处理<el-icon><Refresh /></el-icon>
                </ActionButton>
                <!-- 上传时选错批改方式（典型：选了练习册，但这份卷根本不是该册的）→
                     按新方式重批。会清空现有题目/判题/错题并重跑，故只对普通作业开放
                     （重练卷的题目行共用原作业，后端直接拒绝）。 -->
                <!-- ⚠️ 2026-09-21 起功能关停：高危不可逆（清空题目/判题/错题 + 连带删已发布重绘图），
                     按钮保留但置灰并给出原因，恢复需前后端同时开（见 apiService 开关）。 -->
                <ActionButton
                  v-if="canConvertRoute(selectedTask)"
                  variant="ghost"
                  :disabled="!routeConvertEnabled"
                  :title="routeConvertEnabled ? '' : routeConvertDisabledHint"
                  @click="openConvertRoute(selectedTask)"
                >
                  改批改方式
                </ActionButton>
                <!-- 待学生作答的重练卷：补传答卷（2026-11-04）
                     手机的扫码入口要跨境外链路（pages.dev 页面 + onrender API），
                     一旦上传中断/页面被切走，老师这边只会看到「等待学生作答」，
                     服务端连一条失败痕迹都没有（2026-11-03 五份卷就是这么消失的）。
                     这条通道走本机后端（PC 工作台 /api 直连本地服务），是现场可用的兜底。 -->
                <ActionButton
                  v-if="canUploadRetryAnswer(selectedTask)"
                  variant="ghost"
                  :loading="retryAnswerUploading"
                  @click="pickRetryAnswer(selectedTask)"
                >
                  {{ selectedTask.retryState === RETRY_PAPER_STATE.ISSUED ? '上传答卷' : '补交答卷' }}<el-icon><Upload /></el-icon>
                </ActionButton>
                <!-- 打印/二维码：段卷与重练卷同一套（exportWrongBookPDF 带扫码交卷二维码），
                     老师照旧在组卷历史里打印，学生扫码提交。 -->
                <ActionButton
                  v-if="canPrintRetryPaper(selectedTask)"
                  variant="ghost"
                  :loading="printingTaskKey === selectedTask.key"
                  @click="printRetryPaper(selectedTask)"
                >
                  打印卷面（带二维码）
                </ActionButton>
                <ActionButton variant="primary" @click="openTask(selectedTask)">
                  {{ selectedTask.actionLabel }}<el-icon><ArrowRight /></el-icon>
                </ActionButton>
              </div>
            </div>
          </template>
          <EmptyState
            v-else
            title="从左侧选一个任务开始批改"
            description="按优先级排列，先处理最上面的任务。"
            compact
          />
        </ContentCard>
      </section>

      <!-- B5：移动端 sticky Primary CTA · 仅 selectedTask 存在时渲染，PC 通过 CSS 隐藏 -->
      <div v-if="selectedTask" class="preview-sticky-cta">
        <ActionButton variant="primary" @click="openTask(selectedTask)">
          {{ selectedTask.actionLabel }}<el-icon><ArrowRight /></el-icon>
        </ActionButton>
      </div>

      <Transition name="toast">
        <div v-if="confirmToast" class="confirm-toast" role="status" aria-live="polite">
          <el-icon><Check /></el-icon>
          <span>{{ confirmToast }}</span>
        </div>
      </Transition>

      <!-- 只读「重练卷卷面预览」：老师看打印出去的那张卷。
           仅在重练卷不可批改（未交卷 / AI 处理中）时打开，不含任何复核操作。 -->
      <el-drawer
        :model-value="!!previewTask"
        :title="previewTask ? `${previewTask.studentName} · ${previewTask.name}` : ''"
        direction="rtl"
        size="620px"
        :with-header="true"
        @close="closePaperPreview"
      >
        <div v-if="previewTask" class="paper-preview-drawer">
          <p class="paper-preview-drawer__hint">
            这份重练卷已布置，{{ previewTask.statusLabel }}。学生扫码提交答卷并完成 AI 批改后，
            该卷才会进入待复核队列。此页仅供查看卷面内容，不含判定结果。
          </p>
          <p class="paper-preview-drawer__hint">
            <ActionButton variant="ghost" :loading="printingTaskKey === previewTask.key" @click="printRetryPaper(previewTask)">打印卷面（带二维码）</ActionButton>
          </p>
          <RetryPaperPreview
            :question-ids="previewTask.questionIds"
            :title="previewTask.name"
            :student-name="previewTask.studentName"
            :qr-content="buildRetryTaskUrl(previewTask.id)"
          />
        </div>
      </el-drawer>

      <!-- 补传答卷的文件选择器（隐藏）：与移动端扫码页同一个 accept 口径 -->
      <input
        ref="retryAnswerInput"
        type="file"
        accept="image/jpeg,image/png,image/webp,image/heic,image/heif"
        multiple
        style="display: none"
        @change="onRetryAnswerPicked"
      />

      <!-- 改批改方式（练习册 / 答案库 / 日常作业 互转）—— 见 ConvertRouteDialog.vue -->
      <ConvertRouteDialog v-model="convertRouteVisible" :task="convertRouteTask" @converted="handleRouteConverted" />
    </div>
  </div>
</template>

<script setup>
import { computed, nextTick, onMounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { ArrowRight, Check, Loading, Refresh, Upload, WarningFilled } from '@element-plus/icons-vue'
import ActionButton from '../components/ui/ActionButton.vue'
import ContentCard from '../components/ui/ContentCard.vue'
import ConvertRouteDialog from '../components/review/ConvertRouteDialog.vue'
import EmptyState from '../components/ui/EmptyState.vue'
import FilterBar from '../components/ui/FilterBar.vue'
import MiniStat from '../components/ui/MiniStat.vue'
import PageHeader from '../components/ui/PageHeader.vue'
import StatusTag from '../components/ui/StatusTag.vue'
import WorkbenchSelect from '../components/ui/WorkbenchSelect.vue'
import { getGeneratedExamsByStudent, getGradeCenterQueue, getStudents, getTasksByStudent, invalidateCache, linkRetryTask, peekGradeCenterQueue, retryTask, TASK_ROUTE_CONVERT_ENABLED, TASK_ROUTE_CONVERT_DISABLED_HINT } from '../../services/apiService'
import { taskService } from '../../services/taskService'
import { humanizeError } from '../utils/humanizeError'
import { ossThumbUrl } from '../../utils/ossThumb'
import {
  RETRY_PAPER_STATE,
  resolveRetryPaperState,
  getRetryPaperStateMeta,
  hasAnswerSheet,
  RETRY_STATE_TO_WORKFLOW,
  isRetryPaperTask,
} from '../utils/retryPaperState'
import {
  normalizeHomeworkStatus,
  isAwaitingStudent,
  isPendingReviewItem,
} from '../utils/pendingReviewCaliber'
import { ElMessage } from 'element-plus'
import { useNotificationStore } from '../stores/notificationStore'
import RetryPaperPreview from '../components/review/RetryPaperPreview.vue'
import { exportWrongBookPDF } from '../../utils/wrongBookPdfExporter'
import { buildRetryTaskUrl } from '../../utils/retryTaskUrl'
import { matchesTaskSearch } from '../../utils/taskSearch'

const route = useRoute()
const router = useRouter()
// 侧栏徽标与页内 chip 同口径（pendingReviewPapers）但不同步刷新：徽标靠 45s 轮询。
// 本页每次重拉列表（含从批改工作区返回的 remount、重试、转换后）顺带刷一次摘要，
// 让「处理完回到列表」的瞬间侧栏立刻归零，而不是最长等 45 秒（2026-10-09 负责人反馈「页面 0 / 徽标 3」）。
const noti = useNotificationStore()
const students = ref([])
const allTasks = ref([])
const loading = ref(true)
const hasLoaded = ref(false)
const syncing = computed(() => loading.value && !hasLoaded.value)
// 秒开垫屏的列表是上次的数据：列表可以先垫，顶部数字不许露旧数
// （2027-01-02 实测垫屏闪 0/0/22/0/38/2，真数回来才变）。垫屏期间
// 计数与首次同步同待遇显示「—」，真数据落屏或刷新失败（列表即上次
// 数据、已弹提示）后才显数，保证数字永远与眼前列表同源。
const showingCachedQueue = ref(false)
// 当前列表是哪次搜索词拉回来的：新词已触发服务端查找但结果未回时，
// 本地列表按新词过滤多半是假 0（停课生/旧卷不在本地），计数不许露
// 这个假 0、空态不许报「没有匹配」（2027-01-02 云浏览器实测闪 0 份）。
const appliedSearchKeyword = ref('')
// 防抖窗口（打字后400ms、还没开始加载）同样是「新词未落屏」：
// 只认 loading 会在这400ms里露本地过滤的假计数/假0（2027-01-02 14:00 复查）。
const searchDebouncePending = ref(false)
const loadError = ref('')
const selectedTask = ref(null)
const confirmToast = ref('')
let toastTimer = null

// 列表小图加载失败（OSS 404 / 网络抖动 / 已删图）→ 直接给 <img> 打类名隐掉它，
// 露出下面垫着的学生头像。⛔ 刻意不走响应式状态：li 上有 v-memo，新增响应式依赖
// 若忘了同步进 memo 数组，失败态就不会触发重渲染 —— DOM 级标记不会踩这个坑。
const onThumbError = (event) => {
  const el = event?.target
  if (el && el.classList) el.classList.add('is-broken')
}

const allowedSource = ['homework', 'retry']
const allowedStatus = ['active', 'issued', 'failed', 'all', 'completed', 'unjudged']
const studentId = ref(route.query.studentId || '')
const sourceFilter = ref(allowedSource.includes(route.query.source) ? route.query.source : 'all')
const statusFilter = ref(allowedStatus.includes(route.query.status) ? route.query.status : 'active')
// 卷号/学生/卷名搜索（2027-01-02）：审计样本只有卷号前缀，列表不显示卷号也无搜索，
// 巡检定位不到目标卷。纯本地过滤，不打后端。
const searchKeyword = ref(typeof route.query.q === 'string' ? route.query.q : '')
const searchPending = computed(() =>
  (loading.value || searchDebouncePending.value) &&
  searchKeyword.value.trim() !== appliedSearchKeyword.value)
const countsSyncing = computed(() => syncing.value || showingCachedQueue.value || searchPending.value)

// 「待人工复核」/「等学生」排除 / tasks.status 归一 —— 三条判据全部来自
// utils/pendingReviewCaliber.js（唯一实现，服务端算 pendingReviewPapers 也用同一份）。
// ⛔ 本文件不许再各写一套：首页 KPI 与侧栏徽标读的就是这里数出来的同一个口径。
const failedStatuses = new Set(['failed'])
const completedStatuses = new Set(['completed'])

// 搜索定位会把停课生、每人50份之外的旧卷也带进列表（见 loadData 的 q），
// 但顶部计数口径仍是默认列表（在读学生每人最近50份），不许搜一下数字就变。
// 显式选中单个学生（含停课生深链）时计数讲的就是这个人，停课不排除。
const countedTasks = computed(() => allTasks.value.filter(item =>
  item.inDefaultWindow !== false && (!item.studentPaused || studentId.value)))
const pendingCount = computed(() => countedTasks.value.filter(isPendingReviewItem).length)
// 待确认分布（26道/21卷）是全体学生口径；选了单个学生时队列行只讲这个学生，
// 不再把全体数字并置在该学生计数旁（2026-12-24 自检发现口径不一致易误读）。
const manualPending = computed(() => studentId.value
  ? { questions: 0, papers: 0 }
  : (noti.summary.manualPending || { questions: 0, papers: 0 }))
const queuePendingQuestions = computed(() =>
  countedTasks.value.filter(isPendingReviewItem).reduce((s, i) => s + Number(i.pendingCount || 0), 0))
const failedCount = computed(() => countedTasks.value.filter(item => failedStatuses.has(item.workflowStatus)).length)
const retryPendingCount = computed(() =>
  countedTasks.value.filter(item => item.source === 'retry' && isPendingReviewItem(item)).length
)
// 已布置但学生未交卷的重练卷数。
// 单列一格是为了让「数量守恒」对老师可见：修复后「重练待验证」会从 24 掉到 1，
// 如果不把另外 23 份显式表达出来，老师会以为待办丢了（已与产品确认保留此计数）。
const retryIssuedCount = computed(() => countedTasks.value.filter(isAwaitingStudent).length)
const completedUnjudgedCount = computed(() =>
  countedTasks.value.filter(item => completedStatuses.has(item.workflowStatus) && Number(item.unjudgedCount || 0) > 0).length
)
const weekCompletedCount = computed(() => {
  const now = new Date()
  const weekStart = new Date(now)
  weekStart.setDate(now.getDate() - now.getDay())
  weekStart.setHours(0, 0, 0, 0)
  return countedTasks.value.filter(item => completedStatuses.has(item.workflowStatus) && new Date(item.createdAt || 0) >= weekStart).length
})

// 状态维度的唯一匹配口径：visibleTasks 列表与 sourceTabs 计数徽标必须共用，
// 否则 tab 上的数字（全状态统计）和点进去看到的列表行数（叠加状态筛选）对不上，
// 老师会以为任务丢了（2026-09-15 反馈：「学生作业 73」下面只列出 4 条）。
const matchesStatusFilter = item => {
  // 「待处理」= 现在就该老师动手的，判据与顶部「待人工复核」chip 完全同一个（isPendingReviewItem）。
  // ⛔ 不能直接拿「待复核家族集合」has 判：那个集合含 'retry'，会把「已布置·待学生作答」的
  //   重练卷一起列进待处理（2026-10-09 负责人反馈：顶部 chip 写着「重练待验证 0」，
  //   点进去却列出 10 张点不进批改的卡 —— 自相矛盾）。
  //   未交卷的重练卷仍可在「待学生作答」tab / 顶部「重练已布置」chip 里看到，不会丢。
  if (statusFilter.value === 'active') return isPendingReviewItem(item)
  if (statusFilter.value === 'issued') return isAwaitingStudent(item)
  if (statusFilter.value === 'failed') return failedStatuses.has(item.workflowStatus)
  if (statusFilter.value === 'completed') return completedStatuses.has(item.workflowStatus)
  // 2026-12-17：已完成卷里沉底的未判定题（实测 25 道/21 卷全在已确认卷，
  // 待处理列表找不到）。单独筛选入口，不改待人工复核口径与侧栏徽标。
  if (statusFilter.value === 'unjudged') return completedStatuses.has(item.workflowStatus) && Number(item.unjudgedCount || 0) > 0
  return true
}

// 搜索是定位工具：有关键词时跨全部状态找（审计前缀卷多半已完成，
// 还要先切「全部」才搜得到等于没搜到）；来源筛选仍生效，计数同口径。
const matchesStatusOrSearch = item =>
  searchKeyword.value.trim() ? true : matchesStatusFilter(item)

const visibleTasks = computed(() => allTasks.value.filter(item => {
  const sourceMatches = sourceFilter.value === 'all' || item.source === sourceFilter.value
  return sourceMatches && matchesStatusOrSearch(item) && matchesTaskSearch(item, searchKeyword.value)
}))

// ── 分批渲染 ──
// 任务量按「20 名学生 × 每周若干份」累积，整表一次性渲染会让筛选切换明显发顿。
// 只做渲染层截断：计数仍按 visibleTasks 全量算（tab 数字不会因分批而变小）。
const TASK_PAGE_SIZE = 50
const taskRenderLimit = ref(TASK_PAGE_SIZE)
const displayedTasks = computed(() => visibleTasks.value.slice(0, taskRenderLimit.value))
const showMoreTasks = () => { taskRenderLimit.value += TASK_PAGE_SIZE }
// 换筛选 / 换学生时回到第一屏，避免「切到别的学生还停在 500 条」。
watch([sourceFilter, statusFilter, studentId, searchKeyword], () => { taskRenderLimit.value = TASK_PAGE_SIZE })
// 关键词变化后防抖重拉：本地列表只有在读学生最近50份，停课生/旧卷要靠
// 服务端 q 定位；清空关键词同样重拉，恢复默认收口列表与计数。
// 走 syncQuery 而非裸 loadData：关键词须回写 URL 的 q（刷新/分享链接
// 不丢搜索；此前只读 route.query.q 不回写，切筛选还会把 q 抹掉）。
let searchReloadTimer = null
watch(searchKeyword, () => {
  clearTimeout(searchReloadTimer)
  // 清筛选等程序改词时 syncQuery 已同步发起同范围加载，watch 随后才触发：
  // 在途范围正是当前学生+关键词就别再排防抖，免得400ms后同范围重复全量拉。
  if (gradeLoadInFlight &&
      gradeLoadInFlightScope === `${studentId.value || ''}|${searchKeyword.value.trim()}`) return
  searchDebouncePending.value = true
  searchReloadTimer = setTimeout(() => syncQuery(), 400)
})
// loading 结束时把列表滚回顶部：之前翻到底再刷新/切筛选，会停在空白区。
watch(loading, (isLoading, wasLoading) => {
  if (wasLoading && !isLoading) {
    nextTick(() => document.querySelector('.task-list')?.scrollTo({ top: 0 }))
  }
})

// 计数口径：在当前「状态」筛选下统计各来源的任务数，与下方列表完全一致；
// 「全部」tab 的数字 = 两个来源之和 = 当前状态下列表总行数。
const sourceTabs = computed(() => {
  const scope = allTasks.value.filter(item => matchesStatusOrSearch(item) && matchesTaskSearch(item, searchKeyword.value))
  return [
    { key: 'all', label: '全部', count: countsSyncing.value ? '—' : scope.length },
    { key: 'homework', label: '学生作业', count: countsSyncing.value ? '—' : scope.filter(item => item.source === 'homework').length },
    { key: 'retry', label: '错题重练', count: countsSyncing.value ? '—' : scope.filter(item => item.source === 'retry').length }
  ]
})
const statusTabs = [
  { key: 'active', label: '待处理' },
  { key: 'issued', label: '待学生作答' },
  { key: 'failed', label: '识别异常' },
  { key: 'all', label: '全部' },
  { key: 'completed', label: '已完成' },
  { key: 'unjudged', label: '已完成有待定' }
]

// 本页任务分布：4 chip 点击切换 statusFilter（替代原 KpiStrip 4 KPI 行）
// 视觉比 KpiStrip 轻 50%：单行、1px border-light 框、active 用 primary-soft 背景
const taskDistribution = computed(() => [
  {
    key: 'pending',
    label: '待人工复核',
    count: countsSyncing.value ? '—' : pendingCount.value,
    tone: 'default',
    active: statusFilter.value === 'active' && sourceFilter.value === 'all',
    action: () => { statusFilter.value = 'active'; if (sourceFilter.value === 'retry') sourceFilter.value = 'all' }
  },
  {
    key: 'failed',
    label: '识别异常',
    count: countsSyncing.value ? '—' : failedCount.value,
    tone: 'danger',
    active: statusFilter.value === 'failed',
    action: () => { statusFilter.value = 'failed' }
  },
  {
    key: 'unjudged',
    label: '已完成有待定',
    count: countsSyncing.value ? '—' : completedUnjudgedCount.value,
    tone: 'warning',
    active: statusFilter.value === 'unjudged',
    action: () => { statusFilter.value = 'unjudged'; sourceFilter.value = 'all' }
  },
  {
    key: 'retry',
    label: '重练待验证',
    count: countsSyncing.value ? '—' : retryPendingCount.value,
    tone: 'warning',
    active: sourceFilter.value === 'retry' && statusFilter.value === 'active',
    action: () => { sourceFilter.value = 'retry'; statusFilter.value = 'active' }
  },
  {
    // 「已布置·待学生作答」单列一格：这批卷不进老师的复核队列（没有答卷就没得复核），
    // 但必须让老师看得见，否则「重练待验证 24 → 1」会被误读成待办丢了。
    key: 'issued',
    label: '重练已布置',
    count: countsSyncing.value ? '—' : retryIssuedCount.value,
    tone: 'default',
    active: statusFilter.value === 'issued',
    action: () => { sourceFilter.value = 'retry'; statusFilter.value = 'issued' }
  },
  {
    key: 'completed',
    label: '本周完成',
    count: countsSyncing.value ? '—' : weekCompletedCount.value,
    tone: 'success',
    active: statusFilter.value === 'completed',
    action: () => { statusFilter.value = 'completed' }
  }
])

const hasNonDefaultFilter = computed(() =>
  !!studentId.value || sourceFilter.value !== 'all' || statusFilter.value !== 'active' || !!searchKeyword.value.trim()
)

const emptyDescription = computed(() =>
  searchPending.value
    ? '正在按关键词查找…'
    : allTasks.value.length === 0
      ? '新上传的作业和完成的重练任务会出现在这里。'
      : '当前筛选下没有匹配的任务，可以清除筛选查看更多。'
)

function clearFilters() {
  studentId.value = ''
  sourceFilter.value = 'all'
  statusFilter.value = 'active'
  searchKeyword.value = ''
  syncQuery()
}

// 只显示「9月8日」时，同一天的多个任务看起来像同一时间，7 天内补出时分。
const startOfDay = date => new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime()

const formatTime = value => {
  const parsed = new Date(value)
  if (Number.isNaN(parsed.getTime())) return '时间未知'
  const hm = `${String(parsed.getHours()).padStart(2, '0')}:${String(parsed.getMinutes()).padStart(2, '0')}`
  const today = new Date()
  if (parsed.toDateString() === today.toDateString()) return `今天 ${hm}`
  const dayDiff = Math.round((startOfDay(today) - startOfDay(parsed)) / 86400000)
  const monthDay = `${parsed.getMonth() + 1}月${parsed.getDate()}日`
  return dayDiff > 0 && dayDiff <= 7 ? `${monthDay} ${hm}` : monthDay
}

// normalizeHomeworkStatus 已收敛到 utils/pendingReviewCaliber.js（唯一实现）。
// 第 90 轮口径保留在该文件内：系统还会自己救的失败不显示成「识别异常」，
// 判据来自服务端 describeAutoRetry（经 auto_retry 字段下发），前端只翻译。
const homework = (task, student) => {
  const state = normalizeHomeworkStatus(task)
  const questionCount = Number(task.question_count_live ?? task.question_count ?? task.total_questions ?? task.total_count ?? task.result?.questionCount ?? 0)
  return {
    ...state,
    key: `homework-${student.id}-${task.id}`,
    id: task.id,
    generatedExamId: task.generated_exam_id || null,
    // 批改方式（workbook=练习册 / exam=答案库 / homework=日常作业）与所挂练习册：
    // 「改批改方式」入口据此判断当前方式；重练卷（generated_exam_id 非空）不给这个入口。
    taskType: task.task_type || 'homework',
    inDefaultWindow: task.in_default_window !== false,
    worksheetId: task.worksheet_id || null,
    studentId: student.id,
    studentName: student.name,
    studentAvatar: student.avatar || '',
    source: 'homework',
    sourceLabel: '学生作业',
    name: task.original_name || '未命名作业',
    timeLabel: task.created_at ? formatTime(task.created_at) : '学生上传',
    createdAt: task.created_at,
    imageUrl: task.image_url || '',
    questionCount,
    // ⛔ 2026-12-15：待处理 = 真正等老师定的题数（task.result.pendingCount，
    // computeTaskStats 分桶），旧实现拿整卷题数顶替误导工作量；无值不显示假数。
    // 已完成卷若还有实时未判定题，待处理数就是它（不再清零藏积压）
    // 真待确认题数优先实时 unjudged_count；缺失才退回批改快照，两者都缺为 null（保守保留在队列）
    pendingCount: task.needs_attention_count != null
      ? Number(task.needs_attention_count)
      : task.unjudged_count != null
      ? Number(task.unjudged_count)
      : (task.result?.pendingCount ?? task.pending_count ?? null),
    unjudgedCount: Number(task.unjudged_count || 0),
    wrongCount: Number(task.result?.wrongCount || task.wrong_count || 0),
    actionLabel: state.workflowStatus === 'completed'
      ? (Number(task.unjudged_count || 0) > 0 ? '处理待定题' : '查看结果')
      : state.workflowStatus === 'processing' ? '查看进度' : '进入复核',
    // 作业批改的场景口径不在本次收敛范围内，保持原有跳转行为
    canEnterReview: true,
    retryState: null,
  }
}

// 重练卷卡片：pages 是这份卷的答卷 task（同一张卷可能被交多次）。
// 三态：已确认 / 已交卷待复核 / 还没交卷。
//
// [2026-09-12 修复] 状态口径统一走 utils/retryPaperState.resolveRetryPaperState()。
// 以前这里用 pages.length 判「交没交」、reviewStore 用 exam.status 判，两套口径分叉：
// 「还没交卷」的卷在 store 里被标成待复核，老师点进批改页就是无图 + 原始作业旧判定。
// 现在两个消费方共用同一个 resolve，且**未交卷的卷不给复核入口**。
const retry = (exam, student, pages = []) => {
  const reviewState = resolveRetryPaperState(exam, pages)
  const meta = getRetryPaperStateMeta(reviewState)
  const questionCount = Number(exam.question_ids?.length || exam.total_count || 0)
  // 四桶结果（口径 = server/utils/questionResultCaliber.js，人工复核优先；
  // 与移动端「X 正确 · Y 错误 · Z 未判定」、复习课分数完全同源，前端只展示不重算）。
  const correctCount = Number(exam.correct_count || 0)
  const wrongCount = Number(exam.wrong_count || 0)
  // not_answered_count 语义=未判定且含老师排除题（questionResultCaliber）；
  // 排除题老师已拍板不用再定，待定数须扣掉，否则「已完成有待定」混入假待办。
  const unjudgedCount = Math.max(0, Number(exam.not_answered_count || 0) - Number(exam.excluded_count || 0))
  // 「已完成有待定」只认活数：结算快照待定但题目现值已全确认的卷，点进去
  // 只有完成态、无事可做（2027-01-02 截图 3 份）。后端未下发活数时退回快照。
  const actionableUnjudgedCount = exam.actionable_unjudged_count != null
    ? Number(exam.actionable_unjudged_count)
    : unjudgedCount
  // 结果可见的条件：学生已交卷、AI 不在处理中/没失败。
  // [2026-09-17 产品口径] 出结果**不等老师确认**（结算已提前到 AI 批完时）。
  const resultVisible = hasAnswerSheet(reviewState)
    && reviewState !== RETRY_PAPER_STATE.GRADING
    && reviewState !== RETRY_PAPER_STATE.FAILED
  const retryStats = resultVisible
    ? { correct: correctCount, wrong: wrongCount, unjudged: unjudgedCount,
        text: `${correctCount} 对 · ${wrongCount} 错${unjudgedCount > 0 ? ` · ${unjudgedCount} 待定` : ''}` }
    : null
  // 已交卷时展示最后一份答卷的时间：老师关心「什么时候交的」，而不是「什么时候出的卷」
  const activityAt = hasAnswerSheet(reviewState)
    ? (pages[pages.length - 1]?.created_at || exam.created_at)
    : exam.created_at
  // 待处理 = **真正等老师定的题**（AI 给不出结论的那几道）。
  // 旧实现拿整卷题数顶替，于是"1 道题待定"和"整卷没批"看起来一样，
  // 这正是「必须整卷复核完才算完」的观感来源（2026-09-17 修正）。
  const pendingConfirm = reviewState === RETRY_PAPER_STATE.PENDING_REVIEW
    || reviewState === RETRY_PAPER_STATE.PENDING_CONFIRM
  return {
    key: `retry-${student.id}-${exam.id}`,
    id: exam.id,
    // 答卷 task id 供卷号搜索命中（审计样本是 tasks 表 id，不是 exam id）
    taskIds: pages.map(page => page.id),
    inDefaultWindow: exam.in_default_window !== false,
    studentId: student.id,
    studentName: student.name,
    studentAvatar: student.avatar || '',
    source: 'retry',
    sourceLabel: '错题重练',
    name: exam.name || '未命名重练',
    timeLabel: activityAt ? formatTime(activityAt) : '来自错题池',
    createdAt: activityAt,
    imageUrl: pages[0]?.image_url || '',
    questionCount,
    // 卷面预览（只读抽屉 / 批改页空态）需要题单自行拉取题目，不污染批改用的 allQuestions
    questionIds: Array.isArray(exam.question_ids) ? exam.question_ids : [],
    // 未交卷的卷没有「待处理题」（那批题的正误属于原始作业，不是这次重练的结果）
    pendingCount: pendingConfirm && meta.canEnterReview ? actionableUnjudgedCount : 0,
    correctCount,
    // 未交卷 / AI 处理中的卷：对/错/未判定都还是**原作业的旧判定**（本卷 question_ids 复用原题行，
    // 题目的 is_correct 是当初那次作业批出来的），不是这次重练的结果 —— 一律不给数字，
    // 免得老师把「错题 18 题」当成这次重练的成绩（2026-10-09 负责人截图发现的假数字）。
    wrongCount: resultVisible ? wrongCount : null,
    unjudgedCount: actionableUnjudgedCount,
    retryStats,
    // retryState 是本卡片的权威判据；workflowStatus 只是沿用既有筛选/优先级体系
    retryState: reviewState,
    workflowStatus: RETRY_STATE_TO_WORKFLOW[reviewState],
    statusLabel: meta.statusLabel,
    tone: meta.tone,
    aiStatusLabel: meta.aiStatusLabel,
    actionLabel: actionableUnjudgedCount > 0 && reviewState === RETRY_PAPER_STATE.REVIEWED ? '处理待定题' : meta.actionLabel,
    canEnterReview: meta.canEnterReview,
  }
}

// tasks 表里带 generated_exam_id 或 task_type='wrong_retry' 的记录是「重练卷的答卷」，不是独立作业。
// 它们必须挂到对应卷下面，否则同一次重练会在列表里裂成两张卡。
// 判据已收敛到 utils/retryPaperState.js 的 isRetryPaperTask（2026-09-24），
// 与 reviewStore 的作业批改队列共用同一口径 —— 此前两处各判一套，正是漏判的根源。
const isRetryTask = isRetryPaperTask

// 没有卷可归的重练答卷（卷被删 / 跨学生）：降级成独立的错题重练卡，不能让任务凭空消失。
// 这类卡背后是**真实存在的一份答卷 task**，所以可进批改页。
const orphanRetry = (task, student) => ({
  ...homework(task, student),
  key: `retry-${student.id}-${task.id}`,
  source: 'retry',
  sourceLabel: '错题重练',
  aiStatusLabel: '等待教师验证',
  canEnterReview: true,
  retryState: null
})

// 归并：以重练卷为主线，答卷 task 只作为卷的附件（口径照搬 reviewStore.loadStudentPapers），
// 不再单独成卡。
const mergeStudentQueue = (tasks, exams, student) => {
  const pagesByExam = {}
  const cards = []
  for (const task of tasks) {
    if (!isRetryTask(task)) {
      cards.push(homework(task, student))
      continue
    }
    if (!task.generated_exam_id) {
      cards.push(orphanRetry(task, student))
      continue
    }
    ;(pagesByExam[task.generated_exam_id] = pagesByExam[task.generated_exam_id] || []).push(task)
  }
  const knownExams = new Set(exams.map(exam => exam.id))
  for (const exam of exams) {
    const pages = (pagesByExam[exam.id] || [])
      .slice()
      .sort((a, b) => new Date(a.created_at) - new Date(b.created_at))
    cards.push(retry(exam, student, pages))
  }
  for (const [examId, pages] of Object.entries(pagesByExam)) {
    if (knownExams.has(examId)) continue
    for (const task of pages) cards.push(orphanRetry(task, student))
  }
  return cards
}

const priority = { failed: 0, review: 1, retry: 2, pending: 3, processing: 4, completed: 5 }

// 批改中心任务列表并发上限：Neon 连接池 max=10，2N 并发 + 轮询很容易自我压垮。
// pLimit 实现小批量串行，保持错误隔离（单个学生失败不拖垮整批）。
const gradeTasksConcurrency = (items, limit, worker) => {
  const queue = Array.isArray(items) ? items.slice() : []
  const results = []
  let cursor = 0
  const runners = Array.from({ length: Math.max(1, Math.min(limit, queue.length || 1)) }, async () => {
    while (cursor < queue.length) {
      const idx = cursor
      cursor += 1
      try {
        results[idx] = await worker(queue[idx], idx)
      } catch (err) {
        // 调用方已在 worker 内部兜底，这里保留槽位避免顺序错乱
        results[idx] = []
      }
    }
  })
  return Promise.all(runners).then(() => results)
}

// 批改中心请求代际：过滤器快速连点、路由回写触发的二次加载可能交错返回，
// 旧数据覆盖新数据表现为“点一下卡一下、内容来回跳”。只保留最新一代结果。
let gradeLoadGeneration = 0
let gradeLoadInFlight = null
let gradeLoadInFlightScope = null

// 把一次拿全的载荷（或旧链路拼出的同形状载荷）归并成卡片列表。
// 停课收口（2026-10-17）：默认全量视图不再包含已停课学生，
// 但显式选中的停课生（深链/直接定位）仍保留，不强行隐藏正在处理的人。
let appliedQueueScope = null
function applyQueuePayload(payload, scope = studentId.value || '', cached = false) {
  appliedQueueScope = scope
  showingCachedQueue.value = cached
  students.value = payload.students || []
  const targets = studentId.value
    ? students.value.filter(student => String(student.id) === String(studentId.value))
    : searchKeyword.value.trim()
      ? students.value
      : students.value.filter(student => student.enrollment_status !== 'paused')
  const tasksByStudent = new Map()
  for (const task of payload.tasks || []) {
    const key = String(task.student_id)
    if (!tasksByStudent.has(key)) tasksByStudent.set(key, [])
    tasksByStudent.get(key).push(task)
  }
  const examsByStudent = new Map()
  for (const exam of payload.generatedExams || []) {
    const key = String(exam.student_id)
    if (!examsByStudent.has(key)) examsByStudent.set(key, [])
    examsByStudent.get(key).push(exam)
  }
  const lists = targets.map(student => mergeStudentQueue(
    tasksByStudent.get(String(student.id)) || [],
    examsByStudent.get(String(student.id)) || [],
    student
  ).map(card => ({ ...card, studentPaused: student.enrollment_status === 'paused' })))
  allTasks.value = lists.flat().sort((left, right) => {
    const statusOrder = priority[left.workflowStatus] - priority[right.workflowStatus]
    if (statusOrder) return statusOrder
    return new Date(right.createdAt || 0) - new Date(left.createdAt || 0)
  })
  hasLoaded.value = true
}

// 兜底旧链路：一次拿全接口不可用（后端还没部署到新版等）时，
// 退回逐学生拉取，页面照常能用、只是慢回旧样子，不许整页报错。
async function loadQueueLegacy(force) {
  const response = await getStudents(!force)
  const allStudents = response.data || response || []
  const targets = studentId.value
    ? allStudents.filter(student => String(student.id) === String(studentId.value))
    : allStudents.filter(student => student.enrollment_status !== 'paused')
  const perStudent = await gradeTasksConcurrency(targets, 4, async (student) => {
    const [tasks, exams] = await Promise.all([
      getTasksByStudent(student.id, !force).catch(() => []),
      getGeneratedExamsByStudent(student.id, !force).catch(() => [])
    ])
    return { tasks: tasks || [], exams: exams || [] }
  })
  return {
    students: allStudents,
    tasks: perStudent.flatMap(item => item.tasks),
    generatedExams: perStudent.flatMap(item => item.exams),
  }
}

async function loadData({ force = false } = {}) {
  // 同一时刻只跑一份全量加载；并发进入直接复用在途 Promise，避免 N 倍压库。
  // 但加载中切了学生：在途那份是旧范围，不能吞掉新范围——排队等它结束再按新范围拉。
  const searchKw = searchKeyword.value.trim()
  if (gradeLoadInFlight) {
    if (gradeLoadInFlightScope === `${studentId.value || ''}|${searchKw}`) return gradeLoadInFlight
    return gradeLoadInFlight.then(() => loadData({ force }))
  }
  const generation = ++gradeLoadGeneration
  loading.value = true
  loadError.value = ''
  // 秒开：首次进入先用上次的列表垫屏（数字可能旧一瞬间，队列行会写
  // 「正在刷新…」），真数据回来立刻替换；手动刷新时列表本来就在，不垫。
  // 切学生属于换范围：有该范围的垫屏就先垫，没有就清掉旧范围列表——
  // 不许把「全部学生」的列表顶在某个学生名下等刷新。
  const scope = studentId.value || ''
  if (scope !== appliedQueueScope) {
    let cached = peekGradeCenterQueue(studentId.value)
    if (!cached && scope) {
      const allCached = peekGradeCenterQueue('')
      const stu = allCached?.students?.find(item => String(item.id) === scope)
      if (stu && stu.enrollment_status !== 'paused') cached = allCached
    }
    if (cached) {
      applyQueuePayload(cached, scope, true)
    } else if (hasLoaded.value) {
      allTasks.value = []
      hasLoaded.value = false
      showingCachedQueue.value = false
      appliedQueueScope = scope
    }
  }
  gradeLoadInFlightScope = `${scope}|${searchKw}`
  gradeLoadInFlight = (async () => {
    try {
      let payload
      try {
        // 一次拿全：1 个请求替代旧链路三十多个逐学生请求（2026-12-24 提速）。
        payload = await getGradeCenterQueue(studentId.value, searchKw)
      } catch (queueError) {
        payload = await loadQueueLegacy(force)
      }
      if (generation !== gradeLoadGeneration) return
      applyQueuePayload(payload, scope)
      appliedSearchKeyword.value = searchKw
      // 不 await：摘要刷慢/失败不拖列表渲染；服务端 summaryCache 10s TTL 兜住频率。
      noti.fetchSummary()
    } catch (error) {
      if (generation !== gradeLoadGeneration) return
      if (hasLoaded.value) {
        showingCachedQueue.value = false
        // 已有列表（秒开垫屏或上一轮数据）：刷新失败只提示，不清空列表。
        ElMessage.warning('刷新失败，列表还是上次的数据，稍后再点刷新')
      } else {
        loadError.value = humanizeError(error?.message, { entity: '任务列表' })
        allTasks.value = []
      }
    } finally {
      if (generation === gradeLoadGeneration) {
        loading.value = false
        gradeLoadInFlight = null
        gradeLoadInFlightScope = null
      }
    }
  })()
  return gradeLoadInFlight
}

function syncQuery({ reload = true } = {}) {
  // 本次同步已带上当前关键词，待触发的搜索防抖重拉作废，免得同范围拉两遍
  // （清筛选/切筛选时关键词刚变、防抖还没到点，旧口径会重复全量加载）。
  clearTimeout(searchReloadTimer)
  searchDebouncePending.value = false
  const query = {}
  if (studentId.value) query.studentId = studentId.value
  if (sourceFilter.value !== 'all') query.source = sourceFilter.value
  if (statusFilter.value !== 'active') query.status = statusFilter.value
  if (searchKeyword.value.trim()) query.q = searchKeyword.value.trim()
  // 路由回写本身会再次触发筛选 watch；先比对避免“一次点击、两次全量加载”。
  const current = route.query || {}
  const same =
    String(current.studentId || '') === String(query.studentId || '') &&
    String(current.source || 'all') === String(query.source || 'all') &&
    String(current.status || 'active') === String(query.status || 'active') &&
    String(current.q || '') === String(query.q || '')
  if (!same) {
    router.replace({ path: '/grade', query })
  }
  // studentId 变化必须重拉；纯来源/状态变化只是本地过滤，不再打后端。
  if (reload) loadData()
}

function selectTask(task) {
  selectedTask.value = task
}

// 打开任务。
// 重练卷分流：学生还没交卷 / AI 还在跑的卷**不进批改工作区** ——
// 那里没有可复核的内容，中间栏也没有答卷图，进去只会看到「图片加载失败」
// 加一屏属于原始作业的旧判定（2026-09-12 事故）。这类卷改为打开只读卷面预览。
function openTask(task) {
  if (!task) return
  selectedTask.value = task
  if (task.source === 'retry' && task.canEnterReview === false) {
    openPaperPreview(task)
    return
  }
  showToast(`已${task.actionLabel}`)
  // 待复核入口默认对准「待处理」页签（2026-10-15 修复「PC 后台待复核引导到的批改页默认对准全部」）：
  // 只给真正待复核的卷带 focus=todo，已复核完/失败的卷不带，避免落到空列表。
  const focusTodo = (isPendingReviewItem(task) || Number(task.pendingCount || 0) > 0 || Number(task.unjudgedCount || 0) > 0) ? 'todo' : undefined
  router.push({ path: '/grade/task', query: { studentId: task.studentId, taskId: task.id, source: task.source, focus: focusTodo } })
}

// 重新处理失败作业（2026-09-13 事故修复）：
// 失败任务进复核页没有可复核内容（中间栏无答卷图，只会看到「图片加载失败」），
// 而唯一的重试入口在复核页顶栏 → 老师实际点不到，作业永久卡在「识别异常」。
// 这里在任务摘要区直接给入口：调 POST /api/tasks/:id/retry 重新入队，
// 无需进入复核页。后端会重置 retry_count / last_error，绕过自动恢复的黑名单。
const retryingTaskKey = ref(null)
async function handleRetryTask(task) {
  if (!task?.id) return
  retryingTaskKey.value = task.key
  try {
    // 第 90 轮：服务端可能回「这份作业正在处理中，不用重复提交」（自动重试已经排上了）。
    // 照实显示服务端的话，别一律报"已重新提交" —— 那会让老师以为这一下点出了效果。
    const res = await retryTask(task.id)
    ElMessage.success(res?.message || '已重新提交处理队列，稍后刷新即可看到结果')
    await loadData()
  } catch (err) {
    console.error('[GradeCenter] 重新处理失败:', err)
    ElMessage.error('重新处理失败: ' + (err.message || '未知错误'))
  } finally {
    retryingTaskKey.value = null
  }
}

// 改批改方式：上传时选错（典型是选了练习册、但这份卷根本不是该册的）→ 按新方式重批。
// 只对普通作业开放：重练卷的题目行共用原作业，后端直接拒绝（code=blocked_retry_paper）。
// 转换会清空现有题目/判题/错题并重跑，影响面由对话框先 dryRun 预演给老师看。
const convertRouteVisible = ref(false)
const convertRouteTask = ref(null)
// 功能开关（高危操作，当前关闭）：按钮置灰不可点，对话框与 API 层各有一道闸。
const routeConvertEnabled = TASK_ROUTE_CONVERT_ENABLED
const routeConvertDisabledHint = TASK_ROUTE_CONVERT_DISABLED_HINT
function canConvertRoute(task) {
  return !!task?.id && task.source === 'homework' && !task.generatedExamId
}
function openConvertRoute(task) {
  if (!routeConvertEnabled) return
  convertRouteTask.value = task
  convertRouteVisible.value = true
}
async function handleRouteConverted() {
  convertRouteVisible.value = false
  await loadData()
}

// 只读「重练卷卷面预览」抽屉：给老师看打印出去的那张卷，不含任何复核操作。
const previewTask = ref(null)
function openPaperPreview(task) {
  previewTask.value = task
}
function closePaperPreview() {
  previewTask.value = null
}
const printingTaskKey = ref('')
function canPrintRetryPaper(task) {
  return !!task?.id && task.source === 'retry' && Array.isArray(task.questionIds) && task.questionIds.length > 0
}
async function printRetryPaper(task) {
  if (!canPrintRetryPaper(task) || printingTaskKey.value) return
  printingTaskKey.value = task.key
  try {
    await exportWrongBookPDF({
      studentId: task.studentId,
      studentName: task.studentName || '学生',
      questionIds: task.questionIds,
      title: `${task.studentName || '学生'} - ${task.name}`,
      showAnswers: false,
      qrContent: buildRetryTaskUrl(task.id)
    })
  } catch (e) {
    ElMessage.error('打印卷面失败: ' + (e.message || '未知错误'))
  } finally {
    printingTaskKey.value = ''
  }
}

// ── 补传答卷（2026-11-04）：待学生作答的重练卷，老师在电脑上直接交 ──
// 为什么在 PC 上做：扫码链路是「pages.dev 页面 + onrender API」两跳境外网络，
// 上传中断时页面会被切走/请求会被中止，服务端连一行 tasks 都不留，
// 事后只能看到卷停在「等待学生作答」（2026-11-03 五份卷实况）。
// 这条通道打的是本机后端（工作台 dev/preview 的 /api 同源），不依赖上面任何一跳。
// ⛔ 上传/关联都走移动端同一套实现（taskService.uploadRetryAnswer + linkRetryTask），
//    卷「有没有交卷」的判据仍是 tasks.generated_exam_id，这里不新增第二套状态。
// [2026-11-04 补交口径] 负责人拍板「支持补交 + 自动对账翻案」：已出结果（reviewed /
// pending_confirm / pending_review）的卷同样给「补交答卷」入口，只剩 AI 批改中不让
// 重复交卷。worker 补交守卫（未对位且有旧判定的题保留旧结果）+ 结算对账翻案保证
// 只判新页面、自动更正上次误判，不会污染数据。孤儿答卷卡（retryState=null，卷已删）
// 不给入口 —— 没有卷可挂。
const retryAnswerInput = ref(null)
const retryAnswerTarget = ref(null)
const retryAnswerUploading = ref(false)

function canUploadRetryAnswer(task) {
  return !!task?.id && task.source === 'retry'
    && task.retryState != null && task.retryState !== RETRY_PAPER_STATE.GRADING
}

function pickRetryAnswer(task) {
  if (!canUploadRetryAnswer(task) || retryAnswerUploading.value) return
  retryAnswerTarget.value = task
  retryAnswerInput.value?.click()
}

async function onRetryAnswerPicked(event) {
  const input = event?.target
  const files = Array.from(input?.files || [])
  if (input) input.value = '' // 允许同一批照片再次选择（重试路径）
  const task = retryAnswerTarget.value
  retryAnswerTarget.value = null
  if (!files.length || !task) return

  retryAnswerUploading.value = true
  try {
    // generatedExamId 随表单下发 ⇒ 服务端建 task 时即写入 generated_exam_id，
    // 后面的 link 只负责同步 retry_task_id / status（与扫码页完全同序）。
    const res = await taskService.uploadRetryAnswer(task.id, files)
    const created = (res?.tasks || []).filter((t) => !t.error)
    if (created.length === 0) {
      const firstError = (res?.tasks || []).find((t) => t.error)?.message
      throw new Error(firstError || '上传失败，请检查照片后重试')
    }
    await linkRetryTask(task.id, created[0].id)
    // 卷列表缓存里没有这份答卷，不失效的话卡片会继续显示「待学生作答」（最长 10 分钟）
    invalidateCache('generated', task.studentId)
    invalidateCache('summary')
    ElMessage.success(`已上传 ${files.length} 页答卷，AI 开始批改`)
    await loadData({ force: true })
  } catch (err) {
    console.error('[GradeCenter] 补传答卷失败:', err)
    ElMessage.error('上传答卷失败: ' + (err.message || '未知错误'))
  } finally {
    retryAnswerUploading.value = false
  }
}

function showToast(message) {
  confirmToast.value = message
  if (toastTimer) clearTimeout(toastTimer)
  toastTimer = setTimeout(() => { confirmToast.value = '' }, 800)
}

function focusTaskRelative(task, dir) {
  const idx = visibleTasks.value.findIndex(t => t.key === task.key)
  if (idx < 0) return
  const next = visibleTasks.value[idx + dir]
  if (next) {
    nextTick(() => {
      const el = document.querySelector(`[data-task-key="${next.key}"]`)
      el && el.focus()
    })
  }
}

function focusTaskPrev(task) { focusTaskRelative(task, -1) }
function focusTaskNext(task) { focusTaskRelative(task, 1) }

// 列表行无障碍说明要如实告诉老师 Enter 会发生什么。
// 未交卷的重练卷不再「进入批改」，而是打开只读卷面预览。
function taskAriaLabel(task) {
  const enter = task.source === 'retry' && task.canEnterReview === false ? '按 Enter 查看重练卷' : '按 Enter 进入批改'
  return `${task.studentName} · ${task.name} · ${task.statusLabel}，${enter}`
}

function flowSteps(task) {
  const isRetry = task.source === 'retry'
  const processing = task.workflowStatus === 'processing'
  const failed = task.workflowStatus === 'failed'
  // 'retry' 是「卷还没交」，学生那边还没开始，不该显示成老师在等待
  const awaitingStudent = task.workflowStatus === 'retry'
  const awaitingReview = ['review', 'pending'].includes(task.workflowStatus)
  const completed = task.workflowStatus === 'completed'

  // 重练卷还没交卷：流程停在「等待学生作答」。
  // 不能复用下面的模板 —— 那会把「出卷时间」写成「上传完成」，让老师以为学生已经交了。
  if (isRetry && task.retryState === RETRY_PAPER_STATE.ISSUED) {
    return [
      { label: '重练卷已布置', note: task.timeLabel, state: 'done' },
      { label: '等待学生作答', note: '学生扫码提交答卷后自动开始', state: 'active' },
      { label: '教师复核', note: '尚未开始', state: 'pending' }
    ]
  }

  return [
    { label: '上传完成', note: task.timeLabel, state: 'done' },
    {
      label: 'AI 识别与判题',
      note: failed ? '处理出现异常' : processing ? '正在进行' : '已生成结果',
      state: failed ? 'error' : processing ? 'active' : 'done'
    },
    {
      label: isRetry ? '重练验证' : '教师复核',
      note: completed ? '已确认' : awaitingStudent ? '等待学生作答' : awaitingReview ? '等待处理' : '尚未开始',
      state: completed ? 'done' : awaitingStudent ? 'pending' : awaitingReview ? 'active' : 'pending'
    }
  ]
}

watch(visibleTasks, tasks => {
  if (!tasks.some(task => task.key === selectedTask.value?.key)) {
    selectedTask.value = tasks[0] || null
  }
}, { immediate: true })

watch([sourceFilter, statusFilter, studentId], () => {
  if (!loading.value) syncQuery()
})

onMounted(loadData)
</script>

<style scoped>
.grade-workbench { display: flex; min-height: 100%; flex-direction: column; }

/* ── 本页任务分布 chip row（替代原 KpiStrip 4 KPI 行） ──
   视觉比 KpiStrip 轻 50%：单行 + 1px border-light 框 + 36px min-height，
   active 用 primary-soft 背景，跟 Element Plus 按钮语言一致。
   chip 行高 36px 是 task-distribution 的项目级约定。 */
.task-distribution {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: var(--wb-space-2);
  margin-bottom: var(--wb-space-3);
}

.task-distribution__chip {
  display: inline-flex;
  align-items: baseline;
  gap: var(--wb-space-2);
  /* min-height 36px 是 task-distribution chip 的项目级约定，区别于 --wb-row-min-height: 56px 的 list row。 */
  min-height: 36px;
  padding: var(--wb-space-2) var(--wb-space-3);
  color: var(--wb-text-secondary);
  font: inherit;
  background: var(--wb-bg-card);
  border: 1px solid var(--wb-border-light);
  border-radius: var(--wb-radius-md);
  cursor: pointer;
  transition: background var(--wb-motion-fast) var(--wb-motion-ease),
              border-color var(--wb-motion-fast) var(--wb-motion-ease),
              color var(--wb-motion-fast) var(--wb-motion-ease);
}
.task-distribution__chip:hover {
  background: var(--wb-bg-hover);
  border-color: var(--wb-border);
}
.task-distribution__chip:focus-visible {
  outline: 2px solid var(--wb-primary);
  outline-offset: 2px;
}
.task-distribution__chip strong {
  color: var(--wb-text);
  font-size: var(--wb-fs-card-title);
  font-weight: var(--wb-fw-bold);
  font-variant-numeric: tabular-nums;
  line-height: var(--wb-lh-tight);
}
.task-distribution__chip span {
  font-size: var(--wb-fs-meta);
  font-weight: var(--wb-fw-regular);
}
.task-distribution__chip.is-danger strong { color: var(--wb-status-danger-fg); }
.task-distribution__chip.is-warning strong { color: var(--wb-status-warning-fg); }
.task-distribution__chip.is-success strong { color: var(--wb-status-success-fg); }

/* active 状态统一用 primary 色（覆盖各 tone 的 strong 颜色），与 Element Plus tab 行为一致。
   chip 元素无直接 text，故不在此处设 color（strong/span 已覆盖）。 */
.task-distribution__chip.is-active {
  background: var(--wb-primary-soft);
  border-color: var(--wb-primary);
}
.task-distribution__chip.is-active strong,
.task-distribution__chip.is-active span {
  color: var(--wb-primary);
}

@media (prefers-reduced-motion: reduce) {
  .task-distribution__chip { transition: none !important; }
}
.skip-link {
  position: absolute;
  top: -40px;
  left: 16px;
  z-index: 100;
  padding: 8px 12px;
  background: var(--wb-primary);
  color: var(--wb-text-inverse);
  border-radius: var(--wb-radius-sm);
  text-decoration: none;
  transition: top var(--wb-motion-fast) var(--wb-motion-ease);
}
.skip-link:focus { top: 8px; }

.task-filters { margin-bottom: var(--wb-space-3); }
.queue-title {
  color: var(--wb-text);
  font-size: var(--wb-fs-body);
  font-weight: var(--wb-fw-semibold);
  white-space: nowrap;
}
.student-filter { width: 160px; }
.task-search {
  width: 200px;
  min-height: 32px;
  padding: 0 var(--wb-space-2);
  color: var(--wb-text);
  font-size: var(--wb-fs-meta);
  background: var(--wb-bg-elevated);
  border: 1px solid var(--wb-border, transparent);
  border-radius: var(--wb-radius-sm);
}
.filter-group { display: flex; align-items: center; gap: var(--wb-space-2); }
.filter-group__label {
  color: var(--wb-text-secondary);
  font-size: var(--wb-fs-meta);
  white-space: nowrap;
}
.segment-control {
  display: flex;
  gap: 2px;
  padding: 3px;
  background: var(--wb-bg-elevated);
  border-radius: var(--wb-radius-sm);
}
.segment-control button {
  min-height: 28px;
  padding: 0 var(--wb-space-2);
  color: var(--wb-text-secondary);
  font-size: var(--wb-fs-meta);
  background: transparent;
  border: 0;
  border-radius: 6px;
  cursor: pointer;
}
.segment-control button:hover { color: var(--wb-text); }
.segment-control button.active {
  color: var(--wb-primary);
  font-weight: var(--wb-fw-semibold);
  background: #fff;
  box-shadow: 0 1px 3px rgba(15, 23, 42, .08);
}
.segment-control button span {
  margin-left: var(--wb-space-1);
  color: var(--wb-text-secondary);
  font-size: 10px;
}

.workspace-grid {
  display: grid;
  grid-template-columns: minmax(520px, 1.28fr) minmax(360px, .72fr);
  /* B1 优化：双栏共享外框，去掉 gap 用 1px border 分隔，视觉上属同一个批改工作区 */
  gap: 0;
  min-height: 0;
  flex: 1;
  background: var(--wb-bg-card);
  border: 1px solid var(--wb-border);
  border-radius: var(--wb-radius-panel);
  overflow: hidden;
}
.task-queue, .task-inspector { min-height: 520px; overflow: hidden; }
/* B1：内部 ContentCard 取消自己的 border / 圆角 / 背景，融入共享外框。
   注意：.task-queue 自身就是 ContentCard 的 root 元素，:deep() 无法匹配自身；
   Vue scoped CSS 子组件 root 优先级更高，这里用 !important 覆盖 ContentCard 的内部样式。 */
.workspace-grid .task-queue,
.workspace-grid .task-inspector {
  border: 0 !important;
  border-radius: 0 !important;
  background: transparent !important;
}
/* B1：左右两栏中间 1px 分隔线 */
.workspace-grid .task-queue {
  border-right: 1px solid var(--wb-border-light) !important;
}
.task-queue :deep(.body), .task-inspector :deep(.body) {
  height: calc(100% - 69px);
  min-height: 0;
}

.task-list {
  margin: 0;
  padding: 0;
  list-style: none;
  height: 100%;
  /* 高度交给右栏等高 + 页面滚动：硬写 610px 会让 20 名学生几十份卷只能看到十来行，
     且窗口变高后下方留下大片空白。60vh 保底，再由父容器 height:100% 撑满。 */
  max-height: max(610px, 60vh);
  overflow-y: auto;
  overscroll-behavior: contain;
}
.task-item {
  display: grid;
  grid-template-columns: 42px minmax(0, 1fr) auto;
  align-items: center;
  gap: var(--wb-space-3);
  min-height: 60px;
  padding: var(--wb-space-2) var(--wb-space-4);
  box-sizing: border-box;
  border-bottom: 1px solid var(--wb-border-light);
  cursor: pointer;
  outline: none;
  transition: background var(--wb-motion-fast) var(--wb-motion-ease);
}
.task-item:last-child { border-bottom: 0; }
.task-item:hover { background: var(--wb-bg-elevated); }

/* 分批渲染的「加载更多」：贴着列表底部，不抢任务行的视觉权重 */
.task-more {
  display: flex;
  justify-content: center;
  padding: var(--wb-space-3) var(--wb-space-4);
  border-top: 1px solid var(--wb-border-light);
  background: var(--wb-bg-card);
}
.task-more__rest {
  margin-left: var(--wb-space-1);
  color: var(--wb-text-tertiary);
  font-weight: var(--wb-fw-regular);
}
.task-item.active {
  background: var(--wb-primary-mist);
  box-shadow: inset 3px 0 var(--wb-primary);
}
.task-item:focus-visible { box-shadow: inset 0 0 0 2px var(--wb-primary); }
.task-item :deep(.el-avatar) {
  color: var(--wb-primary);
  font-weight: var(--wb-fw-semibold);
  background: var(--wb-primary-soft);
}

/* 任务行左侧：试卷首页小图（底下垫学生头像做兜底）。
   盒子按 A4 竖版比例，object-position 取顶部 —— 卷头（标题/姓名）比卷尾更好认。 */
.task-lead {
  position: relative;
  display: block;
  width: 42px;
  height: 56px;
}
.task-lead__avatar {
  position: absolute;
  top: 50%;
  left: 50%;
  transform: translate(-50%, -50%);
}
.task-lead__thumb {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  object-fit: cover;
  object-position: top;
  border: 0.5px solid var(--wb-border-light);
  border-radius: 6px;
  background: var(--wb-bg-elevated);
}
.task-lead__thumb.is-broken { display: none; }

.task-copy { min-width: 0; }
.task-primary { display: flex; align-items: center; gap: var(--wb-space-2); }
.task-primary strong {
  color: var(--wb-text);
  font-size: var(--wb-fs-body);
  font-weight: var(--wb-fw-semibold);
}
.task-type {
  padding: 2px 6px;
  color: var(--wb-text-secondary);
  font-size: 10px;
  background: var(--wb-bg-hover);
  border-radius: 4px;
}
.task-name {
  margin-top: var(--wb-space-1);
  overflow: hidden;
  color: var(--wb-text-secondary);
  font-size: var(--wb-fs-meta);
  text-overflow: ellipsis;
  white-space: nowrap;
}
.task-meta {
  display: flex;
  gap: var(--wb-space-2);
  margin-top: var(--wb-space-1);
  color: var(--wb-text-secondary);
  font-size: var(--wb-fs-meta);
}
/* 重练卷的批改结果（对/错/待定）：比时间、题数更重要的信息，用正文色压过同行的次要文字 */
.task-result {
  color: var(--wb-text-primary, var(--wb-text-secondary));
  font-variant-numeric: tabular-nums;
}
.task-state { display: flex; align-items: center; }

.loading-state, .error-state {
  display: flex;
  align-items: center;
  justify-content: center;
  min-height: 360px;
  padding: 32px;
  box-sizing: border-box;
  flex-direction: column;
  gap: var(--wb-space-2);
  font-size: var(--wb-fs-meta);
  text-align: center;
}

/* loading 中性风格 */
.loading-state { color: var(--wb-text-secondary); }
.loading-state > .el-icon { color: var(--wb-primary); font-size: 30px; }

/* B4 优化：复用 InlineAlert danger tone 的 token，视觉与跨页面的 InlineAlert 危险态一致 */
.error-state {
  background: var(--wb-status-danger-bg);
  border: 1px solid rgba(220, 38, 38, 0.16);
  border-radius: var(--wb-radius-md);
  color: var(--wb-text);
}
.error-state > .el-icon { color: var(--wb-status-danger-fg); font-size: 30px; }
.error-state strong {
  color: var(--wb-text);
  font-size: var(--wb-fs-body);
  font-weight: var(--wb-fw-semibold);
}
.error-state > span {
  color: var(--wb-text-secondary);
}
.error-state__actions {
  display: flex;
  gap: var(--wb-space-2);
  margin-top: var(--wb-space-2);
}

.preview-content { padding: var(--wb-space-4); }
.preview-heading {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: var(--wb-space-3);
}
.preview-student {
  color: var(--wb-primary);
  font-size: var(--wb-fs-meta);
  font-weight: var(--wb-fw-semibold);
}
.preview-heading h2 {
  margin: var(--wb-space-1) 0 0;
  overflow: hidden;
  color: var(--wb-text);
  font-size: var(--wb-fs-card-title);
  font-weight: var(--wb-fw-semibold);
  text-overflow: ellipsis;
  white-space: nowrap;
}
.ai-flow { display: grid; gap: 0; margin-top: var(--wb-space-4); }
.flow-step {
  position: relative;
  display: grid;
  grid-template-columns: 22px 1fr;
  gap: var(--wb-space-2);
  min-height: 48px;
  color: var(--wb-text-tertiary);
}
.flow-step:not(:last-child)::after {
  position: absolute;
  top: 20px;
  bottom: 0;
  left: 9px;
  width: 1px;
  content: '';
  background: var(--wb-border);
}
.flow-dot {
  position: relative;
  z-index: 1;
  display: grid;
  width: 19px;
  height: 19px;
  place-items: center;
  box-sizing: border-box;
  background: #fff;
  border: 1px solid var(--wb-border);
  border-radius: 50%;
}
.flow-dot .el-icon { font-size: 10px; }
.flow-step strong, .flow-step small { display: block; }
.flow-step strong { color: var(--wb-text-secondary); font-size: var(--wb-fs-meta); }
.flow-step small { margin-top: 3px; font-size: 10px; }
.flow-step.is-done .flow-dot { color: #fff; background: var(--wb-success); border-color: var(--wb-success); }
.flow-step.is-active .flow-dot { background: var(--wb-primary-soft); border: 5px solid var(--wb-primary); }
.flow-step.is-active strong { color: var(--wb-primary); }
.flow-step.is-error .flow-dot { background: var(--wb-danger); border-color: var(--wb-danger); }
.flow-step.is-error strong { color: var(--wb-danger); }

.preview-stats {
  /* B3 优化：去除上下 border，让 AI 流程 → MiniStat → Primary Action 形成连续信息层级 */
  margin: var(--wb-space-4) 0 0;
  padding: var(--wb-space-3) 0 0;
}

.preview-actions {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: var(--wb-space-2);
  margin-top: var(--wb-space-4);
}

/* B5：移动端 sticky Primary CTA · PC 默认隐藏，移动端浮动在 wb-page 底部 */
.preview-sticky-cta { display: none; }

/* ── 重练卷只读卷面预览抽屉 ──
   仅在重练卷不可批改（未交卷 / AI 处理中）时打开，替代原来「点进去批改页」的死角路径 */
.paper-preview-drawer { padding-bottom: 24px; }
.paper-preview-drawer :deep(.el-drawer__body) { padding-top: 12px; }

.confirm-toast {
  position: fixed;
  top: 24px;
  left: 50%;
  transform: translateX(-50%);
  z-index: 200;
  display: inline-flex;
  align-items: center;
  gap: var(--wb-space-2);
  padding: 8px 16px;
  background: var(--wb-text);
  color: var(--wb-text-inverse);
  font-size: var(--wb-fs-body);
  border-radius: var(--wb-radius-md);
  box-shadow: var(--wb-elev-overlay);
}
.confirm-toast .el-icon { font-size: 16px; color: var(--wb-success); }
.toast-enter-from, .toast-leave-to { opacity: 0; transform: translateX(-50%) translateY(-8px); }
.toast-enter-active, .toast-leave-active {
  transition: opacity var(--wb-motion-base) var(--wb-motion-ease), transform var(--wb-motion-base) var(--wb-motion-ease);
}

@media (min-width: 1281px) and (max-width: 1520px) {
  .task-queue, .task-inspector { min-height: 560px; }
}
@media (min-width: 1521px) {
  .workspace-grid { grid-template-columns: minmax(620px, 1.32fr) minmax(420px, .68fr); }
  .task-queue, .task-inspector { min-height: 600px; }
}
@media (max-width: 1080px) {
  .workspace-grid { grid-template-columns: 1fr; }
  .task-inspector { min-height: auto; }
  .task-inspector :deep(.body) { height: auto; }
  /* B5：移动端双栏堆叠，preview-actions 内 Primary 隐藏，由 sticky CTA 接管 */
  .preview-actions { display: none; }
  .preview-sticky-cta {
    position: sticky;
    bottom: var(--wb-space-3);
    display: flex;
    justify-content: center;
    padding: var(--wb-space-3) var(--wb-space-3) var(--wb-space-2);
    background: var(--wb-bg);
    z-index: 5;
  }
}
@media (max-width: 720px) {
  .grade-center { padding: 20px 16px 32px; }
  .workspace-grid { display: block; }
  .task-inspector { margin-top: var(--wb-space-3); }
  .task-item {
    grid-template-columns: 38px minmax(0, 1fr);
    min-height: 64px;
  }
  .task-lead {
    width: 38px;
    height: 50px;
  }
  .task-state {
    grid-column: 2;
    align-items: center;
    justify-content: flex-end;
    flex-direction: row;
  }
}
@media (prefers-reduced-motion: reduce) {
  .task-item, .skip-link, .confirm-toast, .segment-control button { transition: none !important; }
  .toast-enter-active, .toast-leave-active { transition: none !important; }
}

@media (max-width: 760px) {
  .task-distribution { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 8px; }
  .task-distribution__chip { flex-direction: column; align-items: center; justify-content: center; gap: 2px; min-height: 56px; padding: 8px 4px; text-align: center; }
  .task-distribution__chip span { font-size: 11px; white-space: nowrap; }
  .roster-line { font-size: 12px; line-height: 1.6; }
  .filter-group { width: 100%; }
  .filter-group__label { flex: 0 0 32px; }
  .segment-control { flex: 1; overflow-x: auto; -webkit-overflow-scrolling: touch; }
  .segment-control button { flex: 0 0 auto; min-height: 40px; padding: 0 12px; white-space: nowrap; font-size: 13px; }
}

</style>
