import {
  OAUTH_STATE_TTL_SECONDS,
  OWNER_OAUTH_STATE_COOKIE_NAME,
  buildCookieHeader,
  buildGoogleAuthorizationUrl,
  createOAuthPkceState,
  resolveAuthConfig,
  resolveRequestOrigin,
  signOAuthStateToken,
} from '@/server/auth';

export const dynamic = 'force-dynamic';

export function GET(request: Request): Response {
  const config = resolveAuthConfig(process.env);
  if (config?.mode !== 'oidc') {
    return Response.json(
      { error: 'misconfigured' },
      { status: 503, headers: { 'Cache-Control': 'no-store' } },
    );
  }

  const origin = resolveRequestOrigin(request);
  const redirectUri = `${origin}/api/auth/callback`;
  const pkce = createOAuthPkceState();
  const stateToken = signOAuthStateToken(
    {
      state: pkce.state,
      nonce: pkce.nonce,
      codeVerifier: pkce.codeVerifier,
      exp: pkce.exp,
    },
    config.authSecret,
  );
  const authUrl = buildGoogleAuthorizationUrl({
    clientId: config.googleClientId,
    redirectUri,
    state: pkce.state,
    nonce: pkce.nonce,
    codeChallenge: pkce.codeChallenge,
  });

  return new Response(null, {
    status: 302,
    headers: {
      Location: authUrl,
      'Cache-Control': 'no-store',
      'Set-Cookie': buildCookieHeader({
        name: OWNER_OAUTH_STATE_COOKIE_NAME,
        value: stateToken,
        maxAgeSeconds: OAUTH_STATE_TTL_SECONDS,
        isProduction: config.isProduction,
      }),
    },
  });
}
