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

// Resolves an action to { ref, sha } using `git ls-remote` against its GitHub repository.
// With a ref, looks up refs/tags/<ref> then refs/heads/<ref>; without one, picks the latest vX.Y.Z tag.
export function defaultResolveRef(action, ref) {
  const url = `https://github.com/${action}.git`;
  if (ref) {
    const out = lsRemote(['ls-remote', url, `refs/tags/${ref}`, `refs/heads/${ref}`]);
    let sha = null;
    for (const rawLine of out.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      const [candidate, name] = line.split(/\t/);
      if (!candidate || !name || !SHA_RE.test(candidate)) continue;
      if (name === `refs/tags/${ref}^{}`) {
        sha = candidate;
        break;
      }
      if (!sha && (name === `refs/tags/${ref}` || name === `refs/heads/${ref}`)) sha = candidate;
    }
    return sha ? { ref, sha } : null;
  }
  const tags = parseLsRemoteTags(lsRemote(['ls-remote', '--tags', url]));
  const latest = resolveLatestSemver(tags);
  return latest ? { ref: latest, sha: tags[latest] } : null;
}

const EXACT_SEMVER_RE = /^v\d+\.\d+\.\d+$/;

function normalizePin(value) {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return SHA_RE.test(trimmed) ? { ref: null, sha: trimmed } : { ref: trimmed, sha: null };
  }
  if (value && typeof value === 'object') {
    return { ref: value.ref ?? value.sha ?? null, sha: value.sha ?? null };
  }
  return { ref: null, sha: null };
}

// Pins refreshed to the latest semver tag: legacy SHA pins, `{ ref, sha }` objects, and exact
// `vX.Y.Z` ref pins. Floating majors (`v1`) and other refs are left alone (they auto-update).
function shouldRefresh(pin) {
  if (typeof pin === 'string') {
    const trimmed = pin.trim();
    return SHA_RE.test(trimmed) || EXACT_SEMVER_RE.test(trimmed);
  }
  if (pin && typeof pin === 'object') {
    if (pin.sha) return true;
    return typeof pin.ref === 'string' && EXACT_SEMVER_RE.test(pin.ref.trim());
  }
  return false;
}

function changeFrom(pin, current) {
  if (typeof pin === 'string') return pin;
  if (pin && typeof pin === 'object' && current.sha) return { ref: current.ref, sha: current.sha };
  return current.ref;
}

// Updates refreshable actionPins (legacy SHA pins, `{ ref, sha }` objects, and exact `vX.Y.Z` refs)
// to the resolver's latest release tag, stored as a plain string ref; floating majors and other
// refs are left unchanged. Rewrites the file, then re-syncs generated files.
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
    const current = normalizePin(pin);
    let resolved;
    try {
      // Refresh to the upstream latest semver tag (not the currently pinned ref).
      resolved = resolver(action, null);
    } catch (err) {
      errors.push({ action, message: err && err.message ? err.message : String(err) });
      continue;
    }
    if (!resolved || !resolved.ref) {
      skipped.push(action);
      continue;
    }
    const nextValue = String(resolved.ref);
    const same = nextValue === current.ref && !current.sha;
    pins[action] = nextValue;
    mutated = true;
    if (!same) changes.push({ action, from: changeFrom(pin, current), to: nextValue });
  }

  if (mutated) {
    writeIfChanged(file, JSON.stringify(doc, null, 2) + '\n');
    sync(root, loadPolicy(root));
  }
  return { changes, skipped, errors };
}
