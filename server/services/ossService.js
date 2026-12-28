import { ossClient, generateOSSPath, getCDNUrl, getOSSClient } from '../config/oss.js'
import { buildPostPolicy, mergeDirectUploadCorsRules, DIRECT_UPLOAD_LIMITS } from './directUploadService.js'
import { storageProvider, storageObjectUrl, r2PutObject, r2HeadObject, r2DeleteObject, r2ListObjects, r2PresignedUrl, r2Config, r2GetObjectBuffer, isR2Url, isLegacyOssUrl, storageKeyFromUrl, LegacyImageUnavailableError } from './objectStorage.js'

export const uploadFile = async (fileBuffer, ext, type, studentId) => {
  const ossPath = generateOSSPath(type, studentId, ext)
  if (storageProvider() === 'r2') return r2PutObject(ossPath, fileBuffer)

  console.log(`[OSS Upload Debug] 准备上传:`)
  console.log(`  路径: ${ossPath}`)
  console.log(`  文件大小: ${fileBuffer.length} bytes`)
  console.log(`  扩展名: ${ext}`)
  console.log(`  类型: ${type}`)
  console.log(`  学生ID: ${studentId}`)

  try {
    console.log('[OSS Upload Debug] 正在调用 ossClient.put()...')
    const result = await ossClient.put(ossPath, fileBuffer)
    console.log('[OSS Upload Debug] ossClient.put() 调用成功')
    console.log(`  响应状态: ${result.res?.status}`)
    console.log(`  URL: ${result.url}`)
    return storageObjectUrl(ossPath)
  } catch (error) {
    console.error('OSS 上传失败:', error)
    console.error('OSS 上传错误详情:', {
      name: error.name,
      code: error.code,
      status: error.status,
      requestId: error.requestId,
      message: error.message,
      hostId: error.hostId
    })
    throw new Error(`文件上传失败: ${error.message}`)
  }
}

export const uploadImage = async (fileBuffer, originalName, studentId) => {
  // Filename is already UTF-8 decoded at the upload endpoint.
  // Just extract the extension for the OSS object key.
  const ext = originalName.split('.').pop().toLowerCase()
  const allowedExts = ['jpg', 'jpeg', 'png', 'webp']

  if (!allowedExts.includes(ext)) {
    throw new Error(`不支持的图片格式: ${ext}`)
  }

  // Upload with ASCII-only key (UUID + ext), original name stays in DB only
  return uploadFile(fileBuffer, ext, 'images', studentId)
}

/**
 * 上传到【确定性 key】（2026-11-02 试卷题库几何矢量图用）。
 * uploadImage 的 key 是随机 UUID，无法「按题目 id 探测存在性」；
 * 矢量图走约定 key（paper-bank/vec/{resourceId}/{questionNo}.svg），
 * 列表接口才能 HEAD 探测后附 vec_url。同 key 重复上传 = 覆盖（幂等）。
 */
export const uploadBufferToKey = async (fileBuffer, key, mime) => {
  if (storageProvider() === 'r2') return r2PutObject(key, fileBuffer, mime)
  const options = mime ? { mime } : undefined
  const result = await ossClient.put(key, fileBuffer, options)
  return storageObjectUrl(key)
}

/** 探测确定性 key 是否存在（不存在/出错都返回 false，不抛——探测失败按缺图处理）。 */
export const headObjectExists = async (key) => {
  if (storageProvider() === 'r2') {
    try { return !!(await r2HeadObject(key)) } catch { return false }
  }
  try {
    await ossClient.head(key)
    return true
  } catch (e) {
    if (e?.code === 'NoSuchKey' || e?.status === 404) return false
    console.warn(`[OSS] head ${key} 失败(${e?.code || e?.status || e.message})，按缺图处理`)
    return false
  }
}

export const uploadPDF = async (fileBuffer, originalName, studentId) => {
  // Filename is already UTF-8 decoded at the upload endpoint.
  const ext = originalName.split('.').pop().toLowerCase()
  if (ext !== 'pdf') {
    throw new Error('只支持 PDF 格式')
  }

  return uploadFile(fileBuffer, ext, 'pdfs', studentId)
}

export const deleteFile = async (ossPath) => {
  if (storageProvider() === 'r2') return r2DeleteObject(ossPath)
  try {
    await ossClient.delete(ossPath)
    return true
  } catch (error) {
    console.error('OSS 删除失败:', error)
    throw new Error(`文件删除失败: ${error.message}`)
  }
}

export const getSignedUrl = async (ossPath, expires = 3600) => {
  if (storageProvider() === 'r2') return r2PresignedUrl(ossPath, { expiresSec: expires })
  try {
    const url = ossClient.signatureUrl(ossPath, { expires })
    return url
  } catch (error) {
    console.error('生成签名URL失败:', error)
    throw error
  }
}

export const listFiles = async (prefix, maxKeys = 100) => {
  if (storageProvider() === 'r2') return (await r2ListObjects(prefix)).slice(0, maxKeys)
  try {
    const result = await ossClient.list({
      prefix,
      'max-keys': maxKeys
    })
    return result.objects || []
  } catch (error) {
    console.error('列出文件失败:', error)
    throw error
  }
}

// ── 前端直传（2026-12-12）──
// 后端签发 OSS POST policy，前端把图片直接 POST 到上海 bucket，
// 砍掉「上海→Oregon→上海」整跳。约束口径见 directUploadService.js 文件头。

let _directCorsEnsured = false
let _directCorsFailedAt = 0

/**
 * 确保 bucket CORS 允许前端直传。已有规则只合并追加、绝不删除改写；
 * 成功后进程内缓存，不再重复读写 bucket。失败抛错，由调用方降级回退旧路径
 * （前端收到 DIRECT_UPLOAD_UNAVAILABLE 自动走经后端上传，用户无感）。
 */
export const ensureDirectUploadCors = async () => {
  if (storageProvider() === 'r2') {
    if (_directCorsEnsured) return true
    const c = r2Config()
    const probe = await fetch(`${c.endpoint}/${c.bucket}/images/cors-probe.jpg`, {
      method: 'OPTIONS',
      headers: { Origin: 'https://minxue.pages.dev', 'Access-Control-Request-Method': 'PUT', 'Access-Control-Request-Headers': 'content-type' },
      signal: AbortSignal.timeout(5000),
    }).catch(() => null)
    const acao = probe?.headers.get('access-control-allow-origin') || ''
    if (acao === '*' || acao.includes('minxue.pages.dev')) { _directCorsEnsured = true; return true }
    const err = new Error('R2 bucket CORS 未配（控制台配 PUT/GET/HEAD 后自愈），直传降级经后端上传')
    err.code = 'DIRECT_UPLOAD_UNAVAILABLE'
    throw err
  }
  if (_directCorsEnsured) return true
  try {
  // 先无凭证探活（在失败冷却之前）：bucket CORS 若已在阿里云控制台配好，
  // OPTIONS 预检会带回 Access-Control-Allow-Origin。实测（2026-12-12）
  // 现有 AccessKey 无 PutBucketCORS 权限（AccessDenied），后端写不了
  // bucket 配置；探活通过即放行。探活只是一次 OPTIONS，放在冷却前
  // 保证用户控制台改对后下一次上传立刻自愈，不用等冷却过期。
  const bucketName = process.env.OSS_BUCKET || process.env.OSS_BUCKET_NAME
  const region = process.env.OSS_REGION
  try {
    const probe = await fetch(`https://${bucketName}.${region}.aliyuncs.com/images/cors-probe.jpg`, {
      method: 'OPTIONS',
      headers: {
        Origin: 'https://minxue.pages.dev',
        'Access-Control-Request-Method': 'POST',
      },
      signal: AbortSignal.timeout(5000),
    })
    const acao = probe.headers.get('access-control-allow-origin') || ''
    if (acao === '*' || acao.includes('minxue.pages.dev')) {
      _directCorsEnsured = true
      console.log('[DirectUpload] bucket CORS 探活通过（控制台已配），直传放行')
      return true
    }
  } catch { /* 探活失败继续走合并写入尝试 */ }
  // 探活没过且刚失败过：冷却期内快速 503 让前端回退旧路径，
  // 别让每次上传都白等一轮 bucket 读写（凭证无权限时必失败）。
  if (Date.now() - _directCorsFailedAt < 10 * 60 * 1000) {
    const err = new Error('bucket CORS 配置此前失败，冷却中')
    err.code = 'DIRECT_CORS_COOLDOWN'
    throw err
  }
  const client = getOSSClient()
  const bucket = process.env.OSS_BUCKET || process.env.OSS_BUCKET_NAME
  let existing = []
  try {
    const res = await client.getBucketCORS(bucket)
    existing = res?.rules || []
  } catch (e) {
    // bucket 从未配过 CORS 时 getBucketCORS 返回 NoSuchCORSConfiguration，
    // 这正是要补的情形；其余错误（凭证/网络）原样上抛降级。
    if (e?.code !== 'NoSuchCORSConfiguration' && e?.status !== 404) throw e
  }
  const { rules, changed } = mergeDirectUploadCorsRules(existing)
  if (changed) {
    await client.putBucketCORS(bucket, rules)
    console.log(`[DirectUpload] bucket CORS 已合并直传规则（现有 ${existing.length} 条 → ${rules.length} 条）`)
  }
  _directCorsEnsured = true
  return true
  } catch (e) {
    // 冷却快速失败不刷新失败时刻，否则频繁上传会把冷却无限续期
    if (e?.code !== 'DIRECT_CORS_COOLDOWN') _directCorsFailedAt = Date.now()
    throw e
  }
}

/**
 * 为单个 key 签发 POST policy。返回前端表单直传所需的全部字段；
 * accessKeyId 是公开标识（POST policy 标准形态），secret 不出后端。
 */
export const signDirectPostUpload = ({ key, contentType }) => {
  if (storageProvider() === 'r2') {
    // R2 直传走 SigV4 预签名 PUT（单 key、短时效、锁 Content-Type），前端按 method 分流
    return {
      method: 'PUT',
      host: r2PresignedUrl(key, { method: 'PUT', expiresSec: DIRECT_UPLOAD_LIMITS.EXPIRES_SEC, contentType }),
      key,
      contentType,
      expiresAt: new Date(Date.now() + DIRECT_UPLOAD_LIMITS.EXPIRES_SEC * 1000).toISOString(),
    }
  }
  const client = getOSSClient()
  const bucket = process.env.OSS_BUCKET || process.env.OSS_BUCKET_NAME
  const region = process.env.OSS_REGION
  const expiresAt = new Date(Date.now() + DIRECT_UPLOAD_LIMITS.EXPIRES_SEC * 1000)
  // ali-oss 返回字段是大写 Signature / OSSAccessKeyId（2026-12-14 端到端验证实测：
  // 按小写 signature 解构拿到 undefined，JSON 里字段直接消失，前端直传必被 OSS 拒签）。
  const { policy, Signature: signature, OSSAccessKeyId } = client.calculatePostSignature(
    buildPostPolicy({ bucket, key, contentType, expiresAt })
  )
  return {
    host: `https://${bucket}.${region}.aliyuncs.com`,
    key,
    policy,
    signature,
    accessKeyId: OSSAccessKeyId || process.env.OSS_ACCESS_KEY_ID,
    contentType,
    expiresAt: expiresAt.toISOString(),
  }
}

/** HEAD 探测对象元信息（complete 阶段核验直传真的落了 OSS）。不存在返回 null。 */
export const headObjectMeta = async (key) => {
  if (storageProvider() === 'r2') return r2HeadObject(key)
  try {
    const res = await ossClient.head(key)
    const size = Number(res?.res?.headers?.['content-length'])
    return { size: Number.isFinite(size) ? size : null, contentType: res?.res?.headers?.['content-type'] || null }
  } catch (e) {
    if (e?.code === 'NoSuchKey' || e?.status === 404) return null
    throw e
  }
}

/** 按库里规范址读对象（R2 签名读 / 旧 OSS 读 / 切 R2 后旧址降级抛 LEGACY_IMAGE_UNAVAILABLE）。 */
export const getObjectBufferByUrl = async (url) => {
  if (isR2Url(url)) return r2GetObjectBuffer(storageKeyFromUrl(url))
  if (storageProvider() === 'r2' && isLegacyOssUrl(url)) throw new LegacyImageUnavailableError(url)
  const result = await ossClient.get(storageKeyFromUrl(url))
  return result.content
}
