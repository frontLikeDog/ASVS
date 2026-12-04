# 06 · Agent 工作流、审批与可恢复执行

> 状态：**当前实现基线**｜更新：2026-12-04｜基线提交：`main @ 1766fee`
> 原则：LLM 负责判断与提案，确定性编排器负责状态、权限、重试与审计。本文描述已实现的行为；
> 只有 §1 的「六角色」是设计意图，实际只实现了其中三个的自动化版本。

## 1. 角色与现实

| 设计角色 | 实现状态 |
|---|---|
| Product Analyst | **确定性规则**（4C 分类器，无 LLM），不做语义分析 |
| Creative Director | **真实 LLM**（5E `DirectorService`）：只输出 `DirectorDraftV1`，编译器定案 |
| Demo Planner | **确定性模板**（5C 四个模板），无模型 |
| Capture Executor | `browser-worker` 子进程执行已批准 DemoPlan |
| Video Editor | 前端 Zustand 编辑器（[`libs/features/video-studio`](../libs/features/video-studio)） |
| Quality Reviewer | **确定性规则**（5D 独立 QA），不是模型评分 |

模型**没有任何工具**：导演只发一次（或有限次修复）`/v1/chat/completions` 请求，不联网、不读文件。

## 2. 主工作流（11 步服务端 DAG）

```text
freeze_input → verify_claims → plan_demo →〔Gate 2〕→ capture_demo → qa_capture
  → prepare_media → synthesize_voice → generate_subtitles → render_video → qa_final
  → register_artifacts
```

与设计稿的差异（均已验收）：`qa_capture` 在 TTS/渲染**之前**早拦截；`qa_final` 在 `register_artifacts` **之前**全量复核；`verify_claims` 与 4D 共用 `resolveClaimPublishEligibility`。浏览器内的「模拟 DAG」（`libs/domain/src/production.ts`，10 步）是独立的、诚实标注的前端演示，不与服务端 DAG 混用。

## 3. 三个审批 Gate

- **Gate 1（脚本）**：前端 `stage: script_review` 交给人确认，**没有**服务端审批台账与 digest 绑定（5E 明确不做，见 [docs/17](17-AI-DIRECTOR-SLICE.md) §3.4）。
- **Gate 2（录屏）**：**已实现**。`orchestration_approvals` append-only，`subjectDigest = computeDemoPlanDigest`；修改计划后旧审批失效（`plan_digest_stale` 409）；批准/驳回/改计划都有审计。
- **Gate 3（交付）**：**已实现**。`POST /exports` 五道门：视频已批准、`qa_final` 报告存在、报告哈希未漂移、报告针对当前 MP4、QA 未 fail。

## 4. 结构化 Agent 输出（5E 实际契约）

```ts
DirectorDraftV1  // libs/domain/src/director.ts，.strict()
  brief: { title, objective, audience, tone, durationSec, … }
  scenes: [{ intent, narration, caption, visualHint, featureId?, claimIds?, durationSec }]
  openQuestions: string[]
```

- 出现 `eligibility` / `status` 等编译器保留字段 → `director.schema_extra_field`，进入修复或降级。
- 非法 JSON / 截断 → 最多 `ASVS_DIRECTOR_MAX_REPAIRS`（默认 2）次结构化修复 → `fallback_required`。
- 审计行只存 id / 提示词版本 / SHA256 / 错误码 / token / 延迟 / 费用状态；**不存提示词全文，也不存未通过校验的原始输出**。
- 未配置供应商 → 503 `director_not_configured`，前端退回规则草案并标注。

## 5. 可恢复执行机制（5A 实际实现）

- 队列是 SQLite 表；`Orchestrator.pump()` 用 `BEGIN IMMEDIATE` 租约，`attempt += 1`。
- worker 子进程通过 stdout JSONL 回报 `heartbeat` / `progress` / `checkpoint` / `completed` / `failed`；checkpoint 立即落 `orchestration_checkpoints` 与 `render-checkpoint.json`。
- `SIGKILL` 后新 API 实例把旧租约视为孤儿（`heartbeat_lost`），按 `bundle_ready` checkpoint 续跑，不重做 Remotion 打包。
- 取消会清理子进程；「取消落在渲染启动前窗口」有专门回归用例。

**已覆盖的故障**（真实测试）：渲染 worker 被杀；API 重启；重试耗尽；声明阻断；非 16:9；取消；非法迁移；TTS 401/429/超时；导演非法输出 / 截断 / 注入；QA OCR 不可用；QA 隐私命中阻断导出。

**未覆盖**：浏览器 worker 进程崩溃后的自动续跑（录屏步骤失败即终止，需重新审批）；数据库提交后消息未投递（本地 SQLite 无 outbox）；多实例并发。

## 6. Prompt Injection 与工具权限

- 源码、README、PR 标题/正文、网页 DOM 均视为不可信数据。
- 导演信封对所有字符串逐字段清洗（64 KB 上限、非随机 nonce/canary、`detectPromptLeak`），外发前 `scanJsonStrings` 脱敏。
- 12 个红队夹具覆盖伪造 eligibility、零宽字符、跨功能 Claim、canary 回显、密钥泄露等，无一能绕过编译器（`injection-fixtures.test.ts` 12/12）。
- `browser-worker` 只接受语义 selector 与 allowlist origin，不执行任意脚本。

## 7. Agent 框架

**未引入 Mastra / LangChain**。5E 明确把「业务状态机、审批与证据」留在自有契约里；5E 规格原文的这条要求已满足——导演没有任何工具，也没有框架内部状态参与正确性。

## 8. 人机协作体验

生产页 `ServerOrchestrationPanel` 展示：11 步 DAG（含 skipped）、当前步骤、事件流、Gate 2 计划与审批、失败证据（报告/截图/trace）、QA 报告（定位到镜头）、产物下载（校验 SHA256）、导出包。所有模拟与真实能力在 UI 上分别标注。

## 9. Agent 交付标准

结构化输出符合 Schema；证据引用可解析；危险工具权限被拒绝；失败可定位；输出能被下游确定性消费。5E 的三条 Exit 标准即此标准的实例化（[docs/17](17-AI-DIRECTOR-SLICE.md) §3.2）。

**关联文档**：02、03、05、08、09。
