import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

export function violationKey(v) {
  return `${v.rule}|${v.file}|${v.detail || ''}`;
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
  return new Set(Array.isArray(data.frozen) ? data.frozen : []);
}

export function saveBaseline(root, policy, violations) {
  const file = resolve(root, policy.ratchet.baseline);
  const keys = [...new Set(violations.map(violationKey))].sort();
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ version: 1, frozen: keys }, null, 2) + '\n');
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
