import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { detectAgents, detectLanguage } from './detect.mjs';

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
  'ratchet',
  'integrations',
];

const SUPPORTED_AGENTS = ['claude', 'cursor'];

function assertStringArray(value, label) {
  if (!Array.isArray(value) || value.some((v) => typeof v !== 'string' || !v.trim())) {
    throw new Error(`treewarden.json: ${label} must be an array of non-empty strings`);
  }
  return value.map((v) => v.trim());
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

  const presetName = raw.preset || 'generic';
  const preset = PRESETS[presetName];
  if (!preset) {
    throw new Error(
      `treewarden.json: unknown preset "${presetName}" (supported: ${Object.keys(PRESETS).join(', ')})`
    );
  }

  const language = raw.language && raw.language !== 'auto' ? String(raw.language) : ctx.language || preset.language;

  let agents;
  if (raw.agents && raw.agents !== 'auto') {
    agents = assertStringArray(raw.agents, 'agents');
    for (const a of agents) {
      if (!SUPPORTED_AGENTS.includes(a)) {
        throw new Error(
          `treewarden.json: unsupported agent "${a}" (supported: ${SUPPORTED_AGENTS.join(', ')})`
        );
      }
    }
  } else {
    agents = ctx.agents ? [...ctx.agents] : ['claude'];
  }

  if (raw.layout !== undefined && (typeof raw.layout !== 'object' || raw.layout === null || Array.isArray(raw.layout))) {
    throw new Error('treewarden.json: layout must be an object');
  }
  const layout = {
    allow: assertStringArray(raw.layout?.allow ?? preset.layout.allow, 'layout.allow'),
    deny: assertStringArray(raw.layout?.deny ?? preset.layout.deny ?? [], 'layout.deny'),
    ignore: assertStringArray(raw.layout?.ignore ?? preset.layout.ignore, 'layout.ignore'),
  };

  if (raw.modules !== undefined && (typeof raw.modules !== 'object' || raw.modules === null)) {
    throw new Error('treewarden.json: modules must be an object');
  }
  const modules = { ...preset.modules, ...(raw.modules || {}) };
  if (typeof modules.root !== 'string' || !modules.root.trim()) {
    throw new Error('treewarden.json: modules.root must be a non-empty string');
  }
  modules.root = modules.root.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
  modules.isolated = modules.isolated !== false;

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
    const rule = e.rule || 'all';
    if (!['layout', 'modules', 'all'].includes(rule)) {
      throw new Error(`treewarden.json: exceptions[${i}].rule must be layout, modules, or all`);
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

  const ratchet = {
    enabled: raw.ratchet?.enabled !== false,
    baseline: raw.ratchet?.baseline ?? '.treewarden/baseline.json',
  };
  if (typeof ratchet.baseline !== 'string' || !ratchet.baseline.trim()) {
    throw new Error('treewarden.json: ratchet.baseline must be a non-empty string');
  }

  const integ = raw.integrations || {};
  const integrations = {
    agentsMd: integ.agentsMd !== false,
    ci: integ.ci !== false,
    dependencyCruiser: integ.dependencyCruiser === true,
  };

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
  });
}

export function presetNames() {
  return Object.keys(PRESETS);
}
