# 05 · 领域数据模型、IR 与协议

> 状态：**当前实现基线**｜更新：2026-12-04｜基线提交：`main @ 1766fee`
> 本文以 `libs/domain/src/` 中的 Zod Schema 为准；代码是唯一事实源，本文记录结构与不变式。
> 所有契约在运行时经 Zod `.strict()` 校验，TS 类型由 `z.infer` 派生，不手写重复类型。

## 1. 聚合与实体（实际 `StudioSnapshot`）

工作区是一个版本化 JSON 快照（`STUDIO_SNAPSHOT_VERSION = 2`），由 13 个数组组成：

| 聚合 | 实体（数组） | 说明 |
|---|---|---|
| Project | `projects`（含 `brand`、`sources`、`defaultAspect`） | 无 Tenant / Member 实体；单工作区、无登录 |
| Knowledge | `features` / `claims` / `evidence` / `suggestions` | 引用关系，不复制事实 |
| Timeline | `pullRequests` / `releases` | PR 与 Release 时间线 |
| Video | `videos`（`VideoProject` + `brief` + `scenes`） / `templates` | 场景引用 `featureId` / `claimIds` |
| Media | `assets`（`mock` + 可选 `media`） | 真实录屏写 `media` 与 SHA256 |
| Production | `runs`（浏览器内模拟 DAG） / `exports` / `activity` | 服务端运行不在此快照，在 SQLite |

服务端另有：`workspaces`（整快照 + revision）、`knowledge_snapshots`、`pr_change_candidates`、`claim_verifications`（append-only）、`orchestration_runs/_jobs/_checkpoints/_artifacts/_events`、`orchestration_approvals`（append-only）、`speech_cache`、`export_bundles`、`qa_reports`、`director_generations`（append-only）。SQLite `PRAGMA user_version` 当前 **v9**。

**没有** `tenantId`：所有资源属于单一本地工作区。多租户是 ADR-006，未实现。

## 2. 关键状态与枚举（源码定义）

```ts
FeatureStatus   = proposed | implemented | verified | deployed | stale | deprecated
ClaimStatus     = proposed | supported | verified | stale | rejected
ClaimEligibility= publishable | needs_qualification | blocked_unverified | blocked_stale | blocked_rejected
EvidenceKind    = source | test | runtime | release | human
SceneStatus     = draft | approved | review
VideoStage      = draft | planning | script_review | storyboard_ready | producing | review | changes_requested | approved | exported
VisualType      = real_demo | motion | generated | title | cta
AspectRatio     = 16:9 | 9:16 | 1:1（渲染只接受 16:9）
```

`Claim.eligibility` 由 `resolveClaimPublishEligibility` 从证据推导，是审核与编排的硬门禁：只读源码证据 = `blocked_unverified`；只有 Release = `needs_qualification`；生产运行态 + 人工批准 = `publishable`。**AI 导演无法改写它**——模型输出里出现该字段即校验失败（[docs/17](17-AI-DIRECTOR-SLICE.md)）。

服务端运行状态：

```ts
RunStatus = queued | running | awaiting_approval | succeeded | failed | cancelled
JobStatus = queued | leased | running | succeeded | retryable | failed | cancelled
```

状态迁移由 `libs/domain/src/orchestration.ts` 的 `ALLOWED_*_TRANSITIONS` 与 API 服务共同强制，客户端不能任意改状态。

## 3. 关系

```text
Project → Feature → Claim → Evidence
Project → PullRequest / Release → (4C) PRChangeCandidate → (4D) Feature / Claim
Project → VideoProject → Scene → Asset / Claim
VideoProject → (5A) OrchestrationRun → Job → Checkpoint / Artifact / Approval
OrchestrationRun → (5D) QaReport       OrchestrationRun → (5B) ExportBundle
OrchestrationRun → (5E) DirectorGeneration（审计）
```

失效传播：源码文件 / PR / 部署版本变更后，只把直接或间接依赖的 Claim、Scene 标 `stale`；已批准视频退回 `changes_requested`。历史版本保留可审计。

## 4. 核心运行时契约（摘录，完整定义见源码）

```ts
// libs/domain/src/render.ts
StoryboardV1      { schemaVersion:'1', fps, scenes: StoryboardSceneV1[] }
StoryboardSceneV1 { id, order, durationFrames, revision, visual, claimIds, assetIds, … }
RenderInputV1     { storyboard, assets[], renderProfile, … }
RenderProfile     { width:1920, height:1080, codec:'h264', crf:18 }
RenderManifestV1  { compositionId, sceneDigests[], assetHashes, rendererVersion, … }
ArtifactReceiptV1 { sha256, durationMs, width, height, fps, rendererVersion, compositionId }

// libs/domain/src/orchestration.ts
RenderJobInputV1  { jobId, artifactId, runId, input, media[], audio[], subtitlesPath?,
                    timingAdjustments?, outputFileName, jobDigest, createdAt }
OrchestrationRunV1{ status, currentStepKey, steps[], inputDigest, renderProfile, … }
RenderCheckpoint  { jobDigest, phases[{ phase, at, payload }] }

// libs/domain/src/capture.ts
DemoPlanDraftV1   { id, projectId, baseUrl, allowedOrigins[], resetStrategy,
                    viewport, locale, timezoneId, colorScheme, steps[], capture, … }
DemoStep          { id, action:'navigate'|'click'|'fill'|'press'|'wait_for'|'assert'|'capture',
                    target?, value?, valueRef?, key?, timeoutMs, dwellMs, state, assertion? }
CaptureReceiptV1  { assertions: { total, passed, failed }, steps[], clipSha256, … }

// libs/domain/src/director.ts（子路径导入，不进首屏）
DirectorDraftV1   { brief, scenes[], openQuestions[], … }  // .strict()；无 eligibility/status

// libs/domain/src/qa.ts（不进首屏）
QaReportV1        { verdict:'pass'|'pass_with_warnings'|'fail', findings[], checks[],
                    boundArtifacts[], policyVersion:'qa-v1' }
```

每个契约都带 `schemaVersion`；不兼容变更创建 V2 并配迁移测试。`@asvs/domain/director` 与 `@asvs/domain/qa` 是子路径导出，barrel 故意不 `export *`，防止大契约进入首屏 chunk。

## 5. DemoPlan 的安全约束

- selector 只允许语义前缀：`role=` / `label=` / `heading=` / `testid=` / `text=`；CSS / XPath / nth / JS 在打开浏览器前被拒绝。
- `valueRef` 指向 fixture 数据，真实密码不得写入计划；计划里只出现搜索词这类 UI 文本。
- `allowedOrigins` 必须是服务端 `ASVS_CAPTURE_ALLOWED_ORIGINS` 的子集，导航前与网络路由双层检查。
- 计划是数据不是脚本；审批绑定 `computeDemoPlanDigest` 的 SHA256，任何修改使旧审批失效。
- 自定义计划（`custom` 模板）只接受相同 DSL 的步骤数组，仍禁止脚本。仅通过 API `customSteps` 创建；Web UI 无步骤编辑器，不提供该选项。

## 6. 缓存指纹与幂等

- `renderInputDigest`：对冻结 `RenderInputV1` 做稳定序列化 SHA256，写入 manifest 与 job。
- `jobDigest`：绑定 checkpoint 文件；worker 重启后只认同一 digest 的 checkpoint。
- TTS 缓存键：`sha256(text + voiceId + speed + provider + model + format)`；命中不重复计费，缓存文件被篡改则驱逐重合成。
- 导演幂等：唯一索引 `(workspace_id, idempotency_key)`；重放返回字节相同响应，0 次额外模型调用。
- 知识索引增量：按 GitHub blob SHA 复用未变文件（同一提交热扫描 0 次下载）。

## 7. 存储与版本化规则

- `KnowledgeSnapshot` 不可变、只追加；同步生成新快照。
- `Scene.revision` 单调递增；`VideoProject.fps` 冻结；时长以 `durationFrames` 为权威。
- `Approval` 绑定 subject digest；`claim_verifications`、`orchestration_approvals`、`director_generations` 只追加。
- 工作区备份只含元数据；`Asset.media` 是相对路径，媒体不随 JSON 迁移。
- 媒体落本地 `data/artifacts`，以 SHA256 内容寻址；对象存储是 ADR-003，未实现。

## 8. ATVG2 协议草案（未实现）

`ProductEventV1` / `EvidenceRefV1` / `CapabilityInvocationV1` 仍是拟议接口，没有任何代码、测试或真实集成。Standalone 模式不依赖它们（docs/08 §7）。

**关联文档**：03、06、07、08、09。
