import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { loadPolicy } from './policy.mjs';
import { sync } from './generate.mjs';
import { writeIfChanged } from './util.mjs';

const SHA_RE = /^[0-9a-f]{40}$/i;

// Parses `git ls-remote --tags <url>` output into { tagName: commitSha }.
// Lightweight tags report the commit directly; annotated tags report the tag object
// on the plain line and the commit on the peeled `^{}` line, which wins.
export function parseLsRemoteTags(output) {
  const tags = {};
  for (const rawLine of String(output || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const tab = line.indexOf('\t');
    if (tab === -1) continue;
    const sha = line.slice(0, tab).trim();
    const ref = line.slice(tab + 1).trim();
    if (!SHA_RE.test(sha)) continue;
    if (!ref.startsWith('refs/tags/')) continue;
    let name = ref.slice('refs/tags/'.length);
    let peeled = false;
    if (name.endsWith('^{}')) {
      name = name.slice(0, -3);
      peeled = true;
    }
    if (!name) continue;
    if (peeled || !(name in tags)) tags[name] = sha;
  }
  return tags;
}

const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)$/;

function semverOf(name) {
  const m = SEMVER_RE.exec(name);
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

function compareSemver(a, b) {
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return 0;
}

// Highest vX.Y.Z tag; floating majors (`v1`), prereleases (`-rc`), and other tags are ignored.
export function resolveLatestSemver(tags) {
  let best = null;
  let bestVersion = null;
  for (const name of Object.keys(tags || {})) {
    const version = semverOf(name);
    if (!version) continue;
    if (!bestVersion || compareSemver(version, bestVersion) > 0) {
      best = name;
      bestVersion = version;
    }
  }
  return best;
}

function lsRemote(args) {
  return execFileSync('git', args, {
    encoding: 'utf8',
    timeout: 15000,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

// Resolves an action to its latest release tag using `git ls-remote --tags` against its GitHub repo.
export function defaultResolveRef(action) {
  const url = `https://github.com/${action}.git`;
  const tags = parseLsRemoteTags(lsRemote(['ls-remote', '--tags', url]));
  return resolveLatestSemver(tags);
}

const EXACT_SEMVER_RE = /^v\d+\.\d+\.\d+$/;

function shouldRefresh(pin) {
  return typeof pin === 'string' && EXACT_SEMVER_RE.test(pin.trim());
}

// Updates refreshable actionPins (exact `vX.Y.Z` version tags) to the resolver's latest release
// tag string; floating majors (`v1`) and other refs are left unchanged. Rewrites the file, then
// re-syncs generated files.
// Returns { changes: [{ action, from, to }], skipped: [action], errors: [{ action, message }] }.
export function updateActions({ root, only, resolve: resolver = defaultResolveRef }) {
  root = resolve(root);
  const file = join(root, 'treewarden.json');
  const doc = JSON.parse(readFileSync(file, 'utf8'));
  const ci = doc && doc.integrations && doc.integrations.ci;
  const pins = ci && typeof ci === 'object' && ci.actionPins && typeof ci.actionPins === 'object' ? ci.actionPins : {};
  const actions = Object.keys(pins).filter((a) => !only || a === only);
  const changes = [];
  const skipped = [];
  const errors = [];
  let mutated = false;

  for (const action of actions) {
    const pin = pins[action];
    if (!shouldRefresh(pin)) continue;
    let resolved;
    try {
      resolved = resolver(action);
    } catch (err) {
      errors.push({ action, message: err && err.message ? err.message : String(err) });
      continue;
    }
    const nextValue = resolved && typeof resolved === 'object' ? resolved.ref : resolved;
    if (!nextValue || typeof nextValue !== 'string') {
      skipped.push(action);
      continue;
    }
    const same = nextValue === pin;
    pins[action] = nextValue;
    mutated = true;
    if (!same) changes.push({ action, from: pin, to: nextValue });
  }

  if (mutated) {
    writeIfChanged(file, JSON.stringify(doc, null, 2) + '\n');
    sync(root, loadPolicy(root));
  }
  return { changes, skipped, errors };
}
