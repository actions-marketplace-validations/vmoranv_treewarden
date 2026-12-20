import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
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

test('claude guard denies cross-module relative imports in MultiEdit and NotebookEdit payloads', () => {
  const root = setupRepo('claude');
  const multi = runGuard(root, 'claude', {
    tool_name: 'MultiEdit',
    tool_input: {
      file_path: join(root, 'src/modules/auth/a.js'),
      edits: [{ old_string: '', new_string: "import { x } from '../billing/b.js';\n" }],
    },
  });
  assert.equal(multi.code, 0);
  assert.equal(JSON.parse(multi.stdout).hookSpecificOutput.permissionDecision, 'deny');
  const nb = runGuard(root, 'claude', {
    tool_name: 'NotebookEdit',
    tool_input: {
      notebook_path: join(root, 'src/modules/auth/a.ipynb'),
      new_source: "import { x } from '../billing/b.js';\n",
    },
  });
  assert.equal(nb.code, 0);
  assert.equal(JSON.parse(nb.stdout).hookSpecificOutput.permissionDecision, 'deny');
});

test('layout exception does not bypass module isolation; rule all does', () => {
  const root = setupRepo('claude');
  const file = join(root, 'treewarden.json');
  const p = JSON.parse(readFileSync(file, 'utf8'));
  p.exceptions = [{ path: 'src/modules/auth/**', rule: 'layout', reason: 'r', owner: 'o' }];
  writeFileSync(file, JSON.stringify(p));
  assert.equal(run(['sync'], { cwd: root, log: () => {} }), 0);
  const blocked = runGuard(root, 'claude', {
    tool_name: 'Write',
    tool_input: { file_path: join(root, 'src/modules/auth/a.js'), content: "import { x } from '../billing/b.js';\n" },
  });
  assert.equal(JSON.parse(blocked.stdout).hookSpecificOutput.permissionDecision, 'deny');
  p.exceptions = [{ path: 'src/modules/auth/**', rule: 'all', reason: 'r', owner: 'o' }];
  writeFileSync(file, JSON.stringify(p));
  assert.equal(run(['sync'], { cwd: root, log: () => {} }), 0);
  const allowed = runGuard(root, 'claude', {
    tool_name: 'Write',
    tool_input: { file_path: join(root, 'src/modules/auth/a.js'), content: "import { x } from '../billing/b.js';\n" },
  });
  assert.equal(allowed.stdout, '');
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
  const hooks = JSON.parse(readFileSync(join(root, '.cursor/hooks.json'), 'utf8'));
  assert.equal(hooks.hooks.preToolUse[0].matcher, '^(Write|Edit)$');
  assert.equal(hooks.hooks.preToolUse[0].failClosed, true);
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

test('guard denies cross-module imports through modules.aliases', () => {
  const root = setupRepo('claude');
  const file = join(root, 'treewarden.json');
  const p = JSON.parse(readFileSync(file, 'utf8'));
  p.modules.isolated = true;
  p.modules.aliases = { '@modules': 'src/modules' };
  writeFileSync(file, JSON.stringify(p));
  assert.equal(run(['sync'], { cwd: root, log: () => {} }), 0);

  const blocked = runGuard(root, 'claude', {
    tool_name: 'Write',
    tool_input: { file_path: join(root, 'src/modules/a/x.js'), content: 'import y from "@modules/b/y";\n' },
  });
  assert.equal(blocked.code, 0);
  let out = JSON.parse(blocked.stdout);
  assert.equal(out.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(out.hookSpecificOutput.permissionDecisionReason, /must not import each other/);

  const same = runGuard(root, 'claude', {
    tool_name: 'Write',
    tool_input: { file_path: join(root, 'src/modules/a/x.js'), content: 'import z from "@modules/a/z";\n' },
  });
  assert.equal(same.code, 0);
  assert.equal(same.stdout, '');

  const relative = runGuard(root, 'claude', {
    tool_name: 'Write',
    tool_input: { file_path: join(root, 'src/modules/a/x.js'), content: "import w from '../b/w';\n" },
  });
  assert.equal(relative.code, 0);
  out = JSON.parse(relative.stdout);
  assert.equal(out.hookSpecificOutput.permissionDecision, 'deny');
});

test('guard reads .gitignore from repo root at runtime (no sync needed) with negation', () => {
  const root = setupRepo('claude');
  // absent .gitignore: layout applies
  const absent = runGuard(root, 'claude', { tool_name: 'Write', tool_input: { file_path: join(root, 'stray.js'), content: '' } });
  assert.equal(JSON.parse(absent.stdout).hookSpecificOutput.permissionDecision, 'deny');
  // written AFTER sync: picked up without re-sync
  writeFileSync(join(root, '.gitignore'), 'node_modules/\n# comment\nlogs/\n*.tmp\nsecret.txt\n!keep.tmp\n');
  for (const rel of ['logs/x.txt', 'src/a.tmp', 'secret.txt']) {
    const r = runGuard(root, 'claude', { tool_name: 'Write', tool_input: { file_path: join(root, rel), content: '' } });
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stdout, '', `${rel} should be ignored by .gitignore`);
  }
  // root a.tmp ignored by *.tmp -> allowed; root keep.tmp re-included by !keep.tmp -> denied by layout
  const tmp = runGuard(root, 'claude', { tool_name: 'Write', tool_input: { file_path: join(root, 'a.tmp'), content: '' } });
  assert.equal(tmp.code, 0, tmp.stderr);
  assert.equal(tmp.stdout, '', 'root a.tmp should be ignored');
  const kept = runGuard(root, 'claude', { tool_name: 'Write', tool_input: { file_path: join(root, 'keep.tmp'), content: '' } });
  assert.equal(kept.code, 0, kept.stderr);
  assert.equal(JSON.parse(kept.stdout).hookSpecificOutput.permissionDecision, 'deny');
  // policy.layout.ignore still works
  const p = JSON.parse(readFileSync(join(root, 'treewarden.json'), 'utf8'));
  p.layout.ignore = [...(p.layout.ignore || []), 'generated/**'];
  writeFileSync(join(root, 'treewarden.json'), JSON.stringify(p));
  assert.equal(run(['sync'], { cwd: root, log: () => {} }), 0);
  const ig = runGuard(root, 'claude', { tool_name: 'Write', tool_input: { file_path: join(root, 'generated/a.js'), content: '' } });
  assert.equal(ig.code, 0, ig.stderr);
  assert.equal(ig.stdout, '');
  // not ignored, allowed layout -> allow
  const ok = runGuard(root, 'claude', { tool_name: 'Write', tool_input: { file_path: join(root, 'src/new.js'), content: '' } });
  assert.equal(ok.code, 0, ok.stderr);
  assert.equal(ok.stdout, '');
  // tracked/unignored stray still denied
  const deny = runGuard(root, 'claude', { tool_name: 'Write', tool_input: { file_path: join(root, 'stray.js'), content: '' } });
  assert.equal(JSON.parse(deny.stdout).hookSpecificOutput.permissionDecision, 'deny');
});

test('guard denies cross-module import via static template literal specifier', () => {
  const root = setupRepo('claude');
  const p = JSON.parse(readFileSync(join(root, 'treewarden.json'), 'utf8'));
  p.modules.isolated = true;
  p.modules.aliases = { '@modules': 'src/modules' };
  writeFileSync(join(root, 'treewarden.json'), JSON.stringify(p));
  assert.equal(run(['sync'], { cwd: root, log: () => {} }), 0);
  const r = runGuard(root, 'claude', {
    tool_name: 'Write',
    tool_input: { file_path: join(root, 'src/modules/a/x.js'), content: 'const m = await import(`@modules/b/x`);\n' },
  });
  assert.equal(r.code, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(out.hookSpecificOutput.permissionDecisionReason, /must not import each other/);
});

test('guard reads treewarden.json at runtime (policy edit without sync)', () => {
  const root = setupRepo('claude');
  // Before the edit, extra.js is a stray root file.
  const before = runGuard(root, 'claude', {
    tool_name: 'Write',
    tool_input: { file_path: join(root, 'extra.js'), content: '' },
  });
  assert.equal(JSON.parse(before.stdout).hookSpecificOutput.permissionDecision, 'deny');
  const p = JSON.parse(readFileSync(join(root, 'treewarden.json'), 'utf8'));
  p.layout.allow.push('extra.js');
  writeFileSync(join(root, 'treewarden.json'), JSON.stringify(p, null, 2));
  // No sync: the guard must pick up the new policy on the next call.
  const after = runGuard(root, 'claude', {
    tool_name: 'Write',
    tool_input: { file_path: join(root, 'extra.js'), content: '' },
  });
  assert.equal(after.code, 0, after.stderr);
  assert.equal(after.stdout, '');
});

test('guard enforces depth rules from treewarden.json rules', () => {
  const root = setupRepo('claude');
  const file = join(root, 'treewarden.json');
  const p = JSON.parse(readFileSync(file, 'utf8'));
  p.rules = [{ id: 'too-deep', type: 'depth', max: 3, scope: 'src/**' }];
  writeFileSync(file, JSON.stringify(p, null, 2));
  // no sync needed: guard reads runtime policy
  const deep = runGuard(root, 'claude', {
    tool_name: 'Write',
    tool_input: { file_path: join(root, 'src/a/b/c.js'), content: '' },
  });
  assert.equal(deep.code, 0, deep.stderr);
  const deepOut = JSON.parse(deep.stdout);
  assert.equal(deepOut.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(deepOut.hookSpecificOutput.permissionDecisionReason, /too-deep/);

  const shallow = runGuard(root, 'claude', {
    tool_name: 'Write',
    tool_input: { file_path: join(root, 'src/a/b.js'), content: '' },
  });
  assert.equal(shallow.code, 0, shallow.stderr);
  assert.equal(shallow.stdout, '');
});

test('guard enforces layer-dependency rules including alias imports', () => {
  const root = setupRepo('claude');
  const file = join(root, 'treewarden.json');
  const p = JSON.parse(readFileSync(file, 'utf8'));
  p.modules.aliases = { '@ui': 'src/ui', '@domain': 'src/domain' };
  p.rules = [
    {
      id: 'no-ui-depend-on-domain',
      type: 'layer-dependency',
      from: ['src/domain/**'],
      forbid: ['src/ui/**'],
    },
  ];
  writeFileSync(file, JSON.stringify(p, null, 2));

  const alias = runGuard(root, 'claude', {
    tool_name: 'Write',
    tool_input: {
      file_path: join(root, 'src/domain/a.js'),
      content: 'import { Button } from "@ui/button";\n',
    },
  });
  assert.equal(alias.code, 0, alias.stderr);
  const aliasOut = JSON.parse(alias.stdout);
  assert.equal(aliasOut.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(aliasOut.hookSpecificOutput.permissionDecisionReason, /no-ui-depend-on-domain/);

  const allowed = runGuard(root, 'claude', {
    tool_name: 'Write',
    tool_input: {
      file_path: join(root, 'src/domain/a.js'),
      content: 'import { x } from "./b.js";\nimport { y } from "@domain/y";\n',
    },
  });
  assert.equal(allowed.code, 0, allowed.stderr);
  assert.equal(allowed.stdout, '');
});

test('guard enforces naming (regex), allow-files and dir-depth from treewarden.json rules', () => {
  const root = setupRepo('claude');
  const file = join(root, 'treewarden.json');
  const p = JSON.parse(readFileSync(file, 'utf8'));
  p.rules = [
    { id: 'dir-name', type: 'naming', scope: 'src/**', dirPattern: '^[a-z0-9-]+$' },
    { id: 'only-ts', type: 'allow-files', scope: 'src/dom/**', allow: ['*.ts'], deny: ['*.tmp'] },
    { id: 'dd', type: 'dir-depth', scope: 'src/**', max: 3 },
  ];
  writeFileSync(file, JSON.stringify(p, null, 2));

  const badDir = runGuard(root, 'claude', {
    tool_name: 'Write',
    tool_input: { file_path: join(root, 'src/Bad_Dir/app.ts'), content: '' },
  });
  assert.equal(badDir.code, 0, badDir.stderr);
  assert.equal(JSON.parse(badDir.stdout).hookSpecificOutput.permissionDecision, 'deny');
  assert.match(JSON.parse(badDir.stdout).hookSpecificOutput.permissionDecisionReason, /dir-name/);

  const goodDir = runGuard(root, 'claude', {
    tool_name: 'Write',
    tool_input: { file_path: join(root, 'src/good-dir/app.ts'), content: '' },
  });
  assert.equal(goodDir.code, 0, goodDir.stderr);
  assert.equal(goodDir.stdout, '');

  const deniedFile = runGuard(root, 'claude', {
    tool_name: 'Write',
    tool_input: { file_path: join(root, 'src/dom/data.tmp'), content: '' },
  });
  assert.equal(JSON.parse(deniedFile.stdout).hookSpecificOutput.permissionDecision, 'deny');
  assert.match(JSON.parse(deniedFile.stdout).hookSpecificOutput.permissionDecisionReason, /only-ts/);

  const deep = runGuard(root, 'claude', {
    tool_name: 'Write',
    tool_input: { file_path: join(root, 'src/a/b/c/d/app.ts'), content: '' },
  });
  assert.equal(JSON.parse(deep.stdout).hookSpecificOutput.permissionDecision, 'deny');
  assert.match(JSON.parse(deep.stdout).hookSpecificOutput.permissionDecisionReason, /dd/);
});

test('guard with modules.isolated "public-api" allows @modules/<m> index and denies deep imports', () => {
  const root = setupRepo('claude');
  const file = join(root, 'treewarden.json');
  const p = JSON.parse(readFileSync(file, 'utf8'));
  p.modules.alias = undefined;
  p.modules.isolated = 'public-api';
  p.modules.aliases = { '@modules': 'src/modules' };
  writeFileSync(file, JSON.stringify(p, null, 2));
  mkdirSync(join(root, 'src/modules/a'), { recursive: true });
  mkdirSync(join(root, 'src/modules/b'), { recursive: true });

  const ok = runGuard(root, 'claude', {
    tool_name: 'Write',
    tool_input: {
      file_path: join(root, 'src/modules/a/x.ts'),
      content: "import { pub } from '@modules/b';\n",
    },
  });
  assert.equal(ok.code, 0, ok.stderr);
  assert.equal(ok.stdout, '');

  const deep = runGuard(root, 'claude', {
    tool_name: 'Write',
    tool_input: {
      file_path: join(root, 'src/modules/a/x.ts'),
      content: "import { deep } from '@modules/b/internal';\n",
    },
  });
  assert.equal(deep.code, 0, deep.stderr);
  const dOut = JSON.parse(deep.stdout);
  assert.equal(dOut.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(dOut.hookSpecificOutput.permissionDecisionReason, /public API/);
});
