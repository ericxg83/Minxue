<template>
  <el-dialog
    v-model="visible"
    class="retry-preview"
    width="720px"
    :close-on-click-modal="false"
    append-to-body
    @open="load"
  >
    <template #header>
      <div class="rp-head">
        <strong class="rp-head__title">{{ dialogTitle }}</strong>
        <span class="rp-head__sub">{{ dialogSubtitle }}</span>
      </div>
    </template>

    <!-- ── 加载 / 失败 / 空 ─────────────────────────────────── -->
    <div v-if="loading" class="rp-state">正在读取这名学生的错题…</div>
    <div v-else-if="loadError" class="rp-state is-error">
      <span>{{ loadError }}</span>
      <el-button text type="primary" @click="load">重试</el-button>
    </div>
    <div v-else-if="!scopedItems.length" class="rp-state">
      没有符合条件的错题了 —— 这些题可能刚被标记为「完全掌握」。
    </div>

    <!-- ── 题目列表 ─────────────────────────────────────────── -->
    <template v-else>
      <div class="rp-bar">
        <label class="rp-bar__check">
          <input
            type="checkbox"
            :checked="allSelected"
            :indeterminate="someSelected"
            @change="toggleAll"
          />
          <span>全选</span>
        </label>
        <button type="button" class="rp-bar__link" @click="selectedKeys = []">清空</button>
        <span class="rp-bar__count">
          已选 <b>{{ selectedItems.length }}</b> / {{ scopedItems.length }} 道
          <em v-if="examIds.length">· 可组卷 {{ examIds.length }} 道</em>
          <em v-if="overCap">· 一次 {{ examIds.length }} 道偏多，可先取消一些</em>
        </span>
      </div>

      <!-- 定向重练的前置提示：错在这个考点，根子可能在更早的知识上。
           只提示 + 给可选项，不替老师决定 —— 前置组默认不勾（见 retryPaperScope.pickDefaults）。 -->
      <p v-if="prereqNames.length" class="rp-pre">
        <span class="rp-pre__label">建议先练</span>
        <i v-for="n in prereqNames" :key="n" class="rp-pre__item">{{ n }}</i>
        <span v-if="prereqCount" class="rp-pre__hint">
          下面标「前置」的 {{ prereqCount }} 道是这些考点上他也做错过的题，默认不勾 —— 要一起练请勾上
        </span>
      </p>

      <ul class="rp-list">
        <li v-for="item in scopedItems" :key="item.key" :class="{ 'is-off': !selectedKeySet.has(item.key) }">
          <label class="rp-row">
            <input
              type="checkbox"
              :checked="selectedKeySet.has(item.key)"
              @change="toggleOne(item.key)"
            />
            <span class="rp-row__meta">
              <b v-if="item.questionId">{{ item.questionId.slice(0, 6) }}</b>
              <b v-else class="is-warn">未关联</b>
              <em v-if="item.errorCount > 1">错 {{ item.errorCount }} 次</em>
            </span>
            <MathRender class="rp-row__stem" :content="item.stem" auto-detect tag="span" force-inline />
            <span class="rp-row__tags">
              <i v-if="item.subject">{{ item.subject }}</i>
              <i v-if="item.errorType" :class="['is-error', errorTypeTone(item.errorType)]">{{ item.errorType }}</i>
              <i v-if="isPrerequisite(item)" class="is-pre">前置</i>
              <i v-if="!item.questionId" class="is-warn">练习册自包含题</i>
            </span>
          </label>
        </li>
      </ul>

      <p v-if="droppedCount" class="rp-note">
        命中的 {{ scopedItems.length }} 道里有 <b>{{ droppedCount }} 道</b>是练习册自包含错题，尚未关联到题库题目，
        进不了重练批改链路 —— 已自动排除，实际组出 <b>{{ examIds.length }}</b> 道。
      </p>
      <p v-if="truncated" class="rp-note">
        该学生错题太多，本次只读到最近一批 —— <b>还有在卷的题没列出来</b>，
        请先按考点分次组卷，别当成「就这些题」。
      </p>
    </template>

    <template #footer>
      <div class="rp-foot">
        <span class="rp-foot__hint">{{ footHint }}</span>
        <el-button :disabled="creating" @click="visible = false">取消</el-button>
        <el-button type="primary" :loading="creating" :disabled="!canSubmit" @click="submit">
          生成重练卷<template v-if="examIds.length">（{{ examIds.length }}）</template>
        </el-button>
      </div>
    </template>
  </el-dialog>
</template>

<script setup>
/**
 * 专项重练卷 · 预览弹窗（r142）
 *
 * 起因（负责人 2026-10-05 原话）：从学习诊断页看到「49 道计算错误」后，
 * 点「去错题清单」跳到学生档案页 —— 「没有很顺手的页面，体验很差」。
 * 理想是像移动端错题本那样：勾题 → 预览 → 我确定就好。
 *
 * ⛔ 为什么不新造管线：本组件只做「预筛 + 勾选 + 确认」这一段，
 *    组卷与出纸**原样复用** PC 错题清单（WrongBookCenterRedesign.createRetry）
 *    已在用的那三件套，两条链路收敛到同一个出口：
 *      createGeneratedExam + buildExamBaseName/buildExamNameWithSeq + exportWrongBookPDF
 *    （后端路由、命名口径、PDF 引擎、二维码 URL 都只此一份，禁在这里另写一份。）
 *
 * scope 三种（对应诊断页三条动作）：
 *   error-cause 按错因（error_type 全等）
 *   repeat     反复错（error_count >= 2）
 *   basic      已答对 1 次（lifecycle_status ∈ review_1 / review_2）
 *   ——「只放行 lifecycle=new」是**重练自动选题**的口径；
 *      这里是人手挑题组卷，老师明确勾的就是要练的，不受该限制。
 */
import MathRender from '../MathRender.vue'
import { computed, ref, watch } from 'vue'
import { ElMessage, ElMessageBox } from 'element-plus'
import { getWrongQuestionsByStudent, fetchWrongQuestionsPage, createGeneratedExam, getGeneratedExamsByStudent, getStudentById, expandQuestionIdsForPaper } from '../../../services/apiService'
import { exportWrongBookPDF } from '../../../utils/wrongBookPdfExporter'
import { buildRetryTaskUrl } from '../../../utils/retryTaskUrl'
import { buildExamBaseName, buildExamNameWithSeq, countSameBaseToday } from '../../../domain/examNaming'
import { normalizeWrongItems, inScope, pickDefaults, errorTypeTone, toExamQuestionIds, groupOf, missingScopeIds } from './retryPaperScope'

const props = defineProps({
  modelValue: { type: Boolean, default: false },
  studentId: { type: String, default: '' },
  // { kind: 'error-cause' | 'repeat' | 'basic', errorType?: string }
  scope: { type: Object, default: null }
})
const emit = defineEmits(['created', 'update:modelValue'])

const visible = computed({
  get: () => props.modelValue,
  set: (v) => emit('update:modelValue', v)
})

const loading = ref(false)
const loadError = ref('')
const creating = ref(false)
const studentName = ref('')
const picked = ref([]) // 归一化后的候选题目
const selectedKeys = ref([])
// 定向重练题单没拉全（超过安全上限）时为 true —— 必须让老师看见，不能让卷子悄悄少题
const truncated = ref(false)

/** 组卷引擎与周报再测卷同口径（RETRY_CAP 30）；只提示不拦 —— 老师明确勾的就是要练的 */
const overCap = computed(() => examIds.value.length > 30)

const dialogTitle = computed(() => {
  if (props.scope?.kind === 'error-cause') return `专项重练卷 · ${props.scope.errorType || '同类错因'}`
  if (props.scope?.kind === 'repeat') return '专项重练卷 · 反复出错'
  if (props.scope?.kind === 'basic') return '重练卷 · 基本掌握再验证'
  if (props.scope?.kind === 'weak-point') return `定向重练卷 · ${props.scope.kpName || '薄弱考点'}`
  return '专项重练卷'
})

const dialogSubtitle = computed(() => {
  const who = studentName.value || '这名学生'
  const n = picked.value.length
  if (!n) return `${who} · 正在筛题`
  if (props.scope?.kind === 'weak-point') {
    const main = mainCount.value
    const pre = prereqCount.value
    return `${who} · 该考点（含子考点）命中 ${main} 道${pre ? ` · 前置考点另有 ${pre} 道` : ''}`
  }
  return `${who} · 命中 ${n} 道，默认全选，可取消不练的`
})

/** 前置考点名（定向重练才可能有）—— 空数组时整块提示不渲染 */
const prereqNames = computed(() => (
  props.scope?.kind === 'weak-point' ? (props.scope.prerequisites || []).map((p) => p.name).filter(Boolean) : []
))
/** 行归属：'main' 该考点自己的题 / 'prerequisite' 前置考点的题 / '' 其它 */
const isPrerequisite = (item) => groupOf(item, props.scope) === 'prerequisite'

const footHint = computed(() => {
  if (loading.value) return '读取中…'
  if (!examIds.value.length) return selectedItems.value.length ? '所选都是未关联题库的自包含错题，组不了卷' : '至少选 1 道才能组卷'
  return '确认后直接生成卷子并下载 PDF，学生扫码即可作答'
})

// 预筛/ 勾选 / 排除的语义全在retryPaperScope.js（纯函数，可真跑单测）
const scopedItems = computed(() => picked.value.filter((it) => inScope(it, props.scope)))
const selectedKeySet = computed(() => new Set(selectedKeys.value))
const selectedItems = computed(() => scopedItems.value.filter((it) => selectedKeySet.value.has(it.key)))
const allSelected = computed(() => scopedItems.value.length > 0 && selectedItems.value.length === scopedItems.value.length)
const someSelected = computed(() => selectedItems.value.length > 0 && !allSelected.value)
// 预筛命中但组不进卷的题数（练习册自包含错题）—— 必须让老师看见，口径才不失真
const droppedCount = computed(() => toExamQuestionIds(scopedItems.value).dropped)
// ⚠️ 按钮与提示上的数字必须用这个「真正能组卷的数」，不能用 selectedItems.length ——
//    实测毛辰绮「计算错误」命中 49 道、其中 8 道是自包含错题，组出来只有 41 道；
//    按钮写「49」而卷面只有 41，就是口径失真。
const examIds = computed(() => toExamQuestionIds(selectedItems.value).questionIds)
const canSubmit = computed(() => examIds.value.length > 0 && !creating.value)

// 定向重练：把「该考点（主料）」与「前置考点（可选）」分开计数。
// 数字一律用「真正能组卷的数」，不用条数 —— 自包含错题组不进卷（见上面 examIds 注释）。
const prereqItems = computed(() => scopedItems.value.filter((it) => isPrerequisite(it)))
const mainCount = computed(() => toExamQuestionIds(scopedItems.value.filter((it) => groupOf(it, props.scope) === 'main')).questionIds.length)
const prereqCount = computed(() => toExamQuestionIds(prereqItems.value).questionIds.length)

async function load() {
  if (!props.studentId) {
    loadError.value = '没有拿到学生信息，请先在页头选择学生'
    picked.value = []
    return
  }
  loading.value = true
  loadError.value = ''
  truncated.value = false
  try {
    const { list, truncated: cut } = await loadCandidates(props.studentId, props.scope)
    picked.value = normalizeWrongItems(list)
    truncated.value = cut
    selectedKeys.value = pickDefaults(picked.value, props.scope)
    // 学生名用于卷面标题与 PDF 文件名；取不到不阻断（回落到「学生」）
    if (!studentName.value) {
      const s = await getStudentById(props.studentId).catch(() => null)
      studentName.value = s?.name || ''
    }
  } catch (e) {
    loadError.value = `错题读取失败：${e.message || '网络异常'}`
    picked.value = []
  } finally {
    loading.value = false
  }
}

/**
 * 拉候选错题。
 * ⛔ 定向重练（weak-point）必须分页拉到「在卷 id 全覆盖」为止：
 *    `/wrong-questions/student/:id` 默认只返 100 条，而定向题单是后端按考点算好的，
 *    可能落在很后面 ⇒ 一页拉不完就会出现「弹窗里少了几道」的静默口径不一致。
 *    其余三种 scope 的预筛靠字段（错因/次数/生命周期），按原样一次拉 100 条即可。
 */
async function loadCandidates(studentId, scope) {
  if (scope?.kind !== 'weak-point') {
    return { list: await getWrongQuestionsByStudent(studentId, false), truncated: false }
  }
  const PAGE = 200
  const CAP = 2000 // 安全上限：单生错题不可能到这个量级（现在最大 84 条）
  const out = []
  while (out.length < CAP) {
    const page = await fetchWrongQuestionsPage(studentId, { limit: PAGE, offset: out.length })
    const batch = page.wrongQuestions || []
    out.push(...batch)
    const total = Number(page.total) || 0
    const done = batch.length === 0
      || (total > 0 && out.length >= total)
      || missingScopeIds(normalizeWrongItems(out), scope).length === 0
    if (done) break
  }
  // 真拉不完（超过安全上限）时**明说**，不让老师以为卷子就这些题
  return { list: out, truncated: missingScopeIds(normalizeWrongItems(out), scope).length > 0 }
}

function toggleAll(e) {
  selectedKeys.value = e.target.checked ? scopedItems.value.map((it) => it.key) : []
}
function toggleOne(key) {
  const next = new Set(selectedKeySet.value)
  if (next.has(key)) next.delete(key)
  else next.add(key)
  selectedKeys.value = [...next]
}

async function submit() {
  const { questionIds, dropped } = toExamQuestionIds(selectedItems.value)
  if (!questionIds.length) {
    ElMessage.warning('所选题里没有能组卷的题目（练习册自包含错题尚未关联到题库题目）')
    return
  }
  creating.value = true
  try {
    const existing = await getGeneratedExamsByStudent(props.studentId, false).catch(() => [])
    // 卷名基名从候选题取学科（错题行已归一化出 subject，与错题清单同一份数据）
    const baseName = buildExamBaseName(selectedItems.value)
    // P12 同名去重提醒：今日已有同名卷则弹确认
    const sameCount = countSameBaseToday(baseName, existing, props.studentId)
    if (sameCount > 0) {
      try {
        await ElMessageBox.confirm(
          `今日已为该学生生成 ${sameCount} 份同名卷「${baseName}」，新卷将自动编号为 -${String(sameCount + 1).padStart(2, '0')}。是否继续生成？`,
          '同名卷提醒',
          { confirmButtonText: '继续生成', cancelButtonText: '取消', type: 'warning' }
        )
      } catch { ElMessage.info('已取消生成'); creating.value = false; return }
    }
    const examName = buildExamNameWithSeq(baseName, existing, props.studentId)
    // 整题入卷（2026-11-04）：勾中的小问所属大题补全其余小问，判据走服务端
    // server/utils/questionGroupExpand.js（与错题中心同一份实现）
    const expanded = await expandQuestionIdsForPaper(questionIds)
    const paperQuestionIds = expanded.questionIds
    const exam = await createGeneratedExam({ student_id: props.studentId, name: examName, question_ids: paperQuestionIds })
    if (!exam?.id) throw new Error('创建重练卷失败')
    // 渲染题单以 exam.question_ids 为准（后端兜底展开，幂等）——卷面与判题同源
    const examQuestionIds = Array.isArray(exam.question_ids) && exam.question_ids.length > 0
      ? exam.question_ids.map(String)
      : paperQuestionIds
    const groupNote = examQuestionIds.length > questionIds.length
      ? `（含同题小问 ${examQuestionIds.length - questionIds.length} 个）`
      : ''
    // PDF 失败不回滚组卷：卷已入「最近重练」，老师可从历史重打
    let paperMessage = ''
    try {
      const paper = await exportWrongBookPDF({
        studentId: props.studentId,
        studentName: studentName.value || '学生',
        questionIds: examQuestionIds,
        title: `${studentName.value || '学生'} - ${examName}`,
        showAnswers: false,
        qrContent: buildRetryTaskUrl(exam.id)
      })
      paperMessage = paper?.message || ''
    } catch (paperError) {
      console.error('[RetryPaperPreview] 重练卷 PDF 生成失败:', paperError?.message || paperError)
      paperMessage = `PDF 生成失败：${paperError?.message || '未知错误'}（卷已建好，可从学生档案「最近重练」重打）`
    }
    ElMessage.success(`已生成重练卷「${exam.name}」，共 ${examQuestionIds.length} 题${groupNote}${dropped ? `（${dropped} 道未关联题目已剔除）` : ''}${paperMessage ? ' · ' + paperMessage : ''}`)
    emit('created', exam)
    visible.value = false
  } catch (error) {
    ElMessage.error(error.message || '创建重练卷失败，请稍后重试')
  } finally {
    creating.value = false
  }
}

// 换学生/换 scope 时重置勾选，避免把上一位的选中带到这一位
watch(() => [props.modelValue, props.studentId, props.scope?.kind, props.scope?.errorType, props.scope?.kpId], () => {
  if (props.modelValue) {
    selectedKeys.value = []
    studentName.value = ''
  }
})
</script>

<style scoped>
.rp-head{display:flex;flex-direction:column;gap:3px}
.rp-head__title{font-size:16px;font-weight:650;color:var(--wb-text)}
.rp-head__sub{font-size:12px;color:var(--wb-text-secondary)}
.rp-state{display:flex;align-items:center;justify-content:center;gap:10px;padding:48px 0;color:var(--wb-text-secondary);font-size:13px}
.rp-state.is-error{color:var(--wb-status-danger-fg)}
.rp-bar{display:flex;align-items:center;gap:14px;padding:0 2px 10px;border-bottom:1px solid var(--wb-border-light)}
.rp-bar__check,.rp-bar__link{display:inline-flex;align-items:center;gap:6px;font-size:12px;cursor:pointer}
.rp-bar__link{border:0;background:none;padding:0;color:var(--wb-status-info-fg);font-weight:550}
.rp-bar__count{margin-left:auto;color:var(--wb-text-secondary);font-size:12px}
.rp-bar__count b{color:var(--wb-text);font-size:14px;font-variant-numeric:tabular-nums}
.rp-bar__count em{font-style:normal;margin-left:6px;color:var(--wb-status-warning-fg)}
.rp-list{max-height:46vh;overflow-y:auto;margin:0;padding:0;list-style:none}
.rp-list li{border-bottom:1px solid var(--wb-border-light)}
.rp-list li:last-child{border-bottom:0}
.rp-list li.is-off{opacity:.5}
.rp-row{display:grid;grid-template-columns:auto 88px minmax(0,1fr) auto;align-items:center;gap:10px;padding:9px 2px;cursor:pointer}
.rp-row:hover{background:var(--wb-bg-hover)}
.rp-row__meta{display:flex;flex-direction:column;gap:2px;color:var(--wb-text-tertiary);font-size:10px;font-variant-numeric:tabular-nums}
.rp-row__meta b{font-weight:550;color:var(--wb-text-secondary)}
.rp-row__meta b.is-warn{color:var(--wb-status-warning-fg)}
.rp-row__stem{color:var(--wb-text);font-size:12px;line-height:1.5;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.rp-row__tags{display:flex;gap:6px;flex-shrink:0}
.rp-row__tags i{padding:1px 7px;border-radius:var(--wb-radius-pill);background:var(--wb-bg-elevated);color:var(--wb-text-secondary);font-size:10px;font-style:normal}
.rp-row__tags i.is-error{background:var(--wb-status-danger-bg);color:var(--wb-status-danger-fg)}
.rp-row__tags i.is-warning{background:var(--wb-status-warning-bg);color:var(--wb-status-warning-fg)}
.rp-row__tags i.is-primary{background:var(--wb-status-info-bg);color:var(--wb-status-info-fg)}
.rp-row__tags i.is-warn{background:var(--wb-status-warning-bg);color:var(--wb-status-warning-fg)}
.rp-note{margin:10px 0 0;padding:8px 12px;border-radius:var(--wb-radius-sm);background:var(--wb-status-warning-bg);color:var(--wb-text-secondary);font-size:11px;line-height:1.6}
/* 建议先练（前置考点）：与学习诊断页「建议先补」胶囊同一套视觉 —— 两处说的是同一件事 */
.rp-pre{display:flex;flex-wrap:wrap;align-items:center;gap:6px;margin:10px 0 0;font-size:11px}
.rp-pre__label{color:var(--wb-text-secondary)}
.rp-pre__item{padding:1px 8px;border-radius:var(--wb-radius-pill);background:var(--wb-accent-soft);color:var(--wb-accent);font-size:10px;font-style:normal;line-height:1.6}
.rp-pre__hint{color:var(--wb-text-tertiary)}
.rp-row__tags i.is-pre{background:var(--wb-accent-soft);color:var(--wb-accent)}
.rp-foot{display:flex;align-items:center;gap:10px}
.rp-foot__hint{margin-right:auto;color:var(--wb-text-tertiary);font-size:11px}
</style>
