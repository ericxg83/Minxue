import { requestJson, TIMEOUT, warmUpConnection, isBackendSuspended } from './httpCore'

const API_BASE = import.meta.env.VITE_API_URL || '/api'

// 计算单个文件的 SHA-256，返回 64 字符 hex
// 用于服务端去重（X-Content-Hashes 头），同图重传直接复用旧 task。
// crypto.subtle 在 HTTPS / localhost 下可用，失败时返回 null，服务端按无 hash 走原逻辑。
const sha256Hex = async (blob) => {
  try {
    const buf = await blob.arrayBuffer()
    const hashBuf = await crypto.subtle.digest('SHA-256', buf)
    return Array.from(new Uint8Array(hashBuf))
      .map(b => b.toString(16).padStart(2, '0'))
      .join('')
  } catch (e) {
    console.warn('[taskService] SHA-256 计算失败，跳过去重:', e.message)
    return null
  }
}

// 多文件并行算 hash，按顺序返回 hex 数组；任一失败整组返回 null
const computeContentHashes = async (files) => {
  const results = await Promise.all(files.map(f => sha256Hex(f)))
  if (results.some(r => !r)) return null
  return results
}

// 统一走 httpCore：上传请求此前既没有超时也没有重试，一次 Render 冷启动或
// 4G/WiFi 切换就会让 fetch 永久挂起或直抛 Failed to fetch，用户只看到"网络错误"。
const apiRequest = async (path, options = {}) => {
  console.debug('📡📡📡 [API] === REQUEST START ===')
  console.debug('📡 [API] URL:', `${API_BASE}${path}`)
  console.debug('📡 [API] Method:', options.method || 'GET')
  console.debug('📡 [API] Options:', options)
  try {
    const data = await requestJson(path, {
      method: options.method,
      headers: options.headers,
      body: options.body,
      // 只有真正带文件的上传才放宽到 180s；普通查询沿用 30s，
      // 否则轮询卡在死连接上要等 6 分钟才报错。
      timeout: options.timeout || (options.body instanceof FormData ? TIMEOUT.UPLOAD : TIMEOUT.DEFAULT),
      attempts: options.attempts
    })
    console.debug('📡 [API] Response data (first 300 chars):', JSON.stringify(data).substring(0, 300))
    console.debug('📡📡📡 [API] === REQUEST SUCCESS ===')
    return data
  } catch (error) {
    console.error('💥💥💥 [API] REQUEST FAILED:', error.code || '', error.message)

    // 2026-09-02：409 EXISTING_FAILED_TASK 是"已上传过相同内容、上次批改失败"的
    // 去重信号，需要让上层弹"已上传过"提示而不是"请求失败"。
    // 抛带 code 的 Error 让 uploadViaBackend 识别。
    const payload = error?.payload
    if (error?.status === 409 && payload?.error === 'EXISTING_FAILED_TASK') {
      const conflictErr = new Error(payload.message || '已上传过相同内容试卷，上次批改失败')
      conflictErr.code = 'EXISTING_FAILED_TASK'
      conflictErr.existingTask = payload.existingTask || null
      throw conflictErr
    }
    throw error
  }
}

// 上传前的连接预热：Render 实例休眠时首请求要 30~60s，直接拿几 MB 的图片去撞
// 冷启动窗口必然失败。先打一次 /health 把实例唤醒（等够 60s，见 httpCore），
// 等待超过 2.5s 回调 onStatus('waking') 让 UI 显示「正在唤醒服务器…」。
const warmUpBeforeUpload = (onStatus) =>
  warmUpConnection(60_000, { onSlow: () => onStatus?.('waking') }).catch(() => false)

// ── 前端直传上海 OSS（2026-12-12，C 进阶版）──
// 旧链路：图片整包 POST 到 Oregon 后端 → 后端串行逐张转存回上海 OSS。
// 直传：presign（去重先行）→ 多页并行直传 oss-cn-shanghai → complete 建任务。
// 任一环节失败自动回退旧路径，用户无感；HEIC 需后端转码，整批走旧路径。
const isHeicFile = (f) =>
  /^image\/(heic|heif)$/i.test(f?.type || '') || /\.(heic|heif)$/i.test(f?.name || '')

const postFileToOss = async (upload, file) => {
  // R2 直传：预签名 PUT（单 key 短时效），与旧 OSS POST policy 分流
  if (upload.method === 'PUT') {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 120_000)
    try {
      const resp = await fetch(upload.host, {
        method: 'PUT',
        headers: { 'Content-Type': upload.contentType },
        body: file,
        signal: controller.signal,
      })
      if (!resp.ok) throw new Error(`直传 R2 失败: HTTP ${resp.status}`)
    } finally { clearTimeout(timer) }
    return
  }
  const form = new FormData()
  form.append('key', upload.key)
  form.append('policy', upload.policy)
  form.append('OSSAccessKeyId', upload.accessKeyId)
  form.append('signature', upload.signature)
  form.append('Content-Type', upload.contentType)
  form.append('success_action_status', '200')
  form.append('file', file) // file 必须是最后一个字段（OSS POST 约定）
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 120_000)
  try {
    const resp = await fetch(upload.host, { method: 'POST', body: form, signal: controller.signal })
    if (!resp.ok) {
      const text = await resp.text().catch(() => '')
      throw new Error(`直传 OSS 失败: HTTP ${resp.status} ${text.slice(0, 200)}`)
    }
  } finally {
    clearTimeout(timer)
  }
}

const uploadViaDirect = async (meta, files, contentHashes) => {
  const presign = await apiRequest('/tasks/upload/presign', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      ...meta,
      files: files.map(f => ({ name: f.name, size: f.size, type: f.type || '' })),
      contentHashes: contentHashes || []
    })
  })
  // 去重命中：presign 直接返回复用结果（与旧路径同形态），图不用传
  if (presign?.dedup) return presign
  const uploads = presign?.uploads
  if (!Array.isArray(uploads) || uploads.length !== files.length) {
    throw new Error('直传签发结果异常')
  }
  // 多页并行直传
  await Promise.all(uploads.map((upload, i) => postFileToOss(upload, files[i])))
  return apiRequest('/tasks/upload/complete', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      ...meta,
      files: uploads.map((upload, i) => ({ key: upload.key, fileName: files[i].name })),
      contentHashes: contentHashes || []
    })
  })
}

// 旧路径：整包 multipart 经后端中转（直传兜底，逻辑与直传改造前一致）
const uploadViaBackendMultipart = async (meta, files, contentHashes) => {
  const formData = new FormData()
  for (const [k, v] of Object.entries(meta)) {
    if (v != null && v !== '') formData.append(k, v)
  }
  for (const file of files) {
    formData.append('files', file)
  }
  const headers = {}
  if (contentHashes) headers['X-Content-Hashes'] = contentHashes.join(',')
  return apiRequest('/tasks/upload', {
    method: 'POST',
    body: formData,
    headers
  })
}

/**
 * 上传统一入口：预热 → 算 hash 去重 → 优先直传，失败回退旧路径。
 * 409 EXISTING_FAILED_TASK 是去重信号（上次批改失败），必须上抛给 UI，
 * 不能回退（回退只会再撞一次同样的 409，白等一轮）。
 */
const uploadWithFallback = async (meta, files, options = {}) => {
  const contentHashes = await computeContentHashes(files)
  await warmUpBeforeUpload(options.onStatus)
  options.onStatus?.('uploading')
  if (!files.some(isHeicFile)) {
    try {
      return await uploadViaDirect(meta, files, contentHashes)
    } catch (err) {
      if (err?.code === 'EXISTING_FAILED_TASK') throw err
      console.warn('[taskService] 直传失败，回退经后端上传:', err?.code || '', err?.message)
      options.onStatus?.('uploading')
    }
  }
  return uploadViaBackendMultipart(meta, files, contentHashes)
}

export const taskService = {
  uploadFiles: async (studentId, files, options = {}) => {
    console.debug('📤 [taskService.uploadFiles] studentId:', studentId, 'fileCount:', files.length)
    const meta = { studentId }
    if (options.generatedExamId) meta.generatedExamId = options.generatedExamId
    if (options.taskType) meta.taskType = options.taskType
    if (options.retryPaperId) meta.retryPaperId = options.retryPaperId
    if (options.worksheetId) meta.worksheetId = options.worksheetId
    if (options.resourceId) meta.resourceId = options.resourceId
    if (options.subject) meta.subject = options.subject
    if (options.taskName) meta.taskName = options.taskName
    return uploadWithFallback(meta, files, options)
  },

  // 错题重练任务入口：老师/学生上传完成后的答卷照片。
  // 通过 generatedExamId 自动关联 student_id / 组卷，无需用户重新选择。
  // taskType='wrong_retry' 使该批改任务进入统一的错题重练批改流程。
  uploadRetryAnswer: async (generatedExamId, files, options = {}) => {
    return uploadWithFallback({ generatedExamId, taskType: 'wrong_retry' }, files, options)
  },

  // 练习册任务入口：学生上传练习册作业照片
  // taskType='workbook' 使该批改任务进入练习册批改流程
  // 会使用 worksheetId 和 subject 匹配标准答案
  uploadWorkbookAnswer: async (studentId, files, worksheetId, subject, options = {}) => {
    return uploadWithFallback(
      { studentId, taskType: 'workbook', worksheetId, subject }, files, options)
  },

  createTaskByUrl: async (studentId, imageUrl, originalName) => {
    return apiRequest('/tasks/create-by-url', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ studentId, imageUrl, originalName })
    })
  },

  getTask: async (taskId) => {
    return apiRequest(`/tasks/${taskId}`)
  },

  getTasksByStudent: async (studentId) => {
    return apiRequest(`/tasks/student/${studentId}`)
  },

  retryTask: async (taskId) => {
    return apiRequest(`/tasks/${taskId}/retry`, {
      method: 'POST'
    })
  },

  getQueueStats: async () => {
    return apiRequest('/queue/stats')
  }
}

export const startTaskPolling = (studentId, onUpdate, intervalMs = 5000) => {
  let polling = true
  let timerId = null
  let failCount = 0
  const MAX_BACKOFF_MS = 30000 // 最大退避 30s

  const poll = async () => {
    if (!polling) return
    // 后端暂停（免费额度用完）：不打接口空转，本地每分钟看一眼退避是否到期，
    // 到期后下一次轮询自动续上；不计失败次数，恢复后节奏不变。
    if (isBackendSuspended()) {
      timerId = setTimeout(poll, 60_000)
      return
    }

    try {
      const result = await taskService.getTasksByStudent(studentId)
      if (result.success && polling) {
        onUpdate(result.tasks)
      }
      failCount = 0 // 成功后重置失败计数
    } catch (error) {
      console.debug('轮询任务状态失败:', error)
      failCount++
    }

    if (polling) {
      // 指数退避：失败后 5s → 10s → 20s → 30s（上限），成功后恢复原间隔
      const backoff = Math.min(intervalMs * Math.pow(2, failCount - 1), MAX_BACKOFF_MS)
      const nextInterval = failCount > 0 ? backoff : intervalMs
      timerId = setTimeout(poll, nextInterval)
    }
  }

  poll()

  return () => {
    polling = false
    if (timerId) clearTimeout(timerId)
  }
}
