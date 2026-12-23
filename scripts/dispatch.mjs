#!/usr/bin/env node
/**
 * Cross-platform, zero-dependency headless dispatcher for external AI CLIs.
 *
 * Built-in adapters: claude, codex, dsh
 * Extensible via optional user-local config (~/.ai-dispatch/config.json):
 * - Per-target defaults, allowlists, hard locks (lockModel / lockEffort)
 * - Optional dsh --patch overlay path
 * - Custom CLI adapters (e.g., grok, opencode, qwen)
 *
 * Key guarantees:
 * - Resolves native executables / Node entry scripts directly (avoids Windows .cmd
 *   quoting bugs and shell profile wrappers such as `dsh` -> `dsh web`).
 * - Delivers UTF-8 prompts over stdin and closes EOF immediately so CLIs like
 *   `codex exec` never hang waiting on stdin and `claude -p` never stalls 3s.
 * - Enforces explicit timeout with full process-tree termination on Win/macOS/Linux.
 *
 * Exit codes:
 *   0   Success
 *   1   Runtime error
 *   2   Invalid usage or empty prompt
 *   3   Policy violation (locked/disallowed model, effort, or blocked flag)
 *   124 Timeout exceeded
 *   127 Target binary/entry not found
 *   *   Propagated exit code from the target CLI
 */
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const DEFAULT_CONFIG_PATH = path.join(os.homedir(), '.ai-dispatch', 'config.json');
const DEFAULT_TIMEOUT_SEC = 120;

const EXIT_CODES = Object.freeze({
  OK: 0,
  ERROR: 1,
  USAGE: 2,
  POLICY: 3,
  TIMEOUT: 124,
  NOT_FOUND: 127,
});

const DEFAULT_BLOCKED_FLAGS = Object.freeze([
  '--model',
  '-m',
  '--effort',
  '--fallback-model',
  '--patch',
  '--profile',
  '--config',
  '-c',
]);

const USAGE = `Usage:
  node dispatch.mjs <target> [options] [prompt...]
  node dispatch.mjs --list [--config <path>]
  node dispatch.mjs --doctor [--config <path>]

Built-in targets:
  claude   Claude Code CLI (claude -p)
  codex    OpenAI Codex CLI (codex exec --skip-git-repo-check)
  dsh      DeepSeek Harness CLI (dsh --profile headless)

Options:
  --prompt <text>        Prompt string
  --prompt-file <path>   Read UTF-8 prompt from file (recommended for multiline/CJK text)
  --stdin                Read prompt from piped stdin
  --cwd <dir>            Working directory (default: current directory)
  --timeout <sec>        Timeout in seconds (default: ${DEFAULT_TIMEOUT_SEC})
  --model <name>         Model ID (checked against local config policy if set)
  --effort <level>       Reasoning effort (checked against local config policy if set)
  --json                 Request structured JSON / JSONL output
  --never-ask            Pass non-interactive auto-approval flag (use only when authorized)
  --verbose              Print stderr diagnostics even on exit 0
  --dry-run              Validate policy and print resolved invocation JSON without running
  --config <path>        Override config file path (default: AI_DISPATCH_CONFIG or ~/.ai-dispatch/config.json)
  --arg <value>          Forward extra flag to target CLI (repeatable; blocked when policy locks apply)
  --list                 List available built-in and custom targets with active policies
  --doctor               Inspect environment, config validity, and resolved CLI paths
  -h, --help             Show this help
`;

function fail(code, message) {
  process.stderr.write(`[ai-dispatch] ${message}\n`);
  process.exit(code);
}

function parseArgs(argv) {
  const opts = {
    mode: 'run',
    target: null,
    prompt: null,
    promptFile: null,
    useStdin: false,
    cwd: process.cwd(),
    timeoutSec: null,
    model: null,
    effort: null,
    json: false,
    neverAsk: false,
    verbose: false,
    dryRun: false,
    configPath: null,
    extraArgs: [],
    positional: [],
  };

  let i = 0;
  while (i < argv.length) {
    const a = argv[i];
    if (a === '-h' || a === '--help') {
      process.stdout.write(USAGE);
      process.exit(EXIT_CODES.OK);
    } else if (a === '--list') {
      opts.mode = 'list';
      i++;
    } else if (a === '--doctor') {
      opts.mode = 'doctor';
      i++;
    } else if (a === '--dry-run') {
      opts.dryRun = true;
      i++;
    } else if (a === '--prompt') {
      opts.prompt = argv[++i] ?? '';
      i++;
    } else if (a === '--prompt-file') {
      opts.promptFile = argv[++i] ?? '';
      i++;
    } else if (a === '--stdin') {
      opts.useStdin = true;
      i++;
    } else if (a === '--cwd') {
      opts.cwd = argv[++i] ?? opts.cwd;
      i++;
    } else if (a === '--timeout') {
      opts.timeoutSec = Number(argv[++i]);
      i++;
    } else if (a === '--model') {
      opts.model = argv[++i] ?? '';
      i++;
    } else if (a === '--effort') {
      opts.effort = argv[++i] ?? '';
      i++;
    } else if (a === '--config') {
      opts.configPath = argv[++i] ?? '';
      i++;
    } else if (a === '--json') {
      opts.json = true;
      i++;
    } else if (a === '--never-ask') {
      opts.neverAsk = true;
      i++;
    } else if (a === '--verbose') {
      opts.verbose = true;
      i++;
    } else if (a === '--arg') {
      opts.extraArgs.push(argv[++i] ?? '');
      i++;
    } else if (a === '--') {
      opts.positional.push(...argv.slice(i + 1));
      break;
    } else if (!opts.target && !a.startsWith('-')) {
      opts.target = a.toLowerCase();
      i++;
    } else {
      opts.positional.push(a);
      i++;
    }
  }
  return opts;
}

function expandHome(p) {
  if (!p || typeof p !== 'string') return p;
  if (p === '~') return os.homedir();
  if (p.startsWith('~/') || p.startsWith('~\\')) {
    return path.join(os.homedir(), p.slice(2));
  }
  return p;
}

function loadConfig(explicitPath) {
  const cfgPath = expandHome(explicitPath || process.env.AI_DISPATCH_CONFIG || DEFAULT_CONFIG_PATH);
  const exists = fs.existsSync(cfgPath);
  if (!exists) {
    if (explicitPath) {
      fail(EXIT_CODES.ERROR, `ERROR: Config file not found: ${cfgPath}`);
    }
    return { path: cfgPath, exists: false, data: { targets: {}, adapters: {} } };
  }

  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  } catch (err) {
    fail(EXIT_CODES.ERROR, `ERROR: Failed to parse config JSON (${cfgPath}): ${err?.message || err}`);
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    fail(EXIT_CODES.ERROR, `ERROR: Config file must be a JSON object: ${cfgPath}`);
  }

  return {
    path: cfgPath,
    exists: true,
    data: {
      defaultTimeoutSec: parsed.defaultTimeoutSec,
      targets: parsed.targets && typeof parsed.targets === 'object' ? parsed.targets : {},
      adapters: parsed.adapters && typeof parsed.adapters === 'object' ? parsed.adapters : {},
    },
  };
}

function firstExisting(candidates) {
  for (const p of candidates) {
    if (p && fs.existsSync(p)) return p;
  }
  return null;
}

function findInPath(names) {
  const pathEnv = process.env.PATH || process.env.Path || '';
  const dirs = pathEnv.split(path.delimiter).filter(Boolean);
  const isWin = process.platform === 'win32';
  const winExts = isWin ? ['.exe', '.cmd', '.bat', ''] : [''];

  for (const dir of dirs) {
    for (const name of names) {
      for (const ext of winExts) {
        const hasExt = path.extname(name) !== '';
        const candidate = hasExt && ext !== '' ? null : path.join(dir, hasExt ? name : `${name}${ext}`);
        if (!candidate) continue;
        try {
          const stat = fs.statSync(candidate);
          if (!stat.isFile()) continue;
          if (!isWin) {
            fs.accessSync(candidate, fs.constants.X_OK);
          }
          return candidate;
        } catch {
          // continue searching
        }
      }
    }
  }
  return null;
}

function getGlobalNpmRoots() {
  const roots = [];
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
    roots.push(path.join(appData, 'npm', 'node_modules'));
  } else {
    roots.push(
      '/usr/local/lib/node_modules',
      '/opt/homebrew/lib/node_modules',
      path.join(os.homedir(), '.npm-global', 'lib', 'node_modules'),
      path.join(os.homedir(), '.local', 'lib', 'node_modules')
    );
  }
  return roots;
}

function resolveBuiltinBinary(target, targetCfg) {
  // Explicit user override takes priority
  if (targetCfg.entry) {
    const entryPath = expandHome(targetCfg.entry);
    return fs.existsSync(entryPath)
      ? { command: process.execPath, prefixArgs: [entryPath], resolvedPath: entryPath, kind: 'entry' }
      : null;
  }
  if (targetCfg.command) {
    const cmdRaw = expandHome(targetCfg.command);
    if (path.isAbsolute(cmdRaw)) {
      return fs.existsSync(cmdRaw)
        ? { command: cmdRaw, prefixArgs: [], resolvedPath: cmdRaw, kind: 'command' }
        : null;
    }
    const found = findInPath([cmdRaw]);
    return found ? { command: found, prefixArgs: [], resolvedPath: found, kind: 'command' } : null;
  }

  const isWin = process.platform === 'win32';
  const npmRoots = getGlobalNpmRoots();

  if (target === 'claude') {
    const candidates = npmRoots.map((root) =>
      path.join(root, '@anthropic-ai', 'claude-code', 'bin', isWin ? 'claude.exe' : 'claude')
    );
    const native = firstExisting(candidates) || findInPath(['claude']);
    return native ? { command: native, prefixArgs: [], resolvedPath: native, kind: 'native' } : null;
  }

  if (target === 'codex') {
    const candidates = [];
    if (isWin) {
      const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
      candidates.push(path.join(localAppData, 'Programs', 'OpenAI', 'Codex', 'bin', 'codex.exe'));
    }
    for (const root of npmRoots) {
      candidates.push(path.join(root, '@openai', 'codex', 'bin', isWin ? 'codex.exe' : 'codex'));
    }
    const native = firstExisting(candidates) || findInPath(['codex']);
    return native ? { command: native, prefixArgs: [], resolvedPath: native, kind: 'native' } : null;
  }

  if (target === 'dsh') {
    const entryCandidates = npmRoots.map((root) =>
      path.join(root, '@deepseek-ai', 'dsh', 'lib', 'bin.js')
    );
    const entry = firstExisting(entryCandidates);
    if (entry) {
      return { command: process.execPath, prefixArgs: [entry], resolvedPath: entry, kind: 'node-entry' };
    }
    const bin = findInPath(['dsh']);
    return bin ? { command: bin, prefixArgs: [], resolvedPath: bin, kind: 'path' } : null;
  }

  return null;
}

function resolveCustomBinary(adapter) {
  if (!adapter || typeof adapter !== 'object') return null;
  if (adapter.entry) {
    const entryPath = expandHome(adapter.entry);
    return fs.existsSync(entryPath)
      ? { command: process.execPath, prefixArgs: [entryPath], resolvedPath: entryPath, kind: 'entry' }
      : null;
  }
  if (!adapter.command) return null;
  const cmdRaw = expandHome(adapter.command);
  if (path.isAbsolute(cmdRaw)) {
    return fs.existsSync(cmdRaw)
      ? { command: cmdRaw, prefixArgs: [], resolvedPath: cmdRaw, kind: 'command' }
      : null;
  }
  const found = findInPath([cmdRaw]);
  return found ? { command: found, prefixArgs: [], resolvedPath: found, kind: 'command' } : null;
}

function isBuiltin(target) {
  return target === 'claude' || target === 'codex' || target === 'dsh';
}

function getTargetConfig(cfgData, target) {
  return cfgData.targets?.[target] && typeof cfgData.targets[target] === 'object'
    ? cfgData.targets[target]
    : {};
}

function validatePolicy(target, opts, targetCfg, customAdapter) {
  const effectiveModel = opts.model !== null ? opts.model : (targetCfg.defaultModel ?? null);
  const effectiveEffort = opts.effort !== null ? opts.effort : (targetCfg.defaultEffort ?? null);

  if (targetCfg.lockModel && targetCfg.defaultModel) {
    if (effectiveModel !== targetCfg.defaultModel) {
      fail(
        EXIT_CODES.POLICY,
        `POLICY VIOLATION: "${target}" is locked to model "${targetCfg.defaultModel}" (got "${effectiveModel ?? ''}").`
      );
    }
  }
  if (Array.isArray(targetCfg.allowedModels) && targetCfg.allowedModels.length > 0) {
    if (!effectiveModel || !targetCfg.allowedModels.includes(effectiveModel)) {
      fail(
        EXIT_CODES.POLICY,
        `POLICY VIOLATION: "${target}" only allows models [${targetCfg.allowedModels.join(', ')}] (got "${effectiveModel ?? '(unspecified)'}").`
      );
    }
  }

  if (targetCfg.lockEffort && targetCfg.defaultEffort) {
    if (effectiveEffort !== targetCfg.defaultEffort) {
      fail(
        EXIT_CODES.POLICY,
        `POLICY VIOLATION: "${target}" is locked to effort "${targetCfg.defaultEffort}" (got "${effectiveEffort ?? ''}").`
      );
    }
  }
  if (Array.isArray(targetCfg.allowedEfforts) && targetCfg.allowedEfforts.length > 0) {
    if (!effectiveEffort || !targetCfg.allowedEfforts.includes(effectiveEffort)) {
      fail(
        EXIT_CODES.POLICY,
        `POLICY VIOLATION: "${target}" only allows efforts [${targetCfg.allowedEfforts.join(', ')}] (got "${effectiveEffort ?? '(unspecified)'}").`
      );
    }
  }

  const hasPolicyLock = Boolean(
    targetCfg.lockModel ||
    targetCfg.lockEffort ||
    (Array.isArray(targetCfg.allowedModels) && targetCfg.allowedModels.length > 0) ||
    (Array.isArray(targetCfg.allowedEfforts) && targetCfg.allowedEfforts.length > 0) ||
    targetCfg.dshPatchPath
  );

  const blocked = new Set([
    ...(Array.isArray(customAdapter?.blockedFlags) ? customAdapter.blockedFlags : DEFAULT_BLOCKED_FLAGS),
    ...(Array.isArray(targetCfg.blockedFlags) ? targetCfg.blockedFlags : []),
  ]);

  if (hasPolicyLock) {
    for (const extra of opts.extraArgs) {
      const flag = String(extra).split('=')[0];
      if (blocked.has(flag)) {
        fail(
          EXIT_CODES.POLICY,
          `POLICY VIOLATION: forwarding "${flag}" via --arg is blocked for "${target}" while local policy locks are active.`
        );
      }
    }
  }

  return { model: effectiveModel, effort: effectiveEffort, hasPolicyLock };
}

function buildInvocation(target, opts, cfgData) {
  const customAdapter = !isBuiltin(target) ? cfgData.adapters?.[target] : null;
  if (!isBuiltin(target) && !customAdapter) {
    const known = [...['claude', 'codex', 'dsh'], ...Object.keys(cfgData.adapters || {})];
    fail(
      EXIT_CODES.USAGE,
      `Unknown target "${target}". Available targets: ${known.join(', ')}`
    );
  }

  const targetCfg = getTargetConfig(cfgData, target);
  const policy = validatePolicy(target, opts, targetCfg, customAdapter);
  const resolved = isBuiltin(target)
    ? resolveBuiltinBinary(target, targetCfg)
    : resolveCustomBinary(customAdapter);

  const defaultArgs = Array.isArray(targetCfg.defaultArgs) ? targetCfg.defaultArgs : [];
  let args = [...(resolved?.prefixArgs || [])];
  let promptMode = 'stdin';

  if (target === 'claude') {
    args.push('-p');
    if (policy.model) args.push('--model', policy.model);
    if (policy.effort) args.push('--effort', policy.effort);
    if (opts.json) args.push('--output-format', 'json');
    args.push(...defaultArgs, ...opts.extraArgs);
    promptMode = 'stdin';
  } else if (target === 'codex') {
    args.push('exec', '--skip-git-repo-check');
    if (policy.model) args.push('-m', policy.model);
    if (policy.effort) args.push('-c', `model_reasoning_effort="${policy.effort}"`);
    if (opts.json) args.push('--json');
    if (opts.neverAsk) args.push('-c', 'approval_policy="never"');
    args.push(...defaultArgs, ...opts.extraArgs, '-');
    promptMode = 'stdin';
  } else if (target === 'dsh') {
    args.push('--profile', 'headless');
    if (targetCfg.dshPatchPath) {
      const patchPath = expandHome(targetCfg.dshPatchPath);
      if (!fs.existsSync(patchPath)) {
        fail(EXIT_CODES.ERROR, `ERROR: Configured dshPatchPath not found for "dsh": ${patchPath}`);
      }
      args.push('--patch', patchPath);
    }
    if (opts.model !== null || opts.effort !== null) {
      process.stderr.write(
        '[ai-dispatch] NOTE: dsh headless selects model/reasoningEffort via its profile or dshPatchPath; --model/--effort CLI overrides are only used for local policy checks.\n'
      );
    }
    if (opts.json) args.push('--json');
    if (opts.neverAsk) args.push('--approval-policy', 'never');
    args.push(...defaultArgs, ...opts.extraArgs, '-');
    promptMode = 'stdin';
  } else {
    // Custom adapter
    if (Array.isArray(customAdapter.args)) args.push(...customAdapter.args);
    if (policy.model && customAdapter.modelFlag) {
      args.push(customAdapter.modelFlag, policy.model);
    }
    if (policy.effort && customAdapter.effortFlag) {
      if (customAdapter.effortFormat) {
        args.push(customAdapter.effortFlag, String(customAdapter.effortFormat).replace('{effort}', policy.effort));
      } else {
        args.push(customAdapter.effortFlag, policy.effort);
      }
    }
    if (opts.json && customAdapter.jsonFlag) {
      args.push(customAdapter.jsonFlag);
    }
    if (opts.neverAsk && Array.isArray(customAdapter.neverAskArgs)) {
      args.push(...customAdapter.neverAskArgs);
    }
    args.push(...defaultArgs, ...opts.extraArgs);
    promptMode = customAdapter.promptMode || 'stdin';
  }

  const timeoutSec =
    opts.timeoutSec !== null
      ? opts.timeoutSec
      : (Number(targetCfg.timeoutSec) || Number(cfgData.defaultTimeoutSec) || DEFAULT_TIMEOUT_SEC);

  return {
    target,
    resolved,
    args,
    promptMode,
    promptFlag: customAdapter?.promptFlag || null,
    stdinTrailingArg: customAdapter?.stdinTrailingArg || null,
    policy,
    timeoutSec,
    custom: Boolean(customAdapter),
  };
}

function summarizePolicy(targetCfg) {
  return {
    defaultModel: targetCfg.defaultModel ?? null,
    defaultEffort: targetCfg.defaultEffort ?? null,
    allowedModels: Array.isArray(targetCfg.allowedModels) ? targetCfg.allowedModels : null,
    allowedEfforts: Array.isArray(targetCfg.allowedEfforts) ? targetCfg.allowedEfforts : null,
    lockModel: Boolean(targetCfg.lockModel),
    lockEffort: Boolean(targetCfg.lockEffort),
    dshPatchPath: targetCfg.dshPatchPath ?? null,
  };
}

function handleList(cfg) {
  const names = [...new Set(['claude', 'codex', 'dsh', ...Object.keys(cfg.data.adapters || {})])];
  const entries = names.map((name) => {
    const tcfg = getTargetConfig(cfg.data, name);
    const resolved = isBuiltin(name)
      ? resolveBuiltinBinary(name, tcfg)
      : resolveCustomBinary(cfg.data.adapters?.[name]);
    return {
      target: name,
      type: isBuiltin(name) ? 'builtin' : 'custom',
      available: Boolean(resolved),
      resolvedPath: resolved?.resolvedPath ?? null,
      policy: summarizePolicy(tcfg),
    };
  });
  process.stdout.write(`${JSON.stringify({ configPath: cfg.path, configLoaded: cfg.exists, targets: entries }, null, 2)}\n`);
}

function handleDoctor(cfg) {
  const names = [...new Set(['claude', 'codex', 'dsh', ...Object.keys(cfg.data.adapters || {})])];
  const checks = names.map((name) => {
    const tcfg = getTargetConfig(cfg.data, name);
    const resolved = isBuiltin(name)
      ? resolveBuiltinBinary(name, tcfg)
      : resolveCustomBinary(cfg.data.adapters?.[name]);
    const patchPath = tcfg.dshPatchPath ? expandHome(tcfg.dshPatchPath) : null;
    return {
      target: name,
      type: isBuiltin(name) ? 'builtin' : 'custom',
      available: Boolean(resolved),
      resolvedPath: resolved?.resolvedPath ?? null,
      resolutionKind: resolved?.kind ?? null,
      patchPath,
      patchExists: patchPath ? fs.existsSync(patchPath) : null,
      policy: summarizePolicy(tcfg),
    };
  });

  const report = {
    nodeVersion: process.version,
    platform: process.platform,
    arch: process.arch,
    configPath: cfg.path,
    configLoaded: cfg.exists,
    targets: checks,
  };
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
}

function readStdinUtf8() {
  return new Promise((resolve, reject) => {
    const chunks = [];
    process.stdin.on('data', (chunk) => chunks.push(chunk));
    process.stdin.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    process.stdin.on('error', reject);
  });
}

async function readPrompt(opts) {
  if (opts.promptFile) {
    return fs.readFileSync(expandHome(opts.promptFile), 'utf8');
  }
  if (opts.prompt !== null) {
    return opts.prompt;
  }
  if (opts.useStdin) {
    return await readStdinUtf8();
  }
  if (opts.positional.length > 0) {
    return opts.positional.join(' ');
  }
  return '';
}

function killTree(pid) {
  if (!pid) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' });
  } else {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // already exited
      }
    }
  }
}

function needsWindowsShell(commandPath) {
  if (process.platform !== 'win32') return false;
  const ext = path.extname(commandPath).toLowerCase();
  return ext === '.cmd' || ext === '.bat';
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const cfg = loadConfig(opts.configPath);

  if (opts.mode === 'list') {
    handleList(cfg);
    return;
  }
  if (opts.mode === 'doctor') {
    handleDoctor(cfg);
    return;
  }

  if (!opts.target) {
    process.stderr.write(USAGE);
    process.exit(EXIT_CODES.USAGE);
  }

  const plan = buildInvocation(opts.target, opts, cfg.data);
  if (!Number.isFinite(plan.timeoutSec) || plan.timeoutSec <= 0) {
    fail(EXIT_CODES.USAGE, 'Invalid --timeout value (must be a positive number of seconds).');
  }

  const prompt = await readPrompt(opts);
  if (!opts.dryRun && !prompt.trim()) {
    fail(EXIT_CODES.USAGE, 'Prompt is empty. Pass --prompt, --prompt-file, --stdin, or positional text.');
  }

  const finalArgs = [...plan.args];
  let tempPromptPath = null;
  if (plan.promptMode === 'arg') {
    if (plan.promptFlag) {
      finalArgs.push(plan.promptFlag, prompt || '<prompt>');
    } else {
      finalArgs.push(prompt || '<prompt>');
    }
  } else if (plan.promptMode === 'file') {
    if (opts.dryRun) {
      finalArgs.push(plan.promptFlag ? plan.promptFlag : '<prompt-file>');
      if (plan.promptFlag) finalArgs.push('<prompt-file>');
    } else {
      tempPromptPath = path.join(os.tmpdir(), `ai-dispatch-${Date.now()}-${Math.random().toString(16).slice(2)}.txt`);
      fs.writeFileSync(tempPromptPath, prompt, 'utf8');
      if (plan.promptFlag) {
        finalArgs.push(plan.promptFlag, tempPromptPath);
      } else {
        finalArgs.push(tempPromptPath);
      }
    }
  } else if (plan.stdinTrailingArg) {
    finalArgs.push(plan.stdinTrailingArg);
  }

  if (opts.dryRun) {
    const out = {
      dryRun: true,
      target: plan.target,
      command: plan.resolved?.command ?? null,
      resolvedPath: plan.resolved?.resolvedPath ?? null,
      available: Boolean(plan.resolved),
      args: finalArgs,
      cwd: opts.cwd,
      promptMode: plan.promptMode,
      timeoutSec: plan.timeoutSec,
      policy: plan.policy,
      configPath: cfg.path,
      configLoaded: cfg.exists,
    };
    process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
    return;
  }

  if (!plan.resolved) {
    fail(
      EXIT_CODES.NOT_FOUND,
      `NOT FOUND: Could not locate executable for "${plan.target}". Run "node dispatch.mjs --doctor" to inspect paths.`
    );
  }

  const useShell = needsWindowsShell(plan.resolved.command);
  const start = Date.now();
  let timedOut = false;

  let child;
  try {
    child = spawn(plan.resolved.command, finalArgs, {
      cwd: opts.cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      detached: process.platform !== 'win32',
      shell: useShell,
      env: { ...process.env },
    });
  } catch (err) {
    if (tempPromptPath) try { fs.unlinkSync(tempPromptPath); } catch {}
    fail(EXIT_CODES.ERROR, `ERROR spawning "${plan.target}": ${err?.message || err}`);
  }

  const stdoutChunks = [];
  const stderrChunks = [];
  child.stdout.on('data', (chunk) => stdoutChunks.push(chunk));
  child.stderr.on('data', (chunk) => stderrChunks.push(chunk));

  const timer = setTimeout(() => {
    timedOut = true;
    killTree(child.pid);
  }, plan.timeoutSec * 1000);

  child.stdin.on('error', () => {
    // Ignore EPIPE when child exits early (e.g. auth failure)
  });
  if (plan.promptMode === 'stdin') {
    child.stdin.end(prompt, 'utf8');
  } else {
    child.stdin.end();
  }

  let exitCode;
  try {
    exitCode = await new Promise((resolve, reject) => {
      child.on('error', reject);
      child.on('close', (code) => resolve(code ?? 1));
    });
  } finally {
    clearTimeout(timer);
    if (tempPromptPath) {
      try { fs.unlinkSync(tempPromptPath); } catch {}
    }
  }

  const elapsed = ((Date.now() - start) / 1000).toFixed(1);
  const stdout = Buffer.concat(stdoutChunks).toString('utf8');
  const stderr = Buffer.concat(stderrChunks).toString('utf8');

  if (timedOut) {
    process.stderr.write(
      `[ai-dispatch] TIMEOUT: ${plan.target} (model=${plan.policy.model ?? 'default'}, effort=${plan.policy.effort ?? 'default'}) exceeded ${plan.timeoutSec}s (elapsed ${elapsed}s).\n`
    );
    if (stderr.trim()) {
      process.stderr.write(`[ai-dispatch] stderr tail:\n${stderr.slice(-2000)}\n`);
    }
    process.exit(EXIT_CODES.TIMEOUT);
  }

  if (exitCode !== 0) {
    process.stderr.write(
      `[ai-dispatch] FAILED: ${plan.target} (model=${plan.policy.model ?? 'default'}, effort=${plan.policy.effort ?? 'default'}) exited with code ${exitCode} in ${elapsed}s.\n`
    );
    if (stdout.trim()) process.stderr.write(`[ai-dispatch] stdout:\n${stdout.slice(-2000)}\n`);
    if (stderr.trim()) process.stderr.write(`[ai-dispatch] stderr:\n${stderr.slice(-2000)}\n`);
    process.exit(exitCode);
  }

  if (stdout) {
    process.stdout.write(stdout);
    if (!stdout.endsWith('\n')) process.stdout.write('\n');
  }
  if (opts.verbose) {
    process.stderr.write(
      `[ai-dispatch] OK: ${plan.target} model=${plan.policy.model ?? 'default'} effort=${plan.policy.effort ?? 'default'} elapsed=${elapsed}s\n`
    );
    if (stderr.trim()) process.stderr.write(`${stderr}\n`);
  }
}

main().catch((err) => {
  fail(EXIT_CODES.ERROR, `ERROR: ${err?.message || err}`);
});
