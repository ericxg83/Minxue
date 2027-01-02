// ⚠️ 必须是第一个 import：dotenv 必须先于下面所有模块求值。
// 详见 loadEnv.js 顶部注释（2026-09-21「.env 切换对 index.js 不生效」事故）。
import './loadEnv.js'
// sharp 原生内存收口（关 libvips 缓存+并发钉 1）：须先于各清扫/worker
// 模块求值，进程级全局设置才全口径生效。见 config/sharpMemory.js。
import { getSharpMemoryDiagnostics } from './config/sharpMemory.js'
import dotenv from 'dotenv'
import { dirname, resolve } from 'path'
import { fileURLToPath } from 'url'
// P15 修复（2026-10-12 R55）：/api/admin/* 鉴权中间件，防止公网无门槛调用 data-cleanup 全表删除
import { adminAuth } from './middleware/adminAuth.js'
import { gzipText } from './middleware/gzipText.js'
import { createAppAuth } from './routes/auth.js'
import {
  pendingTaskRecovery,
  describeAutoRetry,
  IN_FLIGHT_JOB_STATES,
  collectInFlightTaskIds,
} from './pendingTaskRecovery.js'
// 默认统计窗口起点必须按「本地日历日」算，⛔ 不许 toISOString（UTC 日）——见 localDaysAgoYmd 注释
import { localDaysAgoYmd } from './utils/period.js'
import { measureDiskUsage } from './utils/diskUsage.js'
import { probeCjkFontAsset } from './utils/cjkFontState.js'
import { runMigrations } from './migrations/migrationLedger.js'
import { migrateGeometryImageUrl } from './migrations/addGeometryImageUrl.js'
import { migrateLifecycleStatus } from './migrations/007_add_lifecycle_status.js'
import { migrateReviewStatus } from './migrations/008_add_review_status.js'
import { migrateQuestionCacheId } from './migrations/009_add_question_cache_id.js'
import { migrateJudgements } from './migrations/010_add_judgements_table.js'
import { migrateIsComplete } from './migrations/011_add_is_complete.js'
import { migratePracticeCount } from './migrations/012_add_practice_count.js'
import { migrateDifficulty } from './migrations/013_add_difficulty.js'
import { migratePageUnderstanding } from './migrations/014_add_page_understanding.js'
import { migrateGeometryCleanup } from './migrations/015_add_geometry_cleanup.js'
import { migrateGeometryTikzDisplay } from './migrations/016_add_tikz_display.js'
import { migrateGeometryCropType } from './migrations/017_add_geometry_crop_type.js'
import { migrateCleanGeometrySvg } from './migrations/018_add_clean_geometry_svg.js'
import { migrateSourceType } from './migrations/019_add_source_type.js'
import { migrateRetryTaskFields } from './migrations/020_add_retry_task_fields.js'
import { migrateGeometryReconstructionAsync } from './migrations/021_add_geometry_reconstruction_async.js'
import { migrateTaskSystemFields } from './migrations/022_task_system_fields.js'
import { migrateWorksheets } from './migrations/023_add_worksheets_tables.js'
import { migrateTaskImages } from './migrations/024_add_task_images.js'
import { migrateWorksheetParseStatus } from './migrations/025_add_worksheet_parse_status.js'
import { migrateDeduplicateWorksheetAnswers } from './migrations/026_dedupe_worksheet_answers.js'
import { migrateWorksheetAnswerContent } from './migrations/027_add_worksheet_answer_content.js'
import { migrateResources } from './migrations/028_add_resources.js'
import { migrateQuestionPdfUrl } from './migrations/029_add_question_pdf_url.js'
import { migrateCompleteResources } from './migrations/030_complete_resources_migration.js'
import { migrateParseProgressColumns } from './migrations/031_add_parse_progress_columns.js'
import { migrateResourceUnits } from './migrations/032_add_resource_units.js'
import { migrateWrongQuestionSelfContained } from './migrations/033_add_wrong_question_self_contained.js'
import { migrateWrongQuestionSubject } from './migrations/034_add_wrong_question_subject.js'
import { migrateErrorAnalysis } from './migrations/035_add_error_analysis.js'
import { migrateKnowledgeTables } from './migrations/036_add_knowledge_tables.js'
import { migrateVariantQuestions } from './migrations/037_add_variant_questions.js'
import { migrateVariantQuestionType } from './migrations/042_add_variant_question_type.js'
import { migrateRelaxQuestionTypeCheck } from './migrations/043_relax_question_type_check.js'
import { migrateHandoutLectures } from './migrations/045_handout_lectures.js'
import { migrateTaskNotificationRead } from './migrations/046_add_task_notification_read.js'
import { migrateTeachingQuestionTypes } from './migrations/047_teaching_question_types.js'
import { migrateTeachingQuestionTypeAuto } from './migrations/048_teaching_question_type_auto.js'
import { migrateStudentEnrollmentStatus } from './migrations/049_add_student_enrollment_status.js'
import { migrateAiAnswerRiskReason } from './migrations/050_add_ai_answer_risk_reason.js'
import { migrateTaskContentHash } from './migrations/051_add_task_content_hash.js'
import { migrateWrongQuestionsUniqueIndex } from './migrations/052_dedupe_wrong_questions_unique_index.js'
import { migrateAiSelfCheck } from './migrations/053_ai_self_check.js'
import { migrateTaskTypeEnum } from './migrations/054_task_type_enum.js'
import { migrateFixExamPublishedInconsistency } from './migrations/055_fix_exam_published_inconsistency.js'
import { migrateGeometryManualOverride } from './migrations/056_add_geometry_manual_override.js'
import { migrateQuestionParentStem } from './migrations/057_add_question_parent_stem.js'
import { migrateWrongQuestionsLastWrongTaskId } from './migrations/058_add_wrong_questions_last_wrong_task_id.js'
import { migrateWrongQuestionsIdentitySplit } from './migrations/059_wrongbook_identity_split.js'
import { migrateTeachingMarks } from './migrations/060_teaching_marks.js'
import { migrateKaofaMultiKp } from './migrations/061_kaofa_multi_kp.js'
import { migrateKpRelations } from './migrations/062_kp_relations.js'
import { migratePaperBankQuestions } from './migrations/063_paper_bank_questions.js'
import { migrateSimilarQuestionGroups } from './migrations/064_similar_question_groups.js'
import { migrateQuestionOptionImages } from './migrations/065_add_question_option_images.js'
import { migratePaperBankFolders } from './migrations/066_paper_bank_folders.js'
import { migrateCuratedQuestions } from './migrations/067_curated_questions.js'
import { migrateCuratedChapterIds } from './migrations/068_curated_chapter_ids.js'
import { migrateDiagnosisBridge } from './migrations/069_diagnosis_bridge.js'
import { migrateQuestionsTaskNullable } from './migrations/070_questions_task_nullable.js'
import { migrateFixChenHaoyuGrade } from './migrations/071_fix_chen_haoyu_grade.js'
import { scheduleNightParse, scheduleWeeklyDiagnosis } from './services/nightParseService.js'
import { scheduleWeeklyMissingFigureCheck } from './services/missingFigureMonitorService.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
// 环境变量已在文件首行 `import './loadEnv.js'` 加载完毕。
// 原先这里才 dotenv.config()，而它**跑不过上面的静态 import** ——
// 模块级读 process.env 的配置（ANSWER_ENGINE_*、ALLOWED_ORIGIN、PORT…）全部
// 拿到 undefined 走默认值。保留此行只为兼容，实际已由 loadEnv.js 完成。
dotenv.config({ path: resolve(__dirname, '.env') })

import express from 'express'
import cors from 'cors'
import multer from 'multer'
import { query, TABLES, TASK_STATUS } from './config/neon.js'
import { uploadFilesWithRetry } from './services/uploadRetryManager.js'
import { createUploadReport, logUploadReport } from './services/uploadReportLogger.js'
import { createJudgement, batchUpdateQuestionTags, getQuestionAssets, getQuestionAssetsByType, addWrongQuestions, deleteQuestionsByTaskId, updateQuestionDenormalizedSvg, updateQuestionAssetCleanData } from './services/neonService.js'
// [人工兜底重绘] 教师手改几何结构 → 服务端确定性渲 SVG → 发布干净图 URL
import { renderGeometrySvg } from './utils/geometrySvg.js'
import { publishCleanGeometryUrl } from './utils/geom/cleanGeometryUrl.js'
import { judgeAnswer, findDirtyAnswers } from './services/judgeService.js'
import { checkQuestionCompleteness, hasFigureReference } from './utils/questionCompleteness.js'
import { isFigurePreflightSkipEnabled, MISSING_FIGURE_SKIP_REASON } from './utils/figureRequirementGuard.js'
import { isConstructionQuestion } from './utils/constructionQuestionGuard.js'
// 解析补全「从已有解析反填参考答案」用的三道闸：叙述残句 / 数值验算（与
// scripts/backfill-extract-answer-from-analysis.mjs 及 worker 主链路同口径）
import { isNarrativeAnswer } from './utils/aiParseSelfCheck.js'
import { validateArithmeticAnswer } from './utils/arithmeticAnswerValidator.js'
import { planTaskRouteChange, resolveRouteKind, shouldResetTaskName, isRouteAutoName, buildAutoTaskName, describeRouteRisk, isRouteConvertEnabled, ROUTE_CONVERT_DISABLED_MESSAGE } from './utils/taskRoute.js'
import { requeueGeometryRedrawOnRejudgeWrong } from './utils/geometryRequeueOnRejudge.js'
import { syncQuestionCompleteness, syncQuestionCompletenessQuietly } from './services/questionCompletenessSync.js'
import { computeWrongBookRisks } from './utils/wrongBookRisks.js'
import { WRONG_GATE_AUTO_SKIP_REASON } from '../src/domain/wrongGateTier.js'
import { requeueGateSkippedQuestion, sweepGateRequeue, scheduleGateRequeueSweep } from './services/wrongGateRequeue.js'
import { sweepFigureRecrop, sweepFigureInherit, scheduleFigureRecropSweep } from './services/figureRecropSweep.js'
import { sweepFigureRelocate, scheduleFigureRelocateSweep, getFigureRelocateDiagnostics, attachFigureRelocateStatus } from './services/figureRelocateSweep.js'
// 单题重算共享核心（2026-12-10）：/recompute-answer 端点与自动补扫共用；
// RECOMPUTE_CHAIN 等通道链常量也随核心迁入该模块，/ensure-analysis 在此回引。
import { recomputeQuestionAnswer, RECOMPUTE_CHAIN, RECOMPUTE_BLOCKED_MODELS, RECOMPUTE_VISION_TIMEOUT_MS, RECOMPUTE_CHAIN_BUDGET_MS, planRecomputeChain } from './services/recomputeAnswerCore.js'
import { scheduleAnswerBackfillSweep, getAnswerBackfillDiagnostics } from './services/answerBackfillSweep.js'
import { snapshot as quotaSnapshot } from './services/quotaSentinel.js'
import { getTaskRecoveryDiagnostics } from './pendingTaskRecovery.js'
import { scheduleChoiceAnswerLetterSweep, getChoiceLetterSweepDiagnostics } from './services/choiceAnswerLetterSweep.js'
import { scheduleStemTruncationSweep, getStemTruncationSweepDiagnostics } from './services/stemTruncationSweep.js'
import { schedulePaperImageAuditSweep, getPaperImageAuditDiagnostics } from './services/paperImageAuditSweep.js'
import { scheduleLostPaperRecoverySweep, getLostPaperRecoveryDiagnostics } from './services/lostPaperRecoverySweep.js'
import { scheduleUnjudgedRejudgeSweep, getUnjudgedRejudgeDiagnostics } from './services/unjudgedRejudgeSweep.js'
import { scheduleReferenceAudit, getReferenceAuditDiagnostics, getReferenceAuditLatest } from './services/referenceAuditSweep.js'
import { scheduleFigureTextStripRepairSweep } from './services/figureTextStripRepairSweep.js'
import { scheduleReferenceFragmentRepairSweep, getReferenceFragmentRepairDiagnostics } from './services/referenceFragmentRepairSweep.js'
import { schedulePageNumberAuditSweep, getPageNumberAuditDiagnostics } from './services/pageNumberAuditSweep.js'
import { reassignTaskStudent } from './services/taskReassignService.js'
import { recordManualPaper, flipManualVerdict } from './services/manualRecordService.js'
import { isGateAutoSkippedRow } from './utils/wrongGateRequeue.js'
import { normalizeOptions, formatOptionsForPrompt } from './utils/optionText.js'
import { computeTaskStats } from './utils/taskStats.js'
import { summarizeQuestionResults, classifyQuestionResult } from './utils/questionResultCaliber.js'
import { buildGradingDetailView } from './utils/gradingDetailView.js'
import { fixFileIfNeeded } from './services/uploadValidator.js'
import { recognizeAnswerImage } from './services/answerOCRService.js'
import { recognizeQuestionImage } from './services/questionOCRService.js'
import { uploadImage, deleteFile, ensureDirectUploadCors, signDirectPostUpload, headObjectMeta } from './services/ossService.js'
import { generateOSSPath } from './config/oss.js'
import { storageObjectUrl, storageKeyFromUrl, getStorageDiagnostics, scheduleStorageMaintenance } from './services/objectStorage.js'
import { signOwnOssUrl } from './utils/ossSignedUrl.js'
import { sweepIntervalMs } from './utils/sweepInterval.js'
import { validateDirectUploadFiles, isDirectUploadKey, summarizeTaskResult, DIRECT_UPLOAD_LIMITS } from './services/directUploadService.js'
import { getTaskQueue, getGeometryQueue, getQueueStats, taskWorker } from './queue.js'
import { redisManager } from './redisManager.js'
import { processTask, generateAnswerForQuestion, extractAnswerFromAnalysis, normalizeGeneratedAnswer, validateAIAnswer } from './worker.js'
// 定时回填走 LLM（backfillTags.js 的 generateTag），用于修正上传热路径产出的
// 本地占位标签/难度（difficulty 默认 3），写入 tags_source='ai' 后退出筛选。
import { generateTag as generateTagWithLLM } from './backfillTags.js'
import { resetModelIndex, WORKBOOK_OCR_VENDOR_CHAIN, isDegradedAnswerEngine } from './config/ai.js'
// 错题卷「整题入卷」：小问成错题 ⇒ 同组全部小问一起组卷（见 utils/questionGroupExpand.js）
import { expandQuestionIdsForPaper } from './utils/questionGroupExpand.js'
import weeklyReportRouter from './routes/weeklyReport.js'
import shareCardRouter from './routes/shareCard.js'
import worksheetsRouter from './routes/worksheets.js'
import resourcesRouter from './routes/resources.js'
import paperBankRouter from './routes/paperBank.js'
import teachingRouter from './routes/teaching.js'
import variantsRouter from './routes/variants.js'
import teachingQuestionTypesRouter from './routes/teachingQuestionTypes.js'
import weaknessRouter from './routes/weakness.js'
import examPdfRouter from './routes/examPdf.js'
import dashboardRouter from './routes/dashboard.js'
import quotaRouter from './routes/quota.js'
import weekendHandoutRouter from './routes/weekendHandout.js'
import teachingMarksRouter from './routes/teachingMarks.js'
import curatedQuestionsRouter from './routes/curatedQuestions.js'
import diagnosisRouter from './routes/diagnosis.js'
import { seedDiagnosisPapers, getDiagnosisPaperSeedDiagnostics } from './services/diagnosisPaperSeed.js'
import { executeApprovedDiagnosisSwitches } from './services/diagnosisSwitchExecute.js'
import { isDailyReviewExamName } from './services/examDiagnosisService.js'
import { runErrorDiagnosis } from './services/diagnosisService.js'
import { cleanupStudentData } from './services/dataCleanupService.js'
import { getStudentMastery } from './services/knowledgeMasteryService.js'
import { getKnowledgeTree, getQuestionKnowledge, clearKnowledgeCache } from './services/knowledgeService.js'
import {
  getPrerequisites,
  getSuccessors,
  tracePrerequisites,
  reviewRelations,
  getRelationStats
} from './services/kpRelationService.js'
import { finalizeRejudgeResult, finalizeGeneratedExamResults } from './services/gradingFinalizer.js'
import { deleteGeneratedExamWithRollback } from './services/generatedExamRollbackService.js'
import { getPendingReviewPaperCount, getManualPendingSummary } from './services/pendingReviewService.js'
import { assertImageUrlAllowed } from './utils/urlGuard.js'

const app = express()
const PORT = process.env.PORT || 4000

// ── 兜底：Redis/连接类异常不得杀掉批改服务 ──
// 服务进程死亡的代价特别高：所有正在批改的任务会永久停在 processing，
// 前端只能一直转圈（这正是 2026-08-25 夜间那批试卷卡住的成因）。
// BullMQ 的 Queue/Worker 各自持有 RedisConnection，任何一处漏了 'error' 监听
// 都会让 Upstash 配额耗尽演变成进程崩溃。queue.js 里已逐个补齐监听，
// 这里再加一层兜底，只吞连接类错误，其余未捕获异常仍按原样崩溃暴露问题。
const CONNECTION_ERROR_RE = /Connection is closed|max requests limit|max daily requests|quota exceeded|ECONNRESET|ETIMEDOUT|EPIPE|Stream isn't writeable|Command timed out|WRONGPASS/i

process.on('uncaughtException', (err) => {
  const msg = err?.message || String(err)
  if (CONNECTION_ERROR_RE.test(msg)) {
    console.error(`⚠️ [兜底] 已拦截连接类未捕获异常，服务继续运行: ${msg}`)
    return
  }
  console.error('❌ [兜底] 未捕获异常，进程退出:', err)
  process.exit(1)
})

process.on('unhandledRejection', (reason) => {
  const msg = reason?.message || String(reason)
  if (CONNECTION_ERROR_RE.test(msg)) {
    console.error(`⚠️ [兜底] 已拦截连接类未处理拒绝: ${msg}`)
    return
  }
  console.error('❌ [兜底] 未处理的 Promise 拒绝:', reason)
})

// ── 生命周期面包屑（2026-10-04 提案⑯）────────────────────────────────────
// 起因：2026-10-04 巡检发现本地后端进程没了，端口 4000 无监听，但日志是「戛然而止」的——
// 末行只是周期性 Redis 健康检查，没有崩溃信息、没有退出记录。查了半天才确认是被外部
// 杀掉（关终端/父进程退出）而非崩溃。这类静默死亡完全没有痕迹，是排障最大的黑洞。
//
// 有了下面三条面包屑，日志尾部的形态就能直接判读：
//   · 有「收到 SIGTERM/SIGINT」+「进程退出」→ 被人或部署平台正常停掉的，属预期
//   · 有「未捕获异常，进程退出」(上面的兜底) → 代码抛异常，可查堆栈
//   · 什么都没有、日志直接断在半行          → 被 SIGKILL / OOM / 强杀，需查系统与内存
const __bootedAt = Date.now()
const __uptime = () => `${Math.round((Date.now() - __bootedAt) / 1000)}s`

process.on('exit', (code) => {
  console.log(`[生命周期] 进程退出 code=${code}，本次运行 ${__uptime()}`)
})

for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, () => {
    console.log(`[生命周期] 收到 ${sig}（部署平台或人工停止），本次运行 ${__uptime()}，即将退出`)
    process.exit(0)
  })
}

// ── CORS 白名单（2026-10-04 提案⑰-7：让 `*` 在代码层失效）───────────────
// 背景：本 API **没有鉴权中间件**，CORS 白名单是唯一的浏览器侧防线。
// 2026-10-04 实测生产 `ALLOWED_ORIGIN=*`，任意来源都被 echo 放行（复测两次仍如此），
// 任何人无凭证即可读全部学生姓名/年级/错题数/任务文件名。
//
// 为什么不能只靠「改环境变量」：Render 面板里的值不属于仓库，改 .env.example 或
// render.yaml 都不会让线上立刻变；而 `*` 恰好会让任何兜底分支都不被走到。
// 因此改成三态：
//   ① 配了且不是 `*` → 显式配置优先（将来加前端域名只改环境变量即可）
//   ② 配了但是 `*`    → **视为无效配置**，落到安全兜底（危险值在这里被中和）
//   ③ 完全没配        → 安全兜底
// 安全兜底 = 本地 vite 各端口 + 已部署的 Cloudflare Pages 根来源。
// 原生 App 走 Capacitor 原生 fetch，不受 CORS 约束，不需要列在这里。
const SAFE_DEFAULT_ORIGINS = [
  'http://localhost:3000', 'http://localhost:5173', 'http://localhost:4173',
  'http://localhost:3001', 'http://localhost:3002', 'http://192.168.71.9:3001',
  // Cloudflare Pages。工作台在 /workbench 子路径，但 CORS 只看 scheme+host+port、不看 path。
  'https://minxue.pages.dev',
]

const _rawAllowedOrigins = (process.env.ALLOWED_ORIGIN || '').split(',').map((s) => s.trim()).filter(Boolean)
const _wildcardConfigured = _rawAllowedOrigins.includes('*')
const allowedOrigins = (_rawAllowedOrigins.length > 0 && !_wildcardConfigured)
  ? _rawAllowedOrigins
  : SAFE_DEFAULT_ORIGINS

if (_wildcardConfigured) {
  console.warn(
    '[CORS] ⚠️ 检测到 ALLOWED_ORIGIN 含 `*`，**已视为无效配置并改用安全兜底白名单**。\n' +
    '        原因：本 API 无鉴权中间件，`*` 等于把全部学生数据对全互联网开放。\n' +
    '        历史实测：2026-10-04 生产就是 `*`，且复测两次陌生来源仍被 echo 放行。\n' +
    '        建议顺手把 Render 面板里的值也改掉（纯环境变量、零代码）。'
  )
} else if (_rawAllowedOrigins.length === 0) {
  console.warn(
    '[CORS] ℹ️ 未设置 ALLOWED_ORIGIN，已用安全兜底白名单：\n' +
    '        本地 vite 各端口 + https://minxue.pages.dev'
  )
} else {
  console.log(`[CORS] 使用显式白名单（${_rawAllowedOrigins.length} 项）：${allowedOrigins.join(', ')}`)
}


app.use(cors({
  origin: (origin, callback) => {
    // r112：本机回环任意端口视为可信 —— 冒烟产物（127.0.0.1:523x）与本地多端口前端
    // 的 POST 自带 Origin 头，之前会被这里拒成 500（冒烟假红）。互联网上的恶意站点
    // 无法让浏览器伪造 localhost/127.0.0.1 的 Origin，故此放行不影响生产安全。
    const isLoopbackOrigin = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin || '')
    // `allowedOrigins` 已不可能包含 `*`（`*` 被判为无效配置并落到安全兜底），
    // 故不再判断通配符——避免留下「配 * 就能全开」的错觉。
    if (!origin || isLoopbackOrigin || allowedOrigins.includes(origin)) {
      callback(null, true)
    } else {
      callback(new Error('Not allowed by CORS'))
    }
  },
  credentials: true
}))
// 文本响应 gzip：全部 /api 出站计 Render 带宽（2026-12-28 免费带宽用满暂停后补，见 middleware/gzipText.js）
app.use(gzipText)
app.use(express.json({ limit: '500mb' }))
app.use(express.urlencoded({ limit: '500mb', extended: true }))

// 应用内单口令（2026-12-15 负责人拍板）：罩住全部 /api，仅放行 /api/health 与 /api/auth/*。
// 未设置口令时 fail-closed 全拒；adminAuth 保留在其后作第二道。
const appAuth = createAppAuth({ queryFn: query })
app.use('/api/auth', appAuth.router)
app.use('/api', appAuth.middleware)

// P15 修复（2026-10-12 R55）：/api/admin/* 统一鉴权，防止公网无门槛调用 data-cleanup 全表删除
// ADMIN_SECRET 已设 → 校验 x-admin-token；未设 → 只允许本地来源（生产公网来源被锁）
app.use('/api/admin', adminAuth)

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 20 * 1024 * 1024 }
})

// Health check
// 附带版本信息：Render 自动部署时无法从外部确认"我刚推的修复到底上线了没有"，
// 只能靠盲等。这里回显 Render 注入的 git commit 与进程启动时间，
// 部署是否生效变成一次 curl 就能确认的事。
const BOOT_AT = new Date().toISOString()
app.get('/api/health', async (req, res) => {
  // disk：所在文件系统的剩余空间（只读探测，测不到时为 null）。
  // r198：体检脚本据此把「永远亮着的黄灯」换成真数字——磁盘满会让**拍照上传**失败，
  // 而这件事老师只在现场撞见，事后查不到。探测走 diskUsage.js 单一实现。
  const disk = await measureDiskUsage()
  // 整卷拆段诊断三开关预览计数（2026-12-28，只报数不带学生信息）：
  // 停每日计划/冻结旧池/清停滞队列执行前老师先看清影响面，执行走登录后接口。
  const diagnosisSwitchPreview = await (async () => {
    try {
      const [sw, frozen, stalled] = await Promise.all([
        query(`SELECT key, value FROM diag_switches WHERE key IN ('daily_review_stopped','old_pool_frozen')`),
        query(`SELECT COUNT(*)::int AS n FROM ${TABLES.WRONG_QUESTIONS} WHERE status = 'pending' AND COALESCE(pool_status,'active') = 'active'`),
        query(`SELECT name FROM ${TABLES.GENERATED_EXAMS} e
                WHERE COALESCE(e.status,'pending') NOT IN ('graded','cancelled')
                  AND NOT EXISTS (SELECT 1 FROM ${TABLES.TASKS} t WHERE t.generated_exam_id = e.id)`),
      ])
      const byKey = Object.fromEntries(sw.rows.map(r => [r.key, r.value]))
      return {
        dailyReviewStopped: !!byKey.daily_review_stopped?.stopped,
        oldPoolFrozen: !!byKey.old_pool_frozen?.frozen,
        oldPoolFrozenCount: byKey.old_pool_frozen?.count ?? null,
        freezeOldPoolCandidates: frozen.rows[0].n,
        clearStalledQueueCandidates: stalled.rows.filter(r => isDailyReviewExamName(r.name)).length,
      }
    } catch { return null }
  })()
  res.json({
    status: 'ok',
    timestamp: new Date().toISOString(),
    commit: (process.env.RENDER_GIT_COMMIT || 'local').slice(0, 7),
    branch: process.env.RENDER_GIT_BRANCH || null,
    bootAt: BOOT_AT,
    uptimeSec: Math.round(process.uptime()),
    // 后端多次重启原因未定案（2026-12-23 一天数次、含 21:58/23:59 非部署重启）：
    // health 带内存占用，巡检能看见重启前是否逼近免费实例上限，不再只靠猜。
    // nativeApproxMb = rss - heapTotal - external：2026-12-25 20:00 轮实锤
    // rss 385MB 而 heapUsed 仅 52MB，涨的全是 sharp/libvips 等原生内存，
    // 只看 rss 分不清 JS 泄漏还是原生缓存。sharp* 字段验缓存收口是否生效。
    memory: (() => { const m = process.memoryUsage(); const mb = (n) => Math.round(n / 1048576); return { rssMb: mb(m.rss), heapUsedMb: mb(m.heapUsed), heapTotalMb: mb(m.heapTotal), externalMb: mb(m.external), arrayBuffersMb: mb(m.arrayBuffers || 0), nativeApproxMb: mb(m.rss - m.heapTotal - m.external), ...getSharpMemoryDiagnostics() } })(),
    visionTimeoutMs: parseInt(process.env.VISION_TIMEOUT_MS) || 180000,
    disk,
    // ⛔ r241：家长拿到的分享卡/重练卷要是没有中文字形会整张变成方框（r134 那次），
    //    /api/health 一直能说清磁盘、代码版本，唯独说不清这件事 ⇒ 体检那七项里没一项管「家长看到的东西」。
    cjkFont: probeCjkFontAsset(),
    // 自检（2026-12-15 整卷未判定）：补扫最近一轮结果 + 配额降级供应商
    // （只给供应商/类型/时长，不带 detail 里的 Key 尾号）。
    answerBackfill: getAnswerBackfillDiagnostics(),
    figureRelocate: getFigureRelocateDiagnostics(),
    taskRecovery: getTaskRecoveryDiagnostics(),
    refineBoxes: getRefineBoxesDiagnostics(),
    refineBoxesHistory: getRefineBoxesHistory(),
    unjudgedRejudge: getUnjudgedRejudgeDiagnostics(),
    choiceLetterSweep: getChoiceLetterSweepDiagnostics(),
    stemTruncationSweep: getStemTruncationSweepDiagnostics(),
    paperImageAudit: getPaperImageAuditDiagnostics(),
    lostPaperRecovery: getLostPaperRecoveryDiagnostics(),
    diagnosisSwitchPreview,
    diagnosisPapers: getDiagnosisPaperSeedDiagnostics(),
    referenceAudit: getReferenceAuditDiagnostics(),
    referenceFragmentRepair: getReferenceFragmentRepairDiagnostics(),
    pageNumberAudit: getPageNumberAuditDiagnostics(),
    storage: getStorageDiagnostics(),
    quotaDegraded: (quotaSnapshot().degraded || []).map(e => ({
      supplier: e.supplier, kind: e.kind, minutes: e.minutes,
    })),
  })
})

// 参考答案抽样审计明细（2026-12-26 拍板B）：登录后可读，health 只露计数
app.get('/api/reference-audit/latest', async (req, res) => {
  try {
    res.json(await getReferenceAuditLatest())
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

// Proxy image fetch — avoids CORS issues when drawing cross-origin images to canvas
app.get('/api/proxy-image', async (req, res) => {
  try {
    const { url } = req.query
    if (!url) return res.status(400).json({ error: 'Missing url param' })
    const decoded = decodeURIComponent(url)
    // redirect=1：只签名跳转、图由浏览器直连 R2 拉，不占 Render 带宽（2026-12-28 bucket 转私有）
    // 签名 15 分钟有效（2026-12-30 降耗：试卷图是隐私，不发长效链接）
    if (req.query.redirect === '1') return res.redirect(302, signOwnOssUrl(decoded, 900))
    // 无 redirect 的字节转发只留给 canvas 裁剪等必须同源读像素的场景；
    // 试卷图是隐私，禁止 public 缓存（2026-12-30 降耗+隐私修正）
    const resp = await fetch(signOwnOssUrl(decoded, 900))
    if (!resp.ok) return res.status(resp.status).json({ error: 'Fetch failed' })
    const buffer = Buffer.from(await resp.arrayBuffer())
    const contentType = resp.headers.get('content-type') || 'image/jpeg'
    res.set('Content-Type', contentType)
    res.set('Cache-Control', 'private, max-age=3600')
    res.send(buffer)
  } catch (e) {
    // 旧阿里原图已放弃（切 R2 后）：明确降级，前端显示「原图不可用」，不当服务器故障重试
    if (e?.code === 'LEGACY_IMAGE_UNAVAILABLE') return res.status(410).json({ error: '原图不可用', code: e.code })
    res.status(500).json({ error: 'Proxy fetch failed' })
  }
})

// Upload a single image (for question images, avatars, etc.)
app.post('/api/upload', upload.single('files'), async (req, res) => {
  try {
    const file = req.file
    if (!file) {
      return res.status(400).json({ error: '没有上传文件' })
    }

    // Decode UTF-8 filename (multer may encode as Latin-1)
    try {
      const decoded = Buffer.from(file.originalname, 'latin1').toString('utf8')
      if (Buffer.from(decoded, 'utf8').toString('utf8') === decoded) {
        file.originalname = decoded
      }
    } catch { /* 文件名解码属尽力而为：失败就沿用 multer 原样名字，不阻断上传 */ }

    const studentId = req.body.studentId || 'unknown'
    const url = await uploadImage(file.buffer, file.originalname, studentId)

    res.json({ success: true, url })
  } catch (error) {
    console.error('上传失败:', error)
    res.status(500).json({ error: error.message })
  }
})

// ── 上传共享逻辑（2026-12-12 直传改造）──
// 经后端上传（/tasks/upload）与前端直传 OSS（/tasks/upload/presign + /complete）
// 共用同一套：类型归一、学生解析、内容 hash 去重、建任务入队。
// 去重语义三条路径完全一致，重复上传不产生重复任务/错题。

const normalizeUploadContext = ({ taskType, generatedExamId, resourceId }) => {
  // 业务类型枚举：'general' / 'wrong_retry' / 'retry_paper' / 'workbook' / 'exam' / 'homework'
  // 移动端 useUploadFlow.js 实际上传 exam/homework，原样落库；其他类型归一到 'general'。
  // 'retry_paper'（历史客户端/周报遗留值）归一到 'wrong_retry'，保持"重练"标签分类一致。
  let normalizedTaskType = taskType === 'wrong_retry' ? 'wrong_retry'
    : taskType === 'retry_paper' ? 'wrong_retry'
    : taskType === 'workbook' ? 'workbook'
    : taskType === 'exam' ? 'exam'
    : taskType === 'homework' ? 'homework'
    : 'general'
  const normalizedGeneratedExamId = generatedExamId && /^[0-9a-f-]{36}$/i.test(generatedExamId) ? generatedExamId : null
  // 单点收口：只要携带合法 generatedExamId 即为错题重练批改，强制 task_type='wrong_retry'。
  if (normalizedGeneratedExamId) normalizedTaskType = 'wrong_retry'
  const normalizedResourceId = resourceId && /^[0-9a-f-]{36}$/i.test(resourceId) ? resourceId : null
  return { normalizedTaskType, normalizedGeneratedExamId, normalizedResourceId }
}

// 错题重练上传：未传 studentId 时，从组卷记录自动关联（二维码只承载 task 定位）
const resolveUploadStudentId = async (studentId, normalizedGeneratedExamId) => {
  if (studentId) return studentId
  if (!normalizedGeneratedExamId) return null
  const { rows } = await query(
    `SELECT student_id FROM ${TABLES.GENERATED_EXAMS} WHERE id = $1`,
    [normalizedGeneratedExamId]
  )
  return rows.length > 0 ? rows[0].student_id : null
}

// 内容 hash：旧路径走 X-Content-Hashes 头（逗号拼），直传走 JSON 数组，统一归一
const parseContentHashes = (raw) => {
  const list = Array.isArray(raw) ? raw
    : typeof raw === 'string' ? raw.split(',')
    : []
  return list.map(s => String(s).trim().toLowerCase()).filter(s => /^[0-9a-f]{64}$/.test(s))
}

/**
 * 内容 hash 去重查询。返回：
 *   { kind: 'existing', task } 命中可复用任务（pending/processing/done/reviewed）
 *   { kind: 'failed', task }   命中失败任务（前端弹「已上传过」而非静默重提）
 *   { kind: null }             未命中
 * 查询失败抛错，调用方降级走原流程（去重不阻塞主流程）。
 */
const findDedupTask = async (studentId, contentHashes) => {
  if (!contentHashes.length) return { kind: null }
  const { rows: existing } = await query(
    `SELECT id, status, created_at, original_name
     FROM ${TABLES.TASKS}
     WHERE student_id = $1
       AND content_hash = ANY($2::text[])
       AND deleted_at IS NULL
       AND status IN ('pending', 'processing', 'done', 'reviewed')
     ORDER BY created_at DESC
     LIMIT 1`,
    [studentId, contentHashes]
  )
  if (existing.length > 0) return { kind: 'existing', task: existing[0] }
  const { rows: failedExisting } = await query(
    `SELECT id, status, last_error, created_at
     FROM ${TABLES.TASKS}
     WHERE student_id = $1
       AND content_hash = ANY($2::text[])
       AND deleted_at IS NULL
       AND status = 'failed'
     ORDER BY created_at DESC
     LIMIT 1`,
    [studentId, contentHashes]
  )
  if (failedExisting.length > 0) return { kind: 'failed', task: failedExisting[0] }
  return { kind: null }
}

const sendDedupReuse = (res, existingTask) => res.json({
  success: true,
  count: 1,
  failed: 0,
  dedup: true,
  reportId: null,
  tasks: [{
    ...existingTask,
    originalName: existingTask.original_name,
    _dedup: true,
    _dedupMessage: '已检测到相同内容试卷，直接复用上次批改任务',
  }],
  summary: { dedup: true, reusedTaskId: existingTask.id },
})

const sendDedupFailed = (res, failedTask) => res.status(409).json({
  error: 'EXISTING_FAILED_TASK',
  message: '相同内容试卷上次批改失败，请重试上次任务或换张照片',
  existingTask: {
    id: failedTask.id,
    status: failedTask.status,
    lastError: failedTask.last_error,
    createdAt: failedTask.created_at,
  },
})

// 清理本次上传留下的 OSS 对象（去重合并/建任务失败时防孤儿文件占额度）。
// 失败必须打日志：静默吞掉会让文件一直挂在存储上，排障无线索（r157 教训）。
const cleanupUploadedImages = async (images, label) => {
  for (const img of images) {
    try {
      const urlObj = new URL(img.image_url)
      const ossPath = storageKeyFromUrl(img.image_url)
      // 防误删闸（2026-12-28 整卷原图 404 事故）：对象只要还被任一任务/
      // 题目引用就绝不删——清理删掉被引用对象，整卷图永久丢失。
      // 查询失败走 catch 不删，宁可留孤儿文件占额度。
      const { rows } = await query(
        `SELECT (SELECT COUNT(*) FROM ${TABLES.TASKS}
                  WHERE image_url LIKE '%' || $1 OR images::text LIKE '%' || $1)
              + (SELECT COUNT(*) FROM ${TABLES.QUESTIONS}
                  WHERE image_url LIKE '%' || $1) AS refs`, [ossPath])
      if (Number(rows[0]?.refs || 0) > 0) {
        console.warn(`  [${label}] OSS 对象仍被引用，跳过删除: ${ossPath}`)
        continue
      }
      await deleteFile(ossPath)
    } catch (e) { console.error(`  [${label}] OSS 清理失败:`, e.message) }
  }
}

/**
 * 图片已在 OSS 后建任务并入队（三条上传路径共用）。
 * 返回 { outcome:'created', task } | { outcome:'dedup', task } | { outcome:'error', message }
 * error 时已清理本次 OSS 对象，调用方只管格式化响应。
 */
const createTaskFromImages = async ({ images, taskNameResolved, resolvedStudentId, normalizedTaskType, normalizedGeneratedExamId, worksheetId, subject, normalizedResourceId, primaryHash }) => {
  const firstUrl = images[0].image_url
  try {
    for (const img of images) {
      console.log(`  OSS 上传成功: ${img.file_name} → ${img.image_url}`)
    }
    const { rows } = await query(
      `INSERT INTO ${TABLES.TASKS} (student_id, image_url, images, original_name, status, result, task_type, generated_exam_id, worksheet_id, subject, resource_id, content_hash)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) RETURNING *`,
      [resolvedStudentId, firstUrl, JSON.stringify(images), taskNameResolved, TASK_STATUS.PROCESSING, JSON.stringify({ progress: 0 }), normalizedTaskType, normalizedGeneratedExamId, worksheetId || null, subject || null, normalizedResourceId, primaryHash]
    )
    const savedTask = rows[0]
    console.log(`  DB 记录已创建: taskId=${savedTask.id} (${images.length} 页)`)

    const jobData = {
      taskId: savedTask.id,
      studentId: resolvedStudentId,
      imageUrl: firstUrl,
      images,
      originalName: taskNameResolved,
      generatedExamId: normalizedGeneratedExamId,
      taskType: normalizedTaskType,
      worksheetId: worksheetId || null,
      // 任务表已有 subject 时同步进 job；worker 仍以练习册资源 subject 为权威。
      subject: subject || null,
      resourceId: normalizedResourceId
    }

    const queue = await getTaskQueue()
    if (queue) {
      console.log(`   提交任务到 Redis 队列: taskId=${savedTask.id}`)
      try {
        const job = await queue.add('process-task', jobData, {
          attempts: parseInt(process.env.MAX_RETRIES) || 3,
          backoff: { type: 'exponential', delay: 5000 }
        })
        console.log(`  ? 任务已加入队列: jobId=${job.id}`)
      } catch (queueError) {
        // 队列提交失败时清理孤儿任务，避免 pending 任务堆积
        console.error(`  ? 队列提交失败，清理 DB 记录: taskId=${savedTask.id}`, queueError.message)
        query(`DELETE FROM ${TABLES.TASKS} WHERE id = $1`, [savedTask.id])
          .catch(e => console.error(`  ? 清理孤儿任务失败:`, e.message))
        throw queueError
      }
    } else {
      console.log(`  ??  Redis 队列未连接，跳过队列提交`)
      // 兜底：直接同步调用 Worker 处理
      processTask({ data: jobData }).catch(e => console.error('  ? 同步处理失败: ' + e.message))
    }
    return { outcome: 'created', task: savedTask }
  } catch (dbError) {
    console.error(`? [Upload] 数据库创建任务失败:`, dbError)
    // UNIQUE 23505 兜底：并发同图上传，前置查询都返回空、INSERT 撞唯一索引。
    // 此时 DB 已有同 hash 任务，直接复用并清掉这次孤儿 OSS 文件。
    if (dbError.code === '23505' && primaryHash) {
      try {
        const { rows: dup } = await query(
          `SELECT id, status, original_name, created_at FROM ${TABLES.TASKS}
           WHERE student_id = $1 AND content_hash = $2 AND deleted_at IS NULL
           ORDER BY created_at DESC LIMIT 1`,
          [resolvedStudentId, primaryHash]
        )
        if (dup.length > 0) {
          console.log(`[Upload Dedup] 23505 兜底命中: 新上传被合并到 taskId=${dup[0].id}`)
          await cleanupUploadedImages(images, 'Upload Dedup')
          return { outcome: 'dedup', task: dup[0] }
        }
      } catch (recoveryErr) {
        console.error('[Upload Dedup] 23505 兜底查询失败:', recoveryErr.message)
      }
    }
    await cleanupUploadedImages(images, 'Upload')
    return { outcome: 'error', message: '数据库写入失败: ' + dbError.message }
  }
}

// Upload images and create tasks (with validation + retry pipeline)
app.post('/api/tasks/upload', upload.array('files', 20), async (req, res) => {
  try {
    const { studentId, taskType, generatedExamId, worksheetId, subject, resourceId, taskName } = req.body
    console.log(`[Upload] 📥 req.body: studentId=${studentId} taskType=${taskType} worksheetId=${worksheetId} (len=${worksheetId?.length}) subject=${subject} resourceId=${resourceId} generatedExamId=${generatedExamId} taskName=${taskName || '(由文件名生成)'}`)
    const { normalizedTaskType, normalizedGeneratedExamId, normalizedResourceId } =
      normalizeUploadContext({ taskType, generatedExamId, resourceId })
    const resolvedStudentId = await resolveUploadStudentId(studentId, normalizedGeneratedExamId)
    if (!resolvedStudentId) {
      return res.status(400).json({ error: '缺少 studentId' })
    }

    const files = req.files
    if (!files || files.length === 0) {
      return res.status(400).json({ error: '没有上传文件' })
    }

    // Fix: multer may interpret UTF-8 filenames as Latin-1 (ISO-8859-1).
    // Decode each filename back to proper UTF-8 before processing.
    for (const file of files) {
      try {
        const decoded = Buffer.from(file.originalname, 'latin1').toString('utf8')
        // Verify the decoded string is valid UTF-8 (round-trip check)
        if (Buffer.from(decoded, 'utf8').toString('utf8') === decoded) {
          file.originalname = decoded
        }
      } catch (e) {
        // If decoding fails, keep original filename
      }
    }

    // ── 内容 hash 去重（2026-09-01 上线事故）──
    // 客户端在压缩后对每张图算 SHA-256，多张图用逗号拼成 X-Content-Hashes 头。
    // 命中同一学生已有 task 时直接复用，跳过 OSS / 队列。
    // 没传 header（老版本/算 hash 失败）则跳过本段，走原流程。
    const contentHashes = parseContentHashes(req.headers['x-content-hashes'])
    if (contentHashes.length > 0) {
      try {
        const dedup = await findDedupTask(resolvedStudentId, contentHashes)
        if (dedup.kind === 'existing') {
          console.log(`[Upload Dedup] ♻️  命中已有 task: id=${dedup.task.id} status=${dedup.task.status} studentId=${resolvedStudentId}`)
          return sendDedupReuse(res, dedup.task)
        }
        if (dedup.kind === 'failed') {
          console.log(`[Upload Dedup] ⚠️  命中失败 task: id=${dedup.task.id} studentId=${resolvedStudentId}`)
          return sendDedupFailed(res, dedup.task)
        }
      } catch (dedupErr) {
        // 去重查询失败不阻塞主流程：降级到原逻辑，记日志便于排查
        console.warn('[Upload Dedup] 查询失败，降级到原逻辑:', dedupErr.message)
      }
    }

    console.log(`[Upload Pipeline] 收到 ${files.length} 个文件, studentId=${resolvedStudentId}`)

    const uploadSummary = await uploadFilesWithRetry(files, resolvedStudentId, {
      maxRetries: parseInt(process.env.MAX_RETRIES) || 3,
      onFileProgress: (filename, step, data) => {
        console.log(`[Upload Pipeline] [${filename}] ${step}: ${data.valid ? 'PASS' : 'FAIL'}`)
      },
    })

    const tasks = []
    const boundingBoxResults = []

    // ── 多图一任务：一次上传的所有成功文件合并为一个 task ──
    // images JSONB 按上传顺序存 [{page_number, image_url, file_name}]，
    // image_url 列保留 = 第 1 页（缩略图 / 旧代码兼容）。
    const succeeded = uploadSummary.results.filter(r => r.success)
    const failed = uploadSummary.results.filter(r => !r.success)

    for (const result of failed) {
      console.error(`? [Upload] 文件 ${result.filename} 上传失败: ${result.errorType} — ${result.error}`)
      tasks.push({
        error: true,
        originalName: result.filename,
        message: result.error || '上传失败',
        errorType: result.errorType || 'UPLOAD_FAILED',
        attempts: result.attempts.map(a => ({
          type: a.type,
          result: a.result,
          error: a.error,
          timestamp: a.timestamp,
        })),
      })
      boundingBoxResults.push({
        filename: result.filename,
        status: 'skipped',
        error: result.error,
        note: '上传失败，跳过边界框生成',
      })
    }

    if (succeeded.length > 0) {
      const images = succeeded.map((result, index) => ({
        page_number: index + 1,
        image_url: typeof result.url === 'string' ? result.url : String(result.url),
        file_name: result.filename,
      }))
      // 客户端在内页选过名字（练习册/答案库/科目+时间）时优先使用，避免落库成相机文件名
      const clientTaskName = typeof taskName === 'string' && taskName.trim() ? taskName.trim().slice(0, 100) : null
      const taskNameResolved = clientTaskName || (succeeded.length > 1
        ? `${succeeded[0].filename} 等${succeeded.length}页`
        : succeeded[0].filename)

      // content_hash 取第一张图（多图任务以首页为主）。空数组 = 老版本/算 hash 失败 → 写 NULL。
      // 2026-09-02：提到 try 外层声明，让下方 catch 块的 23505 兜底能访问到
      // （之前写在 try 内，TDZ 让 catch 拿不到，会抛 ReferenceError）
      const primaryHash = contentHashes[0] || null

      const created = await createTaskFromImages({
        images, taskNameResolved, resolvedStudentId, normalizedTaskType,
        normalizedGeneratedExamId, worksheetId, subject, normalizedResourceId, primaryHash,
      })
      if (created.outcome === 'dedup') {
        tasks.push({
          ...created.task,
          originalName: created.task.original_name,
          _dedup: true,
          _dedupMessage: '并发上传已合并',
        })
        return res.json({
          success: true,
          count: 1,
          failed: 0,
          dedup: true,
          reportId: null,
          tasks,
          summary: { dedup: true, reusedTaskId: created.task.id },
        })
      }
      if (created.outcome === 'error') {
        tasks.push({
          error: true,
          originalName: taskName,
          message: created.message,
          errorType: 'DB_ERROR'
        })
        for (const img of images) {
          boundingBoxResults.push({
            filename: img.file_name,
            status: 'failed',
            error: created.message,
          })
        }
      } else {
        tasks.push(created.task)
        for (const img of images) {
          boundingBoxResults.push({
            filename: img.file_name,
            taskId: created.task.id,
            status: 'queued',
            note: '等待队列处理后生成边界框',
          })
        }
      }
    }

    const report = createUploadReport(studentId, uploadSummary, boundingBoxResults)
    logUploadReport(report)

    res.json({
      success: true,
      count: tasks.filter(t => !t.error).length,
      failed: tasks.filter(t => t.error).length,
      reportId: report.id,
      tasks,
      summary: report.summary,
    })
  } catch (error) {
    console.error('上传处理失败:', error)
    res.status(500).json({ error: error.message })
  }
})

// ── 前端直传上海 OSS（2026-12-12）──
// presign：去重先行（命中直接复用、连图都不用传）→ 签发单 key POST policy
// complete：核验 key 归属 + HEAD 确认对象已落 OSS → 建任务入队（与旧路径共用）
// 任一环节失败前端自动回退旧的经后端上传，用户无感。约束见 directUploadService.js。
app.post('/api/tasks/upload/presign', async (req, res) => {
  try {
    const { studentId, taskType, generatedExamId, resourceId, files, contentHashes: rawHashes } = req.body || {}
    const check = validateDirectUploadFiles(files)
    if (!check.ok) {
      return res.status(400).json({ error: check.error, code: check.code })
    }
    const { normalizedGeneratedExamId } = normalizeUploadContext({ taskType, generatedExamId, resourceId })
    const resolvedStudentId = await resolveUploadStudentId(studentId, normalizedGeneratedExamId)
    if (!resolvedStudentId) {
      return res.status(400).json({ error: '缺少 studentId' })
    }

    const contentHashes = parseContentHashes(rawHashes)
    if (contentHashes.length > 0) {
      try {
        const dedup = await findDedupTask(resolvedStudentId, contentHashes)
        if (dedup.kind === 'existing') {
          console.log(`[DirectUpload Dedup] ♻️  命中已有 task: id=${dedup.task.id} studentId=${resolvedStudentId}`)
          return sendDedupReuse(res, dedup.task)
        }
        if (dedup.kind === 'failed') {
          console.log(`[DirectUpload Dedup] ⚠️  命中失败 task: id=${dedup.task.id} studentId=${resolvedStudentId}`)
          return sendDedupFailed(res, dedup.task)
        }
      } catch (dedupErr) {
        console.warn('[DirectUpload Dedup] 查询失败，继续签发:', dedupErr.message)
      }
    }

    try {
      await ensureDirectUploadCors()
    } catch (corsErr) {
      // CORS 配不上 ⇒ 浏览器直传必失败。明确告诉前端回退旧路径，
      // 而不是签发一堆注定失败的 policy 让用户白等。
      console.error('[DirectUpload] bucket CORS 配置失败，直传降级:', corsErr.message)
      return res.status(503).json({ error: '直传暂不可用', code: 'DIRECT_UPLOAD_UNAVAILABLE', detail: corsErr.code || corsErr.message })
    }

    const uploads = check.files.map((f) => {
      const key = generateOSSPath('images', resolvedStudentId, f.ext)
      return { ...signDirectPostUpload({ key, contentType: f.contentType }), fileName: f.name }
    })
    console.log(`[DirectUpload] 签发 ${uploads.length} 张直传 policy, studentId=${resolvedStudentId}`)
    res.json({ success: true, uploads })
  } catch (error) {
    console.error('[DirectUpload] presign 失败:', error)
    res.status(500).json({ error: error.message, code: 'DIRECT_UPLOAD_UNAVAILABLE' })
  }
})

app.post('/api/tasks/upload/complete', async (req, res) => {
  try {
    const { studentId, taskType, generatedExamId, worksheetId, subject, resourceId, taskName, files, contentHashes: rawHashes } = req.body || {}
    if (!Array.isArray(files) || files.length === 0 || files.length > DIRECT_UPLOAD_LIMITS.MAX_FILES) {
      return res.status(400).json({ error: '文件清单无效', code: 'DIRECT_UPLOAD_INVALID' })
    }
    const { normalizedTaskType, normalizedGeneratedExamId, normalizedResourceId } =
      normalizeUploadContext({ taskType, generatedExamId, resourceId })
    const resolvedStudentId = await resolveUploadStudentId(studentId, normalizedGeneratedExamId)
    if (!resolvedStudentId) {
      return res.status(400).json({ error: '缺少 studentId' })
    }
    // key 必须是后端签发形态且学生段一致，防拿任意 OSS 对象冒充本次上传
    for (const f of files) {
      if (!isDirectUploadKey(f?.key, resolvedStudentId)) {
        return res.status(400).json({ error: '文件 key 无效', code: 'DIRECT_UPLOAD_INVALID_KEY' })
      }
    }
    const images = files.map((f, index) => ({
      page_number: index + 1,
      image_url: storageObjectUrl(f.key),
      file_name: typeof f.fileName === 'string' && f.fileName ? f.fileName.slice(0, 200) : `page-${index + 1}.jpg`,
    }))

    const contentHashes = parseContentHashes(rawHashes)
    if (contentHashes.length > 0) {
      try {
        const dedup = await findDedupTask(resolvedStudentId, contentHashes)
        if (dedup.kind === 'existing') {
          // 并发同图：本次直传的副本已成孤儿，清理后复用已有任务
          console.log(`[DirectUpload Dedup] complete 命中已有 task: id=${dedup.task.id}，清理本次副本`)
          await cleanupUploadedImages(images, 'DirectUpload Dedup')
          return sendDedupReuse(res, dedup.task)
        }
        if (dedup.kind === 'failed') {
          await cleanupUploadedImages(images, 'DirectUpload Dedup')
          return sendDedupFailed(res, dedup.task)
        }
      } catch (dedupErr) {
        console.warn('[DirectUpload Dedup] complete 查询失败，继续建任务:', dedupErr.message)
      }
    }

    // HEAD 核验：对象真的落了 OSS 且大小合规，才建任务。
    // 缺失/超限 ⇒ 清理残件并让前端回退旧路径整批重传。
    const metas = await Promise.all(files.map((f) => headObjectMeta(f.key).catch(() => null)))
    const incomplete = metas.some((m) => !m || (m.size != null &&
      (m.size < DIRECT_UPLOAD_LIMITS.MIN_FILE_SIZE || m.size > DIRECT_UPLOAD_LIMITS.MAX_FILE_SIZE)))
    if (incomplete) {
      console.error('[DirectUpload] complete 核验失败（对象缺失或大小异常），清理残件')
      await cleanupUploadedImages(images, 'DirectUpload')
      return res.status(400).json({ error: '直传文件未完整到达存储', code: 'DIRECT_UPLOAD_INCOMPLETE' })
    }

    const clientTaskName = typeof taskName === 'string' && taskName.trim() ? taskName.trim().slice(0, 100) : null
    const taskNameResolved = clientTaskName || (images.length > 1
      ? `${images[0].file_name} 等${images.length}页`
      : images[0].file_name)
    const created = await createTaskFromImages({
      images, taskNameResolved, resolvedStudentId, normalizedTaskType,
      normalizedGeneratedExamId, worksheetId, subject, normalizedResourceId,
      primaryHash: contentHashes[0] || null,
    })
    if (created.outcome === 'dedup') {
      return res.json({
        success: true, count: 1, failed: 0, dedup: true, reportId: null,
        tasks: [{ ...created.task, originalName: created.task.original_name, _dedup: true, _dedupMessage: '并发上传已合并' }],
        summary: { dedup: true, reusedTaskId: created.task.id },
      })
    }
    if (created.outcome === 'error') {
      return res.status(500).json({ error: created.message, code: 'DIRECT_UPLOAD_COMPLETE_FAILED' })
    }
    console.log(`[DirectUpload] 直传建任务成功: taskId=${created.task.id} (${images.length} 页)`)
    res.json({
      success: true, count: 1, failed: 0, reportId: null,
      tasks: [created.task],
      summary: { direct: true },
    })
  } catch (error) {
    console.error('[DirectUpload] complete 失败:', error)
    res.status(500).json({ error: error.message, code: 'DIRECT_UPLOAD_COMPLETE_FAILED' })
  }
})

// Create task by URL
app.post('/api/tasks/create-by-url', async (req, res) => {
  try {
    const { studentId, imageUrl, originalName } = req.body
    if (!studentId || !imageUrl) {
      return res.status(400).json({ error: '缺少 studentId 或 imageUrl' })
    }

    // ⛔ 提案⑱ 第一道防线：imageUrl 必须过「协议 + 域名白名单 + 私网拦截」，
    //    否则任何人都能让服务器抓任意地址（SSRF）并无限触发付费 AI 批改烧额度。
    //    第二道防线在统一抓图入口 downloadImageBufferNoProxy（存量的 image_url 也受管）。
    let safeImageUrl
    try {
      safeImageUrl = await assertImageUrlAllowed(imageUrl)
    } catch (e) {
      return res.status(400).json({ error: e.message })
    }

    // studentId 必须真实存在：此前任意 uuid 都能塞进 tasks 表
    const { rows: stuRows } = await query(
      `SELECT 1 FROM ${TABLES.STUDENTS} WHERE id = $1 LIMIT 1`, [studentId])
    if (stuRows.length === 0) {
      return res.status(400).json({ error: '学生不存在' })
    }

    const queue = await getTaskQueue()

    const { rows } = await query(
      `INSERT INTO ${TABLES.TASKS} (student_id, image_url, original_name, status, result)
       VALUES ($1, $2, $3, $4, $5) RETURNING *`,
      [studentId, safeImageUrl, originalName || `试卷_${Date.now()}.jpg`, TASK_STATUS.PENDING, JSON.stringify({ progress: 0 })]
    )

    const savedTask = rows[0]

    if (queue) {
      await queue.add('process-task', {
        taskId: savedTask.id,
        studentId: studentId,
        imageUrl: safeImageUrl,
        originalName: savedTask.original_name
      }, {
        attempts: parseInt(process.env.MAX_RETRIES) || 3,
        backoff: { type: 'exponential', delay: 5000 }
      })
    }

    res.json({ success: true, task: savedTask })
  } catch (error) {
    console.error('创建任务失败:', error)
    res.status(500).json({ error: error.message })
  }
})

// ── 通知摘要缓存（30 秒 TTL，减少轮询时的重复查询）──
// 2026-12-30 降耗：前端 summary 45s / in-progress 15s 轮询，10s TTL 时
// 每次轮询几乎都打库；30s 后多标签页共享缓存、DB 查询减半以上，
// 通知最多晚 30 秒刷新，批改主链路不受影响。
let summaryCache = { data: null, timestamp: 0 }
const SUMMARY_TTL = 30000

// ─────────────────────────────────────────────
// 通知摘要（跨学生全局聚合）
// ─────────────────────────────────────────────
app.get('/api/tasks/summary', async (req, res) => {
  try {
    // 缓存命中且未过期
    const now = Date.now()
    if (summaryCache.data && (now - summaryCache.timestamp) < SUMMARY_TTL) {
      return res.json(summaryCache.data)
    }

    // 单次查询：用子查询合并 3 个 COUNT，避免 3 次 DB 往返
    // 铃铛计数只统计「未读」的 done/failed 任务（notification_read_at IS NULL）
    // recent_tasks（PC 铃铛清单）：教师已读（notification_read_at IS NOT NULL）的 done 任务 + failed 任务
    // pending_tasks（Dashboard Layer 2）：教师未读（notification_read_at IS NULL）的 done 任务
    //   与 briefing 铃铛桶（未读 done）保持口径一致，点击直达对应 task 复核页
    // 2026-12-23 首页卡顿：待复核卷数/待确认分布与主摘要并行查，
    // 不再等主查询跑完才串行查（冷启动时串行等待成倍放大）。
    const pendingPapersPromise = getPendingReviewPaperCount().catch((e) => {
      console.error('[summary] 待复核卷数计算失败，降级为未读计数:', e.message); return null
    })
    const manualPendingPromise = getManualPendingSummary().catch((e) => {
      console.error('[summary] 待确认题分布计算失败:', e.message); return null
    })
    const { rows } = await query(
      `SELECT
         -- 停课收口（2026-10-17）：铃铛计数排除已停课学生（enrollment_status='paused'）的待办，
         --   与「已停课」tab / 搜姓名这两个*需要看到停课生*的入口无关（那俩是前端列表层，不动 GET /api/students）。
         --   停课生的尾巴（待复核/失败）保留在其待办列表里，只是不再计入老师的全局铃铛角标。
         COALESCE((SELECT COUNT(*)::int FROM ${TABLES.TASKS} t LEFT JOIN ${TABLES.STUDENTS} s ON s.id = t.student_id WHERE t.status = $1 AND t.deleted_at IS NULL AND t.notification_read_at IS NULL AND COALESCE(s.enrollment_status, 'active') != 'paused'), 0) AS pending_review,
         -- 第 90 轮：failed 任务的最终计数改在 JS 侧用 describeAutoRetry 过滤（见下方 failedTasks），
         -- 这里只取判定需要的四个字段。⛔ 不在 SQL 里重写一遍判据 —— 那会变成第二套口径。
         -- r275（2026-10-13，提案 r249-①/②，负责人批准拆分）：**去掉 notification_read_at IS NULL**。
         --   旧口径只数「未读失败」⇒ 老师点一次铃铛，永远批不成的作业就从所有告警里永久消失
         --   （r249 实测复现）。现在失败清单取全集，JS 侧同时产出两个数：
         --   failedTasks（真失败总数，失败任务这盏灯用，不再因已读塌缩）+
         --   failedUnread（未读失败，铃铛/待办角标用，与 pendingReview 同口径）。
         --   实测（r275 探针）：当前 failed_total=0 ⇒ 本次改动数字变化为零，修的是口径病根。
         COALESCE((SELECT json_agg(row_to_json(f)) FROM (
           SELECT t.status, t.last_error, t.retry_count, t.created_at, t.updated_at, t.notification_read_at
           FROM ${TABLES.TASKS} t
           LEFT JOIN ${TABLES.STUDENTS} s ON s.id = t.student_id
           WHERE t.status = $2 AND t.deleted_at IS NULL
             AND COALESCE(s.enrollment_status, 'active') != 'paused'
         ) f), '[]'::json) AS failed_detail,
         -- 今日新增错题（2026-10-09 负责人拍板，对齐周报 newWrongCount 口径）：
         --   上海自然日 + 不限生命周期（统计的是「今日批卷产生的错题总数」）。
         -- ⛔ 不用 CURRENT_DATE：Neon 会话时区是 UTC，北京 0-8 点新增会被算进「昨天」（实测当天丢 2 道）。
         -- ⛔ 不过滤 lifecycle_status='new'：错题被重练推进后就不计入「今日新增」（实测当天丢 1 道），
         --    且与周报口径（全部生命周期）冲突 ⇒ 展示语义（lifecycle 六态）与统计口径分离。
         COALESCE((SELECT COUNT(*)::int FROM ${TABLES.WRONG_QUESTIONS} wq
           LEFT JOIN ${TABLES.STUDENTS} s ON s.id = wq.student_id
            WHERE (added_at AT TIME ZONE 'Asia/Shanghai')::date
                = (NOW() AT TIME ZONE 'Asia/Shanghai')::date
            AND COALESCE(s.enrollment_status, 'active') != 'paused'), 0) AS today_new_wrong,
         COALESCE((SELECT COUNT(*)::int FROM ${TABLES.TASKS} t LEFT JOIN ${TABLES.STUDENTS} s ON s.id = t.student_id WHERE t.status = $3 AND t.deleted_at IS NULL AND COALESCE(s.enrollment_status, 'active') != 'paused'), 0) AS in_progress_count,
         (SELECT COALESCE(json_agg(row_to_json(t)), '[]'::json) FROM (
           SELECT t.id, t.student_id, t.original_name, t.status, t.created_at, t.updated_at,
                  t.notification_read_at, s.name AS student_name,
                  COALESCE((t.result->>'wrongCount')::int, (t.result->>'wrong_count')::int, 0) AS wrong_count,
                  COALESCE((t.result->>'questionCount')::int, (t.result->>'question_count')::int, 0) AS question_count,
                  COALESCE((t.result->>'emptyCount')::int, (t.result->>'empty_count')::int, 0) AS empty_count,
                  COALESCE((t.result->>'pendingCount')::int, (t.result->>'pending_count')::int, 0) AS pending_count
           FROM ${TABLES.TASKS} t
           LEFT JOIN ${TABLES.STUDENTS} s ON s.id = t.student_id
           WHERE t.deleted_at IS NULL
             AND t.status = $1 AND t.notification_read_at IS NULL
             AND COALESCE(s.enrollment_status, 'active') != 'paused'
           ORDER BY t.updated_at DESC LIMIT 5
         ) t) AS pending_tasks,
         (SELECT COALESCE(json_agg(row_to_json(t)), '[]'::json) FROM (
           SELECT t.id, t.student_id, t.original_name, t.status, t.created_at, t.updated_at,
                  t.notification_read_at, s.name AS student_name,
                  t.last_error, t.retry_count,
                  COALESCE((t.result->>'wrongCount')::int, (t.result->>'wrong_count')::int, 0) AS wrong_count,
                  COALESCE((t.result->>'questionCount')::int, (t.result->>'question_count')::int, 0) AS question_count,
                  COALESCE((t.result->>'emptyCount')::int, (t.result->>'empty_count')::int, 0) AS empty_count,
                  COALESCE((t.result->>'pendingCount')::int, (t.result->>'pending_count')::int, 0) AS pending_count
           FROM ${TABLES.TASKS} t
           LEFT JOIN ${TABLES.STUDENTS} s ON s.id = t.student_id
           WHERE t.deleted_at IS NULL
             AND ((t.status = $1 AND t.notification_read_at IS NOT NULL) OR t.status = $2)
             AND COALESCE(s.enrollment_status, 'active') != 'paused'
           ORDER BY COALESCE(t.notification_read_at, t.updated_at) DESC LIMIT 5
         ) t) AS recent_tasks`,
      [TASK_STATUS.DONE, 'failed', TASK_STATUS.PROCESSING]
    )

    const mapTask = (t) => ({
      id: t.id,
      // studentId 供「点击通知直达该学生下的复核页」使用：复核页以 studentId 定位学生，
      // 缺失时会落到默认第一个学生的空状态（见 ReviewWorkspace 的 openTask 注释）。
      studentId: t.student_id,
      originalName: t.original_name,
      status: t.status,
      createdAt: t.created_at,
      notificationReadAt: t.notification_read_at,
      studentName: t.student_name,
      // 统计口径见 src/domain/taskResultStats.js：worker 写的是驼峰 wrongCount，
      // 这里原先只读下划线 wrong_count ⇒ 恒 0 ⇒ 移动端通知一律误报「全部做对」。
      // 现在两种命名都取，并把空题/待复核一并带出（wrong=0 不等于全对）。
      questionCount: t.question_count,
      wrongCount: t.wrong_count,
      emptyCount: t.empty_count,
      pendingCount: t.pending_count,
      // 第 90 轮：与任务列表同一个派生字段（铃铛里点失败任务同样要能判断"该不该催老师"）
      autoRetry: describeAutoRetry(t)
    })

    const r = rows[0]
    // 第 90 轮：系统还会自己救回来的失败任务，不计入「识别异常」，也不进铃铛清单。
    // 它们几分钟后（配额类最晚第二天）会自己变成正常结果；提前报一次异常只会让老师白点一次，
    // 而且会与自动重捞撞车。⛔ 判据复用 describeAutoRetry，不在 SQL 里另写一套。
    // r275（提案 r249-①/②）：failed_detail 现在是**全集**（含已读）——
    //   failedTasks = 真失败总数（「失败任务」这盏灯，不再因点开铃铛消失）；
    //   failedUnread = 其中未读的（铃铛/待办角标，与 pendingReview 同为「未读」口径）。
    const failedDetail = Array.isArray(r.failed_detail) ? r.failed_detail : []
    const failedReal = failedDetail.filter((d) => !describeAutoRetry(d).willRetry)
    const failedTasks = failedReal.length
    const failedUnread = failedReal.filter((d) => !d.notification_read_at).length
    const recentTasks = (r.recent_tasks || [])
      .filter((t) => t.status !== 'failed' || !describeAutoRetry(t).willRetry)
      .map(mapTask)

    // 「还有几份卷子等我复核」——与批改中心 chip「待人工复核」同口径，
    // 唯一实现见 src/workbench/utils/pendingReviewCaliber.js。
    // ⛔ 不能复用上面的 pending_review：那是**未读通知数**（notification_read_at IS NULL），
    //    老师点一次通知铃铛就全部标已读、数字立刻塌缩到 0，与"待办工作量"无关。
    //    这正是「首页 1 份 / 批改中心 7 份」的成因（2026-10-09 事故）。
    // 计数失败不拖垮铃铛与通知摘要：降级回未读数并留日志（宁可少报，也不能让整块摘要 500）。
    const pendingReviewPapers = await pendingPapersPromise
    const manualPending = await manualPendingPromise

    const data = {
      success: true,
      summary: {
        pendingReview: r.pending_review,
        pendingReviewPapers: pendingReviewPapers == null ? r.pending_review : pendingReviewPapers,
        manualPending,
        failedTasks,
        // r275：未读失败数单列——铃铛/待办角标是「未读」口径（与 pendingReview 一致），
        // 而 failedTasks 是「真失败总数」；两个数各归其位，不再一个数字挂两件事。
        failedUnread,
        todayNewWrongQuestions: r.today_new_wrong,
        inProgressCount: r.in_progress_count,
        totalNotifications: r.pending_review + failedUnread,
        pendingTasks: (r.pending_tasks || []).map(mapTask),
        recentTasks
      }
    }

    // 写入缓存
    summaryCache = { data, timestamp: now }

    res.json(data)
  } catch (error) {
    console.error('获取通知摘要失败:', error)
    // 卡顿排查(P0)：DB 抖断时若上次有成功缓存，返回 stale 数据而非 500，
    // 避免前端铃铛/通知在 Neon 连接波动时卡死或报错。前端可据 _stale 提示用户数据可能延迟。
    // ⛔ r250（实测：这两个字段**加了以后全仓零消费方**，2026-10-09 才第一次有人读）：
    //    `_stale` 只说「这是旧的」，`_staleAt` 才说「旧了多久」——只报「旧数字」不给时间，
    //    跟 r245-①（灯亮了却不记触发值）是同一个毛病：听的人没法判断该不该信。
    //    ⇒ 两个一起给。`_stale` 保持原样（旧前端不读，加了也零影响），只**新增**一个字段，
    //    现有 key 一个没动、语义一个没改 ⇒ 旧调用方行为完全不变。
    if (summaryCache.data) {
      console.warn('[summary] DB 失败，降级返回上次缓存 (stale)')
      return res.json({
        ...summaryCache.data,
        _stale: true,
        _staleAt: new Date(summaryCache.timestamp || Date.now()).toISOString(),
      })
    }
    res.status(500).json({ error: error.message })
  }
})

// ─────────────────────────────────────────────
// 通知全部已读：将批改完成/识别失败的任务标记为已读，铃铛数字归零
// ─────────────────────────────────────────────
app.post('/api/tasks/notifications/read', async (req, res) => {
  try {
    await query(
      `UPDATE ${TABLES.TASKS}
       SET notification_read_at = NOW()
       WHERE status IN ($1, $2) AND deleted_at IS NULL AND notification_read_at IS NULL`,
      [TASK_STATUS.DONE, 'failed']
    )
    // 使 summary 缓存失效，下次拉取立即反映新数字
    summaryCache = { data: null, timestamp: 0 }
    res.json({ success: true })
  } catch (error) {
    console.error('标记通知已读失败:', error)
    res.status(500).json({ error: error.message })
  }
})

// ── 批改中看板缓存（10s TTL，独立于 summary）──
let inProgressCache = { data: null, timestamp: 0 }

// ─────────────────────────────────────────────
// 批改中任务列表：老师 PC 工作台"批改中"看板 + 移动端铃铛分两态的数据源
// 返回按 started_at DESC 最近 50 条 processing 任务；含卡死判定（5 分钟无更新）
// ─────────────────────────────────────────────
app.get('/api/tasks/in-progress', async (req, res) => {
  try {
    const now = Date.now()
    if (inProgressCache.data && (now - inProgressCache.timestamp) < SUMMARY_TTL) {
      return res.json(inProgressCache.data)
    }
    const limit = Math.min(parseInt(req.query.limit) || 50, 200)
    const { rows } = await query(
      `SELECT
         t.id, t.student_id, t.original_name, t.task_type, t.subject,
         t.started_at, t.updated_at, t.retry_count, t.last_error,
         s.name AS student_name,
         EXTRACT(EPOCH FROM (NOW() - COALESCE(t.started_at, t.updated_at, t.created_at)))::int AS elapsed_sec,
         (COALESCE(t.updated_at, t.started_at, t.created_at) < NOW() - INTERVAL '300 seconds') AS is_stalled,
         -- P13 批改进度气泡：总题数 + 已判题数（review_status 非空即已判）
         (SELECT COUNT(*) FROM ${TABLES.QUESTIONS} q WHERE q.task_id = t.id AND q.deleted_at IS NULL AND (q.review_status IS NULL OR q.review_status != 'exclude')) AS total_questions,
         (SELECT COUNT(*) FROM ${TABLES.QUESTIONS} q WHERE q.task_id = t.id AND q.deleted_at IS NULL AND q.review_status IS NOT NULL AND q.review_status != 'exclude') AS judged_count
       FROM ${TABLES.TASKS} t
       LEFT JOIN ${TABLES.STUDENTS} s ON s.id = t.student_id
       WHERE t.status = $1 AND t.deleted_at IS NULL
       ORDER BY COALESCE(t.started_at, t.updated_at, t.created_at) DESC
       LIMIT $2`,
      [TASK_STATUS.PROCESSING, limit]
    )
    const data = {
      success: true,
      count: rows.length,
      tasks: rows.map(t => ({
        id: t.id,
        studentId: t.student_id,
        studentName: t.student_name,
        originalName: t.original_name,
        taskType: t.task_type,
        subject: t.subject,
        startedAt: t.started_at,
        updatedAt: t.updated_at,
        retryCount: t.retry_count,
        lastError: t.last_error,
        elapsedSec: t.elapsed_sec,
        isStalled: t.is_stalled,
        // P13 批改进度气泡
        totalQuestions: Number(t.total_questions || 0),
        judgedCount: Number(t.judged_count || 0),
      }))
    }
    inProgressCache = { data, timestamp: now }
    res.json(data)
  } catch (error) {
    console.error('获取批改中任务失败:', error)
    res.status(500).json({ error: error.message })
  }
})

// Get single task
app.get('/api/tasks/:taskId', async (req, res) => {
  try {
    const { taskId } = req.params
    const { rows } = await query(
      `SELECT * FROM ${TABLES.TASKS} WHERE id = $1`,
      [taskId]
    )

    if (rows.length === 0) return res.status(404).json({ error: '任务不存在' })

    res.json({ success: true, task: rows[0] })
  } catch (error) {
    console.error('获取任务失败:', error)
    res.status(500).json({ error: error.message })
  }
})

// pendingCount（待复核）是后加的第三桶。历史任务的 result 里没有这个字段，若前端按 0 兜底，
// 旧作业会继续显示「N 道题全部正确」——正是本次要修掉的错觉。首次读列表时按题目行补算并
// 回写，之后有字段直接跳过，不必为此写一次全表迁移。
const backfillPendingCount = async (tasks) => {
  const stale = tasks.filter(t => t.result && t.result.questionCount && t.result.pendingCount == null)
  if (stale.length === 0) return

  const ids = stale.map(t => t.id)
  const { rows } = await query(
    `SELECT task_id, is_correct, answer_source, review_status, confidence
     FROM ${TABLES.QUESTIONS} WHERE task_id = ANY($1)`,
    [ids]
  )
  const byTask = new Map()
  for (const r of rows) {
    if (!byTask.has(r.task_id)) byTask.set(r.task_id, [])
    byTask.get(r.task_id).push(r)
  }

  const patches = stale.map(t => {
    const { pendingCount } = computeTaskStats(byTask.get(t.id) || [])
    t.result = { ...t.result, pendingCount }
    return JSON.stringify({ pendingCount })
  })
  await query(
    `UPDATE ${TABLES.TASKS} t
     SET result = COALESCE(t.result, '{}'::jsonb) || v.patch::jsonb
     FROM (SELECT unnest($1::uuid[]) AS id, unnest($2::text[]) AS patch) v
     WHERE t.id = v.id`,
    [ids, patches]
  )
}

// ── 批改中心一次拿全（2026-12-24 负责人报障「正在同步 AI 批改任务一直很慢」）──
// 旧链路：前端先拉学生，再对每个在读学生各发 2 个请求（作业 + 重练卷），
// 并发压到 4 个学生一波；十几个学生 = 三十多个 HTTP 请求、八十多条查询排队
// 打同一个免费后端，任务缓存又只有 5 分钟，进页面几乎次次全量重跑。
// 这里一次请求拿全：学生 1 条查询 + 作业 1 条（每生最近 50 份、题目计数
// 一次预聚合，不再每份卷 3 个相关子查询）+ 重练卷 1 条 + 统计 3 条并行。
// 口径与旧链路逐项对齐：每生 50 份上限、停课生默认排除（显式选中仍给）、
// 未判定/需处理/总题数三计数同判据、result 只回摘要键、auto_retry 同源。
// 纯只读派生，不改任何判定与状态。
const gradeQueueInFlight = new Map()

async function loadGradeCenterQueue(studentId, search = '') {
  // 搜索定位（2027-01-02）：默认列表只含在读学生每人最近50份，审计样本
  // 卷号前缀若落在停课生或更旧的卷上，本地搜索永远搜不到（orphan 卷
  // 69e81966 实测）。带 search 时放开到全部学生，且卷号/卷名命中的卷
  // 不受每人50份上限；无 search 时口径与此前完全一致。
  const kw = String(search || '').trim().slice(0, 64)
  const like = kw ? `%${kw.replace(/[%_\\]/g, '\\$&')}%` : ''
  const { rows: students } = await query(
    `SELECT id, name, grade, avatar, enrollment_status, paused_at, created_at
       FROM ${TABLES.STUDENTS} ORDER BY created_at DESC`
  )
  const targets = studentId
    ? students.filter(stu => String(stu.id) === String(studentId))
    : kw
      ? students
      : students.filter(stu => stu.enrollment_status !== 'paused')
  const targetIds = targets.map(stu => stu.id)
  if (targetIds.length === 0) return { students, tasks: [], generatedExams: [] }
  // 按学生姓名搜时，该生全部卷都要能定位（不止最近50份）：搜索框写了
  // 「搜卷号 / 学生 / 卷名」，只按卷号/卷名放开上限的话，姓名搜旧卷
  // 仍搜不到。姓名命中在已拉到的学生名单里算，不多查库。
  const nameMatchedIds = kw
    ? targets.filter(stu => String(stu.name || '').toLowerCase().includes(kw.toLowerCase())).map(stu => stu.id)
    : []

  const [taskRes, examRes] = await Promise.all([
    query(
      `WITH ranked AS (
         SELECT t.id, t.student_id, t.status, t.original_name, t.image_url,
                t.created_at, t.updated_at, t.task_type, t.worksheet_id, t.subject,
                t.generated_exam_id, t.started_at, t.last_error, t.retry_count, t.result,
                ROW_NUMBER() OVER (PARTITION BY t.student_id ORDER BY t.created_at DESC) AS rn
           FROM ${TABLES.TASKS} t
          WHERE t.student_id = ANY($1::uuid[]) AND t.deleted_at IS NULL
       ), picked AS (SELECT * FROM ranked WHERE rn <= 50 OR ($2 <> '' AND (id::text ILIKE $2 OR original_name ILIKE $2)) OR student_id = ANY($3::uuid[]))
       SELECT p.id, p.student_id, p.status, p.original_name, p.image_url,
              p.created_at, p.updated_at, p.task_type, p.worksheet_id, p.subject,
              p.generated_exam_id, p.started_at, p.last_error, p.retry_count,
              -- result 只在库里摘摘要键，不把完整 JSONB 搬出库（口径同 summarizeTaskResult）
              CASE WHEN p.result IS NULL THEN NULL ELSE jsonb_strip_nulls(jsonb_build_object(
                'progress', p.result->'progress',
                'questionCount', p.result->'questionCount',
                'question_count', p.result->'question_count',
                'wrongCount', p.result->'wrongCount',
                'wrong_count', p.result->'wrong_count',
                'emptyCount', p.result->'emptyCount',
                'empty_count', p.result->'empty_count',
                'pendingCount', p.result->'pendingCount',
                'pending_count', p.result->'pending_count',
                'error', p.result->'error',
                'ocrTruncated', p.result->'ocrTruncated',
                'figureMissingRefs', p.result->'figureMissingRefs',
                'autoReviewed', p.result->'autoReviewed',
                'retryAlign', CASE WHEN p.task_type = 'wrong_retry' THEN p.result->'retryAlign' END
              )) END AS result,
              (p.rn <= 50) AS in_default_window,
              COALESCE(qc.unjudged_count, 0) AS unjudged_count,
              COALESCE(qc.needs_attention_count, 0) AS needs_attention_count,
              COALESCE(qc.question_count_live, 0) AS question_count_live
         FROM picked p
         LEFT JOIN (
           SELECT q.task_id,
                  COUNT(*) FILTER (WHERE q.review_status IS NULL OR q.review_status != 'exclude')::int AS question_count_live,
                  COUNT(*) FILTER (
                    WHERE q.is_correct IS NULL AND q.review_status IS NULL
                      AND q.answer_source IS DISTINCT FROM 'blank')::int AS unjudged_count,
                  COUNT(*) FILTER (
                    WHERE q.review_status IS NULL
                      AND q.answer_source IS DISTINCT FROM 'blank'
                      AND (q.is_correct IS NULL
                        OR (q.is_correct = TRUE AND (q.confidence IS NULL OR q.confidence < 0.5))
                        OR (q.is_correct = FALSE AND q.ai_answer_risk_reason IS NOT NULL
                            AND btrim(q.ai_answer_risk_reason) <> '')))::int AS needs_attention_count
             FROM ${TABLES.QUESTIONS} q
            WHERE q.deleted_at IS NULL AND q.task_id IN (SELECT id FROM picked)
            GROUP BY q.task_id
         ) qc ON qc.task_id = p.id
        ORDER BY p.created_at DESC`,
      [targetIds, like, nameMatchedIds]
    ),
    query(
      `WITH ranked AS (
         SELECT e.id, e.student_id, e.name, e.question_ids, e.status,
                e.retry_task_id, e.created_at, e.updated_at,
                ROW_NUMBER() OVER (PARTITION BY e.student_id ORDER BY e.created_at DESC) AS rn
           FROM ${TABLES.GENERATED_EXAMS} e
          WHERE e.student_id = ANY($1::uuid[])
       )
       SELECT id, student_id, name, question_ids, status, retry_task_id, created_at, updated_at,
              (rn <= 50) AS in_default_window
         FROM ranked WHERE rn <= 50 OR ($2 <> '' AND (id::text ILIKE $2 OR name ILIKE $2)) OR student_id = ANY($3::uuid[])
        ORDER BY created_at DESC`,
      [targetIds, like, nameMatchedIds]
    ),
  ])

  const taskRows = taskRes.rows
  // 与旧单学生接口同一回填：历史卷 result 缺 pendingCount 时补算回写，
  // 失败只降级摘要、不拖垮列表。
  await backfillPendingCount(taskRows).catch(e => console.error('回填 pendingCount 失败:', e.message))
  const tasks = taskRows.map(row => ({
    ...row,
    result: summarizeTaskResult(row.result, row.task_type),
    auto_retry: describeAutoRetry(row),
  }))
  const generatedExams = await attachGeneratedExamStats(examRes.rows)
  return { students, tasks, generatedExams }
}

app.get('/api/grade-center/queue', async (req, res) => {
  const studentId = req.query.studentId ? String(req.query.studentId) : ''
  const search = req.query.q ? String(req.query.q).slice(0, 64) : ''
  const startedAt = Date.now()
  try {
    // 同一时刻同一范围只跑一份：双开页面/连点刷新不再 N 倍压库。
    // 不做 TTL 缓存——老师处理完回列表必须立刻看到新数字，宁可每次真查
    // （一次拿全后真查本身已经便宜），也不拿旧数字糊弄。
    const flightKey = `${studentId}|${search}`
    let inFlight = gradeQueueInFlight.get(flightKey)
    if (!inFlight) {
      inFlight = loadGradeCenterQueue(studentId, search)
      gradeQueueInFlight.set(flightKey, inFlight)
      const clear = () => { if (gradeQueueInFlight.get(flightKey) === inFlight) gradeQueueInFlight.delete(flightKey) }
      inFlight.then(clear, clear)
    }
    const data = await inFlight
    res.json({ success: true, ...data, queueMs: Date.now() - startedAt })
  } catch (error) {
    console.error('获取批改中心队列失败:', error)
    res.status(500).json({ error: error.message })
  }
})

// Get tasks by student
app.get('/api/tasks/student/:studentId', async (req, res) => {
  try {
    const { studentId } = req.params
    const limit = Math.min(parseInt(req.query.limit) || 50, 200)
    const offset = parseInt(req.query.offset) || 0
    const { rows } = await query(
      `SELECT id, student_id, status, original_name, image_url, images, result,
              created_at, updated_at, task_type, worksheet_id, subject, generated_exam_id,
              started_at, last_error, retry_count,
              -- 2026-12-17：实时未判定题数（AI 未给结论、未人工复核、非空题终态）。
              -- result.pendingCount 是批改时快照且已完成卷前端清零，25 道
              -- blocked 题全沉在已确认卷里、待复核列表找不到；列表须带活数，
              -- 批改中心据此给「已完成有待定」入口。只读派生，不落库。
              -- 同日 coverage 诊断实测另有 orphan 2 道（无学生答案转录/占位
              -- 参考）被旧口径（要求 confidence+学生答案非空）挡在 chip 外，
              -- 口径与 questionResultCaliber 未判定桶对齐：只排除空题终态。
              (SELECT COUNT(*)::int FROM ${TABLES.QUESTIONS} q
                WHERE q.task_id = ${TABLES.TASKS}.id AND q.deleted_at IS NULL
                  AND q.is_correct IS NULL AND q.review_status IS NULL
                  AND q.answer_source IS DISTINCT FROM 'blank') AS unjudged_count,
              -- 2026-12-23 队列「N 待处理」与详情「需处理 N」同口径同源：
              -- 判据 = reviewDecision.needsHumanAttention（未判定/低置信判对/判错且参考存疑，
              -- 人工已定与空题不计）。旧 unjudged_count 只数未判定，队列 3 vs 详情 4 打架。
              (SELECT COUNT(*)::int FROM ${TABLES.QUESTIONS} q
                WHERE q.task_id = ${TABLES.TASKS}.id AND q.deleted_at IS NULL
                  AND q.review_status IS NULL
                  AND q.answer_source IS DISTINCT FROM 'blank'
                  AND (q.is_correct IS NULL
                    OR (q.is_correct = TRUE AND (q.confidence IS NULL OR q.confidence < 0.5))
                    OR (q.is_correct = FALSE AND q.ai_answer_risk_reason IS NOT NULL AND btrim(q.ai_answer_risk_reason) <> ''))) AS needs_attention_count,
              -- 2026-12-23 队列总题数与详情同口径：实时数题目行（含小问展开），
              -- result.questionCount 快照可能只数大题（队列6 vs 详情12）。
              (SELECT COUNT(*)::int FROM ${TABLES.QUESTIONS} q
                WHERE q.task_id = ${TABLES.TASKS}.id AND q.deleted_at IS NULL
                  AND (q.review_status IS NULL OR q.review_status != 'exclude')) AS question_count_live
       FROM ${TABLES.TASKS} WHERE student_id = $1 AND deleted_at IS NULL
       ORDER BY created_at DESC LIMIT $2 OFFSET $3`,
      [studentId, limit, offset]
    )
    // 回填失败不能拖垮列表：摘要退化成旧口径，但作业列表照常返回
    await backfillPendingCount(rows).catch(e => console.error('回填 pendingCount 失败:', e.message))
    // 第 90 轮：把「系统还会不会自己救回来」随列表下发（只读派生字段，不落库、不改状态）。
    // 前端据此决定要不要把这条显示成失败 —— 自动重试其实一直在跑，但失败态会在下次扫描前
    // （最长 5 分钟；配额类要等到第二天）一直以「识别异常 / 重新上传」示人，老师看到就点，
    // 既白等又和自动重捞撞车。手机上（ProcessingPage/HomeDashboard）与电脑上
    // （GradeCenterWorkbench）都读这一个字段，不在前端各判一套。
    // F（2026-12-12）：列表 result 只回摘要字段，不再全量回传完整 JSONB
    // （轮询每 5s 一次，50 条完整 result 是纯浪费；白名单口径见 directUploadService）。
    // 详情（refinedBoxes 等大字段）走 GET /api/tasks/:taskId。
    const tasks = rows.map((row) => ({
      ...row,
      result: summarizeTaskResult(row.result, row.task_type),
      auto_retry: describeAutoRetry(row),
    }))
    res.json({ success: true, tasks })
  } catch (error) {
    console.error('获取学生任务失败:', error)
    res.status(500).json({ error: error.message })
  }
})

// Update task (e.g., mark review as done)
app.put('/api/tasks/:taskId', async (req, res) => {
  try {
    const { taskId } = req.params
    const { status } = req.body
    const { rows } = await query(
      `UPDATE ${TABLES.TASKS} SET status = $1, updated_at = NOW() WHERE id = $2 RETURNING *`,
      [status, taskId]
    )
    if (rows.length === 0) return res.status(404).json({ error: '任务不存在' })

    // v4 自动发布：老师"完成复核"（status→reviewed））→ 资源自动升 teacher_verified。
    // 语义：老师点完成复核 = 整份 task 已被审过 → 资源可信度升 teacher_verified。
    // 即便某些单题仍是 ai_draft（老师没改 AI 答案），整体已可信。
    // 2026-09-03 简化：去掉 AND status='draft' 限制，让任何 exam 资源在 reviewed 时
    // 都刷新 answer_status。已 published + ai_draft 的旧资源（新闵学校这条）现在也能
    // 通过老师完成任一次复核 → 一键背书，不再需要简陋的 ExamAnswerReview 逐题审。
    if (status === 'reviewed') {
      try {
        // ⛔ 2026-12-15 答案准确性底线：完成复核晋升 teacher_verified 必须过
        // 与 resources 路由相同的脏答案闸，旧实现是绕闸后门（整卷审过≠逐题看过，
        // 脏答案被盖章成可信源）。有脏答案只跳过晋升，不阻断复核本身。
        const { rows: ansRows } = await query(
          `SELECT answer FROM resource_answers
            WHERE resource_id = (SELECT resource_id FROM ${TABLES.TASKS} WHERE id = $1)`,
          [taskId]
        )
        const dirty = findDirtyAnswers(ansRows)
        if (dirty.length > 0) {
          console.warn(`[Auto-publish] task=${taskId.slice(0, 8)} 有 ${dirty.length} 条脏答案，跳过 teacher_verified 晋升`)
        } else {
        await query(
          `UPDATE ${TABLES.RESOURCES}
           SET answer_status = 'teacher_verified', updated_at = NOW()
           WHERE id = (SELECT resource_id FROM ${TABLES.TASKS} WHERE id = $1)
             AND resource_type = 'exam'
             AND answer_status != 'teacher_verified'`,
          [taskId]
        )
        console.log(`✅ [Auto-publish] 老师完成复核 task=${taskId.slice(0, 8)} → 关联资源已升 teacher_verified`)
        }
      } catch (publishErr) {
        console.error('[Auto-publish] 失败:', publishErr.message)
      }
    }

    res.json({ success: true, task: rows[0] })
  } catch (error) {
    console.error('更新任务失败:', error)
    res.status(500).json({ error: error.message })
  }
})

// 任务改归属：上传时选错学生，整份作业（题目/错题/判定/掌握度）挪到正确学生名下。
// 批改在途（pending/processing）时服务层拒绝（409），等批改结束后再挪。
app.post('/api/tasks/:taskId/reassign', async (req, res) => {
  try {
    const { taskId } = req.params
    const { studentId } = req.body || {}
    const result = await reassignTaskStudent({ taskId, newStudentId: studentId })
    console.log(`[Reassign] task=${String(taskId).slice(0, 8)} ${result.originalName || ''} 已挪到 ${result.toStudentName}（题 ${result.questions} / 错题 ${result.wrongQuestions} / 判定 ${result.judgements} / 掌握度行 ${result.masteryRows}）`)
    res.json({ success: true, ...result })
  } catch (error) {
    console.error('任务改归属失败:', error)
    res.status(error.statusCode || 500).json({ error: error.message })
  }
})

// 老师手批卷录入：已红笔批改的卷子按手批结论落库（错题入册 + manual_review 判定），
// 不走 AI 批改。同学生同卷名重复录入会被服务层拒绝（409）。
app.post('/api/tasks/manual-record', async (req, res) => {
  try {
    const { studentId, name, subject, questions } = req.body || {}
    const result = await recordManualPaper({ studentId, name, subject, questions })
    console.log(`[ManualRecord] ${result.studentName}《${result.name}》已录入：共 ${result.totalQuestions} 题，对 ${result.correctCount} / 错 ${result.wrongCount}`)
    res.json({ success: true, ...result })
  } catch (error) {
    console.error('手批卷录入失败:', error)
    res.status(error.statusCode || 500).json({ error: error.message })
  }
})

// 手批录入改判：老师复核后翻转某题结论（错题入册/移除 + 追加 manual_review 判定）。
app.post('/api/tasks/manual-record/flip', async (req, res) => {
  try {
    const { questionId, isCorrect } = req.body || {}
    const result = await flipManualVerdict({ questionId, isCorrect })
    res.json({ success: true, ...result })
  } catch (error) {
    console.error('手批改判失败:', error)
    res.status(error.statusCode || 500).json({ error: error.message })
  }
})

async function retryTaskById(taskId) {
  const { rows } = await query(
    `SELECT * FROM ${TABLES.TASKS} WHERE id = $1`,
    [taskId]
  )

  if (rows.length === 0) throw new Error('任务不存在')

  const task = rows[0]
  const queue = await getTaskQueue()
  const result = task.result || {}

  // ⛔ 在途去重（第 90 轮）：自动恢复每 5 分钟就会把可自愈的失败任务重新入队，
  //    老师若在同一时间点「重新上传」，同一份作业会被两个 job 各处理一遍 ——
  //    重复烧 AI 配额，错题还可能重复入库。判据与 pendingTaskRecovery 的
  //    inFlightTaskIds 完全同口径（waiting/active/delayed 三态按 taskId 比对）。
  //    命中就直接返回，**不动 status / retry_count / last_error** —— 已经排着队的那份会自己跑。
  if (queue) {
    try {
      const inFlightJobs = await queue.getJobs(IN_FLIGHT_JOB_STATES)
      if (collectInFlightTaskIds(inFlightJobs).has(taskId)) {
        console.log(`[API] 任务已在处理队列中，跳过重复入队: ${task.original_name || taskId}`)
        return { taskId: task.id, originalName: task.original_name, status: task.status, alreadyQueued: true }
      }
    } catch (e) {
      // 去重失败不能挡住老师：放行本次重试（最坏结果 = 与老行为一致，多跑一次）
      console.warn('在途去重检查失败，放行本次重试:', e.message)
    }
  }

  // 用户主动重试 → 重置 retry_count 与 last_error，给一份全新的自动重试额度。
  // 否则 retry_count 已撞上 MAX_AUTO_RETRIES 的任务即使这次又失败，
  // 也再不会被 PendingTaskRecovery 接管；残留的 last_error 还会命中非重试黑名单，
  // 让 stuck 扫描直接跳过它。
  await query(
    `UPDATE ${TABLES.TASKS}
     SET status = $1, result = $2, retry_count = 0, last_error = NULL, updated_at = NOW()
     WHERE id = $3`,
    [TASK_STATUS.PENDING, JSON.stringify({
      progress: 0,
      retryCount: (result.retryCount || 0) + 1,
      previousError: result.error || null
    }), taskId]
  )

  if (queue) {
    await queue.add('process-task', {
      taskId: task.id,
      studentId: task.student_id,
      imageUrl: task.image_url,
      images: task.images || null,
      originalName: task.original_name,
      taskType: task.task_type || null,
      worksheetId: task.worksheet_id || null,
      subject: task.subject || null,
      // 2026-10-18：答案库管线 processAnswerBankGrading 已随 exam 路线下线，resourceId
      // 不再决定路由；workbook 分支按 taskType+worksheetId 先判（processWorkbookGrading，
      // 自包含错题 addSelfContainedWrongQuestion 语义），这里的 resourceId 兜底仅作
      // 任务上下文传递，无路由影响。
      resourceId: task.task_type === 'workbook'
        ? (task.resource_id || null)
        : (task.resource_id || task.worksheet_id || null),
      generatedExamId: task.generated_exam_id || null
    }, {
      attempts: parseInt(process.env.MAX_RETRIES) || 3,
      backoff: { type: 'exponential', delay: 5000 }
    })
  }

  return { taskId: task.id, originalName: task.original_name, status: TASK_STATUS.PENDING }
}

// Retry task
app.post('/api/tasks/:taskId/retry', async (req, res) => {
  try {
    const { taskId } = req.params
    const result = await retryTaskById(taskId)
    res.json({
      success: true,
      message: result.alreadyQueued ? '这份作业正在处理中，不用重复提交' : '任务已重新提交',
      ...result
    })
  } catch (error) {
    console.error('重试任务失败:', error)
    const status = error.message === '任务不存在' ? 404 : 500
    res.status(status).json({ error: error.message })
  }
})

// Admin: retry task by original name (useful when taskId is unknown)
app.post('/api/admin/tasks/retry-by-name', async (req, res) => {
  try {
    const { originalName } = req.body
    if (!originalName) return res.status(400).json({ error: '缺少 originalName' })

    const { rows } = await query(
      `SELECT id, original_name, status FROM ${TABLES.TASKS}
       WHERE deleted_at IS NULL AND original_name ILIKE $1
       ORDER BY updated_at DESC LIMIT 1`,
      [`%${originalName}%`]
    )
    if (rows.length === 0) return res.status(404).json({ error: '未找到匹配任务' })

    const taskId = rows[0].id
    const result = await retryTaskById(taskId)
    res.json({
      success: true,
      message: result.alreadyQueued ? '这份作业正在处理中，不用重复提交' : '任务已重新提交',
      ...result
    })
  } catch (error) {
    console.error('按名称重试任务失败:', error)
    res.status(500).json({ error: error.message })
  }
})

// Admin: 改批改路线并重批 —— 「上传时选错练习册路线」的纠正通道。
//
// 事故背景（2026-09-20）：选了练习册路线、卷子其实不是那本练习册时，workbook 管线
// 拿 A 册答案库对 B 卷题号 ⇒ 整卷错判；且 workbook 的 OCR 只提「页标题+题号+手写答案」，
// 题干靠答案库回填，对不上就落成「第 N 题」占位符；错题还会以 source_type='workbook'
// + 错误的 worksheet_id 入册（周末课件按 ws:{worksheet_id}|p|n 聚合 ⇒ 脏题混进该册题单）。
// 而 PUT /api/tasks/:id 只能改 status、retry 从 DB 回读原字段重跑同一条管线 ⇒ 无法自愈。
//
// 本端点把「清脏数据 → 改路线 → 重入队」三步封成一次调用，字段口径唯一来源
// utils/taskRoute.js（worksheet_id 必须与 resource_id 一起清，否则 retryTaskById 会把
// worksheet_id 兜底成 resourceId，让任务拐进答案库管线用同一本练习册再错一次）。
//
// ⚠️ 默认 dryRun=true：先返回影响面，人工确认后再带 dryRun=false 执行。
app.post('/api/admin/tasks/:taskId/convert-route', async (req, res) => {
  try {
    const { taskId } = req.params
    const { target = 'homework', resourceId = null, worksheetId = null, dryRun = true } = req.body || {}

    // ⚠️ 功能开关（默认关闭）：dryRun 也一起拦，避免"能预演不能执行"的半开状态让人误会。
    if (!isRouteConvertEnabled()) {
      return res.status(403).json({ error: ROUTE_CONVERT_DISABLED_MESSAGE, code: 'route_convert_disabled' })
    }

    const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
    if (!uuidRegex.test(taskId)) return res.status(400).json({ error: '无效的任务ID' })

    const { rows } = await query(
      `SELECT id, student_id, original_name, status, task_type, worksheet_id, resource_id,
              generated_exam_id, subject, created_at, deleted_at
         FROM ${TABLES.TASKS} WHERE id = $1`,
      [taskId]
    )
    const task = rows[0]
    if (!task) return res.status(404).json({ error: '任务不存在' })
    if (task.deleted_at) return res.status(400).json({ error: '任务已删除（软删），不能转路线' })

    const plan = planTaskRouteChange(task, target, { resourceId, worksheetId })
    if (!plan.ok) {
      const status = plan.code === 'noop' ? 200 : 400
      return res.status(status).json({ error: plan.reason, code: plan.code, routeKind: resolveRouteKind(task) })
    }

    // ── 影响面取证（dryRun 与实跑共用同一份，保证"看到的"就是"删掉的"）──
    // 题号列名：questions 表是 question_number，question_no 只存在于 wrong_questions /
    // worksheet_answers / resource_answers。此处写错列名会让整条路由 42703 直接 500
    // （2026-09-23 实际发生）。需求只是给老师看样本，故 question_number 即可。
    const { rows: questionRows } = await query(
      `SELECT id, content, page_number, question_number FROM ${TABLES.QUESTIONS} WHERE task_id = $1`,
      [taskId]
    )
    const questionIds = questionRows.map((r) => r.id)
    const placeholderCount = questionRows.filter((r) => /^第\s*\d+\s*题$/.test(String(r.content || '').trim())).length

    const countBy = async (sql, params) => {
      const { rows: c } = await query(sql, params)
      return c[0] || {}
    }
    const wq = await countBy(
      `SELECT COUNT(*)::int AS total FROM ${TABLES.WRONG_QUESTIONS}
        WHERE question_id = ANY($1::uuid[]) OR last_wrong_task_id = $2`,
      [questionIds, taskId]
    )
    const jd = await countBy(
      // ⚠️ judgements.question_id 是 TEXT 列（迁移 010 后建覆盖了 006 的 UUID 口径），
      // 传 uuid[] 会让 PG 报 "operator does not exist: text = uuid" ⇒ 整条路由 500。
      // 与 gradingFinalizer.getSettlementRows 同口径：改传 text[]。2026-09-23 二次踩坑。
      `SELECT COUNT(*)::int AS total FROM ${TABLES.JUDGEMENTS} WHERE question_id = ANY($1::text[])`,
      [questionIds.map(String)]
    )
    const asset = await countBy(
      `SELECT COUNT(*)::int AS total,
              (COUNT(*) FILTER (WHERE clean_geometry_svg IS NOT NULL OR tikz_status = 'completed'))::int AS published
         FROM ${TABLES.QUESTION_ASSETS} WHERE question_id = ANY($1::uuid[])`,
      [questionIds]
    )

    // 转练习册时补查该册的答案条数（workbook 管线的题干与参考答案全靠它）。
    // 0 条 = 转换后整卷无参考答案，必须提前告诉老师。
    let workbookAnswerCount = null
    let worksheetRow = null
    if (target === 'workbook') {
      const { rows: wsRows } = await query(
        `SELECT id, name, resource_type FROM ${TABLES.RESOURCES} WHERE id = $1`,
        [worksheetId]
      )
      worksheetRow = wsRows[0] || null
      // 练习册不存在 ⇒ 转过去后 worker 会因缺答案整卷挂空，这里直接拦掉。
      if (!worksheetRow || worksheetRow.resource_type !== 'worksheet') {
        return res.status(400).json({ error: '所选练习册不存在（worksheetId 无效）', code: 'workbook_not_found' })
      }
      const c = await countBy(
        `SELECT COUNT(*)::int AS total FROM ${TABLES.WORKSHEET_ANSWERS} WHERE worksheet_id = $1`,
        [worksheetId]
      )
      workbookAnswerCount = c.total || 0
    }

    const impact = {
      questions: questionRows.length,
      placeholderQuestions: placeholderCount,
      wrongQuestions: wq.total || 0,
      judgements: jd.total || 0,
      assets: asset.total || 0,
      publishedRedraws: asset.published || 0,
      workbookAnswerCount,
    }
    // ── 任务名还原（转路线后必须回到目标路线的命名口径）──
    // workbook 路线的名字是客户端拼的「科目 · 练习册名」，而通用管线的改名闸
    // `isAutoTaskName` 默认**不认**这种名字（treatClientPaperNameAsAuto 只有 workbook
    // 管线传 true）⇒ 不改就永远挂着错误的册名，且重跑时卷面标题覆盖不上它。
    // 还原成客户端同款自动名后，重跑时由卷面印刷标题按 taskTitle.js 口径改写。
    // 老师手工改过的名字（非自动名）一律不动。
    let nextName = null
    if (target === 'workbook') {
      if (worksheetRow?.name && isRouteAutoName(task.original_name)) {
        nextName = `${task.subject || '数学'} · ${worksheetRow.name}`
      }
    } else if (shouldResetTaskName(task.original_name)) {
      nextName = buildAutoTaskName({ subject: task.subject, createdAt: task.created_at })
    }

    const warnings = describeRouteRisk({
      target,
      questions: questionRows.length,
      placeholderQuestions: placeholderCount,
      workbookAnswerCount,
    })
    if (['pending', 'processing'].includes(task.status)) {
      warnings.push(`任务当前 status=${task.status}，可能正在批改中，建议等它结束后再转换（并发写会互相覆盖）`)
    }
    if (questionRows.length > 0 && placeholderCount / questionRows.length >= 0.5) {
      warnings.push(`${placeholderCount}/${questionRows.length} 道题干是「第 N 题」占位符 —— 符合"选错练习册路线"的特征`)
    }
    if ((asset.published || 0) > 0) {
      warnings.push(`将连带删除 ${asset.total} 条题目资产（含 ${asset.published} 条已发布重绘图，question_assets 是 ON DELETE CASCADE），重跑后需重新重绘`)
    }
    if (nextName) {
      warnings.push(`任务名将还原为「${nextName}」——重跑后由卷面印刷标题覆盖（校名页眉会被剥掉）`)
    } else if (/\s·\s/.test(String(task.original_name || ''))) {
      warnings.push(`任务名「${task.original_name}」疑似人工改过，保持原样不还原`)
    }

    if (dryRun) {
      return res.json({
        dryRun: true,
        taskId,
        studentId: task.student_id,
        originalName: task.original_name,
        routeKind: resolveRouteKind(task),
        from: plan.from,
        to: plan.patch,
        nameChange: nextName ? { from: task.original_name, to: nextName } : null,
        impact,
        warnings,
        samples: questionRows.slice(0, 5).map((r) => ({
          id: r.id, page: r.page_number, no: r.question_number,
          content: String(r.content || '').slice(0, 40),
        })),
        hint: '确认无误后带 dryRun=false 重新调用',
      })
    }

    // ── 执行：清脏数据 → 改路线 → 重入队 ──
    const deleted = { judgements: 0, wrongQuestions: 0, questions: 0 }
    if (questionIds.length > 0) {
      const r1 = await query(
        // 同 jd 计数：judgements.question_id 是 TEXT 列，必须传 text[]（见上条注释）。
        `DELETE FROM ${TABLES.JUDGEMENTS} WHERE question_id = ANY($1::text[])`,
        [questionIds.map(String)]
      )
      deleted.judgements = r1.rowCount || 0
      // ⚠️ 错题行必须先于题目行删除：wrong_questions.question_id 是 ON DELETE SET NULL，
      // 先删 questions 只会把这些自包含脏行变成孤儿（content/worksheet_id 全留着），清不掉。
      const r2 = await query(
        `DELETE FROM ${TABLES.WRONG_QUESTIONS}
          WHERE question_id = ANY($1::uuid[]) OR last_wrong_task_id = $2`,
        [questionIds, taskId]
      )
      deleted.wrongQuestions = r2.rowCount || 0
    }
    deleted.questions = await deleteQuestionsByTaskId(taskId)

    const setClauses = ['task_type = $1', 'worksheet_id = $2', 'resource_id = $3', 'updated_at = NOW()']
    const params = [plan.patch.task_type, plan.patch.worksheet_id, plan.patch.resource_id]
    if (nextName) {
      params.push(nextName)
      setClauses.push(`original_name = $${params.length}`)
    }
    params.push(taskId)
    await query(
      `UPDATE ${TABLES.TASKS} SET ${setClauses.join(', ')} WHERE id = $${params.length}`,
      params
    )

    // retryTaskById 会重置 status/retry_count/last_error 并按【新字段】入队，
    // 此时 worksheet_id 已为 NULL ⇒ 不会再被兜底成 resourceId（见 utils/taskRoute.js）。
    const retry = await retryTaskById(taskId)

    console.log(
      `🔀 [Route] 转路线重批 task=${taskId.slice(0, 8)} ${plan.from.task_type}→${plan.patch.task_type}` +
      `（清 题${deleted.questions} / 错题${deleted.wrongQuestions} / 判题${deleted.judgements}，影响面 ${JSON.stringify(impact)}）`
    )

    res.json({
      dryRun: false,
      taskId,
      studentId: task.student_id,
      originalName: task.original_name,
      from: plan.from,
      to: plan.patch,
      nameChange: nextName ? { from: task.original_name, to: nextName } : null,
      impact,
      deleted,
      warnings,
      retry,
    })
  } catch (error) {
    console.error('[admin/tasks/convert-route] 失败:', error)
    res.status(500).json({ error: error.message })
  }
})

// Admin: 手动触发单条 geometry_image 资产重建。
// watchdog 之外的逃生通道：scanGeometryAssets / scanOverdueGeometry 都没动
// 它（队列不通 / 进程不在），人工强制 add 进 geometry-reconstruction 队列。
app.post('/api/admin/geometry/retry/:assetId', async (req, res) => {
  try {
    const { assetId } = req.params
    if (!assetId || !/^[0-9a-f-]{36}$/i.test(assetId)) {
      return res.status(400).json({ error: '无效的 assetId' })
    }

    const { rows } = await query(
      `SELECT id, question_id, tikz_status, retry_count,
              LEFT(COALESCE(last_error, ''), 200) AS last_error,
              created_at, updated_at
       FROM ${TABLES.QUESTION_ASSETS}
       WHERE id = $1 AND asset_type = 'geometry_image'`,
      [assetId]
    )
    if (rows.length === 0) {
      return res.status(404).json({ error: 'asset 不存在或类型不是 geometry_image' })
    }
    const asset = rows[0]

    const geometryQueue = await getGeometryQueue()
    if (!geometryQueue) {
      return res.status(503).json({
        error: 'geometry 队列不可用（Redis 断开 / 配额耗尽 / Worker 未运行）',
        asset
      })
    }

    const job = await geometryQueue.add('reconstruct', {
      assetId: asset.id,
      retryCount: (asset.retry_count || 0) + 1,
      source: 'admin-manual-retry'
    }, {
      attempts: 1,
      removeOnComplete: { count: 50 },
      removeOnFail: { count: 20 }
    })

    console.log(`[admin/geometry/retry] 入队 assetId=${assetId} jobId=${job.id} prev_status=${asset.tikz_status} retry=${asset.retry_count || 0}`)
    res.json({
      success: true,
      message: '已加入 geometry-reconstruction 队列',
      jobId: job.id,
      asset
    })
  } catch (error) {
    console.error('[admin/geometry/retry] 失败:', error)
    res.status(500).json({ error: error.message })
  }
})

// ── [人工兜底重绘] 教师手改几何结构 → 确定性出清晰矢量图 ──
// 背景：被文本闸门判「多画/无法重绘」回退成模糊裁片的题，老师一眼能认出正确结构。
// 本接口把老师确认的结构交给服务端确定性渲染器（不经视觉模型、不过文本闸门——
// 人工即权威），出干净 SVG 并发布图片 URL，回写 questions + question_assets，
// 标 geometry_manual_override=true（人工背书，前端直读展示）。
app.get('/api/questions/:id/geometry-structure', async (req, res) => {
  try {
    const { id } = req.params
    const { rows } = await query(
      `SELECT a.geometry_structure_json, a.cropped_image_url, q.geometry_image_url\n         FROM ${TABLES.QUESTION_ASSETS} a\n         JOIN ${TABLES.QUESTIONS} q ON q.id = a.question_id\n        WHERE a.question_id = $1 AND a.asset_type = 'geometry_image'\n        ORDER BY a.created_at DESC LIMIT 1`,
      [id]
    )
    if (rows.length === 0) return res.json({ structure: null, cropUrl: null })
    res.json({
      structure: rows[0].geometry_structure_json || null,
      cropUrl: rows[0].cropped_image_url || rows[0].geometry_image_url || null,
    })
  } catch (error) {
    console.error('[geometry-structure GET] 失败:', error)
    res.status(500).json({ error: error.message })
  }
})

app.post('/api/questions/:id/geometry-structure', async (req, res) => {
  try {
    const { id } = req.params
    const structure = req.body?.structure
    if (!structure || !Array.isArray(structure.points) || structure.points.length === 0) {
      return res.status(400).json({ error: '结构为空：至少需要标注一个顶点' })
    }
    const svg = renderGeometrySvg(structure)
    if (!svg) return res.status(422).json({ error: '结构无法渲染（点/线不足或坐标缺失）' })

    await updateQuestionDenormalizedSvg(id, svg)
    const pub = await publishCleanGeometryUrl({ questionId: id, svg })
    await updateQuestionAssetCleanData(id, {
      clean_geometry_svg: svg,
      clean_geometry_image_url: pub?.ok ? pub.url : undefined,
      geometry_structure_json: structure,
    })
    await query(
      `UPDATE ${TABLES.QUESTION_ASSETS} SET tikz_status = 'completed', last_error = NULL, updated_at = NOW()\n        WHERE question_id = $1 AND asset_type = 'geometry_image'`,
      [id]
    )
    await query(`UPDATE ${TABLES.QUESTIONS} SET geometry_manual_override = TRUE, updated_at = NOW() WHERE id = $1`, [id])

    console.log(`[geometry-structure POST] q=${id.slice(0, 8)} 人工结构出图 SVG ${svg.length} 字符, 发布URL=${pub?.ok ? 'ok' : (pub?.reason || 'skip')}`)
    res.json({ success: true, svg, url: pub?.ok ? pub.url : null, published: !!pub?.ok })
  } catch (error) {
    console.error('[geometry-structure POST] 失败:', error)
    res.status(500).json({ error: error.message })
  }
})

// Recalculate task statistics from questions
app.post('/api/tasks/:taskId/recalculate-stats', async (req, res) => {
  try {
    const { taskId } = req.params

    // [2026-09-17 修复] 重练答卷（task_type=wrong_retry / 带 generated_exam_id）在 questions 表里
    // **没有本卷题行** —— 题目行是原作业共用行（task_id 指向原作业，见
    // topics/retry-paper-order.md §5.5）。旧实现一律按 task_id 查，对重练答卷恒 0 行，
    // 于是把 questionCount/wrongCount/emptyCount/pendingCount **全部写成 0**：
    // 实测 5 份 status='reviewed' 的重练答卷 result.questionCount 全是 0
    // （未复核的 done 卷反而正常）⇒ 老师一点「完成复核」，卡片上的题数与统计就清零。
    // 现在按题目 ID 取行（重练卷走 generated_exams.question_ids），口径不变。
    let questionIds = null
    const { rows: taskRows } = await query(
      `SELECT task_type, generated_exam_id FROM ${TABLES.TASKS} WHERE id = $1`,
      [taskId]
    )
    const retryExamId = taskRows[0]?.task_type === 'wrong_retry' || taskRows[0]?.generated_exam_id
      ? taskRows[0]?.generated_exam_id
      : null
    if (retryExamId) {
      const { rows: examRows } = await query(
        `SELECT question_ids FROM ${TABLES.GENERATED_EXAMS} WHERE id = $1`,
        [retryExamId]
      )
      const raw = examRows[0]?.question_ids
      questionIds = Array.isArray(raw) ? raw : (typeof raw === 'string' ? JSON.parse(raw || '[]') : [])
    }

    const { rows } = questionIds
      ? await query(
          `SELECT is_correct, answer_source, review_status, confidence
           FROM ${TABLES.QUESTIONS} WHERE id = ANY($1::uuid[])`,
          [questionIds]
        )
      : await query(
          `SELECT is_correct, answer_source, review_status, confidence FROM ${TABLES.QUESTIONS} WHERE task_id = $1`,
          [taskId]
        )

    // 与复核页「需处理」同一套分桶：四桶互斥，未作答不再与"改判为错"同时命中，
    // 非空但判不出的题进 pendingCount 而不是凭空消失。
    const { questionCount, correctCount, wrongCount, emptyCount, pendingCount } = computeTaskStats(rows)

    const { rows: updatedRows } = await query(
      `UPDATE ${TABLES.TASKS}
       SET result = COALESCE(result, '{}'::jsonb) || $1::jsonb,
           updated_at = NOW()
       WHERE id = $2
       RETURNING *`,
      [JSON.stringify({ questionCount, correctCount, wrongCount, emptyCount, pendingCount, progress: 100 }), taskId]
    )

    if (updatedRows.length === 0) {
      return res.status(404).json({ error: '任务不存在' })
    }

    res.json({ success: true, result: updatedRows[0].result })
  } catch (error) {
    console.error('重新计算任务统计失败:', error)
    res.status(500).json({ error: error.message })
  }
})

// Delete task - soft delete to preserve wrong questions
app.delete('/api/tasks/:taskId', async (req, res) => {
  try {
    const { taskId } = req.params
    const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
    if (!uuidRegex.test(taskId)) {
      return res.status(400).json({ error: '无效的任务ID' })
    }

    // Soft delete: set deleted_at instead of actual deletion
    // This preserves questions and wrong_questions associations
    await query(
      `UPDATE ${TABLES.TASKS} SET deleted_at = NOW(), updated_at = NOW() WHERE id = $1`,
      [taskId]
    )

    res.json({ success: true, message: '任务已删除（错题已保留）' })
  } catch (error) {
    console.error('删除任务失败:', error)
    res.status(500).json({ error: error.message })
  }
})

// Queue stats
app.get('/api/queue/stats', async (req, res) => {
  try {
    const stats = await getQueueStats()
    res.json({ success: true, stats })
  } catch (error) {
    console.error('获取队列统计失败:', error)
    res.status(500).json({ error: error.message })
  }
})

// Retry a pending/failed task
app.post('/api/tasks/retry', async (req, res) => {
  try {
    const { taskId } = req.body
    if (!taskId) return res.status(400).json({ error: '缺少 taskId' })

    // 委托给 retryTaskById：它会从库里读全 taskType / worksheetId / resourceId /
    // generatedExamId / images 等路由字段。此前这里只转发 body 里的 imageUrl，
    // workbook 和错题重练任务重试时会丢失路由信息，被静默降级为完整 AI 管线，
    // 多页任务还会只重跑第一页。
    const result = await retryTaskById(taskId)
    console.log(`[API] 任务已重新加入队列: ${result.originalName || taskId}`)
    res.json({
      success: true,
      // 已在队列里时不能报「已重新加入」——那会让老师以为点了一次、其实什么都没发生
      message: result.alreadyQueued ? '这份作业正在处理中，不用重复提交' : '任务已重新加入队列',
      ...result
    })
  } catch (error) {
    console.error('重试任务失败:', error)
    const status = error.message === '任务不存在' ? 404 : 500
    res.status(status).json({ error: error.message })
  }
})

// Diagnostics: Upload Reports
app.get('/api/diagnostics/upload-reports', async (req, res) => {
  try {
    const { getAllUploadReports, getUploadReport, getReportsByStudent } = await import('./services/uploadReportLogger.js')
    const { reportId, studentId } = req.query

    if (reportId) {
      const report = getUploadReport(reportId)
      return res.json({ success: true, report })
    }
    if (studentId) {
      const reports = getReportsByStudent(studentId)
      return res.json({ success: true, reports })
    }
    const reports = getAllUploadReports()
    res.json({ success: true, count: reports.length, reports })
  } catch (error) {
    console.error('获取上传报告诊断失败:', error)
    res.status(500).json({ error: error.message })
  }
})

// Diagnostics: 缺图监控 —— 每周被错题本挡的题趋势，数据驱动决定是否要做工程优化
app.get('/api/diagnostics/weekly-missing-figures', async (req, res) => {
  try {
    const weeks = Math.min(26, Math.max(1, parseInt(req.query.weeks, 10) || 8))
    const { getWeeklyMissingFigureStats } = await import('./services/missingFigureMonitorService.js')
    const stats = await getWeeklyMissingFigureStats(weeks)
    const currentWeek = stats[0]
    res.json({
      success: true,
      weeks,
      stats,
      decision: currentWeek?.wrong_book_blocked >= 5
        ? `⚠️ 本周 ${currentWeek.wrong_book_blocked} 道被错题本挡，建议评估"作图题分类 / prompt 调优"`
        : currentWeek?.wrong_book_blocked > 0
          ? `本周 ${currentWeek.wrong_book_blocked} 道被挡，老师复核补图可消化`
          : '本周 0 道被挡'
    })
  } catch (error) {
    console.error('获取缺图监控失败:', error)
    res.status(500).json({ error: error.message })
  }
})

// Diagnostics: Worker Status & System Health
app.get('/api/diagnostics/worker-status', async (req, res) => {
  try {
    const queue = await getTaskQueue()
    const stats = await getQueueStats()

    // Get failed jobs details
    let recentFailures = []
    let recentActive = []
    if (queue) {
      try {
        const failedJobs = await queue.getJobs(['failed'], 0, 4)
        recentFailures = failedJobs.map(j => ({
          jobId: j.id,
          taskId: j.data?.taskId,
          error: j.failedReason,
          failedAt: j.finishedOn ? new Date(j.finishedOn).toISOString() : null,
          attempts: j.attemptsMade
        }))
      } catch (e) { console.warn('[状态接口] Redis 队列查询失败（降级为空列表）:', e?.message) }

      try {
        const activeJobs = await queue.getJobs(['active'], 0, 4)
        recentActive = activeJobs.map(j => ({
          jobId: j.id,
          taskId: j.data?.taskId,
          progress: j.progress,
          startedAt: j.processedOn ? new Date(j.processedOn).toISOString() : null
        }))
      } catch (e) { console.warn('[状态接口] Redis 队列查询失败（降级为空列表）:', e?.message) }
    }

    // Check OSS config
    const ossConfigOk = !!(process.env.OSS_REGION && process.env.OSS_BUCKET && process.env.OSS_ACCESS_KEY_ID)

    // Check AI config
    const aiConfigOk = !!process.env.AI_API_KEY

    res.json({
      success: true,
      timestamp: new Date().toISOString(),
      worker: {
        available: !!queue,
        pid: process.pid
      },
      redis: {
        connected: stats.available || false,
        waiting: stats.waiting || 0,
        active: stats.active || 0,
        completed: stats.completed || 0,
        failed: stats.failed || 0,
        delayed: stats.delayed || 0
      },
      config: {
        oss: ossConfigOk,
        ai: aiConfigOk,
        neon: !!process.env.NEON_DATABASE_URL,
        redis: !!(process.env.REDIS_URL || process.env.REDIS_HOST)
      },
      jobs: {
        recentFailures,
        recentActive
      }
    })
  } catch (error) {
    console.error('诊断接口失败:', error)
    res.status(500).json({ error: error.message })
  }
})

// Redis 连接池可观测面（2026-10-19：今天排查「env 贴了但 connected:false」时，
// 池子解析/连接/熔断状态全靠猜 ⇒ 暴露 getStats()。⚠️ getStats 返回不含 URL/密码，
// 只有实例 id、优先级、连接态、熔断集合，可安全公开。）
app.get('/api/diagnostics/redis-pool', (req, res) => {
  try {
    res.json({ success: true, timestamp: new Date().toISOString(), pool: redisManager.getStats() })
  } catch (error) {
    res.status(500).json({ error: error.message })
  }
})

// Students CRUD
app.post('/api/students', async (req, res) => {
    try {
      const { name, grade, avatar } = req.body
      if (!name) return res.status(400).json({ error: '缺少 name' })

      const { rows } = await query(
        `INSERT INTO ${TABLES.STUDENTS} (name, grade, avatar)
         VALUES ($1, $2, $3) RETURNING *`,
        [name, grade || '', avatar || '']
      )

      res.status(201).json({ success: true, student: rows[0] })
	      studentsCache = { data: null, timestamp: 0 } // 使缓存失效
    } catch (error) {
      console.error('创建学生失败:', error)
      res.status(500).json({ error: error.message })
    }
  })

// ── 学生列表缓存（5 分钟 TTL，学生列表变化极慢）──
let studentsCache = { data: null, timestamp: 0 }
const STUDENTS_TTL = 300000

app.get('/api/students', async (req, res) => {
  try {
    const now = Date.now()
    if (studentsCache.data && (now - studentsCache.timestamp) < STUDENTS_TTL) {
      return res.json(studentsCache.data)
    }
    // 派生字段：last_task_at（最近作业）、last_wrong_at（最近错题）、
    // total_error_count（错题条数）、recent_wrong_count（近 7 天新错题数）
    // total_error_count 用 COUNT(*)（错题条数），不是 SUM(error_count)：同题多次错只算 1 条，
    // 与「已掌握 N 题 = COUNT(lifecycle_status='mastered')」口径一致（已掌握是子集而非叠加）。
    // 供 PC 工作台 Layer 3 「待关注学生」排序使用；学生无任务/无错题时对应字段为 NULL/0
    //
    // 2026-10-04 性能改写（提案⑩-1，行为等价已逐行逐列验证）：
    // 旧写法是 6 个相关子查询 × N 个学生 = 6N 次子查询，其中 5 次打在 wrong_questions。
    // 现改为「wrong_questions 按 student_id 预聚合一次 + LEFT JOIN」，子查询从 6N 降到 1 次扫描。
    // 实测（生产库 EXPLAIN ANALYZE，21 学生）：3.269ms/2239 buffers → 1.164ms/297 buffers。
    // 两版返回体逐行逐列完全一致；mastered_count 顺带去掉了包裹列的 COALESCE
    // （COALESCE(lifecycle_status,'new')='mastered' 与 lifecycle_status='mastered' 等价：
    //   NULL→'new' 永远 ≠ 'mastered'），去掉后才能走索引。
    // 2026-11-26 追加（学生列表 N+1 收口）：学生在 PC 列表页真正要看的三个数
    //   task_count          作业记录份数（排除重练卷答卷行，口径 = isRetryPaperTask）
    //   pending_retry_count 待重练份数 —— **按卷数，绝不按答卷行数**：
    //     判据与唯一口径 resolveRetryPaperState/isReviewed **逐字同构**：取该卷
    //     **最新一次**答卷（created_at 最大、未软删），它不是 reviewed 就仍待老师处理
    //     —— 含已布置等交卷（一份答卷都没有）、批改中、识别异常、待复核、待确认；
    //     最新那份已 reviewed ⇒ 不再计入。与学生档案页「待批改」同一把尺，不会出现
    //     「档案页还有 2 份、列表写 0 份」的分叉。
    //     ⛔ 不要退回从 tasks 数答卷行：① 同一份卷重交两次被数成两份；
    //        ②「已布置、学生还没交卷」的卷在 tasks 里没有行，会整份漏掉。
    //     ⛔ 也不要写成 EXISTS(reviewed 行)：老师确认完学生又重交一份时，JS 口径按
    //        最新那份判「还要复核」，EXISTS 会判成「已完成」—— 正好判反。
    // 原先由前端对每个学生各打 3 个接口再自行统计 —— 20 人 = 60 次请求，且
    // getWrongQuestionsByStudent 会顺带拉整卷题目正文，首屏要等数秒。
    // 这里改成预聚合 LEFT JOIN，与既有 wrong_questions 的写法同型；
    // 字段**纯增量**，老调用方读不到也不受影响。
    const { rows } = await query(
      `SELECT s.id, s.name, s.grade, s.avatar, s.enrollment_status, s.paused_at, s.created_at,
              (SELECT MAX(t.created_at) FROM ${TABLES.TASKS} t WHERE t.student_id = s.id AND t.deleted_at IS NULL) AS last_task_at,
              w.last_wrong_at,
              COALESCE(w.total_error_count, 0) AS total_error_count,
              COALESCE(w.recent_wrong_count, 0) AS recent_wrong_count,
              COALESCE(w.practice_count, 0) AS practice_count,
              COALESCE(w.mastered_count, 0) AS mastered_count,
              COALESCE(t.task_count, 0) AS task_count,
              COALESCE(r.pending_retry_count, 0) AS pending_retry_count
       FROM ${TABLES.STUDENTS} s
       LEFT JOIN (
         SELECT student_id,
                MAX(last_wrong_at) AS last_wrong_at,
                COUNT(*)::int AS total_error_count,
                COUNT(*) FILTER (WHERE last_wrong_at >= NOW() - INTERVAL '7 days')::int AS recent_wrong_count,
                COALESCE(SUM(practice_count), 0)::int AS practice_count,
                COUNT(*) FILTER (WHERE lifecycle_status = 'mastered')::int AS mastered_count
           FROM ${TABLES.WRONG_QUESTIONS}
          GROUP BY student_id
       ) w ON w.student_id = s.id
       LEFT JOIN (
         SELECT student_id,
                COUNT(*) FILTER (WHERE generated_exam_id IS NULL AND task_type IS DISTINCT FROM 'wrong_retry')::int AS task_count
           FROM ${TABLES.TASKS}
          WHERE deleted_at IS NULL
          GROUP BY student_id
       ) t ON t.student_id = s.id
       LEFT JOIN (
         -- 每卷取**最新一次**答卷的状态（LEFT JOIN LATERAL ... ORDER BY created_at DESC LIMIT 1），
         -- 与唯一口径 resolveRetryPaperState/sortPages「取最后一份」逐字对应。
         -- 没有答卷 ⇒ latest_status 为 NULL ⇒ 仍计入（已布置、等学生交卷）。
         -- 注：FILTER 内写相关标量子查询在 PG 上同样可跑（PGLite 19.0 实测），选 LATERAL 只为了
         --     表达与前端同源，不是为了绕语法限制。
         SELECT e.student_id,
                COUNT(*) FILTER (WHERE latest_status IS DISTINCT FROM 'reviewed')::int AS pending_retry_count
           FROM ${TABLES.GENERATED_EXAMS} e
           LEFT JOIN LATERAL (
             SELECT rt.status AS latest_status
               FROM ${TABLES.TASKS} rt
              WHERE rt.generated_exam_id = e.id
                AND rt.deleted_at IS NULL
              ORDER BY rt.created_at DESC
              LIMIT 1
           ) latest ON TRUE
          GROUP BY e.student_id
        ) r ON r.student_id = s.id
       ORDER BY s.created_at DESC`
    )
    const data = { success: true, students: rows }
    studentsCache = { data, timestamp: now }
    res.json(data)
  } catch (error) {
    console.error('获取学生列表失败:', error)
    res.status(500).json({ error: error.message })
  }
})

app.get('/api/students/:id', async (req, res) => {
  try {
    const { id } = req.params
    const { rows } = await query(
      `SELECT id, name, grade, avatar, enrollment_status, paused_at, created_at
       FROM ${TABLES.STUDENTS} WHERE id = $1`,
      [id]
    )
    if (rows.length === 0) return res.status(404).json({ error: '学生不存在' })
    res.json({ success: true, student: rows[0] })
  } catch (error) {
    console.error('获取学生失败:', error)
    res.status(500).json({ error: error.message })
  }
})

// 停课软提示（2026-10-17）：标记停课前，弹窗列出该学生还剩几份「待复核 / 待批改」。
// 纯只读，不影响写路径；计数只认该学生自己的 tasks（deleted_at IS NULL）。
//   pending_review  = status='done'（AI 已完成，等老师复核）
//   pending_grading = 仍在跑/失败（processing / queued / pending / failed）
app.get('/api/students/:id/pending-counts', async (req, res) => {
  try {
    const { id } = req.params
    const { rows } = await query(
      `SELECT
         COUNT(*) FILTER (WHERE status = 'done')::int AS pending_review,
         COUNT(*) FILTER (WHERE status IN ('processing', 'queued', 'pending', 'failed'))::int AS pending_grading
       FROM ${TABLES.TASKS} WHERE student_id = $1 AND deleted_at IS NULL`,
      [id]
    )
    res.json({ success: true, counts: rows[0] || { pending_review: 0, pending_grading: 0 } })
  } catch (error) {
    console.error('获取学生待办计数失败:', error)
    res.status(500).json({ error: error.message })
  }
})

app.put('/api/students/:id', async (req, res) => {
    try {
      const { id } = req.params
      // 兼容下划线别名 enrollment_status：前端曾只传下划线，被静默忽略、
      // 状态没落库却返回成功（2026-12-10 停课刷新消失）。两种写法都认。
      const { name, grade, avatar, enrollmentStatus: enrollmentStatusCamel, enrollment_status: enrollmentStatusSnake } = req.body
      const enrollmentStatus = enrollmentStatusCamel ?? enrollmentStatusSnake

      if (enrollmentStatus !== undefined && !['active', 'paused'].includes(enrollmentStatus)) {
        return res.status(400).json({ error: 'enrollmentStatus 只能是 active 或 paused' })
      }

      // paused_at 跟随 enrollment_status：停课记时间，恢复清空；不传该字段则原样保留
      const { rows } = await query(
        `UPDATE ${TABLES.STUDENTS}
         SET name = COALESCE($1, name),
             grade = COALESCE($2, grade),
             avatar = COALESCE($3, avatar),
             enrollment_status = COALESCE($4, enrollment_status),
             paused_at = CASE
               WHEN $4::text IS NULL THEN paused_at
               WHEN $4::text = 'paused' THEN COALESCE(paused_at, NOW())
               ELSE NULL
             END,
             updated_at = NOW()
         WHERE id = $5
         RETURNING *`,
        [name, grade, avatar, enrollmentStatus ?? null, id]
      )

      if (rows.length === 0) return res.status(404).json({ error: '学生不存在' })

      res.json({ success: true, student: rows[0] })
      studentsCache = { data: null, timestamp: 0 } // 使缓存失效
    } catch (error) {
      console.error('更新学生失败:', error)
      res.status(500).json({ error: error.message })
    }
  })

app.delete('/api/students/:id', async (req, res) => {
  try {
    const { id } = req.params
    await query(`DELETE FROM ${TABLES.STUDENTS} WHERE id = $1`, [id])
    studentsCache = { data: null, timestamp: 0 } // 使缓存失效
    res.json({ success: true, message: '学生已删除' })
  } catch (error) {
    console.error('删除学生失败:', error)
    res.status(500).json({ error: error.message })
  }
})

// Questions CRUD
app.post('/api/questions', async (req, res) => {
  try {
    const { task_id, student_id, content, options, answer, status, question_type, subject, analysis, image_url, geometry_image_url, parent_stem } = req.body

    if (!task_id || !student_id || !content) {
      return res.status(400).json({ error: '缺少必要字段' })
    }

    const { rows } = await query(
      `INSERT INTO ${TABLES.QUESTIONS} (task_id, student_id, content, options, answer, status, question_type, subject, analysis, image_url, geometry_image_url, is_complete, parent_stem)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13) RETURNING *`,
      [task_id, student_id, content, JSON.stringify(normalizeOptions(options || [])), answer || null, status || 'pending', question_type || 'answer', subject || '数学', analysis || '', image_url || null, geometry_image_url || null, checkQuestionCompleteness({ content, parent_stem, options, answer, question_type, geometry_image_url }).isComplete, parent_stem || null]
    )

    res.status(201).json({ success: true, question: rows[0] })
  } catch (error) {
    console.error('创建题目失败:', error)
    res.status(500).json({ error: error.message })
  }
})

// 复核页改题 → 回写到批改时自动沉淀的那份草稿答案库。
// 触发源（PUT /api/questions/:id）：answer / student_answer / is_correct / review_status 任一变化。
//
// ⛔ 实际生效的唯一路径（2026-10-20 修 r280-P-A，负责人拍板「乙方案：删死分支」）：
//   恒为 answer=（老师改写过的答案 || 草稿原答案），answer_status='ai_draft'。
//
//   为什么删掉原「v2 矩阵」（历史包袱，r280 实证其分支自出生起就是死的）：
//     该矩阵按 review_status='excluded' / 'reviewed' 分支，但 questions.review_status 的
//     真实取值只有 5 个：NULL / correct / wrong / wrong_no_book / exclude
//     （前端唯一真相 src/utils/reviewDecision.js 的 REVIEW_STATUS 同此）。
//     **'excluded' 与 'reviewed' 两个值全表 0 行、git 全历史 0 次出现**（r280 生产库 3716 题实测）。
//     ⇒ 矩阵承诺的三件事——「排除标 excluded」「复核升 teacher_verified」「错题未修答案 DELETE 行」
//        ——**一次都没执行过**，每个输入都落到最后的 else 分支。
//     原注释却把它们写成「v2 矩阵决定每题最终态」，看着在盯、其实没盯（r221 同族缺陷：
//     注释描述了一套从未运行的规则，比没有规则更危险——后来者会以为已覆盖）。
//   原分支对照（溯源用，改动前每个输入都走 else，行为零变化）：
//     excluded                     → 恒走 else（未置excluded）
//     reviewed && is_correct=true  → 恒走 else（未升 teacher_verified）
//     reviewed && is_correct=false → 恒走 else（**未 DELETE 行**，错题答案仍留在库）
//     reviewed && is_correct=null  → 恒走 else（置 ai_draft）
//   影响面（r280 已查清、无用户可见故障，故不取「甲方案：改判据激活」）：
//     ① teacher_verified 升级本就冗余——发布路径 updateResourceAnswerStatus 会整册 blanket 升级；
//     ② DELETE 分支失效只让草稿库多留几行 AI 答案，发布闸 findDirtyAnswers + 资源级信任决策仍兜底；
//     ③ per-question answer_status 无 UI 消费。
//
// 三重限制确保只动"属于这份作业自己的草稿"（未变）：
//   1. resource.status='draft' —— 已发布的资源不能被单次复核偷偷改写；
//   2. resource_answers.source='auto_sediment' —— 不碰 PDF 解析/教师录入的答案；
//   3. 该答案库没有被别的任务共用 —— 共用时它已是多人参照物，只能走 PC 答案库详情页改。
async function syncDraftAnswerBank(question) {
  if (!question?.task_id || question.question_number == null) return
  const { rows: matchRows } = await query(
    `SELECT ra.id, ra.answer, ra.answer_status
     FROM ${TABLES.RESOURCE_ANSWERS} ra
     JOIN ${TABLES.TASKS} t ON t.resource_id = ra.resource_id
     JOIN ${TABLES.QUESTIONS} q ON q.task_id = t.id AND q.question_number = ra.question_no
                              AND COALESCE(ra.sub_no, '') = COALESCE(q.sub_no, '')
     WHERE t.id = $1
       AND ra.question_no = $2
       AND COALESCE(ra.sub_no, '') = $3
       AND ra.answer_status IN ('ai_draft', 'excluded')
       AND ra.source = 'auto_sediment'
       AND EXISTS (SELECT 1 FROM ${TABLES.RESOURCES} r WHERE r.id = ra.resource_id AND r.status = 'draft')
       AND NOT EXISTS (
         SELECT 1 FROM ${TABLES.TASKS} t2
         WHERE t2.resource_id = ra.resource_id AND t2.id <> t.id AND t2.deleted_at IS NULL
       )
     LIMIT 1`,
    [question.task_id, question.question_number, question.sub_no ? String(question.sub_no) : '']
  )
  if (matchRows.length === 0) return
  const row = matchRows[0]
  const teacherAnswer = String(question.answer || '').trim()

  // 唯一决策：恒置 ai_draft + 取老师改写过的答案（无则回退草稿原答案）。
  // 此处曾有 4 条按 review_status 分布的死分支（'excluded' / 'reviewed' 两种取值全表不存在），
  // 已按函数头注删除（r280-P-A）；**删除前后行为逐字相同**——每个输入原本都落这条 else。
  const nextStatus = 'ai_draft'
  const nextAnswer = teacherAnswer || row.answer

  await query(
    `UPDATE ${TABLES.RESOURCE_ANSWERS}
     SET answer = $1, answer_status = $2, updated_at = NOW()
     WHERE id = $3`,
    [nextAnswer, nextStatus, row.id]
  )
  console.log(`[草稿答案库同步] task=${question.task_id.slice(0, 8)} 第${question.question_number}题 → status=${nextStatus}`)
}

app.put('/api/questions/:id', async (req, res) => {
  try {
    const { id } = req.params
    const { content, options, answer, analysis, status, question_type, subject, is_correct, student_answer, image_url, ai_answer, answer_source, geometry_image_url, review_status, review_metadata, display_image_type, source_type, geometry_manual_override } = req.body
    const hasIsCorrectRaw = 'is_correct' in req.body
    const hasAnswerSource = 'answer_source' in req.body && answer_source !== undefined
    const hasReviewStatus = 'review_status' in req.body

    // [2026-10-10 修复] 老师只标复核结论、body 里没带 is_correct 时，is_correct 必须按人工结论同步。
    //
    // 事故：PC 端 updateQuestionReviewStatus（src/services/apiService.js）**只传 review_status**，
    // 老师标「错误」后 questions.is_correct 仍留着 AI 的 true ⇒ 复核页同时显示
    // 「已标记错误」与「已复核-AI翻案」（全库 31 条；2026-10-10 负责人截图报障）。
    // 移动端 handleSetReviewAction 是 is_correct + review_status 一起传的 —— 两端行为必须一致，
    // 判据与下方 hasReviewStatus 分支写 judgement 的 isCorrect 逐字同源。
    // exclude 是「这题不该出现在本卷」的软删除，与正误无关，保持不动 is_correct。
    let isCorrectEffective = is_correct
    let hasIsCorrect = hasIsCorrectRaw
    if (!hasIsCorrectRaw && hasReviewStatus) {
      if (review_status === 'wrong' || review_status === 'wrong_no_book') {
        isCorrectEffective = false
        hasIsCorrect = true
      } else if (review_status === 'correct') {
        isCorrectEffective = true
        hasIsCorrect = true
      }
    }
    const hasDisplayImageType = 'display_image_type' in req.body
    const hasSourceType = 'source_type' in req.body && source_type !== undefined
    // 手动配图标记：只在 body 里显式给了值时才更新，undefined/null 都不动。
    // 老师手动裁剪/上传时前端传 true，删除配图时前端传 false。
    const hasGeometryManualOverride = 'geometry_manual_override' in req.body && geometry_manual_override !== undefined && geometry_manual_override !== null

    // 复核或改判前读取旧值，用于 judgement 审计；answer / 存疑标注四列用于判断
    // 「参考答案是否被人工改写」（见下方 answerRewritten）。
    // 'answer' in req.body 必须进触发条件：老师只补答案、不改 is_correct 时，
    // 若这里不读旧 answer，就无法区分「真改了」与「原样回传」。
    let oldQuestion = null
    if (hasIsCorrect || hasReviewStatus || 'answer' in req.body) {
      const { rows: oldRows } = await query(
        `SELECT is_correct, task_id, student_id, review_status, answer,
                ai_answer_risk_reason, answer_exception, answer_exception_reason
           FROM ${TABLES.QUESTIONS} WHERE id = $1`,
        [id]
      )
      oldQuestion = oldRows[0] || null
    }
    const oldIsCorrect = oldQuestion?.is_correct ?? null

    // 人工改写参考答案 → 针对**旧**参考答案写下的观测标注全部失效，必须一并清掉。
    //
    // 为什么必须清：ai_answer_risk_reason 是「AI 给了正误结论，但参考答案本身可能不可靠」
    // 的提示，weekendHandout（answerRisk）与 QuestionDetailPanel 都是**无条件透传展示**，
    // 不看 answer 是否已经补上。而本接口原先完全不碰这三列，markAiAnswerRisk /
    // markAnswerException（services/neonService.js）也**只有 set 没有 clear**
    // → 老师补完答案，页面仍永久显示「⚠ 参考答案不可信」，会以为没保存成功而反复补。
    //
    // 判据取「非空 且 与旧值不同」：老师点「判错」时前端会把 answer 原样回传，
    // 那种情况答案没变、风险标注依旧成立，不能清。
    const nextAnswerText = typeof answer === 'string' ? answer.trim() : ''
    const oldAnswerText = typeof oldQuestion?.answer === 'string' ? oldQuestion.answer.trim() : ''
    const answerRewritten = 'answer' in req.body && nextAnswerText !== '' && nextAnswerText !== oldAnswerText

    // PostgreSQL pg 驱动无法推断 undefined 的类型，统一转 null
    const n = (v) => v === undefined ? null : v
    // options 是 jsonb 列：数组必须序列化后再进参数，否则 pg 会按 Postgres 数组字面量发送导致 jsonb 解析失败
    const optionsJson = options == null ? null : JSON.stringify(normalizeOptions(options))

    const { rows } = await query(
      `UPDATE ${TABLES.QUESTIONS}
       SET content = COALESCE($1, content),
           options = COALESCE($2, options),
           answer = COALESCE($3, answer),
           analysis = COALESCE($4, analysis),
           status = COALESCE($5, status),
           question_type = COALESCE($6, question_type),
           subject = COALESCE($7, subject),
           is_correct = CASE WHEN $14 THEN $8::boolean ELSE is_correct END,
           student_answer = COALESCE($9, student_answer),
           image_url = COALESCE($10, image_url),
           ai_answer = COALESCE($11, ai_answer),
           answer_source = CASE WHEN $15 THEN $12::text ELSE answer_source END,
           geometry_image_url = COALESCE($16, geometry_image_url),
           review_status = CASE
             WHEN $17 THEN $18::text
             -- [2026-10-10] 老师改判为「对」时，旧的错题标记必须一并解除：
             -- 错题一旦被改判为对，「已标记错误」就是过期状态，继续留着会让复核页
             -- 同时显示「已标记错误」+ 判定为对（负责人报障的 31 条即此形态）。
             WHEN $14 AND $8::boolean IS TRUE AND review_status IN ('wrong', 'wrong_no_book') THEN NULL::text
             ELSE review_status END,
           display_image_type = CASE WHEN $20 THEN $19::text ELSE display_image_type END,
           source_type = CASE WHEN $21 THEN $22::text ELSE source_type END,
           geometry_manual_override = CASE WHEN $23 THEN $24::boolean ELSE geometry_manual_override END,
           ai_answer_risk_reason = CASE WHEN $25 THEN NULL ELSE ai_answer_risk_reason END,
           answer_exception = CASE WHEN $25 THEN FALSE ELSE answer_exception END,
           answer_exception_reason = CASE WHEN $25 THEN NULL ELSE answer_exception_reason END,
           updated_at = NOW()
       WHERE id = $13
       RETURNING *`,
      [n(content), optionsJson, n(answer), n(analysis), n(status), n(question_type), n(subject), n(isCorrectEffective), n(student_answer), n(image_url), n(ai_answer), n(answer_source), id, hasIsCorrect, hasAnswerSource, n(geometry_image_url), hasReviewStatus, n(review_status), n(display_image_type), hasDisplayImageType, hasSourceType, n(source_type), hasGeometryManualOverride, n(geometry_manual_override), answerRewritten]
    )

    if (rows.length === 0) return res.status(404).json({ error: '题目不存在' })

    if (answerRewritten) {
      console.log(`[answer-risk] q=${id.substring(0, 8)} 参考答案被人工改写，已清除存疑标注 `
        + `(old=${JSON.stringify(oldAnswerText).slice(0, 40)} → new=${JSON.stringify(nextAnswerText).slice(0, 40)})`)
    }

    // [cache_id] 如果题目关联了 question_cache 且更新了权威字段，同步写入缓存
    const updatedQuestion = rows[0]
    if (updatedQuestion.cache_id) {
      const canonicalFields = ['content', 'options', 'answer', 'analysis', 'question_type', 'subject']
      const hasCanonicalUpdate = canonicalFields.some(f => f in req.body)
      if (hasCanonicalUpdate) {
        const cacheUpdates = []
        const cacheParams = []
        let paramIdx = 1
        for (const field of canonicalFields) {
          if (field in req.body) {
            let val = req.body[field]
            if (val !== undefined) {
              // JSONB 字段需要序列化
              if (field === 'options') {
                val = JSON.stringify(normalizeOptions(val))
              }
              cacheUpdates.push(`${field} = $${paramIdx++}`)
              cacheParams.push(val)
            }
          }
        }
        if (cacheUpdates.length > 0) {
          cacheParams.push(updatedQuestion.cache_id)
          query(
            `UPDATE ${TABLES.QUESTION_CACHE}
             SET ${cacheUpdates.join(', ')}, updated_at = NOW()
             WHERE id = $${paramIdx}`,
            cacheParams
          ).catch(e => console.error(`[cache_id] 同步写入缓存失败 cache=${updatedQuestion.cache_id.substring(0, 8)}:`, e.message))
        }
      }
    }

    // 复核页改题 → 同步回写自动沉淀的草稿答案库（不阻塞响应）
    // v4：监听 answer / student_answer / is_correct / review_status 任一变化
    // 任一触发都会让 syncDraftAnswerBank 重算该题的 answer_status
    // （2026-10-20 订正：原注释写「按 v2 矩阵重算」，该矩阵已作为死分支删除，见函数头注 r280-P-A）
    const triggeredByAnswerChange = 'answer' in req.body && answer != null && String(answer).trim()
    const triggeredByStudentAnswerChange = req.body.student_answer !== undefined && String(req.body.student_answer || '').trim()
    if (triggeredByAnswerChange || triggeredByStudentAnswerChange || hasIsCorrect || hasReviewStatus) {
      syncDraftAnswerBank(updatedQuestion)
        .catch(e => console.error('[草稿答案库同步] 失败:', e.message))
    }

    // [P1-4b] is_correct 变更时追加写入 PC 编辑判定记录
    // misjudgeType 由前端在 review_metadata.misjudgeType 传入（wrong→correct 时老师选的"误判类型"），
    // 透传到 judgements.metadata 用于事后分析"AI 判错样本归因"。
    const reviewMetadataIn = (review_metadata && typeof review_metadata === 'object') ? review_metadata : null
    const misjudgeType = reviewMetadataIn?.misjudgeType || null
    if (hasIsCorrect && oldIsCorrect !== isCorrectEffective) {
      // [问题4 修复 2026-09-01] PUT 改 is_correct 时必须走 settle 流程，
      // 否则 wrong_questions.status / questions.status 不同步——移动端只调 PUT
      // 不调 /rejudge，错题本永远不 mastered。finalizeRejudgeResult 内部按
      // (studentAnswer, answer, questionType, isCorrect) 算 fingerprint 做幂等，
      // 与 /rejudge 共用同一 settle 路径，错题本 + judgement + questions.status 一次同步。
      try {
        await finalizeRejudgeResult({
          question: { ...updatedQuestion, is_correct: isCorrectEffective },
          isCorrect: isCorrectEffective,
          oldIsCorrect,
          source: 'review_edit',
          // 老师手动改 is_correct = 人工判定（ground truth），按口径「人工标错直接入」，
          // 不受 AI 置信度闸约束。此前靠「confidenceMap 传 null」意外绕过闸，
          // 2026-09-11 闸改 fail-closed（未传 Map 会回读 DB 判定）后必须显式声明，
          // 否则老师改错的低置信题会被误挡在错题本外。
          manualOverride: true
        })
        // [P1-几何重绘] 老师改判错（旧判对/未定 → 新判错）→ 复活几何资产并重绘。
        // 重绘异步进行、失败只告警，绝不阻塞改判响应（幂等见 requeueGeometryRedrawOnRejudgeWrong）。
        // 只对 is_correct 明确变错触发；改成对/平移状态不花钱重绘。
        if (isCorrectEffective === false && updatedQuestion?.id && oldIsCorrect !== false) {
          requeueGeometryRedrawOnRejudgeWrong(updatedQuestion.id).catch(e =>
            console.warn(`[几何重绘·改判错] 异步调用异常: ${e.message.slice(0, 80)}`)
          )
        }
      } catch (settleErr) {
        console.error('[settle] review_edit finalizeRejudgeResult 失败:', settleErr.message)
      }
      createJudgement({
        questionId: id,
        // judgements.student_id 是 NOT NULL：漏传 = 每次 PC 改判审计必然 23502 失败，
        // 重试 3 次后被 .catch 吞掉（2026-10-15 r288 巡查实证：server.log 里同一晚
        // 9 条 failing row 全是 pc_edit，编辑字段 ["review_status","review_metadata"]）。
        // 取值与下方 manual_review 分支逐字同源。
        studentId: updatedQuestion.student_id || oldQuestion?.student_id || null,
        source: 'pc_edit',
        isCorrect: isCorrectEffective,
        metadata: { oldIsCorrect, editedFields: Object.keys(req.body).filter(k => k !== 'id'), misjudgeType }
      }).catch(e => console.error('[Shadow] judgements写入失败 (pc_edit):', e.message))
    }

    if (hasReviewStatus) {
      // 老师人工复核「标错」时强入错题本：即使 conf<0.8 当时 OCR 没入，现在也补入。
      // review_status='wrong_no_book' 是「明确不入」语义；其他值走原判定路径。
      if (review_status === 'wrong' && updatedQuestion.student_id) {
        const completeness = checkQuestionCompleteness(updatedQuestion)
        const hasAnswer = !!(updatedQuestion.answer && String(updatedQuestion.answer).trim())
        // 强入结果必须回传：过去失败只在 console 打日志，老师点了「错」以为已经入册，
        // 直到最后复核被门禁拦下才发现，还以为是系统重复提示。
        // wrong_book_sync 随响应一起返回（只读观测，不参与任何判定）。
        if (!hasAnswer) {
          updatedQuestion.wrong_book_sync = {
            status: 'skipped',
            reason: 'missing_answer',
            issues: completeness.issues,
            message: '缺少参考答案，未加入错题本'
          }
        } else if (!completeness.isComplete) {
          updatedQuestion.wrong_book_sync = {
            status: 'skipped',
            reason: 'incomplete',
            issues: completeness.issues,
            message: `题目元素不完整（${completeness.issues.join('、')}），未加入错题本`
          }
        } else {
          try {
            const added = await addWrongQuestions(
              updatedQuestion.student_id,
              [id],
              null,
              new Map([[id, updatedQuestion]]),
              { skipConfidence: true }
            )
            updatedQuestion.wrong_book_sync = {
              status: (added?.length || 0) > 0 ? 'added' : 'already_exists',
              reason: null,
              issues: [],
              message: (added?.length || 0) > 0 ? '' : '这道题已在错题本中'
            }
            // [P1-几何重绘] review_status='wrong' 强入错题本 → 复活几何资产重绘。
            // 覆盖「is_correct 未变但老师明确标错」的场景（如 AI 未判定 null → 老师标错入册）；
            // 若上层 review_edit 分支已触发过（is_correct 变 false），函数对 pending 幂等跳过，
            // 不会重复入队花钱。
            requeueGeometryRedrawOnRejudgeWrong(id).catch(e =>
              console.warn(`[几何重绘·标错强入册] q=${id.slice(0, 8)} 异常: ${e.message.slice(0, 80)}`)
            )
          } catch (e) {
            console.error(`[manual_review] 强入错题本失败 q=${id.slice(0,8)}:`, e.message)
            updatedQuestion.wrong_book_sync = {
              status: 'failed',
              reason: 'write_error',
              issues: [],
              message: '写入错题本失败，请稍后重试'
            }
          }
        }
      }
      // 复核点「正确」= AI 误判，学生本来没错 → 该题本不该入册，从错题本移除。
      // 复核点「排除」= 题目本身有问题（OCR 残段、重复题等）→ 从错题本移除。
      // 复核点「错误但不入册」= 老师明确否决入册 → 若历史上因低置信度已入册，一并撤回。
      // 严禁前端在此路径写 lifecycle_status='mastered'：掌握度只能由重练卷
      // finalizeGeneratedExamResults 状态机推进，绕开会造成"假掌握"（见 2026-09 reviewStore 修复）。
      if (
        (review_status === 'correct' || review_status === 'exclude' || review_status === 'wrong_no_book')
        && updatedQuestion.student_id
      ) {
        try {
          const del = await query(
            `DELETE FROM ${TABLES.WRONG_QUESTIONS} WHERE student_id = $1 AND question_id = $2`,
            [updatedQuestion.student_id, id]
          )
          if (del.rowCount > 0) {
            console.log(`[manual_review] 从错题本移除 q=${id.slice(0,8)} 原因=${review_status} 影响行=${del.rowCount}`)
          }
        } catch (e) {
          console.error(`[manual_review] 错题本移除失败 q=${id.slice(0,8)}:`, e.message)
        }
      }
      await createJudgement({
        questionId: id,
        studentId: updatedQuestion.student_id || oldQuestion?.student_id || null,
        source: 'manual_review',
        isCorrect: review_status === 'correct' ? true : review_status === 'exclude' ? null : false,
        metadata: {
          oldReviewStatus: oldQuestion?.review_status ?? null,
          reviewDecision: review_status,
          wrongBookAction: review_status === 'wrong_no_book' ? 'skip' : review_status === 'wrong' ? 'add' : null,
          ...(review_metadata && typeof review_metadata === 'object' ? review_metadata : {})
        }
      })
    }

    // ── 补全即补入（2026-09-24）────────────────────────────────────────────
    // 背景：P2 门禁分层把「系统侧缺项」的错题自动记成 review_status='wrong_no_book'
    // 以换取不拦卷（见 src/domain/wrongGateTier.js）。但 wrong_no_book 在
    // src/utils/reviewDecision.js 里是**终态**，落下后就被 needsWrongBookDecision
    // 永久排除，且没有任何「补全元素后自动补入」的机制 ⇒ 老师补完配图/答案，
    // 题永远进不了错题本，还一直被告知「补全后可到错题本重新加入」。
    // 实测近 14 天 8 道被卡（8/8 元素已完整、8/8 仍未入册）。
    //
    // 这里独立成段（不在 hasReviewStatus 块内）：老师补元素走的是
    // QuestionDetailPanel 的普通编辑保存（PUT answer / geometry_image_url /
    // options / question_type），不带 review_status，原路径完全不会碰错题本。
    //
    // 判据与红线全部收在 server/utils/wrongGateRequeue.js：
    //   wrong_no_book + 系统自动放行（skipReason=recognition_error 且 gateAuto=true）
    //   + 仍判错 + 不在册 + 元素完整 ⇒ 补入。
    // **老师手动点的「本次不加入」永远不会被拉回**（手动路径写不出 gateAuto）。
    // 置信度闸不跳过：低置信题返回 skipped，留老师拍板。
    // 只在 review_status='wrong_no_book' 时才查库，正常 PUT 零额外开销。
    if (updatedQuestion.review_status === 'wrong_no_book' && updatedQuestion.student_id) {
      try {
        updatedQuestion.gate_requeue = await requeueGateSkippedQuestion({
          question: updatedQuestion,
          logTag: 'PUT /api/questions 补全即补入'
        })
      } catch (e) {
        // 写库失败必须外露（铁律 #11）：静默失败会让老师以为补入成功
        console.error(`[gate_requeue] 补全即补入失败 q=${id.slice(0, 8)}:`, e.message)
        updatedQuestion.gate_requeue = {
          status: 'failed',
          code: 'write_error',
          reason: 'write_error',
          message: '自动加入错题本失败，请稍后重试',
          issues: []
        }
      }
    }

    // 给复核页带最新入册风险：老师补完配图/改完题干后，前端拿到这个字段
    // 即时把 ⚠ tag 消失，不需要重拉整个 task。
    // is_complete 列此刻还是旧值（fire-and-forget 重算在 res.json 之后），
    // 所以基于"题干/选项/参考答案/配图"现算一次，保证响应反映补图后的真实状态。
    // 只覆盖响应里的副本，落库列由下面的 syncQuestionCompletenessQuietly 统一回写——
    // 历史 bug：这里一旦把 updatedQuestion.is_complete 改成新值，后面的
    // `isComplete !== updatedQuestion.is_complete` 就成了新值比新值，恒等，
    // UPDATE 永远不执行，缓存列再也追不上真值。
    try {
      const { isComplete: liveIsComplete } = checkQuestionCompleteness(updatedQuestion)
      updatedQuestion.is_complete = liveIsComplete
      const { rows: inWqRows } = await query(
        `SELECT EXISTS (SELECT 1 FROM ${TABLES.WRONG_QUESTIONS} WHERE question_id = $1) AS in_wq`,
        [id]
      )
      const CONF_THRESHOLD = parseFloat(process.env.CONFIDENCE_THRESHOLD) || 0.8
      updatedQuestion.wrong_book_risks = computeWrongBookRisks(
        updatedQuestion,
        inWqRows[0]?.in_wq === true,
        CONF_THRESHOLD
      )
    } catch (e) {
      console.error(`[wrong_book_risks] 计算失败 q=${id.slice(0,8)}:`, e.message)
    }

    res.json({ success: true, question: updatedQuestion })

    // 回写落库列（非阻塞，失败只记日志）：缓存列必须追上动态真值，
    // 否则 GET 错题列表 / 周报 / 讲义按 `is_complete = TRUE` 过滤时会继续漏掉这题。
    syncQuestionCompletenessQuietly([id], `PUT /api/questions q=${id}`)
  } catch (error) {
    console.error('更新题目失败:', error)
    res.status(500).json({ error: error.message })
  }
})

// 上传一张「参考答案图片」→ 视觉模型识别 → 返回 {answer, analysis}，不写库。
// 仅在 PC 批改工作台「编辑参考答案」时使用：老师截图/拍照后一键 OCR 填进 textarea，
// 避免手敲 \frac、\sqrt 等 KaTeX 命令。识别后前端会弹窗预览让老师确认再覆盖。
app.post('/api/questions/:id/recognize-answer', upload.single('image'), async (req, res) => {
  const _t0 = Date.now()
  try {
    console.log(`[recognize-answer] q=${req.params.id?.slice(0, 8)} 收到识别请求（${(req.file?.buffer?.length || 0)}B）`)
    const { id } = req.params
    if (!req.file || !req.file.buffer || req.file.buffer.length === 0) {
      return res.status(400).json({ ok: false, error: '未收到图片' })
    }
    const { rows } = await query(
      `SELECT id FROM ${TABLES.QUESTIONS} WHERE id = $1 AND deleted_at IS NULL`,
      [id]
    )
    if (rows.length === 0) {
      return res.status(404).json({ ok: false, error: '题目不存在' })
    }
    const { fixedBuffer } = await fixFileIfNeeded(
      req.file.buffer,
      req.file.originalname || 'answer.jpg'
    )
    const result = await recognizeAnswerImage(fixedBuffer, 'image/jpeg')
    console.log(`[recognize-answer] q=${req.params.id?.slice(0, 8)} 成功 ${Date.now() - _t0}ms`)
    res.json({ ok: true, answer: result.answer, analysis: result.analysis })
  } catch (error) {
    console.error(`[recognize-answer] q=${req.params.id?.slice(0, 8)} 失败 ${Date.now() - _t0}ms:`, error.message)
    res.status(500).json({ ok: false, error: error.message || '识别失败' })
  }
})

// 上传一张「单题区域裁剪图」→ 视觉模型重识别题干/选项/答案 → 返回结构化元素，**不写库**。
// 用于 PC 批改工作台「重新识别本题」：整页 OCR 漏识别选择题选项（options 为空）时，
// 老师按 block_coordinates 框选该题区域重新识别，补全后即可通过完整性门禁进入错题本。
// 与 recognize-answer 一致：只返回结果，由前端预览确认后再走 PUT /api/questions/:id 落库。
app.post('/api/questions/:id/recognize-question', upload.single('image'), async (req, res) => {
  const _t0 = Date.now()
  try {
    console.log(`[recognize-question] q=${req.params.id?.slice(0, 8)} 收到识别请求（${(req.file?.buffer?.length || 0)}B）`)
    const { id } = req.params
    if (!req.file || !req.file.buffer || req.file.buffer.length === 0) {
      return res.status(400).json({ ok: false, error: '未收到图片' })
    }
    const { rows } = await query(
      `SELECT id FROM ${TABLES.QUESTIONS} WHERE id = $1 AND deleted_at IS NULL`,
      [id]
    )
    if (rows.length === 0) {
      return res.status(404).json({ ok: false, error: '题目不存在' })
    }
    const { fixedBuffer } = await fixFileIfNeeded(
      req.file.buffer,
      req.file.originalname || 'question.jpg'
    )
    const result = await recognizeQuestionImage(fixedBuffer, 'image/jpeg')
    console.log(`[recognize-question] q=${req.params.id?.slice(0, 8)} 成功 ${Date.now() - _t0}ms`)
    res.json({
      ok: true,
      content: result.content,
      options: result.options,
      answer: result.answer,
      analysis: result.analysis,
      question_type: result.question_type
    })
  } catch (error) {
    console.error(`[recognize-question] q=${req.params.id?.slice(0, 8)} 失败 ${Date.now() - _t0}ms:`, error.message)
    res.status(500).json({ ok: false, error: error.message || '识别失败' })
  }
})

// ─────────────────────────────────────────────
// 重批改（重新判定 is_correct）
// ─────────────────────────────────────────────
app.post('/api/questions/:id/rejudge', async (req, res) => {
  try {
    const { id } = req.params

    // [2026-11-06 报障修复] 重判不只改 is_correct：finalizeRejudgeResult 判对时会
    // 解除 review_status='wrong'/'wrong_no_book'，并同步 status / confidence。
    // 旧响应只回 is_correct，前端只同步这一列 ⇒ 库里人工错标已清、页面仍挂着
    // 「错误，本次不入册」+ 红 X「已复核-AI翻案」（数学堂堂清04 #6 实证）。
    // 这里以**写库之后**的真实行回一份判定快照，前端按共享补丁整体覆盖，
    // 禁止前端自行推断「判对了就该清标记」（那会把后端的 manualOverride 口径抄第二遍）。
    const loadJudgementSnapshot = async () => {
      const { rows } = await query(
        `SELECT id, is_correct, status, review_status, confidence
           FROM ${TABLES.QUESTIONS} WHERE id = $1`,
        [id]
      )
      return rows[0] || null
    }

    const { rows } = await query(
      `SELECT id, student_id, student_answer, answer, question_type, is_correct,
              content, parent_stem, geometry_image_url, options, answer_source
       FROM ${TABLES.QUESTIONS} WHERE id = $1 AND deleted_at IS NULL`,
      [id]
    )
    if (rows.length === 0) return res.status(404).json({ error: '题目不存在' })

    const q = rows[0]
    const { student_answer, answer, question_type, student_id, is_correct: oldIsCorrect } = q

    // Re-judge using pure logic (no AI)
    const { isCorrect } = judgeAnswer(student_answer, answer, question_type, q.options, { stem: q.content })

    if (student_id) {
      const settlement = await finalizeRejudgeResult({
        question: q,
        isCorrect,
        oldIsCorrect,
        // 该端点由 PC 复核页「保存」触发（QuestionDetailPanel 教师操作）→ 人工判定，
        // 按口径不受 AI 置信度闸约束。理由同上方 review_edit 分支。
        manualOverride: true
      })
      // [P1-几何重绘] 重判变为「错」→ 复活几何资产并重绘（异步，失败只告警）。
      if (isCorrect === false && q?.id && oldIsCorrect !== false) {
        requeueGeometryRedrawOnRejudgeWrong(q.id).catch(e =>
          console.warn(`[几何重绘·重判错] 异步调用异常: ${e.message.slice(0, 80)}`)
        )
      }
      return res.json({
        success: true,
        is_correct: isCorrect,
        question: await loadJudgementSnapshot(),
        idempotent: settlement.skipped
      })
    }

    // Update is_correct in questions table（status 同步翻，理由同 finalizeRejudgeResult）
    await query(
      `UPDATE ${TABLES.QUESTIONS}
       SET is_correct = $1,
           status = CASE
             WHEN status = 'mastered' THEN status
             WHEN $1 IS FALSE THEN 'wrong'
             WHEN status = 'wrong' THEN 'pending'
             ELSE status END,
           updated_at = NOW()
       WHERE id = $2`,
      [isCorrect, id]
    )

    // Write judgement record
    createJudgement({
      questionId: id,
      studentId: student_id,
      source: 'pc_rejudge',
      isCorrect,
      answer,
      studentAnswer: student_answer,
      metadata: { oldIsCorrect, questionType: question_type }
    }).catch(e => console.error('[Shadow] judgements写入失败 (pc_rejudge):', e.message))

    res.json({ success: true, is_correct: isCorrect, question: await loadJudgementSnapshot() })
  } catch (error) {
    console.error('重批改失败:', error)
    res.status(500).json({ error: error.message })
  }
})

// ── 「AI 重解析」在途登记表（2026-10-10）────────────────────────────────────
// 要解决的问题（负责人实测反馈）：「点了重解析，一离开这个页面它就停了。」
//
// 实测结论（两个都不成立的假设先排除）：
//   · 服务端**不会**因客户端断开而停 —— Express 处理器在客户端断连后照样跑完并写库
//     （用最小复现脚本验证：curl -m 2 主动断开，8s 后 handler 仍执行到底）。
//   · 页面内 SPA 路由切换**不会**中断在途 fetch（真浏览器实测：切走再回来按钮仍在
//     「AI 计算中 Ns…」）。
//   ⇒ 真正丢的是**结果反馈**：整页重载 / 关标签页 / WebView 挂起之后，Pinia store 里
//     的在途状态被清空，按钮退回「AI 重解析」；后端算完写库了也没人告诉老师，
//     看着就像「停了」。
//
// 修法：服务端把这次重算的**下场**（running / done / failed）记在一张进程内小表里，
// 前端离开页面时把「哪道题在算」落 localStorage，回来先查这张表 → 续上「计算中」
// 或直接给出结论。
// ⚠️ 只记录状态、不参与判定；进程重启即清空（前端查到 null 就退回普通按钮）。
const RECOMPUTE_JOBS = new Map() // questionId -> { status, startedAt, finishedAt, httpStatus }
const RECOMPUTE_JOB_TTL_MS = 60 * 60 * 1000
const pruneRecomputeJobs = () => {
  const now = Date.now()
  for (const [k, v] of RECOMPUTE_JOBS) {
    if (now - (v.finishedAt || v.startedAt || 0) > RECOMPUTE_JOB_TTL_MS) RECOMPUTE_JOBS.delete(k)
  }
}

// 教师工作台「AI 重解析」按钮（2026-09-23 临时功能）：
// 老师在批改页遇到参考答案缺失时手动触发，调答案引擎重算这一题的标准答案并写库。
// 默认仅在现有 answer 为空时写入，避免无脑覆盖老师已经填好的答案；force=true 时强制覆盖。
// 写库后用新的 answer 重判对错（judgeAnswer），并触发 finalizeRejudgeResult 走错题本/掌握度。
// 2026-12-10：核心（读题→答案库直查→预判闸→严格通道链求解→写库→结算→审计）已抽到
// services/recomputeAnswerCore.js#recomputeQuestionAnswer，与后台自动补扫共用同一实现；
// 本端点只保留三件事：DEADLINE 兜底、RECOMPUTE_JOBS 登记、outcome → HTTP 映射，
// 每个 outcome 的状态码与文案与抽取前逐项一致。
app.post('/api/questions/:id/recompute-answer', async (req, res) => {
  // 应用层总超时（2026-09-23 实测补充）：Neon 连接被中间设备静默断开时，
  // pg 的 query 会在已建连接上无限等待（connectionTimeoutMillis 只管建连，管不到
  // 已建连接上的查询），实测同一条请求出现过 60s 无任何响应。这里给整条链路
  // 兜一个上限，到点返回明确文案，老师不用对着转圈猜。
  // 2026-09-24 接入带图题视觉求解后上调 180s → 210s：视觉单级 150s + 读题/写库/结算
  // 往返需更多余量（前端 apiService timeout 必须严格大于本值，见 src/services/apiService.js）。
  // 单次引擎调用超时 / 视觉预算 / 通道链 / 禁用模型名单在 recomputeAnswerCore 模块级
  // 共享常量（RECOMPUTE_CHAIN 等）里，完整依据注释在彼处。
  const DEADLINE_MS = 210_000
  let finished = false
  const deadlineTimer = setTimeout(() => {
    if (finished) return
    finished = true
    console.error(`[AI 重解析] 超时 ${DEADLINE_MS / 1000}s 未完成 q=${req.params?.id}`)
    if (!res.headersSent) {
      res.status(503).json({
        error: 'timeout',
        message: `重算超过 ${DEADLINE_MS / 1000} 秒仍未完成（数据库或答案引擎响应过慢），请稍后重试或人工填写答案`
      })
    }
  }, DEADLINE_MS)
  const done = (fn) => {
    if (finished) return
    finished = true
    clearTimeout(deadlineTimer)
    fn()
  }
  try {
    const { id } = req.params
    const { force = false } = req.body || {}

    // 登记本次重算（见 RECOMPUTE_JOBS 注释）：页面被整页重载/关闭后，前端靠这张表
    // 续上「计算中」或拿到结论。res 'finish' 是**唯一**收口点，不必在每个 return
    // 分支里各写一遍 —— 少写一处就是一个永远停在 running 的假状态。
    pruneRecomputeJobs()
    RECOMPUTE_JOBS.set(id, { status: 'running', startedAt: Date.now() })
    res.on('finish', () => {
      const cur = RECOMPUTE_JOBS.get(id)
      if (!cur || cur.status !== 'running') return
      RECOMPUTE_JOBS.set(id, {
        status: res.statusCode >= 200 && res.statusCode < 300 ? 'done' : 'failed',
        startedAt: cur.startedAt,
        finishedAt: Date.now(),
        httpStatus: res.statusCode
      })
    })

    // shouldAbort 把 DEADLINE 注入核心：引擎超时后才返回时核心放弃写库
    // （outcome='aborted'），与原实现「响应已发出就不再动库」一致。
    const r = await recomputeQuestionAnswer(id, { force, origin: 'pc', shouldAbort: () => finished })

    switch (r.outcome) {
      case 'not-found':
        return done(() => res.status(404).json({ error: '题目不存在' }))
      case 'already-has-answer':
        // 答案非空且未要求 force：拒绝覆盖老师已填的答案，避免误操作。
        return done(() => res.status(409).json({
          error: 'already-has-answer',
          message: `此题已有参考答案（${String(r.existingAnswer || '').slice(0, 40)}），刷新页面即可看到`,
          existing_answer: r.existingAnswer
        }))
      case 'blocked-model':
        return done(() => res.status(500).json({
          error: 'blocked-model-config',
          message: `重解析通道链配置了禁用的模型「${r.model}」：该模型实测可判正确率仅 33%，禁止用于解析答案`
        }))
      case 'answered-bank':
        return done(() => res.json({
          answer: r.answer,
          is_correct: r.isCorrect,
          engine: 'worksheet_answer_bank',
          source: 'worksheet',
          unit: r.unit
        }))
      case 'figure-missing':
        return done(() => res.status(400).json({
          error: 'figure-missing',
          message: '这道题的题干要求配图，但系统没有采集到配图，AI 只读文字题干无法作答。请先补上配图（或人工填写答案），补图后可直接重算',
          reason: MISSING_FIGURE_SKIP_REASON,
          has_figure: false
        }))
      case 'construction':
        return done(() => res.status(400).json({
          error: 'ai-declined',
          message: '这道题是作图题，答案是画在图中的图形、没有可核对的文字解答，因此不走视觉重算。请人工判定（重复重算不会有结果）',
          reason: 'construction-manual',
          has_figure: true
        }))
      case 'empty-content':
        return done(() => res.status(400).json({
          error: 'empty-question-content',
          message: '这道题的题干内容为空，AI 无法计算答案，请先补齐题干或人工填写答案'
        }))
      case 'figure-unusable':
        return done(() => res.status(400).json({
          error: 'figure-unusable',
          message: `这道题的题干要求看图作答，但配图不可用（${r.figureError}）。请重新补一张清晰的配图（或人工填写答案），补图后可直接重算`,
          reason: 'figure-unusable',
          has_figure: r.hasFigure
        }))
      case 'ai-declined':
        return done(() => res.status(400).json({
          error: 'ai-declined',
          message: r.hasFigure
            ? '这道题带配图，已走视觉读图求解仍拿不到可信答案（可能图不清晰、条件不足或需人工判读）。这是终态，重复重算不会有结果，请人工填写'
            : 'AI 判断这道题无法给出确定的标准答案（可能缺少配图或条件不足）。这是终态，重复重算不会有结果，请人工填写答案',
          engine: r.engine,
          reason: r.reason,
          has_figure: r.hasFigure
        }))
      case 'engine-unavailable':
        return done(() => res.status(503).json({
          error: 'primary-model-unavailable',
          message: `答案引擎（${RECOMPUTE_CHAIN.map(c => `${c.vendor}:${c.model}`).join(' → ')}）这次都没能给出答案。为保证参考答案准确，系统不会用实测不合格的模型顶替，请稍后再试或人工填写`,
          engine: r.engine,
          source: r.source,
          reason: r.reason
        }))
      case 'aborted':
        // 兜底 timer 已先行回 503；与原实现一致，此处直接返回、不再动 res。
        return
      case 'answered':
        return done(() => res.json({
          success: true,
          answer: r.answer,
          analysis: r.analysis,
          engine: r.engine,
          // 主模型不可用时为 true：前端据此把绿色「完成」降级成黄色提示，提醒老师核一遍。
          degraded: r.degraded,
          is_correct: r.isCorrect
        }))
      default:
        return done(() => res.status(500).json({ error: `未知重算结果: ${r.outcome}` }))
    }
  } catch (error) {
    // 数据库不可用与「引擎算不出来」是两回事，分开报，老师才知道该等还是该手填。
    // 2026-09-23 实测：Neon(新加坡) 连接不稳时 query 抛
    // "Connection terminated due to connection timeout"，原实现统一 500 + 原始英文
    // 文案，前端只能显示 "Internal Server Error"，无法归因。
    const msg = String(error?.message || error || '')
    const isDbDown = /connection terminated|timeout exceeded when trying to connect|ECONNRESET|ETIMEDOUT|ECONNREFUSED|terminating connection/i.test(msg)
    if (isDbDown) {
      console.error(`[AI 重解析] 数据库不可用 q=${req.params?.id}:`, msg)
      return done(() => res.status(503).json({
        error: 'db-unavailable',
        message: '数据库暂时连不上（不是 AI 的问题），请稍后重试；若持续失败请人工填写答案'
      }))
    }
    console.error('AI 重算失败:', error)
    done(() => res.status(500).json({ error: msg || '服务器内部错误' }))
  }
})

// 题干行「解析」按钮的按需补全（2026-10-15 方案 A，负责人拍板）：
// 题库大量练习册/答案库管线的题只有参考答案、没有解析 —— 答案库表（worksheet_answers /
// resource_answers）本就没有 analysis 列，批改管线为省额度刻意跳过引擎。旧口径
// 「无解析就不渲染按钮」（AnalysisSource 的 hasUsableAnalysis 判据）让按钮时有时无，
// 老师误以为这道题「不该有解析」。现在按钮恒亮：点开时若库里没有可用解析，现场调
// 引擎把题解一遍并落库。
//
// 【参考答案联动（2026-11-06）】老师点「解析」后，参考答案必须同步，不能再逼他
// 走一遍「AI 重解析」才能批改对错。两条路径共用端点内唯一实现 syncReferenceAnswer：
//   ① 库里没有解析 → 引擎现解，解析落库后把引擎答案写进 answer 并重判结算；
//   ② 库里已有解析但 answer 为空 → 不烧引擎，直接从解析文本抽答案反填（带三道闸）。
// 已有答案且与强模型解不符时沿用 11-04 的自动对齐口径（写答案 + 重判 + 审计），
// 响应带 answer_mismatch，前端明确提示"已替换"，最终裁决权仍在老师。
// ⚠️ 写答案前必须把 student_answer / is_correct 等字段一次读全：11-04 的版本只 SELECT
//    answer/analysis 却拿 q.student_answer 去判等 ⇒ 恒为 undefined，等于拿"没有学生答案"
//    重判一次并可能写进错题本。口径与 recompute-answer 保持一致。
// 已有可用解析（非空且非「AI重批生成 YYYY-MM-DD」占位串，判据与前端
// src/utils/reviewDecision.hasUsableAnalysis 同口径）→ 秒回不烧引擎；占位串视为
// 无解析，点开重新生成正好覆盖修复（0922 重批脚本的历史缺陷，全库 210 条）。
app.post('/api/questions/:id/ensure-analysis', async (req, res) => {
  // 与 recompute-answer 同预算（视觉单级 150s / 纯文字两级 175s + DB 往返 ≤ 210s）。
  // 前端 ensureQuestionAnalysis 的 timeout 必须严格大于本值，改这里必须同步改前端。
  const DEADLINE_MS = 210_000
  let finished = false
  const deadlineTimer = setTimeout(() => {
    if (finished) return
    finished = true
    console.error(`[解析补全] 超时 ${DEADLINE_MS / 1000}s 未完成 q=${req.params?.id}`)
    if (!res.headersSent) {
      res.status(503).json({
        error: 'timeout',
        message: `生成解析超过 ${DEADLINE_MS / 1000} 秒仍未完成（答案引擎响应过慢），请稍后重试`
      })
    }
  }, DEADLINE_MS)
  const done = (fn) => {
    if (finished) return
    finished = true
    clearTimeout(deadlineTimer)
    fn()
  }
  try {
    const { id } = req.params

    // SELECT 必须与 recompute-answer 同款齐全：11-04 的自动对齐分支只查 answer/analysis，
    // 却拿 q.student_answer / q.is_correct 去判等与结算 ⇒ 恒为 undefined，等于用「没有
    // 学生答案」重判一次并写进错题本。判等、结算、完整性检查所需字段一次读全。
    const { rows } = await query(
      `SELECT id, task_id, student_id, student_answer, answer, analysis, question_type,
              content, parent_stem, options, answer_source, ai_answer, is_correct,
              confidence, review_status, geometry_image_url
       FROM ${TABLES.QUESTIONS} WHERE id = $1 AND deleted_at IS NULL`,
      [id]
    )
    if (rows.length === 0) return done(() => res.status(404).json({ error: '题目不存在' }))
    const q = rows[0]
    const storedAnswer = String(q.answer || '').trim()
    const options = Array.isArray(q.options) ? q.options : []

    // 两个答案是否等价：字面相同，或都是可解析数值且数值相同（"8" 与 "8.0"）。
    const answersAgree = (a, b) => {
      const x = String(a ?? '').trim()
      const y = String(b ?? '').trim()
      if (!x || !y) return false
      if (x === y) return true
      return Number.isFinite(parseFloat(x)) && Number.isFinite(parseFloat(y))
        && parseFloat(x) === parseFloat(y)
    }

    // 【唯一写参考答案实现】引擎新解 / 已有解析反填两条路径都走这里，口径与
    // recompute-answer 一致：写答案 + 清异常标注 + 重判结算 + 判题审计。
    // manualOverride 必须为 false —— 这是 AI 自动补答案，不得推翻老师已下的人工结论
    //（gradingFinalizer 的 review_status 复位只认人工触发）。
    const syncReferenceAnswer = async ({ answer, analysisText, sourceTag }) => {
      const nextAnswer = String(answer || '').trim()
      if (!nextAnswer) return null
      await query(
        `UPDATE ${TABLES.QUESTIONS}
            SET answer = $1, ai_answer = $1,
                answer_exception = FALSE, answer_exception_reason = NULL,
                ai_answer_risk_reason = NULL, updated_at = NOW()
          WHERE id = $2 AND deleted_at IS NULL`,
        [nextAnswer, q.id]
      )
      const { isCorrect } = judgeAnswer(q.student_answer, nextAnswer, q.question_type, q.options, { stem: q.content })
      if (q.student_id) {
        // 结算失败不能吞掉「答案已写库」这个主结果（口径同 recompute-answer）。
        try {
          await finalizeRejudgeResult({
            question: { ...q, answer: nextAnswer, analysis: analysisText },
            isCorrect,
            oldIsCorrect: q.is_correct,
            source: sourceTag,
            manualOverride: false
          })
        } catch (settleErr) {
          console.error(`[解析补全] 参考答案已写库但结算失败 q=${q.id}:`, settleErr.message)
        }
      } else {
        await query(
          `UPDATE ${TABLES.QUESTIONS} SET is_correct = $1, updated_at = NOW() WHERE id = $2`,
          [isCorrect, q.id]
        )
      }
      createJudgement({
        questionId: q.id,
        studentId: q.student_id,
        source: sourceTag,
        isCorrect,
        answer: nextAnswer,
        studentAnswer: q.student_answer,
        metadata: { origin: sourceTag, fromAnalysisSync: true }
      }).catch(e => console.error('[Shadow] judgements写入失败 (解析补全):', e.message))
      console.log(`[解析补全] 参考答案「${storedAnswer || '(空)'}」→「${nextAnswer}」q=${String(q.id).slice(0, 8)} source=${sourceTag}`)
      return { answer: nextAnswer, is_correct: isCorrect }
    }

    // 【已有解析反填】不烧引擎：解析末尾常写着「答案为 8 − √19」，参考答案却是空的
    //（历史上被缺图预判闸 / 验算闸清空）。此时点「解析」应当就地补齐，而不是让老师
    // 再走一遍「AI 重解析」。抽取必须过与回填脚本 / worker 主链路相同的闸，宁可不填
    // 也不填错：归一化 → AI 占位串 → 叙述残句 → 客观题数值验算。
    const extractAnswerFromExistingAnalysis = (question, analysisText) => {
      const raw = extractAnswerFromAnalysis('', analysisText, options)
      const candidate = String(normalizeGeneratedAnswer(
        { question_type: question.question_type, options }, raw || ''
      ) || '').trim()
      if (!candidate) return null
      if (!validateAIAnswer(candidate, analysisText, { questionType: question.question_type, content: question.content }).isValid) return null
      if (isNarrativeAnswer(candidate)) return null
      if (['choice', 'fill', 'judge'].includes(question.question_type) && /[0-9]/.test(candidate)) {
        const content = [question.parent_stem, question.content]
          .filter(s => s && String(s).trim()).join('\n')
        try {
          const v = validateArithmeticAnswer(content, candidate)
          if (v && v.applicable && !v.isValid) return null
        } catch { /* 验算器异常时保守放行，与回填脚本同口径 */ }
      }
      return candidate
    }

    const existingAnalysis = String(q.analysis || '').trim()
    const existingIsUsable = existingAnalysis.length > 0
      && !/^AI重批生成\s*\d{4}-\d{2}-\d{2}$/.test(existingAnalysis)
    if (existingIsUsable) {
      if (!storedAnswer) {
        const extracted = extractAnswerFromExistingAnalysis(q, existingAnalysis)
        if (extracted) {
          const synced = await syncReferenceAnswer({
            answer: extracted,
            analysisText: existingAnalysis,
            sourceTag: 'pc_ensure_analysis_from_text'
          })
          if (synced) {
            return done(() => res.json({
              success: true, analysis: existingAnalysis, generated: false,
              answer: synced.answer, answer_synced: true, answer_sync_source: 'analysis',
              is_correct: synced.is_correct, answer_mismatch: false,
              engine_answer: extracted, existing_answer: null
            }))
          }
        }
      }
      return done(() => res.json({
        success: true, analysis: existingAnalysis, generated: false,
        answer: storedAnswer || null, answer_synced: false, answer_mismatch: false,
        engine_answer: null, existing_answer: storedAnswer || null
      }))
    }

    // 与 worker.js 批改链路 / recompute-answer 逐字同构：parent_stem + content + options
    //（缺其中任一项都会被引擎判为缺条件 → 永远解不出）。
    const content = [q.parent_stem, q.content].filter(s => s && String(s).trim()).join('\n')
    const fullContent = options.length > 0
      ? `${content}\n选项：${formatOptionsForPrompt(options)}`
      : content
    if (!content || !content.trim()) {
      return done(() => res.status(400).json({
        error: 'empty-question-content',
        message: '这道题的题干内容为空，AI 无法生成解析，请先补齐题干'
      }))
    }

    // 硬闸与预判闸全部与 recompute-answer 同口径（同一件事只准一个实现）：
    // 禁用模型名单 / 缺配图闸 / 作图题闸。闸的完整依据见 recompute-answer 内注释。
    for (const ch of RECOMPUTE_CHAIN) {
      if (RECOMPUTE_BLOCKED_MODELS.includes(ch.model)) {
        console.error(`[解析补全] 通道链配置了禁用模型 ${ch.model}，拒绝执行`)
        return done(() => res.status(500).json({
          error: 'blocked-model-config',
          message: `解析通道链配置了禁用的模型「${ch.model}」，拒绝执行，请检查服务端配置`
        }))
      }
    }
    if (isFigurePreflightSkipEnabled() && hasFigureReference(q) &&
        !(q.geometry_image_url && String(q.geometry_image_url).trim())) {
      return done(() => res.status(400).json({
        error: 'figure-missing',
        message: '这道题的题干要求配图，但系统没有采集到配图，AI 只读文字题干无法写出解析。请先补上配图后重试',
        has_figure: false
      }))
    }
    const hasFigure = !!(q.geometry_image_url && String(q.geometry_image_url).trim())
    // 与 recompute-answer 同口径选链：带图只留视觉通道、配额耗尽的供应商跳过
    // （2026-12-10 Bailian 月度额度耗尽事故，见 recomputeAnswerCore 通道链注释）。
    const solveChain = planRecomputeChain(hasFigure)
    if (hasFigure && isConstructionQuestion(q)) {
      return done(() => res.status(400).json({
        error: 'ai-declined',
        message: '这道题是作图题，答案是画在图中的图形，AI 写不出可核对的文字解析。请参考原卷图自行讲解',
        reason: 'construction-manual',
        has_figure: true
      }))
    }

    // 引擎求解：与 recompute-answer 逐字同口径（strictPrimary 不降级、逐级让位、
    // validateAIAnswer 拦「AI 自述不会」）。解析必须跟着一道**真解出来**的题走 ——
    // 「待人工补充」配的解析是废话，落库只会骗老师；analysis 为空的产出同样不收。
    let result = null
    let solvedAnswer = ''
    let rejectReason = null
    let figureUnusableReason = null
    const chainStartedAt = Date.now()
    for (const ch of solveChain) {
      if (finished) break // 已经超时了，别再烧额度
      const remainingMs = RECOMPUTE_CHAIN_BUDGET_MS - (Date.now() - chainStartedAt)
      if (remainingMs < 20_000) break
      const channelTimeoutMs = Math.min(
        hasFigure ? RECOMPUTE_VISION_TIMEOUT_MS : ch.timeoutMs, remainingMs)
      const r = await generateAnswerForQuestion(fullContent, 0, hasFigure ? {
        // 带图：视觉单级、不降级（同 recompute-answer）
        imageUrl: q.geometry_image_url,
        visionVendorChain: [{ vendor: ch.vendor, model: ch.model }],
        timeoutMs: channelTimeoutMs,
        maxRetries: 0,
        // ⚠️ 与 recomputeAnswerCore 逐字同口径：引擎内部「配图下载失败 → 回退
        //    纯文字」时，文字分支读的就是下面三个字段。不传 ⇒ 回退丢掉「严格
        //    单通道」纪律，改跑默认引擎全链（每级最长 150s），必然撞穿 210s
        //    总兜底（2026-10-30 q=32c286f1 实测，见 recomputeAnswerCore 注释）。
        vendorOverride: ch.vendor,
        modelOverride: ch.model,
        strictPrimary: true,
        // 题干明示引图的题，图不可用 ⇒ 引擎内快速失败、不再烧文字链（同缺配图预判闸口径）
        figureRequired: isFigurePreflightSkipEnabled() && hasFigureReference(q),
        choiceOptions: options, questionType: q.question_type
      } : {
        vendorOverride: ch.vendor,
        modelOverride: ch.model,
        strictPrimary: true,
        timeoutMs: channelTimeoutMs,
        maxRetries: 0,
        choiceOptions: options, questionType: q.question_type
      })
      result = r
      // 题干为空是终态：换哪个模型都一样，别再往下试第二级。
      if (r.source === 'empty-input') break
      // 题干明示引图但配图不可用（下载失败/分辨率过小）：换哪个模型都同样无图可读，
      // 终态（与 recomputeAnswerCore 同口径，落点映射见下方 figure-unusable 400）。
      if (r.source === 'figure-unusable') { figureUnusableReason = r.figureError; break }
      const rawAnswer = extractAnswerFromAnalysis(r.answer || '', r.analysis || '', options)
      const normalized = normalizeGeneratedAnswer({ question_type: q.question_type, options }, rawAnswer || '')
      const check = normalized && normalized.trim()
        ? validateAIAnswer(normalized, r.analysis || '', { questionType: q.question_type, content: q.content })
        : { isValid: false, reason: '答案为空' }
      const analysisText = String(r.analysis || '').trim()
      if (check.isValid && analysisText) {
        solvedAnswer = normalized
        break
      }
      rejectReason = check.reason || (analysisText ? null : '引擎未返回解析文本')
      console.warn(`[解析补全] ${ch.vendor}:${ch.model} 产出不可用（${rejectReason || '未知原因'}），让位给下一通道`)
    }

    if (!solvedAnswer || !(result?.analysis && String(result.analysis).trim())) {
      if (result?.source === 'empty-input') {
        return done(() => res.status(400).json({
          error: 'empty-question-content',
          message: '这道题的题干内容为空，AI 无法生成解析，请先补齐题干'
        }))
      }
      // 与 recompute-answer 的 figure-unusable 映射同口径：400 + 可行动文案，
      // 不是引擎忙（503）——无图可读重试多少次都一样，别让老师白等。
      if (figureUnusableReason) {
        return done(() => res.status(400).json({
          error: 'figure-unusable',
          message: `这道题的题干要求看图作答，但配图不可用（${figureUnusableReason}）。请重新补一张清晰的配图（或人工填写答案），补图后可直接重试`,
          reason: 'figure-unusable',
          has_figure: hasFigure
        }))
      }
      if (rejectReason === 'AI标记需要人工补充') {
        return done(() => res.status(400).json({
          error: 'ai-declined',
          message: hasFigure
            ? '这道题带配图，已走视觉读图求解仍无法写出可信解析（可能图不清晰或条件不足）。请参考原卷图自行讲解'
            : 'AI 判断这道题无法给出确定的解答（可能缺少配图或条件不足），因此没有可写的解析。这是终态，重复点击不会有结果',
          engine: result?.engine,
          reason: rejectReason
        }))
      }
      return done(() => res.status(503).json({
        error: 'primary-model-unavailable',
        message: `答案引擎（${RECOMPUTE_CHAIN.map(c => `${c.vendor}:${c.model}`).join(' → ')}）这次都没能给出可信解析，请稍后重试`,
        engine: result?.engine,
        reason: rejectReason
      }))
    }

    // 超时后不能再写库（与 recompute-answer 同款防护）：兜底 timer 只负责先回 503，
    // 中断不了在途引擎调用；响应发出后返回的结果没人认领，直接放弃。
    if (finished) {
      console.warn(`[解析补全] 引擎在超时后才返回，放弃写库 q=${id}`)
      return
    }

    // 这一句只写 analysis。参考答案 / 判题结论一律交给上面的
    // syncReferenceAnswer 唯一实现，避免两条路径各写一份结算逻辑。
    await query(
      `UPDATE ${TABLES.QUESTIONS}
          SET analysis = $1, updated_at = NOW()
        WHERE id = $2 AND deleted_at IS NULL`,
      [String(result.analysis), id]
    )

    const engineAnswer = String(solvedAnswer || '').trim()
    const agree = answersAgree(storedAnswer, engineAnswer)
    // ① 参考答案为空 → 直接补齐：老师点一次「解析」就能接着批改对错，
    //    不必再走「AI 重解析」（2026-11-06 需求）。
    // ② 已有答案但与强模型解不符 → 沿用 11-04 自动对齐口径（写答案 + 重判结算），
    //    响应带 answer_mismatch，前端明确告知「已替换」，最终裁决权仍在老师。
    const synced = engineAnswer && !agree
      ? await syncReferenceAnswer({
          answer: engineAnswer,
          analysisText: String(result.analysis),
          sourceTag: 'pc_ensure_analysis_sync'
        })
      : null

    console.log(`[解析补全] q=${String(id).slice(0, 8)} 解析已落库（engine=${result.engine}${synced ? `，参考答案已同步为「${synced.answer}」` : agree ? '，参考答案与引擎一致' : '，未改动参考答案'}）`)

    done(() => res.json({
      success: true,
      analysis: String(result.analysis),
      generated: true,
      engine: result.engine,
      answer_mismatch: !!(storedAnswer && !agree),
      engine_answer: engineAnswer,
      existing_answer: storedAnswer || null,
      // 前端据此把参考答案、正误结论、异常标注一次性同步进 store，否则库里写了、
      // 页面仍显示空答案 + 旧的「缺配图」警告（用户看到的「不同步」正是这一截）。
      answer: synced?.answer || storedAnswer || null,
      answer_synced: !!synced,
      answer_sync_source: synced ? 'engine' : null,
      ...(synced ? { is_correct: synced.is_correct } : {})
    }))
  } catch (error) {
    // 数据库不可用与「引擎算不出来」分开报（口径同 recompute-answer，注释见彼处）。
    const msg = String(error?.message || error || '')
    const isDbDown = /connection terminated|timeout exceeded when trying to connect|ECONNRESET|ETIMEDOUT|ECONNREFUSED|terminating connection/i.test(msg)
    if (isDbDown) {
      console.error(`[解析补全] 数据库不可用 q=${req.params?.id}:`, msg)
      return done(() => res.status(503).json({
        error: 'db-unavailable',
        message: '数据库暂时连不上（不是 AI 的问题），请稍后重试'
      }))
    }
    console.error('解析补全失败:', error)
    done(() => res.status(500).json({ error: msg || '服务器内部错误' }))
  }
})

// 「AI 重解析」状态查询（2026-10-10）：只读，供前端「离开页面再回来」时续上进度。
// 返回本次重算的下场：running / done / failed（含 httpStatus），以及 done 时的落库结果。
// 查不到（null）说明服务端没在跑这次重算（进程重启过 / 从没点过）→ 前端退回普通按钮。
app.get('/api/questions/:id/recompute-answer/status', async (req, res) => {
  try {
    const { id } = req.params
    const job = RECOMPUTE_JOBS.get(id) || null
    if (!job) return res.json({ ok: true, job: null })
    if (job.status === 'running') return res.json({ ok: true, job })
    // 终态（done / failed）：把当前落库值一并带上 —— 前端据此决定是「显示答案」还是
    // 「提示重算没结果」，也避免老师已经手填了答案时还弹一句「请人工填写」。
    const { rows } = await query(
      `SELECT answer, analysis, is_correct, answer_exception, answer_exception_reason,
              ai_answer_risk_reason, updated_at
       FROM ${TABLES.QUESTIONS} WHERE id = $1`,
      [id]
    )
    res.json({ ok: true, job: { ...job, result: rows[0] || null } })
  } catch (error) {
    console.error('[AI 重解析] 状态查询失败:', error.message)
    res.status(500).json({ ok: false, error: error.message })
  }
})

app.post('/api/questions/batch-update-tags', async (req, res) => {
  try {
    const { updates } = req.body
    if (!updates || !Array.isArray(updates)) {
      return res.status(400).json({ error: '缺少 updates 数组' })
    }

    const results = await batchUpdateQuestionTags(updates)
    res.json({ success: true, updated: results.length })
  } catch (error) {
    console.error('批量更新标签失败:', error)
    res.status(500).json({ error: error.message })
  }
})

app.post('/api/questions/batch', async (req, res) => {
  try {
    const { ids, studentId } = req.body
    if (!ids || !Array.isArray(ids) || ids.length === 0) {
      return res.json({ success: true, questions: [] })
    }

    // 过滤掉无效的 UUID（防止 PostgreSQL 报错 "invalid input syntax for type uuid"）
    const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
    const validIds = ids.filter(id => uuidRegex.test(id))
    if (validIds.length === 0) {
      return res.json({ success: true, questions: [] })
    }

    const placeholders = validIds.map((_, i) => `$${i + 1}`).join(',')
    let queryStr = `SELECT q.*,
      qc.content AS _cache_content,
      qc.options AS _cache_options,
      qc.answer AS _cache_answer,
      qc.analysis AS _cache_analysis,
      qc.ai_tags AS _cache_ai_tags,
      a.tikz_status,
      a.processed_at AS asset_processed_at,
      a.last_error AS asset_last_error,
      tk.image_url AS task_image_url,
      tk.images AS task_images`
    // 当提供 studentId 时，LEFT JOIN wrong_questions 带出掌握度信息
    if (studentId) {
      queryStr += `, wq.error_count, wq.lifecycle_status, wq.status AS wq_status`
    }
    // 原卷页图存在 tasks 上（tasks.image_url = 上传首页图；tasks.images = JSONB 数组，
    // 顺序即 1-based 页号），而 questions.image_url 基本为空（全库约 12.5% 有值，
    // 重练卷引用的原题 60/60 全为 NULL）。重练批改页「原卷出处」需要按 page_number 取页图，
    // 故随 q.* 一并带出。纯增字段：tasks.id 是主键，LEFT JOIN 不会放大行数；移动端忽略即可。
    queryStr += ` FROM ${TABLES.QUESTIONS} q
       LEFT JOIN ${TABLES.QUESTION_CACHE} qc ON q.cache_id = qc.id
       LEFT JOIN ${TABLES.TASKS} tk ON tk.id = q.task_id
       LEFT JOIN LATERAL (
         SELECT tikz_status, processed_at, last_error
         FROM ${TABLES.QUESTION_ASSETS}
         WHERE question_id = q.id AND asset_type = 'geometry_image'
         ORDER BY created_at DESC LIMIT 1
       ) a ON TRUE`
    if (studentId) {
      queryStr += ` LEFT JOIN ${TABLES.WRONG_QUESTIONS} wq ON wq.question_id = q.id AND wq.student_id = $${validIds.length + 1}`
    }
    queryStr += ` WHERE q.id IN (${placeholders}) AND q.deleted_at IS NULL`

    const params = studentId ? [...validIds, studentId] : validIds
    const { rows } = await query(queryStr, params)

    const merged = rows.map(q => ({
      ...q,
      content: q.content || q._cache_content,
      options: q.options || q._cache_options,
      answer: q.answer || q._cache_answer,
      analysis: q.analysis || q._cache_analysis,
      ai_tags: q.ai_tags || q._cache_ai_tags
    }))
    for (const qq of merged) {
      delete qq._cache_content
      delete qq._cache_options
      delete qq._cache_answer
      delete qq._cache_analysis
      delete qq._cache_ai_tags
    }

    // 与 GET /questions/task/:id 同款：带出「入册风险」code（含 low_confidence）。
    // 复核页闸1 分层（src/domain/wrongGateTier.js）靠它判「自动放行 / 需人工拍板」，
    // 重练卷走本接口，不带的话低置信题会被误当"系统性漏入"自动放行（2026-10-10 修复）。
    // in_wrong_book 用 LEFT JOIN 出来的 wq_status 判定（带 studentId 时才有 JOIN）。
    const BATCH_CONF_THRESHOLD = parseFloat(process.env.CONFIDENCE_THRESHOLD) || 0.8
    for (const qq of merged) {
      try {
        qq.wrong_book_risks = computeWrongBookRisks(qq, qq.wq_status != null, BATCH_CONF_THRESHOLD)
      } catch (e) {
        // 只读展示字段：算失败不能拖垮主响应，置空让前端退回完整性判据
        console.error(`[wrong_book_risks] batch 计算失败 q=${String(qq.id).slice(0, 8)}:`, e.message)
      }
    }

    // 关键修复：PostgreSQL 的 `WHERE id IN (...)` 不保证返回顺序与输入顺序一致，
    // 且移动端（不带 studentId，无 JOIN）与 PC 后台（带 studentId，含 LEFT JOIN）
    // 的查询计划不同，会导致同一套卷子的题目在两端以不同顺序展现（重大 BUG）。
    // 这里按输入 question_ids 的顺序重新排序，确保两端完全一致。
    const orderMap = new Map(validIds.map((id, idx) => [id, idx]))
    merged.sort((a, b) => {
      const ia = orderMap.has(a.id) ? orderMap.get(a.id) : Number.MAX_SAFE_INTEGER
      const ib = orderMap.has(b.id) ? orderMap.get(b.id) : Number.MAX_SAFE_INTEGER
      return ia - ib
    })
    // 缺图未判定题带出自动补图尝试/下次重试/已转人工，复核页不再只写「补图后可重算」。
    await attachFigureRelocateStatus(merged)

    res.json({ success: true, questions: merged })
  } catch (error) {
    console.error('批量获取题目失败:', error)
    res.status(500).json({ error: error.message })
  }
})

// Get questions by task ID
app.get('/api/questions/task/:taskId', async (req, res) => {
  try {
    const { taskId } = req.params
    // LATERAL 取最新一条 geometry_image 资产的 tikz_status（前端需要它来判断
    // 「几何图重建中…」标签，没它就会把"none/失败"的题误判为 pending 一直转圈）
    const { rows } = await query(
      `SELECT q.*,
              qc.content AS _cache_content,
              qc.options AS _cache_options,
              qc.answer AS _cache_answer,
              qc.analysis AS _cache_analysis,
              qc.question_type AS _cache_question_type,
              qc.subject AS _cache_subject,
              qc.ai_tags AS _cache_ai_tags,
              a.tikz_status,
              a.processed_at AS asset_processed_at,
              a.last_error AS asset_last_error,
              EXISTS (SELECT 1 FROM ${TABLES.WRONG_QUESTIONS} wq WHERE wq.question_id = q.id) AS in_wrong_book,
              gs.skip_reason AS _gate_skip_reason,
              gs.gate_auto   AS _gate_auto
       FROM ${TABLES.QUESTIONS} q
       LEFT JOIN ${TABLES.QUESTION_CACHE} qc ON q.cache_id = qc.id
       LEFT JOIN LATERAL (
         SELECT tikz_status, processed_at, last_error
         FROM ${TABLES.QUESTION_ASSETS}
         WHERE question_id = q.id AND asset_type = 'geometry_image'
         ORDER BY created_at DESC LIMIT 1
       ) a ON TRUE
       -- 闸1 系统侧自动放行留痕（2026-09-27 待补清单）：最近一条**错题跳过决定**
       -- judgement 的 skipReason/gateAuto。配合 JS 侧 review_status='wrong_no_book' 判
       -- 「缺元素被自动放行、尚未入册」，与「补全即补入」判据同源。
       -- ⚠️ 2026-10-10 修复：原先取「最新一条 judgement」，于是任何后续 judgement
       -- （pc_rejudge / pc_recompute_answer 等不带 skipReason 的流水）都会把欠账留痕顶掉
       -- → 题仍被自动放行、仍未入册，却从徽标和待补清单里消失（实测第5题）。
       -- 现只认带 skipReason 的 judgement：后续无关流水不再遮挡，而老师后来的
       -- 手动「本次不加入」（带 skipReason、无 gateAuto）仍会正确覆盖。
       LEFT JOIN LATERAL (
         SELECT metadata->>'skipReason' AS skip_reason,
                metadata->>'gateAuto'   AS gate_auto
         FROM ${TABLES.JUDGEMENTS} j
         WHERE j.question_id = q.id::text
           AND j.metadata ? 'skipReason'
         ORDER BY j.created_at DESC LIMIT 1
       ) gs ON TRUE
       WHERE q.task_id = $1
         AND q.deleted_at IS NULL
         AND (q.review_status IS NULL OR q.review_status != 'exclude')
       -- 小问确定性排序（2026-09-23）：OCR 给同一道大题的所有小问行同一个
       -- block_coordinates.y，且同批插入 created_at 完全相同 ⇒ 旧 ORDER BY 三键全并列，
       -- PostgreSQL 对并列行返回任意顺序（同一份卷换学生看就是 (3)(2)(1)、(2)(1)(3) 乱序）。
       -- 题号/小问号只作并列行的兜底，不影响本来就有不同 y 的题。
       ORDER BY COALESCE(q.page_number, 1),
                COALESCE((q.block_coordinates->>'y')::float, 99999),
                COALESCE(NULLIF(regexp_replace(q.question_number::text, '\\D', '', 'g'), ''), '0')::int,
                COALESCE(NULLIF(regexp_replace(q.sub_no, '\\D', '', 'g'), ''), '0')::int,
                q.created_at, q.id`,
      [taskId]
    )
    const CONF_THRESHOLD = parseFloat(process.env.CONFIDENCE_THRESHOLD) || 0.8
    // JS 层做 COALESCE：cache 字段优先于 question 自身字段
    const merged = rows.map(q => {
      const merged_q = {
        ...q,
        content: q.content ?? q._cache_content,
        options: q.options ?? q._cache_options,
        answer: q.answer || q._cache_answer,
        analysis: q.analysis ?? q._cache_analysis,
        question_type: q.question_type ?? q._cache_question_type,
        subject: q.subject ?? q._cache_subject,
        ai_tags: q.ai_tags ?? q._cache_ai_tags
      }
      merged_q.wrong_book_risks = computeWrongBookRisks(merged_q, q.in_wrong_book, CONF_THRESHOLD)
      // 闸1 系统侧自动放行且仍未入册 → 前端常驻「缺元素未入册」标识（待补清单）。
      // 谓词唯一口径见 utils/wrongGateRequeue.js::isGateAutoSkippedRow（带回归测试）。
      merged_q.gate_auto_skipped = isGateAutoSkippedRow(q)
      delete q._gate_skip_reason
      delete q._gate_auto
      return merged_q
    })
    // 移除 _cache_ 前缀的临时字段
    for (const qq of merged) {
      delete qq._cache_content
      delete qq._cache_options
      delete qq._cache_answer
      delete qq._cache_analysis
      delete qq._cache_question_type
      delete qq._cache_subject
      delete qq._cache_ai_tags
    }
    // 缺图未判定题带出自动补图尝试/下次重试/已转人工，复核页不再只写「补图后可重算」。
    await attachFigureRelocateStatus(merged)
    res.json({ success: true, questions: merged })
  } catch (error) {
    console.error('获取任务题目失败:', error)
    res.status(500).json({ error: error.message })
  }
})

// ── 错题「待补入」清单（2026-09-27）──────────────────────────────
// 闸1 门禁分层（2026-09-23 P2）把系统侧缺项（缺图/缺选项/缺答案/题型未定）的错题
// 自动记 wrong_no_book 放行、不拦卷；「补全即补入」（wrongGateRequeue）负责补元素后
// 自动入册。本端点把这条既有闭环的欠账显性化：列出所有「自动放行且仍未入册」的题，
// 供教师工作台常驻入口按学生分组展示。只读，不改任何判定。
// 判据与 PUT /api/questions/:id 补入路径同源（wrongGateTier + wrongGateRequeue）：
//   review_status='wrong_no_book' + 最新 judgement 带 skipReason=recognition_error
//   且 gateAuto=true（老师手动否决的永不出现）+ 不在 wrong_questions。
// 两类欠账都返回，用 kind 区分（实测：元素已齐但 conf<阈值被置信度闸拦住的题，
// 既不进重练也不入册，隐式过滤会让它再次沉底）：
//   · missing_element —— 缺元素，补全保存即自动入册（去补全）
//   · low_confidence  —— 元素已齐但低置信，口径要求老师拍板（标错即强入/标对即翻篇）
app.get('/api/wrong-questions/gate-pending', async (req, res) => {
  try {
    // 只收合法 uuid（与 questionCompletenessSync.normalizeIds 同理由：非法值进 ::uuid 会让整条查询报错）
    const rawStudentId = String(req.query.studentId || '')
    const studentId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(rawStudentId)
      ? rawStudentId : null
    const { rows } = await query(
      `SELECT q.id, q.student_id, q.task_id, q.question_number, q.sub_no, q.answer_source,
              COALESCE(NULLIF(btrim(q.content), ''), qc.content) AS content,
              q.parent_stem,
              COALESCE(q.options, qc.options) AS options,
              COALESCE(NULLIF(btrim(q.answer::text), ''), qc.answer) AS answer,
              q.question_type, q.geometry_image_url, q.confidence,
              s.name AS student_name, t.original_name AS task_name,
              q.updated_at
       FROM ${TABLES.QUESTIONS} q
       LEFT JOIN ${TABLES.QUESTION_CACHE} qc ON q.cache_id = qc.id
       LEFT JOIN ${TABLES.STUDENTS} s ON s.id = q.student_id
       LEFT JOIN ${TABLES.TASKS} t ON t.id = q.task_id
       LEFT JOIN LATERAL (
         SELECT metadata->>'skipReason' AS skip_reason,
                metadata->>'gateAuto'   AS gate_auto
         FROM ${TABLES.JUDGEMENTS} j
         WHERE j.question_id = q.id::text
           AND j.metadata ? 'skipReason'
         ORDER BY j.created_at DESC LIMIT 1
       ) gs ON TRUE
       WHERE q.review_status = 'wrong_no_book'
         AND q.deleted_at IS NULL
         AND ($2::uuid IS NULL OR q.student_id = $2::uuid)
         AND gs.skip_reason = $1
         AND gs.gate_auto = 'true'
         AND NOT EXISTS (SELECT 1 FROM ${TABLES.WRONG_QUESTIONS} wq WHERE wq.question_id = q.id)
       ORDER BY s.name NULLS LAST, q.updated_at DESC
       LIMIT 500`,
      [WRONG_GATE_AUTO_SKIP_REASON, studentId]
    )
    const items = []
    const CONF_THRESHOLD = parseFloat(process.env.CONFIDENCE_THRESHOLD) || 0.8
    for (const row of rows) {
      const { codes } = checkQuestionCompleteness(row)
      // blank（未作答）不受置信度闸约束（与 addWrongQuestions 口径同源）
      const lowConf = codes.length === 0
        && row.answer_source !== 'blank'
        && row.confidence != null && Number(row.confidence) < CONF_THRESHOLD
      items.push({
        questionId: row.id,
        studentId: row.student_id,
        studentName: row.student_name || '未知学生',
        taskId: row.task_id,
        taskName: row.task_name || '未命名作业',
        questionNumber: row.question_number || '',
        subNo: row.sub_no || '',
        content: String(row.content || '').slice(0, 80),
        missingCodes: codes,
        kind: codes.length > 0 ? 'missing_element' : (lowConf ? 'low_confidence' : 'pending_requeue'),
        confidence: row.confidence ?? null,
        updatedAt: row.updated_at,
      })
    }
    const groups = []
    const byStudent = new Map()
    for (const it of items) {
      if (!byStudent.has(it.studentId)) {
        const g = { studentId: it.studentId, studentName: it.studentName, items: [] }
        byStudent.set(it.studentId, g)
        groups.push(g)
      }
      byStudent.get(it.studentId).items.push(it)
    }
    res.json({ success: true, total: items.length, groups })
  } catch (error) {
    console.error('获取待补入清单失败:', error)
    res.status(500).json({ error: error.message })
  }
})

// 待补入清单的「一键补入」：对清单里「元素已齐但尚未入册」的题跑一次兜底清扫。
// 与定时清扫同一函数（幂等、经置信度闸）；dryRun=true 只预演不写库。
app.post('/api/wrong-questions/gate-pending/sweep', async (req, res) => {
  try {
    const dryRun = req.body?.dryRun === true
    const result = await sweepGateRequeue({ logTag: dryRun ? 'gate_sweep:dryRun' : 'gate_sweep:manual', dryRun })
    res.json({ success: true, dryRun, ...result })
  } catch (error) {
    console.error('待补入一键清扫失败:', error)
    res.status(500).json({ error: error.message })
  }
})

// 配图「补裁」：对「有合格框却无图」的题重跑生产同一裁图函数（内部像素收紧，
// 判非图形自动丢弃、不污染）。裁出图后由补入兜底清扫自动入错题本。dryRun 只预演。
// 与定时清扫同一函数；上限 50 题/次，避免一次性大量下载页图。
app.post('/api/wrong-questions/figure-recrop', async (req, res) => {
  try {
    const dryRun = req.body?.dryRun === true
    const limit = Math.max(1, Math.min(500, Number(req.body?.limit) || 50))
    // 先补裁（真图写库），再继承（同题组无框小问复用兄弟图）
    const recrop = await sweepFigureRecrop({ limit, dryRun, logTag: dryRun ? 'figure_recrop:dryRun' : 'figure_recrop:manual' })
    const inherit = await sweepFigureInherit({ dryRun, logTag: dryRun ? 'figure_inherit:dryRun' : 'figure_inherit:manual' })
    res.json({ success: true, dryRun, ...recrop, inherited: inherit.inherited, inheritScanned: inherit.scanned })
  } catch (error) {
    console.error('配图补裁失败:', error)
    res.status(500).json({ error: error.message })
  }
})

// 配图「视觉重定位」（B2）：对无框/框不可用的缺图错题，用强视觉模型重新定位配图框
// （搜本题页±1 治跨页），再走生产同一裁图链（两道闸+像素收紧，判非图形不写）。
// 有模型成本；dryRun 只预演不写库。
app.post('/api/wrong-questions/figure-relocate', async (req, res) => {
  try {
    const dryRun = req.body?.dryRun === true
    const limit = Math.max(1, Math.min(200, Number(req.body?.limit) || 30))
    const result = await sweepFigureRelocate({ limit, dryRun, logTag: dryRun ? 'figure_relocate:dryRun' : 'figure_relocate:manual' })
    res.json({ success: true, dryRun, ...result })
  } catch (error) {
    console.error('配图视觉重定位失败:', error)
    res.status(500).json({ error: error.message })
  }
})

/**
 * 题目定位框「实测」接口（2026-09-20）。
 *
 * 背景：主 OCR 的 block_coordinates / text_bbox 是模型照抄 schema 示例平铺整页的产物
 * （实测同一页 8 题 y 等差恒 150、height 全同），直接画在复核页上会把第 1 题的框
 * 画到第 2~5 题上。详见 server/services/questionBoxMeasure.js 顶部注释与
 * server/_probe_bbox_prompt_ab.mjs 的 A/B 实测。
 *
 * 本接口按页做一次「只为量框」的轻量视觉调用，结果缓存进 tasks.result.refinedBoxes[page]，
 * 同一页只量一次（想重量传 force=true）。前端复核页拿到后优先用它画框。
 */
let _lastRefineBoxes = null
// 多页明细保留（2026-12-23）：此前只留最后一页，复核页先量第1页再量第2页后，
// 第1页横向串题（期末复习3 Q9串Q10）的锚点/框界证据被覆盖、无法据实修。
// 保留最近40条诊断（health.refineBoxesHistory），refineBoxes 仍为最新一条兼容旧读法。
const _refineBoxesHistory = []
export const getRefineBoxesDiagnostics = () => _lastRefineBoxes
export const getRefineBoxesHistory = () => _refineBoxesHistory
// 诊断须覆盖每条出口（2026-12-16）：此前只有真量框写诊断，命中缓存/无图/无题/
// 下载失败/异常都不写，health.refineBoxes=null 分不清「没请求」还是「请求了没量成」，
// 每轮不变量核查留不下证据。outcome 区分出口，旧字段 at/page/questions/boxes/error 保留。
const recordRefineBoxesDiag = (page, outcome, { task = null, questions = null, boxes = 0, error = null, cached = false, detail = null, displayDetail = null, anchors = null, mode = null, attempts = null, picked = null, score = null, bands = null, paperClass = null, force = null } = {}) => {
  _lastRefineBoxes = { at: new Date().toISOString(), task, page, outcome, cached, questions, boxes, error, anchors, mode, detail, displayDetail, attempts, picked, score, bands, paperClass, force }
  // 同页同结果重复量框（前端重试/PC+移动端同开）只刷新末条，不刷满8条挤掉别页证据
  const prev = _refineBoxesHistory[_refineBoxesHistory.length - 1]
  if (prev && prev.task === task && prev.page === page && prev.outcome === outcome
    && JSON.stringify(prev.detail) === JSON.stringify(detail) && JSON.stringify(prev.displayDetail) === JSON.stringify(displayDetail)) _refineBoxesHistory.pop()
  _refineBoxesHistory.push(_lastRefineBoxes)
  while (_refineBoxesHistory.length > 40) _refineBoxesHistory.shift() // 8条会被预取/切页挤掉失败卷证据（2026-12-27 21:55点验定性无据），扩到40
}
// 量框失败备忘（2026-12-19晚自打限流实锤）：PC+移动端+前端定时重试同页连环
// 请求，每次都真打一轮全链，通道冷却刚到期就被下一发打回冷却，整晚量不出框。
// 同页同签名失败后 45s 内直接回同一错误+retryAfter，不再碰通道。
const _refineFailMemo = new Map() // `${taskId}|${page}|${sig}` -> { until, error, retryAfterMs }
// 同页量框防重入（2026-12-19晚实锤）：前端30s超时掐断重发、PC+移动端同开，
// 后端同页叠出多轮量框连环打通道→全通道冷却。量框中同页再来直接回
// retryAfter 让前端等，不再新开一轮真测。
const _refineInFlight = new Set()
app.post('/api/questions/task/:taskId/refine-boxes', async (req, res) => {
  const { taskId } = req.params
  const pageNumber = Number(req.body?.pageNumber || 1)
  const force = req.body?.force === true
  let inflightKey = null
  try {
    const { rows: trows } = await query(
      `SELECT id, images, image_url, result FROM ${TABLES.TASKS} WHERE id = $1`, [taskId])
    if (!trows.length) return res.status(404).json({ error: '任务不存在' })
    const task = trows[0]

    let result = task.result
    if (typeof result === 'string') { try { result = JSON.parse(result) } catch { result = {} } }
    if (!result || typeof result !== 'object') result = {}
    // 缓存 v2（2026-12-16）：v1 缓存框实测错位（第3题框落在第7题），作废重测
    // 稳定缓存（2026-12-27用户定）：已过核对闸的框按题保留，修闸不再升版整页作废重测（量测方差让好框变差）；读时按当前闸复核、硬不合格才重测，force照常重测。旧版本键条目过闸迁移进稳定键。
    const cacheKey = 'refinedBoxesStable'
    const cachedAll = result[cacheKey] && typeof result[cacheKey] === 'object' ? result[cacheKey] : {}
    // 缓存写回按页 jsonb 合并（2026-12-27陈卷二次打开42-52秒实锤：整包
    // result 快照写回，并行页请求互相覆盖别页条目，条目丢失下次打开重测）。
    // 父键 refinedBoxesStable 不存在时 jsonb_set 两级路径静默不写（Postgres
    // create_missing 只建末级）：旧卷量到框写不回、每开 cache-miss 重测
    // 1-3分钟且框位波动（2026-12-28 7736bd9b 实锤）。先补父对象再写页条目。
    const writeBoxCacheEntry = (entry) => query(
      `UPDATE ${TABLES.TASKS} SET result = jsonb_set(jsonb_set(coalesce(result, '{}'::jsonb), ARRAY['refinedBoxesStable'], CASE WHEN jsonb_typeof(result -> 'refinedBoxesStable') = 'object' THEN result -> 'refinedBoxesStable' ELSE '{}'::jsonb END, true), ARRAY['refinedBoxesStable', $3], $2::jsonb, true) WHERE id = $1`,
      [taskId, JSON.stringify(entry), String(pageNumber)])

    // 页图：优先 task.images 里 page_number 匹配的那张，退化到 image_url
    const imgs = Array.isArray(task.images) && task.images.length
      ? task.images
      : (task.image_url ? [{ image_url: task.image_url, page_number: 1 }] : [])
    const pageImg = imgs.find(i => Number(i.page_number || 1) === pageNumber) || imgs[0]
    if (!pageImg?.image_url) { recordRefineBoxesDiag(pageNumber, 'no-image', { task: String(taskId).slice(0, 8), error: '该页没有图片' }); return res.json({ success: true, cached: false, boxes: {}, error: '该页没有图片' }) }

    // [2026-10-09] 错题重练（paper）模式：重练卷的题目记录挂在【原始作业 task】上，
    // 按 task_id 查本任务必然为空（实测返回「该页没有题目」→ 前端退回占位/对位框）。
    // 调用方（reviewStore.ensureRefinedBoxes）按卷面自上而下顺序传该页题目 id
    // （取自 task.result.retryAlign 的 pageNumber 分组）。传了就按传入顺序取题 ——
    // 顺序必须与卷面一致，measurePageQuestionBoxes 的 sorted[i] 是按输入顺序对题的。
    // 不传 questionIds 时走原分支，行为与改动前逐字一致。
    const paperIds = Array.isArray(req.body?.questionIds) ? req.body.questionIds.filter(Boolean) : []
    const paperLabels = Array.isArray(req.body?.questionLabels) ? req.body.questionLabels : []
    let qs = []
    let subsetMode = false
    let paperClass = null
    if (paperIds.length) {
      const { rows } = await query(
        `SELECT id, question_number, sub_no, page_number, content, block_coordinates
         FROM ${TABLES.QUESTIONS}
         WHERE id = ANY($1::uuid[]) AND deleted_at IS NULL`, [paperIds])
      const byId = new Map(rows.map(r => [r.id, r]))
      // [2026-10-09] 关键：重练卷题目记录带的是【原始作业题号】（实测 4,1,3,7,5,5,7,9,4,11,10），
      // 与重练卷卷面编号（1,2,3,4(2),5(5)…）完全不同。直接把原题号写进给模型的题目清单，
      // 模型会按原题号去找行 → 切段整体错位（实测同一页两次调用 y 相差 30~180）。
      // 用调用方给的卷面编号覆盖后再喂，实测连测两次结果几乎一致（差值 ≤8）。
      qs = paperIds.map((id, i) => {
        const q = byId.get(id)
        if (!q) return null
        const lab = paperLabels[i]
        if (lab === undefined || lab === null || lab === '') return q
        return { ...q, question_number: lab, sub_no: null }
      }).filter(Boolean)
      // 卷面顺序排序（2026-12-16 晚实测）：调用方传的题序是 question_ids 顺序，
      // 不等于卷面顺序（陆晨曦Day08 传序标签 4,5,1,2,6,3）；模型按题号升序切段，
      // 段按清单下标配题 → 框与题号整体错位配对。量框前按卷面编号排序，
      // boxes 以 questionId 为键，排序不影响回传配对。
      const { orderQuestionsForMeasure } = await import('./services/questionBoxMeasure.js')
      qs = orderQuestionsForMeasure(qs) // 题号重启(重复)时保卷面序，唯一时按题号序
    } else {
      const { rows: allRows } = await query(
        `SELECT id, question_number, sub_no, page_number, content, block_coordinates
         FROM ${TABLES.QUESTIONS}
         WHERE task_id = $1 AND deleted_at IS NULL
         ORDER BY created_at`,
        [taskId])
      const { orderQuestionsForMeasure } = await import('./services/questionBoxMeasure.js')
      // 老卷页码缺失（2026-12-26 陈昊煜英语卷：多页图、30题全挂第1页，
      // 卷面第1页实际只有Q1-Q10）：按页取题会把别页题混进清单，模型编段
      // 塌缩落页脚、整页确定性无框。形态坐实（图≥2页、题≥4、题目最大
      // 页码≤1）时走子集量框：清单=整卷题，只切本页真有的连续一段
      // （段号+印刷题号双核，见 validateSubsetMeasureSegments）。
      // 先分类再走对应逻辑（2026-12-27 用户定）：分类口径唯一在
      // classifyBoxPaper，子集量法只认 page-data-all-first 类。
      const { classifyBoxPaper, shouldSubsetMeasure } = await import('./services/questionBoxMeasure.js')
      paperClass = classifyBoxPaper({ imageCount: imgs.length, allQuestions: allRows })
      const pageRows = allRows.filter(q => Number(q.page_number || 1) === pageNumber)
      subsetMode = shouldSubsetMeasure({ kind: paperClass.kind, pageNumber, pageQuestionCount: pageRows.length, maxQuestionPage: paperClass.features.maxQuestionPage })
      qs = subsetMode
        ? orderQuestionsForMeasure(allRows)
        : orderQuestionsForMeasure(pageRows)
    }
    // 缓存签名校验（2026-12-19）：题集/题号/页图变了旧框作废；旧格式无签名一律重测
    const { measureCacheSignature, validateAnchorBoxes, validateBoxOrder, extractAnchorBox, normalizeAnchorBoxes, validateSideBySideBoxes, orderQuestionsByAnchors, partialBoxIssues, snapBoxesToLineBands, applyPassageBoxPolicy, computePageLineBands, subsetPageAlreadyCovered, subsetBoxPages, pickCachedBoxEntry, hardPartialIssues, cacheEntryAnchorSuspect, cacheEntrySnapCurrent, BOX_SNAP_VERSION, validateFinalBoxes } = await import('./services/questionBoxMeasure.js')
    // 答案行锚点三级来源（2026-12-19晚映射错乱：锚点闸门形同虚设）：
    // ①调用方传的 anchorYs；②没传/传丢了就从本任务 result.retryAlign 自取；
    // ③再退到题目行 block_coordinates。归一时丢平铺占位锚点（同源自证）。
    // 锚点带横向范围（2026-12-19晚并排分框）：anchorBoxes {qid:{y,left,right,center}}，
    // 旧 anchorYs 仍兼容；三级来源同上，取覆盖最多的一级。
    let anchorBoxes = normalizeAnchorBoxes(req.body?.anchorBoxes || req.body?.anchorYs)
    if (Object.keys(anchorBoxes).length < 3 && Array.isArray(result.retryAlign)) {
      const fromAlign = {}
      for (const r of result.retryAlign) {
        if (!r?.questionId) continue
        const b = extractAnchorBox(r.text_bbox) ?? extractAnchorBox(r.block_coordinates) ?? extractAnchorBox(r.image_bbox)
        if (b) fromAlign[r.questionId] = b
      }
      const norm = normalizeAnchorBoxes(fromAlign)
      if (Object.keys(norm).length > Object.keys(anchorBoxes).length) anchorBoxes = norm
    }
    if (Object.keys(anchorBoxes).length < 3) {
      const fromRows = {}
      for (const q of qs) { const b = extractAnchorBox(q.block_coordinates); if (b) fromRows[q.id] = b }
      const norm = normalizeAnchorBoxes(fromRows)
      if (Object.keys(norm).length > Object.keys(anchorBoxes).length) anchorBoxes = norm
    }
    const anchorYs = Object.fromEntries(Object.entries(anchorBoxes).map(([id, b]) => [id, b.y]))
    // 分类补全形态特征（并排/选择题密排靠锚点与题干形态，量框前可判）；
    // 主类已定取题方式，此处只补 traits 供诊断与响应回传。
    {
      const { classifyBoxPaper } = await import('./services/questionBoxMeasure.js')
      const full = classifyBoxPaper({ imageCount: imgs.length, allQuestions: paperIds.length ? qs : (paperClass ? undefined : qs), pageQuestions: qs, anchorBoxes, paperMode: paperIds.length > 0 })
      paperClass = paperClass
        ? { ...paperClass, traits: full.traits, features: { ...full.features, totalQuestions: paperClass.features.totalQuestions, maxQuestionPage: paperClass.features.maxQuestionPage } }
        : full
    }
    // 清单序可能≠卷面序，段按下标配题+框序闸按清单序查=同源自证；
    // 锚点覆盖足够时以锚点序（答案行实测序）为卷面序再量框。
    // 子集模式保入库/题号序（连续子集判据靠它），不按锚点重排
    if (!subsetMode) qs = orderQuestionsByAnchors(qs, anchorBoxes)
    const cacheSig = measureCacheSignature(qs, pageImg.image_url + (subsetMode ? '#subset7' : '')) // subset7(2026-12-27): 印刷偏移>10不配题+本页无清单题终局+跨页全覆盖不再量框,作废第4/6页误框缓存重测
    const diagDetail = (boxes) => qs.map((q, i) => ({
      i: i + 1, no: q.question_number ?? null,
      top: boxes?.[q.id]?.y ?? null,
      bottom: boxes?.[q.id] ? boxes[q.id].y + boxes[q.id].height : null,
      anchor: anchorYs[q.id] ?? null,
      left: boxes?.[q.id] ? (boxes[q.id].left ?? boxes[q.id].x) : null,
      right: boxes?.[q.id] ? (boxes[q.id].right ?? boxes[q.id].x + boxes[q.id].width) : null,
      anchorX: anchorBoxes[q.id]?.center ?? null,
      anchorLeft: anchorBoxes[q.id]?.left ?? null,
      anchorRight: anchorBoxes[q.id]?.right ?? null,
      anchorHeight: anchorBoxes[q.id]?.height ?? null,
    }))
    const diagMode = paperIds.length ? 'paper' : (subsetMode ? 'subset' : 'image')
    // 子集卷点题翻页依据（2026-12-27）：把缓存里每题框所在页随响应回传，
    // 前端点跨页题自动翻到框所在页；只认 subsetV=7 条目（见 subsetBoxPages）。
    const boxPagesPayload = (curBoxes = null) => {
      if (!subsetMode) return {}
      const entries = []
      for (const k of ['refinedBoxesStable', 'refinedBoxesV77', 'refinedBoxesV69', 'refinedBoxesV76', 'refinedBoxesV68', 'refinedBoxesV75', 'refinedBoxesV67']) {
        const all = result[k] && typeof result[k] === 'object' ? result[k] : {}
        for (const [pg, e] of Object.entries(all)) entries.push({ page: Number(pg), boxes: e?.boxes, subsetV: e?.subsetV })
      }
      return { boxPages: subsetBoxPages(entries, curBoxes ? pageNumber : null, curBoxes) }
    }
    const { entry: cachedEntry, source: cachedSource } = pickCachedBoxEntry(result, pageNumber)
    const degradedAccept = cachedEntry?.degradedPartial === true || cacheEntryAnchorSuspect(cachedEntry || {}) // 量时已降级采用的框读时不再被框序/并排硬闸拒（旧卷每开重测1-3分钟循环实锤2026-12-28：量到写回、下次仍measured）；成品塌缩/页脚闸仍查
    if (!force && cachedEntry && cachedEntry.sig === cacheSig && cachedEntry.boxes && Object.keys(cachedEntry.boxes).length > 0
      && (degradedAccept || cachedEntry.stemVerified === true || cacheEntryAnchorSuspect(cachedEntry) || validateAnchorBoxes(cachedEntry.boxes, anchorYs).ok) && (degradedAccept || validateBoxOrder(cachedEntry.boxes, qs).ok) && (degradedAccept || validateSideBySideBoxes(cachedEntry.boxes, anchorBoxes).ok) && validateFinalBoxes(cachedEntry.boxes, qs, { allowHeaderRightHalf: degradedAccept, anchorYs }).ok // 成品框闸（降级历史框页眉/右半展示层修，塌缩页脚仍拦）：塌缩/页脚缓存框不许命中出框（Q15页脚实锤），失效重测
      && hardPartialIssues(partialBoxIssues(cachedEntry.boxes, qs, anchorBoxes, cachedEntry.bands || []), cachedEntry).length === 0
      && (!subsetMode || cachedEntry.shiftV === 3) && cacheEntrySnapCurrent(cachedEntry)) { // snapV闸：78a期写回错框持久化，回滚不自愈，旧条目重测一次 // 子集旧缓存空号证据不可信（提示未要求保留空号、shift恒0已入缓存）：重测一次带shiftV入缓存
      // 旧缓存条目无bands时读时吸附空转（陆单选Q8含Q7 CD、陈Q13/Q16错行
      // 多轮钳制/锚定未生效实锤：框高极不一致=从未吸附）：现算行带（本地
      // 版面分析不烧视觉通道）吸附并写回，之后缓存命中带bands秒出。
      let cacheBands = cachedEntry.bands || []
      if (!cacheBands.length) {
        try {
          const imgResp = await fetch(signOwnOssUrl(pageImg.image_url))
          if (imgResp.ok) cacheBands = (await computePageLineBands(Buffer.from(await imgResp.arrayBuffer()))).bands
        } catch { /* 算不出带就原样出框，不整页无框 */ }
      }
      const snapDiag = {}
      const cachedBoxes = snapBoxesToLineBands(structuredClone(cachedEntry.boxes), qs, cacheBands, { blankShifts: cachedEntry.blankShifts || {}, diag: snapDiag, anchorBoxes }) // 旧缓存错框读时行带吸附收口，不重测
      const cachedDisplayBoxes = applyPassageBoxPolicy(structuredClone(cachedBoxes), qs, cacheBands) // 展示框诊断（2026-12-27 21:42点验与health内部框不一致：detail是变换前框，须同时记回前端的展示框才能定性）
      recordRefineBoxesDiag(pageNumber, 'cached', { task: String(taskId).slice(0, 8), boxes: Object.keys(cachedBoxes).length, cached: true, anchors: Object.keys(anchorYs).length, mode: diagMode, detail: diagDetail(cachedBoxes), displayDetail: diagDetail(cachedDisplayBoxes), paperClass, bands: cacheBands.map(b => [Math.round(b.top), Math.round(b.bottom)]), attempts: [{ run: 'cached', blankShifts: cachedEntry.blankShifts || {}, blankNos: null, snapDiag }] })
      if (cacheBands.length && !(cachedEntry.bands || []).length) {
        await writeBoxCacheEntry({ ...cachedEntry, boxes: cachedBoxes, bands: cacheBands, snapV: BOX_SNAP_VERSION }).catch(() => {})
      }
      if (cachedSource !== cacheKey) { // 旧版好框过当前闸：迁移进稳定键带证据，之后不再因升版重测
        await writeBoxCacheEntry({ ...cachedEntry, snapV: BOX_SNAP_VERSION, evidence: { ...(cachedEntry.evidence || {}), gateVersion: 1, migratedFrom: cachedSource, verifiedAt: new Date().toISOString() } }).catch(() => {})
      }
      return res.json({ success: true, cached: true, boxes: cachedDisplayBoxes, paperClass, ...boxPagesPayload(cachedBoxes) }) // 语篇口径2026-12-27：完形展示整段，缓存内部框不变
    }
    // 缓存条目在却没命中时留诊断（2026-12-27陈昊煜卷第2页：04:00量过、
    // 06:00又整页重测约3分钟，原因无据）：下次同类可直接看哪道闸拒的。
    if (force || !cachedEntry || !Object.keys(cachedEntry.boxes || {}).length) {
      recordRefineBoxesDiag(pageNumber, 'cache-miss', { task: String(taskId).slice(0, 8), boxes: 0, mode: diagMode, force, error: force ? 'force跳缓存' : '无缓存条目' })
    } else if (cachedEntry && Object.keys(cachedEntry.boxes || {}).length > 0) {
      recordRefineBoxesDiag(pageNumber, 'cache-rejected', { task: String(taskId).slice(0, 8), boxes: Object.keys(cachedEntry.boxes).length, mode: diagMode, force, error: `sigMatch=${cachedEntry.sig === cacheSig} stemVerified=${cachedEntry.stemVerified === true} weakPartial=${cachedEntry.weakPartial === true} anchorOk=${validateAnchorBoxes(cachedEntry.boxes, anchorYs).ok} orderOk=${validateBoxOrder(cachedEntry.boxes, qs).ok} sideOk=${validateSideBySideBoxes(cachedEntry.boxes, anchorBoxes).ok} partial=${partialBoxIssues(cachedEntry.boxes, qs, anchorBoxes, cachedEntry.bands || []).join('；') || '无'} shiftV=${cachedEntry.shiftV ?? '无'} hard=${hardPartialIssues(partialBoxIssues(cachedEntry.boxes, qs, anchorBoxes, cachedEntry.bands || []), cachedEntry).length}` })
    }
    // 子集跨页全覆盖（2026-12-27陈昊煜卷第4页实锤）：整卷题已在其他页
    // 全部出框，本页卷面是未提取内容，再量只会把别页题重复配过来误框。
    // 终局无框（不带error，前端不重试）；老师手动重新量框(force)可绕过。
    if (subsetMode && !force) {
      const entries = []
      for (const k of ['refinedBoxesStable', 'refinedBoxesV77', 'refinedBoxesV69', 'refinedBoxesV76', 'refinedBoxesV68', 'refinedBoxesV75', 'refinedBoxesV67']) {
        const all = result[k] && typeof result[k] === 'object' ? result[k] : {}
        for (const [pg, e] of Object.entries(all)) entries.push({ page: Number(pg), boxes: e?.boxes, subsetV: e?.subsetV })
      }
      if (subsetPageAlreadyCovered(qs, entries, pageNumber)) {
        recordRefineBoxesDiag(pageNumber, 'subset-page-covered', { task: String(taskId).slice(0, 8), questions: qs.length, boxes: 0, anchors: Object.keys(anchorYs).length, mode: diagMode, detail: diagDetail({}) })
        return res.json({ success: true, cached: false, boxes: {}, noQuestionsOnPage: true, ...boxPagesPayload() })
      }
    }
    const memoKey = `${taskId}|${pageNumber}|${cacheSig}`
    const memo = _refineFailMemo.get(memoKey)
    if (!force && memo && Date.now() < memo.until) {
      recordRefineBoxesDiag(pageNumber, 'measure-failed', { task: String(taskId).slice(0, 8), questions: qs.length, boxes: 0, error: memo.error })
      return res.json({ success: true, cached: false, boxes: {}, error: memo.error, retryAfterMs: Math.max(5000, memo.until - Date.now()), ...boxPagesPayload() })
    }
    if (!qs.length) { recordRefineBoxesDiag(pageNumber, 'no-questions', { task: String(taskId).slice(0, 8), questions: 0, error: '该页没有题目' }); return res.json({ success: true, cached: false, boxes: {}, error: '该页没有题目' }) }
    if (_refineInFlight.has(memoKey)) {
      recordRefineBoxesDiag(pageNumber, 'measure-inflight', { task: String(taskId).slice(0, 8), questions: qs.length, boxes: 0, error: '定位框生成中，请稍候' })
      return res.json({ success: true, cached: false, boxes: {}, error: '定位框生成中，请稍候', retryAfterMs: 3000, inflight: true, ...boxPagesPayload() })
    }
    inflightKey = memoKey
    _refineInFlight.add(inflightKey)

    const resp = await fetch(signOwnOssUrl(pageImg.image_url))
    if (!resp.ok) { _refineInFlight.delete(inflightKey); recordRefineBoxesDiag(pageNumber, 'image-download-failed', { task: String(taskId).slice(0, 8), questions: qs.length, error: '页图下载失败 ' + resp.status }); return res.json({ success: true, cached: false, boxes: {}, error: '页图下载失败 ' + resp.status }) }
    const buf = Buffer.from(await resp.arrayBuffer())

    const { measurePageQuestionBoxes } = await import('./services/questionBoxMeasure.js')
    // [2026-09-22] 魔搭失守后再改造：原「魔搭主力 + HuihuiyunGemini 强兜底」（noBackup+strongBackupOnly）
    // 在魔搭欠费禁用后只会落 gemini-3.7-flash，绕开了矩阵评测的场景三赢家。改为显式链
    // WORKBOOK_OCR_VENDOR_CHAIN：deepseek-flash@SenseNova 主（免费、1.7-2.1s、场景三第一）
    // + qwen3.8-flash@Bailian 兜（qwen 系坐标基准好）。依据：_视觉模型最强阵容-全供应商矩阵评测-20260922.md §7/§9。
    // 量框双测投票（2026-12-16）：单测框位方差大（偏一题/漏选项），测两次取中位，不一致再测第三次
    // gemini先行A/B：kimi量框解答题段上沿屡切到题干下方（2026-12-16陆晨曦Day08五测）
    // 链（2026-12-19晚全通道失败实锤后补）：gemini-3.8 整晚502、SenseNova 两模型
    // 同账号配额连环冷却、百炼额度耗尽垫底 → 整页无框。补同供应商 gemini-3.5
    // （502常为单模型故障）与 ZenMux 两条免费视觉通道（零计费，量框有段数/框序/
    // 锚点闸门兜底），百炼仍垫底不提前（用户2026-12-16定）。
    // 多测择优（2026-12-19晚）：一测被闸门拒绝不再整请求失败等前端重试——
    // 一次请求内最多4测，每测单独过闸打分，中位拼框只作候选，选过闸分最高者；
    // 被拒自动换通道顺序（百炼永远垫底）+换提示再测，总时长上限170s。
    const { measureBestOf, rotateMeasureChain, maxCooldownLeftSec } = await import('./services/questionBoxMeasure.js')
    const MEASURE_CHAIN = [{ vendor: 'Bailian', model: 'qwen3.8-flash', extraBody: { enable_thinking: false } }, { vendor: 'HuihuiyunGemini', model: 'gemini-3.8-flash' }, { vendor: 'HuihuiyunGemini', model: 'gemini-3.5-flash' }, { vendor: 'SenseNova', model: 'kimi-k3' }, { vendor: 'SenseNova', model: 'deepseek-flash' }, { vendor: 'ZenMux', model: 'z-ai/glm-4.6v-flash-free' }, { vendor: 'ZenMux', model: 'sapiens-ai/agnes-2.0-flash' }] // 百炼额度2026-12-21已重置（quotaDegraded=[]）：同页实测提前首选量框质量（qwen坐标基准好、陈/陆卷gemini段整体下移），实测不好再退回垫底
    const MEASURE_VARIANT_HINTS = [
      '',
      '上一测因段序逆序/段题配对错位被作废。本测逐段核对：segments 必须严格按卷面自上而下，y_top 逐段递增（左右并排题相等除外），每段 y_top 必须落在清单对应题的印刷题号行上沿，绝不许任何一段跑到上一题上方。',
      '上一测不合格。本测先在心里逐题定位印刷题号行，再定段：每段必须罩住该题题干与手写答案行，段高至少一行以上，末尾题不许压到页脚；左右并排题 x_left/x_right 必须左右分开。',
      '上一测不合格。本测放慢逐段核对题干片段与印刷文字是否对得上再输出，段数与清单题数严格相等，no 填卷面序号。',
    ]
    const r = await measureBestOf({
      list: qs,
      anchorBoxes,
      subsetMode,
      maxRuns: 4,
      deadlineMs: 170000,
      measureFn: (variant, lastError) => measurePageQuestionBoxes({
        imageBuffer: buf, questions: qs, anchorBoxes, maxAttempts: 1, subsetMode,
        vendorChain: rotateMeasureChain(MEASURE_CHAIN, variant, lastError),
        extraInstruction: (MEASURE_VARIANT_HINTS[variant] || '')
          + (subsetMode ? '\n子集模式重申：只切本页真有的题，每段 no=清单序号、printed_no=印刷题号、stem_head=本段y_top所在行卷面原文前30字（照卷面抄不许抄清单，完形保留空号标记如 __14__ 并填blank_no=该行印的空号数字）（不是选项行），不在本页的题不要输出段。' : '')
          + ((paperClass?.traits || []).includes('passage-cloze-options') ? '\n本卷是语篇空位+集中选项行（完形/选词）：每段只罩本空所在语篇行，y_top=本空行上沿、y_bottom=下一空行上沿；绝不许把段画到语篇下方选项区罩选项行，stem_head 抄本段y_top所在行空前空后的语篇原文并保留空号标记（如 __14__）、填blank_no=该行印的空号数字（不是 A/B/C/D 选项文字）。' : ''),
      }),
    })
    const measuredDisplayBoxes = r.boxes ? applyPassageBoxPolicy(structuredClone(r.boxes), qs, r.bands || []) : {}
    recordRefineBoxesDiag(pageNumber, r.error ? 'measure-failed' : 'measured', { task: String(taskId).slice(0, 8), questions: qs.length, boxes: Object.keys(r.boxes || {}).length, error: r.error || null, anchors: Object.keys(anchorYs).length, mode: diagMode, detail: diagDetail(r.boxes), displayDetail: diagDetail(measuredDisplayBoxes), attempts: r.attempts, picked: r.picked, score: r.score, paperClass, bands: Array.isArray(r.bands) ? r.bands.map(b => [Math.round(b.top), Math.round(b.bottom)]) : null })
    // 本页无清单题终局（2026-12-27第5页实锤）：卷面题未提取进系统，
    // 不是量框失败——不带error回前端（不连环重试）、不写失败备忘。
    if (subsetMode && String(r.error || '').startsWith('子集本页无清单题')) {
      _refineInFlight.delete(inflightKey)
      return res.json({ success: true, cached: false, boxes: {}, noQuestionsOnPage: true, ...boxPagesPayload() })
    }
    if (r.error || !Object.keys(r.boxes).length) {
      // 历史最佳兜底（2026-12-27铁律：整批被拒不许整页无框干等）：同签名
      // 缓存框仍在、框序/并排硬闸过、覆盖过半时回退历史框出框（留痕），
      // 不再前端连环重试；签名变/硬闸不过仍空框+错误（2026-12-19口径）。
      if (cachedEntry && cachedEntry.sig === cacheSig && Object.keys(cachedEntry.boxes || {}).length >= (subsetMode ? Math.min(3, qs.length) : Math.max(1, Math.ceil(qs.length / 2))) // 子集qs=整卷题数、页框只本页子集，半数门槛永不过（陈卷整卷无框11分钟实锤）
        ) { // 二次打开铁律：同签名历史框在，重测失败绝不整页无框报错（期中复习7第2页>310秒无框实锤2026-12-28）；页眉/右半/页脚错框展示层就地修，不再整批作废无框循环
        // 回退框读时行带吸附+写回shiftV/bands（陈卷实锤：旧条目无shiftV被闸拒、
        // 重测失败回退却不写回，下次打开再重测65-180秒循环）。写回后缓存命中秒出。
        const fbBoxes = snapBoxesToLineBands(structuredClone(cachedEntry.boxes), qs, (cachedEntry.bands?.length ? cachedEntry.bands : r.bands) || [], { blankShifts: cachedEntry.blankShifts || {}, anchorBoxes })
        recordRefineBoxesDiag(pageNumber, 'cache-fallback', { task: String(taskId).slice(0, 8), boxes: Object.keys(fbBoxes).length, mode: diagMode, detail: diagDetail(fbBoxes), displayDetail: diagDetail(applyPassageBoxPolicy(structuredClone(fbBoxes), qs, (cachedEntry.bands?.length ? cachedEntry.bands : r.bands) || [])), error: `重测失败（${r.error}）回退历史最佳框` }) // 诊断记吸附后框，与响应同源（此前记吸附前，定性对不上画面）
        await writeBoxCacheEntry({ ...cachedEntry, degradedPartial: true, boxes: fbBoxes, bands: cachedEntry.bands?.length ? cachedEntry.bands : (r.bands || []), shiftV: 3, snapV: BOX_SNAP_VERSION, ...(subsetMode ? { subsetV: 7 } : {}) }).catch(() => {})
        _refineInFlight.delete(inflightKey)
        return res.json({ success: true, cached: true, degraded: true, boxes: applyPassageBoxPolicy(structuredClone(fbBoxes), qs, (cachedEntry.bands?.length ? cachedEntry.bands : r.bands) || []), paperClass, ...boxPagesPayload(fbBoxes) })
      }
      // 量框失败不回退无签名/硬闸不过的旧缓存框（2026-12-19晚实锤）：失败就空框+错误+retryAfter。
      // 本请求内已多测择优仍全不合格，备忘30s防重试风暴自打限流。
      const left = maxCooldownLeftSec(r.error)
      const retryAfterMs = left ? (left + 2) * 1000 : 30000
      _refineFailMemo.set(memoKey, { until: Date.now() + Math.max(30000, retryAfterMs), error: r.error || '未量到框', retryAfterMs })
      _refineInFlight.delete(inflightKey)
      return res.json({ success: true, cached: false, boxes: {}, error: r.error || '未量到框', retryAfterMs })
    }
    _refineFailMemo.delete(memoKey)
    const evidence = { gateVersion: 1, score: r.score ?? null, picked: r.picked ?? null, stemVerified: r.stemVerified === true, anchorSuspect: r.anchorSuspect === true, weakPartial: r.weakPartialAccepted === true, degradedPartial: r.degradedPartialAccepted === true, residualIssues: partialBoxIssues(r.boxes, qs, anchorBoxes, r.bands || []), perQuestion: Object.fromEntries(Object.entries(r.boxes).map(([id, b]) => [id, { top: Math.round(b.y), bottom: Math.round(b.y + b.height) }])), verifiedAt: new Date().toISOString() }
    await writeBoxCacheEntry({ sig: cacheSig, boxes: r.boxes, bands: r.bands || [], stemVerified: r.stemVerified === true, anchorSuspect: r.anchorSuspect === true, weakPartial: r.weakPartialAccepted === true, degradedPartial: r.degradedPartialAccepted === true || hardPartialIssues(partialBoxIssues(r.boxes, qs, anchorBoxes, r.bands || []), { stemVerified: r.stemVerified === true, weakPartial: r.weakPartialAccepted === true }).length > 0, evidence, blankShifts: r.blankShifts || {}, shiftV: 3, snapV: BOX_SNAP_VERSION, ...(subsetMode ? { subsetV: 7 } : {}) })
    _refineInFlight.delete(inflightKey)
    res.json({ success: true, cached: false, boxes: measuredDisplayBoxes, padTop: r.padTop, paperClass, ...boxPagesPayload(r.boxes) })
  } catch (error) {
    if (inflightKey) _refineInFlight.delete(inflightKey)
    console.error('实测题目定位框失败:', error)
    recordRefineBoxesDiag(pageNumber, 'exception', { task: String(taskId).slice(0, 8), error: error.message })
    res.json({ success: false, boxes: {}, error: error.message })
  }
})

// Question search & filter
app.get('/api/questions/search', async (req, res) => {
  try {
    const {
      keyword = '',
      subject = '',
      question_type = '',
      is_correct = '',
      status = '',
      student_id = '',
      limit = '30',
      offset = '0'
    } = req.query

    const conditions = []
    const params = []
    let idx = 1

    // keyword: search across content, answer, analysis (both q and qc)
    if (keyword.trim()) {
      const kw = `%${keyword.trim()}%`
      conditions.push(`(q.content ILIKE $${idx} OR qc.content ILIKE $${idx} OR qc.answer ILIKE $${idx} OR qc.analysis ILIKE $${idx})`)
      params.push(kw)
      idx++
    }

    if (subject) {
      conditions.push(`q.subject = $${idx}`)
      params.push(subject)
      idx++
    }

    if (question_type) {
      conditions.push(`q.question_type = $${idx}`)
      params.push(question_type)
      idx++
    }

    if (is_correct === 'true' || is_correct === 'false') {
      conditions.push(`q.is_correct = $${idx}`)
      params.push(is_correct === 'true')
      idx++
    }

    if (status) {
      conditions.push(`q.status = $${idx}`)
      params.push(status)
      idx++
    }

    if (student_id) {
      conditions.push(`q.student_id = $${idx}`)
      params.push(student_id)
      idx++
    }

    const whereClause = conditions.length > 0 ? 'WHERE ' + conditions.join(' AND ') : ''

    // Count total
    const countResult = await query(
      `SELECT COUNT(*) AS total
       FROM ${TABLES.QUESTIONS} q
       LEFT JOIN ${TABLES.QUESTION_CACHE} qc ON q.cache_id = qc.id
       ${whereClause}`,
      params
    )
    const total = parseInt(countResult.rows[0]?.total || '0', 10)

    const limitNum = Math.min(Math.max(parseInt(limit, 10) || 30, 1), 200)
    const offsetNum = Math.max(parseInt(offset, 10) || 0, 0)

    params.push(limitNum)
    const limitIdx = idx++
    params.push(offsetNum)
    const offsetIdx = idx++

    const { rows } = await query(
      `SELECT q.*,
              qc.content AS _cache_content,
              qc.options AS _cache_options,
              qc.answer AS _cache_answer,
              qc.analysis AS _cache_analysis,
              qc.ai_tags AS _cache_ai_tags,
              a.tikz_status,
              a.processed_at AS asset_processed_at,
              a.last_error AS asset_last_error
       FROM ${TABLES.QUESTIONS} q
       LEFT JOIN ${TABLES.QUESTION_CACHE} qc ON q.cache_id = qc.id
       LEFT JOIN LATERAL (
         SELECT tikz_status, processed_at, last_error
         FROM ${TABLES.QUESTION_ASSETS}
         WHERE question_id = q.id AND asset_type = 'geometry_image'
         ORDER BY created_at DESC LIMIT 1
       ) a ON TRUE
       ${whereClause}
       ORDER BY q.updated_at DESC
       LIMIT $${limitIdx} OFFSET $${offsetIdx}`,
      params
    )

    const merged = rows.map(q => ({
      ...q,
      content: q.content ?? q._cache_content,
      options: q.options ?? q._cache_options,
      answer: q.answer || q._cache_answer,
      analysis: q.analysis || q._cache_analysis,
      ai_tags: q.ai_tags || q._cache_ai_tags
    }))
    for (const qq of merged) {
      delete qq._cache_content
      delete qq._cache_options
      delete qq._cache_answer
      delete qq._cache_analysis
      delete qq._cache_ai_tags
    }

    res.json({ success: true, questions: merged, total, limit: limitNum, offset: offsetNum })
  } catch (error) {
    console.error('题目搜索失败:', error)
    res.status(500).json({ error: error.message })
  }
})

// ── question_assets API ──

/**
 * GET /api/questions/:questionId/assets
 * 获取指定题目的所有资源（几何图、图表等）
 */
app.get('/api/questions/:questionId/assets', async (req, res) => {
  try {
    const { questionId } = req.params
    const { type } = req.query
    let assets
    if (type) {
      assets = await getQuestionAssetsByType(questionId, type)
    } else {
      assets = await getQuestionAssets(questionId)
    }
    res.json({ success: true, assets })
  } catch (error) {
    console.error('获取题目资源失败:', error)
    res.status(500).json({ error: error.message })
  }
})

// [P1-4a] 批量查询每道题的最新 judgement
app.post('/api/judgements/latest', async (req, res) => {
  try {
    const { studentId, questionIds } = req.body
    if (!studentId || !questionIds || !Array.isArray(questionIds) || questionIds.length === 0) {
      return res.json({ success: true, judgements: [] })
    }

    const placeholders = questionIds.map((_, i) => `$${i + 2}`).join(',')
    const { rows } = await query(
      `SELECT DISTINCT ON (question_id) *
       FROM ${TABLES.JUDGEMENTS}
       WHERE student_id = $1 AND question_id IN (${placeholders})
       ORDER BY question_id, created_at DESC`,
      [studentId, ...questionIds]
    )

    res.json({ success: true, judgements: rows })
  } catch (error) {
    console.error('获取最新判定记录失败:', error)
    res.status(500).json({ error: error.message })
  }
})

// 批量查询每道题的全部判定流水（按题分组、时间升序）
// 用途：重建逐次对错时间线（如「跨月重复错」判定），/latest 只能拿到最新一条不够用。
// 返回 history 为 { [questionId]: [ {id, question_id, student_id, source, is_correct, created_at, ...} ] }，
// 入参里没有判定记录的题不会出现在 history 里（调用方按缺失处理）。
app.post('/api/judgements/history', async (req, res) => {
  try {
    const { studentId, questionIds } = req.body
    if (!studentId || !questionIds || !Array.isArray(questionIds) || questionIds.length === 0) {
      return res.json({ success: true, judgements: [], history: {} })
    }

    const placeholders = questionIds.map((_, i) => `$${i + 2}`).join(',')
    // 只取选题口径需要的四列：原先 SELECT * 把 content/answer/student_answer/analysis
    // 等大文本整行返回、还平铺+分组双份发送，免费实例上批量拉取时连接被掐断
    // （2026-12-10 实测 2 道题即 IncompleteRead）。瘦身后返回体积降一个数量级。
    const { rows } = await query(
      `SELECT question_id, is_correct, source, created_at FROM ${TABLES.JUDGEMENTS}
       WHERE student_id = $1 AND question_id IN (${placeholders})
       ORDER BY question_id, created_at ASC`,
      [studentId, ...questionIds]
    )

    const history = {}
    for (const row of rows) {
      if (!history[row.question_id]) history[row.question_id] = []
      history[row.question_id].push(row)
    }

    res.json({ success: true, judgements: rows, history })
  } catch (error) {
    console.error('获取判定流水失败:', error)
    res.status(500).json({ error: error.message })
  }
})

// 判定记录覆盖率：该学生待消化错题里有多少题在 judgements 里至少有一条记录。
// 一次聚合查完（LEFT JOIN 去重计数），不逐题查。
app.get('/api/judgements/coverage', async (req, res) => {
  try {
    const { studentId } = req.query
    if (!studentId) {
      return res.status(400).json({ error: '缺少 studentId' })
    }

    const { rows } = await query(
      `SELECT
         COUNT(*)::int AS total_pending,
         COUNT(j.question_id)::int AS with_judgements
       FROM ${TABLES.WRONG_QUESTIONS} wq
       LEFT JOIN (SELECT DISTINCT question_id, student_id FROM ${TABLES.JUDGEMENTS}) j
         ON j.question_id = wq.question_id::text AND j.student_id = wq.student_id::text
       WHERE wq.student_id = $1 AND wq.status = 'pending'`,
      [studentId]
    )

    const totalPending = rows[0]?.total_pending ?? 0
    const withJudgements = rows[0]?.with_judgements ?? 0
    res.json({
      success: true,
      studentId,
      totalPending,
      withJudgements,
      withoutJudgements: totalPending - withJudgements
    })
  } catch (error) {
    console.error('获取判定覆盖率失败:', error)
    res.status(500).json({ error: error.message })
  }
})

// Wrong Questions
app.post('/api/wrong-questions', async (req, res) => {
  try {
    const { studentId, questionIds } = req.body
    if (!studentId || !questionIds || !Array.isArray(questionIds)) {
      return res.status(400).json({ error: '缺少 studentId 或 questionIds' })
    }

    const existingRows = await query(
      `SELECT question_id FROM ${TABLES.WRONG_QUESTIONS} WHERE student_id = $1 AND question_id = ANY($2)`,
      [studentId, questionIds]
    )
    const existingIds = new Set(existingRows.rows.map(r => r.question_id))
    const newIds = questionIds.filter(id => !existingIds.has(id))

    // 完整性检查 — 用动态口径 checkQuestionCompleteness() 现算（唯一真值源）。
    // 查全部 questionIds 而非只查 newIds：已入册但被隐藏的题也要参与下面的自愈。
    // parent_stem 必须一起查：拆小问后「如图」只留在公共题干，漏查会把缺图题判成完整。
    const { rows: qRows } = await query(
      `SELECT id, content, parent_stem, geometry_image_url, question_type, options, answer FROM ${TABLES.QUESTIONS} WHERE id = ANY($1)`,
      [questionIds]
    )
    const qIdSet = new Set(qRows.map(r => r.id))
    const isCompleteMap = new Map(qRows.map(r => [r.id, checkQuestionCompleteness(r).isComplete]))
    const completeIds = questionIds.filter(id => isCompleteMap.get(id) === true)

    // 写入侧自愈：questions.is_complete 只是动态口径的反范式缓存。questions 有 20+ 处
    // UPDATE 写入点，历史上有 30+ 处根本不回写它，答案/选项/配图入库后被异步
    // 补全时列值长期偏旧（2026-09-11 实测：396 条已入册错题被读口径隐藏 112 条，
    // 近 48h 新入册甚至隐藏 53%）。GET 错题列表按该列过滤，不回写就会出现
    // 「写入成功/已存在，但列表看不到 → 点了没反应」。
    // 范围只限本次提交的题目，不做全表回填（全量走 backfill 脚本）。
    // 必须在 res.json 之前完成——前端 addQuestionToBook 拿到响应后立刻 loadWrongQuestions。
    if (completeIds.length > 0) {
      try {
        await syncQuestionCompleteness(completeIds)
      } catch (e) {
        console.error('[manual-add] is_complete 回写失败（不影响入册结果）:', e.message)
      }
    }

    if (newIds.length === 0) {
      return res.json({ success: true, added: [], skipped: [], alreadyExists: [...existingIds], message: '全部已存在' })
    }

    // 只有确实存在该题、且动态口径判不完整时才算 skipped（保持原有语义）
    const skippedIds = newIds.filter(id => qIdSet.has(id) && isCompleteMap.get(id) !== true)
    const validIds = newIds.filter(id => isCompleteMap.get(id) === true)
    if (skippedIds.length > 0) {
      console.log(`  ⚠️ [manual-add] ${skippedIds.length} 道题不完整，已跳过: ${skippedIds.join(', ')}`)
    }
    if (validIds.length === 0) {
      return res.json({ success: true, added: [], skipped: skippedIds, alreadyExists: [...existingIds], message: '所有题目均不完整' })
    }

    const values = validIds.map((id, i) => `($1, $${i + 2})`).join(',')
    const params = [studentId, ...validIds]

    await query(
      `INSERT INTO ${TABLES.WRONG_QUESTIONS} (student_id, question_id) VALUES ${values} ON CONFLICT DO NOTHING`,
      params
    )

    res.json({ success: true, added: validIds, skipped: skippedIds, alreadyExists: [...existingIds] })
    // [Shadow Mode] 追加写入人工添加错题判定记录
    for (const qId of validIds) {
      createJudgement({
        questionId: qId,
        studentId: studentId,
        source: 'manual_review',
        isCorrect: false,
        metadata: { action: 'manual_add_to_wrong_book' }
      }).catch(e => console.error('[Shadow] judgements写入失败 (人工加错题):', e.message))
    }
  } catch (error) {
    console.error('添加错题失败:', error)
    res.status(500).json({ error: error.message })
  }
})

app.get('/api/wrong-questions/student/:studentId', async (req, res) => {
  try {
    const { studentId } = req.params
    const limit = Math.min(parseInt(req.query.limit) || 100, 500)
    const offset = parseInt(req.query.offset) || 0

    // 读前自愈：已入册但被 questions.is_complete 陈旧值挡住的行（下面主查询按
    // `q.is_complete = TRUE` 过滤会直接漏掉它们）。先按动态口径回写这些题，
    // 本次响应就能带上它们——老师不必"点一次加入"再靠写接口自愈才看得到。
    // 只处理该学生被隐藏的行（上限 200），不做全表扫描；失败不影响列表返回。
    try {
      const { rows: hidden } = await query(
        `SELECT wq.question_id
           FROM ${TABLES.WRONG_QUESTIONS} wq
           JOIN ${TABLES.QUESTIONS} q ON q.id = wq.question_id
          WHERE wq.student_id = $1
            AND q.is_complete IS DISTINCT FROM TRUE
          LIMIT 200`,
        [studentId]
      )
      if (hidden.length > 0) {
        const { updated } = await syncQuestionCompleteness(hidden.map(r => r.question_id))
        if (updated > 0) {
          console.log(`[wrong-book] 读前自愈 is_complete: student=${studentId} 更新 ${updated} 题`)
        }
      }
    } catch (e) {
      console.error('[wrong-book] 读前自愈失败（不影响列表）:', e.message)
    }

    const { rows } = await query(
      `SELECT wq.*,
         CASE WHEN q.id IS NULL THEN NULL ELSE
           jsonb_build_object(
             'id', q.id, 'content', q.content, 'subject', q.subject, 'question_type', q.question_type,
             'knowledge_point', q.knowledge_point, 'source_kind', q.source_kind, 'tags_source', q.tags_source,
             'options', q.options, 'answer', q.answer, 'analysis', q.analysis,
             'ai_tags', CASE WHEN q.ai_tags IS NULL OR q.ai_tags::text = '' THEN '[]'::jsonb ELSE q.ai_tags::jsonb END,
             'manual_tags', CASE WHEN q.manual_tags IS NULL OR q.manual_tags::text = '' THEN '[]'::jsonb ELSE q.manual_tags::jsonb END,
             'image_url', q.image_url, 'images', q.images, 'geometry_image_url', q.geometry_image_url,
             -- 难度星级（difficultyStars）：组卷预览与重打预览必须同一口径，缺了会只在重打链路显示
             'difficulty', q.difficulty,
             -- 多小问（题组）：公共题干 + 小问号 + 原题号，供错题卡片补回被拆行丢掉的公共条件
             'parent_stem', q.parent_stem, 'sub_no', q.sub_no, 'question_number', q.question_number,
             -- 原卷页码（2026-10-15 事故修复）：排卷连排分组键 = task_id + page_number + question_number
             -- （utils/retryPaperOrder.js getQuestionGroupKey）。缺了页码，键退化成 task+题号，
             -- 「整题行」与不同页的「小问行」会被误判同组连排 → 打印卷编号整体少 1，
             -- 与判题端（worker 实时查库有页码）分叉，学生照卷面作答全部错位判给别的题
             -- （数学-1014-01 实锤：卷面 17 的作答判给了卷面 16 的题、18 的作答串到 13 号位）。
             'page_number', q.page_number,
             -- 配图显示链（getGeometryDisplayUrl 入参）：干净产物 + 几何资产状态。
             -- 2026-09-26 补：缺了这几列学生端只能看到整页原图或模糊裁片，干净 SVG/描摹产物永远下不去
             'clean_geometry_svg', q.clean_geometry_svg, 'clean_geometry_image_url', q.clean_geometry_image_url,
             'display_image_type', q.display_image_type, 'tikz_svg_url', q.tikz_svg_url,
             'geometry_manual_override', q.geometry_manual_override,
             -- 归属卷（2026-10-10）：题目行自己挂在哪份 task 上 = 这道题的「原卷」。
             -- 错题本「去原题编辑」靠它定位；此前只有 wrong_questions.last_wrong_task_id
             -- 一条路，而后者在「来路不明（taskId 为空）宁少勿多」（neonService.js:565）
             -- 时会留 NULL ⇒ 实测 36 条错题被白置灰。**纯增量字段：不改不删任何现有键**。
             'task_id', q.task_id,
             'tikz_status', a.tikz_status, 'asset_last_error', a.last_error
           )
         END AS question
       FROM ${TABLES.WRONG_QUESTIONS} wq
       LEFT JOIN ${TABLES.QUESTIONS} q ON q.id = wq.question_id
       LEFT JOIN LATERAL (
         SELECT tikz_status, last_error
           FROM ${TABLES.QUESTION_ASSETS}
          WHERE question_id = q.id AND asset_type = 'geometry_image'
          ORDER BY created_at DESC LIMIT 1
       ) a ON TRUE
       WHERE wq.student_id = $1
         AND (q.is_complete = TRUE OR wq.question_id IS NULL)
       ORDER BY wq.added_at DESC LIMIT $2 OFFSET $3`,
      [studentId, limit, offset]
    )
    // 总条数与生命周期计数：移动端 Tab 计数不再受分页截断影响（兼容旧调用方，忽略即可）
    const { rows: countRows } = await query(
      `SELECT
         COUNT(*)::int AS total,
         COUNT(*) FILTER (WHERE COALESCE(wq.lifecycle_status, 'new') = 'new')::int AS "new",
         COUNT(*) FILTER (WHERE wq.lifecycle_status IN ('review_1', 'review_2'))::int AS review,
         COUNT(*) FILTER (WHERE COALESCE(wq.lifecycle_status, 'new') = 'mastered')::int AS mastered
       FROM ${TABLES.WRONG_QUESTIONS} wq
       LEFT JOIN ${TABLES.QUESTIONS} q ON q.id = wq.question_id
       WHERE wq.student_id = $1
         AND (q.is_complete = TRUE OR wq.question_id IS NULL)`,
      [studentId]
    )
    res.json({
      success: true,
      wrongQuestions: rows,
      total: countRows[0]?.total ?? rows.length,
      counts: countRows[0] || null
    })
  } catch (error) {
    console.error('获取错题失败:', error)
    res.status(500).json({ error: error.message })
  }
})

// [r260 · 2026-10-10 负责人拍板方案A] 跨学生全库错题检索：
// 老师想找"某道题"时往往不预设学生（现有 /student/:studentId 必须先定学生）。
// 搜索范围 = 题干（有档案行走 questions.content，无档案孤儿行走 wrong_questions.content 快照），
// 正确答案一并参与匹配（辅助定位）。只读检索，全量搜（含已掌握），结果带学生名与
// task_id/question_id，前端复用「去原题编辑」链路直达（/grade/task?studentId=&taskId=&q=）。
// 数据规模实测（2026-10-10 探针）：1261 条错题，跨 join ILIKE 仅 73-75ms，无需索引。
//
// [2026-10-14 移动端自由组卷] ⛔ 新增 **可选** studentId 过滤：移动端错题本已有
// currentStudent 上下文，「搜某题 → 勾选多道 → 组卷」必须限定在该生错题范围内，
// 否则会把别的学生的题混进这个学生的重练卷。**不传 = 跨学生全库，PC 既有行为一字不变。**
//     （studentId 校验用局部 studentIdRegex，与本文件其余 6 处路由同一惯例 —— ⛔ 不可提到模块作用域：
//      本文件 :4623 已有模块级 const UUID_RE，重复声明会让整个后端 SyntaxError 起不来。）
app.get('/api/wrong-questions/search', async (req, res) => {
  try {
    const q = String(req.query.q || '').trim()
    const limit = Math.min(parseInt(req.query.limit) || 50, 200)
    const studentId = String(req.query.studentId || '').trim()
    if (!q) {
      return res.json({ success: true, items: [], total: 0 })
    }
    // studentId 只在显式传入时生效；格式非法直接 400，绝不静默「忽略后按全库搜」——
    // 那会让别的学生的题混进当前学生的重练卷，而前端毫无察觉。
    const studentIdRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
    if (studentId && !studentIdRegex.test(studentId)) {
      return res.status(400).json({ error: 'studentId 格式非法', code: 'BAD_STUDENT_ID' })
    }
    // LIKE 通配符转义，防老师输入 % / _ 引发全表模糊
    const like = '%' + q.replace(/[\\%_]/g, (m) => '\\' + m) + '%'
    // [2026-10-13 错题管理扩展] 纯加字段：analysis / answer_source / subject。
    //   answer_source 是给「答案来源标注」用的 —— 老师必须能看出参考答案是练习册
    //   答案库给的（'worksheet'）还是 AI 自动求解的（其余），判定口径唯一收敛在
    //   前端 src/utils/reviewDecision.js#getReferenceAnswerOrigin，后端只透传原始列。
    // [2026-10-14 移动端组卷] 再纯加字段：parent_stem / sub_no / question_number。
    //   移动端错题卡片用 sub_no + question_number 渲染「第10题(2)」小标（与列表接口同源），
    //   搜索结果若缺这三列，小标消失 = 同一道题在两个入口长得不一样。
    // [2026-11-04 移动端难度筛选] 纯加字段：difficulty。
    //   搜索态也要按难度筛选（与列表态共用同一套档位判据），结果行必须带出难度；
    //   列表接口 /wrong-questions/student/:id 早已下发 q.difficulty（:4090），此处对齐。
    // ⛔ 不改现有字段名与语义，PC 端不读新字段即可（纯加法）。
    // ⛔ 口径对齐：与列表接口 /wrong-questions/student/:id 用同一条 is_complete 闸。
    //   不加的话会搜出「列表里根本不显示」的残缺题，老师勾进组卷 → 卷面丢图丢选项，
    //   同一个数据出现两个口径（这正是历次事故的通用形状）。
    const params = [like]
    const filters = [
      `(COALESCE(NULLIF(q.content, ''), wq.content) ILIKE $1
        OR COALESCE(NULLIF(q.answer, ''), wq.correct_answer) ILIKE $1)`,
      `(q.is_complete = TRUE OR wq.question_id IS NULL)`,
    ]
    if (studentId) {
      params.push(studentId)
      filters.push(`wq.student_id = $${params.length}`)
    }
    const whereSql = filters.join(' AND ')
    const { rows } = await query(
      `SELECT wq.id, wq.student_id, s.name AS student_name, wq.question_id,
         wq.lifecycle_status, wq.error_count, wq.practice_count, wq.added_at,
         COALESCE(NULLIF(q.content, ''), wq.content) AS content,
         COALESCE(NULLIF(q.answer, ''), wq.correct_answer) AS correct_answer,
         q.analysis,
         q.answer_source,
         COALESCE(q.subject, wq.subject) AS subject,
         q.parent_stem, q.sub_no, q.question_number,
         q.difficulty,
         q.task_id
       FROM ${TABLES.WRONG_QUESTIONS} wq
       LEFT JOIN ${TABLES.QUESTIONS} q ON q.id = wq.question_id
       JOIN ${TABLES.STUDENTS} s ON s.id = wq.student_id
       WHERE ${whereSql}
       ORDER BY wq.added_at DESC
       LIMIT $${params.length + 1}`,
      [...params, limit]
    )
    // total 用相同条件再数一次（ LIMIT 前的命中总数，供结果区显示"共 N 条"）
    const { rows: countRows } = await query(
      `SELECT COUNT(*)::int AS total
       FROM ${TABLES.WRONG_QUESTIONS} wq
       LEFT JOIN ${TABLES.QUESTIONS} q ON q.id = wq.question_id
       WHERE ${whereSql}`,
      params
    )
    res.json({
      success: true,
      items: rows,
      total: countRows[0]?.total ?? rows.length,
      truncated: (countRows[0]?.total ?? 0) > rows.length
    })
  } catch (error) {
    console.error('错题检索失败:', error)
    res.status(500).json({ error: error.message })
  }
})

// [P0-2a] 按 (student_id, question_id) upsert，修复扫码批改 ID 错配
app.put('/api/wrong-questions/upsert', async (req, res) => {
  try {
    const { studentId, questionId, status, lifecycleStatus, isCorrect } = req.body
    if (!studentId || !questionId) {
      return res.status(400).json({ error: '缺少 studentId 或 questionId' })
    }

    // 完整性检查 — 不完整的题目不能添加/更新错题本
    // parent_stem 必须一起查：拆小问后「如图」只留在公共题干（见 questionCompleteness.js）。
    const { rows: qRows } = await query(
      `SELECT content, parent_stem, geometry_image_url, question_type, options, answer FROM ${TABLES.QUESTIONS} WHERE id = $1`,
      [questionId]
    )
    if (qRows.length > 0) {
      const { isComplete, issues } = checkQuestionCompleteness(qRows[0])
      if (!isComplete) {
        return res.status(422).json({ error: '题目不完整', issues })
      }
    }

    // 查找已有记录（按 student_id + question_id 唯一约束）
    let { rows } = await query(
      `SELECT id FROM ${TABLES.WRONG_QUESTIONS} WHERE student_id = $1 AND question_id = $2`,
      [studentId, questionId]
    )

    let wqId
    if (rows.length === 0) {
      const { rows: inserted } = await query(
        `INSERT INTO ${TABLES.WRONG_QUESTIONS} (student_id, question_id, status, error_count, practice_count, added_at, last_wrong_at, created_at, updated_at)
         VALUES ($1, $2, 'pending', 1, 1, NOW(), NOW(), NOW(), NOW())
         RETURNING id`,
        [studentId, questionId]
      )
      wqId = inserted[0].id
    } else {
      wqId = rows[0].id
      // 现有记录：递增 practice_count
      await query(
        `UPDATE ${TABLES.WRONG_QUESTIONS} SET practice_count = practice_count + 1, updated_at = NOW() WHERE id = $1`,
        [wqId]
      )
    }

    // 动态构建 UPDATE SET（状态/生命周期）
    const setClauses = ["updated_at = NOW()"]
    const params = []
    if (status) { params.push(status); setClauses.push(`status = $${params.length}`) }
    if (lifecycleStatus) { params.push(lifecycleStatus); setClauses.push(`lifecycle_status = $${params.length}`) }

    if (setClauses.length > 1) {
      params.push(wqId)
      await query(
        `UPDATE ${TABLES.WRONG_QUESTIONS} SET ${setClauses.join(', ')} WHERE id = $${params.length}`,
        params
      )
    }

    // 同步更新 questions 表的 is_correct
    if (isCorrect !== undefined) {
      await query(
        `UPDATE ${TABLES.QUESTIONS} SET is_correct = $1, updated_at = NOW() WHERE id = $2`,
        [isCorrect, questionId]
      )
    }

    // [Shadow Mode] 追加写入人工复审判定记录
    createJudgement({
      questionId,
      studentId,
      source: 'manual_review',
      isCorrect: isCorrect ?? null,
      metadata: { status, lifecycleStatus, wrongQuestionId: wqId }
    }).catch(e => console.error('[Shadow] judgements写入失败 (upsert):', e.message))

    res.json({ success: true, wrongQuestionId: wqId })
  } catch (error) {
    console.error('Upsert错题失败:', error)
    res.status(500).json({ error: error.message })
  }
})

// 批量 upsert 错题状态（Phase 1 优化）
app.put('/api/wrong-questions/batch-upsert', async (req, res) => {
  try {
    const { studentId, results } = req.body

    if (!studentId || !Array.isArray(results) || results.length === 0) {
      return res.status(400).json({ error: '缺少 studentId 或 results 数组' })
    }

    const successIds = []
    const failures = []

    // 批量处理每个题目
    for (const result of results) {
      const { questionId, status, isCorrect } = result

      if (!questionId) {
        failures.push({ questionId, error: '缺少 questionId' })
        continue
      }

      try {
        // 查找已有记录
        let { rows } = await query(
          `SELECT id FROM ${TABLES.WRONG_QUESTIONS} WHERE student_id = $1 AND question_id = $2`,
          [studentId, questionId]
        )

        let wqId
        if (rows.length === 0) {
          // 创建新记录
          const { rows: inserted } = await query(
            `INSERT INTO ${TABLES.WRONG_QUESTIONS} (student_id, question_id, status, error_count, practice_count, added_at, last_wrong_at, created_at, updated_at)
             VALUES ($1, $2, $3, 1, 1, NOW(), NOW(), NOW(), NOW())
             RETURNING id`,
            [studentId, questionId, status || 'pending']
          )
          wqId = inserted[0].id
        } else {
          wqId = rows[0].id
          // 更新现有记录
          await query(
            `UPDATE ${TABLES.WRONG_QUESTIONS}
             SET status = $1, practice_count = practice_count + 1, updated_at = NOW()
             WHERE id = $2`,
            [status || 'pending', wqId]
          )
        }

        // 同步更新 questions 表的 is_correct
        if (isCorrect !== undefined) {
          await query(
            `UPDATE ${TABLES.QUESTIONS} SET is_correct = $1, updated_at = NOW() WHERE id = $2`,
            [isCorrect, questionId]
          )
        }

        // [Shadow Mode] 追加写入人工复审判定记录
        createJudgement({
          questionId,
          studentId,
          source: 'manual_review',
          isCorrect: isCorrect ?? null,
          metadata: { status, wrongQuestionId: wqId, batchUpsert: true }
        }).catch(e => console.error('[Shadow] judgements写入失败 (batch-upsert):', e.message))

        successIds.push(questionId)
      } catch (error) {
        console.error(`批量处理失败 questionId=${questionId}:`, error.message)
        failures.push({ questionId, error: error.message })
      }
    }

    res.json({
      success: true,
      total: results.length,
      successCount: successIds.length,
      failureCount: failures.length,
      successIds,
      failures
    })
  } catch (error) {
    console.error('批量Upsert错题失败:', error)
    res.status(500).json({ error: error.message })
  }
})

app.put('/api/wrong-questions/:id', async (req, res) => {
  try {
    const { id } = req.params
    const { status, lifecycle_status, student_answer } = req.body

    // 动态构建 SET 子句
    const setClauses = ["updated_at = NOW()"]
    const params = []
    if (status) { params.push(status); setClauses.push(`status = $${params.length}`) }
    if (lifecycle_status) { params.push(lifecycle_status); setClauses.push(`lifecycle_status = $${params.length}`) }
    if (student_answer) { params.push(student_answer); setClauses.push(`student_answer = $${params.length}`) }

    if (setClauses.length > 1) {
      params.push(id)
      await query(
        `UPDATE ${TABLES.WRONG_QUESTIONS} SET ${setClauses.join(', ')} WHERE id = $${params.length}`,
        params
      )
    }

    res.json({ success: true, message: '状态已更新' })

    // [Shadow Mode] 追加写入人工复审判定记录（错题状态变更）
    // judgements 的 student_id / question_id 都是 NOT NULL，而本路由只拿得到
    // wrong_questions.id，必须先回读这一行取真实 student_id 与 question_id。
    // （2026-10-15 r288 修复：此前两列都没传、question_id 还错传成错题行 id，
    //  每次状态变更都必然 23502 失败后被 .catch 吞掉，人工复审审计全程静默丢失；
    //  且 /api/judgements/latest 按 question_id 反查，错传的 id 永远匹配不上。）
    // 自包含错题（question_id 为 NULL）没有可归属的题目行，跳过并留痕。
    let wqRow = null
    try {
      const { rows: wqRows } = await query(
        `SELECT student_id, question_id FROM ${TABLES.WRONG_QUESTIONS} WHERE id = $1`,
        [id]
      )
      wqRow = wqRows[0] || null
    } catch (e) {
      console.error('[Shadow] 人工复审审计回读失败:', e.message)
    }
    if (wqRow?.student_id && wqRow?.question_id) {
      createJudgement({
        questionId: wqRow.question_id,
        studentId: wqRow.student_id,
        source: 'manual_review',
        metadata: { updatedStatus: status, wrongQuestionId: id }
      }).catch(e => console.error('[Shadow] judgements写入失败 (人工复审):', e.message))
    } else if (wqRow) {
      console.warn(`[Shadow] 人工复审审计跳过：wrong_questions=${id} 缺 student_id/question_id（自包含错题无 question_id）`)
    }

  } catch (error) {
    console.error('更新错题状态失败:', error)
    res.status(500).json({ error: error.message })
  }
})

app.delete('/api/wrong-questions/:id', async (req, res) => {
  try {
    const { id } = req.params
    await query(`DELETE FROM ${TABLES.WRONG_QUESTIONS} WHERE id = $1`, [id])
    res.json({ success: true, message: '错题已移出' })
  } catch (error) {
    console.error('删除错题失败:', error)
    res.status(500).json({ error: error.message })
  }
})

// Generated Exams

/**
 * 错题卷「整题入卷」扩展（2026-11-04 负责人口径）。
 *
 * 老师勾的是错题（往往只是某道大题的一个小问），但学生需要看到整道题：
 * 同 task+页+题号的其余小问一并入卷，卷面才会连排成「10(1). 10(2). 10(3).」。
 * 判据与放弃条件见 utils/questionGroupExpand.js 文件头（空 sub_no 兄弟、
 * 同 sub 内容冲突、parent_stem 不一致的组一律不扩展）。
 *
 * 组卷侧同样会调一次（POST /api/generated-exams）作为兜底，本端点供需要
 * **先拿到完整题单再渲染**的调用方（周报再测卷 / 移动端打印预览）提前展开。
 */
app.post('/api/questions/expand-groups', async (req, res) => {
  try {
    const { ids } = req.body || {}
    if (!Array.isArray(ids) || ids.length === 0) {
      return res.json({ success: true, questionIds: [], groups: [], addedCount: 0 })
    }
    const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
    const validIds = ids.map(String).filter((id) => uuidRegex.test(id))
    if (validIds.length === 0) {
      return res.json({ success: true, questionIds: [], groups: [], addedCount: 0 })
    }
    const result = await expandQuestionIdsForPaper(validIds)
    return res.json({
      success: true,
      questionIds: result.ids,
      groups: result.groups,
      addedCount: result.addedCount,
    })
  } catch (error) {
    // 扩展是「让卷子更完整」的增强，失败不能让老师组不了卷 —— 返回原题单由调用方继续。
    console.error('[expand-groups] 整题展开失败，退回原题单:', error.message)
    return res.json({ success: false, questionIds: req.body?.ids || [], groups: [], addedCount: 0, error: error.message })
  }
})

// 整卷拆段诊断开关（2026-12-28）：老师确认停每日计划后，期末复习/Day 命名
// 的每日卷在组卷入口直接拒发（生成脚本读开关的服务端落点）；开关未开或
// 查询失败一律放行，绝不因诊断模块故障堵住正常组卷。
async function dailyReviewStoppedGate(name) {
  if (!isDailyReviewExamName(name)) return false
  try {
    const { rows } = await query(`SELECT value FROM diag_switches WHERE key = 'daily_review_stopped'`)
    return !!rows[0]?.value?.stopped
  } catch { return false }
}

app.post('/api/generated-exams', async (req, res) => {
  try {
    const { studentId, name, questionIds } = req.body
    if (!studentId || !name || !questionIds || !Array.isArray(questionIds)) {
      return res.status(400).json({ error: '缺少 studentId、name 或 questionIds' })
    }
    if (await dailyReviewStoppedGate(name)) {
      return res.status(409).json({ error: '每日复习计划已停（整卷拆段诊断切换），不再生成期末复习卷', code: 'DAILY_REVIEW_STOPPED' })
    }

    // 整题入卷（兜底）：任何入口建卷都把「多小问大题」补全，question_ids 是判题
    // 的唯一依据，必须与卷面渲染的题单同源 —— 所以扩展只能发生在这里或调用方
    // 显式先调 /api/questions/expand-groups，前端不得自己另拼一份。
    let finalQuestionIds = questionIds
    let expansion = null
    try {
      const expanded = await expandQuestionIdsForPaper(questionIds)
      finalQuestionIds = expanded.ids
      expansion = { addedCount: expanded.addedCount, groups: expanded.groups }
      if (expanded.addedCount > 0) {
        console.log(`[generated-exams] 整题入卷：+${expanded.addedCount} 个小问（${expanded.groups.length} 道大题补全）`)
      }
    } catch (e) {
      console.error('[generated-exams] 整题展开失败，按原题单建卷:', e.message)
    }

    const { rows } = await query(
      `INSERT INTO ${TABLES.GENERATED_EXAMS} (student_id, name, question_ids)
       VALUES ($1, $2, $3) RETURNING *`,
      [studentId, name, JSON.stringify(finalQuestionIds)]
    )

    res.status(201).json({ success: true, exam: rows[0], expansion })
  } catch (error) {
    console.error('创建错题卷失败:', error)
    res.status(500).json({ error: error.message })
  }
})

// 补题组卷（2026-12-24 负责人拍板：候翔宇回炉池见底，补上海真题同类题）。
// 外部真题不在 questions 表里，先把题面+参考答案落 questions（task_id 为空、
// 不挂任何作业任务，不进错题本），再按同一口径建 generated_exams，
// 打印/扫码批改/判定链与错题重练卷完全一致。同名卷已存在直接 409，防重复生成。
app.post('/api/generated-exams/with-questions', async (req, res) => {
  try {
    const { studentId, name, questions } = req.body
    if (!studentId || !name || !Array.isArray(questions) || questions.length === 0) {
      return res.status(400).json({ error: '缺少 studentId、name 或 questions' })
    }
    if (await dailyReviewStoppedGate(name)) {
      return res.status(409).json({ error: '每日复习计划已停（整卷拆段诊断切换），不再生成期末复习卷', code: 'DAILY_REVIEW_STOPPED' })
    }
    for (const q of questions) {
      if (!q?.content || !String(q.answer ?? '').trim()) {
        return res.status(400).json({ error: '每道补题必须有题面和参考答案，缺答案不入卷' })
      }
    }
    const { rows: dup } = await query(
      `SELECT id FROM ${TABLES.GENERATED_EXAMS} WHERE student_id = $1 AND name = $2 LIMIT 1`,
      [studentId, name]
    )
    if (dup.length > 0) return res.status(409).json({ error: '同名卷已存在', examId: dup[0].id })

    const questionIds = []
    for (const q of questions) {
      const { rows } = await query(
        `INSERT INTO ${TABLES.QUESTIONS} (task_id, student_id, content, options, answer, status, question_type, subject, analysis, is_complete)
         VALUES (NULL, $1, $2, $3, $4, 'pending', $5, $6, $7, $8) RETURNING id`,
        [studentId, q.content, JSON.stringify(normalizeOptions(q.options || [])), String(q.answer),
         ['choice', 'fill', 'answer', 'judge'].includes(q.question_type) ? q.question_type : 'answer',
         q.subject || '数学', q.analysis || '',
         checkQuestionCompleteness({ content: q.content, options: q.options, answer: q.answer, question_type: q.question_type }).isComplete]
      )
      questionIds.push(rows[0].id)
    }
    const { rows: examRows } = await query(
      `INSERT INTO ${TABLES.GENERATED_EXAMS} (student_id, name, question_ids)
       VALUES ($1, $2, $3) RETURNING *`,
      [studentId, name, JSON.stringify(questionIds)]
    )
    res.status(201).json({ success: true, exam: examRows[0], questionIds })
  } catch (error) {
    console.error('补题组卷失败:', error)
    res.status(500).json({ error: error.message })
  }
})

// 给一批 generated_exams 行附统计（答卷行 / 对错未判定 / 结算快照）。
// 旧实现是「每个学生调一次接口、接口内 4 条查询串行」；批改中心全量视图
// 十几个学生 = 三十多个请求排队，正是「正在同步 AI 批改任务」一直慢的根源
// （2026-12-24 负责人报障）。现在统计逻辑抽成一份：单学生接口与批改中心
// 一次拿全接口共用，内部三条独立查询并行，不再串行等。
async function attachGeneratedExamStats(rows) {
    // 答卷汇总（2026-09-14）：移动端列表要区分「等待作答 / 已提交答卷 / 正在批改 / 等待复核」，
    // 但 exam.status 只能区分「是否结算」，判断「有没有交卷」的唯一判据是
    // tasks.generated_exam_id = exam.id 的行是否存在（与 PC 单一口径
    // src/workbench/utils/retryPaperState.js 完全一致，两端不许各判一套）。
    // 这里按卷返回全部答卷行（含 created_at，供前端「取最新一次」排序），纯粹只读扩展。
    const examIds = rows.map(e => e.id)
    // 批量计算所有试卷的统计（1 次查询替代 N 次 per-exam 查询）
    // 2026-09-14：正确/错误/未判定的归类统一走 server/utils/questionResultCaliber.js ——
    // **人工复核结论（review_status）优先于 AI 判定**，与前端 effectiveIsCorrect / 结算
    // gradeGeneratedExam 同源。此前这里只数 is_correct，老师改判的结果不会体现在
    // 家长看到的分数上（全库 7 份已批改卷里 6 份两套口径不一致）。
    const allQIds = [...new Set(rows.flatMap(e => e.question_ids || []))]
    // ⛔ 2026-12-15 历史卷快照（列表）：已结算卷的统计以本卷结算审计为准，
    // 共用题目行后来被改判不改写历史卷成绩。无结算审计回退题目行现值。
    const [sheetRows, qRows, settleRows] = await Promise.all([
      examIds.length > 0
        ? query(
            `SELECT id, generated_exam_id, status, created_at FROM ${TABLES.TASKS}
             WHERE generated_exam_id = ANY($1::uuid[])
             ORDER BY created_at ASC`,
            [examIds]
          ).then(r => r.rows)
        : Promise.resolve([]),
      allQIds.length > 0
        ? query(
            `SELECT id, is_correct, answer_source, review_status, confidence, ai_answer_risk_reason, student_answer, deleted_at FROM ${TABLES.QUESTIONS} WHERE id = ANY($1::uuid[])`,
            [allQIds]
          ).then(r => r.rows)
        : Promise.resolve([]),
      examIds.length > 0
        ? query(
            `SELECT metadata->>'settlement_key' AS k, question_id, is_correct
               FROM ${TABLES.JUDGEMENTS}
              WHERE metadata->>'settlement_key' = ANY($1::text[])
              ORDER BY created_at ASC`,
            [examIds.map(id => `generated_exam:${id}:final`)]
          ).then(r => r.rows).catch(() => [])
        : Promise.resolve([]),
    ])
    const sheetsByExam = new Map()
    for (const sheet of sheetRows) {
      if (!sheetsByExam.has(sheet.generated_exam_id)) sheetsByExam.set(sheet.generated_exam_id, [])
      sheetsByExam.get(sheet.generated_exam_id).push(sheet)
    }
    const qCorrectMap = new Map()
    for (const q of qRows) {
      qCorrectMap.set(q.id, q)
    }
    const settleByExam = new Map()
    for (const r of settleRows) {
      const examId = String(r.k).split(':')[1]
      if (!settleByExam.has(examId)) settleByExam.set(examId, new Map())
      settleByExam.get(examId).set(r.question_id, r.is_correct)
    }

    return rows.map(exam => {
      const qIds = exam.question_ids || []
      // ⛔ 2026-12-15 答案准确性底线：没交卷的卷不许显示判定统计。
      // 题目行与原作业共用，is_correct 是原作业旧结论；旧实现照常计数，
      // 未交卷显示「3对3错」（余晨瑞 Day04 实证），选题/周报会被误导。
      const hasSheet = (sheetsByExam.get(exam.id) || []).length > 0
      const settled = settleByExam.get(exam.id)
      const summary = !hasSheet
        ? { correct: 0, wrong: 0, unjudged: qIds.length, excluded: 0 }
        : settled && settled.size > 0
          ? qIds.reduce((acc, qid) => {
              const v = settled.get(qid)
              if (v === true) acc.correct++
              else if (v === false) acc.wrong++
              else acc.unjudged++
              return acc
            }, { correct: 0, wrong: 0, unjudged: 0, excluded: 0 })
          : summarizeQuestionResults(qIds.map(qid => qCorrectMap.get(qid)))
      // not_answered_count 沿用旧字段名（前端 apiService 已透传），语义 = 「未判定」：
      // AI 给不出结论（is_correct IS NULL）或老师标了排除。未作答按既定口径并入 wrong。
      const { correct: correct_count, wrong: wrong_count, unjudged: not_answered_count, excluded: excluded_count } = summary
      // 2027-01-02「已完成有待定点进去无事可做」：not_answered_count 是结算快照
      // （历史成绩口径，题目后来在原作业/别卷被判掉也不改写），而复核页读题目
      // 现值判待处理。快照待定>0、现值已全确认的卷会挂在「已完成有待定」里，
      // 点进去只有完成态。另给活数 actionable_unjudged_count：与复核页
      // needsHumanAttention 同口径（未判定/低置信判对/判错且参考存疑，人工已定
      // 与空题终态不计），批改中心「已完成有待定」只认活数，成绩快照不动。
      const actionable_unjudged_count = !hasSheet ? 0 : qIds.reduce((n, qid) => {
        const q = qCorrectMap.get(qid)
        if (!q || q.deleted_at || q.review_status) return n
        const stu = String(q.student_answer || '').trim()
        if (q.answer_source === 'blank' && (stu === '' || stu === '未作答')) return n
        if (q.is_correct == null) return n + 1
        if (q.is_correct === true && (q.confidence == null || q.confidence < 0.5)) return n + 1
        if (q.is_correct === false && String(q.ai_answer_risk_reason || '').trim()) return n + 1
        return n
      }, 0)
      return {
        ...exam,
        correct_count, wrong_count, not_answered_count, excluded_count, actionable_unjudged_count, total_count: qIds.length,
        // 该卷的答卷行（学生每交一次一条，按 created_at 升序）。空数组 = 学生还没交卷。
        answer_sheets: sheetsByExam.get(exam.id) || []
      }
    })
}

app.get('/api/generated-exams/student/:studentId', async (req, res) => {
  try {
    const { studentId } = req.params
    const limit = Math.min(parseInt(req.query.limit) || 50, 200)
    const offset = parseInt(req.query.offset) || 0
    const { rows } = await query(
      `SELECT id, student_id, name, question_ids, status, retry_task_id, created_at, updated_at
       FROM ${TABLES.GENERATED_EXAMS} WHERE student_id = $1
       ORDER BY created_at DESC LIMIT $2 OFFSET $3`,
      [studentId, limit, offset]
    )
    const examsWithStats = await attachGeneratedExamStats(rows)
    res.json({ success: true, generatedExams: examsWithStats })
  } catch (error) {
    console.error('获取错题卷失败:', error)
    res.status(500).json({ error: error.message })
  }
})

// 按 ID 查询单个组卷（扫码批改：二维码只含组卷ID，扫码后拉取详情）
app.get('/api/generated-exams/:id', async (req, res) => {
  try {
    const { id } = req.params
    const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
    if (!uuidRegex.test(id)) {
      return res.status(400).json({ error: '无效的试卷ID' })
    }
    const { rows } = await query(
      `SELECT e.*, s.name AS student_name
       FROM ${TABLES.GENERATED_EXAMS} e
       LEFT JOIN ${TABLES.STUDENTS} s ON s.id = e.student_id
       WHERE e.id = $1`,
      [id]
    )
    if (rows.length === 0) {
      return res.status(404).json({ error: '试卷不存在' })
    }
    res.json({ success: true, exam: rows[0] })
  } catch (error) {
    console.error('获取组卷失败:', error)
    res.status(500).json({ error: error.message })
  }
})

app.delete('/api/generated-exams/:id', async (req, res) => {
  try {
    const { id } = req.params
    const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
    if (!uuidRegex.test(id)) {
      return res.status(400).json({ error: '无效的试卷ID' })
    }
    await query(`DELETE FROM ${TABLES.GENERATED_EXAMS} WHERE id = $1`, [id])
    res.json({ success: true, message: '错题卷已删除' })
  } catch (error) {
    console.error('删除错题卷失败:', error)
    res.status(500).json({ error: error.message })
  }
})

// 删除重练卷并回滚（拿错试卷作答）：答卷软删、题目判定恢复到交卷前、
// 本卷判定流水删除、掌握度扣减、错题档位按结算前快照恢复。
// 说不清的情况（人工改判过 / 旧卷已结算无快照 / 别的卷动过同一题）
// 服务端 409 拒绝并说明原因，绝不猜测恢复。见 generatedExamRollbackService。
app.post('/api/generated-exams/:id/delete-with-rollback', async (req, res) => {
  try {
    const { id } = req.params
    const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
    if (!uuidRegex.test(id)) {
      return res.status(400).json({ error: '无效的试卷ID' })
    }
    if (req.body?.confirm !== true) {
      return res.status(400).json({ error: '删除并回滚需要确认（confirm=true）' })
    }
    const summary = await deleteGeneratedExamWithRollback({ examId: id })
    res.json({ success: true, message: '试卷已删除，判定与掌握度已恢复到交卷前', summary })
  } catch (error) {
    console.error('删除错题卷并回滚失败:', error)
    res.status(error.statusCode || 500).json({ error: error.message })
  }
})

// 组卷「批改详情」只读数据源（移动端 ExamDetailModal → 标注视图专用）。
// 场景：晚托班老师在手机上打开一份已出结果的重练卷，要看答卷图上每题的勾/叉
// 标注，对照学生手里的纸质卷讲题。PC 批改页（PaperViewerPanel paper 模式）已有
// 同款能力，本端点把它的数据链路原样开放给移动端 —— **纯只读**，不写任何字段。
//
// 数据口径与 PC 完全同源（不许各判一套）：
//   · 页图：tasks.generated_exam_id = exam.id 的全部答卷行按 created_at 升序，
//     行内 images JSONB 展开成页（多图行 page_number 1..n；与 reviewStore
//     currentPaperPages 的展开规则一致）。
//   · 定位框：只认 task.result.retryAlign 的【答卷图坐标系】框（worker 逐页 OCR
//     写死 pageNumber=行内 1-based）；取框优先级 = text_bbox ∪ image_bbox 并集 →
//     回退 block_coordinates → 无框不画。绝不回退题目行自身坐标（那是原作业图）。
//     旧记录缺 pageNumber 视为该行第 1 页（旧管线只 OCR 首页，与 PC 同款兼容）。
//   · 判定：questions.is_correct/review_status，人工复核优先（classifyQuestionResult，
//     与结算/移动端分数同一口径）。retryAlign 里自带的 isCorrect 只是当时快照，
//     不采用 —— 老师复核改判后必须以 questions 表为准。
//   · 题目内容：marks[].question 透出题干/选项/答案/解析（questions 表，与几何对位解耦），
//     供移动端逐题卡片展示；查不到为 null，视图降级 —— 绝不用 OCR 文本伪造题干。
//   · 多次交卷 / 分批上传：同一 questionId 出现在多行时，后写者覆盖（最新提交为准）。
app.get('/api/generated-exams/:id/grading-detail', async (req, res) => {
  try {
    const { id } = req.params
    if (!UUID_RE.test(id)) {
      return res.status(400).json({ error: '无效的试卷ID' })
    }
    const { rows: examRows } = await query(
      `SELECT id, question_ids, status FROM ${TABLES.GENERATED_EXAMS} WHERE id = $1`,
      [id]
    )
    if (examRows.length === 0) {
      return res.status(404).json({ error: '试卷不存在' })
    }
    const exam = examRows[0]
    const questionIds = Array.isArray(exam.question_ids) ? exam.question_ids : []

    // 答卷行：与 PC _pageTasks 同款归拢（判「有没有交卷」的唯一依据）
    const { rows: sheetRows } = await query(
      `SELECT id, status, images, result, created_at FROM ${TABLES.TASKS}
       WHERE generated_exam_id = $1
       ORDER BY created_at ASC`,
      [id]
    )

    // ── 页图展开 + 对位明细：几何/对位口径在 server/utils/gradingDetailView.js
    //      （唯一口径，test/gradingDetailView.test.mjs 锁死）──
    const verdictByQuestion = new Map()
    const questionById = new Map()
    if (questionIds.length > 0) {
      const placeholders = questionIds.map((_, i) => `$${i + 1}`).join(',')
      const { rows: qRows } = await query(
        `SELECT id, is_correct, review_status, answer_source, student_answer,
                content, options, answer, analysis, question_type, question_number,
                ai_self_check_passed, ai_self_check_issues
         FROM ${TABLES.QUESTIONS} WHERE id IN (${placeholders})`,
        questionIds
      )
      // ⛔ 2026-12-15：没交卷时判定/学生答案一律空——题目行是原作业共用行，
      // 旧结论冒充本卷成绩（余晨瑞 Day04 未交卷显示 3对3错实证）。
      const hasSheet = sheetRows.length > 0
      for (const qr of qRows) {
        verdictByQuestion.set(qr.id, hasSheet ? classifyQuestionResult(qr) : 'unjudged')
        // 逐题卡片内容（题干/选项/答案/解析）随 marks 透出，查不到的题按 null 降级
        questionById.set(qr.id, {
          content: qr.content ?? '',
          options: Array.isArray(qr.options) ? qr.options : [],
          answer: qr.answer ?? '',
          analysis: qr.analysis ?? '',
          questionType: qr.question_type ?? null,
          questionNumber: qr.question_number ?? null,
          // ⛔ 2026-12-15 移动端来源标注：答案库 vs AI 解答，老师先怀疑谁要有依据
          referenceOrigin: qr.answer_source === 'worksheet' ? '答案库' : 'AI 解答',
          aiSelfCheckPassed: qr.ai_self_check_passed ?? null,
          aiSelfCheckIssues: Array.isArray(qr.ai_self_check_issues) ? qr.ai_self_check_issues : [],
          // 供 buildGradingDetailView 做学生答案展示归一：以题目行最新值
          // 为准（老师按手批修正后显示修正值），blank 时恒空，不让
          // retryAlign 快照里的 OCR 误读/幻觉答案继续冒充（见该文件注释）
          answerSource: hasSheet ? (qr.answer_source ?? null) : null,
          studentAnswer: hasSheet ? (qr.student_answer ?? null) : null,
        })
      }
    }
    // ⛔ 2026-12-15 历史卷快照：本卷已有结算审计时，判定以本卷结算为准，
    // 不看共用题目行现值——同一道题后来在别的卷/作业被改判，不许改写
    // 这份历史卷的成绩。无结算审计（未完成复核）才回退题目行现值。
    if (sheetRows.length > 0 && questionIds.length > 0) {
      const { rows: settleRows } = await query(
        `SELECT question_id, is_correct FROM ${TABLES.JUDGEMENTS}
          WHERE metadata->>'settlement_key' = $1
            AND question_id = ANY($2::text[])
          ORDER BY created_at ASC`,
        [`generated_exam:${id}:final`, questionIds.map(String)]
      ).catch(() => ({ rows: [] }))
      for (const r of settleRows) {
        verdictByQuestion.set(r.question_id,
          r.is_correct === true ? 'correct' : r.is_correct === false ? 'wrong' : 'unjudged')
      }
    }
    const { pages, marks } = buildGradingDetailView(
      questionIds,
      sheetRows,
      qid => verdictByQuestion.get(qid) || 'unjudged',
      qid => questionById.get(qid) || null
    )

    res.json({
      success: true,
      detail: {
        examId: id,
        status: exam.status,
        totalPages: pages.length,
        hasAnswerSheet: sheetRows.length > 0,
        pages,
        marks,
      },
    })
  } catch (error) {
    console.error('获取组卷批改详情失败:', error)
    res.status(500).json({ error: error.message })
  }
})

// 更新组卷题单/名称 —— 仅供「周报再测卷幂等复用」使用。
// 守卫：已批改的卷判题结果挂在 question_ids 上，禁止改；已有答卷任务（tasks.generated_exam_id）
// 引用的卷正在批改链路中，改了会导致 worker 判错题单，禁止改。
app.put('/api/generated-exams/:id', async (req, res) => {
  try {
    const { id } = req.params
    const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
    if (!uuidRegex.test(id)) {
      return res.status(400).json({ error: '无效的试卷ID' })
    }
    const { rows } = await query(`SELECT id, status FROM ${TABLES.GENERATED_EXAMS} WHERE id = $1`, [id])
    if (rows.length === 0) return res.status(404).json({ error: '试卷不存在' })
    if (rows[0].status === 'graded') {
      return res.status(409).json({ error: '该卷已批改，不能修改题单' })
    }
    const { rows: linked } = await query(
      `SELECT id FROM ${TABLES.TASKS} WHERE generated_exam_id = $1 LIMIT 1`,
      [id]
    )
    if (linked.length > 0) {
      return res.status(409).json({ error: '该卷已有答卷任务引用，不能修改题单' })
    }
    const sets = []
    const params = []
    if (Array.isArray(req.body.questionIds)) {
      params.push(JSON.stringify(req.body.questionIds))
      sets.push(`question_ids = $${params.length}`)
    }
    if (typeof req.body.name === 'string' && req.body.name.trim()) {
      params.push(req.body.name.trim())
      sets.push(`name = $${params.length}`)
    }
    if (sets.length === 0) return res.status(400).json({ error: '没有需要更新的字段' })
    params.push(id)
    const { rows: updated } = await query(
      `UPDATE ${TABLES.GENERATED_EXAMS} SET ${sets.join(', ')}, updated_at = NOW() WHERE id = $${params.length} RETURNING *`,
      params
    )
    res.json({ success: true, exam: updated[0] })
  } catch (error) {
    console.error('更新组卷失败:', error)
    res.status(500).json({ error: error.message })
  }
})

// 标记错题卷为已批改
app.put('/api/generated-exams/:id/graded', async (req, res) => {
  try {
    const { id } = req.params
    const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
    if (!uuidRegex.test(id)) {
      return res.status(400).json({ error: '无效的试卷ID' })
    }
    await query(
      `UPDATE ${TABLES.GENERATED_EXAMS} SET status = 'graded', updated_at = NOW() WHERE id = $1`,
      [id]
    )
    res.json({ success: true, message: '错题卷已标记为已批改' })
  } catch (error) {
    console.error('标记错题卷失败:', error)
    res.status(500).json({ error: error.message })
  }
})

// ===== 错题重练任务入口（二维码 = /retry-task/:id） =====
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

// 错题重练任务详情（入口页拉取）：学生/名称/题数/状态 + 关联批改任务状态
app.get('/api/retry-tasks/:id', async (req, res) => {
  try {
    const { id } = req.params
    if (!UUID_RE.test(id)) return res.status(400).json({ error: '无效的任务ID' })
    const { rows } = await query(
      `SELECT e.*, s.name AS student_name
       FROM ${TABLES.GENERATED_EXAMS} e
       LEFT JOIN ${TABLES.STUDENTS} s ON s.id = e.student_id
       WHERE e.id = $1`,
      [id]
    )
    if (rows.length === 0) return res.status(404).json({ error: '任务不存在' })
    const exam = rows[0]
    let gradingTask = null
    if (exam.retry_task_id) {
      const { rows: tRows } = await query(
        `SELECT id, status, result, image_url, original_name, created_at FROM ${TABLES.TASKS} WHERE id = $1`,
        [exam.retry_task_id]
      )
      if (tRows.length) gradingTask = tRows[0]
    }
    res.json({ success: true, task: { ...exam, gradingTask } })
  } catch (error) {
    console.error('获取错题重练任务失败:', error)
    res.status(500).json({ error: error.message })
  }
})

// 关联 AI 批改任务 + 置 grading（上传答卷照片后调用）
app.patch('/api/retry-tasks/:id/link', async (req, res) => {
  try {
    const { id } = req.params
    const { retryTaskId } = req.body || {}
    if (!UUID_RE.test(id)) return res.status(400).json({ error: '无效的任务ID' })
    if (!retryTaskId || !UUID_RE.test(retryTaskId)) {
      return res.status(400).json({ error: '无效的批改任务ID' })
    }
    await query(
      `UPDATE ${TABLES.GENERATED_EXAMS}
       SET retry_task_id = $1, status = 'grading', updated_at = NOW()
       WHERE id = $2`,
      [retryTaskId, id]
    )
    res.json({ success: true, message: '已关联批改任务' })
  } catch (error) {
    console.error('关联错题重练任务失败:', error)
    res.status(500).json({ error: error.message })
  }
})

// 批改组卷试卷（含掌握度进阶逻辑）
app.post('/api/generated-exams/:id/grade', async (req, res) => {
  try {
    const { id } = req.params
    const { studentId, results } = req.body

    if (!studentId || !Array.isArray(results) || results.length === 0) {
      return res.status(400).json({ error: '缺少 studentId 或 results 数组' })
    }

    const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
    if (!uuidRegex.test(id)) {
      return res.status(400).json({ error: '无效的试卷ID' })
    }

    // ⛔ 2026-12-15 答案准确性底线：结算前校验卷存在、学生是卷主、
    // results 题目都在卷内。旧实现不校验，前端 bug/误传可把任意题
    // 结算到任意学生名下并覆盖共享题目行判定。
    const { rows: examRows } = await query(
      `SELECT student_id, question_ids FROM ${TABLES.GENERATED_EXAMS} WHERE id = $1`, [id]
    )
    if (examRows.length === 0) return res.status(404).json({ error: '试卷不存在' })
    if (String(examRows[0].student_id) !== String(studentId)) {
      return res.status(400).json({ error: 'studentId 与试卷归属不一致' })
    }
    const examQids = new Set((Array.isArray(examRows[0].question_ids) ? examRows[0].question_ids : [])
      .map(x => String(typeof x === 'object' ? x.id : x)))
    const outside = results.filter(r => !examQids.has(String(r.questionId || r.question_id || '')))
    if (outside.length > 0) {
      return res.status(400).json({ error: 'results 含不在本卷内的题目', count: outside.length })
    }

    // 掌握度进阶：new → review_1 → mastered（累计答对 2 次；答错不重置；mastered 后答错退回 review_1）
    const gradingResult = await finalizeGeneratedExamResults({
      generatedExamId: id,
      studentId,
      results
    })
    return res.json({
      success: true,
      stats: {
        total: gradingResult.total,
        masteredCount: gradingResult.masteredCount,
        upgradedCount: gradingResult.upgradedCount,
        resetCount: gradingResult.resetCount
      },
      lifecycleChanges: gradingResult.lifecycleChanges,
      idempotent: gradingResult.skipped > 0 && gradingResult.settled === 0
    })

  } catch (error) {
    console.error('组卷批改失败:', error)
    res.status(500).json({ error: error.message })
  }
})

// 知识点标签回填：为所有已有题目重新生成 AI 知识点标签
let backfillRunning = false
let backfillProgress = { total: 0, updated: 0, skipped: 0, failed: 0, done: false, detail: '', remaining: null }

// 筛选"缺知识点标签 或 缺难度 或 仅有本地占位"的题目 —— select 与 count 共用，避免两处漂移。
// tags_source='local'：上传热路径用本地规则分类打的占位（tags 可能是「未分类」、difficulty 恒为 3），
// 需由定时 LLM 回填修正；修正成功后 tags_source 被写为 'ai'，自然不再被重复捞取。
//
// ⚠️ 2026-09-18：**难度回填不再要求 is_complete=TRUE**。
//   原写法 `q.is_complete = TRUE AND (...)` 会让所有 is_complete=false 的题永远拿不到难度 ——
//   实测全库 287 条 `difficulty IS NULL` 100% 是 is_complete=false（残题：选择题选项是图片/
//   未抓到 → options=[] → 完整性闸判缺选项），导致周末课件出现「未判定」档。
//   难度只依赖题干、与题目是否完整无关；标签回填仍只在完整题上做（避免用残题正文打错标签，
//   写入侧由下方 `q.is_complete === true` 把关）。
const BACKFILL_WHERE = `(
           (q.is_complete = TRUE AND (
             q.ai_tags IS NULL
             OR q.ai_tags::text = ''
             OR q.ai_tags = '[]'
             OR q.ai_tags::text = '["未分类"]'
             OR q.tags_source = 'local'
           ))
           OR q.difficulty IS NULL
         )`

/** 把题目 options 归一化成字符串数组：兼容数组 / JSON字符串 / 对象 / null */
function normalizeOptionsToArray(raw) {
  if (raw == null) return []
  if (Array.isArray(raw)) return raw
  if (typeof raw === 'string') {
    const s = raw.trim()
    if (!s) return []
    try {
      const parsed = JSON.parse(s)
      if (Array.isArray(parsed)) return parsed
      if (parsed && typeof parsed === 'object') return Object.values(parsed)
      return [String(parsed)]
    } catch {
      return [s]
    }
  }
  if (typeof raw === 'object') return Object.values(raw)
  return [String(raw)]
}

/** 统计当前仍待回填的题目总数（全局，跨批次） */
async function countBackfillRemaining() {  const { rows } = await query(
    `SELECT COUNT(*)::int AS n FROM ${TABLES.QUESTIONS} q WHERE ${BACKFILL_WHERE}`
  )
  return rows[0]?.n ?? 0
}

/**
 * 回填链的下一批延迟：**批改任务在跑时让位**（5 分钟后再来），否则沿用 15s。
 * 事故背景见 runBackfillTags 尾部注释：冷启动回填 275 道 + 批改同时抢 AI 配额，
 * 批改被限流拖到「一页 OCR 50-180s」，用户侧就是「一天还没批完」。
 * 只读一条轻量 SELECT；查询失败退回 15s，绝不让回填因判据失败而停摆。
 */
async function backfillYieldDelayMs() {
  try {
    const { rows } = await query(
      `SELECT 1 FROM ${TABLES.TASKS} WHERE status IN ('processing', 'pending') LIMIT 1`
    )
    if (rows.length > 0) {
      console.log('[BackfillTags] ⏸ 有批改任务在跑，回填让位 5 分钟后再续（不与批改抢 AI 配额）')
      return 5 * 60 * 1000
    }
  } catch { /* 判据查询失败按默认节奏 */ }
  return 15000
}

/**
 * 回填核心逻辑（小批量）：每次只捞 limit 道「缺标签 或 缺难度」的题目，逐题重生成并写回。
 * free 实例内存/CPU 有限，单批控制在 ~20 题 / 20 余秒内结束，避免长任务被 OOM/spin-down 腰斩。
 * chain=true 时，一批跑完若仍有剩余，自动延时触发下一批，直到全部补齐。
 * @param {{limit?:number, trigger?:string, chain?:boolean}} opts
 */
async function runBackfillTags({ limit = 20, trigger = 'manual', chain = false } = {}) {
  if (backfillRunning) {
    return { started: false, reason: 'running', progress: backfillProgress }
  }
  backfillRunning = true
  backfillProgress = { total: 0, updated: 0, skipped: 0, failed: 0, done: false, detail: '', remaining: null }

  try {
    // 重置模型轮换索引，从第一个模型开始
    backfillProgress.detail = '重置模型索引...'
    resetModelIndex()

    // 1. 查找本批需要回填的题目：知识点标签缺失 或 难度未判定
    backfillProgress.detail = '查询数据库中...'
    const { rows: questions } = await query(
      `SELECT q.id, q.content, q.options, q.subject, q.ai_tags, q.difficulty, q.question_type, q.is_complete
       FROM ${TABLES.QUESTIONS} q
       WHERE ${BACKFILL_WHERE}
       ORDER BY q.created_at DESC
       LIMIT $1`,
      [limit]
    )

    backfillProgress.total = questions.length
    if (questions.length === 0) {
      console.log(`[BackfillTags] (${trigger}) 没有待回填的题目`)
      backfillProgress.done = true
      backfillProgress.remaining = 0
      return { started: true, total: 0, remaining: 0 }
    }

    console.log(`[BackfillTags] (${trigger}) 本批 ${questions.length} 道（小批量）`)

    // 2. 逐题处理（串行，避免并发触发模型限流）
    for (let i = 0; i < questions.length; i++) {
      const q = questions[i]
      const content = q.content || ''
      // options 可能是数组、JSON 字符串、对象或 null（不同来源/历史数据不一致）——统一成数组
      const options = normalizeOptionsToArray(q.options).join('；')
      const fullContent = options ? `${content}\n选项：${options}` : content
      const subject = q.subject || null

      const shortId = String(q.id).substring(0, 8)
      backfillProgress.detail = `[${i + 1}/${questions.length}] ${shortId}`

      try {
        // 单次生成标签+难度（LLM），内置重试和主备 API 切换。
        // 回填的目的就是用 LLM 修正上传时的本地占位（tags 可能是「未分类」、difficulty 恒为 3）。
        const tagResult = await generateTagWithLLM(fullContent, subject)

        const hasTags = tagResult && tagResult.tags && tagResult.tags.length > 0 && tagResult.tags[0] !== '未分类'
        const hasDifficulty = tagResult && tagResult.difficulty !== null && tagResult.difficulty !== undefined
        // 标签只在完整题上写：残题（is_complete=false）正文可能残缺，打标签会误导知识点关联；
        // 难度不看完整性（只依赖题干），残题也要补，否则课件永远显示「未判定」。
        const writeTags = hasTags && q.is_complete === true

        if (writeTags || hasDifficulty) {
          // 动态拼装 SET 子句：只更新本次成功识别出的字段，避免用 NULL 覆盖已有值
          const sets = []
          const params = []
          let p = 1
          if (writeTags) {
            const uniqueTags = [...new Set(tagResult.tags.map(t => t.trim()).filter(Boolean))]
            sets.push(`ai_tags = $${p++}::jsonb`, `tags_source = 'ai'`)
            params.push(JSON.stringify(uniqueTags))
          }
          if (hasDifficulty) {
            sets.push(`difficulty = $${p++}`)
            params.push(tagResult.difficulty)
          }
          sets.push('updated_at = NOW()')
          params.push(q.id)

          try {
            await query(
              `UPDATE ${TABLES.QUESTIONS} SET ${sets.join(', ')} WHERE id = $${p}`,
              params
            )
            backfillProgress.updated++
            const tagStr = writeTags ? tagResult.tags.join(', ') : '(保留原标签)'
            console.log(`  [BackfillTags] ✅ [${i + 1}/${questions.length}] ${shortId}: ${tagStr} | 难度=${hasDifficulty ? tagResult.difficulty : '-'}`)
          } catch (err) {
            backfillProgress.failed++
            console.error(`  [BackfillTags] ❌ [${i + 1}/${questions.length}] ${shortId}: DB写入失败 ${err.message}`)
          }
        } else {
          // AI 未返回有效标签且未判定难度（主备均失败或内容残缺）→ 保持字段为 NULL，
          // 不写「未分类」，让后续回填任务可持续重试。计入 skipped 以便观察。
          backfillProgress.skipped++
          console.log(`  [BackfillTags] ⏭️ [${i + 1}/${questions.length}] ${shortId}: 未识别/失败 (${subject || '无学科'})`)
        }
      } catch (err) {
        backfillProgress.failed++
        console.error(`  [BackfillTags] ❌ [${i + 1}/${questions.length}] ${shortId}: ${err.message}`)
      }

      // 每题间隔 1.5 秒，避免触发 ModelScope 限流
      if (i < questions.length - 1) {
        await new Promise(r => setTimeout(r, 1500))
      }
    }

    console.log(`[BackfillTags] (${trigger}) 本批完成！更新:${backfillProgress.updated} 跳过:${backfillProgress.skipped} 失败:${backfillProgress.failed}`)
    return { started: true, total: questions.length }
  } catch (err) {
    backfillProgress.detail = `错误: ${err.message}`
    console.error(`[BackfillTags] (${trigger}) 执行失败:`, err)
    return { started: true, error: err.message }
  } finally {
    // 统计全局剩余，供进度接口展示；失败时置 null 不阻断
    try {
      backfillProgress.remaining = await countBackfillRemaining()
    } catch { backfillProgress.remaining = null }
    backfillProgress.done = true
    backfillProgress.detail = ''
    backfillRunning = false

    // 自链式：本批跑完仍有剩余则延时触发下一批，直至补齐。
    // 用短批 + 15s 间隙，规避 free 实例内存峰值与 spin-down；
    // 仅当本批确有产出（updated>0）才继续，避免主备全挂时空转刷屏。
    if (chain && backfillProgress.remaining > 0 && backfillProgress.updated > 0) {
      const nextRemaining = backfillProgress.remaining
      // ⛔ 让位给批改（2026-10-22）：批改任务在跑时，回填必须让开 AI 配额。
      //   事故：6 个作业卡了一整天，后端日志里 BackfillTags 连跑 14 批（275 道题）、
      //   错因诊断/配图清扫同时开工，批改只能捡漏 —— 现场就是
      //   `[AI] 检测到限流，并发降至 1` 与 `429 冷却 60s` 交替，一页 OCR 要 50-180s。
      //   冷启动是回填的常态触发点，而冷启动往往正是老师刚上传完作业的时候。
      //   判据只读：有 processing/pending 任务就让位（延后 5 分钟再看），没有就按原 15s 接力。
      const delayMs = await backfillYieldDelayMs()
      setTimeout(() => {
        console.log(`[BackfillTags] (chain) 仍剩 ${nextRemaining} 道，触发下一批...`)
        runBackfillTags({ limit, trigger: 'chain', chain: true })
          .catch(e => console.error('[BackfillTags] 链式回填异常:', e.message))
      }, delayMs)
    }
  }
}

app.post('/api/admin/backfill-tags', async (req, res) => {
  if (backfillRunning) {
    return res.status(409).json({ error: '回填任务正在进行中', progress: backfillProgress })
  }

  // sync=1：在请求内同步跑完一小批再返回。free 实例空闲时事件循环几乎不给 CPU，
  // 后台 setTimeout 接力会被冻结；把一批放进「有活跃请求」的处理器里执行，
  // 才能保证整批拿到 CPU。由外部驱动（curl 循环 / cron）反复调用直到 remaining=0。
  const sync = req.query.sync === '1' || req.query.sync === 'true'
  if (sync) {
    const limit = Math.min(Math.max(Number(req.query.limit) || 5, 1), 20)
    const result = await runBackfillTags({ limit, trigger: 'sync', chain: false })
    return res.json({ success: true, sync: true, ...result, progress: backfillProgress })
  }

  // 异步模式（兼容旧调用）：不阻塞响应，chain=true 小批量自动接力。
  res.json({ success: true, message: '标签回填任务已启动（小批量自动接力）' })
  runBackfillTags({ trigger: 'manual', chain: true }).catch(err => {
    console.error('[BackfillTags] 手动回填异常:', err)
  })
})

app.get('/api/admin/backfill-tags/progress', (req, res) => {
  res.json({ success: true, ...backfillProgress })
})

// ── 误判类型归因统计（2026-09-01 上线问题 6）──
// 按 metadata.misjudgeType 聚合 judgements 表的 PC 改判记录（source='pc_edit' 且 is_correct 由 false→true），
// 让产品/算法能看出"AI 误判主要发生在哪类题型"以指导后续 prompt/规则调优。
app.get('/api/admin/judgements/misjudge-stats', async (req, res) => {
  try {
    // r157：默认 30 天窗口起点按本地日历日（上海），不再用 UTC 日印成前一天
    const since = req.query.since || localDaysAgoYmd(30)
    const { rows: byType } = await query(
      `SELECT
         COALESCE(metadata->>'misjudgeType', 'unset') AS misjudge_type,
         COUNT(*)::int AS count
       FROM judgements
       WHERE source = 'pc_edit'
         AND is_correct = true
         AND (metadata->>'oldIsCorrect')::boolean = false
         AND created_at >= $1::date
       GROUP BY misjudge_type
       ORDER BY count DESC`,
      [since]
    )
    const { rows: total } = await query(
      `SELECT COUNT(*)::int AS total
       FROM judgements
       WHERE source = 'pc_edit'
         AND is_correct = true
         AND (metadata->>'oldIsCorrect')::boolean = false
         AND created_at >= $1::date`,
      [since]
    )
    const { rows: recent } = await query(
      `SELECT id, question_id, metadata, created_at
       FROM judgements
       WHERE source = 'pc_edit'
         AND is_correct = true
         AND (metadata->>'oldIsCorrect')::boolean = false
         AND metadata->>'misjudgeType' IS NOT NULL
         AND created_at >= $1::date
       ORDER BY created_at DESC
       LIMIT 20`,
      [since]
    )
    res.json({
      success: true,
      since,
      totalOverrides: total[0]?.total || 0,
      byType: byType.map(r => ({ type: r.misjudge_type, count: r.count })),
      recent: recent.map(r => ({
        id: r.id,
        questionId: r.question_id,
        misjudgeType: r.metadata?.misjudgeType,
        createdAt: r.created_at
      }))
    })
  } catch (error) {
    console.error('获取误判统计失败:', error)
    res.status(500).json({ error: error.message })
  }
})

// ── 教学诊断回填（空题标记 + 做错错因分析，异步小批量自动接力）──
let diagnosisRunning = false
let diagnosisProgress = { total: 0, blank: 0, updated: 0, skipped: 0, done: false, detail: '' }

async function runDiagnosisBackfill({ limit = 10, trigger = 'manual', chain = false } = {}) {
  if (diagnosisRunning) return { started: false, reason: 'running', progress: diagnosisProgress }
  diagnosisRunning = true
  diagnosisProgress = { total: 0, blank: 0, updated: 0, skipped: 0, done: false, detail: '' }
  try {
    diagnosisProgress.detail = '扫描待分析错题...'
    const result = await runErrorDiagnosis({ limit, trigger })
    if (result.total > 0) {
      diagnosisProgress.total = result.total
      diagnosisProgress.blank = result.blank || 0
      diagnosisProgress.updated = result.updated || 0
      diagnosisProgress.skipped = result.skipped || 0
      // 自链式小批量接力
      if (chain && result.updated > 0) {
        setTimeout(() => {
          runDiagnosisBackfill({ limit, trigger: 'chain', chain: true })
            .catch(e => console.error('[DiagnosisBackfill] 链式回填异常:', e.message))
        }, 10000)
      }
    }
    return result
  } catch (err) {
    diagnosisProgress.detail = `错误: ${err.message}`
    console.error('[DiagnosisBackfill] 执行失败:', err)
    return { started: true, error: err.message }
  } finally {
    diagnosisProgress.done = true
    diagnosisProgress.detail = ''
    diagnosisRunning = false
  }
}

app.post('/api/admin/backfill-diagnosis', async (req, res) => {
  if (diagnosisRunning) {
    return res.status(409).json({ error: '诊断回填正在进行中', progress: diagnosisProgress })
  }
  const sync = req.query.sync === '1' || req.query.sync === 'true'
  if (sync) {
    const limit = Math.min(Math.max(Number(req.query.limit) || 5, 1), 20)
    const result = await runDiagnosisBackfill({ limit, trigger: 'sync' })
    return res.json({ success: true, sync: true, ...result, progress: diagnosisProgress })
  }
  res.json({ success: true, message: '诊断回填任务已启动（小批量自动接力）' })
  runDiagnosisBackfill({ trigger: 'manual', chain: true }).catch(err => {
    console.error('[DiagnosisBackfill] 手动回填异常:', err.message)
  })
})

app.get('/api/admin/backfill-diagnosis/progress', (req, res) => {
  res.json({ success: true, ...diagnosisProgress })
})

// ── 后台数据清理：删除学生试卷、错题本、试卷重练，保留练习册预埋答案 ──
app.post('/api/admin/data-cleanup', async (req, res) => {
  try {
    const { scopes = {}, dryRun = false } = req.body || {}
    const result = await cleanupStudentData({
      tasks: scopes.tasks !== false,
      wrongQuestions: scopes.wrongQuestions !== false,
      generatedExams: scopes.generatedExams !== false,
      dryRun: dryRun === true,
    })
    res.json(result)
  } catch (error) {
    console.error('[Admin] 数据清理失败:', error)
    res.status(500).json({ success: false, error: error.message })
  }
})

// 2026-10-18（负责人裁决）：/api/resources/exam-papers（试卷答案库选择器）已随 exam 答案库
// 批改路线一并下线——线上 exam 任务 0 条、resource_answers 沉淀 0 行，该端点恒返回空数组；
// 前端「普通试卷」入口与 ExamChoiceModal 已同步删除。

// 周学习诊断报告
app.use('/api/weekly-report', weeklyReportRouter)
// 家长分享卡（品牌竖版 PNG，数据与周报同源；转发版默认姓名打码）
app.use('/api/share-card', shareCardRouter)
app.use('/api/worksheets', worksheetsRouter)
app.use('/api/resources', resourcesRouter)
// 试卷题库（2026-10-10）：纸质卷 → 结构化题目 → 跨卷勾题 → 讲义 PDF。
// ⛔ 与 /api/resources 的「试卷答案库」共用 resources(type='exam') 行，但写的是
//    resource_questions（题目）而非 resource_answers（答案），两条链互不干扰。
app.use('/api/paper-bank', paperBankRouter)
// 好题甄选（2026-11-17）：跨来源收藏（错题+试卷题），只存引用+标签
app.use('/api/curated-questions', curatedQuestionsRouter)
// 整卷拆段诊断（2026-12-28）：题库勾题→选学生→二维码专项卷桥 + 红黄灯/掌握度分源
app.use('/api/diagnosis', diagnosisRouter)
app.use('/api/teaching', teachingRouter)
app.use('/api/variants', variantsRouter)
// r137（负责人裁决）：「我的讲义」/「班级备课」属伪需求，
// /api/handout* 不再生成（讲义模板引擎、docx 导出、提词器、备课 CRUD 已下线）。
// 存量 handout_lectures / handout_lecture_notes 数据保留在库中不动（不删表、不清数据）。
app.use('/api/teaching-question-types', teachingQuestionTypesRouter)
app.use('/api/weakness', weaknessRouter)
app.use('/api/exam-pdf', examPdfRouter)
app.use('/api/dashboard', dashboardRouter)
// 配额哨兵（提案 1）：GET /api/quota/status，供工作台顶栏降级横幅与夜间巡检读取
app.use('/api/quota', quotaRouter)
// weekendHandout 路由内部已写完整路径（/api/weekend-ppt/*），直接挂载避免双重前缀
app.use(weekendHandoutRouter)
// teachingMarks 同理（内部为 /api/teaching-marks）—— 白板讲题状态的写入侧
app.use(teachingMarksRouter)

// 错误处理中间件（必须在路由之后，才能捕获路由中的未处理异常）
app.use((err, req, res, _next) => {
  console.error('服务器错误:', err)
  if (err instanceof multer.MulterError) {
    if (err.code === 'LIMIT_FILE_SIZE') {
      // 各上传端点限制不同（图片 20MB / 练习册 PDF 50MB），不写死具体数值
      return res.status(400).json({ error: '文件大小超过服务器限制，请压缩后重试' })
    }
    if (err.code === 'LIMIT_FILE_COUNT') {
      return res.status(400).json({ error: '文件数量超过限制（最多20个）' })
    }
  }
  res.status(500).json({ error: err.message || '服务器内部错误' })
})

const __filename = fileURLToPath(import.meta.url)

if (process.argv[1] === __filename || process.argv[1]?.endsWith('server/index.js')) {
  app.listen(PORT, async () => {
    console.log(`敏学后端服务已启动: http://localhost:${PORT}`)
    // 启动横幅：把 pid / 端口 / 运行时长打出来，便于把日志与具体进程对上
    // （2026-10-04 提案⑯：此前进程静默死亡后无从判断"跑的是哪一个、起了多久"）
    console.log(`[生命周期] 启动 pid=${process.pid} port=${PORT} node=${process.version} bootAt=${new Date(__bootedAt).toISOString()}`)

    // 启动队列和 Worker
    try {
      const queue = await getTaskQueue()
      const worker = taskWorker
      console.log(`任务队列: ${queue ? '已连接' : '未连接'}`)
      console.log(`Worker: ${worker ? '已启动' : '未启动'}`)
      if (queue) {
        const stats = await getQueueStats()
        console.log(`队列统计: waiting=${stats.waiting}, active=${stats.active}, failed=${stats.failed}`)
      }
    } catch (err) {
      console.error('队列初始化失败:', err.message)
    }

    // 启动 Pending 任务恢复扫描器
    try {
      pendingTaskRecovery.start()
    } catch (err) {
      console.error('Pending 任务恢复扫描器启动失败:', err.message)
    }

    // 零错字审计断点续跑（2026-11-09）：审计是几分钟的后台长任务，
    // 进程重启会把「running」永远留在卷子上（界面一直转圈、实际没人跑）。
    // 只接回 12 小时内未完成的，老卷不重烧钱。
    try {
      const { resumeInterruptedAudits } = await import('./services/zeroTypoAuditService.js')
      await resumeInterruptedAudits()
    } catch (err) {
      console.error('零错字审计恢复失败（不影响服务）:', err.message)
    }

    // 运行数据库迁移
    // 经台账（schema_migrations）判定，已应用的迁移不再重复执行。
    // 背景：本回调每次冷启动都会跑一遍，48 个迁移每个 2 次 DB 往返，
    // 而 Render 实例在 Oregon、Neon 在新加坡，单次往返约 200ms——
    // 90+ 次串行跨洋往返就是「过一段时间打开 App 干等半分钟」的主因。
    // 台账把稳态成本压到 1 次查询；迁移文件改动后源码指纹变化仍会重跑，不吞迁移。
    try {
      await runMigrations([
        ['migrateGeometryImageUrl', migrateGeometryImageUrl],
        ['migrateLifecycleStatus', migrateLifecycleStatus],
        ['migrateReviewStatus', migrateReviewStatus],
        ['migrateQuestionCacheId', migrateQuestionCacheId],
        ['migrateJudgements', migrateJudgements],
        ['migrateIsComplete', migrateIsComplete],
        ['migratePracticeCount', migratePracticeCount],
        ['migrateDifficulty', migrateDifficulty],
        ['migratePageUnderstanding', migratePageUnderstanding],
        ['migrateGeometryCleanup', migrateGeometryCleanup],
        ['migrateGeometryTikzDisplay', migrateGeometryTikzDisplay],
        ['migrateGeometryCropType', migrateGeometryCropType],
        ['migrateCleanGeometrySvg', migrateCleanGeometrySvg],
        ['migrateSourceType', migrateSourceType],
        ['migrateRetryTaskFields', migrateRetryTaskFields],
        ['migrateGeometryReconstructionAsync', migrateGeometryReconstructionAsync],
        ['migrateTaskSystemFields', migrateTaskSystemFields],
        ['migrateWorksheets', migrateWorksheets],
        ['migrateTaskImages', migrateTaskImages],
        ['migrateWorksheetParseStatus', migrateWorksheetParseStatus],
        ['migrateDeduplicateWorksheetAnswers', migrateDeduplicateWorksheetAnswers],
        ['migrateWorksheetAnswerContent', migrateWorksheetAnswerContent],
        ['migrateResources', migrateResources],
        ['migrateQuestionPdfUrl', migrateQuestionPdfUrl],
        ['migrateCompleteResources', migrateCompleteResources],
        ['migrateParseProgressColumns', migrateParseProgressColumns],
        ['migrateResourceUnits', migrateResourceUnits],
        ['migrateWrongQuestionSelfContained', migrateWrongQuestionSelfContained],
        ['migrateWrongQuestionSubject', migrateWrongQuestionSubject],
        ['migrateErrorAnalysis', migrateErrorAnalysis],
        ['migrateKnowledgeTables', migrateKnowledgeTables],
        ['migrateVariantQuestions', migrateVariantQuestions],
        ['migrateVariantQuestionType', migrateVariantQuestionType],
        ['migrateRelaxQuestionTypeCheck', migrateRelaxQuestionTypeCheck],
        ['migrateHandoutLectures', migrateHandoutLectures],
        ['migrateTaskNotificationRead', migrateTaskNotificationRead],
        ['migrateTeachingQuestionTypes', migrateTeachingQuestionTypes],
        ['migrateTeachingQuestionTypeAuto', migrateTeachingQuestionTypeAuto],
        ['migrateStudentEnrollmentStatus', migrateStudentEnrollmentStatus],
        ['migrateAiAnswerRiskReason', migrateAiAnswerRiskReason],
        ['migrateTaskContentHash', migrateTaskContentHash],
        ['migrateWrongQuestionsUniqueIndex', migrateWrongQuestionsUniqueIndex],
        ['migrateTaskTypeEnum', migrateTaskTypeEnum],
        ['migrateAiSelfCheck', migrateAiSelfCheck],
        ['migrateFixExamPublishedInconsistency', migrateFixExamPublishedInconsistency],
        ['migrateGeometryManualOverride', migrateGeometryManualOverride],
        ['migrateQuestionParentStem', migrateQuestionParentStem],
        ['migrateWrongQuestionsLastWrongTaskId', migrateWrongQuestionsLastWrongTaskId],
        ['migrateWrongQuestionsIdentitySplit', migrateWrongQuestionsIdentitySplit],
        ['migrateTeachingMarks', migrateTeachingMarks],
        ['migrateKaofaMultiKp', migrateKaofaMultiKp],
        ['migrateKpRelations', migrateKpRelations],
        ['migratePaperBankQuestions', migratePaperBankQuestions],
        ['migrateSimilarQuestionGroups', migrateSimilarQuestionGroups],
        ['migrateQuestionOptionImages', migrateQuestionOptionImages],
        ['migratePaperBankFolders', migratePaperBankFolders],
        ['migrateCuratedQuestions', migrateCuratedQuestions],
        ['migrateCuratedChapterIds', migrateCuratedChapterIds],
        ['migrateDiagnosisBridge', migrateDiagnosisBridge],
        ['migrateQuestionsTaskNullable', migrateQuestionsTaskNullable],
        ['migrateFixChenHaoyuGrade', migrateFixChenHaoyuGrade]
      ])
    } catch (err) {
      console.error('数据库迁移失败:', err.message)
    }

    // 真卷种子入库（杨浦六上/闵行八上期末真卷，幂等）：只备题集，
    // 不给学生发卷、不执行三开关；建计划由老师在诊断页选学生。
    try {
      const seeded = await seedDiagnosisPapers()
      console.log(`📚 诊断真卷种子：${seeded.papers.map(p => `${p.district}${p.grade} ${p.questionCount}题`).join('；')}`)
    } catch (err) {
      console.error('诊断真卷种子入库失败:', err.message)
    }

    // 三开关执行（2026-12-28 老师拍板 1停每日计划、2冻结旧池；3清停滞不动）：
    // 一次性，开关落库后永不重跑；仅托管实例执行，本机 dev 共库不误触。
    if (process.env.RENDER) {
      try {
        const sw = await executeApprovedDiagnosisSwitches()
        console.log(`🔀 诊断开关：停每日计划=${sw.dailyReviewStopped} 冻结旧池=${sw.oldPoolFrozen}（${sw.frozenCount}道） 本次执行=${sw.executed.join(',') || '无（已执行过）'}`)
      } catch (err) {
        console.error('诊断开关执行失败:', err.message)
      }
    }

    // 启动清残：练习册答案解析寄生在本进程内，进程重启后状态会永远停在 'parsing'
    // （前端无限转圈、重新上传被 409 拒绝、要等 15 分钟才被兜底扫描重置）。
    // 此处利用「进程刚启动 ⇒ 不存在本进程发起的解析」在启动瞬间一次性清残。
    // 仅托管实例（RENDER）执行，本机 dev 与线上共用同一个库，不得误伤线上在跑的解析。
    try {
      const { cleanupStaleParsingOnBoot } = await import('./services/neonService.js')
      const cleaned = await cleanupStaleParsingOnBoot()
      if (cleaned.skipped) {
        console.log(`🧹 启动清残（练习册解析状态）：跳过（${cleaned.skipped}）`)
      } else if (cleaned.count > 0) {
        console.log(`🧹 启动清残：${cleaned.count} 本练习册解析状态 parsing → failed（${cleaned.names.join('；')}）`)
      } else {
        console.log('🧹 启动清残（练习册解析状态）：无残留')
      }
    } catch (err) {
      console.error('启动清残（练习册解析状态）失败:', err.message)
    }

    // 定时自动回填知识点标签+难度：让曾因限流失败的题目能被持续重试补齐。
    // 启动 2 分钟后先跑一次，之后每 BACKFILL_INTERVAL_HOURS 小时（默认 6h）跑一次。
    try {
      const intervalHours = Number(process.env.BACKFILL_INTERVAL_HOURS) || 6
      const intervalMs = sweepIntervalMs(intervalHours * 60 * 60 * 1000) // 带宽降级时拉长，保批改主链路
      setTimeout(() => {
        runBackfillTags({ trigger: 'auto', chain: true }).catch(e => console.error('[BackfillTags] 定时回填异常:', e.message))
      }, 2 * 60 * 1000)
      setInterval(() => {
        runBackfillTags({ trigger: 'auto', chain: true }).catch(e => console.error('[BackfillTags] 定时回填异常:', e.message))
      }, intervalMs)
      console.log(`⏰ 知识点/难度定时回填已启用（每 ${intervalHours} 小时）`)
    } catch (err) {
      console.error('定时回填启动失败:', err.message)
    }

    // 定时错因/空题诊断回填（与知识点回填同节奏，异步小批量）
    try {
      const intervalHours = Number(process.env.BACKFILL_INTERVAL_HOURS) || 6
      const intervalMs = sweepIntervalMs(intervalHours * 60 * 60 * 1000) // 带宽降级时拉长，保批改主链路
      setTimeout(() => {
        runDiagnosisBackfill({ trigger: 'auto', chain: true }).catch(e => console.error('[DiagnosisBackfill] 定时回填异常:', e.message))
      }, 3 * 60 * 1000)
      setInterval(() => {
        runDiagnosisBackfill({ trigger: 'auto', chain: true }).catch(e => console.error('[DiagnosisBackfill] 定时回填异常:', e.message))
      }, intervalMs)
      console.log(`⏰ 错因/空题诊断回填已启用（每 ${intervalHours} 小时）`)
    } catch (err) {
      console.error('诊断定时回填启动失败:', err.message)
    }

    // 夜间自动补解析：配额重置后的低峰期自动重跑未解析干净的练习册（程序内定时，随仓库走）
    try {
      scheduleNightParse()
    } catch (err) {
      console.error('夜间补解析定时器启动失败:', err.message)
    }

    // 周维度错因诊断：每周一 02:00 自动回填本周新增错题的 error_type / error_reason，
    // 保证老师周一打开「学习诊断」时所有错题已有错因。
    try {
      scheduleWeeklyDiagnosis()
    } catch (err) {
      console.error('周维度错因诊断定时器启动失败:', err.message)
    }

    // 缺图监控：每周日 23:17 跑一次，记录"错题本被挡题数"趋势。
    // 数据驱动决策：若某周 ≥5 道再考虑做"作图题分类 / prompt 调优"工程。
    try {
      scheduleWeeklyMissingFigureCheck()
    } catch (err) {
      console.error('缺图监控定时器启动失败:', err.message)
    }

    // 错题「补全即补入」兜底清扫（2026-09-27 修盲区）：补图/补答案的批量脚本
    // 直接写库会绕过 PUT 的补入钩子，故周期扫描「自动放行留痕 + 元素已齐 + 未入册」
    // 的题统一补入（经置信度闸/完整性闸/幂等，低置信绝不自动入）。
    try {
      scheduleGateRequeueSweep()
    } catch (err) {
      console.error('补入兜底清扫定时器启动失败:', err.message)
    }

    // 配图「补裁」兜底清扫（B1，2026-09-27）：配图框常被异步补写，而裁图只在 OCR
    // 采集时跑一次 → 「有合格框却无图」。周期重跑生产同一裁图函数（像素收紧、
    // 判非图形自动丢弃），裁出的图再由上面的补入清扫自动入错题本。
    try {
      scheduleFigureRecropSweep()
    } catch (err) {
      console.error('配图补裁清扫定时器启动失败:', err.message)
    }

    // 配图「视觉重定位」清扫（B2，2026-09-27）：对无框/框不可用的新增缺图错题，
    // 用最强付费视觉（gemini-3.7-flash）重新定位配图框（搜本题页±1 治跨页）再裁。
    // 频率保守（默认 24h），开关 FIGURE_RELOCATE_SWEEP_ENABLED。
    try {
      scheduleFigureRelocateSweep()
    } catch (err) {
      console.error('配图视觉重定位定时器启动失败:', err.message)
    }

    // 参考答案自动补扫（2026-12-10）：批改时单题生成失败（限流/降级）会留下
    // 「任务已完成但题无答案、未判定」的残题，恢复管线只捞整任务、不捞残题。
    // 周期逐题走与手动「重新解析」同一核心补算，老师不必再逐题点。
    try {
      scheduleAnswerBackfillSweep()
    } catch (err) {
      console.error('参考答案自动补扫定时器启动失败:', err.message)
    }

    // 选择题参考答案字母化存量清扫（2026-12-15）：AI 只给选项内容（m+n）
    // 的存量记录改写成字母（A），生成层已修复、存量靠清扫收口。
    try {
      scheduleChoiceAnswerLetterSweep()
    } catch (err) {
      console.error('选择题参考答案字母化清扫定时器启动失败:', err.message)
    }

    // 题干跨页截断存量清扫（2026-12-24）：跨页题后半截独立入库、半句题干
    // 无参考答案未判定的存量，缝回上一题/拼图找回/明示转待人工。
    try {
      scheduleStemTruncationSweep()
    } catch (err) {
      console.error('题干跨页截断清扫定时器启动失败:', err.message)
    }

    // 试卷图探活诊断（2026-12-28）：复核页整片「图片加载失败」+选择题未判定定性
    try {
      schedulePaperImageAuditSweep()
    } catch (err) {
      console.error('试卷图探活诊断定时器启动失败:', err.message)
    }

    // 丢图卷题干补全（2026-12-28）：原图丢失的截断题从存量确切同题补全判定
    try {
      scheduleLostPaperRecoverySweep()
    } catch (err) {
      console.error('丢图卷补全清扫定时器启动失败:', err.message)
    }

    // 有答案未判定重判清扫（2026-12-16）：双答案齐全却 AI未判定 的题自动判
    try {
      scheduleUnjudgedRejudgeSweep()
    } catch (err) {
      console.error('有答案未判定重判清扫定时器启动失败:', err.message)
    }

    // 存量结论型参考抽样重算审计（2026-12-26 拍板B）：同 seed 只跑一次
    try {
      scheduleReferenceAudit()
    } catch (err) {
      console.error('参考答案抽样审计启动失败:', err.message)
    }

    // 文字条配图修复清扫（2026-12-15）：配图裁成下一题题干文字条的存量题，
    // 清错图→重定位真图→重算答案，解堵被卡住的批改。
    try {
      scheduleFigureTextStripRepairSweep()
    } catch (err) {
      console.error('文字条配图修复清扫定时器启动失败:', err.message)
    }

    // 存量残缺参考修复（2026-12-26 拍板）：审计实锤3道结论截断改完整，
    // Q19两处误判经正规结算改回对；护栏+备份+幂等见服务头注。
    try {
      scheduleReferenceFragmentRepairSweep()
    } catch (err) {
      console.error('存量残缺参考修复定时器启动失败:', err.message)
    }

    // R2 用量报警+原卷周转清理（2026-12-28 拍板迁 R2 不救资产；未切 R2 自动跳过）
    try {
      scheduleStorageMaintenance()
    } catch (err) {
      console.error('存储巡检启动失败:', err.message)
    }

    // 题目页码缺失量化（2026-12-26）：多页图题目全挂第1页的卷数，只读计数进 health
    try {
      schedulePageNumberAuditSweep()
    } catch (err) {
      console.error('页码缺失量化定时器启动失败:', err.message)
    }

    console.log(`并发数: ${process.env.CONCURRENCY || 2}`)
    console.log(`数据库: Neon PostgreSQL`)
  })
}

// ─────────────────────────────────────────────
// 知识点驱动学习数据层 API（成长中心 / 讲义引擎数据源）
// ─────────────────────────────────────────────

// 学生知识点掌握度列表（成长中心核心数据）
app.get('/api/knowledge/mastery', async (req, res) => {
  try {
    const { studentId, subject } = req.query
    if (!studentId) return res.status(400).json({ error: '缺少 studentId' })
    const rows = await getStudentMastery(studentId, subject || null)
    res.json({ success: true, mastery: rows })
  } catch (error) {
    console.error('获取知识点掌握度失败:', error)
    res.status(500).json({ error: error.message })
  }
})

// 知识树（嵌套结构，供成长中心/讲义下钻）
app.get('/api/knowledge/tree', async (req, res) => {
  try {
    const subject = req.query.subject || '数学'
    const tree = await getKnowledgeTree(subject)
    res.json({ success: true, subject, tree })
  } catch (error) {
    console.error('获取知识树失败:', error)
    res.status(500).json({ error: error.message })
  }
})

// 知识点前置关系（kp_relations）：谁先学谁
// ─────────────────────────────────────────────
// 用于错题溯源：学生错在某个考点，往回追它的前置知识。
// direction=before → 前置（往回追）；after → 后继（往前推）
app.get('/api/knowledge/relations', async (req, res) => {
  try {
    const { kpId, direction = 'before', depth = 1, includeProposed } = req.query
    if (!kpId) return res.status(400).json({ error: '缺少 kpId' })
    const statuses = includeProposed === '1' ? ['confirmed', 'proposed'] : undefined
    const rows = direction === 'after'
      ? await getSuccessors(kpId, { depth, statuses })
      : await getPrerequisites(kpId, { depth, statuses })
    res.json({ success: true, kpId, direction, depth: Number(depth) || 1, relations: rows })
  } catch (error) {
    console.error('获取前置关系失败:', error)
    res.status(500).json({ error: error.message })
  }
})

// 错题溯源：给一组错题考点，找出共同的前置知识（建议补练方向）
app.post('/api/knowledge/trace', async (req, res) => {
  try {
    const { kpIds, depth = 1 } = req.body || {}
    if (!Array.isArray(kpIds) || kpIds.length === 0) return res.status(400).json({ error: '缺少 kpIds' })
    const rows = await tracePrerequisites(kpIds, { depth })
    res.json({ success: true, depth: Number(depth) || 1, prerequisites: rows })
  } catch (error) {
    console.error('错题溯源失败:', error)
    res.status(500).json({ error: error.message })
  }
})

// 人工核对关系（proposed → confirmed / rejected）
app.post('/api/knowledge/relations/review', async (req, res) => {
  try {
    const { ids, status } = req.body || {}
    if (!Array.isArray(ids) || ids.length === 0) return res.status(400).json({ error: '缺少 ids' })
    const n = await reviewRelations(ids, status)
    res.json({ success: true, updated: n })
  } catch (error) {
    res.status(400).json({ error: error.message })
  }
})

// 关系表统计（体检/验收用）
app.get('/api/knowledge/relations/stats', async (req, res) => {
  try {
    res.json({ success: true, ...(await getRelationStats()) })
  } catch (error) {
    res.status(500).json({ error: error.message })
  }
})

// 单题知识点（供题目详情展示"这题考什么"）
app.get('/api/questions/:id/knowledge', async (req, res) => {
  try {
    const { id } = req.params
    const rows = await getQuestionKnowledge(id)
    res.json({ success: true, knowledge: rows })
  } catch (error) {
    console.error('获取题目知识点失败:', error)
    res.status(500).json({ error: error.message })
  }
})

// 运维：清除进程内的知识树缓存。
// 知识树修改后调用一次，下一次 API 请求会从 DB 重新加载。
app.post('/api/knowledge/cache/clear', async (req, res) => {
  try {
    clearKnowledgeCache()
    res.json({ success: true, message: '知识树缓存已清空' })
  } catch (error) {
    res.status(500).json({ error: error.message })
  }
})

export { app }

// 原 `export const createServer`（第 4739 行）已于 2026-10-02 删除：
// 1) 全仓零调用，真正的启动路径是上面 `if (process.argv[1] === __filename)` 里的 app.listen；
// 2) 它用 `new Promise(async (resolve) => ...)` 写，getTaskQueue() 一抛错外层 promise 永不 settle，
//    等于埋了一个「谁调用谁挂死且不报错」的陷阱出口。
// 真要多实例启动时，参照上面的写法：先 listen，再在回调里 try/catch 初始化队列（失败可见）。
