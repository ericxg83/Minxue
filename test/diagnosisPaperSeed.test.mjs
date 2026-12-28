import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { validateImportPaper, splitIntoSegments } from '../server/services/examDiagnosisService.js'
import { checkReferenceDerivation } from '../server/utils/referenceDerivation.js'

const papers = JSON.parse(readFileSync(new URL('../server/data/diagnosisPapers20261228.json', import.meta.url), 'utf8'))

test('真卷种子：杨浦六上/闵行八上各27题满分100，导入校验零错误', () => {
  assert.equal(papers.length, 2)
  for (const p of papers) {
    assert.equal(p.questions.length, 27, p.name)
    assert.equal(p.questions.reduce((s, q) => s + q.score, 0), 100, p.name)
    const { errors } = validateImportPaper(p)
    assert.deepEqual(errors, [], p.name)
    assert.deepEqual(p.questions.map(q => q.questionNo), Array.from({ length: 27 }, (_, i) => i + 1))
  }
})

test('真卷种子：选择题参考是字母，解答题参考带推导过闸，每题有考点', () => {
  for (const p of papers) for (const q of p.questions) {
    assert.ok(q.knowledgePoint, `${p.name} 第${q.questionNo}题缺考点`)
    if (q.questionType === 'choice') assert.match(q.answer, /^[A-D]$/, `${p.name} 第${q.questionNo}题`)
    if (q.questionType === 'answer') {
      assert.equal(checkReferenceDerivation({
        questionType: q.questionType, content: q.content, answer: q.answer, analysis: q.analysis,
      }), null, `${p.name} 第${q.questionNo}题推导闸`)
    }
  }
})

test('真卷种子：两卷拆段均为原卷顺序10/10/7', () => {
  for (const p of papers) {
    const segs = splitIntoSegments(p.questions.map(q => ({ question_no: q.questionNo, question_type: q.questionType })))
    assert.deepEqual(segs.map(s => s.length), [10, 10, 7], p.name)
  }
})
