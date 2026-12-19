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

// tsconfig.json is JSONC: strip // and /* */ comments plus trailing commas before JSON.parse.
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

export function detectAliases(root) {
  let raw;
  try {
    raw = JSON.parse(stripJsonc(readFileSync(join(root, 'tsconfig.json'), 'utf8')));
  } catch {
    return {};
  }
  const paths = raw && raw.compilerOptions && raw.compilerOptions.paths;
  if (!paths || typeof paths !== 'object' || Array.isArray(paths)) return {};
  const out = {};
  for (const key of Object.keys(paths).sort()) {
    const value = paths[key];
    if (!key.endsWith('/*')) continue;
    if (!Array.isArray(value) || value.length !== 1 || typeof value[0] !== 'string') continue;
    if (!value[0].endsWith('/*')) continue;
    const aliasKey = key.slice(0, -2).replace(/\/+$/, '');
    const target = value[0].slice(0, -2).replace(/^\.\//, '').replace(/\/+$/, '');
    if (!aliasKey || !target || target.startsWith('/') || /^[A-Za-z]:\//.test(target)) continue;
    if (target.split('/').some((seg) => seg === '..')) continue;
    out[aliasKey] = target;
  }
  return out;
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
