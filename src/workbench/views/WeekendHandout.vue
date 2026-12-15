<template>
  <div class="weekend-handout-page wb-page">
    <div class="wb-page__inner">
      <PageHeader
        eyebrow="教学资源 / 错题课件"
        title="周末班错题课件"
        description="按年级与时段聚合错题，选好题目后可在白板模式逐题讲评（多小问已合并成完整题）。"
      />

      <!-- 参数表单 -->
      <ContentCard title="生成参数" description="先圈定范围，预览题单后勾选题目">
        <div class="param-grid">
          <div class="param-field">
            <label>年级</label>
            <WorkbenchSelect
              v-model="params.grade"
              :options="gradeOptions"
              width="160px"
              aria-label="选择年级"
            />
          </div>
          <div class="param-field">
            <label>时段</label>
            <div class="period-row">
              <WorkbenchSelect
                v-model="periodPreset"
                :options="periodOptions"
                width="150px"
                aria-label="时段预设"
                @change="onPeriodPreset"
              />
              <WorkbenchInput
                v-if="periodPreset === 'custom'"
                v-model="params.from"
                placeholder="开始日期 如 2026-09-01"
                width="170px"
                aria-label="开始日期"
              />
              <WorkbenchInput
                v-if="periodPreset === 'custom'"
                v-model="params.to"
                placeholder="结束日期 如 2026-09-18"
                width="170px"
                aria-label="结束日期"
              />
            </div>
          </div>
          <div class="param-field">
            <label>学科</label>
            <WorkbenchInput
              v-model="params.subject"
              placeholder="留空=数学（默认）"
              width="200px"
              aria-label="学科"
            />
          </div>
          <div class="param-field">
            <label>学生</label>
            <WorkbenchSelect
              v-model="params.students"
              :options="studentOptions"
              multiple
              clearable
              placeholder="留空=年级全部学生"
              width="320px"
              aria-label="选择学生"
            />
          </div>
          <div class="param-field">
            <label>整份题数上限</label>
            <WorkbenchInput
              v-model.number="params.limit"
              type="number"
              placeholder="默认 10（0=不限）"
              width="220px"
              aria-label="题数上限"
            />
          </div>
          <!-- 每天题数上限已下线（2026-09-23）：后端仍接受 maxPerDay，请求体固定发 0（不限）保持兼容 -->
          <div class="param-field">
            <label title="某天错题太少会单独成一节，讲课翻页零散；填 N 后，少于 N 题的日期节会自动并入下一节">薄天合并</label>
            <WorkbenchInput
              v-model.number="params.mergeThin"
              type="number"
              placeholder="0=不合并（建议：题少时填 3）"
              width="220px"
              aria-label="薄天合并阈值"
            />
          </div>
          <div class="param-field">
            <label>难度筛选</label>
            <WorkbenchSelect
              v-model="params.difficulty"
              :options="difficultyOptions"
              width="220px"
              aria-label="难度筛选"
            />
          </div>
          <div class="param-field">
            <label title="按白板里的讲题状态（teaching_marks）过滤：排除已讲后，题数限额只留给没讲过的题">讲过的题</label>
            <WorkbenchSelect
              v-model="params.taught"
              :options="taughtOptions"
              width="220px"
              aria-label="讲过的题筛选"
            />
          </div>
          <div class="param-field">
            <label title="组织轴：按日期（既有口径）或按考点与方法分节（学一个会一类）">组织轴</label>
            <WorkbenchSelect
              v-model="params.groupBy"
              :options="groupByOptions"
              width="220px"
              aria-label="选择组织轴"
            />
          </div>
          <div class="param-field">
            <label title="按「考点」筛选：只保留挂在这些知识点（含子考点）下的错题。与「章节」是两套维度，可叠加">
              考点
            </label>
            <el-tree-select
              v-model="params.kpIds"
              :data="kpTreeOptions"
              :props="{ label: 'label', children: 'children', value: 'value' }"
              node-key="value"
              show-checkbox
              check-strictly
              multiple
              collapse-tags
              collapse-tags-tooltip
              filterable
              clearable
              :loading="kpOptionsLoading"
              placeholder="按考点筛选（可搜考点名，选父节点含全部子考点）"
              class="wb-tree-select"
              style="width: 320px"
              aria-label="按考点筛选"
            />
            <!-- 前置提示：选中考点若有已确认的前置关系，提示「讲之前先补这个」。
                 只读提示，不自动改筛选条件（加不加由老师决定）。 -->
            <div v-if="kpPrerequisites.length" class="kp-prereq-hint">
              <span class="kp-prereq-hint__label">建议先讲</span>
              <span v-for="p in kpPrerequisites" :key="p.id" class="kp-prereq-hint__item">{{ p.name }}</span>
            </div>
          </div>
          <div class="param-field">
            <label>章节</label>
            <el-tree-select
              v-model="params.chapter"
              :data="chapterTreeOptions"
              :props="{ label: 'label', children: 'children', value: 'value' }"
              node-key="value"
              check-strictly
              filterable
              clearable
              :loading="chapterOptionsLoading"
              placeholder="按教材章节筛选（可搜章节名）"
              class="wb-tree-select"
              style="width: 320px"
              aria-label="按教材章节筛选"
            />
          </div>
        </div>

        <div class="param-actions">
          <ActionButton
            variant="primary"
            :loading="previewing"
            :disabled="!params.grade"
            @click="runPreview"
          >
            <el-icon v-if="!previewing"><Search /></el-icon>
            {{ previewing ? '正在聚合错题…' : '预览题单' }}
          </ActionButton>
          <el-button size="small" @click="applyPilotPreset">八年级试点 · 二次根式</el-button>
          <span v-if="previewMeta" class="preview-meta">
            {{ previewMeta }}
          </span>
          <span v-if="previewing && previewSlow" class="preview-slow">
            聚合错题较多，请稍候（可缩小「时段」或指定「学生」提速）
          </span>
        </div>
      </ContentCard>

      <!--⛔ r145 空结果诊断：筛考点后一道题都没有时，必须说清「为什么」和「下一步怎么办」。
           只弹一句「没有符合条件的错题」的话，老师会反复调时段/难度而永远找不到真因
           （实测最常见：所选考点的错题都在别的年级 —— 考点树跨年级共用，错题却按学生分年级）。 -->
      <div v-if="previewDiag" class="preview-diag" role="alert">
        <div class="preview-diag-title">
          <el-icon><WarningFilled /></el-icon>
          没选出题：{{ previewDiag.kpNames?.join('、') }}在当前筛选下没有错题
        </div>
        <ul class="preview-diag-list">
          <li v-for="(h, i) in previewDiag.hints" :key="i">{{ h }}</li>
        </ul>
        <div class="preview-diag-actions">
          <el-button size="small" @click="params.kpIds = []; previewDiag = null">清空考点筛选</el-button>
          <el-button
            v-if="previewDiag.switchGrades?.length"
            size="small"
            type="primary"
            plain
            @click="switchToGrade(previewDiag.switchGrades[0].grade)"
          >
            切到{{ previewDiag.switchGrades[0].grade }}（{{ previewDiag.switchGrades[0].count }} 道）
          </el-button>
        </div>
      </div>

      <!-- 题单预览 -->
      <ContentCard
        v-if="handout"
        class="deck-preview"
        title="题单预览"
        :description="`共 ${questionCount} 题 · 已选 ${selectedCount} 题${selectedCount !== questionCount ? '（未全选）' : ''}，勾选需要的题目后进入白板讲题`"
      >
        <template #actions>
          <ActionButton
            variant="secondary"
            :disabled="selectedCount === 0"
            @click="openBoard"
          >
            <el-icon><MagicStick /></el-icon>
            白板模式
          </ActionButton>
        </template>

        <!-- 全选工具条 -->
        <div class="select-toolbar">
          <el-checkbox
            :model-value="selectedCount === questionCount && questionCount > 0"
            :indeterminate="selectedCount > 0 && selectedCount < questionCount"
            @change="toggleAll"
          >
            全选
          </el-checkbox>
          <span class="toolbar-hint">{{ params.groupBy === 'kp'
            ? '按「一类方法」分节：每节先看方法卡，再讲同模型的题；蓝色编号为本节序号'
            : '每节按「日期倒序 → 节内由易到难」排列；蓝色编号为本节序号（每节从 1 起）' }}</span>
        </div>

        <div v-if="previewing" class="preview-loading" aria-label="正在加载题单">
          <div v-for="i in 4" :key="i" class="skeleton-row">
            <el-skeleton animated>
              <template #template>
                <el-skeleton-item variant="text" style="width: 30%; margin-bottom: 8px" />
                <el-skeleton-item variant="text" style="width: 90%" />
                <el-skeleton-item variant="text" style="width: 70%" />
              </template>
            </el-skeleton>
          </div>
        </div>

        <div v-else-if="questionCount === 0" class="empty-hint">
          该时段没有符合条件的错题，调整参数后重试。
        </div>

        <div v-else class="deck-sections">
          <section
            v-for="sec in sectionSlides"
            :key="sec.label"
            class="deck-section"
          >
            <header class="section-head">
              <h3>
                {{ sec.label }}
                <!-- 「其他考点」「待归类」不是真的方法，必须说清来由，否则老师会当成一个考点 -->
                <span v-if="sec.others" class="section-flag">各不足 2 题，合并成一节</span>
                <span v-else-if="sec.unlinked" class="section-flag section-flag--warn">这些题没挂上考点</span>
              </h3>
              <span class="section-meta">
                {{ sec.topicCount }} 题 · {{ sec.studentCount }} 名学生
                <template v-if="sectionTierText(sec)"> · {{ sectionTierText(sec) }}</template>
              </span>
            </header>

            <!-- 方法卡：一节 = 一类方法。识别信号 → 通用动作 → 易错点，
                 底部只显示已确认的前后知识链（查不到就不编，见 weekendMethodGroup.js）。 -->
            <div v-if="sec.methodCard && sec.methodCard.source !== 'none'" class="method-card">
              <div v-if="sec.methodCard.signals" class="method-card__row">
                <span class="method-card__label">识别信号</span>
                <p>{{ sec.methodCard.signals }}</p>
              </div>
              <div v-if="sec.methodCard.steps" class="method-card__row method-card__row--key">
                <span class="method-card__label">通用动作</span>
                <p>{{ sec.methodCard.steps }}</p>
              </div>
              <div v-if="sec.methodCard.pitfalls" class="method-card__row">
                <span class="method-card__label">易错点</span>
                <p>{{ sec.methodCard.pitfalls }}</p>
              </div>
              <div v-if="chainText(sec)" class="method-card__chain">{{ chainText(sec) }}</div>
            </div>

            <article
              v-for="q in questionsOf(sec.label)"
              :key="q.index"
              class="deck-item"
              :class="{ 'item-selected': isSelected(q.index) }"
              :data-slide-index="q.index"
            >
              <div class="item-check">
                <el-checkbox
                  :model-value="isSelected(q.index)"
                  @change="val => toggleQuestion(q.index, !!val)"
                  :aria-label="`选择本节第 ${q.localSeq} 题`"
                />
              </div>
              <div class="item-body">
                <div class="item-head">
                  <span class="item-seq">{{ q.localSeq }}</span>
                  <span class="item-tag type">{{ q.typeLabel || '未标题型' }}</span>
                  <span class="item-tag tier" :style="tierStyle(q.tier)">{{ q.tierLabel || '难度未判定' }}</span>
                  <span v-if="q.difficulty != null" class="item-diff" :title="`难度 ${q.difficulty}`">{{ difficultyStars(q.difficulty) }}</span>
                  <span class="item-count">{{ q.studentCount }} 人错</span>
                  <span v-if="(q.subParts || []).length > 1" class="item-multi">
                    含 {{ q.subParts.length }} 小问（完整题）
                  </span>
                  <span v-if="(q.missingSubs || []).length" class="item-missing">
                    ⚠ 缺小问 {{ q.missingSubs.join('/') }}
                  </span>
                  <span v-if="!q.hasAnswer" class="item-no-answer">答案暂缺</span>
                  <CurateStar sourceType="question" :sourceId="curateIdOf(q)" :curated="isCurated(curateIdOf(q))" @change="e => markCurateLocal(e.sourceId, e.curated, curateMap[e.sourceId]?.tags)" />
                  <button
                    class="item-edit-btn"
                    :class="{ 'item-edit-btn--off': !canEdit(q) }"
                    :title="canEdit(q) ? '订正识别错误的题干 / 参考答案' : '本题无对应题库题目行，暂不支持编辑'"
                    @click="openEdit(q)"
                  >✎ 编辑原题</button>
                </div>
                <div class="item-stem">
                  <MathRender v-if="q.parentStem" :content="q.parentStem" auto-detect tag="span" />
                  <template v-if="q.subParts && q.subParts.length > 1">
                    <div
                      v-for="sp in q.subParts"
                      :key="sp.subNo"
                      class="item-sub"
                    >({{ sp.subNo }}) <MathRender :content="sp.content" auto-detect tag="span" :force-inline="true" /></div>
                  </template>
                  <MathRender v-else :content="q.stem" auto-detect tag="span" />
                </div>
                <!-- 选择题选项：缺了它老师只看到「题干 + 参考答案 D」，会误判成识别失败。
                     题干已内联 ≥2 个 A–D 标号时说明选项写在题干里，不重复渲染（与白板同口径）。 -->
                <div
                  v-if="showOptionsOf(q)"
                  class="item-options"
                  :class="{ 'item-options--two': optionsCompactOf(q) }"
                >
                  <div v-for="(opt, i) in q.options" :key="i" class="item-option">
                    <span class="item-option__mark">{{ String.fromCharCode(65 + i) }}</span>
                    <MathRender class="item-option__text" :content="opt" auto-detect tag="span" :force-inline="true" />
                  </div>
                </div>
                <div v-else-if="isChoiceMissingOptions(q)" class="item-no-options">
                  ⚠ 本题是选择题，但题库未采集到选项（A/B/C/D），讲前请对照原卷
                </div>
                <div class="item-answer" v-if="withAnswer">
                  <span class="ans-label">参考答案</span>
                  <!-- 多小问拼接答案（每段 (n) …，以换行分隔）逐行渲染，
                       避免 HTML 把 \n 折叠成空格、几问答案挤成一坨 -->
                  <template v-if="answerLines(q).length > 1">
                    <div v-for="(ln, i) in answerLines(q)" :key="i" class="ans-line">
                      <MathRender class="ans-text" :content="ln" auto-detect :force-inline="true" tag="span" />
                    </div>
                  </template>
                  <MathRender
                    v-else
                    class="ans-text"
                    :content="q.answer || '（库里为空，讲前请人工补）'"
                    auto-detect
                    :force-inline="String(q.answer || '').trim().length <= 20"
                    tag="span"
                  />
                  <span v-if="q.answerRisk" class="ans-risk">⚠ {{ q.answerRisk }}</span>
                </div>
              </div>
            </article>
          </section>
        </div>
      </ContentCard>

      <EmptyState
        v-else
        :icon="Reading"
        title="还没有题单"
        description="设置上方的年级、时段与学生范围，点击「预览题单」聚合错题。"
      />

      <!-- 内联编辑原题：发现某题数学/字母识别错误时，就地订正题干与参考答案。
           多小问逐小问行写回各自题目行；单题写回整题行。仅改题库题目，不动错题记录。 -->
      <el-dialog
        v-model="editVisible"
        title="订正原题（题干 / 参考答案）"
        width="640px"
        :close-on-click-modal="false"
        append-to-body
      >
        <div v-if="editDraft" class="edit-form">
          <p v-if="editDraft.parentStem" class="edit-parent">
            公共题干：<MathRender :content="editDraft.parentStem" auto-detect tag="span" />
          </p>
          <template v-if="editDraft.mode === 'multi'">
            <div v-for="(s, i) in editDraft.subs" :key="s.questionId || i" class="edit-block">
              <div class="edit-label">（{{ s.subNo }}）小问题干</div>
              <el-input v-model="s.content" type="textarea" :autosize="{ minRows: 1, maxRows: 6 }" />
              <div class="edit-label">（{{ s.subNo }}）参考答案</div>
              <el-input v-model="s.answer" type="textarea" :autosize="{ minRows: 1, maxRows: 4 }" />
            </div>
          </template>
          <template v-else>
            <div class="edit-block">
              <div class="edit-label">题干</div>
              <el-input v-model="editDraft.single.content" type="textarea" :autosize="{ minRows: 2, maxRows: 8 }" />
              <div class="edit-label">参考答案</div>
              <el-input v-model="editDraft.single.answer" type="textarea" :autosize="{ minRows: 1, maxRows: 6 }" />
            </div>
          </template>
          <p class="edit-tip">修改会写回题库对应题目行，仅订正识别错误，不影响错题记录与判题审计。</p>
        </div>
        <template #footer>
          <el-button @click="editVisible = false">取消</el-button>
          <el-button type="primary" :loading="editSaving" @click="saveEdit">保存</el-button>
        </template>
      </el-dialog>
    </div>
  </div>
</template>

<script setup>
import { computed, nextTick, onMounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { ElMessage } from 'element-plus'
import { MagicStick, Reading, Search, WarningFilled } from '@element-plus/icons-vue'
import { apiRequest, updateQuestion } from '../../services/apiService'
import CurateStar from '../components/common/CurateStar.vue'
import { useCuratedStatus } from '../composables/useCuratedStatus.js'
import ActionButton from '../components/ui/ActionButton.vue'
import ContentCard from '../components/ui/ContentCard.vue'
import EmptyState from '../components/ui/EmptyState.vue'
import MathRender from '../components/MathRender.vue'
import { difficultyStars } from '../../utils/retryPaperOrder'
import { hasExplicitOptionMarkers } from '../../utils/questionCompleteness'
import PageHeader from '../components/ui/PageHeader.vue'
import WorkbenchInput from '../components/ui/WorkbenchInput.vue'
import WorkbenchSelect from '../components/ui/WorkbenchSelect.vue'

const TIER_COLORS = {
  basic: { fg: '#16A34A', bg: '#DCFCE7' },
  medium: { fg: '#6366F1', bg: '#EEF2FF' },
  hard: { fg: '#D97706', bg: '#FEF3C7' },
  unknown: { fg: '#64748B', bg: '#F1F5F9' },
}

const router = useRouter()
const route = useRoute()

// ── 参数 ──
// 默认口径（2026-09-23 用户指定）：年级初三 / 时段最近7天 / 学科数学 / 学生留空 /
// 整份上限10 / 难度中等 / 章节留空。时段窄窗口若题少，可手动切到 14/20 天补量。
const params = ref({
  grade: '初三',
  subject: '数学',
  days: 7,
  from: '',
  to: '',
  students: [],
  limit: 10,
  mergeThin: 0,
  difficulty: 'medium',
  chapter: '',
  taught: '',
  // 组织轴：kp=按考点/方法分节（默认，「学一个会一类」）；date=按日期分节（既有口径）
  groupBy: 'kp',
  // 考点（知识点 id 数组）：与「章节」是两套维度——章节来自静态教材目录，
  // 考点来自 question_knowledge（题目实际关联的知识点）。两个可叠加使用。
  kpIds: [],
})
const periodPreset = ref('days7')
// 版本固定为讲义版（含参考答案，2026-09-23 用户指定）：界面不再提供切换，
// 后端字段保留兼容，白板/预览强制 withAnswer=true。
const withAnswer = ref(true)
const previewing = ref(false)
const previewSlow = ref(false)
let previewTimer = null
const handout = ref(null)
const selected = ref(new Set())
// ⛔ r145：筛考点后空结果的可行动诊断（后端 emptyDiagnosis 透出）。
//   null = 无诊断。字段名必须与后端逐字对齐：kpNames / hints / switchGrades[{grade,count}]。
const previewDiag = ref(null)

/** 诊断条上的「切到初二」按钮：换年级后重跑预览。
 *  ⛔ 不要在这里手动调 loadChapterTree / 拉学生 —— grade 已有 watch 自动重拉章节目录，
 *    学生选项是 computed 按 grade 过滤 students 全量列表。重复调用只会多打两次请求。*/
async function switchToGrade(grade) {
  params.value.grade = grade
  // 学生是多选，换年级后原来选的学生可能不属于该年级 ⇒ 清空，避免后端 studentIds 过滤后空
  params.value.students = []
  previewDiag.value = null
  await runPreview()
}

const periodOptions = [
  { label: '最近 7 天', value: 'days7' },
  { label: '最近 14 天', value: 'days14' },
  { label: '最近 20 天', value: 'days20' },
  { label: '自定义时段', value: 'custom' },
]

// 难度筛选（与错题组卷预览页「星级」口径一致：basic=星级1 / medium=星级2 / hard=星级3 / unknown=未判定）
const difficultyOptions = [
  { label: '不限', value: '' },
  { label: '基础（难度1-2）', value: 'basic' },
  { label: '中等（难度3）', value: 'medium' },
  { label: '较难（难度4-5）', value: 'hard' },
  { label: '难度未判定', value: 'unknown' },
]

// 讲过的题筛选（2026-09-27）：按白板讲题状态（teaching_marks）过滤。
// 后端在薄天合并与题数限额之前过滤，排除已讲后限额只留给没讲过的题；
// 「讲完学生又错」的回炉题在「不再出现」模式下仍会保留（正是要再讲的题）。
const taughtOptions = [
  { label: '全部显示（含已讲）', value: '' },
  { label: '排除已讲（只看未讲）', value: 'untaught' },
  { label: '只看已讲（复习用）', value: 'taught' },
]

// 组织轴：默认按方法（负责人 2026-11-08 拍板），日期轴保留可切
const groupByOptions = [
  { label: '按考点与方法（学一个会一类）', value: 'kp' },
  { label: '按日期（旧口径）', value: 'date' },
]

// 八年级试点专题：上海五四制「第22章 二次根式」。
// 按考点名取 id，不硬编码 uuid（换库/重新导树仍可用）；只筛初二，绝不碰九年级内容。
const PILOT_KP_PATTERN = /二次根式|根式运算|分母有理化/
function collectPilotKpIds(nodes, out = []) {
  for (const n of nodes || []) {
    if (n?.value && PILOT_KP_PATTERN.test(String(n.label || ''))) out.push(n.value)
    if (n.children) collectPilotKpIds(n.children, out)
  }
  return out
}

/** 一键跑八年级试点：选中二次根式相关考点 → 初二 → 按方法分节 → 直接出预览 */
async function applyPilotPreset() {
  params.value.subject = '数学'
  await loadKpTree()
  // ⚠️ subject 的 watch 会清空 kpIds；等它跑完再赋值，否则刚选的考点会被抹掉
  await nextTick()
  const ids = [...new Set(collectPilotKpIds(kpTreeOptions.value))]
  if (!ids.length) {
    ElMessage.warning('没在考点树里找到「二次根式」相关考点，请手动在考点筛选里选择')
    return
  }
  params.value.grade = '初二'
  params.value.kpIds = ids
  params.value.groupBy = 'kp'
  params.value.difficulty = ''
  params.value.limit = 24
  params.value.days = 20
  params.value.chapter = ''
  params.value.students = []
  periodPreset.value = 'days20'
  await runPreview()
}

/** 知识链文案：只显示后端确认过的前后关系，查不到就不渲染 */
function chainText(sec) {
  const c = sec?.knowledgeChain
  if (!c) return ''
  const pre = (c.prerequisites || []).length ? c.prerequisites.join('、') : ''
  const suc = (c.successors || []).length ? c.successors.join('、') : ''
  if (!pre && !suc) return ''
  return `知识链：${pre || '—'} → ${sec.label} → ${suc || '—'}`
}

const chapterTreeOptions = ref([])
const chapterOptionsLoading = ref(false)

// ── 考点（知识点）树 ──
// 来源 /api/weekend-ppt/knowledge-points（knowledgeService.getKnowledgeTree，数学 521 个节点 / 13 个板块）。
// 选中父节点 = 选中整棵子树（后端递归展开），所以勾「函数」就能把一次函数/二次函数…的错题全拉出来。
const kpTreeOptions = ref([])
const kpOptionsLoading = ref(false)
// 选中考点的「前置考点」提示（来源 /api/weekend-ppt/kp-prerequisites，只含已确认的关系）
const kpPrerequisites = ref([])

async function loadKpTree() {
  kpOptionsLoading.value = true
  try {
    const subject = String(params.value.subject || '').trim() || '数学'
    const res = await apiRequest(`/weekend-ppt/knowledge-points?subject=${encodeURIComponent(subject)}`)
    kpTreeOptions.value = res?.tree || []
  } catch (e) {
    kpTreeOptions.value = []
  } finally {
    kpOptionsLoading.value = false
  }
}

/**
 * 拉「已选考点的前置考点」。
 * ⛔ 纯提示：失败静默（提示块不显示），绝不因为它挡住筛题主流程。
 */
async function loadKpPrerequisites() {
  const ids = (params.value.kpIds || []).filter(Boolean)
  if (ids.length === 0) { kpPrerequisites.value = []; return }
  try {
    const res = await apiRequest(`/weekend-ppt/kp-prerequisites?kpIds=${encodeURIComponent(ids.join(','))}`)
    kpPrerequisites.value = res?.prerequisites || []
  } catch (e) {
    kpPrerequisites.value = []
  }
}

// 选中考点变化时刷新前置提示。immediate 不设：挂载时 kpIds 通常为空，白跑一次。
watch(() => params.value.kpIds, loadKpPrerequisites)

async function loadChapterTree() {
  chapterOptionsLoading.value = true
  try {
    const res = await apiRequest(`/weekend-ppt/chapters?grade=${encodeURIComponent(params.value.grade)}`)
    chapterTreeOptions.value = res?.tree || []
  } catch (e) {
    chapterTreeOptions.value = []
    ElMessage.warning('教材章节加载失败：' + (e.message || '网络错误'))
  } finally {
    chapterOptionsLoading.value = false
  }
}

watch(() => params.value.grade, () => {
  params.value.chapter = ''
  loadChapterTree()
})

// 学科决定知识点树（数学 521 个节点；其他学科目前树较稀疏），切学科要重拉。
watch(() => params.value.subject, () => {
  params.value.kpIds = []
  loadKpTree()
})

function onPeriodPreset(val) {
  if (val === 'custom') {
    params.value.from = ''
    params.value.to = ''
  } else {
    params.value.days = Number(String(val).replace('days', ''))
    params.value.from = ''
    params.value.to = ''
  }
}

// ── 学生/年级 ──
const students = ref([])
const studentOptions = computed(() =>
  students.value
    .filter(s => !params.value.grade || s.grade === params.value.grade)
    .map(s => ({ label: s.name, value: s.name }))
)
const gradeOptions = computed(() => {
  const grades = [...new Set(students.value.map(s => s.grade).filter(Boolean))]
  // 学生列表未加载/无该年级时，保证默认值「初三」仍可见可选
  if (!grades.includes('初三')) grades.unshift('初三')
  if (params.value.grade && !grades.includes(params.value.grade)) grades.unshift(params.value.grade)
  return grades.map(g => ({ label: g, value: g }))
})

async function loadStudents() {
  try {
    const res = await apiRequest('/students')
    // 停课学生不进课件名册。⛔ 曾按 'archived' 过滤，而 enrollment_status 的 CHECK 约束
    // 只有 active/paused（见 server/migrations/049）⇒ 恒真、等于没过滤。
    // 前端这里只是选择器收口；真正拦住取题的是 server/lib/weekendHandout.js 的名册 SQL。
    students.value = (res.students || []).filter(s => s.enrollment_status !== 'paused')
  } catch (e) {
    ElMessage.warning('学生列表加载失败：' + (e.message || '网络错误'))
  }
}

onMounted(async () => {
  // 学生名单与章节/考点两棵树互不依赖，一起并行发省一个往返；
  // applyKpIdsFromQuery 仍等全部回来再跑（与原来顺序一致）。
  await Promise.all([loadChapterTree(), loadKpTree(), loadStudents()])
  applyKpIdsFromQuery()
})

/**
 * 从 URL query 读考点筛选：/weekend-ppt?kpIds=<uuid>（可多个，逗号分隔）。
 * 考法库「按考点讲题」按钮会带这个参数跳过来。
 *
 * ⛔ r145 踩坑：只在 onMounted 里读是不够的 ——
 *   hash 路由下，从考法库跳过来时如果老师**已经停在周末班页**，
 *   组件不会重新挂载（同一路由只是 query 变了），onMounted 不再跑 ⇒ kpIds 静默失效，
 *   老师看到的是「参数没带过来」。所以必须再 watch 一路 route.query.kpIds。
 */
function applyKpIdsFromQuery() {
  const q = route.query?.kpIds
  if (q) {
    const ids = String(Array.isArray(q) ? q.join(',') : q).split(',').map(s => s.trim()).filter(Boolean)
    params.value.kpIds = ids
  }
  // 组织轴支持 URL 带入。默认已是 kp，所以只有显式 `?groupBy=date` 才需要切回去；
  // 「考法库 → 按考点讲题」跳转不带 groupBy 时保持 kp，正是期望行为。
  if (route.query?.groupBy === 'date') params.value.groupBy = 'date'
  else if (route.query?.groupBy === 'kp') params.value.groupBy = 'kp'
}

// 同一路由内 query 变化（考法库 → 周末班页）也要生效
watch(() => route.query?.kpIds, () => {
  applyKpIdsFromQuery()
})
watch(() => route.query?.groupBy, () => {
  applyKpIdsFromQuery()
})

// ── 题单 ──
const sectionSlides = computed(() => (handout.value?.slides || []).filter(s => s.kind === 'section'))
const questionSlides = computed(() => (handout.value?.slides || []).filter(s => s.kind === 'question'))
const questionCount = computed(() => questionSlides.value.length)
// 好题甄选：课件题来自 questions 表，题单一变就批量查收藏状态
const { statusMap: curateMap, loadStatus: loadCurateStatus, isCurated: isCurated, markLocal: markCurateLocal } = useCuratedStatus('question')
function curateIdOf(q) {
  const subs = (q?.subParts || []).filter(s => s.questionId)
  return subs[0]?.questionId || q?.wholeQuestionId || q?.questionId || ''
}
watch(questionSlides, (slides) => {
  loadCurateStatus((slides || []).map(curateIdOf)).catch(() => {})
}, { immediate: true })
const selectedCount = computed(() => selected.value.size)
const previewMeta = computed(() => {
  if (!handout.value) return ''
  const h = handout.value
  const base = `时段 ${h.periodLabel} · ${h.stats.rawRows} 条错题 → ${h.stats.topics} 题 · ${h.stats.students} 名学生`
  const kf = h.stats?.kpFilter
  if (!kf) return base
  const names = (kf.names || []).slice(0, 3).join('、') + ((kf.names || []).length > 3 ? ' 等' : '')
  // 练习册自含错题没有 question_id，挂不上考点，筛考点时会被排除 —— 必须如实告知，不能静默丢题。
  const dropped = kf.unlinkedRows ? `（${kf.unlinkedRows} 条练习册自含错题无题目ID，挂不上考点已排除）` : ''
  return `${base} · 考点「${names}」命中 ${kf.matchedRows} 条${dropped}`
})

function questionsOf(label) {
  // 节内序号（localSeq）从 1 起连续展示；勾选/跳转仍用全局唯一 index
  return questionSlides.value
    .filter(q => q.sectionLabel === label)
    .map((q, i) => ({ ...q, localSeq: i + 1 }))
}
function sectionTierText(sec) {
  const t = sec.tiers || {}
  const parts = []
  const map = { basic: '基础', medium: '中等', hard: '较难', unknown: '未判定' }
  for (const k of ['basic', 'medium', 'hard', 'unknown']) {
    if (t[k]) parts.push(`${map[k]} ${t[k]}`)
  }
  return parts.join(' · ')
}
function tierStyle(tier) {
  const c = TIER_COLORS[tier] || TIER_COLORS.unknown
  return { color: c.fg, background: c.bg, borderColor: c.fg + '33' }
}

// ── 选择题选项 ──
// 背景（2026-09-18）：本页原先完全不渲染 options，老师只看到「题干 + 参考答案 D」，
// 误以为识别失败。后端 slides[].options 一直是给全的，前端漏渲染是第一个缺陷；
// 练习册管线 prompt 没采集 options 是第二个缺陷 —— 两者叠加成「选择题没有 A/B/C/D」。
/** 本题用于判「选项是否已内联在题干里」的文本（公共题干 + 本题题干 + 各小问） */
function stemTextOf(q) {
  const parts = [q.parentStem || '', q.stem || '']
  for (const sp of q.subParts || []) parts.push(sp.content || '')
  return parts.join('\n')
}
function optionListOf(q) {
  const opts = q?.options
  if (Array.isArray(opts)) return opts.filter(o => String(o ?? '').trim() !== '')
  if (typeof opts === 'string') {
    try {
      const p = JSON.parse(opts)
      return Array.isArray(p) ? p.filter(o => String(o ?? '').trim() !== '') : []
    } catch { return [] }
  }
  return []
}
/** 有选项且题干没内联标号 → 渲染选项；题干已内联 A．B．C．D．时说明选项就在题干里，不重复 */
function showOptionsOf(q) {
  const opts = optionListOf(q)
  if (opts.length === 0) return false
  return !hasExplicitOptionMarkers(stemTextOf(q))
}
/** 选择题却一个选项都没有 → 显式告警，别让老师以为是页面坏了 */
function isChoiceMissingOptions(q) {
  return q?.questionType === 'choice' && optionListOf(q).length === 0
}
/** 短选项（≤4 条、单条 ≤14 字）走两列，长选项单列铺满（与讲题白板同口径） */
function optionsCompactOf(q) {
  const opts = optionListOf(q)
  if (opts.length === 0 || opts.length > 4) return false
  return opts.every(o => String(o).length <= 14)
}
function isSelected(idx) { return selected.value.has(idx) }
function toggleQuestion(idx, val) {
  const s = new Set(selected.value)
  if (val) s.add(idx); else s.delete(idx)
  selected.value = s
}
function toggleAll(val) {
  selected.value = val ? new Set(questionSlides.value.map(q => q.index)) : new Set()
}

// ── 多小问拼接答案逐行渲染 ──
/** 后端把多小问答案以「(n) …\n」拼接下发；按换行拆成多行，供预览逐行展示 */
function answerLines(q) {
  return String(q?.answer || '')
    .split('\n')
    .map(s => s.trim())
    .filter(Boolean)
}

// ── 内联编辑原题 ──
const editVisible = ref(false)
const editSaving = ref(false)
const editDraft = ref(null)
let editTargetQ = null

/** 是否可编辑：多小问需至少一个小问行有 questionId；单题需整题行或 primary 题目 id */
function canEdit(q) {
  const subs = (q?.subParts || []).filter(s => s.questionId)
  if (subs.length > 1) return true
  return !!(subs[0]?.questionId || q?.wholeQuestionId || q?.questionId)
}

function openEdit(q) {
  if (!canEdit(q)) {
    ElMessage.warning('本题无对应题库题目行（练习册自包含错题），暂不支持编辑')
    return
  }
  editTargetQ = q
  const subs = (q.subParts || []).filter(s => s.questionId)
  if (subs.length > 1) {
    editDraft.value = {
      mode: 'multi',
      parentStem: q.parentStem || '',
      subs: subs.map(s => ({ questionId: s.questionId, subNo: s.subNo, content: s.content || '', answer: s.answer || '' })),
    }
  } else {
    // 单题：优先写回唯一小问行 / 整题行，缺则回落 primary
    const id = subs[0]?.questionId || q.wholeQuestionId || q.questionId
    editDraft.value = {
      mode: 'single',
      parentStem: q.parentStem || '',
      single: { questionId: id, content: q.stem || '', answer: q.answer || '' },
    }
  }
  editVisible.value = true
}

async function saveEdit() {
  const d = editDraft.value
  if (!d || !editTargetQ) return
  editSaving.value = true
  try {
    if (d.mode === 'multi') {
      for (const s of d.subs) {
        await updateQuestion(s.questionId, { content: s.content, answer: s.answer })
      }
      // 本地同步：回写各小问 content/answer，并按分小问规则重建展示答案
      for (const s of d.subs) {
        const sp = (editTargetQ.subParts || []).find(x => x.questionId === s.questionId)
        if (sp) { sp.content = s.content; sp.answer = s.answer }
      }
      const joined = d.subs
        .filter(s => String(s.answer).trim())
        .map(s => `(${s.subNo}) ${String(s.answer).trim()}`)
        .join('\n')
      if (joined) { editTargetQ.answer = joined; editTargetQ.hasAnswer = true }
    } else {
      await updateQuestion(d.single.questionId, { content: d.single.content, answer: d.single.answer })
      editTargetQ.stem = d.single.content
      editTargetQ.answer = d.single.answer
      editTargetQ.hasAnswer = !!String(d.single.answer).trim()
      // 若单题实为唯一小问行，同步 subParts[0] 以免重渲染取到旧值
      const sp0 = (editTargetQ.subParts || [])[0]
      if (sp0 && sp0.questionId === d.single.questionId) {
        sp0.content = d.single.content
        sp0.answer = d.single.answer
      }
    }
    ElMessage.success('已保存，题库原题已订正')
    editVisible.value = false
  } catch (e) {
    ElMessage.error('保存失败：' + (e.message || '网络错误'))
  } finally {
    editSaving.value = false
  }
}

// ── 预览 ──
async function runPreview() {
  // 学科留空时按数学兜底（与默认口径一致，后端不改默认值，只前端兜底）
  if (!String(params.value.subject || '').trim()) params.value.subject = '数学'
  previewing.value = true
  previewSlow.value = false
  handout.value = null
  selected.value = new Set()
  previewDiag.value = null
  // 聚合是全年级多学生跨时段扫描，可能较慢；8 秒后给出非阻塞提示，
  // 避免按钮一直「正在聚合错题…」却无任何反馈，让用户以为卡死。
  previewTimer = setTimeout(() => { previewSlow.value = true }, 8000)
  try {
    const body = buildParamsBody()
    // 聚合是跨学生跨时段扫描 + 多小问合并 + 去重，可能较慢；Neon 长 RTT 下曾超 30s 超时，
    // 给 preview 单独放宽到 2 分钟，避免被前端默认 30s 超时误杀。
    const res = await apiRequest('/weekend-ppt/preview', { method: 'POST', body: JSON.stringify(body), timeout: 120_000 })
    if (!res.success) throw new Error(res.error || '生成失败')
    handout.value = res.handout
    // 默认全选
    selected.value = new Set(res.handout.slides.filter(s => s.kind === 'question').map(q => q.index))
  } catch (e) {
    // ⛔ r145：空结果必须给可行动诊断，不能只弹一句「没有符合条件的错题」。
    //   apiService 的 httpCore 把服务端错误体挂在 `error.payload` 上（400 也一样），
    //   后端 buildHandout 在考点筛空时会带 emptyDiagnosis{kpNames,hints,switchGrades}。
    const diag = e?.payload?.emptyDiagnosis || null
    if (diag && Array.isArray(diag.hints) && diag.hints.length) {
      previewDiag.value = diag
    } else {
      ElMessage.error('预览失败：' + (e.message || '网络错误'))
    }
  } finally {
    previewing.value = false
    clearTimeout(previewTimer)
    previewSlow.value = false
  }
}

// ── 生成下载 ──
function buildParamsBody(extra = {}) {
  // maxPerDay 已从界面下线：固定发 0（不限）保持后端兼容；withAnswer 固定讲义版。
  const body = {
    grade: params.value.grade,
    subject: String(params.value.subject || '').trim() || '数学',
    students: params.value.students,
    limit: Number(params.value.limit) || 0,
    maxPerDay: 0,
    mergeThin: Number(params.value.mergeThin) || 0,
    difficulty: params.value.difficulty || undefined,
    chapter: params.value.chapter || undefined,
    taught: params.value.taught || undefined,
    kpIds: (params.value.kpIds || []).length ? params.value.kpIds : undefined,
    groupBy: params.value.groupBy === 'kp' ? 'kp' : 'date',
    withAnswer: true,
    ...extra,
  }
  if (periodPreset.value === 'custom') {
    body.from = params.value.from || undefined
    body.to = params.value.to || undefined
  } else {
    body.days = params.value.days
  }
  return body
}

/** 白板模式：携带筛选参数 + selected 题号打开讲题白板。
 *  新标签页打开：白板全屏后不覆盖选题页，讲完可直接回来调整勾选。
 *  注：全屏由白板内的「全屏」按钮手动触发（白板不读任何 fs 参数），
 *  这里不带任何全屏标记 —— 旧注释写的「fs=1 直接进全屏」与实现不符，已删。 */
function openBoard() {
  if (selected.value.size === 0) {
    ElMessage.warning('请先勾选题目')
    return
  }
  // 把已勾选题目直接带给白板（sessionStorage 跨同源新标签页共享），
  // 避免白板二次拉取同一慢聚合接口、再按「位置序号」过滤——
  // 序号在两次聚合间可能因 added_at 同秒而不稳定，会让白板拿到空题单。
  const slides = questionSlides.value
    .filter(q => selected.value.has(q.index))
    .map(q => ({ ...q }))
  try {
    sessionStorage.setItem('weekendBoard:payload', JSON.stringify({
      handout: {
        grade: handout.value?.grade,
        subject: handout.value?.subject,
        period: handout.value?.period,
        withAnswer: true,
      },
      questions: slides,
    }))
  } catch {
    // 写入失败（少数隐私模式 / 超额）时退回二次拉取，不影响入口
  }
  const body = buildParamsBody()
  const query = {
    grade: body.grade,
    subject: body.subject || '',
    days: body.days ? String(body.days) : '',
    limit: body.limit ? String(body.limit) : '',
    maxPerDay: body.maxPerDay ? String(body.maxPerDay) : '',
    mergeThin: body.mergeThin ? String(body.mergeThin) : '',
    difficulty: body.difficulty || '',
    chapter: body.chapter || '',
    taught: body.taught || '',
    students: body.students.join(','),
    selected: [...selected.value].join(','),
  }
  if (body.from) query.from = body.from
  if (body.to) query.to = body.to
  // 组织轴必须一起带进 URL：白板优先读 sessionStorage，但隐私模式/书签进入会
  // 回退到二次拉取（WeekendBoard 的 fallback 分支）。只带 selected 不带 kpIds 时
  // 回退拉的是整个年级的题单，再用序号过滤 ⇒ 会拿到**另一批题**（铁律 12 同型）。
  if (body.groupBy === 'kp') {
    query.groupBy = 'kp'
    if (body.kpIds?.length) query.kpIds = body.kpIds.join(',')
  }
  const { href } = router.resolve({ path: '/weekend-ppt/board', query })
  const win = window.open(href, '_blank')
  // 弹窗被浏览器拦截时退回当前页跳转，保证入口始终可用
  if (!win) router.push({ path: '/weekend-ppt/board', query })
}

// 注：原「生成 PPTX」按钮及其下载逻辑（调用 POST /api/weekend-ppt/generate）已于
// 2026-10-03 删除 —— 该入口长期处于 disabled 状态，讲评统一改用白板模式。
// 后端 server/services/weekendPptxService.js 与 /weekend-ppt/generate 路由保留不动，
// 需要恢复时从 git 历史取回这段前端代码即可。
</script>

<style scoped>
.param-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(300px, 1fr));
  gap: 16px 20px;
}
.param-field label {
  display: block;
  margin-bottom: 6px;
  font-size: 12.5px;
  font-weight: 600;
  color: var(--wb-text-secondary, #64748b);
}
/* 前置考点提示：选中考点若有已确认的前置关系，提示「讲之前先补这个」。
   与学习诊断页「建议先补」胶囊（.weak-pre）保持同一套视觉，两处指的是同一件事。 */
.kp-prereq-hint {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  margin-top: 8px;
}
.kp-prereq-hint__label {
  color: var(--wb-text-secondary, #64748b);
  font-size: var(--wb-fs-meta, 12px);
}
.kp-prereq-hint__item {
  padding: 1px 8px;
  border-radius: 999px;
  background: var(--wb-accent-soft, #ede9fe);
  color: var(--wb-accent, #8b5cf6);
  font-size: var(--wb-fs-meta, 12px);
  line-height: 1.6;
}
.period-row {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.param-actions {
  display: flex;
  align-items: center;
  gap: 14px;
  margin-top: 18px;
}
.preview-meta {
  font-size: 12.5px;
  color: var(--wb-text-secondary, #64748b);
}
.preview-slow {
  font-size: 12.5px;
  color: var(--wb-text-secondary, #64748b);
  padding: 2px 10px;
  border: 1px dashed var(--wb-border, #e2e8f0);
  border-radius: 999px;
  background: #fffbeb;
}

/*⛔ r145 空结果诊断条：不是「报错红块」，是「下一步怎么办」。
   用琥珀色（提醒）而非红色（错误）—— 筛选条件本身没错，只是这个组合选不出题。 */
.preview-diag {
  margin-top: 14px;
  padding: 14px 16px;
  border: 1px solid #fcd34d;
  border-left: 4px solid #f59e0b;
  border-radius: 10px;
  background: #fffbeb;
}
.preview-diag-title {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 13.5px;
  font-weight: 600;
  color: #92400e;
}
.preview-diag-list {
  margin: 8px 0 0;
  padding-left: 22px;
  font-size: 12.5px;
  line-height: 1.7;
  color: #78350f;
}
.preview-diag-actions {
  display: flex;
  gap: 8px;
  margin-top: 12px;
}
.select-toolbar {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 10px 0 4px;
  border-bottom: 1px solid var(--wb-border, #e2e8f0);
  margin-bottom: 8px;
}
.toolbar-hint {
  font-size: 12px;
  color: var(--wb-text-secondary, #64748b);
}
.preview-loading {
  padding: 12px 0;
}
.skeleton-row {
  padding: 10px 0;
}
.empty-hint {
  padding: 28px 0;
  text-align: center;
  color: var(--wb-text-secondary, #64748b);
  font-size: 13.5px;
}
.deck-section {
  margin-top: 14px;
}
.section-head {
  display: flex;
  align-items: baseline;
  gap: 12px;
  padding: 8px 0;
  border-bottom: 2px solid var(--wb-text, #1e293b);
}
.section-head h3 {
  margin: 0;
  font-size: 16px;
  font-weight: 680;
  color: var(--wb-text, #1e293b);
}
.section-meta {
  font-size: 12.5px;
  color: var(--wb-text-secondary, #64748b);
}
/* 「其他考点/待归类」的来由说明：贴在节标题后，避免被当成真考点 */
.section-flag {
  margin-left: 8px;
  padding: 1px 7px;
  border-radius: 4px;
  border: 1px solid var(--wb-border, #cbd5e1);
  background: var(--wb-bg-soft, #f1f5f9);
  font-size: 11.5px;
  font-weight: 500;
  color: var(--wb-text-secondary, #64748b);
  vertical-align: 2px;
  white-space: nowrap;
}
.section-flag--warn {
  border-color: #fcd34d;
  background: #fffbeb;
  color: #92400e;
}
.method-card {
  margin: 10px 0 4px;
  padding: 12px 14px;
  border: 1px solid var(--wb-border, #e2e8f0);
  border-left: 3px solid var(--wb-primary, #6366f1);
  border-radius: 10px;
  background: var(--wb-bg-soft, #f8fafc);
}
.method-card__row {
  display: flex;
  gap: 10px;
  align-items: baseline;
  padding: 3px 0;
}
.method-card__label {
  flex: 0 0 60px;
  font-size: 12px;
  font-weight: 600;
  color: var(--wb-text-secondary, #64748b);
}
.method-card__row p {
  margin: 0;
  font-size: 13px;
  line-height: 1.6;
  color: var(--wb-text, #1e293b);
}
.method-card__row--key p {
  font-weight: 600;
  color: var(--wb-primary, #6366f1);
}
.method-card__chain {
  margin-top: 8px;
  padding-top: 8px;
  border-top: 1px dashed var(--wb-border, #e2e8f0);
  font-size: 12px;
  color: var(--wb-text-secondary, #64748b);
}
.deck-item {
  display: flex;
  gap: 12px;
  padding: 12px 14px;
  margin: 10px 0;
  border: 1px solid var(--wb-border, #e2e8f0);
  border-radius: 10px;
  background: #fff;
  transition: border-color 0.15s;
}
.deck-item.item-selected {
  border-color: var(--wb-primary, #6366f1);
}
.item-check {
  padding-top: 2px;
}
.item-body {
  flex: 1;
  min-width: 0;
}
.item-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  margin-bottom: 8px;
}
.item-seq {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 26px;
  height: 26px;
  padding: 0 7px;
  border-radius: 6px;
  background: var(--wb-primary, #6366f1);
  color: #fff;
  font-size: 12.5px;
  font-weight: 650;
}
.item-qn {
  font-size: 12.5px;
  color: var(--wb-text-secondary, #64748b);
}
.item-tag {
  font-size: 11.5px;
  padding: 2px 9px;
  border-radius: 999px;
  border: 1px solid var(--wb-border, #e2e8f0);
  color: var(--wb-text-secondary, #64748b);
}
.item-tag.tier {
  font-weight: 650;
}
.item-count {
  font-size: 12px;
  font-weight: 650;
  color: var(--wb-text, #1e293b);
}
.item-diff {
  color: #F59E0B;
  font-size: 12px;
  letter-spacing: 1px;
  font-weight: 650;
  white-space: nowrap;
}
.item-multi {
  font-size: 11.5px;
  color: #6d28d9;
  background: #f5f3ff;
  border: 1px solid #ddd6fe;
  padding: 2px 8px;
  border-radius: 999px;
}
.item-missing {
  font-size: 11.5px;
  color: #b45309;
  background: #fffbeb;
  border: 1px solid #fde68a;
  padding: 2px 8px;
  border-radius: 999px;
}
.item-no-answer {
  font-size: 11.5px;
  color: #b91c1c;
  background: #fef2f2;
  border: 1px solid #fecaca;
  padding: 2px 8px;
  border-radius: 999px;
}
.item-stem {
  font-size: 14px;
  line-height: 1.75;
  color: var(--wb-text, #1e293b);
}
.item-sub {
  margin-top: 2px;
}
/* 选择题选项：短选项两列、长选项单列 */
.item-options {
  display: grid;
  grid-template-columns: 1fr;
  gap: 2px 18px;
  margin-top: 6px;
  font-size: 13.5px;
  line-height: 1.7;
  color: var(--wb-text, #1e293b);
}
.item-options--two {
  grid-template-columns: repeat(2, minmax(0, 1fr));
}
.item-option {
  display: flex;
  gap: 6px;
  align-items: baseline;
  min-width: 0;
}
.item-option__mark {
  flex: 0 0 auto;
  font-weight: 650;
  color: var(--wb-text-secondary, #64748b);
}
.item-option__text {
  min-width: 0;
}
/* 选择题但选项缺失：显式提示，避免老师误判成页面故障 */
.item-no-options {
  margin-top: 6px;
  font-size: 12px;
  color: #b45309;
}
.item-answer {
  margin-top: 10px;
  padding: 8px 12px;
  background: #eef2ff;
  border-left: 3px solid var(--wb-primary, #6366f1);
  border-radius: 0 8px 8px 0;
  font-size: 13px;
  line-height: 1.6;
}
.ans-label {
  font-size: 11px;
  font-weight: 650;
  color: var(--wb-primary, #6366f1);
  margin-right: 8px;
  letter-spacing: 0.3px;
}
.ans-text {
  font-weight: 550;
  color: var(--wb-text, #1e293b);
}
.ans-risk {
  font-size: 11px;
  color: #b45309;
  margin-left: 8px;
}
/* 多小问拼接答案逐行 */
.ans-line {
  display: block;
}
/* 内联编辑入口：靠题目标签行右侧，不抢主视觉 */
.item-edit-btn {
  margin-left: auto;
  align-self: center;
  font-size: 12px;
  line-height: 1;
  color: var(--wb-primary, #6366f1);
  background: transparent;
  border: 1px solid var(--wb-primary, #6366f1);
  padding: 3px 10px;
  border-radius: 999px;
  cursor: pointer;
}
.item-edit-btn:hover {
  background: #eef2ff;
}
.item-edit-btn--off {
  color: #94a3b8;
  border-color: #cbd5e1;
  cursor: not-allowed;
}
.item-edit-btn--off:hover {
  background: transparent;
}
/* 编辑弹窗表单 */
.edit-form {
  display: flex;
  flex-direction: column;
  gap: 14px;
}
.edit-parent {
  margin: 0;
  font-size: 13px;
  color: var(--wb-text-secondary, #64748b);
}
.edit-block {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.edit-label {
  font-size: 12.5px;
  font-weight: 600;
  color: var(--wb-text, #1e293b);
}
.edit-tip {
  margin: 0;
  font-size: 12px;
  color: #94a3b8;
}
</style>
