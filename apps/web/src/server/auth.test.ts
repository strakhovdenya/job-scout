import { describe, expect, it } from 'vitest';
import {
  OWNER_SESSION_COOKIE_NAME,
  createOwnerSessionToken,
  getAuthenticatedOwner,
  verifyOwnerSessionToken,
} from '@/server/auth';

const TEST_SECRET = '0123456789abcdef0123456789abcdef';
const ALLOWED_EMAIL = 'owner@example.com';
const NOW_MS = 1_767_000_000_000;

const VALID_PROD_ENV: Readonly<Record<string, string | undefined>> = {
  JOBSCOUT_ENV: 'production',
  JOBSCOUT_PROVIDER_MODE: 'live_integration',
  GOOGLE_CLOUD_PROJECT: 'job-scout-prod',
  JOBSCOUT_AI_MAX_REQUESTS_PER_RUN: '20',
  JOBSCOUT_AI_MAX_TOKENS_PER_RUN: '100000',
  JOBSCOUT_ALLOWED_EMAIL: ALLOWED_EMAIL,
  AUTH_SECRET: TEST_SECRET,
  AUTH_GOOGLE_ID: 'google-client-id.apps.googleusercontent.com',
  AUTH_GOOGLE_SECRET: 'google-client-secret',
};

describe('getAuthenticatedOwner and owner session tokens', () => {
  it('enforces allowlist and fails closed when auth config is missing', () => {
    // 1. Valid signed session cookie for exact allowlisted email succeeds in production
    const ownerToken = createOwnerSessionToken({
      email: 'Owner@Example.com',
      secret: TEST_SECRET,
      nowMs: NOW_MS,
      ttlSeconds: 3600,
    });
    const verified = verifyOwnerSessionToken({
      token: ownerToken,
      secret: TEST_SECRET,
      nowMs: NOW_MS + 60_000,
    });
    expect(verified).toEqual({
      ok: true,
      email: 'owner@example.com',
    });

    const allowedResult = getAuthenticatedOwner({
      env: VALID_PROD_ENV,
      cookieHeader: `${OWNER_SESSION_COOKIE_NAME}=${ownerToken}`,
      nowMs: NOW_MS + 60_000,
    });
    expect(allowedResult).toEqual({
      ok: true,
      email: ALLOWED_EMAIL,
      mode: 'oidc',
    });

    // 2. Unauthenticated request (missing or tampered or expired cookie) returns 401
    expect(
      getAuthenticatedOwner({
        env: VALID_PROD_ENV,
        cookieHeader: null,
        nowMs: NOW_MS,
      }),
    ).toEqual({
      ok: false,
      status: 401,
      reason: 'unauthenticated',
    });

    expect(
      getAuthenticatedOwner({
        env: VALID_PROD_ENV,
        cookieHeader: `${OWNER_SESSION_COOKIE_NAME}=${ownerToken}tampered`,
        nowMs: NOW_MS + 60_000,
      }),
    ).toEqual({
      ok: false,
      status: 401,
      reason: 'unauthenticated',
    });

    expect(
      getAuthenticatedOwner({
        env: VALID_PROD_ENV,
        cookieHeader: `${OWNER_SESSION_COOKIE_NAME}=${ownerToken}`,
        nowMs: NOW_MS + 3_601_000,
      }),
    ).toEqual({
      ok: false,
      status: 401,
      reason: 'unauthenticated',
    });

    // 3. Valid signed session for a non-allowlisted email returns 403
    const intruderToken = createOwnerSessionToken({
      email: 'intruder@example.com',
      secret: TEST_SECRET,
      nowMs: NOW_MS,
      ttlSeconds: 3600,
    });
    expect(
      getAuthenticatedOwner({
        env: VALID_PROD_ENV,
        cookieHeader: `${OWNER_SESSION_COOKIE_NAME}=${intruderToken}`,
        nowMs: NOW_MS + 1_000,
      }),
    ).toEqual({
      ok: false,
      status: 403,
      reason: 'forbidden',
    });

    // 4. Missing production auth config fails closed (503 misconfigured)
    for (const missingKey of [
      'JOBSCOUT_ALLOWED_EMAIL',
      'AUTH_SECRET',
      'AUTH_GOOGLE_ID',
      'AUTH_GOOGLE_SECRET',
    ] as const) {
      const brokenEnv = { ...VALID_PROD_ENV, [missingKey]: undefined };
      expect(
        getAuthenticatedOwner({
          env: brokenEnv,
          cookieHeader: `${OWNER_SESSION_COOKIE_NAME}=${ownerToken}`,
          nowMs: NOW_MS,
        }),
      ).toEqual({
        ok: false,
        status: 503,
        reason: 'misconfigured',
      });
    }

    // 5. JOBSCOUT_MOCK_AUTH=true is rejected in production (fails closed)
    expect(
      getAuthenticatedOwner({
        env: { ...VALID_PROD_ENV, JOBSCOUT_MOCK_AUTH: 'true' },
        cookieHeader: null,
        nowMs: NOW_MS,
      }),
    ).toEqual({
      ok: false,
      status: 503,
      reason: 'misconfigured',
    });

    // 6. JOBSCOUT_MOCK_AUTH=true works in local/test without OAuth cookies
    expect(
      getAuthenticatedOwner({
        env: {
          JOBSCOUT_ENV: 'test',
          JOBSCOUT_MOCK_AUTH: 'true',
          GOOGLE_CLOUD_PROJECT: 'demo-job-scout-test',
          FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080',
          JOBSCOUT_ALLOWED_EMAIL: ALLOWED_EMAIL,
        },
        cookieHeader: null,
        nowMs: NOW_MS,
      }),
    ).toEqual({
      ok: true,
      email: ALLOWED_EMAIL,
      mode: 'mock',
    });

    // 7. Mock auth is opt-in outside production: local with mock disabled requires a session
    expect(
      getAuthenticatedOwner({
        env: {
          JOBSCOUT_ENV: 'local',
          JOBSCOUT_MOCK_AUTH: 'false',
          GOOGLE_CLOUD_PROJECT: 'demo-job-scout-local',
          FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080',
          JOBSCOUT_ALLOWED_EMAIL: ALLOWED_EMAIL,
          AUTH_SECRET: TEST_SECRET,
          AUTH_GOOGLE_ID: 'google-client-id.apps.googleusercontent.com',
          AUTH_GOOGLE_SECRET: 'google-client-secret',
        },
        cookieHeader: null,
        nowMs: NOW_MS,
      }),
    ).toEqual({
      ok: false,
      status: 401,
      reason: 'unauthenticated',
    });
  });
});
