import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export function detectLanguage(root) {
  if (existsSync(join(root, 'tsconfig.json'))) return 'ts';
  if (existsSync(join(root, 'package.json'))) {
    try {
      const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
      const deps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };
      if (deps.typescript) return 'ts';
    } catch {
      // unreadable package.json: fall back to js
    }
    return 'js';
  }
  if (['pyproject.toml', 'setup.py', 'requirements.txt'].some((f) => existsSync(join(root, f)))) {
    return 'python';
  }
  if (existsSync(join(root, 'go.mod'))) return 'go';
  return 'generic';
}

export function defaultPreset(language, root) {
  if (root && existsSync(join(root, 'nx.json'))) return 'nx-monorepo';
  switch (language) {
    case 'ts':
    case 'js':
      return 'ts-lib';
    case 'python':
      return 'py-service';
    case 'go':
      return 'go-service';
    default:
      return 'generic';
  }
}

export function detectAgents(root) {
  const agents = [];
  if (
    existsSync(join(root, '.claude')) ||
    existsSync(join(root, 'CLAUDE.md')) ||
    existsSync(join(root, '.claude-plugin'))
  ) {
    agents.push('claude');
  }
  if (existsSync(join(root, '.cursor'))) agents.push('cursor');
  return agents.length ? agents : ['claude'];
}
