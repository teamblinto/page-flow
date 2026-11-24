import { listAssets, postAssets } from '@/lib/assets';

// Both are route() handlers; see lib/assets.ts.
export const GET = listAssets;
export const POST = postAssets;
