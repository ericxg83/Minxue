import test from 'node:test'
import assert from 'node:assert/strict'
import { ossThumbUrl, ossPaperUrl, isSignedUrl } from '../src/utils/ossThumb.js'
import { classifyUrlShape, ossProcessedVariant, schedulePaperImageAuditSweep, getPaperImageAuditDiagnostics } from '../server/services/paperImageAuditSweep.js'

const REAL = 'https://minxue-app-oss.oss-cn-shanghai.aliyuncs.com/images/x/20261224/a.jpg'

test('签名址不拼处理参数（拼了签名失效整片空白）', () => {
  const signed = `${REAL}?Expires=1893456000&OSSAccessKeyId=LTAItest&Signature=abc%3D`
  assert.equal(isSignedUrl(signed), true)
  assert.equal(ossThumbUrl(signed), signed)
  assert.equal(ossPaperUrl(signed), signed)
  assert.equal(isSignedUrl(REAL), false)
  assert.match(decodeURIComponent(ossPaperUrl(REAL)), /x-oss-process=/)
})

test('探活分类只报形状不带签名值', () => {
  const shape = classifyUrlShape(`${REAL}?Expires=1&Signature=secret`)
  assert.equal(shape.signed, true)
  assert.equal(shape.ext, 'jpg')
  assert.deepEqual(shape.queryKeys, ['Expires', 'Signature'])
  assert.equal(JSON.stringify(shape).includes('secret'), false)
  assert.equal(classifyUrlShape('').present, false)
})

test('处理址变体幂等', () => {
  assert.match(ossProcessedVariant(REAL), /x-oss-process=image\/resize,w_1280/)
  assert.equal(ossProcessedVariant(`${REAL}?x-oss-process=image/resize,w_100`), null)
})

test('事故探活默认停排程，设开关才恢复', () => {
  assert.equal(schedulePaperImageAuditSweep({}), false)
  assert.equal(schedulePaperImageAuditSweep({ PAPER_IMAGE_AUDIT: '0' }), false)
  // health 须能实证已停排程，不靠翻启动日志
  assert.equal(getPaperImageAuditDiagnostics().scheduled, false)
})
