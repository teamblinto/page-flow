import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import type { Catalog, PageSpec } from '@page-flow/shared';
import { renderPage } from './render.js';

const component = (name: string) => ({
  name,
  whenToUse: '',
  propsSchema: { type: 'object' },
  exampleProps: {},
});
const catalog: Catalog = {
  kitVersion: '0.0.0-fixture',
  components: [component('Hero'), component('Features'), component('Footer')],
};

const spec: PageSpec = {
  schemaVersion: 1,
  sections: [
    {
      component: 'Hero',
      props: { headline: 'Spring sale', ctaLabel: 'Shop now', showBadge: true },
    },
    {
      component: 'Features',
      props: { columns: 3, items: [{ title: 'Fast', body: 'Ships in a day' }], meta: { a: null } },
    },
    { component: 'Hero', props: { headline: 'Again' } },
    { component: 'Footer', props: {} },
  ],
  theme: {
    color: {
      primary: { value: '#0a84ff', original: '#3399ff' },
      primaryForeground: { value: '#fff' },
    },
    radius: { md: { value: '0.5rem' } },
  },
};

const withProps = (props: unknown): PageSpec => ({
  schemaVersion: 1,
  sections: [{ component: 'Hero', props }],
  theme: {},
});
const withTheme = (theme: PageSpec['theme']): PageSpec => ({ ...withProps({}), theme });

function isLiteral(e: ts.Expression): boolean {
  if (ts.isStringLiteral(e) || ts.isNumericLiteral(e)) return true;
  if (e.kind === ts.SyntaxKind.TrueKeyword || e.kind === ts.SyntaxKind.FalseKeyword) return true;
  if (e.kind === ts.SyntaxKind.NullKeyword) return true;
  if (ts.isPrefixUnaryExpression(e)) {
    return e.operator === ts.SyntaxKind.MinusToken && ts.isNumericLiteral(e.operand);
  }
  if (ts.isArrayLiteralExpression(e)) return e.elements.every(isLiteral);
  if (ts.isObjectLiteralExpression(e)) {
    return e.properties.every(
      (p) =>
        ts.isPropertyAssignment(p) &&
        (ts.isStringLiteral(p.name) || ts.isIdentifier(p.name)) &&
        isLiteral(p.initializer),
    );
  }
  return false;
}

/** Every JSX attribute in the file, as [name, initializer is a literal]. */
function attributes(tsx: string): [string, boolean][] {
  const sf = ts.createSourceFile('App.tsx', tsx, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const out: [string, boolean][] = [];
  const visit = (n: ts.Node) => {
    if (ts.isJsxSpreadAttribute(n)) out.push(['...', false]);
    if (ts.isJsxAttribute(n)) {
      const init = n.initializer;
      const ok =
        init !== undefined &&
        (ts.isStringLiteral(init) ||
          (ts.isJsxExpression(init) && !!init.expression && isLiteral(init.expression)));
      out.push([n.name.getText(sf), ok]);
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

function stringProp(tsx: string, name: string): unknown {
  const sf = ts.createSourceFile('App.tsx', tsx, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  let value: unknown;
  const visit = (n: ts.Node) => {
    if (ts.isJsxAttribute(n) && n.name.getText(sf) === name && n.initializer) {
      const init = n.initializer;
      const e = ts.isJsxExpression(init) ? init.expression : init;
      if (e && ts.isStringLiteral(e)) value = e.text;
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return value;
}

describe('renderPage', () => {
  it('renders the fixture spec', async () => {
    const files = await renderPage(spec, catalog);
    expect([...files.keys()]).toEqual(['src/App.tsx', 'src/theme.css']);
    expect(files.get('src/App.tsx')).toMatchSnapshot();
    expect(files.get('src/theme.css')).toMatchSnapshot();
  });

  it('is deterministic', async () => {
    expect(await renderPage(spec, catalog)).toEqual(await renderPage(spec, catalog));
  });

  it('emits only literal props', async () => {
    const attrs = attributes((await renderPage(spec, catalog)).get('src/App.tsx')!);
    expect(attrs.length).toBeGreaterThan(5);
    expect(attrs.filter(([, ok]) => !ok)).toEqual([]);
  });

  it('escapes special characters in copy', async () => {
    const nasty = `{x} </Hero><script>alert("1")</script> it's \`\${y}\` \\ \u2028 end`;
    const tsx = (await renderPage(withProps({ headline: nasty }), catalog)).get('src/App.tsx')!;
    const sf = ts.createSourceFile('App.tsx', tsx, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    // parseDiagnostics is internal but the only syntax-error list without a full program.
    const diags = (sf as unknown as { parseDiagnostics: unknown[] }).parseDiagnostics;
    expect(diags).toEqual([]);
    expect(stringProp(tsx, 'headline')).toBe(nasty);
    expect(attributes(tsx)).toEqual([['headline', true]]);
  });

  it('writes theme tokens as a Tailwind @theme block with kebab-case names', async () => {
    const css = (await renderPage(spec, catalog)).get('src/theme.css')!;
    expect(css).toContain('--color-primary: #0a84ff;');
    expect(css).toContain('--color-primary-foreground: #fff;');
    expect(css).toContain('--radius-md: 0.5rem;');
    expect(css).not.toContain('#3399ff');
  });

  it('rejects theme names that are not CSS identifiers', async () => {
    await expect(
      renderPage(withTheme({ color: { 'a b': { value: '#fff' } } }), catalog),
    ).rejects.toThrow(/theme token/);
    await expect(
      renderPage(withTheme({ '1color': { x: { value: '#fff' } } }), catalog),
    ).rejects.toThrow(/theme group/);
  });

  it.each([';', '{', '}', '<', '\n', '/*', '*/', '\\', '"', "'", `"a" 'b`])(
    'rejects a theme value containing %j',
    async (ch) => {
      await expect(
        renderPage(withTheme({ color: { primary: { value: `red${ch}x` } } }), catalog),
      ).rejects.toThrow(/theme value/);
    },
  );

  it('keeps balanced quotes in theme values', async () => {
    const value = `"Inter", 'Helvetica Neue', sans-serif`;
    const css = (await renderPage(withTheme({ font: { sans: { value } } }), catalog)).get(
      'src/theme.css',
    )!;
    expect(css).toContain('--font-sans:');
    expect(css).toContain('Inter');
    expect(css).toContain('Helvetica Neue');
  });

  it.each([
    ['a prop name', '{"__proto__": {"x": 1}}'],
    ['a nested object key', '{"items": [{"meta": {"__proto__": {"x": 1}}}]}'],
  ])('rejects __proto__ as %s', async (_, json) => {
    await expect(renderPage(withProps(JSON.parse(json)), catalog)).rejects.toThrow(/__proto__/);
  });

  it('rejects unknown components, bad prop names and non-object props', async () => {
    const bad = (props: unknown, name = 'Hero'): PageSpec => ({
      ...withProps(props),
      sections: [{ component: name, props }],
    });
    await expect(renderPage(bad({}, 'Nope'), catalog)).rejects.toThrow(/not in the catalogue/);
    await expect(renderPage(bad({ 'a b': 'x' }), catalog)).rejects.toThrow(/prop name/);
    await expect(renderPage(bad(['x']), catalog)).rejects.toThrow(/props/);
    const odd: Catalog = { ...catalog, components: [component('my-hero')] };
    await expect(renderPage(bad({}, 'my-hero'), odd)).rejects.toThrow(/identifier/);
  });

  it('writes Figma custom sections and places them around the kit sections (D29g)', async () => {
    const code = 'export function CustomSection1() {\n  return <section />;\n}\n';
    const files = await renderPage({ ...spec, sections: spec.sections.slice(0, 1) }, catalog, [
      { index: 0, after: null, code },
      { index: 2, after: 0, code: code.replace('1', '3') },
    ]);
    expect(files.get('src/sections/custom/CustomSection1.tsx')).toBe(code);
    const app = files.get('src/App.tsx')!;
    expect(app).toContain("import { CustomSection3 } from './sections/custom/CustomSection3';");
    expect(app.indexOf('<CustomSection1 />')).toBeLessThan(app.indexOf('<Hero'));
    expect(app.indexOf('<Hero')).toBeLessThan(app.indexOf('<CustomSection3 />'));
    const allCustom = await renderPage({ ...spec, sections: [] }, catalog, [
      { index: 0, after: null, code },
    ]);
    expect(allCustom.get('src/App.tsx')).not.toContain('@page-flow/lp-kit');
    await expect(renderPage(spec, catalog, [{ index: 0, after: 9, code }])).rejects.toThrow();
  });

  it('validates the spec', async () => {
    await expect(renderPage({ ...spec, schemaVersion: 2 } as never, catalog)).rejects.toThrow();
  });
});
