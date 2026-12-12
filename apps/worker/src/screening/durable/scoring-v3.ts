import {
  hashIngestionJson,
  isScreeningData,
  screeningBasisIdentitySchema,
  screeningBoundSchema,
  screeningAttemptStateV3Schema,
  screeningMeterSettlementSchema,
  screeningMeterSettlementMatchesReceipt,
  screeningObservationV3Schema,
  screeningParticipationDispositionV3Schema,
  screeningParticipationSlotV3Schema,
  screeningPhysicalReceiptV3Schema,
  screeningPositionV3Schema,
  screeningQuotaDeferredV3Schema,
  screeningQuotaIdSchema,
  screeningQuotaTimeSchema,
  screeningRequestDigestSchema,
  screeningResultV3Schema,
} from '@job-scout/core';
import { groupV3Schema, workIdentityV3Schema } from '@job-scout/firestore';
import { z } from 'zod';
import {
  evaluationLabelsSchema,
  indexRows,
} from '../evaluation-catalog-contracts.ts';
import {
  scoreCheckedScreeningV3,
  screeningOpinionV3Schema,
} from '../evaluation-scoring-v3.ts';
import {
  checkedParticipantV3Schema,
  participantIsConsistent,
  type CheckedAttemptV3,
  type CheckedScoringTraceV3,
} from '../evaluation-trace-v3.ts';
import {
  durableCampaignDigestV3,
  durableManifestV3Schema,
  frozenProfile,
  selectDurableCatalog,
} from './admission.ts';
import type {
  DurableEvaluationAdjudicationV3,
  DurableEvaluationLabelsV3,
  DurableScreeningScoreV3,
  DurableScreeningTraceV3,
} from './contracts.ts';

const digest = screeningRequestDigestSchema;
const id = screeningQuotaIdSchema;
const disposition = z.enum([
  'accepted',
  'pending',
  'deferred',
  'refused',
  'unresolved',
  'missing',
]);
const participation = screeningParticipationSlotV3Schema.extend({
  attemptId: digest,
  ordinal: z.int().min(1).max(4),
  logicalCommandId: id,
  disposition: screeningParticipationDispositionV3Schema.optional(),
  observation: screeningObservationV3Schema.optional(),
});
const attemptSchema = z.strictObject({
  identity: z.strictObject({
    schemaVersion: z.literal(3),
    attemptId: digest,
    group: groupV3Schema,
  }),
  state: screeningAttemptStateV3Schema,
  logicalCommandId: id,
  charge: screeningBoundSchema,
  receipt: screeningPhysicalReceiptV3Schema.optional(),
  metering: screeningMeterSettlementSchema.optional(),
});

const traceSchema = z
  .unknown()
  .refine((value) => isScreeningData(value, 32, true))
  .pipe(
    z.strictObject({
      schemaVersion: z.literal(3),
      mode: z.enum(['controlled_offline', 'live_integration']),
      manifest: durableManifestV3Schema,
      campaignDigest: digest,
      revision: id,
      cases: z
        .strictObject({
          caseId: id,
          disposition,
          work: z
            .strictObject({
              identity: workIdentityV3Schema,
              participations: participation.array().max(4),
              accepted: screeningResultV3Schema.nullable(),
              nextEligibleAtMs: screeningQuotaTimeSchema.nullable(),
              quotaDeferred: screeningQuotaDeferredV3Schema.optional(),
            })
            .nullable(),
        })
        .array()
        .max(60),
      attempts: attemptSchema.array().max(480),
    }),
  );

const opinionsSchema = z.strictObject({
  schemaVersion: z.literal(3),
  campaignDigest: digest,
  cases: z
    .strictObject({
      caseId: id,
      basis: screeningBasisIdentitySchema,
      omissions: screeningOpinionV3Schema.shape.omissions,
      observations: z
        .strictObject({
          attemptId: digest,
          position: screeningPositionV3Schema,
          criticalFacts: screeningOpinionV3Schema.shape.criticalFacts,
          technical: screeningOpinionV3Schema.shape.claims,
          links: screeningOpinionV3Schema.shape.links,
        })
        .array()
        .max(4),
    })
    .array()
    .max(60),
});

type Trace = z.output<typeof traceSchema>;
type Adjudication = z.output<typeof opinionsSchema>;
type Case = Trace['cases'][number];
type Opinion = Pick<
  z.output<typeof screeningOpinionV3Schema>,
  'claims' | 'criticalFacts' | 'omissions' | 'links'
>;
const refused = {
  kind: 'refused',
  reason: 'invalid_reference_or_trace',
} as const;

function same(left: unknown, right: unknown) {
  return hashIngestionJson(left) === hashIngestionJson(right);
}

function caseColumn(
  row: Case,
): CheckedScoringTraceV3['cases'][number]['disposition'] | null {
  const { work, disposition: status } = row;
  if (!work) {
    return status === 'missing' ? 'missing' : null;
  }
  if (work.accepted) {
    return status === 'accepted' ? work.accepted.decision.outcome : null;
  }
  if (status === 'accepted' || status === 'missing') {
    return null;
  }
  if (status === 'unresolved') {
    return work.participations.length ? 'failed' : null;
  }
  return status;
}

function checkCases(trace: Trace) {
  let profile: string | undefined;
  const records = new Set<string>();
  const cases: CheckedScoringTraceV3['cases'] = [];
  for (const row of trace.cases) {
    const { work, caseId } = row;
    const column = caseColumn(row);
    if (!column) {
      return null;
    }
    cases.push({ caseId, disposition: column });
    if (!work) {
      continue;
    }
    const { identity, accepted, participations } = work;
    const identityProfile = hashIngestionJson(identity.basis.profile);
    profile ??= identityProfile;
    const generated = participations.find(
      ({ disposition }) => disposition === 'accepted',
    );
    const visited = new Set<string>();
    const uses = new Map<string, number>();
    for (const [index, entry] of participations.entries()) {
      const count = (uses.get(entry.logicalCommandId) ?? 0) + 1;
      uses.set(entry.logicalCommandId, count);
      if (
        count > 2 ||
        entry.ordinal !== index + 1 ||
        visited.has(entry.attemptId) ||
        entry.localId !== 'p' + String(entry.position + 1) ||
        (entry.disposition === undefined &&
          index !== participations.length - 1) ||
        (entry.observation?.validation?.kind === 'ok') !==
          (entry.disposition === 'accepted')
      ) {
        return null;
      }
      visited.add(entry.attemptId);
    }
    if (
      identity.caseId !== caseId ||
      identity.campaignId !== trace.manifest.campaignId ||
      identity.campaignDigest !== trace.campaignDigest ||
      identity.basis.profile.sha256 !== frozenProfile ||
      profile !== identityProfile ||
      records.has(identity.basis.recordId) ||
      (accepted === null) !== (generated === undefined) ||
      (accepted &&
        (generated !== participations.at(-1) ||
          generated?.attemptId !== accepted.attemptId ||
          generated.position !== accepted.position ||
          generated.localId !== accepted.decision.id ||
          generated.observation?.validation?.kind !== 'ok' ||
          !same(generated.observation.validation.value, accepted.decision) ||
          !same(accepted.decision.basis, identity.basis)))
    ) {
      return null;
    }
    records.add(identity.basis.recordId);
  }
  return cases;
}

function projectPhysical(trace: Trace, byCase: ReadonlyMap<string, Case>) {
  const byId = new Map<string, Trace['attempts'][number]>();
  const attempts: CheckedAttemptV3[] = [];
  for (const attempt of trace.attempts) {
    const {
      identity: { attemptId, group },
      state,
      receipt,
      metering,
    } = attempt;
    const prior = byId.get(attemptId);
    if (prior) {
      if (!same(prior, attempt)) {
        return null;
      }
      continue;
    }
    byId.set(attemptId, attempt);
    if (
      byId.size > 240 ||
      group.members.length > trace.manifest.groupSize ||
      state === 'abandoned' ||
      (state === 'settled') !==
        (receipt !== undefined && metering !== undefined) ||
      (receipt === undefined) !== (metering === undefined)
    ) {
      return null;
    }
    if (
      receipt &&
      metering &&
      !screeningMeterSettlementMatchesReceipt({
        charge: attempt.charge,
        receipt,
        metering,
      })
    ) {
      return null;
    }
    let kind: CheckedAttemptV3['disposition'] = 'transport_failure';
    if (receipt?.disposition === 'cleanup_failed') {
      kind =
        receipt.completion === 'evidenced' ? 'completed' : 'transport_failure';
    } else if (receipt && receipt.disposition !== 'unsent') {
      kind = receipt.disposition;
    }
    const projected: CheckedAttemptV3 = {
      attemptId,
      disposition: kind,
      completion: receipt?.completion ?? 'unproven',
      envelope: receipt?.envelope ?? null,
      participants: [],
    };
    for (const member of group.members) {
      const row = byCase.get(member.identity.caseId)?.work;
      const pointer = row?.participations.find(
        (entry) => entry.attemptId === attemptId,
      );
      if (!pointer) {
        return null;
      }
      if (
        !row ||
        !same(row.identity, member.identity) ||
        pointer.position !== member.position ||
        pointer.localId !== member.localId ||
        pointer.logicalCommandId !== attempt.logicalCommandId ||
        (state === 'settled') !== (pointer.disposition !== undefined) ||
        (pointer.disposition === 'accepted' &&
          (receipt?.envelope !== 'attributable' ||
            receipt.disposition !== 'completed' ||
            receipt.terminal === 'unproven' ||
            receipt.completion !== 'evidenced' ||
            receipt.delivery !== 'responded' ||
            row.accepted?.attemptId !== attemptId))
      ) {
        return null;
      }
      const observation = pointer.observation ?? {
        id: pointer.localId,
        present: false,
        structuralValid: false,
        rawOutcome: null,
        validation: null,
        factualEvidence: [],
      };
      const checked = checkedParticipantV3Schema.safeParse({
        ...observation,
        caseId: row.identity.caseId,
        admittedBasis: row.identity.basis,
      });
      if (
        !checked.success ||
        !participantIsConsistent(checked.data, projected, member.position)
      ) {
        return null;
      }
      projected.participants.push(checked.data);
    }
    if (state !== 'reserved' && receipt?.delivery !== 'unsent') {
      attempts.push(projected);
    }
  }
  for (const { caseId, work } of trace.cases) {
    if (
      work?.participations.some(
        ({ attemptId, position }) =>
          byId.get(attemptId)?.identity.group.members[position]?.identity
            .caseId !== caseId,
      )
    ) {
      return null;
    }
  }
  return { attempts, byId };
}

function checkOpinions(
  adjudication: Adjudication,
  cases: ReadonlyMap<string, Case>,
  physical: NonNullable<ReturnType<typeof projectPhysical>>,
  labels: ReturnType<
    typeof indexRows<DurableEvaluationLabelsV3['cases'][number]>
  >,
) {
  if (
    new Set(adjudication.cases.map(({ caseId }) => caseId)).size !==
    adjudication.cases.length
  ) {
    return null;
  }
  const byCase = new Map<
    string,
    { omissions: Opinion['omissions']; attempts: Map<string, Opinion> }
  >();
  for (const { caseId, basis, omissions, observations } of adjudication.cases) {
    const work = cases.get(caseId)?.work;
    const label = labels.get(caseId);
    if (
      !work ||
      !same(work.identity.basis, basis) ||
      label?.kind !== 'decision' ||
      new Set(omissions.map(({ ref, kind }) => ref + ':' + kind)).size !==
        omissions.length
    ) {
      return null;
    }
    const attempts = new Map<string, Opinion>();
    for (const item of observations) {
      const { attemptId, position, links, criticalFacts, technical } = item;
      const attempt = physical.byId.get(attemptId);
      const pointer = work.participations.find(
        (entry) => entry.attemptId === attemptId,
      );
      const observation = pointer?.observation;
      if (
        attempts.has(attemptId) ||
        !observation?.present ||
        pointer?.position !== position ||
        attempt?.identity.group.members[position]?.identity.caseId !== caseId ||
        attempt.receipt?.delivery !== 'responded' ||
        new Set(links.map(({ index }) => index)).size !== links.length ||
        new Set(criticalFacts.map(({ actual }) => hashIngestionJson(actual)))
          .size !== criticalFacts.length ||
        new Set(technical.map(({ actual }) => hashIngestionJson(actual)))
          .size !== technical.length
      ) {
        return null;
      }
      const decision =
        observation.validation?.kind === 'ok'
          ? observation.validation.value
          : null;
      if (
        links.some(({ index }) => !decision?.links[index]) ||
        criticalFacts.some(
          ({ actual }) =>
            !observation.factualEvidence.some(
              (fact) =>
                fact.disposition !== 'unavailable' && same(fact.claim, actual),
            ),
        ) ||
        technical.some(
          ({ actual, annotationId }) =>
            (annotationId !== null &&
              !label.technical.some(({ id }) => id === annotationId)) ||
            !(observation.validation?.rawTechnical ?? []).some(
              ({ claim }) =>
                actual.technology.toLowerCase() === claim.name.toLowerCase() &&
                actual.role === claim.role &&
                actual.requirement === claim.requirement &&
                actual.polarity === claim.polarity &&
                actual.evidence.some(
                  ({ field, segmentId, quote }) =>
                    field === 'description' &&
                    segmentId === claim.ref &&
                    (!decision ||
                      decision.technicalEvidence.some(
                        (evidence) =>
                          evidence.ref === segmentId &&
                          evidence.quote.includes(quote),
                      )),
                ),
            ),
        )
      ) {
        return null;
      }
      attempts.set(attemptId, {
        omissions,
        links,
        criticalFacts,
        claims: technical,
      });
    }
    byCase.set(caseId, { omissions, attempts });
  }
  return byCase;
}

export function scoreDurableScreeningEvaluationV3(
  trace: DurableScreeningTraceV3,
  labels: DurableEvaluationLabelsV3,
  adjudication: DurableEvaluationAdjudicationV3,
): DurableScreeningScoreV3 {
  const parsed = traceSchema.safeParse(trace);
  const reference = evaluationLabelsSchema.safeParse(labels);
  const oracle = opinionsSchema.safeParse(adjudication);
  if (!parsed.success || !reference.success || !oracle.success) {
    return refused;
  }
  const data = parsed.data;
  const { manifest } = data;
  const catalog = selectDurableCatalog(manifest);
  if (
    !catalog ||
    data.campaignDigest !== durableCampaignDigestV3(manifest) ||
    data.campaignDigest !== oracle.data.campaignDigest ||
    data.revision !== reference.data.revision ||
    manifest.cohort !== reference.data.cohort ||
    reference.data.cases.length !== catalog.size ||
    manifest.labelManifestDigest !== catalog.labels ||
    manifest.labelManifestDigest !== hashIngestionJson(reference.data)
  ) {
    return refused;
  }
  const expected = indexRows(reference.data.cases);
  const ordered =
    manifest.orderedCaseIds ?? reference.data.cases.map(({ caseId }) => caseId);
  if (
    data.cases.length !== ordered.length ||
    data.cases.some(
      ({ caseId }, index) => caseId !== ordered[index] || !expected.has(caseId),
    )
  ) {
    return refused;
  }
  const byCase = indexRows(data.cases);
  const cases = checkCases(data);
  const physical = projectPhysical(data, byCase);
  const notes =
    physical && checkOpinions(oracle.data, byCase, physical, expected);
  if (!cases || !physical || !notes) {
    return refused;
  }
  const scored = scoreCheckedScreeningV3(
    { cases, attempts: physical.attempts },
    expected,
    (caseId, attemptId) => {
      const note = notes.get(caseId);
      const opinion =
        attemptId === undefined ? undefined : note?.attempts.get(attemptId);
      return (
        opinion ?? {
          omissions: note?.omissions ?? [],
          links: [],
          claims: [],
          criticalFacts: [],
        }
      );
    },
    (caseId, attemptId) =>
      byCase
        .get(caseId)
        ?.work?.participations.find((entry) => entry.attemptId === attemptId)
        ?.ordinal ?? Infinity,
  );
  if (scored.kind !== 'ok') {
    return refused;
  }
  return { kind: 'scored', quality: { ...scored.value, mode: data.mode } };
}
