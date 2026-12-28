<template>
  <div class="diagnosis wb-page">
    <div class="wb-page__inner">
      <PageHeader
        eyebrow="整卷拆段诊断"
        title="诊断工作台"
        description="期末真卷拆 3 天做：每天批改、错题进错题本，次日讲解错题；三天做完看弱项 Top3，第 4 天起强攻。"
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
            <p>冻结后旧错题只作后台对照找弱项，不再拿来出每日卷。</p>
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
        description="选学生后，下面进度和弱项 Top3 一起刷新。"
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

      <!-- 3. 进度区 -->
      <ContentCard
        class="diag-card"
        title="诊断进度"
        description="每天做一段、批改后错题进错题本，次日讲解错题；这里看做到哪一段。"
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

      <!-- 4. 弱项 Top3：诊断卷错题 + 系统已有错题频次排序，老师定强攻顺序 -->
      <ContentCard
        class="diag-card"
        title="弱项 Top3：先攻这三个"
        description="三天整卷做完后，结合诊断卷丢分和系统已有错题频次排序；攻完一个再排查攻下一个，顺序老师定。"
      >
        <EmptyState v-if="!viewStudentId" compact title="先选一名学生" description="整卷 3 段做完后，这里给出弱项 Top3。" />
        <template v-else>
          <el-alert v-if="redYellowError" type="warning" :closable="false" show-icon :title="redYellowError" />
          <template v-else-if="redYellow">
            <div v-if="weaknessTop3.length" class="top2-grid">
              <div v-for="(item, i) in weaknessTop3" :key="i" class="top2-item">
                <StatusTag tone="danger">弱项 {{ i + 1 }}</StatusTag>
                <strong>{{ item.knowledgePoint }}</strong>
                <span class="diag-note">诊断卷丢分 {{ item.lostCount }} 题 · 已有错题出现 {{ item.oldFreq }} 次</span>
              </div>
            </div>
            <p v-else class="diag-note">还没有排得出的弱项（可能整卷还没做完）。</p>
            <template v-if="weaknessRest.length">
              <h3 class="section-subtitle">其余弱项（攻完 Top3 再排）</h3>
              <div class="row-list">
                <div v-for="(item, i) in weaknessRest" :key="i" class="row-item">
                  <strong class="row-item__main">{{ item.knowledgePoint }}</strong>
                  <span class="diag-note">诊断卷丢分 {{ item.lostCount }} 题 · 已有错题 {{ item.oldFreq }} 次</span>
                </div>
              </div>
            </template>
          </template>
          <EmptyState v-else compact title="加载中…" />
        </template>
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
      { confirmButtonText: '确认执行', cancelButtonText: '先不执行', type: 'warning', customClass: 'diag-switch-preview' }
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

// ── 3/4. 看一个学生 ──
const viewStudentId = ref('')
const progress = ref(null)
const progressError = ref('')
const redYellow = ref(null)
const redYellowError = ref('')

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

// 弱项排序：诊断卷丢分优先，其次已有错题频次；Top3 先攻，其余排队
const weaknessSorted = computed(() => {
  // 后端 ranking 含单证丢分考点；旧响应无 ranking 时退回旧字段合并
  if (Array.isArray(redYellow.value?.ranking)) return redYellow.value.ranking
  const all = [...(redYellow.value?.red || []), ...(redYellow.value?.yellow || [])]
  const byPoint = new Map()
  for (const item of all) {
    const prev = byPoint.get(item.knowledgePoint)
    if (!prev || (item.lostCount || 0) > (prev.lostCount || 0)) byPoint.set(item.knowledgePoint, item)
  }
  return [...byPoint.values()].sort((a, b) =>
    (b.lostCount || 0) - (a.lostCount || 0) || (b.oldFreq || 0) - (a.oldFreq || 0))
})
const weaknessTop3 = computed(() => weaknessSorted.value.slice(0, 3))
const weaknessRest = computed(() => weaknessSorted.value.slice(3))

const loadStudentViews = async () => {
  const id = viewStudentId.value
  progress.value = null
  redYellow.value = null
  progressError.value = ''
  redYellowError.value = ''
  if (!id) return
  const [p, ry] = await Promise.allSettled([
    apiRequest(`/diagnosis/progress/${id}`),
    apiRequest(`/diagnosis/red-yellow/${id}`)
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
      top2: Array.isArray(ry.value?.top2) ? ry.value.top2 : [],
      ranking: Array.isArray(ry.value?.ranking) ? ry.value.ranking : null,
      top3: Array.isArray(ry.value?.top3) ? ry.value.top3 : []
    }
  } else {
    redYellowError.value = `弱项没加载出来：${errText(ry.reason, '接口异常')}`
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

/* 弱项 Top3 */
.top2-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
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

/* 手机 390px：全部单列，不横向溢出 */
@media (max-width: 720px) {
  .switch-grid,
  .form-grid,
  .top2-grid { grid-template-columns: minmax(0, 1fr); }
  .field--wide { grid-column: span 1; }
  .field--student { max-width: none; }
}
</style>
