// D29g: one Figma section to a React + Tailwind component, translated from the node tree instead of guessed, so a
// custom section keeps the design's auto layout, sizes, spacing, colours, borders, radii, shadows, type and vector
// icons. Pure and deterministic. Desktop only: the design has no mobile frame; fixed widths get `max-w-full`.
// D30: no Figma string reaches the code except as a JSON string literal (text, aria-label, font stack); every class is
// built from numbers, colours and fixed words; SVG path data must match the path grammar's characters.
import { format } from 'prettier';
import type { FigmaNode, FigmaPaint } from '@page-flow/shared';

/** Fonts the lp-runtime image self-hosts (preview CSP allows no font host): family → `@fontsource-variable/<pkg>`. */
export const RUNTIME_FONTS: Record<string, string> = {
  Inter: 'inter',
  'Plus Jakarta Sans': 'plus-jakarta-sans',
  Manrope: 'manrope',
  'DM Sans': 'dm-sans',
  Roboto: 'roboto',
  'Open Sans': 'open-sans',
  Montserrat: 'montserrat',
  Outfit: 'outfit',
  Figtree: 'figtree',
  Nunito: 'nunito',
  Raleway: 'raleway',
  'Work Sans': 'work-sans',
};

type Box = { x: number; y: number; width: number; height: number };
type Mode = 'row' | 'col' | 'grid' | 'none';
type Ctx = { images: Record<string, string>; fonts: Set<string> };

const VECTOR_TYPES = new Set([
  'VECTOR',
  'BOOLEAN_OPERATION',
  'STAR',
  'LINE',
  'ELLIPSE',
  'REGULAR_POLYGON',
]);
const KNOWN = new Set([
  ...VECTOR_TYPES,
  'FRAME',
  'GROUP',
  'SECTION',
  'COMPONENT',
  'COMPONENT_SET',
  'INSTANCE',
  'RECTANGLE',
  'TEXT',
]);
const PATH_RE = /^[MmLlHhVvCcSsQqTtAaZz0-9eE.,+\-\s]{1,100000}$/;
const GRID_COLS_RE = /^[0-9a-z.,()%_-]{1,300}$/i;
/** Element names from HTML-derived layer names (`button.btn`, `input#f-name`, `h2`); anything else is a div. */
const TAG_RE =
  /^(h[1-6]|p|header|footer|nav|section|main|ul|ol|li|label|button|input|textarea|a|span|blockquote|figure)(?=$|[.#:\s])/i;
const TEXT_TAGS = new Set([
  'p',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'span',
  'label',
  'a',
  'button',
  'li',
]);
const WEIGHTS: Record<number, string> = {
  100: 'font-thin',
  200: 'font-extralight',
  300: 'font-light',
  400: 'font-normal',
  500: 'font-medium',
  600: 'font-semibold',
  700: 'font-bold',
  800: 'font-extrabold',
  900: 'font-black',
};

const shown = (n: FigmaNode) => n.visible !== false && KNOWN.has(n.type);
const kids = (n: FigmaNode) => (n.children ?? []).filter(shown);
const r2 = (v: number) => Math.round(v * 100) / 100;
const px = (v: number) => `${r2(v)}px`;
const pos = (v: number | undefined): v is number => v !== undefined && Number.isFinite(v) && v > 0;
/** The node's own (unrotated) box about the centre of its bounding box; the same as the bounding box unless rotated. */
const boxOf = (n: FigmaNode): Box => {
  const b = n.absoluteBoundingBox ?? { x: 0, y: 0, width: 0, height: 0 };
  if (!n.size) return b;
  const { x: width, y: height } = n.size;
  return { x: b.x + (b.width - width) / 2, y: b.y + (b.height - height) / 2, width, height };
};

function* subtree(n: FigmaNode): Generator<FigmaNode> {
  if (!shown(n)) return;
  yield n;
  for (const c of kids(n)) yield* subtree(c);
}

/** A CSS colour for a paint: `#rrggbb`, or `rgba(...)` with the paint's and node's alpha. Null when invisible. */
function paintColor(p: FigmaPaint | undefined): string | null {
  if (!p || p.type !== 'SOLID' || p.visible === false || !p.color) return null;
  const a = r2(p.color.a * (p.opacity ?? 1));
  if (a <= 0) return null;
  const [r, g, b] = [p.color.r, p.color.g, p.color.b].map((v) => Math.round(v * 255));
  if (a >= 1) return `#${[r, g, b].map((v) => v!.toString(16).padStart(2, '0')).join('')}`;
  return `rgba(${r},${g},${b},${a})`;
}
/** The top visible solid paint (Figma lists paints bottom to top). */
const topSolid = (paints: FigmaPaint[] | undefined) =>
  [...(paints ?? [])]
    .reverse()
    .map(paintColor)
    .find((c) => c !== null) ?? null;
const topImage = (n: FigmaNode, ctx: Ctx) => {
  const p = [...(n.fills ?? [])]
    .reverse()
    .find((f) => f.type === 'IMAGE' && f.visible !== false && f.imageRef);
  return p?.imageRef && Object.hasOwn(ctx.images, p.imageRef) ? ctx.images[p.imageRef]! : null;
};

const tagOf = (n: FigmaNode) => TAG_RE.exec(n.name.trim())?.[1]?.toLowerCase() ?? 'div';
const modeOf = (n: FigmaNode): Mode =>
  n.layoutMode === 'HORIZONTAL'
    ? 'row'
    : n.layoutMode === 'VERTICAL'
      ? 'col'
      : n.layoutMode === 'GRID'
        ? 'grid'
        : 'none';

/** No text, no auto layout, no image, at least one vector shape: drawn as one inline SVG. */
function isIcon(n: FigmaNode): boolean {
  let vector = false;
  for (const d of subtree(n)) {
    if (d.type === 'TEXT' || modeOf(d) !== 'none') return false;
    if ((d.fills ?? []).some((f) => f.type === 'IMAGE' && f.visible !== false)) return false;
    if (VECTOR_TYPES.has(d.type) && (d.fillGeometry?.length || d.strokeGeometry?.length))
      vector = true;
  }
  return vector;
}

/** The size classes of a node inside its parent's layout. */
function sizing(n: FigmaNode, parent: { mode: Mode; box: Box } | null, frameWidth: number) {
  const b = boxOf(n);
  const out: string[] = [];
  const fixedW = () => {
    out.push(`w-[${px(b.width)}]`);
    if (!pos(n.maxWidth ?? undefined)) out.push('max-w-full');
  };
  if (pos(n.maxWidth ?? undefined)) out.push(`max-w-[${px(n.maxWidth!)}]`);
  if (pos(n.minWidth ?? undefined)) out.push(`min-w-[${px(n.minWidth!)}]`);
  if (pos(n.minHeight ?? undefined)) out.push(`min-h-[${px(n.minHeight!)}]`);
  const h = n.layoutSizingHorizontal;
  const v = n.layoutSizingVertical;
  if (!parent) {
    // A section: full width when it spans the frame, else centred at its width.
    out.push('w-full');
    if (b.width < frameWidth - 1) out.push(`max-w-[${px(b.width)}]`, 'mx-auto');
    if (v === 'FIXED') out.push(`h-[${px(b.height)}]`);
    return out;
  }
  if (parent.mode === 'none' || n.layoutPositioning === 'ABSOLUTE') {
    const p = parent.box;
    out.push(
      'absolute',
      `left-[${px(b.x - p.x)}]`,
      `top-[${px(b.y - p.y)}]`,
      `w-[${px(b.width)}]`,
      `h-[${px(b.height)}]`,
    );
    return out;
  }
  if (parent.mode === 'row') {
    if (h === 'FILL') out.push('flex-1', 'min-w-0');
    else {
      if (h === 'FIXED' || h === undefined) fixedW();
      out.push('shrink-0');
    }
    if (v === 'FILL') out.push('self-stretch');
    else if (v === 'FIXED' || v === undefined) out.push(`h-[${px(b.height)}]`);
  } else if (parent.mode === 'col') {
    if (h === 'FILL') out.push('self-stretch');
    else if (h === 'FIXED' || h === undefined) fixedW();
    if (v === 'FILL') out.push('flex-1', 'min-h-0');
    else if (v === 'FIXED' || v === undefined) out.push(`h-[${px(b.height)}]`, 'shrink-0');
  } else {
    if (h === 'FIXED') fixedW();
    else if (h === 'HUG') out.push('justify-self-start');
    if (v === 'FIXED') out.push(`h-[${px(b.height)}]`);
    else if (v === 'HUG') out.push('self-start');
    if (n.gridColumnAnchorIndex !== undefined)
      out.push(`col-start-${Math.round(n.gridColumnAnchorIndex) + 1}`);
    if (n.gridRowAnchorIndex !== undefined)
      out.push(`row-start-${Math.round(n.gridRowAnchorIndex) + 1}`);
    if ((n.gridColumnSpan ?? 1) > 1) out.push(`col-span-${Math.round(n.gridColumnSpan!)}`);
    if ((n.gridRowSpan ?? 1) > 1) out.push(`row-span-${Math.round(n.gridRowSpan!)}`);
  }
  return out;
}

const JUSTIFY: Record<string, string> = {
  MIN: 'justify-start',
  CENTER: 'justify-center',
  MAX: 'justify-end',
  SPACE_BETWEEN: 'justify-between',
};
const ITEMS: Record<string, string> = {
  MIN: 'items-start',
  CENTER: 'items-center',
  MAX: 'items-end',
  BASELINE: 'items-baseline',
};

/** Auto layout, padding, fill, border, radius, shadow and opacity of a box. */
function boxClasses(n: FigmaNode, ctx: Ctx): string[] {
  const out: string[] = [];
  const mode = modeOf(n);
  if (mode === 'row' || mode === 'col') {
    out.push('flex', mode === 'row' ? 'flex-row' : 'flex-col');
    if (n.layoutWrap === 'WRAP') out.push('flex-wrap');
    out.push(JUSTIFY[n.primaryAxisAlignItems ?? 'MIN'] ?? 'justify-start');
    out.push(ITEMS[n.counterAxisAlignItems ?? 'MIN'] ?? 'items-start');
    if (pos(n.itemSpacing) && n.primaryAxisAlignItems !== 'SPACE_BETWEEN')
      out.push(`${mode === 'row' ? 'gap-x' : 'gap-y'}-[${px(n.itemSpacing)}]`);
    if (n.layoutWrap === 'WRAP' && pos(n.counterAxisSpacing))
      out.push(`${mode === 'row' ? 'gap-y' : 'gap-x'}-[${px(n.counterAxisSpacing)}]`);
  } else if (mode === 'grid') {
    const cols = (n.gridColumnsSizing ?? '').trim().replace(/\s+/g, '_');
    const count = Math.max(1, Math.round(n.gridColumnCount ?? 1));
    out.push(
      'grid',
      GRID_COLS_RE.test(cols)
        ? `grid-cols-[${cols}]`
        : `grid-cols-[repeat(${count},minmax(0,1fr))]`,
    );
    if (pos(n.gridColumnGap)) out.push(`gap-x-[${px(n.gridColumnGap)}]`);
    if (pos(n.gridRowGap)) out.push(`gap-y-[${px(n.gridRowGap)}]`);
  } else out.push('block');
  if (mode === 'none' || kids(n).some((c) => c.layoutPositioning === 'ABSOLUTE'))
    out.push('relative');
  for (const [k, cls] of [
    ['paddingTop', 'pt'],
    ['paddingRight', 'pr'],
    ['paddingBottom', 'pb'],
    ['paddingLeft', 'pl'],
  ] as const)
    if (pos(n[k])) out.push(`${cls}-[${px(n[k])}]`);

  const image = topImage(n, ctx);
  if (image) out.push(`bg-[url(${image})]`, 'bg-cover', 'bg-center');
  else {
    const bg = topSolid(n.fills);
    if (bg) out.push(`bg-[${bg}]`);
  }
  const stroke = topSolid(n.strokes);
  if (stroke) {
    const w = n.individualStrokeWeights;
    const sides = w
      ? (['t', 'r', 'b', 'l'] as const)
          .map((s, i) => [s, [w.top, w.right, w.bottom, w.left][i]!] as const)
          .filter(([, v]) => v > 0)
          .map(([s, v]) => `border-${s}-[${px(v)}]`)
      : pos(n.strokeWeight)
        ? [`border-[${px(n.strokeWeight)}]`]
        : [];
    if (sides.length) out.push(...sides, 'border-solid', `border-[${stroke}]`);
    if (sides.length && n.strokeDashes?.length) out.push('border-dashed');
  }
  const radii = n.rectangleCornerRadii;
  if (n.type === 'ELLIPSE') out.push('rounded-full');
  else if (radii && radii.some((v) => v > 0))
    ['tl', 'tr', 'br', 'bl'].forEach(
      (c, i) => pos(radii[i]) && out.push(`rounded-${c}-[${px(radii[i]!)}]`),
    );
  else if (pos(n.cornerRadius)) out.push(`rounded-[${px(n.cornerRadius)}]`);
  if (n.clipsContent && (pos(n.cornerRadius) || image)) out.push('overflow-hidden');
  const shadows = (n.effects ?? [])
    .filter((e) => e.visible !== false && (e.type === 'DROP_SHADOW' || e.type === 'INNER_SHADOW'))
    .map((e) => {
      const c = paintColor({ type: 'SOLID', color: e.color }) ?? 'transparent';
      const v = `${px(e.offset?.x ?? 0)}_${px(e.offset?.y ?? 0)}_${px(e.radius ?? 0)}_${px(e.spread ?? 0)}_${c}`;
      return e.type === 'INNER_SHADOW' ? `inset_${v}` : v;
    });
  if (shadows.length) out.push(`shadow-[${shadows.join(',')}]`);
  if (n.opacity !== undefined && n.opacity < 1) out.push(`opacity-[${r2(n.opacity)}]`);
  return out;
}

function textClasses(n: FigmaNode, ctx: Ctx): { classes: string[]; font: string | null } {
  const s = n.style ?? {};
  const out: string[] = [];
  let font: string | null = null;
  const family = (s.fontFamily ?? '').replace(/[^A-Za-z0-9 ]/g, '').trim();
  if (family) {
    const pkg = RUNTIME_FONTS[family];
    if (pkg) ctx.fonts.add(pkg);
    font = `${pkg ? `'${family} Variable', ` : ''}'${family}', ui-sans-serif, system-ui, sans-serif`;
  }
  if (pos(s.fontSize)) out.push(`text-[${px(s.fontSize)}]`);
  if (s.fontWeight !== undefined)
    out.push(WEIGHTS[Math.round(s.fontWeight / 100) * 100] ?? 'font-normal');
  if (pos(s.lineHeightPx)) out.push(`leading-[${px(s.lineHeightPx)}]`);
  if (s.letterSpacing) out.push(`tracking-[${px(s.letterSpacing)}]`);
  const color = topSolid(n.fills);
  if (color) out.push(`text-[${color}]`);
  const align = { CENTER: 'text-center', RIGHT: 'text-right', JUSTIFIED: 'text-justify' };
  out.push(align[s.textAlignHorizontal as keyof typeof align] ?? 'text-left');
  const cases = { UPPER: 'uppercase', LOWER: 'lowercase', TITLE: 'capitalize' };
  if (s.textCase && s.textCase in cases) out.push(cases[s.textCase as keyof typeof cases]);
  if (s.italic) out.push('italic');
  if (s.textDecoration === 'UNDERLINE') out.push('underline');
  if (s.textDecoration === 'STRIKETHROUGH') out.push('line-through');
  if (n.opacity !== undefined && n.opacity < 1) out.push(`opacity-[${r2(n.opacity)}]`);
  return { classes: out, font };
}

const attr = (name: string, value: string) => ` ${name}=${JSON.stringify(value)}`;
const cls = (classes: string[]) => attr('className', classes.filter(Boolean).join(' '));

/** The text of a node's subtree, for an input's aria-label. */
const textIn = (n: FigmaNode | undefined) =>
  n
    ? [...subtree(n)].find((d) => d.type === 'TEXT' && d.characters)?.characters?.trim()
    : undefined;

function svg(n: FigmaNode, size: string[]): string {
  const root = boxOf(n);
  const parts: string[] = [];
  for (const d of subtree(n)) {
    const b = boxOf(d);
    const dx = r2(b.x - root.x);
    const dy = r2(b.y - root.y);
    const at = dx || dy ? ` transform="translate(${dx} ${dy})"` : '';
    if (!VECTOR_TYPES.has(d.type)) {
      const fill = topSolid(d.fills);
      if (fill && d !== n)
        parts.push(
          `<rect x="${dx}" y="${dy}" width="${r2(b.width)}" height="${r2(b.height)}" fill="${fill}" />`,
        );
      continue;
    }
    const paint = (geo: FigmaNode['fillGeometry'], color: string | null) => {
      if (!color) return;
      for (const g of geo ?? []) {
        if (!PATH_RE.test(g.path)) continue;
        const rule = g.windingRule === 'EVENODD' ? ' fillRule="evenodd" clipRule="evenodd"' : '';
        parts.push(`<path d="${g.path}" fill="${color}"${rule}${at} />`);
      }
    };
    paint(d.fillGeometry, topSolid(d.fills));
    paint(d.strokeGeometry, topSolid(d.strokes));
  }
  const w = r2(root.width);
  const h = r2(root.height);
  const o = n.opacity !== undefined && n.opacity < 1 ? ` opacity="${r2(n.opacity)}"` : '';
  return `<svg${cls(size)} width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" fill="none" aria-hidden="true"${o}>${parts.join('')}</svg>`;
}

function element(
  n: FigmaNode,
  parent: { mode: Mode; box: Box; tag: string; node: FigmaNode } | null,
  ctx: Ctx,
  frameWidth: number,
): string {
  const size = sizing(n, parent, frameWidth);
  const turn = n.rotation ?? 0;
  if (Math.abs(turn) > 0.001 && n.size) {
    // Laid out at its rotated bounding box (as Figma does), drawn at its own size and turned about the centre.
    const inner = element(
      {
        ...n,
        rotation: 0,
        layoutPositioning: undefined,
        layoutSizingHorizontal: 'FIXED',
        layoutSizingVertical: 'FIXED',
      },
      { mode: 'row', box: boxOf(n), tag: 'span', node: n },
      ctx,
      frameWidth,
    ).replace('className="', `className="rotate-[${r2((turn * 180) / Math.PI)}deg] `);
    const tag = parent && TEXT_TAGS.has(parent.tag) ? 'span' : 'div';
    const outer = sizing({ ...n, size: undefined }, parent, frameWidth); // the rotated bounding box
    return `<${tag}${cls([...outer, 'flex', 'items-center', 'justify-center'])}>${inner}</${tag}>`;
  }
  if (isIcon(n)) return svg(n, size);
  if (n.type === 'TEXT') {
    const { classes, font } = textClasses(n, ctx);
    const text = n.characters ?? '';
    const lines = boxOf(n).height <= (n.style?.lineHeightPx ?? n.style?.fontSize ?? 0) * 1.5;
    // A hugging text keeps Figma's own line breaks (browser fonts measure a little differently); others wrap.
    const hug = n.layoutSizingHorizontal === 'HUG';
    const ws = text.includes('\n')
      ? hug
        ? 'whitespace-pre'
        : 'whitespace-pre-line'
      : lines && hug
        ? 'whitespace-nowrap'
        : '';
    const tag = parent && TEXT_TAGS.has(parent.tag) ? 'span' : 'p';
    const style = font ? ` style={{ fontFamily: ${JSON.stringify(font)} }}` : '';
    return `<${tag}${cls(['block', ...size, ...classes, ws])}${style}>{${JSON.stringify(text)}}</${tag}>`;
  }
  let tag = tagOf(n);
  // Block elements cannot sit inside a text element; spans with a display class lay out the same.
  if (parent && TEXT_TAGS.has(parent.tag) && !TEXT_TAGS.has(tag)) tag = 'span';
  const children = kids(n);
  const placed = size.includes('absolute');
  // An absolute box must not also be `relative` (it would win and put it back in flow); an empty overlay such as
  // a `:shadow` layer must not take clicks from the content it sits on.
  const classes = [
    ...size,
    ...boxClasses(n, ctx).filter((c) => !(placed && c === 'relative')),
    ...(placed && children.length === 0 ? ['pointer-events-none'] : []),
  ];
  const image = topImage(n, ctx);
  if ((tag === 'input' || tag === 'textarea') && children.length === 0) {
    const siblings = parent ? kids(parent.node) : [];
    const label = textIn(siblings[siblings.indexOf(n) - 1]) ?? 'Field';
    const type = /e-?mail/i.test(label) ? 'email' : /phone|tel/i.test(label) ? 'tel' : 'text';
    return tag === 'input'
      ? `<input${attr('type', type)}${attr('aria-label', label)}${cls(classes)} />`
      : `<textarea${attr('aria-label', label)}${cls(classes)} />`;
  }
  if (image && children.length === 0)
    return `<img${attr('src', image)}${attr('alt', '')}${cls([...size, 'object-cover', ...boxClasses(n, { ...ctx, images: {} })])} />`;
  const extra = tag === 'button' ? attr('type', 'button') : tag === 'a' ? attr('href', '#') : '';
  const me = { mode: modeOf(n), box: boxOf(n), tag, node: n };
  const inner = children.map((c) => element(c, me, ctx, frameWidth)).join('\n');
  return `<${tag}${extra}${cls(classes)}>${inner}</${tag}>`;
}

/**
 * The TSX module of one custom section: `export function <component>()` rendering the section's nodes (more than one
 * when trailing sections were merged), with the self-hosted font imports it needs. `images` maps image-fill refs to
 * `/assets/...` paths; a fill without one is left out.
 */
export async function sectionCode(
  nodes: FigmaNode[],
  opts: {
    component: string;
    frameWidth: number;
    images: Record<string, string>;
    /** Space above the section in the frame (a wrapper's padding or gap that was read through). */
    marginTop?: number;
  },
): Promise<string> {
  if (!/^CustomSection\d{1,2}$/.test(opts.component)) throw new Error('invalid component name');
  const ctx: Ctx = { images: opts.images, fonts: new Set() };
  const roots = nodes.filter(shown).map((n, i) => {
    const tag = tagOf(n);
    let el = element(n, null, ctx, opts.frameWidth);
    if (i === 0 && pos(opts.marginTop))
      el = el.replace('className="', `className="mt-[${px(opts.marginTop)}] `);
    // A section root is a landmark-ish block: keep header/footer/nav, else <section>.
    return tag === 'div' || TEXT_TAGS.has(tag)
      ? el.replace(/^<(\w+)/, '<section').replace(/<\/(\w+)>$/, '</section>')
      : el;
  });
  const imports = [...ctx.fonts].sort().map((f) => `import '@fontsource-variable/${f}/index.css';`);
  const src = `${imports.join('\n')}\n\nexport function ${opts.component}() {\n  return (<>${roots.join('\n')}</>);\n}\n`;
  return format(src, { parser: 'typescript', singleQuote: true, printWidth: 100 });
}
