# Neon / Render 传输排查清单（2026-12-30，只读代码排查）

背景：Neon 生产库 bak 传输 5GB 与 Render 带宽 5GB 均用满，等 2027-01-01 重置。
本清单未连生产库（额度已满），传输排序为代码层预估，非实测拆分；
真实拆分 1 月 1 日后看 Render Metrics 与 Neon 控制台。

## 预估传输大头（按频率 × 单次行数排序）

1. **每晚全量备份** `scripts/dailyBackup.mjs:79`：12 张表逐表 `SELECT *` 全量拉取，
   数据量随错题/题目增长，是固定大头。改法（待负责人拍板，涉及恢复能力）：
   增量备份（只备当日变化行）或补充表隔日备；改前保留至少一份全量。
2. **sweep 巡检**：unjudgedRejudge 5min、choiceAnswerLetter 10min、stemTruncation 10min、
   answerBackfill 默认 5min（env 可调）。本地后端与 Render 生产同开时双跑翻倍——
   本地不开后端时确认进程已停。降级开关已加：`BANDWIDTH_DEGRADED=1` 间隔 ×4
   （`server/utils/sweepInterval.js`，2026-12-30）。
3. **工作台轮询**：summary 45s / in-progress 15s。两接口已是计数+LIMIT+列裁剪，
   服务端缓存 TTL 2026-12-30 由 10s 提到 30s，多标签页共享。
4. **SELECT \* 存量**：server 内约 29 处，多数带 WHERE 按 id/学生查、单行或小批量，
   不是大头；`diagnosis.js:255` 按 resource_id 拉整卷题目、`neonService` question_assets
   两处为整组拉取，期末后按 pg_stat_statements 实测再决定是否裁列。

## 2027-01-01 重置后执行清单

1. 先验数据库查询通不通、批改/上传/看图整链，再盯用量。
2. Neon 控制台启用 pg_stat_statements（或确认已启用），跑一周后按
   `rows`（返回行数）排序取 Top10 查询，对照轮询/sweep 接口逐条裁列+分页。
   参考查询：
   `SELECT query, calls, rows FROM pg_stat_statements ORDER BY rows DESC LIMIT 10;`
3. Render Metrics 按流量类型拆分记录：HTTP 响应 / 主动外发各占多少，
   第一周每天记一次（记入优化轮 LOG），确认图片直连 R2 后图片流量是否消失。
4. 用量到 50%（2.5GB）预警记录；到 80%（4GB）设 `BANDWIDTH_DEGRADED=1` 重启降级，
   并把 answerBackfill 间隔 env 调大；保批改主链路到期末。
5. 一周后复盘：备份改增量/降频是否执行，等负责人拍板。
