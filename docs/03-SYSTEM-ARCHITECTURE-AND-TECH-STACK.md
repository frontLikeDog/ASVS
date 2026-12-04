# 03 · 系统架构与技术选型

> 状态：**当前实现基线**｜更新：2026-12-04｜基线提交：`main @ 1766fee`
> 原则：模块化单体 Control Plane + 独立执行 Worker + 可替换适配器。本文描述**仓库里已经存在的东西**；
> 目标态（PostgreSQL / 对象存储 / 多实例）只在 §11 作为 ADR 待决项出现。

## 1. 实际架构

```mermaid
flowchart TB
  UI[apps/web-studio\nReact + Vite + Zustand] --> API[apps/api\nFastify + node:sqlite]
  API --> DB[(SQLite 单文件\nworkspaces / orchestration_* /\nqa_reports / director_generations …)]
  API --> DIR[AI Director\nOpenAI 兼容 /v1/chat/completions]
  API --> GH[GitHub App 只读 API]
  API --> BROWSER[workers/browser-worker\nPlaywright Chromium\n独立子进程]
  API --> SPEECH[TTS 供应商\nOpenAI 兼容 /v1/audio/speech]
  API --> RENDER[workers/render-worker\nRemotion + FFmpeg\n独立子进程]
  BROWSER --> ART[data/artifacts\n本地目录，SHA256 回执]
  RENDER --> ART
  SPEECH --> ART
  API --> ART
```

- **没有**：PostgreSQL、外部消息队列（Redis/BullMQ）、对象存储/CDN、登录/多租户、多 API 实例。
- 编排队列就是 SQLite 表（`orchestration_runs/_jobs/_checkpoints/_artifacts/_events`），
  由 `Orchestrator.pump()` 在 API 进程内租约推进；worker 是 `node` 子进程，stdout JSONL 事件回传。
- 浏览器端默认纯 localStorage；启用「工作区同步」后才写入本机 API。两种模式并存，UI 分别标注。

## 2. 技术栈（已锁定版本）

| 层 | 实际选型 | 说明 |
|---|---|---|
| Monorepo | Nx 22 + pnpm 10.18.3 | affected CI、项目边界 lint、任务缓存 |
| 前端 | React 19 + Vite 6 + Zustand 5 + React Router 7 + Tailwind 4 | `apps/web-studio`、`libs/features/*` |
| API | Node ≥22.13 + Fastify 5 + `node:sqlite` (`DatabaseSync`) | [ADR-001](adr/ADR-001-api-framework-fastify.md) |
| 存储 | SQLite 单文件，`PRAGMA user_version` 迁移链（当前 v9） | [ADR-008](adr/ADR-008-sqlite-workspace-storage.md) |
| 浏览器 | Playwright 1.65 + Chromium，固定 1920×1080 / DPR 1 / zh-CN / Asia/Shanghai / dark | `workers/browser-worker` |
| 视频 | Remotion 4.0.545 + FFmpeg（系统 PATH） | `libs/render` 纯组件；`workers/render-worker` 渲染 + ffprobe |
| TTS | `SpeechPort` 抽象；`openai_compatible` / `deterministic_test` / `unconfigured` | 内容寻址缓存，不重复计费 |
| LLM | `ModelPort` 抽象；`openai_compatible`（`json_schema` 严格模式）/ `deterministic_test` / `unconfigured` | 模型只提案，编译器定案（[docs/17](17-AI-DIRECTOR-SLICE.md)） |
| GitHub | GitHub App 只读安装凭证，严格 `GET`，写权限 fail-closed | `apps/api/src/github/` |
| 代码检索 | GitHub tree/blob API + SHA256 blob 复用（无 git clone / ripgrep / AST） | 冷 37.9 s → 热 1.7 s（322 文件基准） |
| 原生加速 | 无 Rust | 无性能基准前不引入 |

## 3. Node 与 Rust 的性能边界

Node.js 负责 API、I/O、业务逻辑、任务调度；CPU 密集任务不得长时间阻塞主事件循环。Chromium、Remotion、FFmpeg 一律在隔离子进程中运行（`RenderProcessExecutor` / `CaptureProcessExecutor`，`shell:false`）。Rust 仅在 profiling 证明 Node 方案无法满足索引性能或内存目标时引入——目前索引走 GitHub API，瓶颈是网络，不是 CPU。

## 4. 边界与依赖方向（由 `pnpm lint:boundary-check` 与 ESLint 强制）

实际项目与标签：

| 项目 | tags |
|---|---|
| `apps/web-studio` | `type:app scope:studio` |
| `apps/api` | `type:app type:api scope:api runtime:node` |
| `workers/browser-worker` | `type:worker scope:capture runtime:node` |
| `workers/render-worker` | `type:worker scope:render runtime:node` |
| `libs/domain` | `type:domain scope:shared runtime:universal` |
| `libs/ports` | `type:port scope:shared runtime:universal` |
| `libs/adapters-http` | `type:adapter scope:shared runtime:browser` |
| `libs/render` | `type:render scope:shared runtime:universal` |
| `libs/mock-data` / `libs/mock-services` | `type:mock-*` |
| `libs/state` | `type:state scope:shared runtime:browser` |
| `libs/ui` | `type:ui scope:shared runtime:browser` |
| `libs/features/*` | `type:feature scope:project\|video\|production runtime:browser` |

规则：`type:api` 不得 import React 应用、Zustand store 或 feature；`libs/ports` 只依赖 domain；`libs/domain` 不依赖框架 / Remotion / GitHub SDK；worker 只经 `libs/domain` 契约通信，API 绝不静态 import worker；`@asvs/domain/director` 这类子路径用于把大契约挡在首屏 chunk 之外。

## 5. 数据流与一致性

1. Source Sync 生成不可变 `KnowledgeSnapshot`（git SHA + 逐文件 SHA256）。
2. AI 导演用冻结快照 + SQLite 工作区事实生成 `DirectorDraftV1`；确定性编译器重算 Claim 资格、素材、ID、时长，产出 `VideoProject`。
3. 用户审批 Gate 1/2/3；Gate 2 绑定 DemoPlan digest。
4. 编排器按 11 步 DAG 推进：`freeze_input → verify_claims → plan_demo → capture_demo → qa_capture → prepare_media → synthesize_voice → generate_subtitles → render_video → qa_final → register_artifacts`。
5. 每步写 checkpoint；worker 崩溃或 API 重启后按 checkpoint 续跑。产物落本地 `data/artifacts`，manifest 记录逐场景与素材 SHA256。

幂等键：`(workspace_id, idempotency_key)` 唯一索引；TTS 用内容寻址缓存；渲染 job 用 `jobDigest` 绑定 checkpoint。

## 6. HTTP 接口（实际路由）

```text
GET  /v1/health
GET  /v1/workspaces/:id            PUT /v1/workspaces/:id      GET /v1/workspaces/:id/export
GET  /v1/github/status             GET  /v1/github/repos/:owner/:repo/(pulls|files|release|readme)
POST /v1/github/repos/:owner/:repo/index        GET …/snapshots[/:snapshotId]
POST /v1/github/repos/:owner/:repo/discover     GET …/candidates[/:candidateId]
POST …/claims/:claimId/verify                    GET …/claims/:claimId/verifications
POST …/candidates/refresh-staleness
POST /v1/workspaces/:ws/orchestration/runs       GET /runs[/:runId]
POST /runs/:runId/(cancel|retry|approve|reject)  PUT  /runs/:runId/demo-plan
GET  /runs/:runId/(qa-report|latest-qa-report)   POST /v1/workspaces/:ws/orchestration/exports
GET  …/artifacts/:artifactId/(download|inline)
POST /v1/workspaces/:ws/director/(plans|commands)  GET …/director/generations
```

契约全部 Zod 校验；错误码是稳定字符串（如 `aspect_not_supported`、`capture_origin_not_allowed`、`director_not_configured`）。前端用轮询（`POLL_INTERVAL_MS`）读取运行状态，**没有** SSE/WebSocket。接口**没有鉴权**，只监听 `127.0.0.1`。

## 7. Worker 运行模型

| Worker | 启动方式 | 隔离 | 输出 |
|---|---|---|---|
| Browser | `CaptureProcessExecutor` spawn `browser-worker` | 独立进程、origin allowlist、语义 selector、fixture reset | WebM/MP4 片段、截图、trace、断言回执 |
| Render | `RenderProcessExecutor` spawn `render-worker` | 独立进程、checkpoint 续跑 | MP4、SRT、manifest、receipt |
| Speech | 进程内适配器调用供应商 | 网络超时 / 重试 / 缓存 | 48 kHz WAV、哈希、使用量 |
| Director | 进程内 `DirectorService` | 并发上限 / 每日预算 / 注入隔离 | 编译后的 `VideoProject` + 审计行 |

取消需清理孤儿浏览器 / 渲染进程；`orchestrator.test.ts` 有「取消落在渲染启动前窗口，绝不留下无人终止的渲染进程」用例。

## 8. 可靠性设计

- 状态：run `queued/running/awaiting_approval/succeeded/failed/cancelled`；job `queued/leased/running/succeeded/retryable/failed/cancelled`。
- 心跳与租约；其他实例的活跃租约按孤儿回收（**单实例假设**，多实例前需真租约表或 PostgreSQL）。
- 重试有界；`SIGKILL` 后按 `render-checkpoint.json` 续跑（`orchestration:verify` 真实验证）。
- 不可变输入快照 + artifact hash 支持重现；TTS 结果内容寻址缓存。
- Fail-closed：未配置 TTS → 503；未配置 Director → 503；非 16:9 → 400；越界 origin → 请求前拒绝。

## 9. 可观测性

每个运行记录 runId、stepKey、attempt、checkpoint phases、事件流（JSONL → SQLite `orchestration_events`）、产物 SHA256、QA 报告；导演审计只存 id / 版本 / SHA256 / 错误码 / token / 延迟 / 费用状态，**不存提示词全文与未通过校验的原始输出**。日志不出现凭证（`director:verify` #9 断言）。

## 10. ATVG2 解耦策略

Standalone 模式是唯一已实现模式：没有 ATVG2 也能完成全部流程。候选协议 `ProductEventV1` / `EvidenceRefV1` / `CapabilityInvocationV1` 仍是草案，未实现、未测试。深度集成前必须先有真实集成测试（docs/08 §7）。

## 11. ADR 状态

| 编号 | 决策 | 状态 |
|---|---|---|
| ADR-001 | API 框架：Fastify | 已接受（[ADR-001](adr/ADR-001-api-framework-fastify.md)） |
| ADR-002 | 队列 | 待定（当前用 SQLite 表 + 租约，非最终方案） |
| ADR-003 | 对象存储 | 待定（当前落本地目录） |
| ADR-004 | TTS/LLM 抽象 | 实现已有（`SpeechPort` / `ModelPort`），正式 ADR 未写 |
| ADR-005 | Rust 索引阈值 | 待定 |
| ADR-006 | 多租户数据隔离 | 待定（当前无登录） |
| ADR-007 | 视频编辑器预览策略 | 待定（当前页面内时间轴预览） |
| ADR-008 | 工作区存储：SQLite | 已接受（[ADR-008](adr/ADR-008-sqlite-workspace-storage.md)） |

**关联文档**：04 Nx、05 Data、06 Workflow、07 Media、08 Security、09 Roadmap。
