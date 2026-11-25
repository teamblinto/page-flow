import { parse as babelParse, type ParserOptions } from '@babel/parser';
import { format } from 'prettier';
import * as recast from 'recast';
import { z } from 'zod';

/**
 * Structured edits of the generated page (`src/App.tsx`) and theme (`src/theme.css`), shared by the
 * agent tools and the visual editor. A section is a JSX element directly inside the fragment that
 * `App` returns, addressed by its position among sections plus its component name, so an edit made
 * against a stale view of the file fails instead of hitting the wrong element.
 */

export type AstEditErrorCode =
  'invalid_args' | 'target_not_found' | 'not_editable' | 'unsupported_shape' | 'invalid_output';

export class AstEditError extends Error {
  constructor(
    readonly code: AstEditErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'AstEditError';
  }
}

const KIT_PACKAGE = '@page-flow/lp-kit';
// Same identifier rules as the generate renderer (D7); a lowercase tag would be an HTML element.
const COMPONENT_RE = /^[A-Z][A-Za-z0-9_$]*$/;
const PROP_RE = /^[A-Za-z_$][\w$-]*$/;
const CSS_NAME_RE = /^[a-z][a-z0-9-]*$/;
const CSS_VALUE_BAD = /[;{}<\n\r\\]|\/\*|\*\//;
const oddQuotes = (v: string) =>
  (v.split('"').length - 1) % 2 === 1 || (v.split("'").length - 1) % 2 === 1;
const prettierOptions = { singleQuote: true, printWidth: 100 } as const;

function hasProtoKey(v: unknown): boolean {
  if (typeof v !== 'object' || v === null) return false;
  return Object.entries(v).some(([k, child]) => k === '__proto__' || hasProtoKey(child));
}

// D7: props are JSON literals only, so every prop stays editable here.
const propsSchema = z.record(z.string().regex(PROP_RE), z.json());
const component = z
  .string()
  .regex(COMPONENT_RE)
  .refine((c) => c !== 'App', 'App is the page');
const index = z.number().int().min(0);
const target = { index, component };

export const addSectionArgs = z.object({
  component,
  props: propsSchema,
  /** Position among sections; default appends. */
  index: index.optional(),
  /** Import source for a component not yet imported: the kit, or a custom section file. */
  from: z
    .string()
    .refine((f) => f === KIT_PACKAGE || /^\.\/sections\/custom\/[A-Za-z0-9_-]+$/.test(f))
    .default(KIT_PACKAGE),
});
export const updatePropsArgs = z.object({
  ...target,
  set: propsSchema.default({}),
  unset: z.array(z.string().regex(PROP_RE)).default([]),
});
export const removeSectionArgs = z.object(target);
export const moveSectionArgs = z.object({ ...target, to: index });
const cssName = z
  .string()
  .transform((s) => s.replace(/([a-z0-9])([A-Z])/g, '$1-$2').toLowerCase())
  .pipe(z.string().regex(CSS_NAME_RE));
export const setThemeTokensArgs = z.object({
  /** `{ group: { token: value } }`, written as `--group-token: value` (same naming as generate). */
  tokens: z.record(
    cssName,
    z.record(
      cssName,
      z
        .string()
        .min(1)
        .refine((v) => !CSS_VALUE_BAD.test(v) && !oddQuotes(v), 'unsafe CSS value'),
    ),
  ),
});

export type AddSectionArgs = z.input<typeof addSectionArgs>;
export type UpdatePropsArgs = z.input<typeof updatePropsArgs>;
export type RemoveSectionArgs = z.input<typeof removeSectionArgs>;
export type MoveSectionArgs = z.input<typeof moveSectionArgs>;
export type SetThemeTokensArgs = z.input<typeof setThemeTokensArgs>;

function parseArgs<T extends z.ZodType>(schema: T, args: unknown): z.output<T> {
  // Checked on the raw input: Zod's copy would already have turned the key into a prototype.
  if (hasProtoKey(args)) throw new AstEditError('invalid_args', '__proto__ keys are not allowed');
  const r = schema.safeParse(args);
  if (!r.success) throw new AstEditError('invalid_args', z.prettifyError(r.error));
  return r.data;
}

const n = recast.types.namedTypes;
type Node = recast.types.namedTypes.Node;
type JSXElement = recast.types.namedTypes.JSXElement;
type ImportDeclaration = recast.types.namedTypes.ImportDeclaration;
type Program = recast.types.namedTypes.Program;
type Statement = Program['body'][number];

const babelOptions: ParserOptions = { sourceType: 'module', plugins: ['jsx', 'typescript'] };
const parser = { parse: (source: string) => babelParse(source, { ...babelOptions, tokens: true }) };

function parseTsx(source: string): Program {
  try {
    return (recast.parse(source, { parser }) as recast.types.namedTypes.File).program;
  } catch (e) {
    throw new AstEditError('unsupported_shape', `source does not parse: ${(e as Error).message}`);
  }
}

/** The fragment `App` returns and its section slots (indexes into `children`). */
function sections(program: Program) {
  for (const stmt of program.body) {
    if (!n.ExportDefaultDeclaration.check(stmt)) continue;
    const fn = stmt.declaration;
    if (!n.FunctionDeclaration.check(fn)) break;
    for (const s of fn.body.body) {
      if (n.ReturnStatement.check(s) && n.JSXFragment.check(s.argument)) {
        const fragment = s.argument;
        const children = fragment.children ?? [];
        fragment.children = children;
        const slots = children.flatMap((c, i) => (n.JSXElement.check(c) ? [i] : []));
        return { fragment, children, slots };
      }
    }
  }
  throw new AstEditError(
    'unsupported_shape',
    'expected `export default function App()` returning a fragment of sections',
  );
}

function nameOf(el: JSXElement): string | null {
  const name = el.openingElement.name;
  return n.JSXIdentifier.check(name) ? name.name : null;
}

function findSection(program: Program, t: { index: number; component: string }) {
  const s = sections(program);
  const slot = s.slots[t.index];
  const el = slot === undefined ? undefined : s.children[slot];
  if (!n.JSXElement.check(el) || nameOf(el) !== t.component) {
    throw new AstEditError(
      'target_not_found',
      `section ${t.index} is not <${t.component}> (the page has ${s.slots.length} sections)`,
    );
  }
  return { ...s, slot: slot!, el };
}

function snippet(code: string): Statement {
  let stmt: Statement | undefined;
  try {
    stmt = parseTsx(code).body[0];
  } catch {
    stmt = undefined;
  }
  if (!stmt) throw new AstEditError('invalid_output', 'generated snippet does not parse');
  return stmt;
}

/** A node from a fresh snippet, so recast prints it from that snippet's text. */
function snippetElement(code: string): JSXElement {
  const stmt = snippet(code);
  if (!n.ExpressionStatement.check(stmt) || !n.JSXElement.check(stmt.expression)) {
    throw new AstEditError('invalid_output', 'generated snippet is not a JSX element');
  }
  return stmt.expression;
}

const attrsSource = (props: Record<string, unknown>) =>
  Object.entries(props)
    .map(([k, v]) => ` ${k}={${JSON.stringify(v)}}`)
    .join('');

/** True when the value is a literal the edit tools can rewrite (D7 shape). */
function isLiteral(node: Node | null | undefined): boolean {
  if (node == null) return true; // `<X flag />`
  if (
    n.StringLiteral.check(node) ||
    n.NumericLiteral.check(node) ||
    n.BooleanLiteral.check(node) ||
    n.NullLiteral.check(node)
  )
    return true;
  if (n.JSXExpressionContainer.check(node)) return isLiteral(node.expression);
  if (n.TemplateLiteral.check(node)) return node.expressions.length === 0;
  if (n.UnaryExpression.check(node)) return node.operator === '-' && isLiteral(node.argument);
  if (n.ArrayExpression.check(node)) return node.elements.every((e) => e !== null && isLiteral(e));
  if (n.ObjectExpression.check(node)) {
    return node.properties.every(
      (p) =>
        n.ObjectProperty.check(p) &&
        !p.computed &&
        (n.Identifier.check(p.key) || n.StringLiteral.check(p.key)) &&
        isLiteral(p.value),
    );
  }
  return false;
}

/** The JSON value of a node `isLiteral` accepts. */
function literalValue(node: Node | null | undefined): unknown {
  if (node == null) return true;
  if (n.NullLiteral.check(node)) return null;
  if (n.StringLiteral.check(node) || n.NumericLiteral.check(node) || n.BooleanLiteral.check(node))
    return node.value;
  if (n.JSXExpressionContainer.check(node)) return literalValue(node.expression as Node);
  if (n.TemplateLiteral.check(node)) return node.quasis[0]?.value.cooked ?? '';
  if (n.UnaryExpression.check(node)) return -(literalValue(node.argument) as number);
  if (n.ArrayExpression.check(node)) return node.elements.map((e) => literalValue(e as Node));
  if (n.ObjectExpression.check(node)) {
    return Object.fromEntries(
      node.properties.map((p) => {
        const { key, value } = p as recast.types.namedTypes.ObjectProperty;
        return [
          n.Identifier.check(key) ? key.name : (key as { value: string }).value,
          literalValue(value),
        ];
      }),
    );
  }
  throw new AstEditError('not_editable', 'value is not a literal');
}

export const sectionCount = (source: string): number => sections(parseTsx(source)).slots.length;

/**
 * The props of a section as JSON, for schema validation after an edit; null when a prop is an
 * expression or spread, which only the type checker can judge.
 */
export function sectionProps(
  source: string,
  t: { index: number; component: string },
): Record<string, unknown> | null {
  const { el } = findSection(parseTsx(source), t);
  const props: Record<string, unknown> = {};
  for (const a of el.openingElement.attributes ?? []) {
    if (!n.JSXAttribute.check(a) || !n.JSXIdentifier.check(a.name) || !isLiteral(a.value))
      return null;
    props[a.name.name] = literalValue(a.value);
  }
  return props;
}

function importedNames(program: Program): Set<string> {
  const names = new Set<string>();
  for (const stmt of program.body) {
    if (!n.ImportDeclaration.check(stmt)) continue;
    for (const spec of stmt.specifiers ?? []) {
      if (spec.local?.name) names.add(String(spec.local.name));
    }
  }
  return names;
}

/**
 * Adds `name` to an existing import from `from` and returns that import; `true` when the name is
 * already imported, `false` when a new declaration is needed.
 */
function addImport(program: Program, name: string, from: string): ImportDeclaration | boolean {
  if (importedNames(program).has(name)) return true;
  const decl = program.body.find(
    (s): s is ImportDeclaration =>
      n.ImportDeclaration.check(s) && s.source.value === from && s.importKind !== 'type',
  );
  if (!decl) return false;
  const specs = decl.specifiers ?? [];
  // Keep specifiers sorted like the renderer emits them.
  const at = specs.findIndex(
    (s) => n.ImportSpecifier.check(s) && String(s.local?.name ?? '') > name,
  );
  specs.splice(
    at === -1 ? specs.length : at,
    0,
    recast.types.builders.importSpecifier(recast.types.builders.identifier(name)),
  );
  decl.specifiers = specs;
  return decl;
}

/** Drops the import of a component no longer rendered anywhere; returns the import it shortened. */
function pruneImport(program: Program, name: string): ImportDeclaration | undefined {
  let used = false;
  recast.visit(program, {
    visitJSXIdentifier(path) {
      if (path.value.name === name) used = true;
      return false;
    },
  });
  if (used) return undefined;
  let changed: ImportDeclaration | undefined;
  program.body = program.body.filter((stmt) => {
    if (!n.ImportDeclaration.check(stmt) || !stmt.specifiers?.length) return true;
    const before = stmt.specifiers.length;
    stmt.specifiers = stmt.specifiers.filter(
      (s) => !(n.ImportSpecifier.check(s) && s.local?.name === name),
    );
    if (stmt.specifiers.length === before) return true;
    if (stmt.specifiers.length === 0) return false;
    changed = stmt;
    return true;
  });
  return changed;
}

// Inserted as text: recast surrounds a new statement with blank lines.
function insertImportText(code: string, name: string, from: string): string {
  const last = babelParse(code, babelOptions).program.body.findLast(
    (s) => s.type === 'ImportDeclaration',
  );
  const line = `import { ${name} } from '${from}';`;
  return last?.end != null
    ? `${code.slice(0, last.end)}\n${line}${code.slice(last.end)}`
    : `${line}\n\n${code}`;
}

/**
 * Prettier formats only the new or edited node; recast then reprints the file from the original
 * text everywhere else, so hand formatting outside the edit survives byte for byte.
 */
async function formatSnippet(code: string, column: number): Promise<string> {
  try {
    const out = await format(`${code};`, {
      ...prettierOptions,
      parser: 'typescript',
      printWidth: Math.max(40, prettierOptions.printWidth - column),
    });
    return out.replace(/;\n$/, '');
  } catch (e) {
    throw new AstEditError(
      'invalid_output',
      `edited node does not format: ${(e as Error).message}`,
    );
  }
}

async function formattedElement(el: JSXElement, column: number): Promise<JSXElement> {
  return snippetElement(await formatSnippet(recast.print(el).code, column));
}

async function reformatImport(program: Program, decl: ImportDeclaration): Promise<void> {
  const code = await formatSnippet(recast.print(decl).code.replace(/;$/, ''), 0);
  program.body[program.body.indexOf(decl)] = snippet(`${code};`);
}

/** Prints the edited file; the parse check is what guarantees no edit outputs broken code. */
function finish(
  source: string,
  program: Program,
  after: (code: string) => string = (c) => c,
): string {
  let code = after(recast.print(program, { lineTerminator: '\n' }).code);
  // recast drops the file's final newline when it reprints the program.
  if (source.endsWith('\n') && !code.endsWith('\n')) code += '\n';
  try {
    babelParse(code, babelOptions);
  } catch (e) {
    throw new AstEditError('invalid_output', `edit produced invalid code: ${(e as Error).message}`);
  }
  return code;
}

const column = (node: Node | undefined) => node?.loc?.start.column ?? 0;
const isBlankText = (c: unknown) => n.JSXText.check(c) && c.value.trim() === '';
const text = (value: string) => recast.types.builders.jsxText(value);

export async function addSection(source: string, args: AddSectionArgs): Promise<string> {
  const a = parseArgs(addSectionArgs, args);
  const program = parseTsx(source);
  const { fragment, children, slots } = sections(program);
  const at = a.index ?? slots.length;
  if (at > slots.length) {
    throw new AstEditError(
      'target_not_found',
      `index ${at} is past the end (the page has ${slots.length} sections)`,
    );
  }
  const ref = slots.length ? children[slots[Math.min(at, slots.length - 1)]!] : undefined;
  const col = ref ? column(ref) : column(fragment) + 2;
  const el = await formattedElement(
    snippetElement(`<${a.component}${attrsSource(a.props)} />`),
    col,
  );
  const nl = text(`\n${' '.repeat(col)}`);
  // Before the section now at `at`, else after the last one, one section per line.
  if (at < slots.length) children.splice(slots[at]!, 0, el, nl);
  else children.splice(slots.length ? slots[slots.length - 1]! + 1 : 0, 0, nl, el);
  const imported = addImport(program, a.component, a.from);
  if (typeof imported !== 'boolean') await reformatImport(program, imported);
  return finish(source, program, (code) =>
    imported === false ? insertImportText(code, a.component, a.from) : code,
  );
}

export async function updateProps(source: string, args: UpdatePropsArgs): Promise<string> {
  const a = parseArgs(updatePropsArgs, args);
  const program = parseTsx(source);
  const { children, slot, el } = findSection(program, a);
  const attrs = el.openingElement.attributes ?? [];
  if (attrs.some((x) => n.JSXSpreadAttribute.check(x))) {
    throw new AstEditError('not_editable', `<${a.component}> spreads props from an expression`);
  }
  const named = attrs.filter((x) => n.JSXAttribute.check(x));
  const editable = (k: string) => {
    const i = named.findIndex((x) => x.name.name === k);
    if (i !== -1 && !isLiteral(named[i]!.value)) {
      throw new AstEditError('not_editable', `prop ${k} of <${a.component}> is an expression`);
    }
    return i;
  };
  for (const k of a.unset) {
    const i = editable(k);
    if (i === -1) throw new AstEditError('target_not_found', `<${a.component}> has no prop ${k}`);
    named.splice(i, 1);
  }
  const fresh = snippetElement(`<X${attrsSource(a.set)} />`).openingElement.attributes ?? [];
  Object.keys(a.set).forEach((k, j) => {
    const i = editable(k);
    if (i === -1) named.push(fresh[j] as (typeof named)[number]);
    else named[i] = fresh[j] as (typeof named)[number];
  });
  el.openingElement.attributes = named;
  children[slot] = await formattedElement(el, column(el));
  return finish(source, program);
}

export async function removeSection(source: string, args: RemoveSectionArgs): Promise<string> {
  const a = parseArgs(removeSectionArgs, args);
  const program = parseTsx(source);
  const { children, slot } = findSection(program, a);
  const from = slot > 0 && isBlankText(children[slot - 1]) ? slot - 1 : slot;
  children.splice(from, slot - from + 1);
  const shortened = pruneImport(program, a.component);
  if (shortened) await reformatImport(program, shortened);
  return finish(source, program);
}

export async function moveSection(source: string, args: MoveSectionArgs): Promise<string> {
  const a = parseArgs(moveSectionArgs, args);
  const program = parseTsx(source);
  const { children, slots, el } = findSection(program, a);
  if (a.to >= slots.length) {
    throw new AstEditError(
      'target_not_found',
      `destination ${a.to} is out of range (the page has ${slots.length} sections)`,
    );
  }
  // Reorder elements within the existing slots so the whitespace and comments between them stay put.
  const els = slots.map((i) => children[i]!);
  els.splice(a.index, 1);
  els.splice(a.to, 0, el);
  slots.forEach((i, j) => (children[i] = els[j]!));
  return finish(source, program);
}

const THEME_RE = /@theme\s*\{/;

export async function setThemeTokens(source: string, args: SetThemeTokensArgs): Promise<string> {
  const a = parseArgs(setThemeTokensArgs, args);
  const decls = Object.entries(a.tokens).flatMap(([g, tokens]) =>
    Object.entries(tokens).map(([t, value]) => ({
      key: `--${g}-${t}`,
      decl: `--${g}-${t}: ${value};`,
    })),
  );
  const open = THEME_RE.exec(source);
  let out: string;
  if (!open) {
    const sep = source === '' ? '' : source.endsWith('\n') ? '\n' : '\n\n';
    out = `${source}${sep}@theme {\n${decls.map((d) => `  ${d.decl}`).join('\n')}\n}\n`;
  } else {
    // shortcut: brace matching ignores braces inside CSS comments and strings, upgrade to a CSS parser if theme files start carrying them.
    const start = open.index + open[0].length;
    let depth = 1;
    let end = start;
    for (; end < source.length && depth > 0; end++) {
      if (source[end] === '{') depth++;
      else if (source[end] === '}') depth--;
    }
    if (depth !== 0) throw new AstEditError('unsupported_shape', 'unclosed @theme block');
    let body = source.slice(start, end - 1);
    const indent = /\n([ \t]+)--/.exec(body)?.[1] ?? '  ';
    const added: string[] = [];
    for (const { key, decl } of decls) {
      const re = new RegExp(`(^|[;{\\s])${key}\\s*:[^;}]*;?`);
      if (re.test(body)) body = body.replace(re, (_m, pre: string) => `${pre}${decl}`);
      else added.push(`${indent}${decl}`);
    }
    // New declarations go after the last one, before the whitespace that precedes `}`.
    if (added.length) {
      const tail = /\s*$/.exec(body)![0];
      body = `${body.slice(0, body.length - tail.length)}\n${added.join('\n')}${tail || '\n'}`;
    }
    out = source.slice(0, start) + body + source.slice(end - 1);
  }
  try {
    await format(out, { parser: 'css' }); // parse check only; the formatted result is not used
  } catch (e) {
    throw new AstEditError(
      'invalid_output',
      `theme edit produced invalid CSS: ${(e as Error).message}`,
    );
  }
  return out;
}
