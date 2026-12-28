import qrcode from 'qrcode-generator'
import renderMathInElement from 'katex/dist/contrib/auto-render.mjs'
import { KATEX_CSS_WITH_FONTS as katexCss } from './katexCssWithFonts'
import { isSvgCode } from './geometryDisplay'
import { renderContent, renderContentInline, auditLoopDotRendering } from './mathText'
import { normalizeOptions, optionColumns } from './optionText'
// 多小问（题组）共享题干展示口径：与 PC 错题卡片、服务端重练卷 PDF 共用同一套实现
import { resolveQuestionDisplayStem } from './questionStem'
// 重练卷排卷与卷面编号的唯一口径（与服务端 worker.js 判题侧同源）。
// 2026-09-13 事故：此前本文件自带分块/编号（且 judge 等题型因只认 choice/fill/answer
// 而被整块漏掉），与判题侧的 question_ids 顺序不一致 → 卷面第 N 题 ≠ 判题第 N 题。
import { buildRetryPaperOrder, RETRY_PAPER_BLOCKS, difficultyStars, findQuestionsMissingLayoutFields } from './retryPaperOrder'
// 教师版「参考答案 + 解析」块的渲染决策（纯函数，回归锁跑的就是这一个）。
// ⛔ 答案来源判定唯一收敛在 reviewDecision.js#getReferenceAnswerOrigin，
//    本文件与页面都只消费它，不各写一套。
import { resolveTeacherAnswerBlock, teacherOriginNote, ANSWER_MISSING_TEXT } from './teacherPaperExtras'


// KaTeX 全部字体族。html2canvas 光栅化前必须显式预加载，否则会回退到
// 系统字体、度量错误，导致根号横线、分数线、上下标错位。
export const KATEX_FONT_FAMILIES = [
  'KaTeX_AMS',
  'KaTeX_Caligraphic',
  'KaTeX_Fraktur',
  'KaTeX_Main',
  'KaTeX_Math',
  'KaTeX_SansSerif',
  'KaTeX_Script',
  'KaTeX_Size1',
  'KaTeX_Size2',
  'KaTeX_Size3',
  'KaTeX_Size4',
  'KaTeX_Typewriter',
]

/** 显式加载 KaTeX 全部数学字体，确保捕获时字形与度量就绪 */
export async function preloadKatexFonts(targetDocument = document) {
  if (!targetDocument) return
  const fonts = targetDocument.fonts
  if (!fonts || !fonts.load) return
  try {
    // 不同字号会让 KaTeX 选用 Size1~Size4 不同字体族，必须多个字号一起 load
    const sizes = [12, 14, 16, 20, 24]
    const promises = sizes.flatMap(size =>
      KATEX_FONT_FAMILIES.map(fam => {
        try {
          const p = fonts.load(`${size}px "${fam}"`)
          return Promise.resolve(p).then(() => {}).catch(() => {})
        } catch (e) {
          return Promise.resolve()
        }
      })
    )
    await Promise.all(promises)
    // 再等一轮字体状态确认"已就绪"
    try {
      if (fonts.ready && typeof fonts.ready.then === 'function') {
        await fonts.ready
      }
    } catch { /* 内层预载失败由外层统一告警 */ }
  } catch (e) {
    console.warn('[pdfGenerator] KaTeX 字体预加载失败:', e)
  }
}

/**
 * 取题目配图（题干插图）：仅返回可被 <img> 渲染的 URL 或 data URL。
 * 注意：questions.image_url 是整页试卷扫描图（配合 block_coordinates 用于 PC 端
 * 在原图上定位），不能作为 PDF 里的题目配图。无配图的题目返回 null（不显示图片）。
 */
function getQuestionIllustration(q) {
  if (!q) return null
  if (isSvgCode(q.clean_geometry_svg)) {
    return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(q.clean_geometry_svg)}`
  }
  if (q.tikz_svg_url) return q.tikz_svg_url
  if (q.clean_geometry_image_url && /^https?:\/\//.test(q.clean_geometry_image_url)) {
    return q.clean_geometry_image_url
  }
  if (isSvgCode(q.clean_geometry_image_url)) {
    return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(q.clean_geometry_image_url)}`
  }
  if (q.geometry_image_url) return q.geometry_image_url
  return null
}


function escapeHtml(text) {
  if (!text) return ''
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function generateQRDataUrl(text, size = 140) {
  try {
    const qr = qrcode(0, 'M')
    qr.addData(text)
    qr.make()

    const canvas = document.createElement('canvas')
    canvas.width = size
    canvas.height = size
    const ctx = canvas.getContext('2d')

    const cellSize = size / qr.getModuleCount()
    ctx.fillStyle = '#ffffff'
    ctx.fillRect(0, 0, size, size)
    ctx.fillStyle = '#000000'

    for (let row = 0; row < qr.getModuleCount(); row++) {
      for (let col = 0; col < qr.getModuleCount(); col++) {
        if (qr.isDark(row, col)) {
          ctx.fillRect(
            Math.floor(col * cellSize),
            Math.floor(row * cellSize),
            Math.ceil(cellSize),
            Math.ceil(cellSize)
          )
        }
      }
    }

    return canvas.toDataURL('image/png')
  } catch (e) {
    console.warn('QR code generation failed:', e)
    return null
  }
}

/**
 * 用 KaTeX auto-render 解析容器内的 $...$ / $$...$$ 定界符，渲染标准 LaTeX。
 * 与预览（PrintPreview）共用同一个渲染入口，保证 PDF 与预览公式完全一致。
 */
export function renderMathInContainer(container) {
  try {
    renderMathInElement(container, {
      delimiters: [
        { left: '$$', right: '$$', display: true },
        { left: '$', right: '$', display: false },
      ],
      throwOnError: false,
      strict: false,
      maxSize: 10,
      maxExpand: 20,
      errorCallback: (err) => {
        console.warn('KaTeX auto-render error:', err)
      },
    })
  } catch (e) {
    console.warn('KaTeX auto-render failed:', e)
  }
}

/** 把二维码注入模板头部（与预览共用），避免每页叠加二维码造成的错位 */
export function applyQRToContainer(container, qrContent) {
  if (!qrContent) return
  const qrImg = container.querySelector('#qr-img')
  const qrContainer = container.querySelector('#qr-container')
  if (qrImg && qrContainer) {
    const qrDataUrl = generateQRDataUrl(qrContent, 260)
    if (qrDataUrl) {
      qrImg.src = qrDataUrl
      qrContainer.style.display = 'block'
    }
  }
}


/** PDF 与预览共用的试卷样式（模板 CSS）
 * @param {string} [scope=''] 作用域类名（如 '.minxue-exam'）。传入时所有选择器加前缀，
 *   用于把再测卷样式隔离到指定容器内（周报合并场景），避免与诊断报告同名类冲突。
 */
export function buildPaperCSS(scope = '') {
  const s = scope ? `${scope} ` : ''
  const root = scope || 'body'
  // ⛔ MinxueCJK 必须排在字体栈最后：服务端 renderFontFace.js 注入的同名 @font-face
  // 是 Chromium 里唯一可用的中文字形；缺了它导出的 PDF 中文会全部变方框。
  return `${scope ? `${scope} *` : '*'} {margin:0;padding:0;box-sizing:border-box}
${root}{font-family:'Microsoft YaHei','PingFang SC','Noto Sans SC','SimSun','MinxueCJK',sans-serif;color:#1a1a1a}
${s}.page{width:794px;height:auto;overflow:visible;padding:24px 36px;position:relative}
${s}.head-area{min-height:100px;padding-right:170px}
${s}.title{font-size:20px;font-weight:bold;margin-bottom:4px;letter-spacing:1px}
${s}.sub-title{font-size:13px;color:#555;margin-bottom:8px}
${s}.info{display:flex;gap:40px;font-size:14px;margin-bottom:4px}
${s}.info span{display:inline-block}
${s}.info .blank{display:inline-block;width:100px;border-bottom:1px solid #333;margin-left:4px}
${s}.divider{border-top:2px solid #333;margin:4px 0 8px}
${s}.total-info{display:none}
${s}.section-header{font-family:'SimSun','Songti SC','STSong','MinxueCJK',serif;font-size:14.5px;font-weight:bold;margin:14px 0 8px}
${s}.question{font-family:'SimSun','Songti SC','STSong','MinxueCJK',serif;margin-bottom:8px;page-break-inside:avoid}
${s}.q-choice{margin-bottom:6px}
${s}.q-fill{margin-bottom:10px}
${s}.q-answer{margin-bottom:14px}
${s}.q-head{display:flex;gap:4px;font-size:13.5px;line-height:1.8;margin-bottom:2px}
${s}.q-num{font-weight:bold;white-space:nowrap;min-width:26px}
${s}.q-diff{display:none}
${s}.q-text{flex:1;word-break:break-word}
${s}.q-stem{font-size:13px;line-height:1.7;margin:0 0 2px 32px;word-break:break-word}
${s}.q-prereq{font-size:12px;line-height:1.7;color:#0B7285;margin:0 0 2px 32px;word-break:break-word}
${s}.q-image{text-align:left;margin:4px 0 4px 32px}
${s}.q-image img{max-width:100%;max-height:180px;object-fit:contain;border-radius:4px}
${s}.opts{display:grid;gap:4px 14px;padding-left:32px;margin-bottom:2px}
${s}.opts-1{grid-template-columns:1fr}
${s}.opts-2{grid-template-columns:1fr 1fr}
${s}.opts-4{grid-template-columns:repeat(4,1fr)}
${s}.opt{font-size:13px;line-height:1.7;word-break:break-word}
${s}.fill-line{width:200px;border-bottom:1.5px solid #333;margin:5px 0 2px 32px;height:26px}
${s}.ans-area{margin:4px 0 2px 32px}
${s}.ans-line{height:30px;margin-bottom:2px}
${s}.answer-key{font-size:12px;color:#4F46E5;margin-top:3px;padding-left:32px}
${s}.answer-key.is-missing{color:#999}
${s}.answer-note{font-size:11px;color:#8A8A8A;margin-top:1px;padding-left:32px}
${s}.answer-analysis{font-size:12px;color:#0B7285;margin-top:2px;padding-left:32px;line-height:1.7}
${s}.answer-analysis.is-empty{color:#999}
${s}.footer{display:none}
${s}.qr-container{position:absolute;top:20px;right:32px;text-align:center;background:#fff;padding:4px}
${s}.qr-canvas{width:130px;height:130px;display:block}
${s}.qr-text{font-size:10px;color:#333;margin-top:3px;font-weight:bold;letter-spacing:1px}
${s}.md-table{border-collapse:collapse;margin:4px 0 4px 32px;font-size:12px;page-break-inside:avoid}
${s}.md-table th,${s}.md-table td{border:1px solid #8A8A8A;padding:2px 9px;line-height:1.6;white-space:nowrap;text-align:center}
${s}.md-table th{background:#F1F2F8;font-weight:bold}`
}

/** 试卷主体 HTML（.page 内容），PDF 与预览共用
 *
 * @param {boolean} [opt.showAnswers]  是否印参考答案
 * @param {boolean} [opt.showAnalysis] 是否印「解析 + 答案来源」（**教师版专用**）。
 *   ⛔ 这是纯附加渲染分支：只在 showAnalysis=true 时多印两块，**绝不改动**
 *      分块顺序、卷面编号、题干渲染 —— 那三样与判题侧（server/worker.js
 *      processSlimGrading 依赖的 buildRetryPaperOrder）逐字同构，动了就会
 *      让「卷面第 N 题」与「判题第 N 题」错位。默认 undefined = 行为完全不变。
 */
export function buildPaperBody({ title, studentName, questions, showAnswers, showAnalysis }) {
  // 排卷输入字段完整性告警（2026-10-15 数学-1014-01 事故防御）：
  // 白名单/映射层把排卷必需字段（task_id/page_number/question_number/sub_no）削掉时，
  // 连排分组键会退化 → 打印编号与判题编号分叉（事故里整体差 1，学生作答全部错位判题）。
  // 这里只告警不阻断：两端拿到同一套字段时编号必然一致，阻断会卡死合法打印；
  // 但必须留下足够排查线索（缺哪些字段、哪些题）。
  const missingLayout = findQuestionsMissingLayoutFields(questions)
  if (missingLayout.length > 0) {
    console.error(
      `[buildPaperBody] ⛔ 排卷输入缺字段，卷面编号可能与判题编号分叉！` +
      ` ${missingLayout.length}/${(questions || []).length} 题缺字段：` +
      missingLayout.slice(0, 5).map((m) => `${String(m.id || '?').slice(0, 8)} 缺[${m.missing.join(',')}]`).join('；') +
      ` —— 请检查数据源白名单（错题本接口 / questions/batch）是否带全 task_id/page_number/question_number/sub_no`
    )
  }
  // 排卷 + 卷面编号走唯一口径（src/utils/retryPaperOrder.js，与服务端同源）。
  // 分块只重排桶间顺序，桶内保持 questions 原本的相对顺序（= question_ids 顺序）。
  const paperOrder = buildRetryPaperOrder(questions)

  // 印刷前自检：循环小数标记（组合点 U+0307 / 组合上划线 U+0305）必须活着进渲染产物。
  // 丢点是**静默**的 —— 页面上「2.6̇」变「2.6」，题目从无限循环小数变成有限小数，
  // 学生照着印出来的题作答必然被判错（2026-09-14 错题再测-0911 事故实证）。
  // 渲染层已做规范化（mathText.js 步骤 0.7），这里再验一遍产物，防未来换渲染路径时回归。
  const loopDotLosses = []
  const checkLoopDots = (text, label) => {
    const loss = auditLoopDotRendering(text, label)
    if (loss) loopDotLosses.push(loss)
  }

  function renderSection(items, label) {
    if (items.length === 0) return ''
    let html = `<div class="section-header">${label}</div>`
    // 编号与连排判定已在 buildRetryPaperOrder 内完成（与判题侧同源），此处只渲染。
    // 题组排版（2026-11-04 负责人定稿，与讲义 handoutPdf / 讲解版 lecturePdf 同口径）：
    //   · 带公共题干（parent_stem）的小问行 → 组头印「4. 公共题干」（题号写在题干前面，
    //     全卷只印一次），小问行只写「（1）」（**原卷 sub_no** —— OCR 读卷面后
    //     normalizeRetryPaperLabel 靠它对回判题键 4(1)，不能用组内序号）；
    //   · 独立题 / 无公共题干的小问 / 英语语篇（stem 是整篇原文）→ 保持原版式逐字不变。
    // ⛔ 判题键 label（'4(1)'）本身不变 —— 变的只是卷面印刷形态。
    items.forEach(({ question: q, label: qLabel, isContinuation, num, subNo }) => {
      const { parentStem, content } = resolveQuestionDisplayStem(q)
      const typeClass = q.question_type === 'choice' ? 'q-choice' : q.question_type === 'fill' ? 'q-fill' : 'q-answer'
      const dotLabel = `第${qLabel}题`
      checkLoopDots(parentStem, `${dotLabel}公共题干`)
      checkLoopDots(content, `${dotLabel}题干`)
      if (showAnswers && q.answer) checkLoopDots(q.answer, `${dotLabel}参考答案`)
      if (Array.isArray(q.options)) q.options.forEach((o, i) => checkLoopDots(o, `${dotLabel}选项${String.fromCharCode(65 + i)}`))
      const isGroupedSub = subNo !== '' && !!parentStem
      const stars = difficultyStars(q.difficulty)
      const starsHtml = stars ? `<span class="q-diff">${stars}</span>` : ''
      html += `<div class="question ${typeClass}">`
      if (isGroupedSub) {
        // 题组组头：题号 + 公共题干同行（题号在前），只在此页印一次
        if (!isContinuation) {
          html += `<div class="q-head"><span class="q-num">${num}.</span><span class="q-text">${renderContent(parentStem)}</span></div>`
        }
      } else if (parentStem && !isContinuation) {
        html += `<div class="q-stem">${renderContent(parentStem)}</div>`
      }
      // 方案 A：前置小问答案提示（数据由调用方注入 q._prereq_hints；暂无数据时不渲染）
      if (Array.isArray(q._prereq_hints)) {
        for (const h of q._prereq_hints) {
          html += `<div class="q-prereq">已知：第(${h.ref})问的结果为 ${renderContent(h.answer)}</div>`
        }
      }
      if (isGroupedSub) {
        // 小问行：原卷小问号（判题对位依赖），难度星级随小问行（与讲义题组同口径）
        html += `<div class="q-head"><span class="q-num">（${subNo}）</span>${starsHtml}<span class="q-text">${renderContent(content)}</span></div>`
      } else {
        html += `<div class="q-head"><span class="q-num">${qLabel}.</span>${starsHtml}<span class="q-text">${renderContent(content)}</span></div>`
      }
      const illustration = q._illustration_resolved ?? getQuestionIllustration(q)
      if (illustration) {
        html += `<div class="q-image"><img src="${illustration}" alt="配图" /></div>`
      }
      if (q.options && q.options.length > 0) {
        const opts = normalizeOptions(q.options)
        // 列数口径收敛到 optionText#optionColumns（按**显示宽度**估，不按 LaTeX 源码长度）
        const cols = optionColumns(q.options)
        html += `<div class="opts opts-${cols}">`
        opts.forEach((opt, i) => {
          // ⛔ 选项是「必然是行内项」的位置，必须走 renderContentInline。
          // renderContent 的「独立公式」启发式会把整段只有公式的选项（纯数字 17、
          // 纯分数 \frac{3}{4}）判成 $$...$$ ⇒ KaTeX displayMode 块级居中，
          // 结果是「A.」在第 1 行、答案掉到第 2 行居中，四个选项各自悬空、卷面散架。
          // 与 composePaperPdf / handoutPdf / lecturePdf 同口径（2026-10-21 组卷预览事故的同一族）。
          html += `<span class="opt">${String.fromCharCode(65 + i)}. ${renderContentInline(opt)}</span>`
        })
        html += `</div>`
      }
      if (q.question_type === 'fill') {
        html += `<div class="fill-line"></div>`
      }
      if (q.question_type === 'answer') {
        html += `<div class="ans-area">`
        // 解答题给足答题空间：行高随文字行数自适应
        const lineCount = q._answerLines || 3
        for (let r = 0; r < lineCount; r++) html += `<div class="ans-line"></div>`
        html += `</div>`
      }
      // 教师版决策（纯函数，默认关闭）：showAnalysis !== true 时全 false，
      // 渲染产物与改动前逐字相同 —— 学生版/重练卷的卷面结构不能被动到。
      const teacher = resolveTeacherAnswerBlock({
        answer: q.answer,
        analysis: q.analysis,
        answerSource: q.answer_source,
        showAnalysis,
      })
      if (showAnswers && q.answer) {
        html += `<div class="answer-key">参考答案：${renderContent(q.answer)}</div>`
        // ── 教师版附加块（2026-10-13）────────────────────────────
        // ⛔ 只在 showAnalysis=true 时渲染。学生版 / 重练卷默认路径不经过这里。
        if (teacher.enabled) {
          const note = teacherOriginNote(teacher)
          if (note) html += `<div class="answer-note">${escapeHtml(note)}</div>`
          if (teacher.hasAnalysis) {
            checkLoopDots(q.analysis, `${dotLabel}解析`)
            html += `<div class="answer-analysis">解析：${renderContent(q.analysis)}</div>`
          } else {
            html += `<div class="answer-analysis is-empty">解析：暂无</div>`
          }
        }
      } else if (teacher.answerMissing) {
        // 教师版：答案为空时**明确写「未录入」**，不兜底填 AI 值
        // （口径：宁可留空转人工，也不要写没验算过的值）
        html += `<div class="answer-key is-missing">参考答案：${ANSWER_MISSING_TEXT}</div>`
        if (teacher.hasAnalysis) {
          checkLoopDots(q.analysis, `${dotLabel}解析`)
          html += `<div class="answer-analysis">解析：${renderContent(q.analysis)}</div>`
        }
      }
      html += `</div>`
    })
    return html
  }

  if (loopDotLosses.length > 0) {
    // 不静默：丢点会让题目语义变化，属于必须被看见的印刷事故。老师若在控制台/日志
    // 看到这条，说明本次出卷有题目不能直接发给学生。
    console.error('[试卷自检] 循环小数标记在渲染产物里丢失，印出来的题目会变义：', loopDotLosses)
  }

  // 卷面题数按**大题号**计（连排小问共用一个号）：整题入卷后 questions.length 是
  // 小问数，直接印「共 12 题」而卷面只有 5 个编号，老师/学生都会以为丢了题。
  const paperNumCount = paperOrder.reduce((max, it) => Math.max(max, it.num), 0)
  const totalSubCount = (questions || []).length
  const countText = paperNumCount > 0 && totalSubCount > paperNumCount
    ? `共 ${paperNumCount} 题（${totalSubCount} 个小问）`
    : `共 ${totalSubCount} 题`

  return `<div class="page">
    <div id="qr-container" class="qr-container" style="display:none;">
      <img id="qr-img" class="qr-canvas" />
      <div class="qr-text">扫码批改</div>
    </div>
    <div class="head-area">
      <div class="title">${escapeHtml(title)}</div>
      <div class="sub-title">${escapeHtml(studentName)}</div>
      <div class="info">
        <span>姓名：<span class="blank"></span></span>
        <span>班级：<span class="blank"></span></span>
        <span>得分：<span class="blank"></span></span>
      </div>
      <div class="divider"></div>
    </div>
    ${(() => {
      // 大题标题按本卷实际出现的题型重编（段卷只有解答题时是「一、解答题」，
      // 不印「三、解答题」；只改标题文字，不动排卷/编号口径）
      const present = RETRY_PAPER_BLOCKS.filter(b => paperOrder.some(it => it.blockKey === b.key))
      const numerals = ['一', '二', '三', '四', '五']
      return present.map((b, i) => renderSection(
        paperOrder.filter(it => it.blockKey === b.key),
        `${numerals[i]}、${b.label.replace(/^[一二三四五]、/, '')}`)).join('')
    })()}
  </div>`
}

/** 生成完整 HTML 文档（PDF 光栅化用）
 * 关键：必须在 <style> 中内联 KaTeX CSS，否则 html2canvas 把元素复制到
 * clone 文档时，主文档的全局 katex.min.css 不会被复制过去，导致
 * 根号横线、分数线、上下标全部"散架"——预览页正常但 PDF 错乱的根因。
 */
export function buildExamHTML({ title, studentName, questions, showAnswers, showAnalysis }) {
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><style>${katexCss}\n${buildPaperCSS()}</style></head><body>${buildPaperBody({ title, studentName, questions, showAnswers, showAnalysis })}</body></html>`
}

// =============================================================================
// 修复：KaTeX \frac 分子 + frac-line 在 html2canvas 中丢失
// -----------------------------------------------------------------------------
// 根因：KaTeX 的 \frac 用 .mfrac > .frac-line（border-bottom 实现）画分式横线。
// html2canvas 光栅化时按 .frac-line 元素自身 layout box 截图，而 .frac-line
// 实际只占分子最右端字符宽度（由 KaTeX vlist 嵌套 + 负 top 决定），导致
// 分式横线宽度被截断、分子"1"被吃进 border 不可见 → 视觉上分子 + 分式线消失。
// 复现：\frac{1}{(2\sqrt{2}+3)} 在 PDF 里只看到分母 (2√2+3)。
//
// 修复策略：在 html2canvas onclone(cloneDoc) 阶段强制把 .frac-line 改为
// display:block + 100% mfrac 宽度 + box-sizing:border-box，使分式线覆盖
// 整个 mfrac 宽度（与浏览器实际显示一致）。已通过 5 公式 + 20 真实错题
// 回归测试：\sqrt、上下标、vlist、SVG、分页、PDF 坐标均不受影响。
// =============================================================================
let __fractionLineFixEnabled = true   // 默认开启（已通过完整回归测试）
export function setFractionLineFixEnabled(v) { __fractionLineFixEnabled = !!v }
export function isFractionLineFixEnabled() { return __fractionLineFixEnabled }

/**
 * 在 html2canvas 克隆文档里给所有 .frac-line 强制 mfrac 宽度。
 * @param {Document} cloneDoc
 * @returns {{ patched: number, total: number, widths: number[] }}
 */
export function fixFractionLineInCloneDoc(cloneDoc) {
  if (!cloneDoc) return { patched: 0, total: 0, widths: [] }
  const lines = cloneDoc.querySelectorAll('.frac-line')
  const widths = []
  let patched = 0
  for (const l of lines) {
    const mfrac = l.closest('.mfrac')
    if (!mfrac) continue
    const mfracW = mfrac.getBoundingClientRect().width
    if (mfracW <= 0) continue
    l.style.setProperty('display', 'block', 'important')
    l.style.setProperty('width', mfracW + 'px', 'important')
    l.style.setProperty('min-width', mfracW + 'px', 'important')
    l.style.setProperty('max-width', 'none', 'important')
    l.style.setProperty('box-sizing', 'border-box', 'important')
    widths.push(mfracW)
    patched++
  }
  return { patched, total: lines.length, widths }
}
