# Layout Repair Hardening — Findings (static review)

Scope: the paste → Gist pipeline as shipped in 3.0.136 +
`src/layoutRepair.ts` / `src/layoutRepairPipeline` work: `reformatForGfm` →
`validateGfmOutput` → `postTransform` → `repairGfmLayout` → AI repair pass →
snapshot → `vault.modify` → Gist publish.

Severity = impact on a published Gist, not effort.

| # | Severity | Finding | Evidence | Disposition |
|---|---|---|---|---|
| F1 | High | `acceptRepairedLayout` accepts a candidate with an odd ``` count (truncated answer); the rest of the note renders inside a fence. | verified by probe: odd-fence candidate accepted | Task 1 |
| F2 | High | AI candidates are not checked for unsafe HTML (`<script>`, `onerror=`, `javascript:`); a hallucinated answer is published to a public Gist. | code read: no guard in either gate | Task 2 |
| F3 | Med | Bullet fallback drops edge labels (`A -->|yes| B` → `A → B`); no trace in the note that a block was degraded or rebuilt. | verified: `- WAF → Tunnel`, label `yes` lost | Task 3, Task 5 |
| F4 | High | Rebuild fidelity is unchecked: a layout answer may drop or invent labels and still pass the gate. | gate only checks emptiness/length/Mermaid validity | Task 4 |
| F5 | Med | Repair calls are uncapped, sequential, untimed; the orchestration in `main.ts` has no automated test at all. | code read: loop in `main.ts`, no test file | Task 5 |
| F6 | High | Final content is never structurally validated; `validateGfmOutput` runs before repair. A broken substitution reaches `vault.modify`. | pipeline order in `main.ts` | Task 6 |
| F7 | Med | Collapsed-layout detection misses 3–5 card runs and stops at any multi-line paragraph; residual blind spot undocumented. | `matchLayoutRun` thresholds | Task 7 |
| F8 | Low | Repair activity only logs at `debug` level; no summary at info level. | `main.ts` logger call | Task 6 |
| F9 | Decision | Fail-closed asymmetry: reformat failure aborts, repair failure publishes a fallback. | pipeline order in `main.ts` | Decision D1 |
| F10 | Non-goal | The AI is author and repairer (same model); no independent oracle. | design | Mitigated by markers + honest Notice (Task 3/5) |
| F11 | Non-goal | No semantic Mermaid proof (parser/renderer verification). | design | Deferred; would use Obsidian's renderer |
| F12 | Low | `gfmPrompt` is force-assigned on load; a future UI editor would be silently overridden. | `main.ts:loadSettings` | Task 8 |

## Decisions carried by this plan

- **D1 (default: keep publishing).** An unresolved block keeps the original
  text and the paste still publishes, with an HTML-comment marker and a
  Notice. Aborting the whole paste for one diagram is worse for the user.
- **D2 (invisible markers).** A rebuilt block carries `<!--forge:ai-rebuilt-->`
  and a degraded mermaid fallback carries `<!--forge:degraded-->`: visible in
  the Gist source, invisible in the rendered page. A layout candidate the AI
  does not rebuild keeps its original text byte-identical — no marker, because
  a false-positive candidate must not leave a trace in untouched prose.
- **D3 (cap).** At most 3 AI repair calls per paste (`MAX_AI_REPAIRS`), 20 s
  timeout each (`REPAIR_TIMEOUT_MS`).

## Status (2026-11-30)

F1–F8 and F12 are implemented by plan tasks 1–8
(`docs/superpowers/plans/2026-11-30-layout-repair-hardening-fixes.md`):
unbalanced-fence and placeholder-echo rejection, unsafe-HTML rejection in both
gates, edge labels + `<!--forge:degraded-->` in the fallback, label-fidelity
gate, `isStructurallySound`, the extracted `repairLayoutWithAI` pipeline
(cap + timeout + `<!--forge:ai-rebuilt-->` + info-level summary), the
four-card detection threshold, and the `gfmPrompt` override log.

F9 is resolved by D1 (publish with fallback). F10 and F11 remain non-goals,
mitigated only by the markers and the honest Notice.