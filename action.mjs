import { run } from './src/cli.mjs';

// GitHub Action entrypoint (action.yml, using: node24, main: action.mjs).
const input = process.env.INPUT_ARGS || 'check';
const argv = input.trim()
  ? (input.match(/(?:[^\s"]+|"[^"]*")+/g) || ['check']).map((s) => s.replace(/^"|"$/g, ''))
  : ['check'];
const code = run(argv, { cwd: process.env.GITHUB_WORKSPACE || process.cwd() });
process.exitCode = code;
