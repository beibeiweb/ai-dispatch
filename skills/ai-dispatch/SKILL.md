---
name: ai-dispatch
description: Manually dispatch a single task to a chosen external AI CLI (claude, codex, dsh, or a configured custom adapter) with explicit model and reasoning effort via scripts/dispatch.mjs.
disable-model-invocation: true
---

# AI Dispatch

[English](SKILL.md) · [简体中文](SKILL.zh-CN.md)

Run **one** external AI CLI cleanly across Windows, macOS, and Linux using `scripts/dispatch.mjs`. The user explicitly controls which target AI, model, and reasoning effort to invoke on each `/ai-dispatch` command.

## 1. Parse the User's Instruction

Extract the following from the user's `/ai-dispatch` request:

- **Target** (required): `claude`, `codex`, `dsh`, or any custom adapter defined in `~/.ai-dispatch/config.json`.
  - If the user did not specify a target, ask which target to run before invoking anything.
- **Model** (optional): exact model ID (e.g. `model=<id>`). Omit to use the target's default (or local config default).
- **Effort** (optional): reasoning effort (e.g. `effort=medium`, `effort=high`, `effort=xhigh`). Omit to use the target's default (or local config default).
  - Note: `dsh headless` configures model and reasoning effort via its `headless` profile or `dshPatchPath` in `~/.ai-dispatch/config.json` rather than CLI flags.
- **Timeout** (optional): seconds (default `120`; use `180`–`300` for heavier reasoning or multi-file tasks).
- **Flags** (optional):
  - `--json` — request structured JSON/JSONL output
  - `--never-ask` — **only** when the user explicitly authorizes unattended edits/commands
  - `--verbose` — include stderr diagnostics even on exit `0`
- **Task prompt** (required): the actual task or question to send.

## 2. Locate `scripts/dispatch.mjs`

Resolve the script relative to this skill directory (`../../scripts/dispatch.mjs`). If copied standalone without the repo layout, check `~/.gemini/config/plugins/ai-dispatch/scripts/dispatch.mjs` or ask the user where `dispatch.mjs` is located.

## 3. Execute Safely

1. **Single-target isolation by default**: Invoke **exactly one** target AI. Only run multiple targets when the user explicitly names more than one in their request.
2. **Safe prompt transport**:
   - For short single-line prompts, pass `--prompt "<task>"`.
   - For multiline, CJK, or quote-heavy prompts (preferred), write the prompt to a temporary UTF-8 file first, pass `--prompt-file "<path>"`, and **delete the temp file** after the run completes.
3. **Never bypass `dispatch.mjs`**: Do not run bare `codex exec` (hangs waiting on stdin EOF), bare `dsh` (may open a web UI profile), or unguarded shell commands that lose timeout/tree-kill protection.

### Examples

```bash
# Built-in targets (macOS / Linux / bash)
node ../../scripts/dispatch.mjs claude --model <model> --effort medium --cwd "<workspace>" --prompt "<task>"
node ../../scripts/dispatch.mjs codex  --model <model> --effort high   --cwd "<workspace>" --prompt-file "<prompt.txt>"
node ../../scripts/dispatch.mjs dsh    --cwd "<workspace>" --prompt-file "<prompt.txt>"

# Inspect installed CLIs and active local policies
node ../../scripts/dispatch.mjs --list
node ../../scripts/dispatch.mjs --doctor
```

On Windows PowerShell, quote paths normally:

```powershell
node "..\..\scripts\dispatch.mjs" codex --model "<model>" --effort high --cwd "<workspace>" --prompt-file "<prompt.txt>"
```

## 4. Rules & Error Handling

- **Respect local policy locks**: If `dispatch.mjs` exits with code **`3` (`POLICY VIOLATION`)**, stop immediately and report the exact violation and active rule from `~/.ai-dispatch/config.json`. Never attempt to bypass a policy lock with `--arg` or by calling the CLI directly.
- **No silent fallbacks or retries**:
  - Exit **`124` (`TIMEOUT`)**: report the target, elapsed time, and stderr tail.
  - Exit **`127` (`NOT FOUND`)**: tell the user to run `node scripts/dispatch.mjs --doctor` and verify CLI installation.
  - Auth failures (e.g. `Not logged in`): report the message directly so the user can sign in or check their provider config.
- **Read-only by default**: Keep delegated tasks read-only unless the user explicitly authorizes file edits or command execution (and only pass `--never-ask` with explicit approval).
- **Secret hygiene**: Never include API keys, tokens, credentials, or private paths unrelated to the task inside prompts.
- **Optional helper note**: If the user explicitly asks for a managed multi-turn Codex background job with sidebar monitoring and `agy-whip-codex` is mounted, you may use `codex_dispatch` — while still passing the user's requested `model` and `reasoning_effort` explicitly.
