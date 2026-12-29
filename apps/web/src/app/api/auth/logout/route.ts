import {
  OWNER_OAUTH_STATE_COOKIE_NAME,
  OWNER_SESSION_COOKIE_NAME,
  buildCookieHeader,
} from '@/server/auth';

export const dynamic = 'force-dynamic';

export function POST(): Response {
  const isProduction = process.env.JOBSCOUT_ENV === 'production';
  const headers = new Headers({
    'Cache-Control': 'no-store',
  });
  headers.append(
    'Set-Cookie',
    buildCookieHeader({
      name: OWNER_SESSION_COOKIE_NAME,
      value: '',
      maxAgeSeconds: 0,
      isProduction,
    }),
  );
  headers.append(
    'Set-Cookie',
    buildCookieHeader({
      name: OWNER_OAUTH_STATE_COOKIE_NAME,
      value: '',
      maxAgeSeconds: 0,
      isProduction,
    }),
  );
  return Response.json({ ok: true }, { status: 200, headers });
}
