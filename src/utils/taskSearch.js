/**
 * 批改中心任务搜索匹配（2027-01-02）。
 *
 * 背景：页码审计 health 只给卷号前缀样本（如未出框 9 卷），但批改中心
 * 列表不显示卷号、也没有搜索框，巡检拿到前缀也定位不到是哪一份卷，
 * 逐卷点验无从下手。搜索须认：卡片自身 id（作业 task / 重练 exam）、
 * 重练卡背后答卷 task id（taskIds，审计样本是 tasks 表 id）、学生名、卷名。
 * 空关键词全匹配；大小写不敏感；子串匹配（前缀即可）。
 */
export const matchesTaskSearch = (item, keyword) => {
  const kw = String(keyword || '').trim().toLowerCase()
  if (!kw) return true
  if (!item) return false
  const haystacks = [item.id, item.studentName, item.name, ...(Array.isArray(item.taskIds) ? item.taskIds : [])]
  return haystacks.some((v) => String(v || '').toLowerCase().includes(kw))
}
