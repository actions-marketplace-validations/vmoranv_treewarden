import { existsSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { detectAgents, detectLanguage, defaultPreset } from './core/detect.mjs';
import { applyExceptions, boundaryViolations, layoutViolations, listFiles } from './core/scan.mjs';
import { normalizePolicy, loadPolicy, presetNames } from './core/policy.mjs';
import { driftEntries, sync } from './core/generate.mjs';
import { loadBaseline, saveBaseline, splitByBaseline } from './core/ratchet.mjs';
import { writeIfChanged } from './core/util.mjs';

const BOOLEAN_FLAGS = new Set(['force', 'verbose', 'strict', 'update', 'help']);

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
    if (!BOOLEAN_FLAGS.has(key) && next !== undefined && !next.startsWith('--')) {
      flags[key] = next;
      i++;
    } else {
      flags[key] = true;
    }
  }
  return { positional, flags };
}

function evaluate(root, policy) {
  const files = listFiles(root);
  const raw = [...layoutViolations(root, policy, files), ...boundaryViolations(root, policy, files)];
  const { kept, excepted } = applyExceptions(raw, policy);
  const drift = driftEntries(root, policy);
  let known = [];
  let fresh = kept;
  if (policy.ratchet.enabled) {
    const frozen = loadBaseline(root, policy);
    ({ known, fresh } = splitByBaseline(kept, frozen));
  }
  return { files: files.length, drift, fresh, known, excepted, all: kept };
}

function printEvaluation(result, opts = {}) {
  const out = [];
  if (result.drift.length) {
    out.push('Drift:');
    for (const d of result.drift) out.push(`  ${d.file} (${d.reason}) — run: treewarden sync`);
  }
  if (result.fresh.length) {
    out.push(`Violations (new): ${result.fresh.length}`);
    for (const v of result.fresh) out.push(`  [${v.rule}] ${v.file} — ${v.detail}`);
  }
  if (result.known.length && opts.verbose) {
    out.push(`Frozen (ratchet baseline): ${result.known.length}`);
    for (const v of result.known) out.push(`  [${v.rule}] ${v.file} — ${v.detail}`);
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

function init(root, flags, log) {
  root = resolve(root);
  const file = join(root, 'treewarden.json');
  if (existsSync(file) && flags.force !== true) {
    throw new Error(`treewarden.json already exists in ${root}; pass --force to overwrite`);
  }
  const language = flags.language && flags.language !== 'auto' ? String(flags.language) : detectLanguage(root);
  const preset = flags.preset || defaultPreset(language);
  if (!presetNames().includes(preset)) {
    throw new Error(`unknown preset "${preset}" (supported: ${presetNames().join(', ')})`);
  }
  const agents = flags.agent ? String(flags.agent).split(',').map((s) => s.trim()) : detectAgents(root);
  // Build the file from the normalized preset; language/agents are resolved now so the file is explicit.
  const policy = normalizePolicy({ preset, language: 'auto', agents }, { language, agents });
  const doc = {
    $schema: './schema/treewarden.schema.json',
    version: policy.version,
    preset: policy.preset,
    language: policy.language,
    agents: policy.agents,
    layout: policy.layout,
    modules: policy.modules,
    guard: policy.guard,
    exceptions: [],
    ratchet: policy.ratchet,
    integrations: policy.integrations,
  };
  writeIfChanged(file, JSON.stringify(doc, null, 2) + '\n');
  const changed = sync(root, policy);
  log(`wrote treewarden.json (preset: ${preset}, language: ${language}, agents: ${agents.join(',')})`);
  log(`synced: ${changed.length ? changed.join(', ') : '(no changes)'}`);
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
        const lines = printEvaluation(res, { verbose: flags.verbose === true, audit: flags.audit === true });
        lines.push(
          res.fresh.length || res.drift.length
            ? `check: FAIL (${res.fresh.length} new violations, ${res.drift.length} drift)`
            : `check: OK (${res.files} files, ${res.known.length} frozen, ${res.excepted.length} exceptions)`
        );
        log(lines.join('\n'));
        return exitCodeFor(res);
      }
      case 'ratchet': {
        if (flags.update !== true && positional[1] !== 'update') {
          throw new Error('usage: treewarden ratchet --update  (freezes current violations in the baseline)');
        }
        const policy = loadPolicy(root);
        const res = evaluate(root, policy);
        const count = saveBaseline(root, policy, res.all);
        log(`ratchet: froze ${count} violation(s) in ${policy.ratchet.baseline}`);
        return 0;
      }
      case 'audit':
        return audit(positional[1] || flags.root, flags, log);
      case 'doctor': {
        const policy = loadPolicy(root);
        const checks = [
          ['treewarden.json', existsSync(join(root, 'treewarden.json'))],
          ...policy.agents.map((a) => [
            a === 'claude' ? '.claude/settings.json' : '.cursor/hooks.json',
            existsSync(join(root, a === 'claude' ? '.claude/settings.json' : '.cursor/hooks.json')),
          ]),
          [policy.ratchet.baseline, !policy.ratchet.enabled || existsSync(resolve(root, policy.ratchet.baseline))],
        ];
        for (const [label, ok] of checks) log(`${ok ? 'ok  ' : 'MISS'} ${label}`);
        return checks.every(([, ok]) => ok) ? 0 : 1;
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
            '  init [--preset <name>] [--language <lang>] [--agent claude,cursor] [--force]',
            `      create treewarden.json and sync generated files (presets: ${presetNames().join(', ')})`,
            '  sync                 regenerate guard hooks, GitHub workflow, AGENTS.md block',
            '  check [--verbose]    drift + layout + module boundaries + ratchet; exit 1 on failure',
            '  ratchet --update     freeze current violations in the baseline (legacy adoption)',
            '  audit [dir] [--strict]  scan a directory tree for repo policies and report a pass table',
            '  doctor               verify policy file, hooks and baseline exist',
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
