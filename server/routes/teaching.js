import { Router } from 'express'
import { query, TABLES } from '../config/neon.js'
import { parsePeriod, toLocalYmd, exclusiveEndYmd } from '../utils/period.js'
import {
  aggregateKnowledgeSuggestions,
  fillTeachingAdvice
} from '../services/teachingSuggestionsService.js'
import { fetchUnifiedWeakness } from '../services/diagnosisAggregateService.js'

const router = Router()

/**
 * GET /api/teaching/error-types
 * 错误原因库（下拉数据源）
 */
router.get('/error-types', async (req, res) => {
  try {
    const { rows } = await query(
      `SELECT name, category, sort_order FROM ${TABLES.ERROR_TYPES} ORDER BY sort_order`
    )
    res.json({ success: true, errorTypes: rows })
  } catch (error) {
    res.status(500).json({ error: error.message })
  }
})

/**
 * GET /api/teaching/student-suggestions
 * 单生视图学习建议清单（学习诊断页「本周备课建议（按 KP）」卡）
 * Query: studentId, mode=week, offset, periodStart?, periodEnd?
 *
 * ⚠️ r137（负责人裁决）：年级视图的 /grades、/grade-suggestions、/diagnosis、
 * /diagnosis/:tag 与 /wrong-paper 属「班级备课」伪需求，已随工作台视图一并下线；
 * 本端点是**单生**口径，不在下线范围内，勿误删。
 */
router.get('/student-suggestions', async (req, res) => {
  try {
    const { studentId } = req.query
    if (!studentId) {
      return res.status(400).json({ success: false, error: 'studentId 必填' })
    }

    let periodStart, periodEnd, mode, offset
    if (req.query.periodStart && req.query.periodEnd) {
      periodStart = new Date(req.query.periodStart)
      periodEnd = new Date(req.query.periodEnd)
      mode = req.query.mode || 'custom'
      offset = parseInt(req.query.offset || 0)
    } else {
      const p = parsePeriod(req.query)
      periodStart = p.periodStart
      periodEnd = p.periodEnd
      mode = p.mode
      offset = p.offset
    }

    // 备课建议与 Top3 同一弱项口径/唯一排名（2026-12-28 重构），
    // 不再本周期 ai_tags 展开另排一套；空题口径与错因分布一致。
    const u = await fetchUnifiedWeakness(studentId)
    const raw = u.ranking.slice(0, 5).map(r => ({
      kpName: r.knowledgePoint, subject: '数学',
      wrongCount: r.pendingCount, blankCount: r.blankCount,
      studentCount: 1, errorDistribution: r.errorDistribution,
      topErrorType: r.errorDistribution[0]?.errorType || null,
      topErrorRatio: r.errorDistribution[0]?.ratio || 0,
      sampleQuestions: [], rank: r.rank, caliber: u.caliber,
    }))
    const suggestions = await fillTeachingAdvice(raw, 'single')

    res.json({
      success: true,
      studentId,
      // ⛔ start/end 必须按「本地日历日」印，与 server/routes/weeklyReport.js 同口径。
      // 旧写法 `periodStart.toISOString().split('T')[0]` 是 UTC，而周期边界是
      // parsePeriod() 按**本地时区**算的（见 server/utils/period.js 的 toLocalYmd 注释）：
      // UTC+8 的本地 00:00 换算成 UTC 会退到**前一天**，周模式把周一 10/05 印成 10/04。
      // 生产容器 TZ=UTC 时两者恰好同值（所以这个雷平时不炸），一旦该端点在 UTC+8
      // 环境跑（本地/自建机）就退回 r148 那个「差一天」缺陷。
      // end 是排他边界（下周一 00:00），对外说「最后一天」。必须走 exclusiveEndYmd
      // 与 weeklyReport 同口径：旧「减 1ms」写法在 TZ=UTC 服务器上会被 +8h 格式化抵消
      // （把下周一也印了进去），见 period.js 的 exclusiveEndYmd 注释。
      period: {
        start: toLocalYmd(periodStart),
        end: exclusiveEndYmd(periodEnd),
        mode,
        offset
      },
      suggestions
    })
  } catch (error) {
    console.error('获取单生备课建议失败:', error)
    res.status(500).json({ success: false, error: error.message })
  }
})

export default router
