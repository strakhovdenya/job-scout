import { loadRuntimeConfig } from '@job-scout/core';
import { createFirestore } from '../client.ts';
import { assertLocalEmulatorTarget, probeEmulator } from '../emulator.ts';
import {
  loadSyntheticVacancyDataset,
  seedSyntheticVacancies,
} from '../seed.ts';

const datasetUrl = new URL(
  '../../../../fixtures/synthetic-vacancies.json',
  import.meta.url,
);

try {
  const config = loadRuntimeConfig(process.env);
  const target = assertLocalEmulatorTarget(config);
  if (target.projectId === 'demo-job-scout-first-test') {
    throw new Error('The private first-test dataset cannot be seeded');
  }
  await probeEmulator(target);
  const dataset = await loadSyntheticVacancyDataset(datasetUrl);
  const db = createFirestore(config);
  const count = await seedSyntheticVacancies(db, dataset).finally(() =>
    db.terminate(),
  );
  console.log(
    JSON.stringify({
      severity: 'INFO',
      message: 'Seeded synthetic vacancies into the Firestore emulator.',
      projectId: target.projectId,
      count,
    }),
  );
} catch (error: unknown) {
  console.error(
    JSON.stringify({
      severity: 'ERROR',
      message: 'Seeding failed.',
      error: error instanceof Error ? error.message : String(error),
    }),
  );
  process.exitCode = 1;
}
