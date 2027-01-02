import { requestJson, requestBlob, onNetworkRecover, getNetworkHealth } from './httpCore'
import { pickTasksCacheKeys } from './taskCacheKeys'

const API_BASE = import.meta.env.VITE_API_URL || '/api'

// 版本号：每次部署时自动清理旧缓存
const CACHE_VERSION = '20260701-v1'

const CACHE_MAX_AGE = {
  STUDENTS: 60 * 60 * 1000,      // 1小时（Phase 2优化：从24小时调整，学生信息变化频率低）
  TASKS: 5 * 60 * 1000,          // 5分钟
  EXAMS: 10 * 60 * 1000,         // 10分钟
  QUESTIONS: 30 * 60 * 1000,     // 30分钟（Phase 2优化：从5分钟延长，题目内容稳定）
  WRONG: 5 * 60 * 1000,          // 5分钟
  GENERATED: 10 * 60 * 1000      // 10分钟
}

const readCache = (key, maxAge) => {
  try {
    const cached = localStorage.getItem(key)
    const cachedTime = localStorage.getItem(key + '_ts')
    if (cached && cachedTime) {
      const age = Date.now() - parseInt(cachedTime)
      if (age < maxAge) {
        return JSON.parse(cached)
      }
    }
  } catch (e) {
    console.warn('读取缓存失败:', e)
  }
  return null
}

export const writeCache = (key, data) => {
  try {
    localStorage.setItem(key, JSON.stringify(data))
    localStorage.setItem(key + '_ts', String(Date.now()))
  } catch (e) {
    console.warn('写入缓存失败:', e)
  }
}

export const clearCache = (key) => {
  try {
    localStorage.removeItem(key)
    localStorage.removeItem(key + '_ts')
  } catch { /* 隐私模式等场景 localStorage 不可用属预期 */ }
}

/**
 * 任务状态变了（重新处理 / 改批改方式）→ 必须让「按学生缓存的任务列表」失效。
 *
 * ⛔ 缓存键是 `tasks_cache_{studentId}`（见 getTasksByStudent），**不是** `tasks_cache_{taskId}`。
 *    旧写法传的是任务 id ⇒ 清了个不存在的键，老师点「重新处理」后批改中心那一行 5 分钟内不变
 *    （2026-10-10 r253 实测；键判据见 ./taskCacheKeys.js）。
 * 只清「缓存里确实含这道任务」的学生缓存；定位不到（缓存已过期/内容损坏）时退回清全部任务列表缓存，
 * 宁可多刷一次也不留旧列表。
 */
const clearTasksCacheForTask = (taskId) => {
  try {
    const keys = Object.keys(localStorage)
    const hit = pickTasksCacheKeys(keys, {
      taskId,
      containsTask: (key) => {
        try {
          const list = JSON.parse(localStorage.getItem(key) || '[]')
          return Array.isArray(list) && list.some((t) => t && String(t.id) === String(taskId))
        } catch {
          return true // 缓存内容读不出来 → 当成命中，清掉最安全
        }
      },
    })
    hit.forEach(clearCache)
    keys.filter(key => key.startsWith('grade_center_queue_v1_')).forEach(clearCache)
  } catch { /* 隐私模式等场景 localStorage 不可用属预期 */ }
}

// 无视 TTL 直接读取缓存（用于「先展示旧数据、后台再刷新」的秒开策略）
export const peekCache = (key) => {
  try {
    const cached = localStorage.getItem(key)
    if (cached) return JSON.parse(cached)
  } catch { /* 缓存损坏按未命中处理 */ }
  return null
}

// 自动检测缓存版本，版本不匹配时清理所有旧缓存
const checkCacheVersion = () => {
  const stored = localStorage.getItem('cache_version')
  if (stored !== CACHE_VERSION) {
    try {
      const prefixes = ['students_cache', 'tasks_cache_', 'tasks_summary_cache', 'wrong_questions_cache_', 'exams_cache_', 'generated_exams_cache_', 'questions_cache_', 'grade_center_queue_', 'cache_version']
      prefixes.forEach(prefix => {
        Object.keys(localStorage).forEach(key => {
          if (key.startsWith(prefix)) {
            localStorage.removeItem(key)
            localStorage.removeItem(key + '_ts')
          }
        })
      })
      localStorage.setItem('cache_version', CACHE_VERSION)
    } catch { /* 版本迁移尽力而为 */ }
  }
}

// 页面加载时自动检查
checkCacheVersion()

// ── 请求去重：相同并发请求只发一次 ──
const inFlightRequests = new Map()

export const apiRequest = async (path, options = {}, retries = 3) => {
  const method = (options.method || 'GET').toUpperCase()

  // 仅对 GET 请求做去重（POST/PUT/DELETE 有副作用，不做去重）
  if (method === 'GET') {
    const bodyKey = options.body ? String(JSON.stringify(options.body)).slice(0, 200) : ''
    const dedupKey = `${method}:${path}:${bodyKey}`
    if (inFlightRequests.has(dedupKey)) {
      return inFlightRequests.get(dedupKey)
    }
    const promise = executeRequest()
    inFlightRequests.set(dedupKey, promise)
    // 不使用裸 promise.finally：finally 返回的新 Promise 在原请求失败时会
    // 形成未处理 rejection，WebView 可能因此出现全局"网络错误"遮罩。
    const clearInFlight = () => inFlightRequests.delete(dedupKey)
    promise.then(clearInFlight, clearInFlight)
    return promise
  }

  return executeRequest()

  async function executeRequest() {
    // 超时/重试/失败分类统一由 httpCore 处理（旧实现 20s 超时 + 只重试 1 次，
    // 两次尝试都落在 Render 冷启动窗口里，表现为"网络错误且重试无效"）。
    // retries 保持"总尝试次数"语义：调用方传 1 表示写操作不重试。
    return requestJson(path, {
      method: options.method,
      headers: options.headers,
      body: options.body,
      timeout: options.timeout,
      attempts: retries,
      signal: options.signal,
      onRetry: (info) => {
        console.warn(`请求失败，重试 ${info.attempt}/${info.attempts}:`, path, info.error?.message)
      }
    })
  }
}

// 网络恢复（online 事件 / 请求成功）时清空 GET 去重表，
// 避免失败瞬间的并发去重项把后续重试请求挡回旧 Promise。
onNetworkRecover(() => inFlightRequests.clear())

/**
 * 二进制下载（r100）：POST 换 blob，走与 apiRequest 同一个 API_BASE。
 * 用于讲义 Word 导出这类「响应是文件」的请求；无超时、不重试，错误体挂 err.payload。
 */
export const apiRequestBlob = (path, options = {}) => requestBlob(path, options)

export { getNetworkHealth }

export const getStudents = async (useCache = true) => {
  if (useCache) {
    const cached = readCache('students_cache', CACHE_MAX_AGE.STUDENTS)
    if (cached) return { data: cached, fromCache: true }
  }

  const data = await apiRequest('/students')
  const students = data.students || []

  if (students.length) writeCache('students_cache', students)
  return { data: students, fromCache: false }
}

export const getStudentById = async (id) => {
  const data = await apiRequest(`/students/${id}`)
  return data.student
}

// 停课软提示（2026-10-17）：取某学生「待复核 / 待批改」份数，供标记停课确认框展示尾巴。
export const getStudentPendingCounts = async (id) => {
  const data = await apiRequest(`/students/${id}/pending-counts`)
  return data.counts || { pending_review: 0, pending_grading: 0 }
}

export const createStudent = async (studentData) => {
  // 写操作禁重试（retries=1，仓内既有约定）：服务端 POST /students 是纯 INSERT 无去重，
  // 默认 3 次重试在 5xx/超时时会把「添加中」转圈重放出重复学生。
  const data = await apiRequest('/students', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: studentData.name,
      grade: studentData.grade || null,
      avatar: studentData.avatar || null
    })
  }, 1)
  clearCache('students_cache')
  return data.student
}

export const updateStudent = async (id, updates) => {
  // 写操作禁重试（同上）：PUT 重放会重复覆盖 enrollment_status 等字段的时间语义。
  const data = await apiRequest(`/students/${id}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: updates.name,
      grade: updates.grade,
      avatar: updates.avatar,
      // 服务端 PUT /students/:id 只认驼峰 enrollmentStatus。兼容下划线写法：
      // 曾有调用方传 enrollment_status，被 JSON.stringify 静默丢掉，接口照样返回
      // 成功、前端乐观更新也显示成功，但数据库根本没改，刷新即消失（2026-12-10）。
      enrollmentStatus: updates.enrollmentStatus ?? updates.enrollment_status
    })
  }, 1)
  clearCache('students_cache')
  return data.student
}

export const deleteStudent = async (id) => {
  // 写操作禁重试（同上）：失败直接报错给调用方，避免重放 DELETE。
  await apiRequest(`/students/${id}`, { method: 'DELETE' }, 1)
  clearCache('students_cache')
  return true
}

export const getTasksByStudent = async (studentId, useCache = true) => {
  const cacheKey = `tasks_cache_${studentId}`

  if (useCache) {
    const cached = readCache(cacheKey, CACHE_MAX_AGE.TASKS)
    if (cached) return cached
  }

  const data = await apiRequest(`/tasks/student/${studentId}`)
  const tasks = data.tasks || []

  if (tasks.length) writeCache(cacheKey, tasks)
  return tasks
}

export const getTaskById = async (taskId) => {
  const data = await apiRequest(`/tasks/${taskId}`)
  return data.task
}

export const getTasksSummary = async (useCache = true) => {
  const cacheKey = 'tasks_summary_cache'

  if (useCache) {
    // Summary changes slowly; cache 90s so the 45s notification poll
    // only hits the backend ~every 90s instead of every poll.
    const cached = readCache(cacheKey, 90 * 1000)
    if (cached) return cached
  }

  const data = await apiRequest('/tasks/summary')
  if (data?.success) writeCache(cacheKey, data)
  return data
}

// 标记通知全部已读（批改完成/识别失败任务 → notification_read_at = NOW），铃铛数字归零
export const markNotificationsRead = async () => {
  const data = await apiRequest('/tasks/notifications/read', { method: 'POST' })
  if (data?.success) clearCache('tasks_summary_cache')
  return data
}

// 批改中任务看板：含卡死判定（5 分钟无更新），10s 服务端缓存。
// 老师 PC Dashboard "批改中"卡片和移动端铃铛分两态共用。
export const getInProgressTasks = async (limit = 50) => {
  return apiRequest(`/tasks/in-progress?limit=${limit}`)
}

// Dashboard 聚合：班级薄弱知识点 Top N（含跨年级标签）
export const getDashboardWeakness = async (limit = 5) => {
  const cacheKey = 'dashboard_weakness_cache'
  const cached = readCache(cacheKey, 90 * 1000)
  if (cached) return cached
  const data = await apiRequest(`/dashboard/weakness?limit=${limit}`)
  if (data?.success) writeCache(cacheKey, data)
  return data
}

// Dashboard 聚合：本周重练效果（已掌握率 / 进行中 / 待重练学生）
export const getDashboardRetryOverview = async () => {
  const cacheKey = 'dashboard_retry_overview_cache'
  const cached = readCache(cacheKey, 90 * 1000)
  if (cached) return cached
  const data = await apiRequest('/dashboard/retry-overview')
  if (data?.success) writeCache(cacheKey, data)
  return data
}

// Dashboard 聚合：班级 actionable 学生 Top N（待关注升级版）
export const getDashboardAttentionStudents = async (limit = 5) => {
  const cacheKey = 'dashboard_attention_students_cache'
  const cached = readCache(cacheKey, 90 * 1000)
  if (cached) return cached
  const data = await apiRequest(`/dashboard/attention-students?limit=${limit}`)
  if (data?.success) writeCache(cacheKey, data)
  return data
}

// Dashboard 聚合：近 N 日作业量 + 新增错题双序列（首页趋势图）
export const getDashboardDailyTrend = async (days = 7) => {
  const cacheKey = `dashboard_daily_trend_cache_${days}`
  const cached = readCache(cacheKey, 90 * 1000)
  if (cached) return cached
  const data = await apiRequest(`/dashboard/daily-trend?days=${days}`)
  if (data?.success) writeCache(cacheKey, data)
  return data
}

export const createTask = async (taskData) => {
  const data = await apiRequest('/tasks/create-by-url', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      studentId: taskData.student_id,
      imageUrl: taskData.image_url,
      originalName: taskData.original_name
    })
  })
  clearCache(`tasks_cache_${taskData.student_id}`)
  return data.task
}

export const updateTaskStatus = async (taskId, status, result = null) => {
  if (result) {
    const data = await apiRequest(`/tasks/${taskId}/retry`, { method: 'POST' })
    return data
  }
  const data = await apiRequest(`/tasks/${taskId}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ status })
  })
  // 写操作禁静默缓存：task.status 一变，批改中心列表卡与摘要里的待复核卷数都得重算。
  // ⛔ 不清的话，老师点「完成复核」后侧栏徽标最长 90s 仍显示旧数字（2026-10-10 事故）。
  clearTasksCacheForTask(taskId)
  clearCache('tasks_summary_cache')
  return data
}

export const retryTask = async (taskId) => {
  const data = await apiRequest(`/tasks/${taskId}/retry`, { method: 'POST' })
  clearTasksCacheForTask(taskId)
  // 同 updateTaskStatus：重新处理会把 failed 挪进/挪出待复核队列 ⇒ 摘要缓存必须失效
  clearCache('tasks_summary_cache')
  return data
}

// ⚠️ 功能开关（2026-09-21 曾因高危关停，2026-09-22 产品拍板开放 P1「一键转日常批改重批」）：
// 「改批改方式」会清空该作业的题目 / 判题 / 已入册错题并连带删掉已发布几何重绘图，属高危操作，
// 但对话框已强制两步确认（dryRun 影响面预览 → 确认转换），且转 homework/exam 后题目由卷面
// OCR 重建、错题由重批结算重建，可恢复。后端同款开关见 server/utils/taskRoute.js 的
// isRouteConvertEnabled（env TASK_ROUTE_CONVERT_ENABLED=0/false/off 可强制关闭）。
export const TASK_ROUTE_CONVERT_ENABLED = true
export const TASK_ROUTE_CONVERT_DISABLED_HINT = '「改批改方式」暂时关闭（会清空题目与错题，风险较高）'

// 改批改方式（练习册 / 答案库 / 日常作业 三者互转）并重批。
// 先 dryRun 预演拿影响面（题数 / 占位题干 / 错题数 / 判题数 / 题目资产 + 任务名变化 + warnings），
// 老师确认后再带 dryRun:false 实跑。字段口径见 server/utils/taskRoute.js。
// 重练卷（错题重练/周练卷）后端会直接拒绝（code=blocked_retry_paper）。
export const convertTaskRoute = async (taskId, { target, resourceId = null, worksheetId = null, dryRun = true } = {}) => {
  if (!TASK_ROUTE_CONVERT_ENABLED) {
    throw new Error(TASK_ROUTE_CONVERT_DISABLED_HINT)
  }
  const data = await apiRequest(`/admin/tasks/${taskId}/convert-route`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ target, resourceId, worksheetId, dryRun }),
  })
  if (!dryRun) clearTasksCacheForTask(taskId)
  return data
}

const parseQuestionFields = (q) => {
  const parse = (val, fallback) => {
    if (!val) return fallback
    if (typeof val === 'string') {
      try { return JSON.parse(val) } catch (e) { return fallback }
    }
    return Array.isArray(val) ? val : fallback
  }
  return {
    ...q,
    options: parse(q.options, []),
    ai_tags: parse(q.ai_tags, []),
    manual_tags: parse(q.manual_tags, []),
    block_coordinates: q.block_coordinates
      ? (typeof q.block_coordinates === 'string' ? (() => { try { return JSON.parse(q.block_coordinates) } catch(e) { return null } })() : q.block_coordinates)
      : null
  }
}

export const getQuestionsByTask = async (taskId, useCache = true) => {
  const cacheKey = `questions_cache_v2_${taskId}` // v2: 软删片段曾进缓存显半截题，换键失效旧缓存

  if (useCache) {
    const cached = readCache(cacheKey, CACHE_MAX_AGE.QUESTIONS)
    if (cached) return cached
  }

  const data = await apiRequest(`/questions/task/${taskId}`)
  const questions = (data.questions || []).filter(q => !q.deleted_at).map(parseQuestionFields)

  if (questions.length) writeCache(cacheKey, questions)
  return questions
}

/**
 * 题目定位框「实测」（2026-09-20）。
 * 主 OCR 的 block_coordinates 是模型平铺整页的产物，不能直接用来画框；
 * 这里按页向后端要一次实测结果（后端只量一次并缓存），失败时返回空对象，调用方优雅降级。
 * @returns {Promise<{boxes: Object<string,{x,y,width,height}>, error?: string}>}
 */
export const refineQuestionBoxes = async (taskId, pageNumber, opts = {}) => {
  try {
    const body = { pageNumber }
    // [2026-10-09] 错题重练（paper）模式：题目挂在【原始作业 task】上，后端按 task_id
    // 查不到该页题目；调用方按卷面自上而下顺序传该页题目 id（取自 task.result.retryAlign
    // 的 pageNumber 分组），后端据此量框。不传时后端行为与改动前完全一致。
    if (Array.isArray(opts.questionIds) && opts.questionIds.length) {
      body.questionIds = opts.questionIds
      // 卷面编号（与 questionIds 同序）。重练卷题目记录带的是【原始作业题号】，与卷面编号
      // 不同 —— 不传的话后端会拿原题号喂模型，切段整体错位（见 server/index.js 注释）。
      if (Array.isArray(opts.questionLabels) && opts.questionLabels.length) {
        body.questionLabels = opts.questionLabels
      }
    }
    // 答案行锚点 {qid: bboxY}：后端锚点闸门核段框是否罩住本题答案行，
    // 段题配错的框整批作废不展示（2026-12-19晚周末卷16实锤）。
    if (opts.anchorYs && Object.keys(opts.anchorYs).length) body.anchorYs = opts.anchorYs
    // 答案行锚点横向范围 {qid:{y,left,right,center}}：同行并排小题左右分框依据
    if (opts.anchorBoxes && Object.keys(opts.anchorBoxes).length) body.anchorBoxes = opts.anchorBoxes
    // 手动「重新量框」（2026-12-21）：老师看框不对时强制重测，后端跳过缓存与
    // 失败备忘重新量（server/index.js refine-boxes 已支持 force）；自动流程不传。
    if (opts.force === true) body.force = true
    // 量框是长请求（后端多测择优上限170s）：必须放宽超时且不自动重发。
    // 旧口径默认30s超时+3次尝试，前端掐断后重发、后端旧请求还在量，
    // 同页叠出多轮量框连环打通道→全通道冷却（2026-12-19晚周末卷16实锤：
    // 页面2分钟报失败、后端诊断6分钟后才落）。失败重试由调用方按
    // retryAfterMs 节奏走，不在这里叠发。
    const data = await apiRequest(`/questions/task/${taskId}/refine-boxes`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      timeout: 210_000
    }, 1)
    return { boxes: data?.boxes || {}, error: data?.error || null, retryAfterMs: data?.retryAfterMs || null, boxPages: data?.boxPages || null, inflight: data?.inflight === true }
  } catch (e) {
    return { boxes: {}, error: e?.message || '实测定位框失败' }
  }
}

export const getQuestionsByIds = async (questionIds, studentId) => {  if (!questionIds || questionIds.length === 0) return []

  const data = await apiRequest('/questions/batch', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ids: questionIds, studentId })
  })
  return (data.questions || []).map(parseQuestionFields)
}

/**
 * 错题卷「整题入卷」扩展（2026-11-04 负责人口径）。
 *
 * 老师勾的是错题（往往只是某道大题的一个小问），学生需要看到整道题：
 * 同 task+页+题号的其余小问一并入卷，卷面才会连排成「10(1). 10(2). 10(3).」。
 * 判据（空 sub_no 兄弟 / 同 sub 内容冲突 / parent_stem 不一致不扩展）在
 * server/utils/questionGroupExpand.js —— 前端不得自己另写一份。
 *
 * ⛔ 渲染与组卷必须用同一个题单：先拿本函数的结果去拉题/渲染，
 *    再用同一份 ids 调 createGeneratedExam（后端会再兜底展开一次，幂等）。
 */
export const expandQuestionIdsForPaper = async (questionIds) => {
  const ids = Array.isArray(questionIds) ? questionIds.filter(Boolean) : []
  if (ids.length === 0) return { questionIds: [], groups: [], addedCount: 0 }
  try {
    const data = await apiRequest('/questions/expand-groups', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids })
    })
    const out = Array.isArray(data.questionIds) && data.questionIds.length > 0 ? data.questionIds : ids
    return { questionIds: out, groups: data.groups || [], addedCount: data.addedCount || 0 }
  } catch (e) {
    // 扩展失败不阻断组卷：退回原题单，行为与改动前一致
    console.warn('[expandQuestionIdsForPaper] 整题展开失败，使用原题单:', e?.message || e)
    return { questionIds: ids, groups: [], addedCount: 0 }
  }
}

// ── 错题「待补入」清单（2026-09-27）──
// 闸1 分层（2026-09-23 P2）把系统侧缺项（缺图/缺选项/缺答案/题型未定）的错题
// 自动记「本次不加入」放行、不拦卷。本接口列出这些欠账（按学生分组）：
// 补全元素后由后端「补全即补入」通道自动入册。免缓存：欠账状态随补图即时变化。
export const getGatePendingItems = async (studentId = null) => {
  const qs = studentId ? `?studentId=${encodeURIComponent(studentId)}` : ''
  const data = await apiRequest(`/wrong-questions/gate-pending${qs}`)
  return { total: data.total || 0, groups: data.groups || [] }
}

// 待补入清单「一键补入」：对元素已齐但尚未入册的题跑一次后端兜底清扫（幂等、经置信度闸）。
export const sweepGatePending = async () => {
  const data = await apiRequest('/wrong-questions/gate-pending/sweep', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({})
  })
  return { added: data.added || 0, complete: data.complete || 0, skipped: data.skipped || 0 }
}

// 配图「补裁」：对「有合格框却无图」的题重跑生产裁图（像素收紧、判非图形自动丢弃）。
// dryRun 只预演不写库。裁出图后由后端补入清扫自动入错题本。
export const recropFigures = async ({ dryRun = false, limit = 50 } = {}) => {
  const data = await apiRequest('/wrong-questions/figure-recrop', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ dryRun, limit })
  })
  return { scanned: data.scanned || 0, cropped: data.cropped || 0, rejected: data.rejected || 0, noPage: data.noPage || 0, inherited: data.inherited || 0 }
}

export const updateQuestion = async (id, updates) => {
  return apiRequest(`/questions/${id}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      content: updates.content,
      options: updates.options,
      answer: updates.answer,
      analysis: updates.analysis,
      question_type: updates.question_type,
      subject: updates.subject,
      status: updates.status,
      image_url: updates.image_url,
      is_correct: updates.is_correct,
      student_answer: updates.student_answer,
      ai_answer: updates.ai_answer,
      answer_source: updates.answer_source,
      geometry_image_url: updates.geometry_image_url,
      ai_tags: updates.ai_tags,           // 修复：使标签编辑落库
      review_status: updates.review_status, // 透传，不覆盖已有值（服务端用 COALESCE）
      source_type: updates.source_type     // 统一批改工作台：标记复核来源场景
    })
  })
}

/**
 * 搜索/筛选题目（轻量题目管理）
 * @param {Object} params - { keyword, subject, question_type, is_correct, status, student_id, limit, offset }
 */
export const searchQuestions = async (params = {}) => {
  const qs = Object.entries(params)
    .filter(([, v]) => v !== '' && v !== undefined && v !== null)
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
    .join('&')
  const data = await apiRequest(`/questions/search?${qs}`)
  return data // { success, questions, total, limit, offset }
}

export const rejudgeQuestion = async (questionId) => {
  return apiRequest(`/questions/${questionId}/rejudge`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({})
  })
}

// 教师工作台「AI 重解析」按钮（2026-09-23）：调答案引擎重算这一题的标准答案并写库。
// 默认仅在现有答案为空时覆盖；传 force=true 强制覆盖老师已填答案。
//
// 超时/重试口径（2026-09-23 实测修正）：这条链路 = 答案引擎调用（几秒~20s，
// kimi-k3 单页实测 21s）+ 后端若干次 DB 往返。前端默认 30s 超时 / 3 次重试会在
// 慢连接下把等待拉成 90s+ 并且 POST 被重放（重放会让引擎重复计费、答案可能分叉）。
// 故显式放宽到 3 分钟并禁重试（attempts=1）。
export const recomputeQuestionAnswer = async (questionId, { force = false } = {}) => {
  return apiRequest(`/questions/${questionId}/recompute-answer`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ force }),
    // ⚠️ 必须严格大于后端 `DEADLINE_MS`（2026-09-24 接入带图题视觉求解后为 210s），否则前端先断开、
    //    老师看到「请求超时」，而后端还在跑并可能已写库 —— 又变成「点了不知道发生了啥」。
    //    改后端 DEADLINE_MS 时必须同步改这里。
    timeout: 240_000
  }, 1)
}

// 「AI 重解析」状态查询（2026-10-10）：页面被整页重载/关闭后再回来时，用它续上进度。
// 服务端在途登记表里没有这道题（null）说明这次重算已经没人管了 → 前端退回普通按钮。
export const getRecomputeAnswerStatus = async (questionId) => {
  return apiRequest(`/questions/${questionId}/recompute-answer/status`)
}

// 题干行「解析」按钮的按需补全（2026-10-15 方案 A，2026-11-06 联动参考答案）：
// 解析缺失时点开现场生成；解析已在但参考答案为空时，后端直接从解析文本反填答案。
// 两条路径都写 answer 并重判结算，响应带 answer / answer_synced / is_correct，
// 前端据此同步 store 并清缓存 —— 老师点一次「解析」就能接着批改对错，
// 不用再走「AI 重解析」。⚠️ 不要在调用方另写一份答案同步判据。
// 超时口径与 recomputeQuestionAnswer 完全一致：后端 DEADLINE_MS=210s，前端必须严格
// 大于它（240s）且禁重试（attempts=1，防 POST 重放重复烧引擎额度）。
export const ensureQuestionAnalysis = async (questionId) => {
  return apiRequest(`/questions/${questionId}/ensure-analysis`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
    timeout: 240_000
  }, 1)
}

export const retryGeometry = async (questionId) => {
  return apiRequest(`/questions/${questionId}/retry-geometry`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({})
  })
}

// [人工兜底重绘] 取回模型已抽结构草稿 + 裁片 URL（供编辑器预载）
export const getGeometryStructure = async (questionId) => {
  return apiRequest(`/questions/${questionId}/geometry-structure`)
}

// [人工兜底重绘] 提交老师确认的几何结构 → 服务端确定性出清晰矢量图
export const saveGeometryStructure = async (questionId, structure) => {
  return apiRequest(`/questions/${questionId}/geometry-structure`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ structure })
  })
}

export const updateQuestionReviewStatus = async (questionId, reviewStatus, metadata = {}) => {
  return apiRequest(`/questions/${questionId}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ review_status: reviewStatus, review_metadata: metadata })
  })
}

export const recalculateTaskStats = async (taskId) => {
  return apiRequest(`/tasks/${taskId}/recalculate-stats`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({})
  })
}

export const updateQuestionTags = async (id, manualTags) => {
  return apiRequest(`/questions/${id}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ manual_tags: manualTags, tags_source: 'manual' })
  })
}

export const getWrongQuestionsByStudent = async (studentId, useCache = true) => {
  const cacheKey = `wrong_questions_cache_v2_${studentId}` // v2: 旧缓存缺 knowledge_point 且只截前100，诊断看错题计数对不上

  if (useCache) {
    const cached = readCache(cacheKey, CACHE_MAX_AGE.WRONG)
    if (cached) return cached
  }

  // 全量分页拉取：接口默认 limit=100 按 added_at 倒序截断，旧错题进不了列表，
  // 与诊断卡全时段待处理数对不上（2026-12-28 实数卡5 vs 列表1）。
  const wrongQuestions = []
  for (let offset = 0; ; offset += 500) {
    const data = await apiRequest(`/wrong-questions/student/${studentId}?limit=500&offset=${offset}`)
    const page = data.wrongQuestions || []
    wrongQuestions.push(...page)
    if (page.length < 500 || wrongQuestions.length >= (data.total ?? wrongQuestions.length)) break
  }

  const questionIds = wrongQuestions.map(wq => wq.question_id).filter(Boolean)
  let questionsMap = {}

  if (questionIds.length > 0) {
    try {
      const qData = await getQuestionsByIds(questionIds)
      for (const q of qData) {
        questionsMap[q.id] = q
      }
    } catch (error) {
      console.warn('获取题目详情失败，使用错题本原始数据:', error.message)
    }
  }

  const result = wrongQuestions.map(wq => {
    const dbQuestion = questionsMap[wq.question_id] || {}

    // 自包含字段优先：wrong_questions 自身字段覆盖 questions 表字段
    // [2026-09-21 整题裁片下线] 这里原先把 wq.question_image_url（学生卷面上按 block_coordinates
    // 裁的整题裁片 = 配图 B）当作题目图下发。B 已在写入侧下线，错题本题图统一走题目自身字段：
    // geometry_image_url（配图 A）/ image_url。留痕要看整页原图走 full_image_url。
    const hasSelfContained = wq.content || wq.correct_answer || wq.student_answer
    if (hasSelfContained || !dbQuestion.id) {
      return {
        ...wq,
        question: {
          id: dbQuestion.id || wq.id,
          content: wq.content || dbQuestion.content || null,
          subject: wq.subject || dbQuestion.subject || null,
          image_url: dbQuestion.geometry_image_url || dbQuestion.image_url || null,
          // 整页原图（一定包含本题），供错题详情“查看原图”兜底使用
          full_image_url: dbQuestion.image_url || wq.page_image_url || null,
          // 配图显示链字段透传（getGeometryDisplayUrl 入参）：干净产物不下发的话
          // 自包含错题在移动端永远只能看到模糊裁片，与旧记录分支（整行展开）不对齐
          geometry_image_url: dbQuestion.geometry_image_url || null,
          clean_geometry_svg: dbQuestion.clean_geometry_svg || null,
          clean_geometry_image_url: dbQuestion.clean_geometry_image_url || null,
          display_image_type: dbQuestion.display_image_type || null,
          tikz_svg_url: dbQuestion.tikz_svg_url || null,
          geometry_manual_override: dbQuestion.geometry_manual_override || null,
          tikz_status: dbQuestion.tikz_status || null,
          asset_last_error: dbQuestion.asset_last_error || null,
          answer: wq.correct_answer || dbQuestion.answer || null,
          student_answer: wq.student_answer || dbQuestion.student_answer || null,
          question_type: wq.question_type || dbQuestion.question_type || 'choice',
          answer_source: dbQuestion.answer_source || 'worksheet',
          is_correct: dbQuestion.is_correct !== undefined ? dbQuestion.is_correct : false,
          ai_tags: dbQuestion.ai_tags || [],
          manual_tags: dbQuestion.manual_tags || [],
          tags_source: dbQuestion.tags_source || 'ai',
          knowledge_point: dbQuestion.knowledge_point || null,
          source_kind: dbQuestion.source_kind || null,
          wrong_count: wq.error_count || dbQuestion.wrong_count || 1,
          block_coordinates: wq.block_coordinates || dbQuestion.block_coordinates || null,
          task_id: dbQuestion.task_id || null,
        }
      }
    }

    // 旧记录：从 questions 表合并
    return { ...wq, question: dbQuestion ? { ...dbQuestion, full_image_url: dbQuestion.image_url || null } : null }
  })

  writeCache(cacheKey, result)
  return result
}

// 分页拉取错题（移动端错题本滚动加载）。返回值含 total / counts 生命周期计数。
// 免缓存：由调用方自行 writeCache 合并已加载数组，避免与 getWrongQuestionsByStudent 的整段缓存互相覆盖。
export const fetchWrongQuestionsPage = async (studentId, { limit = 100, offset = 0, signal } = {}) => {
  const data = await apiRequest(`/wrong-questions/student/${studentId}?limit=${limit}&offset=${offset}`, { signal })
  return {
    wrongQuestions: data.wrongQuestions || [],
    total: data.total ?? 0,
    counts: data.counts || null
  }
}

// 跨学生全库错题检索（r260 · 2026-10-10）：老师按题干关键字找一道题，不预设学生。
// 只读搜索，免缓存（每次输入词不同，缓存无意义）；结果带 student_name + task_id/question_id
// 供「去原卷编辑」直达。q 为空时后端返回空集。
// [2026-10-14 移动端自由组卷] ⛔ studentId 为**可选**参数（纯加法）：
//   不传 = 跨学生全库，PC 既有调用点（WrongBookSearch.vue:312）行为一字不变。
//   传了 = 只搜该生错题。移动端错题本有 currentStudent 上下文，**必须**传 ——
//   否则会把别的学生的题勾进这个学生的重练卷（组卷是 per-student 的）。
//   后端对非法 studentId 直接 400，不会静默降级成全库搜。
export const searchWrongQuestions = async (q, { limit = 50, studentId = '' } = {}) => {
  const parts = [`q=${encodeURIComponent(q)}`, `limit=${limit}`]
  if (studentId) parts.push(`studentId=${encodeURIComponent(studentId)}`)
  const data = await apiRequest(`/wrong-questions/search?${parts.join('&')}`)
  return {
    items: data.items || [],
    total: data.total ?? 0,
    truncated: !!data.truncated
  }
}

// ── 错题组卷（2026-10-13 错题管理扩展 M4）──
//
// 老师要「按知识点把全班错题组一张专项训练卷」。后端**不需要新写聚合** ——
// 考法库的 kp-ranking / kp-questions 已经把「题目 ↔ 知识点 ↔ 跨学生错次/错的人数」
// 全聚好了（server/routes/teachingQuestionTypes.js:396 / :448）。
// 本页只做两件后端没做的事：① 前端按「共错人数」重排（后端按错次排序，
// 但「5 人各错 1 次」比「1 人错 5 次」更该全班讲）；② 勾选 + 出卷。
//
// ⛔ 不改 kp-questions 的排序：它同时被考法库页与周末班课件消费，
//   改排序会连带影响那两处。排序差异在前端解决。
export const getKpRanking = async ({ days = 30, limit = 0 } = {}) => {
  const data = await apiRequest(`/teaching-question-types/kp-ranking?days=${encodeURIComponent(days)}&limit=${encodeURIComponent(limit)}`)
  return { nodes: data.nodes || [], stats: data.stats || {} }
}

export const getKpQuestions = async ({ kpId, days = 0, limit = 200, includeChildren = true, onlyWrong = true } = {}) => {
  const p = new URLSearchParams({
    kpId: String(kpId || ''),
    includeChildren: includeChildren ? '1' : '0',
    onlyWrong: onlyWrong ? '1' : '0',
    days: String(days),
    limit: String(limit),
  })
  const data = await apiRequest(`/teaching-question-types/kp-questions?${p}`)
  return { questions: data.questions || [], kp: data.kp || null, scope: data.scope || null }
}

export const getLatestJudgements = async (studentId, questionIds) => {
  return apiRequest('/judgements/latest', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ studentId, questionIds })
  })
}

export const addWrongQuestions = async (studentId, questionIds) => {
  return apiRequest('/wrong-questions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ studentId, questionIds })
  })
}

export const updateWrongQuestionStatus = async (id, status, extraFields = {}) => {
  return apiRequest(`/wrong-questions/${id}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ status, ...extraFields })
  })
}

export const upsertWrongQuestionStatus = async (studentId, questionId, status, isCorrect) => {
  return apiRequest(`/wrong-questions/upsert`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ studentId, questionId, status, isCorrect })
  })
}

// 批量更新错题状态（Phase 1 优化）
export const batchUpsertWrongQuestionStatus = async (studentId, results) => {
  return apiRequest(`/wrong-questions/batch-upsert`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      studentId,
      results: results.map(r => ({
        questionId: r.questionId,
        status: r.status,
        isCorrect: r.isCorrect
      }))
    })
  })
}

export const deleteWrongQuestion = async (id) => {
  return apiRequest(`/wrong-questions/${id}`, { method: 'DELETE' })
}

export const deleteTask = async (taskId) => {
  return apiRequest(`/tasks/${taskId}`, { method: 'DELETE' })
}

export const deleteGeneratedExam = async (id) => {
  return apiRequest(`/generated-exams/${id}`, { method: 'DELETE' })
}

// 删除重练卷并回滚（拿错试卷作答）：答卷、题目判定、掌握度、错题档位
// 一并恢复到交卷前；说不清的情况后端 409 拒绝并说明原因。
export const deleteGeneratedExamWithRollback = async (id) => {
  // 写操作不重试：删成功后重试只会撞 404，把成功报成失败
  return apiRequest(`/generated-exams/${id}/delete-with-rollback`, {
    method: 'POST',
    body: JSON.stringify({ confirm: true })
  }, 1)
}

// 重练卷行 → 前端统一形状（单学生接口与批改中心一次拿全共用一份映射，
// 不许两处各写一套、字段悄悄分叉）。
const mapGeneratedExam = (exam) => ({
  id: exam.id,
  student_id: exam.student_id,
  name: exam.name || `错题卷-${exam.created_at ? exam.created_at.slice(5,10) : new Date().toISOString().slice(5,10)}`,
  question_ids: exam.question_ids || [],
  // 这里原来把 status 压成 'graded' / 'ungraded' 二值，把 'grading' 吞掉了，
  // 导致移动端「等待作答 / 已提交答卷 / 正在批改 / 等待复核」四档全部塌成「待完成」
  // （蔡怡希 · 错题再测-0911 已批完待复核，显示的却是「待完成」）。
  // 现在原样透出后端状态；阶段判定统一走 src/domain/retryExamStage.js。
  status: exam.status,
  answer_sheets: Array.isArray(exam.answer_sheets) ? exam.answer_sheets : [],
  created_at: exam.created_at,
  graded_at: null,
  source: 'generated',
  correct_count: exam.correct_count || 0,
  wrong_count: exam.wrong_count || 0,
  total_count: exam.total_count || 0,
  not_answered_count: exam.not_answered_count || 0,
  excluded_count: exam.excluded_count || 0,
  // 活数：现在点进去真能判定的待定题数（结算快照 not_answered_count 之外另给）
  actionable_unjudged_count: exam.actionable_unjudged_count ?? null,
  // 搜索定位带入的50份外旧卷标记，顶部计数须排除（见批改中心 countedTasks）
  in_default_window: exam.in_default_window !== false
})

// ── 批改中心一次拿全（2026-12-24）──
// 旧链路每个学生 2 个请求、十几个学生三十多个请求排队，正是批改中心
// 「正在同步 AI 批改任务」一直慢的根源。现在 1 个请求拿全学生+作业+重练卷；
// 上次结果存本地，进页面先秒开旧列表、后台再刷新替换（peek 不看 TTL，
// 但每次进页面必发真请求，旧数字只垫一瞬间、不会停在旧数上）。
export const gradeCenterQueueCacheKey = (studentId) =>
  `grade_center_queue_v1_${studentId || 'all'}`

export const peekGradeCenterQueue = (studentId) => {
  const cached = peekCache(gradeCenterQueueCacheKey(studentId))
  return cached && Array.isArray(cached.students) && Array.isArray(cached.tasks)
    ? cached
    : null
}

export const getGradeCenterQueue = async (studentId, search = '') => {
  const params = new URLSearchParams()
  if (studentId) params.set('studentId', studentId)
  // 搜索定位走服务端（停课生/每人50份之外的旧卷本地列表里没有）
  if (search) params.set('q', search)
  const query = params.toString() ? `?${params.toString()}` : ''
  const data = await apiRequest(`/grade-center/queue${query}`)
  const payload = {
    students: data.students || [],
    tasks: data.tasks || [],
    generatedExams: (data.generatedExams || []).map(mapGeneratedExam),
  }
  if (!search) writeCache(gradeCenterQueueCacheKey(studentId), payload)
  return payload
}

/**
 * 组卷列表缓存 key（带版本）。
 * v2（2026-09-14）：缓存里改为保存**原始 exam.status + 答卷行 answer_sheets**。
 * 旧 key 存的是被压成 'graded'/'ungraded' 二值的数据（'grading' 已丢失），
 * 不升版本会让新文案看起来"改了没生效"。
 */
export const generatedExamsCacheKey = studentId => `generated_exams_cache_v2_${studentId}`

export const getGeneratedExamsByStudent = async (studentId, useCache = true) => {
  const cacheKey = generatedExamsCacheKey(studentId)

  if (useCache) {
    const cached = readCache(cacheKey, CACHE_MAX_AGE.GENERATED)
    if (cached) return cached
  }

  const data = await apiRequest(`/generated-exams/student/${studentId}`)
  const exams = data.generatedExams || []

  const result = exams.map(mapGeneratedExam)
  if (exams.length) writeCache(cacheKey, result)
  return result
}

// 按 ID 获取单个组卷（扫码批改：二维码只含组卷ID）
export const getGeneratedExamById = async (examId) => {
  const data = await apiRequest(`/generated-exams/${examId}`)
  return data.exam
}

// 组卷「批改详情」只读数据源（移动端批改详情逐题卡片视图专用）。
// 返回 { pages: [{page, imageUrl}], marks: [{questionId, label, verdict, matchedBy, page, bbox,
//        studentAnswer, question}] }。question = {content, options, answer, analysis,
//        questionType, questionNumber, aiSelfCheckPassed, aiSelfCheckIssues}（questions 表权威内容，
//        查不到为 null）。
// 判定为人工复核优先口径（服务端 classifyQuestionResult），定位框只来自 retryAlign
// 的答卷图坐标系 —— 与 PC PaperViewerPanel 同源，见 server/utils/gradingDetailView.js。
export const getExamGradingDetail = async (examId) => {
  const data = await apiRequest(`/generated-exams/${examId}/grading-detail`)
  return data.detail
}

// 错题重练任务入口（二维码 = /retry-task/:id）：拉取任务详情 + 关联批改任务状态
export const getRetryTask = async (taskId) => {
  const data = await apiRequest(`/retry-tasks/${taskId}`)
  return data.task
}

/**
 * 把上传后的 AI 批改任务挂到重练卷上，并把卷置 grading。
 *
 * 唯一实现：二维码入口页（移动端 RetryTask）与 PC 批改中心「补传答卷」都调本函数。
 * 卷是否「已交卷」的权威判据仍是 tasks.generated_exam_id（见 utils/retryPaperState.js），
 * 本接口只负责把 retry_task_id / status 同步过去，避免两端各写一套 PATCH。
 */
export const linkRetryTask = async (examId, retryTaskId) => {
  return apiRequest(`/retry-tasks/${examId}/link`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ retryTaskId })
  })
}

export const createGeneratedExam = async (examData) => {
  const data = await apiRequest('/generated-exams', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      studentId: examData.student_id,
      name: examData.name || `错题卷-${new Date().toISOString().slice(5,10)}`,
      questionIds: examData.question_ids || []
    })
  })
  clearCache(generatedExamsCacheKey(examData.student_id))
  return data.exam
}

// 更新组卷题单/名称（服务端守卫：已批改或已有答卷任务引用时返回 409）
// 仅供周报再测卷幂等复用，普通组卷不走此接口
export const updateGeneratedExam = async (examId, { name, questionIds } = {}) => {
  const data = await apiRequest(`/generated-exams/${examId}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, questionIds })
  })
  return data.exam
}

export const markGeneratedExamGraded = async (examId) => {
  const data = await apiRequest(`/generated-exams/${examId}/graded`, {
    method: 'PUT'
  })
  return data
}

// 批改组卷试卷（含掌握度进阶逻辑）
export const gradeGeneratedExam = async (examId, studentId, results) => {
  const data = await apiRequest(`/generated-exams/${examId}/grade`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      studentId,
      results: results.map(result => ({
        ...result,
        skipWrongBook: result.skipWrongBook === true
      }))
    })
  })
  return data
}

export const uploadImage = async (file, studentId) => {
  const formData = new FormData()
  formData.append('files', file)
  if (studentId) formData.append('studentId', studentId)

  const data = await apiRequest('/upload', {
    method: 'POST',
    body: formData
  })

  return data.url
}

// ── 练习册 API ──

export const getWorksheets = async () => {
  const data = await apiRequest('/worksheets')
  return data.worksheets || []
}

export const getWorksheet = async (id) => {
  const data = await apiRequest(`/worksheets/${id}`)
  return data.worksheet
}

export const createWorksheet = async ({ name, subject, grade }) => {
  const data = await apiRequest('/worksheets', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, subject, grade })
  })
  return data.worksheet
}

export const deleteWorksheet = async (id) => {
  return apiRequest(`/worksheets/${id}`, { method: 'DELETE' })
}

// 练习册发布。返回 { worksheet, publishRisk }。
// 通用规则（发布闸门，见 AGENTS.md）：答案库有疑似错位/缺失风险时后端 409 拦截
// （code=PUBLISH_RISKY，附 risk.issues）；教师二次确认后带 force=true 强制放行。
export const updateWorksheetStatus = async (id, status, options = {}) => {
  const data = await apiRequest(`/worksheets/${id}/status`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ status, ...(options.force ? { force: true } : {}) })
  })
  return data
}

// 发布前只读风险评估（不改变状态）：审核页「确认发布」前调用，
// risk.blocking 为 true 时应弹窗列出 risk.issues 请教师确认。
export const getWorksheetPublishRisk = async (id) => {
  const data = await apiRequest(`/worksheets/${id}/publish-risk`)
  return data.risk
}

// 答案册完整性体检（2026-09-22）：上传答案册后立刻查，把「哪个单元缺哪几个题号」报给老师去补。
// 返回 { ok, summary, problem_units, messages }；后端只读不写。
export const getWorksheetAnswerCoverage = async (id) => {
  const data = await apiRequest(`/worksheets/${id}/answer-coverage`)
  return data.coverage
}

// 练习册答案清单。答案条数多时解析侧返回较慢，沿用原 axios 客户端的 120 秒上限。
export const getWorksheetAnswers = async (id) => {
  const data = await apiRequest(`/worksheets/${id}/answers`, { timeout: 120000 })
  return data.answers || []
}

// 教师修订单条练习册答案。retries 传 1，避免重试把同一条修订写两次。
export const updateWorksheetAnswer = async (id, answerId, data) => {
  const result = await apiRequest(`/worksheets/${id}/answers/${answerId}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data)
  }, 1)
  return result.answer
}

export const getStudentWorksheetSetting = async (studentId, subject) => {
  const data = await apiRequest(`/worksheets/student-settings/${studentId}?subject=${encodeURIComponent(subject)}`)
  return data.setting || null
}

export const upsertStudentWorksheetSetting = async (studentId, subject, worksheetId) => {
  return apiRequest('/worksheets/student-settings', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ studentId, subject, worksheetId })
  })
}

// ── 统一资源 API ──
// 2026-10-18（负责人裁决）：「试卷答案库」随 exam 答案库批改路线一并下线——
// getResources / createResource / deleteResource / updateResource / getResourceAnswers /
// updateResourceAnswers / updateResourceAnswerStatus 已删（全仓无调用方）。
// 2026-10-20：最后的 getResource 也删了。它只被复核页的 archiveState 轮询使用，
// 而那个状态对非 exam 任务恒为 hidden（线上 exam 任务 0 条）⇒ 已无前端调用方。
// resources 路由自此前后端都不再有前端调用，详见 _普通试卷-弱化或砍掉-产品评审-20261018.md。

export const uploadPdf = async (id, file, precomputedAnswers = null, isCombined = false) => {
  const fd = new FormData()
  fd.append('file', file)
  if (precomputedAnswers) {
    fd.append('precomputed_answers', JSON.stringify(precomputedAnswers))
  }
  fd.append('is_combined', isCombined ? 'true' : 'false')
  const data = await apiRequest(`/worksheets/${id}/parse-pdf`, {
    method: 'POST',
    body: fd,
    // PDF 解析走大模型，耗时远超普通请求，放宽到 10 分钟
    timeout: 10 * 60 * 1000
  }, 1)
  return data
}

export const uploadQuestionPdf = async (id, file) => {
  const fd = new FormData()
  fd.append('file', file)
  const data = await apiRequest(`/worksheets/${id}/question-pdf`, {
    method: 'POST',
    body: fd,
    timeout: 10 * 60 * 1000
  }, 1)
  return data
}

export const uploadImages = async (id, files) => {
  const fd = new FormData()
  for (const f of files) fd.append('files', f)
  const data = await apiRequest(`/worksheets/${id}/parse-images`, {
    method: 'POST',
    body: fd,
    timeout: 10 * 60 * 1000
  }, 1)
  return data
}

// ── 试卷题库（2026-10-10）：纸质卷 → 结构化题目 → 跨卷勾题 → 讲义 PDF ──
// ⛔ 与「试卷答案库」共用 resources(type='exam') 行，但数据面不同（题目 vs 答案），互不干扰。
export const getPaperBankPapers = async () => {
  const data = await apiRequest('/paper-bank/papers')
  return data.papers || []
}

export const getPaperBankStats = async () => apiRequest('/paper-bank/stats')

export const createPaperBankPaper = async ({ name, grade, subject, examDate }) => {
  const data = await apiRequest('/paper-bank/papers', {
    method: 'POST',
    body: JSON.stringify({ name, grade, subject, examDate }),
  })
  return data.paper
}

export const updatePaperBankPaper = async (id, patch) => {
  const data = await apiRequest(`/paper-bank/papers/${id}`, {
    method: 'PUT',
    body: JSON.stringify(patch),
  })
  return data.paper
}

export const deletePaperBankPaper = (id) => apiRequest(`/paper-bank/papers/${id}`, { method: 'DELETE' })

// 清空全部试卷（级联删题目/答案/章节，只动 exam 类型）。重新上传解析前用。
export const deletePaperBankPapers = () => apiRequest('/paper-bank/papers', { method: 'DELETE' })

// ── 树形文件夹（2026-11-07）：文件夹可无限嵌套，题集是挂在文件夹下的叶子 ──
// 字段名与后端逐字对齐：folder_id / parent_id / sort_order / folderId。
export const getPaperBankFolders = async () => {
  const data = await apiRequest('/paper-bank/folders')
  return data.folders || []
}

export const createPaperBankFolder = async ({ name, parentId = null }) => {
  const data = await apiRequest('/paper-bank/folders', {
    method: 'POST',
    body: JSON.stringify({ name, parentId }),
  })
  return data.folder
}

export const updatePaperBankFolder = async (id, patch) => {
  const data = await apiRequest(`/paper-bank/folders/${id}`, {
    method: 'PUT',
    body: JSON.stringify(patch),
  })
  return data.folder
}

export const deletePaperBankFolder = (id) =>
  apiRequest(`/paper-bank/folders/${id}`, { method: 'DELETE' })

/** 把题集移进某个文件夹；folderId 传空 = 移回未归类。 */
export const movePaperBankPaper = (id, folderId) =>
  apiRequest(`/paper-bank/papers/${id}/folder`, {
    method: 'PUT',
    body: JSON.stringify({ folderId: folderId || null }),
  })

// 上传 PDF 或试卷照片触发解析。解析在服务端后台跑，本请求立即返回 ⇒ 不需要长超时。
// 2026-11-07：默认**追加**到所选题集；只有 replace=true（老师显式勾「重新解析」）才整卷重建。
export const parsePaperBankPaper = async (id, files, { replace = false } = {}) => {
  const fd = new FormData()
  for (const f of files) fd.append('files', f)
  if (replace) fd.append('replace', '1')
  return apiRequest(`/paper-bank/papers/${id}/parse`, { method: 'POST', body: fd }, 1)
}

// 上传**官方答案**（PDF 或照片）→ 复用练习册「预埋答案」链 → 答案库（标 official_verified）。
// 与题目解析是两个独立入口：题目进 resource_questions，答案进 resource_answers，
// 读的时候按 (resource_id, question_no, sub_no) 对上。
export const parsePaperBankAnswers = async (id, files) => {
  const fd = new FormData()
  for (const f of files) fd.append('files', f)
  return apiRequest(`/paper-bank/papers/${id}/parse-answers`, { method: 'POST', body: fd }, 1)
}

export const getPaperBankQuestions = async (resourceId) => {
  const data = await apiRequest(`/paper-bank/papers/${resourceId}/questions`)
  return data.questions || []
}

/**
 * 跨卷筛选 —— 「所有第 19 题」「所有压轴题」走这里。
 * @param {{resourceIds?:string[],questionNos?:number[],questionTypes?:string[],difficulties?:number[],tags?:string[],keyword?:string,limit?:number}} f
 */
export const searchPaperBankQuestions = async (f = {}) => {
  const qs = new URLSearchParams()
  const put = (k, v) => { if (Array.isArray(v) && v.length) qs.set(k, v.join(',')) }
  put('resourceIds', f.resourceIds)
  put('questionNos', f.questionNos)
  put('questionTypes', f.questionTypes)
  put('difficulties', f.difficulties)
  put('tags', f.tags)
  if (f.keyword) qs.set('keyword', f.keyword)
  if (f.sort) qs.set('sort', f.sort)
  if (f.limit) qs.set('limit', String(f.limit))
  const suffix = qs.toString() ? `?${qs.toString()}` : ''
  const data = await apiRequest(`/paper-bank/questions${suffix}`)
  return data.questions || []
}

export const updatePaperBankQuestion = async (id, patch) => {
  const data = await apiRequest(`/paper-bank/questions/${id}`, {
    method: 'PUT',
    body: JSON.stringify(patch),
  })
  return data.question
}

/**
 * 题库统计（2026-11-09 P0-3）：按难度 / 题型 / 标签聚合。
 * @param {string} [resourceId] 限定某个题集，不传则全库
 */
export const getPaperBankStatistics = async (resourceIds) => {
  const ids = Array.isArray(resourceIds) ? resourceIds.filter(Boolean) : (resourceIds ? [resourceIds] : [])
  const qs = ids.length ? `?resourceIds=${ids.join(',')}` : ''
  return apiRequest(`/paper-bank/statistics${qs}`)
}

/**
 * 截图收题（2026-11-06 加，11-07 改模型，11-17 迁到好题甄选）。
 * 服务端后台解析同款：请求立即返回，解析结果轮询 getPaperClipStatus 取。
 * ⛔ 目标容器（paperId）现在**不用传**：后端解析成系统收件箱，落库即自动进好题甄选。
 *    传了仍然写进指定题集（保留脚本/手工调用能力）。
 */
export const uploadPaperClips = async (files, sources = [], paperId = '', notes = []) => {
  const fd = new FormData()
  for (const f of files) fd.append('files', f)
  if (paperId) fd.append('paperId', paperId)
  // 来源与 files 按下标对齐；一个 JSON 字段避免 multer 把同名文本字段合并成数组。
  // sources = 链接/文字，notes = 视频时间点或备注（如「12:35 讲到辅助线」）。
  fd.append('sources', JSON.stringify(sources))
  fd.append('notes', JSON.stringify(notes))
  return apiRequest('/paper-bank/clips', { method: 'POST', body: fd }, 1)
}

/**
 * 截图识别进度（2026-11-17）。返回 { running, result }：
 * result 是最近一批的 { status:'done'|'failed', inserted, curatedAdded, emptyPages, message }。
 */
export const getPaperClipStatus = () => apiRequest('/paper-bank/clips/status')

// 改截图来源：链接 + 时间点/备注两项，按截图页码存在卷上，同页拆出的多题共享。
export const updatePaperClipSource = (id, source, note = '') =>
  apiRequest(`/paper-bank/questions/${id}/source`, {
    method: 'PUT',
    body: JSON.stringify({ source, note }),
  })

// 删单题（截图截错了 / 一张图多拆出一行时用）。只删这一行，不动卷。
export const deletePaperBankQuestion = (id) => apiRequest(`/paper-bank/questions/${id}`, { method: 'DELETE' })

/**
 * 批量更新题目（2026-11-08 批量操作 P0）：多选 → 一次改难度/标签。
 * @param {string[]} ids  题目行 id
 * @param {{difficulty?:number|null, tags?:string[]}} patch
 */
export const bulkUpdatePaperBankQuestions = (ids, patch) =>
  apiRequest('/paper-bank/questions/bulk', {
    method: 'PUT',
    body: JSON.stringify({ ids, patch }),
  })

/**
 * 批量删除题目（2026-11-08 批量操作 P0）。
 * @param {string[]} ids  题目行 id
 */
export const bulkDeletePaperBankQuestions = (ids) =>
  apiRequest('/paper-bank/questions/bulk', {
    method: 'DELETE',
    body: JSON.stringify({ ids }),
  })

/**
 * 单题改归属（2026-11-08）：把题目移到另一个题集。
 * 后端按「题号 = 一道题」整组搬（含各小问），题号接续到目标末尾，来源随题走。
 * 返回 { movedRows, movedQuestions, targetPaperName, undo }，undo 原样喂给下面的还原接口。
 */
export const movePaperBankQuestions = (ids, targetPaperId) =>
  apiRequest('/paper-bank/questions/move', {
    method: 'POST',
    body: JSON.stringify({ ids: Array.isArray(ids) ? ids : [ids], targetPaperId }),
  })

/** 撤销移动：把 move 返回的 undo 快照原样送回。原位置被占用时后端跳过并报数。 */
export const restorePaperBankQuestions = (items) =>
  apiRequest('/paper-bank/questions/restore', {
    method: 'POST',
    body: JSON.stringify({ items: items || [] }),
  })

export const clearAllCache = () => {
  try {
    localStorage.removeItem('cache_version')
    const keys = Object.keys(localStorage)
    for (const key of keys) {
      if (key.includes('_cache') || key.includes('_ts')) {
        localStorage.removeItem(key)
      }
    }
    console.debug('所有缓存已清除')
  } catch (e) {
    console.error('清除缓存失败:', e)
  }
}

// 手动指定 task 的某页归属到某个 unit，并重新批改该页
export const regradeTaskPageWithUnit = async (taskId, pageNumber, unitKey) => {
  const data = await apiRequest(`/worksheets/tasks/${taskId}/pages/${pageNumber}/unit`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ unitKey })
  })
  return data
}

export const clearStudentCaches = (studentId) => {
  try {
    const studentCacheKeys = [
      `tasks_cache_${studentId}`,
      `exams_cache_${studentId}`,
      `wrong_questions_cache_${studentId}`,
      generatedExamsCacheKey(studentId),
      // 全局摘要（/api/tasks/summary）：里面装着 pendingReviewPapers = 全系统待人工复核卷数，
      // 复核完成会直接把它从 N 改成 N-1。不清 ⇒ 侧栏「批改中心」徽标在最长 90s
      // （getTasksSummary 的 localStorage TTL）内一直显示旧数字，而同页 chip 已经是 0 ——
      // 2026-10-10 负责人截图：「批改中心已经是没有任务了，为什么左侧还是 1」。
      // 它跟 studentId 无关，但**任何**学生状态变化都会影响这个全局计数，
      // 所以凡调本函数（=凡学生数据变了）都必须连它一起清。
      'tasks_summary_cache',
    ]
    studentCacheKeys.forEach(key => {
      clearCache(key)
    })
    Object.keys(localStorage).forEach(key => {
      if (key.startsWith(`questions_cache_`)) {
        clearCache(key)
      }
    })
    console.debug(`学生 ${studentId} 的缓存已清除`)
  } catch (e) {
    console.error('清除学生缓存失败:', e)
  }
}

export const invalidateCache = (type, studentId) => {
  const keyMap = {
    students: 'students_cache',
    tasks: `tasks_cache_${studentId}`,
    wrong: `wrong_questions_cache_${studentId}`,
    questions: null,
    // 试卷列表缓存键是 generated_exams_cache_v2_（见 generatedExamsCacheKey），
    // 失效试卷缓存务必走 'generated'，不要新增 'exams' 旧键分支（exams_cache_ 是 v2 迁移前的 orphan 键，调用方从未使用）。
    generated: generatedExamsCacheKey(studentId),
    summary: 'tasks_summary_cache'
  }

  const key = keyMap[type]
  if (key) {
    clearCache(key)
  }
}

// ─────────────────────────────────────────────
// 周学习诊断报告
// ─────────────────────────────────────────────

/**
 * 构建周期查询参数（兼容旧版 weeks 参数）
 * @param {Object|number} opts - { mode?: 'week'|'month'|'all', offset?: number } 或旧版 weeks 数字
 */
function buildPeriodParams(opts) {
  if (typeof opts === 'number') return `weeks=${opts}`
  const mode = opts?.mode || 'week'
  const offset = opts?.offset ?? 0
  return `mode=${mode}&offset=${offset}`
}

/**
 * 获取某个学生的本周统计数据
 * @param {string} studentId
 * @param {Object|number} [opts] - { mode, offset } 或旧版 weeks 数字
 */
export const getWeeklyReport = async (studentId, opts = {}) => {
  return apiRequest(`/weekly-report/${studentId}?${buildPeriodParams(opts)}`)
}

/**
 * 获取所有学生的本周统计摘要
 * @param {Object|number} [opts] - { mode, offset } 或旧版 weeks 数字
 */
export const getAllWeeklyReports = async (opts = {}) => {
  return apiRequest(`/weekly-report?${buildPeriodParams(opts)}`)
}

// r137（负责人裁决）：「班级备课」与「我的讲义」属伪需求，
// 原 getTeachingDiagnosis / getTeachingDiagnosisDetail / getTeachingWrongPaper /
// exportWrongPaper 四个调用侧（仅工作台年级视图使用）随视图一并删除。

// ─────────────────────────────────────────────
// 白板讲题状态（teaching_marks）
// ─────────────────────────────────────────────

/**
 * 批量幂等写入白板「讲题状态」（已讲 / 要回炉 / 跳过）。
 *
 * 只写 teaching_marks —— 不触碰掌握度（wrong_questions.lifecycle_status /
 * knowledge_mastery）与判分字段（questions.review_status / is_correct）。
 * 老师标记「讲过」不等于学生会了。
 *
 * 读侧没有对应接口：白板题单由 lib/weekendHandout 的 buildHandout 产出时已把标记挂在每张 slide 的
 * `mark` / `reworkDue` 上，打开一次就拿到了。
 *
 * @param {Object} body - { grade, subject?, scopeKey?, marks: Array }
 * @param {{keepalive?: boolean}} [opts] - keepalive 用于 pagehide，尽力送达不等响应
 */
export const saveTeachingMarks = async (body, opts = {}) => {
  if (opts.keepalive) {
    // 页面正在卸载：apiRequest 的超时/重试机制在这里没意义，改用 keepalive 尽力送达。
    // 幂等 upsert，重复送达无副作用。
    try {
      await fetch(`${API_BASE}/teaching-marks`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body || {}),
        keepalive: true,
      })
    } catch {
      // 卸载路径不抛错：标记丢了最多下次重讲一遍，不值得打断关页
    }
    return { success: true, keepalive: true }
  }
  // 写操作不重试（retries=1）：失败时调用方保留待落盘队列，下次 flush 自然重发
  return apiRequest('/teaching-marks', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body || {}),
  }, 1)
}

// ─────────────────────────────────────────────
// 知识点驱动学习数据层（成长中心）
// ─────────────────────────────────────────────

/**
 * 获取学生的知识点掌握度列表
 * @param {string} studentId
 * @param {string} [subject] 学科过滤（如 '数学'）
 */
export const getKnowledgeMastery = async (studentId, subject) => {
  const params = new URLSearchParams({ studentId })
  if (subject) params.set('subject', subject)
  const data = await apiRequest(`/knowledge/mastery?${params.toString()}`)
  return data.mastery || []
}

/**
 * 获取知识树（嵌套结构）
 * @param {string} [subject]
 */
export const getKnowledgeTree = async (subject) => {
  const params = new URLSearchParams()
  if (subject) params.set('subject', subject)
  const data = await apiRequest(`/knowledge/tree?${params.toString()}`)
  return data.tree || []
}

/**
 * 获取单题关联的知识点
 * @param {string} questionId
 */
export const getQuestionKnowledge = async (questionId) => {
  const data = await apiRequest(`/questions/${questionId}/knowledge`)
  return data.knowledge || []
}

// ─────────────────────────────────────────────
// 变式题 API
// ─────────────────────────────────────────────

/**
 * 获取某题的所有变式题（按策略分组）
 * @param {string} questionId
 */
export const getQuestionVariants = async (questionId) => {
  const data = await apiRequest(`/variants/${questionId}`)
  return data.variants || {}
}

/**
 * 为某题生成 4 种变式题（AI 在线生成）
 * @param {string} questionId
 * @param {string} [kpName]
 * @returns {Promise<{generated: number, variants: Array}>}
 */
export const generateQuestionVariants = async (questionId, kpName = null) => {
  return apiRequest(`/variants/${questionId}/generate`, {
    method: 'POST',
    body: JSON.stringify({ kpName }),
  })
}

// ─────────────────────────────────────────────
// 薄弱点推荐 API
// ─────────────────────────────────────────────

/**
 * 获取单个学生的薄弱知识点
 * @param {string} studentId
 * @param {Object} [opts]
 */
export const getStudentWeakness = async (studentId, opts = {}) => {
  const params = new URLSearchParams()
  if (opts.limit) params.set('limit', String(opts.limit))
  if (opts.threshold) params.set('threshold', String(opts.threshold))
  const q = params.toString()
  const data = await apiRequest(`/weakness/student/${studentId}${q ? '?' + q : ''}`)
  return data.weakness || []
}

/**
 * 定向重练卷组卷口径：按考点（**含子考点**）取该生「待重练」错题的 question_id。
 *
 * ⛔ 口径在后端（weaknessService.getRetryQuestionIdsByKp）——「哪道题挂在这个考点下」
 *    是知识点关联的事，前端不自己按字段猜，避免两端各算一份。
 *
 * @param {string} studentId
 * @param {string[]} kpIds 考点 id（薄弱考点，或它的前置考点）
 * @returns {Promise<string[]>}
 */
export const getRetryQuestionIdsByKp = async (studentId, kpIds = []) => {
  const ids = (kpIds || []).filter(Boolean)
  if (!studentId || ids.length === 0) return []
  const data = await apiRequest(`/weakness/student/${studentId}/retry-questions?kpIds=${encodeURIComponent(ids.join(','))}`)
  return Array.isArray(data?.questionIds) ? data.questionIds : []
}

// 第 91 轮：「成长中心」下线后，前端唯一的调用方（GrowthWorkbench）已随页删除，
// 这里的前端封装一并移除。后端 /weakness/recommend 是共享路由，保留不动。

export const getQuestionAssets = async (questionId, type = null) => {
  const qs = type ? `?type=${encodeURIComponent(type)}` : ''
  const data = await apiRequest(`/questions/${questionId}/assets${qs}`)
  return data?.assets || []
}

// ── 好题甄选（2026-11-17）────────────────────────────────────────
// 只读写 curated_questions（引用+标签），题目内容由后端实时 JOIN 原表取回。
export const listCuratedQuestions = (filters = {}) => {
  const qs = new URLSearchParams()
  if (filters.sourceType) qs.set('sourceType', filters.sourceType)
  if (Array.isArray(filters.tags) && filters.tags.length) qs.set('tags', filters.tags.join(','))
  if (Array.isArray(filters.chapterIds) && filters.chapterIds.length) qs.set('chapters', filters.chapterIds.join(','))
  if (filters.keyword) qs.set('keyword', filters.keyword)
  if (filters.sort) qs.set('sort', filters.sort)
  const suffix = qs.toString() ? `?${qs.toString()}` : ''
  return apiRequest(`/curated-questions${suffix}`)
}
export const queryCuratedStatus = (sourceType, sourceIds) =>
  apiRequest('/curated-questions/status/query', {
    method: 'POST',
    body: JSON.stringify({ sourceType, sourceIds }),
  })
export const addCuratedQuestion = (sourceType, sourceId, tags) =>
  apiRequest('/curated-questions', {
    method: 'POST',
    body: JSON.stringify({ sourceType, sourceId, tags }),
  })
export const removeCuratedQuestion = (sourceType, sourceId) =>
  apiRequest('/curated-questions', {
    method: 'DELETE',
    body: JSON.stringify({ sourceType, sourceId }),
  })
export const updateCuratedQuestion = (id, patch) =>
  apiRequest(`/curated-questions/${id}`, {
    method: 'PUT',
    body: JSON.stringify(patch),
  })

/** AI 批量给甄选题挂教材章节（综合题可挂多章）。force=true 重挂已有章节的题。 */
export const autoTagCuratedChapters = (grade = '初三', force = false, ids = null) =>
  apiRequest('/curated-questions/auto-chapter', {
    method: 'POST',
    body: JSON.stringify({ grade, force, ...(ids ? { ids } : {}) }),
  })
