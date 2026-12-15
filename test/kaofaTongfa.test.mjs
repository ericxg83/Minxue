/**
* 考法通法回归锁（2026-12-15 负责人定调）
* 通法 = 老师怎么想（大白话）+ 一支一句话分支（≤3 支、末端落式子），无框架词。
* 种子 7 条必须全部符合定调；AI 归纳产出过同一道质检门。
*/
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync} from 'node:fs'
import { parseMethodResponse} from '../server/services/kaofaInduction.js'
import { TONGFA_SEED} from '../server/lib/tongfaSeed.js'

const FRAMEWORK = ['\u89c1\u3010\u4fe1\u53f7\u3011', '分岔·问一句', '\u52a8\u4f5c\u3010\u5217\u5f0f\u3011', '\u6536\u5c3e\u3010\u67e5\u3011', '标设放列']

test('种子通法 7 条：老师怎么想 + 分支≤3 + 无框架词', () => {
assert.equal(TONGFA_SEED.length, 7)
for (const s of TONGFA_SEED) {
assert.ok(s.name && s.kpName && s.supportCount > 0, s.name)
assert.ok(s.teacherThinking.length > 50, `${s.name} 老师怎么想太短`)
assert.ok(s.branches.length >= 1 && s.branches.length <= 3, `${s.name} 分支须≤3`)
for (const b of s.branches) assert.ok(b.when && b.then, `${s.name} 分支缺 when/then`)
for (const w of FRAMEWORK) assert.ok(!JSON.stringify(s).includes(w), `${s.name} 含框架词 ${w}`)
assert.ok(s.exampleKeywords.length >= 1, `${s.name} 缺代表题定位词`)
}
})

test('AI 归纳质检门：缺老师怎么想 / 分支超 3 / 框架词 都打回', () => {
const base = { name: '反求原数', kps: ['实数'], items: [1, 2]}
const mk = (m) => parseMethodResponse(JSON.stringify({ methods: [m]}), [], 5)
assert.equal(mk(base).methods.length, 0, '缺老师怎么想应打回')
const good = {...base, teacherThinking: '看到这类题，我先想死规矩。', branches: [{ when: '写了不相等', then: '两式和 $=0$'}]}
assert.equal(mk(good).methods.length, 1)
assert.deepEqual(mk(good).methods[0].steps, ['写了不相等 → 两式和 =0'])
const many = {...good, branches: Array.from({ length: 4}, (_, i) => ({ when: `情况${i}`, then: '式子'}))}
assert.equal(mk(many).methods.length, 0, '分支超 3 应打回')
const fw = {...good, teacherThinking: '\u89c1\u3010\u4fe1\u53f7\u3011先认题。'}
assert.equal(mk(fw).methods.length, 0, '框架词应打回')
})

test('前端：通法嵌进现有详情结构，用现有 MathRender，不自创布局', () => {
const vue = readFileSync(new URL('../src/workbench/views/QuestionBankWorkbench.vue', import.meta.url), 'utf8')
assert.match(vue, /老师怎么想/)
assert.match(vue, /auto_summary\?\.branches/)
assert.match(vue, /import MathRender/)
// 批量确认/忽略保留
assert.match(vue, /batchAction\('confirm'\)/)
assert.match(vue, /batchAction\('ignore'\)/)
})

test('后端：seed 接口幂等且不打回已确认状态', () => {
const route = readFileSync(new URL('../server/routes/teachingQuestionTypes.js', import.meta.url), 'utf8')
assert.match(route, /seed-tongfa/)
const seedBlock = route.slice(route.indexOf('seed-tongfa'), route.indexOf('seed-tongfa') + 3000)
assert.ok(!/status\s*=\s*EXCLUDED\.status/.test(seedBlock), 'seed 不得覆盖老师已确认状态')
})
