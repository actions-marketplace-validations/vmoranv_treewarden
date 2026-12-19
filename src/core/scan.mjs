import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { compileGlob, compileGlobs, matchesAny, toPosix } from './util.mjs';

// Lists tracked + untracked-not-ignored files (git), or walks the tree if git is unavailable.
export function listFiles(root) {
  root = resolve(root);
  try {
    const out = execFileSync(
      'git',
      ['ls-files', '-z', '--cached', '--others', '--exclude-standard'],
      { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }
    );
    return out
      .split('\0')
      .filter(Boolean)
      .map(toPosix)
      .filter((f) => {
        const abs = join(root, f);
        return existsSync(abs) && lstatSync(abs).isFile();
      })
      .sort();
  } catch {
    const out = [];
    const skip = new Set([
      '.git',
      'node_modules',
      'dist',
      'build',
      'coverage',
      'vendor',
      '.venv',
      '__pycache__',
      '.next',
      '.turbo',
      '.cache',
      '.nx',
    ]);
    (function walk(dir) {
      for (const ent of readdirSync(dir, { withFileTypes: true })) {
        if (ent.isDirectory()) {
          if (!skip.has(ent.name)) walk(join(dir, ent.name));
        } else if (ent.isFile()) {
          out.push(toPosix(relative(root, join(dir, ent.name))));
        }
      }
    })(root);
    return out.sort();
  }
}

export function layoutViolations(root, policy, files = listFiles(root)) {
  const allow = compileGlobs(policy.layout.allow);
  const deny = compileGlobs(policy.layout.deny);
  const ignore = compileGlobs(policy.layout.ignore);
  const violations = [];
  for (const file of files) {
    if (matchesAny(file, ignore)) continue;
    if (matchesAny(file, deny)) {
      violations.push({ rule: 'layout/deny', file, detail: 'matches layout.deny' });
    } else if (!matchesAny(file, allow)) {
      violations.push({ rule: 'layout/unlisted', file, detail: 'not matched by layout.allow' });
    }
  }
  return violations;
}

// Static string specifiers plus template literals with no interpolation (import(`./x`)).
const IMPORT_SPEC_RE = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s*|\brequire\s*\(\s*)(?:['"]([^'"]+)['"]|`([^`$\\]+)`)/g;

function normalizePosixPath(p) {
  const parts = [];
  for (const seg of p.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') {
      if (parts.length) parts.pop();
    } else {
      parts.push(seg);
    }
  }
  return parts.join('/');
}

// Resolves an import specifier (relative or through modules.aliases) to a repo-relative path,
// or null when the specifier does not map to a repo path.
export function resolveSpec(spec, fromFile, aliases, modulesRoot) {
  if (typeof spec !== 'string' || !spec) return null;
  if (spec.startsWith('.')) {
    const target = normalizePosixPath(toPosix(dirname(fromFile)) + '/' + spec);
    if (modulesRoot && !target.startsWith(modulesRoot + '/')) return null;
    return target;
  }
  if (aliases && typeof aliases === 'object') {
    const keys = Object.keys(aliases)
      .map((k) => k.replace(/\/+$/, ''))
      .filter(Boolean)
      .sort((a, b) => b.length - a.length || (a < b ? -1 : a > b ? 1 : 0));
    for (const key of keys) {
      if (spec === key || spec.startsWith(key + '/')) {
        const suffix = spec.slice(key.length);
        return normalizePosixPath(String(aliases[key]) + suffix);
      }
    }
  }
  return null;
}

// Path-based module isolation for JS/TS imports under modules.root (relative and alias-resolved).
export function boundaryViolations(root, policy, files = listFiles(root)) {
  if (!policy.modules.isolated) return [];
  const modulesRoot = policy.modules.root;
  const prefix = modulesRoot + '/';
  const aliases = policy.modules.aliases || {};
  const ignore = compileGlobs(policy.layout.ignore);
  const violations = [];
  for (const file of files) {
    if (!file.startsWith(prefix)) continue;
    if (matchesAny(file, ignore)) continue;
    if (!/\.(?:[cm]?js|jsx|[cm]?ts|tsx)$/i.test(file)) continue;
    const tail = file.slice(prefix.length);
    const slash = tail.indexOf('/');
    if (slash <= 0) continue; // file directly under modules root belongs to no module
    const moduleName = tail.slice(0, slash);
    let src;
    try {
      src = readFileSync(join(root, file), 'utf8');
    } catch {
      continue;
    }
    IMPORT_SPEC_RE.lastIndex = 0;
    let m;
    while ((m = IMPORT_SPEC_RE.exec(src))) {
      const spec = m[1] ?? m[2];
      const target = resolveSpec(spec, file, aliases, modulesRoot);
      if (!target || !target.startsWith(prefix)) continue;
      const targetTail = target.slice(prefix.length).split('/')[0];
      if (targetTail && targetTail !== moduleName) {
        const line = src.slice(0, m.index).split('\n').length;
        violations.push({
          rule: 'modules/cross-module',
          file,
          line,
          detail: `module "${moduleName}" imports module "${targetTail}" via "${spec}"`,
        });
      }
    }
  }
  return violations;
}

// Resolves an import specifier to a repo-relative path using aliases, or null for bare packages.
function resolveRuleSpec(spec, fromFile, aliases) {
  if (typeof spec !== 'string' || !spec) return null;
  if (spec.startsWith('.')) {
    const base = toPosix(dirname(fromFile));
    return normalizePosixPath((base === '.' ? '' : base + '/') + spec);
  }
  if (aliases && typeof aliases === 'object') {
    const keys = Object.keys(aliases)
      .map((k) => k.replace(/\/+$/, ''))
      .filter(Boolean)
      .sort((a, b) => b.length - a.length || (a < b ? -1 : a > b ? 1 : 0));
    for (const key of keys) {
      if (spec === key || spec.startsWith(key + '/')) {
        return normalizePosixPath(String(aliases[key]) + spec.slice(key.length));
      }
    }
  }
  return null;
}

// Scoped architecture rules: depth caps, layer-dependency import bans, and per-directory required files.
export function ruleViolations(root, policy, files = listFiles(root)) {
  const rules = policy.rules || [];
  if (!rules.length) return [];
  const violations = [];
  const ignore = compileGlobs(policy.layout.ignore);
  for (const rule of rules) {
    const ruleId = `rules/${rule.id}`;
    if (rule.type === 'depth') {
      const scope = compileGlob(rule.scope);
      for (const file of files) {
        if (matchesAny(file, ignore) || !scope.test(file)) continue;
        const depth = file.split('/').length;
        if (depth > rule.max) {
          violations.push({
            rule: ruleId,
            file,
            detail: `path depth ${depth} exceeds max ${rule.max}`,
          });
        }
      }
    } else if (rule.type === 'layer-dependency') {
      const from = compileGlobs(rule.from);
      const forbid = compileGlobs(rule.forbid);
      const aliases = policy.modules.aliases || {};
      for (const file of files) {
        if (!matchesAny(file, from)) continue;
        if (!/\.(?:[cm]?js|jsx|[cm]?ts|tsx)$/i.test(file)) continue;
        let src;
        try {
          src = readFileSync(join(root, file), 'utf8');
        } catch {
          continue;
        }
        IMPORT_SPEC_RE.lastIndex = 0;
        let m;
        while ((m = IMPORT_SPEC_RE.exec(src))) {
          const spec = m[1] ?? m[2];
          const target = resolveRuleSpec(spec, file, aliases);
          if (!target) continue;
          const forbidGlob = rule.forbid.find((g) => matchesAny(target, [compileGlob(g)]));
          if (forbidGlob) {
            const line = src.slice(0, m.index).split('\n').length;
            violations.push({
              rule: ruleId,
              file,
              line,
              detail: `forbidden import "${spec}" from layer "${rule.from.join(', ')}" (matches ${forbidGlob})`,
            });
          }
        }
      }
    } else if (rule.type === 'require-files') {
      const dirsRe = compileGlob(rule.dirs);
      const exclude = compileGlobs(rule.exclude || []);
      const fileSet = new Set(files);
      const dirs = new Set();
      for (const file of files) {
        let d = toPosix(dirname(file));
        if (d === '.') continue;
        while (d && d !== '.' && d !== '..') {
          dirs.add(d);
          const idx = d.lastIndexOf('/');
          d = idx === -1 ? '' : d.slice(0, idx);
        }
      }
      for (const dir of [...dirs].sort()) {
        if (!dirsRe.test(dir) || matchesAny(dir, exclude)) continue;
        for (const req of rule.require) {
          const rel = `${dir}/${req}`;
          const existsOnDisk = existsSync(join(root, rel));
          if (!existsOnDisk && !fileSet.has(rel)) {
            violations.push({
              rule: ruleId,
              file: rel,
              detail: `required file "${req}" missing in ${dir}`,
            });
          }
        }
      }
    }
  }
  return violations;
}

// Explains when module isolation is configured but cannot be enforced for the detected language.
export function boundaryWarnings(policy) {
  if (!policy.modules.isolated) return [];
  if (!['ts', 'js'].includes(policy.language)) {
    return [
      `modules.isolated is enabled but cross-module import scanning supports JavaScript/TypeScript only (language: ${policy.language})`,
    ];
  }
  return [];
}

export function applyExceptions(violations, policy) {
  const compiled = policy.exceptions.map((e) => ({ ...e, regex: compileGlob(e.path) }));
  const kept = [];
  const excepted = [];
  for (const v of violations) {
    const hit = compiled.find(
      (e) =>
        (e.rule === 'all' || v.rule === e.rule || v.rule.startsWith(e.rule + '/')) && e.regex.test(v.file)
    );
    if (hit) {
      excepted.push({ ...v, exception: { reason: hit.reason, owner: hit.owner } });
    } else {
      kept.push(v);
    }
  }
  return { kept, excepted };
}
