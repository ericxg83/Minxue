<template>
  <aside class="app-sidebar" :class="{ 'is-mobile-open': mobileOpen }">
    <button class="brand" type="button" @click="go('/')">
      <span class="brand-mark">敏</span>
      <span>
        <strong>敏学</strong>
        <small>教师工作台</small>
      </span>
    </button>
    <nav aria-label="主导航">
      <section v-for="group in navGroups" :key="group.label" class="nav-group">
        <div v-if="group.label" class="group-label">{{ group.label }}</div>
        <button
          v-for="item in group.items"
          :key="item.path"
          type="button"
          :class="['nav-link', { 'is-active': isActive(item.path) }]"
          @click="go(item.path)"
        >
          <el-icon><component :is="item.icon" /></el-icon>
          <span>{{ item.label }}</span>
          <span v-if="badgeFor(item.path) > 0" class="nav-badge">{{ badgeFor(item.path) }}</span>
        </button>
      </section>
    </nav>
    <div class="sidebar-footer">
      <div class="avatar">师</div>
      <span>
        <strong>管理员</strong>
        <small>教学负责人</small>
      </span>
      <el-icon><MoreFilled /></el-icon>
    </div>
  </aside>
</template>

<script setup>
import { useRoute, useRouter } from 'vue-router'
import { Collection, DataAnalysis, DocumentChecked, Files, Grid, HomeFilled, MoreFilled, Reading, Star, User } from '@element-plus/icons-vue'
import { useNotificationStore } from '../../stores/notificationStore'

const props = defineProps({ mobileOpen: { type: Boolean, default: false } })
const emit = defineEmits(['close'])
const route = useRoute()
const router = useRouter()
const noti = useNotificationStore()

// r101（历史裁决）：试卷答案库 / 我的考法库曾降为「练习册管理」二级项收纳。
// r16x（负责人裁决，2026-10-06）：练习册本体 / 答案数据 / 考法素材是三个不同对象，
// 非父子关系——改回平级独立入口，仅按职责分组（教学工作 / 教学资源）。
// r137（负责人裁决）：「我的讲义」属伪需求，入口与页面一并下线。
const navGroups = [
  { label: '', items: [{ label: '工作台', path: '/', icon: HomeFilled }] },
  {
    label: '教学工作',
    items: [
      { label: '批改中心', path: '/grade', icon: DocumentChecked },
      { label: '学习诊断', path: '/weekly-report', icon: DataAnalysis },
      { label: '学生管理', path: '/students', icon: User },
      // r260（2026-10-10 负责人拍板方案 A）：错题检索直达页，翻 r91「侧栏 3 项」口径
      // 文案「错题管理」：与同组其余三项保持四字格式（负责人 15:44 定）
      { label: '错题管理', path: '/wrongbook', icon: Reading }
    ]
  },
  {
    label: '教学资源',
    items: [
      // 2026-12-15（负责人裁决）：「练习册管理」不用了，侧栏入口隐藏。
      // 数据与接口不动，/worksheets 路由保留（直达 URL 仍可进，恢复只需加回本行）。
      // 试卷题库（2026-10-10 负责人拍板「新增独立入口」）：纸质卷 → 结构化题目 → 跨卷勾题 → 讲义 PDF。
      // 2026-10-18：「试卷答案库」(/paper) 已随 exam 答案库批改路线下线（resource_answers 沉淀 0 行、无数据可审）；
      // 试卷题库写 resource_questions 与批改答案分家，是幸存的活功能。
      { label: '试卷题库', path: '/paper-bank', icon: Grid },
      { label: '我的考法库', path: '/question-bank', icon: Collection },
      { label: '周末班课件', path: '/weekend-ppt', icon: Files },
      // 好题甄选（2026-11-17）：跨来源收藏的好题，按标签筛选后导出 PDF 讲义（教学资源域）
      { label: '好题甄选', path: '/curated', icon: Star }
    ]
  }
]

// 高亮判定必须按「路径段边界」而不是裸前缀：
// /paper 与 /paper-bank 是平级两个入口，裸 startsWith('/paper') 会让
// 打开「试卷题库」时「试卷答案库」也一起高亮（2026-10-10 新增入口时发现）。
const isActive = (path) => (
  path === '/' ? route.path === '/' : (route.path === path || route.path.startsWith(path + '/'))
)
const go = (path) => { emit('close'); if (route.path !== path) router.push(path) }

// 活数据徽标（r16x+2）：直接复用全局 notificationStore 轮询（AppHeader 已启动），不新增请求。
// 批改中心=待人工复核卷数；其余入口暂无现成计数，不加。
// ⛔ 批改中心徽标必须用 pendingReviewPapers（口径与页内 chip 同源）；
//    用 pendingReview（未读通知数）会出现「徽标 1 / 页面 7」（2026-10-09 事故）。
// ⛔ 2026-10-10：原先写成 `?? pendingReview` 兜底 —— 摘要接口一旦没下发新字段，
//    徽标就会静默退化成「未读通知数」，也就是把 2026-10-09 那个事故重新埋回去。
//    这里只认唯一字段，缺失就当 0（顶多少显示一个角标，绝不显示另一个语义的数字）。
const badgeFor = (path) => {
  if (path === '/grade') {
    return noti.summary?.pendingReviewPapers ?? 0
  }
  return 0
}
</script>

<style scoped>
.app-sidebar {
  /* 深色侧栏局部 token（r16x+2）：不动全局主题，仅本组件生效 */
  --sd-bg: #1b1a33;
  --sd-text: rgba(255, 255, 255, 0.92);
  --sd-text-dim: rgba(255, 255, 255, 0.66);
  --sd-text-faint: rgba(255, 255, 255, 0.42);
  --sd-hover: rgba(255, 255, 255, 0.06);
  --sd-active-bg: linear-gradient(90deg, rgba(99, 102, 241, 0.24), rgba(99, 102, 241, 0.08));
  --sd-active-icon: #a5b4fc;
  --sd-line: rgba(255, 255, 255, 0.08);
  --sd-badge-bg: rgba(255, 255, 255, 0.13);
  --sd-badge-text: #e0e7ff;

  display: flex;
  width: var(--wb-sidebar-width);
  height: 100vh;
  flex: 0 0 var(--wb-sidebar-width);
  box-sizing: border-box;
  flex-direction: column;
  padding: 18px 12px 14px;
  background: var(--sd-bg);
  border-right: 1px solid var(--sd-line);
}
.brand {
  display: flex;
  align-items: center;
  gap: 11px;
  width: 100%;
  padding: 4px 11px 20px;
  color: inherit;
  text-align: left;
  background: transparent;
  border: 0;
  cursor: pointer;
}
.brand-mark {
  display: grid;
  width: 32px;
  height: 32px;
  place-items: center;
  color: #fff;
  font-size: 15px;
  font-weight: 700;
  background: linear-gradient(135deg, #6366f1, #8b5cf6);
  border-radius: 9px;
  box-shadow: 0 4px 14px rgba(99, 102, 241, 0.45);
}
.brand strong,
.brand small,
.sidebar-footer strong,
.sidebar-footer small {
  display: block;
}
.brand strong {
  color: var(--sd-text);
  font-size: 15px;
}
.brand small {
  margin-top: 2px;
  color: var(--sd-text-faint);
  font-size: 10px;
}
nav {
  flex: 1;
  overflow-y: auto;
  border-top: 1px solid var(--sd-line);
}
.nav-group + .nav-group {
  margin-top: 20px;
}
.group-label {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 0 0 7px;
  color: rgba(255, 255, 255, 0.75);
  font-size: 11px;
  font-weight: 700;
  letter-spacing: 0.08em;
}
.nav-link {
  position: relative;
  display: flex;
  align-items: center;
  gap: 11px;
  width: 100%;
  min-height: 40px;
  padding: 0 11px;
  color: var(--sd-text-dim);
  text-align: left;
  background: transparent;
  border: 0;
  border-radius: 6px;
  cursor: pointer;
  transition: 0.16s;
}
.nav-link:hover {
  color: var(--sd-text);
  background: var(--sd-hover);
}
.nav-link.is-active {
  color: var(--sd-text);
  font-weight: 600;
  background: var(--sd-active-bg);
  box-shadow: inset 0 0 0 1px rgba(99, 102, 241, 0.28);
}
.nav-link.is-active .el-icon {
  /* 深色背景下 active 图标统一继承白色，避免与背景色混叠 */
  color: inherit;
}
.nav-link .el-icon {
  font-size: 17px;
}
.nav-badge {
  display: grid;
  min-width: 18px;
  height: 18px;
  margin-left: auto;
  padding: 0 5px;
  place-items: center;
  color: var(--sd-badge-text);
  font-size: 10px;
  font-weight: 600;
  line-height: 1;
  background: var(--sd-badge-bg);
  border-radius: 9999px;
}
.sidebar-footer {
  display: grid;
  grid-template-columns: 32px 1fr auto;
  align-items: center;
  gap: 9px;
  margin-top: 12px;
  padding: 12px 11px;
  border-radius: 10px;
  background: rgba(255, 255, 255, 0.05);
  box-shadow: inset 0 0 0 1px var(--sd-line);
}
.avatar {
  display: grid;
  width: 32px;
  height: 32px;
  place-items: center;
  color: #c7d2fe;
  font-weight: 650;
  background: rgba(99, 102, 241, 0.28);
  border-radius: 50%;
}
.sidebar-footer strong {
  color: var(--sd-text);
  font-size: 12px;
}
.sidebar-footer small {
  margin-top: 2px;
  color: var(--sd-text-faint);
  font-size: 10px;
}
.sidebar-footer > .el-icon {
  color: var(--sd-text-faint);
}
@media (max-width: 760px) {
  .app-sidebar { position: fixed; top: 0; left: 0; z-index: 1500; width: min(280px, 84vw); flex-basis: auto; transform: translateX(-105%); visibility: hidden; transition: transform .22s ease, visibility 0s .22s; box-shadow: 12px 0 32px rgba(15,23,42,.28); }
  .app-sidebar.is-mobile-open { transform: translateX(0); visibility: visible; transition: transform .22s ease; }
  .nav-link { min-height: 48px; font-size: 15px; }
}
</style>