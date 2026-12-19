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

test('updateActions rewrites a legacy string pin to {ref, sha} and regenerates the workflow', () => {
  const root = tmpRepo();
  const oldSha = SHA('a');
  writePolicy(root, { 'actions/checkout': oldSha });
  const calls = [];
  const result = updateActions({
    root,
    resolve: (action, ref) => {
      calls.push([action, ref]);
      return { ref: 'v7', sha: SHA('b') };
    },
  });
  assert.deepEqual(calls, [['actions/checkout', null]]);
  assert.deepEqual(result.changes, [{ action: 'actions/checkout', from: { ref: null, sha: oldSha }, to: { ref: 'v7', sha: SHA('b') } }]);
  assert.deepEqual(result.skipped, []);

  const doc = JSON.parse(readFileSync(join(root, 'treewarden.json'), 'utf8'));
  assert.deepEqual(doc.integrations.ci.actionPins['actions/checkout'], { ref: 'v7', sha: SHA('b') });

  const yaml = readFileSync(join(root, '.github/workflows/treewarden.yml'), 'utf8');
  assert.match(yaml, new RegExp(`uses: actions/checkout@${SHA('b')} # v7`));
});

test('updateActions resolves the latest release (ignores existing ref) and skips null resolutions', () => {
  const root = tmpRepo();
  writePolicy(root, {
    'actions/checkout': { ref: 'v6', sha: SHA('1') },
    'vmoranv/treewarden': { ref: null, sha: SHA('2') },
  });
  const seen = [];
  const result = updateActions({
    root,
    resolve: (action, ref) => {
      seen.push([action, ref]);
      if (action === 'vmoranv/treewarden') return null;
      return { ref: 'v7', sha: SHA('3') };
    },
  });
  assert.deepEqual(seen, [
    ['actions/checkout', null],
    ['vmoranv/treewarden', null],
  ]);
  assert.deepEqual(result.changes, [
    { action: 'actions/checkout', from: { ref: 'v6', sha: SHA('1') }, to: { ref: 'v7', sha: SHA('3') } },
  ]);
  assert.deepEqual(result.skipped, ['vmoranv/treewarden']);
  const doc = JSON.parse(readFileSync(join(root, 'treewarden.json'), 'utf8'));
  assert.deepEqual(doc.integrations.ci.actionPins['vmoranv/treewarden'], { ref: null, sha: SHA('2') });
});

test('updateActions honors --only and CLI reports skipped and errors with exit codes', () => {
  const root = tmpRepo();
  writePolicy(root, { 'actions/checkout': SHA('1'), 'actions/setup-node': SHA('2') });
  const result = updateActions({
    root,
    only: 'actions/setup-node',
    resolve: () => ({ ref: 'v5', sha: SHA('9') }),
  });
  assert.deepEqual(result.changes.map((c) => c.action), ['actions/setup-node']);
  const doc = JSON.parse(readFileSync(join(root, 'treewarden.json'), 'utf8'));
  assert.equal(doc.integrations.ci.actionPins['actions/checkout'], SHA('1'));

  // CLI: no pin matches -> nothing to do, exit 0
  const lines = [];
  const code = run(['update-actions', '--only', 'nobody/nothing'], { cwd: root, log: (s) => lines.push(s) });
  assert.equal(code, 0);
  assert.match(lines.join('\n'), /update-actions: already up to date/);

  const helpLines = [];
  assert.equal(run(['help'], { cwd: root, log: (s) => helpLines.push(s) }), 0);
  assert.match(helpLines.join('\n'), /update-actions/);
});
