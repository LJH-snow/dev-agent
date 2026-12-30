# dev-agent

[English](README.md) · **简体中文**

面向开发者的本地 AI 编程代理，使用 TypeScript、Node.js 和 Rust 构建。它提供 CLI、Desktop 工作台、受控工具执行、MCP 集成、会话恢复、验证证据和受限沙箱。

## 项目特点

- **CLI**：支持交互式终端、Rich/Ink 界面、机器可读 JSON、会话恢复、审批、计划、验证和后台任务。
- **Desktop 工作台**：提供运行历史、通知、任务工作区、Changes Center、终端、Preview、MCP 状态和验证中心。
- **安全执行**：危险工具经过审批；文件、命令、输出、历史和导出均有边界；未知能力默认拒绝。
- **MCP**：支持 action、resource、prompt、进度、取消、重连、能力撤销和 server-scoped capability。
- **Rust 沙箱**：macOS 使用 `sandbox-exec`，Linux 使用 `bwrap`，支持网络、文件、超时、并发和输出容量限制。
- **模型提供商**：支持 OpenAI、Anthropic、Gemini 和 Ollama，并提供 provider/model metadata、profiles、aliases、fallback 和预算控制。

## 快速开始

要求 Node.js >= 22（见 `.nvmrc`，当前为 26）和 pnpm 12.3.4。

```bash
pnpm install
pnpm check
pnpm build
pnpm typecheck
pnpm test
pnpm package:smoke
pnpm cli --version
```

Rust runtime 的构建脚本需要 `protoc`。Debian/Ubuntu 可运行：

```bash
sudo apt-get install protobuf-compiler
```

代码搜索测试需要 `rg`（ripgrep）。

## 运行 CLI

```bash
pnpm cli
pnpm cli --once '检查当前项目'
pnpm cli --tools --json
pnpm cli --doctor
```

常用能力包括：

- `--approval allow|ask|deny-dangerous|review-writes` 控制危险操作审批；
- `--resume`、`--session-list` 和 `:sessions` 管理会话；
- `--json`、`--metadata` 和 `--no-stream` 用于脚本与自动化；
- `:validate`、`:trace`、`:jobs`、`:mcp`、`:team` 等交互命令；
- `--index` 和 `code-search` 提供有界的多语言代码索引。

## Desktop 工作台

Desktop 是本地 Web 工作台，运行在本机并通过 loopback 访问。它包含运行状态、历史记录、任务工作区、验证与变更证据、终端和 Preview。Preview 只接受 loopback HTTP(S) 与明确端口；不会把 prompt、命令、工具输入/输出、凭据或原始错误写入历史和导出。

### 多 Agent 协作看板

在对话区顶部选择「协作看板」，输入需求并确认模型。架构师和测试员先分别提出方案，评审员等两份结果完成后再汇总。每张卡都能展开查看依赖、状态、耗时、Token、预估费用和可用的回复。Desktop 发起的是只读规划，不会调用工作区工具、修改文件或合并代码。

要跟踪实际代码修改，在同一项目根目录使用 CLI 的 `:team <需求>`，按原流程审阅工具范围。看板会显示各任务的进度、冲突、验证和合并状态。取消正在运行的 CLI 任务、重试或批准合并仍由发起它的 CLI 处理。Desktop 只能取消自己启动的运行。

### 编程能力评测

在「编程评测」选择一到两个已配置模型、题目、推理强度和每题尝试次数，检查最大调用数量后确认。也可在仓库根目录运行以下命令。

```bash
pnpm eval:code --list
pnpm eval:code --run --cases merge-ranges,cart-total --attempts 2
pnpm eval:code --config configs/model-routing.local.example.json --run --models default,reason --effort balanced --cases merge-ranges,cart-total --json
pnpm eval:code --history
```

先看 `--list` 中的模型 ID。上面的 `reason` 来自[双模型示例](configs/model-routing.local.example.json)，请按实际配置替换。只有 `--run` 会向模型发出评测请求，付费模型可能产生费用。

每次尝试默认最多输出 1,536 个 Token，超时为 90 秒。若报告提示 `output-limit`，可以勾选「本次允许长输出」，或在 `--run` 后加 `--extended-output`。这会将同场两个模型的单次上限提高到 4,096 个 Token，默认超时延长到 300 秒，可能增加费用。运行预算和沙箱限制仍然有效。

首套评测有 6 道 JavaScript 函数题，涵盖修复缺陷、扩展功能和重构。每题运行 3 项原有行为检查和 3 项隐藏验收。可比较整体通过率、缺陷修复率、首轮通过率、回归数、耗时、Token 和费用。未获得有效模型响应或执行环境不可用时，报告会说明哪些结果无法判定。详情见[题目与评分说明](evals/README.md#coding-evaluations)。

进度和历史按项目隔离，两个入口各展示最近 20 条记录。历史只保存有限的运行元数据。评测报告可导出 JSON，不含模型源码、测试答案或项目路径。协作回复仅保留在发起它的桌面服务内存中，重启后不再展示正文。

#### 复测与历史对比

在「编程评测」打开一份已完成的报告，点击「按原条件复测」。确认框会列出原来的模型、题目、尝试次数、推理强度、输出上限、超时和最大请求数。确认后才会发起新请求。原模型不可用时会停止，避免用别的模型代替。

复测默认对照原报告。普通评测自动匹配最近一份条件一致的完整报告，也可以从「历史基线」选择另一份。两轮都有有效判定时，未通过变通过记作进步，反向记作退步。任一轮无法判定，或重试中断时，单独列为「无法比较」。更换题目、模型或推理及运行限制会显示差异，跳过分数对比。

下面的命令需要将 `BASE_ID` 和 `NEW_ID` 替换为同一项目里 `--history` 返回的报告编号。只有带 `--run` 的命令会调用模型。

```bash
pnpm eval:code --history
pnpm eval:code --from BASE_ID --json
pnpm eval:code --run --from BASE_ID
pnpm eval:code --compare BASE_ID,NEW_ID --require-no-regressions --json
```

如果最初用 `--config` 指定了配置，预览和复测时也请带上它。最后一条命令只读取项目历史。出现退步、无法判定或条件不一致时会返回非零退出码，可用于自动化校验。详见[复测与对比规则](evals/README.md#repeat-and-compare)。

### 项目长期记忆

在右侧检查器展开「项目记忆」，点击「从项目中提炼建议」。系统在本机读取 README.md、AGENTS.md、docs/architecture.md 和 docs/adr 中的 Markdown，按架构、约定、决策分类，显示出处和置信度。逐条确认后才会保存。已保存的条目可以编辑：编辑会保留原 ID、校验已审阅的版本，并在未重新确认时关闭召回授权。

默认仅保存在本地。勾选「允许召回」并确认后，相关问题才会把该条记忆发送给当轮选中的模型。可随时关闭召回或删除。新会话与同项目的隔离工作树共用这些记录。旧版笔记需要重新授权才能参与召回。

```text
:memory suggest
:memory accept <建议ID> --context
:memory add --context "发票模块的回归测试必须使用海棠测试集。"
:memory edit <记忆ID> --context "发票模块的回归测试必须使用海棠测试集。"
:memory recall 发票
:memory context <记忆ID> off
:memory forget <记忆ID>
```

### 智能模型调度

[本机双模型示例](configs/model-routing.local.example.json) 使用两个 Ollama 模型。CLI 可在仓库根目录执行 `pnpm cli --config configs/model-routing.local.example.json` 试用。Desktop 从用户目录的 `~/.dev-agent/config.json` 读取配置，可将示例中的模型配置合入现有文件并重启。示例中本机模型的单价设为 0，使用付费服务时需填入相应单价。

未配置候选时沿用默认模型。配置后，简短翻译或摘要优先走快速档，普通问题走均衡档，重构、并发调试等走深入档。同档多个候选会结合剩余预算、近期失败情况、预估费用和延迟选择。当前轮次内的工具调用沿用同一选择。显式模型参数或环境变量优先。

在「智能调度」里查看上轮模型、原因、费用、用量和最近表现，或手动切换档位。CLI 支持 `:route`、`:mode deep`、`:route auto`、`:budget`。请求成功率和延迟只统计当前进程内最近的请求。价格是估算值，具体限制见 [CLI 说明](apps/cli/README.md#adaptive-model-routing-and-session-budgets)。

#### 用项目评测成绩选模型

此功能默认关闭，[双模型示例](configs/model-routing.local.example.json)已开启。自动档中可勾选「参考编程评测」，或输入 `:route eval on`。这两种操作只影响当前会话。要在新会话中保持开启，可将配置项 `routing.useEvaluations` 设为 `true`。高分模型可能更贵，建议为付费模型设置价格和费用上限。

1. 在输入框写下任务，点「预览调度」查看预计模型和首个请求的费用。预览只交给本地服务，既不调用模型，也不改变本轮用量。
2. 缺少可比成绩时，点「准备对比」预填两个模型、同档位推理强度和同类题目。检查题目与最大请求数后再确认运行。
3. 完成后重新预览。面板会列出双方通过题数，并可点「查看报告」核对逐题结果。改动草稿会清除旧预览。

也可以在仓库根目录直接预览，无需发起聊天。

```bash
pnpm cli --config configs/model-routing.local.example.json --preview-route "修复订单折扣舍入错误" --json
```

自动调度只在剩余预算和近期失败率筛选后比较成绩。按修复缺陷、开发功能、重构三类分别判断。每对候选使用本项目近 30 天内、同档位、同次完成该类两题的最新双模型报告。候选按实际服务商和模型名匹配。只有直接胜过其余所有候选的模型才会优先于价格和延迟。平局、服务超时、无可用答案且达到输出上限、缺少完整对比时沿用常规调度。显式指定模型和手动档位始终优先。详见[评分和适用范围](evals/README.md#use-results-for-routing)。

#### 按编程任务指定档位

可选的 `routing.taskTiers` 支持 `bugfix`、`feature`、`refactor`。例如在 `routing` 中加入 `"taskTiers": { "refactor": "fast" }`，只让明确的重构请求走快速档。目标档必须在 `routing.profiles` 中配置。未指定的任务沿用原来的复杂度判断。选择更低的推理强度时，费用估算仍会考虑原任务的复杂度。

[快速档示例](configs/model-routing.fast.example.json)将三种编程任务分配到快速档。先用 `--preview-route` 检查规则。需要生成对应成绩时，再以相同推理强度运行评测。

```bash
pnpm cli --config configs/model-routing.fast.example.json --preview-route "重构版本排序函数" --json
pnpm eval:code --config configs/model-routing.fast.example.json --run --models default,reason --effort fast --cases dedupe-events,sort-releases
```

### 从 GitHub Issue 开始开发

先在目标仓库配置好模型和已登录的 `gh`，设置 `DEV_AGENT_DESKTOP_GITHUB=1` 并启动 Desktop。GitHub 集成默认关闭。

1. 在右侧检查器输入当前仓库的 Issue 链接，预览内容和本地基准提交。可选的并行分析会额外请求模型两次，分别分析验收条件和测试方案。
2. 确认后，Desktop 会创建独立工作树，自动进入计划模式。主模型会收到最多 8 个与 Issue 匹配的已跟踪文件名。检查拟修改的文件，可在应用前点击「运行改前基线检查」。只在可信项目中运行测试。
3. 应用后打开验证中心，对比新增、修复、原有和无法判断的失败。基线在内存中保留一小时。完整的 Node TAP 或 spec 报告可按用例对比，其他格式按检查项对比。检测到 pnpm 未选中项目、依赖安装失败等情况时，验证会显示为「已阻止」。
4. 审阅变更，按需使用 Autofix，再下载本地 PR 草稿。若文档新增 Node 测试命令，而 Git 跟踪的文件和本次改动中都没有 `package.json`，审阅卡会提醒你核实命令。提交、推送和创建远程 PR 仍需单独确认。

新建的 CI 修复任务会随工作树保存失败检查和最近复核结果。重启后选择原任务，点击「交付闭环」中的「验证修复」即可再次复核。删除会话或清理工作树会移除关联。

更多模块说明见：

- [Desktop README](apps/desktop/README.md)
- [CLI README](apps/cli/README.md)
- [文档索引](docs/README.md)
- [架构说明](docs/architecture.md)

## CI 与验证

`.github/workflows/ci.yml` 在 Pull Request 和推送到 `main` 时运行。CI 保留平台专项 job，并额外提供一个完整 gate：

- **Full verify**：Ubuntu job 安装 Rust、`bubblewrap`、PTY 工具、protobuf 和 ripgrep，配置 Linux user namespace，构建 runtime/executor，然后运行 `pnpm verify`；它设置 `DEV_AGENT_REQUIRE_LIVE_SANDBOX=1`，缺少真实沙箱能力时会失败。
- **TypeScript**：运行结构检查、构建、类型检查、workspace tests、CLI package smoke、preview、release/CI/documentation contracts。
- **Rust**：运行 `cargo fmt --check`、clippy 和 Rust unit/doc tests。
- **Linux/macOS integration**：分别验证 Linux `bwrap` 和 macOS `sandbox-exec` 的真实受限执行路径。

本地完整验证：

```bash
pnpm verify
```

它按固定顺序运行 TypeScript、Rust 和 real-Rust integration gate，并在第一条失败处停止。

## 安全边界

- 外部内容、Git 状态、MCP metadata 和浏览器数据都视为不可信输入。
- 默认不持久化 prompt、原始工具 payload、命令、环境变量、凭据、绝对路径或原始错误。
- 文件读写、搜索、diff、历史、证据和导出均使用固定大小、字符数、文件数或时间上限。
- 取消、超时、审批拒绝、沙箱拒绝、错误 origin、错误 token 和能力撤销均 fail-closed。
- worker-scoped MCP 只能使用经过审阅的工具名称、任务工作区根目录和独立 session。

## 文档与路线图

完整的设计决策、验证证据和阶段记录位于 [`docs/`](docs/)。推荐从以下文档开始：

- [文档索引](docs/README.md)
- [架构参考](docs/architecture.md)
- [变更日志](docs/CHANGELOG.md)
- [下一阶段路线图](docs/next-roadmap-plans-v62-plus.md)
- [CLI npm 分发指南](docs/release-cli-npm.md)

根 README 的英文版本包含完整的历史路线图和更详细的功能清单；本文件提供对应的简体中文入口。

## 贡献与发布

提交改动前请运行相关 focused tests 和 `pnpm verify`。仓库不会自动发布 npm 或创建 GitHub Release；发布、提交和推送都需要维护者明确授权。

## 许可证

本项目使用 MIT License，详见 [LICENSE](LICENSE)。
