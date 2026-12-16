/**
 * 前端禁直调 AI 回归锁（2026-10-04 第 103 轮，负责人裁决⑧「做」）
 *
 * 背景：前端曾有两条「浏览器直调魔搭」路径（key 烤进 JS 包）——
 *   A. useUploadFlow.processTask → recognizeQuestions（重练卷作答识别）；
 *   B. features/PaperBank → processMultiPagePaperLayout（试卷答案库导入）。
 * 线上包里烤的是占位符 key（your-ai-api-key），生产上这两处**每次 401**：
 * 重练卷上传后必弹假「识别失败」，真正批改一直在服务端 worker
 * processSlimGrading（精简管线）完成。r103 整体拔除，批改口径归一到服务端。
 *
 * 本锁（src/ 范围）：
 *   1. 禁止再出现魔搭端点 / VITE_AI_API_KEY / AI_CONFIG / buildOCRPrompt（前端 AI 配置复活即红）；
 *   2. 已删文件不得回来（aiService / paperBankAIService / taggingService /
 *      recognitionStorage / qrContent / config/ai / features/PaperBank）。
 *
 * 反向自检：collectFailures 套在旧形态树上必须判红。
 * 2026-12-16 口径变更：原反向自检读 _r103_old/（r102 git archive 导出树），
 * 该目录未入库、干净 checkout 上不存在，锁恒红且与判据本身无关。改在测试内
 * mkdtemp 现造含禁语与已删文件的合成旧树做反向自检（不 skip、判据照验）。
 */
import { readFileSync, readdirSync, statSync, existsSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import assert from 'node:assert/strict'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

const BANNED_SNIPPETS = [
  ['api-inference.modelscope.cn', '前端不得再直连魔搭端点'],
  ['VITE_AI_API_KEY', '前端 AI key 环境变量不得复活（批改归服务端）'],
  ['VITE_AI_ENDPOINT', '前端 AI 端点环境变量不得复活'],
  ['VITE_AI_MODEL', '前端 AI 模型环境变量不得复活'],
  ['AI_CONFIG', '前端 AI 配置对象不得复活'],
  ['buildOCRPrompt', '前端 OCR 提示词不得复活（提示词归服务端）'],
]

const FORBIDDEN_FILES = [
  'src/config/ai.js',
  'src/services/aiService.js',
  'src/services/paperBankAIService.js',
  'src/services/taggingService.js',
  'src/services/recognitionStorage.js',
  'src/services/qrContent.js',
  'src/features/PaperBank/index.jsx',
]

/** 收集 dir 下命中禁语的文件。导出供反向自检在旧树上复用。 */
export function collectFailures(dir) {
  const fails = []
  const walk = (d) => {
    for (const e of readdirSync(d)) {
      const full = join(d, e)
      const st = statSync(full)
      if (st.isDirectory()) { walk(full); continue }
      if (!/\.(js|jsx|vue|css|json|html)$/.test(e)) continue
      const rel = full.slice(dir.length + 1).replace(/\\/g, '/')
      if (rel.startsWith('mobile/')) continue // Capacitor 原生壳目录，与 AI 无关
      const text = readFileSync(full, 'utf8')
      for (const [needle, msg] of BANNED_SNIPPETS) {
        if (text.includes(needle)) fails.push(`${rel}: ${msg}（命中 "${needle}"）`)
      }
    }
  }
  walk(dir)
  for (const f of FORBIDDEN_FILES) {
    // 2026-12-16 修：调用方传的是 src/ 根，FORBIDDEN_FILES 带 src/ 前缀，
    // 原 join(dir, f) 拼成 src/src/... 恒不存在，已删文件检查从未生效。
    // 两种根（仓库根 / src 根）都查，任一命中即报。
    if (existsSync(join(dir, f)) || existsSync(join(dir, f.replace(/^src\//, '')))) {
      fails.push(`${f}: 已删除的前端 AI 文件不得回来`)
    }
  }
  return fails
}

test('⛔ src/ 下禁止前端直调 AI（端点/配置/已删文件全部不得复活）', () => {
  const failures = collectFailures(join(ROOT, 'src'))
  assert.deepEqual(
    failures,
    [],
    `\n发现 ${failures.length} 处违规：\n` + failures.map((f) => `  - ${f}`).join('\n')
      + '\n批改与识别统一走服务端（worker processSlimGrading / server/config/ai.js）。'
  )
})

test('锁健全性：判据确实存在且服务端 AI 配置未误伤', () => {
  // 2026-12-16：合成旧树现造（_r103_old 未入库，见文件头）——
  // 含全部 6 处禁语 + 全部已删文件，判据必须逐项报红，证明锁没被掏空。
  const oldTree = mkdtempSync(join(tmpdir(), 'no-client-direct-ai-'))
  try {
    const srcDir = join(oldTree, 'src')
    mkdirSync(join(srcDir, 'config'), { recursive: true })
    mkdirSync(join(srcDir, 'services'), { recursive: true })
    mkdirSync(join(srcDir, 'features', 'PaperBank'), { recursive: true })
    // 已删文件全部复活（其中 config/ai.js 同时塞满禁语，模拟 r102 旧形态）
    writeFileSync(join(srcDir, 'config', 'ai.js'), [
      "export const AI_CONFIG = { endpoint: 'https://api-inference.modelscope.cn/v1' }",
      'const key = import.meta.env.VITE_AI_API_KEY',
      'const endpoint = import.meta.env.VITE_AI_ENDPOINT',
      'const model = import.meta.env.VITE_AI_MODEL',
      'export function buildOCRPrompt() {}',
    ].join('\n'))
    for (const f of FORBIDDEN_FILES.slice(1)) {
      writeFileSync(join(oldTree, f), 'export {}\n')
    }
    const probe = collectFailures(srcDir)
    assert.ok(probe.length >= 5, `判据套合成旧树应报 ≥5 处，实际 ${probe.length} —— 锁可能被掏空`)
    // 逐项核对：每条禁语与每个已删文件都必须被点名（防判据被悄悄删掉几条）
    for (const [needle] of BANNED_SNIPPETS) {
      assert.ok(probe.some((f) => f.includes(`"${needle}"`)), `合成旧树的禁语 ${needle} 未被检出`)
    }
    for (const f of FORBIDDEN_FILES) {
      assert.ok(probe.some((x) => x.startsWith(`${f}:`)), `合成旧树的已删文件 ${f} 未被检出`)
    }
  } finally {
    rmSync(oldTree, { recursive: true, force: true })
  }
  const serverAI = readFileSync(join(ROOT, 'server/config/ai.js'), 'utf8')
  assert.ok(serverAI.length > 500, '服务端 AI 配置（server/config/ai.js）必须仍在 —— 删的是前端，不是服务端')
})
