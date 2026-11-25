import { parse as babelParse } from '@babel/parser';
import { describe, expect, it } from 'vitest';
import {
  AstEditError,
  addSection,
  moveSection,
  removeSection,
  sectionProps,
  setThemeTokens,
  updateProps,
} from './index.js';

// Shaped like the generate output (D7), plus a comment and a custom section an earlier edit added.
const APP = `import { Features, Footer, Hero } from '@page-flow/lp-kit';
import { Faq } from './sections/custom/Faq';

// The page: one element per section.
export default function App() {
  return (
    <>
      <Hero headline={'Spring sale'} ctaLabel={'Shop now'} showBadge={true} />
      <Features
        columns={3}
        items={[{ title: 'Fast', body: 'Ships in a day' }]}
        meta={{ a: null }}
      />
      <Faq title={\`Questions \${year}\`} />
      <Footer />
    </>
  );
}
`;

const THEME = `@theme {
  --color-primary: #0a84ff;
  --color-primary-foreground: #fff;
  --radius-md: 0.5rem;
}
`;

const lines = (s: string) => s.split('\n');

/** Every line of `before` outside the edited lines is still there, in order. */
function expectOnlyChanged(before: string, after: string, removed: string[], added: string[]) {
  const kept = lines(before).filter((l) => !removed.includes(l));
  const rest = lines(after).filter((l) => !added.includes(l));
  expect(rest).toEqual(kept);
}

async function code(p: Promise<unknown>): Promise<string> {
  const err = await p.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(AstEditError);
  return (err as AstEditError).code;
}

describe('updateProps', () => {
  it('changes one literal prop and leaves the rest of the file as it was', async () => {
    const out = await updateProps(APP, {
      index: 0,
      component: 'Hero',
      set: { headline: 'Summer sale' },
    });
    expect(out).toBe(APP.replace("headline={'Spring sale'}", "headline={'Summer sale'}"));
  });

  it('adds and unsets props', async () => {
    const out = await updateProps(APP, {
      index: 3,
      component: 'Footer',
      set: { links: [{ label: 'Home', href: '/' }] },
    });
    expect(out).toContain(`<Footer links={[{ label: 'Home', href: '/' }]} />`);
    const back = await updateProps(out, { index: 3, component: 'Footer', unset: ['links'] });
    expect(back).toBe(APP);
  });

  it('keeps copy with braces, angle brackets and quotes inside the literal', async () => {
    const headline = `It's "{x}" </Hero> <script>`;
    const out = await updateProps(APP, { index: 0, component: 'Hero', set: { headline } });
    expect(out).toContain('"{x}" </Hero> <script>');
    expectOnlyChanged(APP, out, [lines(APP)[7]!], [lines(out)[7]!]);
    const back = await updateProps(out, {
      index: 0,
      component: 'Hero',
      set: { headline: 'Spring sale' },
    });
    expect(back).toBe(APP);
  });

  it('reports a prop built from an expression as not editable', async () => {
    expect(
      await code(updateProps(APP, { index: 2, component: 'Faq', set: { title: 'FAQ' } })),
    ).toBe('not_editable');
    expect(await code(updateProps(APP, { index: 2, component: 'Faq', unset: ['title'] }))).toBe(
      'not_editable',
    );
    const spread = APP.replace('<Footer />', '<Footer {...rest} />');
    expect(await code(updateProps(spread, { index: 3, component: 'Footer', set: { a: 1 } }))).toBe(
      'not_editable',
    );
    const call = APP.replace('columns={3}', 'columns={count()}');
    expect(
      await code(updateProps(call, { index: 1, component: 'Features', set: { columns: 2 } })),
    ).toBe('not_editable');
  });

  it('throws target_not_found when the index and component do not match', async () => {
    expect(
      await code(updateProps(APP, { index: 1, component: 'Hero', set: { headline: 'x' } })),
    ).toBe('target_not_found');
    expect(
      await code(updateProps(APP, { index: 9, component: 'Hero', set: { headline: 'x' } })),
    ).toBe('target_not_found');
    expect(await code(updateProps(APP, { index: 0, component: 'Hero', unset: ['nope'] }))).toBe(
      'target_not_found',
    );
  });

  it('rejects invalid args', async () => {
    expect(await code(updateProps(APP, { index: 0, component: 'Hero', set: { 'a b': 1 } }))).toBe(
      'invalid_args',
    );
    expect(
      await code(
        updateProps(APP, {
          index: 0,
          component: 'Hero',
          set: JSON.parse('{"x":{"__proto__":{"p":1}}}') as Record<string, unknown>,
        }),
      ),
    ).toBe('invalid_args');
  });
});

describe('addSection', () => {
  it('inserts a kit section at an index and adds its import', async () => {
    const out = await addSection(APP, {
      index: 1,
      component: 'Cta',
      props: { label: 'Go', big: true },
    });
    const added = [
      `import { Cta, Features, Footer, Hero } from '@page-flow/lp-kit';`,
      `      <Cta label={'Go'} big={true} />`,
    ];
    expectOnlyChanged(APP, out, [lines(APP)[0]!], added);
    expect(lines(out)[8]).toBe(added[1]);
  });

  it('appends by default and imports a custom section by name', async () => {
    const out = await addSection(APP, {
      component: 'Pricing',
      props: {},
      from: './sections/custom/Pricing',
    });
    expectOnlyChanged(
      APP,
      out,
      [],
      [`import { Pricing } from './sections/custom/Pricing';`, `      <Pricing />`],
    );
    expect(out).toMatch(/<Footer \/>\n\s+<Pricing \/>/);
  });

  it('does not import a component twice', async () => {
    const out = await addSection(APP, { component: 'Hero', props: { headline: 'B' } });
    expect(lines(out)[0]).toBe(lines(APP)[0]);
  });

  it('rejects an index past the end, a lowercase tag and an outside import path', async () => {
    expect(await code(addSection(APP, { index: 5, component: 'Cta', props: {} }))).toBe(
      'target_not_found',
    );
    expect(await code(addSection(APP, { component: 'div', props: {} }))).toBe('invalid_args');
    expect(await code(addSection(APP, { component: 'X', props: {}, from: '../../etc' }))).toBe(
      'invalid_args',
    );
  });

  it('throws unsupported_shape when there is no section list', async () => {
    const other = `export default function App() {\n  return <main />;\n}\n`;
    expect(await code(addSection(other, { component: 'Cta', props: {} }))).toBe(
      'unsupported_shape',
    );
  });
});

describe('removeSection', () => {
  it('removes the section and the import it no longer needs', async () => {
    const out = await removeSection(APP, { index: 2, component: 'Faq' });
    expectOnlyChanged(
      APP,
      out,
      [
        `import { Faq } from './sections/custom/Faq';`,
        `      <Faq title={\`Questions \${year}\`} />`,
      ],
      [],
    );
  });

  it('keeps a kit import still used elsewhere and drops an unused specifier', async () => {
    const twice = await addSection(APP, { component: 'Hero', props: { headline: 'B' } });
    const one = await removeSection(twice, { index: 0, component: 'Hero' });
    expect(lines(one)[0]).toBe(lines(APP)[0]);
    const none = await removeSection(one, { index: 3, component: 'Hero' });
    expect(lines(none)[0]).toBe(`import { Features, Footer } from '@page-flow/lp-kit';`);
  });

  it('throws target_not_found on a mismatch', async () => {
    expect(await code(removeSection(APP, { index: 0, component: 'Footer' }))).toBe(
      'target_not_found',
    );
  });
});

describe('moveSection', () => {
  it('moves one section and leaves every other line alone', async () => {
    const out = await moveSection(APP, { index: 3, component: 'Footer', to: 0 });
    const ls = lines(out);
    expect(ls[7]).toBe('      <Footer />');
    expect(ls.filter((l) => l !== '      <Footer />')).toEqual(
      lines(APP).filter((l) => l !== '      <Footer />'),
    );
  });

  it('round-trips', async () => {
    const out = await moveSection(APP, { index: 0, component: 'Hero', to: 2 });
    expect(await moveSection(out, { index: 2, component: 'Hero', to: 0 })).toBe(APP);
  });

  it('throws on a mismatch or a destination out of range', async () => {
    expect(await code(moveSection(APP, { index: 0, component: 'Faq', to: 1 }))).toBe(
      'target_not_found',
    );
    expect(await code(moveSection(APP, { index: 0, component: 'Hero', to: 4 }))).toBe(
      'target_not_found',
    );
  });
});

describe('setThemeTokens', () => {
  it('updates existing tokens in place and appends new ones', async () => {
    const out = await setThemeTokens(THEME, {
      tokens: { color: { primary: '#ff0000', accent: '#00ff00' }, radius: { md: '1rem' } },
    });
    expect(out).toBe(`@theme {
  --color-primary: #ff0000;
  --color-primary-foreground: #fff;
  --radius-md: 1rem;
  --color-accent: #00ff00;
}
`);
  });

  it('maps camelCase names to the kebab-case variable', async () => {
    const out = await setThemeTokens(THEME, {
      tokens: { color: { primaryForeground: '#000' } },
    });
    expect(out).toBe(
      THEME.replace('--color-primary-foreground: #fff', '--color-primary-foreground: #000'),
    );
  });

  it('adds a theme block when there is none and leaves other rules alone', async () => {
    const css = `.x {\n  color: red;\n}\n`;
    const out = await setThemeTokens(css, { tokens: { color: { primary: '#000' } } });
    expect(out).toBe(`.x {\n  color: red;\n}\n\n@theme {\n  --color-primary: #000;\n}\n`);
  });

  it('rejects values that could break out of the declaration', async () => {
    for (const v of ['red; } body { x: y', 'a /* b', "'open", 'a\nb']) {
      expect(await code(setThemeTokens(THEME, { tokens: { color: { primary: v } } }))).toBe(
        'invalid_args',
      );
    }
    expect(await code(setThemeTokens(THEME, { tokens: { 'Bad Name': { a: '#000' } } }))).toBe(
      'invalid_args',
    );
  });
});

// Not Prettier output: every byte outside the edited node must survive each operation.
const HAND = `import {Features,Footer,Hero} from "@page-flow/lp-kit"
import {Faq} from './sections/custom/Faq'
const   x = {a:1}  // keep me

export default function App() {
  return (
    <>
      <Hero headline="Spring"   ctaLabel={'Shop now'} />
      {/* note */}
      <Features
          columns={3}
      />
      <Footer/>
      <Faq title={x.a ? "a" : "b"}/>
    </>
  );
}
`;

const HERO = `      <Hero headline="Spring"   ctaLabel={'Shop now'} />\n`;
const NOTE = `      {/* note */}\n`;
const FEATURES = `      <Features\n          columns={3}\n      />\n`;
const FOOTER = `      <Footer/>\n`;
const KIT_IMPORT = `import {Features,Footer,Hero} from "@page-flow/lp-kit"`;

function expectValidTsx(out: string) {
  expect(() =>
    babelParse(out, { sourceType: 'module', plugins: ['jsx', 'typescript'] }),
  ).not.toThrow();
}

describe('hand-formatted input', () => {
  it('updateProps rewrites only the edited element', async () => {
    const one = await updateProps(HAND, {
      index: 0,
      component: 'Hero',
      set: { headline: 'Summer' },
    });
    expect(one).toBe(
      HAND.replace(HERO, `      <Hero headline={'Summer'} ctaLabel={'Shop now'} />\n`),
    );
    expectValidTsx(one);
    const multi = await updateProps(HAND, { index: 1, component: 'Features', set: { columns: 2 } });
    expect(multi).toBe(HAND.replace(FEATURES, `      <Features columns={2} />\n`));
    expectValidTsx(multi);
    const long = 'A much longer headline that no longer fits on the line with its other props';
    const wrapped = await updateProps(HAND, {
      index: 0,
      component: 'Hero',
      set: { headline: long },
    });
    expect(wrapped).toBe(
      HAND.replace(
        HERO,
        `      <Hero\n        headline={'${long}'}\n        ctaLabel={'Shop now'}\n      />\n`,
      ),
    );
  });

  it('addSection adds one element and one import specifier', async () => {
    const out = await addSection(HAND, { index: 1, component: 'Cta', props: { label: 'Go' } });
    expect(out).toBe(
      HAND.replace(
        KIT_IMPORT,
        `import { Cta, Features, Footer, Hero } from '@page-flow/lp-kit';`,
      ).replace(FEATURES, `      <Cta label={'Go'} />\n${FEATURES}`),
    );
    expectValidTsx(out);
    const custom = await addSection(HAND, {
      component: 'Pricing',
      props: {},
      from: './sections/custom/Pricing',
    });
    expect(custom).toBe(
      HAND.replace(
        `'./sections/custom/Faq'\n`,
        `'./sections/custom/Faq'\nimport { Pricing } from './sections/custom/Pricing';\n`,
      ).replace(`"b"}/>\n`, `"b"}/>\n      <Pricing />\n`),
    );
    expectValidTsx(custom);
  });

  it('removeSection removes one element and one import specifier', async () => {
    const out = await removeSection(HAND, { index: 2, component: 'Footer' });
    expect(out).toBe(
      HAND.replace(KIT_IMPORT, `import { Features, Hero } from '@page-flow/lp-kit';`).replace(
        FOOTER,
        '',
      ),
    );
    expectValidTsx(out);
  });

  it('moveSection moves elements through the existing slots and nothing else', async () => {
    const out = await moveSection(HAND, { index: 2, component: 'Footer', to: 0 });
    expect(out).toBe(
      HAND.replace(HERO + NOTE + FEATURES + FOOTER, FOOTER + NOTE + HERO + FEATURES),
    );
    expectValidTsx(out);
  });

  it('setThemeTokens touches only the declarations it sets', async () => {
    const css = `/* brand */\n.x{color:red}\n@theme {\n    --color-primary:#0a84ff;\n    --radius-md: 0.5rem;\n}\n`;
    const out = await setThemeTokens(css, {
      tokens: { color: { primary: '#f00', accent: '#0f0' } },
    });
    expect(out).toBe(
      `/* brand */\n.x{color:red}\n@theme {\n    --color-primary: #f00;\n    --radius-md: 0.5rem;\n    --color-accent: #0f0;\n}\n`,
    );
  });
});

describe('sectionProps', () => {
  it('reads literal props as JSON and returns null when a prop is an expression', () => {
    expect(sectionProps(APP, { index: 0, component: 'Hero' })).toEqual({
      headline: 'Spring sale',
      ctaLabel: 'Shop now',
      showBadge: true,
    });
    expect(sectionProps(APP, { index: 1, component: 'Features' })).toEqual({
      columns: 3,
      items: [{ title: 'Fast', body: 'Ships in a day' }],
      meta: { a: null },
    });
    expect(sectionProps(APP, { index: 2, component: 'Faq' })).toBeNull();
    expect(() => sectionProps(APP, { index: 0, component: 'Footer' })).toThrow(AstEditError);
  });
});
