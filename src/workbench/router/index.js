import { createRouter, createWebHashHistory } from 'vue-router'

const routes = [
  {
    path: '/',
    name: 'Dashboard',
    component: () => import('../views/DashboardWorkbench.vue'),
    meta: { requiresPC: true }
  },
  {
    path: '/grade',
    name: 'GradeCenter',
    component: () => import('../views/GradeCenterWorkbench.vue'),
    meta: { requiresPC: true }
  },
  {
    path: '/review',
    name: 'Review',
    redirect: to => ({ path: '/grade', query: { ...to.query, source: 'homework' } }),
    meta: { requiresPC: true }
  },
  // 第 137 轮（负责人裁决②）：独立「待办」页下线——其内容（待复核/识别异常/新增错题）
  // 逐项都是首页驾驶舱 KPI + 「需要处理」提醒带 + 铃铛通知的子集，且从不进侧栏、只靠
  // 复核台空态一颗按钮触达。整页删除，复核台那颗按钮改指首页 '/'。该页非导航目标、
  // 无外部书签，不留 redirect。
  // 第 91 轮：独立的「错题中心」页面下线，错题清单并入学生档案页（#student-wrong）。
  // r260（2026-10-10 负责人拍板方案 A）：/wrongbook 复活为「错题检索」真页面——
  //   跨学生按关键字找一道题（此前唯一入口要先定学生再长下拉）。这不是 r91 下线的
  //   「错题分析页」回流：不放统计卡/图表，只做"搜题 → 去原卷编辑"一件事。
  //   学生档案页的 embedded 错题清单保持不动（单生操作场景）。
  //   老书签兜底：/wrongbook?studentId=x 仍落到那名学生的档案页（beforeEnter）。
  {
    path: '/wrongbook',
    name: 'WrongBookSearch',
    component: () => import('../views/WrongBookSearch.vue'),
    beforeEnter: (to) => (to.query.studentId ? { path: `/students/${to.query.studentId}` } : true),
    meta: { requiresPC: true }
  },
  // 2026-10-18（负责人裁决）：「试卷答案库」(/paper) 随 exam 答案库批改路线一并下线
  // ——上线至今 resource_answers 沉淀 0 行、无数据可审。历史书签/链接重定向到
  // 试卷题库（/paper-bank，幸存的活功能）。catchAll 为空时也匹配 /paper 本身。
  {
    path: '/paper/:catchAll(.*)',
    redirect: '/paper-bank'
  },
  {
    path: '/students',
    name: 'Students',
    component: () => import('../views/StudentsWorkbench.vue'),
    meta: { requiresPC: true }
  },
  {
    path: '/students/:id',
    name: 'StudentDetail',
    component: () => import('../views/StudentDetailWorkbench.vue'),
    meta: { requiresPC: true }
  },
  // 第 91 轮：「成长中心」下线（它展示的每一块在学习诊断里都有对应物，唯一独有的
  // 「家长成长卡」已搬到学习诊断的输出条）。redirect 只作历史书签兜底。
  {
    path: '/growth',
    redirect: to => ({ path: '/weekly-report', query: to.query })
  },
  // 第 137 轮（负责人裁决③）：删除从未被任何导航指向的死路由 /exam-history/review。
  // 重练复核实际链路是 /grade?source=retry → /grade/task（source 走 query，不再依赖已删的 legacySource prop）。
  // /exam-history 重定向保留作历史书签兜底。
  {
    path: '/exam-history',
    name: 'ExamHistory',
    redirect: to => ({ path: '/grade', query: { ...to.query, source: 'retry' } }),
    meta: { requiresPC: true }
  },
  {
    path: '/grade/task',
    name: 'GradeTaskReview',
    component: () => import('../views/UnifiedReviewWorkbench.vue'),
    meta: { requiresPC: true }
  },
  {
    path: '/question-bank',
    name: 'QuestionBank',
    component: () => import('../views/QuestionBankWorkbench.vue'),
    meta: { requiresPC: true }
  },
  {
    // 试卷题库（2026-10-10 负责人拍板「新增独立入口」）：
    // 纸质卷 → 结构化题目 → 跨卷勾题 → 讲义 PDF，写 resource_questions（题目）。
    // 2026-10-18：批改侧的「试卷答案库」(/paper) 已随 exam 路线下线，
    // 讲题素材与批改答案分家的设计让本入口不受影响（幸存活功能）。
    path: '/paper-bank',
    name: 'PaperBank',
    component: () => import('../views/PaperBankWorkbench.vue'),
    meta: { requiresPC: true }
  },
  {
    // 好题甄选（2026-11-17）：跨来源收藏（错题+试卷题）→ 按标签筛选 → 导出 PDF
    path: '/curated',
    name: 'CuratedQuestions',
    component: () => import('../views/CuratedQuestionsWorkbench.vue'),
    meta: { requiresPC: true }
  },
  {
    path: '/weekly-report',
    name: 'WeeklyReport',
    component: () => import('../views/WeeklyReportWorkbench.vue'),
    meta: { requiresPC: false }
  },
  {
    // 整卷拆段诊断（2026-12-28）：真卷拆 3 段找弱项，红黄灯定强攻；
    // 页面按手机 390px 单列设计，requiresPC false。
    path: '/diagnosis',
    name: 'Diagnosis',
    component: () => import('../views/DiagnosisWorkbench.vue'),
    meta: { requiresPC: false }
  },
  {
    path: '/worksheets',
    name: 'WorksheetMgr',
    component: () => import('../views/WorksheetManagement.vue'),
    meta: { requiresPC: true }
  },
  {
    path: '/worksheets/:id/review',
    name: 'WorksheetReview',
    component: () => import('../views/WorksheetReview.vue'),
    meta: { requiresPC: true }
  },
  {
    path: '/weekend-ppt',
    name: 'WeekendHandout',
    component: () => import('../views/WeekendHandout.vue'),
    meta: { requiresPC: false }
  },
  // 第 137 轮（负责人裁决）：「我的讲义」页面（/handouts 列表 + /handout 编辑）属伪需求，
  // 整条链路（页面、模板引擎、docx 导出、/api/handout* 路由）已下线。
  // 按「页面下线 ≠ 老书签 404」既有约定留 redirect：落到老师侧仍在用的「周末班课件」。
  {
    path: '/handouts',
    redirect: '/weekend-ppt'
  },
  {
    path: '/handout',
    redirect: '/weekend-ppt'
  },
  {
    path: '/handout/:catchAll(.*)',
    redirect: '/weekend-ppt'
  },
  {
    path: '/weekend-ppt/board',
    name: 'WeekendBoard',
    component: () => import('../views/WeekendBoard.vue'),
    meta: { requiresPC: false }
  }
]

const router = createRouter({
  history: createWebHashHistory(),
  routes
})

// 发版后旧页面点新路由：懒加载 chunk 已换名，旧入口引用的旧 chunk 被删，
// 点击（如「开始批改」）会报动态导入失败。自动整页刷新一次拿新入口，
// 同一路径 30 秒内只刷一次，防死循环。
const isChunkLoadError = (err) => /dynamically imported module|ChunkLoadError|Loading chunk|Failed to fetch/i.test(String(err?.message || err || ''))
const reloadOnceForChunk = (path) => {
  try {
    const key = `wb-chunk-reload:${path}`
    const last = Number(sessionStorage.getItem(key) || 0)
    if (Date.now() - last < 30000) return false
    sessionStorage.setItem(key, String(Date.now()))
  } catch { /* sessionStorage 不可用也照常刷新 */ }
  window.location.reload()
  return true
}
router.onError((err, to) => {
  if (isChunkLoadError(err)) reloadOnceForChunk(to?.fullPath || window.location.hash)
})
window.addEventListener('vite:preloadError', (event) => {
  event.preventDefault()
  reloadOnceForChunk(window.location.hash)
})

// 路由守卫：PC 检测
// 历史遗留：此处 before 守卫两个分支相同（空转死代码，注释承诺的"改为显示提示"从未实现）。
// 桌面提示已由 App.vue 的 showDesktopNotice（监听 route.meta.requiresPC + window.innerWidth）承担，
// 此守卫删除后行为不变。保留空守卫以维持"这里有 PC 检测逻辑"的定位，但不再写入死代码。

// 注：实际 PC 检测实现见 App.vue#updateViewportNotice（r159 清理死代码时确认）。
export default router




