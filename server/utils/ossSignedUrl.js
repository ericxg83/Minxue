/**
 * 自有 OSS 图址签名（2026-12-28 事故：近30天117张页图无签名直取114张403）。
 *
 * 此前 bucket 公共读，无签名 URL 到处直取/直显；ACL 变私有后匿名 GET 全被拒，
 * 复核页整片「图片加载失败」、量框页图下载403、worker 抓图同样会挂。
 * 服务端凡取自有 bucket 的图，先换签名址再取；非自有址原样返回。
 * 签名失败/未配置时 fail-open 返回原址（不比现在更差），不抛错阻断主流程。
 */
import { getOSSClient } from '../config/oss.js'
import { storageProvider, isLegacyOssUrl, isR2Url, storageKeyFromUrl, r2PresignedUrl, LegacyImageUnavailableError } from '../services/objectStorage.js'

const ownHosts = () => {
  const hosts = new Set()
  const bucket = process.env.OSS_BUCKET || process.env.OSS_BUCKET_NAME
  const region = process.env.OSS_REGION
  if (bucket && region) hosts.add(`${bucket}.${region}.aliyuncs.com`.toLowerCase())
  const cdn = process.env.OSS_CDN_DOMAIN
  if (cdn) {
    try { hosts.add(new URL(cdn.includes('://') ? cdn : `https://${cdn}`).hostname.toLowerCase()) } catch { /* 配置坏不阻断 */ }
  }
  return hosts
}

export function isOwnOssUrl(url) {
  try {
    const u = new URL(String(url || ''))
    return ownHosts().has(u.hostname.toLowerCase())
  } catch { return false }
}

/** 自有 OSS 址 → 签名址（保留 x-oss-process 处理参数）；其余原样。 */
export function signOwnOssUrl(url, expiresSec = 3600) {
  const raw = String(url || '')
  if (!raw) return raw
  // 切 R2 后：旧阿里资产已放弃，抛明确降级信号（调用方显示「原图不可用」），不抓 403
  if (storageProvider() === 'r2' && isLegacyOssUrl(raw)) throw new LegacyImageUnavailableError(raw)
  if (isR2Url(raw)) {
    if (/[?&]X-Amz-Signature=/i.test(raw)) return raw
    const key = storageKeyFromUrl(raw)
    return key ? r2PresignedUrl(key, { expiresSec }) : raw
  }
  let u
  try { u = new URL(raw) } catch { return raw }
  if (!ownHosts().has(u.hostname.toLowerCase())) return raw
  // 已带签名参数的不重复签（旧签名过期也由调用方失败后走原址兜底逻辑处理）
  if ([...u.searchParams.keys()].some(k => /signature|ossaccesskeyid/i.test(k))) return raw
  try {
    const key = decodeURIComponent(u.pathname.replace(/^\//, ''))
    if (!key) return raw
    const process = u.searchParams.get('x-oss-process') || undefined
    return getOSSClient().signatureUrl(key, { expires: expiresSec, ...(process ? { process } : {}) })
  } catch {
    return raw
  }
}
