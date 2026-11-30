# Layout Repair Hardening Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Close the concrete failure modes of the paste → Gist layout-repair pipeline (unsafe/truncated AI answers, unverified rebuilds, uncapped cost, untested orchestration) without adding dependencies or user-facing settings.

**Architecture:** Harden the two existing deterministic gates in `src/layoutRepair.ts`, then move the AI-repair loop out of `main.ts` into a pure `src/layoutRepairPipeline.ts` that takes an injected AI call, enforces a call cap and timeout, and reports structural soundness so `main.ts` can fall back to the deterministic result.

**Tech Stack:** TypeScript (ES6 target, no `any`), esbuild, plain-node test scripts (esbuild + VM bundling, no `obsidian` import).

**Spec:** `docs/superpowers/specs/2026-11-30-layout-repair-hardening-findings.md`

## Global Constraints

- No new dependency. No `any`, no ignored compiler errors.
- `src/layoutRepair.ts` and `src/layoutRepairPipeline.ts` must not import `obsidian` (the test harness bundles them with esbuild + VM).
- Every task ends with `npm run build` plus all node test files green.
- One commit per task, `fix(layout): <what>`; each task is independently revertable.
- Markers are HTML comments only (`<!--forge:ai-rebuilt-->`, `<!--forge:degraded-->`): visible in the Gist source, invisible when rendered (spec D2).
- Caps: `MAX_AI_REPAIRS = 3`, `REPAIR_TIMEOUT_MS = 20000` (spec D3). Publishing continues on unresolved blocks (spec D1).

## Review Focus

- A truncated AI answer must never close the note inside a fence → Task 1 test.
- An answer echoing `<!--forge-diagram-N-->` must be rejected → Task 1 test.
- An answer that drops source labels must be rejected → Task 4 test.
- An answer carrying `<script>`/`onerror=`/`javascript:` must be rejected → Task 2 test.
- A paste with more broken blocks than the cap must stop calling AI and keep the rest as fallback → Task 6 test.

---

### Task 1: Reject structurally unsafe AI answers

**Files:**
- Modify: `src/layoutRepair.ts` (`acceptRepairedLayout`, ~line 470)
- Modify: `test-layout-repair.test.js`
- Modify: `CLAUDE.md` (AI repair pass bullet: add "candidate must have balanced fences and no placeholder echo")

**Interfaces:**
- Consumes: `acceptRepairedLayout(candidate: string, source: string): string | null`, `FENCE_OPEN` regex.
- Produces: no new export; behavior only.

- [ ] **Step 1: Write the failing test** (append to `test-layout-repair.test.js`)

```js
// 24. Structurally unsafe AI answers are rejected.
{
  const source = ['A', 'B', 'C', 'D', 'E', 'F'].join('\n\n');
  const odd = '| a | b |\n| --- | --- |\n```\nsisa terpotong';
  check('rejects unbalanced fences', acceptRepairedLayout(odd, source) === null);
  const echo = '| a | b |\n<!--forge-diagram-0-->';
  check('rejects placeholder echo', acceptRepairedLayout(echo, source) === null);
}
```

- [ ] **Step 2: Run to verify failure**

Run: `node test-layout-repair.test.js`
Expected: FAIL on both new checks.

- [ ] **Step 3: Implement**

Add a private helper and two guards in `acceptRepairedLayout`:

```ts
function hasBalancedFences(text: string): boolean {
  return text.split('\n').filter((l) => FENCE_OPEN.test(l)).length % 2 === 0;
}
```

Then, right after the `<<GFM_BODY` check: `if (!hasBalancedFences(text) || text.includes('<!--forge-')) return null;`

- [ ] **Step 4: Run to verify pass**

Run: `node test-layout-repair.test.js && npm run build`
Expected: all pass, build clean.

- [ ] **Step 5: Commit**

```bash
git add src/layoutRepair.ts test-layout-repair.test.js CLAUDE.md
git commit -m "fix(layout): reject AI answers with unbalanced fences or placeholder echo"
```

---

### Task 2: Reject unsafe HTML in AI answers

**Files:**
- Modify: `src/layoutRepair.ts` (`acceptRepairedLayout`, `acceptRepairedDiagram`)
- Modify: `test-layout-repair.test.js`
- Modify: `CLAUDE.md` (AI repair pass bullet: add "unsafe HTML `script/iframe/on*=/javascript:` rejected")

**Interfaces:**
- Consumes: both gates as they exist after Task 1.
- Produces: no new export; behavior only.

- [ ] **Step 1: Write the failing test**

```js
// 25. Unsafe HTML in AI answers is rejected.
{
  const source = ['A', 'B', 'C', 'D', 'E', 'F'].join('\n\n');
  const script = '| a | b |\n| --- | --- |\n<script>x</script>';
  check('rejects script tag', acceptRepairedLayout(script, source) === null);
  const handler = '| a | b |\n| --- | --- |\n<img src=x onerror=alert(1)>';
  check('rejects inline handler', acceptRepairedLayout(handler, source) === null);
  check(
    'rejects script in mermaid',
    acceptRepairedDiagram('```mermaid\nsequenceDiagram\nA->>B: <script>x</script>\n```') === null
  );
}
```

- [ ] **Step 2: Run to verify failure**

Run: `node test-layout-repair.test.js`
Expected: FAIL on the three new checks.

- [ ] **Step 3: Implement**

Add a module constant `const UNSAFE_HTML = /<\s*(script|iframe|object|embed)\b|on[a-z]+\s*=|javascript:/i;` and reject in both gates: in `acceptRepairedLayout` after the fence/echo guard (`if (UNSAFE_HTML.test(text)) return null;`) and in `acceptRepairedDiagram` before parsing (`if (UNSAFE_HTML.test(candidate)) return null;`).

- [ ] **Step 4: Run to verify pass**

Run: `node test-layout-repair.test.js && npm run build`

- [ ] **Step 5: Commit**

```bash
git add src/layoutRepair.ts test-layout-repair.test.js CLAUDE.md
git commit -m "fix(layout): reject unsafe HTML in AI-repaired blocks"
```

---

### Task 3: Keep edge labels in the fallback and mark degraded blocks

**Files:**
- Modify: `src/layoutRepair.ts` (`mermaidToBullets`, degraded branch of `repairGfmLayout`)
- Modify: `test-layout-repair.test.js`
- Modify: `CLAUDE.md` ("deterministic" bullet: mention edge labels + `<!--forge:degraded-->`)

**Interfaces:**
- Consumes: `mermaidToBullets(raw: string[]): string | null`.
- Produces: `DegradedBlock.fallback` now ends with a newline plus `<!--forge:degraded-->`.

- [ ] **Step 1: Write the failing test**

```js
// 26. Fallback keeps edge labels and carries a degraded marker.
{
  const doc = '```mermaid\nflowchart TB\nA["WAF"] -->|yes| B["Tunnel"]\nB --> C["x"; oops [\n```';
  const out = repair(doc);
  check('bullet fallback keeps edge labels', out.includes('WAF → Tunnel (yes)'), out);
  check('degraded fallback carries marker', out.includes('<!--forge:degraded-->'), out);
  const textFence = repair('```mermaid\nflowchart TB\nA[broken --> B["ok"]\n```');
  check('text fence carries marker', textFence.includes('<!--forge:degraded-->'), textFence);
}
```

- [ ] **Step 2: Run to verify failure**

Run: `node test-layout-repair.test.js`
Expected: FAIL on all three new checks.

- [ ] **Step 3: Implement**

In `mermaidToBullets`, capture the optional edge label `(?:\|([^|]*)\|\s*)?` and append it to the bullet: `- ${name(a)} → ${name(b)} (${label})` when the label is non-empty after stripping surrounding `"`.

In `repairGfmLayout`, set `fallback = (\`${base}\n<!--forge:degraded-->\`)` before pushing it into `degradedBlocks`.

- [ ] **Step 4: Run to verify pass**

Run: `node test-layout-repair.test.js && npm run build`

- [ ] **Step 5: Commit**

```bash
git add src/layoutRepair.ts test-layout-repair.test.js CLAUDE.md
git commit -m "fix(layout): keep edge labels in fallback and mark degraded blocks"
```

---

### Task 4: Verify label fidelity of AI layout rebuilds

**Files:**
- Modify: `src/layoutRepair.ts` (`acceptRepairedLayout`)
- Modify: `test-layout-repair.test.js`
- Modify: `CLAUDE.md` (AI repair pass bullet: add fidelity rule "≥90% of source labels verbatim")

**Interfaces:**
- Consumes: `acceptRepairedLayout(candidate: string, source: string)`.
- Produces: no new export; behavior only.

- [ ] **Step 1: Write the failing test**

```js
// 27. Rebuilds must keep the source labels.
{
  const labels = ['Alpha', 'Beta', 'Gamma', 'Delta', 'Epsilon', 'Zeta', 'Eta', 'Theta', 'Iota', 'Kappa'];
  const source = labels.join('\n\n');
  const table = (n) =>
    ['| Label |', '| --- |', ...labels.slice(0, n).map((l) => `| ${l} |`)].join('\n');
  check('all labels accepted', acceptRepairedLayout(table(10), source) === table(10));
  check('one label missing allowed', acceptRepairedLayout(table(9), source) === table(9));
  check('two labels dropped rejected', acceptRepairedLayout(table(8), source) === null);
}
```

- [ ] **Step 2: Run to verify failure**

Run: `node test-layout-repair.test.js`
Expected: FAIL on "two labels dropped rejected".

- [ ] **Step 3: Implement**

In `acceptRepairedLayout`, after the length checks:

```ts
const labels = source.split('\n\n').map((s) => s.trim()).filter(Boolean);
if (labels.length > 0) {
  const hay = text.toLowerCase();
  const missing = labels.filter((l) => !hay.includes(l.toLowerCase())).length;
  if (missing > Math.floor(labels.length * 0.1)) return null;
}
```

- [ ] **Step 4: Run to verify pass**

Run: `node test-layout-repair.test.js && npm run build`

- [ ] **Step 5: Commit**

```bash
git add src/layoutRepair.ts test-layout-repair.test.js CLAUDE.md
git commit -m "fix(layout): require rebuilds to keep source labels"
```

---

### Task 5: Structural soundness check for final content

**Files:**
- Modify: `src/layoutRepair.ts` (new export)
- Modify: `test-layout-repair.test.js`

**Interfaces:**
- Consumes: `FENCE_OPEN`.
- Produces: `export function isStructurallySound(content: string): boolean` (consumed in Task 6).

- [ ] **Step 1: Write the failing test**

```js
// 28. Final content structural check.
{
  check('sound: balanced fences', isStructurallySound('```js\nx\n```') === true);
  check('unsound: odd fence', isStructurallySound('```js\nx') === false);
  check('unsound: leftover token', isStructurallySound('a\n<!--forge-diagram-0-->') === false);
  check('unsound: dangling list marker', isStructurallySound('- a\n-') === false);
}
```

Add `isStructurallySound` to the test harness destructuring at the top of the file.

- [ ] **Step 2: Run to verify failure**

Run: `node test-layout-repair.test.js`
Expected: FAIL — `isStructurallySound` is not a function.

- [ ] **Step 3: Implement**

```ts
export function isStructurallySound(content: string): boolean {
  if (!hasBalancedFences(content)) return false;
  if (content.includes('<!--forge-diagram-')) return false;
  const last = content.split('\n').filter((l) => l.trim() !== '').pop() ?? '';
  return !/^([-*]|\d+\.)\s*$/.test(last.trim());
}
```

- [ ] **Step 4: Run to verify pass**

Run: `node test-layout-repair.test.js && npm run build`

- [ ] **Step 5: Commit**

```bash
git add src/layoutRepair.ts test-layout-repair.test.js
git commit -m "feat(layout): add structural soundness check for final content"
```

---

### Task 6: Extract the AI repair loop into a tested pipeline

**Files:**
- Create: `src/layoutRepairPipeline.ts`
- Create: `test-layout-pipeline.test.js`
- Modify: `src/main.ts` (replace the inline repair loop, lines ~620-680)
- Modify: `CLAUDE.md` (Build & Quality: add the new test file; AI repair bullet: cap/timeout/pipeline)

**Interfaces:**
- Consumes: `repairGfmLayout`, `acceptRepairedDiagram`, `acceptRepairedLayout`, `resolveDegradedBlocks`, `isStructurallySound`, `DegradedBlock`; `GFM_REPAIR_PROMPT`, `GFM_LAYOUT_PROMPT`.
- Produces:
```ts
export const MAX_AI_REPAIRS = 3;
export const REPAIR_TIMEOUT_MS = 20000;
export type AICall = (prompt: string, source: string) => Promise<string>;
export interface LayoutPipelineOptions { maxAiRepairs?: number; timeoutMs?: number }
export interface LayoutPipelineResult {
  content: string;            // placeholders resolved
  sound: boolean;             // isStructurallySound(content)
  fallbackContent: string;    // repairGfmLayout(input) output when !sound
  deterministicRepaired: number;
  aiRepaired: number;
  unresolved: number;
  fenced: number;
}
export async function repairLayoutWithAI(
  content: string,
  call: AICall,
  options?: LayoutPipelineOptions
): Promise<LayoutPipelineResult>
```

- [ ] **Step 1: Write the failing test** (`test-layout-pipeline.test.js`, async harness, same esbuild+VM pattern)

```js
const brokenDiagram = '```mermaid\nflowchart TB\nA[broken --> B["ok"]\n```';
const labels = ['Karyawan Pelanggan', 'Web & Flutter Mobile', 'Cloudflare WAF', 'DDoS · Bot · Rate Limit', 'Cloudflare Tunnel', 'Private Origin', 'API Gateway / BFF', 'Keycloak · MFA · JWT'];
const collapsed = labels.join('\n\n');

(async () => {
  let seen = [];
  let r = await repairLayoutWithAI(brokenDiagram, async (p, s) => {
    seen.push([p, s]); return '```mermaid\nflowchart TB\nA --> B\n```';
  });
  check('diagram prompt used', seen[0][0].startsWith('You repair ONE'));
  check('diagram repaired', r.aiRepaired === 1 && r.unresolved === 0 && r.content.includes('<!--forge:ai-rebuilt-->'));

  seen = [];
  await repairLayoutWithAI(collapsed, async (p) => {
    seen.push([p]); return '| Komponen |\n| --- |\n' + labels.map((l) => `| ${l} |`).join('\n');
  });
  check('layout prompt used', seen[0][0].startsWith('You rebuild a layout'));

  r = await repairLayoutWithAI(collapsed, async () => 'NONE');
  check('NONE keeps original', r.unresolved === 1 && r.content.includes('Karyawan Pelanggan'));

  r = await repairLayoutWithAI(collapsed, async () => { throw new Error('boom'); });
  check('throwing AI keeps original', r.unresolved === 1);

  r = await repairLayoutWithAI(collapsed, () => new Promise((res) => setTimeout(() => res('| a |'), 80)), { timeoutMs: 10 });
  check('timeout keeps original', r.unresolved === 1);

  let calls = 0;
  const four = [brokenDiagram, brokenDiagram, brokenDiagram, brokenDiagram].join('\n\n');
  r = await repairLayoutWithAI(four, async () => { calls++; return 'NONE'; });
  check('cap limits calls', calls === MAX_AI_REPAIRS);
  check('cap counts unresolved', r.unresolved === 4);

  let called = false;
  r = await repairLayoutWithAI('Some paragraph with a full sentence.', async () => { called = true; return ''; });
  check('clean content never calls AI', called === false && r.aiRepaired === 0 && r.sound === true);

  r = await repairLayoutWithAI('```js\nx', async () => '');
  check('unsound input flagged', r.sound === false);

  console.log(`\n${pass} pass / ${fail} fail`);
  process.exit(fail === 0 ? 0 : 1);
})();
```

- [ ] **Step 2: Run to verify failure**

Run: `node test-layout-pipeline.test.js`
Expected: esbuild/require error — module does not exist.

- [ ] **Step 3: Implement `repairLayoutWithAI`**

Loop `first.degradedBlocks`; anything past `maxAiRepairs` resolves to `block.fallback`; otherwise call with `kind === 'diagram' ? GFM_REPAIR_PROMPT : GFM_LAYOUT_PROMPT` inside a `try/catch` and a timeout race (`Promise.race` with a cleared timer, returns `null` on timeout); gate with `acceptRepairedDiagram` / `acceptRepairedLayout`; on acceptance store `` `${fixed}\n<!--forge:ai-rebuilt-->` ``. Resolve with `resolveDegradedBlocks`, then return the interface above with `sound: isStructurallySound(joined)` and `fallbackContent: repairGfmLayout(content).content`.

- [ ] **Step 4: Delegate from `main.ts`**

Replace the inline `for (const block of repairedLayout.degradedBlocks)` loop with:

```ts
const aiPipeline = await repairLayoutWithAI(
  this.gfmService.postTransform(reformatted, this.settings.cleanQAPrefix, sentPrompt),
  (prompt, source) => this.aiService.reformatForGfm(source, prompt)
);
const repairedLayout = aiPipeline.sound ? aiPipeline.content : aiPipeline.fallbackContent;
```

Keep the existing Notice (driven by `aiPipeline.unresolved`) and move the summary to `this.logger.info(...)`. Remove now-unused imports (`acceptRepairedDiagram`, `acceptRepairedLayout`, `resolveDegradedBlocks`, prompt constants) from `main.ts`.

- [ ] **Step 5: Run to verify pass**

Run: `node test-layout-pipeline.test.js && node test-layout-repair.test.js && npm run build`

- [ ] **Step 6: Commit**

```bash
git add src/layoutRepairPipeline.ts test-layout-pipeline.test.js src/main.ts CLAUDE.md
git commit -m "feat(layout): extract gated AI repair pipeline with cap and timeout"
```

---

### Task 7: Tune collapsed-layout detection for short card runs

**Files:**
- Modify: `src/layoutRepair.ts` (`matchLayoutRun`)
- Modify: `test-layout-repair.test.js`
- Modify: `CLAUDE.md` (collapsed-layout bullet: thresholds 6 / 4-all-short)

**Interfaces:**
- Consumes: `matchLayoutRun(lines: string[], start: number)`.
- Produces: no new export; behavior only.

- [ ] **Step 1: Write the failing test**

```js
// 29. Short card runs are detected; mixed runs are not.
{
  const cards = ['WAF', 'Tunnel', 'BFF', 'Admin'].join('\n\n');
  check('four very short labels detected', repairGfmLayout(cards).degraded === 1);
  const mixed = ['WAF', 'Tunnel', 'BFF', 'Admin Gateway dengan MFA wajib'].join('\n\n');
  check('four mixed labels not detected', repairGfmLayout(mixed).degraded === 0);
}
```

- [ ] **Step 2: Run to verify failure**

Run: `node test-layout-repair.test.js`
Expected: FAIL on "four very short labels detected" (current minimum is 6).

- [ ] **Step 3: Implement**

In `matchLayoutRun`, after collecting `paras`: `const allShort = paras.every((p) => p.split(/\s+/).length <= 3); const min = allShort ? 4 : 6;` and use `if (paras.length < min) return null;`. Keep the existing `short < 3` rule.

- [ ] **Step 4: Run to verify pass**

Run: `node test-layout-repair.test.js && node test-layout-pipeline.test.js && npm run build`

- [ ] **Step 5: Commit**

```bash
git add src/layoutRepair.ts test-layout-repair.test.js CLAUDE.md
git commit -m "fix(layout): detect four-card collapsed runs"
```

---

### Task 8: Guard the forced prompt override and document the contract

**Files:**
- Modify: `src/main.ts` (`loadSettings`)
- Modify: `CLAUDE.md` (Paste pipeline + Visual layout reconstruction bullets: markers, caps, decision D1)
- Modify: `docs/superpowers/specs/2026-11-30-layout-repair-hardening-findings.md` (mark tasks done)

**Interfaces:**
- Consumes: `DEFAULT_SETTINGS.gfmPrompt`.
- Produces: none.

- [ ] **Step 1: Implement the guard**

In `loadSettings`, before the force-assign, log when a stored prompt differs from the shipped one (a manual edit is being discarded):

```ts
if (loadedData.gfmPrompt && loadedData.gfmPrompt !== DEFAULT_SETTINGS.gfmPrompt) {
  this.logger.debug('Overriding stored gfmPrompt with the shipped default (no UI editor).');
}
```

- [ ] **Step 2: Update docs**

Append to the paste-pipeline bullet: resolves placeholders, caps AI repairs at 3, keeps publishing on unresolved blocks (D1), markers `<!--forge:ai-rebuilt-->`/`<!--forge:degraded-->`. Mark F1–F8/F12 done in the findings doc.

- [ ] **Step 3: Verify**

Run: `npm run build && node test-layout-repair.test.js && node test-layout-pipeline.test.js && node test-gfm-paste.test.js && node test-gfm-tables.test.js && node test-effort.test.js`
Expected: build clean, every suite 0 fail.

- [ ] **Step 4: Commit**

```bash
git add src/main.ts CLAUDE.md docs/superpowers/specs/2026-11-30-layout-repair-hardening-findings.md
git commit -m "docs(layout): record repair contract and prompt override guard"
```