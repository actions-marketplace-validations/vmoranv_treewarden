<!-- treewarden:begin (generated from treewarden.json — do not edit) -->
## Repository structure (enforced by treewarden)

Policy: `treewarden.json` — One policy, every agent — repo structure guardrails at org scale

- Source belongs under allowed paths only; top-level stray files are rejected by the write guard and CI.
- Allowed: `.gitignore`, `.gitattributes`, `.editorconfig`, `README.md`, `LICENSE`, `CHANGELOG.md`, `CONTRIBUTING.md`, `SECURITY.md`, `AGENTS.md`, `treewarden.json`, `.dependency-cruiser.cjs`, `.github/**`, `.treewarden/**`, `.claude/**`, `.cursor/**`, `.claude-plugin/**`, `src/**`, `test/**`, `tests/**`, `docs/**`, `scripts/**`, `skill/**`, `hooks/**`, `bin/**`, `schema/**`, `package.json`, `package-lock.json`, `pnpm-lock.yaml`, `yarn.lock`, `tsconfig*.json`, `eslint.config.*`, `.eslintrc*`, `.prettierrc*`, `prettier.config.*`, `vitest.config.*`, `jest.config.*`, `tsup.config.*`, `vite.config.*`, `rollup.config.*`, `webpack.config.*`, `.npmrc`, `.nvmrc`, `.env.example`, `action.yml`, `action.mjs`
- Ignored: `.git/**`, `node_modules/**`, `dist/**`, `build/**`, `coverage/**`, `vendor/**`, `.nx/**`
- Do not edit generated files (`.claude/**`, `.github/workflows/treewarden.yml`, `.dependency-cruiser.cjs`, this block); change `treewarden.json` and run `treewarden sync`.
- Verify with `treewarden check`; fix layout violations by moving files, not by adding exceptions.
<!-- treewarden:end -->
