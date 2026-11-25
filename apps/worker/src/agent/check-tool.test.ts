import { describe, expect, it } from 'vitest';
import type { RunEvent } from '@page-flow/shared';
import { createCheckTool } from './check-tool.js';

describe('run_checks tool', () => {
  it('takes no input, emits check_result and returns the result', async () => {
    const events: RunEvent[] = [];
    const result = { ok: false, errors: ['src/App.tsx:1:14 TS2322: x'] };
    const tools = createCheckTool({ check: async () => result, emit: async (e) => events.push(e) });
    const t = tools.run_checks!;
    const schema = t.inputSchema as { safeParse: (v: unknown) => { success: boolean } };
    expect(schema.safeParse({}).success).toBe(true);
    // No command input: the agent cannot turn this into a shell.
    expect(schema.safeParse({ cmd: 'rm -rf /' }).success).toBe(false);
    const out: unknown = await t.execute!({}, { toolCallId: '1', messages: [] });
    expect(out).toEqual(result);
    expect(events).toEqual([{ type: 'check_result', ...result }]);
  });
});
