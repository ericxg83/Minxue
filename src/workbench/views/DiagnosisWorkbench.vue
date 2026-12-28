<template>
  <div class="diagnosis wb-page">
    <div class="wb-page__inner">
      <PageHeader
        eyebrow="整卷拆段诊断"
        title="诊断工作台"
        description="真卷拆 3 段做完找弱项：段间不讲评，只看进度；做完一段整卷再看红黄灯定强攻。"
      >
        <template #actions>
          <ActionButton variant="secondary" :loading="loadingBase" @click="loadAll">刷新</ActionButton>
        </template>
      </PageHeader>

      <el-alert
        v-if="statusError"
        class="diag-alert"
        type="warning"
        :closable="false"
        show-icon
        :title="`诊断状态没加载出来：${statusError}`"
        description="后端诊断接口可能还没就绪。页面其他区可以先看，接口通了点右上角「刷新」。"
      />

      <!-- 1. 顶部状态区：三个开关，先预览影响数量，确认后才执行 -->
      <ContentCard title="先换打法：三个开关" description="点任何一个都会先算给你看会影响多少，确认后才真的执行，不会一点就生效。">
        <div class="switch-grid">
          <div class="switch-item">
            <div class="switch-item__head">
              <strong>每日 6 题复习计划</strong>
              <StatusTag :tone="switches.dailyReviewStopped ? 'success' : 'warning'">
                {{ switches.dailyReviewStopped ? '已停' : '还在跑' }}
              </StatusTag>
            </div>
            <p>停掉后不再每天生成 6 题小卷，改走整卷拆段诊断。</p>
            <ActionButton
              variant="danger"
              :disabled="switches.dailyReviewStopped"
              :loading="switchBusy === 'stop-daily-review'"
              @click="runSwitch('stop-daily-review', '停每日 6 题计划')"
            >停每日计划</ActionButton>
          </div>

          <div class="switch-item">
            <div class="switch-item__head">
              <strong>旧错题池</strong>
              <StatusTag :tone="switches.oldPoolFrozen ? 'success' : 'warning'">
                {{ switches.oldPoolFrozen ? '已冻结' : '还没冻结' }}
              </StatusTag>
            </div>
            <p>冻结后旧错题只作后台对照（算红黄灯频次），不再拿来出每日卷。</p>
            <ActionButton
              variant="danger"
              :disabled="switches.oldPoolFrozen"
              :loading="switchBusy === 'freeze-old-pool'"
              @click="runSwitch('freeze-old-pool', '冻结旧错题池')"
            >冻结旧池</ActionButton>
          </div>

          <div class="switch-item">
            <div class="switch-item__head">
              <strong>停滞的复习卷队列</strong>
              <StatusTag tone="neutral">清队列不删数据</StatusTag>
            </div>
            <p>把停滞没做的每日复习卷任务清出队列，学生数据和错题记录都保留。</p>
            <ActionButton
              variant="danger"
              :loading="switchBusy === 'clear-stalled-queue'"
              @click="runSwitch('clear-stalled-queue', '清停滞队列')"
            >清停滞队列</ActionButton>
          </div>
        </div>
        <p v-if="plans.length" class="diag-note">已有诊断计划 {{ plans.length }} 个。</p>
      </ContentCard>

      <!-- 2. 建诊断计划 -->
      <ContentCard
        class="diag-card"
        title="建诊断计划：整卷拆 3 段"
        description="选学生和一套真卷题集，按原卷顺序拆成 3 段，生成带二维码的卷子链接，打印后扫码批改。"
      >
        <div class="form-grid">
          <label class="field field--wide">
            <span>学生（可多选）</span>
            <el-select
              v-model="planForm.studentIds"
              multiple
              filterable
              collapse-tags
              collapse-tags-tooltip
              placeholder="选参加诊断的学生"
              class="field__control"
            >
              <el-option
                v-for="s in students"
                :key="s.id"
                :label="studentLabel(s)"
                :value="s.id"
              />
            </el-select>
          </label>

          <label class="field field--wide">
            <span>题集（真卷）</span>
            <el-select
              v-model="planForm.resourceId"
              filterable
              placeholder="选一套真卷题集"
              class="field__control"
              @change="onPaperChange"
            >
              <el-option
                v-for="p in papers"
                :key="p.id"
                :label="paperLabel(p)"
                :value="p.id"
              />
            </el-select>
          </label>

          <label class="field">
            <span>年级</span>
            <el-select
              v-model="planForm.grade"
              filterable
              allow-create
              default-first-option
              placeholder="如：八年级"
              class="field__control"
            >
              <el-option v-for="g in gradeOptions" :key="g" :label="g" :value="g" />
            </el-select>
          </label>

          <label class="field">
            <span>学科</span>
            <el-input v-model="planForm.subject" class="field__control" />
          </label>

          <label v-for="(d, i) in planForm.dates" :key="i" class="field">
            <span>第 {{ i + 1 }} 段日期</span>
            <el-date-picker
              v-model="planForm.dates[i]"
              type="date"
              value-format="YYYY-MM-DD"
              placeholder="选日期"
              class="field__control"
            />
          </label>
        </div>

        <div class="form-actions">
          <ActionButton variant="primary" :loading="creatingPlan" @click="createPlan">
            生成 3 段卷
          </ActionButton>
          <span class="diag-note">生成后每名学生每段一张卷，链接复制下来打印或发到打印处。</span>
        </div>

        <div v-if="assignments.length" class="assignment-list">
          <h3>已生成 {{ assignments.length }} 张段卷</h3>
          <div v-for="(a, i) in assignments" :key="i" class="assignment-item">
            <div class="assignment-item__head">
              <strong>{{ studentName(a.studentId) }} · 第 {{ a.segmentNo }} 段</strong>
              <span class="diag-note">{{ a.questionCount }} 题 · 约 {{ a.minutes }} 分钟</span>
            </div>
            <div class="assignment-item__link">
              <a :href="fullQrUrl(a.qrPath)" target="_blank" rel="noopener">{{ fullQrUrl(a.qrPath) }}</a>
              <ActionButton variant="ghost" @click="copyLink(fullQrUrl(a.qrPath))">复制链接</ActionButton>
            </div>
          </div>
        </div>
      </ContentCard>

      <!-- 3/4/5 共用一个学生选择 -->
      <ContentCard
        class="diag-card"
        title="看一个学生"
        description="选学生后，下面进度、红黄灯、掌握度一起刷新。"
      >
        <label class="field field--student">
          <span>学生</span>
          <el-select
            v-model="viewStudentId"
            filterable
            clearable
            placeholder="选一名学生"
            class="field__control"
            @change="loadStudentViews"
          >
            <el-option
              v-for="s in students"
              :key="s.id"
              :label="studentLabel(s)"
              :value="s.id"
            />
          </el-select>
        </label>
      </ContentCard>

      <!-- 3. 进度区：只显示进度，不讲评、不显示对错明细 -->
      <ContentCard
        class="diag-card"
        title="诊断进度"
        description="段间不讲评，这里只看做到哪一段，不显示答案对错。"
      >
        <EmptyState v-if="!viewStudentId" compact title="先选一名学生" description="选好后显示他的 3 段进度。" />
        <template v-else>
          <el-alert v-if="progressError" type="warning" :closable="false" show-icon :title="progressError" />
          <template v-else-if="progress">
            <div class="progress-head">
              <span>已完成 {{ progress.doneCount }} / {{ progress.totalSegments }} 段</span>
              <el-progress
                class="progress-bar"
                :percentage="progressPercent"
                :stroke-width="10"
              />
            </div>
            <div v-if="progress.segments.length" class="row-list">
              <div v-for="seg in progress.segments" :key="seg.segmentNo" class="row-item">
                <strong>第 {{ seg.segmentNo }} 段</strong>
                <StatusTag :tone="segmentTone(seg.status)">{{ segmentStatusText(seg.status) }}</StatusTag>
                <span class="diag-note">{{ seg.questionCount }} 题 · 约 {{ seg.minutes }} 分钟</span>
              </div>
            </div>
            <EmptyState v-else compact title="还没有段卷" description="先在上面给他建诊断计划。" />
          </template>
          <EmptyState v-else compact title="加载中…" />
        </template>
      </ContentCard>

      <!-- 4. 红黄灯区 -->
      <ContentCard
        class="diag-card"
        title="红黄灯：先攻哪两个弱项"
        description="红灯＝新卷丢分多、旧错题池里也高频，必须强攻；黄灯＝新卷没丢分但旧池高频，先冷测验证。"
      >
        <EmptyState v-if="!viewStudentId" compact title="先选一名学生" description="整卷 3 段做完后，这里给出红黄灯。" />
        <template v-else>
          <el-alert v-if="redYellowError" type="warning" :closable="false" show-icon :title="redYellowError" />
          <template v-else-if="redYellow">
            <h3 class="section-subtitle">红灯 Top2（先攻这两个）</h3>
            <div v-if="redYellow.top2.length" class="top2-grid">
              <div v-for="(item, i) in redYellow.top2" :key="i" class="top2-item">
                <StatusTag tone="danger">红灯 {{ i + 1 }}</StatusTag>
                <strong>{{ item.knowledgePoint }}</strong>
                <span class="diag-note">新卷丢分 {{ item.lostCount }} 题 · 旧池出现 {{ item.oldFreq }} 次</span>
              </div>
            </div>
            <p v-else class="diag-note">还没有红灯弱项（可能整卷还没做完）。</p>
            <ActionButton v-if="redYellow.top2.length" :loading="confirmingWeakness" @click="confirmWeakness">确认 Top2 弱项（老师拍板后生效）</ActionButton>

            <h3 class="section-subtitle">全部红灯</h3>
            <div v-if="redYellow.red.length" class="row-list">
              <div v-for="(item, i) in redYellow.red" :key="i" class="row-item">
                <StatusTag tone="danger">红灯</StatusTag>
                <strong class="row-item__main">{{ item.knowledgePoint }}</strong>
                <span class="diag-note">新卷丢分 {{ item.lostCount }} 题 · 旧池 {{ item.oldFreq }} 次</span>
              </div>
            </div>
            <p v-else class="diag-note">无。</p>

            <h3 class="section-subtitle">黄灯（先冷测验证）</h3>
            <div v-if="redYellow.yellow.length" class="row-list">
              <div v-for="(item, i) in redYellow.yellow" :key="i" class="row-item">
                <StatusTag tone="warning">黄灯</StatusTag>
                <strong class="row-item__main">{{ item.knowledgePoint }}</strong>
                <span class="diag-note">新卷丢分 {{ item.lostCount }} 题 · 旧池 {{ item.oldFreq }} 次</span>
              </div>
            </div>
            <p v-else class="diag-note">无。</p>
          </template>
          <EmptyState v-else compact title="加载中…" />
        </template>
      </ContentCard>

      <!-- 5. 掌握度区：三指标分开，样本不足不装结论 -->
      <ContentCard
        class="diag-card"
        title="掌握度：三个指标分开看"
        description="日常、考试、迁移分开算，不混成一个数。样本太少就明说样本不足，不拿百分比装结论。"
      >
        <EmptyState v-if="!viewStudentId" compact title="先选一名学生" />
        <template v-else>
          <el-alert v-if="masteryError" type="warning" :closable="false" show-icon :title="masteryError" />
          <template v-else-if="mastery">
            <div class="mastery-grid">
              <div v-for="ind in indicatorCards" :key="ind.key" class="mastery-item">
                <span class="mastery-item__label">{{ ind.label }}</span>
                <template v-if="ind.data && ind.data.sampleEnough">
                  <strong class="mastery-item__rate">{{ rateText(ind.data.rate) }}</strong>
                  <span class="diag-note">对 {{ ind.data.correct }} / 共 {{ ind.data.total }} 题</span>
                </template>
                <template v-else>
                  <strong class="mastery-item__rate is-muted">样本不足</strong>
                  <span class="diag-note">
                    目前对 {{ ind.data?.correct ?? 0 }} / 共 {{ ind.data?.total ?? 0 }} 题，题量不够，先不下结论
                  </span>
                </template>
              </div>
            </div>

            <template v-if="mastery.byKnowledgePoint.length">
              <h3 class="section-subtitle">按考点</h3>
              <div class="row-list">
                <div v-for="(item, i) in mastery.byKnowledgePoint" :key="i" class="row-item">
                  <strong class="row-item__main">{{ item.knowledgePoint || item.name || '未标考点' }}</strong>
                  <span v-if="item.sampleEnough" class="diag-note">
                    {{ rateText(item.rate) }}（对 {{ item.correct }} / 共 {{ item.total }} 题）
                  </span>
                  <span v-else class="diag-note">
                    样本不足（对 {{ item.correct ?? 0 }} / 共 {{ item.total ?? 0 }} 题）
                  </span>
                </div>
              </div>
            </template>
          </template>
          <EmptyState v-else compact title="加载中…" />
        </template>
      </ContentCard>

      <!-- 6. 错因快码 -->
      <ContentCard
        class="diag-card"
        title="错因快码"
        description="批改时顺手给错题打一个错因码：填卷号、题号、考点，点下面任意一个按钮就提交。"
      >
        <div class="form-grid">
          <label class="field">
            <span>卷号 examId</span>
            <el-input v-model="markForm.examId" placeholder="段卷的 examId" class="field__control" />
          </label>
          <label class="field">
            <span>题号 questionId</span>
            <el-input v-model="markForm.questionId" placeholder="题目的 questionId" class="field__control" />
          </label>
          <label class="field">
            <span>考点</span>
            <el-input v-model="markForm.knowledgePoint" placeholder="如：一元二次方程" class="field__control" />
          </label>
        </div>
        <div class="mark-buttons">
          <ActionButton
            v-for="code in errorCodes"
            :key="code"
            variant="secondary"
            :loading="markBusy === code"
            @click="submitMark(code)"
          >{{ code }}</ActionButton>
        </div>
        <div v-if="recentMarks.length" class="row-list mark-recent">
          <div v-for="(m, i) in recentMarks" :key="i" class="row-item">
            <StatusTag tone="success">已记</StatusTag>
            <span class="row-item__main">{{ m.knowledgePoint || '未填考点' }} · {{ m.errorCode }}</span>
            <span class="diag-note">卷 {{ m.examId }} · 题 {{ m.questionId }}</span>
          </div>
        </div>
      </ContentCard>
    </div>
  </div>
</template>

<script setup>
import { computed, onMounted, ref } from 'vue'
import { ElMessage, ElMessageBox } from 'element-plus'
import PageHeader from '../components/ui/PageHeader.vue'
import ContentCard from '../components/ui/ContentCard.vue'
import ActionButton from '../components/ui/ActionButton.vue'
import StatusTag from '../components/ui/StatusTag.vue'
import EmptyState from '../components/ui/EmptyState.vue'
// 请求方式照现有 view：apiRequest 路径不带 /api 前缀（httpCore 统一加），
// 写操作传 retries=1 禁自动重试，防重复生成段卷/重复执行开关。
import { apiRequest, getStudents, getPaperBankPapers } from '../../services/apiService.js'

const loadingBase = ref(false)
const students = ref([])
const papers = ref([])

// ── 1. 状态与开关 ──
const switches = ref({ dailyReviewStopped: false, oldPoolFrozen: false })
const plans = ref([])
const statusError = ref('')
const switchBusy = ref('')

const errText = (e, fallback) => e?.payload?.message || e?.message || fallback

const loadStatus = async () => {
  try {
    const data = await apiRequest('/diagnosis/status')
    switches.value = {
      dailyReviewStopped: Boolean(data?.switches?.dailyReviewStopped),
      oldPoolFrozen: Boolean(data?.switches?.oldPoolFrozen)
    }
    plans.value = Array.isArray(data?.plans) ? data.plans : []
    statusError.value = ''
  } catch (e) {
    statusError.value = errText(e, '状态加载失败')
  }
}

// 先 dryRun 预览受影响数量，弹窗确认后才 confirm 执行
const runSwitch = async (action, label) => {
  switchBusy.value = action
  try {
    const preview = await apiRequest('/diagnosis/switches', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, dryRun: true })
    }, 1)
    const affected = preview?.affected ?? '未知'
    const detail = preview?.detail
      ? `\n${typeof preview.detail === 'string' ? preview.detail : JSON.stringify(preview.detail)}`
      : ''
    await ElMessageBox.confirm(
      `「${label}」会影响 ${affected} 项。${detail}\n确认执行吗？`,
      '先看影响，再确认',
      { confirmButtonText: '确认执行', cancelButtonText: '先不执行', type: 'warning' }
    )
    const result = await apiRequest('/diagnosis/switches', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, dryRun: false, confirm: true })
    }, 1)
    ElMessage.success(`「${label}」已执行，影响 ${result?.affected ?? affected} 项`)
    await loadStatus()
  } catch (e) {
    // ElMessageBox 取消走 reject（'cancel'），不当错误报
    if (e !== 'cancel' && e !== 'close') {
      ElMessage.error(errText(e, `「${label}」没执行成`))
    }
  } finally {
    switchBusy.value = ''
  }
}

// ── 2. 建诊断计划 ──
const gradeOptions = ['六年级', '七年级', '八年级', '九年级']
const planForm = ref({
  studentIds: [],
  resourceId: '',
  grade: '八年级',
  subject: '数学',
  dates: ['2026-12-29', '2026-12-30', '2026-12-31']
})
const creatingPlan = ref(false)
const assignments = ref([])

const studentLabel = (s) =>
  [s.name, s.grade, s.enrollment_status === 'paused' ? '已停课' : ''].filter(Boolean).join(' · ')
const studentName = (id) => students.value.find((s) => String(s.id) === String(id))?.name || `学生 ${id}`
const paperLabel = (p) =>
  [p.name, p.grade, p.subject, p.question_count ? `${p.question_count} 题` : ''].filter(Boolean).join(' · ')

const onPaperChange = (resourceId) => {
  const paper = papers.value.find((p) => String(p.id) === String(resourceId))
  if (paper?.grade) planForm.value.grade = paper.grade
  if (paper?.subject) planForm.value.subject = paper.subject
}

const fullQrUrl = (qrPath) => {
  if (!qrPath) return ''
  return /^https?:\/\//i.test(qrPath) ? qrPath : `${window.location.origin}${qrPath.startsWith('/') ? '' : '/'}${qrPath}`
}

const copyLink = async (url) => {
  try {
    await navigator.clipboard.writeText(url)
    ElMessage.success('链接已复制')
  } catch {
    // 剪贴板不可用（非安全上下文等）时退回选中复制
    const ta = document.createElement('textarea')
    ta.value = url
    document.body.appendChild(ta)
    ta.select()
    document.execCommand('copy')
    ta.remove()
    ElMessage.success('链接已复制')
  }
}

const createPlan = async () => {
  const f = planForm.value
  if (!f.studentIds.length) return ElMessage.warning('先选学生')
  if (!f.resourceId) return ElMessage.warning('先选一套真卷题集')
  if (!f.grade) return ElMessage.warning('先填年级')
  if (f.dates.some((d) => !d)) return ElMessage.warning('3 段日期都要选')
  creatingPlan.value = true
  try {
    const data = await apiRequest('/diagnosis/plan', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        studentIds: f.studentIds,
        resourceId: f.resourceId,
        grade: f.grade,
        subject: f.subject || '数学',
        dates: f.dates
      })
    }, 1)
    assignments.value = Array.isArray(data?.assignments) ? data.assignments : []
    if (assignments.value.length) {
      ElMessage.success(`已生成 ${assignments.value.length} 张段卷，链接在下面`)
    } else {
      ElMessage.warning('接口返回成功，但没有段卷清单，请刷新状态核对')
    }
    await loadStatus()
  } catch (e) {
    ElMessage.error(errText(e, '诊断计划没建成'))
  } finally {
    creatingPlan.value = false
  }
}

// ── 3/4/5. 看一个学生 ──
const viewStudentId = ref('')
const progress = ref(null)
const progressError = ref('')
const redYellow = ref(null)
const redYellowError = ref('')
const mastery = ref(null)
const masteryError = ref('')

const progressPercent = computed(() => {
  if (!progress.value?.totalSegments) return 0
  return Math.round((progress.value.doneCount / progress.value.totalSegments) * 100)
})

const segmentStatusText = (status) => ({
  not_started: '未开始',
  pending: '未开始',
  in_progress: '做题中',
  doing: '做题中',
  submitted: '已交卷',
  done: '已完成',
  completed: '已完成',
  graded: '已批改'
}[status] || status || '未开始')

const segmentTone = (status) => {
  if (['submitted', 'done', 'completed', 'graded'].includes(status)) return 'success'
  if (['in_progress', 'doing'].includes(status)) return 'processing'
  return 'neutral'
}

const indicatorCards = computed(() => [
  { key: 'daily', label: '日常', data: mastery.value?.indicators?.daily },
  { key: 'exam', label: '考试', data: mastery.value?.indicators?.exam },
  { key: 'transfer', label: '迁移', data: mastery.value?.indicators?.transfer }
])

// rate 可能是 0~1 也可能是 0~100，统一成百分比显示
const rateText = (rate) => {
  const n = Number(rate)
  if (!Number.isFinite(n)) return '—'
  return `${Math.round(n <= 1 ? n * 100 : n)}%`
}

const loadStudentViews = async () => {
  const id = viewStudentId.value
  progress.value = null
  redYellow.value = null
  mastery.value = null
  progressError.value = ''
  redYellowError.value = ''
  masteryError.value = ''
  if (!id) return
  const [p, ry, m] = await Promise.allSettled([
    apiRequest(`/diagnosis/progress/${id}`),
    apiRequest(`/diagnosis/red-yellow/${id}`),
    apiRequest(`/diagnosis/mastery/${id}`)
  ])
  // 切换学生后旧请求晚回来不许覆盖新学生的结果
  if (String(viewStudentId.value) !== String(id)) return
  if (p.status === 'fulfilled') {
    progress.value = {
      segments: Array.isArray(p.value?.segments) ? p.value.segments : [],
      doneCount: p.value?.doneCount ?? 0,
      totalSegments: p.value?.totalSegments ?? 3
    }
  } else {
    progressError.value = `进度没加载出来：${errText(p.reason, '接口异常')}`
  }
  if (ry.status === 'fulfilled') {
    redYellow.value = {
      red: Array.isArray(ry.value?.red) ? ry.value.red : [],
      yellow: Array.isArray(ry.value?.yellow) ? ry.value.yellow : [],
      top2: Array.isArray(ry.value?.top2) ? ry.value.top2 : []
    }
  } else {
    redYellowError.value = `红黄灯没加载出来：${errText(ry.reason, '接口异常')}`
  }
  if (m.status === 'fulfilled') {
    mastery.value = {
      indicators: m.value?.indicators || {},
      byKnowledgePoint: Array.isArray(m.value?.byKnowledgePoint) ? m.value.byKnowledgePoint : []
    }
  } else {
    masteryError.value = `掌握度没加载出来：${errText(m.reason, '接口异常')}`
  }
}

const confirmingWeakness = ref(false)
const confirmWeakness = async () => {
  if (!viewStudentId.value || !redYellow.value?.top2?.length) return
  confirmingWeakness.value = true
  try {
    await apiRequest('/diagnosis/weakness', {
      method: 'POST',
      body: JSON.stringify({ studentId: viewStudentId.value, items: redYellow.value.top2 })
    }, 1)
    ElMessage.success('Top2 弱项已确认')
  } catch (e) {
    ElMessage.error(errText(e, '确认失败'))
  } finally {
    confirmingWeakness.value = false
  }
}

// ── 6. 错因快码 ──
const errorCodes = ['计算', '概念', '模型审题', '推理漏解']
const markForm = ref({ examId: '', questionId: '', knowledgePoint: '' })
const markBusy = ref('')
const recentMarks = ref([])

const submitMark = async (errorCode) => {
  const f = markForm.value
  if (!String(f.examId).trim()) return ElMessage.warning('先填卷号 examId')
  if (!String(f.questionId).trim()) return ElMessage.warning('先填题号 questionId')
  markBusy.value = errorCode
  try {
    await apiRequest('/diagnosis/marks', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        examId: f.examId,
        questionId: f.questionId,
        errorCode,
        knowledgePoint: f.knowledgePoint.trim()
      })
    }, 1)
    recentMarks.value.unshift({ ...f, knowledgePoint: f.knowledgePoint.trim(), errorCode })
    ElMessage.success(`已记错因：${errorCode}`)
    // 题号清空方便接着记下一题，卷号和考点留着
    markForm.value.questionId = ''
  } catch (e) {
    ElMessage.error(errText(e, '错因没记上'))
  } finally {
    markBusy.value = ''
  }
}

// ── 基础数据 ──
const loadAll = async () => {
  loadingBase.value = true
  try {
    const [studentResult, paperList] = await Promise.allSettled([
      getStudents(false),
      getPaperBankPapers()
    ])
    if (studentResult.status === 'fulfilled') {
      const list = studentResult.value?.data || studentResult.value || []
      students.value = Array.isArray(list) ? list : []
    } else {
      ElMessage.error(errText(studentResult.reason, '学生列表没加载出来'))
    }
    if (paperList.status === 'fulfilled') {
      papers.value = Array.isArray(paperList.value) ? paperList.value : []
    } else {
      ElMessage.error(errText(paperList.reason, '题集列表没加载出来'))
    }
    await loadStatus()
    if (viewStudentId.value) await loadStudentViews()
  } finally {
    loadingBase.value = false
  }
}

onMounted(loadAll)
</script>

<style scoped>
.diag-alert { margin-bottom: var(--wb-space-4); }
.diag-card { margin-top: var(--wb-space-4); }
.diag-note { color: var(--wb-text-secondary); font-size: var(--wb-fs-meta); }
.section-subtitle { margin: var(--wb-space-4) 0 var(--wb-space-2); color: var(--wb-text); font-size: var(--wb-fs-body); }
.section-subtitle:first-of-type { margin-top: 0; }

/* 开关区 */
.switch-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: var(--wb-space-4);
}
.switch-item {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: var(--wb-space-2);
  min-width: 0;
  padding: var(--wb-space-4);
  background: var(--wb-bg-subtle);
  border: 1px solid var(--wb-border-light);
  border-radius: var(--wb-radius-md);
}
.switch-item__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--wb-space-2);
  width: 100%;
  flex-wrap: wrap;
}
.switch-item p { margin: 0; color: var(--wb-text-secondary); font-size: var(--wb-fs-meta); line-height: var(--wb-lh-relaxed); }

/* 表单 */
.form-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: var(--wb-space-4);
}
.field { display: flex; flex-direction: column; gap: var(--wb-space-1); min-width: 0; }
.field > span { color: var(--wb-text-secondary); font-size: var(--wb-fs-meta); }
.field--wide { grid-column: span 3; }
.field--student { max-width: 360px; }
.field__control { width: 100%; }
.form-actions {
  display: flex;
  align-items: center;
  gap: var(--wb-space-3);
  flex-wrap: wrap;
  margin-top: var(--wb-space-4);
}

/* 生成的段卷链接 */
.assignment-list { margin-top: var(--wb-space-4); }
.assignment-list h3 { margin: 0 0 var(--wb-space-2); color: var(--wb-text); font-size: var(--wb-fs-body); }
.assignment-item {
  padding: var(--wb-space-3) 0;
  border-top: 1px solid var(--wb-border-light);
}
.assignment-item__head {
  display: flex;
  align-items: center;
  gap: var(--wb-space-3);
  flex-wrap: wrap;
}
.assignment-item__link {
  display: flex;
  align-items: center;
  gap: var(--wb-space-2);
  margin-top: var(--wb-space-1);
  min-width: 0;
}
.assignment-item__link a {
  min-width: 0;
  color: var(--wb-primary);
  font-size: var(--wb-fs-meta);
  word-break: break-all;
}

/* 进度 */
.progress-head {
  display: flex;
  align-items: center;
  gap: var(--wb-space-3);
  flex-wrap: wrap;
  margin-bottom: var(--wb-space-3);
  color: var(--wb-text);
}
.progress-bar { flex: 1 1 160px; min-width: 0; }

/* 通用行列表（不用表格，手机不溢出） */
.row-list { display: flex; flex-direction: column; }
.row-item {
  display: flex;
  align-items: center;
  gap: var(--wb-space-3);
  flex-wrap: wrap;
  padding: var(--wb-space-2) 0;
  border-top: 1px solid var(--wb-border-light);
}
.row-item:first-child { border-top: 0; }
.row-item__main { flex: 1 1 auto; min-width: 0; color: var(--wb-text); word-break: break-word; }

/* 红灯 Top2 */
.top2-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: var(--wb-space-4);
}
.top2-item {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: var(--wb-space-2);
  min-width: 0;
  padding: var(--wb-space-4);
  background: var(--wb-danger-soft);
  border: 1px solid var(--wb-border-light);
  border-radius: var(--wb-radius-md);
}
.top2-item strong { color: var(--wb-text); font-size: var(--wb-fs-card-title); word-break: break-word; }

/* 掌握度三指标 */
.mastery-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: var(--wb-space-4);
}
.mastery-item {
  display: flex;
  flex-direction: column;
  gap: var(--wb-space-1);
  min-width: 0;
  padding: var(--wb-space-4);
  background: var(--wb-bg-subtle);
  border: 1px solid var(--wb-border-light);
  border-radius: var(--wb-radius-md);
}
.mastery-item__label { color: var(--wb-text-secondary); font-size: var(--wb-fs-meta); }
.mastery-item__rate { color: var(--wb-text); font-size: var(--wb-fs-stat); }
.mastery-item__rate.is-muted { color: var(--wb-text-tertiary); font-size: var(--wb-fs-card-title); }

/* 错因快码 */
.mark-buttons {
  display: flex;
  gap: var(--wb-space-3);
  flex-wrap: wrap;
  margin-top: var(--wb-space-4);
}
.mark-recent { margin-top: var(--wb-space-3); }

/* 手机 390px：全部单列，不横向溢出 */
@media (max-width: 720px) {
  .switch-grid,
  .form-grid,
  .top2-grid,
  .mastery-grid { grid-template-columns: minmax(0, 1fr); }
  .field--wide { grid-column: span 1; }
  .field--student { max-width: none; }
  .mark-buttons > * { flex: 1 1 40%; }
}
</style>
