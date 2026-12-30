import { useEffect, useState, useCallback, useRef } from 'react'
import { Bell, X, CheckCircle2, AlertCircle, Clock, Sparkles, Loader2, ChevronRight } from 'lucide-react'
import { useNavigate } from 'react-router-dom'
import EmptyState from './EmptyState'
import { getTasksSummary, getInProgressTasks } from '../services/apiService'
import { isBackendSuspended } from '../services/httpCore'
import dayjs from 'dayjs'

const statusCfg = {
  done: { text: '批改完成', color: 'var(--success)', bg: 'var(--success-soft)' },
  failed: { text: '识别失败', color: 'var(--danger)', bg: 'var(--danger-soft)' },
  processing: { text: '批改中', color: 'var(--primary)', bg: 'var(--primary-soft)' },
  pending: { text: '排队中', color: 'var(--warning)', bg: 'var(--warning-soft)' }
}

const formatElapsed = (sec) => {
  const s = Number(sec) || 0
  if (s < 60) return `${s} 秒`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m} 分${s % 60} 秒`
  const h = Math.floor(m / 60)
  return `${h} 小时${m % 60} 分`
}

export default function NotificationsPanel({ onClose, onOpenTask, onOpenTasksPage, onOpenWrongBook }) {
  const navigate = useNavigate()
  const [summary, setSummary] = useState(null)
  const [inProgress, setInProgress] = useState([])
  const [loading, setLoading] = useState(true)
  // 加载失败态：此前 catch 只进 console，面板把「加载失败」渲染成「暂无新通知」，
  // 老师会误信真的没有通知（铃铛里的「识别失败」提醒正是老师需要看的）
  const [loadError, setLoadError] = useState(null)
  // 正在打开的任务：拉完整任务详情有网络往返，按钮上给出反馈并防重复点击
  const [openingId, setOpeningId] = useState(null)
  const activeRef = useRef(true)

  const load = useCallback(async () => {
    try {
      const [sum, prog] = await Promise.all([
        getTasksSummary(false),
        getInProgressTasks(50).catch(() => ({ success: false, tasks: [] }))
      ])
      if (activeRef.current && sum?.success) { setSummary(sum.summary); setLoadError(null) }
      if (activeRef.current && prog?.success) setInProgress(prog.tasks || [])
    } catch (e) {
      console.error('加载通知失败:', e)
      if (activeRef.current) setLoadError(e?.message || '加载通知失败')
    } finally {
      if (activeRef.current) setLoading(false)
    }
  }, [])

  // 点击任务 = 直达该任务的结果页；未完成/重练卷无结果可看时落到作业列表。
  // 上层（App）负责补学生上下文与决定落地页，面板只负责把任务交出去。
  const handleOpenTask = async (task) => {
    if (!task?.id || openingId) return
    setOpeningId(task.id)
    try {
      if (onOpenTask) {
        await onOpenTask(task)
      } else {
        onClose()
        navigate('/tasks')
      }
    } catch (e) {
      console.error('打开任务失败:', e)
    } finally {
      setOpeningId(null)
    }
  }

  useEffect(() => {
    // 面板打开期间 15s 轮询，与 PC Dashboard 看板同节奏；
    // load 提到组件级 useCallback 供错误态「重试」按钮复用，
    // active 标记用 ref 承接，卸载后不得再 setLoadError/setLoading。
    activeRef.current = true
    load()
    // 后端暂停期不空转轮询（首次打开与手动重试照常发，能明示暂停原因）；
    // 退避到期后自动续查，最迟 5 分钟发现恢复。
    const id = setInterval(() => { if (isBackendSuspended()) return; load() }, 15000)
    return () => { activeRef.current = false; clearInterval(id) }
  }, [load])

  const statCards = [
    { key: 'pendingReview', label: '待确认', value: summary?.pendingReview ?? 0, icon: Clock, color: 'var(--warning)', onClick: () => onOpenTasksPage?.() },
    { key: 'inProgressCount', label: '批改中', value: summary?.inProgressCount ?? 0, icon: Loader2, color: 'var(--primary)', onClick: () => onOpenTasksPage?.() },
    { key: 'todayNewWrongQuestions', label: '今日新增错题', value: summary?.todayNewWrongQuestions ?? 0, icon: Sparkles, color: 'var(--primary)', onClick: () => onOpenWrongBook?.() }
  ]

  const hasContent = !loading && summary && (
    summary.totalNotifications > 0 ||
    summary.inProgressCount > 0 ||
    summary.todayNewWrongQuestions > 0 ||
    (summary.recentTasks || []).length > 0 ||
    inProgress.length > 0
  )

  return (
    <div className="absolute inset-0 z-[100] animate-fade-in" style={{ background: 'rgba(0,0,0,0.3)' }}>
      <div
        className="absolute bottom-0 left-0 right-0 animate-slide-up"
        style={{
          background: '#fff',
          borderRadius: 'var(--radius-16) var(--radius-16) 0 0',
          maxHeight: '75vh',
          overflow: 'hidden',
          display: 'flex',
          flexDirection: 'column'
        }}
      >
        <div className="flex items-center justify-between px-4 py-3 border-b" style={{ borderColor: 'var(--bg-secondary)' }}>
          <h3 style={{ fontSize: 'var(--fs-16)', fontWeight: 600, color: 'var(--text)' }}>通知</h3>
          <button
            onClick={onClose}
            className="w-7 h-7 rounded-lg flex items-center justify-center"
            style={{ background: 'var(--bg-hover)' }}
            aria-label="关闭通知"
          >
            <X size={14} style={{ color: 'var(--text-secondary)' }} />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto">
          {loading ? (
            <div className="py-16 text-center" style={{ color: 'var(--text-secondary)', fontSize: 'var(--fs-13)' }}>
              加载中...
            </div>
          ) : loadError && !hasContent ? (
            <div className="py-12 px-6 text-center">
              <AlertCircle size={32} style={{ color: 'var(--danger)', margin: '0 auto 12px' }} />
              <div style={{ fontSize: 'var(--fs-14)', fontWeight: 500, color: 'var(--text)' }}>通知加载失败</div>
              <div style={{ fontSize: 'var(--fs-12)', marginTop: 4, color: 'var(--text-secondary)' }}>{loadError}</div>
              <button
                onClick={() => { setLoading(true); setLoadError(null); load() }}
                className="mt-4 px-4 py-2 rounded-xl"
                style={{ background: 'var(--primary)', color: '#fff', fontSize: 'var(--fs-13)', fontWeight: 500 }}
              >
                重试
              </button>
            </div>
          ) : !hasContent ? (
            <EmptyState
              icon={Bell}
              iconSize={32}
              title="暂无新通知"
              description="批改完成、系统消息将在此显示"
              className="py-12"
              iconStyle={{ marginBottom: '12px' }}
              titleStyle={{ fontSize: 'var(--fs-14)', fontWeight: 500, color: 'var(--text-secondary)' }}
              descriptionStyle={{ fontSize: 'var(--fs-12)', marginTop: '4px', color: 'var(--text-secondary)' }}
            />
          ) : (
            <div style={{ padding: '14px' }}>
              {/* 统计卡片 */}
              <div className="grid grid-cols-3 gap-2 mb-4">
                {statCards.map((s) => (
                  <button
                    key={s.key}
                    onClick={() => { onClose(); s.onClick?.() }}
                    className="rounded-xl p-3 flex flex-col items-center transition-opacity active:opacity-70"
                    style={{ background: 'var(--bg)' }}
                  >
                    <s.icon size={18} style={{ color: s.color, marginBottom: '4px' }} />
                    <span style={{ fontSize: 'var(--fs-18)', fontWeight: 700, color: 'var(--text)' }}>
                      {s.value}
                    </span>
                    <span style={{ fontSize: 'var(--fs-10)', color: 'var(--text-secondary)' }}>{s.label}</span>
                  </button>
                ))}
              </div>

              {/* 批改中（2026-09-01 上线：让老师看到正在批改的进度，不止完成时才知道） */}
              {inProgress.length > 0 && (
                <div className="space-y-2 mb-4">
                  <span style={{ fontSize: 'var(--fs-12)', fontWeight: 500, color: 'var(--text-secondary)' }}>
                    批改中（{summary?.inProgressCount ?? inProgress.length}）
                  </span>
                  {inProgress.map((t) => (
                    <button
                      key={t.id}
                      onClick={() => handleOpenTask(t)}
                      disabled={!!openingId}
                      className="w-full flex items-center gap-3 rounded-xl px-3 py-2.5 text-left transition-colors"
                      style={{ background: 'var(--bg)', opacity: openingId && openingId !== t.id ? 0.5 : 1 }}
                    >
                      <div
                        className="w-8 h-8 rounded-lg flex items-center justify-center flex-shrink-0"
                        style={{
                          background: t.isStalled ? 'var(--danger-soft)' : 'var(--primary-soft)',
                          color: t.isStalled ? 'var(--danger)' : 'var(--primary)'
                        }}
                      >
                        {t.isStalled ? <AlertCircle size={16} /> : <Loader2 size={16} className="animate-spin" />}
                      </div>
                      <div className="flex-1 min-w-0">
                        <div className="flex items-center gap-1.5">
                          <span style={{ fontSize: 'var(--fs-13)', fontWeight: 500, color: 'var(--text)' }} className="truncate">
                            {t.originalName || '未命名试卷'}
                          </span>
                          <span style={{
                            fontSize: 'var(--fs-10)', padding: '1px 6px', borderRadius: 'var(--radius-8)',
                            background: t.isStalled ? 'var(--danger-soft)' : 'var(--primary-soft)',
                            color: t.isStalled ? 'var(--danger)' : 'var(--primary)',
                            whiteSpace: 'nowrap', flexShrink: 0
                          }}>
                            {t.isStalled ? '已卡 5 分钟' : '批改中'}
                          </span>
                        </div>
                        <div className="flex items-center gap-1.5 mt-0.5" style={{ fontSize: 'var(--fs-11)', color: 'var(--text-secondary)' }}>
                          {t.studentName && <span>{t.studentName}</span>}
                          {t.studentName && <span>·</span>}
                          <span>已耗时 {formatElapsed(t.elapsedSec)}</span>
                        </div>
                      </div>
                      {openingId === t.id
                        ? <Loader2 size={14} className="animate-spin flex-shrink-0" style={{ color: 'var(--primary)' }} />
                        : <ChevronRight size={14} className="flex-shrink-0" style={{ color: 'var(--text-tertiary)' }} />}
                    </button>
                  ))}
                </div>
              )}

              {/* 最近任务 */}
              {(summary.recentTasks || []).length > 0 && (
                <div className="space-y-2">
                  <span style={{ fontSize: 'var(--fs-12)', fontWeight: 500, color: 'var(--text-secondary)' }}>最近任务</span>
                  {summary.recentTasks.map((t) => {
                    const cfg = statusCfg[t.status] || statusCfg.pending
                    return (
                      <button
                        key={t.id}
                        onClick={() => handleOpenTask(t)}
                        disabled={!!openingId}
                        className="w-full flex items-center gap-3 rounded-xl px-3 py-2.5 text-left transition-colors"
                        style={{ background: 'var(--bg)', opacity: openingId && openingId !== t.id ? 0.5 : 1 }}
                      >
                        <div className="w-8 h-8 rounded-lg flex items-center justify-center flex-shrink-0" style={{ background: cfg.bg }}>
                          {t.status === 'done' ? (
                            <CheckCircle2 size={16} style={{ color: cfg.color }} />
                          ) : t.status === 'failed' ? (
                            <AlertCircle size={16} style={{ color: cfg.color }} />
                          ) : (
                            <Clock size={16} style={{ color: cfg.color }} />
                          )}
                        </div>
                        <div className="flex-1 min-w-0">
                          <div className="flex items-center gap-1.5">
                            <span style={{ fontSize: 'var(--fs-13)', fontWeight: 500, color: 'var(--text)' }} className="truncate">
                              {t.originalName || '未命名试卷'}
                            </span>
                            <span style={{
                              fontSize: 'var(--fs-10)', padding: '1px 6px', borderRadius: 'var(--radius-8)',
                              background: cfg.bg, color: cfg.color, whiteSpace: 'nowrap', flexShrink: 0
                            }}>
                              {cfg.text}
                            </span>
                          </div>
                          <div className="flex items-center gap-1.5 mt-0.5" style={{ fontSize: 'var(--fs-11)', color: 'var(--text-secondary)' }}>
                            {t.studentName && <span>{t.studentName}</span>}
                            {t.studentName && <span>·</span>}
                            <span>{dayjs(t.createdAt).format('MM/DD HH:mm')}</span>
                          </div>
                        </div>
                        {openingId === t.id
                          ? <Loader2 size={14} className="animate-spin flex-shrink-0" style={{ color: 'var(--primary)' }} />
                          : <ChevronRight size={14} className="flex-shrink-0" style={{ color: 'var(--text-tertiary)' }} />}
                      </button>
                    )
                  })}
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
