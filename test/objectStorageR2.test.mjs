import test from 'node:test'
import assert from 'node:assert/strict'
import {
  storageProvider, isR2Configured, storageObjectUrl, storageKeyFromUrl,
  isLegacyOssUrl, isR2Url, assertNotAbandonedLegacy, r2PresignedUrl,
  parseListObjectsXml, selectExpiredOriginals, usageLevel,
} from '../server/services/objectStorage.js'
import { ossThumbUrl, signedImageUrl, isR2Host } from '../src/utils/ossThumb.js'

const R2 = {
  STORAGE_PROVIDER: 'r2', R2_ACCOUNT_ID: 'acct123', R2_BUCKET: 'minxue',
  R2_ACCESS_KEY_ID: 'AKIDEXAMPLE', R2_SECRET_ACCESS_KEY: 'secret-example',
}
const OSS = { OSS_BUCKET: 'minxue-app-oss', OSS_REGION: 'oss-cn-shanghai' }

test('不硬切：未显式 r2 或 R2 未配齐一律保持 oss', () => {
  assert.equal(storageProvider({}), 'oss')
  assert.equal(storageProvider({ ...R2, STORAGE_PROVIDER: 'oss' }), 'oss')
  assert.equal(storageProvider({ ...R2, R2_SECRET_ACCESS_KEY: '' }), 'oss')
  assert.equal(isR2Configured(R2), true)
  assert.equal(storageProvider(R2), 'r2')
})

test('规范址与 key 往返（R2 含 bucket 段、旧 OSS 路径即 key）', () => {
  const url = storageObjectUrl('images/s1/20261228/a.jpg', R2)
  assert.equal(url, 'https://acct123.r2.cloudflarestorage.com/minxue/images/s1/20261228/a.jpg')
  assert.equal(storageKeyFromUrl(url, R2), 'images/s1/20261228/a.jpg')
  assert.equal(isR2Url(url, R2), true)
  const legacy = 'https://minxue-app-oss.oss-cn-shanghai.aliyuncs.com/images/s1/a.jpg'
  assert.equal(isLegacyOssUrl(legacy), true)
  assert.equal(storageKeyFromUrl(legacy, OSS), 'images/s1/a.jpg')
  assert.equal(storageObjectUrl('images/s1/a.jpg', OSS), legacy)
})

test('切 R2 后旧阿里址优雅降级；未切不拦', () => {
  const legacy = 'https://minxue-app-oss.oss-cn-shanghai.aliyuncs.com/images/a.jpg'
  assert.throws(() => assertNotAbandonedLegacy(legacy, R2), (e) => e.code === 'LEGACY_IMAGE_UNAVAILABLE')
  assert.doesNotThrow(() => assertNotAbandonedLegacy(legacy, OSS))
  assert.doesNotThrow(() => assertNotAbandonedLegacy(storageObjectUrl('images/a.jpg', R2), R2))
})

test('SigV4 预签名 GET/PUT 形态（私有桶短时签名）', () => {
  const get = new URL(r2PresignedUrl('images/a.jpg', { env: R2, expiresSec: 600 }))
  assert.equal(get.searchParams.get('X-Amz-Algorithm'), 'AWS4-HMAC-SHA256')
  assert.equal(get.searchParams.get('X-Amz-Expires'), '600')
  assert.match(get.searchParams.get('X-Amz-Credential'), /^AKIDEXAMPLE\/\d{8}\/auto\/s3\/aws4_request$/)
  assert.match(get.searchParams.get('X-Amz-Signature'), /^[0-9a-f]{64}$/)
  const put = new URL(r2PresignedUrl('images/a.jpg', { method: 'PUT', contentType: 'image/jpeg', env: R2 }))
  assert.match(put.searchParams.get('X-Amz-SignedHeaders'), /content-type/)
  assert.notEqual(get.searchParams.get('X-Amz-Signature'), put.searchParams.get('X-Amz-Signature'))
})

test('列举 XML 解析与用量报警阈值', () => {
  const xml = '<ListBucketResult><Contents><Key>images/a.jpg</Key><Size>1024</Size><LastModified>2026-01-01T00:00:00.000Z</LastModified></Contents><IsTruncated>false</IsTruncated></ListBucketResult>'
  const page = parseListObjectsXml(xml)
  assert.deepEqual(page.objects, [{ key: 'images/a.jpg', size: 1024, lastModified: '2026-01-01T00:00:00.000Z' }])
  assert.equal(usageLevel(1), 'ok')
  assert.equal(usageLevel(8 * 1024 ** 3), 'warn')
  assert.equal(usageLevel(9.5 * 1024 ** 3), 'critical')
})

test('原卷周转只清 images/pdfs 超期，资产前缀不动', () => {
  const now = Date.parse('2026-12-28T00:00:00Z')
  const objs = [
    { key: 'images/old.jpg', lastModified: '2026-01-01T00:00:00Z' },
    { key: 'pdfs/old.pdf', lastModified: '2026-01-01T00:00:00Z' },
    { key: 'paper-bank/vec/1.svg', lastModified: '2020-01-01T00:00:00Z' },
    { key: 'images/new.jpg', lastModified: '2026-12-20T00:00:00Z' },
  ]
  assert.deepEqual(selectExpiredOriginals(objs, { now, days: 90 }).map((o) => o.key), ['images/old.jpg', 'pdfs/old.pdf'])
})

test('前端 R2 址经签名跳转、不拼 OSS 处理参数', () => {
  const url = 'https://acct123.r2.cloudflarestorage.com/minxue/images/a.jpg'
  assert.equal(isR2Host('acct123.r2.cloudflarestorage.com'), true)
  assert.equal(signedImageUrl(url), `/api/proxy-image?redirect=1&url=${encodeURIComponent(url)}`)
  assert.equal(ossThumbUrl(url), `/api/proxy-image?redirect=1&url=${encodeURIComponent(url)}`)
})
