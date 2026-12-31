# ai-dispatch

一个轻量、**零依赖**、跨平台的 AI CLI 统一调度器与**单一手动 Skill**（`/ai-dispatch`）：让你在一条指令里自由指定要调用的 **AI 工具、模型 ID 和推理强度**。

[English](README.md) · [简体中文](README.zh-CN.md)

## 为什么要做 `ai-dispatch`？

在 Agent 或脚本里直接调用外部 AI CLI，经常遇到各种隐蔽故障：

- **`codex exec` 永久卡死**：如果标准输入未显式关闭 EOF，会一直停在 `Reading additional input from stdin...`。
- **`claude -p` 白等 3 秒**：标准输入保持打开时会出现 `no stdin data received in 3s` 延迟警告。
- **PowerShell 函数与 `.cmd` 封装坑**：例如用户 Profile 里把裸 `dsh` 包成打开 `dsh web`，或 `.cmd` 引号转义损坏。
- **多行、中文、引号转义崩溃**：通过 shell 字符串拼接长 Prompt 容易出错。
- **超时后子进程残留**：缺乏进程树级别强杀。

`ai-dispatch` 用一个零依赖 Node.js 脚本（`scripts/dispatch.mjs`，要求 Node ≥ 20）+ 一个手动触发的统一 Skill（[`skills/ai-dispatch/SKILL.md`](skills/ai-dispatch/SKILL.md) · [简体中文](skills/ai-dispatch/SKILL.zh-CN.md)）彻底解决这些问题。

## 适用场景

- 你在一个 AI 编程 Agent 里工作，但想让另一个 CLI（Claude Code、Codex、DeepSeek Harness 或自定义适配器）给第二意见、做审查或跑重活，又不想切换工作流。
- 你需要每次调用都精确指定模型和推理强度，控制成本、质量或可复现性。
- 你在自动化脚本里调用 AI CLI，需要可预期的标准输入处理、超时、进程树清理和退出码。

## 核心特性

- **单一统一 Skill（`/ai-dispatch`）**：默认 `disable-model-invocation: true`，**绝不自动误调**，平时零上下文开销。
- **内置三个适配器**：`claude`、`codex`、`dsh`。
- **可扩展自定义适配器**：在本地 `~/.ai-dispatch/config.json` 中可自由接入 `grok`、`opencode`、`qwen` 或任意其他 CLI。
- **默认完全开放，支持本地策略锁**：开源仓库不写死任何个人模型或渠道；你可以在本机 `~/.ai-dispatch/config.json`（不会被 Git 提交）里按需配置默认模型、`allowedModels`、`allowedEfforts`、`lockModel`、`lockEffort` 和 `dshPatchPath`。
- **跨平台**：支持 Windows（`taskkill /T /F`）、macOS 与 Linux（独立进程组 `SIGKILL`）。
- **内置自检**：支持 `--list`、`--doctor` 和 `--dry-run`。

## 快速上手

环境要求：**Node.js ≥ 20**，以及你本机已安装并登录的对应 CLI（`claude` / `codex` / `dsh` 等）。

```bash
# 1. 自检当前环境、配置文件与各 CLI 可执行路径
node scripts/dispatch.mjs --doctor

# 2. 查看可用目标及当前生效的策略
node scripts/dispatch.mjs --list

# 3. 预览最终执行的命令（不实际启动）
node scripts/dispatch.mjs --dry-run codex --model <model-id> --effort high --prompt "Review this patch"

# 4. 实际执行任务
node scripts/dispatch.mjs claude --model <model-id> --effort medium --prompt "只回复：OK"
node scripts/dispatch.mjs codex  --model <model-id> --effort high   --prompt-file ./prompt.txt
node scripts/dispatch.mjs dsh    --prompt-file ./prompt.txt   # 模型与强度由 DSH profile 或 dshPatchPath 控制
```

## 安装方式

### 作为 Antigravity 插件

克隆或复制到全局插件目录：

- **Windows**：`%USERPROFILE%\.gemini\config\plugins\ai-dispatch`
- **macOS / Linux**：`~/.gemini/config/plugins/ai-dispatch`

在任意项目中通过 `/ai-dispatch` 手动调用：

```text
/ai-dispatch claude model=<model-id> effort=medium 只读审查一下当前 git diff
/ai-dispatch codex  model=<model-id> effort=high   定位并修复这个失败的测试
/ai-dispatch dsh    把这个想法拆成规格和边界场景
```

### 作为独立 Skill（Claude Code / Codex / Cursor 等）

复制 `skills/ai-dispatch/SKILL.md` 与 `scripts/dispatch.mjs`（保持相对路径 `../../scripts/dispatch.mjs`，或在 Skill 内指向你放置脚本的路径）。

## 可选本地配置（`~/.ai-dispatch/config.json`）

不创建配置文件时，**所有模型与推理强度完全开放**。如需设置默认值、白名单、硬锁定、DSH `--patch` 覆盖或新增自定义 CLI 适配器，请参考 [`examples/config.example.json`](examples/config.example.json) 复制到 `~/.ai-dispatch/config.json`（也可用 `AI_DISPATCH_CONFIG` 或 `--config` 指定路径）。

当某个目标启用了 `lockModel`、`lockEffort`、`allowedModels`、`allowedEfforts` 或 `dshPatchPath` 时，通过 `--arg` 偷渡 `--model`、`-m`、`--effort`、`--fallback-model`、`--patch`、`--profile`、`--config`、`-c` 会被直接拦截并返回退出码 **`3`**。

DSH 补丁模板见 [`examples/dsh-lock.example.patch.yml`](examples/dsh-lock.example.patch.yml)（请自行填入占位符，勿提交个人接口或密钥）。

## 退出码说明

| 退出码 | 含义 |
| :--- | :--- |
| `0` | 成功 |
| `1` | 运行时错误 / 配置文件解析失败 |
| `2` | 参数错误或 Prompt 为空 |
| `3` | 违反本地策略锁（模型/强度不允许，或尝试用 `--arg` 绕过） |
| `124` | 超时（已强杀进程树） |
| `127` | 未找到目标 CLI 可执行文件 |
| `*` | 透传目标 CLI 的退出码 |

## 测试

```bash
npm test
```

## 安全与隐私

- 切勿提交 `~/.ai-dispatch/config.json`、API Key、第三方接口地址或个人补丁文件。
- `dispatch.mjs` 不会打印任何密钥或环境变量值。
- Skill 默认保持只读意图，仅在用户明确授权时才允许传入 `--never-ask`。

## 开源协议

[MIT](LICENSE) © 2026 Kelvin Liu ([XiaoMing_ANAN](https://github.com/beibeiweb))

## 相关 Skill

- [blender-ai-modeling](https://github.com/beibeiweb/blender-ai-modeling) — 让 AI agent 在 Blender 里做可编辑、可贴图、可动画的 3D 资产，含人物分部件建模流程。中英双版。
