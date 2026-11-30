# Title Generator — Claude Code Context

## Build & Quality
- `npm run build` — TypeScript check + esbuild (runs `tsc --noEmit --skipLibCheck`)
- `npm run dev` — esbuild watch mode (rebuilds `dist/` on `src/` change, inline sourcemaps). Reload the plugin from Obsidian after each rebuild.
- `npm run lint` — BROKEN (ESLint v10 config mismatch); do NOT use
- ESLint uses old `.eslintrc` format incompatible with installed ESLint 10; linting unavailable until migrated
- `node test-gfm-tables.test.js` — regression for the GFM table-separator fix (4 cases). Self-contained: esbuild + VM, no build artifacts, no `obsidian` import.
- `node test-gfm-paste.test.js` — regression for the D+guardrail pipeline (23 cases): `postTransform` behavior (strips ChatGPT citation chips + utm_* URL params, preserves `## References`, `Output:` lines, smart quotes, HTML entities) + `validateGfmOutput` guards. Same self-contained pattern as test-gfm-tables.
- `node test-layout-repair.test.js` — regression for layout repair (42 cases): mermaid label quoting / unicode arrows / missing or stray `end` / untitled subgraph / HTML outside labels / init-directive strip / one-line `graph LR; ...` split / degradation to edge list or `text` fence / ASCII box-run fencing / collapsed-layout detection / shape preservation / placeholder + `acceptRepairedDiagram` + `acceptRepairedLayout` + `resolveDegradedBlocks` / idempotence. Same self-contained esbuild+VM pattern.
- `node test-effort.test.js` — regression for the unified reasoning-effort resolver (36 cases): static tables per provider, Anthropic/OpenRouter capability parsing, payload building, invalid-value suppression, thinking-mode resolution.
- `npm test` is STALE — runs `node test-cli.js` which does not exist; use the three test-*.test.js files above instead.
- Release-ops helpers (rarely needed): `npm run check-cdn` (asset availability on jsDelivr) and `npm run force-release` (recreate latest release) for post-release CDN issues.
- **Git push rejection**: Remote auto-version-bump creates new commits; always pull --rebase before push

## Git Workflow
- Auto version bump on every push (CI-side): bump commit `chore: bump version to X.Y.Z [skip ci]` modifies the ROOT `manifest.json` + `package.json` + `versions.json` (verified: `a84f54c`). CI does NOT touch `dist/` — dist artifacts go stale until a local `npm run build` + `chore: sync dist artifacts to X.Y.Z` commit (pattern: `1ce3de1`). That is why local builds after a rebase can show dist changes: they are version-sync noise, commit them as a separate chore, never mixed into feature commits.
- Always `git pull --rebase` before push if remote has new commits. Use `git stash push -u -m "..."` if working tree has uncommitted changes (including the auto-bumped dist files), then `git pull --rebase`, then `git stash pop`.
- If push rejected: `git stash && git pull --rebase && git stash pop && git push`
- **Pre-push cleanup**: stale tracked-but-deleted folders (e.g. `openspec/archive/`, `.quint/`) and auto-bumped dist files can accumulate in the working tree across sessions. `git status -s` before push and decide explicitly whether to include them — never `git add -A` blindly.
- **External scratch dirs**: `.codegraph/` and `.codegraphignore` (MCP/codegraph watcher state) are gitignored as of `0e8bed4`. Do NOT add with `git add -A` even if they appear in `git status`.
- **BRAT does not reload code**: after a release ships, BRAT only replaces `main.js` on disk — the old code keeps running until the plugin is toggled off/on. A "still broken right after release" report almost always means stale loaded code: verify the running version (or a build-visible tell) before re-debugging.
- **Git hooks are inert no-ops**: `core.hooksPath` = `.husky/_` (husky v9 shims; zero user scripts in `.husky/`). The custom scripts sitting in `.git/hooks/` (pre-commit: `npm run format`+`typecheck`; pre-push: jq version auto-sync that would mutate `manifest.json`) never execute while `core.hooksPath` is set — git reads only the hooksPath dir. Do not assume hook behavior without re-checking this.

## Code Architecture
- **AI Service**: Strategy Pattern — `AIService` dispatches to `OpenAI`/`Anthropic`/`Google`/`OpenRouter`/`Kimi`/`LiteLLM`/`MiniMax`/`Z.AI` strategy classes. Anthropic-compatible strategies (Kimi, MiniMax, Z.AI) send `x-api-key` + `anthropic-version` and parse content blocks; Z.AI uses the GLM Coding Plan endpoint (`api.z.ai/api/anthropic`), MiniMax expects the Token/M Plan Subscription Key, and Anthropic native picks the thinking type from `capabilities.thinking` when the models list has been refreshed, falling back to the legacy `adaptive` (4.6+/4.7) vs `enabled`+`budget_tokens` (3.7/4.5) model-id heuristic otherwise.
- **Reasoning effort (query-first)**: one `effort: Record<AIProvider,string>` setting (`'default'` = omit). `effortService.resolveEffort(provider, model, cached)` prefers per-model capability metadata in `cachedModels[provider].capabilities` (version-stamped, filled by the existing model refresh) and falls back to a date-labelled table only where the provider exposes no capability API. `buildEffortPayload()` returns the provider fragment (`reasoning_effort` / `output_config.effort` / `reasoning.effort` / `thinkingConfig.thinkingLevel`) and `{}` for `default` or any value the model rejects, so a stale setting can never 400. Queryable: Anthropic (`/v1/models` → `capabilities.effort.{level}.supported`; `anthropic-version: 2026-10-21` on the models GET only) and OpenRouter (`/api/v1/models` → `reasoning.supported_efforts`). Google exposes only a `thinking` boolean; OpenAI/Kimi/MiniMax/LiteLLM use the labelled table; Z.AI sends nothing (its Anthropic-compatible endpoint has no documented effort schema). Unknown model → control hidden, nothing sent. `cacheError` must carry `capabilities`/`capabilitiesVersion` forward. Legacy Google/Anthropic/OpenRouter controls are migrated into `effort` in `loadSettings`, which always writes a complete map.
- **Paste pipeline (D+guardrail, post-F3)**: `splitFrontmatter` → AI `reformatForGfm` (with UUID sentinel extraction) → `validateGfmOutput` (5 guards) → `postTransform` (citation-chip + utm-param strip + collapse blanks) → `repairGfmLayout` (deterministic mermaid repair / graceful degradation + ASCII box-run fencing) → `.bak.<ts>` snapshot before `vault.modify`.
- **`layoutRepair.ts` (deterministic)**: flowchart mermaid blocks are re-quoted (`id[unquoted label]` → `id["..."]`, safe because quoting is one pass and quote-aware), unicode arrows → `-->`, missing/stray `end` fixed, `%%{init}%%`/`click`/`accTitle` stripped, one-line `graph LR; A-->B` split; anything still unprovable is degraded to a bullet edge list ("Alpha → Beta") and, failing that, a ```text fence — so a Gist never renders the "Unable to render" error box. Non-flowchart types get only a quote-parity check (grammar not verifiable without the parser), and fail to degradation when that check fails. Unfenced ASCII box-drawing runs (≥2 lines, box chars or 3+ arrow lines ≤60 cols, not indented code, not blockquoted/listed) get a ```text fence so alignment survives. Idempotent; keep it that way (repair output is re-fed on the next paste).
- **AI repair pass (gated, two kinds)**: with `{ placeholders: true }`, each degraded block becomes `<!--forge-diagram-N-->` plus a `degradedBlocks` entry (`kind: 'diagram' | 'layout'`, `source`, `fallback`). `main.ts` sends only those sources to `aiService.reformatForGfm(source, prompt)` — `GFM_REPAIR_PROMPT` for diagrams, `GFM_LAYOUT_PROMPT` for layouts (both in `constants.ts`, not user-editable) — then gates the answer: `acceptRepairedDiagram` (same deterministic mermaid validator) or `acceptRepairedLayout` (non-empty, no sentinel leak, changed, 0.2×–8× length, every embedded mermaid block must pass the validator). `resolveDegradedBlocks` substitutes the accepted block or the fallback. A layout candidate must also have balanced fences and carry no `<!--forge-` echo, so a truncated or token-echoing answer can never close the note inside a fence. Both gates reject active markup (`<script|iframe|object|embed>`, `on*=` handlers, `javascript:`) so a hallucinated answer cannot publish script into a public Gist. The AI can propose but never bypass validation; cost is zero unless a block already failed deterministic repair.
- **Collapsed-layout detection**: a run of ≥6 single-line paragraphs (≤48 chars, ≤8 words, no sentence-ending punctuation, no markdown prefix/`|`/URL) with ≥3 of them ≤4 words is treated as a copied card/diagram that lost its structure. Deterministic detection is only a *candidate* signal — the AI decides via `GFM_LAYOUT_PROMPT` (table / mermaid / nested list, preserve every label) and answers `NONE` for prose, so a false positive costs one call and leaves the text untouched. Run must start at a paragraph boundary and stops at any multi-line paragraph.
- **Visual layout reconstruction lives in the prompt, not in code**: the `gfmPrompt` default (`settings.ts`) tells the AI to turn ASCII/box diagrams into one `mermaid` flowchart, heading-only numbers (copied stat cards) into table rows, and collapsed widgets / short label runs into tables or bullets. `loadSettings` force-assigns `DEFAULT_SETTINGS.gfmPrompt` because there is no UI editor — a stored copy would otherwise pin an old prompt. Gist renders Mermaid only in the published view (gist editor preview shows the raw source). Pre-transform regex pass is intentionally NOT called from paste path (see F2 in `docs/superpowers/specs/2026-07-09-paste-content-preservation-D-plus-guardrail-design.md`).
- **Citation-chip strip (`gfmService.stripCitationChips`, called from `postTransform`)**: removes ChatGPT paste junk — a `[image](https://www.google.com/s2/favicons?...)` line (the anchor), the short plain-text source name immediately after it, and a `+N` line after that. Narrow by design: non-favicon image links, anchor-less `+N` lines, prose after an orphan favicon link, and anything inside code fences survive. Runs only on the AI-reformat path — the skip-AI raw-body path (body > `maxContentLength`) keeps chips by design ("raw means raw"). **utm-param strip (`stripUtmParams`, same slot)**: rewrites only http(s) URLs that actually contain a `utm_*` param (drops `?utm_source=chatgpt.com`-style trackers, repairs `?&`/`&`-without-`?` separators); non-utm URLs, prose `utm_` words, and fenced URLs pass through byte-identical.
- **GFM fence state machine**: `gfmService.transformCodeBlocks` and `gfmService.transformLinks` track `inFence` / `fenceMarker` so existing fenced blocks (opening `\`\`\`` or `~~~` lines) are passed through verbatim. Indented-code → fenced conversion and URL wrapping only run OUTSIDE fences. Inline code spans (balanced backticks) are skipped by URL transform too.
- **GFM table-separator state machine**: `gfmService.transformTables` tracks `inTable` across lines so a separator row is emitted exactly once per table (after the header), not after every pipe-row. Body rows pass through verbatim. Treat this state-machine as the canonical pattern for any per-row transform that risks double-emission.
- **GFM fail-closed**: When `enableGfmReformatting` or `forceGfm` is set and `aiService.reformatForGfm()` returns empty/throws, `processSingleFile` short-circuits with an error notice — no rename, no Gist publish, no silent fallback to raw content. This is the contract for the "Paste & Share to Gist" command path.
- **Settings**: `DEFAULT_SETTINGS` constant + `TitleGeneratorSettings` interface + a row in the matching tab renderer in `TitleGeneratorSettingTab` (`src/settings.ts`). Add to all three when adding a setting.
- **Settings UI (Forge redesign)**: `TitleGeneratorSettingTab` builds custom DOM via `section`/`row`/`rowBlock` + `mk*` builders (not Obsidian `Setting`), styled by `FORGE_CSS` (scoped `.forge-settings`, fixed dark palette — does not follow light theme) with 4 tabs (Provider/Prompt/Output/Gist, `activeTab` field). Labels are English — UI language is English-only by standard; no other languages, no bilingual UI (user requirement 2026-10-21, overriding the Indonesian labels of the original Forge mockup). Inputs auto-save on change; switches that toggle dependent rows call `this.display()`. **Icon rule**: the static `ICONS.*` SVG constants must be injected via `innerHTML` — `createSpan({ text })` sets `textContent`, which escapes the markup into visible source (bug fixed twice: `bec678e` tab/footer, `772eac5` gist warning). **Shrink rule**: `mkInput`/`mkSelect` set fixed inline `width`, so `.fs-ctl`, `.fs-input`/`.fs-select`, and `.model-search-container` must keep `flex: 0 1 auto; min-width: 0` — a new fixed-width control with `flex: 0 0 auto` pushes rows past the card edge on narrow panes (Gist token input overflow, fixed in the pane-overflow fix).
- **File operations**: Return `FileOperationResult` interface
- **New service pattern**: Create `xxxService.ts` following `gfmService.ts` — separate concerns, testable
- **Settings pattern**: Add to `DEFAULT_SETTINGS` (constant values) + `TitleGeneratorSettings` interface (types) + a row via the `mk*` builders in the matching tab renderer of `TitleGeneratorSettingTab` (UI)
- **New AI provider checklist** (9 touchpoints — a provider is easy to half-wire, e.g. Kimi was missing from both model-field switches until 2026-11-10): `AIProvider` union + settings fields (`types.ts`) → strategy class + `strategies` map + `isConfigurationValid` (`aiService.ts`) → `queryModels` switch + query fn (`modelService.ts`) → effort capability parse (if the provider exposes one) + static-table entry (`effortService.ts`) → `AI_PROVIDERS` + `DEFAULT_SETTINGS` (incl. `effort`) + `cachedModels`/`modelLoadingState` + BOTH model-field switches in `createModelSearchComponent`/`populateModelList` + `hasValidConfiguration` (`settings.ts`) → warning/field-mapping cases (`validation.ts`) → dropdown/row/visibility/hasAiKey in `ApiKeyPromptModal` (`main.ts`)
- **API key prompt**: Missing keys trigger `ApiKeyPromptModal` popup (defined in `main.ts`, not in settings)
- **External trigger**: `pasteAndShareToGist()` (in `main.ts`) is the shared entry point for the command, its in-app default hotkey (`Ctrl+Win+G`), and the `obsidian://title-generator-paste-gist` protocol handler — external launchers (e.g. global AutoHotkey hotkey) bind to that URI for OS-level hotkeys, which Obsidian's plugin API cannot register. Double-trigger protection is two-layered: a 2s debounce in the AHK launcher (`D:\Workspace\my_scripts\autohotkey\new.ahk`, outside this repo) and a single-flight guard inside `pasteAndShareToGist()` — overlapping invocations are rejected with a "already running" notice; do not remove either layer.
- **Toggle pattern**: Switches that show/hide dependent rows (provider, Gist auto-share) call `this.display()` in onChange; independent switches just save

## Frontmatter Handling
There are TWO parsers and they are not interchangeable:

| Method | Location | Purpose | Boundary |
|---|---|---|---|
| `splitFrontmatter(content)` | `main.ts` (helper, used by GFM pipeline only) | Split body from frontmatter before sending to AI; re-attach verbatim after post-transform | Anchored `^---\n([\s\S]*?)\n---\n?` — only top-of-file frontmatter matches. Body `\n---\n` (horizontal rules) is left alone. |
| `parseFrontmatter(content)` | `main.ts` (legacy, used by Update Gist / Normalize commands) | Round-trip `Map<string,string>` frontmatter fields for Gist publishing | Regex `/\n---/` matches first closing — non-defensive, can absorb prose if file is already corrupted. The defensive variant stops at any non-`key:value` line and treats the remainder as body, emitting a `console.warn` when it triggers. |

**Rule of thumb:** use `splitFrontmatter` for the AI-reformat path (preserves everything), use `parseFrontmatter` only for the Gist metadata round-trip where you need a `Map`.

## D+Guardrail Pattern (canonical for AI body reformat)

Any new command that calls AI to rewrite note body MUST follow this 3-layer pattern:

1. **Sentinel extraction** (deterministic boundary)
   - `aiService.reformatForGfm` injects `<<GFM_BODY_START_<uuid>>>...<<GFM_BODY_END_<uuid>>>>` markers into the prompt and extracts substring between them in the response.
   - UUID generated per call (uses `crypto.randomUUID`, fallback to RFC4122-ish Math.random).
   - If either marker missing in response → return empty (caller is fail-closed on empty).
   - **Why:** prose-level "Output ONLY..." compliance is unreliable under token pressure; sentinels convert a probabilistic boundary into a deterministic one.

2. **Structural validation** (5 guards in `gfmService.validateGfmOutput`)
   - Fail-closed: sentinel leak / fence parity (odd ``` count) / mid-list (dangling `- ` marker) / length delta (< 50% of input) / empty output.
   - Warn-only: heading-shrunk (AI legitimately merges headings).
   - Token pre-check: skip AI entirely when body exceeds `maxContentLength` (SSOT with the title-generation input cap), use raw body. Output budget per call comes from the `maxOutputTokens` setting (all providers).

3. **Snapshot recovery** (`main.ts.snapshotBeforeModify`)
   - Writes `<basename>.bak.<ISO-timestamp>` BEFORE `vault.modify`. NO `.md` suffix on `.bak` file so Obsidian does not index it.
   - Retention: overwrite-only (1 snapshot per basenote).
   - Failure to snapshot is logged but does not block modify (graceful degradation).
   - Success Notice includes snapshot basename so user knows recovery path exists.

Reference: `docs/superpowers/specs/2026-07-09-paste-content-preservation-D-plus-guardrail-design.md`

## Source Files
| File | Purpose |
|------|---------|
| `src/main.ts` | Plugin entry, commands, `processSingleFile()` pipeline, `splitFrontmatter` helper, `parseFrontmatter`/`serializeFrontmatter` for Gist round-trip |
| `src/aiService.ts` | AI title generation & GFM reformat calls |
| `src/modelService.ts` | Model catalog / capability registry per provider (used by `aiService` strategy dispatch). Parses Anthropic `capabilities` and OpenRouter `reasoning`, stores them version-stamped in `cachedModels`. |
| `src/effortService.ts` | Pure reasoning-effort resolver: canonical ladder, date-labelled static tables, `resolveEffort`, `buildEffortPayload`, `resolveThinkingType`. No Obsidian import (unit-tested by `test-effort.test.js`). |
| `src/errorHandler.ts` | Centralized `ErrorHandler` + typed error factories used across `main.ts`, `aiService`, `gfmService`, etc. |
| `src/validation.ts` | API key / model / prompt validation + filename sanitization. The legacy `sanitizeInput` method still exists for backward compat but is NOT called from the paste path (removed in F1). Filename sanitization (`sanitizeFilename`, `truncateTitle`) is still used for rename. |
| `src/logger.ts` | Lightweight logger wired into `main.ts`; respects `LogLevel` setting |
| `src/constants.ts` | Shared string constants, default prompts, error messages |
| `src/utils.ts` | Path/string helpers shared across services |
| `src/layoutRepair.ts` | Deterministic post-repair of AI layout output: mermaid syntax repair + degradation (placeholder mode for the AI repair pass), ASCII box-run fencing. Pure module (no Obsidian import), unit-tested by `test-layout-repair.test.js`. |
| `src/gfmService.ts` | Two roles: (1) `validateGfmOutput` — 5-guard structural validation of AI body output; (2) `postTransform` — citation-chip strip (`stripCitationChips`) + collapse-blank-lines only. Legacy exports (`preTransform`, `transformCodeBlocks`, `validateTables`, etc.) are still available but NOT called from paste path. `transformTables` is exercised by `test-gfm-tables.test.js`. |
| `src/gistService.ts` | GitHub Gist publishing |
| `src/citationCleanerService.ts` | Strip citation markers from AI output. Preserves leading indentation per line — does NOT collapse ` +` globally (would destroy 4-space code blocks, ASCII alignment, YAML list indent). |
| `src/settings.ts` | Settings UI tab + `DEFAULT_SETTINGS` constant |
| `src/types.ts` | TypeScript interfaces |

## Obsidian Plugin Patterns
- Commands: `addCommand({ id, name, callback | editorCallback })` — commands needing the `Editor` param use `editorCallback`; file-level commands that only read `getActiveFile()` MUST use plain `callback` — an `editorCallback`-gated command is silently unavailable (no notice, no log) outside an active editor, e.g. in Reading view (Copy Gist Link bug, fixed 2026-10-29)
- File menu: `registerEvent(app.workspace.on('file-menu', ...))`
- Batch menu: `registerEvent(app.workspace.on('files-menu', ...))`
- Settings tab: Extend `PluginSettingTab`, call `display()` to re-render
- **requestUrl for CORS-safe HTTP**: Use `requestUrl` from 'obsidian' instead of fetch() for GitHub API calls
- **Clipboard**: Use `navigator.clipboard.writeText()` (standard browser API)
- **Frontmatter manipulation**:
  - For the AI-reformat path: always `splitFrontmatter` first, pass `body` through GFM pipeline, re-attach frontmatter verbatim with `` `---\n${frontmatter}\n---\n${body}` ``.
  - For Gist metadata round-trip: use `parseFrontmatter` + `serializeFrontmatter`. Defensive parser will not absorb body content into frontmatter.
  - Never use `parseFrontmatter` on a file whose frontmatter has already been corrupted by an earlier round-trip without first running the "Normalize Gist Frontmatter" command or manually fixing the file.

## Implementation Workflow
- Use the superpowers flow for feature/fix work: `brainstorming` → `writing-plans` → `executing-plans` → `finishing-a-development-branch`. Specs and plans live in `docs/superpowers/specs/` and `docs/superpowers/plans/` with `YYYY-MM-DD-<topic>-{design|fixes}.md` filenames.
- Spec format: numbered findings from a static review → one task per finding, in priority order, with explicit verification (`npm run build`) per task.
- Each fix is its own commit (`fix(gfm): <short description>`) so a regression can be reverted without losing unrelated fixes.
- Two-stage review (spec compliance → code quality) catches real bugs (e.g., fence corruption, silent publish fallback).
- `npm run build` is the primary verification; `node test-gfm-tables.test.js` covers `transformTables`, `node test-gfm-paste.test.js` covers the D+guardrail pipeline (postTransform + validateGfmOutput), and `node test-effort.test.js` covers the effort resolver. When adding new GFM transforms, AI body-rewrite logic, or effort tables/parsers, add a case to the matching test file rather than relying solely on `npm run build`.
- **Auto-version-bump during SDD**: when executing multi-commit plans via `superpowers:subagent-driven-development` directly on `main` (no feature branch), `version-bump.mjs` runs after every commit and edits `dist/manifest.json`+`dist/versions.json`. After the plan finishes, the uncommitted dist files may show a version that no longer matches the latest local chore commit. Always `git pull --rebase` first — the remote's auto-bump commit (timestamped from your commits landing on the server) captures the correct version. Amend your local chore commit to a generic message like `chore: dist artifacts for N <topic> fix commits [skip ci]` to match what the diff actually contains.
