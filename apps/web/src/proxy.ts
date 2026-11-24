import { NextResponse, type NextRequest } from 'next/server';

// Cookie presence only: an optimistic redirect. Pages and routes verify the session server-side.
const SESSION_COOKIES = ['__Host-pf.session_token', 'pf.session_token'];

export function proxy(req: NextRequest) {
  if (SESSION_COOKIES.some((name) => req.cookies.has(name))) return NextResponse.next();
  const signIn = new URL('/sign-in', req.url);
  signIn.searchParams.set('next', `${req.nextUrl.pathname}${req.nextUrl.search}`);
  return NextResponse.redirect(signIn);
}

export const config = {
  matcher: ['/((?!api/|_next/|sign-in|favicon.ico).*)'],
};
