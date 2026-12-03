import type { FigmaNode } from '@page-flow/shared';
import { describe, expect, it } from 'vitest';
import { sectionCode } from './codegen.js';

const box = (x: number, y: number, width: number, height: number) => ({ x, y, width, height });
const solid = (r: number, g: number, b: number) => ({
  type: 'SOLID',
  color: { r: r / 255, g: g / 255, b: b / 255, a: 1 },
});

const text = (id: string, characters: string, extra: Partial<FigmaNode> = {}): FigmaNode => ({
  id,
  name: characters.slice(0, 10),
  type: 'TEXT',
  characters,
  absoluteBoundingBox: box(40, 40, 200, 24),
  fills: [solid(29, 39, 53)],
  style: { fontFamily: 'Plus Jakarta Sans', fontSize: 16, fontWeight: 600, lineHeightPx: 24 },
  layoutSizingHorizontal: 'HUG',
  layoutSizingVertical: 'HUG',
  ...extra,
});

const section: FigmaNode = {
  id: '1:1',
  name: 'Hero',
  type: 'FRAME',
  absoluteBoundingBox: box(140, 0, 1160, 400),
  layoutMode: 'HORIZONTAL',
  itemSpacing: 24,
  paddingTop: 40,
  paddingLeft: 32,
  counterAxisAlignItems: 'CENTER',
  layoutSizingHorizontal: 'FIXED',
  layoutSizingVertical: 'HUG',
  fills: [solid(255, 255, 255)],
  cornerRadius: 12,
  effects: [
    {
      type: 'DROP_SHADOW',
      color: { r: 0, g: 0, b: 0, a: 0.1 },
      offset: { x: 0, y: 4 },
      radius: 12,
    },
  ],
  children: [
    text('1:2', 'Hi </p><script>alert(1)</script> {x}'),
    {
      id: '1:3',
      name: 'i-check',
      type: 'INSTANCE',
      absoluteBoundingBox: box(300, 40, 16, 16),
      layoutSizingHorizontal: 'FIXED',
      layoutSizingVertical: 'FIXED',
      children: [
        {
          id: '1:4',
          name: 'Vector',
          type: 'VECTOR',
          absoluteBoundingBox: box(302, 42, 12, 12),
          strokes: [solid(31, 157, 85)],
          strokeGeometry: [{ path: 'M0 0L12 12', windingRule: 'NONZERO' }],
        },
        {
          id: '1:5',
          name: 'Bad',
          type: 'VECTOR',
          absoluteBoundingBox: box(300, 40, 1, 1),
          fills: [solid(0, 0, 0)],
          fillGeometry: [{ path: '"/><script>x</script>' }],
        },
      ],
    },
    {
      id: '1:6',
      name: 'div.field',
      type: 'FRAME',
      layoutMode: 'VERTICAL',
      absoluteBoundingBox: box(400, 40, 300, 80),
      layoutSizingHorizontal: 'FILL',
      children: [
        text('1:7', 'Email Address'),
        {
          id: '1:8',
          name: 'input#f-email',
          type: 'FRAME',
          absoluteBoundingBox: box(400, 70, 300, 50),
          layoutSizingHorizontal: 'FILL',
          layoutSizingVertical: 'FIXED',
          strokes: [solid(209, 213, 219)],
          strokeWeight: 1,
        },
      ],
    },
  ],
};

describe('sectionCode', () => {
  it('translates layout, type, icons and fields from the node tree', async () => {
    const code = await sectionCode([section], {
      component: 'CustomSection2',
      frameWidth: 1440,
      images: {},
    });
    expect(code).toContain("import '@fontsource-variable/plus-jakarta-sans/index.css';");
    expect(code).toContain('export function CustomSection2()');
    for (const c of [
      'flex flex-row',
      'items-center',
      'gap-x-[24px]',
      'pt-[40px]',
      'pl-[32px]',
      'bg-[#ffffff]',
      'rounded-[12px]',
      'shadow-[0px_4px_12px_0px_rgba(0,0,0,0.1)]',
      'max-w-[1160px] mx-auto',
      'text-[16px] font-semibold leading-[24px] text-[#1d2735]',
      'whitespace-nowrap',
      'flex-1 min-w-0',
    ])
      expect(code).toContain(c);
    expect(code).toContain('<section');
    expect(code).toContain('<path d="M0 0L12 12" fill="#1f9d55" transform="translate(2 2)" />');
    expect(code).toMatch(/<input\s+type="email"\s+aria-label="Email Address"/);
    expect(code).toContain('border-[1px] border-solid border-[#d1d5db]');
  });

  it('keeps design text a string literal and drops path data that is not a path', async () => {
    const code = await sectionCode([section], {
      component: 'CustomSection2',
      frameWidth: 1440,
      images: {},
    });
    expect(code).toContain("{'Hi </p><script>alert(1)</script> {x}'}");
    expect(code).not.toContain('<script>x');
    expect(code.match(/<script>/g)).toHaveLength(1);
  });

  it('keeps an absolute overlay out of flow and adds the space above the section', async () => {
    const card: FigmaNode = {
      ...section,
      children: [
        {
          id: '2:1',
          name: 'Card:shadow',
          type: 'RECTANGLE',
          absoluteBoundingBox: box(140, 0, 1160, 400),
          layoutPositioning: 'ABSOLUTE',
        },
      ],
    };
    const code = await sectionCode([card], {
      component: 'CustomSection1',
      frameWidth: 1440,
      images: {},
      marginTop: 72,
    });
    expect(code).toContain('className="mt-[72px] w-full');
    const overlay = /<div className="(absolute[^"]*)"/.exec(code)![1]!;
    expect(overlay.split(' ')).not.toContain('relative');
    expect(overlay).toContain('pointer-events-none');
  });

  it('refuses a component name that is not CustomSection<n>', async () => {
    await expect(
      sectionCode([section], { component: 'App', frameWidth: 1440, images: {} }),
    ).rejects.toThrow('invalid component name');
  });
});
