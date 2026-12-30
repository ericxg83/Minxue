/**
 * 「配图是纯文字条」存量修复清扫（2026-12-15 数轴题截图）。
 *
 * 事故形态：强视觉重定位把配图框落在下一题题干文字行上，skipRefine 直接
 * 裁出一条印刷文字存成 geometry_image_url（「24. 劳动技术课程…」）。
 * 后果比缺图更糟：系统以为「配图已补齐」，参考答案为空、AI 未判定，
 * 整卷卡在待确认，老师点 AI 重解析也只会拿文字条当图读。
 *
 * 生成侧已加纯文字条否决（cropAndUploadGeometryImage textVeto），
 * 本清扫收口存量，只处理**被堵住批改**的题（参考答案为空或未判定）：
 *   1. 下载已存裁片，isTextOnlyFigureCrop 判为纯文字条才动手；
 *   2. 清掉错图（乐观锁：url 未被老师改动才清），clean 图一并清；
 *   3. 立刻走强视觉重定位（relocateOneFigure，带文字条否决）补真图；
 *   4. 补图成功且参考答案仍为空 → 走 recomputeQuestionAnswer
 *      （origin=auto_backfill，与手动 AI 重解析同一核心）把答案算出来，
 *      批改自动解堵，不用老师逐题点。
 * 补图失败则维持缺图状态（诚实缺图进重定位池），绝不把文字条塞回去。
 * 幂等：真图裁片判据不过 ⇒ 不写库；每轮上限小，付费视觉只花在实锤错图上。
 */
import { query, TABLES } from '../config/neon.js'
import { sweepIntervalMs } from '../utils/sweepInterval.js'
import { signOwnOssUrl } from '../utils/ossSignedUrl.js'
import { isTextOnlyFigureCrop } from '../utils/figureRegionRefiner.js'
import { relocateOneFigure } from './figureRelocateSweep.js'
import { recomputeQuestionAnswer } from './recomputeAnswerCore.js'

const parseJson = (v) => {
  if (v == null) return null
  if (typeof v === 'object') return v
  try { return JSON.parse(v) } catch { return null }
}

export const CANDIDATE_SQL = `
  SELECT q.id, q.student_id, q.task_id, q.page_number, q.question_number, q.sub_no,
         q.content, q.parent_stem, q.block_coordinates, q.image_bbox, q.image_type,
         q.geometry_image_url, q.answer, q.is_correct, t.images AS task_images
    FROM ${TABLES.QUESTIONS} q
    JOIN ${TABLES.TASKS} t ON t.id = q.task_id
   WHERE q.geometry_image_url IS NOT NULL
     AND q.deleted_at IS NULL
     AND t.deleted_at IS NULL
     AND t.images IS NOT NULL
     AND (COALESCE(q.parent_stem,'') || COALESCE(q.content,'')) ~ '如图|图[0-9]+|图示|附图|见图'
     AND (q.answer IS NULL OR btrim(q.answer) = '' OR q.is_correct IS NULL)
   ORDER BY q.updated_at DESC
   LIMIT $1`

let _running = false

export const sweepFigureTextStripRepair = async ({ limit = 20, logTag = 'figure_textstrip_repair' } = {}) => {
  if (_running) return { scanned: 0, repaired: 0, cleared: 0, answered: 0, skippedRun: true }
  _running = true
  try {
    const { rows } = await query(CANDIDATE_SQL, [Math.max(1, Math.min(100, Number(limit) || 20))])
    let repaired = 0
    let cleared = 0
    let answered = 0
    for (const q of rows) {
      let cropBuf
      try {
        cropBuf = Buffer.from(await (await fetch(signOwnOssUrl(q.geometry_image_url))).arrayBuffer())
      } catch { continue }
      if (!(await isTextOnlyFigureCrop(cropBuf))) continue

      // 实锤文字条：清错图（乐观锁，老师同时换了图就不动）
      const { rowCount } = await query(
        `UPDATE ${TABLES.QUESTIONS}
            SET geometry_image_url = NULL, clean_geometry_image_url = NULL, updated_at = NOW()
          WHERE id = $1 AND geometry_image_url = $2`,
        [q.id, q.geometry_image_url]
      )
      if (!rowCount) continue
      cleared++
      console.log(`🧹 [${logTag}] q=${String(q.id).slice(0, 8)} 配图是纯文字条，已清除错图，尝试重定位真图`)

      // 立刻重定位真图（本题页 ±1，强视觉 + 文字条否决）
      const imgs = parseJson(q.task_images) || []
      const pages = []
      for (const im of imgs) {
        if (!im?.image_url) continue
        try {
          pages.push({
            page: Number(im.page_number) || (pages.length + 1),
            buffer: Buffer.from(await (await fetch(signOwnOssUrl(im.image_url))).arrayBuffer()),
          })
        } catch { /* 单页下载失败跳过 */ }
      }
      const res = pages.length
        ? await relocateOneFigure({ ...q, geometry_image_url: null }, pages)
        : { status: 'no_figure' }
      if (res.status !== 'cropped') continue
      repaired++

      // 图补对了且参考答案还空着 → 直接重算答案解堵（与手动 AI 重解析同核心）
      if (!q.answer || !String(q.answer).trim()) {
        try {
          const r = await recomputeQuestionAnswer(q.id, { origin: 'auto_backfill' })
          if (r.outcome === 'answered' || r.outcome === 'answered-bank') answered++
          console.log(`🧹 [${logTag}] q=${String(q.id).slice(0, 8)} 真图已补，答案重算 outcome=${r.outcome}`)
        } catch (e) {
          console.error(`[${logTag}] 答案重算失败 q=${String(q.id).slice(0, 8)}:`, e.message)
        }
      }
    }
    if (cleared > 0) {
      console.log(`🧹 [${logTag}] 文字条配图修复：扫描 ${rows.length}，清错图 ${cleared}，补真图 ${repaired}，补答案 ${answered}`)
    }
    return { scanned: rows.length, repaired, cleared, answered }
  } finally {
    _running = false
  }
}

/**
 * 排程：启动后 30 秒首扫（负责人正被这道题堵着），之后每 10 分钟一轮。
 * 开关 FIGURE_TEXTSTRIP_REPAIR_ENABLED=false/0/off 可关停。
 */
export function scheduleFigureTextStripRepairSweep() {
  if (/^(0|false|off)$/i.test(String(process.env.FIGURE_TEXTSTRIP_REPAIR_ENABLED || ''))) {
    console.log('🧹 文字条配图修复清扫：已通过 FIGURE_TEXTSTRIP_REPAIR_ENABLED 关闭')
    return
  }
  const run = async (trigger) => {
    try { await sweepFigureTextStripRepair({ logTag: `figure_textstrip_repair:${trigger}` }) }
    catch (e) { console.error(`[figure_textstrip_repair] (${trigger}) 异常:`, e.message) }
  }
  setTimeout(() => run('startup'), 30_000).unref?.()
  setInterval(() => run('interval'), sweepIntervalMs(10 * 60_000)).unref?.()
  console.log('🧹 文字条配图修复清扫：已排程（启动后 30s 首扫，之后每 10min）')
}

export default { sweepFigureTextStripRepair, scheduleFigureTextStripRepairSweep, CANDIDATE_SQL }
