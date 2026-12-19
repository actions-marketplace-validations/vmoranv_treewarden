import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { run } from '../src/cli.mjs';
import { compileGlob } from '../src/core/util.mjs';
import { normalizePolicy } from '../src/core/policy.mjs';
import { boundaryViolations, layoutViolations } from '../src/core/scan.mjs';

function tmpRepo() {
  return mkdtempSync(join(tmpdir(), 'tw-test-'));
}
function put(root, rel, content = '') {
  const abs = join(root, rel);
  mkdirSync(join(abs, '..'), { recursive: true });
  writeFileSync(abs, content);
}
function cli(root, argv) {
  const lines = [];
  const code = run(argv, { cwd: root, log: (s) => lines.push(s) });
  return { code, out: lines.join('\n') };
}

test('glob semantics: * is one segment, ** crosses directories', () => {
  assert.equal(compileGlob('src/*').test('src/a.js'), true);
  assert.equal(compileGlob('src/*').test('src/a/b.js'), false);
  assert.equal(compileGlob('src/**').test('src/a/b/c.js'), true);
  assert.equal(compileGlob('**/*.test.mjs').test('test/core.test.mjs'), true);
  assert.equal(compileGlob('**/*.test.mjs').test('a.test.mjs'), true);
  assert.equal(compileGlob('*.md').test('README.md'), true);
  assert.equal(compileGlob('*.md').test('docs/README.md'), false);
});

test('policy validation rejects unknown keys and unaudited exceptions', () => {
  assert.throws(() => normalizePolicy({ version: 1, bogus: true }), /unknown key/);
  assert.throws(
    () => normalizePolicy({ version: 1, exceptions: [{ path: 'x', reason: 'r' }] }),
    /requires non-empty "owner"/
  );
  assert.throws(() => normalizePolicy({ version: 1, ratchet: { baseline: '' } }), /non-empty/);
  const p = normalizePolicy({ version: 1, preset: 'ts-lib', language: 'auto', agents: 'auto' }, { language: 'ts', agents: ['claude'] });
  assert.ok(p.layout.allow.includes('src/**'));
  assert.equal(p.modules.isolated, true);
});

test('layout scanner flags stray root files and honors allow/deny/ignore', () => {
  const policy = normalizePolicy({
    version: 1,
    preset: 'ts-lib',
    language: 'auto',
    agents: 'auto',
    layout: { allow: ['src/**', 'README.md'], deny: ['src/internal/**'], ignore: ['node_modules/**'] },
  });
  const v = layoutViolations('/repo', policy, [
    'README.md',
    'src/app.js',
    'src/internal/x.js',
    'stray.js',
    'node_modules/pkg/index.js',
  ]);
  assert.deepEqual(
    v.map((x) => [x.rule, x.file]),
    [
      ['layout/deny', 'src/internal/x.js'],
      ['layout/unlisted', 'stray.js'],
    ]
  );
});

test('boundary scanner flags relative cross-module imports but not same-module or packages', () => {
  const root = tmpRepo();
  put(root, 'src/modules/auth/a.js', "import { x } from '../billing/b.js';\n");
  put(root, 'src/modules/billing/b.js', "import { y } from './c.js';\nimport fs from 'node:fs';\n");
  const policy = normalizePolicy({ version: 1, preset: 'ts-lib', language: 'auto', agents: 'auto' });
  const v = boundaryViolations(root, policy, ['src/modules/auth/a.js', 'src/modules/billing/b.js']);
  assert.equal(v.length, 1);
  assert.equal(v[0].rule, 'modules/cross-module');
  assert.match(v[0].detail, /auth.*billing/);
});

test('init creates policy and synced files; check passes; drift fails; sync repairs', () => {
  const root = tmpRepo();
  put(root, 'package.json', JSON.stringify({ devDependencies: { typescript: '^5' } }));
  put(root, 'src/index.ts', 'export const x = 1;\n');
  put(root, 'tsconfig.json', '{}');
  const init = cli(root, ['init']);
  assert.equal(init.code, 0, init.out);
  assert.equal(existsSync(join(root, 'treewarden.json')), true);
  assert.equal(existsSync(join(root, '.claude/hooks/treewarden-guard.mjs')), true);
  assert.equal(existsSync(join(root, '.github/workflows/treewarden.yml')), true);
  assert.equal(existsSync(join(root, 'AGENTS.md')), true);
  const policy = JSON.parse(readFileSync(join(root, 'treewarden.json'), 'utf8'));
  assert.equal(policy.preset, 'ts-lib');

  let res = cli(root, ['check']);
  assert.equal(res.code, 0, res.out);
  assert.match(res.out, /check: OK/);

  // drift: hand-edit the generated AGENTS.md block out of band
  const md = readFileSync(join(root, 'AGENTS.md'), 'utf8');
  writeFileSync(join(root, 'AGENTS.md'), md.replace('top-level stray files are rejected', 'top-level stray files are tolerated'));
  res = cli(root, ['check']);
  assert.equal(res.code, 1);
  assert.match(res.out, /AGENTS\.md \(out-of-date\)/);

  res = cli(root, ['sync']);
  assert.equal(res.code, 0);
  res = cli(root, ['check']);
  assert.equal(res.code, 0, res.out);
});

test('AGENTS.md block is merged with pre-existing content and preserved on sync', () => {
  const root = tmpRepo();
  put(root, 'AGENTS.md', '# Team notes\n\nKeep this line.\n');
  assert.equal(cli(root, ['init', '--preset', 'generic', '--language', 'generic', '--agent', 'claude']).code, 0);
  const md = readFileSync(join(root, 'AGENTS.md'), 'utf8');
  assert.match(md, /treewarden:begin/);
  assert.match(md, /Keep this line\./);
  assert.equal(cli(root, ['sync']).code, 0);
  assert.equal(readFileSync(join(root, 'AGENTS.md'), 'utf8'), md);
});

test('ratchet freezes legacy violations; new ones still fail', () => {
  const root = tmpRepo();
  put(root, 'stray-legacy.js', '');
  assert.equal(cli(root, ['init', '--preset', 'ts-lib', '--language', 'auto', '--agent', 'claude']).code, 0);
  let res = cli(root, ['check']);
  assert.equal(res.code, 1);
  assert.match(res.out, /stray-legacy\.js/);

  assert.equal(cli(root, ['ratchet', '--update']).code, 0);
  assert.equal(existsSync(join(root, '.treewarden/baseline.json')), true);
  res = cli(root, ['check']);
  assert.equal(res.code, 0, res.out);

  put(root, 'stray-new.js', '');
  res = cli(root, ['check']);
  assert.equal(res.code, 1);
  assert.match(res.out, /stray-new\.js/);
  assert.doesNotMatch(res.out, /stray-legacy\.js/);
});

test('audited exceptions are applied and listed by --audit', () => {
  const root = tmpRepo();
  put(root, 'stray.js', '');
  assert.equal(cli(root, ['init', '--preset', 'ts-lib', '--language', 'auto', '--agent', 'claude']).code, 0);
  const file = join(root, 'treewarden.json');
  const p = JSON.parse(readFileSync(file, 'utf8'));
  p.exceptions = [{ path: 'stray.js', rule: 'layout', reason: 'legacy shim', owner: 'team-web' }];
  writeFileSync(file, JSON.stringify(p, null, 2));
  assert.equal(cli(root, ['sync']).code, 0);
  const res = cli(root, ['check', '--audit']);
  assert.equal(res.code, 0, res.out);
  assert.match(res.out, /stray\.js \| team-web \| legacy shim/);
  assert.match(res.out, /Audited exceptions: 1/);
});

test('cursor agent generates hooks.json with failClosed preToolUse and guard', () => {
  const root = tmpRepo();
  put(root, 'package.json', '{}');
  put(root, 'src/a.js', '');
  assert.equal(cli(root, ['init', '--preset', 'ts-lib', '--language', 'auto', '--agent', 'cursor']).code, 0);
  const hooks = JSON.parse(readFileSync(join(root, '.cursor/hooks.json'), 'utf8'));
  assert.equal(hooks.version, 1);
  assert.equal(hooks.hooks.preToolUse[0].failClosed, true);
  assert.equal(existsSync(join(root, '.cursor/hooks/treewarden-guard.mjs')), true);
  assert.equal(existsSync(join(root, '.claude')), false);
});

test('sync preserves unrelated existing hooks in settings', () => {
  const root = tmpRepo();
  put(root, 'package.json', '{}');
  put(root, 'src/a.js', '');
  put(
    root,
    '.claude/settings.json',
    JSON.stringify({ permissions: { deny: ['Bash(rm -rf *)'] }, hooks: { PostToolUse: [] } }, null, 2)
  );
  assert.equal(cli(root, ['init', '--preset', 'ts-lib', '--language', 'auto', '--agent', 'claude']).code, 0);
  const settings = JSON.parse(readFileSync(join(root, '.claude/settings.json'), 'utf8'));
  assert.deepEqual(settings.permissions.deny, ['Bash(rm -rf *)']);
  assert.equal(settings.hooks.PreToolUse.length, 1);
  assert.equal(settings.hooks.PreToolUse[0].hooks[0].type, 'command');
  // idempotent: second sync adds no duplicate hook
  assert.equal(cli(root, ['sync']).code, 0);
  const again = JSON.parse(readFileSync(join(root, '.claude/settings.json'), 'utf8'));
  assert.equal(again.hooks.PreToolUse.length, 1);
});

test('audit scans nested repos and reports pass table; doctor reports missing files', () => {
  const root = tmpRepo();
  const a = join(root, 'repo-a');
  const b = join(root, 'repo-b');
  mkdirSync(a, { recursive: true });
  mkdirSync(b, { recursive: true });
  put(a, 'package.json', '{}');
  put(a, 'src/a.js', '');
  put(b, 'package.json', '{}');
  put(b, 'src/b.js', '');
  put(b, 'stray.js', '');
  assert.equal(cli(a, ['init']).code, 0);
  assert.equal(cli(b, ['init']).code, 0);
  assert.equal(cli(b, ['ratchet', '--update']).code, 0);
  const res = cli(root, ['audit', root, '--strict']);
  assert.equal(res.code, 0, res.out);
  assert.match(res.out, /audit: 2\/2 repos pass/);
  assert.match(res.out, /repo-b — new=0 frozen=1/);
});

test('doctor flags a missing baseline when ratchet is enabled', () => {
  const root = tmpRepo();
  put(root, 'package.json', '{}');
  put(root, 'src/a.js', '');
  assert.equal(cli(root, ['init']).code, 0);
  let res = cli(root, ['doctor']);
  assert.equal(res.code, 1);
  assert.match(res.out, /MISS \.treewarden\/baseline\.json/);
  assert.equal(cli(root, ['ratchet', '--update']).code, 0);
  res = cli(root, ['doctor']);
  assert.equal(res.code, 0, res.out);
});

test('unknown command exits 2 with an error message', () => {
  const root = tmpRepo();
  const res = cli(root, ['frobnicate']);
  assert.equal(res.code, 2);
  assert.match(res.out, /unknown command/);
});
