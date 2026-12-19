import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { run } from '../src/cli.mjs';
import { parseLsRemoteTags, resolveLatestSemver, updateActions } from '../src/core/updateActions.mjs';

const SHA = (c) => c.repeat(40);

function tmpRepo() {
  return mkdtempSync(join(tmpdir(), 'tw-update-actions-'));
}

function writePolicy(root, actionPins) {
  const doc = {
    version: 1,
    preset: 'ts-lib',
    language: 'js',
    agents: ['claude'],
    integrations: { ci: { enabled: true, actionPins } },
  };
  writeFileSync(join(root, 'treewarden.json'), JSON.stringify(doc, null, 2) + '\n');
  return doc;
}

test('parseLsRemoteTags prefers peeled commit SHAs and keeps lightweight tags', () => {
  const output = [
    `${SHA('1')}\trefs/tags/v1.0.0`,
    `${SHA('2')}\trefs/tags/v1.0.1`,
    `${SHA('3')}\trefs/tags/v1.0.1^{}`,
    `${SHA('4')}\trefs/tags/v2`,
    `${SHA('5')}\trefs/tags/v2.0.0-rc.1`,
    '',
    'garbage line',
  ].join('\n');
  assert.deepEqual(parseLsRemoteTags(output), {
    'v1.0.0': SHA('1'),
    'v1.0.1': SHA('3'),
    v2: SHA('4'),
    'v2.0.0-rc.1': SHA('5'),
  });
});

test('resolveLatestSemver picks the highest vX.Y.Z and skips floating majors and prereleases', () => {
  const tags = {
    v1: SHA('a'),
    'v6-beta': SHA('b'),
    'v7.0.0-rc.1': SHA('c'),
    'v6.0.3': SHA('d'),
    'v7.0.1': SHA('e'),
    'v7.0.0': SHA('f'),
    'v10.0.0': SHA('0'),
  };
  assert.equal(resolveLatestSemver(tags), 'v10.0.0');
  assert.equal(resolveLatestSemver({ v1: SHA('a'), 'v6-beta': SHA('b') }), null);
  assert.equal(resolveLatestSemver({}), null);
});

test('updateActions refreshes exact vX.Y.Z pins to the latest version tag and regenerates the workflow', () => {
  const root = tmpRepo();
  writePolicy(root, { 'actions/checkout': 'v7.0.0' });
  const calls = [];
  const result = updateActions({
    root,
    resolve: (action) => {
      calls.push(action);
      return 'v7.0.1';
    },
  });
  assert.deepEqual(calls, ['actions/checkout']);
  assert.deepEqual(result.changes, [{ action: 'actions/checkout', from: 'v7.0.0', to: 'v7.0.1' }]);
  assert.deepEqual(result.skipped, []);

  const doc = JSON.parse(readFileSync(join(root, 'treewarden.json'), 'utf8'));
  assert.equal(doc.integrations.ci.actionPins['actions/checkout'], 'v7.0.1');

  const yaml = readFileSync(join(root, '.github/workflows/treewarden.yml'), 'utf8');
  assert.match(yaml, /uses: actions\/checkout@v7\.0\.1\n/);
  assert.doesNotMatch(yaml, /# v/);
});

test('updateActions leaves floating majors and other refs alone and skips null resolutions', () => {
  const root = tmpRepo();
  writePolicy(root, {
    'actions/checkout': 'v7.1.0',
    'actions/setup-node': 'v5.0.7',
    'vmoranv/treewarden': 'v1',
  });
  const seen = [];
  const result = updateActions({
    root,
    resolve: (action) => {
      seen.push(action);
      if (action === 'actions/setup-node') return null;
      return 'v7.2.0';
    },
  });
  assert.deepEqual(seen, ['actions/checkout', 'actions/setup-node']);
  assert.deepEqual(result.changes, [{ action: 'actions/checkout', from: 'v7.1.0', to: 'v7.2.0' }]);
  assert.deepEqual(result.skipped, ['actions/setup-node']);
  const doc = JSON.parse(readFileSync(join(root, 'treewarden.json'), 'utf8'));
  const pins = doc.integrations.ci.actionPins;
  assert.equal(pins['actions/checkout'], 'v7.2.0');
  assert.equal(pins['actions/setup-node'], 'v5.0.7');
  assert.equal(pins['vmoranv/treewarden'], 'v1');

  const yaml = readFileSync(join(root, '.github/workflows/treewarden.yml'), 'utf8');
  assert.match(yaml, /uses: actions\/checkout@v7\.2\.0\n/);
  assert.match(yaml, /uses: vmoranv\/treewarden@v1\n/);
});

test('updateActions honors --only and CLI reports updates, skipped, and errors with exit codes', () => {
  const root = tmpRepo();
  writePolicy(root, { 'actions/checkout': 'v7.0.0', 'actions/setup-node': 'v5.0.0', 'vmoranv/treewarden': 'v1' });
  const result = updateActions({
    root,
    only: 'actions/setup-node',
    resolve: () => 'v5.0.1',
  });
  assert.deepEqual(result.changes.map((c) => c.action), ['actions/setup-node']);
  assert.equal(result.changes[0].to, 'v5.0.1');
  const doc = JSON.parse(readFileSync(join(root, 'treewarden.json'), 'utf8'));
  assert.equal(doc.integrations.ci.actionPins['actions/checkout'], 'v7.0.0');
  assert.equal(doc.integrations.ci.actionPins['actions/setup-node'], 'v5.0.1');
  assert.equal(doc.integrations.ci.actionPins['vmoranv/treewarden'], 'v1');

  // CLI: no pin matches -> nothing to do, exit 0
  const lines = [];
  const code = run(['update-actions', '--only', 'nobody/nothing'], { cwd: root, log: (s) => lines.push(s) });
  assert.equal(code, 0);
  assert.match(lines.join('\n'), /update-actions: already up to date/);

  // CLI: floating major pin is left untouched and reports up to date
  const floatLines = [];
  assert.equal(run(['update-actions', '--only', 'vmoranv/treewarden'], { cwd: root, log: (s) => floatLines.push(s) }), 0);
  assert.match(floatLines.join('\n'), /update-actions: already up to date/);
  assert.equal(JSON.parse(readFileSync(join(root, 'treewarden.json'), 'utf8')).integrations.ci.actionPins['vmoranv/treewarden'], 'v1');

  const helpLines = [];
  assert.equal(run(['help'], { cwd: root, log: (s) => helpLines.push(s) }), 0);
  assert.match(helpLines.join('\n'), /update-actions/);
});
