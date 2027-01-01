/**
 * 题目页码缺失量化 + 试卷分类诊断计数（2026-12-26 陈昊煜英语卷实锤后补，
 * 2026-12-28 扩分类计数）。
 *
 * 老卷题目 page_number 全缺失/全为 1、多页图却全挂第 1 页，复核页量框
 * 清单混入别页题、整页无框。此前只有个案、没有受影响卷数。只读清扫：
 * 启动后跑一次、之后每 6 小时，计数进 health（只给计数，不带学生/卷名，
 * health 是免登录接口）。不改任何数据；子集量框已按此形态兜底出框，
 * 量化数字决定要不要再做页码回填。
 *
 * 分类计数口径与 classifyBoxPaper 对齐（主类按页码数据形态；形态
 * traits 在 SQL 里按题干正则近似：选择题密排=带 A/B 选项题过半，
 * 语篇完形=带空位题过半且（选项过半或英文题过半））。另计：
 * 子集卷（全挂第1页）已出框覆盖（subsetV=7 缓存框题数 vs 整卷题数：
 * 全覆盖/部分覆盖/未出框），部分缺失卷无题挂的空页数——剩余旧卷
 * 逐卷点验与部分缺失处理都以此为据，不靠个案记忆。
 * 2027-01-02：未出框9卷/部分缺失2卷只有总数、巡检无从定位是哪几卷，
 * 逐卷点验连着几轮只能写「待点验」。与 orphanSamples 同口径带卷号
 * 前缀样本（left(id,8)+页数+题数，最多12条，不带学生/卷名/完整id，
 * 前缀打不开卷、health 免登录也不泄内容），点验有着落。
 * 同日逐卷点验9卷全为已确认旧卷、原图在已放弃的旧阿里存储（aliyuncs）
 * 打不开，框无从量、页面已明示占位。审计再拆一档 unboxedImageUnavailable
 * （全部页图都是旧阿里址），unboxedSamples 只给还能点验的卷，
 * 免得每轮巡检对着同一批死图重复点验、把「未出框9」当新故障。
 * 同日部分缺失2卷（5f28cff7/23de7403）点验同为死图旧卷：partial 同拆
 * partialImageUnavailable，partialSamples 只给还能点验的卷。
 */
import { query, TABLES } from '../config/neon.js'
import { sweepIntervalMs } from '../utils/sweepInterval.js'

let _diag = null
export const getPageNumberAuditDiagnostics = () => _diag

// pg 连接失败常抛 AggregateError，message 只有「AggregateError」四个字，
// 真因在 e.errors 里（2027-01-01 开机审计失败 health 只报 AggregateError
// 无从判断）。展开内层错误码/信息，截断防 health 膨胀。
export const formatAuditError = (e) => {
  const inner = Array.isArray(e?.errors)
    ? e.errors.map((x) => x?.code || x?.message || String(x)).filter(Boolean)
    : []
  const base = String(e?.message || e || 'unknown')
  const detail = inner.length ? `${base}: ${[...new Set(inner)].join('; ')}` : base
  return detail.slice(0, 200)
}

// 样本整形：只留卷号前缀+页数+题数，截断12条；非数组/坏行丢弃，
// 防 health 膨胀与意外字段透传。
export const shapeAuditSamples = (rows) => (Array.isArray(rows) ? rows : [])
  .filter((x) => x && typeof x.task === 'string' && x.task.length === 8)
  .slice(0, 12)
  .map((x) => ({
    task: x.task,
    images: Number(x.images) || 0,
    questions: Number(x.questions) || 0,
  }))

let _running = false
let _retryTimer = null
let _retriedSinceSuccess = false
export const sweepPageNumberAudit = async () => {
  if (_running) return _diag
  _running = true
  try {
    const { rows } = await query(`
      WITH task_pages AS (
        SELECT t.id, t.result,
               CASE WHEN jsonb_typeof(t.images) = 'array'
                    THEN jsonb_array_length(t.images) ELSE 0 END AS image_count,
               -- 全部页图都是已放弃的旧阿里址 = 原图不可用、框无从量
               (jsonb_typeof(t.images) = 'array' AND jsonb_array_length(t.images) > 0
                AND NOT EXISTS (
                  SELECT 1 FROM jsonb_array_elements(t.images) e
                  WHERE COALESCE(CASE WHEN jsonb_typeof(e) = 'object'
                                      THEN e ->> 'image_url' ELSE e #>> '{}' END, '')
                        NOT LIKE '%.aliyuncs.com/%'
                )) AS image_unavailable
        FROM ${TABLES.TASKS} t
      ),
      task_qs AS (
        SELECT q.task_id,
               COUNT(*)::int AS q_count,
               MAX(COALESCE(q.page_number, 1))::int AS max_page,
               COUNT(DISTINCT COALESCE(q.page_number, 1))::int AS distinct_pages,
               COUNT(*) FILTER (WHERE q.question_type = 'choice' OR (jsonb_typeof(q.options) = 'array' AND jsonb_array_length(q.options) >= 2) OR (q.content ~ '(^|\\s)A[.、．)]' AND q.content ~ '(^|\\s)B[.、．)]'))::int AS choice_like,
               COUNT(*) FILTER (WHERE q.content ~ '_{2,}|（\\s*）|\\(\\s*\\)')::int AS blank_like,
               COUNT(*) FILTER (WHERE q.content ~ '([A-Za-z]{2,}[^A-Za-z]+){3}[A-Za-z]{2,}'
                                  AND length(regexp_replace(q.content, '[^A-Za-z]', '', 'g'))
                                      > length(regexp_replace(q.content, '[^\\u4e00-\\u9fff]', '', 'g')))::int AS english_like
        FROM ${TABLES.QUESTIONS} q
        WHERE q.deleted_at IS NULL AND q.task_id IS NOT NULL
        GROUP BY q.task_id
      ),
      subset_boxed AS (
        SELECT tp.id,
               COUNT(DISTINCT k.key)::int AS boxed_questions
        FROM task_pages tp
        LEFT JOIN LATERAL (
          SELECT e.value AS entry
          FROM jsonb_each(CASE WHEN jsonb_typeof(tp.result -> 'refinedBoxesStable') = 'object'
                               THEN tp.result -> 'refinedBoxesStable' ELSE '{}'::jsonb END) e
          WHERE (e.value ->> 'subsetV') = '7'
        ) ent ON true
        LEFT JOIN LATERAL jsonb_each(CASE WHEN jsonb_typeof(ent.entry -> 'boxes') = 'object'
                                          THEN ent.entry -> 'boxes' ELSE '{}'::jsonb END) k ON true
        GROUP BY tp.id
      ),
      classified AS (
        SELECT tp.id, tp.image_count, tp.image_unavailable, tq.q_count, tq.max_page, tq.distinct_pages,
               COALESCE(sb.boxed_questions, 0) AS boxed_questions,
               (tp.image_count >= 2 AND tq.q_count >= 4 AND tq.max_page <= 1) AS is_all_first,
               (tp.image_count >= 2 AND tq.q_count >= 4 AND tq.distinct_pages < tp.image_count
                AND tq.max_page > 1) AS is_partial,
               (tq.q_count >= 3 AND tq.choice_like >= CEIL(tq.q_count / 2.0)) AS tight_options,
               (tq.q_count >= 3 AND tq.blank_like >= CEIL(tq.q_count / 2.0)
                AND (tq.choice_like >= CEIL(tq.q_count / 2.0)
                     OR tq.english_like >= CEIL(tq.q_count / 2.0))) AS passage_cloze
        FROM task_pages tp
        JOIN task_qs tq ON tq.task_id = tp.id
        LEFT JOIN subset_boxed sb ON sb.id = tp.id
      )
      SELECT
        COUNT(*) FILTER (WHERE image_count >= 2)::int AS multi_image_tasks,
        COUNT(*) FILTER (WHERE is_all_first)::int AS all_on_page1_tasks,
        COALESCE(SUM(q_count) FILTER (WHERE is_all_first), 0)::int AS all_on_page1_questions,
        COUNT(*) FILTER (WHERE is_partial)::int AS partial_page_tasks,
        COUNT(*) FILTER (WHERE is_partial AND image_unavailable)::int AS partial_image_unavailable_tasks,
        COUNT(*) FILTER (WHERE image_count >= 2 AND q_count >= 4
                           AND NOT is_all_first AND NOT is_partial)::int AS regular_tasks,
        COUNT(*) FILTER (WHERE image_count >= 2 AND tight_options)::int AS tight_options_tasks,
        COUNT(*) FILTER (WHERE image_count >= 2 AND passage_cloze)::int AS passage_cloze_tasks,
        COUNT(*) FILTER (WHERE is_all_first AND boxed_questions >= q_count)::int AS subset_fully_boxed_tasks,
        COUNT(*) FILTER (WHERE is_all_first AND boxed_questions > 0 AND boxed_questions < q_count)::int AS subset_partly_boxed_tasks,
        COUNT(*) FILTER (WHERE is_all_first AND boxed_questions = 0)::int AS subset_unboxed_tasks,
        COUNT(*) FILTER (WHERE is_all_first AND boxed_questions = 0 AND image_unavailable)::int AS subset_unboxed_image_unavailable_tasks,
        COALESCE(SUM(GREATEST(image_count - distinct_pages, 0)) FILTER (WHERE is_partial), 0)::int AS partial_empty_pages,
        (SELECT COALESCE(jsonb_agg(jsonb_build_object(
                   'task', left(c.id::text, 8), 'images', c.image_count, 'questions', c.q_count)
                   ORDER BY c.q_count DESC), '[]'::jsonb)
           FROM (SELECT * FROM classified
                  WHERE is_all_first AND boxed_questions = 0 AND NOT image_unavailable
                  ORDER BY q_count DESC LIMIT 12) c) AS subset_unboxed_samples,
        (SELECT COALESCE(jsonb_agg(jsonb_build_object(
                   'task', left(c.id::text, 8), 'images', c.image_count, 'questions', c.q_count)
                   ORDER BY c.q_count DESC), '[]'::jsonb)
           FROM (SELECT * FROM classified
                  WHERE is_partial AND NOT image_unavailable
                  ORDER BY q_count DESC LIMIT 12) c) AS partial_samples
      FROM classified
    `)
    const r = rows[0] || {}
    _retriedSinceSuccess = false
    _diag = {
      at: new Date().toISOString(),
      multiImageTasks: r.multi_image_tasks ?? null,
      allOnPage1Tasks: r.all_on_page1_tasks ?? null,
      allOnPage1Questions: r.all_on_page1_questions ?? null,
      partialPageTasks: r.partial_page_tasks ?? null,
      // 分类诊断计数（2026-12-28）：主类 regular/all-first/partial +
      // 形态 tight-options/passage-cloze（题干正则近似）+ 子集卷框
      // 覆盖三档 + 部分缺失卷空页数。并排/坏框靠量框时锚点与成品框
      // 判定，仍看 refineBoxesHistory 的 paperClass.traits，不在此近似。
      classCounts: {
        regular: r.regular_tasks ?? null,
        pageDataAllFirst: r.all_on_page1_tasks ?? null,
        pageDataPartial: r.partial_page_tasks ?? null,
        tightOptions: r.tight_options_tasks ?? null,
        passageCloze: r.passage_cloze_tasks ?? null,
      },
      subsetBoxCoverage: {
        fullyBoxed: r.subset_fully_boxed_tasks ?? null,
        partlyBoxed: r.subset_partly_boxed_tasks ?? null,
        unboxed: r.subset_unboxed_tasks ?? null,
        // 其中原图已失效（旧阿里存储已放弃）、框无从量的卷数；
        // unboxed - 此数 = 还能逐卷点验的卷，样本只给后者。
        unboxedImageUnavailable: r.subset_unboxed_image_unavailable_tasks ?? null,
        unboxedSamples: shapeAuditSamples(r.subset_unboxed_samples),
      },
      partialEmptyPages: r.partial_empty_pages ?? null,
      // 部分缺失里原图已失效的卷数；partialPageTasks - 此数 = 还能点验
      // 的卷，partialSamples 只给后者（与 unboxed 同口径）。
      partialImageUnavailable: r.partial_image_unavailable_tasks ?? null,
      partialSamples: shapeAuditSamples(r.partial_samples),
    }
  } catch (e) {
    _diag = { at: new Date().toISOString(), error: formatAuditError(e) }
    // 开机时数据库连接偶发失败不该让计数空缺 6 小时（下一周期才重试）：
    // 失败后 90 秒补跑一次，只读清扫无副作用；补跑再失败就等正常周期。
    if (!_retryTimer && !_retriedSinceSuccess) {
      _retriedSinceSuccess = true
      _retryTimer = setTimeout(() => {
        _retryTimer = null
        sweepPageNumberAudit().catch(() => {})
      }, 90 * 1000)
      _retryTimer.unref?.()
    }
  } finally {
    _running = false
  }
  return _diag
}

export const schedulePageNumberAuditSweep = () => {
  setTimeout(() => { sweepPageNumberAudit().catch(() => {}) }, 20000).unref?.()
  setInterval(() => { sweepPageNumberAudit().catch(() => {}) }, sweepIntervalMs(6 * 3600 * 1000)).unref?.()
}
