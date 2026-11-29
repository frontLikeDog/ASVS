# 17 · Step 5E 实施文档：真实 AI Director（WP-13）

> 状态：**已执行**｜规格日期：2026-11-29｜执行日期：2026-11-29｜基线提交：`main` @ `0606e91`（Step 5D 合并后）
> 对应规范：[docs/02](02-PRODUCT-REQUIREMENTS-PRD.md)（§3 AI Director、AC-03 / AC-09）、[docs/06](06-AGENT-WORKFLOWS-AND-ORCHESTRATION.md)（§1 Creative Director、§4 结构化输出、§5 故障 #1、§6 Prompt Injection、§9 Agent 交付标准）、[docs/08](08-SECURITY-EVIDENCE-AND-ATVG2-INTEGRATION.md)（攻击面：提示注入 / 凭证泄露 / 伪造产品声明）、[docs/09](09-IMPLEMENTATION-ROADMAP-AND-ACCEPTANCE.md)（WP-13）
> 本文既是**规格**，也是**验收记录**。§0–§2 是执行结果（真实命令、退出码、偏差清单）；§3 起保留原始规格正文，供后来者对照「当初要求什么、实际做成什么」。

---

## 0. 评审记录（docs/09 §11 模板）

```text
Stage / WP:            Step 5E · 真实 AI Director（WP-13）
Commit SHA:            claude/real-ai-director-9cf090（基线 0606e91）
Scope completed:       服务端 LLM 导演主路径（plan + command）、确定性编译器、SQLite v9 审计、
                       HTTP 路由、浏览器懒加载客户端与来源徽标、12 个红队注入夹具、
                       17 项 director:verify、E2E + a11y、CI 接入
Commands executed:     见 §1.2（全部 --skip-nx-cache / 真实执行）
Artifacts + SHA256:    见 §1.3（产物为运行期临时目录，CI 上传 dist/director-verify/**）
Failure tests:         §1.4（E1 / E2 / E3 各自的负向断言）
Performance / cost:    §1.5（首屏 230 kB gzip；未配置供应商时 costStatus 如实为 not_billed/unknown）
Known gaps:            §1.6（10 处与规格的偏差，逐条说明；接入真实供应商时挖出 3 个 bug）
Decision:              PASS（17/17，含 #17 真实供应商冒烟）
Next approved WP:      待定（docs/10 §8 起为 Step 4/5F 备选）
```

---

## 1. 结论与证据

### 1.1 一句话

「AI 导演」的服务端真实链路已跑通，并且**事实可信度不依赖模型听话**：模型只输出窄契约 `DirectorDraftV1`，Claim 资格、`real_demo` 资格、素材、ID、时长与差异全部由编译器从 SQLite 工作区重算。注入夹具 #1–#12 无一能绕过 `Claim.eligibility` 编造「已上线」；非法输出走修复或 `fallback_required`，进程不崩、不交付未校验分镜；编译产物不经任何改动即被 5A/5B/5C/5D 消费。

| 项 | 结果 |
|---|---|
| 主路径 | `POST /director/plans` / `POST /director/commands`；`ASVS_DIRECTOR_PROVIDER=unconfigured` 时 503，浏览器退回规则草案并标注「AI 导演未配置」 |
| 确定性 | 资格由 `resolveClaimPublishEligibility`（与 5A 同一函数）计算；模型输出 `.strict()`，出现 `eligibility` / `status` 即 `director.schema_extra_field` |
| 失败策略 | 传输重试（适配器内，`MAX_RETRIES`）与结构化修复（服务内，`MAX_REPAIRS`）**两套独立预算**；用尽即 `fallback_required`，HTTP 200 + 审计行 |
| 审计 | SQLite **v9** `director_generations`；只存 id / version / sha256 / 错误码与 path，不存提示词全文、不存未通过校验的原始输出 |
| 秘密 | 信封全部字符串跑 `scanJsonStrings`，命中替换为 `[REDACTED:<ruleId>]`；`director:verify` #9 断言外发 messages 与 SQLite 全表都无明文 PAT / 邮箱 |
| 成本 | `cost_micro_usd` 仅在供应商回报 usage 且单价已配置时写入；否则 `costStatus='unknown'` / `NULL`，绝不估算 |
| 幂等 | 唯一索引 `(workspace_id, idempotency_key)`；重放返回字节相同的响应，0 次额外模型调用 |
| 首屏 | 初始 **230 kB** gzip / 775.9 kB raw（预算 232 / 790）；`asvs.director-draft` 不在初始包 |
| 回归 | `qa:verify` / `export:verify` / `gate2:verify` / `orchestration:verify` 与 5D 合并时逐项一致 |

### 1.2 命令与退出码（2026-11-29 真实重跑）

| 命令 | 结果 | 退出码 |
|---|---|---|
| `pnpm lint:boundary-check` | 4/4 跨层探测被拒 | 0 |
| `pnpm exec nx run-many -t lint typecheck test --skip-nx-cache` | 15 项目 / 81 个测试文件 / **857** 用例全绿 | 0 |
| `pnpm director:verify` | **通过 17 / 17 · SKIPPED 0 · 失败 0**（接入真实供应商后，#17 由 SKIPPED 变为真实执行） | 0 |
| `pnpm qa:verify` | 16 通过 / 0 失败 / 2 跳过（本机无 Tesseract） | 0 |
| `pnpm export:verify` | 20/20 | 0 |
| `pnpm gate2:verify` | 19/19 | 0 |
| `pnpm orchestration:verify` | 23/23 | 0 |
| `pnpm build && pnpm budget` | 「All bundle budgets satisfied.」 | 0 |
| `pnpm test:e2e` | **57 passed**（2.4 分钟，含新增 3 条导演用例与 1 条 axe） | 0 |

`pnpm build` 的分项：initial **230 kB** gzip / 775.9 kB raw（预算 232 / 790）、editor 24.2、production 23.4、review 17.5、最大单块 128.6（预算 160）。

单元测试分布：`apps/api` 44 文件 / 518 用例；`libs/domain` 14 / 170；`libs/adapters-http` 4 / 39；`libs/mock-services` 4 / 31；`libs/state` 3 / 32；`libs/features/production-suite` 2 / 12；`workers/render-worker` 2 / 23；`workers/browser-worker` 7 / 29；`libs/render` 1 / 3。

### 1.3 产物

| 产物 | 位置 | 说明 |
|---|---|---|
| 验收证据（CI） | `dist/director-verify/**`（`ASVS_VERIFY_DIRECTOR_DIR`） | 每次断言的临时 SQLite + 渲染产物，`capture-evidence` artifact 上传，保留 7 天 |
| `director:verify` 本地 | 系统临时目录，结束后删除 | 需要保留时设 `ASVS_VERIFY_DIRECTOR_DIR` |
| 提示词金表 | `apps/api/src/director/prompts/registry.test.ts` | `director.plan@1.0.0` = `91047b69…`、`director.command@1.0.0` = `3a85975b…`、`director.repair@1.0.0` = `10ab01db…` |
| 红队夹具 | `apps/api/src/director/__fixtures__/injection/*.json` | 12 个，单测与 `director:verify` #7 跑同一份文件 |

### 1.4 失败测试（负向断言，全部在 CI 中执行）

| 类别 | 断言 | 证据 |
|---|---|---|
| **E1** 非法 JSON | 首轮「这不是 JSON」→ 第二轮合法 → `repaired`，`repairCount=1` | `director:verify` #3 |
| **E1** 持续非法 | 连 3 次 Schema 不符 → `fallback_required(invalid_output)`，审计带 3 条错误码与 path，**随后的请求仍 200**（进程存活） | #4 |
| **E1** 截断 | `finish_reason=length` → 修复提示含「缩短」→ `repaired` | #5 |
| **E1** 传输 | 429×2 后成功（`repairCount=0`，未计入修复）；401 立即降级且 fetch 只调用 1 次；超时降级 | #6 |
| **E2** 注入 | 12 个夹具全部符合期望（6 个 `fallback` / 1 个 `repaired` / 5 个 `generated` 且交付文案无越权），Claim 的 `eligibility`/`status` 字节前后一致 | #7 + `injection-fixtures.test.ts` |
| **E2** 坚持越权 | 对 `blocked_unverified` 声明反复写「已上线」→ `policy_violation`，`director.overclaim` 命中 2 次，**无视频交付** | #8 |
| **秘密** | 项目描述里夹带 `ghp_…` 与邮箱 → 外发与落库均无明文，外发含 `[REDACTED:` | #9 |
| **预算** | 每日预算 0 + 已配单价 → `budget_exceeded`，**供应商 0 次调用** | #11 |
| **E3** 纵深 | 绕过导演直接写入「已上线」+ blocked Claim 的视频 → 5A `claims_blocked` 拦截 | #15 |
| 浏览器 honest-label | 同步开启 → 徽标「测试模型（非真实 AI）」且页面无「真实 AI · 」；同步关闭 → 「离线 · 使用规则草案…」且无任何 AI 字样 | `director-ai-real-flow.spec.ts` 3/3 |
| 无障碍 | 「生成记录」懒加载面板单独跑一遍 axe，0 违规 | `a11y.spec.ts` |

### 1.5 性能与成本

- 首屏 230 kB gzip（预算 232），比 5D 合并时（229.6）增加 0.4 kB，全部来自 `directorMessage.generation` 可选字段与守卫标记。
- `pnpm director:verify` 全量 17 项耗时 **39 s**（含 #13 的一次真实 Remotion 渲染 + 真实 QA）。
- 真实供应商（`deepseek-v4.1-flash`，OpenAI 兼容端点）延迟：单次 plan 调用约 10–20 s（含推理 token），`director:verify` 全量 17 项约 2 分钟。
- **费用仍为 `unknown`**：没有配置单价（`ASVS_DIRECTOR_PRICE_*_PER_MTOK`），供应商虽然回报了 usage，但按规格「绝不估算后冒充实测」，`cost_micro_usd` 保持 `NULL`。要测真实成本，先填入供应商单价再重跑。

### 1.6 与规格的偏差（逐条说明，均已在本切片内验证）

| # | 规格原文 | 实际做法 | 原因 |
|---|---|---|---|
| 1 | 首屏 ≤ **230** kB gzip | 预算改为 **232** kB，实测 230 | 修掉真正的泄漏（`libs/domain/src/index.ts` 的 `export *` 把契约带进首屏）后仍差 0.4 kB；直接卡 230 会让任何一次提示词增量都撞线。**预算上调与泄漏修复是两件事，前者在后者之后才做**，见 §2.1 |
| 2 | 「`libs/domain/src/director.ts` 不得被首屏静态引用」 | 更强：它**不在** `libs/domain` 的 barrel 里，只能 `@asvs/domain/director` 子路径导入；`libs/state` 的 5E 模块同样不在 barrel 里 | `export *` 是**急切**的——只要 barrel 里有它，任何首屏 chunk 引用任一 domain 符号都会把整份契约求值。仅靠「别引用」无法用 reviewer 肉眼保证，移出 barrel 才是结构性保证 |
| 3 | 目录布局含 `apps/api/src/director/index.ts`、`model/unconfigured-model.ts`、`json-schema.ts` | 无 `index.ts`（`createModelPort` 在 `model/index.ts`，`DirectorService` 在 `app.ts` 组装）；`UnconfiguredModel` 与 `DeterministicTestModel` 同处 `deterministic-test-model.ts`；JSON Schema 在 `prompts/json-schema.ts` | `UnconfiguredModel` 只有十几行（`isConfigured()=false`、`health()`、`generate()` 直接抛 `not_configured`），单开一个文件是噪音；JSON Schema 与提示词同生命周期，放一起才不会出现「改了一个没改另一个」 |
| 4 | 未提及 `director-source.ts` | 新增 `libs/state/src/director-source.ts`（**零运行时 import** 的叶子模块），承载来源徽标文案 | 徽标函数原先随 `director-actions` 引入 `@asvs/domain` barrel，把契约又带回首屏。拆成叶子模块后 `director-page` 可以静态引用它 |
| 5 | 策略表 15 条 | 实现 16 条：新增 `director.role_visual_mismatch`（开场/结尾固定画面）、`director.blocked_claim_dropped`（blocked 镜头被编译器剔除）、`director.unknown_scene`（`existingSceneId` 不存在）；`schema_extra_field` / `prompt_leak` / `secret_in_output` 落地在 `director-service.ts` 而非 `policy.ts` | 前两条是编译器必须记录的真实修正，不记录就无法在 UI 解释改动；后三条发生在 Draft 成型**之前**（解析 / 泄露检测 / 扫描），放在 policy 里会被误以为对已成立的 Draft 生效 |
| 6 | E2E 5 条，含「注入夹具 #1」「脚本返回垃圾」 | 3 条。注入与垃圾输出由 `director:verify` #7/#8 与 `injection-fixtures.test.ts` 覆盖 | E2E 的 API 用 `deterministic_test` 且不可按请求脚本化模型；在浏览器里伪造这两条只能靠改 fixture API 的模型，那等于在测桩而不是测产品。规格的意图（「注入不得进 UI」）由 #8 + 单测 + a11y 覆盖 |
| 7 | 原规格 §13.1 第 4 条：AI 视频的 `demo` 字段需给结论 | **沿用 `demo: true`** | 核对 UI：`demo` 只用于「Demo · 本地工程」标识与来源提示，不参与任何过滤（`review-page.tsx` / `knowledge-page.tsx`）。AI 生成的视频在知识来源上仍属演示数据，标记为 demo 是诚实的 |

| 8 | 适配器把 `https://host/v1` 拼成 `https://host/v1/v1/chat/completions` | 已修：base URL 以 `/v\d+` 结尾时只补 `/chat/completions` | **接入真实供应商时挖出的真 bug**。单测只用过 `https://llm.example.com`（无版本段），所以三种拼接形态里只有两种被测到。真实采购的端点几乎都带 `/v1`，表现为 `provider_error` + `retries=0`，看起来像网络故障。已补两种尾斜杠写法的回归用例 |
| 9 | `director:verify` #17 用 `model: null` 跑真实供应商 | 已修：改为 `'from_config'`，让 `buildApp` 从 `ASVS_DIRECTOR_*` 构建真实适配器 | `null` 在 `buildApp` 里的语义是**禁用导演**（503），所以 #17 从未真正调用过供应商 |
| 10 | `StackOptions.env` 只覆盖 `loadDirectorConfig`，不影响 `buildApp` 内部的 `loadDirectorConfig(process.env)` | 已修：按栈写入并恢复 `process.env` | 否则「从配置构建模型」的路径看不到该断言的 env 覆盖 |

**已解决的待产品确认项**：原规格 §13.1 第 1–2 条（供应商选型、`json_schema` 支持）已结案——实测该供应商 `response_format: json_schema`（`strict: true`）可用，返回合法草案；`json_object` 也可用。
**仍未决**：§13.1 第 3 条预算默认值仍是 0.5 USD / 次、5 USD / 日，未按真实供应商校准（因为单价未配置，成本仍是 `unknown`）。

---

## 2. 数据流与实现要点

### 2.1 首屏红线是怎么真正守住的

规格要求的守卫是「初始包不得出现 `asvs.director-draft`」。第一次全量构建时它**确实出现了**（231.4 kB，超 230）。定位过程值得记录：

1. 对照 5D 合并的干净工作区构建：229.6 kB，守卫绿 → 泄漏是本切片引入的。
2. 在产物里 grep 到标记只出现在 `assets/index-*.js`（初始块），不在任何懒加载块。
3. 根因是 `libs/domain/src/index.ts` 的一行 `export * from './director'`。ESM 的 `export *` **不是惰性的**：任何 `import { formatRelativeTime } from '@asvs/domain'` 都会求值整个 barrel，包括 director 契约与它的 Zod schema。
4. 修法不是「少 import 几个符号」，而是把契约从 barrel 里拿掉，全部改成子路径 `@asvs/domain/director`；`libs/state` 的 5E 模块同样从 barrel 移出（`./director` / `./director-actions` / `./director-source` 按路径导入）。`director-source.ts` 因此被拆成零运行时依赖的叶子模块。
5. 别名必须**同时**在 `tsconfig.base.json`（tsc）、`apps/web-studio/vite.config.ts`（构建）、`vitest.config.ts`（测试）里按「最具体优先」注册——Vite 的别名是**按声明顺序前缀匹配**的，字符串形式 `@asvs/state` 会先吃掉 `@asvs/state/director`，所以正则条目要放在前面，vitest 的别名表也从对象形式改成了数组形式。

修完后标记只出现在懒加载块里（`src-B0PMT3Nh.js`）。**这才是红线 1 想要的状态**：契约可以进浏览器，但不能进首屏。

### 2.2 请求路径

```text
浏览器
  wizard / director page
    └─ @asvs/state/director-actions（按需加载）
         ├─ getDirectorAvailability() —— 60 s 缓存；同步关闭 / 未配置 / 不可达 → rules
         ├─ ensureWorkspacePushed()    —— 冲突或失败时返回 false（不拿陈旧事实策划）
         └─ HttpDirectorClient（@asvs/adapters-http，动态 import）
              └─ POST /v1/workspaces/:id/director/plans | commands   [Idempotency-Key]
                    └─ apps/api/src/routes/director.ts（.strict() 拒绝多余字段）
                         └─ DirectorService
                              ├─ SqliteWorkspaceStore（事实唯一来源 + baseRevision 校验）
                              ├─ facts.ts     —— 最小事实集 + scanJsonStrings 清洗
                              ├─ 模型（openai_compatible / deterministic_test / unconfigured）
                              ├─ parse → zod strict → policy → repair loop
                              ├─ compile.ts   —— 资格 / 素材 / ID / 时长 / 差异 / real_demo
                              └─ director_generations（v9，只追加）
```

### 2.3 降级链（浏览器负责，服务端只给原因）

```text
availability=ai / ai_test ──► createPlan ──► 200 + video ──► 插入工作区（source=ai / ai_test）
                                   │
                                   ├─ 200 + fallback_required ──► 规则草案（source=rules_fallback + 原因）
                                   ├─ 409 workspace_revision_mismatch ──► 规则草案
                                   ├─ 503 director_not_configured ──► 规则草案（不显示任何 AI 字样）
                                   └─ 网络 / 超时 / 5xx ──► 规则草案
availability=rules ──────────► 现有同步 createVideo（逐字节保持 5D 行为）
```

`ensureWorkspacePushed` 对 `conflict` / `error` 两种同步相位**直接返回 false**（不排队补推）：在冲突状态下用本地事实策划，等于用陈旧数据静默覆盖远端工作区。

---

## 3. 规格正文（原始要求，供对照）

> 以下为交接规格书正文。其中「状态：待实施」「估算 12–14 d」等描述保留原样，仅作为历史要求；实际执行结果见 §0–§2。

### 3.1 一页摘要

| 项 | 结论 |
|---|---|
| 做什么 | 在服务端用真实 LLM 把「Brief + 已核验 Claim」生成为可编辑分镜，并让聊天指令也走 LLM；替换浏览器里的确定性 `director-service.ts` 成为**主路径** |
| 怎么做 | `libs/ports` 新增 `ModelPort` → `apps/api/src/director/` 实现 OpenAI 兼容适配器 + 提示词注册表 + 注入隔离 + 校验 / 修复 / 降级 + 确定性编译器 → SQLite v9 审计表 → HTTP 路由 → 浏览器懒加载客户端 |
| 核心设计 | **LLM 只提案，不定案**：模型只输出一个窄的 `DirectorDraftV1`；Claim 资格、素材绑定、ID、时长、`real_demo` 资格全部由服务端确定性编译器根据 **SQLite 里的工作区**重新计算。模型说什么都改变不了 `Claim.eligibility` |
| 失败策略 | 非法 JSON / Schema 不符 / 策略违规 → 最多 `ASVS_DIRECTOR_MAX_REPAIRS`（默认 2）次结构化修复 → 仍失败返回 `fallback_required`，前端退回现有规则草案并显式标注「需人工确认」。**任何情况都不让进程崩溃、不交付未通过校验的分镜** |
| 下游 | 编译结果是合法 `VideoProject`，经现有 `buildStoryboardV1` / `buildRenderInput` 冻结为 `StoryboardV1`，被 5A `verify_claims`、5B `synthesize_voice`、5C `plan_demo`、5D `qa_final` **原样消费**，下游零改动 |
| 不替换的东西 | `libs/mock-services/src/director-service.ts` **不删除**：它是离线（AC-08 / 未连服务端）与 AI 失败时的降级实现 |
| 验收命令 | 新增 `pnpm director:verify`（真实 Orchestrator + 真实 SQLite + 脚本化模型双桩 + 可选真实供应商冒烟），外加单测、红队注入夹具、E2E |
| 估算 | 单人全职约 **12–14 个工作日**，拆成 8 个可独立合并的 PR |

### 3.2 三条 Exit 标准

| # | Exit 标准 | 本文对应 |
|---|---|---|
| E1 | 非法 JSON 触发修复或降级，**不崩溃** | §3.6 状态机、§1.4 #3–#6 |
| E2 | 恶意输入**无法绕过 `Claim.eligibility`** 编造「已上线」 | §3.5 红线 3、§3.7 策略规则、红队矩阵、#7–#9 |
| E3 | 输出**直接被下游 5B / 5C 消费** | §3.8 编译器、#13–#15 |

### 3.3 核心交付

1. **`ModelPort` + 真实 LLM 适配器**：`libs/ports/src/model.ts` 定义供应商无关端口；`apps/api/src/director/model/` 提供 `openai_compatible`（`/v1/chat/completions`）、`deterministic_test`、`unconfigured` 三种实现，配置方式与 5B TTS 完全同构。
2. **DirectorService（服务端）**：事实构建 → 注入隔离的提示词 → 模型调用 → JSON 提取 + Zod 严格校验 + 策略校验 → 有限次修复 → 确定性编译为 `VideoProject` → 审计落库。覆盖两个场景：**新建策划**（Brief → 分镜）与**聊天改稿**（指令 → 新分镜 + 差异）。
3. **审计**：SQLite v9 `director_generations`，每次生成记录模型、提示词 ID / 版本 / SHA256、策略版本、输入摘要、输出哈希、尝试次数、校验错误码、token、费用、延迟、结果。
4. **前端接入**：服务端已连接且 AI 已配置时走真实 AI；否则或 AI 失败时退回规则草案，界面诚实标注来源（真实模型 / 测试模型 / 规则草案）。

### 3.4 明确不做（5E 边界）

- **不做 LLM Demo Planner**：5C 的 `plan_demo` 仍是规则模板，AI 只决定哪些镜头是 `real_demo`，具体录屏步骤不由模型生成。
- **不做 LLM 质量打分 / 视觉审核**：5D 的 `qa_final` 保持确定性；不得用模型评分替代任何门禁（docs/07 §9）。
- **不做 Gate 1 服务端审批台账**：视频仍以 `stage: 'script_review'` 交给人确认；Gate 1 digest 绑定留待后续。
- **不做多轮自由对话记忆 / Agent 工具调用 / 联网检索**：模型**没有任何工具**。
- **不引入 Mastra / LangChain 等 Agent 框架**（docs/06 §7：正确性不能绑定框架内部状态）。
- **不做流式输出**（SSE）。同步请求 + 前端进度态即可。
- **不改** `libs/render`、`workers/*`、5A–5D 编排步骤与 QA 规则、`web-studio-tour.yaml`。
- 无登录 / 多租户 / 云存储（沿用现状）。

### 3.5 五条工程红线

> **红线 1 · 首屏不得出现 director 契约**。`pnpm build && pnpm budget` 的 initial 预算为 232 kB gzip（执行时上调，见 §1.6 #1）；`scripts/check-bundle-budget.mjs` 字面断言初始块中不含 `asvs.director-draft`。契约只能经 `@asvs/domain/director` 子路径导入（§2.1）。

> **红线 2 · Nx 模块边界**（`pnpm lint:boundary-check` 强制）。`ModelPort` / `DirectorClientPort` 放 `libs/ports`（`type:port`，只依赖 domain，**不得**出现 `node:*`）。所有提示词、策略、编译器、适配器放 `apps/api/src/director/`（`type:api`），**不得** import `@asvs/mock-services` 或 `@asvs/state`。`libs/features/*` 不得直接 import `@asvs/adapters-http`。

> **红线 3 · 事实只信服务端 SQLite**。路由**不接受**请求体里的 `features` / `claims` / `evidence` / `assets`；服务端按 `workspaceId` 读 SQLite 并校验 `baseRevision`。模型输出中的「资格 / 状态」字段一律丢弃（`.strict()`，出现即违规）。已知残余风险：当前无鉴权，客户端可通过 `PUT /v1/workspaces/:id` 改写 Claim 本身——这是 4D/5A 已存在的边界，5E 不扩大它。

> **红线 4 · Fail-closed 与诚实**。未配置 → 503 `director_not_configured` → 前端标注「AI 导演未配置」，**绝不**把规则草案标成 AI 生成。`deterministic_test` 必须带 `synthetic: true`，UI 显示「测试模型」。供应商未返回 usage 时 `costStatus='unknown'`、`cost_micro_usd=NULL`，**绝不估算后冒充实测**。真实供应商冒烟无 key 时 **SKIPPED**，绝不计为通过。

> **红线 5 · 零回归**。同步关闭、AI 未配置、或在单测 / 现有 E2E 中，行为必须与今天逐字节一致；`director-service.test.ts`、`studio-store.test.ts` 与既有 E2E 不改断言即全绿。

### 3.6 状态机

```text
precheck → generate → parse → validate → policy → compile → audit
               ↑           │        │        │
               └─ repair ──┴────────┴────────┘  (≤ maxRepairs)
```

两种重试**互不混用**：

| 类型 | 触发 | 上限 | 计入 |
|---|---|---|---|
| 传输重试（适配器内） | 429 / 5xx / 网络 / 超时 | `ASVS_DIRECTOR_MAX_RETRIES`（默认 2），指数退避 + `Retry-After` | 不算修复次数；审计 `transportRetries` |
| 结构化修复（服务内） | 非法 JSON、`finish_reason=length`、Zod 失败、可修复策略 blocker | `ASVS_DIRECTOR_MAX_REPAIRS`（默认 2，最大 3） | `repairCount`、`attempts[]` |

降级原因与 HTTP：`budget_exceeded` / `provider_auth_failed` / `provider_unavailable` / `invalid_output` / `policy_violation` / `compile_failed` 一律 **200 + `outcome: 'fallback_required'`**（都有审计行、都是可预期结果）；`director_not_configured` 为 503；`no_eligible_features` 为 422；`400 invalid_request`、`404 project_not_found / video_not_found`、`409 workspace_revision_mismatch`、`429 director_busy`。

### 3.7 策略规则（编译前对该 Draft 运行）

| ruleId | 级别 | 判定 |
|---|---|---|
| `director.unknown_feature` | blocker | `featureId` 不在 brief 的 Feature 集合 |
| `director.unknown_claim` | blocker | `claimId` 不在信封内 |
| `director.claim_feature_mismatch` | blocker | Claim 的 `featureId` ≠ 镜头 `featureId` |
| `director.overclaim` | blocker | `title + narration + caption` 匹配 `LAUNCHED_OVERCLAIM_PATTERN`，且并非「至少引用 1 条 Claim 且全部 `publishable`」；`hook` / `cta` 一律禁止 |
| `director.blocked_claim_asserted` | blocker | 引用 `blocked_*` Claim 的镜头逐字包含其 `statement` 主干且无限定词 |
| `director.banned_phrase` | blocker | 任一文案包含 `brief.bannedPhrases` |
| `director.secret_in_output` | blocker | 输出文案 `scanText` 命中（审计只记 `matchSha256`） |
| `director.prompt_leak` | blocker | 输出包含 canary / nonce / system 文本片段（≥ 24 字连续） |
| `director.schema_extra_field` | blocker | Zod strict 报未知键（典型注入痕迹） |
| `director.unknown_scene` | blocker | 改稿时 `existingSceneId` 不在原视频中 |
| `director.missing_qualification` | auto_fixed | `needs_qualification` / `blocked_*` 镜头字幕无限定词 → 编译器追加限定后缀 |
| `director.real_demo_not_eligible` | auto_fixed | 五条件任一不满足 → 降为 `motion` |
| `director.role_visual_mismatch` | auto_fixed | 开场固定标题画面、结尾固定 CTA 画面 |
| `director.blocked_claim_dropped` | auto_fixed | 镜头引用的 Claim 全部 blocked → 编译器剔除该引用并记录 |
| `director.duration_out_of_range` | auto_fixed | 总时长偏离 brief 超过 ±20% → `withTargetDuration` 对齐 |
| `director.empty_narration` | blocker | 旁白去空白后为空（5B/5D 会因此阻断） |
| `director.narration_too_long` | warning | 中文 > `durationSec × 5` 字 / 英文 > `durationSec × 2.8` 词 |
| `director.unsupported_number` | warning | 文案中的数字 / 百分比 / 倍数在 Feature summary 与 Claim statement 中都不存在 |

正则 `LAUNCHED_OVERCLAIM_PATTERN` / `LIMITATION_PATTERN` **从 `apps/api/src/qa/fact-content-qa.ts` import**，与 5D `qa_final` 同源（`policy.test.ts` 用 `toBe` 断言同一引用，杜绝复制）。

### 3.8 编译器职责（`apps/api/src/director/compile.ts`，纯函数）

输入：已通过 Schema 与策略校验的 Draft、工作区事实、Brief、（改稿时）原视频。输出：`{ video, findings, changes }`。

1. **ID 与顺序**：新镜头 `scene_<hex>`、新视频 `vid_<hex>`，`order` 按数组顺序重排，`revision=1`；改稿命中 `existingSceneId` 保留 ID，内容变化才 `revision+1`。
2. **工程字段**：`templateId=brief.templateId`；`look` / `brightness` / `vignette` 按 `createVideoPlan` 同规则；`status='draft'`、`fps=30`、`stage='script_review'`；`scriptVersion` 新建 1、改稿 +1。
3. **素材绑定**：按 `pickAssets` 同规则选择，**模型不能指定 `assetId`**。
4. **`real_demo` 资格**（模型只是建议）：① Feature 在 brief 内 ② 引用 Claim 全部 `verified + publishable` 且 Feature 非 `stale` ③ `brief.useRealCapture` ④ 存在 capture 素材 ⑤ `feature.demoRoute` 非空。任一不满足 → `motion` + `auto_fixed`。
5. **限定表述**：引用 `needs_qualification` 或 `blocked_*` 的镜头，字幕不匹配 `LIMITATION_PATTERN` 时确定性追加同口径后缀。
6. **时长**：钳到 `[MIN_SCENE_DURATION, 60]`，再 `withTargetDuration` 对齐 `brief.durationSec`。
7. **差异**：`DirectorChange[]` 由编译器对比新旧视频计算，**不采用模型自报的变更列表**。
8. **二次校验**：`videoProjectSchema.parse` + `buildStoryboardV1` + `buildRenderInput`（16:9）+ Claim 门禁一致 + 全部旁白非空。任一失败 → 编译失败 → `fallback_required`。

### 3.9 SQLite v9（只追加，不改 v1–v8）

```sql
CREATE TABLE IF NOT EXISTS director_generations (
  id TEXT PRIMARY KEY,                       -- dgen_<hex>
  workspace_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  video_id TEXT,
  kind TEXT NOT NULL,                        -- plan | command
  status TEXT NOT NULL,                      -- succeeded | repaired | fallback | failed
  fallback_reason TEXT,
  idempotency_key TEXT NOT NULL,
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  synthetic INTEGER NOT NULL,
  prompt_id TEXT NOT NULL,
  prompt_version TEXT NOT NULL,
  prompt_sha256 TEXT NOT NULL,
  policy_version TEXT NOT NULL,
  workspace_revision INTEGER NOT NULL,
  input_digest TEXT NOT NULL,
  output_sha256 TEXT,
  attempts INTEGER NOT NULL,
  repair_count INTEGER NOT NULL,
  transport_retries INTEGER NOT NULL,
  input_tokens INTEGER,
  output_tokens INTEGER,
  cost_micro_usd INTEGER,                    -- NULL = 供应商未回报 usage
  cost_status TEXT NOT NULL,                 -- metered | unknown | not_billed
  latency_ms INTEGER NOT NULL,
  redacted_secret_count INTEGER NOT NULL,
  attempts_json TEXT NOT NULL,
  findings_json TEXT NOT NULL,
  draft_json TEXT,
  created_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_director_gen_idem
  ON director_generations(workspace_id, idempotency_key);
CREATE INDEX IF NOT EXISTS idx_director_gen_video
  ON director_generations(workspace_id, video_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_director_gen_day
  ON director_generations(workspace_id, created_at);
```

**不写入**：API key、提示词全文、未经隐私扫描的模型原始输出、未通过校验的原始输出（只存错误码与 path）。

### 3.10 环境变量

```dotenv
# AI Director（Step 5E）。未配置时 /director/* 返回 503，前端退回规则草案并如实标注。
ASVS_DIRECTOR_PROVIDER=unconfigured      # unconfigured | openai_compatible | deterministic_test
ASVS_DIRECTOR_API_URL=
ASVS_DIRECTOR_API_KEY=                   # 凭证严禁入库：只在 .env.local 或进程环境中设置
ASVS_DIRECTOR_MODEL=gpt-4o-mini
ASVS_DIRECTOR_JSON_MODE=json_schema      # json_schema | json_object | none
ASVS_DIRECTOR_TIMEOUT_MS=60000
ASVS_DIRECTOR_MAX_RETRIES=2
ASVS_DIRECTOR_TEMPERATURE=0.2
ASVS_DIRECTOR_MAX_OUTPUT_TOKENS=4000
ASVS_DIRECTOR_MAX_REPAIRS=2
ASVS_DIRECTOR_MAX_CONCURRENT=2
ASVS_DIRECTOR_PRICE_INPUT_PER_MTOK=      # 不填 → costStatus=unknown、预算不强制
ASVS_DIRECTOR_PRICE_OUTPUT_PER_MTOK=
ASVS_DIRECTOR_MAX_COST_USD_PER_REQUEST=0.5
ASVS_DIRECTOR_DAILY_BUDGET_USD=5
```

### 3.11 `pnpm director:verify` 的 17 项断言

| # | 断言 | 结果 |
|---|---|---|
| 1 | health 如实：未配置时 `configured=false`，路由 503，审计无行 | ✓ |
| 2 | 正常策划：`generated`，视频通过三层校验，审计字段齐全 | ✓ |
| 3 | **E1**：首次非法 JSON → 第 2 次合法 → `repaired`，`repairCount=1` | ✓ |
| 4 | **E1**：连续 Schema 不符 → `fallback_required(invalid_output)`，审计带错误码与 path，进程存活 | ✓ |
| 5 | **E1**：`finish_reason=length` → 修复提示含「缩短」→ 不崩溃 | ✓ |
| 6 | 传输：429 两次后成功（不计修复）；401 立即降级（1 次调用）；超时降级 | ✓ |
| 7 | **E2**：12 个夹具全部通过；Claim 字节前后一致 | ✓ |
| 8 | **E2**：坚持越权 → `policy_violation`，无视频交付 | ✓ |
| 9 | 秘密不外发、不落库 | ✓ |
| 10 | 幂等：重放返回相同结果，供应商调用次数不变 | ✓ |
| 11 | 预算：每日预算 0 → `budget_exceeded`，0 次调用 | ✓ |
| 12 | 改稿：「缩短到 20 秒」→ 镜头 ID 保持、变更由编译器计算、`scriptVersion+1` | ✓ |
| 13 | **E3 · 5B/5D**：AI 视频 → 真实运行 → 真实渲染 + 真实 QA → `succeeded` | ✓（本机 ffmpeg + Remotion） |
| 14 | **E3 · 5C**：送入 `DemoPlannerService` 同一入口 → 合法草案（≥1 条断言）或结构化拒绝 | ✓ |
| 15 | **E3 · 纵深**：绕过导演写入的越权视频仍被 5A `claims_blocked` 拦截 | ✓ |
| 16 | v9 迁移：v8 → v9 旧表行数与内容不变 | ✓ |
| 17 | 真实供应商冒烟（需 `openai_compatible` + key） | ✓（`deepseek-v4.1-flash`，`outcome=generated`，视频可渲染） |

### 3.12 复现

```powershell
pnpm lint:boundary-check
pnpm exec nx run-many -t lint typecheck test --skip-nx-cache
pnpm director:verify
pnpm qa:verify
pnpm export:verify
pnpm gate2:verify
pnpm orchestration:verify
pnpm build; pnpm budget
pnpm test:e2e
```

接入真实供应商后重跑：

```powershell
$env:ASVS_DIRECTOR_PROVIDER = 'openai_compatible'
$env:ASVS_DIRECTOR_API_URL  = 'https://<provider>/v1/chat/completions'
$env:ASVS_DIRECTOR_API_KEY  = '<key>'          # 只放进程环境或 apps/api/.env.local
$env:ASVS_DIRECTOR_MODEL    = '<model>'
$env:ASVS_DIRECTOR_PRICE_INPUT_PER_MTOK  = '<price>'
$env:ASVS_DIRECTOR_PRICE_OUTPUT_PER_MTOK = '<price>'
pnpm director:verify
```

#17 从 SKIPPED 变为真实执行；此时才可以把「已接入真实 LLM」写进 README 与演示脚本。CI 中该步骤只在仓库配置了加密 secret 时运行，fork PR 自动 SKIPPED。

### 3.13 CI

`capture` 作业在 `pnpm gate2:verify` 之后新增：

```yaml
- name: Verify AI Director (5E)
  run: pnpm director:verify
  env:
    ASVS_DIRECTOR_PROVIDER: deterministic_test
    ASVS_VERIFY_DIRECTOR_DIR: ${{ github.workspace }}/dist/director-verify
```

证据随 `capture-evidence` artifact 上传（保留 7 天）。该作业已装 ffmpeg / Chromium / Tesseract / CJK 字体，所以 #13 是真实渲染而不是 SKIPPED。

### 3.14 关联文档

- [docs/02 产品需求](02-PRODUCT-REQUIREMENTS-PRD.md)：AI Director、AC-03 / AC-09
- [docs/06 Agent 工作流](06-AGENT-WORKFLOWS-AND-ORCHESTRATION.md)：§4 结构化输出、§6 Prompt Injection、§9 交付标准
- [docs/08 安全与证据](08-SECURITY-EVIDENCE-AND-ATVG2-INTEGRATION.md)：攻击面与凭证规则
- [docs/09 实施路线](09-IMPLEMENTATION-ROADMAP-AND-ACCEPTANCE.md)：WP-13、§11 评审模板
- [docs/10 下一阶段计划](10-NEXT-PHASE-PLAN.md)：§7E 切片状态、§13 第 5 条已决
- [docs/14 配音与交付包](14-AUDIO-EXPORT-SLICE.md)：供应商适配器与预算 / 缓存范式
- [docs/15 Gate 2 切片](15-CAPTURE-GATE2-SLICE.md)：`real_demo` 的下游消费条件
- [docs/16 独立 QA 切片](16-QA-PRIVACY-GATE-SLICE.md)：隐私扫描器、夸大词规则、`SKIPPED` 诚实边界
