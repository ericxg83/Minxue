/**
 * 回归锁：文本响应 gzip（2026-12-28 Render 免费带宽用满暂停后补）
 * 大 JSON 必须压缩出站；小响应/二进制/未声明 gzip 的客户端不得动。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { gunzipSync } from 'node:zlib'
import { fileURLToPath } from 'node:url'
import { gzipText } from '../server/middleware/gzipText.js'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function mockRes(contentType) {
  const headers = {}
  if (contentType) headers['content-type'] = contentType
  return {
    statusCode: 200,
    headersSent: false,
    sent: null,
    getHeader: (k) => headers[k.toLowerCase()],
    setHeader: (k, v) => { headers[k.toLowerCase()] = v },
    removeHeader: (k) => { delete headers[k.toLowerCase()] },
    headers,
    send(body) { this.sent = body; return this },
  }
}

function run(req, res, body) {
  let nexted = false
  gzipText(req, res, () => { nexted = true })
  assert.equal(nexted, true)
  res.send(body)
  return res
}

test('大 JSON + Accept-Encoding gzip → 压缩且可还原', () => {
  const payload = JSON.stringify({ items: Array.from({ length: 200 }, (_, i) => ({ id: i, stem: '题目内容'.repeat(10) })) })
  const res = run({ method: 'GET', headers: { 'accept-encoding': 'gzip, deflate, br' } }, mockRes('application/json; charset=utf-8'), payload)
  assert.equal(res.headers['content-encoding'], 'gzip')
  assert.ok(Buffer.isBuffer(res.sent))
  assert.ok(res.sent.length < Buffer.byteLength(payload) / 3, `压缩后 ${res.sent.length} 应远小于原文 ${Buffer.byteLength(payload)}`)
  assert.equal(gunzipSync(res.sent).toString(), payload)
})

test('小响应不压、二进制不压、不声明 gzip 不压', () => {
  const small = run({ method: 'GET', headers: { 'accept-encoding': 'gzip' } }, mockRes('application/json'), '{"ok":true}')
  assert.equal(small.headers['content-encoding'], undefined)
  assert.equal(small.sent, '{"ok":true}')

  const bin = Buffer.alloc(5000, 7)
  const binRes = run({ method: 'GET', headers: { 'accept-encoding': 'gzip' } }, mockRes('application/pdf'), bin)
  assert.equal(binRes.headers['content-encoding'], undefined)
  assert.equal(binRes.sent, bin)

  const big = 'x'.repeat(5000)
  const noGzip = run({ method: 'GET', headers: {} }, mockRes('application/json'), big)
  assert.equal(noGzip.headers['content-encoding'], undefined)
  assert.equal(noGzip.sent, big)
})

test('server/index.js 在路由前挂载 gzipText', () => {
  const idx = fs.readFileSync(path.join(ROOT, 'server', 'index.js'), 'utf-8')
  assert.match(idx, /import \{ gzipText \} from ['"`]\.\/middleware\/gzipText\.js['"`]/)
  const mount = idx.indexOf('app.use(gzipText)')
  const firstRoute = idx.search(/app\.(get|post|put|delete)\(['"`]\/api\//)
  assert.ok(mount > 0 && firstRoute > 0 && mount < firstRoute, 'gzipText 必须挂在第一个 /api 路由之前')
})
