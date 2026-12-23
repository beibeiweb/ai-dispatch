import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DISPATCH = path.resolve(__dirname, '..', 'scripts', 'dispatch.mjs');

function runDispatch(args, env = {}) {
  return spawnSync(process.execPath, [DISPATCH, ...args], {
    encoding: 'utf8',
    env: { ...process.env, ...env },
  });
}

describe('ai-dispatch CLI', () => {
  let tmpDir;
  let mockScript;
  let emptyConfig;
  let lockedConfig;
  let fakePatch;

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-dispatch-test-'));
    emptyConfig = path.join(tmpDir, 'nonexistent-config.json');
    fakePatch = path.join(tmpDir, 'dsh.patch.yml');
    fs.writeFileSync(fakePatch, '[]\n', 'utf8');

    // Mock Node script acting as a fake AI CLI target
    mockScript = path.join(tmpDir, 'mock-cli.mjs');
    fs.writeFileSync(
      mockScript,
      `import fs from 'node:fs';
const args = process.argv.slice(2);
if (args.includes('--sleep')) {
  setTimeout(() => { process.stdout.write('late'); }, 15000);
} else if (args.includes('--fail')) {
  process.stderr.write('boom-detail\\n');
  process.exit(7);
} else {
  const chunks = [];
  process.stdin.on('data', (c) => chunks.push(c));
  process.stdin.on('end', () => {
    const stdinText = Buffer.concat(chunks).toString('utf8');
    let fileText = '';
    const fi = args.indexOf('--file');
    if (fi !== -1 && args[fi + 1]) {
      fileText = fs.readFileSync(args[fi + 1], 'utf8');
    }
    process.stdout.write(JSON.stringify({ args, stdinText, fileText }));
  });
}
`,
      'utf8'
    );

    lockedConfig = path.join(tmpDir, 'locked.json');
    fs.writeFileSync(
      lockedConfig,
      JSON.stringify(
        {
          defaultTimeoutSec: 30,
          targets: {
            claude: {
              defaultModel: 'claude-test-model',
              defaultEffort: 'medium',
              allowedModels: ['claude-test-model'],
              allowedEfforts: ['medium'],
              lockModel: true,
              lockEffort: true,
            },
            codex: {
              defaultModel: 'codex-test-model',
              defaultEffort: 'medium',
              allowedModels: ['codex-test-model'],
              allowedEfforts: ['medium', 'high'],
            },
            dsh: {
              dshPatchPath: fakePatch,
            },
          },
          adapters: {
            mockstdin: {
              entry: mockScript,
              args: ['--tag', 'stdin-mode'],
              promptMode: 'stdin',
              modelFlag: '--model',
              effortFlag: '--effort',
              jsonFlag: '--json',
              neverAskArgs: ['--yes'],
            },
            mockarg: {
              entry: mockScript,
              args: [],
              promptMode: 'arg',
              promptFlag: '-p',
              modelFlag: '--model',
            },
            mockfile: {
              entry: mockScript,
              args: [],
              promptMode: 'file',
              promptFlag: '--file',
            },
            missing: {
              command: 'definitely-nonexistent-binary-ai-dispatch-xyz',
              promptMode: 'stdin',
            },
          },
        },
        null,
        2
      ),
      'utf8'
    );
  });

  after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('prints help with exit code 0', () => {
    const res = runDispatch(['--help']);
    assert.equal(res.status, 0);
    assert.match(res.stdout, /Usage:/);
  });

  it('returns JSON for --list and --doctor', () => {
    const listRes = runDispatch(['--list', '--config', lockedConfig]);
    assert.equal(listRes.status, 0);
    const listJson = JSON.parse(listRes.stdout);
    assert.equal(listJson.configLoaded, true);
    assert.ok(listJson.targets.some((t) => t.target === 'claude'));
    assert.ok(listJson.targets.some((t) => t.target === 'mockstdin' && t.type === 'custom'));

    const docRes = runDispatch(['--doctor', '--config', lockedConfig]);
    assert.equal(docRes.status, 0);
    const docJson = JSON.parse(docRes.stdout);
    assert.ok(docJson.nodeVersion.startsWith('v'));
    const dsh = docJson.targets.find((t) => t.target === 'dsh');
    assert.equal(dsh.patchExists, true);
  });

  it('allows any model and effort when no config exists (unrestricted mode)', () => {
    const env = { AI_DISPATCH_CONFIG: emptyConfig };
    const r1 = runDispatch(['--dry-run', 'claude', '--model', 'any-model-x', '--effort', 'high', '--prompt', 'hi'], env);
    assert.equal(r1.status, 0);
    const j1 = JSON.parse(r1.stdout);
    assert.equal(j1.configLoaded, false);
    assert.equal(j1.policy.model, 'any-model-x');
    assert.equal(j1.policy.effort, 'high');
    assert.deepEqual(j1.args, ['-p', '--model', 'any-model-x', '--effort', 'high']);

    const r2 = runDispatch(['--dry-run', 'codex', '--model', 'any-codex', '--effort', 'xhigh', '--prompt', 'hi'], env);
    assert.equal(r2.status, 0);
    const j2 = JSON.parse(r2.stdout);
    assert.ok(j2.args.includes('-m'));
    assert.ok(j2.args.includes('any-codex'));
    assert.ok(j2.args.includes('model_reasoning_effort="xhigh"'));
    assert.equal(j2.args[j2.args.length - 1], '-');
  });

  it('applies defaults and blocks policy violations with exit code 3', () => {
    const ok = runDispatch(['--dry-run', 'claude', '--config', lockedConfig, '--prompt', 'hi']);
    assert.equal(ok.status, 0);
    const okJson = JSON.parse(ok.stdout);
    assert.equal(okJson.policy.model, 'claude-test-model');
    assert.equal(okJson.policy.effort, 'medium');

    const badModel = runDispatch(['--dry-run', 'claude', '--config', lockedConfig, '--model', 'other-model', '--prompt', 'hi']);
    assert.equal(badModel.status, 3);
    assert.match(badModel.stderr, /POLICY VIOLATION/);

    const badEffort = runDispatch(['--dry-run', 'codex', '--config', lockedConfig, '--effort', 'xhigh', '--prompt', 'hi']);
    assert.equal(badEffort.status, 3);
    assert.match(badEffort.stderr, /POLICY VIOLATION/);

    const smuggle = runDispatch(['--dry-run', 'claude', '--config', lockedConfig, '--arg', '--model', '--arg', 'hack', '--prompt', 'hi']);
    assert.equal(smuggle.status, 3);
    assert.match(smuggle.stderr, /POLICY VIOLATION/);

    const dshDry = runDispatch(['--dry-run', 'dsh', '--config', lockedConfig, '--prompt', 'hi']);
    assert.equal(dshDry.status, 0);
    const dshJson = JSON.parse(dshDry.stdout);
    assert.ok(dshJson.args.includes('--patch'));
    assert.ok(dshJson.args.includes(fakePatch));
  });

  it('delivers UTF-8 multiline CJK prompts cleanly across stdin, arg, and file modes', () => {
    const promptText = '第一行：测试 "引号" 和 \'单引号\'\n第二行：中文 UTF-8 正常传输';
    const promptFile = path.join(tmpDir, 'prompt.txt');
    fs.writeFileSync(promptFile, promptText, 'utf8');

    const rStdin = runDispatch([
      'mockstdin',
      '--config', lockedConfig,
      '--model', 'm1',
      '--effort', 'high',
      '--json',
      '--never-ask',
      '--prompt-file', promptFile,
    ]);
    assert.equal(rStdin.status, 0);
    const jStdin = JSON.parse(rStdin.stdout);
    assert.equal(jStdin.stdinText, promptText);
    assert.ok(jStdin.args.includes('--model') && jStdin.args.includes('m1'));
    assert.ok(jStdin.args.includes('--effort') && jStdin.args.includes('high'));
    assert.ok(jStdin.args.includes('--json'));
    assert.ok(jStdin.args.includes('--yes'));

    const rArg = runDispatch(['mockarg', '--config', lockedConfig, '--prompt-file', promptFile]);
    assert.equal(rArg.status, 0);
    const jArg = JSON.parse(rArg.stdout);
    const pi = jArg.args.indexOf('-p');
    assert.equal(jArg.args[pi + 1], promptText);

    const rFile = runDispatch(['mockfile', '--config', lockedConfig, '--prompt-file', promptFile]);
    assert.equal(rFile.status, 0);
    const jFile = JSON.parse(rFile.stdout);
    assert.equal(jFile.fileText, promptText);
  });

  it('returns exit 2 for empty prompt, 127 for missing binary, propagates child exit, and enforces timeout (124)', () => {
    const empty = runDispatch(['mockstdin', '--config', lockedConfig]);
    assert.equal(empty.status, 2);

    const missing = runDispatch(['missing', '--config', lockedConfig, '--prompt', 'hello']);
    assert.equal(missing.status, 127);

    const failRes = runDispatch(['mockstdin', '--config', lockedConfig, '--arg', '--fail', '--prompt', 'hello']);
    assert.equal(failRes.status, 7);
    assert.match(failRes.stderr, /boom-detail/);

    const timeoutRes = runDispatch(['mockstdin', '--config', lockedConfig, '--timeout', '1', '--arg', '--sleep', '--prompt', 'hello']);
    assert.equal(timeoutRes.status, 124);
    assert.match(timeoutRes.stderr, /TIMEOUT/);
  });
});
