import { defineStore } from 'pinia'
import { ref, computed } from 'vue'
import { getTasksSummary, getInProgressTasks } from '../../services/apiService'

export const useNotificationStore = defineStore('notification', () => {
  const summary = ref({
    // pendingReview = 未读通知数（铃铛/通知中心用，点「全部已读」即归零）
    pendingReview: 0,
    // pendingReviewPapers = 真正待老师人工复核的卷数（首页 KPI / 侧栏徽标用），
    // 口径与批改中心 chip「待人工复核」同源，见 src/workbench/utils/pendingReviewCaliber.js
    pendingReviewPapers: 0,
    manualPending: { questions: 0, papers: 0, items: [] },
    failedTasks: 0,
    // r275（提案 r249-①/②）：failedTasks = 真失败总数（失败任务灯用，点开铃铛不消失）；
    // failedUnread = 其中未读的（铃铛/待办角标用，与 pendingReview 同口径）。两个数各归其位。
    failedUnread: 0,
    todayNewWrongQuestions: 0,
    inProgressCount: 0,
    totalNotifications: 0,
    pendingTasks: [],
    recentTasks: []
  })

  const loading = ref(false)
  // 摘要是否已成功同步过一次：未同步时计数是占位 0，页面须显示「同步中」不得显示 0
  const summaryLoaded = ref(false)
  const lastFetchedAt = ref(null)
  // 评审 A12：暴露错误状态，dashboard 渲染可观察的失败态
  const error = ref(null)

  // 批改中任务列表（独立于 summary，独立 15s 轮询）
  const inProgressTasks = ref([])
  const inProgressLoading = ref(false)
  let inProgressTimer = null
  const IN_PROGRESS_POLL_INTERVAL = 15_000

  let pollingTimer = null
  const POLL_INTERVAL = 45_000
  // 后端暂停（带宽用满）时常驻轮询退避：15/45秒轮询停打接口5分钟，
  // 免得每个开着的工作台标签页整天空转请求；老师手动点重试/打开铃铛仍立即打。
  const SUSPENDED_BACKOFF_MS = 5 * 60_000
  let suspendedUntil = 0
  const noteSuspended = (e) => { if (e && e.code === 'BACKEND_SUSPENDED') suspendedUntil = Date.now() + SUSPENDED_BACKOFF_MS }
  const inSuspendedBackoff = () => Date.now() < suspendedUntil

  const totalCount = computed(() => summary.value.totalNotifications || 0)
  const recentTasks = computed(() => summary.value.recentTasks || [])
  const pendingTasks = computed(() => summary.value.pendingTasks || [])
  const inProgressCount = computed(() => summary.value.inProgressCount || 0)
  const hasNotifications = computed(() => totalCount.value > 0)
  const hasFailed = computed(() => (summary.value.failedTasks || 0) > 0)
  const hasInProgress = computed(() => inProgressCount.value > 0)

  async function fetchSummary(force = true) {
    if (!force && inSuspendedBackoff()) return
    try {
      loading.value = true
      error.value = null
      const data = await getTasksSummary()
      if (data && data.success) {
        summary.value = data.summary
        summaryLoaded.value = true
        lastFetchedAt.value = new Date()
      } else {
        error.value = (data && data.error) || '返回数据格式异常'
      }
    } catch (e) {
      noteSuspended(e)
      console.error('[Notification] 获取通知摘要失败:', e)
      error.value = e && e.message ? e.message : '网络异常，请稍后重试'
    } finally {
      loading.value = false
    }
  }

  async function fetchInProgress(force = true) {
    if (!force && inSuspendedBackoff()) return
    try {
      inProgressLoading.value = true
      const data = await getInProgressTasks(50)
      if (data && data.success) {
        inProgressTasks.value = data.tasks || []
      }
    } catch (e) {
      noteSuspended(e)
      console.error('[Notification] 获取批改中任务失败:', e)
    } finally {
      inProgressLoading.value = false
    }
  }

  function startInProgressPolling() {
    fetchInProgress()
    if (inProgressTimer) clearInterval(inProgressTimer)
    // 切后台暂停刷新，回前台立即补一次（不堆积请求压后端）
    inProgressTimer = setInterval(() => { if (!document.hidden) fetchInProgress(false) }, IN_PROGRESS_POLL_INTERVAL)
  }

  function stopInProgressPolling() {
    if (inProgressTimer) {
      clearInterval(inProgressTimer)
      inProgressTimer = null
    }
  }

  function clearError() {
    error.value = null
  }

  function startPolling() {
    fetchSummary()
    if (pollingTimer) clearInterval(pollingTimer)
    pollingTimer = setInterval(() => { if (!document.hidden) fetchSummary(false) }, POLL_INTERVAL)
    if (!startPolling._visBound) {
      startPolling._visBound = true
      document.addEventListener('visibilitychange', () => { if (!document.hidden) fetchSummary(false) })
    }
  }

  function stopPolling() {
    if (pollingTimer) {
      clearInterval(pollingTimer)
      pollingTimer = null
    }
  }

  return {
    summary,
    summaryLoaded,
    loading,
    lastFetchedAt,
    error,
    inProgressTasks,
    inProgressLoading,
    inProgressCount,
    hasInProgress,
    totalCount,
    recentTasks,
    pendingTasks,
    hasNotifications,
    hasFailed,
    fetchSummary,
    fetchInProgress,
    startInProgressPolling,
    stopInProgressPolling,
    clearError,
    startPolling,
    stopPolling
  }
})
