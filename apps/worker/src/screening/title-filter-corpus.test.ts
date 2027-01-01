import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  compileCandidateFilter,
  diagnoseCandidateFilter,
  type CandidateFilterRules,
} from '../ingestion/sources/candidate-filter.ts';

interface TitleCorpusFixture {
  readonly keep: readonly string[];
  readonly drop: readonly string[];
}

interface CorpusMismatch {
  readonly title: string;
  readonly reason: string;
  readonly keyword: string | null;
}

interface CorpusEvaluation {
  readonly falseNegatives: readonly CorpusMismatch[];
  readonly falsePositives: readonly CorpusMismatch[];
}

const CORPUS_FIXTURE = JSON.parse(
  readFileSync(
    new URL('./title-filter-corpus.fixture.json', import.meta.url),
    'utf8',
  ),
) as TitleCorpusFixture;

export const APPROVED_TITLE_INCLUDE_KEYWORDS: readonly string[] = [
  'software engineer',
  'software developer',
  'software engineering',
  'backend engineer',
  'back end engineer',
  'backend developer',
  'back end developer',
  'frontend engineer',
  'front end engineer',
  'frontend developer',
  'front end developer',
  'fullstack engineer',
  'full stack engineer',
  'fullstack developer',
  'full stack developer',
  'web engineer',
  'web developer',
  'product engineer',
  'product developer',
  'application engineer',
  'application developer',
  'javascript engineer',
  'javascript developer',
  'typescript engineer',
  'typescript developer',
  'react engineer',
  'react developer',
  'node engineer',
  'node developer',
  'nodejs engineer',
  'nodejs developer',
  'node js engineer',
  'node js developer',
  'nextjs engineer',
  'next js engineer',
  'nextjs developer',
  'next js developer',
  'ui engineer',
  'ui developer',
  'developer',
  'programmer',
  'frontend',
  'front end',
  'backend',
  'back end',
  'fullstack',
  'full stack',
  'typescript',
  'javascript',
  'react',
  'nodejs',
  'nextjs',
  'next js',
  'ai engineer',
];

export const APPROVED_TITLE_EXCLUDE_KEYWORDS: readonly string[] = [
  'principal',
  'staff',
  'lead',
  'leader',
  'distinguished',
  'fellow',
  'architect',
  'head',
  'director',
  'vp',
  'vice president',
  'chief',
  'cto',
  'cpo',
  'ceo',
  'manager',
  'founding',
  'intern',
  'internship',
  'working student',
  'werkstudent',
  'trainee',
  'apprentice',
  'apprenticeship',
  'student',
  'co op',
  'coop',
  'fellowship',
  'platform engineer',
  'platform engineering',
  'platform quality',
  'platform security',
  'platform operations',
  'platform team',
  'platform migrations',
  'data platform',
  'cloud platform',
  'storage platform',
  'linux platform',
  'blockchain platform',
  'trading platform',
  'security platform',
  'developer platform',
  'ai platform',
  'fraud prevention',
  'forward deployed',
  'design engineer',
  'ux designer',
  'ui designer',
  'product designer',
  'quality assurance',
  'quality engineer',
  'qa engineer',
  'qa',
  'qe',
  'test engineer',
  'test automation',
  'test engineering',
  'test development',
  'testing engineer',
  'sdet',
  'finops',
  'devops',
  'devsecops',
  'sre',
  'site reliability',
  'reliability engineer',
  'infrastructure engineer',
  'search infrastructure',
  'foundational infrastructure',
  'production infrastructure',
  'it infrastructure',
  'software engineer infrastructure',
  'network engineer',
  'networking',
  'edge networking',
  'linux software engineer',
  'kernel',
  'embedded',
  'firmware',
  'hardware',
  'robotics engineer',
  'rf',
  'fpga',
  'asic',
  'silicon',
  'electrical engineer',
  'mechanical engineer',
  'environmental engineer',
  'flight performance',
  'flight dynamics',
  'manufacturing engineer',
  'solutions engineer',
  'solution engineer',
  'sales engineer',
  'presales',
  'pre sales',
  'value engineer',
  'field engineer',
  'support engineer',
  'customer engineer',
  'systems engineer',
  'system engineer',
  'corporate it',
  'sysadmin',
  'helpdesk',
  'it support',
  'security engineer',
  'secops',
  'appsec',
  'infosec',
  'cybersecurity',
  'code security',
  'performance engineer',
  'benchmarking',
  'data engineer',
  'data scientist',
  'data analyst',
  'analytics engineering',
  'growth analyst',
  'machine learning',
  'ml',
  'mlops',
  'ai researcher',
  'research scientist',
  'research engineer',
  'ios',
  'android',
  'mobile',
  'flutter',
  'react native',
  'swift',
  'kotlin',
  'dba',
  'database engineer',
  'software engineer database',
  'database query',
  'database systems',
  'databases',
  'postgres',
  'postgresql',
  'multigres',
  'orioledb',
  'sap',
  'salesforce',
  'workday',
  'servicenow',
  'netsuite',
  'erp',
  'crm',
  'sharepoint',
  'mainframe',
  'cobol',
  'blockchain',
  'web3',
  'smart contract',
  'solidity',
  'crypto',
  'game developer',
  'game engineer',
  'unity',
  'unreal',
  'compiler',
  'build engineer',
  'release engineer',
  'developer advocate',
  'developer relations',
  'devrel',
  'technical writer',
  'business development',
  'business developer',
  'ad technology',
  'account executive',
  'recruiter',
  'marketing',
  'legal',
  'finance',
  'hr',
  'customer success',
  'support',
  'warehouse',
  'payroll',
  'operations technology',
  'revenue operations',
  'product manager',
  'project manager',
  'program manager',
  'scrum master',
  'agile coach',
  'java',
  'python',
  'golang',
  'go',
  'rust',
  'c++',
  'cpp',
  'ruby',
  'php',
  'scala',
  'elixir',
  'erlang',
  'haskell',
  'perl',
  'delphi',
  'abap',
  'dotnet',
  'c#',
  'csharp',
  'objective c',
  'clojure',
  'groovy',
  'dart',
];

function evaluateTitleCorpus(
  corpus: TitleCorpusFixture,
  rules: Pick<
    CandidateFilterRules,
    'titleIncludeKeywords' | 'titleExcludeKeywords'
  >,
): CorpusEvaluation {
  const compiled = compileCandidateFilter(rules);
  const falseNegatives: CorpusMismatch[] = [];
  const falsePositives: CorpusMismatch[] = [];

  for (const title of corpus.keep) {
    const diagnosis = diagnoseCandidateFilter({ title }, compiled);
    if (!diagnosis.matched) {
      falseNegatives.push({
        title,
        reason: diagnosis.reason,
        keyword: diagnosis.matchedKeyword,
      });
    }
  }

  for (const title of corpus.drop) {
    const diagnosis = diagnoseCandidateFilter({ title }, compiled);
    if (diagnosis.matched) {
      falsePositives.push({
        title,
        reason: 'title_include',
        keyword: diagnosis.matchedIncludeKeyword,
      });
    }
  }

  return { falseNegatives, falsePositives };
}

function formatCorpusDiagnosticReport(evaluation: CorpusEvaluation): string {
  const lines: string[] = [];
  const keywordCounts = new Map<string, number>();

  const recordKeyword = (label: string) => {
    keywordCounts.set(label, (keywordCounts.get(label) ?? 0) + 1);
  };

  if (evaluation.falseNegatives.length > 0) {
    lines.push(
      `FALSE NEGATIVES (KEEP erroneously dropped: ${String(evaluation.falseNegatives.length)}):`,
    );
    for (const item of evaluation.falseNegatives.slice(0, 30)) {
      const rule =
        item.keyword === null ? item.reason : `${item.reason}:${item.keyword}`;
      recordKeyword(rule);
      lines.push(`  - [${rule}] ${item.title}`);
    }
    for (const item of evaluation.falseNegatives.slice(30)) {
      const rule =
        item.keyword === null ? item.reason : `${item.reason}:${item.keyword}`;
      recordKeyword(rule);
    }
  }

  if (evaluation.falsePositives.length > 0) {
    lines.push(
      `FALSE POSITIVES (DROP erroneously kept: ${String(evaluation.falsePositives.length)}):`,
    );
    for (const item of evaluation.falsePositives.slice(0, 30)) {
      const rule =
        item.keyword === null ? item.reason : `${item.reason}:${item.keyword}`;
      recordKeyword(rule);
      lines.push(`  - [${rule}] ${item.title}`);
    }
    for (const item of evaluation.falsePositives.slice(30)) {
      const rule =
        item.keyword === null ? item.reason : `${item.reason}:${item.keyword}`;
      recordKeyword(rule);
    }
  }

  if (keywordCounts.size > 0) {
    const top = [...keywordCounts.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, 10);
    lines.push('TOP OFFENDING RULES:');
    for (const [rule, count] of top) {
      lines.push(`  - ${rule}: ${String(count)}`);
    }
  }

  return lines.join('\n');
}

describe('title-filter-corpus regression suite', () => {
  it('classifies all approved anonymized titles and produces structured diagnostics on regression', () => {
    expect(CORPUS_FIXTURE.keep).toHaveLength(411);
    expect(CORPUS_FIXTURE.drop).toHaveLength(817);

    // Ensure no title appears in both keep and drop
    const keepSet = new Set(CORPUS_FIXTURE.keep);
    for (const dropTitle of CORPUS_FIXTURE.drop) {
      expect(keepSet.has(dropTitle)).toBe(false);
    }

    const evaluation = evaluateTitleCorpus(CORPUS_FIXTURE, {
      titleIncludeKeywords: APPROVED_TITLE_INCLUDE_KEYWORDS,
      titleExcludeKeywords: APPROVED_TITLE_EXCLUDE_KEYWORDS,
    });

    const report = formatCorpusDiagnosticReport(evaluation);
    expect(evaluation.falseNegatives, report).toStrictEqual([]);
    expect(evaluation.falsePositives, report).toStrictEqual([]);

    // Verify diagnostic report surfaces exact rule attribution when rules regress
    const regressed = evaluateTitleCorpus(
      {
        keep: ['Senior Software Engineer, Fullstack (Repayments UX)'],
        drop: ['FinOps Engineer', 'Multigres Engineer'],
      },
      {
        titleIncludeKeywords: ['engineer'],
        titleExcludeKeywords: ['ux'],
      },
    );
    expect(regressed.falseNegatives).toHaveLength(1);
    expect(regressed.falsePositives).toHaveLength(2);

    const regressionReport = formatCorpusDiagnosticReport(regressed);
    expect(regressionReport).toContain(
      'FALSE NEGATIVES (KEEP erroneously dropped: 1):',
    );
    expect(regressionReport).toContain(
      '[title_exclude:ux] Senior Software Engineer, Fullstack (Repayments UX)',
    );
    expect(regressionReport).toContain(
      'FALSE POSITIVES (DROP erroneously kept: 2):',
    );
    expect(regressionReport).toContain(
      '[title_include:engineer] FinOps Engineer',
    );
    expect(regressionReport).toContain(
      '[title_include:engineer] Multigres Engineer',
    );
    expect(regressionReport).toContain('TOP OFFENDING RULES:');
    expect(regressionReport).toContain('title_include:engineer: 2');
    expect(regressionReport).toContain('title_exclude:ux: 1');
  });
});
