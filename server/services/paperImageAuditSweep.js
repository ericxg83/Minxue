/**
 * 试卷图加载失败 + 选择题未判定诊断清扫（2026-12-28 截图事故）。
 *
 * 事故：陆晨曦「数学作业 12/24 18:06」17 题已确认 14，剩 1/2/11 三道
 * 选择题 AI未判定，复核页主区域整片空白只显「图片加载失败+重试」。
 * 本地无生产库凭据，诊断在服务端跑、只回计数/状态码进 health
 * （不带学生名/题干/答案/完整 URL，守 health 只露计数口径）：
 *   ① 目标卷：按学生名+日期+题数定位，逐页图/题目图探活
 *      （原址与 OSS 处理址分别探，区分签名失效/处理参数坏/对象丢失），
 *      3 道未判定题只报答案齐全类别（学生有无/参考形态/异常原因有无）。
 *   ② 存量：近 30 天任务页图探活失败计数 + 未判定选择题分类计数。
 * 探活走 GET 读到响应头即取消 body，不拉整图烧流量；并发限 4。
 */
import { query, TABLES } from '../config/neon.js'
import { sweepIntervalMs } from '../utils/sweepInterval.js'
import { signOwnOssUrl } from '../utils/ossSignedUrl.js'

let _running = false
let _scheduled = false
let _startedAt = null
let _lastRun = null
export const getPaperImageAuditDiagnostics = () => (
  _lastRun
    ? { running: _running, scheduled: _scheduled, startedAt: _startedAt, ..._lastRun }
    : { running: _running, scheduled: _scheduled, startedAt: _startedAt, lastRun: null }
)

export function classifyUrlShape(url) {
  const raw = String(url || '').trim()
  if (!raw) return { present: false }
  let u
  try { u = new URL(raw) } catch { return { present: true, parseable: false, len: raw.length } }
  const keys = [...u.searchParams.keys()]
  return {
    present: true,
    parseable: true,
    host: u.hostname,
    ext: (u.pathname.match(/\.([a-z0-9]+)$/i) || [])[1]?.toLowerCase() || null,
    queryKeys: keys,
    signed: keys.some(k => /signature|expires|ossaccesskeyid|security-token/i.test(k)),
    hasProcess: keys.some(k => /x-oss-process/i.test(k)),
  }
}

export function ossProcessedVariant(url) {
  const raw = String(url || '').trim()
  if (!raw || /[?&]x-oss-process=/i.test(raw)) return null
  const sep = raw.includes('?') ? '&' : '?'
  return `${raw}${sep}x-oss-process=image/resize,w_1280/format,webp/quality,q_80`
}

async function probe(url) {
  if (!url) return null
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), 10_000)
  try {
    const resp = await fetch(url, { signal: ctrl.signal, redirect: 'follow' })
    const out = { status: resp.status, type: resp.headers.get('content-type') || null, len: resp.headers.get('content-length') || null }
    // 403 时读 OSS 错误码定性（AccessDenied/SignatureDoesNotMatch/NoSuchKey…），只报码不报全文
    if (resp.status === 403 || resp.status === 404) {
      try {
        const text = await resp.text()
        out.ossCode = (text.match(/<Code>([^<]+)<\/Code>/) || [])[1] || null
        out.ossMessage = ((text.match(/<Message>([^<]+)<\/Message>/) || [])[1] || '').slice(0, 120) || null
      } catch { /* 读不到错误体不阻断探活 */ }
    } else {
      try { await resp.body?.cancel() } catch { /* 探活只看响应头 */ }
    }
    return out
  } catch (e) {
    return { status: 0, error: e?.name === 'AbortError' ? 'timeout' : String(e?.cause?.code || e?.message || e).slice(0, 60) }
  } finally { clearTimeout(timer) }
}

async function probeAll(urls) {
  const out = new Array(urls.length)
  let i = 0
  const workers = Array.from({ length: Math.min(4, urls.length) }, async () => {
    while (i < urls.length) { const idx = i++; out[idx] = await probe(urls[idx]) }
  })
  await Promise.all(workers)
  return out
}

const answerForm = (a) => {
  const s = String(a || '').trim()
  if (!s) return 'empty'
  if (/^[A-Ha-h]$/.test(s)) return 'letter'
  if (/见解析|人工补充|待人工|答案不唯一/.test(s)) return 'placeholder'
  return 'other'
}

export async function sweepPaperImageAudit() {
  if (_running) return _lastRun
  _running = true
  _startedAt = new Date().toISOString()
  try {
    // 目标卷：陆晨曦 12/24 创建、17 题（非删非排除）
    const { rows: targets } = await query(
      `SELECT t.id, t.status, t.created_at, t.image_url, t.images, t.content_hash,
              (SELECT COUNT(*)::int FROM ${TABLES.QUESTIONS} q
                WHERE q.task_id = t.id AND q.deleted_at IS NULL
                  AND COALESCE(q.review_status,'') <> 'exclude') AS qcount
         FROM ${TABLES.TASKS} t
         JOIN ${TABLES.STUDENTS} s ON s.id = t.student_id
        WHERE s.name = $1
          AND t.created_at >= '2026-12-24T00:00:00+08:00'
          AND t.created_at < '2026-12-25T00:00:00+08:00'
        ORDER BY t.created_at DESC LIMIT 10`, ['陆晨曦'])
    const target = targets.find(t => t.qcount === 17) || targets[0] || null
    let targetOut = null
    if (target) {
      const { rows: qs } = await query(
        `SELECT question_number, question_type, page_number, student_answer, answer,
                is_correct, review_status, answer_exception_reason, answer_source,
                confidence, image_url
           FROM ${TABLES.QUESTIONS}
          WHERE task_id = $1 AND deleted_at IS NULL
            AND COALESCE(review_status,'') <> 'exclude'
          ORDER BY question_number NULLS LAST, created_at`, [target.id])
      const pageUrls = []
      const imgs = Array.isArray(target.images) ? target.images : []
      for (const im of imgs) if (im?.image_url) pageUrls.push(im.image_url)
      if (!pageUrls.length && target.image_url) pageUrls.push(target.image_url)
      const unjudged = qs.filter(q => q.is_correct === null)
      const probeUrls = []
      const probeMeta = []
      pageUrls.forEach((u, idx) => {
        probeUrls.push(u); probeMeta.push({ kind: 'page', idx, variant: 'orig', shape: classifyUrlShape(u) })
        // 签名对照（2026-12-28 全量403）：分清对象丢失 vs bucket 不许匿名读
        probeUrls.push(signOwnOssUrl(u)); probeMeta.push({ kind: 'page', idx, variant: 'signed' })
        const v = ossProcessedVariant(u)
        if (v) { probeUrls.push(v); probeMeta.push({ kind: 'page', idx, variant: 'processed' }) }
      })
      unjudged.forEach(q => {
        if (q.image_url && !pageUrls.includes(q.image_url)) {
          probeUrls.push(q.image_url)
          probeMeta.push({ kind: 'question', no: q.question_number, variant: 'orig', shape: classifyUrlShape(q.image_url) })
          const v = ossProcessedVariant(q.image_url)
          if (v) { probeUrls.push(v); probeMeta.push({ kind: 'question', no: q.question_number, variant: 'processed' }) }
        }
      })
      const results = await probeAll(probeUrls)
      targetOut = {
        taskPrefix: String(target.id).slice(0, 8),
        status: target.status,
        qcount: target.qcount,
        pageCount: pageUrls.length,
        judged: qs.filter(q => q.is_correct !== null).length,
        unjudged: unjudged.map(q => ({
          no: q.question_number, type: q.question_type, page: q.page_number,
          student: String(q.student_answer || '').trim() ? 'present' : 'empty',
          studentForm: answerForm(q.student_answer),
          refForm: answerForm(q.answer),
          review: q.review_status ? 'present' : 'none',
          reason: q.answer_exception_reason ? String(q.answer_exception_reason).slice(0, 40) : null,
          source: q.answer_source || null,
          conf: q.confidence,
          imgSameAsPage: pageUrls.includes(q.image_url),
          imgShape: classifyUrlShape(q.image_url),
        })),
        probes: probeMeta.map((m, i) => ({ ...m, ...results[i] })),
      }
      const { rows: hashRows } = await query(
        `SELECT COUNT(*)::int AS same_hash_tasks FROM ${TABLES.TASKS}
          WHERE content_hash IS NOT NULL AND content_hash = $1 AND id <> $2`,
        [target.content_hash, target.id])
      const { rows: refRows } = await query(
        `SELECT COUNT(*)::int AS same_url_refs FROM ${TABLES.TASKS}
          WHERE id <> $1 AND (image_url = ANY($2::text[]) OR images::text LIKE '%' || $3 || '%')`,
        [target.id, pageUrls, pageUrls[0] || '___none___'])
      const { rows: stemRows } = await query(
        `SELECT question_number, length(COALESCE(content,'')) AS stem_len,
                (options IS NOT NULL AND options::text NOT IN ('[]','null')) AS has_options
           FROM ${TABLES.QUESTIONS}
          WHERE task_id = $1 AND deleted_at IS NULL AND is_correct IS NULL
          ORDER BY question_number`, [target.id])
      targetOut.hasContentHash = !!target.content_hash
      targetOut.sameHashTasks = hashRows[0]?.same_hash_tasks ?? null
      targetOut.sameUrlRefs = refRows[0]?.same_url_refs ?? null
      targetOut.unjudgedStems = stemRows
    }
    // 存量：近30天任务页图探活（限120卷）+ 未判定选择题分类
    const { rows: recent } = await query(
      `SELECT id, image_url, images FROM ${TABLES.TASKS}
        WHERE created_at >= NOW() - INTERVAL '30 days'
          AND (image_url IS NOT NULL OR images IS NOT NULL)
        ORDER BY created_at DESC LIMIT 120`)
    const stockUrls = []
    for (const t of recent) {
      const imgs = Array.isArray(t.images) ? t.images : []
      const urls = imgs.map(im => im?.image_url).filter(Boolean)
      if (!urls.length && t.image_url) urls.push(t.image_url)
      stockUrls.push(...urls)
    }
    const stockResults = await probeAll(stockUrls)
    const byStatus = {}
    for (const r of stockResults) byStatus[r?.status ?? 'null'] = (byStatus[r?.status ?? 'null'] || 0) + 1
    const signedResults = await probeAll(stockUrls.map(u => signOwnOssUrl(u)))
    const byStatusSigned = {}
    for (const r of signedResults) byStatusSigned[r?.status ?? 'null'] = (byStatusSigned[r?.status ?? 'null'] || 0) + 1
    const { rows: choiceRows } = await query(
      `SELECT
         COUNT(*)::int AS total,
         COUNT(*) FILTER (WHERE COALESCE(btrim(student_answer),'') <> ''
                            AND COALESCE(btrim(answer),'') <> '')::int AS both_present,
         COUNT(*) FILTER (WHERE COALESCE(btrim(student_answer),'') = '')::int AS student_empty,
         COUNT(*) FILTER (WHERE COALESCE(btrim(answer),'') = '')::int AS ref_empty,
         COUNT(*) FILTER (WHERE answer ~ '见解析|人工补充|待人工|答案不唯一')::int AS ref_placeholder,
         COUNT(*) FILTER (WHERE review_status IS NOT NULL)::int AS human_touched
       FROM ${TABLES.QUESTIONS}
      WHERE deleted_at IS NULL AND is_correct IS NULL
        AND question_type IN ('choice','single_choice','multiple_choice','选择题')`)
    _lastRun = {
      at: new Date().toISOString(),
      target: targetOut,
      targetCandidates: targets.map(t => ({ prefix: String(t.id).slice(0, 8), qcount: t.qcount, status: t.status })),
      stock: { tasks: recent.length, pageImages: stockUrls.length, byStatus, byStatusSigned },
      unjudgedChoice: choiceRows[0] || null,
      bothPresentChoice: (await query(
        `SELECT COUNT(*)::int AS total,
                COUNT(*) FILTER (WHERE q.review_status IS NOT NULL)::int AS human_touched,
                COUNT(*) FILTER (WHERE q.answer_exception_reason IS NOT NULL)::int AS has_reason,
                COUNT(*) FILTER (WHERE t.status = 'reviewed')::int AS task_reviewed,
                COUNT(*) FILTER (WHERE q.review_status IS NULL
                                   AND q.answer_exception_reason IS NULL)::int AS clean
           FROM ${TABLES.QUESTIONS} q JOIN ${TABLES.TASKS} t ON t.id = q.task_id
          WHERE q.deleted_at IS NULL AND q.is_correct IS NULL
            AND q.question_type IN ('choice','single_choice','multiple_choice','选择题')
            AND COALESCE(btrim(q.student_answer),'') <> ''
            AND COALESCE(btrim(q.answer),'') <> ''`)).rows[0] || null,
    }
    return _lastRun
  } finally { _running = false }
}

export function schedulePaperImageAuditSweep(env = process.env) {
  // 一次性事故诊断（2026-12-28）已结案：旧存储整桶按负责人拍板放弃，
  // 每 30 分钟再探一遍近 30 天页图（原址+签名址各一轮 GET）只烧
  // Render 带宽与 Neon 传输，不再产生新结论。默认停排程；再遇同类
  // 事故设 PAPER_IMAGE_AUDIT=1 重启即可恢复探活，代码与 health 计数保留。
  if (env.PAPER_IMAGE_AUDIT !== '1') {
    _scheduled = false
    console.log('🖼️ 试卷图探活诊断：已停排程（事故已结案，需要时设 PAPER_IMAGE_AUDIT=1）')
    return false
  }
  _scheduled = true
  const run = async (trigger) => {
    try { await sweepPaperImageAudit() }
    catch (e) { console.error(`[paper_image_audit] (${trigger}) 异常:`, e.message) }
  }
  setTimeout(() => run('startup'), 20_000).unref?.()
  setInterval(() => run('interval'), sweepIntervalMs(30 * 60_000, env)).unref?.()
  console.log('🖼️ 试卷图探活诊断：已排程（启动后 20s 首扫，之后每 30min）')
  return true
}
