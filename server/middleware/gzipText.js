/**
 * 文本响应 gzip（2026-12-28 Render 免费带宽 5GB 用满、服务暂停后补）
 *
 * 背景：全部 /api 响应经 Pages 代理从 Render 出站，计入 Render 带宽；
 * 此前无任何压缩，JSON/HTML/SVG 原样出站。文本类响应 gzip 后通常只剩
 * 1/5–1/10，是不花钱把带宽消耗压下来的直接手段。
 *
 * 只压：Accept-Encoding 含 gzip、体积 ≥1KB、Content-Type 为文本类
 * （json/text/html/javascript/svg/xml）、且尚未带 Content-Encoding 的
 * res.send 一次性响应。流式下载（PDF/图片走 res.end/pipe，不经 send
 * 字符串路径）与二进制 Buffer（非文本类型）一律不动。
 * 用 Node 内置 zlib，不引入新依赖。
 */
import { gzipSync } from 'node:zlib'

const MIN_BYTES = 1024
const TEXT_TYPE = /(application\/json|text\/|application\/javascript|image\/svg\+xml|application\/xml)/

export function gzipText(req, res, next) {
  const accept = String(req.headers?.['accept-encoding'] || '')
  if (!/\bgzip\b/.test(accept) || req.method === 'HEAD') return next()

  const originalSend = res.send.bind(res)
  res.send = function sendWithGzip(body) {
    try {
      const isTextBody = typeof body === 'string' || Buffer.isBuffer(body)
      if (
        isTextBody &&
        !res.headersSent &&
        !res.getHeader('Content-Encoding') &&
        res.statusCode !== 204 &&
        res.statusCode !== 304
      ) {
        const buf = Buffer.isBuffer(body) ? body : Buffer.from(body)
        const type = String(res.getHeader('Content-Type') || '')
        // res.json 已设 application/json；未设类型时字符串默认 text/html（Express 行为）
        const looksText = TEXT_TYPE.test(type) || (type === '' && typeof body === 'string')
        if (buf.length >= MIN_BYTES && looksText) {
          const gz = gzipSync(buf)
          if (gz.length < buf.length) {
            res.setHeader('Content-Encoding', 'gzip')
            res.setHeader('Vary', 'Accept-Encoding')
            res.removeHeader('Content-Length')
            return originalSend(gz)
          }
        }
      }
    } catch {
      // 压缩失败绝不挡响应：落回原样发送
    }
    return originalSend(body)
  }
  next()
}
