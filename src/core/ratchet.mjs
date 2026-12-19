import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

export function violationKey(v) {
  return `${v.rule}|${v.file}|${v.line ?? 0}|${v.detail || ''}`;
}

export function loadBaseline(root, policy) {
  const file = resolve(root, policy.ratchet.baseline);
  if (!existsSync(file)) return new Set();
  let data;
  try {
    data = JSON.parse(readFileSync(file, 'utf8'));
  } catch (err) {
    throw new Error(`invalid baseline ${policy.ratchet.baseline}: ${err.message}`);
  }
  if (
    !data ||
    data.version !== 2 ||
    !Array.isArray(data.frozen) ||
    data.frozen.some((k) => typeof k !== 'string')
  ) {
    throw new Error(
      `invalid baseline ${policy.ratchet.baseline}: expected version 2 format {"version":2,"frozen":[strings]} (re-run \`treewarden ratchet --update\` to regenerate)`
    );
  }
  return new Set(data.frozen);
}

export function saveBaseline(root, policy, violations) {
  const file = resolve(root, policy.ratchet.baseline);
  const keys = [...new Set(violations.map(violationKey))].sort();
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ version: 2, frozen: keys }, null, 2) + '\n');
  return keys.length;
}

export function splitByBaseline(violations, frozen) {
  const known = [];
  const fresh = [];
  for (const v of violations) {
    if (frozen.has(violationKey(v))) known.push(v);
    else fresh.push(v);
  }
  return { known, fresh };
}
