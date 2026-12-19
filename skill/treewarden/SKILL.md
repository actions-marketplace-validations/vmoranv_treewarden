---
name: treewarden
description: Setup and maintain repo structure guardrails for AI coding agents (hooks + layout policy + module boundaries + ratchet baseline + drift-checked AGENTS.md). Use when the user says setup structure guardrails, constrain directory structure, prevent AI from creating files in the repo root, 结构约束, 防止 AI 乱建文件, or asks to enforce a repo policy across an org.
---

# treewarden

One policy file (`treewarden.json`) generates every enforcement surface: PreToolUse hooks for Claude Code and Cursor, a CI workflow, a generated `AGENTS.md` block, and optional dependency-cruiser rules. `sync` regenerates them; `check` fails CI on drift or new violations; `ratchet` freezes legacy violations so only new ones block.

## Setup (run in the target repo root)

1. Detect what exists: `ls` root, read `package.json` / `pyproject.toml` / `go.mod` / `nx.json`, check `.claude/`, `.cursor/`. Do not guess the language.
2. Run `npx github:vmoranv/treewarden init` (or `node <path-to-treewarden>/bin/treewarden.mjs init`). It picks a preset from detected language (`ts-lib`, `ts-service`, `py-service`, `go-service`, `nx-monorepo`, `generic`), writes `treewarden.json` (with `$schema` pinned to the `v1` tag: `https://raw.githubusercontent.com/vmoranv/treewarden/v1/schema/treewarden.schema.json`), and syncs generated files.
3. Open `treewarden.json` and tighten against the real repo tree:
   - `layout.allow` must list every legitimate top-level path (globs: `*` = one segment, `**` = any depth). Add `deny` for paths that are never allowed.
   - `modules.root` + `modules.isolated: true` only if the repo really has isolated modules (relative cross-module imports will be flagged); add `modules.aliases` (prefix → repo-relative dir, e.g. `"@modules": "src/modules"`) so alias imports are resolved and scanned at module boundaries too. When `modules.aliases` is omitted from `treewarden.json`, it is auto-derived from `tsconfig.json` `compilerOptions.paths` (`"<prefix>/*": ["./<dir>/*"]` entries); an explicit `modules.aliases` object overrides the tsconfig-derived map (use `{}` to opt out).
   - `integrations.*`: enable `ci`, `agentsMd`, `dependencyCruiser` as needed; `integrations.ci` may also be an object `{ "enabled": true, "actionPins": { "owner/repo": "v1" } }`. Prefer version tags: a floating major (`"v1"`) renders `uses: owner/repo@v1` and auto-updates upstream; an exact tag (`"v1.0.8"`) renders `uses: owner/repo@v1.0.8` and is bumped by `treewarden update-actions [--only owner/repo]` (rewrites to the latest tag string and re-syncs; floating major tags stay unchanged). SHA pins remain accepted for legacy/high-assurance use — `{ "ref": "v7", "sha": "<40-char SHA>" }` or legacy `"<40-char SHA>"`, rendered `uses: owner/repo@<sha> # <ref>` (no comment when `ref` absent).
4. Run `treewarden sync` and `treewarden check`.
5. Legacy repo with existing violations: run `treewarden ratchet --update` once, commit `.treewarden/baseline.json`. New violations still fail; frozen ones are visible in `check --verbose`. The baseline is format `{ "version": 2, "frozen": [...] }` with keys `rule|file|line|detail` (the line number is part of the key); a version 1 baseline from an older treewarden is rejected — regenerate it with `treewarden ratchet --update --full`.
6. Do not use exceptions to silence real violations. If genuinely needed, add `{ path, rule, reason, owner }` — required fields, listed by `treewarden check --audit`.

## Commands

| command | purpose |
| --- | --- |
| `treewarden init [--preset P] [--language auto] [--agent claude,cursor] [--force]` | write `treewarden.json` from preset and sync |
| `treewarden sync` | regenerate hooks, workflow, AGENTS.md block, dependency-cruiser config |
| `treewarden check [--verbose] [--audit]` | drift + layout + module boundaries + ratchet; exit 1 on failure |
| `treewarden ratchet --update [--full]` | freeze current violations; shrink-only when a baseline exists (`--full` includes new ones and regenerates old baselines as version 2) |
| `treewarden audit [dir] [--strict]` | scan a directory tree for repos with policies and report pass table |
| `treewarden update-actions [--only owner/repo]` | resolve latest semver tag via `git ls-remote`, rewrite exact/legacy pins (SHA or `vX.Y.Z`) to the latest tag string, leave floating major tags (`v1`) unchanged, and sync |
| `treewarden doctor` | verify policy file, guard scripts, fail-closed hook config and baseline |

## Rules

- Never hand-edit generated files (`.claude/**`, `.cursor/**`, `.github/workflows/treewarden.yml`, `.dependency-cruiser.cjs`, the `treewarden` block in `AGENTS.md`) — whichever of them `sync` actually wrote. Edit `treewarden.json`, then `sync`.
- Guard covers Write/Edit tool calls only; Bash redirects can bypass it. `check` in CI is the enforcement backstop.
- The guard ignores paths matched by `layout.ignore` and by the repo root `.gitignore`, read fresh at runtime (no re-`sync` needed). `.gitignore` rules are ordered with last match wins and support `!` negation, leading `/`, trailing `/`, and `**`; nested `.gitignore` files are not supported.
- The generated `AGENTS.md` block lists only the generated files applicable to the configured `agents` and `integrations` (e.g. `.claude/**` only with `claude`, `.cursor/**` only with `cursor`, the workflow only with `ci`, `.dependency-cruiser.cjs` only with `dependencyCruiser`).
- New files belong in `src/` (or allowed paths); top-level new `.js/.ts/.py/.go/.md` files are denied unless `layout.allow` says otherwise.
- Keep `treewarden.json` explicit: presets only seed it; the normalized file is the single source of truth.
