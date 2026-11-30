#!/usr/bin/env node
// Regression test for the empty-AI-response diagnostics (src/aiDiagnostics.ts).
//
// A provider answers HTTP 200 with no content when the output budget is spent
// on reasoning before any visible token. Before this module the plugin could
// only report "Title generation failed. Please try again." with no cause and
// no way to look it up. These cases pin the message that replaces it.
//
// Same self-contained pattern as the other test-*.test.js files: esbuild + VM,
// no build artifacts, no `obsidian` import.

const vm = require('vm');
const path = require('path');
const esbuild = require('esbuild');

const compiled = esbuild.buildSync({
  entryPoints: [path.join(__dirname, 'src', 'aiDiagnostics.ts')],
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
  __filename: 'aiDiagnostics.ts',
  __dirname: __dirname,
  console,
};
vm.createContext(sandbox);
vm.runInContext(compiled, sandbox, { filename: 'aiDiagnostics.ts' });

const { describeEmptyResponse } = sandboxModule.exports;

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

// 1. The live failure this was built for: deepseek-v4.1-flash on OpenRouter
//    spent all 8000 output tokens on reasoning and returned content: null.
{
  const json = {
    choices: [{ message: { content: null }, finish_reason: 'length' }],
    usage: {
      completion_tokens: 8000,
      completion_tokens_details: { reasoning_tokens: 8000 },
    },
  };
  const msg = describeEmptyResponse('openrouter', json);
  check('names the provider', msg.includes('provider=openrouter'), msg);
  check('reports finish_reason=length', msg.includes('finish_reason=length'), msg);
  check('reports reasoning token burn', msg.includes('reasoning_tokens=8000'), msg);
  check(
    'gives an actionable remedy',
    msg.includes('Max Output Tokens') && msg.includes('reasoning effort'),
    msg
  );
}

// 2. Anthropic answers with stop_reason instead of finish_reason.
{
  const msg = describeEmptyResponse('anthropic', { stop_reason: 'max_tokens' });
  check('reads the Anthropic shape', msg.includes('finish_reason=max_tokens'), msg);
  check(
    'unknown stop reason still gets the guardrail hint',
    msg.includes('guardrail or quota'),
    msg
  );
}

// 3. Google answers with candidates[].finishReason and usageMetadata.
{
  const msg = describeEmptyResponse('google', {
    candidates: [{ finishReason: 'SAFETY' }],
    usageMetadata: { thoughtsTokenCount: 412 },
  });
  check('reads the Google shape', msg.includes('finish_reason=SAFETY'), msg);
  check('reads Google thought tokens', msg.includes('reasoning_tokens=412'), msg);
}

// 4. A body with nothing recognisable must not throw or come back empty.
{
  const msg = describeEmptyResponse('openai', null);
  check(
    'never returns an empty message',
    typeof msg === 'string' && msg.startsWith('AI returned no content'),
    msg
  );
}

console.log(`\n${pass} pass / ${fail} fail`);
process.exit(fail === 0 ? 0 : 1);