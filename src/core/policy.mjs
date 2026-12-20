import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { detectAgents, detectAliases, detectLanguage } from './detect.mjs';

const COMMON_ALLOW = [
  '.gitignore',
  '.gitattributes',
  '.editorconfig',
  'README.md',
  'LICENSE',
  'CHANGELOG.md',
  'CONTRIBUTING.md',
  'SECURITY.md',
  'AGENTS.md',
  'treewarden.json',
  '.dependency-cruiser.cjs',
  '.github/**',
  '.treewarden/**',
  '.claude/**',
  '.cursor/**',
];

const COMMON_IGNORE = [
  '.git/**',
  'node_modules/**',
  'dist/**',
  'build/**',
  'coverage/**',
  'vendor/**',
  '.venv/**',
  '__pycache__/**',
  '.pytest_cache/**',
  '.mypy_cache/**',
  '.ruff_cache/**',
  '*.egg-info/**',
  '.next/**',
  '.turbo/**',
  '.cache/**',
  '.angular/**',
];

const TS_ROOT = [
  'package.json',
  'package-lock.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'tsconfig*.json',
  'eslint.config.*',
  '.eslintrc*',
  '.prettierrc*',
  'prettier.config.*',
  'vitest.config.*',
  'jest.config.*',
  'tsup.config.*',
  'vite.config.*',
  'rollup.config.*',
  'webpack.config.*',
  '.npmrc',
  '.nvmrc',
  '.env.example',
];

const NX_ROOT = [
  'nx.json',
  'package.json',
  'package-lock.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'tsconfig*.json',
  'eslint.config.*',
  '.eslintrc*',
  '.prettierrc*',
  '.npmrc',
  '.nvmrc',
  'jest.config.*',
  'vitest.config.*',
];

const COMMON_PROTECTED = [
  '.treewarden/**',
  '.claude/hooks/treewarden-guard.mjs',
  '.claude/settings.json',
  '.cursor/hooks/treewarden-guard.mjs',
  '.cursor/hooks.json',
  '.github/workflows/treewarden.yml',
  '.dependency-cruiser.cjs',
];

const PRESETS = {
  'ts-lib': {
    language: 'ts',
    layout: {
      allow: [...COMMON_ALLOW, 'src/**', 'test/**', 'tests/**', 'docs/**', 'scripts/**', ...TS_ROOT],
      deny: [],
      ignore: COMMON_IGNORE,
    },
    modules: { root: 'src/modules', isolated: true },
  },
  'ts-service': {
    language: 'ts',
    layout: {
      allow: [
        ...COMMON_ALLOW,
        'src/**',
        'test/**',
        'tests/**',
        'migrations/**',
        'docs/**',
        'scripts/**',
        'Dockerfile',
        '.dockerignore',
        ...TS_ROOT,
      ],
      deny: [],
      ignore: COMMON_IGNORE,
    },
    modules: { root: 'src/modules', isolated: true },
  },
  'py-service': {
    language: 'python',
    layout: {
      allow: [
        ...COMMON_ALLOW,
        'src/**',
        'tests/**',
        'docs/**',
        'scripts/**',
        'migrations/**',
        'pyproject.toml',
        'requirements*.txt',
        'uv.lock',
        'poetry.lock',
        'setup.cfg',
        'setup.py',
        'tox.ini',
        'ruff.toml',
        '.ruff.toml',
        'mypy.ini',
        '.python-version',
        'Dockerfile',
        '.dockerignore',
        '.env.example',
      ],
      deny: [],
      ignore: COMMON_IGNORE,
    },
    modules: { root: 'src/modules', isolated: false },
  },
  'go-service': {
    language: 'go',
    layout: {
      allow: [
        ...COMMON_ALLOW,
        'cmd/**',
        'internal/**',
        'pkg/**',
        'tests/**',
        'migrations/**',
        'docs/**',
        'scripts/**',
        'go.mod',
        'go.sum',
        'Makefile',
        'Dockerfile',
        '.dockerignore',
        '.golangci.yml',
        '.env.example',
      ],
      deny: [],
      ignore: COMMON_IGNORE,
    },
    modules: { root: 'internal/modules', isolated: false },
  },
  'nx-monorepo': {
    language: 'ts',
    layout: {
      allow: [
        ...COMMON_ALLOW,
        'apps/**',
        'libs/**',
        'packages/**',
        'tools/**',
        'test/**',
        'tests/**',
        'docs/**',
        'scripts/**',
        ...NX_ROOT,
      ],
      deny: [],
      ignore: [...COMMON_IGNORE, '.nx/**'],
    },
    modules: { root: 'libs', isolated: false },
  },
  generic: {
    language: 'generic',
    layout: {
      allow: [...COMMON_ALLOW, 'src/**', 'test/**', 'tests/**', 'docs/**', 'scripts/**'],
      deny: [],
      ignore: COMMON_IGNORE,
    },
    modules: { root: 'src/modules', isolated: false },
  },
};

const RAW_KEYS = [
  '$schema',
  'version',
  'preset',
  'language',
  'agents',
  'description',
  'layout',
  'modules',
  'guard',
  'exceptions',
  'rules',
  'ratchet',
  'integrations',
];

const SUPPORTED_AGENTS = ['claude', 'cursor'];
const LANGUAGE_VALUES = ['auto', 'ts', 'js', 'python', 'go', 'generic'];

function assertStringArray(value, label) {
  if (!Array.isArray(value) || value.some((v) => typeof v !== 'string' || !v.trim())) {
    throw new Error(`treewarden.json: ${label} must be an array of non-empty strings`);
  }
  return value.map((v) => v.trim());
}

function assertObject(value, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`treewarden.json: ${label} must be an object`);
  }
}

function rejectUnknownKeys(obj, allowed, label) {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) {
      throw new Error(`treewarden.json: unknown key "${label}.${key}" (allowed: ${allowed.join(', ')})`);
    }
  }
}

function normalizeAliasKey(value, label) {
  if (typeof value !== 'string') {
    throw new Error(`treewarden.json: ${label} keys must be non-empty strings`);
  }
  const trimmed = value.trim();
  if (!trimmed) {
    throw new Error(`treewarden.json: ${label} keys must be non-empty strings`);
  }
  const key = trimmed.replace(/\/+$/, '');
  if (!key) {
    throw new Error(`treewarden.json: ${label} keys must be non-empty strings`);
  }
  return key;
}

function normalizeAliases(value, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`treewarden.json: ${label} must be an object`);
  }
  const out = {};
  const seen = new Set();
  for (const rawKey of Object.keys(value)) {
    const key = normalizeAliasKey(rawKey, label);
    if (seen.has(key)) {
      throw new Error(`treewarden.json: ${label} contains duplicate alias "${key}"`);
    }
    seen.add(key);
    out[key] = normalizeRelativePath(value[rawKey], `${label}.${rawKey}`);
  }
  // Deterministic order: sorted by key.
  const sorted = {};
  for (const key of Object.keys(out).sort()) sorted[key] = out[key];
  return sorted;
}

function normalizeActionRef(value, label) {
  if (typeof value !== 'string') {
    throw new Error(`treewarden.json: ${label} must be a version tag string (e.g. "v1" or "v1.0.9")`);
  }
  if (!value.trim()) {
    throw new Error(`treewarden.json: ${label} must be a non-empty version tag string`);
  }
  if (/\s/.test(value) || value.includes('#')) {
    throw new Error(`treewarden.json: ${label} must not contain whitespace or "#"`);
  }
  if (/^[0-9a-f]{40}$/i.test(value.trim())) {
    throw new Error(`treewarden.json: ${label} must be a version tag (e.g. "v1" or "v1.0.9"), not a commit SHA`);
  }
  if (!/^v?\d+(\.\d+){0,2}$/.test(value.trim())) {
    throw new Error(`treewarden.json: ${label} must be a version tag like "v1" or "v1.0.9"`);
  }
  return value.trim();
}

function normalizeActionPin(value, label) {
  return normalizeActionRef(value, label);
}

function normalizeActionPins(value, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`treewarden.json: ${label} must be an object`);
  }
  const out = {};
  for (const rawKey of Object.keys(value)) {
    if (typeof rawKey !== 'string' || !rawKey.trim()) {
      throw new Error(`treewarden.json: ${label} keys must be non-empty strings`);
    }
    const key = rawKey.trim();
    if (Object.prototype.hasOwnProperty.call(out, key)) {
      throw new Error(`treewarden.json: ${label} contains duplicate action "${key}"`);
    }
    out[key] = normalizeActionPin(value[rawKey], `${label}.${rawKey}`);
  }
  const sorted = {};
  for (const key of Object.keys(out).sort()) sorted[key] = out[key];
  return sorted;
}

function normalizeCi(value) {
  if (value === undefined) {
    return { enabled: true, actionPins: {} };
  }
  if (typeof value === 'boolean') {
    return { enabled: value, actionPins: {} };
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('treewarden.json: integrations.ci must be a boolean or an object');
  }
  rejectUnknownKeys(value, ['enabled', 'actionPins'], 'integrations.ci');
  if (value.enabled !== undefined && typeof value.enabled !== 'boolean') {
    throw new Error('treewarden.json: integrations.ci.enabled must be a boolean');
  }
  const actionPins = value.actionPins === undefined ? {} : normalizeActionPins(value.actionPins, 'integrations.ci.actionPins');
  return { enabled: value.enabled !== false, actionPins };
}

const RULE_TYPES = [
  'depth',
  'dir-depth',
  'layer-dependency',
  'require-files',
  'require-dirs',
  'allow-files',
  'naming',
  'mirror',
  'no-dangling-imports',
  'no-import-cycles',
];
const RULE_SEVERITIES = ['error', 'warn'];

function normalizeRuleGlob(value, label) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error(`treewarden.json: ${label} must be a non-empty glob string`);
  }
  return value.trim().replace(/\\/g, '/').replace(/^\.\//, '');
}

function normalizeRuleGlobArray(value, label) {
  if (!Array.isArray(value) || !value.length) {
    throw new Error(`treewarden.json: ${label} must be a non-empty array of glob strings`);
  }
  return value.map((v, i) => normalizeRuleGlob(v, `${label}[${i}]`));
}

const RULE_COMMON_KEYS = ['id', 'type', 'severity', 'exclude', 'when'];

function normalizeRuleExclude(value, label) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((v) => typeof v !== 'string' || !v.trim())) {
    throw new Error(`treewarden.json: ${label} must be an array of glob strings`);
  }
  return value.map((v, i) => normalizeRuleGlob(v, `${label}[${i}]`));
}

function normalizeRuleWhen(value, label) {
  if (value === undefined) return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`treewarden.json: ${label} must be an object`);
  }
  rejectUnknownKeys(value, ['exists'], label);
  const out = {};
  if (value.exists !== undefined) {
    if (typeof value.exists === 'string') {
      out.exists = normalizeRuleGlob(value.exists, `${label}.exists`);
    } else if (Array.isArray(value.exists) && value.exists.length) {
      out.exists = value.exists.map((v, i) => normalizeRuleGlob(v, `${label}.exists[${i}]`));
    } else {
      throw new Error(`treewarden.json: ${label}.exists must be a glob string or non-empty array`);
    }
  }
  return Object.keys(out).length ? out : undefined;
}

function normalizeRuleRegex(value, label) {
  if (typeof value !== 'string' || !value) {
    throw new Error(`treewarden.json: ${label} must be a non-empty regex string`);
  }
  try {
    new RegExp(value);
  } catch {
    throw new Error(`treewarden.json: ${label} must be a valid regular expression`);
  }
  return value;
}

function normalizeRules(value) {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    throw new Error('treewarden.json: rules must be an array');
  }
  const seen = new Set();
  const out = [];
  for (let i = 0; i < value.length; i++) {
    const raw = value[i];
    const label = `rules[${i}]`;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new Error(`treewarden.json: ${label} must be an object`);
    }
    if (typeof raw.id !== 'string' || !raw.id.trim()) {
      throw new Error(`treewarden.json: ${label}.id must be a non-empty string`);
    }
    const id = raw.id.trim();
    if (seen.has(id)) {
      throw new Error(`treewarden.json: duplicate rule id "${id}"`);
    }
    const type = raw.type;
    if (typeof type !== 'string' || !RULE_TYPES.includes(type)) {
      throw new Error(`treewarden.json: ${label}.type must be one of ${RULE_TYPES.join(', ')}`);
    }
    if (raw.severity !== undefined && !RULE_SEVERITIES.includes(raw.severity)) {
      throw new Error(`treewarden.json: ${label}.severity must be one of ${RULE_SEVERITIES.join(', ')}`);
    }
    const severity = raw.severity === undefined ? 'error' : raw.severity;
    const exclude = normalizeRuleExclude(raw.exclude, `${label}.exclude`);
    const when = normalizeRuleWhen(raw.when, `${label}.when`);
    const base = { id, type, severity };
    if (exclude.length) base.exclude = exclude;
    if (when) base.when = when;
    if (type === 'depth' || type === 'dir-depth') {
      rejectUnknownKeys(raw, [...RULE_COMMON_KEYS, 'max', 'scope'], label);
      if (!Number.isInteger(raw.max) || raw.max < 1) {
        throw new Error(`treewarden.json: ${label}.max must be an integer >= 1`);
      }
      const scope = raw.scope === undefined ? '**' : normalizeRuleGlob(raw.scope, `${label}.scope`);
      out.push({ ...base, max: raw.max, scope });
    } else if (type === 'layer-dependency') {
      rejectUnknownKeys(raw, [...RULE_COMMON_KEYS, 'from', 'forbid'], label);
      const from = normalizeRuleGlobArray(raw.from, `${label}.from`);
      const forbid = normalizeRuleGlobArray(raw.forbid, `${label}.forbid`);
      out.push({ ...base, from, forbid });
    } else if (type === 'require-files') {
      rejectUnknownKeys(raw, [...RULE_COMMON_KEYS, 'dirs', 'require'], label);
      if (typeof raw.dirs !== 'string' || !raw.dirs.trim()) {
        throw new Error(`treewarden.json: ${label}.dirs must be a non-empty glob string`);
      }
      const dirs = normalizeRuleGlob(raw.dirs, `${label}.dirs`);
      if (!Array.isArray(raw.require) || !raw.require.length || raw.require.some((r) => typeof r !== 'string' || !r.trim())) {
        throw new Error(`treewarden.json: ${label}.require must be a non-empty array of non-empty strings`);
      }
      const require = raw.require.map((r) => normalizeRelativePath(r, `${label}.require`));
      out.push({ ...base, dirs, require, exclude });
    } else if (type === 'require-dirs') {
      rejectUnknownKeys(raw, [...RULE_COMMON_KEYS, 'dirs'], label);
      if (raw.dirs === undefined) {
        throw new Error(`treewarden.json: ${label}.dirs must be an array of glob strings`);
      }
      const dirs = normalizeRuleGlobArray(raw.dirs, `${label}.dirs`);
      out.push({ ...base, dirs });
    } else if (type === 'allow-files') {
      rejectUnknownKeys(raw, [...RULE_COMMON_KEYS, 'scope', 'allow', 'deny'], label);
      if (typeof raw.scope !== 'string' || !raw.scope.trim()) {
        throw new Error(`treewarden.json: ${label}.scope must be a non-empty glob string`);
      }
      const scope = normalizeRuleGlob(raw.scope, `${label}.scope`);
      const allow = normalizeRuleGlobArray(raw.allow, `${label}.allow`);
      const deny = raw.deny === undefined ? [] : normalizeRuleGlobArray(raw.deny, `${label}.deny`);
      out.push({ ...base, scope, allow, deny });
    } else if (type === 'naming') {
      rejectUnknownKeys(raw, [...RULE_COMMON_KEYS, 'scope', 'filePattern', 'dirPattern'], label);
      if (raw.filePattern === undefined && raw.dirPattern === undefined) {
        throw new Error(`treewarden.json: ${label} needs filePattern and/or dirPattern`);
      }
      const scope = raw.scope === undefined ? '**' : normalizeRuleGlob(raw.scope, `${label}.scope`);
      const rule = { ...base, scope };
      if (raw.filePattern !== undefined) {
        rule.filePattern = normalizeRuleRegex(raw.filePattern, `${label}.filePattern`);
      }
      if (raw.dirPattern !== undefined) {
        rule.dirPattern = normalizeRuleRegex(raw.dirPattern, `${label}.dirPattern`);
      }
      out.push(rule);
    } else if (type === 'mirror') {
      rejectUnknownKeys(raw, [...RULE_COMMON_KEYS, 'from', 'to', 'suffix'], label);
      const from = normalizeRuleGlob(raw.from, `${label}.from`);
      const to = normalizeRuleGlob(raw.to, `${label}.to`);
      if (!from.endsWith('**')) {
        throw new Error(`treewarden.json: ${label}.from must be a directory glob ending with "**"`);
      }
      if (to.endsWith('**') || to.includes('*')) {
        throw new Error(`treewarden.json: ${label}.to must be a single directory prefix without globs`);
      }
      const suffix = raw.suffix === undefined ? '.test' : raw.suffix;
      if (typeof suffix !== 'string' || !suffix) {
        throw new Error(`treewarden.json: ${label}.suffix must be a non-empty string`);
      }
      out.push({ ...base, from, to, suffix });
    } else if (type === 'no-import-cycles') {
      rejectUnknownKeys(raw, [...RULE_COMMON_KEYS, 'scope', 'includeTypeOnly'], label);
      if (raw.includeTypeOnly !== undefined && typeof raw.includeTypeOnly !== 'boolean') {
        throw new Error(`treewarden.json: ${label}.includeTypeOnly must be a boolean`);
      }
      const scope = raw.scope === undefined ? '**' : normalizeRuleGlob(raw.scope, `${label}.scope`);
      out.push({ ...base, scope, ...(raw.includeTypeOnly === true ? { includeTypeOnly: true } : {}) });
    } else {
      rejectUnknownKeys(raw, [...RULE_COMMON_KEYS, 'scope'], label);
      const scope = raw.scope === undefined ? '**' : normalizeRuleGlob(raw.scope, `${label}.scope`);
      out.push({ ...base, scope });
    }
    seen.add(id);
  }
  return out;
}

function normalizeRelativePath(value, label) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error(`treewarden.json: ${label} must be a non-empty string`);
  }
  const p = value.trim().replace(/\\/g, '/');
  if (p.startsWith('/') || /^[A-Za-z]:\//.test(p)) {
    throw new Error(`treewarden.json: ${label} must be relative to the repo root`);
  }
  const parts = [];
  for (const seg of p.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      if (!parts.length) throw new Error(`treewarden.json: ${label} must stay inside the repo root`);
      parts.pop();
    } else {
      parts.push(seg);
    }
  }
  if (!parts.length) throw new Error(`treewarden.json: ${label} must be a non-empty relative path`);
  return parts.join('/');
}

export function normalizePolicy(raw, ctx = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('treewarden.json: top level must be a JSON object');
  }
  for (const key of Object.keys(raw)) {
    if (!RAW_KEYS.includes(key)) {
      throw new Error(`treewarden.json: unknown key "${key}" (allowed: ${RAW_KEYS.join(', ')})`);
    }
  }
  if (raw.version !== 1) {
    throw new Error('treewarden.json: version must be 1');
  }
  if (raw.$schema !== undefined && typeof raw.$schema !== 'string') {
    throw new Error('treewarden.json: $schema must be a string');
  }
  if (raw.preset !== undefined && typeof raw.preset !== 'string') {
    throw new Error('treewarden.json: preset must be a string');
  }
  const presetName = raw.preset || 'generic';
  const preset = PRESETS[presetName];
  if (!preset) {
    throw new Error(
      `treewarden.json: unknown preset "${presetName}" (supported: ${Object.keys(PRESETS).join(', ')})`
    );
  }
  if (raw.language !== undefined && !LANGUAGE_VALUES.includes(raw.language)) {
    throw new Error(`treewarden.json: language must be one of ${LANGUAGE_VALUES.join(', ')}`);
  }
  const language = raw.language && raw.language !== 'auto' ? raw.language : ctx.language || preset.language;
  if (!LANGUAGE_VALUES.includes(language) || language === 'auto') {
    throw new Error(
      `treewarden.json: resolved language must be one of ${LANGUAGE_VALUES.filter((l) => l !== 'auto').join(', ')}`
    );
  }

  let agents;
  if (raw.agents !== undefined && raw.agents !== 'auto') {
    agents = assertStringArray(raw.agents, 'agents');
    if (!agents.length) throw new Error('treewarden.json: agents must not be empty');
    for (const a of agents) {
      if (!SUPPORTED_AGENTS.includes(a)) {
        throw new Error(
          `treewarden.json: unsupported agent "${a}" (supported: ${SUPPORTED_AGENTS.join(', ')})`
        );
      }
    }
    if (new Set(agents).size !== agents.length) {
      throw new Error('treewarden.json: agents must not contain duplicates');
    }
  } else {
    agents = ctx.agents ? [...ctx.agents] : ['claude'];
  }

  if (raw.layout !== undefined) {
    assertObject(raw.layout, 'layout');
    rejectUnknownKeys(raw.layout, ['allow', 'deny', 'ignore'], 'layout');
  }
  const layout = {
    allow: assertStringArray(raw.layout?.allow ?? preset.layout.allow, 'layout.allow'),
    deny: assertStringArray(raw.layout?.deny ?? preset.layout.deny ?? [], 'layout.deny'),
    ignore: assertStringArray(raw.layout?.ignore ?? preset.layout.ignore, 'layout.ignore'),
  };

  if (raw.modules !== undefined) {
    assertObject(raw.modules, 'modules');
    rejectUnknownKeys(raw.modules, ['root', 'isolated', 'aliases'], 'modules');
    const iso = raw.modules.isolated;
    if (iso !== undefined && iso !== true && iso !== false && iso !== 'public-api') {
      throw new Error('treewarden.json: modules.isolated must be a boolean or "public-api"');
    }
  }
  const modules = { ...preset.modules, ...(raw.modules || {}) };
  modules.root = normalizeRelativePath(modules.root, 'modules.root');
  modules.isolated = modules.isolated === 'public-api' ? 'public-api' : modules.isolated !== false;
  modules.aliases = normalizeAliases(raw.modules?.aliases ?? ctx.aliases ?? {}, 'modules.aliases');

  if (raw.guard !== undefined) {
    assertObject(raw.guard, 'guard');
    rejectUnknownKeys(raw.guard, ['protected'], 'guard');
  }
  const protectedPaths =
    raw.guard?.protected !== undefined
      ? assertStringArray(raw.guard.protected, 'guard.protected')
      : COMMON_PROTECTED;

  const exceptions = raw.exceptions ?? [];
  if (!Array.isArray(exceptions)) {
    throw new Error('treewarden.json: exceptions must be an array');
  }
  const normalizedExceptions = exceptions.map((e, i) => {
    if (!e || typeof e !== 'object' || Array.isArray(e)) {
      throw new Error(`treewarden.json: exceptions[${i}] must be an object`);
    }
    rejectUnknownKeys(e, ['path', 'rule', 'reason', 'owner'], `exceptions[${i}]`);
    const rule = e.rule ?? 'all';
    const validRule =
      rule === 'all' ||
      rule === 'layout' ||
      rule === 'modules' ||
      rule === 'rules' ||
      (typeof rule === 'string' && /^rules\/[^/]+$/.test(rule));
    if (!validRule) {
      throw new Error(
        `treewarden.json: exceptions[${i}].rule must be layout, modules, rules, rules/<id>, or all`
      );
    }
    for (const field of ['path', 'reason', 'owner']) {
      if (typeof e[field] !== 'string' || !e[field].trim()) {
        throw new Error(
          `treewarden.json: exceptions[${i}] requires non-empty "${field}" (audited exception: reason + owner)`
        );
      }
    }
    return { path: e.path.trim(), rule, reason: e.reason.trim(), owner: e.owner.trim() };
  });

  if (raw.ratchet !== undefined) {
    assertObject(raw.ratchet, 'ratchet');
    rejectUnknownKeys(raw.ratchet, ['enabled', 'baseline'], 'ratchet');
    if (raw.ratchet.enabled !== undefined && typeof raw.ratchet.enabled !== 'boolean') {
      throw new Error('treewarden.json: ratchet.enabled must be a boolean');
    }
  }
  const ratchet = {
    enabled: raw.ratchet?.enabled !== false,
    baseline: raw.ratchet?.baseline ?? '.treewarden/baseline.json',
  };
  ratchet.baseline = normalizeRelativePath(ratchet.baseline, 'ratchet.baseline');

  if (raw.integrations !== undefined) {
    assertObject(raw.integrations, 'integrations');
    rejectUnknownKeys(raw.integrations, ['agentsMd', 'ci', 'dependencyCruiser', 'hooks'], 'integrations');
    for (const key of ['agentsMd', 'dependencyCruiser', 'hooks']) {
      if (raw.integrations[key] !== undefined && typeof raw.integrations[key] !== 'boolean') {
        throw new Error(`treewarden.json: integrations.${key} must be a boolean`);
      }
    }
  }
  const integ = raw.integrations || {};
  const ci = normalizeCi(integ.ci);
  const integrations = {
    agentsMd: integ.agentsMd !== false,
    ci: ci.enabled,
    ciActionPins: ci.actionPins,
    dependencyCruiser: integ.dependencyCruiser === true,
    hooks: integ.hooks !== false,
  };

  if (raw.description !== undefined && typeof raw.description !== 'string') {
    throw new Error('treewarden.json: description must be a string');
  }
  const rules = normalizeRules(raw.rules);

  return {
    version: 1,
    preset: presetName,
    language,
    agents,
    description: typeof raw.description === 'string' ? raw.description : null,
    layout,
    modules,
    guard: { protected: [...new Set(protectedPaths)] },
    exceptions: normalizedExceptions,
    rules,
    ratchet,
    integrations,
  };
}

export function loadPolicy(root) {
  const file = join(root, 'treewarden.json');
  if (!existsSync(file)) {
    throw new Error(`No treewarden.json in ${root}. Run "treewarden init" first.`);
  }
  let raw;
  try {
    raw = JSON.parse(readFileSync(file, 'utf8'));
  } catch (err) {
    throw new Error(`treewarden.json: invalid JSON (${err.message})`);
  }
  return normalizePolicy(raw, {
    language: detectLanguage(root),
    agents: detectAgents(root),
    aliases: detectAliases(root),
  });
}

export function presetNames() {
  return Object.keys(PRESETS);
}
