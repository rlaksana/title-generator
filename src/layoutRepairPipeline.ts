/**
 * Gated AI repair pass for layout blocks.
 *
 * `repairGfmLayout` (deterministic) hands back one placeholder per block it
 * could not prove valid. This module asks the AI to rebuild those blocks, then
 * puts every answer back through the same deterministic gates, so the AI can
 * propose but never bypass validation. Cost is zero unless a block already
 * failed deterministic repair, and the number of calls per paste is capped.
 *
 * Pure module: no obsidian import, unit-tested by test-layout-pipeline.test.js.
 */

import {
  repairGfmLayout,
  resolveDegradedBlocks,
  isStructurallySound,
  acceptRepairedDiagram,
  acceptRepairedLayout,
} from './layoutRepair';
import { GFM_REPAIR_PROMPT, GFM_LAYOUT_PROMPT } from './constants';

/** Most AI repair calls one paste may make. */
export const MAX_AI_REPAIRS = 3;
/** Per-call timeout; a slow answer is skipped, not awaited forever. */
export const REPAIR_TIMEOUT_MS = 20000;

export type AICall = (prompt: string, source: string) => Promise<string>;

export interface LayoutPipelineOptions {
  maxAiRepairs?: number;
  timeoutMs?: number;
}

export interface LayoutPipelineResult {
  /** Placeholders resolved (AI answer, deterministic fallback, or original). */
  content: string;
  /** `isStructurallySound(content)`. When false the caller should use
   *  `fallbackContent` instead. */
  sound: boolean;
  /** Deterministic repair of the original input, used when `!sound`. */
  fallbackContent: string;
  deterministicRepaired: number;
  aiRepaired: number;
  /** Blocks left as their fallback (failed, timed out, or over the cap). */
  unresolved: number;
  fenced: number;
}

function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const guard = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('repair timeout')), ms);
  });
  return Promise.race([work, guard]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

export async function repairLayoutWithAI(
  content: string,
  call: AICall,
  options: LayoutPipelineOptions = {}
): Promise<LayoutPipelineResult> {
  const maxRepairs = options.maxAiRepairs ?? MAX_AI_REPAIRS;
  const timeoutMs = options.timeoutMs ?? REPAIR_TIMEOUT_MS;
  const first = repairGfmLayout(content, { placeholders: true });

  const resolved = new Map<string, string>();
  let aiRepaired = 0;
  let unresolved = 0;

  for (let index = 0; index < first.degradedBlocks.length; index++) {
    const block = first.degradedBlocks[index];
    if (index >= maxRepairs) {
      // Over the cap: no call, the deterministic fallback stands.
      unresolved++;
      continue;
    }

    let candidate: string;
    try {
      candidate = await withTimeout(
        call(
          block.kind === 'diagram' ? GFM_REPAIR_PROMPT : GFM_LAYOUT_PROMPT,
          block.source
        ),
        timeoutMs
      );
    } catch {
      // A failed or timed-out call is an expected outcome: keep the fallback.
      candidate = '';
    }

    const fixed = !candidate
      ? null
      : block.kind === 'diagram'
        ? acceptRepairedDiagram(candidate)
        : acceptRepairedLayout(candidate, block.source);

    if (fixed) {
      resolved.set(block.token, `${fixed}\n<!--forge:ai-rebuilt-->`);
      aiRepaired++;
    } else {
      unresolved++;
    }
  }

  const joined = resolveDegradedBlocks(first, resolved);
  const sound = isStructurallySound(joined);
  return {
    content: joined,
    sound,
    fallbackContent: sound ? joined : repairGfmLayout(content).content,
    deterministicRepaired: first.repaired,
    aiRepaired,
    unresolved,
    fenced: first.fenced,
  };
}
