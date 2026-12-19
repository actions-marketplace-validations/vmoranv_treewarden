import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export function toPosix(p) {
  return String(p).replace(/\\/g, '/');
}

const regexCache = new Map();

// Glob semantics:
//   *  matches any run of characters except /
//   ** as a whole segment matches zero or more directories
//   ?  matches one character except /
export function compileGlob(glob) {
  const key = toPosix(glob).replace(/^\.\//, '');
  if (regexCache.has(key)) return regexCache.get(key);
  let out = '';
  for (let i = 0; i < key.length; i++) {
    const c = key[i];
    if (c === '*') {
      if (key[i + 1] === '*') {
        i += 1;
        if (key[i + 1] === '/') {
          i += 1;
          out += '(?:.*/)?';
        } else {
          out += '.*';
        }
      } else {
        out += '[^/]*';
      }
    } else if (c === '?') {
      out += '[^/]';
    } else if ('.+^${}()|[]\\'.includes(c)) {
      out += '\\' + c;
    } else {
      out += c;
    }
  }
  const re = new RegExp('^' + out + '$');
  regexCache.set(key, re);
  return re;
}

export function compileGlobs(globs) {
  return (globs || []).map(compileGlob);
}

export function matchesAny(rel, compiled) {
  const p = toPosix(rel);
  for (const re of compiled) {
    if (re.test(p)) return true;
  }
  return false;
}

export function readJsonFile(file, fallback) {
  if (!existsSync(file)) return fallback;
  return JSON.parse(readFileSync(file, 'utf8'));
}

export function writeIfChanged(file, content) {
  let prev = null;
  try {
    prev = readFileSync(file, 'utf8');
  } catch {
    // missing file: prev stays null
  }
  if (prev === content) return false;
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
  return true;
}

// Stable JSON string for structural comparison (key order independent).
export function canonicalJson(value) {
  if (Array.isArray(value)) {
    return '[' + value.map(canonicalJson).join(',') + ']';
  }
  if (value && typeof value === 'object') {
    return (
      '{' +
      Object.keys(value)
        .sort()
        .map((k) => JSON.stringify(k) + ':' + canonicalJson(value[k]))
        .join(',') +
      '}'
    );
  }
  return JSON.stringify(value);
}
