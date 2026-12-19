import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { detectAliases } from '../src/core/detect.mjs';
import { boundaryViolations } from '../src/core/scan.mjs';
import { loadPolicy, normalizePolicy } from '../src/core/policy.mjs';

function tempRepo() {
  return mkdtempSync(join(tmpdir(), 'tw-alias-'));
}

test('detectAliases parses tsconfig paths with /* entries and skips others', () => {
  const root = tempRepo();
  writeFileSync(
    join(root, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: {
        paths: {
          '@modules/*': ['src/modules/*'],
          '@lib/*': ['./src/lib/*'],
          exact: ['src/exact.ts'],
          multi: ['src/a/*', 'src/b/*'],
          abs: ['/abs/*'],
        },
      },
    })
  );
  assert.deepEqual(detectAliases(root), { '@lib': 'src/lib', '@modules': 'src/modules' });
  assert.deepEqual(detectAliases(join(root, 'missing')), {});
  writeFileSync(join(root, 'tsconfig.json'), '{ not json');
  assert.deepEqual(detectAliases(root), {});
});

test('loadPolicy derives modules.aliases from tsconfig when omitted and flags cross-module alias imports', () => {
  const root = tempRepo();
  mkdirSync(join(root, 'src/modules/a'), { recursive: true });
  mkdirSync(join(root, 'src/modules/b'), { recursive: true });
  writeFileSync(join(root, 'src/modules/a/index.ts'), "import { y } from '@modules/b';\n");
  writeFileSync(join(root, 'src/modules/a/ok.ts'), "import { z } from '@modules/a';\n");
  writeFileSync(join(root, 'tsconfig.json'), JSON.stringify({ compilerOptions: { paths: { '@modules/*': ['src/modules/*'] } } }));
  writeFileSync(
    join(root, 'treewarden.json'),
    JSON.stringify({ version: 1, preset: 'ts-lib', agents: ['claude'], modules: { root: 'src/modules', isolated: true } })
  );
  const policy = loadPolicy(root);
  assert.deepEqual(policy.modules.aliases, { '@modules': 'src/modules' });
  const violations = boundaryViolations(root, policy);
  assert.ok(violations.some((v) => v.rule === 'modules/cross-module' && v.file === 'src/modules/a/index.ts'));
  assert.ok(!violations.some((v) => v.file === 'src/modules/a/ok.ts'));
});

test('explicit treewarden.json aliases override tsconfig', () => {
  const root = tempRepo();
  writeFileSync(join(root, 'tsconfig.json'), JSON.stringify({ compilerOptions: { paths: { '@modules/*': ['src/modules/*'] } } }));
  writeFileSync(
    join(root, 'treewarden.json'),
    JSON.stringify({ version: 1, preset: 'ts-lib', agents: ['claude'], modules: { aliases: { '@m': 'src/modules' } } })
  );
  assert.deepEqual(loadPolicy(root).modules.aliases, { '@m': 'src/modules' });
  // normalizePolicy without ctx.aliases defaults to {}
  const raw = JSON.parse('{"version":1,"preset":"ts-lib","agents":["claude"]}');
  assert.deepEqual(normalizePolicy(raw).modules.aliases, {});
});

test("detectAliases parses JSONC tsconfig with comments and trailing commas", () => {
  const root = tempRepo();
  writeFileSync(
    join(root, "tsconfig.json"),
    `{
      // comment
      "compilerOptions": {
        /* block */
        "paths": {
          "@modules/*": ["./src/modules/*"],
          "@utils/*": ["./src/utils/*"],
        },
      },
    }`
  );
  assert.deepEqual(detectAliases(root), { "@modules": "src/modules", "@utils": "src/utils" });
});
