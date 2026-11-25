// Second-provider smoke test (P9a.2, D13): one scripted tool-call round trip on OpenAI.
// Run: node --env-file=.env.example apps/worker/dist/smoke/provider-smoke.js
// (.env.example only fills the worker env the model module parses at import; real env vars win.)
import { pathToFileURL } from 'node:url';
import { generateText, isStepCount, tool, type LanguageModel } from 'ai';
import { z } from 'zod';

/** Asks the model to add two numbers with the `add` tool; throws unless it called the tool and answered. */
export async function smoke(model: LanguageModel): Promise<string> {
  let toolCalled = false;
  const result = await generateText({
    model,
    prompt: 'Use the add tool to add 2 and 3, then reply with the sum only.',
    tools: {
      add: tool({
        description: 'Add two numbers.',
        inputSchema: z.object({ a: z.number(), b: z.number() }),
        execute: async ({ a, b }) => {
          toolCalled = true;
          return a + b;
        },
      }),
    },
    stopWhen: isStepCount(3),
  });
  if (!toolCalled) throw new Error('the model did not call the add tool');
  if (!result.text.includes('5')) throw new Error('the final answer does not contain the sum 5');
  return result.text;
}

/** Exit code for the smoke run. Skips (0) when the secret or the model id is missing, e.g. on fork PRs. */
export async function main(e: NodeJS.ProcessEnv = process.env): Promise<number> {
  const modelId = e.OPENAI_SMOKE_MODEL;
  if (!e.OPENAI_API_KEY || !modelId) {
    console.log('provider smoke skipped: OPENAI_API_KEY or OPENAI_SMOKE_MODEL is not set');
    return 0;
  }
  try {
    // Imported late: models.ts parses the worker env at import, which a skipped run never needs.
    const { buildModel } = await import('../agent/models.js');
    await smoke(buildModel({ provider: 'openai', modelId }, 'coder'));
    console.log(`provider smoke passed: openai/${modelId} called the tool and answered`);
    return 0;
  } catch (err) {
    // The SDK's error messages do not include the API key.
    console.error(`provider smoke failed: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main();
}
