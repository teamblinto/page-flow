// P10.3: the edit run offers exactly 13 tools, none of them a shell or network tool.
import type { Db } from '@page-flow/db';
import { tool } from 'ai';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { ToolState } from './tools.js';

vi.mock('../env.js', () => ({ env: {} }));

const state = (): ToolState => ({
  changed: new Map(),
  finished: false,
  summary: '',
  codeEdits: 0,
  checkedEdits: 0,
});
const opts = () => ({
  db: {} as Db,
  root: '/nonexistent',
  emit: vi.fn(),
  state: state(),
  project: { id: '00000000-0000-4000-8000-000000000001', kitVersion: '1.0.0' },
  check: vi.fn(),
});

describe('edit toolset (P10.3)', () => {
  it('is exactly the 13 documented tools', async () => {
    const { editTools, EDIT_TOOL_NAMES } = await import('./loop.js');
    const names = Object.keys(editTools(opts())).sort();
    expect(names).toEqual([
      'add_section',
      'create_file',
      'edit_file',
      'finish',
      'get_catalog',
      'get_component',
      'list_assets',
      'move_section',
      'read_file',
      'remove_section',
      'run_checks',
      'set_theme_tokens',
      'update_props',
    ]);
    expect([...EDIT_TOOL_NAMES]).toEqual(names);
    for (const n of names)
      expect(n).not.toMatch(/shell|exec|bash|spawn|command|fetch|http|url|net|curl|eval/);
  });

  it('run_checks takes no input, so the model cannot choose what runs', async () => {
    const { editTools } = await import('./loop.js');
    const schema = editTools(opts()).run_checks!.inputSchema as z.ZodType;
    expect(z.toJSONSchema(schema)).toMatchObject({ type: 'object', properties: {} });
  });

  it('refuses to build a toolset that gained a tool', async () => {
    vi.resetModules();
    vi.doMock('./read-tools.js', async (orig) => {
      const real = await orig<typeof import('./read-tools.js')>();
      return {
        createReadTools: (o: Parameters<typeof real.createReadTools>[0]) => ({
          ...real.createReadTools(o),
          fetch_url: tool({ inputSchema: z.object({ url: z.string() }), execute: async () => '' }),
        }),
      };
    });
    const { editTools } = await import('./loop.js');
    expect(() => editTools(opts())).toThrow(/edit toolset changed/);
    vi.doUnmock('./read-tools.js');
  });
});
