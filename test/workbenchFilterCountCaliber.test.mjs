/**
 * workbenchFilterCountCaliber.test.mjs — 批改中心筛选徽标口径回归测试（2026-09-15）
 *
 * 症状：GradeCenterWorkbench 来源 tab 徽标显示「学生作业 73 / 错题重练 27 / 全部 100」，
 * 但「状态=待处理」筛选下任务列表只有 4 条。老师以为任务丢了。
 *
 * 根因：sourceTabs 计数只按 source 统计全部状态的任务，而 visibleTasks 同时受
 * source + statusFilter 双重过滤 —— 两个数字口径不同。
 *
 * 锁定纪律：来源 tab 的计数徽标必须与任务列表共用同一个状态匹配口径
 * （matchesStatusFilter），保证「徽标数字 ≡ 点进去看到的列表行数」。
 * 禁止回退到「直接对 allTasks 按 source 计数」的旧写法。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const ROOT = resolve(import.meta.dirname, '..')
const source = readFileSync(resolve(ROOT, 'src/workbench/views/GradeCenterWorkbench.vue'), 'utf8')

test('visibleTasks 与 sourceTabs 共用 matchesStatusFilter 口径', () => {
  assert.match(
    source,
    /const matchesStatusFilter = item => \{/,
    '缺少共享的状态匹配函数 matchesStatusFilter'
  )
  // 列表过滤必须走共享口径
  assert.match(
    source,
    /return sourceMatches && matchesStatusOrSearch\(item\)/,
    'visibleTasks 必须使用 matchesStatusOrSearch（无关键词时即 matchesStatusFilter），不得内联状态判断'
  )
  // 徽标计数的作用域必须先过同一个状态口径
  assert.match(
    source,
    /allTasks\.value\.filter\(item => matchesStatusOrSearch\(item\) && matchesTaskSearch\(item, searchKeyword\.value\)\)/,
    'sourceTabs 计数必须先按 matchesStatusOrSearch+搜索圈定范围，再按 source 分组（2027-01-02 加卷号搜索后口径同步）'
  )
})

test('禁止回退：来源徽标不得直接对 allTasks 按 source 计数', () => {
  const violations = source.match(/count:\s*allTasks\.value\.filter\(/g) || []
  assert.deepEqual(
    violations,
    [],
    `发现 ${violations.length} 处徽标直接对全量任务计数（口径会脱离当前状态筛选）：\n` +
      '来源 tab 计数必须先经 matchesStatusFilter 圈定范围'
  )
})

test('matchesStatusFilter 覆盖全部 statusTabs 的 key', () => {
  // statusTabs 若新增 key，共享函数必须同步覆盖，否则列表与徽标会再次分叉
  const tabsBlock = source.match(/const statusTabs = \[[\s\S]*?\]/)?.[0] || ''
  const keys = [...tabsBlock.matchAll(/key:\s*'(\w+)'/g)].map(m => m[1])
  assert.ok(keys.includes('active') && keys.includes('issued') && keys.includes('failed') && keys.includes('completed'),
    `statusTabs 结构变化，请同步更新测试与 matchesStatusFilter：${keys.join(',')}`)

  // 'all'（状态=全部）走兜底 return true，其余每个 key 必须有显式分支
  for (const key of keys.filter(k => k !== 'all')) {
    assert.match(
      source,
      new RegExp(`statusFilter\\.value === '${key}'`),
      `matchesStatusFilter 未覆盖 statusTabs 的 '${key}' 分支`
    )
  }
  assert.match(
    source,
    /const matchesStatusFilter = item => \{[\s\S]*?return true\n\}/,
    'matchesStatusFilter 缺少「全部」兜底分支 return true'
  )
})

test('已完成有待定：沉底未判定题有筛选入口且卡片不清零', () => {
  // 2026-12-17 实测 25 道 blocked 全在已确认卷，待处理列表找不到
  assert.ok(source.includes("statusFilter.value === 'unjudged'"), '须有 unjudged 筛选分支')
  assert.ok(source.includes('completedUnjudgedCount'), '须有已完成有待定计数 chip')
  assert.ok(source.includes('task.unjudged_count'), '作业卡须读服务端实时未判定数')
  assert.ok(!source.includes("state.workflowStatus === 'completed' ? 0 :"), '已完成卷待处理数不得清零藏积压')
  const server = readFileSync(resolve(ROOT, 'server/index.js'), 'utf8')
  assert.ok(server.includes('AS unjudged_count'), '任务列表须下发实时 unjudged_count')
  // 2026-12-17 coverage 实测 orphan 2 道被 confidence/学生答案门槛挡在 chip 外：
  // 未判定口径与 questionResultCaliber 对齐，只排除空题终态
  // 2026-12-24 一次拿全接口上线后 AS unjudged_count 首现位置变了，
  // 改为定位未判定计数定义本身（旧相关子查询与新 FILTER 预聚合两处都须同口径）
  const defs = [...server.matchAll(/q\.is_correct IS NULL AND q\.review_status IS NULL[\s\S]{0,200}?AS unjudged_count|COUNT\(\*\) FILTER \(\s*WHERE q\.is_correct IS NULL AND q\.review_status IS NULL[\s\S]{0,200}?\)::int AS unjudged_count/g)].map(m => m[0])
  assert.ok(defs.length >= 2, '单学生接口与一次拿全接口都须下发未判定计数')
  for (const sql of defs) {
    assert.ok(sql.includes("answer_source IS DISTINCT FROM 'blank'"), '只排除空题终态')
    assert.ok(!sql.includes('confidence IS NOT NULL'), '不得要求 confidence 非空藏题')
    assert.ok(!sql.includes('student_answer IS NOT NULL'), '不得要求学生答案非空藏题')
  }
})

test('重练卡待定数扣除老师排除题', () => {
  assert.ok(source.includes('exam.excluded_count'), '待定数须扣 excluded_count，排除题不是待办')
})

test('待确认分布卷数与已完成有待定份数口径差须写明', () => {
  // 2026-12-24：首页待确认分布 21 卷 vs 批改中心已完成有待定 24 份，
  // 前者只算转人工题、后者含未作答等未判定卷，页面须解释差在哪。
  assert.ok(source.includes('还含未作答等未判定卷'), '口径说明须写明已完成有待定含未作答等未判定卷')
  assert.ok(source.includes('{{ completedUnjudgedCount }} 份'), '说明行须带已完成有待定真数对照')
})
