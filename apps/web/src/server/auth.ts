import {
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto';

export const OWNER_SESSION_COOKIE_NAME = 'jobscout_owner_session';
export const OWNER_OAUTH_STATE_COOKIE_NAME = 'jobscout_oauth_state';
export const OWNER_SESSION_TTL_SECONDS = 8 * 60 * 60;
export const OAUTH_STATE_TTL_SECONDS = 10 * 60;

const GOOGLE_AUTHORIZATION_ENDPOINT =
  'https://accounts.google.com/o/oauth2/v2/auth';
const GOOGLE_TOKEN_ENDPOINT = 'https://oauth2.googleapis.com/token';
const TOKEN_EXCHANGE_TIMEOUT_MS = 10_000;
const GOOGLE_ISSUERS = new Set([
  'https://accounts.google.com',
  'accounts.google.com',
]);

interface OAuthStatePayload {
  readonly state: string;
  readonly nonce: string;
  readonly codeVerifier: string;
  readonly exp: number;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasExactKeys(
  record: Record<string, unknown>,
  expected: readonly string[],
): boolean {
  const keys = Object.keys(record);
  if (keys.length !== expected.length) {
    return false;
  }
  return expected.every((key) => Object.hasOwn(record, key));
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function isPositiveSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;
}

function parseSessionPayload(
  value: unknown,
): { readonly email: string; readonly exp: number } | null {
  if (!isPlainRecord(value) || !hasExactKeys(value, ['email', 'exp'])) {
    return null;
  }
  if (!isNonEmptyString(value.email) || !isPositiveSafeInt(value.exp)) {
    return null;
  }
  return { email: value.email, exp: value.exp };
}

function parseOAuthStatePayload(value: unknown): OAuthStatePayload | null {
  if (
    !isPlainRecord(value) ||
    !hasExactKeys(value, ['state', 'nonce', 'codeVerifier', 'exp'])
  ) {
    return null;
  }
  if (
    !isNonEmptyString(value.state) ||
    !isNonEmptyString(value.nonce) ||
    !isNonEmptyString(value.codeVerifier) ||
    !isPositiveSafeInt(value.exp)
  ) {
    return null;
  }
  return {
    state: value.state,
    nonce: value.nonce,
    codeVerifier: value.codeVerifier,
    exp: value.exp,
  };
}

function parseGoogleIdTokenPayload(value: unknown): {
  readonly iss: string;
  readonly aud: string;
  readonly exp: number;
  readonly nonce: string | undefined;
  readonly email: string | undefined;
  readonly email_verified: boolean | undefined;
} | null {
  if (!isPlainRecord(value)) {
    return null;
  }
  if (
    !isNonEmptyString(value.iss) ||
    !isNonEmptyString(value.aud) ||
    typeof value.exp !== 'number' ||
    !Number.isFinite(value.exp)
  ) {
    return null;
  }
  if (value.nonce !== undefined && typeof value.nonce !== 'string') {
    return null;
  }
  if (value.email !== undefined && !isNonEmptyString(value.email)) {
    return null;
  }
  if (
    value.email_verified !== undefined &&
    typeof value.email_verified !== 'boolean'
  ) {
    return null;
  }
  return {
    iss: value.iss,
    aud: value.aud,
    exp: value.exp,
    nonce: value.nonce,
    email: value.email,
    email_verified: value.email_verified,
  };
}

export type AuthenticatedOwnerResult =
  | {
      readonly ok: true;
      readonly email: string;
      readonly mode: 'oidc' | 'mock';
    }
  | {
      readonly ok: false;
      readonly status: 401 | 403 | 503;
      readonly reason: 'unauthenticated' | 'forbidden' | 'misconfigured';
    };

export interface OidcAuthConfig {
  readonly mode: 'oidc';
  readonly isProduction: boolean;
  readonly allowedEmail: string;
  readonly authSecret: string;
  readonly googleClientId: string;
  readonly googleClientSecret: string;
}

export interface MockAuthConfig {
  readonly mode: 'mock';
  readonly isProduction: false;
  readonly allowedEmail: string;
}

export type ResolvedAuthConfig = OidcAuthConfig | MockAuthConfig;

export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

function nonEmptyEnv(
  env: Readonly<Record<string, string | undefined>>,
  key: string,
): string | null {
  const value = env[key];
  if (typeof value !== 'string') {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function signPayloadBase64Url(payloadB64: string, secret: string): string {
  return createHmac('sha256', secret).update(payloadB64).digest('base64url');
}

function verifySignedPayload(
  token: string,
  secret: string,
): { readonly ok: true; readonly payload: unknown } | { readonly ok: false } {
  const parts = token.split('.');
  if (parts.length !== 2) {
    return { ok: false };
  }
  const [payloadB64, providedSignature] = parts;
  if (
    payloadB64 === undefined ||
    providedSignature === undefined ||
    payloadB64.length === 0 ||
    providedSignature.length === 0
  ) {
    return { ok: false };
  }
  const expectedSignature = signPayloadBase64Url(payloadB64, secret);
  const providedBuf = Buffer.from(providedSignature, 'utf8');
  const expectedBuf = Buffer.from(expectedSignature, 'utf8');
  if (
    providedBuf.length !== expectedBuf.length ||
    !timingSafeEqual(providedBuf, expectedBuf)
  ) {
    return { ok: false };
  }
  try {
    const json = Buffer.from(payloadB64, 'base64url').toString('utf8');
    const payload: unknown = JSON.parse(json);
    return { ok: true, payload };
  } catch {
    return { ok: false };
  }
}

export function createOwnerSessionToken(input: {
  readonly email: string;
  readonly secret: string;
  readonly nowMs?: number;
  readonly ttlSeconds?: number;
}): string {
  const nowMs = input.nowMs ?? Date.now();
  const ttlSeconds = input.ttlSeconds ?? OWNER_SESSION_TTL_SECONDS;
  const payload = {
    email: normalizeEmail(input.email),
    exp: Math.floor(nowMs / 1000) + ttlSeconds,
  };
  const payloadB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString(
    'base64url',
  );
  const signature = signPayloadBase64Url(payloadB64, input.secret);
  return `${payloadB64}.${signature}`;
}

export function verifyOwnerSessionToken(input: {
  readonly token: string;
  readonly secret: string;
  readonly nowMs?: number;
}): { readonly ok: true; readonly email: string } | { readonly ok: false } {
  const nowMs = input.nowMs ?? Date.now();
  const verified = verifySignedPayload(input.token, input.secret);
  if (!verified.ok) {
    return { ok: false };
  }
  const payload = parseSessionPayload(verified.payload);
  if (payload === null) {
    return { ok: false };
  }
  if (payload.exp <= Math.floor(nowMs / 1000)) {
    return { ok: false };
  }
  return { ok: true, email: normalizeEmail(payload.email) };
}

export function readCookieValue(
  cookieHeader: string | null | undefined,
  name: string,
): string | null {
  if (cookieHeader === null || cookieHeader === undefined) {
    return null;
  }
  const segments = cookieHeader.split(';');
  for (const segment of segments) {
    const trimmed = segment.trim();
    const separatorIndex = trimmed.indexOf('=');
    if (separatorIndex <= 0) {
      continue;
    }
    const key = trimmed.slice(0, separatorIndex).trim();
    if (key === name) {
      return trimmed.slice(separatorIndex + 1).trim();
    }
  }
  return null;
}

/**
 * Resolves auth configuration from environment variables.
 * Fails closed (`null`) when required production auth settings are missing
 * or when `JOBSCOUT_MOCK_AUTH=true` is set in production.
 */
export function resolveAuthConfig(
  env: Readonly<Record<string, string | undefined>>,
): ResolvedAuthConfig | null {
  const environment = nonEmptyEnv(env, 'JOBSCOUT_ENV');
  const isProduction = environment === 'production';
  const mockAuth = nonEmptyEnv(env, 'JOBSCOUT_MOCK_AUTH') === 'true';
  const allowedEmailRaw = nonEmptyEnv(env, 'JOBSCOUT_ALLOWED_EMAIL');

  if (isProduction && mockAuth) {
    return null;
  }

  if (!isProduction && mockAuth) {
    if (allowedEmailRaw === null) {
      return null;
    }
    return {
      mode: 'mock',
      isProduction: false,
      allowedEmail: normalizeEmail(allowedEmailRaw),
    };
  }

  const authSecret = nonEmptyEnv(env, 'AUTH_SECRET');
  const googleClientId = nonEmptyEnv(env, 'AUTH_GOOGLE_ID');
  const googleClientSecret = nonEmptyEnv(env, 'AUTH_GOOGLE_SECRET');
  if (
    allowedEmailRaw === null ||
    authSecret === null ||
    googleClientId === null ||
    googleClientSecret === null
  ) {
    return null;
  }
  return {
    mode: 'oidc',
    isProduction,
    allowedEmail: normalizeEmail(allowedEmailRaw),
    authSecret,
    googleClientId,
    googleClientSecret,
  };
}

/**
 * Authenticates the single owner for incoming requests.
 * Returns a discriminated union with HTTP status codes matching fail-closed rules:
 * - 503 misconfigured when required auth config is missing or mock auth is enabled in production
 * - 401 unauthenticated when session cookie is missing, tampered, or expired
 * - 403 forbidden when session is valid but email does not match JOBSCOUT_ALLOWED_EMAIL
 */
export function getAuthenticatedOwner(input?: {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly cookieHeader?: string | null;
  readonly nowMs?: number;
}): AuthenticatedOwnerResult {
  const env = input?.env ?? process.env;
  const nowMs = input?.nowMs ?? Date.now();
  const config = resolveAuthConfig(env);
  if (config === null) {
    return { ok: false, status: 503, reason: 'misconfigured' };
  }
  if (config.mode === 'mock') {
    return { ok: true, email: config.allowedEmail, mode: 'mock' };
  }
  const token = readCookieValue(
    input?.cookieHeader ?? null,
    OWNER_SESSION_COOKIE_NAME,
  );
  if (token === null || token.length === 0) {
    return { ok: false, status: 401, reason: 'unauthenticated' };
  }
  const verified = verifyOwnerSessionToken({
    token,
    secret: config.authSecret,
    nowMs,
  });
  if (!verified.ok) {
    return { ok: false, status: 401, reason: 'unauthenticated' };
  }
  if (verified.email !== config.allowedEmail) {
    return { ok: false, status: 403, reason: 'forbidden' };
  }
  return { ok: true, email: verified.email, mode: 'oidc' };
}

export function createOAuthPkceState(nowMs = Date.now()): {
  readonly state: string;
  readonly nonce: string;
  readonly codeVerifier: string;
  readonly codeChallenge: string;
  readonly exp: number;
} {
  const state = randomBytes(24).toString('base64url');
  const nonce = randomBytes(24).toString('base64url');
  const codeVerifier = randomBytes(32).toString('base64url');
  const codeChallenge = createHash('sha256')
    .update(codeVerifier)
    .digest('base64url');
  return {
    state,
    nonce,
    codeVerifier,
    codeChallenge,
    exp: Math.floor(nowMs / 1000) + OAUTH_STATE_TTL_SECONDS,
  };
}

export function signOAuthStateToken(
  payload: OAuthStatePayload,
  secret: string,
): string {
  const payloadB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString(
    'base64url',
  );
  return `${payloadB64}.${signPayloadBase64Url(payloadB64, secret)}`;
}

export function verifyOAuthStateToken(input: {
  readonly token: string;
  readonly secret: string;
  readonly nowMs?: number;
}):
  | {
      readonly ok: true;
      readonly state: string;
      readonly nonce: string;
      readonly codeVerifier: string;
    }
  | { readonly ok: false } {
  const nowMs = input.nowMs ?? Date.now();
  const verified = verifySignedPayload(input.token, input.secret);
  if (!verified.ok) {
    return { ok: false };
  }
  const payload = parseOAuthStatePayload(verified.payload);
  if (payload === null) {
    return { ok: false };
  }
  if (payload.exp <= Math.floor(nowMs / 1000)) {
    return { ok: false };
  }
  return {
    ok: true,
    state: payload.state,
    nonce: payload.nonce,
    codeVerifier: payload.codeVerifier,
  };
}

export function buildGoogleAuthorizationUrl(input: {
  readonly clientId: string;
  readonly redirectUri: string;
  readonly state: string;
  readonly nonce: string;
  readonly codeChallenge: string;
}): string {
  const params = new URLSearchParams({
    client_id: input.clientId,
    redirect_uri: input.redirectUri,
    response_type: 'code',
    scope: 'openid email',
    state: input.state,
    nonce: input.nonce,
    code_challenge: input.codeChallenge,
    code_challenge_method: 'S256',
    prompt: 'select_account',
  });
  return `${GOOGLE_AUTHORIZATION_ENDPOINT}?${params.toString()}`;
}

export function verifyGoogleIdTokenClaims(input: {
  readonly idToken: string;
  readonly expectedAudience: string;
  readonly expectedNonce: string;
  readonly nowMs?: number;
}): { readonly ok: true; readonly email: string } | { readonly ok: false } {
  const nowSec = Math.floor((input.nowMs ?? Date.now()) / 1000);
  const segments = input.idToken.split('.');
  if (segments.length !== 3 || segments[1] === undefined) {
    return { ok: false };
  }
  let decoded: unknown;
  try {
    decoded = JSON.parse(
      Buffer.from(segments[1], 'base64url').toString('utf8'),
    );
  } catch {
    return { ok: false };
  }
  const claims = parseGoogleIdTokenPayload(decoded);
  if (claims === null) {
    return { ok: false };
  }
  if (!GOOGLE_ISSUERS.has(claims.iss)) {
    return { ok: false };
  }
  if (claims.aud !== input.expectedAudience) {
    return { ok: false };
  }
  if (claims.exp <= nowSec) {
    return { ok: false };
  }
  if (claims.nonce !== input.expectedNonce) {
    return { ok: false };
  }
  if (claims.email_verified !== true || claims.email === undefined) {
    return { ok: false };
  }
  return { ok: true, email: normalizeEmail(claims.email) };
}

export function resolveRequestOrigin(request: Request): string {
  const forwardedHost = request.headers
    .get('x-forwarded-host')
    ?.split(',')[0]
    ?.trim();
  const forwardedProto = request.headers
    .get('x-forwarded-proto')
    ?.split(',')[0]
    ?.trim();
  if (
    forwardedHost !== undefined &&
    forwardedHost.length > 0 &&
    (forwardedProto === 'https' || forwardedProto === 'http')
  ) {
    return `${forwardedProto}://${forwardedHost}`;
  }
  return new URL(request.url).origin;
}

export async function exchangeGoogleAuthorizationCode(input: {
  readonly code: string;
  readonly codeVerifier: string;
  readonly redirectUri: string;
  readonly clientId: string;
  readonly clientSecret: string;
  readonly fetchFn?: typeof fetch;
}): Promise<string | null> {
  const fetchImpl = input.fetchFn ?? fetch;
  const body = new URLSearchParams({
    grant_type: 'authorization_code',
    code: input.code,
    code_verifier: input.codeVerifier,
    redirect_uri: input.redirectUri,
    client_id: input.clientId,
    client_secret: input.clientSecret,
  });
  const response = await fetchImpl(GOOGLE_TOKEN_ENDPOINT, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
    signal: AbortSignal.timeout(TOKEN_EXCHANGE_TIMEOUT_MS),
  });
  if (!response.ok) {
    return null;
  }
  const json: unknown = await response.json();
  if (!isPlainRecord(json) || !isNonEmptyString(json.id_token)) {
    return null;
  }
  return json.id_token;
}

export function buildCookieHeader(input: {
  readonly name: string;
  readonly value: string;
  readonly maxAgeSeconds: number;
  readonly isProduction: boolean;
}): string {
  const parts = [
    `${input.name}=${input.value}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${input.maxAgeSeconds}`,
  ];
  if (input.isProduction) {
    parts.push('Secure');
  }
  return parts.join('; ');
}
