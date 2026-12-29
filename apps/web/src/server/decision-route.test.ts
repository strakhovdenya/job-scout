import {
  serviceHealthSchema,
  vacancyDecisionRecordSchema,
} from '@job-scout/core';
import { describe, expect, it, vi } from 'vitest';
import { GET as getHealth } from '@/app/api/health/route';
import { handleVacancyDecisionPost } from '@/server/vacancy-decision-handler';

const RECORD_ID = 'a'.repeat(64);
const FIXED_ISO = '2026-12-29T12:30:00.000Z';

function makeRequest(body: string): Request {
  return new Request(
    `https://job-scout.example/api/vacancies/${RECORD_ID}/decision`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body,
    },
  );
}

describe('POST /api/vacancies/[recordId]/decision', () => {
  it('enforces auth matrix and validates decision request body', async () => {
    const persistDecision = vi.fn(
      (input: {
        readonly recordId: string;
        readonly decision: 'new' | 'saved' | 'dismissed';
        readonly updatedAt: string;
      }) => Promise.resolve(input),
    );

    // 1. Unauthenticated visitor receives 401 and persistence is never called
    const unauthResponse = await handleVacancyDecisionPost(
      makeRequest(JSON.stringify({ decision: 'saved' })),
      { params: Promise.resolve({ recordId: RECORD_ID }) },
      {
        getOwner: () => ({
          ok: false,
          status: 401,
          reason: 'unauthenticated',
        }),
        persistDecision,
        now: () => FIXED_ISO,
      },
    );
    expect(unauthResponse.status).toBe(401);
    expect(unauthResponse.headers.get('cache-control')).toBe('no-store');
    expect(persistDecision).not.toHaveBeenCalled();

    // 2. Non-allowlisted authenticated visitor receives 403
    const forbiddenResponse = await handleVacancyDecisionPost(
      makeRequest(JSON.stringify({ decision: 'saved' })),
      { params: Promise.resolve({ recordId: RECORD_ID }) },
      {
        getOwner: () => ({
          ok: false,
          status: 403,
          reason: 'forbidden',
        }),
        persistDecision,
        now: () => FIXED_ISO,
      },
    );
    expect(forbiddenResponse.status).toBe(403);
    expect(persistDecision).not.toHaveBeenCalled();

    // 3. Misconfigured production auth fails closed with 503
    const misconfiguredResponse = await handleVacancyDecisionPost(
      makeRequest(JSON.stringify({ decision: 'saved' })),
      { params: Promise.resolve({ recordId: RECORD_ID }) },
      {
        getOwner: () => ({
          ok: false,
          status: 503,
          reason: 'misconfigured',
        }),
        persistDecision,
        now: () => FIXED_ISO,
      },
    );
    expect(misconfiguredResponse.status).toBe(503);
    expect(persistDecision).not.toHaveBeenCalled();

    // 4. Invalid JSON or invalid decision payload returns 400
    const badJsonResponse = await handleVacancyDecisionPost(
      makeRequest('{not-valid-json'),
      { params: Promise.resolve({ recordId: RECORD_ID }) },
      {
        getOwner: () => ({
          ok: true,
          email: 'owner@example.com',
          mode: 'oidc',
        }),
        persistDecision,
        now: () => FIXED_ISO,
      },
    );
    expect(badJsonResponse.status).toBe(400);

    const invalidBodyResponse = await handleVacancyDecisionPost(
      makeRequest(JSON.stringify({ decision: 'archived', extra: true })),
      { params: Promise.resolve({ recordId: RECORD_ID }) },
      {
        getOwner: () => ({
          ok: true,
          email: 'owner@example.com',
          mode: 'oidc',
        }),
        persistDecision,
        now: () => FIXED_ISO,
      },
    );
    expect(invalidBodyResponse.status).toBe(400);

    const emptyRecordIdResponse = await handleVacancyDecisionPost(
      makeRequest(JSON.stringify({ decision: 'saved' })),
      { params: Promise.resolve({ recordId: '   ' }) },
      {
        getOwner: () => ({
          ok: true,
          email: 'owner@example.com',
          mode: 'oidc',
        }),
        persistDecision,
        now: () => FIXED_ISO,
      },
    );
    expect(emptyRecordIdResponse.status).toBe(400);
    expect(persistDecision).not.toHaveBeenCalled();

    // 5. Allowlisted owner with valid body returns 200 and persists decision
    const okResponse = await handleVacancyDecisionPost(
      makeRequest(JSON.stringify({ decision: 'saved' })),
      { params: Promise.resolve({ recordId: RECORD_ID }) },
      {
        getOwner: () => ({
          ok: true,
          email: 'owner@example.com',
          mode: 'oidc',
        }),
        persistDecision,
        now: () => FIXED_ISO,
      },
    );
    expect(okResponse.status).toBe(200);
    expect(okResponse.headers.get('cache-control')).toBe('no-store');
    const savedPayload = vacancyDecisionRecordSchema.parse(
      await okResponse.json(),
    );
    expect(savedPayload).toEqual({
      recordId: RECORD_ID,
      decision: 'saved',
      updatedAt: FIXED_ISO,
    });
    expect(persistDecision).toHaveBeenCalledWith({
      recordId: RECORD_ID,
      decision: 'saved',
      updatedAt: FIXED_ISO,
    });

    // 6. Internal persistence failure returns 500 without leaking error details or recordId
    const errorResponse = await handleVacancyDecisionPost(
      makeRequest(JSON.stringify({ decision: 'dismissed' })),
      { params: Promise.resolve({ recordId: RECORD_ID }) },
      {
        getOwner: () => ({
          ok: true,
          email: 'owner@example.com',
          mode: 'oidc',
        }),
        persistDecision: () =>
          Promise.reject(
            new Error(`Firestore internal crash for ${RECORD_ID} secret-token`),
          ),
        now: () => FIXED_ISO,
      },
    );
    expect(errorResponse.status).toBe(500);
    const errorText = await errorResponse.text();
    expect(errorText).not.toContain('Firestore internal crash');
    expect(errorText).not.toContain(RECORD_ID);
    expect(errorText).not.toContain('secret-token');
  });

  it('keeps /api/health public without authentication', async () => {
    const response = getHealth();
    expect(response.status).toBe(200);
    const body = serviceHealthSchema.parse(await response.json());
    expect(body).toMatchObject({ status: 'ok', service: 'web' });
  });
});
