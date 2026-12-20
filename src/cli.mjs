import { existsSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { detectAgents, detectLanguage, defaultPreset } from './core/detect.mjs';
import {
  applyExceptions,
  boundaryViolations,
  boundaryWarnings,
  layoutViolations,
  listFiles,
  ruleViolations,
  summarizeModel,
} from './core/scan.mjs';
import { normalizePolicy, loadPolicy, presetNames } from './core/policy.mjs';
import { driftEntries, hookConfigIssues, sync } from './core/generate.mjs';
import { loadBaseline, saveBaseline, splitByBaseline, violationKey } from './core/ratchet.mjs';
import { compileGlob, compileGlobs, matchesAny, toPosix, writeIfChanged } from './core/util.mjs';
import { updateActions } from './core/updateActions.mjs';

const BOOLEAN_FLAGS = new Set(['force', 'verbose', 'strict', 'update', 'help', 'audit', 'full', 'no-hook', 'json']);
const SCHEMA_URL = 'https://raw.githubusercontent.com/vmoranv/treewarden/v1/schema/treewarden.schema.json';
const pos = (v) => `${v.file}${v.line ? ':' + v.line : ''}`;

function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith('--')) {
      positional.push(arg);
      continue;
    }
    const eq = arg.indexOf('=');
    if (eq !== -1) {
      flags[arg.slice(2, eq)] = arg.slice(eq + 1);
      continue;
    }
    const key = arg.slice(2);
    const next = argv[i + 1];
    if (key === 'no-hook') {
      flags.hooks = false;
      continue;
    }
    if (!BOOLEAN_FLAGS.has(key) && next !== undefined && !next.startsWith('--')) {
      flags[key] = next;
      i++;
    } else {
      flags[key] = true;
    }
  }
  return { positional, flags };
}

function evaluate(root, policy, opts = {}) {
  const files = listFiles(root);
  const raw = [
    ...layoutViolations(root, policy, files),
    ...boundaryViolations(root, policy, files),
    ...ruleViolations(root, policy, files),
  ];
  const { kept, excepted } = applyExceptions(raw, policy);
  const drift = driftEntries(root, policy);
  const warnings = kept.filter((v) => v.severity === 'warn');
  const errors = kept.filter((v) => v.severity !== 'warn');
  let known = [];
  let fresh = errors;
  if (policy.ratchet.enabled && !opts.skipBaseline) {
    const frozen = loadBaseline(root, policy);
    ({ known, fresh } = splitByBaseline(errors, frozen));
  }
  return { files: files.length, drift, fresh, known, warnings, excepted, all: errors };
}

function printEvaluation(result, opts = {}) {
  const out = [];
  if (result.drift.length) {
    out.push('Drift:');
    for (const d of result.drift) out.push(`  ${d.file} (${d.reason}) — run: treewarden sync`);
  }
  if (result.fresh.length) {
    out.push(`Violations (new): ${result.fresh.length}`);
    for (const v of result.fresh) out.push(`  [${v.rule}] ${pos(v)} — ${v.detail}`);
  }
  if (result.known.length && opts.verbose) {
    out.push(`Frozen (ratchet baseline): ${result.known.length}`);
    for (const v of result.known) out.push(`  [${v.rule}] ${pos(v)} — ${v.detail}`);
  }
  if (result.warnings && result.warnings.length) {
    out.push(`Warnings (rules with severity "warn"): ${result.warnings.length}`);
    for (const v of result.warnings) out.push(`  [${v.rule}] ${pos(v)} — ${v.detail}`);
  }
  if (result.excepted.length) {
    out.push(`Audited exceptions: ${result.excepted.length}`);
    for (const v of result.excepted) out.push(`  [${v.rule}] ${v.file} — owner ${v.exception.owner}: ${v.exception.reason}`);
  }
  if (opts.audit) {
    out.push('Exception audit list:');
    if (!result.excepted.length) out.push('  (none)');
    for (const v of result.excepted) out.push(`  ${v.file} | ${v.exception.owner} | ${v.exception.reason}`);
  }
  return out;
}

function exitCodeFor(result) {
  return result.drift.length || result.fresh.length ? 1 : 0;
}

function ruleMatchesPath(rule, rel) {
  const scope = rule.scope || '**';
  if (rule.type === 'depth' || rule.type === 'dir-depth' || rule.type === 'naming') {
    return compileGlob(scope).test(rel);
  }
  if (rule.type === 'layer-dependency') {
    return matchesAny(rel, compileGlobs(rule.from));
  }
  if (rule.type === 'require-files') {
    const parent = toPosix(dirname(rel));
    return parent !== '.' && compileGlob(rule.dirs).test(parent);
  }
  if (rule.type === 'allow-files') {
    const parent = toPosix(dirname(rel));
    return parent !== '.' && compileGlob(rule.scope).test(parent);
  }
  if (rule.type === 'mirror') {
    return compileGlob(rule.from).test(rel);
  }
  if (rule.type === 'require-dirs') {
    return rule.dirs.some((g) => compileGlob(g).test(rel.split('/')[0]));
  }
  return false;
}

function explainPath(root, policy, rel) {
  const info = {
    path: rel,
    layout: {
      allowMatch: (policy.layout.allow || []).filter((g) => compileGlob(g).test(rel)),
      denyMatch: (policy.layout.deny || []).some((g) => compileGlob(g).test(rel)),
      ignoreMatch: (policy.layout.ignore || []).some((g) => compileGlob(g).test(rel)),
    },
    inModule: false,
    aliases: [],
    rules: [],
    violations: [],
  };
  info.allowMatch = info.layout.allowMatch;
  info.denyMatch = info.layout.denyMatch;
  info.ignoreMatch = info.layout.ignoreMatch;
  const modulesPrefix = policy.modules.root + '/';
  info.inModule = rel.startsWith(modulesPrefix);
  for (const [key, value] of Object.entries(policy.modules.aliases || {})) {
    if (rel.startsWith(value + '/') || rel === value) info.aliases.push(`${key} -> ${value}`);
  }
  for (const rule of policy.rules || []) {
    if (ruleMatchesPath(rule, rel)) info.rules.push({ id: rule.id, type: rule.type, severity: rule.severity || 'error' });
  }
  const files = listFiles(root);
  const raw = [...layoutViolations(root, policy, files), ...boundaryViolations(root, policy, files), ...ruleViolations(root, policy, files)];
  const ancestors = new Set();
  let d = toPosix(dirname(rel));
  while (d && d !== '.' && d !== '..') {
    ancestors.add(d + '/');
    const idx = d.lastIndexOf('/');
    d = idx === -1 ? '' : d.slice(0, idx);
  }
  info.violations = raw.filter((v) => v.file === rel || ancestors.has(v.file));
  return info;
}

function buildTreeJson(files, sub) {
  const rootNode = { name: sub || '.', type: 'dir', children: {} };
  for (const f of files) {
    const rel = sub ? f.slice(sub.length + 1) : f;
    const parts = rel.split('/');
    let node = rootNode;
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      const last = i === parts.length - 1;
      node.children = node.children || {};
      if (!node.children[part]) {
        node.children[part] = last ? { name: part, type: 'file' } : { name: part, type: 'dir', children: {} };
      }
      node = node.children[part];
    }
  }
  const toArray = (node) => {
    if (node.type === 'file') return { name: node.name, type: 'file' };
    const kids = Object.values(node.children || {})
      .sort((a, b) => a.name.localeCompare(b.name))
      .map(toArray);
    return { name: node.name, type: 'dir', children: kids };
  };
  return toArray(rootNode);
}

function renderTree(files, sub) {
  const tree = buildTreeJson(files, sub);
  const lines = [];
  const walk = (node, prefix) => {
    if (node.type === 'file') {
      lines.push(prefix + node.name);
      return;
    }
    if (node.name !== '.') lines.push(prefix + node.name + '/');
    const kids = node.children || [];
    for (const kid of kids) {
      if (kid.type === 'dir') {
        walk(kid, prefix + (node.name === '.' ? '' : '  '));
      } else {
        lines.push(prefix + (node.name === '.' ? '' : '  ') + kid.name);
      }
    }
  };
  walk(tree, '');
  return lines.join('\n') || '(empty)';
}

function jsonEval(res, ok) {
  const pick = (v) => ({ rule: v.rule, file: v.file, ...(v.line ? { line: v.line } : {}), detail: v.detail, severity: v.severity || 'error' });
  return JSON.stringify(
    {
      ok,
      files: res.files,
      violations: res.fresh.map(pick),
      frozen: res.known.map(pick),
      warnings: (res.warnings || []).map(pick),
      exceptions: res.excepted.map((v) => ({ ...pick(v), owner: v.exception.owner, reason: v.exception.reason })),
      drift: res.drift,
    },
    null,
    2
  );
}

function init(root, flags, log) {
  root = resolve(root);
  const file = join(root, 'treewarden.json');
  if (existsSync(file) && flags.force !== true) {
    throw new Error(`treewarden.json already exists in ${root}; pass --force to overwrite`);
  }
  const language = flags.language && flags.language !== 'auto' ? String(flags.language) : detectLanguage(root);
  const preset = flags.preset || defaultPreset(language, root);
  if (!presetNames().includes(preset)) {
    throw new Error(`unknown preset "${preset}" (supported: ${presetNames().join(', ')})`);
  }
  const agents = flags.agent ? String(flags.agent).split(',').map((s) => s.trim()) : detectAgents(root);
  const hooks = flags.hooks !== false;
  // Build the file from the normalized preset; language/agents are resolved now so the file is explicit.
  const policy = normalizePolicy(
    { version: 1, preset, language: 'auto', agents, integrations: { hooks } },
    { language, agents }
  );
  const doc = {
    $schema: SCHEMA_URL,
    version: policy.version,
    preset: policy.preset,
    language: policy.language,
    agents: policy.agents,
    layout: policy.layout,
    modules: policy.modules,
    guard: policy.guard,
    exceptions: [],
    ratchet: policy.ratchet,
    integrations: {
      agentsMd: policy.integrations.agentsMd,
      ci: policy.integrations.ci,
      dependencyCruiser: policy.integrations.dependencyCruiser,
      hooks: policy.integrations.hooks,
    },
  };
  writeIfChanged(file, JSON.stringify(doc, null, 2) + '\n');
  const changed = sync(root, policy);
  log(`wrote treewarden.json (preset: ${preset}, language: ${language}, agents: ${agents.join(',')})`);
  if (policy.integrations.hooks) {
    log('hooks: enabled — writes .claude/settings.json PreToolUse guard (use --no-hook to skip)');
  } else {
    log('hooks: disabled — no agent hook files written; AGENTS.md/CI still enforce the policy');
  }
  log(`synced: ${changed.length ? changed.join(', ') : '(no changes)'}`);
  for (const warning of boundaryWarnings(policy)) log(`warn: ${warning}`);
  return 0;
}

function audit(rootArg, flags, log) {
  const root = resolve(rootArg || '.');
  const skip = new Set(['.git', 'node_modules']);
  const repos = [];
  const stack = [root];
  let scanned = 0;
  while (stack.length) {
    const dir = stack.pop();
    if (existsSync(join(dir, 'treewarden.json'))) {
      try {
        const policy = loadPolicy(dir);
        const res = evaluate(dir, policy);
        const status = exitCodeFor(res) ? 'fail' : 'pass';
        repos.push({
          repo: dir,
          status,
          violations: res.fresh.length,
          frozen: res.known.length,
          drift: res.drift.length,
          exceptions: res.excepted.length,
        });
      } catch (err) {
        repos.push({ repo: dir, status: 'error', error: err.message });
      }
      scanned += 1;
      continue; // nested repos are separate
    }
    let entries = [];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      if (!e.isDirectory() || skip.has(e.name)) continue;
      stack.push(join(dir, e.name));
    }
  }
  const passed = repos.filter((r) => r.status === 'pass').length;
  const lines = [`audit: ${passed}/${repos.length} repos pass`];
  for (const r of repos) lines.push(`  ${r.status.padEnd(5)} ${r.repo}${r.error ? ' — ' + r.error : ` — new=${r.violations} frozen=${r.frozen} drift=${r.drift} exceptions=${r.exceptions}`}`);
  log(lines.join('\n'));
  return flags.strict && repos.some((r) => r.status !== 'pass') ? 1 : 0;
}

export function run(argv, opts = {}) {
  const root = resolve(opts.cwd || process.cwd());
  const { positional, flags } = parseArgs(argv);
  const cmd = positional[0] || 'help';
  const log = opts.log || ((s) => process.stdout.write(s + '\n'));
  try {
    switch (cmd) {
      case 'init':
        return init(root, flags, log);
      case 'sync': {
        const policy = loadPolicy(root);
        const changed = sync(root, policy);
        log(changed.length ? 'synced:\n' + changed.map((c) => '  ' + c).join('\n') : 'sync: already up to date');
        return 0;
      }
      case 'check': {
        const policy = loadPolicy(root);
        const res = evaluate(root, policy);
        const ok = exitCodeFor(res) === 0;
        if (flags.format === 'json' || flags.json === true) {
          log(jsonEval(res, ok));
          return ok ? 0 : 1;
        }
        const lines = printEvaluation(res, { verbose: flags.verbose === true, audit: flags.audit === true });
        lines.push(
          res.fresh.length || res.drift.length
            ? `check: FAIL (${res.fresh.length} new violations, ${res.drift.length} drift)`
            : `check: OK (${res.files} files, ${res.known.length} frozen, ${res.excepted.length} exceptions)`
        );
        log(lines.join('\n'));
        return exitCodeFor(res);
      }
      case 'why': {
        const target = positional[1];
        if (!target) throw new Error('usage: treewarden why <path> [--json]');
        const policy = loadPolicy(root);
        const rel = toPosix(resolve(root, target)).replace(toPosix(root) + '/', '');
        const info = explainPath(root, policy, rel);
        if (flags.json === true || flags.format === 'json') {
          log(JSON.stringify(info, null, 2));
        } else {
          const lines = [`path: ${rel}`];
          lines.push(`layout.ignore match: ${info.layout.ignoreMatch ? 'yes' : 'no'}`);
          lines.push(`layout.deny match: ${info.layout.denyMatch ? 'yes' : 'no'}`);
          lines.push(`layout.allow match: ${info.layout.allowMatch.join(', ') || '(none)'}`);
          lines.push(`in modules.root (${policy.modules.root}): ${info.inModule ? 'yes' : 'no'}`);
          if (info.aliases.length) lines.push(`alias matches: ${info.aliases.join(', ')}`);
          lines.push(`matching rules: ${info.rules.map((r) => `${r.id} (${r.type}, ${r.severity})`).join(', ') || '(none)'}`);
          if (info.violations.length) {
            lines.push('current violations:');
            for (const v of info.violations) lines.push(`  [${v.rule}] ${v.file}${v.line ? ':' + v.line : ''} — ${v.detail}`);
          } else {
            lines.push('current violations: (none)');
          }
          log(lines.join('\n'));
        }
        return 0;
      }
      case 'tree': {
        const policy = loadPolicy(root);
        const sub = positional[1] ? toPosix(positional[1]).replace(/\/+$/, '') : '';
        const files = listFiles(root).filter((f) => !sub || f === sub || f.startsWith(sub + '/'));
        if (flags.json === true) {
          log(JSON.stringify(buildTreeJson(files, sub), null, 2));
          return 0;
        }
        log(renderTree(files, sub));
        return 0;
      }
      case 'model': {
        const policy = loadPolicy(root);
        const model = summarizeModel(root, policy);
        if (flags.json === true || flags.format === 'json') {
          log(JSON.stringify(model, null, 2));
        } else {
          const lines = [
            `files: ${model.files}, dirs: ${model.dirs}, max depth: ${model.maxDepth}`,
            `top-level: ${model.topLevel.join(', ')}`,
            `modules: root=${model.modules.root} isolated=${model.modules.isolated}`,
            `aliases: ${Object.entries(model.aliases).map(([k, v]) => `${k}->${v}`).join(', ') || '(none)'}`,
            `rules: ${model.rules.map((r) => `${r.id}:${r.type}:${r.severity}`).join(', ') || '(none)'}`,
            `import graph: ${model.importGraph.edges} edges across ${model.importGraph.files} files, ${model.importGraph.dangling} dangling`,
          ];
          log(lines.join('\n'));
        }
        return 0;
      }
      case 'ratchet': {
        if (flags.update !== true && positional[1] !== 'update') {
          throw new Error('usage: treewarden ratchet --update  (freezes current violations in the baseline)');
        }
        const policy = loadPolicy(root);
        const full = flags.full === true;
        // --full regenerates from scratch, so an old/invalid baseline (e.g. format v1) must not block it.
        const res = evaluate(root, policy, { skipBaseline: full });
        const baselinePath = resolve(root, policy.ratchet.baseline);
        const hasBaseline = existsSync(baselinePath);
        let toFreeze = res.all;
        if (hasBaseline && !full) {
          const previous = loadBaseline(root, policy);
          // shrink-only by default: a new violation must not be laundered into an existing baseline.
          toFreeze = res.all.filter((v) => previous.has(violationKey(v)));
        }
        const count = saveBaseline(root, policy, toFreeze);
        log(
          `ratchet: froze ${count} violation(s) in ${policy.ratchet.baseline}` +
            (hasBaseline && !full ? ` (shrink-only: ${res.all.length - toFreeze.length} new violation(s) not frozen; use --full to include)` : '')
        );
        return 0;
      }
      case 'audit':
        return audit(positional[1] || flags.root, flags, log);
      case 'doctor': {
        const policy = loadPolicy(root);
        const hooksEnabled = policy.integrations.hooks !== false;
        const guardFiles = hooksEnabled
          ? policy.agents.map((a) =>
              a === 'claude' ? '.claude/hooks/treewarden-guard.mjs' : '.cursor/hooks/treewarden-guard.mjs'
            )
          : [];
        const checks = [
          ['treewarden.json', existsSync(join(root, 'treewarden.json'))],
          ...(hooksEnabled
            ? policy.agents.map((a) => [
                a === 'claude' ? '.claude/settings.json' : '.cursor/hooks.json',
                existsSync(join(root, a === 'claude' ? '.claude/settings.json' : '.cursor/hooks.json')),
              ])
            : []),
          ...guardFiles.map((f) => [f, existsSync(join(root, f))]),
          ...(policy.integrations.ci ? [['.github/workflows/treewarden.yml', existsSync(join(root, '.github/workflows/treewarden.yml'))]] : []),
        ];
        for (const [label, ok] of checks) log(`${ok ? 'ok  ' : 'MISS'} ${label}`);
        let baselineOk = true;
        if (policy.ratchet.enabled) {
          const baselinePath = policy.ratchet.baseline;
          if (existsSync(resolve(root, baselinePath))) {
            try {
              loadBaseline(root, policy);
              log(`ok   ${baselinePath}`);
            } catch (err) {
              baselineOk = false;
              log(`MISS ${err.message}`);
            }
          } else {
            // No baseline yet: only flag it when there is something that would need freezing.
            const res = evaluate(root, policy);
            if (res.all.length === 0) {
              log(`ok   ${baselinePath} (not created; no violations)`);
            } else {
              log(`warn ${baselinePath} (not created; ${res.all.length} violations — run treewarden ratchet --update)`);
            }
          }
        }
        const hookIssues = hookConfigIssues(root, policy);
        for (const issue of hookIssues) log(`MISS ${issue}`);
        for (const warning of boundaryWarnings(policy)) log(`warn ${warning}`);
        return checks.every(([, ok]) => ok) && baselineOk && !hookIssues.length ? 0 : 1;
      }
      case 'update-actions': {
        const only = flags.only === true ? undefined : flags.only ? String(flags.only) : undefined;
        const result = updateActions({ root, only });
        for (const c of result.changes) {
          const from = c.from;
          log(`updated ${c.action} ${from} -> ${c.to}`);
        }
        for (const s of result.skipped) log(`skipped ${s} (no tag)`);
        for (const e of result.errors) log(`error: ${e.action}: ${e.message}`);
        if (!result.changes.length && !result.skipped.length && !result.errors.length) log('update-actions: already up to date');
        return result.errors.length ? 1 : 0;
      }
      case 'help':
      case '--help':
      case '-h':
        log(
          [
            'treewarden — one repo policy, every agent',
            '',
            'Usage: treewarden <command> [options]',
            '',
            'Commands:',
            '  init [--preset <name>] [--language <lang>] [--agent claude,cursor] [--force] [--no-hook]',
            `      create treewarden.json and sync generated files (presets: ${presetNames().join(', ')})`,
            '      hooks are written by default (.claude/settings.json / .cursor/hooks.json); --no-hook sets integrations.hooks:false',
            '  sync                 regenerate guard hooks, GitHub workflow, AGENTS.md block',
            '  check [--verbose] [--audit]  drift + layout + module boundaries + rules + ratchet; exit 1 on failure',
            '  ratchet --update [--full]  freeze current violations (shrink-only when a baseline exists)',
            '  audit [dir] [--strict]  scan a directory tree for repo policies and report a pass table',
            '  doctor               verify policy file, guard scripts, hooks fail-closed config (when hooks enabled) and baseline',
            '  update-actions [--only <owner/repo>]  refresh exact-version action pins (vX.Y.Z) to the latest release tag and re-sync',
      '  check --format json | --json   machine-readable check result (violations, frozen, warnings, exceptions, drift)',
      '  why <path> [--json]          explain layout/rules decisions and current violations for a path',
      '  tree [path] [--json]         print the directory tree (respects ignore rules), optionally under a subpath',
      '  model [--json]               print the project-tree model summary (layout, rules, aliases, import graph)',
            '',
            'Docs: https://github.com/vmoranv/treewarden',
          ].join('\n')
        );
        return 0;
      default:
        throw new Error(`unknown command "${cmd}" (run: treewarden help)`);
    }
  } catch (err) {
    if (opts.log) opts.log(`error: ${err.message}`);
    else process.stderr.write(`error: ${err.message}\n`);
    return 2;
  }
}
