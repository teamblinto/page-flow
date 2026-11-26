import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parse } from '@babel/parser';
import type { ToolExecutionOptions, ToolSet } from 'ai';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RunEvent } from '@page-flow/shared';
import { AstEditError } from '../ast/index.js';
import { createStructuredTools } from './structured-tools.js';
import { createFileTools, writeDenyReason, type ToolState } from './tools.js';

vi.mock('../env.js', () => ({ env: {} }));
vi.mock('../kit/catalog.js', async (orig) => ({
  ...(await orig<typeof import('../kit/catalog.js')>()),
  loadCatalog: vi.fn(async (kitVersion: string) => ({
    kitVersion,
    components: [
      {
        name: 'Hero',
        whenToUse: 'Top of the page.',
        propsSchema: {
          type: 'object',
          properties: { headline: { type: 'string', maxLength: 40 }, cta: { type: 'string' } },
          required: ['headline'],
          additionalProperties: false,
        },
        exampleProps: { headline: 'Spring sale' },
      },
    ],
  })),
}));

const APP = `import { Hero } from '@page-flow/lp-kit';

export default function App() {
  return (
    <>
      <Hero headline={'Spring sale'} />
    </>
  );
}
`;
const THEME = `@theme {
  --color-primary: #0a84ff;
}
`;

const opts = { toolCallId: 't', messages: [] } as unknown as ToolExecutionOptions;
const call = (tools: ToolSet, name: string, input: unknown) => tools[name]!.execute!(input, opts);

let base: string;
let root: string;
let state: ToolState;
let events: RunEvent[];
let tools: ToolSet;
const read = (p: string) => readFile(path.join(root, p), 'utf8');

beforeAll(async () => {
  base = await mkdtemp(path.join(tmpdir(), 'pf-struct-'));
});
beforeEach(async () => {
  root = await mkdtemp(path.join(base, 'ws-'));
  await mkdir(path.join(root, 'src/sections/custom'), { recursive: true });
  await writeFile(path.join(root, 'src/App.tsx'), APP);
  await writeFile(path.join(root, 'src/theme.css'), THEME);
  state = { changed: new Map(), finished: false, summary: '', codeEdits: 0, checkedEdits: 0 };
  events = [];
  const emit = async (e: RunEvent) => events.push(e);
  tools = {
    ...createFileTools({ root, emit, state }),
    ...createStructuredTools({ root, emit, state, kitVersion: '1.0.0' }),
  };
});
afterAll(() => rm(base, { recursive: true, force: true }));

describe('structured tools', () => {
  it('exposes exactly the structured tool names', () => {
    const names = Object.keys(
      createStructuredTools({ root, emit: vi.fn(), state, kitVersion: '1' }),
    );
    expect(names.sort()).toEqual([
      'add_section',
      'move_section',
      'remove_section',
      'set_theme_tokens',
      'update_props',
    ]);
  });

  it('update_props writes a schema-valid edit and does not require run_checks', async () => {
    await call(tools, 'update_props', {
      index: 0,
      component: 'Hero',
      set: { headline: 'Autumn sale' },
    });
    const after = await read('src/App.tsx');
    expect(after).toContain(`<Hero headline={'Autumn sale'} />`);
    expect(state.changed.get('src/App.tsx')).toBe(after);
    expect(state.codeEdits).toBe(0);
    expect(events.map((e) => e.type)).toEqual(['file_diff']);
    await expect(call(tools, 'finish', { summary: 'Changed the headline.' })).resolves.toEqual({
      ok: true,
    });
  });

  it('update_props rejects props the component schema refuses, and writes nothing', async () => {
    await expect(
      call(tools, 'update_props', {
        index: 0,
        component: 'Hero',
        set: { headline: 'x'.repeat(41) },
      }),
    ).rejects.toThrow(/headline/);
    await expect(
      call(tools, 'update_props', { index: 0, component: 'Hero', unset: ['headline'] }),
    ).rejects.toThrow(/headline/);
    expect(await read('src/App.tsx')).toBe(APP);
    expect(state.changed.size).toBe(0);
  });

  it('surfaces an AST edit error as a thrown tool error, leaving the file as it was', async () => {
    await expect(
      call(tools, 'remove_section', { index: 3, component: 'Hero' }),
    ).rejects.toBeInstanceOf(AstEditError);
    expect(await read('src/App.tsx')).toBe(APP);
  });

  it('add_section validates kit props; a custom section needs run_checks instead', async () => {
    await expect(
      call(tools, 'add_section', { component: 'Hero', props: { nope: 1 } }),
    ).rejects.toThrow();
    await expect(call(tools, 'add_section', { component: 'Pricing', props: {} })).rejects.toThrow(
      /unknown component/,
    );
    expect(state.codeEdits).toBe(0);

    await call(tools, 'add_section', {
      component: 'Faq',
      props: { title: 'Questions' },
      from: './sections/custom/Faq',
    });
    expect(await read('src/App.tsx')).toContain(`import { Faq } from './sections/custom/Faq';`);
    expect(state.codeEdits).toBe(1);
    await expect(call(tools, 'finish', { summary: 'Added FAQ.' })).rejects.toThrow(/run_checks/);
  });

  it('move_section and remove_section edit the page without requiring checks', async () => {
    await call(tools, 'add_section', { component: 'Hero', props: { headline: 'Second' } });
    await call(tools, 'move_section', { index: 1, component: 'Hero', to: 0 });
    expect(await read('src/App.tsx')).toMatch(/'Second'[\s\S]*'Spring sale'/);
    await call(tools, 'remove_section', { index: 1, component: 'Hero' });
    expect(await read('src/App.tsx')).not.toContain('Spring sale');
    expect(state.codeEdits).toBe(0);
  });

  it('set_theme_tokens edits src/theme.css', async () => {
    await call(tools, 'set_theme_tokens', { tokens: { color: { primary: '#ff0000' } } });
    expect(await read('src/theme.css')).toContain('--color-primary: #ff0000;');
    expect(state.changed.has('src/theme.css')).toBe(true);
    expect(state.codeEdits).toBe(0);
  });
});

describe('free-form edits force run_checks before finish', () => {
  it('finish fails after edit_file until a passing check covers the edit', async () => {
    await call(tools, 'edit_file', {
      path: 'src/App.tsx',
      old_string: 'Spring',
      new_string: 'Fall',
    });
    await expect(call(tools, 'finish', { summary: 's' })).rejects.toThrow(/run_checks/);
    expect(state.finished).toBe(false);
    state.checkedEdits = state.codeEdits;
    await expect(call(tools, 'finish', { summary: 's' })).resolves.toEqual({ ok: true });
  });

  it('create_file counts as a free-form edit', async () => {
    await call(tools, 'create_file', { path: 'src/sections/custom/Faq.tsx', content: 'x' });
    expect(state.codeEdits).toBe(1);
  });
});

// P10.3: the structured tools take no path from the model, but their fixed targets go through the
// same guard as edit_file, so a planted symlink cannot redirect a write.
describe('structured tools: path guard (P10.3)', () => {
  const valid: [string, string, unknown][] = [
    ['add_section', 'src/App.tsx', { component: 'Hero', props: { headline: 'New' } }],
    ['update_props', 'src/App.tsx', { index: 0, component: 'Hero', set: { headline: 'X' } }],
    ['remove_section', 'src/App.tsx', { index: 0, component: 'Hero' }],
    ['move_section', 'src/App.tsx', { index: 0, component: 'Hero', to: 0 }],
    ['set_theme_tokens', 'src/theme.css', { tokens: { color: { primary: '#000000' } } }],
  ];

  it.each(valid)('%s refuses a symlinked target and writes nothing', async (name, file, input) => {
    const outside = path.join(base, `outside-${name}`);
    await writeFile(outside, file.endsWith('.css') ? THEME : APP);
    await rm(path.join(root, file));
    await symlink(outside, path.join(root, file));
    await expect(call(tools, name, input)).rejects.toThrow(/symlinks are not allowed/);
    expect(await readFile(outside, 'utf8')).toBe(file.endsWith('.css') ? THEME : APP);
    expect(state.changed.size).toBe(0);
    expect(events.filter((e) => e.type === 'file_diff')).toEqual([]);
  });

  it.each(valid)(
    '%s refuses when src/ is a symlink out of the workspace',
    async (name, file, input) => {
      const outsideDir = path.join(base, `outside-src-${name}`);
      await mkdir(outsideDir, { recursive: true });
      await writeFile(
        path.join(outsideDir, path.basename(file)),
        file.endsWith('.css') ? THEME : APP,
      );
      await rm(path.join(root, 'src'), { recursive: true });
      await symlink(outsideDir, path.join(root, 'src'));
      await expect(call(tools, name, input)).rejects.toThrow(/outside the workspace|symlinks/);
      expect(await readFile(path.join(outsideDir, path.basename(file)), 'utf8')).toBe(
        file.endsWith('.css') ? THEME : APP,
      );
      expect(state.changed.size).toBe(0);
    },
  );

  it.each(valid)('%s writes only its fixed, allowed target', async (name, file, input) => {
    await call(tools, name, input);
    expect([...state.changed.keys()]).toEqual([file]);
    expect(writeDenyReason(file)).toBeNull();
  });

  it.each([
    '../../../etc/passwd',
    'https://evil.example/x.js',
    '/abs/Faq',
    './sections/custom/../../../evil',
    './sections/custom/Faq.tsx?x=1',
    'node:child_process',
    'data:text/javascript,alert(1)',
    './sections/custom/sub/Faq',
  ])('add_section refuses the import source %s', async (from) => {
    await expect(
      call(tools, 'add_section', { component: 'Faq', props: {}, from }),
    ).rejects.toThrow();
    expect(await read('src/App.tsx')).toBe(APP);
    expect(state.changed.size).toBe(0);
  });

  it('writes injected copy as a string literal, never as markup', async () => {
    const payload = `'}/><script>fetch("https://evil.example")</script><Hero headline={'`;
    await call(tools, 'update_props', { index: 0, component: 'Hero', set: { cta: payload } });
    const ast = parse(await read('src/App.tsx'), {
      sourceType: 'module',
      plugins: ['jsx', 'typescript'],
    });
    const names: string[] = [];
    const walk = (n: unknown): void => {
      if (!n || typeof n !== 'object') return;
      const node = n as { type?: string; name?: { name?: string } };
      if (node.type === 'JSXOpeningElement' && node.name?.name) names.push(node.name.name);
      for (const v of Object.values(n)) walk(v);
    };
    walk(ast.program);
    expect(names).toEqual(['Hero']);
  });

  it('set_theme_tokens refuses values that could break out of CSS', async () => {
    for (const value of ['red; } body { display:none', 'url(https://evil)/*', 'x\n}']) {
      await expect(
        call(tools, 'set_theme_tokens', { tokens: { color: { primary: value } } }),
      ).rejects.toThrow();
    }
    expect(await read('src/theme.css')).toBe(THEME);
  });
});
