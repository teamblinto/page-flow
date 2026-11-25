import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { ToolExecutionOptions, ToolSet } from 'ai';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RunEvent } from '@page-flow/shared';
import { AstEditError } from '../ast/index.js';
import { createStructuredTools } from './structured-tools.js';
import { createFileTools, type ToolState } from './tools.js';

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
