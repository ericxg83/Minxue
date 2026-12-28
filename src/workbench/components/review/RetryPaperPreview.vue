<template>
  <div class="rpp">
    <!-- 加载中 -->
    <div v-if="loading" class="rpp-state" role="status" aria-live="polite">
      <el-icon class="is-loading"><Loading /></el-icon>
      <strong>正在加载重练卷题目</strong>
      <span>按打印版同一口径渲染</span>
    </div>

    <!-- 加载失败 -->
    <div v-else-if="loadError" class="rpp-state" role="alert">
      <el-icon><WarningFilled /></el-icon>
      <strong>读不到这份重练卷的题目</strong>
      <span>{{ loadError }}</span>
      <el-button size="small" @click="load">重试</el-button>
    </div>

    <!-- 空卷 -->
    <div v-else-if="blocks.length === 0" class="rpp-state">
      <el-icon><Document /></el-icon>
      <strong>这份重练卷没有题目</strong>
      <span>可能是题单为空，请回批改中心确认</span>
    </div>

    <!-- 卷面 -->
    <div v-else class="rpp-sheet" aria-label="重练卷卷面预览">
      <header class="rpp-head" :class="{ 'rpp-head--qr': qrDataUrl }">
        <figure v-if="qrDataUrl" class="rpp-qr">
          <img :src="qrDataUrl" alt="扫码交卷二维码" />
          <figcaption>扫码交卷</figcaption>
        </figure>
        <h3 class="rpp-title">{{ title || '错题重练' }}</h3>
        <p v-if="studentName" class="rpp-sub">{{ studentName }}</p>
        <div class="rpp-info">
          <span>姓名：<i class="rpp-blank"></i></span>
          <span>班级：<i class="rpp-blank"></i></span>
          <span>得分：<i class="rpp-blank"></i></span>
        </div>
      </header>

      <section
        v-for="blk in blocks"
        :key="blk.key"
        class="rpp-block"
      >
        <h4 class="rpp-block__title">{{ blk.label }}</h4>

        <div
          v-for="(row, idx) in blk.rows"
          :key="row.key"
          class="rpp-q"
          :class="{ 'rpp-q--cont': row.isContinuation }"
        >
          <!-- 题组组头：题号写在公共题干前面（2026-11-04 定稿，与打印版同口径），只印一次 -->
          <div v-if="row.isGroupedSub && !row.isContinuation" class="rpp-q-head">
            <span class="rpp-q-num">{{ row.groupNum }}.</span>
            <MathRender class="rpp-q-text" :content="row.parentStem" autoDetect />
          </div>
          <!-- 独立题 / 英语语篇：公共题干保持独立块（原版式） -->
          <div v-if="!row.isGroupedSub && row.parentStem && !row.isContinuation" class="rpp-q-stem">
            <MathRender :content="row.parentStem" autoDetect />
          </div>
          <div class="rpp-q-head">
            <span v-if="row.isGroupedSub" class="rpp-q-num">（{{ row.subNo }}）</span>
            <span v-else class="rpp-q-num">{{ row.label }}.</span>
            <MathRender class="rpp-q-text" :content="row.content" autoDetect />
          </div>
          <div v-if="row.illustration" class="rpp-q-image">
            <img :src="row.illustration" alt="题目配图" loading="lazy" />
          </div>
          <div
            v-if="row.options.length"
            class="rpp-opts"
            :class="`rpp-opts--${row.optionCols}`"
          >
            <span v-for="(opt, i) in row.options" :key="i" class="rpp-opt">
              <b>{{ letter(i) }}.</b>
              <MathRender :content="opt" autoDetect tag="span" :force-inline="true" />
            </span>
          </div>
          <div v-if="row.type === 'fill'" class="rpp-fill-line"></div>
          <div v-if="row.type === 'answer'" class="rpp-ans-area">
            <i v-for="n in 4" :key="n" class="rpp-ans-line"></i>
          </div>
        </div>
      </section>
    </div>
  </div>
</template>

<script setup>
/**
 * RetryPaperPreview · 错题重练卷「只读卷面预览」
 *
 * 用途：
 *   老师侧看不到重练卷长什么样。此前批改中心「重练批改」把**未交答卷**的卷也放进
 *   复核队列，点进去中间栏无图（图片加载失败）、左右栏是原始作业的旧判定。
 *   修复后未交卷的卷不再进批改页，改为打开本组件 —— 老师能看到打印出去的那张卷。
 *
 * 口径一致性（重要）：
 *   渲染逻辑与 server/services/wrongRetryPdfService.buildPaperBody 保持同构：
 *     · 按题型分块（选择题 / 填空题 / 解答题）
 *     · 同一 (task_id, page_number, question_number) 的连续小问连排成一个题组块：
 *       带公共题干的题组，组头印「10. 公共题干」（题号在题干前、只印一次），
 *       小问行只写「（1）」（原卷 sub_no，判题对位依赖）；
 *       无公共题干的小问 / 独立题 / 英语语篇保持「10(1).」独立编号原版式
 *     · 填空题给横线、解答题给作答区
 *   题干/小问号取自 src/utils/questionStem.js（与 PC / 移动端 / PDF 三处共用）。
 *   若上述口径变化，必须同步本组件，否则老师看到的预览会和打印出来的卷对不上。
 *
 * 数据独立性：
 *   组件**自行拉取题目**，不读批改工作台的 allQuestions —— 未交卷的卷本不该把
 *   原始作业的旧判定（is_correct / confidence）带进批改页，这里是干净的只读通道。
 */
import { computed, onMounted, ref, watch } from 'vue'
import { Document, Loading, WarningFilled } from '@element-plus/icons-vue'
import { getQuestionsByIds } from '../../../services/apiService'
import { resolveQuestionDisplayStem } from '../../../utils/questionStem'
// 排卷与卷面编号走唯一口径（与服务端判题侧、pdfGenerator 同源）。
// 此前本组件自带一套「按 page/question_number 排序 + 编号」逻辑，与打印版
// （按 question_ids 顺序分块）不一致，题型混合时预览与打印出来的卷会对不上。
import { buildRetryPaperOrder, RETRY_PAPER_BLOCKS, difficultyStars } from '../../../utils/retryPaperOrder'
import MathRender from '../MathRender.vue'
import { generateQRDataUrl } from '../../../utils/qrDataUrl'

const props = defineProps({
  questionIds: { type: Array, default: () => [] },
  title: { type: String, default: '' },
  studentName: { type: String, default: '' },
  // 与打印卷面同一 qrContent（buildRetryTaskUrl(taskId)）：预览右上角同码，
  // 老师预览即可扫码验证；不传则不显示（教师版/无任务卷面）。
  qrContent: { type: String, default: '' },
})

const qrDataUrl = computed(() => generateQRDataUrl(props.qrContent, 260))

const loading = ref(false)
const loadError = ref('')
const questions = ref([])

const letter = (i) => String.fromCharCode(65 + i)

/** 归一化 options（数组 / JSON 字符串 / null 都安全）—— 与服务端 normalizeOpts 同口径 */
const normalizeOpts = (raw) => {
  if (raw == null) return []
  if (Array.isArray(raw)) return raw
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw)
      return Array.isArray(parsed) ? parsed : []
    } catch {
      return []
    }
  }
  return []
}

/** 题目配图：与服务端 getQuestionIllustration 同口径 */
const getIllustration = (q) => {
  if (!q) return null
  if (q.clean_geometry_svg && /<svg/i.test(String(q.clean_geometry_svg))) {
    return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(q.clean_geometry_svg)}`
  }
  if (q.tikz_svg_url) return q.tikz_svg_url
  if (q.clean_geometry_image_url && /^https?:\/\//.test(String(q.clean_geometry_image_url))) {
    return q.clean_geometry_image_url
  }
  if (q.clean_geometry_image_url && /<svg/i.test(String(q.clean_geometry_image_url))) {
    return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(q.clean_geometry_image_url)}`
  }
  if (q.geometry_image_url) return q.geometry_image_url
  return null
}

const load = async () => {
  const ids = (props.questionIds || []).filter(Boolean)
  if (ids.length === 0) {
    questions.value = []
    loadError.value = ''
    return
  }
  loading.value = true
  loadError.value = ''
  try {
    const list = await getQuestionsByIds(ids)
    // 顺序不在这一步定：卷面顺序统一由 blocks 按 props.questionIds（= 打印时的
    // 题目顺序）还原后再按题型分块，保证「预览 == 打印出来的那张卷」。
    questions.value = Array.isArray(list) ? list : []
  } catch (e) {
    console.error('[RetryPaperPreview] 拉取题目失败:', e)
    questions.value = []
    loadError.value = e?.message || '网络或服务异常，请稍后重试'
  } finally {
    loading.value = false
  }
}

/**
 * 卷面行：分块 + 题组连排。
 * 排卷与编号全部交给 buildRetryPaperOrder（与打印端、判题端同源）：
 *   ① 先按 props.questionIds 还原「分块前的相对顺序」（= 打印时的题目顺序）；
 *   ② 再按题型分块（选择 → 填空 → 解答），编号跨块累加，连排小问共号。
 */
const blocks = computed(() => {
  const ids = (props.questionIds || []).filter(Boolean)
  const pos = new Map(ids.map((id, i) => [id, i]))
  const base = questions.value
    .slice()
    .sort((a, b) => (pos.get(a?.id) ?? 9999) - (pos.get(b?.id) ?? 9999))

  const paperOrder = buildRetryPaperOrder(base)

  const present = RETRY_PAPER_BLOCKS.filter((def) => paperOrder.some((it) => it.blockKey === def.key))
  const numerals = ['一', '二', '三', '四', '五']
  return present
    .map((def, bi) => {
      const items = paperOrder.filter((it) => it.blockKey === def.key)
      if (items.length === 0) return null

      const rows = items.map(({ question: q, label, isContinuation, num, subNo }) => {
        const { parentStem, content } = resolveQuestionDisplayStem(q)
        const opts = normalizeOpts(q?.options)
        const maxLen = opts.length ? Math.max(...opts.map(o => String(o || '').length)) : 0

        return {
          key: q?.id || `${def.key}-${label}`,
          type: def.key,
          isContinuation,
          // 题组排版（2026-11-04 负责人定稿）：带公共题干的小问行 → 组头印「4. 题干」、
          // 小问行印「（原卷 subNo）」；独立题/英语语篇保持原版式。与打印版三处同口径。
          isGroupedSub: subNo !== '' && !!parentStem,
          groupNum: num,
          subNo,
          parentStem,
          content,
          label,
          options: opts,
          optionCols: opts.length === 0 ? 0 : maxLen <= 8 ? 4 : maxLen <= 20 ? 2 : 1,
          illustration: getIllustration(q),
          stars: difficultyStars(q?.difficulty),
        }
      })
      return { ...def, label: `${numerals[bi]}、${def.label.replace(/^[一二三四五]、/, '')}`, rows }
    })
    .filter(Boolean)
})

/** 卷面题数：按大题号计（连排小问共号）；真的含小问时补注小问数，与打印版同口径 */
const countText = computed(() => {
  const ids = (props.questionIds || []).filter(Boolean)
  const pos = new Map(ids.map((id, i) => [id, i]))
  const base = questions.value
    .slice()
    .sort((a, b) => (pos.get(a?.id) ?? 9999) - (pos.get(b?.id) ?? 9999))
  const numCount = buildRetryPaperOrder(base).reduce((max, it) => Math.max(max, it.num), 0)
  const subCount = base.length
  return numCount > 0 && subCount > numCount
    ? `共 ${numCount} 题（${subCount} 个小问）`
    : `共 ${subCount} 题`
})

onMounted(load)
watch(() => props.questionIds, load, { deep: true })
</script>

<style scoped>
.rpp { width: 100%; }

/* ── 状态块 ── */
.rpp-state {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 6px;
  padding: 32px 16px;
  color: var(--wb-text-tertiary);
  text-align: center;
}
.rpp-state strong { color: var(--wb-text); font-size: var(--wb-fs-body); }
.rpp-state span { font-size: var(--wb-fs-meta); }
.rpp-state .is-loading { color: var(--wb-primary); }

/* ── 卷面 ── */
.rpp-sheet {
  max-width: 720px;
  margin: 0 auto;
  padding: 24px 28px;
  background: #fff;
  border: 1px solid var(--wb-border-light);
  border-radius: var(--wb-radius-md);
  color: #1a1a1a;
  font-size: 13px;
  line-height: 1.7;
  box-shadow: 0 1px 3px rgba(15, 23, 42, 0.06);
}

.rpp-head { position: relative; border-bottom: 2px solid #333; padding-bottom: 10px; margin-bottom: 12px; }
.rpp-head--qr { min-height: 104px; padding-right: 112px; }
.rpp-qr { position: absolute; top: 0; right: 0; margin: 0; text-align: center; background: #fff; }
.rpp-qr img { width: 92px; height: 92px; display: block; }
.rpp-qr figcaption { font-size: 11px; color: #555; margin-top: 2px; }
.rpp-title { font-size: 19px; font-weight: var(--wb-fw-bold); letter-spacing: 1px; margin: 0; }
.rpp-sub { margin: 2px 0 0; color: #555; font-size: 12px; }
.rpp-info {
  display: flex;
  gap: 36px;
  font-size: 13px;
  margin-top: 8px;
  color: #1a1a1a;
}
.rpp-blank {
  display: inline-block;
  width: 84px;
  border-bottom: 1px solid #333;
  height: 14px;
}
.rpp-total { margin: 6px 0 0; color: #666; font-size: 12px; }

.rpp-block { margin-top: 12px; font-family: 'SimSun','Songti SC','STSong',serif; font-size: 13.5px; line-height: 1.8; }
.rpp-block__title {
  font-size: 14px;
  font-weight: var(--wb-fw-bold);
  margin: 0 0 8px;
  color: #000;
}

.rpp-q { margin-bottom: 12px; page-break-inside: avoid; }
.rpp-q--cont { margin-top: -4px; }
.rpp-q-stem {
  margin: 0 0 2px 32px;
  padding-left: 8px;
  border-left: 3px solid var(--wb-border);
  color: #333;
}
.rpp-q-head { display: flex; gap: 6px; }
.rpp-q-num { font-weight: var(--wb-fw-bold); white-space: nowrap; min-width: 26px; }
.rpp-q-diff { color: #F59E0B; font-size: 12px; letter-spacing: 1px; white-space: nowrap; flex-shrink: 0; }
.rpp-q-text { flex: 1; min-width: 0; }

.rpp-q-image { text-align: center; margin: 6px 0 6px 32px; }
.rpp-q-image img {
  max-width: 100%;
  max-height: 180px;
  object-fit: contain;
  border-radius: 4px;
}

.rpp-opts {
  display: grid;
  gap: 4px 14px;
  padding-left: 32px;
  margin-bottom: 2px;
}
.rpp-opts--1 { grid-template-columns: 1fr; }
.rpp-opts--2 { grid-template-columns: 1fr 1fr; }
.rpp-opts--4 { grid-template-columns: repeat(4, 1fr); }
.rpp-opt { font-size: 12px; line-height: 1.5; word-break: break-word; }
.rpp-opt b { font-weight: var(--wb-fw-bold); margin-right: 2px; }

.rpp-fill-line {
  width: 200px;
  border-bottom: 1.5px solid #333;
  margin: 5px 0 2px 32px;
  height: 24px;
}
.rpp-ans-area { margin: 4px 0 2px 32px; }
.rpp-ans-line {
  display: block;
  height: 28px;
  margin-bottom: 2px;
}

/* ── 抽屉内嵌提示 ── */
.paper-preview-drawer__hint {
  margin: 0 0 12px;
  padding: 8px 12px;
  font-size: var(--wb-fs-meta);
  color: var(--wb-text-secondary);
  background: var(--wb-bg-hover);
  border-radius: var(--wb-radius-sm);
}
</style>
