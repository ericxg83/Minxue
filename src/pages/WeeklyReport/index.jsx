import { useEffect, useState } from 'react'
import {
  Toast,
  SpinLoading,
  Segmented
} from 'antd-mobile'
import { Download } from 'lucide-react'
import { useStudentStore } from '../../store'
import { getWeeklyReport } from '../../services/apiService'
import { generateWeeklyReport } from '../../utils/weeklyReportGenerator'
import { periodWord } from '../../utils/reportPeriodWord'
import { saveAs } from 'file-saver'
import dayjs from 'dayjs'
import isoWeek from 'dayjs/plugin/isoWeek'

dayjs.extend(isoWeek)

const T = {
  // 对齐全局品牌主色 token（src/index.css --primary: #3157D5 蓝）。
  // 旧值 #6366F1 是从 index.css 过时注释拄来的（注释写“主色 Indigo #6366F1”，
  // 但实际 token 已是 #3157D5），导致本页颜色与其他页面不一、像另一个 App。
  primary: '#3157D5', primarySoft: '#E8EDFF',
  success: '#16A34A', successSoft: '#DCFCE7',
  danger: '#DC2626', dangerSoft: '#FEE2E2',
  warning: '#D97706', warningSoft: '#FEF3C7',
  accent: '#8B5CF6',
  text: '#1C1C1E', textSec: '#6C6C70', textTer: '#A9A9AE',
  border: '#C6C6C8', borderLight: '#E5E5EA', bg: '#F2F2F7', card: '#FFFFFF'
}

function colorForAccuracy(acc) {
  if (acc == null) return T.textTer
  return acc >= 80 ? T.success : acc >= 60 ? T.warning : T.danger
}

/**
 * 周期词由 `../../utils/reportPeriodWord` 统一提供（r212）。
 * ⛔ 别再在本文件里抄一份：旧写法无论选周/月/全部，屏幕上永远写「本周」，
 *   与上方周期选择器自相矛盾；两处各抄一份的结果就是改一处漏一处。
 */

/** 老师寄语 */
function buildComment(stats, weakestTag, mode = 'week') {
  const w = periodWord(mode)
  const parts = []
  const completeRate = stats.totalTasks > 0 ? stats.completedTasks / stats.totalTasks : 0
  if (completeRate >= 0.8) parts.push(`${w}学习态度认真，作业完成情况良好`)
  else if (completeRate >= 0.4) parts.push(`${w}作业完成情况尚可，仍有提升空间`)
  else parts.push(`${w}作业完成率偏低，请督促孩子按时完成练习`)
  if (stats.accuracy >= 85) parts.push('整体正确率优秀，继续保持')
  else if (stats.accuracy >= 60) parts.push(`整体正确率 ${stats.accuracy}%，${weakestTag ? '「' + weakestTag + '」' : '部分知识点'}仍需加强练习`)
  else parts.push(`整体正确率 ${stats.accuracy}%，建议重点复习${w}错题，夯实基础`)
  return parts.join('，') + '！'
}

/** 老师建议 */
function buildAdvice(subjectDiagnosis, mode = 'week') {
  if (!subjectDiagnosis || subjectDiagnosis.length === 0) {
    return `${periodWord(mode)}暂无明显薄弱知识点，建议保持练习节奏，适当拓展提高题型。`
  }
  const tips = subjectDiagnosis.slice(0, 2).map(s => {
    const top = s.topTags && s.topTags[0]
    if (top) return `${s.subject}重点加强「${top.tag}」类型题训练`
    return `${s.subject}保持巩固练习`
  })
  return `建议周末${tips.join('；')}；多做变式练习，及时复盘错题，提升举一反三能力。`
}

export default function WeeklyReport() {
  const { currentStudent } = useStudentStore()

  const [generating, setGenerating] = useState(false)
  const [reportData, setReportData] = useState(null)
  const [loadingSummary, setLoadingSummary] = useState(false)
  // 加载失败态：此前接口失败与「真没数据」都渲染成「暂无学习数据」，
  // 网络抖动时老师会误信学生本周真的没数据（周报是要转发给家长的输出物，误导代价高）
  const [summaryError, setSummaryError] = useState(null)

  const [periodMode, setPeriodMode] = useState('week')
  const [periodOffset, setPeriodOffset] = useState(0)

  const periodLabel = (() => {
    if (periodMode === 'all') return '全部时间'
    if (periodMode === 'week') {
      const start = dayjs().subtract(periodOffset, 'week').startOf('isoWeek')
      const end = dayjs().subtract(periodOffset, 'week').endOf('isoWeek')
      return `第${dayjs().subtract(periodOffset, 'week').isoWeek()}周 ${start.format('MM/DD')} ~ ${end.format('MM/DD')}`
    }
    if (periodMode === 'month') {
      return dayjs().subtract(periodOffset, 'month').format('YYYY年M月')
    }
    return ''
  })()

  useEffect(() => {
    loadSummary()
  }, [periodMode, periodOffset, currentStudent?.id])

  const loadSummary = async () => {
    if (!currentStudent?.id) {
      setReportData(null)
      return
    }
    setLoadingSummary(true)
    try {
      // 与 PC 端报告模块同源：单学生接口返回 stats + knowledgeDiagnosis + subjectDiagnosis
      const data = await getWeeklyReport(currentStudent.id, { mode: periodMode, offset: periodOffset })
      setReportData(data?.success ? data : null)
      setSummaryError(null)
    } catch (err) {
      console.warn('加载周报告失败:', err)
      setReportData(null)
      setSummaryError(err?.message || '加载学习数据失败')
    } finally {
      setLoadingSummary(false)
    }
  }

  const hasReportData = !!reportData?.stats && (reportData.stats.totalQuestions || 0) > 0

  const handleDownloadPDF = async () => {
    if (!currentStudent) {
      Toast.show('请先选择学生')
      return
    }
    // 空数据闸（产出物质量）：本周期没有任何批改题量时，报告只会是一份
    // 全 0/全空的家长转发物——不如不生成。明确提示而不是静默产出垃圾 PDF。
    if (!hasReportData) {
      Toast.show({ icon: 'fail', content: '本周期暂无学习数据，无需生成报告', duration: 2600 })
      return
    }
    if (generating) return
    setGenerating(true)
    try {
      // 返回值：{ mode: 'print' | 'download', pdfBlob?, message? }
      // - 生产环境：mode='print'（弹打印框让用户另存为 PDF），无 pdfBlob
      // - 开发环境：mode='download'，含 pdfBlob（直接 saveAs 下载）
      const result = await generateWeeklyReport(currentStudent.id, { mode: periodMode, offset: periodOffset })
      if (!result) {
        Toast.show({ icon: 'fail', content: `${periodWord(periodMode)}暂无学习数据` })
        return
      }
      if (result.mode === 'print') {
        // 生产环境：弹打印框（iframe + window.print）
        Toast.show({ icon: 'success', content: result.message || '请在打印对话框另存为 PDF', duration: 4000 })
      } else if (result.mode === 'download' && result.pdfBlob) {
        // 开发环境：直接下载
        const suffix = periodMode === 'all' ? '全部时间' : (periodMode === 'month' ? dayjs().subtract(periodOffset, 'month').format('M月') : `第${dayjs().isoWeek()}周`)
        saveAs(result.pdfBlob, `${currentStudent.name}_周学习诊断报告_${suffix}_${dayjs().format('YYYYMMDD')}.pdf`)
        Toast.show({ icon: 'success', content: '报告已生成' })
      } else {
        Toast.show({ icon: 'fail', content: '生成失败：未拿到 PDF' })
      }
    } catch (err) {
      Toast.show({ icon: 'fail', content: '生成失败: ' + (err.message || '未知错误') })
    } finally {
      setGenerating(false)
    }
  }

  const stats = reportData?.stats
  const subjectDiagnosis = reportData?.subjectDiagnosis || []
  const knowledgeDiagnosis = reportData?.knowledgeDiagnosis || []

  // 高频薄弱点（按错误次数排序取前 3，与 PC 端一致）
  const topWeakTags = knowledgeDiagnosis.slice(0, 3) // 后端唯一排名，手机电脑同数不重排

  // 最薄弱知识点
  let weakestTag = ''
  for (const s of subjectDiagnosis) {
    if (s.topTags && s.topTags[0]) { weakestTag = s.topTags[0].tag; break }
  }
  const teacherComment = stats ? buildComment(stats, weakestTag, periodMode) : ''
  const teacherAdvice = subjectDiagnosis.length > 0 ? buildAdvice(subjectDiagnosis, periodMode) : ''

  return (
    <div style={{ background: T.bg, minHeight: '100%' }}>
      {/* 时间段选择 */}
      <div style={{
        background: T.card, padding: '12px 16px', borderBottom: '1px solid ' + T.borderLight,
        display: 'flex', alignItems: 'center', gap: '10px'
      }}>
        <Segmented
          options={[
            { label: '周', value: 'week' },
            { label: '月', value: 'month' },
            { label: '全部', value: 'all' }
          ]}
          value={periodMode}
          onChange={v => { setPeriodMode(v); setPeriodOffset(0) }}
          style={{ '--font-size': '12px', flexShrink: 0 }}
        />
        <div style={{ fontSize: 'var(--fs-12)', color: T.textSec }}>{periodLabel}</div>
        {periodMode !== 'all' && (
          <select
            value={periodOffset}
            onChange={e => setPeriodOffset(Number(e.target.value))}
            style={{
              fontSize: 'var(--fs-12)', padding: '2px 6px', borderRadius: 'var(--radius-6)',
              border: '1px solid ' + T.borderLight, background: T.card, color: T.text, marginLeft: 'auto'
            }}
          >
            {periodMode === 'week' ? (
              <>
                <option value={0}>本周</option>
                <option value={1}>上周</option>
                <option value={2}>前2周</option>
                <option value={3}>前3周</option>
                <option value={4}>前4周</option>
              </>
            ) : (
              <>
                <option value={0}>本月</option>
                <option value={1}>上月</option>
                <option value={2}>前2月</option>
                <option value={3}>前3月</option>
              </>
            )}
          </select>
        )}
      </div>

      {/* 学生信息 */}
      <div style={{
        background: T.card, padding: '14px 16px', borderBottom: '1px solid ' + T.borderLight,
        display: 'flex', alignItems: 'center', gap: '12px'
      }}>
        <div style={{
          width: '40px', height: '40px', borderRadius: 'var(--radius-full)',
          background: T.primarySoft, display: 'flex', alignItems: 'center', justifyContent: 'center',
          overflow: 'hidden'
        }}>
          {currentStudent?.avatar ? (
            <img src={currentStudent.avatar} alt="" loading="lazy" style={{ width: '100%', height: '100%', objectFit: 'cover' }} />
          ) : (
            <svg width="20" height="20" viewBox="0 0 1024 1024" fill={T.primary}>
              <path d="M512 512c88 0 160-72 160-160s-72-160-160-160-160 72-160 160 72 160 160 160zm0-256c52.8 0 96 43.2 96 96s-43.2 96-96 96-96-43.2-96-96 43.2-96 96-96zm448 544v64c0 35.2-28.8 64-64 64H128c-35.2 0-64-28.8-64-64v-64c0-88 72-160 160-160h32c17.6 0 34.4 3.2 50.4 9.6 33.6 12.8 70.4 20.8 108.8 23.2 9.6 0.8 19.2 1.2 28.8 1.2s19.2-0.4 28.8-1.2c38.4-2.4 75.2-10.4 108.8-23.2 16-6.4 32.8-9.6 50.4-9.6h32c88 0 160 72 160 160zM128 800h768c0-52.8-43.2-96-96-96h-32c-11.2 0-22.4 2.4-32.8 6.4-40 16-84.8 25.6-130.4 28.8-11.2 0.8-22.4 1.2-33.6 1.2s-22.4-0.4-33.6-1.2c-45.6-3.2-90.4-12.8-130.4-28.8-10.4-4-21.6-6.4-32.8-6.4h-32c-52.8 0-96 43.2-96 96z"/>
            </svg>
          )}
        </div>
        <div style={{ flex: 1 }}>
          <div style={{ fontSize: 'var(--fs-16)', fontWeight: 600, color: T.text }}>
            {currentStudent?.name || '未选择学生'}
          </div>
          <div style={{ fontSize: 'var(--fs-12)', color: T.textSec }}>{currentStudent?.grade || currentStudent?.class || ''}</div>
        </div>
      </div>

      {/* 加载中 */}
      {loadingSummary && (
        <div style={{ textAlign: 'center', padding: '40px 20px' }}>
          <SpinLoading style={{ '--size': '24px' }} />
          <div style={{ fontSize: 'var(--fs-13)', color: T.textSec, marginTop: '8px' }}>加载中...</div>
        </div>
      )}

      {/* 报告内容 */}
      {!loadingSummary && (
        <>
          {/* KPI 概览卡片 */}
          <div style={{ padding: '12px' }}>
            <div style={{
              background: T.card, borderRadius: 'var(--radius-md)', padding: '16px',
              border: '1px solid ' + T.borderLight
            }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '14px' }}>
                <span style={{
                  display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
                  minWidth: '22px', height: '22px', padding: '0 6px', borderRadius: 'var(--radius-6)',
                  background: T.primary, color: '#fff', fontSize: 'var(--fs-12)', fontWeight: 700
                }}>01</span>
                <span style={{ fontSize: 'var(--fs-15)', fontWeight: 600, color: T.text }}>{periodWord(periodMode)}学习概览</span>
              </div>
              {stats ? (
                <>
                  {/* 三个核心指标 */}
                  <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: '8px', marginBottom: '16px' }}>
                    <div style={{ textAlign: 'center', padding: '12px 8px', background: T.primarySoft, borderRadius: 'var(--radius-sm)' }}>
                      <div style={{ fontSize: 'var(--fs-24)', fontWeight: 700, color: T.primary }}>{stats.completedTasks || 0}</div>
                      <div style={{ fontSize: 'var(--fs-11)', color: T.textSec, marginTop: '2px' }}>完成作业</div>
                    </div>
                    <div style={{ textAlign: 'center', padding: '12px 8px', background: T.successSoft, borderRadius: 'var(--radius-sm)' }}>
                      <div style={{ fontSize: 'var(--fs-24)', fontWeight: 700, color: stats.accuracy >= 80 ? T.success : T.danger }}>
                        {stats.accuracy || 0}%
                      </div>
                      <div style={{ fontSize: 'var(--fs-11)', color: T.textSec, marginTop: '2px' }}>正确率</div>
                    </div>
                    <div style={{ textAlign: 'center', padding: '12px 8px', background: T.warningSoft, borderRadius: 'var(--radius-sm)' }}>
                      <div style={{ fontSize: 'var(--fs-24)', fontWeight: 700, color: stats.newWrongCount > 0 ? T.warning : T.success }}>
                        {stats.newWrongCount || 0}
                      </div>
                      <div style={{ fontSize: 'var(--fs-11)', color: T.textSec, marginTop: '2px' }}>新增错题</div>
                    </div>
                  </div>

                  {/* 第二行微指标 */}
                  <div style={{ display: 'flex', gap: '10px' }}>
                    <div style={{ flex: 1, background: '#F8F9FA', borderRadius: 'var(--radius-8)', padding: '10px 12px', textAlign: 'center' }}>
                      <div style={{ fontSize: 'var(--fs-15)', fontWeight: 600, color: T.text }}>{stats.totalQuestions || 0}</div>
                      <div style={{ fontSize: 'var(--fs-10)', color: T.textSec, marginTop: '1px' }}>批改题量</div>
                    </div>
                    <div style={{ flex: 1, background: '#F8F9FA', borderRadius: 'var(--radius-8)', padding: '10px 12px', textAlign: 'center' }}>
                      <div style={{ fontSize: 'var(--fs-15)', fontWeight: 600, color: T.text }}>{stats.masteredCount || 0}</div>
                      <div style={{ fontSize: 'var(--fs-10)', color: T.textSec, marginTop: '1px' }}>完全掌握</div>
                    </div>
                    <div style={{ flex: 1, background: '#F8F9FA', borderRadius: 'var(--radius-8)', padding: '10px 12px', textAlign: 'center' }}>
                      <div style={{ fontSize: 'var(--fs-15)', fontWeight: 600, color: T.text }}>{stats.pendingCount || 0}</div>
                      <div style={{ fontSize: 'var(--fs-10)', color: T.textSec, marginTop: '1px' }}>待提升</div>
                    </div>
                  </div>

                  {/* 老师寄语 */}
                  <div style={{
                    marginTop: '16px', background: T.primarySoft, borderRadius: 'var(--radius-sm)',
                    padding: '14px 16px'
                  }}>
                    <div style={{ fontSize: 'var(--fs-13)', fontWeight: 600, color: T.primary, marginBottom: '6px' }}>
                      老师寄语
                    </div>
                    <div style={{ fontSize: 'var(--fs-13)', color: T.textSec, lineHeight: 1.6 }}>
                      {teacherComment}
                    </div>
                  </div>
                </>
              ) : summaryError ? (
                <div style={{ textAlign: 'center', padding: '20px', fontSize: 'var(--fs-13)' }}>
                  <div style={{ color: T.danger, fontWeight: 600 }}>学习数据加载失败</div>
                  <div style={{ color: T.textTer, marginTop: '4px' }}>{summaryError}</div>
                  <button
                    onClick={loadSummary}
                    style={{
                      marginTop: '12px', padding: '8px 20px', borderRadius: 'var(--radius-sm)',
                      background: T.primary, color: '#fff', fontSize: 'var(--fs-13)', fontWeight: 600, border: 'none'
                    }}
                  >
                    重试
                  </button>
                </div>
              ) : (
                <div style={{ textAlign: 'center', padding: '20px', color: T.textTer, fontSize: 'var(--fs-13)' }}>
                  {currentStudent ? (loadingSummary ? '加载中…' : '暂无学习数据') : '请选择学生'}
                </div>
              )}
            </div>

            {/* 02 学科诊断分析 */}
            {stats && (subjectDiagnosis.length > 0 || knowledgeDiagnosis.length > 0) && (
              <div style={{
                background: T.card, borderRadius: 'var(--radius-md)', padding: '16px', marginTop: '12px',
                border: '1px solid ' + T.borderLight
              }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '14px' }}>
                  <span style={{
                    display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
                    minWidth: '22px', height: '22px', padding: '0 6px', borderRadius: 'var(--radius-6)',
                    background: T.accent, color: '#fff', fontSize: 'var(--fs-12)', fontWeight: 700
                  }}>02</span>
                  <span style={{ fontSize: 'var(--fs-15)', fontWeight: 600, color: T.text }}>学科诊断分析</span>
                </div>

                {/* 高频薄弱点提示（与 PC 端一致） */}
                {topWeakTags.length > 0 && (
                  <div style={{
                    background: T.warningSoft, borderRadius: 'var(--radius-sm)', padding: '10px 12px',
                    marginBottom: '14px', display: 'flex', gap: '8px', alignItems: 'flex-start'
                  }}>
                    <span style={{ fontSize: 'var(--fs-14)', lineHeight: '20px' }}>⚠️</span>
                    <div style={{ fontSize: 'var(--fs-12)', color: '#9A3412', lineHeight: 1.6 }}>
                      <strong>{periodWord(periodMode)}高频薄弱点：</strong>
                      {topWeakTags.map(t => `「${t.tag}」正确率 ${t.accuracy}%`).join('；')}
                    </div>
                  </div>
                )}

                {/* 学科概览：各科正确率 + 薄弱标签 */}
                {subjectDiagnosis.map((s, i) => (
                  <div key={i} style={{ marginBottom: '12px' }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '8px' }}>
                      <span style={{ fontSize: 'var(--fs-14)', fontWeight: 600, color: T.text }}>{s.subject}</span>
                      <span style={{ fontSize: 'var(--fs-12)', fontWeight: 600, color: colorForAccuracy(s.accuracy) }}>
                        正确率 {s.accuracy != null ? s.accuracy + '%' : '--'}
                      </span>
                    </div>
                    {s.topTags && s.topTags.length > 0 && (
                      <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px' }}>
                        {s.topTags.slice(0, 3).map((t, j) => (
                          <span key={j} style={{
                            display: 'inline-flex', alignItems: 'center', gap: '4px',
                            padding: '3px 10px', borderRadius: 'var(--radius-lg)', fontSize: 'var(--fs-11)',
                            background: t.wrongCount >= 3 ? T.dangerSoft : T.primarySoft,
                            color: t.wrongCount >= 3 ? T.danger : T.primary
                          }}>
                            {t.tag}
                            <span style={{ fontWeight: 600 }}>{t.wrongCount}次</span>
                          </span>
                        ))}
                      </div>
                    )}
                  </div>
                ))}

                {/* 知识点掌握明细（与 PC 端知识点诊断表同源） */}
                {knowledgeDiagnosis.length > 0 && (
                  <div style={{ marginTop: subjectDiagnosis.length > 0 ? '8px' : 0 }}>
                    <div style={{ fontSize: 'var(--fs-12)', fontWeight: 600, color: T.textSec, margin: '4px 0 10px' }}>
                      知识点掌握明细
                    </div>
                    {knowledgeDiagnosis.map((k, i) => (
                      <div key={i} style={{ marginBottom: i < knowledgeDiagnosis.length - 1 ? '12px' : 0 }}>
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '4px' }}>
                          <span style={{ fontSize: 'var(--fs-13)', color: T.text, flex: 1, marginRight: '8px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                            {k.tag}
                          </span>
                          <span style={{ fontSize: 'var(--fs-11)', color: T.textTer, marginRight: '8px', flexShrink: 0 }}>
                            待处理{k.wrongCount}道
                          </span>
                          <span style={{
                            fontSize: 'var(--fs-11)', fontWeight: 700, flexShrink: 0,
                            color: colorForAccuracy(k.accuracy), minWidth: '38px', textAlign: 'right'
                          }}>
                            {k.accuracy == null ? '全时段' : `${k.accuracy}%`}
                          </span>
                        </div>
                        <div style={{ height: '6px', borderRadius: 'var(--radius-3)', background: T.borderLight, overflow: 'hidden' }}>
                          <div style={{
                            height: '100%', width: `${Math.max(0, Math.min(100, k.accuracy ?? Math.min(100, (k.wrongCount || 0) * 20)))}%`,
                            background: colorForAccuracy(k.accuracy), borderRadius: 'var(--radius-3)',
                            transition: 'width 0.3s ease'
                          }} />
                        </div>
                      </div>
                    ))}
                  </div>
                )}

                {/* 老师建议 */}
                {teacherAdvice && (
                  <div style={{
                    marginTop: '14px', background: 'var(--accent-soft)', borderRadius: 'var(--radius-sm)',
                    padding: '12px 14px', border: '1px solid #C4B5FD'
                  }}>
                    <div style={{ fontSize: 'var(--fs-12)', fontWeight: 600, color: T.accent, marginBottom: '4px' }}>
                      老师建议
                    </div>
                    <div style={{ fontSize: 'var(--fs-13)', color: '#6D28D9', lineHeight: 1.6 }}>
                      {teacherAdvice}
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>

          {/* 下载 PDF（次要操作） */}
          <div style={{ padding: '0 12px 20px' }}>
            <button
              onClick={handleDownloadPDF}
              disabled={generating || !currentStudent || !hasReportData}
              style={{
                width: '100%', padding: '12px', borderRadius: 'var(--radius-sm)', border: '1px solid ' + T.borderLight,
                background: T.card, color: T.textSec, fontSize: 'var(--fs-14)', fontWeight: 500,
                display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '6px',
                cursor: generating || !currentStudent || !hasReportData ? 'not-allowed' : 'pointer', opacity: generating || !currentStudent || !hasReportData ? 0.5 : 1
              }}
            >
              {generating ? '生成中...' : <Download size={16} />}
              {generating ? '正在生成 PDF...' : (hasReportData ? '下载完整报告 PDF' : '本周期无学习数据')}
            </button>
          </div>
        </>
      )}
    </div>
  )
}