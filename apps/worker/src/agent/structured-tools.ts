import { readFile } from 'node:fs/promises';
import { tool, type ToolSet } from 'ai';
import type { RunEvent } from '@page-flow/shared';
import {
  addSection,
  addSectionArgs,
  moveSection,
  moveSectionArgs,
  removeSection,
  removeSectionArgs,
  sectionCount,
  sectionProps,
  setThemeTokens,
  setThemeTokensArgs,
  updateProps,
  updatePropsArgs,
} from '../ast/index.js';
import { loadCatalog, validateProps } from '../kit/catalog.js';
import { resolveWorkspacePath, writeTracked, type ToolState } from './tools.js';

const APP_FILE = 'src/App.tsx';
const THEME_FILE = 'src/theme.css';
const KIT_PACKAGE = '@page-flow/lp-kit';

/**
 * The AST edits the visual editor also uses. They cannot produce broken JSX, so a kit section whose
 * props pass the catalogue schema needs no tsc/ESLint run; anything the schema cannot judge does.
 */
export function createStructuredTools(opts: {
  root: string;
  emit: (e: RunEvent) => Promise<unknown>;
  state: ToolState;
  kitVersion: string;
}): ToolSet {
  const { root, emit, state, kitVersion } = opts;

  const edit = async (file: string, apply: (source: string) => Promise<string>) => {
    const { rel, abs } = await resolveWorkspacePath(root, file, { write: true });
    const before = await readFile(abs, 'utf8');
    const after = await apply(before);
    return { rel, abs, before, after };
  };
  const commit = async (f: Awaited<ReturnType<typeof edit>>) => {
    await writeTracked({ emit, state }, f);
    return { ok: true, path: f.rel };
  };

  /** Validates the section's props after the edit; throws so the model sees the schema errors. */
  const checkSection = async (
    source: string,
    target: { index: number; component: string },
    kit: boolean,
  ) => {
    const props = kit ? sectionProps(source, target) : null;
    if (!props) {
      state.codeEdits++;
      return;
    }
    const v = validateProps(await loadCatalog(kitVersion), target.component, props);
    if (!v.ok) throw new Error(`invalid props for <${target.component}>:\n${v.errors.join('\n')}`);
  };

  return {
    add_section: tool({
      description: `Insert a section into ${APP_FILE} at an index (default: the end). Props are JSON values checked against the component schema; call get_component first. Use "from" only for a section under src/sections/custom/.`,
      inputSchema: addSectionArgs,
      execute: async (args) => {
        const f = await edit(APP_FILE, (s) => addSection(s, args));
        const index = args.index ?? sectionCount(f.after) - 1;
        await checkSection(
          f.after,
          { index, component: args.component },
          (args.from ?? KIT_PACKAGE) === KIT_PACKAGE,
        );
        return commit(f);
      },
    }),
    update_props: tool({
      description: `Set or unset literal props on the section at an index in ${APP_FILE}. The component name must match that section. Props are checked against the component schema.`,
      inputSchema: updatePropsArgs,
      execute: async (args) => {
        const f = await edit(APP_FILE, (s) => updateProps(s, args));
        const inKit = (await loadCatalog(kitVersion)).components.some(
          (c) => c.name === args.component,
        );
        await checkSection(f.after, args, inKit);
        return commit(f);
      },
    }),
    remove_section: tool({
      description: `Remove the section at an index in ${APP_FILE}. The component name must match that section.`,
      inputSchema: removeSectionArgs,
      execute: async (args) => commit(await edit(APP_FILE, (s) => removeSection(s, args))),
    }),
    move_section: tool({
      description: `Move the section at an index in ${APP_FILE} to another index. The component name must match that section.`,
      inputSchema: moveSectionArgs,
      execute: async (args) => commit(await edit(APP_FILE, (s) => moveSection(s, args))),
    }),
    set_theme_tokens: tool({
      description: `Set theme tokens in ${THEME_FILE}: { group: { token: value } } becomes --group-token: value, e.g. { color: { primary: "#0a84ff" } }.`,
      inputSchema: setThemeTokensArgs,
      execute: async (args) => commit(await edit(THEME_FILE, (s) => setThemeTokens(s, args))),
    }),
  };
}
