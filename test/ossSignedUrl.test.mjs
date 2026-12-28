import test from 'node:test'
import assert from 'node:assert/strict'

process.env.OSS_REGION = 'oss-cn-shanghai'
process.env.OSS_BUCKET = 'minxue-app-oss'
process.env.OSS_ACCESS_KEY_ID = 'LTAItest'
process.env.OSS_ACCESS_KEY_SECRET = 'test-secret'
const { signOwnOssUrl, isOwnOssUrl } = await import('../server/utils/ossSignedUrl.js')

const REAL = 'https://minxue-app-oss.oss-cn-shanghai.aliyuncs.com/images/x/20261228/a.jpg'

test('自有 OSS 址签名（bucket 转私有后匿名403，服务端取图必须带签名）', () => {
  const out = signOwnOssUrl(REAL)
  assert.match(out, /Signature=/)
  assert.match(out, /Expires=/)
  assert.equal(isOwnOssUrl(REAL), true)
})

test('处理参数进签名不丢失', () => {
  const out = signOwnOssUrl(`${REAL}?x-oss-process=image/resize,w_240`)
  assert.match(decodeURIComponent(out), /x-oss-process=image\/resize,w_240/)
  assert.match(out, /Signature=/)
})

test('非自有址/已签名/空值原样', () => {
  assert.equal(signOwnOssUrl('https://cdn.example.com/a.jpg'), 'https://cdn.example.com/a.jpg')
  const signed = `${REAL}?Expires=1&OSSAccessKeyId=x&Signature=y`
  assert.equal(signOwnOssUrl(signed), signed)
  assert.equal(signOwnOssUrl(''), '')
  assert.equal(isOwnOssUrl('https://evil.example.com/a.jpg'), false)
})
