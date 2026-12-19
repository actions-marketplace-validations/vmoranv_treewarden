import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { run } from '../src/cli.mjs';
import { compileGlob } from '../src/core/util.mjs';
import { normalizePolicy } from '../src/core/policy.mjs';
import { boundaryViolations, layoutViolations, ruleViolations } from '../src/core/scan.mjs';
import { driftEntries, guardSource, expectedOutputs } from '../src/core/generate.mjs';
import * as generate from '../src/core/generate.mjs';
import { loadBaseline, saveBaseline } from '../src/core/ratchet.mjs';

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
  assert.throws(() => normalizePolicy({ version: 2 }), /version must be 1/);
  assert.throws(() => normalizePolicy({ version: 1, layout: { allow: ['a'], extra: 1 } }), /unknown key "layout\.extra"/);
  assert.throws(() => normalizePolicy({ version: 1, modules: { root: '../outside' } }), /stay inside the repo root/);
  assert.throws(() => normalizePolicy({ version: 1, modules: { root: '/abs' } }), /relative to the repo root/);
  assert.throws(() => normalizePolicy({ version: 1, ratchet: { enabled: 'no' } }), /must be a boolean/);
  assert.throws(() => normalizePolicy({ version: 1, agents: [] }), /must not be empty/);
  assert.throws(() => normalizePolicy({ version: 1, agents: ['claude', 'claude'] }), /duplicates/);
  assert.throws(() => normalizePolicy({ version: 1, language: 'rust' }), /language must be one of/);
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

test('AGENTS.md notes above the generated block survive sync', () => {
  const root = tmpRepo();
  put(root, 'package.json', '{}');
  put(root, 'src/a.js', '');
  assert.equal(cli(root, ['init', '--preset', 'ts-lib', '--language', 'js', '--agent', 'claude']).code, 0);
  const md = readFileSync(join(root, 'AGENTS.md'), 'utf8');
  writeFileSync(join(root, 'AGENTS.md'), '# Above\n\n' + md + '\n## Below\n\nKeep.\n');
  assert.equal(cli(root, ['sync']).code, 0);
  const after = readFileSync(join(root, 'AGENTS.md'), 'utf8');
  assert.match(after, /# Above/);
  assert.match(after, /Keep\./);
  assert.equal(after.indexOf('# Above') < after.indexOf('treewarden:begin'), true);
  assert.equal(after.indexOf('treewarden:end') < after.indexOf('Keep.'), true);
});

test('guard source does not embed policy data (guard reads treewarden.json at runtime)', () => {
  const policy = normalizePolicy({
    version: 1,
    preset: 'ts-lib',
    language: 'js',
    agents: ['claude'],
    exceptions: [{ path: 'x.js', rule: 'layout', reason: 'uses $& and $1', owner: 'team' }],
  });
  const src = guardSource(policy);
  assert.equal(src, guardSource(policy));
  assert.equal(src.includes('uses $& and $1'), false);
  assert.equal(src.includes('/*__TREEWARDEN_POLICY__*/'), false);
});

test('dependency-cruiser config uses modules.root without duplicating src and honors isolated:false', () => {
  const root = tmpRepo();
  const iso = normalizePolicy({ version: 1, preset: 'ts-lib', language: 'ts', agents: ['claude'], integrations: { dependencyCruiser: true } });
  const out = expectedOutputs(root, iso).find((o) => o.file === '.dependency-cruiser.cjs').apply(root);
  assert.match(out, /'\^src\/modules\/\(/);
  assert.doesNotMatch(out, /src\/src\/modules/);
  assert.match(out, /pathNot: '\^src\/modules\/\$1\/'/);
  const notIso = normalizePolicy({ version: 1, preset: 'ts-lib', language: 'ts', agents: ['claude'], modules: { isolated: false }, integrations: { dependencyCruiser: true } });
  const out2 = expectedOutputs(root, notIso).find((o) => o.file === '.dependency-cruiser.cjs').apply(root);
  assert.match(out2, /forbidden: \[\],/);
});

test('ratchet --update is shrink-only once a baseline exists', () => {
  const root = tmpRepo();
  put(root, 'stray-legacy.js', '');
  assert.equal(cli(root, ['init', '--preset', 'ts-lib', '--language', 'auto', '--agent', 'claude']).code, 0);
  assert.equal(cli(root, ['ratchet', '--update']).code, 0);
  put(root, 'stray-new.js', '');
  const res = cli(root, ['ratchet', '--update']);
  assert.equal(res.code, 0);
  assert.match(res.out, /shrink-only: 1 new violation\(s\) not frozen/);
  const baseline = JSON.parse(readFileSync(join(root, '.treewarden/baseline.json'), 'utf8'));
  assert.equal(baseline.frozen.some((k) => k.includes('stray-new.js')), false);
  assert.equal(cli(root, ['ratchet', '--update', '--full']).code, 0);
  const baseline2 = JSON.parse(readFileSync(join(root, '.treewarden/baseline.json'), 'utf8'));
  assert.equal(baseline2.frozen.some((k) => k.includes('stray-new.js')), true);
});

test('ratchet --update --full regenerates an old v1 baseline', () => {
  const root = tmpRepo();
  put(root, 'stray-legacy.js', '');
  assert.equal(cli(root, ['init', '--preset', 'ts-lib', '--language', 'auto', '--agent', 'claude']).code, 0);
  put(root, '.treewarden/baseline.json', JSON.stringify({ version: 1, frozen: [] }));
  assert.equal(cli(root, ['check']).code, 2);
  let res = cli(root, ['ratchet', '--update']);
  assert.equal(res.code, 2);
  res = cli(root, ['ratchet', '--update', '--full']);
  assert.equal(res.code, 0, res.out);
  const baseline = JSON.parse(readFileSync(join(root, '.treewarden/baseline.json'), 'utf8'));
  assert.equal(baseline.version, 2);
  assert.equal(baseline.frozen.some((k) => k.includes('stray-legacy.js')), true);
  assert.equal(cli(root, ['check']).code, 0);
});

test('doctor flags missing guard script and drift on hook metadata', () => {
  const root = tmpRepo();
  put(root, 'package.json', '{}');
  put(root, 'src/a.js', '');
  assert.equal(cli(root, ['init']).code, 0);
  assert.equal(cli(root, ['ratchet', '--update']).code, 0);
  const settingsFile = join(root, '.claude/settings.json');
  const settings = JSON.parse(readFileSync(settingsFile, 'utf8'));
  settings.hooks.PreToolUse[0].hooks[0].onFailure = 'continue';
  writeFileSync(settingsFile, JSON.stringify(settings, null, 2));
  let res = cli(root, ['doctor']);
  assert.equal(res.code, 1);
  assert.match(res.out, /onFailure/);
  res = cli(root, ['sync']);
  assert.equal(res.code, 0);
  assert.equal(cli(root, ['doctor']).code, 0);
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

test('doctor treats an absent baseline as ok on a clean repo and warns when violations exist', () => {
  const root = tmpRepo();
  put(root, 'package.json', '{}');
  put(root, 'src/a.js', '');
  assert.equal(cli(root, ['init']).code, 0);
  let res = cli(root, ['doctor']);
  assert.equal(res.code, 0, res.out);
  assert.match(res.out, /ok\s+\.treewarden\/baseline\.json \(not created; no violations\)/);
  assert.doesNotMatch(res.out, /MISS \.treewarden\/baseline\.json/);
  put(root, 'stray.js', '');
  res = cli(root, ['doctor']);
  assert.equal(res.code, 0, res.out);
  assert.match(res.out, /warn \.treewarden\/baseline\.json \(not created; 1 violations — run treewarden ratchet --update\)/);
  assert.equal(cli(root, ['ratchet', '--update']).code, 0);
  res = cli(root, ['doctor']);
  assert.equal(res.code, 0, res.out);
  assert.match(res.out, /^ok\s+\.treewarden\/baseline\.json$/m);
  assert.doesNotMatch(res.out, /not created|MISS/);
});

test('doctor MISSes an existing but invalid baseline', () => {
  const root = tmpRepo();
  put(root, 'package.json', '{}');
  put(root, 'src/a.js', '');
  assert.equal(cli(root, ['init']).code, 0);
  put(root, '.treewarden/baseline.json', '{ not json');
  let res = cli(root, ['doctor']);
  assert.equal(res.code, 1, res.out);
  assert.match(res.out, /MISS invalid baseline \.treewarden\/baseline\.json/);
  put(root, '.treewarden/baseline.json', JSON.stringify({ version: 2, frozen: [42] }));
  res = cli(root, ['doctor']);
  assert.equal(res.code, 1, res.out);
  assert.match(res.out, /MISS invalid baseline \.treewarden\/baseline\.json/);
});

test('loadBaseline rejects version 1 baselines; saveBaseline writes version 2 keys with line', () => {
  const root = tmpRepo();
  const policy = normalizePolicy({ version: 1, preset: 'ts-lib', language: 'js', agents: ['claude'] });
  put(root, '.treewarden/baseline.json', JSON.stringify({ version: 1, frozen: [] }));
  assert.throws(() => loadBaseline(root, policy), /version 2/);
  saveBaseline(root, policy, [
    { rule: 'layout', file: 'a.js', line: 3, detail: 'd' },
    { rule: 'layout', file: 'b.js' },
  ]);
  const saved = JSON.parse(readFileSync(join(root, '.treewarden/baseline.json'), 'utf8'));
  assert.equal(saved.version, 2);
  assert.deepEqual(saved.frozen, ['layout|a.js|3|d', 'layout|b.js|0|']);
});

test('unknown command exits 2 with an error message', () => {
  const root = tmpRepo();
  const res = cli(root, ['frobnicate']);
  assert.equal(res.code, 2);
  assert.match(res.out, /unknown command/);
});

test('boundary scanner resolves modules.aliases and flags cross-alias imports only', () => {
  const root = tmpRepo();
  put(root, 'src/modules/auth/a.js', "import { x } from '@modules/billing/b.js';\n");
  put(root, 'src/modules/billing/b.js', "import { x } from '@modules/auth/a.js';\n");
  put(root, 'src/modules/auth/same.js', "import { y } from '@modules/auth/util.js';\n");
  put(root, 'src/modules/auth/util.js', 'export const y = 1;\n');
  put(root, 'src/modules/auth/core.js', "import { c } from '@core/thing.js';\n");
  const policy = normalizePolicy({
    version: 1,
    preset: 'ts-lib',
    language: 'js',
    agents: ['claude'],
    modules: { root: 'src/modules', isolated: true, aliases: { '@modules': 'src/modules', '@core': 'src/core' } },
  });
  const v = boundaryViolations(root, policy, [
    'src/modules/auth/a.js',
    'src/modules/billing/b.js',
    'src/modules/auth/same.js',
    'src/modules/auth/util.js',
    'src/modules/auth/core.js',
  ]);
  assert.deepEqual(
    v.map((x) => [x.rule, x.file]),
    [
      ['modules/cross-module', 'src/modules/auth/a.js'],
      ['modules/cross-module', 'src/modules/billing/b.js'],
    ]
  );
  assert.match(v[0].detail, /@modules\/billing\/b\.js/);
  assert.match(v[1].detail, /billing.*auth/);
});

test('normalizePolicy validates modules.aliases and normalizes values', () => {
  assert.throws(() => normalizePolicy({ version: 1, modules: { aliases: 'nope' } }), /modules\.aliases must be an object/);
  assert.throws(() => normalizePolicy({ version: 1, modules: { aliases: ['a'] } }), /modules\.aliases must be an object/);
  assert.throws(() => normalizePolicy({ version: 1, modules: { aliases: { '@a': '/abs' } } }), /modules\.alias|modules\.aliases\.@a/);
  assert.throws(() => normalizePolicy({ version: 1, modules: { aliases: { '@a': '../out' } } }), /modules\.aliases\.@a/);
  assert.throws(() => normalizePolicy({ version: 1, modules: { aliases: { '': 'src/modules' } } }), /modules\.aliases keys must be non-empty/);
  assert.throws(
    () => normalizePolicy({ version: 1, modules: { aliases: { '@a/': 'src/a', '@a': 'src/b' } } }),
    /duplicate alias/
  );
  const policy = normalizePolicy({
    version: 1,
    preset: 'ts-lib',
    language: 'js',
    agents: ['claude'],
    modules: { aliases: { '@modules/': 'src/modules', '@core': './src/core' } },
  });
  assert.deepEqual(policy.modules.aliases, { '@core': 'src/core', '@modules': 'src/modules' });
  const defaultPolicy = normalizePolicy({ version: 1, preset: 'ts-lib', language: 'js', agents: ['claude'] });
  assert.deepEqual(defaultPolicy.modules.aliases, {});
});

test('workflow generation pins version tags from integrations.ci.actionPins and honors enabled:false', () => {
  const pinned = normalizePolicy({
    version: 1,
    preset: 'ts-lib',
    language: 'js',
    agents: ['claude'],
    integrations: { ci: { enabled: true, actionPins: { 'actions/checkout': 'v7', 'actions/setup-node': 'v5.0.1', 'vmoranv/treewarden': 'v1' } } },
  });
  const root = tmpRepo();
  const outputs = expectedOutputs(root, pinned);
  const wf = outputs.find((o) => o.file === '.github/workflows/treewarden.yml');
  assert.ok(wf);
  const yaml = wf.apply(root);
  assert.match(yaml, /uses: actions\/checkout@v7\n/);
  assert.match(yaml, /uses: actions\/setup-node@v5\.0\.1\n/);
  assert.match(yaml, /uses: vmoranv\/treewarden@v1\n/);
  assert.doesNotMatch(yaml, /# v/);

  const disabled = normalizePolicy({
    version: 1,
    preset: 'ts-lib',
    language: 'js',
    agents: ['claude'],
    integrations: { ci: { enabled: false } },
  });
  assert.equal(expectedOutputs(root, disabled).some((o) => o.file === '.github/workflows/treewarden.yml'), false);
  assert.equal(disabled.integrations.ci, false);

  // boolean ci true keeps default refs
  const plain = normalizePolicy({ version: 1, preset: 'ts-lib', language: 'js', agents: ['claude'] });
  const plainYaml = expectedOutputs(root, plain).find((o) => o.file === '.github/workflows/treewarden.yml').apply(root);
  assert.match(plainYaml, /uses: actions\/checkout@v5/);
  assert.match(plainYaml, /uses: vmoranv\/treewarden@v1/);
});

test('actionPins accept version tag strings only; SHA pins and objects are rejected', () => {
  const badPin = (value) => () =>
    normalizePolicy({
      version: 1,
      preset: 'ts-lib',
      language: 'js',
      agents: ['claude'],
      integrations: { ci: { actionPins: { 'actions/checkout': value } } },
    });
  assert.throws(badPin(''), /must be a non-empty version tag string/);
  assert.throws(badPin('  '), /must be a non-empty version tag string/);
  assert.throws(badPin('v7 x'), /whitespace/);
  assert.throws(badPin('v7#x'), /whitespace/);
  assert.throws(badPin('a'.repeat(40)), /not a commit SHA/);
  assert.throws(badPin('main'), /must be a version tag like/);
  assert.throws(badPin(5), /must be a version tag string/);
  assert.throws(badPin({ ref: 'v5' }), /must be a version tag string/);
  assert.throws(badPin({ sha: 'a'.repeat(40) }), /must be a version tag string/);
});

test('boundary scanner flags cross-module imports through static template literals', () => {
  const root = tmpRepo();
  put(root, 'src/modules/auth/a.js', 'const b = await import(`@modules/billing/b.js`);\n');
  put(root, 'src/modules/billing/b.js', 'const a = await import(`@modules/auth/a.js`);\n');
  put(root, 'src/modules/auth/dyn.js', 'const x = await import(`./${name}.js`);\n');
  put(root, 'src/modules/auth/same.js', 'const y = await import(`@modules/auth/util.js`);\n');
  const policy = normalizePolicy({
    version: 1,
    preset: 'ts-lib',
    language: 'js',
    agents: ['claude'],
    modules: { root: 'src/modules', isolated: true, aliases: { '@modules': 'src/modules' } },
  });
  const v = boundaryViolations(root, policy, [
    'src/modules/auth/a.js',
    'src/modules/billing/b.js',
    'src/modules/auth/dyn.js',
    'src/modules/auth/same.js',
  ]);
  assert.deepEqual(
    v.map((x) => [x.rule, x.file]),
    [
      ['modules/cross-module', 'src/modules/auth/a.js'],
      ['modules/cross-module', 'src/modules/billing/b.js'],
    ]
  );
});

test('guardSource does not embed .gitignore; guard reads it at runtime', () => {
  const root = tmpRepo();
  put(root, '.gitignore', '# c\n\nlogs/\n*.tmp\nsecret.txt\n/root.txt\n!keep.tmp\n');
  const policy = normalizePolicy({ version: 1, preset: 'ts-lib', language: 'js', agents: ['claude'] });
  const src = guardSource(policy, root);
  // The guard template itself may mention .gitignore (it reads the file at runtime);
  // what must not happen is embedding the repo's patterns into the generated guard.
  assert.equal(src.includes('/*__TREEWARDEN_POLICY__*/'), false);
  assert.equal(src.includes('"*.tmp"'), false);
  assert.equal(src.includes('"logs/**"'), false);
  assert.equal(src.includes('"keep.tmp"'), false);
  assert.equal('gitignoreGlobs' in generate, false);
});
test('AGENTS.md block lists only applicable generated files', () => {
  const root = tmpRepo();
  const policy = normalizePolicy(
    { version: 1, preset: 'ts-lib', language: 'js', agents: ['cursor'], integrations: { ci: false } },
    { language: 'js', agents: ['cursor'] }
  );
  const block = expectedOutputs(root, policy).find((o) => o.file === 'AGENTS.md').apply(root);
  const generatedLine = block.split('\n').find((l) => l.includes('Do not edit generated files'));
  assert.match(generatedLine, /\.cursor\/\*\*/);
  assert.match(generatedLine, /this block/);
  assert.doesNotMatch(generatedLine, /\.claude\/\*\*/);
  assert.doesNotMatch(generatedLine, /\.github\/workflows\/treewarden\.yml/);
  assert.doesNotMatch(generatedLine, /\.dependency-cruiser\.cjs/);
  const full = normalizePolicy({
    version: 1,
    preset: 'ts-lib',
    language: 'js',
    agents: ['claude', 'cursor'],
    integrations: { ci: true, dependencyCruiser: true },
  });
  const fullRoot = tmpRepo();
  const fullBlock = expectedOutputs(fullRoot, full).find((o) => o.file === 'AGENTS.md').apply(fullRoot);
  const fullLine = fullBlock.split('\n').find((l) => l.includes('Do not edit generated files'));
  for (const p of ['`.claude/**`', '`.cursor/**`', '`.github/workflows/treewarden.yml`', '`.dependency-cruiser.cjs`', 'this block']) {
    assert.equal(fullLine.includes(p), true, `expected ${p} in generated-files line`);
  }
  // claude-only policy does not mention .cursor or dependency-cruiser
  const claudeOnly = normalizePolicy({ version: 1, preset: 'ts-lib', language: 'js', agents: ['claude'], integrations: { ci: false } });
  const claudeRoot = tmpRepo();
  const claudeBlock = expectedOutputs(claudeRoot, claudeOnly).find((o) => o.file === 'AGENTS.md').apply(claudeRoot);
  const claudeLine = claudeBlock.split('\n').find((l) => l.includes('Do not edit generated files'));
  assert.match(claudeLine, /\.claude\/\*\*/);
  assert.doesNotMatch(claudeLine, /\.cursor\/\*\*/);
  assert.doesNotMatch(claudeLine, /\.dependency-cruiser\.cjs/);
});

test('rules policy validation rejects bad rule shapes, unknown keys and duplicate ids', () => {
  const base = { version: 1, preset: 'ts-lib', language: 'js', agents: ['claude'] };
  assert.throws(() => normalizePolicy({ ...base, rules: 'nope' }), /rules must be an array/);
  assert.throws(
    () => normalizePolicy({ ...base, rules: [{ id: 'x', type: 'bogus' }] }),
    /rules\[0\]\.type must be one of/
  );
  assert.throws(
    () => normalizePolicy({ ...base, rules: [{ id: 'd', type: 'depth', max: 3, extra: true }] }),
    /unknown key "rules\[0\]\.extra"/
  );
  assert.throws(
    () => normalizePolicy({ ...base, rules: [{ id: 'd', type: 'layer-dependency', from: ['a/**'], forbid: ['b/**'], scope: 'x' }] }),
    /unknown key "rules\[0\]\.scope"/
  );
  assert.throws(
    () => normalizePolicy({ ...base, rules: [{ id: 'd', type: 'depth', max: 0 }] }),
    /rules\[0\]\.max must be an integer >= 1/
  );
  assert.throws(
    () => normalizePolicy({ ...base, rules: [{ id: 'd', type: 'depth', max: 2.5 }] }),
    /rules\[0\]\.max must be an integer >= 1/
  );
  assert.throws(
    () => normalizePolicy({ ...base, rules: [{ id: 'd', type: 'depth', max: 2, scope: '' }] }),
    /scope must be a non-empty glob/
  );
  assert.throws(
    () => normalizePolicy({
      ...base,
      rules: [
        { id: 'dup', type: 'depth', max: 2 },
        { id: 'dup', type: 'depth', max: 3 },
      ],
    }),
    /duplicate rule id "dup"/
  );
  assert.throws(
    () => normalizePolicy({ ...base, rules: [{ id: 'x', type: 'require-files', dirs: 'src/**', require: [] }] }),
    /require must be a non-empty array/
  );
  assert.throws(
    () => normalizePolicy({ ...base, rules: [{ id: '', type: 'depth', max: 2 }] }),
    /rules\[0\]\.id must be a non-empty string/
  );
  assert.throws(
    () => normalizePolicy({ ...base, exceptions: [{ path: 'a', rule: 'rules/', reason: 'r', owner: 'o' }] }),
    /exceptions\[0\]\.rule must be/
  );
  const ok = normalizePolicy({
    ...base,
    rules: [
      { id: 'depth', type: 'depth', max: 4 },
      { id: 'layers', type: 'layer-dependency', from: ['src/ui/**'], forbid: ['src/db/**'] },
      { id: 'contract', type: 'require-files', dirs: 'src/*', require: ['index.ts'], exclude: ['src/shared'] },
    ],
    exceptions: [
      { path: 'src/ui/legacy/**', rule: 'rules/layers', reason: 'legacy', owner: 'team' },
      { path: 'src/ui/all/**', rule: 'rules', reason: 'batch', owner: 'team' },
    ],
  });
  assert.equal(ok.rules.length, 3);
  assert.equal(ok.rules[0].scope, '**');
  assert.deepEqual(ok.rules[2].exclude, ['src/shared']);
});

test('ruleViolations depth flags files deeper than max; passes within limit', () => {
  const policy = normalizePolicy({
    version: 1,
    preset: 'ts-lib',
    language: 'js',
    agents: ['claude'],
    rules: [{ id: 'shallow', type: 'depth', max: 2, scope: 'src/**' }],
  });
  const pass = ruleViolations('/repo', policy, ['src/a.js']);
  assert.deepEqual(pass, []);
  const fail = ruleViolations('/repo', policy, ['src/a/b.js', 'src/a/b/c.js', 'docs/a/b/c.js']);
  assert.deepEqual(
    fail.map((v) => [v.rule, v.file]),
    [
      ['rules/shallow', 'src/a/b.js'],
      ['rules/shallow', 'src/a/b/c.js'],
    ]
  );
  assert.equal(fail[0].detail, 'path depth 3 exceeds max 2');
  assert.equal(fail[1].detail, 'path depth 4 exceeds max 2');
});

test('ruleViolations layer-dependency resolves alias and relative imports; forbids targets, allows others', () => {
  const root = tmpRepo();
  put(root, 'src/ui/button.ts', "import { db } from '@db/client';\nimport { rel } from '../db/query';\nimport { ok } from '@lib/util';\n");
  put(root, 'src/db/query.ts', 'export const db = 1;\n');
  put(root, 'src/db/client.ts', 'export const db = 2;\n');
  put(root, 'src/lib/util.ts', 'export const ok = 1;\n');
  const policy = normalizePolicy({
    version: 1,
    preset: 'ts-lib',
    language: 'ts',
    agents: ['claude'],
    modules: { aliases: { '@db': 'src/db', '@lib': 'src/lib' } },
    rules: [{ id: 'ui-no-db', type: 'layer-dependency', from: ['src/ui/**'], forbid: ['src/db/**'] }],
  });
  const v = ruleViolations(root, policy, [
    'src/ui/button.ts',
    'src/db/query.ts',
    'src/db/client.ts',
    'src/lib/util.ts',
  ]);
  assert.deepEqual(
    v.map((x) => [x.rule, x.file, x.line]),
    [
      ['rules/ui-no-db', 'src/ui/button.ts', 1],
      ['rules/ui-no-db', 'src/ui/button.ts', 2],
    ]
  );
  assert.match(v[0].detail, /@db\/client/);
  assert.match(v[0].detail, /src\/db\/\*\*/);
  assert.match(v[1].detail, /\.\.\/db\/query/);
});

test('ruleViolations require-files flags missing contracts and honors exclude', () => {
  const root = tmpRepo();
  put(root, 'src/domains/auth/index.ts', '');
  put(root, 'src/domains/auth/manifest.ts', '');
  put(root, 'src/domains/billing/index.ts', '');
  put(root, 'src/domains/shared/a.ts', '');
  const policy = normalizePolicy({
    version: 1,
    preset: 'ts-lib',
    language: 'ts',
    agents: ['claude'],
    rules: [
      {
        id: 'domain-contract',
        type: 'require-files',
        dirs: 'src/domains/*',
        require: ['index.ts', 'manifest.ts'],
        exclude: ['src/domains/shared'],
      },
    ],
  });
  const v = ruleViolations(root, policy, [
    'src/domains/auth/index.ts',
    'src/domains/auth/manifest.ts',
    'src/domains/billing/index.ts',
    'src/domains/shared/a.ts',
  ]);
  assert.equal(v.length, 1);
  assert.equal(v[0].rule, 'rules/domain-contract');
  assert.equal(v[0].file, 'src/domains/billing/manifest.ts');
  assert.equal(v[0].detail, 'required file "manifest.ts" missing in src/domains/billing');
});

test('CLI check reports rules/<id> violations and ratchet freezes them', () => {
  const root = tmpRepo();
  put(root, 'package.json', '{}');
  put(root, 'src/a/b/c/deep.js', '');
  put(root, 'src/ok.js', '');
  assert.equal(cli(root, ['init', '--preset', 'ts-lib', '--language', 'auto', '--agent', 'claude']).code, 0);
  const file = join(root, 'treewarden.json');
  const p = JSON.parse(readFileSync(file, 'utf8'));
  p.rules = [{ id: 'depth-cap', type: 'depth', max: 3, scope: 'src/**' }];
  writeFileSync(file, JSON.stringify(p, null, 2));
  assert.equal(cli(root, ['sync']).code, 0);

  let res = cli(root, ['check']);
  assert.equal(res.code, 1, res.out);
  assert.match(res.out, /\[rules\/depth-cap\] src\/a\/b\/c\/deep\.js — path depth 5 exceeds max 3/);

  assert.equal(cli(root, ['ratchet', '--update']).code, 0);
  const baseline = JSON.parse(readFileSync(join(root, '.treewarden/baseline.json'), 'utf8'));
  assert.equal(
    baseline.frozen.some((k) => k.startsWith('rules/depth-cap|src/a/b/c/deep.js|')),
    true
  );
  res = cli(root, ['check']);
  assert.equal(res.code, 0, res.out);

  put(root, 'src/a/b/c/deeper/x.js', '');
  res = cli(root, ['check']);
  assert.equal(res.code, 1, res.out);
  assert.match(res.out, /\[rules\/depth-cap\] src\/a\/b\/c\/deeper\/x\.js/);
  assert.doesNotMatch(res.out, /src\/a\/b\/c\/deep\.js/);
});

test('rules exceptions exempt matching rule ids', () => {
  const root = tmpRepo();
  put(root, 'package.json', '{}');
  put(root, 'src/a/b/c/deep.js', '');
  assert.equal(cli(root, ['init', '--preset', 'ts-lib', '--language', 'auto', '--agent', 'claude']).code, 0);
  const file = join(root, 'treewarden.json');
  const p = JSON.parse(readFileSync(file, 'utf8'));
  p.rules = [{ id: 'depth-cap', type: 'depth', max: 3, scope: 'src/**' }];
  p.exceptions = [{ path: 'src/a/b/c/**', rule: 'rules/depth-cap', reason: 'legacy', owner: 'team' }];
  writeFileSync(file, JSON.stringify(p, null, 2));
  assert.equal(cli(root, ['sync']).code, 0);
  const res = cli(root, ['check', '--audit']);
  assert.equal(res.code, 0, res.out);
  assert.match(res.out, /src\/a\/b\/c\/deep\.js \| team \| legacy/);
});

test('AGENTS.md block summarizes configured rules', () => {
  const root = tmpRepo();
  const policy = normalizePolicy({
    version: 1,
    preset: 'ts-lib',
    language: 'js',
    agents: ['claude'],
    rules: [
      { id: 'shallow', type: 'depth', max: 8, scope: 'src/**' },
      { id: 'ui-layering', type: 'layer-dependency', from: ['src/ui/**'], forbid: ['src/db/**'] },
      { id: 'domain-contract', type: 'require-files', dirs: 'src/domains/*', require: ['manifest.ts', 'index.ts'], exclude: ['src/domains/shared'] },
    ],
  });
  const block = expectedOutputs(root, policy).find((o) => o.file === 'AGENTS.md').apply(root);
  assert.match(block, /- Rule `shallow`: max path depth 8 for `src\/\*\*`/);
  assert.match(block, /- Rule `ui-layering`: forbid imports from `src\/ui\/\*\*` to `src\/db\/\*\*`/);
  assert.match(block, /- Rule `domain-contract`: require `manifest\.ts`, `index\.ts` in `src\/domains\/\*` \(excluding `src\/domains\/shared`\)/);

  const noRules = normalizePolicy({ version: 1, preset: 'ts-lib', language: 'js', agents: ['claude'] });
  const plain = expectedOutputs(root, noRules).find((o) => o.file === 'AGENTS.md').apply(root);
  assert.doesNotMatch(plain, /^- Rule /m);
});

test('integrations.hooks defaults true, validates boolean, and gates hook outputs', () => {
  const base = { version: 1, preset: 'ts-lib', language: 'js', agents: ['claude', 'cursor'] };
  assert.equal(normalizePolicy(base).integrations.hooks, true);
  assert.equal(normalizePolicy({ ...base, integrations: { hooks: false } }).integrations.hooks, false);
  assert.throws(() => normalizePolicy({ ...base, integrations: { hooks: 'no' } }), /integrations\.hooks must be a boolean/);
  const off = normalizePolicy({ ...base, integrations: { hooks: false } });
  const files = expectedOutputs(tmpRepo(), off).map((o) => o.file);
  assert.equal(files.some((f) => f.startsWith('.claude/') || f.startsWith('.cursor/')), false);
  assert.equal(files.includes('AGENTS.md'), true);
  assert.equal(files.includes('.github/workflows/treewarden.yml'), true);
  const enabled = normalizePolicy(base);
  const on = expectedOutputs(tmpRepo(), enabled).map((o) => o.file);
  assert.equal(on.includes('.claude/settings.json'), true);
  assert.equal(on.includes('.cursor/hooks.json'), true);
});

test('init --no-hook writes integrations.hooks:false, skips hook files, and doctor passes without them', () => {
  const root = tmpRepo();
  put(root, 'package.json', '{}');
  put(root, 'src/a.js', '');
  const res = cli(root, ['init', '--preset', 'ts-lib', '--language', 'js', '--agent', 'claude,cursor', '--no-hook']);
  assert.equal(res.code, 0, res.out);
  assert.match(res.out, /hooks: disabled/);
  const policy = JSON.parse(readFileSync(join(root, 'treewarden.json'), 'utf8'));
  assert.equal(policy.integrations.hooks, false);
  assert.equal(existsSync(join(root, '.claude/settings.json')), false);
  assert.equal(existsSync(join(root, '.claude/hooks/treewarden-guard.mjs')), false);
  assert.equal(existsSync(join(root, '.cursor/hooks.json')), false);
  assert.equal(existsSync(join(root, 'AGENTS.md')), true);
  assert.equal(existsSync(join(root, '.github/workflows/treewarden.yml')), true);
  const generatedLine = readFileSync(join(root, 'AGENTS.md'), 'utf8').split('\n').find((l) => l.includes('Do not edit generated files'));
  assert.doesNotMatch(generatedLine, /\.claude\/\*\*/);
  assert.doesNotMatch(generatedLine, /\.cursor\/\*\*/);
  assert.match(readFileSync(join(root, 'AGENTS.md'), 'utf8'), /hooks are disabled/);

  const doctor = cli(root, ['doctor']);
  assert.equal(doctor.code, 0, doctor.out);
  assert.doesNotMatch(doctor.out, /\.claude\/|\.cursor\/|treewarden-guard/);

  // sync respects the policy and the check passes with no hook drift.
  assert.equal(cli(root, ['sync']).code, 0);
  assert.equal(existsSync(join(root, '.claude/settings.json')), false);
  const check = cli(root, ['check']);
  assert.equal(check.code, 0, check.out);
});

test('init with hooks enabled logs the explicit hook-install notice', () => {
  const root = tmpRepo();
  put(root, 'package.json', '{}');
  put(root, 'src/a.js', '');
  const res = cli(root, ['init', '--preset', 'ts-lib', '--language', 'js', '--agent', 'claude']);
  assert.equal(res.code, 0, res.out);
  assert.match(res.out, /hooks: enabled — writes \.claude\/settings\.json PreToolUse guard \(use --no-hook to skip\)/);
  const policy = JSON.parse(readFileSync(join(root, 'treewarden.json'), 'utf8'));
  assert.equal(policy.integrations.hooks, true);
});
