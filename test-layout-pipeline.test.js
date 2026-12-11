#!/usr/bin/env node
// Regression test for the gated AI repair pipeline (src/layoutRepairPipeline.ts).
//
// Covers: prompt routing by block kind, acceptance, NONE / throwing / timing-out
// answers, the call cap, no AI call on clean content, and the soundness flag.
//
// Same self-contained pattern as test-layout-repair.test.js: esbuild + VM, no
// build artifacts, no `obsidian` import.

const vm = require('vm');
const path = require('path');
const esbuild = require('esbuild');

const compiled = esbuild.buildSync({
  entryPoints: [path.join(__dirname, 'src', 'layoutRepairPipeline.ts')],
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
  __filename: 'layoutRepairPipeline.ts',
  __dirname: __dirname,
  console,
  setTimeout,
  clearTimeout,
};
vm.createContext(sandbox);
vm.runInContext(compiled, sandbox, { filename: 'layoutRepairPipeline.ts' });

const { repairLayoutWithAI, MAX_AI_REPAIRS } = sandboxModule.exports;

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

const brokenDiagram = '```mermaid\nflowchart TB\nA[broken --> B["ok"]\n```';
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
const collapsed = labels.join('\n\n');

(async () => {
  let seen = [];
  let r = await repairLayoutWithAI(brokenDiagram, async (p, s) => {
    seen.push([p, s]);
    return '```mermaid\nflowchart TB\nA --> B\n```';
  });
  check('diagram prompt used', seen[0][0].startsWith('You repair ONE'));
  check(
    'diagram repaired',
    r.aiRepaired === 1 &&
      r.unresolved === 0 &&
      r.content.includes('<!--forge:ai-rebuilt-->')
  );

  seen = [];
  await repairLayoutWithAI(collapsed, async (p) => {
    seen.push([p]);
    return '| Komponen |\n| --- |\n' + labels.map((l) => `| ${l} |`).join('\n');
  });
  check('layout prompt used', seen[0][0].startsWith('You rebuild a layout'));

  r = await repairLayoutWithAI(collapsed, async () => 'NONE');
  check('NONE keeps original', r.unresolved === 1 && r.content.includes('Karyawan Pelanggan'));

  r = await repairLayoutWithAI(collapsed, async () => {
    throw new Error('boom');
  });
  check('throwing AI keeps original', r.unresolved === 1);

  r = await repairLayoutWithAI(
    collapsed,
    () => new Promise((res) => setTimeout(() => res('| a |'), 80)),
    { timeoutMs: 10 }
  );
  check('timeout keeps original', r.unresolved === 1);

  let calls = 0;
  const four = [brokenDiagram, brokenDiagram, brokenDiagram, brokenDiagram].join('\n\n');
  r = await repairLayoutWithAI(four, async () => {
    calls++;
    return 'NONE';
  });
  check('cap limits calls', calls === MAX_AI_REPAIRS);
  check('cap counts unresolved', r.unresolved === 4);

  let called = false;
  r = await repairLayoutWithAI('Some paragraph with a full sentence.', async () => {
    called = true;
    return '';
  });
  check(
    'clean content never calls AI',
    called === false && r.aiRepaired === 0 && r.sound === true
  );

  r = await repairLayoutWithAI('```js\nx', async () => '');
  check('unsound input flagged', r.sound === false);

  // A node with two shapes (`A["x"]("y")`) is rejected by mermaid itself
  // ("got 'PS'") but passes the bracket/quote invariants; the pipeline must
  // hand it to the AI repair pass instead of keeping the broken block.
  const stacked =
    '```mermaid\nflowchart TB\nP --> K["Publish, Audit, Auto-Purge"]("Apache Kafka<br/>(topics)")\n```';
  seen = [];
  r = await repairLayoutWithAI(stacked, async (p, s) => {
    seen.push([p, s]);
    return '```mermaid\nflowchart TB\nP --> K["Apache Kafka (topics)"]\n```';
  });
  check(
    'stacked-shape diagram repaired',
    seen[0][0].startsWith('You repair ONE') &&
      r.aiRepaired === 1 &&
      !r.content.includes('("Apache Kafka')
  );

  console.log(`\n${pass} pass / ${fail} fail`);
  process.exit(fail === 0 ? 0 : 1);
})();
