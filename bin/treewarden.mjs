#!/usr/bin/env node
import { run } from '../src/cli.mjs';

const code = run(process.argv.slice(2));
process.exitCode = code;
