import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { matchesTaskSearch } from '../src/utils/taskSearch.js'

const ROOT = resolve(import.meta.dirname, '..')

test('卷号前缀能定位作业卡（health 审计样本口径）', () => {
  const item = { id: '3ca7bc9d-1111-2222-3333-444455556666', studentName: '甲', name: '作业' }
  assert.equal(matchesTaskSearch(item, '3ca7bc9d'), true)
  assert.equal(matchesTaskSearch(item, '3CA7BC9D'), true)
  assert.equal(matchesTaskSearch(item, '06447323'), false)
})

test('重练卡靠背后答卷 task id 命中（审计样本是 tasks 表 id）', () => {
  const item = { id: 'exam-id', studentName: '乙', name: '重练', taskIds: ['bf9a7f2b-aaaa'] }
  assert.equal(matchesTaskSearch(item, 'bf9a7f2b'), true)
})

test('学生名/卷名子串、空关键词全匹配', () => {
  const item = { id: 'x', studentName: '陈昊煜', name: '勾股定理作业' }
  assert.equal(matchesTaskSearch(item, '昊煜'), true)
  assert.equal(matchesTaskSearch(item, '勾股'), true)
  assert.equal(matchesTaskSearch(item, ''), true)
  assert.equal(matchesTaskSearch(item, '  '), true)
  assert.equal(matchesTaskSearch(null, 'x'), false)
})

test('批改中心接线：搜索框+列表与来源计数共用同一匹配口径', () => {
  const src = readFileSync(resolve(ROOT, 'src/workbench/views/GradeCenterWorkbench.vue'), 'utf8')
  assert.ok(src.includes('matchesTaskSearch'), '须引入 matchesTaskSearch')
  assert.ok(src.includes('搜卷号'), '须有卷号搜索框')
  assert.ok(src.includes('taskIds: pages.map'), '重练卡须带答卷 taskIds 供搜索')
  // 列表与来源 tab 计数都过搜索口径，徽标数与列表行数不分叉
  assert.match(src, /visibleTasks[\s\S]{0,300}matchesTaskSearch\(item, searchKeyword\.value\)/)
  assert.match(src, /sourceTabs[\s\S]{0,300}matchesTaskSearch\(item, searchKeyword\.value\)/)
})

test('搜索定位走服务端：停课生与每人50份之外的旧卷也能搜到，默认口径不变', () => {
  const server = readFileSync(resolve(ROOT, 'server/index.js'), 'utf8')
  const view = readFileSync(resolve(ROOT, 'src/workbench/views/GradeCenterWorkbench.vue'), 'utf8')
  const api = readFileSync(resolve(ROOT, 'src/services/apiService.js'), 'utf8')
  // 服务端：带 q 才放开全部学生，卷号/卷名命中不受50份上限；无 q 仍停课收口
  assert.match(server, /loadGradeCenterQueue\(studentId, search\)/)
  assert.match(server, /id::text ILIKE \$2 OR original_name ILIKE \$2/)
  assert.match(server, /id::text ILIKE \$2 OR name ILIKE \$2/)
  assert.match(server, /stu\.enrollment_status !== 'paused'/)
  // 前端：防抖重拉带 q；搜索带入的停课卡不进顶部计数
  assert.match(view, /getGradeCenterQueue\(studentId\.value, searchKw\)/)
  assert.match(view, /studentPaused/)
  assert.match(view, /countedTasks/)
  // 搜索结果不写秒开缓存，免得默认列表垫屏混入停课生旧卷
  assert.match(api, /if \(!search\) writeCache\(gradeCenterQueueCacheKey/)
})

test('姓名搜旧卷+搜索不改顶部计数：50份外标记下发、计数只算默认窗口', () => {
  const server = readFileSync(resolve(ROOT, 'server/index.js'), 'utf8')
  const view = readFileSync(resolve(ROOT, 'src/workbench/views/GradeCenterWorkbench.vue'), 'utf8')
  const api = readFileSync(resolve(ROOT, 'src/services/apiService.js'), 'utf8')
  // 服务端：姓名命中的学生全部卷放开50份上限（作业+重练卷两条查询）
  assert.match(server, /nameMatchedIds/)
  assert.equal((server.match(/student_id = ANY\(\$3::uuid\[\]\)/g) || []).length, 2)
  // 服务端下发默认窗口标记，前端两类卡都带、重练卷经 mapGeneratedExam 透传
  assert.match(server, /\(p\.rn <= 50\) AS in_default_window/)
  assert.match(server, /\(rn <= 50\) AS in_default_window/)
  assert.match(api, /in_default_window: exam\.in_default_window !== false/)
  assert.match(view, /inDefaultWindow: task\.in_default_window !== false/)
  assert.match(view, /inDefaultWindow: exam\.in_default_window !== false/)
  // 顶部计数只算默认窗口；显式选中单个停课生时计数讲这个人、不清零
  assert.match(view, /item\.inDefaultWindow !== false && \(!item\.studentPaused \|\| studentId\.value\)/)
})

test('搜索关键词回写 URL：刷新不丢、切筛选不抹 q、防抖不重复重拉', () => {
  const view = readFileSync(resolve(ROOT, 'src/workbench/views/GradeCenterWorkbench.vue'), 'utf8')
  // 入口读 q，syncQuery 必须把当前关键词写回 q 且比对包含 q，
  // 否则刷新丢搜索、切一次筛选就把地址里的 q 抹掉
  assert.match(view, /route\.query\.q/)
  assert.match(view, /if \(searchKeyword\.value\.trim\(\)\) query\.q = searchKeyword\.value\.trim\(\)/)
  assert.match(view, /String\(current\.q \|\| ''\) === String\(query\.q \|\| ''\)/)
  // 防抖走 syncQuery（带回写），syncQuery 作废待触发防抖，
  // 清筛选/切筛选不再同范围全量拉两遍
  assert.match(view, /setTimeout\(\(\) => syncQuery\(\), 400\)/)
  assert.match(view, /function syncQuery[\s\S]{0,400}clearTimeout\(searchReloadTimer\)/)
})

test('搜索结果未回不露假0：计数显—、空态写正在查找', () => {
  const view = readFileSync(resolve(ROOT, 'src/workbench/views/GradeCenterWorkbench.vue'), 'utf8')
  // 新词未落屏期间为 pending：含打字后400ms防抖窗口（还没 loading），
  // 只认 loading 会在防抖期露本地过滤假计数
  assert.match(view, /const searchPending = computed\(\(\) =>\s*\(loading\.value \|\| searchDebouncePending\.value\) &&\s*searchKeyword\.value\.trim\(\) !== appliedSearchKeyword\.value\)/)
  assert.match(view, /watch\(searchKeyword[\s\S]{0,400}searchDebouncePending\.value = true/)
  assert.match(view, /function syncQuery[\s\S]{0,400}searchDebouncePending\.value = false/)
  // 程序改词（清筛选）已同步发起同范围加载时，watch 不再排防抖重复拉
  assert.match(view, /gradeLoadInFlightScope === `\$\{studentId\.value \|\| ''\}\|\$\{searchKeyword\.value\.trim\(\)\}`/)
  assert.match(view, /const countsSyncing = computed\(\(\) => syncing\.value \|\| showingCachedQueue\.value \|\| searchPending\.value\)/)
  assert.match(view, /searchPending\.value\s*\? '正在按关键词查找…'/)
  // 真数据落屏才记已落屏词，pending 随之解除
  assert.match(view, /applyQueuePayload\(payload, scope\)\s*appliedSearchKeyword\.value = searchKw/)
})
