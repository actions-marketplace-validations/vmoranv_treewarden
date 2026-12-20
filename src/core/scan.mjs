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

// Removes // and /* */ comments while keeping string/template contents intact, so
// prose like "loaded from `.env`" in a comment is not mistaken for an import.
function stripComments(src) {
  let out = '';
  let i = 0;
  let quote = null;
  while (i < src.length) {
    const ch = src[i];
    if (quote) {
      out += ch;
      if (ch === '\\' && i + 1 < src.length) {
        out += src[i + 1];
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === '/' && src[i + 1] === '/') {
      while (i < src.length && src[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && src[i + 1] === '*') {
      const end = src.indexOf('*/', i + 2);
      const stop = end === -1 ? src.length : end + 2;
      // keep newlines so reported line numbers match the original file
      for (let j = i; j < stop; j++) {
        if (src[j] === '\n') out += '\n';
      }
      i = stop;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

// True when a TypeScript import/export statement is erased at runtime:
//   import type { A } from '...'      -> yes
//   export type { A } from '...'      -> yes
//   import { type A, type B } from ... -> yes (all bindings are `type`)
//   import { type A, B } from ...     -> no (value binding B remains)
function statementIsTypeOnly(clean, matchIndex) {
  // Dynamic `import('...')` used as a type expression (`x: import('...').T` or
  // `type X = import('...').T`) is erased at runtime; treat it as type-only unless it is
  // clearly an awaited call (`await import(...)`).
  const dyn = clean.slice(matchIndex, matchIndex + 12);
  if (/^import\s*\(/.test(dyn) || /^\s*import\s*\(/.test(dyn)) {
    const prev = clean.slice(Math.max(0, matchIndex - 60), matchIndex).replace(/\s+$/, '');
    const lastChar = prev.slice(-1);
    if (lastChar === ':' || /\b(?:extends|implements|type|interface)\s*$/.test(prev)) {
      return true;
    }
    // `import('...').Type` used as a type annotation inside generics: `Map<string, import(...).T>`
    const closeParen = clean.indexOf(')', matchIndex + 6);
    if (closeParen !== -1 && clean[closeParen + 1] === '.') {
      if (/[<,]$/.test(prev) || prev === '') return true;
    }
  }
  // Find the statement start: the nearest `import` or `export` keyword before this match.
  const head = clean.slice(Math.max(0, matchIndex - 4000), matchIndex);
  const kw = /(?:^|[^\w$])(import|export)\b/g;
  let start = -1;
  let lastKind = '';
  let mm;
  while ((mm = kw.exec(head))) {
    // Only statements that start a statement (after ;, }, newline, or start of file).
    const before = head.slice(mm.index === 0 ? 0 : mm.index - 1, mm.index);
    if (before && /[\w$]/.test(before) && !/\b(?:from|import|export)/.test(mm[0])) continue;
    start = mm.index + mm[0].length;
    lastKind = mm[1];
  }
  if (start === -1) return false;
  const stmt = head.slice(start);
  const trimmed = stmt.trimStart();
  if (/^type\b/.test(trimmed)) return true;
  const brace = trimmed.match(/^\{([\s\S]*?)\}/);
  if (brace) {
    const parts = brace[1]
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    if (parts.length && parts.every((s) => /^type\s+[A-Za-z_$]/.test(s) || /\bas\s+type\b/.test(s))) {
      return true;
    }
  }
  void lastKind;
  return false;
}

// Scans a source file for repo-local import specifiers (comments stripped).
export function scanImportSpecs(src) {
  const clean = stripComments(src);
  const out = [];
  IMPORT_SPEC_RE.lastIndex = 0;
  let m;
  while ((m = IMPORT_SPEC_RE.exec(clean))) {
    const typeOnly = statementIsTypeOnly(clean, m.index);
    out.push({ spec: m[1] ?? m[2], line: clean.slice(0, m.index).split('\n').length, typeOnly });
  }
  return out;
}

// True when the specifier is a TypeScript type-only import/export (`import type`, `export type from`,
// or a statement whose named bindings are all `type X`).
function isTypeOnlySpecifier(spec, sourceText) {
  // Callers that need type info pass the source text; without it we fall back to false.
  if (!sourceText) return false;
  return scanImportSpecs(sourceText).some((s) => s.spec === spec && s.typeOnly);
}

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
// `modules.isolated: true` forbids every cross-module import; `"public-api"` allows imports that
// resolve to the target module's `index.*` entry (its public API) and flags deep imports as
// `modules/deep-import`.
export function boundaryViolations(root, policy, files = listFiles(root)) {
  if (!policy.modules.isolated) return [];
  const publicApiMode = policy.modules.isolated === 'public-api';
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
    for (const { spec, line } of scanImportSpecs(src)) {
      const target = resolveSpec(spec, file, aliases, modulesRoot);
      if (!target || !target.startsWith(prefix)) continue;
      const targetTail = target.slice(prefix.length).split('/')[0];
      if (!targetTail || targetTail === moduleName) continue;
      if (publicApiMode) {
        // Cross-module imports must reach the target module's public entry (index.* or the
        // module directory itself). Deep paths into internal files are flagged.
        const rest = target.slice(prefix.length + targetTail.length + 1);
        const isPublic = rest === '' || /^index(?:\.[cm]?[jt]sx?)?$/.test(rest);
        if (isPublic) continue;
        violations.push({
          rule: 'modules/deep-import',
          file,
          line,
          detail: `module "${moduleName}" deep-imports "${spec}" inside module "${targetTail}" (import "@modules/${targetTail}" public API instead)`,
        });
      } else {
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

// ---------------------------------------------------------------------------
// Import graph: tsconfig extends/JSONC, alias resolution, extension/index
// resolution, dangling detection and cycle detection (project-tree model).
// ---------------------------------------------------------------------------
const SOURCE_EXT_RE = /\.(?:[cm]?js|jsx|[cm]?ts|tsx)$/i;
const RESOLVE_EXTS = ['.ts', '.tsx', '.js', '.mjs', '.cjs', '.jsx', '.json'];
const INDEX_FILES = ['index.ts', 'index.tsx', 'index.js', 'index.mjs', 'index.cjs', 'index.jsx'];

function stripJsonc(text) {
  let out = '';
  let i = 0;
  let inString = false;
  while (i < text.length) {
    const ch = text[i];
    if (inString) {
      out += ch;
      if (ch === '\\' && i + 1 < text.length) {
        out += text[i + 1];
        i += 2;
        continue;
      }
      if (ch === '"') inString = false;
      i += 1;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      i = end === -1 ? text.length : end + 2;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out.replace(/,(\s*[}\]])/g, '$1');
}

function readTsconfigJsonc(file) {
  try {
    return JSON.parse(stripJsonc(readFileSync(file, 'utf8')));
  } catch {
    return null;
  }
}

// Loads compilerOptions.paths from a tsconfig chain (extends followed recursively).
export function tsconfigPaths(root) {
  const seen = new Set();
  let paths = null;
  const merge = (file) => {
    if (!file || seen.has(file)) return;
    seen.add(file);
    const cfg = readTsconfigJsonc(file);
    if (!cfg || typeof cfg !== 'object') return;
    if (Array.isArray(cfg.extends)) {
      for (const ext of cfg.extends) merge(resolveConfigExtends(root, file, ext));
    } else if (typeof cfg.extends === 'string') {
      merge(resolveConfigExtends(root, file, cfg.extends));
    }
    const p = cfg.compilerOptions && cfg.compilerOptions.paths;
    if (p && typeof p === 'object' && !Array.isArray(p)) paths = { ...(paths || {}), ...p };
  };
  merge(join(root, 'tsconfig.json'));
  if (!paths) return {};
  const aliases = {};
  for (const key of Object.keys(paths)) {
    const targets = paths[key];
    if (!Array.isArray(targets) || !targets.length) continue;
    const first = String(targets[0]).replace(/\/\*$/, '').replace(/\\/g, '/');
    if (!first) continue;
    aliases[key.replace(/\/\*$/, '')] = normalizePosixPath(first);
  }
  return aliases;
}

function resolveConfigExtends(root, fromFile, ext) {
  if (typeof ext !== 'string' || !ext) return null;
  const baseDir = dirname(fromFile);
  const candidates = [];
  if (ext.startsWith('.')) {
    candidates.push(join(baseDir, ext), join(baseDir, ext + '.json'));
  } else {
    candidates.push(join(root, ext), join(root, ext + '.json'));
  }
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return null;
}

// TypeScript ESM-style specifiers use ".js" for a ".ts"/".tsx" source file.
const TS_EXT_REMAP = [
  [/\.js$/, ['.ts', '.tsx']],
  [/\.mjs$/, ['.mts']],
  [/\.cjs$/, ['.cts']],
];

function resolveWithExt(root, base) {
  if (existsSync(join(root, base)) && !base.endsWith('/')) {
    try {
      if (lstatSync(join(root, base)).isFile()) return base;
    } catch {
      // ignore
    }
  }
  for (const ext of RESOLVE_EXTS) {
    if (existsSync(join(root, base + ext))) return base + ext;
  }
  for (const [re, exts] of TS_EXT_REMAP) {
    if (re.test(base)) {
      const stem = base.replace(re, '');
      for (const ext of exts) {
        if (existsSync(join(root, stem + ext))) return stem + ext;
      }
    }
  }
  for (const idx of INDEX_FILES) {
    const candidate = `${base}/${idx}`;
    if (existsSync(join(root, candidate))) return candidate;
  }
  return null;
}

function buildEffectiveAliases(root, policy) {
  const configured = policy.modules && policy.modules.aliases;
  if (configured && Object.keys(configured).length) return configured;
  return tsconfigPaths(root);
}

function resolveImportTarget(root, spec, fromFile, aliases) {
  if (typeof spec !== 'string' || !spec) return null;
  let base;
  if (spec.startsWith('.')) {
    const dir = toPosix(dirname(fromFile));
    base = normalizePosixPath((dir === '.' ? '' : dir + '/') + spec);
  } else if (aliases && typeof aliases === 'object') {
    const keys = Object.keys(aliases)
      .map((k) => k.replace(/\/+$/, ''))
      .filter(Boolean)
      .sort((a, b) => b.length - a.length || (a < b ? -1 : a > b ? 1 : 0));
    let matched = null;
    for (const key of keys) {
      if (spec === key || spec.startsWith(key + '/')) {
        matched = normalizePosixPath(String(aliases[key]) + spec.slice(key.length));
        break;
      }
    }
    if (!matched) return null;
    base = matched;
  } else {
    return null;
  }
  return resolveWithExt(root, base) || base;
}

// Builds the local import graph for JS/TS files: edges are resolved repo-relative paths.
export function buildImportGraph(root, policy, files = listFiles(root)) {
  const aliases = buildEffectiveAliases(root, policy);
  const fileSet = new Set(files);
  const edges = new Map(); // file -> [{ spec, target, resolved, line }]
  const dangling = [];
  for (const file of files) {
    if (!SOURCE_EXT_RE.test(file)) continue;
    let src;
    try {
      src = readFileSync(join(root, file), 'utf8');
    } catch {
      continue;
    }
    const out = [];
    for (const { spec, line, typeOnly } of scanImportSpecs(src)) {
      const target = resolveImportTarget(root, spec, file, aliases);
      if (!target) continue;
      const resolved = fileSet.has(target) || existsSync(join(root, target));
      out.push({ spec, target, resolved, line, typeOnly });
      if (!resolved) dangling.push({ file, line, spec, target });
    }
    edges.set(file, out);
  }
  return { edges, dangling };
}

function listDirs(files) {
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
  return dirs;
}

function ruleAppliesTo(rule, file, files) {
  if (matchesAny(file, compileGlobs(rule.exclude || []))) return false;
  const when = rule.when;
  if (when && when.exists) {
    const globs = Array.isArray(when.exists) ? when.exists : [when.exists];
    const compiled = compileGlobs(globs);
    let found = false;
    for (const f of files) {
      if (matchesAny(f, compiled)) {
        found = true;
        break;
      }
    }
    if (!found) return false;
  }
  return true;
}

// Scoped project-tree model rules: depth caps, layer-dependency import bans,
// per-directory required files, required dirs, allow-files, naming, dir-depth,
// mirror, dangling imports and import cycles.
export function ruleViolations(root, policy, files = listFiles(root)) {
  const rules = policy.rules || [];
  if (!rules.length) return [];
  const violations = [];
  const ignore = compileGlobs(policy.layout.ignore);
  const aliases = buildEffectiveAliases(root, policy);
  const fileSet = new Set(files);
  const dirsSet = listDirs(files);
  let graph = null;
  const getGraph = () => {
    if (!graph) graph = buildImportGraph(root, policy, files);
    return graph;
  };
  const push = (rule, ruleId, v) => {
    violations.push({ rule: ruleId, severity: rule.severity || 'error', ...v });
  };
  for (const rule of rules) {
    const ruleId = `rules/${rule.id}`;
    if (rule.type === 'depth') {
      const scope = compileGlob(rule.scope);
      for (const file of files) {
        if (matchesAny(file, ignore) || !scope.test(file)) continue;
        if (!ruleAppliesTo(rule, file, files)) continue;
        const depth = file.split('/').length;
        if (depth > rule.max) {
          push(rule, ruleId, { file, detail: `path depth ${depth} exceeds max ${rule.max}` });
        }
      }
    } else if (rule.type === 'dir-depth') {
      const scope = compileGlob(rule.scope || '**');
      for (const dir of [...dirsSet].sort()) {
        if (!scope.test(dir)) continue;
        if (!ruleAppliesTo(rule, dir, files)) continue;
        const depth = dir.split('/').length;
        if (depth > rule.max) {
          push(rule, ruleId, { file: dir + '/', detail: `directory depth ${depth} exceeds max ${rule.max}` });
        }
      }
    } else if (rule.type === 'layer-dependency') {
      const from = compileGlobs(rule.from);
      const forbid = compileGlobs(rule.forbid);
      for (const file of files) {
        if (!matchesAny(file, from)) continue;
        if (!SOURCE_EXT_RE.test(file)) continue;
        if (!ruleAppliesTo(rule, file, files)) continue;
        let src;
        try {
          src = readFileSync(join(root, file), 'utf8');
        } catch {
          continue;
        }
        for (const { spec, line } of scanImportSpecs(src)) {
          const target = resolveRuleSpec(spec, file, aliases);
          if (!target) continue;
          const forbidGlob = rule.forbid.find((g) => matchesAny(target, [compileGlob(g)]));
          if (forbidGlob) {
            push(rule, ruleId, {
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
      for (const dir of [...dirsSet].sort()) {
        if (!dirsRe.test(dir) || matchesAny(dir, exclude)) continue;
        if (!ruleAppliesTo(rule, dir, files)) continue;
        for (const req of rule.require) {
          const rel = `${dir}/${req}`;
          const existsOnDisk = existsSync(join(root, rel));
          if (!existsOnDisk && !fileSet.has(rel)) {
            push(rule, ruleId, { file: rel, detail: `required file "${req}" missing in ${dir}` });
          }
        }
      }
    } else if (rule.type === 'require-dirs') {
      for (const pat of rule.dirs) {
        const re = compileGlob(pat);
        let ok = false;
        for (const dir of dirsSet) {
          if (re.test(dir)) {
            ok = true;
            break;
          }
        }
        if (!ok) push(rule, ruleId, { file: pat, detail: `required directory "${pat}" not found` });
      }
    } else if (rule.type === 'allow-files') {
      const scopeRe = compileGlob(rule.scope);
      const allow = compileGlobs(rule.allow);
      const deny = compileGlobs(rule.deny || []);
      for (const file of files) {
        const parent = toPosix(dirname(file));
        if (parent === '.' || !scopeRe.test(parent)) continue;
        if (!ruleAppliesTo(rule, file, files)) continue;
        const base = file.slice(file.lastIndexOf('/') + 1);
        if (matchesAny(base, deny)) {
          push(rule, ruleId, { file, detail: `file "${base}" is denied in ${parent}` });
        } else if (!matchesAny(base, allow)) {
          push(rule, ruleId, { file, detail: `file "${base}" is not allowed in ${parent}` });
        }
      }
    } else if (rule.type === 'naming') {
      const scopeRe = compileGlob(rule.scope || '**');
      const fileRe = rule.filePattern ? new RegExp(rule.filePattern) : null;
      const dirRe = rule.dirPattern ? new RegExp(rule.dirPattern) : null;
      for (const file of files) {
        if (!scopeRe.test(file) || !ruleAppliesTo(rule, file, files)) continue;
        const base = file.slice(file.lastIndexOf('/') + 1);
        if (fileRe && !fileRe.test(base)) {
          push(rule, ruleId, { file, detail: `filename "${base}" does not match ${rule.filePattern}` });
        }
        if (dirRe) {
          const parent = toPosix(dirname(file));
          if (parent !== '.') {
            const leaf = parent.slice(parent.lastIndexOf('/') + 1);
            if (!dirRe.test(leaf)) {
              push(rule, ruleId, { file, detail: `directory "${leaf}" does not match ${rule.dirPattern}` });
            }
          }
        }
      }
    } else if (rule.type === 'mirror') {
      const fromPrefix = rule.from.slice(0, -2).replace(/\/$/, '');
      const fromRe = compileGlob(rule.from);
      for (const file of files) {
        if (!fromRe.test(file) || !SOURCE_EXT_RE.test(file)) continue;
        if (!ruleAppliesTo(rule, file, files)) continue;
        const rel = fromPrefix ? file.slice(fromPrefix.length + 1) : file;
        const noExt = rel.replace(/\.[^.]+$/, '');
        const ext = rel.slice(rel.lastIndexOf('.'));
        const expected = `${rule.to}/${noExt}${rule.suffix}${ext}`;
        if (!fileSet.has(expected) && !existsSync(join(root, expected))) {
          push(rule, ruleId, { file, detail: `missing mirror "${expected}"` });
        } else if (!fileSet.has(expected)) {
          push(rule, ruleId, { file, detail: `missing mirror "${expected}"` });
        }
      }
    } else if (rule.type === 'no-dangling-imports') {
      const scopeRe = compileGlob(rule.scope || '**');
      const g = getGraph();
      for (const d of g.dangling) {
        if (!scopeRe.test(d.file)) continue;
        if (!ruleAppliesTo(rule, d.file, files)) continue;
        push(rule, ruleId, { file: d.file, line: d.line, detail: `dangling import "${d.spec}" -> "${d.target}"` });
      }
    } else if (rule.type === 'no-import-cycles') {
      const scopeRe = compileGlob(rule.scope || '**');
      const g = getGraph();
      const nodes = files.filter((f) => scopeRe.test(f) && SOURCE_EXT_RE.test(f));
      const nodeSet = new Set(nodes);
      const adj = new Map();
      const includeTypeOnly = rule.includeTypeOnly === true;
      for (const n of nodes) {
        adj.set(
          n,
          (g.edges.get(n) || [])
            .filter((e) => includeTypeOnly || !e.typeOnly)
            .map((e) => e.target)
            .filter((t) => nodeSet.has(t) && t !== n),
        );
      }
      const index = new Map();
      const low = new Map();
      const onStack = new Set();
      const stack = [];
      const cycles = new Set();
      let counter = 0;
      const strong = (v) => {
        index.set(v, counter);
        low.set(v, counter);
        counter += 1;
        stack.push(v);
        onStack.add(v);
        for (const w of adj.get(v) || []) {
          if (!index.has(w)) {
            strong(w);
            low.set(v, Math.min(low.get(v), low.get(w)));
          } else if (onStack.has(w)) {
            low.set(v, Math.min(low.get(v), index.get(w)));
          }
        }
        if (low.get(v) === index.get(v)) {
          const comp = [];
          let w;
          do {
            w = stack.pop();
            onStack.delete(w);
            comp.push(w);
          } while (w !== v);
          if (comp.length > 1) {
            const sorted = comp.slice().sort();
            const key = sorted.join('\0');
            if (!cycles.has(key)) {
              cycles.add(key);
              push(rule, ruleId, {
                file: sorted[0],
                detail: `import cycle among ${sorted.length} files: ${sorted.join(', ')}`,
              });
            }
          }
        }
      };
      for (const n of nodes) {
        if (!index.has(n)) strong(n);
      }
    }
  }
  return violations;
}

// JSON-serializable project-tree model summary (used by `treewarden model --json`).
export function summarizeModel(root, policy, files = listFiles(root)) {
  const dirs = [...listDirs(files)].sort();
  const topLevel = new Set(files.map((f) => f.split('/')[0]));
  const depths = files.map((f) => f.split('/').length);
  const maxDepth = depths.length ? Math.max(...depths) : 0;
  const graph = buildImportGraph(root, policy, files);
  let edges = 0;
  for (const list of graph.edges.values()) edges += list.length;
  const ruleInfo = (policy.rules || []).map((r) => {
    const out = { id: r.id, type: r.type, severity: r.severity || 'error' };
    if (r.scope) out.scope = r.scope;
    if (r.exclude) out.exclude = r.exclude;
    return out;
  });
  return {
    files: files.length,
    dirs: dirs.length,
    topLevel: [...topLevel].sort(),
    maxDepth,
    aliases: buildEffectiveAliases(root, policy),
    modules: { root: policy.modules.root, isolated: policy.modules.isolated },
    rules: ruleInfo,
    importGraph: {
      files: graph.edges.size,
      edges,
      dangling: graph.dangling.length,
    },
  };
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
