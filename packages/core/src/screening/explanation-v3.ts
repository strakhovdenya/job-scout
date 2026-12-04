import { sameValues } from './evidence.ts';
import { displayCountryV3 } from './evidence-v3.ts';
import type { ScreeningDecisionV3 } from './decision-contracts-v3.ts';
import type { ScreeningProfileRefV3 } from './input-v3.ts';
import type { SourceFact } from './input.ts';

const tierLabels = {
  commercial_production: 'commercial production experience',
  independent: 'independent experience',
  portfolio: 'portfolio experience',
  training: 'training',
};

function describeAnchor(anchor: ScreeningProfileRefV3): string {
  switch (anchor.kind) {
    case 'direction':
      return anchor.label;
    case 'experience':
      return tierLabels[anchor.tier] + ' in ' + anchor.roleFamily;
    case 'skill':
      return anchor.label;
    case 'rule':
      switch (anchor.rule.kind) {
        case 'eligible_work_country':
          return (
            'profile work countries (' +
            anchor.rule.countries.map(displayCountryV3).join(', ') +
            ')'
          );
        case 'allowed_work_arrangement':
          return (
            'profile work arrangements (' + anchor.rule.modes.join(', ') + ')'
          );
        case 'allowed_employment_arrangement':
          return (
            'profile employment arrangements (' +
            anchor.rule.modes.join(', ') +
            ')'
          );
      }
  }
}

function describeRelation(link: ScreeningDecisionV3['links'][number]): string {
  const experienceRoles = new Set(
    link.profileRefs.flatMap((anchor) =>
      anchor.kind === 'experience' ? [anchor.roleFamily] : [],
    ),
  );
  const anchors = link.profileRefs
    .filter(
      (anchor) =>
        anchor.kind !== 'direction' || !experienceRoles.has(anchor.label),
    )
    .map(describeAnchor)
    .join(' and ');
  switch (link.relation) {
    case 'supports':
      return 'The cited duties support exploration based on ' + anchors + '.';
    case 'transfers':
      return (
        'The cited duties draw on transferable profile evidence in ' +
        anchors +
        '.'
      );
    case 'gap':
      return (
        'The cited requirement remains unconfirmed in the supplied profile, which documents ' +
        anchors +
        '.'
      );
    case 'uncertain':
      return anchors
        ? 'The cited condition needs clarification in relation to ' +
            anchors +
            '.'
        : 'The cited condition needs clarification.';
    case 'conflicts':
      return 'The cited duties or conditions conflict with ' + anchors + '.';
  }
}

function describeFact(fact: SourceFact): string | undefined {
  switch (fact.kind) {
    case 'employer_country':
      if (fact.value.kind === 'stated') {
        return (
          'Employer location is ' + displayCountryV3(fact.value.code) + '.'
        );
      }
      break;
    case 'work_location':
      switch (fact.value.kind) {
        case 'worldwide':
          return 'The source lists worldwide work.';
        case 'countries':
          return (
            'Source work countries include ' +
            fact.value.values.map(displayCountryV3).join(', ') +
            '.'
          );
        case 'wording':
          return fact.value.text;
      }
      break;
    case 'timezone':
      if (fact.value.kind === 'unrestricted') {
        return 'The source lists no timezone restriction.';
      }
      if (fact.value.kind === 'offsets') {
        const offsets = fact.value.hours.map(
          (hour) => 'UTC' + (hour >= 0 ? '+' : '') + String(hour),
        );
        return 'Source timezones are ' + offsets.join(', ') + '.';
      }
      break;
    case 'required_languages':
    case 'contractual_eligibility':
      if (fact.value.kind === 'stated') {
        return fact.value.text;
      }
      break;
    case 'employment_types':
      if (fact.value?.length) {
        return 'Source employment types include ' + fact.value.join(', ') + '.';
      }
      break;
    case 'posting_language':
      if (fact.value.kind === 'stated') {
        return 'Posting language is ' + fact.value.code + '.';
      }
      break;
  }
  return undefined;
}

export function renderScreeningReasonsV3(
  decision: Omit<ScreeningDecisionV3, 'reasons'>,
  conditions: readonly string[],
  criticalQuotes: readonly string[],
  coverage: string,
): string[] {
  const reasons = new Set<string>();
  const quotes = new Set<string>();
  for (const link of decision.links) {
    reasons.add(describeRelation(link));
    for (const { quote } of link.evidence) {
      quotes.add(quote);
    }
  }
  for (const quote of [...conditions, ...criticalQuotes]) {
    quotes.add(quote);
  }
  for (const fact of decision.sourceFacts) {
    if (fact.kind === 'work_location' && fact.value.kind === 'countries') {
      const { values } = fact.value;
      if (
        decision.critical.some(
          (claim) =>
            claim.kind === 'work_countries' &&
            claim.ref !== fact.segmentId &&
            sameValues(claim.values, values),
        )
      ) {
        continue;
      }
    }
    const rendered = describeFact(fact);
    if (rendered && !quotes.has(rendered)) {
      reasons.add(rendered);
    }
  }
  for (const quote of quotes) {
    reasons.add('“' + quote + '”');
  }
  const countries = new Set(
    decision.critical
      .filter(({ kind }) => kind === 'work_countries')
      .flatMap(({ values }) => values),
  );
  const workLocation = decision.sourceFacts.find(
    (entry) => entry.kind === 'work_location',
  );
  if (workLocation?.value.kind === 'countries') {
    for (const country of workLocation.value.values) {
      countries.add(country);
    }
  }
  for (const country of countries) {
    const status =
      decision.authorization.find((entry) => entry.country === country)
        ?.state ?? 'unknown';
    reasons.add(
      'Profile work authorization for ' +
        displayCountryV3(country) +
        ' is ' +
        status +
        '.',
    );
  }
  if (coverage === 'excerpt_only') {
    reasons.add('The source supplied an excerpt.');
  } else if (coverage === 'missing') {
    reasons.add('The source supplied no description.');
  }
  return [...reasons];
}
