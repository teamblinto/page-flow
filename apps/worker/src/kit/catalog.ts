import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import {
  catalogSchema,
  kitVersionSchema,
  type Catalog,
  type CatalogComponent,
} from '@page-flow/shared';
import { env } from '../env.js';

const catalogs = new Map<string, Promise<Catalog>>();

async function readCatalog(kitVersion: string): Promise<Catalog> {
  const file = path.join(env.KITS_DIR, kitVersion, 'catalog.json');
  const text = await readFile(file, 'utf8').catch((err: NodeJS.ErrnoException) => {
    if (err.code === 'ENOENT') throw new Error(`kit version ${kitVersion} is not installed`);
    throw err;
  });
  const r = catalogSchema.safeParse(JSON.parse(text));
  if (!r.success) {
    throw new Error(`kit version ${kitVersion}: invalid catalog.json\n${z.prettifyError(r.error)}`);
  }
  if (r.data.kitVersion !== kitVersion) {
    throw new Error(`kit version ${kitVersion}: catalog.json is for ${r.data.kitVersion}`);
  }
  return r.data;
}

/** The catalogue at `${KITS_DIR}/<kitVersion>/catalog.json`, cached per version. */
export function loadCatalog(kitVersion: string): Promise<Catalog> {
  // Checked before building any path, so `../x` never reaches the filesystem.
  if (!kitVersionSchema.safeParse(kitVersion).success) {
    return Promise.reject(new Error(`invalid kit version ${JSON.stringify(kitVersion)}`));
  }
  let p = catalogs.get(kitVersion);
  if (!p) {
    p = readCatalog(kitVersion);
    catalogs.set(kitVersion, p);
    p.catch(() => catalogs.delete(kitVersion));
  }
  return p;
}

/** The runtime image for a kit version; rejects a version that is invalid or not installed, before any Docker call. */
export async function runtimeImage(kitVersion: string): Promise<string> {
  await loadCatalog(kitVersion);
  return `${env.LP_RUNTIME_IMAGE}:${kitVersion}`;
}

const propsSchemas = new WeakMap<CatalogComponent, z.ZodType>();

export function validateProps(
  catalog: Catalog,
  componentName: string,
  props: unknown,
): { ok: true } | { ok: false; errors: string[] } {
  const component = catalog.components.find((c) => c.name === componentName);
  if (!component) return { ok: false, errors: [`unknown component: ${componentName}`] };
  let schema = propsSchemas.get(component);
  if (!schema) {
    schema = z.fromJSONSchema(component.propsSchema);
    propsSchemas.set(component, schema);
  }
  const r = schema.safeParse(props);
  if (r.success) return { ok: true };
  return {
    ok: false,
    errors: r.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`),
  };
}
