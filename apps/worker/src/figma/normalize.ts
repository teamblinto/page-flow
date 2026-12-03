// Turns validated Figma answers into the normalised FigmaDesign (D29) that the mapping run reads. Pure: no I/O, no
// logging. Unknown or invisible nodes are skipped, never thrown on; only the caps and the final schema throw.
import {
  FIGMA_LIMITS,
  figmaColorSchema,
  figmaDesignSchema,
  type FigmaDesign,
  type FigmaLocalVariablesResponse,
  type FigmaNode,
  type FigmaPaint,
  type FigmaStylesResponse,
} from '@page-flow/shared';
import { FigmaFetchError } from './errors.js';

/** Node types the importer understands; any other type is skipped with its subtree. */
const KNOWN_TYPES = new Set([
  'CANVAS',
  'FRAME',
  'GROUP',
  'SECTION',
  'COMPONENT',
  'COMPONENT_SET',
  'INSTANCE',
  'RECTANGLE',
  'ELLIPSE',
  'LINE',
  'VECTOR',
  'STAR',
  'REGULAR_POLYGON',
  'BOOLEAN_OPERATION',
  'TEXT',
  'TABLE',
  'TABLE_CELL',
]);
/** Direct children of these types are the frame's sections; a top-level shape or text is not one. */
const SECTION_TYPES = new Set([
  'FRAME',
  'GROUP',
  'SECTION',
  'COMPONENT',
  'COMPONENT_SET',
  'INSTANCE',
]);

/** A Figma ref usable in the `figma:<fileKey>/<ref>` marker; 'render' is ours. */
const IMAGE_REF_RE = /^[A-Za-z0-9_-]{1,128}$/;
const LABEL_MAX = 200;
const CHARACTERS_MAX = 5_000;
const TEXTS_PER_SECTION = 200;
const REFS_PER_SECTION = 30;
const MAX_COLORS = 64;
const MAX_FILL_COLORS = 12;
const MAX_TEXT_STYLES = 32;

/** Cuts to `max` UTF-16 units without leaving half a surrogate pair. */
export function clip(s: string, max: number): string {
  if (s.length <= max) return s;
  const cut = s.slice(0, max);
  return /[\uD800-\uDBFF]$/.test(cut) ? cut.slice(0, -1) : cut;
}

const visible = (n: FigmaNode) => n.visible !== false && KNOWN_TYPES.has(n.type);

/** Visible known nodes of a subtree in document order, root first. Iterative; depth is capped before parsing. */
function* walk(root: FigmaNode): Generator<FigmaNode> {
  if (!visible(root)) return;
  const stack: FigmaNode[] = [root];
  while (stack.length) {
    const n = stack.pop()!;
    yield n;
    const kids = n.children ?? [];
    for (let i = kids.length - 1; i >= 0; i--) if (visible(kids[i]!)) stack.push(kids[i]!);
  }
}

const finitePositive = (v: number | undefined) =>
  v !== undefined && Number.isFinite(v) && v > 0 ? v : undefined;

const area = (n: FigmaNode) =>
  (n.absoluteBoundingBox?.width ?? 0) * (n.absoluteBoundingBox?.height ?? 0);

/**
 * The frame a page (`CANVAS`) link stands for: the largest visible frame, component or instance on the page, looking
 * inside `SECTION`s (a page often holds the landing frame next to a component sheet). Null when the page has none.
 */
export function mainFrame(page: FigmaNode): FigmaNode | null {
  let best: FigmaNode | null = null;
  const stack = [...(page.children ?? [])];
  while (stack.length) {
    const n = stack.pop()!;
    if (!visible(n)) continue;
    if (n.type === 'SECTION') stack.push(...(n.children ?? []));
    else if (
      ['FRAME', 'COMPONENT', 'INSTANCE'].includes(n.type) &&
      area(n) > (best ? area(best) : 0)
    )
      best = n;
  }
  return best;
}

const sectionKids = (n: FigmaNode) =>
  (n.children ?? []).filter(
    (c) => visible(c) && SECTION_TYPES.has(c.type) && c.absoluteBoundingBox,
  );

/**
 * The frame's sections: visible direct children of a container type with a box, in reading order (y, then x). A
 * frame whose only visible child is a container (a page wrapper) is read through it, as often as that holds. A
 * child holding at least half the page's height and two or more containers (a `main` between header and footer) is
 * read through too, so its blocks become sections.
 */
export function selectSections(frame: FigmaNode): FigmaNode[] {
  let root = frame;
  for (;;) {
    const kids = (root.children ?? []).filter(visible);
    if (kids.length !== 1 || !SECTION_TYPES.has(kids[0]!.type)) break;
    root = kids[0]!;
  }
  const half = (root.absoluteBoundingBox?.height ?? Infinity) / 2;
  return sectionKids(root)
    .flatMap((c) =>
      c.absoluteBoundingBox!.height >= half && sectionKids(c).length >= 2 ? sectionKids(c) : [c],
    )
    .map((c, i) => ({ c, i }))
    .sort(
      (a, b) =>
        a.c.absoluteBoundingBox!.y - b.c.absoluteBoundingBox!.y ||
        a.c.absoluteBoundingBox!.x - b.c.absoluteBoundingBox!.x ||
        a.i - b.i,
    )
    .map(({ c }) => c);
}

const solidHex = (p: FigmaPaint): string | null => {
  if (p.type !== 'SOLID' || p.visible === false || !p.color) return null;
  if (p.color.a * (p.opacity ?? 1) <= 0) return null;
  const { r, g, b } = p.color;
  return `#${[r, g, b]
    .map((v) =>
      Math.round(v * 255)
        .toString(16)
        .padStart(2, '0'),
    )
    .join('')}`;
};

const imageRefs = (n: FigmaNode): string[] =>
  (n.fills ?? [])
    .filter((p) => p.type === 'IMAGE' && p.visible !== false && typeof p.imageRef === 'string')
    .map((p) => p.imageRef!)
    .filter((r) => IMAGE_REF_RE.test(r) && r !== 'render');

type TextStyle = FigmaDesign['textStyles'][number];
const textStyleOf = (n: FigmaNode, name?: string): TextStyle | null => {
  const s = n.style;
  const fontFamily = s?.fontFamily?.trim();
  const fontSize = finitePositive(s?.fontSize);
  const fontWeight = finitePositive(s?.fontWeight);
  if (!fontFamily || !fontSize || !fontWeight) return null;
  const lineHeightPx = finitePositive(s?.lineHeightPx);
  return {
    ...(name !== undefined ? { name: clip(name, LABEL_MAX) } : {}),
    fontFamily: clip(fontFamily, 100),
    fontSize,
    fontWeight,
    ...(lineHeightPx ? { lineHeightPx } : {}),
  };
};
const textStyleKey = (t: TextStyle) =>
  `${t.fontFamily}\0${t.fontSize}\0${t.fontWeight}\0${t.lineHeightPx ?? ''}`;

/** The node's style id for a kind (`fill` or `text`); Figma has used both singular and plural keys. */
const styleId = (n: FigmaNode, kind: 'fill' | 'text') => n.styles?.[kind] ?? n.styles?.[`${kind}s`];

function variableColors(vars: FigmaLocalVariablesResponse | null): FigmaDesign['colors'] {
  if (!vars) return [];
  const out: FigmaDesign['colors'] = [];
  for (const v of Object.values(vars.meta.variables)) {
    if (v.resolvedType !== 'COLOR') continue;
    const coll = vars.meta.variableCollections[v.variableCollectionId];
    const modeId = coll?.modes[0]?.modeId ?? coll?.defaultModeId ?? Object.keys(v.valuesByMode)[0];
    // An alias ({ type: 'VARIABLE_ALIAS' }) or any other shape fails the colour schema and is skipped.
    const c = modeId !== undefined ? figmaColorSchema.safeParse(v.valuesByMode[modeId]) : null;
    if (!c?.success) continue;
    const hex = solidHex({ type: 'SOLID', color: c.data });
    if (hex) out.push({ name: clip(v.name, LABEL_MAX), hex, source: 'variable' });
  }
  return out;
}

/**
 * The normalised design. Over the caps it degrades instead of failing: sections past `maxSections` are merged into the
 * last one, and only the first `maxImages - 1` image fills (plus the render) are kept; `onTrim` gets the counts.
 * Throws `invalid_response` when the frame has no section or the result fails `figmaDesignSchema`.
 */
export function normalizeFigmaDesign(input: {
  fileKey: string;
  nodeId: string;
  version: string;
  frame: FigmaNode;
  styles: FigmaStylesResponse | null;
  variables: FigmaLocalVariablesResponse | null;
  limits?: { maxSections: number; maxImages: number };
  onTrim?: (counts: { mergedSections: number; droppedFills: number }) => void;
}): FigmaDesign {
  const { frame } = input;
  const limits = input.limits ?? FIGMA_LIMITS;
  const sectionNodes = selectSections(frame);
  if (sectionNodes.length === 0) throw new FigmaFetchError('invalid_response');
  // Each section is a group of nodes: one, except the last when the trailing sections are merged into it.
  const groups =
    sectionNodes.length > limits.maxSections
      ? [
          ...sectionNodes.slice(0, limits.maxSections - 1).map((n) => [n]),
          sectionNodes.slice(limits.maxSections - 1),
        ]
      : sectionNodes.map((n) => [n]);

  const origin = frame.absoluteBoundingBox ?? { x: 0, y: 0, width: 0, height: 0 };
  const sectionIds = new Set(sectionNodes.map((s) => s.id));

  // Image fills in order of first use: the frame's own fills, then each section, then other top-level nodes.
  const fills = new Map<string, { nodeId: string; sectionIndex: number | null }>();
  const noteRefs = (n: FigmaNode, sectionIndex: number | null) => {
    for (const ref of imageRefs(n))
      if (!fills.has(ref)) fills.set(ref, { nodeId: n.id, sectionIndex });
  };
  noteRefs(frame, null);

  const sections: FigmaDesign['sections'] = groups.map((group, index) => {
    const s = group[0]!;
    const boxes = group.map((g) => g.absoluteBoundingBox!);
    const box = {
      x: Math.min(...boxes.map((b) => b.x)),
      y: Math.min(...boxes.map((b) => b.y)),
      width: Math.max(...boxes.map((b) => b.x + b.width)) - Math.min(...boxes.map((b) => b.x)),
      height: Math.max(...boxes.map((b) => b.y + b.height)) - Math.min(...boxes.map((b) => b.y)),
    };
    const texts: FigmaDesign['sections'][number]['texts'] = [];
    const refs = new Set<string>();
    for (const n of group.flatMap((g) => [...walk(g)])) {
      noteRefs(n, index);
      for (const r of imageRefs(n)) if (refs.size < REFS_PER_SECTION) refs.add(r);
      if (
        n.type === 'TEXT' &&
        typeof n.characters === 'string' &&
        texts.length < TEXTS_PER_SECTION
      ) {
        const fontSize = finitePositive(n.style?.fontSize);
        const fontWeight = finitePositive(n.style?.fontWeight);
        texts.push({
          nodeId: n.id,
          name: clip(n.name, LABEL_MAX),
          characters: clip(n.characters, CHARACTERS_MAX),
          ...(fontSize ? { fontSize } : {}),
          ...(fontWeight ? { fontWeight } : {}),
        });
      }
    }
    return {
      index,
      nodeId: s.id,
      name: clip(s.name, LABEL_MAX),
      box: {
        x: box.x - origin.x,
        y: box.y - origin.y,
        width: Math.max(0, box.width),
        height: Math.max(0, box.height),
      },
      texts,
      imageRefs: [...refs],
      childCount: group.reduce((c, g) => c + (g.children ?? []).filter(visible).length, 0),
    };
  });
  for (const c of frame.children ?? [])
    if (visible(c) && !sectionIds.has(c.id)) for (const n of walk(c)) noteRefs(n, null);

  // The render takes one image slot; fills past the rest are dropped in first-use order.
  const droppedFills = Math.max(0, fills.size - (limits.maxImages - 1));
  const mergedSections = sectionNodes.length - groups.length;
  if (droppedFills || mergedSections) input.onTrim?.({ mergedSections, droppedFills });

  // Colours and text styles: styles first (named), then what the nodes use most.
  const styleById = new Map((input.styles?.meta.styles ?? []).map((s) => [s.node_id, s]));
  const styleColors: FigmaDesign['colors'] = [];
  const fillCounts = new Map<string, number>();
  const namedText: TextStyle[] = [];
  const textCounts = new Map<string, { style: TextStyle; count: number }>();
  for (const n of walk(frame)) {
    const firstSolid = (n.fills ?? []).map(solidHex).find((h) => h !== null);
    const fillStyle = styleById.get(styleId(n, 'fill') ?? '');
    if (firstSolid && fillStyle?.style_type === 'FILL')
      styleColors.push({ name: clip(fillStyle.name, LABEL_MAX), hex: firstSolid, source: 'style' });
    for (const p of n.fills ?? []) {
      const hex = solidHex(p);
      if (hex) fillCounts.set(hex, (fillCounts.get(hex) ?? 0) + 1);
    }
    if (n.type !== 'TEXT') continue;
    const textStyle = styleById.get(styleId(n, 'text') ?? '');
    const named = textStyle?.style_type === 'TEXT' ? textStyleOf(n, textStyle.name) : null;
    if (named) namedText.push(named);
    const plain = textStyleOf(n);
    if (plain) {
      const k = textStyleKey(plain);
      const seen = textCounts.get(k);
      if (seen) seen.count++;
      else textCounts.set(k, { style: plain, count: 1 });
    }
  }
  const usedFills = [...fillCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, MAX_FILL_COLORS)
    .map(([hex]) => ({ hex, source: 'fill' as const }));

  const colors: FigmaDesign['colors'] = [];
  const seenHex = new Set<string>();
  for (const c of [...variableColors(input.variables), ...styleColors, ...usedFills]) {
    if (colors.length >= MAX_COLORS) break;
    if (seenHex.has(c.hex)) continue;
    seenHex.add(c.hex);
    colors.push(c);
  }

  // A named style is listed once, as first used (a node may override its size); then the rest by use.
  const textStyles: TextStyle[] = [];
  const seenText = new Set<string>();
  const byUse = [...textCounts.values()].sort((a, b) => b.count - a.count).map((t) => t.style);
  for (const t of [...namedText, ...byUse]) {
    if (textStyles.length >= MAX_TEXT_STYLES) break;
    const k = textStyleKey(t);
    if (seenText.has(k) || (t.name !== undefined && seenText.has(`name\0${t.name}`))) continue;
    seenText.add(k);
    if (t.name !== undefined) seenText.add(`name\0${t.name}`);
    textStyles.push(t);
  }

  const design = figmaDesignSchema.safeParse({
    fileKey: input.fileKey,
    nodeId: input.nodeId,
    version: input.version,
    frame: {
      name: clip(frame.name, LABEL_MAX),
      width: Math.max(0, origin.width),
      height: Math.max(0, origin.height),
    },
    sections,
    colors,
    textStyles,
    images: [
      { ref: 'render', nodeId: frame.id, sectionIndex: null, role: 'render' },
      ...[...fills].slice(0, limits.maxImages - 1).map(([ref, f]) => ({ ref, ...f, role: 'fill' })),
    ],
  });
  if (!design.success) throw new FigmaFetchError('invalid_response');
  return design.data;
}
