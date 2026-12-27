<template>
  <div class="paper-viewer">
    <!-- 空状态 -->
    <div v-if="!store.currentTask" class="paper-empty">
      <el-icon size="48"><Picture /></el-icon>
      <span>请在上方选择学生和试卷</span>
    </div>

    <template v-else>
      <!-- 查看器容器 -->
      <div
        class="viewer-container"
        ref="containerRef"
        @wheel.prevent="onWheel"
        @mousedown="onMouseDown"
        @mousemove="onMouseMove"
        @mouseup="onMouseUp"
        @mouseleave="onMouseUp"
      >
        <!-- 图片图层 -->
        <div class="image-layer" :style="imageLayerStyle">
          <img
            :src="displayImageUrl" fetchpriority="high"
            ref="imgRef"
            @load="onImgLoad"
            @error="onImgError"
            alt="试卷原图"
            draggable="false"
            class="paper-image"
            :style="imgStyle"
          />

          <!-- 仅当前选中题目显示定位框（坐标系与当前页图一致时才画，优雅降级） -->
          <div
            v-if="imgLoaded && showBbox && store.currentReviewQuestion && getDisplayBox(store.currentReviewQuestion)"
            class="question-overlay overlay-current"
            :style="getOverlayStyle(store.currentReviewQuestion)"
            :title="`第${overlayNumberLabel}题`"
          >
            <!-- 2026-11-05：角标必须走 6 态（store.getAiState），不能直读 is_correct。
                 重练卷空题旧链路曾写 answer_source='blank' + is_correct=false，
                 直接读 is_correct 会给「未作答」画红叉，负责人看到的就是「AI 判定为错误」。 -->
            <span class="overlay-number">
              {{ overlayNumberLabel }}
              <span v-if="store.getAiState(store.currentReviewQuestion) === 'correct'" class="overlay-icon correct">✓</span>
              <span v-else-if="store.getAiState(store.currentReviewQuestion) === 'wrong'" class="overlay-icon wrong">✗</span>
              <span v-else-if="store.getAiState(store.currentReviewQuestion) === 'blank'" class="overlay-icon blank" title="未作答">空</span>
            </span>
          </div>
        </div>

        <!-- 缩放控制 -->
        <div class="zoom-controls">
          <el-button size="small" circle @click="zoomIn" :disabled="zoom >= 5">＋</el-button>
          <span class="zoom-value">{{ Math.round(zoom * 100) }}%</span>
          <el-button size="small" circle @click="zoomOut" :disabled="zoom <= 0.2">－</el-button>
          <el-button size="small" @click="fitToContainer">适应</el-button>
        </div>

        <!-- 鼠标提示 -->
        <div class="drag-hint" v-if="zoom > 1.05">
          <span>拖拽平移 · 滚轮缩放</span>
        </div>

        <!-- 暂无页图：区分「本来就没图」和「图挂了」。
             此前 paper（错题重练）模式下 currentPageImage 取到空串，绑成
             <img src=""> 后浏览器请求当前页地址、解码失败触发 @error，
             页面就显示「图片加载失败」——其实是这份卷学生还没交答卷（2026-09-12 修复）。 -->
        <div v-if="!store.currentPageImage" class="img-empty-overlay">
          <el-icon size="32"><Picture /></el-icon>
          <strong>{{ emptyImageTitle }}</strong>
          <span>{{ emptyImageHint }}</span>
        </div>

        <!-- 切卷/切页图加载中：旧图位图在新图到达前仍留在 DOM 里，
             不遮住会把上一卷的图配上本卷的框给老师看（2026-12-21
             陆晨曦Day08打开后约30秒仍显示陈昊煜Day07旧图实锤）。
             imgLoaded 在 src 变化时清零、@load 后置真，期间藏图藏框。 -->
        <div v-if="store.currentPageImage && !imgLoaded && !imgError" class="img-empty-overlay">
          <strong>试卷图加载中…</strong>
          <span>{{ imgRetryCount ? `刚才没加载出来，正在自动重试（第 ${imgRetryCount} 次）` : `已等 ${imgElapsedSec} 秒，图到达后定位框自动显示` }}</span>
        </div>

        <!-- 图片加载失败提示（有 URL 但加载失败，如 OSS 过期 / 网络异常） -->
        <div v-else-if="imgError" class="img-error-overlay">
          <el-icon size="24"><WarningFilled /></el-icon>
          <span>图片加载失败</span>
          <el-button size="small" @click="retryLoad" style="margin-top: 8px;">重试</el-button>
        </div>
      </div>

      <!-- 页码标签 / 多页切换 -->
      <div class="page-bar">
        <template v-if="store.currentPaperPages.length > 1">
          <el-button
            size="small" text
            :disabled="store.currentPageIndex <= 0"
            @click="prevPage"
          >‹ 上一页</el-button>
          <span class="page-indicator">
            第 {{ store.currentPageIndex + 1 }} / {{ store.currentPaperPages.length }} 页
          </span>
          <el-button
            size="small" text
            :disabled="store.currentPageIndex >= store.currentPaperPages.length - 1"
            @click="nextPage"
          >下一页 ›</el-button>
        </template>
        <span v-else class="page-indicator">第 1 页</span>
        <!-- 量框状态明说（2026-12-21）：生成中显示已等秒数，失败显示后端原因、
             第几次重试约几秒后再试，并给手动「重新量框」；image/paper 都显示，
             不再静默没框让老师以为页面坏了（占位框会画到别的题上，宁可不出框）。 -->
        <span v-if="!imgLoaded && store.currentPageImage" class="bbox-hint">试卷图到达后定位框自动显示</span>
        <span v-else-if="store.refineStatus === 'loading'" class="bbox-hint bbox-hint-loading">
          定位框生成中…已等 {{ refineElapsedSec }} 秒
        </span>
        <span v-else-if="store.refineStatus === 'error'" class="bbox-hint">
          定位框生成失败{{ store.refineError ? `：${store.refineError}` : '' }}<template v-if="store.refineNextRetryAt">；第 {{ store.refineFailedCount + 1 }} 次重试约 {{ refineRetryInSec }} 秒后</template><template v-else>；已停止自动重试</template>
          <el-button size="small" text type="primary" @click="store.retryRefinedBoxes()">重新量框</el-button>
        </span>
        <!-- 框已生成但对不准时也能手动重测（2026-12-21）：此前按钮只在失败时出现，
             成功出框后老师看框不对只能等缓存升版。点击带 force 跳缓存真重测。 -->
        <span v-else-if="store.refineStatus === 'done'" class="bbox-hint">
          <el-button size="small" text type="primary" @click="store.retryRefinedBoxes()">框不对？重新量框</el-button>
        </span>
      </div>

      <!-- 其他待复核页图缩略图（同一份练习卷的其他答题卡页，仅练习批改保留） -->
      <div v-if="store.reviewConfig.showOtherPapers && store.otherPendingPages.length > 0" class="pending-thumbnails">
        <div class="thumbnails-header">
          <span>其他待复核试卷 ({{ store.otherPendingPages.length }})</span>
        </div>
        <div class="thumbnails-scroll">
          <div
            v-for="(page, idx) in store.otherPendingPages"
            :key="page.id"
            class="thumbnail-card"
            @click="switchToPage(page, idx)"
          >
            <div class="thumbnail-img-wrap">
              <img :src="ossThumbUrl(page.image_url)" :alt="page.original_name" class="thumbnail-img" />
              <div class="thumbnail-overlay">
                <el-icon><View /></el-icon>
                <span>复核</span>
              </div>
            </div>
            <span class="thumbnail-name">{{ page.original_name || '未命名试卷' }}</span>
          </div>
        </div>
      </div>

      <!-- 已复核试卷（可折叠，仅练习批改保留） -->
      <div v-if="store.reviewConfig.showOtherPapers && store.reviewedTasks.length > 0" class="reviewed-thumbnails">
        <div class="thumbnails-header toggle-header" @click="showReviewed = !showReviewed">
          <el-icon class="toggle-arrow" :class="{ expanded: showReviewed }"><ArrowRight /></el-icon>
          <span>已复核试卷 ({{ store.reviewedTasks.length }})</span>
        </div>
        <div v-show="showReviewed" class="thumbnails-scroll">
          <div
            v-for="t in store.reviewedTasks"
            :key="t.id"
            class="thumbnail-card reviewed"
            @click="switchToTask(t)"
          >
            <div class="thumbnail-img-wrap">
              <img :src="ossThumbUrl(t.image_url)" :alt="t.original_name" class="thumbnail-img" />
              <div class="thumbnail-overlay">
                <el-icon><View /></el-icon>
                <span>查看</span>
              </div>
              <!-- 系统批改完自动复核的卷（worker 写入 tasks.result.autoReviewed） -->
              <span v-if="t._autoReviewed" class="auto-review-badge">自动复核</span>
            </div>
            <span class="thumbnail-name">{{ t.original_name || '未命名试卷' }}</span>
          </div>
        </div>
      </div>
    </template>
  </div>
</template>

<script setup>
import { ref, computed, watch, nextTick, onMounted, onUnmounted } from 'vue'
import { useReviewStore } from '../../stores/reviewStore'
import { Picture, WarningFilled, View, ArrowRight } from '@element-plus/icons-vue'
// bbox 判据统一走共享实现（2026-09-18）：
//   本文件原先自带一份 parseBbox/unionBbox/getBlockCoords，与 utils/questionBbox.js 的那份
//   **行为不一致** —— 共享版会**拒绝越界框**（x+width>1000 → null，避免把定位框画到图外），
//   本文件那份不拒绝。同一份逻辑两份实现必然漂移（兄弟组件 OriginalPaperSource.vue 用的就是共享版）。
//   实测：workbook 路径 417 题里 16 题的 block 越界（如 y=920,h=300），会被画到图外。
//   合并后两处口径一致，越界框按本文件既有哲学「取不到就返回 null 优雅降级（不画）」处理。
import { parseBbox, unionBbox, getQuestionDisplayBox } from '../../../utils/questionBbox'
import { ossThumbUrl, ossPaperUrl } from '../../../utils/ossThumb'

const store = useReviewStore()
// 首开大图走 OSS 端 w_1280+webp+q80 出图（样本 427KB→113KB，首开 22 秒实锤后）；
// 定位框为 0-1000 归一化坐标，缩放不影响对位。非 OSS 原样返回。
const displayImageUrl = computed(() => ossPaperUrl(store.currentPageImage || ''))

// 已复核试卷折叠状态
const showReviewed = ref(false)

// bbox 绘制开关：坐标系必须与当前页图一致，否则宁可不画。
//   image 模式：题目坐标相对学生上传原图，可直接绘制。
//   paper 模式（错题重练）：题目行坐标属于【原始作业图】，与重练答卷图不是同一张图，
//     过去因此一律不画 —— 老师看不到任何定位框。现在判题管线会把对位时的
//     【答卷图坐标】存进 task.result.retryAlign（见 store.currentRetryAlignBoxes），
//     拿到就照画，拿不到（旧数据/未对位）仍然不画，绝不画错位框。
const showBbox = computed(() => {
  if (store.source === 'image') {
    // [2026-09-20] image 模式**只画后端实测框**（store.refinedBoxes，来自
    // POST /api/questions/task/:id/refine-boxes）。
    // 主 OCR 的 block_coordinates / text_bbox 是视觉模型照抄 prompt 里 schema 示例
    // （整页框 {x:0,y:0,w:1000,h:1000}）后平铺整页的产物 —— 实测同一页 8 题 y 等差恒 150、
    // height 全同，画出来就是「第 1 题的框落在第 2~5 题上」，即老师反馈的「蓝线框对不准」。
    // 按项目既有判据「宁可不出图，也不显示邻题的图」：量不到就一帧都不画，绝不拿占位框顶上。
    return Object.keys(store.refinedBoxes || {}).length > 0
  }
  // paper（错题重练）同口径：只画实测框。retryAlign是学生答案行位置，
  // 选择题答案在括号里整体偏移（2026-12-19晚实锤：第7题框住选择区选项行+
  // 栏目名、第9-11题页脚横条），当定位框画比无框更误导——量框中/失败
  // 就不画，前端自动重试，量到再画。
  return Object.keys(store.refinedBoxes || {}).length > 0
})

/** 定位框上的题号：重练卷显示学生卷面印的编号，老师才能与学生的作答对上 */
const overlayNumberLabel = computed(() => {
  const q = store.currentReviewQuestion
  return q?._paperLabel || String(store.currentReviewIndex + 1)
})

const containerRef = ref(null)
const imgRef = ref(null)

// 缩放状态
const zoom = ref(1)
const zoomStep = 0.15

// 平移状态
const panX = ref(0)
const panY = ref(0)
const isDragging = ref(false)
const dragStartX = ref(0)
const dragStartY = ref(0)
const dragPanX = ref(0)
const dragPanY = ref(0)

// 图片状态
const imgError = ref(false)
const imgLoaded = ref(false)
// 图片自动重试（2026-12-22实锤：首载等一分多钟失败、手动点重试数秒就好，
// 瞬时网络/冷启动问题不该留老师点）：失败或25秒没到达自动重试2次
// （3秒/8秒后），都失败才显示失败提示+手动重试。不改URL（签名地址
// 加参数会失效），同址重发与手动重试同口径。
const imgRetryCount = ref(0)
let imgRetryTimer = null
let imgWatchdogTimer = null
const clearImgTimers = () => {
  if (imgRetryTimer) { clearTimeout(imgRetryTimer); imgRetryTimer = null }
  if (imgWatchdogTimer) { clearTimeout(imgWatchdogTimer); imgWatchdogTimer = null }
}
// 图片自然尺寸（用于将归一化 0-1000 坐标换算为像素）
const imgLoadStartedAt = ref(Date.now())
const imgNow = ref(Date.now())
let imgTickTimer = null
const imgElapsedSec = computed(() => Math.max(0, Math.floor((imgNow.value - imgLoadStartedAt.value) / 1000)))
// 进卷即预取全部页图（2026-12-23 徐昊卷切第2页图 >30 秒不可看）：
// 此前只预取下一页定位框、不预取图片本身，翻页才现场下大图。
const prefetchedImageUrls = new Set()
const prefetchPageImages = () => {
  // 当前页图先到，其余页顺序预取，不与首图抢带宽（此前进卷全页并发预取）
  const urls = (store.currentPaperPages || [])
    .map(page => ossPaperUrl(page?.image_url || ''))
    .filter(url => url && url !== displayImageUrl.value && !prefetchedImageUrls.has(url))
  const next = () => {
    const url = urls.shift()
    if (!url) return
    prefetchedImageUrls.add(url)
    const im = new Image()
    im.decoding = 'async'
    im.onload = im.onerror = next
    im.src = url
  }
  next()
}
const imgNaturalW = ref(0)
const imgNaturalH = ref(0)
// img 实际渲染盒（onImgLoad 时量 offsetWidth/Height）：image-layer 显式
// 同步成这个尺寸，定位框百分比基准恒等于 img 渲染盒。旧口径 layer
// position:absolute 无显式宽高、靠收缩包裹 img——收缩包裹按规范受
// 包含块可用宽封顶、且 img 一旦被任何约束改了渲染尺寸 layer 就与
// img 脱钩，百分比基准偏小则框按比例上移、越靠页底越明显
// （2026-12-28 点验：单选 Q7 框底缺 C/D、Q8 框顶罩 Q7 C/D，
// 后端坐标 800..862/867..962 本身正确）。
const imgBoxW = ref(0)
const imgBoxH = ref(0)
const imgStyle = computed(() => ({
  visibility: imgLoaded.value ? 'visible' : 'hidden',
  ...(imgBoxW.value && imgBoxH.value
    ? { width: imgBoxW.value + 'px', height: imgBoxH.value + 'px' }
    : {})
}))
// img渲染盒持续同步：load时量到的尺寸可能被后续布局/缩放约束改掉，
// 只量一次会让定位框基准停在旧尺寸（03:33串行/窄条）。ResizeObserver
// 盯img实际盒，变了就同步；同值不写，防imgStyle回写触发循环。
const syncImgBox = () => {
  const el = imgRef.value
  if (!el || !el.offsetWidth || !el.offsetHeight) return
  if (imgBoxW.value !== el.offsetWidth) imgBoxW.value = el.offsetWidth
  if (imgBoxH.value !== el.offsetHeight) imgBoxH.value = el.offsetHeight
}
let imgResizeObserver = null
onMounted(() => { window.addEventListener('resize', syncImgBox) })
// img在选卷后才渲染，onMounted时可能还不存在，盯imgRef出现再观察
watch(imgRef, (el) => {
  imgResizeObserver?.disconnect()
  imgResizeObserver = null
  if (el && typeof ResizeObserver !== 'undefined') {
    imgResizeObserver = new ResizeObserver(syncImgBox)
    imgResizeObserver.observe(el)
  }
  syncImgBox()
})
onUnmounted(() => {
  imgResizeObserver?.disconnect()
  window.removeEventListener('resize', syncImgBox)
})

// ─── 工具函数 ─────────────────────────────────────────────
// parseBbox / unionBbox 已改为 import 共享实现（见文件顶部注释），此处不再各留一份。

/**
 * 定位框坐标：优先用 text_bbox ∪ image_bbox 的并集（更贴合题目实际范围），
 * 二者都缺时回退到 block_coordinates（AI 粗估的整体区域，常偏大/偏移）。
 */
const getDisplayBox = (q) => {
  if (!q) return null
  // [2026-09-20] 优先用【后端实测】的定位框。
  // 主 OCR 的 block_coordinates / text_bbox 是模型照抄 schema 示例平铺整页的产物
  // （实测同一页 8 题 y 等差恒 150、height 全同，第 1 题的框会画到第 2~5 题上），
  // 所以 image 模式下先看 store.refinedBoxes（来自
  // POST /api/questions/task/:id/refine-boxes，后端按页量一次并缓存）。
  const refined = store.refinedBoxes?.[q.id]
  if (refined) return refined
  // [2026-09-20] image 模式到此为止：该题没有实测框 → 返回 null（不画）。
  // 实测框是按页整批产出的 —— 段数与该页题数不符时**整页作废**（见
  // server/services/questionBoxMeasure.js 的 validateMeasureSegments），
  // 不存在"只缺个别题"的情形；走到这里只有两种可能：该页还没量完 / 量失败。
  // 此时任何回退（text_bbox ∪ image_bbox ∪ block_coordinates）都只会画出邻题的框，
  // 按项目既有判据「宁可不出图，也不显示邻题的图」—— 不如不画。
  if (store.source === 'image') return null
  // paper（重练）：**只认**判题对位时保存的【答卷图坐标系】框。
  // 题目行自身的坐标属于原作业图，画到答卷图上必然错位 —— 取不到就返回 null
  // 优雅降级（不画），绝不回退到 q 自己的坐标。
  // [2026-09-15 修复] 旧实现在对位记录存在但三个对位框全为 null 时会继续往下走，
  // 落到 q.text_bbox / q.block_coordinates → 在答卷图上画出原作业的错位框。
  // 而 matchedBy='none' 的题（图上没痕迹）恰好就是"记录在、框全 null"，
  // 且实测卷内 16/16 题都带原作业坐标 → 必然命中。现在提前返回，阻断这条回退。
  if (store.source === 'paper') {
    // 只认实测切段框（上方 refined 已查）；没量到/量失败返回 null 不画，
    // 绝不退回 retryAlign 答案行框冒充定位框（错位实锤见 showBbox 注释）。
    return null
  }
  // 非 paper：直接用共享实现，语义与原先本地写法逐字等价
  // （unionBbox(parseBbox(text_bbox), parseBbox(image_bbox)) || parseBbox(block_coordinates)）。
  return getQuestionDisplayBox(q)
}

/** 定位框样式：bbox 为归一化 0-1000 坐标，按百分比定位。
 *  百分比基准=image-layer 盒，layer 宽高由 onImgLoad 显式同步为
 *  img 实际渲染盒（imgBoxW/H），基准与图片恒一致，不靠收缩包裹、
 *  不靠自然尺寸换算（2026-12-28 点验 Q7/Q8 画面按比例上移项）。 */
const getOverlayStyle = (q) => {
  const bbox = getDisplayBox(q)
  if (!bbox) return { display: 'none' }
  const bx = bbox.left ?? bbox.x
  const bw = (bbox.right ?? bbox.x + bbox.width) - bx
  // 03:33点验：后端坐标Q8 870..962离C/D带859、期末Q7/Q8 660..680
  // 左右分开，画面却串行/窄条——百分比基准与img渲染盒脱钩时框按比例
  // 挪位。改按img实际渲染盒像素定位，基准就是图片本身，不经layer百分比。
  if (imgBoxW.value && imgBoxH.value) {
    return {
      left: (bx / 1000 * imgBoxW.value) + 'px',
      top: (bbox.y / 1000 * imgBoxH.value) + 'px',
      width: (bw / 1000 * imgBoxW.value) + 'px',
      height: (bbox.height / 1000 * imgBoxH.value) + 'px'
    }
  }
  return {
    left: (bx / 10) + '%',
    top: (bbox.y / 10) + '%',
    width: (bw / 10) + '%',
    height: (bbox.height / 10) + '%'
  }
}

/**
 * 切题定位：保持当前 zoom（fitToContainer 或用户手动设置）不变，
 * 只调整 panX/panY，让 bbox 中心在容器中央可见。
 *
 * 设计原则：用户明确要求"我只要框换位置，我手动可以放大"。
 * 切题时自动改 zoom 会让图片跳来跳去、用户失去方向感，因此 zoom 由用户掌控。
 *
 * 算法：使用当前的 z（即 fitToContainer 的初始 zoom），计算让 bbox 中心对齐容器中心的 pan。
 *   - 图片比容器宽/高：自由调整 panX/panY 让 bbox 中心到中央；
 *   - 图片比容器窄/矮：图片居中（panX = (cw - imgW) / 2），不强行平移。
 *   - 边界夹紧到图片偏移范围，避免图片被推出容器。
 *   - 当 bbox 居中数学不可能（bbox 靠近图片边缘时，图片已无足够余量），
 *     退而求其次让 bbox 完整可见（在屏内），不强求精确中央。
 */
const jumpToBbox = (q) => {
  const bbox = getDisplayBox(q)
  if (!bbox) return false
  if (!containerRef.value) return false
  const nW = imgNaturalW.value, nH = imgNaturalH.value
  if (!nW || !nH) return false
  const cw = containerRef.value.clientWidth
  const ch = containerRef.value.clientHeight
  if (!cw || !ch) return false

  // 归一化坐标 → 像素坐标（bbox 是相对原图的 0-1000 坐标）
  const bboxLeft = ((bbox.left ?? bbox.x) / 1000) * nW
  const bboxTop = (bbox.y / 1000) * nH
  const bboxRight = (((bbox.right ?? bbox.x + bbox.width)) / 1000) * nW
  const bboxBottom = ((bbox.y + bbox.height) / 1000) * nH
  const bboxCenterX = (bboxLeft + bboxRight) / 2
  const bboxCenterY = (bboxTop + bboxBottom) / 2

  // 保持 zoom 不变（fitToContainer 初始值 / 用户手动值）
  const z = zoom.value
  const imgW = nW * z
  const imgH = nH * z

  // X 轴：图片比容器宽 → 自由调整让 bbox 中心到容器中央；图片比容器窄 → 居中显示
  let newPanX
  if (imgW > cw) {
    const targetPanX = cw / 2 - bboxCenterX * z
    newPanX = Math.min(0, Math.max(cw - imgW, targetPanX))
  } else {
    newPanX = (cw - imgW) / 2
  }

  // Y 轴同理
  let newPanY
  if (imgH > ch) {
    const targetPanY = ch / 2 - bboxCenterY * z
    newPanY = Math.min(0, Math.max(ch - imgH, targetPanY))
  } else {
    newPanY = (ch - imgH) / 2
  }

  panX.value = newPanX
  panY.value = newPanY
  return true
}

/** 图片图层样式：scale 前先 translate，保持拖拽在屏幕坐标空间；
 *  宽高显式等于 img 渲染盒，定位框百分比基准恒等于图片本身 */
const imageLayerStyle = computed(() => ({
  transform: `translate(${panX.value}px, ${panY.value}px) scale(${zoom.value})`,
  transformOrigin: '0 0',
  cursor: isDragging.value ? 'grabbing' : 'grab',
  ...(imgBoxW.value && imgBoxH.value
    ? { width: imgBoxW.value + 'px', height: imgBoxH.value + 'px' }
    : {})
}))

// ─── 图片事件 ─────────────────────────────────────────────

const onImgLoad = () => {
  clearImgTimers()
  imgRetryCount.value = 0
  imgError.value = false
  imgLoaded.value = true
  if (imgRef.value) {
    imgNaturalW.value = imgRef.value.naturalWidth || 0
    imgNaturalH.value = imgRef.value.naturalHeight || 0
    // 量 img 实际渲染盒同步给 layer（切图时已清零，此刻 img 是自然
    // 布局量到的真实渲染尺寸）；量不到退自然尺寸，不留旧图尺寸。
    imgBoxW.value = imgRef.value.offsetWidth || imgNaturalW.value
    imgBoxH.value = imgRef.value.offsetHeight || imgNaturalH.value
  }
  fitToContainer()
  prefetchPageImages()
  // 图片就绪后，若当前已选中题目，滚到该题 bbox 中心（首屏 / 切页都生效）
  if (store.currentReviewQuestion) {
    nextTick(() => jumpToBbox(store.currentReviewQuestion))
  }
}

/** 自适应：将试卷完整显示在容器内 */
const fitToContainer = () => {
  if (!containerRef.value || !imgRef.value) return
  const cw = containerRef.value.clientWidth
  const ch = containerRef.value.clientHeight
  const iw = imgRef.value.naturalWidth
  const ih = imgRef.value.naturalHeight
  if (!cw || !ch || !iw || !ih) return

  const pad = 0.92
  const scaleX = (cw * pad) / iw
  const scaleY = (ch * pad) / ih
  zoom.value = Math.min(scaleX, scaleY, 1)

  panX.value = (cw - iw * zoom.value) / 2
  panY.value = (ch - ih * zoom.value) / 2
}

const startImgWatchdog = (url) => {
  if (imgWatchdogTimer) clearTimeout(imgWatchdogTimer)
  // 20 秒内不打断在途下载：12 秒看门狗同址重发会把下到一半的图清零重下
  // （首开 22 秒≈12 秒重启+重下实锤）。真卡死 20 秒后才重试。
  imgWatchdogTimer = setTimeout(() => {
    if (!imgLoaded.value && store.currentPageImage === url) scheduleImgRetry()
  }, 20000)
}

const scheduleImgRetry = () => {
  const url = store.currentPageImage
  if (!url) return
  if (imgRetryCount.value >= 2) {
    imgError.value = true
    imgLoaded.value = false
    return
  }
  imgRetryCount.value += 1
  imgError.value = false
  imgLoaded.value = false
  if (imgRetryTimer) clearTimeout(imgRetryTimer)
  imgRetryTimer = setTimeout(() => {
    if (store.currentPageImage !== url || imgLoaded.value) return
    if (imgRef.value) imgRef.value.src = displayImageUrl.value
    startImgWatchdog(url)
  }, imgRetryCount.value === 1 ? 1000 : 3000)
}

const onImgError = () => {
  imgLoaded.value = false
  scheduleImgRetry()
}

const retryLoad = () => {
  // 无图时不要把 src 设成空串 —— 空串会再次触发 @error，空态提示会闪回「加载失败」
  if (!store.currentPageImage) return
  clearImgTimers()
  imgRetryCount.value = 0
  imgError.value = false
  imgLoaded.value = false
  if (imgRef.value) {
    imgRef.value.src = displayImageUrl.value
  }
  startImgWatchdog(store.currentPageImage)
}

// 无图空态文案：按场景说人话，别让老师以为是故障
const emptyImageTitle = computed(() =>
  store.source === 'paper' ? '这份重练卷还没有学生答卷' : '还没有可显示的图片'
)
const emptyImageHint = computed(() =>
  store.source === 'paper'
    ? '学生扫码提交答卷并完成 AI 批改后，这里会显示答卷原图'
    : '任务图片缺失或尚未上传'
)

// ─── 多页切换 ─────────────────────────────────────────────
const prevPage = () => store.setPageIndex(store.currentPageIndex - 1)
const nextPage = () => store.setPageIndex(store.currentPageIndex + 1)

// 切换页图后重置自适应（等图片自然尺寸更新由 onImgLoad 处理，这里兜底）
watch(() => store.currentPageImage, (url) => {
  imgError.value = false
  imgLoaded.value = false // 新图未到达前藏旧图与框，防上一卷图配本卷框
  // 清旧图渲染盒/自然尺寸：新图 load 时重新量，防 layer 百分比基准与
  // jumpToBbox 残留上一张图的尺寸把框按比例挪位
  imgBoxW.value = 0
  imgBoxH.value = 0
  imgNaturalW.value = 0
  imgNaturalH.value = 0
  // 切到同 URL 图片时 src 不变、load 不重发，清尺寸后须靠 complete
  // 兜底重测，否则图与框被 imgLoaded=false 藏死
  if (url) nextTick(() => {
    if (store.currentPageImage === url && imgRef.value?.complete && imgRef.value.naturalWidth) onImgLoad()
  })
  clearImgTimers()
  imgRetryCount.value = 0
  imgLoadStartedAt.value = Date.now()
  imgNow.value = Date.now()
  if (imgTickTimer) clearInterval(imgTickTimer)
  imgTickTimer = setInterval(() => { imgNow.value = Date.now(); if (imgLoaded.value) { clearInterval(imgTickTimer); imgTickTimer = null } }, 1000)
  if (url) startImgWatchdog(url)
}, { immediate: true })

// 切换选中题目 → 自动滚动：让 bbox 中心到容器中央
// 依赖 currentReviewQuestion 引用变化（store.jumpToQuestion 改 index 即触发）
watch(() => store.currentReviewQuestion, async (q) => {
  if (!q) return
  // 若图片还没就绪（首次进入 / 切页），等下一帧；onImgLoad 还会再 jump 一次兜底
  if (!imgNaturalW.value || !imgNaturalH.value) {
    await nextTick()
    if (!imgNaturalW.value || !imgNaturalH.value) return
  }
  jumpToBbox(q)
})

// 实测框到达后补一次自动滚动。
// 切题瞬间 ensureRefinedBoxes 已把 refinedBoxes 清空并置 refineStatus='loading'，
// 上面那个 watch 里 jumpToBbox 拿不到框 → 直接 return false，不补这一次就永远不会
// 滚到该题（老师看到的是"框有了但视野还停在上一题"）。
watch(() => store.refineStatus, (s) => {
  if (s !== 'done') return
  const q = store.currentReviewQuestion
  if (q) nextTick(() => jumpToBbox(q))
})

// 量框状态秒数（2026-12-21）：生成中/等重试时每秒刷新「已等 N 秒/约 N 秒后重试」
const refineNow = ref(Date.now())
let refineTickTimer = null
const refineElapsedSec = computed(() =>
  store.refineStartedAt ? Math.max(0, Math.floor((refineNow.value - store.refineStartedAt) / 1000)) : 0)
const refineRetryInSec = computed(() =>
  store.refineNextRetryAt ? Math.max(0, Math.ceil((store.refineNextRetryAt - refineNow.value) / 1000)) : 0)
watch(() => [store.refineStatus, store.refineNextRetryAt], () => {
  const active = store.refineStatus === 'loading' || (store.refineStatus === 'error' && store.refineNextRetryAt)
  if (active && !refineTickTimer) {
    refineNow.value = Date.now()
    refineTickTimer = setInterval(() => { refineNow.value = Date.now() }, 1000)
  } else if (!active && refineTickTimer) {
    clearInterval(refineTickTimer)
    refineTickTimer = null
  }
}, { immediate: true })
onUnmounted(() => { if (refineTickTimer) clearInterval(refineTickTimer); if (imgTickTimer) clearInterval(imgTickTimer); clearImgTimers() })

// ─── 缩放控制 ─────────────────────────────────────────────

const zoomIn = () => {
  zoom.value = Math.min(5, +(zoom.value + zoomStep).toFixed(2))
}

const zoomOut = () => {
  zoom.value = Math.max(0.2, +(zoom.value - zoomStep).toFixed(2))
}



/** 滚轮缩放：以光标所在位置为中心 */
const onWheel = (e) => {
  if (!containerRef.value) return
  const rect = containerRef.value.getBoundingClientRect()
  const mx = e.clientX - rect.left
  const my = e.clientY - rect.top

  const oldZoom = zoom.value
  const delta = e.deltaY > 0 ? -zoomStep : zoomStep
  const newZoom = Math.max(0.2, Math.min(5, +(oldZoom + delta).toFixed(2)))
  if (newZoom === oldZoom) return

  const ratio = newZoom / oldZoom
  panX.value = mx - ratio * (mx - panX.value)
  panY.value = my - ratio * (my - panY.value)
  zoom.value = newZoom
}

// ─── 拖拽平移 ─────────────────────────────────────────────

const onMouseDown = (e) => {
  // 仅左键，且不点在 overlay 上（overlay 有 stopPropagation）
  if (e.button !== 0) return
  // 如果点在 缩放控件 上，不启动拖拽
  if (e.target.closest('.zoom-controls')) return
  isDragging.value = true
  dragStartX.value = e.clientX
  dragStartY.value = e.clientY
  dragPanX.value = panX.value
  dragPanY.value = panY.value
}

const onMouseMove = (e) => {
  if (!isDragging.value) return
  const dx = e.clientX - dragStartX.value
  const dy = e.clientY - dragStartY.value
  panX.value = dragPanX.value + dx
  panY.value = dragPanY.value + dy
}

const onMouseUp = () => {
  isDragging.value = false
}

/** 切换到其他待复核试卷 */
const switchToTask = async (task) => {
  if (!task || task.id === store.currentTask?.id) return
  await store.selectTask(task)
  fitToContainer()
}

/** 切换到同一份练习卷的其他页图 */
const switchToPage = (page) => {
  // otherPendingPages 来自 store.currentPaperPages（含单行 task 内 images 多页展开），
  // 必须在同一份列表里找索引；_pageTasks 是原始 task 行，找不到展开页 id。
  if (!store.currentPaperPages?.length) return
  const actualIndex = store.currentPaperPages.findIndex(p => p.id === page.id)
  if (actualIndex >= 0) {
    store.setPageIndex(actualIndex)
  }
}


</script>

<style scoped>
.paper-viewer {
  display: flex;
  flex-direction: column;
  flex: 1;
  min-width: 0;
  height: 100%;
  background: var(--wb-bg-hover);
  position: relative;
  overflow: hidden;
}

/* ── 查看器容器 ── */
.viewer-container {
  flex: 1;
  position: relative;
  overflow: hidden;
  background-color: #e8ebf0;
  background-image:
    radial-gradient(circle, #d0d5dd 1.2px, transparent 1.2px);
  background-size: 24px 24px;
}

.image-layer {
  position: absolute;
  top: 0;
  left: 0;
  transform-origin: 0 0;
  will-change: transform;
}

.paper-image {
  display: block;
  max-width: none;
  user-select: none;
  -webkit-user-drag: none;
  pointer-events: none;
}

/* ── 题目定位框 ── */
.question-overlay {
  box-sizing: border-box; /* 边框计入坐标框内，画面边缘与后端坐标一致不外溢串行 */
  position: absolute;
  border-radius: var(--wb-radius-xs);
  cursor: pointer;
  transition: border-color 0.2s, background 0.2s;
  pointer-events: auto;
  z-index: 2;
  overflow: visible;
}

.overlay-current {
  border: 2.5px solid var(--wb-primary);
  background: rgba(99, 102, 241, 0.10);
  box-shadow: inset 0 0 0 1.5px rgba(99, 102, 241, 0.25), inset 0 0 12px rgba(99, 102, 241, 0.15); /* 阴影向内，免画面框比坐标大一圈罩邻行 */
  z-index: 3;
}

.overlay-confirmed {
  border: 2px solid var(--wb-success);
  background: rgba(103, 194, 58, 0.07);
}

.overlay-unconfirmed {
  border: 2px dashed var(--wb-warning);
  background: rgba(230, 162, 60, 0.04);
}

.overlay-low-confidence {
  animation: pulse-warn 2s ease-in-out infinite;
}

@keyframes pulse-warn {
  0%, 100% { border-color: var(--wb-warning); opacity: 0.9; }
  50% { border-color: var(--wb-danger); opacity: 0.6; }
}

.overlay-number {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  background: rgba(0, 0, 0, 0.55);
  color: #fff;
  font-size: 11px;
  font-weight: 600;
  padding: 1px 7px 1px 6px;
  border-radius: var(--wb-radius-xs);
  line-height: 1.6;
  margin: 3px;
}

.overlay-current .overlay-number {
  background: var(--wb-primary);
}

.overlay-icon {
  font-size: 10px;
  font-weight: 700;
  line-height: 1;
}

.overlay-icon.correct {
  color: var(--wb-success);
}

.overlay-icon.wrong {
  color: var(--wb-danger);
}

/* 未作答：中性灰，不是红叉（2026-11-05 重练卷空题口径） */
.overlay-icon.blank {
  color: var(--wb-text-muted, #94a3b8);
  font-size: 9px;
}

/* ── 缩放控制 ── */
.zoom-controls {
  position: absolute;
  bottom: 16px;
  right: 16px;
  display: flex;
  align-items: center;
  gap: 6px;
  background: rgba(255, 255, 255, 0.92);
  padding: 6px 12px;
  border-radius: var(--wb-radius-sm);
  box-shadow: var(--wb-shadow-md);
  z-index: 10;
}

.zoom-value {
  font-size: 13px;
  color: var(--wb-text-secondary);
  min-width: 48px;
  text-align: center;
  font-variant-numeric: tabular-nums;
}

/* ── 拖拽提示 ── */
.drag-hint {
  position: absolute;
  bottom: 56px;
  left: 50%;
  transform: translateX(-50%);
  font-size: 11px;
  color: var(--wb-text-tertiary);
  background: rgba(255, 255, 255, 0.85);
  padding: 3px 12px;
  border-radius: var(--wb-radius-sm);
  pointer-events: none;
  white-space: nowrap;
  z-index: 9;
}

/* ── 图片加载失败 ── */
.img-error-overlay {
  position: absolute;
  inset: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 8px;
  background: rgba(255, 255, 255, 0.85);
  color: var(--wb-text-tertiary);
  font-size: 14px;
  z-index: 5;
}

/* ── 暂无页图（不是故障，是这份卷还没有可显示的图）── */
.img-empty-overlay {
  position: absolute;
  inset: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 6px;
  padding: 24px;
  text-align: center;
  background: rgba(255, 255, 255, 0.6);
  z-index: 5;
}
.img-empty-overlay strong {
  font-size: 15px;
  font-weight: 600;
  color: var(--wb-text-secondary);
}
.img-empty-overlay span {
  font-size: 12px;
  color: var(--wb-text-tertiary);
}

/* ── 页码条 ── */
.page-bar {
  display: flex;
  align-items: center;
  justify-content: center;
  flex-wrap: wrap;
  min-height: 40px;
  padding: 4px 8px;
  box-sizing: border-box;
  background: #fff;
  border-top: 1px solid var(--wb-border);
  flex-shrink: 0;
}

.page-indicator {
  font-size: 13px;
  color: var(--wb-text-tertiary);
  white-space: nowrap;
  flex-shrink: 0;
}

.bbox-hint {
  margin-left: 10px;
  font-size: 12px;
  line-height: 1.5;
  color: var(--wb-warning);
  /* 失败原因常是长句（部分框未修回：题1…；题2…）：允许换行占满剩余宽，
     不再把「第1/2页」挤成竖排、末尾截断看不全（2026-12-24 实测）。 */
  flex: 1 1 240px;
  min-width: 0;
  overflow-wrap: anywhere;
}
.bbox-hint-loading {
  color: var(--wb-text-secondary, #909399);
}

/* ── 待复核试卷缩略图 ── */
.pending-thumbnails {
  flex-shrink: 0;
  background: #fff;
  border-top: 1px solid var(--wb-border);
  padding: 8px 12px;
}

.thumbnails-header {
  font-size: 12px;
  font-weight: 600;
  color: var(--wb-text-tertiary);
  margin-bottom: 8px;
}

.thumbnails-scroll {
  display: flex;
  gap: 10px;
  overflow-x: auto;
  padding-bottom: 4px;
}

.thumbnail-card {
  flex-shrink: 0;
  width: 120px;
  cursor: pointer;
  border-radius: var(--wb-radius-xs);
  overflow: hidden;
  transition: transform 0.2s, box-shadow 0.2s;
  border: 1px solid var(--wb-border);
}

.thumbnail-card:hover {
  transform: translateY(-2px);
  box-shadow: var(--wb-shadow-md);
}

.thumbnail-img-wrap {
  position: relative;
  width: 120px;
  height: 80px;
  overflow: hidden;
  background: var(--wb-bg);
}

.thumbnail-img {
  width: 100%;
  height: 100%;
  object-fit: cover;
}

.thumbnail-overlay {
  position: absolute;
  inset: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 4px;
  background: rgba(0, 0, 0, 0.45);
  color: #fff;
  font-size: 12px;
  opacity: 0;
  transition: opacity 0.2s;
}

.thumbnail-card:hover .thumbnail-overlay {
  opacity: 1;
}

.thumbnail-name {
  display: block;
  padding: 4px 6px;
  font-size: 11px;
  color: var(--wb-text-secondary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

/* ── 已复核试卷缩略图（可折叠） ── */
.reviewed-thumbnails {
  flex-shrink: 0;
  background: var(--wb-bg-hover);
  border-top: 1px dashed var(--wb-border);
  padding: 6px 12px;
}

.toggle-header {
  cursor: pointer;
  user-select: none;
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 4px 0;
  color: var(--wb-text-tertiary);
}

.toggle-header:hover {
  color: var(--wb-text-secondary);
}

.toggle-arrow {
  font-size: 12px;
  transition: transform 0.2s;
}

.toggle-arrow.expanded {
  transform: rotate(90deg);
}

.thumbnail-card.reviewed {
  opacity: 0.75;
}

.thumbnail-card.reviewed:hover {
  opacity: 1;
}

/* 「自动复核」角标：系统批改完自己过掉的卷 */
.auto-review-badge {
  position: absolute;
  top: 4px;
  left: 4px;
  z-index: 2;
  padding: 1px 5px;
  border-radius: 3px;
  background: rgba(64, 158, 255, 0.92);
  color: #fff;
  font-size: 10px;
  line-height: 16px;
  white-space: nowrap;
  pointer-events: none;
}

@media (max-width: 760px) {
  .paper-viewer { flex: 0 0 auto; height: 36vh; min-height: 250px; width: 100%; }
  .zoom-controls button, .page-bar button { min-width: 44px; min-height: 44px; }
}


@media (max-width: 760px) {
  .zoom-controls { transform: scale(.82); transform-origin: bottom right; }
  .page-bar { padding: 4px 8px; font-size: 12px; }
}

</style>
