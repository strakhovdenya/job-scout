import { expect, it, vi } from 'vitest';
import { projectPrivateReportFromSource } from './private-report.ts';
import { example, reply } from './test-fixtures/ranking-decisions/campaign.ts';
import { sourceFixture } from './test-fixtures/source-ranking/emulator.ts';
import {
  applied,
  epoch,
  observation,
  runId,
} from './test-fixtures/source-ranking/records.ts';

it('projects the bounded durable view with a compatible accepted rank and a displayable unranked vacancy', async () => {
  const env = await sourceFixture(1, ({ response }) => {
    response.end(reply());
  });
  const first = observation('81031', {
    title: 'Synthetic data engineer',
    employerName: 'Synthetic Queue Company',
  });
  const second = observation('81032', {
    title: 'Synthetic platform maintainer',
    employerName: 'Synthetic Tool Company',
  });
  await env.ingest([second, first]);
  const source = env.source();
  for (const { identity } of [first, second]) {
    await source.recordFixtureAuthority(
      applied(await env.retained(identity.recordId)),
    );
  }

  const rankedPage = await env.run({ itemLimit: 1 });
  const ranked = rankedPage.ranked[0];
  if (!ranked || !rankedPage.continuation) {
    throw new Error('Expected one settled rank with a retained continuation');
  }
  const unranked = ranked.recordId === first.identity.recordId ? second : first;
  const rankedVacancy =
    ranked.recordId === first.identity.recordId ? first : second;
  const tail = await source.listCandidates({
    ...env.access(),
    limit: 1,
    continuation: rankedPage.continuation,
  });
  expect(
    tail.candidates.map(({ vacancy }) => vacancy.identity.recordId),
  ).toEqual([unranked.identity.recordId]);
  expect(tail.continuation).toBeNull();

  const readView = vi.spyOn(source, 'readPrivateReportView');
  const readRank = vi.spyOn(source, 'readCurrentRank');
  const report = await projectPrivateReportFromSource(
    {
      ...env.access(),
      limit: 2,
      profile: example.profile,
      runId,
      createdAtMs: epoch,
    },
    source,
  );

  expect(readView).toHaveBeenCalled();
  expect(
    readRank.mock.calls.map(([input]) => input.member.identity.recordId),
  ).toContain(ranked.recordId);
  expect(env.server.requests).toHaveLength(1);
  if (report.kind !== 'complete') {
    throw new Error(
      'Expected the verified two-record view to produce a report',
    );
  }
  const { markdown } = report;
  expect(markdown).toContain(rankedVacancy.content.title);
  expect(markdown).toContain(unranked.content.title);
  expect(markdown).toContain(ranked.recordId);
  expect(markdown).toContain(unranked.identity.recordId);
  expect(markdown).toMatch(/\branked\b[^\n0-9]*1\b/iu);
  expect(markdown).toMatch(/\bunranked\b[^\n0-9]*1\b/iu);
  expect(markdown).toMatch(/\b74\.9\b/u);
  expect(markdown).toMatch(/\bnot ranked\b/iu);
});
