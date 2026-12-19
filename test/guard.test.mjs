import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { run } from '../src/cli.mjs';

function setupRepo(agents = 'claude') {
  const root = mkdtempSync(join(tmpdir(), 'tw-guard-'));
  mkdirSync(join(root, 'src'), { recursive: true });
  writeFileSync(join(root, 'package.json'), '{}');
  writeFileSync(join(root, 'src/app.js'), '');
  const code = run(['init', '--preset', 'ts-lib', '--language', 'auto', '--agent', agents], {
    cwd: root,
    log: () => {},
  });
  assert.equal(code, 0);
  return root;
}

function runGuard(root, agent, input) {
  const script = join(root, agent === 'cursor' ? '.cursor/hooks/treewarden-guard.mjs' : '.claude/hooks/treewarden-guard.mjs');
  const res = spawnSync(process.execPath, [script, `--agent=${agent}`], {
    cwd: root,
    input: JSON.stringify(input),
    encoding: 'utf8',
  });
  return { code: res.status, stdout: res.stdout.trim(), stderr: res.stderr.trim() };
}

test('claude guard denies stray root file with hookSpecificOutput', () => {
  const root = setupRepo('claude');
  const r = runGuard(root, 'claude', {
    tool_name: 'Write',
    tool_input: { file_path: join(root, 'stray.js'), content: '' },
  });
  assert.equal(r.code, 0);
  const out = JSON.parse(r.stdout);
  assert.equal(out.hookSpecificOutput.hookEventName, 'PreToolUse');
  assert.equal(out.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(out.hookSpecificOutput.permissionDecisionReason, /stray\.js.*not in the allowed layout/);
});

test('claude guard allows allowed paths and ignores bash/read tools', () => {
  const root = setupRepo('claude');
  for (const input of [
    { tool_name: 'Write', tool_input: { file_path: join(root, 'src/app.js'), content: '' } },
    { tool_name: 'Write', tool_input: { file_path: join(root, 'src/modules/auth/a.js'), content: '' } },
    { tool_name: 'Bash', tool_input: { file_path: join(root, 'stray.js') } },
  ]) {
    const r = runGuard(root, 'claude', input);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stdout, '');
  }
});

test('claude guard denies edits to protected generated files (Windows path casing included)', () => {
  const root = setupRepo('claude');
  const file = join(root, '.claude/settings.json').replace(/\\/g, '/');
  const r = runGuard(root, 'claude', { tool_name: 'Edit', tool_input: { file_path: file } });
  assert.equal(r.code, 0);
  const out = JSON.parse(r.stdout);
  assert.equal(out.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(out.hookSpecificOutput.permissionDecisionReason, /protected by treewarden\.json/);
});

test('claude guard anchors relative to repo when cwd is a subdirectory', () => {
  const root = setupRepo('claude');
  const r = runGuard(root, 'claude', {
    tool_name: 'Write',
    cwd: join(root, 'src'),
    tool_input: { file_path: join(root, 'stray.js') },
  });
  assert.equal(r.code, 0);
  const out = JSON.parse(r.stdout);
  assert.equal(out.hookSpecificOutput.permissionDecision, 'deny');
});

test('claude guard denies cross-module relative import in written content', () => {
  const root = setupRepo('claude');
  const r = runGuard(root, 'claude', {
    tool_name: 'Write',
    tool_input: {
      file_path: join(root, 'src/modules/auth/a.js'),
      content: "import { x } from '../billing/b.js';\n",
    },
  });
  assert.equal(r.code, 0);
  const out = JSON.parse(r.stdout);
  assert.equal(out.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(out.hookSpecificOutput.permissionDecisionReason, /must not import each other/);
});

test('cursor guard outputs permission allow/deny per Cursor hook schema', () => {
  const root = setupRepo('cursor');
  let r = runGuard(root, 'cursor', {
    tool_name: 'Write',
    tool_input: { file_path: join(root, 'stray.js') },
  });
  assert.equal(r.code, 0, r.stderr);
  let out = JSON.parse(r.stdout);
  assert.equal(out.permission, 'deny');
  assert.match(out.agent_message, /not in the allowed layout/);

  r = runGuard(root, 'cursor', {
    tool_name: 'Write',
    tool_input: { file_path: join(root, 'src/app.js') },
  });
  assert.equal(r.code, 0, r.stderr);
  out = JSON.parse(r.stdout);
  assert.equal(out.permission, 'allow');
});

test('guard fails closed on malformed stdin JSON (exit 2)', () => {
  const root = setupRepo('claude');
  const script = join(root, '.claude/hooks/treewarden-guard.mjs');
  const res = spawnSync(process.execPath, [script, '--agent=claude'], {
    cwd: root,
    input: 'not json',
    encoding: 'utf8',
  });
  assert.equal(res.status, 2);
  assert.match(res.stderr, /guard failed/);
  assert.equal(res.stdout, '');
});

test('guard honors exceptions scoped by rule', () => {
  const root = setupRepo('claude');
  writeFileSync(
    join(root, 'treewarden.json'),
    JSON.stringify({
      version: 1,
      preset: 'ts-lib',
      language: 'js',
      agents: ['claude'],
      exceptions: [{ path: 'stray.js', rule: 'layout', reason: 'legacy', owner: 'team' }],
    })
  );
  assert.equal(run(['sync'], { cwd: root, log: () => {} }), 0);
  const r = runGuard(root, 'claude', { tool_name: 'Write', tool_input: { file_path: join(root, 'stray.js') } });
  assert.equal(r.code, 0);
  assert.equal(r.stdout, '');
});
