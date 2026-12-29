import { timingSafeEqual } from 'node:crypto';
import {
  OWNER_OAUTH_STATE_COOKIE_NAME,
  OWNER_SESSION_COOKIE_NAME,
  OWNER_SESSION_TTL_SECONDS,
  buildCookieHeader,
  createOwnerSessionToken,
  exchangeGoogleAuthorizationCode,
  readCookieValue,
  resolveAuthConfig,
  resolveRequestOrigin,
  verifyGoogleIdTokenClaims,
  verifyOAuthStateToken,
} from '@/server/auth';

export const dynamic = 'force-dynamic';

function statesMatch(left: string, right: string): boolean {
  const leftBuf = Buffer.from(left, 'utf8');
  const rightBuf = Buffer.from(right, 'utf8');
  return (
    leftBuf.length === rightBuf.length && timingSafeEqual(leftBuf, rightBuf)
  );
}

function clearStateCookieHeader(isProduction: boolean): string {
  return buildCookieHeader({
    name: OWNER_OAUTH_STATE_COOKIE_NAME,
    value: '',
    maxAgeSeconds: 0,
    isProduction,
  });
}

function callbackError(
  error: 'unauthenticated' | 'forbidden',
  status: 401 | 403,
  isProduction: boolean,
): Response {
  return Response.json(
    { error },
    {
      status,
      headers: {
        'Cache-Control': 'no-store',
        'Set-Cookie': clearStateCookieHeader(isProduction),
      },
    },
  );
}

export async function GET(request: Request): Promise<Response> {
  const config = resolveAuthConfig(process.env);
  if (config?.mode !== 'oidc') {
    return Response.json(
      { error: 'misconfigured' },
      { status: 503, headers: { 'Cache-Control': 'no-store' } },
    );
  }

  const url = new URL(request.url);
  const code = url.searchParams.get('code');
  const returnedState = url.searchParams.get('state');
  const stateCookie = readCookieValue(
    request.headers.get('cookie'),
    OWNER_OAUTH_STATE_COOKIE_NAME,
  );
  if (code === null || returnedState === null || stateCookie === null) {
    return callbackError('unauthenticated', 401, config.isProduction);
  }

  const verifiedState = verifyOAuthStateToken({
    token: stateCookie,
    secret: config.authSecret,
  });
  if (!verifiedState.ok || !statesMatch(verifiedState.state, returnedState)) {
    return callbackError('unauthenticated', 401, config.isProduction);
  }

  const redirectUri = `${resolveRequestOrigin(request)}/api/auth/callback`;
  let idToken: string | null = null;
  try {
    idToken = await exchangeGoogleAuthorizationCode({
      code,
      codeVerifier: verifiedState.codeVerifier,
      redirectUri,
      clientId: config.googleClientId,
      clientSecret: config.googleClientSecret,
    });
  } catch (error: unknown) {
    console.error(
      JSON.stringify({
        severity: 'ERROR',
        service: 'web',
        operation: 'auth.callback.exchange',
        errorName: error instanceof Error ? error.name : 'UnknownError',
      }),
    );
  }
  if (idToken === null) {
    return callbackError('unauthenticated', 401, config.isProduction);
  }

  const claims = verifyGoogleIdTokenClaims({
    idToken,
    expectedAudience: config.googleClientId,
    expectedNonce: verifiedState.nonce,
  });
  if (!claims.ok) {
    return callbackError('unauthenticated', 401, config.isProduction);
  }

  if (claims.email !== config.allowedEmail) {
    return callbackError('forbidden', 403, config.isProduction);
  }

  const sessionToken = createOwnerSessionToken({
    email: claims.email,
    secret: config.authSecret,
    ttlSeconds: OWNER_SESSION_TTL_SECONDS,
  });

  const headers = new Headers({
    Location: '/',
    'Cache-Control': 'no-store',
  });
  headers.append('Set-Cookie', clearStateCookieHeader(config.isProduction));
  headers.append(
    'Set-Cookie',
    buildCookieHeader({
      name: OWNER_SESSION_COOKIE_NAME,
      value: sessionToken,
      maxAgeSeconds: OWNER_SESSION_TTL_SECONDS,
      isProduction: config.isProduction,
    }),
  );

  return new Response(null, { status: 302, headers });
}
