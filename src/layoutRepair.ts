/**
 * Deterministic post-repair of AI-reformatted layout blocks.
 *
 * Two failure modes fixed without another AI call:
 *
 * 1. Invalid ```mermaid``` block -> GitHub/Gist renders an "Unable to render"
 *    error box. We repair the common breakages (unquoted labels containing
 *    (), :, &, ;, unicode arrows, `subgraph` without `end`, init directives)
 *    and, when the block still cannot be proven flow-sound, degrade it to a
 *    readable edge list or a ```text fence so nothing renders as an error box.
 *
 * 2. ASCII layout left unfenced -> GFM collapses the aligned lines into one
 *    paragraph. Contiguous box-drawing runs are wrapped in a ```text fence so
 *    the alignment survives.
 *
 * Pure module: no obsidian import, unit-tested by test-layout-repair.test.js.
 * Deterministic repair does not *interpret* a diagram; interpretation stays
 * with the AI. Here we only guarantee valid/innocuous rendering.
 */

export interface LayoutRepairResult {
  content: string;
  /** Mermaid blocks repaired in place and kept as diagrams. */
  repaired: number;
  /** Mermaid blocks that could not be proven valid -> list or text fallback. */
  degraded: number;
  /** Unfenced ASCII layout runs wrapped in a ```text fence. */
  fenced: number;
  /** Blocks handed to the AI repair pass (see `acceptRepairedDiagram`). */
  degradedBlocks: DegradedBlock[];
}

export interface DegradedBlock {
  /** Placeholder left in `content` when `placeholders` is enabled. */
  token: string;
  /** `diagram`: a mermaid block that failed validation. `layout`: a run of
   *  short label lines that lost its structure (copied cards/widget). */
  kind: 'diagram' | 'layout';
  /** Original content, sent to the AI as-is and used as fallback. */
  source: string;
  /** Deterministic fallback, used when the AI pass yields nothing usable. */
  fallback: string;
}

export interface LayoutRepairOptions {
  /** Leave a placeholder token instead of the fallback, so a caller can try
   *  an AI repair first and substitute the result. */
  placeholders?: boolean;
}

const FENCE_OPEN = /^(\s{0,3})(`{3,}|~{3,})\s*([A-Za-z0-9_+-]*)\s*$/;
const FLOW_HEADER = /^(flowchart|graph)(\s+(TB|TD|BT|LR|RL))?\s*;?\s*$/;
const OTHER_MERMAID_HEADER =
  /^(sequenceDiagram|classDiagram|stateDiagram-v2|stateDiagram|erDiagram|journey|gantt|pie|mindmap|timeline|gitGraph|quadrantChart|kanban|block-beta|architecture-beta|xychart-beta|sankey-beta|C4\w+)\b/;

const BOX_CHARS = /[─│┌┐└┘├┤┬┴┼╔╗╚╝║═╬┏┓┗┛┣┫┳┻╋]/;
const ARROW_CHARS = /[→←↑↓⟶⇄⇉]/g;
const EDGE_ISH = /-->|---|-\.->|==>|--x|--o|<-->|:::/;
/** AI answers are published to a public Gist: never accept active markup.
 *  `on*=` only counts inside a tag, so `condition=ok` / `oncall=yes` in a
 *  config-style table are not mistaken for event handlers. */
const UNSAFE_HTML = /<\s*(script|iframe|object|embed)\b|<[^>]*[\s/]on[a-z]+\s*=|javascript:/i;

/** A truncated answer leaves an odd fence count behind: the rest of the note
 *  would render inside that fence. */
function hasBalancedFences(text: string): boolean {
  return text.split('\n').filter((l) => FENCE_OPEN.test(l)).length % 2 === 0;
}

interface MermaidRepair {
  lines: string[];
  kind: 'flow' | 'other';
}

/** Repair one ```mermaid``` block body. Returns null when it cannot be kept. */
function repairMermaidBlock(raw: string[]): MermaidRepair | null {
  const body = raw.map((l) => l.replace(/\s+$/, ''));
  while (body.length > 0 && body[0].trim() === '') body.shift();
  while (body.length > 0 && body[body.length - 1].trim() === '') body.pop();
  if (body.length === 0) return null;

  let headerIdx = -1;
  let isFlow = false;
  for (let k = 0; k < body.length; k++) {
    const t = body[k].trim();
    if (t === '' || t.startsWith('%%')) continue;
    if (FLOW_HEADER.test(t.split(';')[0].trim())) {
      headerIdx = k;
      isFlow = true;
      break;
    }
    if (OTHER_MERMAID_HEADER.test(t)) {
      headerIdx = k;
      isFlow = false;
      break;
    }
    return null;
  }
  if (headerIdx === -1) return null;

  // Non-flowchart diagrams: grammar cannot be verified without the mermaid
  // parser, so only the cheap invariants are enforced. A block that fails them
  // is handed to the AI repair pass instead of being passed through.
  if (!isFlow) {
    for (const line of body) {
      if (((line.match(/"/g) ?? []).length & 1) === 1) return null;
    }
    return { lines: body, kind: 'other' };
  }

  // Models sometimes emit `graph LR; A --> B; B --> C` on one line.
  const work = body.slice();
  const headerChunks = work[headerIdx]
    .split(';')
    .map((s) => s.trim())
    .filter((s) => s !== '');
  if (headerChunks.length > 1) work.splice(headerIdx, 1, ...headerChunks);

  const indentOf = (line: string): string =>
    line.slice(0, line.length - line.trimStart().length);
  const out: string[] = [
    indentOf(work[headerIdx]) + work[headerIdx].trim().replace(/;$/, ''),
  ];
  let depth = 0;

  for (let k = headerIdx + 1; k < work.length; k++) {
    const t = work[k].trim();
    const indent = indentOf(work[k]);
    if (t === '') {
      out.push('');
      continue;
    }
    if (t.startsWith('%%')) {
      // init/config directives are the usual source of strict-mode failures.
      if (/^%%\{/.test(t)) continue;
      out.push(work[k]);
      continue;
    }
    if (/^click\s+/i.test(t)) continue;
    if (/^(accTitle|accDescr)\b/i.test(t)) continue;
    if (/^subgraph\b/i.test(t)) {
      if (t.replace(/^subgraph\b/i, '').trim() === '') return null; // untitled
      const line = quoteLabels(normalizeArrows(t));
      if (!balanced(line) || hasStackedShape(line)) return null;
      depth++;
      out.push(indent + line);
      continue;
    }
    if (/^end\s*$/i.test(t)) {
      if (depth === 0) continue; // stray `end` — the usual parse error
      depth--;
      out.push(indent + 'end');
      continue;
    }

    const line = quoteLabels(normalizeArrows(t));
    if (!balanced(line) || !quotesAreDelimiters(line)) return null;
    if (hasHtmlOutsideQuotes(line)) return null;
    if (hasStackedShape(line)) return null;
    if (!looksLikeFlowLine(line)) return null;
    out.push(indent + line);
  }

  while (depth > 0) {
    out.push('end');
    depth--;
  }
  return { lines: out, kind: 'flow' };
}

/** Convert unicode arrows used as edges into `-->`, outside quoted labels. */
function normalizeArrows(line: string): string {
  let out = '';
  let inQuote = false;
  for (let k = 0; k < line.length; k++) {
    const ch = line[k];
    if (ch === '"') {
      inQuote = !inQuote;
      out += ch;
      continue;
    }
    if (!inQuote && (ch === '→' || ch === '⇒' || ch === '⟶')) {
      out += '-->';
      continue;
    }
    if (!inQuote && (ch === '—' || ch === '–') && line[k + 1] === '>') {
      out += '-->';
      k++;
      continue;
    }
    out += ch;
  }
  return out;
}

/** Wrap single-level `[..]`, `{..}`, `(..)` node labels in double quotes.
 *  Already-quoted spans are skipped so their content is never re-parsed. */
function quoteLabels(line: string): string {
  const parts = line.split('"');
  for (let k = 0; k < parts.length; k += 2) {
    parts[k] = quoteSegment(parts[k]);
  }
  return parts.join('"');
}

function quoteSegment(segment: string): string {
  // One pass: sequential replaces would re-parse the quotes just inserted.
  return segment.replace(
    /([A-Za-z_][A-Za-z0-9_-]*)(\s*)(\[([^\[\]"]*)\]|\{([^{}"]*)\}|\(([^()"]*)\))/g,
    (m, id: string, sp: string, whole: string, br, cu, pa) => {
      const content: string = (br ?? cu ?? pa ?? '').trim();
      // Empty label, or a doubled-delimiter shape (`[(cyl)]`, `((circ))`):
      // leave it alone rather than flattening the shape into a rectangle.
      if (!content || /^[([{]/.test(content)) return m;
      return `${id}${sp}${whole[0]}"${content}"${whole.slice(-1)}`;
    }
  );
}

/** Brackets and quotes must pair up within one flowchart line. */
function balanced(line: string): boolean {
  let inQuote = false;
  const stack: string[] = [];
  const open: Record<string, boolean> = { '[': true, '(': true, '{': true };
  const close: Record<string, string> = { ']': '[', ')': '(', '}': '{' };
  for (const ch of line) {
    if (ch === '"') {
      inQuote = !inQuote;
      continue;
    }
    if (inQuote) continue;
    if (open[ch]) stack.push(ch);
    else if (close[ch]) {
      if (stack.pop() !== close[ch]) return false;
    }
  }
  return stack.length === 0 && !inQuote;
}

/** A node carries exactly one shape. `K["a"]("b")` pairs every bracket, so the
 *  invariants above miss it, but mermaid rejects it with "got 'PS'" — the
 *  error GitHub shows as "Unable to render". After a shape closes, only a
 *  link, `:::class`, `&`, `;` or end-of-line may follow. Quote-aware, so
 *  parentheses inside a label are not counted. */
function hasStackedShape(line: string): boolean {
  let inQuote = false;
  let closed = false;
  for (const ch of line) {
    if (ch === '"') {
      inQuote = !inQuote;
      closed = false;
      continue;
    }
    if (inQuote) continue;
    if (closed) {
      if (/\s/.test(ch)) continue;
      if (/[\[({]/.test(ch)) return true;
      closed = false;
    }
    if (ch === ']' || ch === ')' || ch === '}') closed = true;
  }
  return false;
}

/** Double quotes may only delimit labels: a node label (`["text"]`) or an
 *  edge label (`-->|"text"|`). A stray quote inside a label breaks the parser. */
function quotesAreDelimiters(line: string): boolean {
  for (let k = 0; k < line.length; k++) {
    if (line[k] !== '"') continue;
    const prev = line.slice(0, k).replace(/\s+$/, '').slice(-1);
    const next = line.slice(k + 1).replace(/^\s+/, '')[0] ?? '';
    if (
      !/[\[({]/.test(prev) &&
      !/[\]})]/.test(next) &&
      prev !== '|' &&
      next !== '|'
    ) {
      return false;
    }
  }
  return true;
}

/** HTML outside a quoted label is a parse error in mermaid. */
function hasHtmlOutsideQuotes(line: string): boolean {
  const parts = line.split('"');
  for (let k = 0; k < parts.length; k += 2) {
    if (/<[A-Za-z/][^>]*>/.test(parts[k])) return true;
  }
  return false;
}

/** Reject flowchart lines we do not recognise: an unknown line is what makes
 *  GitHub show "Unable to render", and we cannot prove it valid. */
function looksLikeFlowLine(line: string): boolean {
  if (EDGE_ISH.test(line)) return true;
  if (/^(classDef|class|style|linkStyle|direction)\b/.test(line)) return true;
  return /^[A-Za-z_][A-Za-z0-9_-]*(\s*(\[[^\]]*\]|\([^)]*\)|\{[^}]*\}))?\s*$/.test(
    line
  );
}

/** Degraded rendering: flowchart edges as an indented bullet list. */
function mermaidToBullets(raw: string[]): string | null {
  const labels = new Map<string, string>();
  const text = raw.join('\n');
  // Closing bracket optional: a broken label is still worth reading.
  const defRe = /([A-Za-z_][A-Za-z0-9_-]*)\s*[[{]\s*"?([^"\]}\n]*)"?\s*[\]}]?/g;
  let m: RegExpExecArray | null;
  while ((m = defRe.exec(text)) !== null) {
    const label = m[2].trim().replace(/<br\s*\/?>/gi, ' · ');
    if (label && !labels.has(m[1])) labels.set(m[1], label);
  }
  const name = (id: string): string => labels.get(id) ?? id;

  const items: string[] = [];
  let depth = 0;
  for (const line of raw) {
    const t = line.trim();
    if (t === '' || t.startsWith('%%')) continue;
    if (/^(flowchart|graph)\b/.test(t)) continue;
    if (/^subgraph\b/i.test(t)) {
      const label = t
        .replace(/^subgraph\s+/i, '')
        .replace(/^[A-Za-z_][A-Za-z0-9_-]*\s*\["?/, '')
        .replace(/"?\]$/, '')
        .trim();
      items.push(`${'  '.repeat(depth)}- **${label}**`);
      depth++;
      continue;
    }
    if (/^end\s*$/i.test(t)) {
      depth = Math.max(0, depth - 1);
      continue;
    }
    const edge = t.match(
      /^([A-Za-z_][A-Za-z0-9_-]*)\s*(?:\[[^\]]*\]|\([^)]*\)|\{[^}]*\})?\s*(?:-->|---|==>|-\.->|--x|--o|<-->)\s*(?:\|([^|]*)\|)?\s*([A-Za-z_][A-Za-z0-9_-]*)/
    );
    if (edge) {
      const label = (edge[2] ?? '').trim().replace(/^"|"$/g, '');
      items.push(
        `${'  '.repeat(depth)}- ${name(edge[1])} → ${name(edge[3])}${label ? ` (${label})` : ''}`
      );
      continue;
    }
    if (/^[A-Za-z_][A-Za-z0-9_-]*\s*$/.test(t)) continue; // bare node id
  }
  return items.length >= 2 ? items.join('\n') : null;
}

function isBoxy(line: string): boolean {
  if (BOX_CHARS.test(line)) return true;
  const arrows = line.match(ARROW_CHARS) ?? [];
  return arrows.length >= 2;
}

const MARKDOWN_PREFIX = /^(#{1,6}\s|[-*+]\s|\d+\.\s|>\s?|\||```|~~~|<!--)/;

/** A single-line label: short, no sentence ending, no markdown structure. */
function isLabelLine(line: string): boolean {
  const t = line.trim();
  if (t.length === 0 || t.length > 48) return false;
  if (MARKDOWN_PREFIX.test(t)) return false;
  if (/[.?!:;,]"?$/.test(t)) return false;
  if (/https?:\/\//i.test(t)) return false;
  if (t.includes('|')) return false;
  const words = t.split(/\s+/).length;
  return words >= 1 && words <= 8;
}

/**
 * Detect a run of single-line paragraphs that lost its layout — the shape a
 * copied diagram/card widget leaves behind (each label became its own
 * paragraph). Purely a candidate detector: the AI decides whether it is a
 * layout, so a false positive costs one call that answers NONE.
 */
function matchLayoutRun(
  lines: string[],
  start: number
): { end: number; paras: string[] } | null {
  // Only start at a paragraph boundary.
  if (start > 0 && lines[start - 1].trim() !== '') return null;

  const paras: string[] = [];
  let j = start;
  let lastLine = start - 1;
  while (j < lines.length) {
    if (lines[j].trim() === '') {
      j++;
      continue;
    }
    const para = lines[j].trim();
    // Multi-line paragraph: not the collapsed-card shape, run ends here.
    if (j + 1 < lines.length && lines[j + 1].trim() !== '') break;
    if (!isLabelLine(para)) break;
    paras.push(para);
    lastLine = j;
    j++;
  }

  // A run of four very short labels (≤3 words each) is a card row; a longer
  // run of label-like paragraphs is only a candidate with more evidence.
  const allShort = paras.every((p) => p.split(/\s+/).length <= 3);
  if (paras.length < (allShort ? 4 : 6)) return null;
  const short = paras.filter((p) => p.split(/\s+/).length <= 4).length;
  if (short < 3) return null;
  return { end: lastLine, paras };
}

/**
 * Repair layout blocks in AI-formatted GFM. Idempotent: repaired output
 * re-enters unchanged.
 */
export function repairGfmLayout(
  input: string,
  options: LayoutRepairOptions = {}
): LayoutRepairResult {
  const lines = input.split('\n');
  const out: string[] = [];
  const degradedBlocks: DegradedBlock[] = [];
  const placeholders = options.placeholders === true;
  let repaired = 0;
  let degraded = 0;
  let fenced = 0;
  let i = 0;

  while (i < lines.length) {
    const open = lines[i].match(FENCE_OPEN);
    if (open) {
      const markerChar = open[2][0];
      const info = open[3].toLowerCase();
      const closing = markerChar.repeat(3);
      const body: string[] = [];
      let j = i + 1;
      let closed = false;
      while (j < lines.length) {
        const close = lines[j].match(FENCE_OPEN);
        if (close && close[2][0] === markerChar && close[3] === '') {
          closed = true;
          break;
        }
        body.push(lines[j]);
        j++;
      }

      if (info === 'mermaid') {
        const fixed = repairMermaidBlock(body);
        if (fixed) {
          out.push(`${closing}mermaid`, ...fixed.lines, closing);
          repaired++;
        } else {
          const fallback =
            (mermaidToBullets(body) ??
              [`${closing}text`, ...body, closing].join('\n')) +
            '\n<!--forge:degraded-->';
          const token = `<!--forge-diagram-${degradedBlocks.length}-->`;
          degradedBlocks.push({
            token,
            kind: 'diagram',
            source: body.join('\n'),
            fallback,
          });
          out.push(placeholders ? token : fallback);
          degraded++;
        }
      } else {
        out.push(lines[i], ...body);
        if (closed) out.push(lines[j]);
      }
      i = closed ? j + 1 : j;
      continue;
    }

    // Outside fences: wrap a contiguous box-drawing run so alignment survives.
    if (isBoxy(lines[i])) {
      const run: string[] = [];
      let j = i;
      let lastBoxy = i - 1;
      let boxyCount = 0;
      let boxCharLines = 0;
      let arrowLines = 0;
      while (j < lines.length) {
        const line = lines[j];
        if (line.trim() === '') {
          run.push(line);
          j++;
          continue;
        }
        if (!isBoxy(line)) break;
        if (BOX_CHARS.test(line)) boxCharLines++;
        if ((line.match(ARROW_CHARS) ?? []).length >= 2) arrowLines++;
        boxyCount++;
        run.push(line);
        lastBoxy = j;
        j++;
      }
      // Blank lines after the last boxy line belong to the surrounding prose.
      const fencedRun = run.slice(0, lastBoxy - i + 1);
      const indentedCode = fencedRun.every((l) => /^ {4}/.test(l));
      // Fencing inside a blockquote/list would drop the container prefix.
      const inContainer = /^\s*(>|[-*+]\s|\d+\.\s)/.test(fencedRun[0]);
      const worthFencing =
        boxyCount >= 2 &&
        !indentedCode &&
        !inContainer &&
        (boxCharLines >= 1 || (arrowLines >= 3 && maxLen(fencedRun) <= 60));
      if (worthFencing) {
        out.push('```text', ...fencedRun, '```');
        fenced++;
        i = lastBoxy + 1;
      } else {
        out.push(...run);
        i = j;
      }
      continue;
    }

    // Collapsed layout: short label paragraphs that used to be cards/a diagram.
    const layoutRun = matchLayoutRun(lines, i);
    if (layoutRun) {
      const source = layoutRun.paras.join('\n\n');
      const token = `<!--forge-diagram-${degradedBlocks.length}-->`;
      degradedBlocks.push({
        token,
        kind: 'layout',
        source,
        fallback: source,
      });
      out.push(placeholders ? token : source);
      degraded++;
      i = layoutRun.end + 1;
      continue;
    }

    out.push(lines[i]);
    i++;
  }

  return {
    content: out.join('\n'),
    repaired,
    degraded,
    fenced,
    degradedBlocks,
  };
}

/**
 * Gate for AI-produced repairs: extract the mermaid block (or treat the whole
 * answer as the body) and run the same deterministic validator. Anything the
 * validator cannot prove is rejected, so the AI can only replace a block with
 * something we can still verify.
 */
export function acceptRepairedDiagram(candidate: string): string | null {
  if (!candidate || candidate.trim() === '') return null;
  if (UNSAFE_HTML.test(candidate)) return null;
  const lines = candidate.replace(/\r\n/g, '\n').split('\n');
  let body: string[] | null = null;

  for (let i = 0; i < lines.length; i++) {
    const open = lines[i].match(FENCE_OPEN);
    if (!open || open[3].toLowerCase() !== 'mermaid') continue;
    body = [];
    let j = i + 1;
    while (j < lines.length) {
      const close = lines[j].match(FENCE_OPEN);
      if (close && close[3] === '') break;
      body.push(lines[j]);
      j++;
    }
    break;
  }

  if (!body) {
    if (/^NONE\.?$/i.test(candidate.trim())) return null;
    body = lines;
  }

  const fixed = repairMermaidBlock(body);
  if (!fixed) return null;
  return ['```mermaid', ...fixed.lines, '```'].join('\n');
}

/**
 * Gate for AI-rebuilt layout runs: the answer must be non-trivial, must not
 * echo the prompt sentinels, and every mermaid block inside it must pass the
 * same deterministic repair. Anything else keeps the original text.
 */
export function acceptRepairedLayout(
  candidate: string,
  source: string
): string | null {
  const text = candidate.replace(/\r\n/g, '\n').trim();
  if (!text || /^NONE\.?$/i.test(text)) return null;
  if (text.includes('<<GFM_BODY')) return null;
  if (!hasBalancedFences(text) || text.includes('<!--forge-')) return null;
  if (UNSAFE_HTML.test(text)) return null;
  if (text === source.trim()) return null;
  if (text.length < Math.max(20, Math.floor(source.length * 0.2))) return null;
  if (text.length > source.length * 8 + 500) return null;

  // Fidelity: a rebuild may merge or reorder labels, never drop most of them.
  // Decoration (*, _, `) is ignored so bold source labels still match a table.
  const plain = (s: string): string => s.toLowerCase().replace(/[*_`]/g, '');
  const labels = source
    .split('\n\n')
    .map((s) => s.trim())
    .filter(Boolean);
  if (labels.length > 0) {
    const hay = plain(text);
    const missing = labels.filter((l) => !hay.includes(plain(l))).length;
    if (missing > Math.floor(labels.length * 0.1)) return null;
  }

  const lines = text.split('\n');
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const open = lines[i].match(FENCE_OPEN);
    if (!open || open[3].toLowerCase() !== 'mermaid') {
      out.push(lines[i]);
      continue;
    }
    const body: string[] = [];
    let j = i + 1;
    let closed = false;
    while (j < lines.length) {
      const close = lines[j].match(FENCE_OPEN);
      if (close && close[3] === '') {
        closed = true;
        break;
      }
      body.push(lines[j]);
      j++;
    }
    if (!closed) return null;
    const fixed = repairMermaidBlock(body);
    if (!fixed) return null;
    out.push('```mermaid', ...fixed.lines, '```');
    i = j;
  }
  return out.join('\n');
}

/** Final-content guard: fences balanced, no placeholder left behind, and no
 *  dangling list marker (what a truncated answer leaves at the end). */
export function isStructurallySound(content: string): boolean {
  if (!hasBalancedFences(content)) return false;
  if (content.includes('<!--forge-diagram-')) return false;
  const last = content.split('\n').filter((l) => l.trim() !== '').pop() ?? '';
  return !/^([-*]|\d+\.)\s*$/.test(last.trim());
}

/** Substitute AI decisions (or fallbacks) for placeholder tokens. */
export function resolveDegradedBlocks(
  result: LayoutRepairResult,
  resolved: Map<string, string>
): string {
  let out = result.content;
  for (const block of result.degradedBlocks) {
    const replacement = resolved.get(block.token) ?? block.fallback;
    out = out.split(block.token).join(replacement);
  }
  return out;
}

function maxLen(lines: string[]): number {
  let max = 0;
  for (const l of lines) max = Math.max(max, l.length);
  return max;
}