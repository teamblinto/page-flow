import { tool, type ToolSet } from 'ai';
import { z } from 'zod';
import type { RunEvent } from '@page-flow/shared';

export type CheckResult = { ok: boolean; errors: string[] };

/** `run_checks` takes no input, so the model can trigger the checks but never choose what runs. */
export function createCheckTool(opts: {
  check: () => Promise<CheckResult>;
  emit: (e: RunEvent) => Promise<unknown>;
}): ToolSet {
  return {
    run_checks: tool({
      description:
        'Type-check and lint the project (tsc and ESLint). Returns ok and a list of errors as file:line:col messages.',
      inputSchema: z.object({}).strict(),
      execute: async () => {
        const result = await opts.check();
        await opts.emit({ type: 'check_result', ...result });
        return result;
      },
    }),
  };
}
