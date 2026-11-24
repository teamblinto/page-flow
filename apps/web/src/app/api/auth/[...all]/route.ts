import { getAuth } from '@/lib/auth';

// Lazy so `next build` does not need auth env vars.
const handler = (req: Request) => getAuth().handler(req);
export { handler as GET, handler as POST };
