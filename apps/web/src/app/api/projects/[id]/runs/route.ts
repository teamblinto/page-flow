import { route } from '@/lib/api';
import { runBody, startRun } from '@/lib/runs';

export const POST = route({ minRole: 'member', body: runBody }, startRun);
