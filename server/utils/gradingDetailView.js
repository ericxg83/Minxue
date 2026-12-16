/**
 * gradingDetailView · 组卷「批改详情」只读视图的纯函数构建器（server 侧唯一口径）
 *
 * 服务对象：移动端 ExamDetailModal 的「查看批改详情」（2026-09-15 P1）。
 * 场景：晚托班老师在手机上看答卷图上每题的勾/叉标注，对照纸质卷讲题。
 *
 * 与 PC 批改页完全同源（不许各判一套）：
 *   · 页图：答卷行（tasks.generated_exam_id = exam.id，按 created_at 升序传入）
 *     行内 images JSONB 展开成全局页序 —— 与 reviewStore.currentPaperPages 的
 *     展开规则一致（多图行 page_number 1..n；无 images 回退行 image_url）。
 *   · 定位框：retryAlign 框只是学生答案行位置（选择题答案在括号里会整体偏移，
 *     2026-12-16 老师实测对不准）；移动端与 PC 同口径，打开详情后按页调
 *     refine-boxes 实测切段覆盖（pages 带 taskId/pageInTask 供调用），
 *     实测失败才回退 retryAlign 框。取框优先级 =
 *     text_bbox ∪ image_bbox 并集 → 回退 block_coordinates → 无框不画。
 *     绝不回退题目行自身坐标（那是原作业图，画到答卷图上必然错位）。
 *     旧记录缺 pageNumber 视为该行第 1 页（旧管线只 OCR 首页）。
 *   · 多次交卷 / 分批上传：同一 questionId 后写者覆盖（最新提交为准）。
 *
 * 判定（verdict）不在这里算：由调用方按 classifyQuestionResult（人工复核优先）
 * 传入，本文件只负责几何与对位。
 */

/** 安全解析可能是 JSON 字符串的字段 */
export function parseMaybeJson(v) {
  if (v && typeof v === 'object') return v
  if (typeof v === 'string') {
    try { return JSON.parse(v) } catch { return null }
  }
  return null
}

/** 安全解析 bbox（兼容 string/object 与 left/top 别名，统一 {x,y,width,height}）。
 *
 *  [2026-09-18] 原先这里自带一份实现，注释声称「与 PC 侧那份逐字同口径」，
 *  但 PC 侧后来改成**拒绝越界框**，这句注释就变成了谎话 —— 典型的「另写一份必然漂移」。
 *  现已改为直接复用 `src/utils/questionBbox.js` 的共享实现（server 引 src 工具已有先例：
 *  services/wrongRetryPdfService.js 引 src/utils/mathText.js）。
 *
 *  这里传 allowOutOfRange:true 保留本文件原行为：数据源是 task.result.retryAlign，
 *  实测 170 条对位框里 17 条（10%）越界（如 {x:100,y:660,w:800,h:660}，y+h 远超 1000）。
 *  若改成严格拒绝，这 10% 的标注框会从移动端「批改详情」上直接消失 —— 那是功能退化，
 *  不是修 bug。越界框的真问题在**上游 OCR 写坐标**，不在读取侧，故此处不擅自收紧。
 */
import { parseBbox, unionBbox } from '../../src/utils/questionBbox.js'
export { parseBbox, unionBbox }

/**
 * 构建「批改详情」视图数据。
 *
 * @param {Array<string>} questionIds 组卷题单（exam.question_ids，输出顺序与之一致）
 * @param {Array<{id:string, images:any, result:any, image_url?:string|null}>} sheetRows
 *        答卷任务行，调用方必须按 created_at 升序传入
 * @param {(questionId: string) => 'correct'|'wrong'|'unjudged'} verdictOf 逐题判定（人工复核优先口径）
 * @param {(questionId: string) => object|null} [questionOf] 逐题题目内容（题干/答案/解析，
 *        供移动端逐题卡片展示）；不传或查不到时 mark.question = null，卡片按「无题目数据」降级。
 * @returns {{pages: Array<{page:number, imageUrl:string}>,
 *            marks: Array<{questionId:string, label:string, verdict:string,
 *                          matchedBy:string|null, page:number|null,
 *                          bbox:object|null, studentAnswer:string|null,
 *                          question:object|null}>}}
 */
export function buildGradingDetailView(questionIds, sheetRows, verdictOf, questionOf = () => null) {
  const ids = Array.isArray(questionIds) ? questionIds : []
  const rows = Array.isArray(sheetRows) ? sheetRows : []

  // ── 页图展开：行内 images → 全局页序（1-based），并记录每行跨度
  //      （retryAlign.pageNumber 是行内 1-based，换算全局页号必须用行起始页）──
  const pages = []
  const rowSpans = []
  for (const row of rows) {
    const imgs = parseMaybeJson(row?.images)
    const list = Array.isArray(imgs) && imgs.length > 0 ? imgs : []
    const startPage = pages.length + 1
    let count = 0
    if (list.length > 0) {
      for (const img of list) {
        if (!img?.image_url) continue
        pages.push({ page: pages.length + 1, imageUrl: img.image_url, taskId: row.id, pageInTask: count + 1 })
        count++
      }
    } else if (row?.image_url) {
      pages.push({ page: pages.length + 1, imageUrl: row.image_url, taskId: row.id, pageInTask: 1 })
      count++
    }
    if (count > 0) rowSpans.push({ taskId: row.id, startPage, count })
  }

  // 行内 pageNumber（1-based）→ 全局页号；越界收敛到该行最后一页（防御脏数据）
  const pageIndexOf = (startPage, count, localPage) =>
    Math.min(Math.max(Number(localPage) || 1, 1), Math.max(count, 1)) + startPage - 1

  const marksByQuestion = new Map()
  for (const span of rowSpans) {
    const row = rows.find(r => r?.id === span.taskId)
    const result = parseMaybeJson(row?.result)
    const aligns = Array.isArray(result?.retryAlign) ? result.retryAlign : []
    for (const r of aligns) {
      if (!r?.questionId) continue
      const page = pageIndexOf(span.startPage, span.count, r.pageNumber)
      // 取框优先级与 PC 完全一致；记录在而框全空 → 不画（绝无回退）
      // allowOutOfRange：保留历史行为，见文件上方 parseBbox 的说明（越界框不丢，避免 10% 标注消失）
      const bbox = unionBbox(
        parseBbox(r.text_bbox, { allowOutOfRange: true }),
        parseBbox(r.image_bbox, { allowOutOfRange: true })
      ) || parseBbox(r.block_coordinates, { allowOutOfRange: true })
      marksByQuestion.set(r.questionId, {
        questionId: r.questionId,
        label: r.label != null ? String(r.label) : null,
        matchedBy: r.matchedBy || null,
        page,
        bbox,
        studentAnswer: r.studentAnswer != null ? String(r.studentAnswer) : null,
      })
    }
  }

  // 按题单顺序输出；没对位记录的题也给一条（matchedBy=null → 视图按「无记录」处理）
  const marks = ids.map((qid, idx) => {
    const m = marksByQuestion.get(qid)
    const question = questionOf(qid) || null
    return {
      questionId: qid,
      label: m?.label ?? String(idx + 1),
      verdict: verdictOf(qid) || 'unjudged',
      matchedBy: m?.matchedBy ?? null,
      page: m?.page ?? null,
      bbox: m?.bbox ?? null,
      // 学生答案以题目行最新值为准，retryAlign 只是批改当时的 OCR 快照：
      // 2026-12-15 朱思诺 Day04 老师手批照片与系统存档不一致三处——
      // 第4题空题被 OCR 推导补全成 (x-3)(x+2) 判对（改判未作答后
      // 快照幻觉答案不能继续冒充）、第5题转录 29（实际 29/2）、
      // 第6题转录 (4±√22)/2（实际 (4±3√2)/2）。老师按手批修正
      // 题目行 student_answer 后，详情必须显示修正值，与判定同源
      // （verdict 本就取题目行最新状态）；题目行无值时才回退快照。
      studentAnswer: question?.answerSource === 'blank'
        ? ''
        : (String(question?.studentAnswer ?? '').trim() ? question.studentAnswer : (m?.studentAnswer ?? null)),
      // 题目内容（题干/选项/答案/解析）：与几何对位解耦，查不到就 null，
      // 由视图按「无题目数据」降级 —— 绝不用 OCR 文本伪造题干
      question,
    }
  })

  return { pages, marks }
}
