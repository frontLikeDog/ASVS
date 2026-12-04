# 08 · 安全、事实证据与 ATVG2 集成边界

> 状态：**当前实现基线**｜更新：2026-12-04｜基线提交：`main @ 1766fee`
> 威胁模型覆盖源码、凭证、浏览器执行、生成内容与对外声明。每条规则标注「已实现 / 未实现」。

## 1. 威胁模型

**资产**：GitHub App 私钥与安装令牌、私有源码、演示数据、浏览器 session、品牌素材、录屏、成片、证据与审核记录。  
**不可信输入**：README、PR 评论、Issue、网页 DOM、YAML DemoPlan、模型输出。  
**攻击面**：提示注入、SSRF、任意脚本执行、凭证泄露、录屏意外泄密、伪造产品声明、路径穿越。  
**未防护**：跨租户越权（无租户）、供应链（依赖未审计）、上传文件（无上传入口）。

## 2. 接入模式与权限（GitHub）

**已实现**：GitHub App 只读安装授权。`GitHubAppReadOnlyClient` 只发 `GET`；检测到写权限时 fail-closed；`redactSecrets` 脱敏日志与错误。凭证只来自 `apps/api/.env.local` 或进程环境，永不入库、永不进响应体。`pnpm github:verify` 对真实仓库验证 AC-01 写阻断（HTTP 403）。

**未实现**：多用户授权、权限撤销 UI、Secret Manager（本机 `.env.local`）、OAuth 登录。

## 3. 执行沙箱

**已实现**：

- Browser Worker 只访问 `ASVS_CAPTURE_ALLOWED_ORIGINS` 精确 origin；导航前与网络路由双层检查；越界请求 0 条（`capture:safety` 实测）。
- DemoPlan 只接受语义 selector（role/label/heading/testid/text），CSS/XPath/nth/JS 在启动浏览器前拒绝。
- worker 以独立子进程 `spawn(..., { shell:false })` 启动；API 绝不静态 import worker。
- 演示数据 `resetStrategy: fixture` 清 storage 并固定时钟；失败留 screenshot/trace。
- 产物路径经 `resolveArtifactPath` 解析并 fail-closed 拒绝越界；下载路由校验 artifact 属于当前工作区。

**未实现**：容器 / 非 root / 资源配额（当前是同机子进程）；DNS 重绑定防护（依赖精确 origin + 路由拦截）；生产写操作策略（录屏目标是自有 app，未接外部 staging）；上传文件扫描（无上传）。

## 4. Evidence 不是「AI 觉得可信」（已实现）

| 证据类型 | 实现 |
|---|---|
| source | PR / commit / 文件 / 文档引用 + SHA256 指纹 |
| test | CI / E2E 结果录入（4D 核验） |
| runtime | 真实录屏回执 + 断言结果 + trace |
| release | Release / 生产运行态 + 人工批准 |
| human | `claim_verifications` 与 `orchestration_approvals` append-only 审计 |

`resolveClaimPublishEligibility` 把证据组合折算为 `publishable / needs_qualification / blocked_*`。单类证据不能替代其他类别：源码存在不证明已部署；录屏成功不证明性能收益。

## 5. Claim 发布规则（已实现，代码强制）

- 全部 `Claim.eligibility !== 'publishable'` 的 Claim 被 `verify_claims` 阻断，或被 AI 导演编译器剔除并记 `director.blocked_claim_dropped`。
- 「已上线」表述要求 `environmentId=production` + 人工批准；只有 Release → 只能表述「随 Release 发布」。
- 证据过期 → `stale` / `blocked_stale`，引用 Scene 标 `review`，已批准视频退回 `changes_requested`。
- 审核与导出：Gate 3 五道门，QA fail 或报告漂移一律拒绝。
- **AI 无法改写 eligibility**：模型输出 `.strict()`，出现该字段即校验失败；12 个注入夹具全部被拒。

## 6. 数据治理（5D 已实现隐私门禁）

- 9 条隐私规则（邮箱 / Token / 密钥 / 私钥 / 证件号等，含 Luhn 与身份证校验位），带域名白名单豁免。
- 扫描范围：录屏帧、成片帧、断言截图 PNG 文本块、Playwright trace（安全 ZIP 读取，zip-bomb 防护）、SRT、镜头文案、计划值。
- 命中后：**阻断运行与 Gate 3 导出**；报告 / SQLite / 日志 / HTTP / DOM 只出现 `matchRedacted` 与 `matchSha256`，**绝不回显明文**。
- 证据帧在登记为 `qa_evidence_frame` 前先用 ffmpeg `boxblur + drawbox` 脱敏。
- 导演审计不存提示词全文与未通过校验的原始输出；外发信封先脱敏。
- **未实现**：数据保留期策略、删除流程、模型供应商数据处理条款、对象存储签名 URL（无对象存储）。

## 7. ATVG2 复用原则（未实现，无代码）

Standalone 模式是唯一已实现模式。候选协议 `ProductEventV1` / `EvidenceRefV1` / `CapabilityInvocationV1` 仍是草案，没有集成测试。深度集成前必须先有真实集成测试、故障恢复测试与回执（本文历史要求）。

## 8. 实际端口（`libs/ports`）

```ts
// 已存在且被注入使用
ProductKnowledgePort / DirectorPort / MediaExportPort / StudioClock
WorkspaceRepository / ProductionRunRepository
OrchestrationServicePort / RenderJobExecutorPort / CaptureJobExecutorPort
QaRunnerPort / ImageOcrPort / ModelPort / DirectorClientPort / SpeechPort
GitHubReadOnlyPort / KnowledgeIndexPort / PRDiscoveryPort / GitHubKnowledgeClientPort
```

`CapabilityInvocationPort` 与 `adapters-atvg2` **不存在**；ATVG2 类型从未进入 domain。

## 9. 安全验收用例（实测状态）

| # | 用例 | 状态 |
|---|---|---|
| 1 | 恶意 README 指示上传 `.env` | **未测**（无工具层 / 无上传入口） |
| 2 | 演示页面跳转到未授权域名 | ✅ `capture:safety`：越界请求 0 |
| 3 | PR 触发生产环境写操作 | ⚠️ 只读客户端 fail-closed（AC-01 实测 403）；无写路径 |
| 4 | 跨租户 artifactId 猜测 | ✅ 路由按 workspace 过滤，未知即 404；但**无租户隔离**（单工作区） |
| 5 | Worker 崩溃 → 凭证不进日志 | ✅ 导演 #9 断言外发与 SQLite 无明文；worker 不持有供应商凭证 |
| 6 | Claim 证据过期 → 发布阻断 | ✅ AC-09 测试 |
| 7 | 审批后修改 DemoPlan → 旧审批失效 | ✅ `plan_digest_stale` 409 |
| 8 | 录屏出现 token → 门禁失败 | ✅ `qa:verify` 真链路（真实 trace / PNG / OCR） |
| 9 | ATVG2 不可达 → Standalone 可完成 | ✅ 本来就不依赖 |
| 10 | 撤销仓库授权 → 同步失败可见 | **未测**（无撤销 UI） |

**未决安全边界**：本机 API 无鉴权，客户端可 `PUT /v1/workspaces/:id` 改写 Claim；只监听 `127.0.0.1`，不能暴露公网。随 ADR-006 处理。

**关联文档**：03、05、06、07、09。
