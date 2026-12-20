import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { canonicalJson, readJsonFile, writeIfChanged } from './util.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const TEMPLATE_PATH = resolve(HERE, '../../hooks/guard-runtime.mjs');

const GENERATED_HEADER = '<!-- treewarden:begin (generated from treewarden.json — do not edit) -->';
const GENERATED_FOOTER = '<!-- treewarden:end -->';
const CLAUDE_HOOK_CMD = 'node "$CLAUDE_PROJECT_DIR/.claude/hooks/treewarden-guard.mjs" --agent=claude';
const CLAUDE_HOOK_MATCHER = 'Write|Edit|MultiEdit|NotebookEdit';
const CLAUDE_HOOK_HANDLER = { type: 'command', command: CLAUDE_HOOK_CMD, onFailure: 'block' };
const CURSOR_HOOK_COMMAND = 'node .cursor/hooks/treewarden-guard.mjs --agent=cursor';
const CURSOR_HOOK_MATCHER = '^(Write|Edit)$';
const CURSOR_HOOK_TIMEOUT = 10;

// `root` is kept for callers; .gitignore is read by the guard at runtime (guardRoot()/repo root).
export function guardSource(policy, root) {
  return readFileSync(TEMPLATE_PATH, 'utf8');
}

export function ruleSummaries(rules = []) {
  const out = [];
  for (const rule of rules) {
    if (rule.type === 'depth') {
      out.push(`\`${rule.id}\`: max path depth ${rule.max} for \`${rule.scope}\``);
    } else if (rule.type === 'layer-dependency') {
      out.push(
        `\`${rule.id}\`: forbid imports from \`${rule.from.join(', ')}\` to \`${rule.forbid.join(', ')}\``
      );
    } else if (rule.type === 'require-files') {
      out.push(
        `\`${rule.id}\`: require ${rule.require.map((r) => '`' + r + '`').join(', ')} in \`${rule.dirs}\`` +
          (rule.exclude && rule.exclude.length ? ` (excluding \`${rule.exclude.join(', ')}\`)` : '')
      );
    } else if (rule.type === 'dir-depth') {
      out.push(`\`${rule.id}\`: max directory depth ${rule.max} for \`${rule.scope}\``);
    } else if (rule.type === 'require-dirs') {
      out.push(`\`${rule.id}\`: require directories ${rule.dirs.map((d) => '`' + d + '`').join(', ')}`);
    } else if (rule.type === 'allow-files') {
      out.push(
        `\`${rule.id}\`: files in \`${rule.scope}\` must match ${rule.allow.map((g) => '`' + g + '`').join(', ')}` +
          (rule.deny && rule.deny.length ? ` (deny: ${rule.deny.map((g) => '`' + g + '`').join(', ')})` : '')
      );
    } else if (rule.type === 'naming') {
      const parts = [];
      if (rule.filePattern) parts.push(`filePattern \`${rule.filePattern}\``);
      if (rule.dirPattern) parts.push(`dirPattern \`${rule.dirPattern}\``);
      out.push(`\`${rule.id}\`: naming in \`${rule.scope}\` — ${parts.join(', ')}`);
    } else if (rule.type === 'mirror') {
      out.push(`\`${rule.id}\`: files in \`${rule.from}\` must have mirrors under \`${rule.to}\` (suffix \`${rule.suffix}\`)`);
    } else if (rule.type === 'no-dangling-imports') {
      out.push(`\`${rule.id}\`: no dangling local imports under \`${rule.scope}\``);
    } else if (rule.type === 'no-import-cycles') {
      out.push(`\`${rule.id}\`: no import cycles under \`${rule.scope}\``);
    }
  }
  return out;
}

export function agentsMdBlock(policy) {
  const lines = [
    GENERATED_HEADER,
    '## Repository structure (enforced by treewarden)',
    '',
    `Policy: \`treewarden.json\`${policy.description ? ` — ${policy.description}` : ''}`,
    '',
    '- Source belongs under allowed paths only; top-level stray files are rejected by the write guard and CI.',
    `- Allowed: ${policy.layout.allow.map((p) => '`' + p + '`').join(', ')}`,
    `- Ignored: ${policy.layout.ignore.map((p) => '`' + p + '`').join(', ')}`,
  ];
  if (policy.modules.isolated === 'public-api') {
    lines.push(
      `- Modules under \`${policy.modules.root}/\` are isolated behind public APIs: cross-module imports must use the target module's \`index.*\` (e.g. \`@modules/<module>\`); deep imports into internal module files are rejected.`
    );
  } else if (policy.modules.isolated) {
    lines.push(`- Modules under \`${policy.modules.root}/\` are isolated: no relative imports across modules.`);
  }
  for (const summary of ruleSummaries(policy.rules || [])) {
    lines.push(`- Rule ${summary}`);
  }
  const hooksEnabled = policy.integrations.hooks !== false;
  const generated = [];
  if (hooksEnabled && policy.agents.includes('claude')) generated.push('`.claude/**`');
  if (hooksEnabled && policy.agents.includes('cursor')) generated.push('`.cursor/**`');
  if (policy.integrations.ci) generated.push('`.github/workflows/treewarden.yml`');
  if (policy.integrations.dependencyCruiser) generated.push('`.dependency-cruiser.cjs`');
  generated.push('this block');
  lines.push(
    `- Do not edit generated files (${generated.join(', ')}); change \`treewarden.json\` and run \`treewarden sync\`.`,
    '- Verify with `treewarden check`; fix layout violations by moving files, not by adding exceptions.',
    ...(hooksEnabled ? [] : ['- Agent write-guard hooks are disabled (`integrations.hooks: false`); enforcement is via CI (`treewarden check`).']),
    GENERATED_FOOTER
  );
  return lines.join('\n');
}

function isOurClaudeHandler(h) {
  return Boolean(h && typeof h.command === 'string' && h.command.includes('.claude/hooks/treewarden-guard.mjs'));
}

function isOurCursorHook(h) {
  return Boolean(h && typeof h.command === 'string' && h.command.includes('.cursor/hooks/treewarden-guard.mjs'));
}

function upsertClaudeHook(existing) {
  const settings = structuredClone(existing || {});
  if (!settings.hooks) settings.hooks = {};
  if (!Array.isArray(settings.hooks.PreToolUse)) settings.hooks.PreToolUse = [];
  let ours = null;
  for (const group of settings.hooks.PreToolUse) {
    if (!group || !Array.isArray(group.hooks)) continue;
    for (let i = group.hooks.length - 1; i >= 0; i--) {
      if (!isOurClaudeHandler(group.hooks[i])) continue;
      if (!ours) {
        ours = group.hooks[i];
        ours.type = 'command';
        ours.command = CLAUDE_HOOK_CMD;
        ours.onFailure = 'block';
      } else {
        group.hooks.splice(i, 1);
      }
    }
  }
  if (!ours) {
    const group = settings.hooks.PreToolUse.find(
      (g) => g && g.matcher === CLAUDE_HOOK_MATCHER && Array.isArray(g.hooks)
    );
    if (group) group.hooks.push({ ...CLAUDE_HOOK_HANDLER });
    else settings.hooks.PreToolUse.push({ matcher: CLAUDE_HOOK_MATCHER, hooks: [{ ...CLAUDE_HOOK_HANDLER }] });
  }
  return JSON.stringify(settings, null, 2) + '\n';
}

function upsertCursorHook(existing) {
  const cfg = structuredClone(existing || {});
  cfg.version = cfg.version || 1;
  if (!cfg.hooks) cfg.hooks = {};
  if (!Array.isArray(cfg.hooks.preToolUse)) cfg.hooks.preToolUse = [];
  const entry = cfg.hooks.preToolUse.find(isOurCursorHook);
  if (entry) {
    entry.command = CURSOR_HOOK_COMMAND;
    entry.matcher = CURSOR_HOOK_MATCHER;
    entry.failClosed = true;
    if (entry.timeout === undefined) entry.timeout = CURSOR_HOOK_TIMEOUT;
  } else {
    cfg.hooks.preToolUse.push({
      command: CURSOR_HOOK_COMMAND,
      matcher: CURSOR_HOOK_MATCHER,
      failClosed: true,
      timeout: CURSOR_HOOK_TIMEOUT,
    });
  }
  return JSON.stringify(cfg, null, 2) + '\n';
}

function dependencyCruiserConfig(policy) {
  const root = policy.modules.root;
  const esc = root.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  let forbidden = '[]';
  if (policy.modules.isolated === 'public-api') {
    forbidden = `[
    {
      name: 'treewarden-module-public-api-only',
      comment: 'Modules under ${root}/ may only be imported through their index.* public API (deep imports rejected)',
      severity: 'error',
      from: { path: '^${esc}/([^/]+)/' },
      to: { path: '^${esc}/([^/]+)/', pathNot: '^${esc}/$1/index(?:\\\\.[cm]?[jt]sx?)?$' },
    },
  ]`;
  } else if (policy.modules.isolated) {
    forbidden = `[
    {
      name: 'treewarden-no-cross-module',
      comment: 'Modules under ${root}/ must not import each other',
      severity: 'error',
      from: { path: '^${esc}/([^/]+)/' },
      to: { path: '^${esc}/([^/]+)/', pathNot: '^${esc}/$1/' },
    },
  ]`;
  }
  return `// Generated by treewarden from treewarden.json — do not edit by hand.
// Run with: npx depcruise <source-dir> (e.g. src)
module.exports = {
  forbidden: ${forbidden},
  options: {
    doNotFollow: { path: 'node_modules' },
    tsPreCompilationDeps: true,
  },
};
`;
}

const DEFAULT_ACTION_REFS = {
  'actions/checkout': 'v5',
  'actions/setup-node': 'v5',
  'vmoranv/treewarden': 'v1',
};

// Maps default action keys (or pinned keys) to the version tag used in the generated workflow.
function actionRef(action, pins) {
  const pinned = pins && pins[action];
  if (typeof pinned === 'string' && pinned) return pinned;
  return DEFAULT_ACTION_REFS[action];
}

function workflowYaml(policy) {
  const pins = (policy && policy.integrations && policy.integrations.ciActionPins) || {};
  const ref = (action) => actionRef(action, pins);
  return `# Generated by treewarden from treewarden.json — do not edit by hand.
name: treewarden
on:
  pull_request:
  push:
    branches: [main, master]
permissions:
  contents: read
jobs:
  check:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@${ref('actions/checkout')}
        with:
          fetch-depth: 0
      - uses: actions/setup-node@${ref('actions/setup-node')}
        with:
          node-version: 22
      - uses: vmoranv/treewarden@${ref('vmoranv/treewarden')}
        with:
          args: check
`;
}

function mergeAgentsMd(existing, block) {
  const text = existing.replace(/\r\n/g, '\n');
  const start = text.indexOf(GENERATED_HEADER);
  const end = text.indexOf(GENERATED_FOOTER, start >= 0 ? start + GENERATED_HEADER.length : 0);
  if (start >= 0 && end > start) {
    const before = text.slice(0, start).replace(/\n+$/, '');
    const after = text.slice(end + GENERATED_FOOTER.length).replace(/^\n+/, '').replace(/\n+$/, '');
    return [before, block, after].filter(Boolean).join('\n\n') + '\n';
  }
  if (start >= 0) {
    // Generated header without a footer: keep surrounding notes, replace the broken block.
    const before = text.slice(0, start).replace(/\n+$/, '');
    const after = text
      .slice(start + GENERATED_HEADER.length)
      .replace(GENERATED_FOOTER, '')
      .replace(/^\n+/, '')
      .replace(/\n+$/, '');
    return [before, block, after].filter(Boolean).join('\n\n') + '\n';
  }
  if (end >= 0) {
    const cleaned = text.replace(GENERATED_FOOTER, '').replace(/\n{3,}/g, '\n\n').trim();
    return block + (cleaned ? '\n\n' + cleaned : '') + '\n';
  }
  if (!text.trim()) return block + '\n';
  return block + '\n\n' + text.replace(/\n+$/, '') + '\n';
}

// Computes the desired content for every generated file, plus whether it must be merged into existing JSON.
export function expectedOutputs(root, policy) {
  const outputs = [];
  const push = (file, apply) => outputs.push({ file, apply });

  if (policy.integrations.agentsMd) {
    push('AGENTS.md', () => {
      const abs = join(root, 'AGENTS.md');
      const existing = existsSync(abs) ? readFileSync(abs, 'utf8') : '';
      return mergeAgentsMd(existing, agentsMdBlock(policy));
    });
  }

  if (policy.integrations.hooks !== false) {
    const guard = guardSource(policy, root);
    for (const agent of policy.agents) {
      if (agent === 'claude') {
        push('.claude/hooks/treewarden-guard.mjs', () => guard);
        const settingsFile = '.claude/settings.json';
        push(settingsFile, () => upsertClaudeHook(readJsonFile(join(root, settingsFile), {})));
      } else if (agent === 'cursor') {
        push('.cursor/hooks/treewarden-guard.mjs', () => guard);
        const hooksFile = '.cursor/hooks.json';
        push(hooksFile, () => upsertCursorHook(readJsonFile(join(root, hooksFile), {})));
      }
    }
  }

  if (policy.integrations.ci) {
    push('.github/workflows/treewarden.yml', () => workflowYaml(policy));
  }
  if (policy.integrations.dependencyCruiser) {
    push('.dependency-cruiser.cjs', () => dependencyCruiserConfig(policy));
  }
  return outputs;
}

export function sync(root, policy) {
  root = resolve(root);
  const changed = [];
  for (const { file, apply } of expectedOutputs(root, policy)) {
    const abs = join(root, file);
    const next = apply(root);
    if (writeIfChanged(abs, next)) changed.push(file);
  }
  return changed;
}

export function driftEntries(root, policy) {
  root = resolve(root);
  const drift = [];
  for (const { file, apply } of expectedOutputs(root, policy)) {
    const abs = join(root, file);
    if (!existsSync(abs)) {
      drift.push({ file, reason: 'missing' });
      continue;
    }
    let actual = readFileSync(abs, 'utf8');
    let expected;
    try {
      expected = apply(root);
    } catch (err) {
      drift.push({ file, reason: `unreadable (${err.message})` });
      continue;
    }
    if (file.endsWith('.json')) {
      let same;
      try {
        same = canonicalJson(JSON.parse(actual)) === canonicalJson(JSON.parse(expected));
      } catch {
        same = false;
      }
      if (!same) drift.push({ file, reason: 'out-of-date' });
      continue;
    }
    actual = actual.replace(/\r\n/g, '\n');
    expected = expected.replace(/\r\n/g, '\n');
    if (actual !== expected) drift.push({ file, reason: 'out-of-date' });
  }
  return drift;
}

// Verifies the generated hook entries still carry the fail-closed safety fields.
export function hookConfigIssues(root, policy) {
  if (policy.integrations.hooks === false) return [];
  const issues = [];
  for (const agent of policy.agents) {
    if (agent === 'claude') {
      let cfg;
      try {
        cfg = readJsonFile(join(root, '.claude/settings.json'), {});
      } catch (err) {
        issues.push(`.claude/settings.json: ${err.message}`);
        continue;
      }
      const groups = cfg && cfg.hooks && cfg.hooks.PreToolUse;
      const found =
        Array.isArray(groups) &&
        groups.some(
          (g) => g && Array.isArray(g.hooks) && g.hooks.some((h) => isOurClaudeHandler(h) && h.onFailure === 'block')
        );
      if (!found) issues.push('.claude/settings.json: PreToolUse treewarden handler missing or lacks onFailure:"block"');
    } else if (agent === 'cursor') {
      let cfg;
      try {
        cfg = readJsonFile(join(root, '.cursor/hooks.json'), {});
      } catch (err) {
        issues.push(`.cursor/hooks.json: ${err.message}`);
        continue;
      }
      const list = cfg && cfg.hooks && cfg.hooks.preToolUse;
      const entry = Array.isArray(list) ? list.find(isOurCursorHook) : null;
      if (!entry || entry.failClosed !== true) {
        issues.push('.cursor/hooks.json: treewarden preToolUse entry missing or lacks failClosed:true');
      }
    }
  }
  return issues;
}

export function listDirectories(dir) {
  return readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .sort();
}
