---
name: ai-dispatch
description: 通过 scripts/dispatch.mjs 手动把单个任务派发给选定的外部 AI CLI（claude、codex、dsh，或已配置的自定义适配器），并明确指定模型与推理强度。
disable-model-invocation: true
---

# AI Dispatch

[English](SKILL.md) · [简体中文](SKILL.zh-CN.md)

使用 `scripts/dispatch.mjs`，在 Windows、macOS 和 Linux 上干净地运行**一个**外部 AI CLI。用户在每条 `/ai-dispatch` 指令中明确控制要调用哪个目标 AI、哪个模型和哪种推理强度。

## 1. 解析用户的指令

从用户的 `/ai-dispatch` 请求中提取以下信息：

- **目标（Target，必填）**：`claude`、`codex`、`dsh`，或 `~/.ai-dispatch/config.json` 中定义的任意自定义适配器。
  - 如果用户没有指定目标，在调用任何东西之前先问清楚要运行哪个目标。
- **模型（Model，可选）**：确切的模型 ID（例如 `model=<id>`）。省略时使用该目标的默认值（或本地配置的默认值）。
- **推理强度（Effort，可选）**：推理强度（例如 `effort=medium`、`effort=high`、`effort=xhigh`）。省略时使用该目标的默认值（或本地配置的默认值）。
  - 注意：`dsh headless` 通过其 `headless` 配置档或 `~/.ai-dispatch/config.json` 中的 `dshPatchPath` 来配置模型与推理强度，而不是通过 CLI 参数。
- **超时（Timeout，可选）**：秒数（默认 `120`；较重的推理或多文件任务用 `180`–`300`）。
- **参数（Flags，可选）**：
  - `--json` — 请求结构化的 JSON/JSONL 输出
  - `--never-ask` — **仅当**用户明确授权无人值守地编辑文件/执行命令时才使用
  - `--verbose` — 即使退出码为 `0` 也包含 stderr 诊断信息
- **任务提示词（Task prompt，必填）**：要发送的实际任务或问题。

## 2. 定位 `scripts/dispatch.mjs`

相对于本 skill 目录解析脚本位置（`../../scripts/dispatch.mjs`）。如果是脱离仓库结构单独复制的，检查 `~/.gemini/config/plugins/ai-dispatch/scripts/dispatch.mjs`，或询问用户 `dispatch.mjs` 放在哪里。

## 3. 安全执行

1. **默认单目标隔离**：只调用**恰好一个**目标 AI。只有当用户在请求中明确点名多个目标时，才运行多个目标。
2. **安全的提示词传输**：
   - 短的单行提示词，传 `--prompt "<task>"`。
   - 多行、含 CJK 字符或引号很多的提示词（首选此方式），先把提示词写到一个临时的 UTF-8 文件中，传 `--prompt-file "<path>"`，运行完成后**删除该临时文件**。
3. **绝不绕过 `dispatch.mjs`**：不要裸跑 `codex exec`（会卡在等待 stdin EOF）、裸跑 `dsh`（可能打开 Web UI 配置档），也不要用没有超时/进程树强杀保护的 shell 命令。

### 示例

```bash
# Built-in targets (macOS / Linux / bash)
node ../../scripts/dispatch.mjs claude --model <model> --effort medium --cwd "<workspace>" --prompt "<task>"
node ../../scripts/dispatch.mjs codex  --model <model> --effort high   --cwd "<workspace>" --prompt-file "<prompt.txt>"
node ../../scripts/dispatch.mjs dsh    --cwd "<workspace>" --prompt-file "<prompt.txt>"

# Inspect installed CLIs and active local policies
node ../../scripts/dispatch.mjs --list
node ../../scripts/dispatch.mjs --doctor
```

在 Windows PowerShell 中，正常给路径加引号即可：

```powershell
node "..\..\scripts\dispatch.mjs" codex --model "<model>" --effort high --cwd "<workspace>" --prompt-file "<prompt.txt>"
```

## 4. 规则与错误处理

- **尊重本地策略锁**：如果 `dispatch.mjs` 以退出码 **`3`（`POLICY VIOLATION`）**退出，立即停止，并报告确切的违规内容以及 `~/.ai-dispatch/config.json` 中当前生效的规则。绝不要试图用 `--arg` 或直接调用 CLI 来绕过策略锁。
- **不静默回退、不静默重试**：
  - 退出码 **`124`（`TIMEOUT`）**：报告目标、已耗时长和 stderr 尾部。
  - 退出码 **`127`（`NOT FOUND`）**：告诉用户运行 `node scripts/dispatch.mjs --doctor` 并确认 CLI 是否已安装。
  - 认证失败（例如 `Not logged in`）：直接报告该消息，让用户登录或检查其服务商配置。
- **默认只读**：委派的任务保持只读，除非用户明确授权编辑文件或执行命令（且只有在明确批准时才传 `--never-ask`）。
- **密钥卫生**：绝不要在提示词中包含 API 密钥、令牌、凭据，或与任务无关的私人路径。
- **可选辅助说明**：如果用户明确要求一个带侧边栏监控的托管多轮 Codex 后台任务，且 `agy-whip-codex` 已挂载，你可以使用 `codex_dispatch`——同时仍然要明确传入用户要求的 `model` 和 `reasoning_effort`。
