import { run } from './src/cli.mjs';

// GitHub Action entrypoint (action.yml, using: node20, main: action.mjs).
const input = process.env.INPUT_ARGS || 'check';
const argv = input.trim() ? input.trim().split(/\s+/) : ['check'];
const code = run(argv, { cwd: process.env.GITHUB_WORKSPACE || process.cwd() });
process.exitCode = code;
