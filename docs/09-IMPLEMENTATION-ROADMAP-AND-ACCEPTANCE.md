# 09 · 实施路线、验收标准与下一迭代

> 状态：**当前基线**｜更新：2026-12-04｜基线提交：`main @ 1766fee`（PR #12，Step 5E 合并后）
> 本文取代已删除的 `docs/10` 旧排期与旧 `docs/09` 草稿。阶段时间是**估算**，不是承诺；以真实证据推进 Gate。
> 已执行切片的验收记录在 [docs/11](11-RENDER-SLICE.md) – [docs/17](17-AI-DIRECTOR-SLICE.md)，本文不重复粘贴命令输出。

---

## 1. 已完成（全部合并到 `main`，CI 绿）

| 阶段 | 交付 | 验收证据 |
|---|---|---|
| Step 0 工程护栏 | Nx affected CI、boundary guard、平板视口 | PR #1 起全部在 GitHub Actions 跑通 |
| Step 1 渲染 | Remotion → 30 秒 MP4 + SHA256/ffprobe 回执 | [docs/11](11-RENDER-SLICE.md)，`pnpm verify:render` |
| Step 2 录屏 | 已批准 DemoPlan → Playwright 真录屏 → 回执 | [docs/12](12-CAPTURE-SLICE.md)，11/11 断言、3/3 重复、`pnpm verify:capture` |
| Step 3 后端 | Fastify + SQLite 工作区同步、`libs/ports` 抽象 | [ADR-001](adr/ADR-001-api-framework-fastify.md)、[ADR-008](adr/ADR-008-sqlite-workspace-storage.md) |
| Step 4A–4D 知识源 | 只读 GitHub App、增量索引（21× 加速）、PR 发现、Web 闭环 | `pnpm github:verify` / `index:benchmark` / `discovery:verify` |
| Step 5A 编排 | SQLite 队列 + 子进程 worker，SIGKILL 可恢复 | [docs/13](13-ORCHESTRATION-SLICE.md)，`orchestration:verify` 23/23 |
| Step 5B 配音交付 | AAC 旁白 + SRT + Gate 3 交付包 | [docs/14](14-AUDIO-EXPORT-SLICE.md)，`export:verify` 20/20 |
| Step 5C Gate 2 | 规则 Demo Planner → 审批 → 真录屏回填 | [docs/15](15-CAPTURE-GATE2-SLICE.md)，`gate2:verify` 19/19 |
| Step 5D 独立 QA | 11 步 DAG、AC-07 隐私阻断、双门禁 | [docs/16](16-QA-PRIVACY-GATE-SLICE.md)，`qa:verify` 16/18（2 项需 Tesseract） |
| Step 5E AI 导演 | 服务端 LLM 只提案、编译器定案、注入红队 | [docs/17](17-AI-DIRECTOR-SLICE.md)，`director:verify` 17/17 |

**当前全量**（2026-12-04 本机 `vitest run` 真实执行）：**81 个测试文件 / 864 用例全绿**，耗时约 16 秒。

**当前能力边界**（详见 README §6）：真实 GitHub 只读 → Claim 核验 → AI 导演 → Gate 2 → 真实录屏 → 双 QA → 带旁白 MP4 + SRT 交付包，全链路可验收。仍为模拟：浏览器内 DAG、Web 内 MP4 导出、上传/对象存储/CDN、登录/多租户。

---

## 2. 未验证的核心假设（下一迭代的唯一理由）

技术假设 H1（渲染）、H2（录屏）、H3（后端）均已有证据。**没有证据的是产品假设本身**：

| # | 假设 | 状态 | 失败后果 |
|---|---|---|---|
| H4 | 真实 PR/功能能产出「值得看」的视频，人工介入可接受 | **零证据**：所有样片都是 web-studio 自身 | 产品价值不成立，功能继续堆只是放大未验证方向 |
| H5 | 目标用户需要「持续更新视频」而非「漂亮宣传片」 | **零证据**（docs/01 §10 未决） | 索引投入方向错误 |
| H6 | 真实成本/耗时可支撑定价 | **零证据**：TTS 只验过测试音色；AI 导演成本 `unknown`；渲染无成功率基线 | 无法定价、无法承诺 SLA |

---

## 3. 下一迭代（P1 端到端试点 + 基线）

**Exit Gate**：选 3 个真实 PR（用户功能 / UI 改动 / 内部重构），系统正确筛选候选；对至少 1 个真实功能完成录屏、合成、审核、导出；记录总耗时、人工介入分钟数、失败次数、TTS/LLM 成本。产出一份 `docs/18` 试点验收记录。

### 工作项

| ID | 任务 | 验收 |
|---|---|---|
| P1-1 | **真实 staging 接入**：把一个可重置的外部 staging 写入 `Feature.demoRoute`；录屏白名单加入其 origin | 录屏对象不再是 web-studio 自身；`verify:capture` 对新 origin 通过 |
| P1-2 | **真实 TTS 验收**：配置 `openai_compatible` 音色跑通 `export:verify` | 成片含真实旁白；`synthetic:false`；记录单价与耗时 |
| P1-3 | **基线与成本**：采集渲染成功率 / 耗时 / LLM 与 TTS 单条成本 | 填入 docs/18，替换 README 缺口 #14/#20 的 `unknown` |
| P1-4 | **3 个真实 PR 试点** | 分类正确（AC-02）；1 条完整成片；人工介入记录 |
| P1-5 | **S4-5 用户验证**：5–8 位目标用户可用性测试 | 结论写入 docs/18，决定后续投索引还是投录屏 |

### 明确不做

- 不新增产品功能、不开新切片（5F 局部重渲染等）直到 P1 Gate 结论出来。
- 不做登录 / 多租户（ADR-006 未决，前置依赖未到）。
- 不做对象存储 / CDN / 自动发布（ADR-003 未决）。

---

## 4. 债务清单（P1 之前或并行的小修）

| # | 债务 | 状态 |
|---|---|---|
| D-1 | Demo 弹窗低报真实能力（仍写「AI 本地规则」「录屏/配音/渲染不生成文件」） | **已修复**（2026-12-04）：改为服务端 11 步、Gate 2 录屏、真实 AI 导演与浏览器内模拟的分别标注 |
| D-2 | README 边界表写「5 个编排步骤、真实录屏只能 CLI」 | **已修复**（2026-12-04）：README 全量按 11 步 / 864 用例 / 57 e2e 校正 |
| D-3 | 「自定义计划」模板在创建表单可选但 UI 无步骤编辑器，提交必 400 | **已修复**（2026-12-04）：UI 不再提供无编辑器的选项；API 保留 `customSteps`（verify 脚本使用） |
| D-4 | `Feature.demoRoute` 无编辑入口；真实推广默认 `'/'` | **已修复**（2026-12-04）：知识页可编辑演示路由，自动补前导 `/` |
| D-5 | 9:16/1:1 可选但服务端 400，启动按钮不预判 | **已修复**（2026-12-04）：生产页按 `video.brief.aspect` 预判并禁用启动 |
| D-6 | AC-05（单镜头改旁白不重录其他镜头）无验收测试 | 待 5F 或先写负向断言 |
| D-7 | 移动端抽屉缺 `inert` / 焦点回收 | 待修（侧栏抽屉） |
| D-8 | 面包屑显示 `vid_...` 而非视频标题 | 待修（分镜 / 编辑器页） |
| D-9 | 首屏 230 kB gzip 仍含 mock-services / 种子数据 | 待修（需在 action 内按需导入） |

---

## 5. 更远期（有 P1 证据后再排）

- **5F 局部重渲染**（AC-05）：先按 docs/07 §6 做转场/音频连续性基准，不能先承诺无损拼接。
- **多画幅**：竖屏是独立布局而非裁切（docs/07 §6）。
- **鉴权 / 多租户 / 对象存储**：ADR-002/003/006 须先决。
- **ATVG2 集成**：仅当 Standalone 模式稳定且真实集成测试可用（docs/08 §7）。

---

## 6. 评审记录模板（每个切片必须填写）

```text
Stage / WP:
Commit SHA:
Scope completed:
Commands executed + exit codes:
Artifacts + SHA256:
Evidence links:
Failure tests:
Performance / cost measurements:
Known gaps:
Decision: PASS / CONDITIONAL / FAIL
Next approved WP:
```

未执行的测试不得写成通过；未生成的视频不得称为已生成。docs/11–17 的验收记录均按此模板出具。

---

## 7. 关联文档

- [产品愿景](01-PRODUCT-VISION-AND-STRATEGY.md)：北极星指标、四个产品模式、待验证问题
- [PRD](02-PRODUCT-REQUIREMENTS-PRD.md)：US-01 ~ US-08、AC-01 ~ AC-10
- [架构](03-SYSTEM-ARCHITECTURE-AND-TECH-STACK.md)：模块化单体、Worker 模型、可靠性
- [Nx 规范](04-NX-MONOREPO-ENGINEERING-STANDARDS.md)：目录、边界、CI 门槛、测试分层
- [领域模型](05-DOMAIN-DATA-MODEL-AND-CONTRACTS.md)：实体、IR、协议
- [Agent 工作流](06-AGENT-WORKFLOWS-AND-ORCHESTRATION.md)：六角色、三 Gate、可恢复执行
- [录屏/渲染/编辑器](07-VIDEO-CAPTURE-RENDER-AND-EDITOR.md)：DemoPlan、合成、质量门禁
- [安全与证据](08-SECURITY-EVIDENCE-AND-ATVG2-INTEGRATION.md)：威胁模型、隐私、ATVG2 边界
- [docs/11](11-RENDER-SLICE.md) – [docs/17](17-AI-DIRECTOR-SLICE.md)：已执行切片的验收记录
