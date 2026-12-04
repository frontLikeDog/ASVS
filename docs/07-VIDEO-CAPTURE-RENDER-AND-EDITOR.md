# 07 · 真实录屏、视频合成与编辑器设计

> 状态：**当前实现基线**｜更新：2026-12-04｜基线提交：`main @ 1766fee`
> 视觉原则：真实 UI 展示功能，程序化动效提升表达，生成式视觉只作明确标识的辅助。

## 1. 视觉素材类型（已实现）

| 类型 | 实现 | 占位诚实性 |
|---|---|---|
| `real_demo` | `workers/browser-worker` 真录屏 → `Asset.media` 接回渲染 | 无真实文件时渲染 `MOCK` / `未接入真实录屏` 水印，**不可冒充** |
| `motion_graphics` | Remotion 组件（`libs/render/src/scenes`） | 纯数据驱动 |
| `title` / `cta` | Remotion 组件，读取 BrandKit | 纯数据驱动 |
| `generated_visual` | 组件存在，无生成式供应商 | 占位标注 |

镜头 IR 显式标记视觉来源（`sceneVisualSchema` 判别联合）；审核页可追溯原始素材。

## 2. 自动录屏流水线（已实现）

```text
Gate 2 批准（digest 绑定）
  → CaptureProcessExecutor spawn browser-worker（独立进程，shell:false）
  → worker 复算 planDigest，不符则不启动 Chromium
  → 校验 allowlist origin（导航前 + 网络路由双层）
  → reset fixture（清 storage / 固定时钟 / 重载）
  → 执行步骤：语义 selector，基于 UI 状态等待，非固定 sleep
  → 全部断言通过才写 CaptureReceipt；失败写 report + PNG + trace + raw WebM
  → 回填 Asset.media，进入 qa_capture（AC-07 隐私扫描）
```

固定环境：1920×1080、DPR 1、`zh-CN`、`Asia/Shanghai`、dark、固定时钟。录屏对象当前是 web-studio 自身（production build + `vite preview`）；接真实 staging 是下一迭代 P1-1（docs/09 §3）。

## 3. DemoPlan 实际语法

计划是 YAML/JSON 数据，不是脚本。动作只有 7 种：

```yaml
# 结构与 workers/browser-worker/plans/web-studio-tour.yaml 一致
steps:
  - id: open-library
    action: click                     # navigate|click|fill|press|wait_for|assert|capture
    target: 'role=link,name="视频工程"'  # 语义前缀：role|label|heading|testid|text
    timeoutMs: 15000
    dwellMs: 0
  - id: url-matches
    action: assert
    assertion: { kind: 'url', expected: '/videos', match: 'contains' }
```

自定义计划（`custom` 模板）只接受同一 DSL 的步骤数组，仍禁止脚本/CSS/XPath/nth/JS。该模板仅通过 API 的 `customSteps` 创建（`pnpm gate2:verify` / `pnpm qa:verify` 使用）；Web UI 没有步骤编辑器，因此不在创建表单中提供此选项。计划修改使审批摘要失效，必须重新审批。

## 4. Remotion 合成（已实现）

- `Composition` 只读冻结的 `RenderInputV1`（`StoryboardV1` + 引用素材 + `RenderProfile`）。
- `libs/render` 内无网络、无 `Date.now()`、无随机、无外部字体加载；尺寸由 `u(n)=n%×1920` 推导。
- 时间线以 `durationFrames` 为权威；`calculateStoryboardMetadata` 是纯函数并有单测。
- manifest 含 `compositionId`、逐场景 digest、`assetHashes`、`renderProfile`、`rendererVersion`。
- 渲染 worker 用 ffprobe + 全片解码校验，失败非 0 退出。

## 5. 编辑器（已实现范围）

**布局**：左侧分镜列表、中间预览、右侧属性、下方时间线。已支持：镜头排序（拖拽/键盘）、字幕与时长编辑、画幅与模板切换、撤销/重做、快捷键、自动保存、播放头与时间轴定位、`requestAnimationFrame` 时间驱动预览（无真实解码）。

**未实现**：多轨时间线、转场编辑、裁切/聚焦、局部重渲染（AC-05 未验收）、代理素材降级预览、编辑前影响分析弹窗。修改文案时**不会**自动重录或重合成任何镜头——每次生产都全片渲染。

## 6. 渲染策略

**当前**：每次全片渲染（Remotion `renderMedia`），无片段复用、无转场、无局部重渲染。`Scene.revision` 与逐场景 digest 已具备，但尚未用于增量渲染。

**未来（5F，有 P1 证据后再排）**：局部片段拼接涉及转场跨镜头、音频连续性、字幕跨边界、关键帧，必须先做基准再承诺（本文件历史明确要求：不能先承诺无损拼接）。竖屏/方形是独立布局，不是裁切。

## 7. 音频与字幕（已实现）

- `SpeechPort`：`openai_compatible` / `deterministic_test` / `unconfigured`；未配置 fail-closed（503）。
- 旁白归一化为 48 kHz 单声道 WAV；按镜头合成，内容寻址缓存（同一文本不重复计费）。
- 旁白超长：`extend_scene` 延展镜头或 `fail_on_overflow` 明确报错，写入 `timingAdjustments`。
- SRT 由冻结帧时间轴生成，服务端用独立解析器校验序号、单调、无重叠、不越界。
- 无 BGM、无 ducking、无词级卡拉 OK 字幕、无多语言。
- `deterministic_test` 音色永远 `synthetic: true`，UI 标注「测试合成音轨 · 非真人配音」。

## 8. 输出配置（已实现）

| Profile | 状态 |
|---|---|
| 16:9（1920×1080, h264 crf 18） | **唯一支持**；`RenderProfile` 可调但必须保持 16:9 |
| 9:16 / 1:1 | UI 可选，服务端与渲染层 fail-closed（400 `aspect_not_supported`）；生产页在启动前按 `video.brief.aspect` 预判并禁用按钮，需独立布局 |

含旁白时编码 H.264 + AAC 48 kHz；无旁白时明确标注无音轨。

## 9. 质量门禁（5D 已实现，确定性规则）

**技术 QA**：ffprobe 解码、黑屏（`blackdetect`）、静帧（`freezedetect`）、响度（`volumedetect`）、字幕时间轴。  
**事实 QA**：Claim 资格（与编译器同一函数）、录屏溯源（`fact.capture_provenance`）、断言回执。  
**隐私 QA**：9 条规则（邮箱 / Token / 密钥 / 私钥 / 证件号等，含 Luhn 与校验位），扫描录屏帧、成片帧、截图 PNG 文本块、trace、SRT、镜头文案与计划值；命中即阻断，报告只出现掩码与 SHA256。  
**内容 QA**：禁用词、旁白与字幕一致、合成音色提示、品牌套件。

两个门禁：`qa_capture`（TTS/渲染前）与 `qa_final`（登记产物前）。**没有任何 LLM 评分参与门禁。**

## 10. Fixture 与黄金样片

- `workers/render-worker/fixtures/golden-30s.json`：6 场景 / 900 帧 / 30 秒静态样片。
- `workers/browser-worker/plans/web-studio-tour.yaml`：20 步（11 断言 + 9 交互）真录屏。
- 5C 规则模板四个：`web_studio_tour` / `web_studio_knowledge_claim` / `web_studio_route_focus` / `custom`。
- 尚无视觉回归 / 截图对比测试；这是已知缺口。

## 11. 成本与性能

**已记录**：冷/热索引基准（37.9 s → 1.7 s）；`orchestration:verify` 缓存后 13.9 s；`export:verify` 全流程 61.3 s；`gate2:verify` 74.7 s。
**未建立基线**：单条成片的渲染耗时分布、成功率、真实 TTS / LLM 单条成本（AI 导演 `costStatus=unknown`）。P1-3 负责采集（docs/09 §3）。

**关联文档**：02、03、05、06、08、09。
