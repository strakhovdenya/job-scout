import {
  ingestionInstantSchema,
  type Instant,
  type SourceIdentity,
  type StatusMemberCheck,
  type UUID,
} from '@job-scout/core';
import { z } from 'zod';
import type {
  FeedPageInput,
  FeedSourceAdapter,
  PageResult,
  SettingsFor,
  SourceError,
  SourceGet,
} from '../../config.ts';
import type { AttemptRequest } from '../../http-contracts.ts';
import { sourceErrorSchema, type SourceErrorCode } from '../../source-error.ts';
import { normalizeJobicyVacancy } from './jobicy-vacancy.ts';
import {
  cursorSchema,
  decodeJobicyPage,
  type JobicyPage,
} from './jobicy-wire.ts';

export function jobicyFeedRequest(
  settings: SettingsFor<'jobicy'>,
  cursor: string | null,
): AttemptRequest {
  const url = new URL(settings.feedEndpoint);
  const { count, geo, industry } = settings.filters;
  url.searchParams.set('count', String(count));
  url.searchParams.set('geo', geo);
  url.searchParams.set('industry', industry);
  if (cursor !== null) {
    url.searchParams.set('cursor', cursor);
  }

  return { source: 'jobicy', phase: 'feed', url: url.href };
}

type InspectPage = (page: JobicyPage) => SourceErrorCode | null;

export async function readJobicyPage(
  input: FeedPageInput<'jobicy'>,
  get: SourceGet,
  inspectPage?: InspectPage,
): Promise<PageResult> {
  const { settings, remainingItems, cursor } = input;
  if (!Number.isSafeInteger(remainingItems) || remainingItems <= 0) {
    return { ok: false, returnedCount: null, error: { kind: 'item_cap' } };
  }
  if (
    cursor !== null &&
    (cursor.kind !== 'opaque' || !cursorSchema.safeParse(cursor.value).success)
  ) {
    return {
      ok: false,
      returnedCount: null,
      error: { kind: 'invalid_cursor' },
    };
  }

  const response = await get(
    jobicyFeedRequest(settings, cursor?.value ?? null),
  );
  if (!response.ok) {
    const parsed = sourceErrorSchema.safeParse(response.error);
    const error = parsed.success ? parsed.data : { kind: 'transport' as const };
    return { ok: false, returnedCount: null, error };
  }

  const decoded = decodeJobicyPage(
    response.body,
    Math.min(settings.filters.count, remainingItems),
    cursor?.value ?? null,
    input.prefilter,
  );
  if (!decoded.ok) {
    return decoded;
  }

  const { page } = decoded;
  const returnedCount = page.jobs.length;
  const stop = inspectPage?.(page);
  if (stop !== null && stop !== undefined) {
    return { ok: false, returnedCount, error: { kind: stop } };
  }

  const items = page.jobs.map((job) => normalizeJobicyVacancy(job, input));
  return { ok: true, returnedCount, items, next: page.next };
}

export interface StatusCheckInput {
  records: readonly SourceIdentity[];
  observedAt: Instant;
  runId: UUID;
  policyRevision: string;
}

export type StatusResult =
  | { ok: true; checks: readonly StatusMemberCheck[] }
  | { ok: false; error: SourceError };

const statusEnvelope = z.object({
  success: z.literal(true),
  statusCode: z.literal(200),
  checkedAt: z.unknown(),
  jobCount: z.int().nonnegative().optional(),
  count: z.int().nonnegative().optional(),
  jobs: z.array(z.unknown()).min(1).max(100),
  total_request_cost: z.never().optional(),
});
const statusMember = z.object({ id: z.int().positive(), status: z.unknown() });
const statusValues = {
  active: { state: 'open', reason: 'jobicy_active' },
  closed: { state: 'closed', reason: 'jobicy_closed' },
  unknown: { state: 'unknown', reason: 'jobicy_unknown' },
} as const;
const providerStatus = z.enum(['active', 'closed', 'unknown']);

async function checkJobicyStatus(
  { records }: StatusCheckInput,
  get: SourceGet,
): Promise<StatusResult> {
  const invalid = { ok: false, error: { kind: 'invalid_envelope' } } as const;
  if (records.length > 100) {
    return invalid;
  }
  const ids = new Set<number>();
  const recordIds = new Set<string>();
  for (const { source, externalId, recordId } of records) {
    const id = Number(externalId);
    if (
      source !== 'jobicy' ||
      !Number.isSafeInteger(id) ||
      id <= 0 ||
      String(id) !== externalId ||
      !/^[a-f0-9]{64}$/u.test(recordId) ||
      ids.has(id) ||
      recordIds.has(recordId)
    ) {
      return invalid;
    }
    ids.add(id);
    recordIds.add(recordId);
  }
  if (ids.size === 0) {
    return { ok: true, checks: [] };
  }

  const url = new URL('https://jobicy.com/api/jobs/status');
  url.searchParams.set('ids', [...ids].join(','));
  const response = await get({
    source: 'jobicy',
    phase: 'status',
    url: url.href,
    statusMemberCount: ids.size,
  });
  if (!response.ok) {
    const parsed = sourceErrorSchema.safeParse(response.error);
    return {
      ok: false,
      error: parsed.success ? parsed.data : { kind: 'transport' },
    };
  }

  let raw: unknown;
  try {
    raw = JSON.parse(
      new TextDecoder('utf-8', { fatal: true }).decode(response.body),
    );
  } catch {
    return invalid;
  }
  const parsed = statusEnvelope.safeParse(raw);
  const count = parsed.success
    ? (parsed.data.jobCount ?? parsed.data.count)
    : undefined;
  if (
    !parsed.success ||
    count === undefined ||
    (parsed.data.jobCount !== undefined &&
      parsed.data.count !== undefined &&
      parsed.data.jobCount !== parsed.data.count) ||
    count !== parsed.data.jobs.length ||
    count > ids.size
  ) {
    return invalid;
  }
  const statuses = new Map<number, unknown>();
  for (const item of parsed.data.jobs) {
    const member = statusMember.safeParse(item);
    if (!member.success) {
      continue;
    }
    const { id, status } = member.data;
    if (!ids.has(id) || statuses.has(id)) {
      return invalid;
    }
    statuses.set(id, status);
  }
  const parsedCheckedAt = z.iso
    .datetime({ offset: true })
    .safeParse(parsed.data.checkedAt);
  const providerTime = ingestionInstantSchema.safeParse(
    parsedCheckedAt.success
      ? new Date(parsedCheckedAt.data).toISOString()
      : undefined,
  );
  const receiptTime = ingestionInstantSchema.safeParse(response.headersAt);
  const checks = records.map(({ recordId, externalId }): StatusMemberCheck => {
    const id = Number(externalId);
    if (!statuses.has(id)) {
      return { recordId, kind: 'pending', reason: 'missing_member' };
    }
    const status = providerStatus.safeParse(statuses.get(id));
    if (!status.success) {
      return { recordId, kind: 'pending', reason: 'invalid_member' };
    }
    if (
      !providerTime.success ||
      !receiptTime.success ||
      providerTime.data > receiptTime.data
    ) {
      return { recordId, kind: 'pending', reason: 'invalid_provider_time' };
    }
    return {
      recordId,
      kind: 'evidence',
      evidence: {
        ...statusValues[status.data],
        checkedAt: receiptTime.data,
        providerCheckedAt: providerTime.data,
      },
    };
  });
  return { ok: true, checks };
}

export const jobicyFeedAdapter: FeedSourceAdapter<'jobicy'> & {
  checkStatus(input: StatusCheckInput, get: SourceGet): Promise<StatusResult>;
} = {
  key: 'jobicy',
  readPage: readJobicyPage,
  checkStatus: checkJobicyStatus,
};
