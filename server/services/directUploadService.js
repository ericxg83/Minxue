/**
 * directUploadService.js —— 前端直传上海 OSS 的约束与纯函数（2026-12-12）。
 *
 * 背景：旧链路图片先整包 POST 到 Render（Oregon）后端，再由后端串行逐张
 * 转存回上海 OSS，上海→Oregon→上海绕一整圈，是「上传很卡」的主因之一。
 * 直传链路：后端签发 OSS POST policy（短时效、单 key、限大小/类型），
 * 前端把压缩后的图片直接 POST 到 oss-cn-shanghai，传完把 key 交回后端
 * 建任务入队。旧的经后端上传路径保留作兜底，直传任一环节失败自动回退。
 *
 * 安全口径（系统无登录，签名口不能变成任意文件上传口）：
 *  - policy 只授权【一个确定 key】（eq $key），key 由后端生成、带学生前缀；
 *  - content-length-range 锁 1KB~20MB（与旧链路 uploadValidator 同口径）；
 *  - Content-Type 只许 image/*，且扩展名只许 jpg/jpeg/png/webp；
 *  - HEIC/HEIF 不走直传：旧链路在后端转码 JPEG，worker 不处理 HEIC，
 *    直传会把 HEIC 原图送进批改管线 —— 含 HEIC 的批次整批回退旧路径；
 *  - 有效期 10 分钟，过期签名作废。
 * 本模块只放纯函数（可单测），签名/查库/入队在 server/index.js。
 */

export const DIRECT_UPLOAD_LIMITS = {
  MAX_FILES: 20,
  MIN_FILE_SIZE: 1024,
  MAX_FILE_SIZE: 20 * 1024 * 1024,
  EXPIRES_SEC: 600,
}

// 直传只许这四种（HEIC 必须走后端转码，见文件头）
export const DIRECT_UPLOAD_EXTS = new Set(['jpg', 'jpeg', 'png', 'webp'])
export const DIRECT_UPLOAD_HEIC_EXTS = new Set(['heic', 'heif'])

const EXT_CONTENT_TYPE = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
}

export const extOfFileName = (name) =>
  typeof name === 'string' && name.includes('.')
    ? name.split('.').pop().toLowerCase()
    : ''

/**
 * 校验一批待直传文件。入参 files: [{ name, size, type? }]
 * 返回 { ok:true, files:[{name, ext, size, contentType}] }
 * 或 { ok:false, code, error } —— code 供前端决定回退旧路径还是报错：
 *   DIRECT_UPLOAD_UNSUPPORTED  格式不支持直传（如 HEIC）→ 回退旧路径
 *   DIRECT_UPLOAD_INVALID      参数本身有问题（空/超限）→ 回退旧路径由旧链路报错
 */
export function validateDirectUploadFiles(files) {
  if (!Array.isArray(files) || files.length === 0) {
    return { ok: false, code: 'DIRECT_UPLOAD_INVALID', error: '没有待上传文件' }
  }
  if (files.length > DIRECT_UPLOAD_LIMITS.MAX_FILES) {
    return { ok: false, code: 'DIRECT_UPLOAD_INVALID', error: `一次最多上传 ${DIRECT_UPLOAD_LIMITS.MAX_FILES} 张` }
  }
  const normalized = []
  for (const f of files) {
    const name = typeof f?.name === 'string' ? f.name : ''
    const ext = extOfFileName(name)
    if (DIRECT_UPLOAD_HEIC_EXTS.has(ext) || /^image\/(heic|heif)$/i.test(f?.type || '')) {
      return { ok: false, code: 'DIRECT_UPLOAD_UNSUPPORTED', error: 'HEIC 图片需经后端转码，不走直传' }
    }
    if (!DIRECT_UPLOAD_EXTS.has(ext)) {
      return { ok: false, code: 'DIRECT_UPLOAD_UNSUPPORTED', error: `不支持直传的图片格式: ${ext || '(无扩展名)'}` }
    }
    const size = Number(f?.size)
    if (!Number.isFinite(size) || size < DIRECT_UPLOAD_LIMITS.MIN_FILE_SIZE) {
      return { ok: false, code: 'DIRECT_UPLOAD_INVALID', error: `文件过小或大小未知: ${name}` }
    }
    if (size > DIRECT_UPLOAD_LIMITS.MAX_FILE_SIZE) {
      return { ok: false, code: 'DIRECT_UPLOAD_INVALID', error: `文件过大，超过限制 20MB: ${name}` }
    }
    // Content-Type 以扩展名为准归一（Android WebView 经常给空 type）；
    // 前端表单必须原样带这个值，policy 用 eq 锁死。
    normalized.push({ name, ext, size, contentType: EXT_CONTENT_TYPE[ext] })
  }
  return { ok: true, files: normalized }
}

/**
 * OSS POST policy 的 conditions：单 key + 大小区间 + 类型锁死。
 * ali-oss calculatePostSignature 接受 { expiration, conditions }。
 */
export function buildPostPolicy({ bucket, key, contentType, expiresAt }) {
  return {
    expiration: expiresAt.toISOString(),
    conditions: [
      { bucket },
      ['eq', '$key', key],
      ['content-length-range', DIRECT_UPLOAD_LIMITS.MIN_FILE_SIZE, DIRECT_UPLOAD_LIMITS.MAX_FILE_SIZE],
      ['eq', '$Content-Type', contentType],
      // 前端表单带 success_action_status=200（成功回 200 而非默认 204），
      // policy 一并锁死，与阿里云官方表单上传示例一致，避免表单字段与 policy 不符被拒。
      ['eq', '$success_action_status', '200'],
    ],
  }
}

const DIRECT_KEY_RE = /^images\/([^/]+)\/(\d{8})\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.(jpg|jpeg|png|webp)$/i

/**
 * complete 阶段核验前端交回的 key：必须是后端签发形态
 * （images/{studentId}/{yyyymmdd}/{uuid}.{ext}）且学生段与本次任务学生一致，
 * 防止拿任意 OSS key（别人的图、系统文件）冒充本次上传建任务。
 */
export function isDirectUploadKey(key, studentId) {
  if (typeof key !== 'string' || !studentId) return false
  const m = DIRECT_KEY_RE.exec(key)
  return !!m && m[1] === String(studentId)
}

// ── bucket CORS 合并（直传前置条件）──
// 实测（2026-12-12）bucket 未配 CORS，浏览器预检 403 ⇒ 直传在浏览器里必失败。
// 后端用现有凭证把所需规则【合并】进 bucket（只加不删已有规则），
// 合并判据与规则形态放这里做纯函数，实际读写在 ossService.ensureDirectUploadCors。
export const DIRECT_UPLOAD_CORS_ORIGINS = [
  'https://minxue.pages.dev',
  'https://localhost', // Capacitor Android WebView
  'capacitor://localhost', // Capacitor iOS
  'http://localhost',
  'http://127.0.0.1',
]

export const directUploadCorsRule = () => ({
  allowedOrigin: [...DIRECT_UPLOAD_CORS_ORIGINS],
  allowedMethod: ['POST', 'PUT', 'GET', 'HEAD'],
  allowedHeader: ['content-type'],
  exposeHeader: ['ETag'],
  maxAgeSeconds: '3600',
})

// ali-oss getBucketCORS 解析 XML：单值字段是字符串、多值才是数组，统一归一，
// 否则把已有规则原样写回时单值字段会被写坏。
const toArray = (v) => (Array.isArray(v) ? v : v == null ? [] : [v])

const normalizeCorsRule = (rule) => ({
  allowedOrigin: toArray(rule?.allowedOrigin),
  allowedMethod: toArray(rule?.allowedMethod),
  allowedHeader: toArray(rule?.allowedHeader),
  exposeHeader: toArray(rule?.exposeHeader),
  ...(rule?.maxAgeSeconds ? { maxAgeSeconds: String(rule.maxAgeSeconds) } : {}),
})

const ruleCoversDirectUpload = (rule) => {
  const origins = toArray(rule?.allowedOrigin)
  const methods = toArray(rule?.allowedMethod).map((m) => String(m).toUpperCase())
  const originOk = origins.includes('*') ||
    DIRECT_UPLOAD_CORS_ORIGINS.every((o) => origins.includes(o))
  return originOk && methods.includes('POST')
}

/**
 * 把直传规则合并进现有 CORS 规则集。
 * 返回 { rules, changed }：已有规则已覆盖 ⇒ changed=false（不写 bucket）；
 * 否则在现有规则后追加一条，绝不删除已有规则。
 */
export function mergeDirectUploadCorsRules(existingRules) {
  const existing = (Array.isArray(existingRules) ? existingRules : []).map(normalizeCorsRule)
  if (existing.some(ruleCoversDirectUpload)) {
    return { rules: existing, changed: false }
  }
  return { rules: [...existing, directUploadCorsRule()], changed: true }
}

// ── 任务列表 result 摘要（F：列表不再全量回传完整 result JSONB）──
// 前端各处实际读的字段（2026-12-12 全仓核查）：
//   移动端列表/首页/通知：progress、questionCount、wrongCount、emptyCount、
//     pendingCount（及下划线历史命名）、error、ocrTruncated、figureMissingRefs
//   PC 工作台批改中心：questionCount、wrongCount
//   PC 复核页：autoReviewed（列表项标记）、retryAlign（仅 wrong_retry 答卷任务，
//     paper 模式对位框/页码映射的唯一来源，必须保留）
// 其余大字段（refinedBoxes、OCR 明细等）列表不用，详情走 GET /tasks/:id。
export const TASK_RESULT_SUMMARY_KEYS = [
  'progress',
  'questionCount', 'question_count',
  'wrongCount', 'wrong_count',
  'emptyCount', 'empty_count',
  'pendingCount', 'pending_count',
  'error',
  'ocrTruncated',
  'figureMissingRefs',
  'autoReviewed',
]

export function summarizeTaskResult(result, taskType) {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return result ?? null
  const summary = {}
  for (const key of TASK_RESULT_SUMMARY_KEYS) {
    if (result[key] !== undefined) summary[key] = result[key]
  }
  if (taskType === 'wrong_retry' && result.retryAlign !== undefined) {
    summary.retryAlign = result.retryAlign
  }
  return summary
}
