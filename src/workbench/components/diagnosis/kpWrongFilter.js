/**
 * kpWrongFilter.js — 诊断页 Top3「看错题抽屉 / 组同类卷」共用的考点精确过滤。
 *
 * 口径与服务端 diagnosisAggregateService + 学生档案 kpExact 完全一致：
 * 数学、非诊断卷、lifecycle 非 mastered = 待处理；考点归一 knowledge_point
 * 优先、无则首个 manual/ai 标签；完全相等才入列；按 question_id 去重。
 * 这样抽屉条数 = 卡上 pendingCount，组卷题单 = 抽屉同一批题，不再各算一份。
 */
export function primaryKpOf(wq) {
  const q = wq?.question || wq || {}
  return String(q.knowledge_point || '').trim()
    || String((Array.isArray(q.manual_tags) && q.manual_tags[0])
      || (Array.isArray(q.ai_tags) && q.ai_tags[0])
      || (Array.isArray(q.tags) && q.tags[0]) || '').trim()
}

export function filterKpPendingWrong(list = [], kp = '') {
  const target = String(kp || '').trim()
  if (!target) return []
  const seen = new Set()
  const out = []
  for (const wq of list || []) {
    const q = wq?.question || wq || {}
    if ((wq?.lifecycle_status || 'new') === 'mastered') continue
    if (String(wq?.subject || q.subject || '数学') !== '数学') continue
    if (String(q.source_kind || '') === 'diagnosis') continue
    if (primaryKpOf(wq) !== target) continue
    const qid = wq?.question_id || q.id || ''
    if (qid) {
      if (seen.has(qid)) continue
      seen.add(qid)
    }
    out.push(wq)
  }
  return out
}
