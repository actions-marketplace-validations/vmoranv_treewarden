---
name: treewarden
description: Setup and maintain project-tree model guardrails for AI coding agents (layout policy, module boundaries, path-based rules[], ratchet baseline, drift-checked AGENTS.md, optional write-guard hooks). Use when the user says setup structure guardrails, constrain directory structure, prevent AI from creating files in the repo root, 结构约束, 防止 AI 乱建文件, or asks to enforce a repo tree policy across an org.
---

# treewarden

treewarden is a **project-tree model checker**: one policy file (`treewarden.json`) describes where files may live, how directories are structured, and which paths/import specifiers cross boundaries. It generates enforcement surfaces from that model: write-guard hooks for Claude Code and Cursor (optional), a CI workflow, a generated `AGENTS.md` block, and optional dependency-cruiser rules. `sync` regenerates them; `check` fails CI on drift or new violations; `ratchet` freezes legacy violations so only new ones block.

It is **not** a code-architecture analyzer, semantic static analyzer, or dependency-graph cycle checker. `rules[]` are project-tree model rules over paths and import specifiers — do not present them as architecture review.

## Setup (run in the target repo root)

1. Detect what exists: `ls` root, read `package.json` / `pyproject.toml` / `go.mod` / `nx.json`, check `.claude/`, `.cursor/`. Do not guess the language.
2. **Before installing hooks: ask the user.** Use the agent's question/confirmation tool to ask explicitly whether to install write-guard hooks in this repo. Explain:
   - Claude Code: writes `.claude/settings.json` (PreToolUse hook) and `.claude/hooks/treewarden-guard.mjs`; Cursor: writes `.cursor/hooks.json` and `.cursor/hooks/treewarden-guard.mjs`.
   - Impact: the hook denies `Write`/`Edit` tool calls to disallowed paths (and forbidden cross-module imports) before they land; hook files are typically **committed to the repo**, so they apply to every contributor using that agent.
   - Options: **install hooks** (default, omit `--no-hook`), or **no hooks** (`--no-hook`; CI `check` + `AGENTS.md` only).
   If the user has not explicitly confirmed installing hooks, do not install them: run `init --no-hook` and do not commit hook files.
3. Run `npx github:vmoranv/treewarden init` (add `--no-hook` unless hooks were confirmed; if `treewarden.json` already exists, set `integrations.hooks: false` in it and run `sync`) or `node <path-to-treewarden>/bin/treewarden.mjs init`. It picks a preset from detected language (`ts-lib`, `ts-service`, `py-service`, `go-service`, `nx-monorepo`, `generic`), writes `treewarden.json` (with `$schema` pinned to the `v1` tag: `https://raw.githubusercontent.com/vmoranv/treewarden/v1/schema/treewarden.schema.json`), and syncs generated files.
4. Open `treewarden.json` and tighten against the real repo tree:
   - `layout.allow` must list every legitimate top-level path (globs: `*` = one segment, `**` = any depth). Add `deny` for paths that are never allowed.
   - `modules.root` + `modules.isolated`: `true` only if the repo really has isolated modules (any relative cross-module import is flagged as `modules/cross-module`); `"public-api"` if modules may depend on each other only through their public entry (`@modules/<module>` → `<module>/index.*`) — deep imports into internal module files are flagged as `modules/deep-import`; `false` disables scanning. Add `modules.aliases` (prefix → repo-relative dir, e.g. `"@modules": "src/modules"`) so alias imports are resolved and scanned at module boundaries too. When `modules.aliases` is omitted from `treewarden.json`, it is auto-derived from `tsconfig.json` `compilerOptions.paths` (`"<prefix>/*": ["./<dir>/*"]` entries); an explicit `modules.aliases` object overrides the tsconfig-derived map (use `{}` to opt out).
   - `rules` (optional array, default `[]`): scoped project-tree model rules, each with a unique `id` and a `type`:
     - `depth` — `{ "id": "d", "type": "depth", "scope": "src/**", "max": 8 }`: limits path segments of scanned files matching `scope` (default `**`).
     - `layer-dependency` — `{ "id": "l", "type": "layer-dependency", "from": ["src/ui/**"], "forbid": ["src/data/**"] }`: forbids imports from files matching `from` resolving to paths matching `forbid` (relative imports resolve against the importing file; aliases via `modules.aliases`; target need not exist).
     - `require-files` — `{ "id": "r", "type": "require-files", "dirs": "src/server/domains/*", "require": ["manifest.ts", "definitions.ts"], "exclude": ["src/server/domains/shared"] }`: every matching directory must contain the listed files.
     - `dir-depth` — `{ "id": "dd", "type": "dir-depth", "scope": "src/**", "max": 5 }`: max directory path segments under `scope`.
     - `require-dirs` — `{ "id": "rd", "type": "require-dirs", "dirs": ["src/server/domains", "tests"] }`: each glob must match an existing directory.
     - `allow-files` — `{ "id": "af", "type": "allow-files", "scope": "src/server/domains/*", "allow": ["manifest.ts", "definitions.ts", "handlers*.ts"], "deny": ["*.tmp"] }`: direct child files in matching dirs must match `allow` and not `deny`.
     - `naming` — `{ "id": "nm", "type": "naming", "scope": "src/**", "filePattern": "^[a-z0-9][a-z0-9.-]*\\.ts$" }`: basename must match `filePattern` (and parent dir name `dirPattern` if given).
     - `mirror` — `{ "id": "mi", "type": "mirror", "from": "src/**", "to": "tests", "suffix": ".test" }`: every JS/TS source in `from` needs `<to>/<relPathNoExt><suffix><ext>`.
     - `no-dangling-imports` — `{ "id": "dg", "type": "no-dangling-imports", "scope": "src/**" }`: repo-local imports (relative/alias, tsconfig `extends` + JSONC) must resolve to existing files (extension/index resolution).
     - `no-import-cycles` — `{ "id": "cy", "type": "no-import-cycles", "scope": "src/**" }`: no cycle in the resolved local import graph (one violation per strongly connected component). Type-only imports (`import type`, `export type`, all-`type` named bindings, `import("...").T` type expressions) are erased at runtime and ignored by default; set `"includeTypeOnly": true` to count them.
     Every rule accepts optional `severity` (`error` default | `warn`, non-blocking), `exclude` (glob list) and `when` (`{ "exists": "<glob>" | [...] }` — apply only when a scanned file matches). `warn` violations are reported but do not fail `check` and are not frozen by ratchet.
     Rule violations use `rules/<id>`; exceptions may use `"rule": "rules"` or `"rule": "rules/<id>"`; ratchet freezes them like layout/modules ones. The write-guard enforces `depth`, `dir-depth`, `layer-dependency`, `allow-files` and `naming`; `require-files`, `require-dirs`, `mirror`, `no-dangling-imports`, `no-import-cycles` are checked by `check`/CI only. `sync` lists configured rules in the generated `AGENTS.md` block.
   - `integrations.*`: enable `hooks`, `ci`, `agentsMd`, `dependencyCruiser` as needed. `integrations.hooks` is a boolean (default `true`); set it to `false` (`init --no-hook` does this) to skip generating `.claude/**` and `.cursor/**` hook files — CI and `AGENTS.md` still enforce the policy. `integrations.ci` may also be an object `{ "enabled": true, "actionPins": { "owner/repo": "v1" } }`. `actionPins` values are version tags: a floating major (`"v1"`) renders `uses: owner/repo@v1` and auto-updates upstream; an exact tag (`"v1.0.9"`) renders `uses: owner/repo@v1.0.9` and is bumped by `treewarden update-actions [--only owner/repo]` (rewrites to the latest tag string and re-syncs; floating major tags stay unchanged). Commit SHA pins are not supported.
5. Run `treewarden sync` and `treewarden check`.
6. Legacy repo with existing violations: run `treewarden ratchet --update` once, commit `.treewarden/baseline.json`. New violations still fail; frozen ones are visible in `check --verbose`. The baseline is format `{ "version": 2, "frozen": [...] }` with keys `rule|file|line|detail` (the line number is part of the key); a version 1 baseline from an older treewarden is rejected — regenerate it with `treewarden ratchet --update --full`.
7. Do not use exceptions to silence real violations. If genuinely needed, add `{ path, rule, reason, owner }` — required fields, listed by `treewarden check --audit`.

## Commands

| command | purpose |
| --- | --- |
| `treewarden init [--preset P] [--language auto] [--agent claude,cursor] [--no-hook] [--force]` | write `treewarden.json` from preset and sync; `--no-hook` writes `integrations.hooks: false` and generates no hook files |
| `treewarden sync` | regenerate hooks (unless `integrations.hooks: false`), workflow, AGENTS.md block, dependency-cruiser config |
| `treewarden check [--verbose] [--audit] [--format json]` | drift + layout + module boundaries + project-tree rules + ratchet; exit 1 on failure (`warn` rules do not fail) |
| `treewarden why <path> [--json]` | explain layout/module/alias/rule matches and current violations for a path |
| `treewarden tree [path] [--json]` | print the directory tree (ignore-aware), optionally under a subpath |
| `treewarden model [--json]` | print the project-tree model summary (layout, rules, aliases, import graph stats) |
| `treewarden ratchet --update [--full]` | freeze current violations; shrink-only when a baseline exists (`--full` includes new ones and regenerates old baselines as version 2) |
| `treewarden audit [dir] [--strict]` | scan a directory tree for repos with policies and report pass table |
| `treewarden update-actions [--only owner/repo]` | resolve latest semver tag via `git ls-remote`, rewrite exact `vX.Y.Z` pins to the latest tag string, leave floating major tags (`v1`) unchanged, and sync |
| `treewarden doctor` | verify policy file, guard scripts, fail-closed hook config and baseline (hook checks skipped when `integrations.hooks` is `false`) |

## Rules

- Never hand-edit generated files (`.claude/**`, `.cursor/**`, `.github/workflows/treewarden.yml`, `.dependency-cruiser.cjs`, the `treewarden` block in `AGENTS.md`) — whichever of them `sync` actually wrote. Edit `treewarden.json`, then `sync`.
- Do not install or commit hook files without the user's explicit confirmation; when unconfirmed, keep `integrations.hooks: false` (`--no-hook`) and rely on CI `check`.
- Guard covers Write/Edit tool calls only; Bash redirects can bypass it. `check` in CI is the enforcement backstop.
- The guard ignores paths matched by `layout.ignore` and by the repo root `.gitignore`, read fresh at runtime (no re-`sync` needed). `.gitignore` rules are ordered with last match wins and support `!` negation, leading `/`, trailing `/`, and `**`; nested `.gitignore` files are not supported.
- The generated `AGENTS.md` block lists only the generated files applicable to the configured `agents` and `integrations` (e.g. `.claude/**` only with `claude`, `.cursor/**` only with `cursor`, the workflow only with `ci`, `.dependency-cruiser.cjs` only with `dependencyCruiser`).
- New files belong in `src/` (or allowed paths); top-level new `.js/.ts/.py/.go/.md` files are denied unless `layout.allow` says otherwise.
- Keep `treewarden.json` explicit: presets only seed it; the normalized file is the single source of truth.
- Rule violations use `rules/<id>` as the rule name; exceptions accept `"rule": "rules"` or `"rule": "rules/<id>"`. Guard-enforced: `depth`, `dir-depth`, `layer-dependency`, `allow-files`, `naming`; check/CI-only: `require-files`, `require-dirs`, `mirror`, `no-dangling-imports`, `no-import-cycles`.
