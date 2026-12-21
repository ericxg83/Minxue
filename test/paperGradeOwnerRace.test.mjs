/**
 * 回归锁（2026-12-21 10:00 轮）：切卷闪现「保存失败：studentId 与试卷归属不一致」。
 *
 * 缺陷：paper 卷镜像 mapExamToStudentTask 丢了卷主 student_id，结算
 * persistTaskCompletion 只能拿 currentStudent.value.id 凑。自动完成在
 * prepareWrongGate 等网络期间老师切到另一名学生的卷，currentStudent/
 * currentTask 已换人，却仍拿新学生结算旧卷（或拿旧学生结算新卷），
 * 被服务端守卫拦下闪现保存失败；results 也可能混入另一份卷的题。
 *
 * 修复约定（源码级断言，与 reviewStoreFailureRollback 同型）：
 *   ① 卷镜像必须带 student_id（exam 或答卷 task）；
 *   ② 结算学生用卷主 id，结果只取本卷 _questionIds 内的题，全对不上抛错中止；
 *   ③ autoCompleteAndAdvance 在 prepareWrongGate 之后复检卷身份，
 *      结算捕获的那份卷，结算期间切卷不再动本地列表/导航；
 *   ④ completeTaskReview 同样捕获点击时那份卷。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

const STORE = path.resolve(import.meta.dirname, '../src/workbench/stores/reviewStore.js')
const src = fs.readFileSync(STORE, 'utf8')

const sliceFn = (startAnchor, endAnchor) => {
  const i = src.indexOf(startAnchor)
  assert.ok(i >= 0, `未找到 ${startAnchor}`)
  const j = endAnchor ? src.indexOf(endAnchor, i) : -1
  return src.slice(i, j > i ? j : i + 6000)
}

test('卷镜像带卷主 student_id', () => {
  const seg = sliceFn('const mapExamToStudentTask', '// paper 模式：加载练习卷')
  assert.ok(/student_id: exam\.student_id \|\| pages\[0\]\?\.student_id/.test(seg),
    'mapExamToStudentTask 必须把卷主 student_id 带进镜像')
})

test('结算用卷主 id 且结果只取本卷题', () => {
  const seg = sliceFn('const persistTaskCompletion', '// 结合人工复核结果')
  assert.ok(/const ownerId = task\.student_id \|\| task\.studentId \|\| currentStudent\.value\?\.id/.test(seg),
    '结算学生必须是卷主，currentStudent 只作兜底')
  assert.ok(/gradeGeneratedExam\(task\.id, ownerId, ownResults\)/.test(seg),
    'gradeGeneratedExam 必须传 ownerId + 本卷过滤后的 ownResults')
  assert.ok(!/gradeGeneratedExam\(task\.id, currentStudent\.value\.id/.test(seg),
    '旧写法（拿当前学生结算）必须消失')
  assert.ok(/ownResults\.length === 0/.test(seg) && /试卷已切换/.test(seg),
    '题目全对不上本卷时必须抛错中止，不得标记 reviewed')
})

test('自动完成：门禁等待后复检卷身份，结算捕获卷', () => {
  const seg = sliceFn('const autoCompleteAndAdvance', '// 按 taskId 直接定位')
  const gateIdx = seg.indexOf('await prepareWrongGate()')
  const recheckIdx = seg.indexOf('capturedTask && currentTask.value?.id !== capturedTask.id', gateIdx)
  assert.ok(gateIdx >= 0 && recheckIdx > gateIdx,
    'prepareWrongGate 之后必须复检卷身份（等待期间可能已切卷）')
  assert.ok(/persistTaskCompletion\(taskToPersist\)/.test(seg),
    '结算必须用捕获的那份卷，不是可能已切换的 currentTask')
  assert.ok(/if \(currentTask\.value\?\.id !== taskToPersist\.id\) return/.test(seg),
    '结算期间切卷后不得再动本地列表/导航')
})

test('手动完成：捕获点击时那份卷', () => {
  const seg = sliceFn('const completeTaskReview', '// ── 闸1')
  assert.ok(/const taskToPersist = currentTask\.value/.test(seg), '必须先捕获当前卷')
  assert.ok(/persistTaskCompletion\(taskToPersist\)/.test(seg), '结算捕获卷')
  assert.ok(!/persistTaskCompletion\(currentTask\.value\)/.test(seg),
    '旧写法（直接结算 currentTask）必须消失')
})
