// Sign-out (T-1491): relays DELETE /admin/auth/session, clears the cookies even when the API call fails, and goes back to sign-in.
// POST only (no GET export, so GET is 405) and only from this console's own page: a cross-site POST is 403 and clears nothing (see isSameOriginPost).
import { NextResponse } from 'next/server';
import { getConfig } from '../../../src/config.ts';
import { signOutDeps } from '../../../src/auth/relay.ts';
import { isSameOriginPost, signOut } from '../../../src/auth/sign-in.ts';

export async function POST(request: Request): Promise<NextResponse> {
  const base = getConfig().ADMIN_BASE_URL;
  if (!isSameOriginPost(request.headers, base)) return new NextResponse(null, { status: 403, headers: { 'cache-control': 'no-store' } });
  await signOut(await signOutDeps());
  return NextResponse.redirect(new URL('/auth/sign-in', base), { status: 303 });
}
