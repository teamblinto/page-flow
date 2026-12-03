import { format } from 'prettier';
import { z } from 'zod';
import { pageSpecSchema, type Catalog, type PageSpec } from '@page-flow/shared';

const KIT_PACKAGE = '@page-flow/lp-kit';
// Uppercase first letter: JSX treats a lowercase tag as an HTML element, not a component.
const COMPONENT_RE = /^[A-Z][A-Za-z0-9_$]*$/;
const PROP_RE = /^[A-Za-z_$][\w$-]*$/;
const CSS_NAME_RE = /^[a-z][a-z0-9-]*$/;
// D7: these would let a spec value close the declaration or block, open a comment or escape, and inject CSS.
const CSS_VALUE_BAD = /[;{}<\n\r\\]|\/\*|\*\//;
// An unbalanced quote would swallow the rest of the file into a string; balanced ones are font stacks.
const oddQuotes = (v: string) =>
  (v.split('"').length - 1) % 2 === 1 || (v.split("'").length - 1) % 2 === 1;

// A literal `__proto__` key sets the prototype instead of an own property once compiled.
function rejectProto(v: unknown, where: string): void {
  if (typeof v !== 'object' || v === null) return;
  for (const [k, child] of Object.entries(v)) {
    if (k === '__proto__') throw new Error(`${where}: __proto__ keys are not allowed`);
    rejectProto(child, where);
  }
}

const prettierOptions = { singleQuote: true, printWidth: 100 } as const;

const kebab = (s: string) => s.replace(/([a-z0-9])([A-Z])/g, '$1-$2').toLowerCase();

function cssName(raw: string, what: 'group' | 'token'): string {
  const name = kebab(raw);
  if (!CSS_NAME_RE.test(name)) throw new Error(`invalid theme ${what} name ${JSON.stringify(raw)}`);
  return name;
}

/** D7: only literals, so the P13 AST editor can edit every prop and copy cannot break out of JSX. */
function propValue(v: unknown): string {
  // JSON.stringify is a valid JS literal for strings, numbers, booleans, null, arrays and objects.
  return `{${JSON.stringify(v)}}`;
}

/** A custom section translated from a Figma import (D29g): placed after the kit section at `after` (null = first). */
export type CustomSectionFile = { index: number; after: number | null; code: string };
const customName = (index: number) => `CustomSection${index + 1}`;

function renderApp(spec: PageSpec, catalog: Catalog, custom: CustomSectionFile[]): string {
  const known = new Set(catalog.components.map((c) => c.name));
  const used = new Set<string>();
  const lines = spec.sections.map(({ component, props }, i) => {
    if (!known.has(component))
      throw new Error(`section ${i}: ${component} is not in the catalogue`);
    if (!COMPONENT_RE.test(component) || component === 'App') {
      throw new Error(`section ${i}: ${component} is not a usable component identifier`);
    }
    if (typeof props !== 'object' || props === null || Array.isArray(props)) {
      throw new Error(`section ${i}: props must be an object`);
    }
    used.add(component);
    rejectProto(props, `section ${i}`);
    const attrs = Object.entries(props).map(([k, v]) => {
      if (!PROP_RE.test(k)) throw new Error(`section ${i}: invalid prop name ${JSON.stringify(k)}`);
      return ` ${k}=${propValue(v)}`;
    });
    return `<${component}${attrs.join('')} />`;
  });
  const imports = [...used].sort();
  const at = (after: number | null) =>
    custom.filter((c) => c.after === after).map((c) => `<${customName(c.index)} />`);
  const body = [...at(null), ...lines.flatMap((l, i) => [l, ...at(i)])];
  return [
    // A Figma import whose sections are all custom has no kit section (D29g).
    ...(imports.length ? [`import { ${imports.join(', ')} } from '${KIT_PACKAGE}';`] : []),
    ...custom.map(
      (c) => `import { ${customName(c.index)} } from './sections/custom/${customName(c.index)}';`,
    ),
    '',
    'export default function App() {',
    `  return (<>${body.join('\n')}</>);`,
    '}',
    '',
  ].join('\n');
}

function renderTheme(theme: PageSpec['theme']): string {
  const decls: string[] = [];
  for (const [group, tokens] of Object.entries(theme)) {
    const g = cssName(group, 'group');
    for (const [token, { value }] of Object.entries(tokens)) {
      const t = cssName(token, 'token');
      if (CSS_VALUE_BAD.test(value) || oddQuotes(value)) {
        throw new Error(
          `invalid theme value for ${group}.${token}: contains ; { } < \\ /* */, a newline or an unbalanced quote`,
        );
      }
      decls.push(`--${g}-${t}: ${value};`);
    }
  }
  return `@theme {\n${decls.join('\n')}\n}\n`;
}

/**
 * The generated project files (project-relative paths): the page and its Tailwind theme.
 * Same spec and catalogue always give the same bytes (D7).
 */
export async function renderPage(
  spec: PageSpec,
  catalog: Catalog,
  custom: CustomSectionFile[] = [],
): Promise<Map<string, string>> {
  const parsed = pageSpecSchema.safeParse(spec);
  if (!parsed.success) throw new Error(`invalid page spec\n${z.prettifyError(parsed.error)}`);
  for (const c of custom)
    if (c.after !== null && (c.after < 0 || c.after >= parsed.data.sections.length))
      throw new Error(`custom section ${c.index}: no kit section ${c.after}`);
  const app = renderApp(parsed.data, catalog, custom);
  const theme = renderTheme(parsed.data.theme);
  return new Map([
    ['src/App.tsx', await format(app, { ...prettierOptions, parser: 'typescript' })],
    ['src/theme.css', await format(theme, { ...prettierOptions, parser: 'css' })],
    ...custom.map((c) => [`src/sections/custom/${customName(c.index)}.tsx`, c.code] as const),
  ]);
}
