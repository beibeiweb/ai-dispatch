# ai-dispatch

A lightweight, **zero-dependency**, cross-platform AI CLI dispatcher and **single manual skill** (`/ai-dispatch`) that lets you call external AI CLIs cleanly — choosing the exact **AI tool, model, and reasoning effort** on every command.

[English](README.md) · [简体中文](README.zh-CN.md)

## Why `ai-dispatch`?

Calling external AI CLIs from coding agents or scripts often breaks in subtle ways:

- **`codex exec` hangs forever** if `stdin` is not explicitly closed (`Reading additional input from stdin...`).
- **`claude -p` stalls 3 seconds** waiting for piped `stdin` data when `stdin` stays open.
- **PowerShell profile wrappers & `.cmd` shims** break quoting (e.g. a `dsh` function that opens `dsh web` instead of headless mode).
- **Multiline, CJK, and quote-heavy prompts** fail under shell escaping.
- **Runaway background processes** linger after a timeout without process-tree cleanup.

`ai-dispatch` solves all of these in one small Node.js script (`scripts/dispatch.mjs`, Node ≥ 20, zero npm dependencies) wrapped by a single manual-invocation skill ([`skills/ai-dispatch/SKILL.md`](skills/ai-dispatch/SKILL.md) · [简体中文](skills/ai-dispatch/SKILL.zh-CN.md)).

## When to use it

- You work in one AI coding agent but want a second opinion, a review, or a heavy task from another CLI (Claude Code, Codex, DeepSeek Harness, or your own adapter) without leaving your workflow.
- You need the exact model and reasoning effort pinned per call, for cost, quality, or reproducibility.
- You script AI CLIs from automation and need predictable stdin handling, timeouts, process-tree cleanup, and exit codes.

## Features

- **One unified manual skill (`/ai-dispatch`)** with `disable-model-invocation: true` — zero unexpected auto-calls and minimal context overhead.
- **Built-in adapters**: `claude`, `codex`, `dsh`.
- **Extensible custom adapters**: add `grok`, `opencode`, `qwen`, or any CLI in your local `~/.ai-dispatch/config.json`.
- **Unrestricted by default, optionally lockable**: ship open for everyone; optionally set `defaultModel`, `defaultEffort`, `allowedModels`, `allowedEfforts`, `lockModel`, `lockEffort`, and `dshPatchPath` locally (never committed to Git).
- **Cross-platform**: Windows, macOS, and Linux (uses `taskkill /T /F` on Windows and detached process-group `SIGKILL` on POSIX).
- **Self-diagnostics**: `--list`, `--doctor`, and `--dry-run` built in.

## Quick Start

Requirements: **Node.js ≥ 20** and whichever AI CLI(s) you want to invoke (`claude`, `codex`, `dsh`, etc.).

```bash
# 1. Inspect detected CLIs and config status
node scripts/dispatch.mjs --doctor

# 2. List all targets and active policies
node scripts/dispatch.mjs --list

# 3. Preview the exact resolved command without running it
node scripts/dispatch.mjs --dry-run codex --model <model-id> --effort high --prompt "Review this patch"

# 4. Run a task
node scripts/dispatch.mjs claude --model <model-id> --effort medium --prompt "Reply with OK"
node scripts/dispatch.mjs codex  --model <model-id> --effort high   --prompt-file ./prompt.txt
node scripts/dispatch.mjs dsh    --prompt-file ./prompt.txt   # model/effort set via DSH profile or dshPatchPath
```

## Installation

### As an Antigravity Plugin

Copy or clone this repository into your global Antigravity plugins directory:

- **Windows**: `%USERPROFILE%\.gemini\config\plugins\ai-dispatch`
- **macOS / Linux**: `~/.gemini/config/plugins/ai-dispatch`

Then invoke explicitly in any project:

```text
/ai-dispatch claude model=<model-id> effort=medium Review the current git diff (read-only)
/ai-dispatch codex  model=<model-id> effort=high   Diagnose and fix the failing test
/ai-dispatch dsh    Break this idea down into edge cases and specs
```

### As a Standalone Skill (Claude Code / Codex / Cursor / Others)

Copy `skills/ai-dispatch/SKILL.md` and `scripts/dispatch.mjs` (keeping the relative path `../../scripts/dispatch.mjs` or pointing to your copy of `dispatch.mjs`).

## Optional Local Configuration (`~/.ai-dispatch/config.json`)

By default (when no config file exists), **all models and efforts are unrestricted**. To set defaults, hard locks, DSH `--patch` overlays, or custom adapters, copy [`examples/config.example.json`](examples/config.example.json) to `~/.ai-dispatch/config.json` (or point `AI_DISPATCH_CONFIG` / `--config` to another path).

```json
{
  "defaultTimeoutSec": 120,
  "targets": {
    "claude": {
      "defaultModel": "<your-claude-model-id>",
      "defaultEffort": "medium",
      "allowedModels": ["<your-claude-model-id>"],
      "allowedEfforts": ["medium"],
      "lockModel": true,
      "lockEffort": true
    },
    "codex": {
      "defaultModel": "<your-codex-model-id>",
      "defaultEffort": "medium",
      "allowedEfforts": ["medium", "high"]
    },
    "dsh": {
      "dshPatchPath": "~/.ai-dispatch/dsh-lock.patch.yml"
    }
  }
}
```

When any policy lock (`lockModel`, `lockEffort`, `allowedModels`, `allowedEfforts`, or `dshPatchPath`) is active, forwarding override flags such as `--model`, `-m`, `--effort`, `--fallback-model`, `--patch`, `--profile`, `--config`, or `-c` via `--arg` is rejected with exit code **`3`**.

See [`examples/dsh-lock.example.patch.yml`](examples/dsh-lock.example.patch.yml) for a sanitized DSH patch template.

## Exit Codes

| Code | Meaning |
| :--- | :--- |
| `0` | Success |
| `1` | Runtime / config parse error |
| `2` | Invalid usage or empty prompt |
| `3` | Policy violation (disallowed/locked model, effort, or blocked flag) |
| `124` | Timeout exceeded (process tree killed) |
| `127` | Target CLI executable not found |
| `*` | Exit code propagated from target CLI |

## Development & Tests

```bash
npm test
```

GitHub Actions CI runs `node --test`, `--list`, and `--doctor` across `ubuntu-latest`, `windows-latest`, and `macos-latest` on Node 20 and 22.

## Security & Privacy Notes

- Never commit `~/.ai-dispatch/config.json`, API keys, base URLs, or personal patch files.
- `dispatch.mjs` never prints secrets or environment variable values.
- The skill enforces read-only intent by default and requires explicit authorization before passing `--never-ask`.

## License

[MIT](LICENSE) © 2026 Kelvin Liu ([XiaoMing_ANAN](https://github.com/beibeiweb))

## Related skills

- [blender-ai-modeling](https://github.com/beibeiweb/blender-ai-modeling) — skills that make an AI agent build editable, textureable, animatable 3D assets in Blender, with part-by-part character modeling. Bilingual (English / 简体中文).
