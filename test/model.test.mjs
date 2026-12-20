import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { run } from '../src/cli.mjs';
import { normalizePolicy } from '../src/core/policy.mjs';
import { boundaryViolations, buildImportGraph, ruleViolations, summarizeModel, tsconfigPaths } from '../src/core/scan.mjs';

function tmpRepo() {
  return mkdtempSync(join(tmpdir(), 'tw-model-'));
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
function policy(rules, extra = {}) {
  return normalizePolicy({
    version: 1,
    language: 'ts',
    agents: ['claude'],
    layout: { allow: ['**'], deny: [], ignore: [] },
    integrations: { hooks: false, ci: false, agentsMd: false },
    rules,
    ...extra,
  });
}

test('new rule types normalize with severity/exclude/when defaults', () => {
  const p = policy([
    { id: 'd', type: 'require-dirs', dirs: ['src/**'] },
    { id: 'a', type: 'allow-files', scope: 'src/dom/*', allow: ['*.ts'], severity: 'warn' },
    { id: 'n', type: 'naming', scope: 'src/**', filePattern: '^[a-z]', exclude: ['GENERATED.ts'] },
    { id: 'dd', type: 'dir-depth', scope: 'src/**', max: 3 },
    { id: 'm', type: 'mirror', from: 'src/**', to: 'tests' },
    { id: 'g', type: 'no-dangling-imports', scope: 'src/**', when: { exists: 'src' } },
    { id: 'c', type: 'no-import-cycles' },
  ]);
  const byId = Object.fromEntries(p.rules.map((r) => [r.id, r]));
  assert.equal(byId.d.severity, 'error');
  assert.equal(byId.a.severity, 'warn');
  assert.deepEqual(byId.n.exclude, ['GENERATED.ts']);
  assert.equal(byId.m.suffix, '.test');
  assert.deepEqual(byId.g.when, { exists: 'src' });
  assert.throws(() => policy([{ id: 'x', type: 'naming' }]), /filePattern and\/or dirPattern/);
  assert.throws(() => policy([{ id: 'x', type: 'naming', filePattern: '[' }]), /valid regular expression/);
  assert.throws(() => policy([{ id: 'x', type: 'depth', max: 1, severity: 'fatal' }]), /severity/);
  assert.throws(() => policy([{ id: 'x', type: 'mirror', from: 'src/**', to: 'tests/**' }]), /to must be a single directory prefix/);
});

test('require-dirs and allow-files detect structural violations', () => {
  const root = tmpRepo();
  put(root, 'src/server/domains/a/manifest.ts', '');
  put(root, 'src/server/domains/a/extra.ts', '');
  const p = policy([
    { id: 'req', type: 'require-dirs', dirs: ['src/server/domains/*', 'tests'] },
    { id: 'allow', type: 'allow-files', scope: 'src/server/domains/*', allow: ['manifest.ts', 'definitions.ts'] },
  ]);
  const files = ['src/server/domains/a/extra.ts', 'src/server/domains/a/manifest.ts'];
  const v = ruleViolations(root, p, files);
  assert.ok(v.some((x) => x.rule === 'rules/req' && /tests/.test(x.detail)));
  assert.ok(v.some((x) => x.rule === 'rules/allow' && x.file.endsWith('extra.ts')));
});

test('naming, dir-depth and mirror rules', () => {
  const root = tmpRepo();
  put(root, 'src/a/BadFile.ts', '');
  put(root, 'src/a/b/c/deep.ts', '');
  put(root, 'src/foo.ts', '');
  put(root, 'tests/foo.test.ts', '');
  const p = policy([
    { id: 'n', type: 'naming', scope: 'src/**', filePattern: '^[a-z0-9][a-z0-9.-]*\\.ts$' },
    { id: 'dd', type: 'dir-depth', scope: 'src/**', max: 3 },
    { id: 'm', type: 'mirror', from: 'src/**', to: 'tests' },
  ]);
  const files = ['src/a/BadFile.ts', 'src/a/b/c/deep.ts', 'src/foo.ts', 'tests/foo.test.ts'];
  const v = ruleViolations(root, p, files);
  assert.ok(v.some((x) => x.rule === 'rules/n' && x.file === 'src/a/BadFile.ts'));
  assert.ok(v.some((x) => x.rule === 'rules/dd' && x.file.startsWith('src/a/b/c')));
  assert.ok(v.some((x) => x.rule === 'rules/m' && x.file === 'src/a/BadFile.ts'));
  assert.ok(!v.some((x) => x.rule === 'rules/m' && x.file === 'src/foo.ts'));
});

test('tsconfig extends + paths + index resolution; dangling and cycle rules', () => {
  const root = tmpRepo();
  put(root, 'tsconfig.base.json', JSON.stringify({ compilerOptions: { paths: { '@lib/*': ['src/lib/*'] } } }));
  put(root, 'tsconfig.json', `{ // jsonc\n "extends": "./tsconfig.base.json",\n "compilerOptions": { "paths": { "@m/*": ["src/m/*"], } }\n}`);
  put(root, 'src/m/a.ts', `import { b } from './b';\nimport x from '@lib/x';\nimport y from '@lib/missing';\n`);
  put(root, 'src/m/b.ts', `import { a } from './a';\n`);
  put(root, 'src/m/index.ts', '');
  put(root, 'src/lib/x/index.ts', 'export const x = 1;\n');
  const aliases = tsconfigPaths(root);
  assert.equal(aliases['@m'], 'src/m');
  assert.equal(aliases['@lib'], 'src/lib');
  const p = policy([
    { id: 'dang', type: 'no-dangling-imports', scope: 'src/**' },
    { id: 'cyc', type: 'no-import-cycles', scope: 'src/**' },
  ]);
  const files = ['src/m/a.ts', 'src/m/b.ts', 'src/m/index.ts', 'src/lib/x/index.ts'];
  const g = buildImportGraph(root, p, files);
  assert.ok(g.dangling.some((d) => d.spec === '@lib/missing'));
  assert.equal(g.edges.get('src/m/a.ts').find((e) => e.spec === '@lib/x').target, 'src/lib/x/index.ts');
  const v = ruleViolations(root, p, files);
  assert.ok(v.some((x) => x.rule === 'rules/dang' && x.file === 'src/m/a.ts'));
  assert.ok(v.some((x) => x.rule === 'rules/cyc' && /src\/m\/a.ts/.test(x.detail)));
});

test('comment stripping preserves line numbers for module boundary violations', () => {
  const root = tmpRepo();
  const src = [
    '/* multi',
    '   line',
    '*/',
    '// comment',
    'import { x } from "../other/x";',
    '',
  ].join('\n');
  put(root, 'src/modules/a/mod.ts', src);
  put(root, 'src/modules/other/x.ts', 'export const x = 1;\n');
  const p = policy([], { modules: { root: 'src/modules', isolated: true, aliases: {} } });
  const v = boundaryViolations(root, p, ['src/modules/a/mod.ts', 'src/modules/other/x.ts']);
  assert.equal(v.length, 1);
  assert.equal(v[0].line, 5);
});

test('severity warn does not fail check; json/why/tree/model commands work', () => {
  const root = tmpRepo();
  put(root, 'treewarden.json', JSON.stringify({
    version: 1,
    language: 'ts',
    agents: ['claude'],
    layout: { allow: ['treewarden.json', 'src/**'], deny: [], ignore: ['node_modules/**'] },
    integrations: { hooks: false, ci: false, agentsMd: false },
    rules: [{ id: 'dd', type: 'dir-depth', scope: 'src/**', max: 1, severity: 'warn' }],
  }));
  put(root, 'src/a/b/c.ts', 'export const x = 1;\n');
  const r = cli(root, ['check', '--format', 'json']);
  assert.equal(r.code, 0, r.out);
  const json = JSON.parse(r.out);
  assert.equal(json.ok, true);
  assert.equal(json.warnings.length, 2); // dirs src/a and src/a/b (depth 2 > 1)
  assert.equal(json.violations.length, 0);

  const why = cli(root, ['why', 'src/a/b/c.ts', '--json']);
  assert.equal(why.code, 0);
  const wj = JSON.parse(why.out);
  assert.equal(wj.layout.allowMatch.includes('src/**'), true);
  assert.ok(wj.rules.some((x) => x.id === 'dd' && x.severity === 'warn'));
  // dir-depth reports on the directory path (src/a/b/); why includes ancestor-dir violations.
  assert.equal(wj.violations.filter((v) => v.file === 'src/a/b/').length, 1);
  assert.ok(wj.violations.length >= 1);

  const tree = cli(root, ['tree', '--json']);
  assert.equal(tree.code, 0);
  const tj = JSON.parse(tree.out);
  assert.equal(tj.type, 'dir');

  const model = cli(root, ['model', '--json']);
  assert.equal(model.code, 0);
  const mj = JSON.parse(model.out);
  assert.equal(mj.rules.length, 1);
  assert.equal(mj.rules[0].id, 'dd');
  assert.equal(typeof mj.importGraph.edges, 'number');
  assert.equal(typeof summarizeModel(root, policy([], { layout: { allow: ['**'], deny: [], ignore: [] } })).files, 'number');
});

test('no-import-cycles ignores type-only imports by default; includeTypeOnly counts them', () => {
  const root = tmpRepo();
  put(root, 'src/a.ts', `import type { B } from './b';\nexport type A = string;\n`);
  put(root, 'src/b.ts', `import type { A } from './a';\nexport type B = A;\n`);
  put(root, 'src/c.ts', `import { d } from './d';\nexport const c = d;\n`);
  put(root, 'src/d.ts', `import { c } from './c';\nexport const d = c;\n`);
  put(root, 'src/e.ts', `import type { F } from './f';\nexport type E = F;\n`);
  put(root, 'src/f.ts', `import { e } from './e';\nexport const f = e;\n`);
  put(root, 'src/g.ts', `import { type H, type I } from './h';\nexport type G = H | I;\n`);
  put(root, 'src/h.ts', `import { g } from './g';\nexport interface H { g: typeof g }\nexport interface I { x: number }\nexport const g = 1;\n`);
  const files = ['src/a.ts', 'src/b.ts', 'src/c.ts', 'src/d.ts', 'src/e.ts', 'src/f.ts', 'src/g.ts', 'src/h.ts'];
  const p = policy([{ id: 'cy', type: 'no-import-cycles', scope: 'src/**' }]);
  const v = ruleViolations(root, p, files);
  assert.equal(v.length, 1, JSON.stringify(v));
  assert.match(v[0].detail, /src\/c\.ts/);
  const pAll = policy([{ id: 'cy', type: 'no-import-cycles', scope: 'src/**', includeTypeOnly: true }]);
  // a<->b (pure type), e<->f (type+value), g<->h (type+value), c<->d (value) => 4 components
  assert.equal(ruleViolations(root, pAll, files).length, 4);
  // mixed value+type import is a runtime edge
  const g = buildImportGraph(root, p, files);
  const eEdge = g.edges.get('src/e.ts').find((x) => x.target === 'src/f.ts');
  assert.equal(eEdge.typeOnly, true);
});

test('modules.isolated "public-api" allows index.* public entry and flags deep imports', () => {
  const root = tmpRepo();
  put(root, 'src/modules/a/mod.ts', `import { pub } from '@modules/b';\nimport { deep } from '@modules/b/internal';\nimport { rel } from '../b/index';\nimport { relDeep } from '../b/private';\n`);
  put(root, 'src/modules/b/index.ts', 'export const pub = 1;\n');
  put(root, 'src/modules/b/internal.ts', 'export const deep = 2;\n');
  put(root, 'src/modules/b/private.ts', 'export const relDeep = 3;\n');
  const files = ['src/modules/a/mod.ts', 'src/modules/b/index.ts', 'src/modules/b/internal.ts', 'src/modules/b/private.ts'];
  const p = policy([], { modules: { root: 'src/modules', isolated: 'public-api', aliases: { '@modules': 'src/modules' } } });
  const v = boundaryViolations(root, p, files);
  assert.equal(v.length, 2, JSON.stringify(v, null, 2));
  assert.ok(v.every((x) => x.rule === 'modules/deep-import'));
  assert.match(v[0].detail, /internal/);
  // strict mode still flags every cross-module import
  const strict = policy([], { modules: { root: 'src/modules', isolated: true, aliases: { '@modules': 'src/modules' } } });
  assert.equal(boundaryViolations(root, strict, files).length, 4);
  // false disables scanning
  const off = policy([], { modules: { root: 'src/modules', isolated: false, aliases: { '@modules': 'src/modules' } } });
  assert.equal(boundaryViolations(root, off, files).length, 0);
});
