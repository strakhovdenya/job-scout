import { constants, type BigIntStats } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  candidateProfileSchema,
  isScreeningData,
  rankingDecisionsVersion,
} from '@job-scout/core';
import type { z } from 'zod';

interface CatalogWindow {
  signal: AbortSignal;
  monotonicNow: () => number;
  executionDeadlineMs: number;
}
const KiB = 1024;
const MiB = KiB * KiB;
const fixedCheckout = fileURLToPath(new URL('../../../../', import.meta.url));

function catalogError(): Error {
  return new Error('Invalid offline screening catalog');
}

function withinWindow(time: CatalogWindow, signal: AbortSignal): void {
  if (signal.aborted || time.monotonicNow() >= time.executionDeadlineMs) {
    throw catalogError();
  }
}

function sameFile(expected: BigIntStats, observed: BigIntStats): boolean {
  return (
    observed.isFile() &&
    expected.dev === observed.dev &&
    expected.ino === observed.ino &&
    expected.size === observed.size &&
    expected.mtimeNs === observed.mtimeNs &&
    expected.ctimeNs === observed.ctimeNs
  );
}

async function regularDirectory(path: string): Promise<void> {
  const stat = await lstat(path);
  if (
    !stat.isDirectory() ||
    stat.isSymbolicLink() ||
    resolve(await realpath(path)) !== resolve(path)
  ) {
    throw catalogError();
  }
}

async function readFileContents(
  root: string,
  name: string,
  maxBytes: number,
  time: CatalogWindow,
  signal: AbortSignal,
): Promise<unknown> {
  withinWindow(time, signal);
  const fixtures = join(root, 'fixtures');
  const catalog = join(fixtures, 'screening');
  const file = join(catalog, name);
  for (const component of [root, fixtures, catalog]) {
    await regularDirectory(component);
    withinWindow(time, signal);
  }
  const expected = await lstat(file, { bigint: true });
  if (
    !expected.isFile() ||
    expected.isSymbolicLink() ||
    expected.size > maxBytes ||
    resolve(await realpath(file)) !== resolve(file)
  ) {
    throw catalogError();
  }
  withinWindow(time, signal);
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    if (!sameFile(expected, await handle.stat({ bigint: true }))) {
      throw catalogError();
    }
    const bytes = Buffer.alloc(Number(expected.size) + 1);
    let offset = 0;
    while (offset < bytes.length) {
      withinWindow(time, signal);
      const { bytesRead } = await handle.read(
        bytes,
        offset,
        bytes.length - offset,
        offset,
      );
      if (bytesRead === 0) {
        break;
      }
      offset += bytesRead;
    }
    if (
      offset !== Number(expected.size) ||
      !sameFile(expected, await handle.stat({ bigint: true })) ||
      !sameFile(expected, await lstat(file, { bigint: true }))
    ) {
      throw catalogError();
    }
    withinWindow(time, signal);
    const text = new TextDecoder('utf-8', { fatal: true }).decode(
      bytes.subarray(0, offset),
    );
    const document: unknown = JSON.parse(text);
    if (!isScreeningData(document, 16, true)) {
      throw catalogError();
    }
    return document;
  } finally {
    await handle.close();
  }
}

function openCatalog(root: string, time: CatalogWindow) {
  const deadline = AbortSignal.timeout(
    Math.ceil(Math.max(0, time.executionDeadlineMs - time.monotonicNow())),
  );
  const signal = AbortSignal.any([time.signal, deadline]);
  return async function read<S extends z.ZodType>(
    name: string,
    maxBytes: number,
    schema: S,
  ): Promise<z.output<S>> {
    withinWindow(time, signal);
    const failure = Promise.withResolvers<never>();
    const abort = () => {
      failure.reject(catalogError());
    };
    signal.addEventListener('abort', abort, { once: true });
    try {
      const document = await Promise.race([
        readFileContents(root, name, maxBytes, time, signal),
        failure.promise,
      ]);
      withinWindow(time, signal);
      return schema.parse(document);
    } finally {
      signal.removeEventListener('abort', abort);
    }
  };
}

export async function loadHeldOutScreeningInputs(
  time: CatalogWindow,
  root = fixedCheckout,
) {
  return loadDurableScreeningInputs('held-out', time, root);
}

export type DurableInputCatalog =
  'held-out' | 'tuning' | 'tuning.b2-anchors-v1';

export async function loadDurableScreeningInputs(
  catalog: DurableInputCatalog,
  time: CatalogWindow,
  root = fixedCheckout,
) {
  const { evaluationInputsSchema } =
    await import('./evaluation-catalog-contracts.ts');
  const read = openCatalog(root, time);
  const profile = await read('profile.json', 64 * KiB, candidateProfileSchema);
  const inputs = await read(
    catalog + '.inputs.json',
    4 * MiB,
    evaluationInputsSchema,
  );
  return { profile, inputs };
}

export async function loadRankingEvaluationInputs(
  time: CatalogWindow,
  root = fixedCheckout,
  schemaVersion: 'ranking-v1' | typeof rankingDecisionsVersion = 'ranking-v1',
) {
  const { rankingEvaluationInputsSchema, decisionsEvaluationInputsSchema } =
    await import('./evaluation-catalog-contracts.ts');
  const read = openCatalog(root, time);
  const profile = await read('profile.json', 64 * KiB, candidateProfileSchema);
  const file = schemaVersion + '.inputs.json';
  const inputs =
    schemaVersion === rankingDecisionsVersion
      ? await read(file, 4 * MiB, decisionsEvaluationInputsSchema)
      : await read(file, 4 * MiB, rankingEvaluationInputsSchema);
  return { profile, inputs };
}

export async function loadScreeningCatalog(
  cohort: unknown,
  time: CatalogWindow,
  root = fixedCheckout,
) {
  if (cohort !== 'held-out' && cohort !== 'tuning' && cohort !== 'scope') {
    throw catalogError();
  }
  const read = openCatalog(root, time);
  const profile = await read('profile.json', 64 * KiB, candidateProfileSchema);
  const {
    cohortSchema: cohorts,
    evaluationAdjudicationSchema,
    evaluationInputsSchema,
    evaluationLabelsSchema,
    evaluationScriptsSchema,
    significantIdentity,
  } = await import('./evaluate.ts');
  const inputs = await read(
    cohort + '.inputs.json',
    4 * MiB,
    evaluationInputsSchema,
  );
  const scripts = await read(
    cohort + '.scripts.json',
    4 * MiB,
    evaluationScriptsSchema,
  );
  const scriptCases = new Set(scripts.cases.map(({ caseId }) => caseId));
  if (
    inputs.cohort !== cohort ||
    scripts.cohort !== cohort ||
    scripts.revision !== inputs.revision ||
    scriptCases.size !== inputs.cases.length ||
    inputs.cases.some(({ caseId }) => !scriptCases.has(caseId))
  ) {
    throw catalogError();
  }

  const ids = new Set(inputs.cases.map(({ caseId }) => caseId));
  const observations = new Set(
    inputs.cases.map(({ vacancy }) => significantIdentity(vacancy)),
  );
  for (const otherCohort of cohorts.options) {
    if (otherCohort === cohort) {
      continue;
    }
    const other = await read(
      otherCohort + '.inputs.json',
      4 * MiB,
      evaluationInputsSchema,
    );
    if (other.cohort !== otherCohort) {
      throw catalogError();
    }
    for (const { caseId, vacancy } of other.cases) {
      const identity = significantIdentity(vacancy);
      if (ids.has(caseId) || observations.has(identity)) {
        throw catalogError();
      }
      ids.add(caseId);
      observations.add(identity);
    }
  }

  const labels = await read(
    cohort + '.labels.json',
    256 * KiB,
    evaluationLabelsSchema,
  );
  if (
    labels.cohort !== cohort ||
    labels.revision !== inputs.revision ||
    labels.cases.length !== inputs.cases.length ||
    labels.cases.some(({ caseId }) => !scriptCases.has(caseId))
  ) {
    throw catalogError();
  }
  const adjudication = await read(
    cohort + '.adjudication.json',
    256 * KiB,
    evaluationAdjudicationSchema,
  );
  if (
    adjudication.cohort !== cohort ||
    adjudication.revision !== inputs.revision ||
    adjudication.cases.length !== inputs.cases.length ||
    adjudication.cases.some(({ caseId }) => !scriptCases.has(caseId))
  ) {
    throw catalogError();
  }
  return { profile, inputs, scripts, labels, adjudication };
}
