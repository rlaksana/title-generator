#!/usr/bin/env node
// Regression test for deterministic layout repair (src/layoutRepair.ts).
//
// Covers:
//   - Mermaid repair: unquoted labels, unicode arrows, missing `end`,
//     init directives stripped, non-flow diagrams passed through
//   - Degradation: no "Unable to render" source survives — broken flowcharts
//     become a readable edge list or a ```text fence
//   - ASCII layout: unfenced box-drawing runs get a ```text fence; fenced
//     content and prose stay untouched
//   - Idempotence
//
// Same self-contained pattern as test-gfm-paste.test.js: esbuild + VM, no
// build artifacts, no `obsidian` import.

const vm = require('vm');
const path = require('path');
const esbuild = require('esbuild');

const compiled = esbuild.buildSync({
  entryPoints: [path.join(__dirname, 'src', 'layoutRepair.ts')],
  bundle: true,
  format: 'cjs',
  platform: 'node',
  target: 'node18',
  write: false,
}).outputFiles[0].text;

const sandboxModule = { exports: {} };
const sandbox = {
  require,
  module: sandboxModule,
  exports: sandboxModule.exports,
  __filename: 'layoutRepair.ts',
  __dirname: __dirname,
  console,
};
vm.createContext(sandbox);
vm.runInContext(compiled, sandbox, { filename: 'layoutRepair.ts' });

const {
  repairGfmLayout,
  acceptRepairedDiagram,
  acceptRepairedLayout,
  resolveDegradedBlocks,
  isStructurallySound,
} = sandboxModule.exports;

let pass = 0;
let fail = 0;
function check(name, condition, detail) {
  if (condition) {
    console.log(`PASS ${name}`);
    pass++;
  } else {
    console.log(`FAIL ${name}${detail ? ': ' + detail : ''}`);
    fail++;
  }
}
const repair = (s) => repairGfmLayout(s).content;

// 1. Valid flowchart is kept byte-identical.
{
  const input = [
    '```mermaid',
    'flowchart TB',
    '    subgraph Customer["Karyawan Pelanggan"]',
    '        C1["Web & Flutter Mobile"]',
    '    end',
    '    C1 --> WAF["Cloudflare WAF<br/>DDoS"]',
    '    WAF --> Tunnel["Cloudflare Tunnel"]',
    '```',
  ].join('\n');
  const res = repairGfmLayout(input);
  check('valid mermaid unchanged', res.content === input, JSON.stringify(res));
  check('valid mermaid counts as repaired', res.repaired === 1);
}

// 2. Unquoted label with parentheses gets quoted.
{
  const input = [
    '```mermaid',
    'flowchart LR',
    'A[Cloudflare WAF (DDoS)] --> B[Origin]',
    '```',
  ].join('\n');
  const out = repair(input);
  check(
    'unquoted label with parentheses quoted',
    out.includes('A["Cloudflare WAF (DDoS)"]') && out.includes('B["Origin"]'),
    out
  );
}

// 3. Missing `end` on a subgraph is appended.
{
  const input = [
    '```mermaid',
    'flowchart TB',
    'subgraph K8s["Kubernetes"]',
    'A["API"] --> B["DB"]',
    '```',
  ].join('\n');
  const out = repair(input);
  const body = out.split('\n');
  check(
    'missing subgraph end appended',
    body[body.length - 2] === 'end' && out.includes('A["API"] --> B["DB"]'),
    out
  );
}

// 4. Unicode arrows become -->.
{
  const input = [
    '```mermaid',
    'flowchart LR',
    'A["WAF"] → B["Tunnel"]',
    'B —> C["BFF"]',
    '```',
  ].join('\n');
  const out = repair(input);
  check(
    'unicode arrows normalized',
    out.includes('A["WAF"] --> B["Tunnel"]') && out.includes('B --> C["BFF"]'),
    out
  );
}

// 5. init directive stripped, comments kept.
{
  const input = [
    '```mermaid',
    '%%{init: {"theme":"dark"}}%%',
    'flowchart LR',
    '%% internal note',
    'A["x"] --> B["y"]',
    '```',
  ].join('\n');
  const out = repair(input);
  check(
    'init directive stripped, comment kept',
    !out.includes('%%{init') && out.includes('%% internal note'),
    out
  );
}

// 6. Unbalanced bracket -> no mermaid block survives (no error box).
{
  const input = [
    '```mermaid',
    'flowchart TB',
    'A[broken --> B["ok"]',
    '```',
  ].join('\n');
  const out = repair(input);
  check(
    'unbalanced bracket degrades',
    !out.includes('```mermaid') && out.includes('```text'),
    out
  );
}

// 7. Broken flowchart with parseable edges degrades to a bullet list.
{
  const input = [
    '```mermaid',
    'flowchart TB',
    'A["Alpha"] --> B["Beta"]',
    'B --> C["Gamma"; oops [',
    '```',
  ].join('\n');
  const out = repair(input);
  check(
    'broken flowchart becomes readable edge list',
    !out.includes('```mermaid') &&
      out.includes('Alpha → Beta') &&
      out.includes('Beta → Gamma'),
    out
  );
}

// 8. Unknown flowchart syntax degrades instead of rendering an error box.
{
  const input = [
    '```mermaid',
    'flowchart TB',
    'A["ok"] --> B["ok2"]',
    'this line is prose the model leaked',
    '```',
  ].join('\n');
  const res = repairGfmLayout(input);
  check(
    'leaked prose line triggers degradation',
    !res.content.includes('```mermaid') && res.degraded === 1,
    res.content
  );
}

// 9. Non-flowchart mermaid is passed through untouched.
{
  const input = [
    '```mermaid',
    'sequenceDiagram',
    'Alice->>John: Hello',
    '```',
  ].join('\n');
  check('sequenceDiagram untouched', repair(input) === input);
}

// 10. Unfenced ASCII box layout gets a text fence.
{
  const input = [
    'Before',
    '',
    '┌──────────┐',
    '│  WAF     │',
    '└──────────┘',
    '',
    'After',
  ].join('\n');
  const res = repairGfmLayout(input);
  check(
    'ascii box layout fenced',
    res.fenced === 1 &&
      res.content.includes('```text\n┌──────────┐\n│  WAF     │\n└──────────┘\n```'),
    res.content
  );
  check(
    'text around the fence preserved',
    res.content.startsWith('Before\n\n') && res.content.endsWith('\n\nAfter'),
    res.content
  );
}

// 11. Box chars already inside a fence stay untouched.
{
  const input = '```text\n┌──┐\n│  │\n└──┘\n```';
  const res = repairGfmLayout(input);
  check('fenced ascii untouched', res.content === input && res.fenced === 0);
}

// 12. Single prose arrow is not fenced.
{
  const input = 'Proses A → B terjadi otomatis.';
  const res = repairGfmLayout(input);
  check('single prose arrow untouched', res.content === input && res.fenced === 0);
}

// 13. Non-mermaid fence is copied verbatim.
{
  const input = '```js\nconst a = 1;\n```';
  check('other fence verbatim', repair(input) === input);
}

// 14. One-line `graph LR; ...` form is split instead of degraded.
{
  const input = '```mermaid\ngraph LR; A --> B; B --> C\n```';
  const out = repair(input);
  check(
    'semicolon-packed header split',
    out.includes('graph LR\n') && out.includes('A --> B') && out.includes('B --> C'),
    out
  );
}

// 15. Stray `end` without a subgraph is dropped, not degraded.
{
  const input = '```mermaid\nflowchart TB\nA --> B\nend\n```';
  const out = repair(input);
  const res = repairGfmLayout(input);
  check(
    'stray end dropped',
    out.includes('A --> B') && !/\nend\n/.test(out) && res.degraded === 0,
    out
  );
}

// 16. HTML outside a label and untitled subgraph degrade instead of erroring.
{
  const html = '```mermaid\nflowchart TB\nA --> B <br/> C\n```';
  check('html outside label degrades', !repair(html).includes('```mermaid'));
  const untitled = '```mermaid\nflowchart TB\nsubgraph\nA --> B\n```';
  check(
    'untitled subgraph degrades',
    !repair(untitled).includes('```mermaid')
  );
}

// 17. Placeholder mode exposes the block for the AI repair pass.
{
  const input = [
    '```mermaid',
    'flowchart TB',
    'A[broken --> B["ok"]',
    '```',
  ].join('\n');
  const res = repairGfmLayout(input, { placeholders: true });
  check(
    'placeholder mode leaves a token',
    res.content.includes('<!--forge-diagram-0-->') &&
      res.degradedBlocks.length === 1 &&
      res.degradedBlocks[0].source.includes('A[broken'),
    JSON.stringify(res)
  );
  const resolved = resolveDegradedBlocks(
    res,
    new Map([['<!--forge-diagram-0-->', '```mermaid\nflowchart TB\nA --> B\n```']])
  );
  check(
    'resolveDegradedBlocks substitutes the AI answer',
    resolved.includes('```mermaid\nflowchart TB\nA --> B\n```') &&
      !resolved.includes('forge-diagram'),
    resolved
  );
  const fellBack = resolveDegradedBlocks(res, new Map());
  check(
    'resolveDegradedBlocks falls back without an answer',
    fellBack.includes('```text') && !fellBack.includes('forge-diagram'),
    fellBack
  );
}

// 18. AI repairs are re-validated and normalized.
{
  const good = acceptRepairedDiagram(
    '```mermaid\nflowchart LR\nA[Cloudflare WAF (DDoS)] --> B[Origin]\n```'
  );
  check(
    'acceptRepairedDiagram quotes labels',
    good ===
      '```mermaid\nflowchart LR\nA["Cloudflare WAF (DDoS)"] --> B["Origin"]\n```',
    good
  );
  check(
    'acceptRepairedDiagram accepts a bare body',
    acceptRepairedDiagram('flowchart TB\nA --> B') !== null
  );
  check('acceptRepairedDiagram rejects prose', acceptRepairedDiagram('Here you go!') === null);
  check('acceptRepairedDiagram rejects NONE', acceptRepairedDiagram('NONE') === null);
  check(
    'acceptRepairedDiagram accepts a balanced sequenceDiagram',
    acceptRepairedDiagram('```mermaid\nsequenceDiagram\nAlice->>Bob: hi\n```') !== null
  );
  check(
    'acceptRepairedDiagram rejects a broken non-flow diagram',
    acceptRepairedDiagram('```mermaid\nsequenceDiagram\nAlice->>Bob: "hi\n```') === null
  );
}

// 19. Non-flow diagram with unbalanced quotes degrades instead of passing.
{
  const input = '```mermaid\nsequenceDiagram\nAlice->>Bob: "unclosed\n```';
  const res = repairGfmLayout(input);
  check(
    'broken non-flow diagram degrades',
    res.degraded === 1 && !res.content.includes('```mermaid'),
    res.content
  );
}

// 20. Collapsed layout (short label paragraphs) is detected as a candidate.
{
  const labels = [
    'Karyawan Pelanggan',
    'Web & Flutter Mobile',
    'Cloudflare WAF',
    'DDoS · Bot · Rate Limit',
    'Cloudflare Tunnel',
    'Private Origin',
    'API Gateway / BFF',
    'Keycloak · MFA · JWT',
  ];
  const input = labels.join('\n\n');
  const res = repairGfmLayout(input, { placeholders: true });
  check(
    'collapsed layout detected',
    res.degraded === 1 &&
      res.degradedBlocks.length === 1 &&
      res.degradedBlocks[0].kind === 'layout' &&
      res.degradedBlocks[0].source.includes('Karyawan Pelanggan'),
    JSON.stringify(res.degradedBlocks)
  );
  const plain = repairGfmLayout(input);
  check(
    'layout fallback keeps the original text',
    plain.content === input && plain.degraded === 1,
    plain.content
  );
}

// 21. Too few paragraphs, or sentence-shaped ones, are not a layout.
{
  const few = ['Satu', 'Dua', 'Tiga'].join('\n\n');
  check('three labels not enough', repairGfmLayout(few).degraded === 0);

  const sentences = [
    'Ini kalimat pertama.',
    'Ini kalimat kedua.',
    'Ini kalimat ketiga.',
    'Ini kalimat keempat.',
    'Ini kalimat kelima.',
    'Ini kalimat keenam.',
  ].join('\n\n');
  check(
    'sentence paragraphs not a layout',
    repairGfmLayout(sentences).degraded === 0
  );
}

// 22. AI layout rebuild is gated.
{
  const source = ['A', 'B', 'C', 'D', 'E', 'F'].join('\n\n');
  const table = [
    '| Label | Nilai |',
    '| --- | --- |',
    '| A | B |',
    '| C | D |',
    '| E | F |',
  ].join('\n');
  check(
    'acceptRepairedLayout accepts a table',
    acceptRepairedLayout(table, source) === table
  );
  check(
    'acceptRepairedLayout rejects NONE',
    acceptRepairedLayout('NONE', source) === null
  );
  check(
    'acceptRepairedLayout rejects unchanged input',
    acceptRepairedLayout(source, source) === null
  );
  check(
    'acceptRepairedLayout rejects truncation',
    acceptRepairedLayout('A', source) === null
  );
  const withMermaid = [
    '```mermaid',
    'flowchart LR',
    'A[WAF (DDoS)] --> B[Origin]',
    '```',
  ].join('\n');
  const fixed = acceptRepairedLayout(withMermaid, source);
  check(
    'acceptRepairedLayout repairs embedded mermaid',
    fixed !== null &&
      fixed.includes('A["WAF (DDoS)"] --> B["Origin"]'),
    fixed
  );
  const brokenMermaid = [
    '```mermaid',
    'flowchart LR',
    'A[broken --> B["ok"]',
    '```',
  ].join('\n');
  check(
    'acceptRepairedLayout rejects broken embedded mermaid',
    acceptRepairedLayout(brokenMermaid, source) === null
  );
}

// 23. Doubled-delimiter shapes keep their shape.
{
  const input = [
    '```mermaid',
    'flowchart LR',
    'A[(database)] --> B((service))',
    '```',
  ].join('\n');
  check('cylinder/circle shapes untouched', repair(input) === input);
}

// 15. ASCII run inside a blockquote is not fenced (container would break).
{
  const input = '> ┌──┐\n> │  │\n> └──┘';
  const res = repairGfmLayout(input);
  check('blockquoted ascii untouched', res.content === input && res.fenced === 0);
}

// 16. Idempotence on a mixed document.
{
  const input = [
    '```mermaid',
    'flowchart TB',
    'A[Cloudflare WAF (DDoS)] → B[Origin]',
    'subgraph Inner["x"]',
    'B --> C["y"]',
    '```',
    '',
    '┌──┐',
    '│  │',
    '└──┘',
  ].join('\n');
  const once = repair(input);
  const twice = repair(once);
  check('repair is idempotent', once === twice, `${once}\n---\n${twice}`);
}

// 24. Structurally unsafe AI answers are rejected.
{
  const source = ['A', 'B', 'C', 'D', 'E', 'F'].join('\n\n');
  const odd = '| a | b |\n| --- | --- |\n```\nsisa terpotong';
  check('rejects unbalanced fences', acceptRepairedLayout(odd, source) === null);
  const echo = '| a | b |\n<!--forge-diagram-0-->';
  check('rejects placeholder echo', acceptRepairedLayout(echo, source) === null);
}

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

// 26. Fallback keeps edge labels and carries a degraded marker.
{
  const doc = '```mermaid\nflowchart TB\nA["WAF"] -->|yes| B["Tunnel"]\nB --> C["x"; oops [\n```';
  const out = repair(doc);
  check('bullet fallback keeps edge labels', out.includes('WAF → Tunnel (yes)'), out);
  check('degraded fallback carries marker', out.includes('<!--forge:degraded-->'), out);
  const textFence = repair('```mermaid\nflowchart TB\nA[broken --> B["ok"]\n```');
  check('text fence carries marker', textFence.includes('<!--forge:degraded-->'), textFence);
}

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

// 28. Final content structural check.
{
  check('sound: balanced fences', isStructurallySound('```js\nx\n```') === true);
  check('unsound: odd fence', isStructurallySound('```js\nx') === false);
  check('unsound: leftover token', isStructurallySound('a\n<!--forge-diagram-0-->') === false);
  check('unsound: dangling list marker', isStructurallySound('- a\n-') === false);
}

// 29. Short card runs are detected; mixed runs are not.
{
  const cards = ['WAF', 'Tunnel', 'BFF', 'Admin'].join('\n\n');
  check('four very short labels detected', repairGfmLayout(cards).degraded === 1);
  const mixed = ['WAF', 'Tunnel', 'BFF', 'Admin Gateway dengan MFA wajib'].join('\n\n');
  check('four mixed labels not detected', repairGfmLayout(mixed).degraded === 0);
}

// 30. Inline-handler detection only fires inside an HTML tag.
{
  const source = ['Alpha', 'Beta', 'Gamma', 'Delta', 'Epsilon', 'Zeta'].join('\n\n');
  const table = [
    '| Label | Nilai |',
    '| --- | --- |',
    '| Alpha | condition=ok |',
    '| Beta | Connection=active |',
    '| Gamma | oncall=yes |',
    '| Delta | Epsilon |',
    '| Zeta | x |',
  ].join('\n');
  check('accepts benign key=value', acceptRepairedLayout(table, source) !== null);
  check(
    'rejects slash-separated handler',
    acceptRepairedLayout('| a |\n| --- |\n<svg/onload=alert(1)>', source) === null
  );
}

// 31. Quoted edge labels (`-->|"yes"|`) are valid mermaid, not a parse error.
{
  const input = '```mermaid\nflowchart TB\nA["WAF"] -->|"yes"| B["Tunnel"]\n```';
  const res = repairGfmLayout(input);
  check(
    'quoted edge label kept as diagram',
    res.degraded === 0 && res.content.includes('```mermaid'),
    res.content
  );
}

// 32. Two shapes on one node (`A["x"]("y")`) is a mermaid parse error
// ("got 'PS'") that the bracket/quote invariants alone do not catch.
{
  const input = [
    '```mermaid',
    'flowchart TB',
    'P --> K["Publish, Audit, Auto-Purge"]("Apache Kafka<br/>(topics)")',
    '```',
  ].join('\n');
  const res = repairGfmLayout(input);
  check(
    'stacked shape degrades instead of publishing',
    res.degraded === 1 && !res.content.includes('```mermaid'),
    res.content
  );
  const chained = '```mermaid\nflowchart TB\nA["x"] --> B["y"] --> C("z")\n```';
  const kept = repairGfmLayout(chained);
  check(
    'one shape per node stays a diagram',
    kept.degraded === 0 && kept.content.includes('```mermaid'),
    kept.content
  );
  check(
    'acceptRepairedDiagram rejects stacked shape',
    acceptRepairedDiagram(
      '```mermaid\nflowchart TB\nP --> K["x"]("y")\n```'
    ) === null
  );
}

console.log(`\n${pass} pass / ${fail} fail`);
process.exit(fail === 0 ? 0 : 1);