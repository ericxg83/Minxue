/**
 * objectStorage.js —— 对象存储抽象（2026-12-28 拍板：直接迁 Cloudflare R2，不救阿里资产）。
 *
 * 切换口径（代码先行、不硬切）：
 *  - 只有显式 STORAGE_PROVIDER=r2 且 R2_* 四件齐全才写 R2；未开通/未绑卡/未配齐时
 *    一律保持旧 OSS 行为，部署本版不会把现网上传打挂。
 *  - R2 私有桶：库里存规范址 https://<account>.r2.cloudflarestorage.com/<bucket>/<key>，
 *    显示/抓取一律经后端换 SigV4 短时签名址（/api/proxy-image 跳转或 signOwnStorageUrl）。
 *  - 切到 R2 后，旧阿里 aliyuncs 址视为已放弃资产：优雅降级为「原图不可用」
 *    （LEGACY_IMAGE_UNAVAILABLE），不再尝试签名/抓取，避免整片 403 刷屏与重试风暴。
 *  - 原卷周转：images/、pdfs/ 超过 ORIGINAL_RETENTION_DAYS（默认 90 天）自动清理；
 *    题库/配图等资产前缀（paper-bank/、figures/ 等）不在清理范围。
 *  - 用量报警：每日巡检对象总字节，≥8GB 警告、≥9.5GB 严重（R2 免费 10GB），
 *    结果进 health.storage 与日志；只报警不停服（与拍板口径一致）。
 */
import crypto from 'crypto'

const clean = (v) => (typeof v === 'string' ? v.trim() : '')

export function r2Config(env = process.env) {
  const accountId = clean(env.R2_ACCOUNT_ID)
  const endpoint = (clean(env.R2_ENDPOINT) || (accountId ? `https://${accountId}.r2.cloudflarestorage.com` : '')).replace(/\/$/, '')
  return {
    accountId,
    endpoint,
    bucket: clean(env.R2_BUCKET),
    accessKeyId: clean(env.R2_ACCESS_KEY_ID),
    secretAccessKey: clean(env.R2_SECRET_ACCESS_KEY),
    region: clean(env.R2_REGION) || 'auto',
  }
}

export function isR2Configured(env = process.env) {
  const c = r2Config(env)
  return !!(c.endpoint && c.bucket && c.accessKeyId && c.secretAccessKey)
}

/** 当前写存储：显式 r2 且配齐才切；其余保持 oss（不硬切）。 */
export function storageProvider(env = process.env) {
  return clean(env.STORAGE_PROVIDER).toLowerCase() === 'r2' && isR2Configured(env) ? 'r2' : 'oss'
}

export function storageStatus(env = process.env) {
  const provider = storageProvider(env)
  return {
    provider,
    r2Configured: isR2Configured(env),
    r2Bucket: r2Config(env).bucket || null,
    legacyOssAbandoned: provider === 'r2',
    retentionDays: retentionDays(env),
    cleanupEnabled: provider === 'r2' && clean(env.STORAGE_CLEANUP_ENABLED) !== '0',
    usage: _usageDiag,
  }
}

export function retentionDays(env = process.env) {
  const n = Number(env.ORIGINAL_RETENTION_DAYS)
  return Number.isFinite(n) && n >= 7 ? Math.floor(n) : 90
}

const encodeKey = (key) => String(key).split('/').map(encodeURIComponent).join('/')

/** 库里存的规范址（私有桶不可直读，须签名后访问）。 */
export function storageObjectUrl(key, env = process.env) {
  if (storageProvider(env) === 'r2') {
    const c = r2Config(env)
    return `${c.endpoint}/${c.bucket}/${encodeKey(key)}`
  }
  const cdn = clean(env.OSS_CDN_DOMAIN)
  if (cdn) return `${cdn.replace(/\/$/, '')}/${key}`
  return `https://${env.OSS_BUCKET || env.OSS_BUCKET_NAME}.${env.OSS_REGION}.aliyuncs.com/${key}`
}

export function isLegacyOssUrl(url) {
  try { return new URL(String(url || '')).hostname.toLowerCase().endsWith('.aliyuncs.com') } catch { return false }
}

export function isR2Url(url, env = process.env) {
  try {
    const u = new URL(String(url || ''))
    const c = r2Config(env)
    if (c.endpoint && u.origin === new URL(c.endpoint).origin) return true
    return /\.r2\.cloudflarestorage\.com$/i.test(u.hostname)
  } catch { return false }
}

/** 从规范址提取 key；R2 址含 bucket 段，旧 OSS 址路径即 key。 */
export function storageKeyFromUrl(url, env = process.env) {
  try {
    const u = new URL(String(url || ''))
    const path = decodeURIComponent(u.pathname.replace(/^\//, ''))
    if (isR2Url(url, env)) {
      const bucket = r2Config(env).bucket
      if (bucket && path.startsWith(`${bucket}/`)) return path.slice(bucket.length + 1)
      const i = path.indexOf('/')
      return i >= 0 ? path.slice(i + 1) : path
    }
    return path
  } catch { return '' }
}

export class LegacyImageUnavailableError extends Error {
  constructor(url) {
    super('原图不可用（旧存储已放弃）')
    this.code = 'LEGACY_IMAGE_UNAVAILABLE'
    this.url = url
  }
}

/** 切 R2 后旧阿里址一律降级；未切时不拦（保持现行为）。 */
export function assertNotAbandonedLegacy(url, env = process.env) {
  if (storageProvider(env) === 'r2' && isLegacyOssUrl(url)) throw new LegacyImageUnavailableError(url)
}

// ── AWS SigV4（R2 S3 兼容，无需引 AWS SDK）──
const sha256hex = (data) => crypto.createHash('sha256').update(data).digest('hex')
const hmac = (key, data) => crypto.createHmac('sha256', key).update(data).digest()

export function sigV4Sign({ method, url, headers = {}, payload = '', env = process.env, now = new Date(), expiresSec = null }) {
  const c = r2Config(env)
  const u = new URL(url)
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '')
  const dateStamp = amzDate.slice(0, 8)
  const scope = `${dateStamp}/${c.region}/s3/aws4_request`
  const allHeaders = { host: u.host, ...Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v).trim()])) }
  if (expiresSec == null) {
    allHeaders['x-amz-content-sha256'] = sha256hex(payload)
    allHeaders['x-amz-date'] = amzDate
  }
  const signedHeaderNames = Object.keys(allHeaders).sort()
  const canonicalHeaders = signedHeaderNames.map((k) => `${k}:${allHeaders[k]}\n`).join('')
  const signedHeaders = signedHeaderNames.join(';')
  const canonicalUri = u.pathname.split('/').map((s) => encodeURIComponent(decodeURIComponent(s))).join('/')
  let canonicalQuery = ''
  if (expiresSec != null) {
    u.searchParams.set('X-Amz-Algorithm', 'AWS4-HMAC-SHA256')
    u.searchParams.set('X-Amz-Credential', `${c.accessKeyId}/${scope}`)
    u.searchParams.set('X-Amz-Date', amzDate)
    u.searchParams.set('X-Amz-Expires', String(expiresSec))
    u.searchParams.set('X-Amz-SignedHeaders', signedHeaders)
  }
  canonicalQuery = [...u.searchParams.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&')
  const payloadHash = expiresSec != null ? 'UNSIGNED-PAYLOAD' : allHeaders['x-amz-content-sha256']
  const canonicalRequest = [method.toUpperCase(), canonicalUri, canonicalQuery, canonicalHeaders, signedHeaders, payloadHash].join('\n')
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256hex(canonicalRequest)].join('\n')
  let k = hmac(`AWS4${c.secretAccessKey}`, dateStamp)
  k = hmac(k, c.region); k = hmac(k, 's3'); k = hmac(k, 'aws4_request')
  const signature = crypto.createHmac('sha256', k).update(stringToSign).digest('hex')
  if (expiresSec != null) {
    u.searchParams.set('X-Amz-Signature', signature)
    return { url: u.toString(), headers: allHeaders }
  }
  return {
    url: u.toString(),
    headers: {
      ...allHeaders,
      Authorization: `AWS4-HMAC-SHA256 Credential=${c.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
    },
  }
}

const objectUrl = (key, env) => {
  const c = r2Config(env)
  return `${c.endpoint}/${c.bucket}/${encodeKey(key)}`
}

/** R2 短时签名址（GET 显示/抓取、PUT 前端直传）。 */
export function r2PresignedUrl(key, { method = 'GET', expiresSec = 3600, contentType = null, env = process.env } = {}) {
  const headers = contentType ? { 'content-type': contentType } : {}
  return sigV4Sign({ method, url: objectUrl(key, env), headers, env, expiresSec }).url
}

async function r2Request(method, key, { body = null, contentType = null, query = '', env = process.env } = {}) {
  const c = r2Config(env)
  const url = key ? objectUrl(key, env) : `${c.endpoint}/${c.bucket}${query}`
  const headers = contentType ? { 'content-type': contentType } : {}
  const signed = sigV4Sign({ method, url, headers, payload: body || '', env })
  const resp = await fetch(signed.url, {
    method,
    headers: signed.headers,
    body: body || undefined,
    signal: AbortSignal.timeout(Number(env.STORAGE_TIMEOUT_MS) || 120000),
  })
  return resp
}

const MIME_BY_EXT = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', pdf: 'application/pdf', svg: 'image/svg+xml' }
export const mimeForKey = (key, mime) => mime || MIME_BY_EXT[String(key).split('.').pop().toLowerCase()] || 'application/octet-stream'

export async function r2PutObject(key, buffer, mime = null, env = process.env) {
  const resp = await r2Request('PUT', key, { body: buffer, contentType: mimeForKey(key, mime), env })
  if (!resp.ok) throw new Error(`R2 上传失败: HTTP ${resp.status} ${(await resp.text().catch(() => '')).slice(0, 200)}`)
  return storageObjectUrl(key, env)
}

export async function r2HeadObject(key, env = process.env) {
  const resp = await r2Request('HEAD', key, { env })
  if (resp.status === 404) return null
  if (!resp.ok) throw new Error(`R2 HEAD 失败: HTTP ${resp.status}`)
  const size = Number(resp.headers.get('content-length'))
  return { size: Number.isFinite(size) ? size : null, contentType: resp.headers.get('content-type') || null }
}

export async function r2GetObjectBuffer(key, env = process.env) {
  const resp = await r2Request('GET', key, { env })
  if (!resp.ok) {
    const e = new Error(resp.status === 404 ? '原图不可用' : `R2 读取失败: HTTP ${resp.status}`)
    e.code = resp.status === 404 ? 'LEGACY_IMAGE_UNAVAILABLE' : 'STORAGE_GET_FAILED'
    e.status = resp.status
    throw e
  }
  return Buffer.from(await resp.arrayBuffer())
}

export async function r2DeleteObject(key, env = process.env) {
  const resp = await r2Request('DELETE', key, { env })
  if (!resp.ok && resp.status !== 404) throw new Error(`R2 删除失败: HTTP ${resp.status}`)
  return true
}

const xmlUnescape = (s) => String(s).replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&')

export function parseListObjectsXml(xml) {
  const objects = []
  for (const m of String(xml).matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
    const block = m[1]
    const pick = (tag) => xmlUnescape((new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(block)?.[1] || '').trim())
    objects.push({ key: pick('Key'), size: Number(pick('Size')) || 0, lastModified: pick('LastModified') || null })
  }
  const truncated = /<IsTruncated>true<\/IsTruncated>/.test(xml)
  const nextToken = xmlUnescape((/<NextContinuationToken>([\s\S]*?)<\/NextContinuationToken>/.exec(xml)?.[1] || '').trim()) || null
  return { objects, truncated, nextToken }
}

export async function r2ListObjects(prefix = '', env = process.env, maxTotal = 100000) {
  const all = []
  let token = null
  do {
    const q = new URLSearchParams({ 'list-type': '2', 'max-keys': '1000' })
    if (prefix) q.set('prefix', prefix)
    if (token) q.set('continuation-token', token)
    const resp = await r2Request('GET', null, { query: `?${q}`, env })
    if (!resp.ok) throw new Error(`R2 列举失败: HTTP ${resp.status}`)
    const page = parseListObjectsXml(await resp.text())
    all.push(...page.objects)
    token = page.truncated ? page.nextToken : null
  } while (token && all.length < maxTotal)
  return all
}

// ── 用量报警 + 原卷周转清理 ──
export const USAGE_WARN_BYTES = 8 * 1024 ** 3
export const USAGE_CRITICAL_BYTES = 9.5 * 1024 ** 3
export const usageLevel = (bytes, env = process.env) => {
  const warn = Number(env.STORAGE_USAGE_WARN_BYTES) || USAGE_WARN_BYTES
  const critical = Number(env.STORAGE_USAGE_CRITICAL_BYTES) || USAGE_CRITICAL_BYTES
  return bytes >= critical ? 'critical' : bytes >= warn ? 'warn' : 'ok'
}

export const ORIGINAL_PREFIXES = ['images/', 'pdfs/']
export function selectExpiredOriginals(objects, { now = Date.now(), days = 90, limit = 500 } = {}) {
  const cutoff = now - days * 86400000
  return (objects || [])
    .filter((o) => ORIGINAL_PREFIXES.some((p) => o.key?.startsWith(p)))
    .filter((o) => o.lastModified && Date.parse(o.lastModified) < cutoff)
    .sort((a, b) => Date.parse(a.lastModified) - Date.parse(b.lastModified))
    .slice(0, limit)
}

let _usageDiag = null
export const getStorageDiagnostics = (env = process.env) => storageStatus(env)

export async function runStorageMaintenance(env = process.env) {
  if (storageProvider(env) !== 'r2') return { skipped: 'not-r2' }
  const objects = await r2ListObjects('', env)
  const totalBytes = objects.reduce((s, o) => s + (o.size || 0), 0)
  const level = usageLevel(totalBytes, env)
  let deleted = 0
  if (clean(env.STORAGE_CLEANUP_ENABLED) !== '0') {
    for (const o of selectExpiredOriginals(objects, { days: retentionDays(env) })) {
      await r2DeleteObject(o.key, env)
      deleted++
    }
  }
  _usageDiag = {
    checkedAt: new Date().toISOString(),
    objectCount: objects.length,
    totalBytes,
    totalGb: Math.round((totalBytes / 1024 ** 3) * 100) / 100,
    level,
    expiredOriginalsDeleted: deleted,
  }
  if (level !== 'ok') console.warn(`[Storage] ⚠️ R2 用量 ${level}: ${_usageDiag.totalGb}GB / 免费10GB，对象 ${objects.length} 个`)
  else console.log(`[Storage] R2 用量 ${_usageDiag.totalGb}GB，对象 ${objects.length} 个，本轮清理过期原卷 ${deleted} 个`)
  return _usageDiag
}

let _maintenanceTimer = null
export function scheduleStorageMaintenance(env = process.env) {
  if (_maintenanceTimer) return
  const run = () => runStorageMaintenance(env).catch((e) => console.error('[Storage] 巡检失败:', e.message))
  setTimeout(run, 5 * 60 * 1000).unref?.()
  _maintenanceTimer = setInterval(run, 24 * 60 * 60 * 1000)
  _maintenanceTimer.unref?.()
  console.log('[Storage] R2 用量巡检+原卷周转清理已排程（每日，未切R2时自动跳过）')
}
