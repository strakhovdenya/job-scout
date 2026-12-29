import { loadRuntimeConfig, type VacancyDecisionRecord } from '@job-scout/core';
import { createFirestore, saveVacancyDecision } from '@job-scout/firestore';
import { getAuthenticatedOwner } from '@/server/auth';
import {
  handleVacancyDecisionPost,
  type VacancyDecisionRouteContext,
} from '@/server/vacancy-decision-handler';

export const dynamic = 'force-dynamic';

async function persistDecisionInFirestore(
  input: VacancyDecisionRecord,
): Promise<VacancyDecisionRecord> {
  const config = loadRuntimeConfig(process.env);
  const db = createFirestore(config, process.env);
  try {
    return await saveVacancyDecision(db, input);
  } finally {
    await db.terminate().catch(() => undefined);
  }
}

export async function POST(
  request: Request,
  context: VacancyDecisionRouteContext,
): Promise<Response> {
  return handleVacancyDecisionPost(request, context, {
    getOwner: () =>
      getAuthenticatedOwner({
        env: process.env,
        cookieHeader: request.headers.get('cookie'),
        nowMs: Date.now(),
      }),
    persistDecision: persistDecisionInFirestore,
    now: () => new Date().toISOString(),
  });
}
