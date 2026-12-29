import {
  vacancyDecisionRecordSchema,
  vacancyDecisionRequestSchema,
  type VacancyDecisionRecord,
} from '@job-scout/core';
import type { AuthenticatedOwnerResult } from '@/server/auth';

export interface VacancyDecisionRouteContext {
  readonly params: Promise<{ readonly recordId: string }>;
}

export interface VacancyDecisionHandlerDeps {
  readonly getOwner: () =>
    AuthenticatedOwnerResult | Promise<AuthenticatedOwnerResult>;
  readonly persistDecision: (
    input: VacancyDecisionRecord,
  ) => Promise<VacancyDecisionRecord>;
  readonly now: () => string;
}

const NO_STORE_HEADERS = { 'Cache-Control': 'no-store' } as const;

function jsonNoStore(body: unknown, status: number): Response {
  return Response.json(body, { status, headers: NO_STORE_HEADERS });
}

/**
 * Handles `POST /api/vacancies/[recordId]/decision`.
 * Enforces owner authentication, strict Zod validation, and safe error responses
 * that never leak stack traces, tokens, or internal identifiers.
 */
export async function handleVacancyDecisionPost(
  request: Request,
  context: VacancyDecisionRouteContext,
  deps: VacancyDecisionHandlerDeps,
): Promise<Response> {
  const owner = await deps.getOwner();
  if (!owner.ok) {
    return jsonNoStore({ error: owner.reason }, owner.status);
  }

  const { recordId } = await context.params;
  if (typeof recordId !== 'string' || recordId.trim().length === 0) {
    return jsonNoStore({ error: 'invalid_record_id' }, 400);
  }

  let rawBody: unknown;
  try {
    rawBody = await request.json();
  } catch {
    return jsonNoStore({ error: 'invalid_json' }, 400);
  }

  const parsedRequest = vacancyDecisionRequestSchema.safeParse(rawBody);
  if (!parsedRequest.success) {
    return jsonNoStore({ error: 'invalid_request_body' }, 400);
  }

  try {
    const persisted = await deps.persistDecision({
      recordId,
      decision: parsedRequest.data.decision,
      updatedAt: deps.now(),
    });
    const validated = vacancyDecisionRecordSchema.parse(persisted);
    return jsonNoStore(validated, 200);
  } catch (error: unknown) {
    console.error(
      JSON.stringify({
        severity: 'ERROR',
        service: 'web',
        operation: 'vacancy_decision.save',
        errorName: error instanceof Error ? error.name : 'UnknownError',
      }),
    );
    return jsonNoStore({ error: 'internal_error' }, 500);
  }
}
