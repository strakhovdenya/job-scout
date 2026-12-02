# Task A revision 4 public contracts

This appendix specifies the offline implementation contract for Early M3 Task A Issue revision 4. It supplements the [approved PRD](m3-early-screening-prd.md) and [technical plan](m3-early-screening-technical-plan.md). The Issue identifies the approved appendix bytes by SHA-256. Interfaces here are specification examples. Revision 4 clarifies complete-context admission for hard-conflict proof and defines the projection of accepted reason summaries. The revision 3 appendix remains in Git history.

## Contract notation and bounded values

The shapes below are the runtime contract. The named schema table gives the Zod exports and associated inferred public types. Use strict objects and tagged unions, preserving full validation of nested shapes. Use aliases for shared values and preserve existing Core exports. Declarations specify only public data and effect boundaries. All fields are required unless optionality is stated, null means explicitly unknown or unavailable, and all numbers are finite. Lists are ordered unless marked set-like. Successful detached capability views and snapshots are deeply immutable. The other DTOs describe detached data values. JSON inputs are bounded plain data with no unexpected or prototype-related keys, accessors or inherited data. Refuse ill-formed UTF-16 (unpaired surrogates, including escaped ones after JSON decode) before canonicalization or byte accounting for accepted data. Do not normalize vacancy quotes. Use scalar counts and emitted UTF-8 bytes separately.

- `Id` is 1–64 lowercase ASCII characters, first alphanumeric, with remaining characters alphanumeric, dot, underscore or hyphen. `Sha256` is 64 lowercase hex characters. `Instant` reuses millisecond UTC validation. `SafeInt` is a nonnegative safe integer. `Country` is an exact member of the supported alpha-2 vocabulary below. Membership identifies a country or area. Eligibility requires authoritative evidence.
- `Text` is nonblank, trimmed, NFC, at most 192 UTF-8 bytes, with no C0/C1, DEL or bidi formatting controls. Use BCP 47 tags accepted by Intl.getCanonicalLocales, then store the canonical tag, up to 63 ASCII characters. `Month` is valid YYYY-MM (0001–9999). `Cefr` is A1, A2, B1, B2, C1 or C2 in that order. `Verdict` reuses the three existing `ScreeningOutcome` tags.
- `Problem = { code: ProblemCode; field: SafeField | null }`. `SafeField` is exactly `profile`, `profile.schemaVersion`, `profile.profileRevision`, `profile.directions`, `profile.experience`, `profile.transferableSkills`, `profile.work`, `profile.seniorities`, `profile.languages`, `profile.hardConstraints`, `profile.softPreferences`, `vacancy`, `vacancy.identity`, `vacancy.content`, `vacancy.description`, `request`, `response`, `evidence`, `evaluation`, `catalog`, `environment` or `arguments`. Map error paths through this vocabulary. Never surface Zod issues or unknown keys verbatim.
- Generic result notation: `Result<T> = { kind: 'ok'; value: T } | { kind: 'unresolved'; problem: Problem }`. ProblemCode is the union of the exact Core, Agent and Worker code lists below. Use the narrower code set described for each operation. Reject unknown JSON keys including **proto**, prototype and constructor. Check finite size and depth without invoking input accessors. All typed faults leave the verdict absent and allow only bounded safe diagnostics.

```ts
type WorkMode = 'remote' | 'hybrid' | 'onsite';
type EmploymentMode = 'full_time' | 'part_time' | 'contract_b2b' | 'freelance';
type Seniority = 'junior' | 'junior_plus' | 'middle' | 'senior';
type EvidenceTier = 'commercial_production' | 'independent' | 'portfolio' | 'training';
type LanguageLevel = { kind: 'native' | 'unknown' } | { kind: 'cefr'; low: Cefr; high: Cefr };
type Direction = {
  id: Id;
  label: Text;
  responsibilities: readonly Text[];
  technologyAliases: readonly Text[];
  contextTerms: readonly Text[];
};
type Experience = {
  id: Id;
  tier: EvidenceTier;
  roleFamily: Text;
  technologies: readonly Text[];
  capabilities: readonly Text[];
  fromMonth: Month | null;
  toMonth: Month | null;
};
type TransferableSkill = { label: Text; experienceIds: readonly Id[] };
type Authorization = { country: Country; state: 'authorized' | 'unknown' };
type ProfileLanguage = {
  tag: string;
  level: LanguageLevel;
  workingUse: boolean | null;
  improving: boolean | null;
};
type HardConstraint =
  | { kind: 'eligible_work_country'; id: Id; countries: readonly Country[] }
  | { kind: 'allowed_work_arrangement'; id: Id; modes: readonly WorkMode[] }
  | { kind: 'allowed_employment_arrangement'; id: Id; modes: readonly EmploymentMode[] };
type SoftPreference =
  | { kind: 'preferred_employer_regions'; regions: readonly Country[] }
  | { kind: 'preferred_work_modes'; modes: readonly WorkMode[] }
  | { kind: 'preferred_employment_modes'; modes: readonly EmploymentMode[] }
  | {
      kind: 'complementary_technology' | 'outside_direction_technology';
      technologies: readonly Text[];
    };
type CandidateProfileV1 = {
  schemaVersion: 1;
  profileRevision: Id;
  directions: { primary: readonly Direction[]; additional: readonly Direction[] };
  experience: readonly Experience[];
  transferableSkills: readonly TransferableSkill[];
  work: {
    country: Country;
    locality: Text | null;
    authorization: readonly Authorization[];
    hybridRadiusKm: SafeInt | null;
    arrangements: readonly WorkMode[];
    employment: readonly EmploymentMode[];
  };
  seniorities: readonly Seniority[];
  languages: readonly ProfileLanguage[];
  hardConstraints: readonly HardConstraint[];
  softPreferences: readonly SoftPreference[];
};
type CandidateProfileIdentityV1 = { schemaVersion: 1; profileRevision: Id; sha256: Sha256 };
type ScreeningVacancyInputV1 = { observation: VacancyObservation; revision: number };
type Coverage = 'full_as_supplied' | 'excerpt_only' | 'missing';
type EvidenceRef = { field: 'title' | 'description' | 'source_fact'; segmentId: Id; quote: string };
type ScreeningTextSegment =
  | { field: 'title'; segmentId: 'title'; text: string }
  | { field: 'description'; segmentId: Id; text: string };
type WorkLocationValue =
  | { kind: 'unknown' | 'worldwide' }
  | { kind: 'countries'; values: readonly Country[] }
  | { kind: 'wording'; text: string };
type TimezoneValue =
  { kind: 'unknown' | 'unrestricted' } | { kind: 'offsets'; hours: readonly number[] };
type SourceWording = { kind: 'unknown' } | { kind: 'stated'; text: string };
type SourceCountry = { kind: 'unknown' } | { kind: 'stated'; code: Country };
type PostingLanguage = { kind: 'unknown' } | { kind: 'stated'; code: string };
type SourceFact =
  | { kind: 'work_location'; segmentId: 'work-location'; value: WorkLocationValue }
  | { kind: 'timezone'; segmentId: 'timezone'; value: TimezoneValue }
  | { kind: 'required_languages'; segmentId: 'required-languages'; value: SourceWording }
  | { kind: 'contractual_eligibility'; segmentId: 'contractual-eligibility'; value: SourceWording }
  | { kind: 'employment_types'; segmentId: 'employment-types'; value: readonly string[] | null }
  | { kind: 'employer_country'; segmentId: 'employer-country'; value: SourceCountry }
  | { kind: 'posting_language'; segmentId: 'posting-language'; value: PostingLanguage };
type CompactDirection = Omit<Direction, 'label'>;
type CompactExperience = Omit<Experience, 'fromMonth' | 'toMonth'>;
type CompactProfileV1 = {
  directions: { primary: readonly CompactDirection[]; additional: readonly CompactDirection[] };
  experience: readonly CompactExperience[];
  transferableSkills: readonly TransferableSkill[];
  work: {
    country: Country;
    authorization: readonly Authorization[];
    arrangements: readonly WorkMode[];
    employment: readonly EmploymentMode[];
    hybridEligible: boolean | null;
  };
  seniorities: readonly Seniority[];
  languages: readonly ProfileLanguage[];
  hardConstraints: readonly HardConstraint[];
  softPreferences: readonly SoftPreference[];
};
type ScreeningInputV1 = {
  contractVersion: 1;
  profile: CompactProfileV1;
  vacancy: {
    coverage: Coverage;
    segments: readonly ScreeningTextSegment[];
    facts: readonly SourceFact[];
  };
};
type ScreeningBasisIdentityV1 = {
  recordId: RecordId;
  revision: number;
  significantHash: Sha256;
  observationHash: Sha256;
  profile: CandidateProfileIdentityV1;
  inputHash: Sha256;
};
```

**Profile rules.** At most 16 directions per class, 32 experience entries, 32 transferable entries, 16 languages, 16 hard rules and 32 soft preferences. At least one active direction overall and at least one responsibility per direction. Each direction text list, experience technology/capability list, transferable reference list and soft technology/region list has at most 16 items. Transfer links and preference operands are nonempty. Authorization ≤16, seniority ≤4, work modes ≤3 and employment modes ≤4. Hard country operands ≤16, work modes ≤3 and employment modes ≤4. Set-like fields are country/mode/seniority/authorization/language/constraint/preference/experience/direction membership, technology and context terms, capabilities and transferable reference membership. Sort by canonical value or stable discriminator/ID and reject duplicates after normalization. Preserve responsibility sentence order. Reject duplicate direction IDs across classes, dangling or duplicate transfer references, CEFR or month inversions, contradictory constraints in the same dimension (empty combined intersection), duplicate preference kind, conflicting authorization, unknown keys and versions. Nullable profile scalars may be absent on input and become null in the parsed output. Required arrays and tags remain explicit. Compute identity as SHA-256 via hashIngestionJson of the complete validated normalized profile, including schemaVersion and profileRevision. A changed effective value with the same revision changes the hash. Identities only appear locally or as validated synthetic manifest identities.

**Normalized evidence and snapshot.** Use the strict existing vacancyObservationSchema in ScreeningVacancyInputV1 and require a positive safe revision. The fixed synthetic catalog supplies the revision. Its identity is scoped to the passed fixture and does not attest vendor freshness. Retain the checked source identity and a detached immutable snapshot of the exact authoritative observation and normalized parsed profile. Compute significantHash with hashIngestionJson(projectSignificantContent(observation.content)), observationHash with hashIngestionJson(observation) and inputHash with hashIngestionJson of the exact ScreeningInputV1. The significant projection collapses meaningful source formatting differences by its existing rules. The separately bound exact observation covers text and provenance that the significant projection intentionally omits. Verify the whole detached basis at the boundary before validating its claims.

Use title then the original normalized description paragraphs split on double newline in order. IDs are title and d-1 through d-256. Skip blank paragraphs without rejoining or renumbering later source positions. Empty and unsafe title are invalid. Keep full_as_supplied, excerpt_only and missing distinct. No description segments when missing. A wholly removed boilerplate paragraph supplies no evidence. Retain all material duties, alternatives, exceptions, negative wording and contradictions. Visible model segments and facts must be exact safe projections from the local snapshot. Model-visible text excludes raw markup, contacts, URLs, source/employer keys, private profile fields and metadata. Strip only independently identified immaterial boilerplate/contact text. If sanitization would change the material meaning or the safe projection cannot preserve it, hold with unsafe_input. Apply the same rule to profile free text. Reject data containing prohibited controls except LF/TAB in vacancy segments and response whitespace. Retain no more than 256 nonblank description paragraphs with a 64 KiB normalized description maximum. The 48 KiB envelope is a separate Agent check. Textual facts use at most 512 bytes and source label lists at most 64 items of 200 bytes. Facts use exactly the seven slots above in that order. Derive solely from corresponding existing normalized content, eliding raw field names and metadata. Unknown, contradictory or unsafe facts never become affirmative values. Preserve the existing `vacancyObservationSchema` lexical rules and exact local observation. Project an unsupported employer country as unknown. Project the entire structured work-country fact as unknown if any member is unsupported, preserving the possibility of an unknown route. Never silently drop that member, map aliases or synthesize an alternative. An unsupported country mention is unverified evidence. These values cannot support invented eligibility or definitive hard-conflict proof. A v1 outcome must preserve uncertainty unless independently sufficient authoritative evidence establishes the supported conclusion. Structured fact quote is the verbatim normalized scalar wording when present or the canonical normalized JSON value for structured values. An unknown slot cannot prove a positive or negative claim. Existing workLocation.countries and employmentTypes list permitted/stated values and do not by themselves prove exhaustiveness across possible work routes. V1 supports no normalized occupation fact. Hybrid conclusion is null in Task A because the supported normalized fields cannot establish a commute radius. Keep profile order canonical, original evidence tiers and actual explicit authorization. Preserve individual skill evidence and all material limitations while removing irrelevant experience only where unnecessary for the supported roles. No locality, dates or employer identity enters the profile projection.

**Capabilities and substitution.** ScreeningBasisV1 is an opaque local capability exposing read-only identity and input. Only prepareScreeningBasis creates an accepted capability. Shape clones, copied digests, reconstructed local facts and unrecognized capabilities fail binding_mismatch. Exact projected text and fact references are checked against both authorized projection and the exact authoritative source. Duplicate quote strings across records or segments grant no authority. Revalidate each ref against its bound fact or segment. Mutating the caller's original profile or observation after preparation leaves the detached snapshot and admitted fingerprints unchanged. A new basis constructed after the mutation is distinct and cannot replace the original basis of a request, even with matching labels or text. All reachable public views are immutable. Agent owns the distinct opaque admitted request. It captures the exact basis identity/capability, request envelope and request digest. Every run verifies that exact pairing and validates only replies observed in that execution. A Core pure claim-validation result is material grounding evidence and acquires execution provenance only through the Agent run. There is no API for attaching an arbitrary external transcript to an admitted run. Local digests and capabilities confer no persistent cache authority.

**Supported country vocabulary.** V1 uses the 249 ISO 3166-1 officially assigned alpha-2 codes pinned below. Candidate `work.country`, `work.authorization[].country`, `eligible_work_country.countries` and `preferred_employer_regions.regions` share this vocabulary. Validate exact uppercase membership. Reject lowercase, whitespace variants, reserved, obsolete and user-assigned values, including `gb`, `UK`, `EU`, `SU`, `XK` and `ZZ`, with `invalid_profile` and the relevant allowlisted field. Positive cases include `GB`, `DE`, `PL` and `TW`. Freeze the set in the contract and perform validation offline. [ISO 3166 assigned codes](https://www.iso.org/iso-3166-country-codes.html)

```text
AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ
BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BV BW BY BZ
CA CC CD CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ
DE DJ DK DM DO DZ
EC EE EG EH ER ES ET
FI FJ FK FM FO FR
GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW GY
HK HM HN HR HT HU
ID IE IL IM IN IO IQ IR IS IT
JE JM JO JP
KE KG KH KI KM KN KP KR KW KY KZ
LA LB LC LI LK LR LS LT LU LV LY
MA MC MD ME MF MG MH MK ML MM MN MO MP MQ MR MS MT MU MV MW MX MY MZ
NA NC NE NF NG NI NL NO NP NR NU NZ
OM
PA PE PF PG PH PK PL PM PN PR PS PT PW PY
QA
RE RO RS RU RW
SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SY SZ
TC TD TF TG TH TJ TK TL TM TN TO TR TT TV TW TZ
UA UG UM US UY UZ
VA VC VE VG VI VN VU
WF WS
YE YT
ZA ZM ZW
```

## Deterministic triage and grounded decision

```ts
type Requirement = 'required' | 'preferred' | 'unspecified';
type Polarity = 'affirmed' | 'negated';
type RequirementRole = 'responsibility' | 'qualification' | 'context';
type ReasonClaim = {
  kind: 'positive_match' | 'uncertainty' | 'constraint' | 'consideration';
  directionId: Id | null;
  summary: Text;
  evidence: readonly EvidenceRef[];
};
type RequirementClaim = {
  technology: Text;
  role: RequirementRole;
  polarity: Polarity;
  requirement: Requirement;
  evidence: readonly EvidenceRef[];
};
type LanguageClaim = {
  language: Text;
  level: Text | null;
  wording: Text;
  polarity: Polarity;
  requirement: Requirement;
  evidence: readonly EvidenceRef[];
};
type EligibilityClaim = (
  | { kind: 'work_location'; value: WorkLocationValue }
  | { kind: 'timezone'; value: TimezoneValue }
  | { kind: 'contractual_eligibility'; value: SourceWording }
) & { evidence: readonly EvidenceRef[] };
type HardConflictClaim = { constraintId: Id; evidence: readonly EvidenceRef[] };
type ModelScreeningResultV1 = {
  outcome: Verdict;
  reasons: readonly ReasonClaim[];
  technical: readonly RequirementClaim[];
  languages: readonly LanguageClaim[];
  eligibility: readonly EligibilityClaim[];
  proposedConflict: HardConflictClaim | null;
};
type CountryAlternatives = {
  kind: 'eligible_work_country';
  allowed: readonly Country[];
  source: readonly Country[];
};
type WorkAlternatives = {
  kind: 'allowed_work_arrangement';
  allowed: readonly WorkMode[];
  source: readonly WorkMode[];
};
type EmploymentAlternatives = {
  kind: 'allowed_employment_arrangement';
  allowed: readonly EmploymentMode[];
  source: readonly EmploymentMode[];
};
type HardConflictProof = {
  ruleVersion: 1;
  constraintId: Id;
  exclusive: true;
  alternatives: CountryAlternatives | WorkAlternatives | EmploymentAlternatives;
  evidence: readonly EvidenceRef[];
};
type ScopeProof = {
  ruleVersion: 1;
  rule: 'accounting_duties' | 'driving_duties' | 'exclusive_outside_direction';
  coverage: 'full_as_supplied';
  reason: 'affirmative_non_target_primary_duties';
  duties: readonly EvidenceRef[];
};
type RelevanceProof = { directionIds: readonly Id[]; evidence: readonly EvidenceRef[] };
type TriageV1 =
  | { kind: 'professional_out_of_scope'; proof: ScopeProof }
  | { kind: 'hard_conflict'; decision: ScreeningDecisionV1 }
  | { kind: 'potentially_relevant'; proof: RelevanceProof }
  | { kind: 'insufficient_evidence' };
type ScreeningDecisionV1 = {
  contractVersion: 1;
  basis: ScreeningBasisIdentityV1;
  outcome: Verdict;
  evidenceVerification: 'typed_hard_conflict' | 'source_grounded_interpretation';
  rationale: 'proved_hard_conflict' | 'supported_direction' | 'grounded_uncertainty';
  reasons: readonly ReasonClaim[];
  technical: readonly RequirementClaim[];
  languages: readonly LanguageClaim[];
  eligibility: readonly EligibilityClaim[];
  hardConflict: HardConflictProof | null;
};
type ScreeningWorkItem = {
  caseId: Id;
  dueAt: Instant;
  eligibleAt: Instant;
  expiresAt: Instant | null;
  relevance: 'potentially_relevant' | 'insufficient_evidence';
};
type ScreeningWorkOrder = {
  ordered: readonly Id[];
  notDue: readonly Id[];
  expired: readonly Id[];
};
```

**Proof and conservative publication.** A hard conflict uses a configured v1 rule, positive evidence of an explicitly exclusive source set, and complete context accounting for every viable route. Allowed/source sets are nonempty and disjoint. A quote only establishes presence. A supported closed, affirmative source clause must actually assert the configured dimension, its exclusions and the full relevant alternatives. A route, caveat, negation, conflicting fact or unknown alternative that keeps any permitted option viable defeats proof. Excerpt or missing description cannot prove completeness. The only exception for incomplete text would be an independently authoritative structured assertion of exhaustiveness and all alternatives. The currently supported normalized facts provide no such assertion, so that exception yields no Task A hard exclusion. Job title, employer country, language, seniority, years, absent technology and familiarity alone cannot establish hard conflict. If more than one rule is proved, report lowest canonical rule ID. Dual proof gives one deterministic hard-conflict skip with zero model calls. Model requests never override this deterministic path.

Establish coverage of the entire material context through positive admission to the narrow proof vocabulary. An unsupported description paragraph or unresolved title or source fact context makes the vacancy reviewable. The absence of familiar restriction or contradiction words supplies no evidence of completeness. Use the same proof boundary for a model-proposed conflict. When the proposal lacks sufficient authoritative proof, preserve grounded uncertainty under the decision rules below. The independent reference may still identify a true mismatch. Report the resulting decision and dispatch populations separately from that reference.

Professional exclusion requires full_as_supplied and at least two distinct corroborating substantive actual primary-duty spans, with affirmative and complete non-target context. A clause plus independent authoritative occupation evidence could meet the policy, but current normalized fields have no such fact, so the two-span route is the executable one. Titles, employer industry and negative keyword matching cannot contribute a corroborating duty. Examine plausible adjacent responsibilities, alternative qualifications, exceptions, mixed roles and contradictions. Any remaining viable target or transferable route means review. If the record supports multiple scope rules, apply the first of accounting_duties, driving_duties, exclusive_outside_direction. Professional exclusion is separately counted and never converted to a decision. Independently contrast unrelated accounting with accounting systems integration, driving with logistics automation, Java versus JavaScript ambiguity, Python AI development, mixed PHP/Node.js, exclusive out-of-direction proof, incomplete/contradictory text and adjacent software. Interest, training, portfolio, independent and commercial experience remain distinct. General integration is no proof of payments work. Both direction classes contribute and every primary has equal rank.

Each admitted model claim has 1–2 evidence refs. A quote is exact substring in the allowed text segment or the entire normalized visible fact representation. Distinct spans use (field, segmentId, quote), with equal refs deduplicated and ambiguity unresolved if identical occurrences have different meanings. Technical role distinguishes actual duty, qualification and context mention. Polarity is expressly affirmed or negated in the applicable context. Requirement distinguishes mandatory, optional preference and unspecified. Context cannot prove a mandatory qualification. A model's own prose does not establish a fact. Exact matches still require correct field, context and polarity. Narrow typed checks may establish explicitly described facts or a typed contradiction. Drop claims that are ungrounded, unsafe, contradicted or make unsupported definitive language/eligibility assertions. Preserve unknowns as null, unknown tags, or absent verified claims. Do not turn posting language into a requirement. Positive-match reasons need an active directionId and supported affirmative relevant duty/qualification or transferable capability. Other reasons require null directionId. Unverified positive or model skip can yield grounded maybe only after valid schema and grounded reviewable evidence basis. If the remaining safe authoritative input supports completed uncertainty, use the fixed grounded_uncertainty rationale. Invalid schema, integrity, unsafe evidence basis and operational failure remain unresolved. A hard-conflict decision requires proof and typed_hard_conflict. Worth_exploring requires at least one accepted positive reason and supported_direction. Maybe has grounded_uncertainty, no hardConflict and source_grounded_interpretation. Values for a deterministic hard skip use empty claim arrays and the verified proof. A model skip must propose a rule and exact evidence, and its own proposal never establishes exclusivity. Validate the complete asserted rule with authoritative alternatives and compatible evidence. The accepted result is a grounded source interpretation except its proven typed hard exclusion, with no claim of general semantic entailment.

The model-facing `ReasonClaim.summary` is bounded free text. For an accepted reason, replace that prose with a concise, safe and deterministic explanation from the accepted reason kind, validated direction where applicable, and grounded authoritative evidence. Keep the existing field shape and exact evidence references. Summary phrasing in the model response does not determine the acceptance of an otherwise supported reason. The accepted explanation introduces no extra claims about candidate experience, qualifications, proficiency, legal authorization or vacancy requirements. Project only supported information within existing limits. Preserve the distinction between an accepted interpretation and an independently verified fact.

**Limits and stable order.** Quote 1–256 UTF-8 bytes and 1–256 scalar values. Up to 16 total claims including proposed conflict, six reasons, two refs per claim, and 12 distinct spans including proof or qualifiers in the accepted result. Scope proof uses 2–12 distinct duty refs. Hard-conflict proof has one or two independently sufficient source refs. Bounded claim free text ≤192 bytes and machine names use Id. Strict combinations include proposedConflict only with skip (skip may have null and must pass proof to remain skip), and the reason direction rule above. Canonical full ScreeningDecisionV1, including provenance and proof, is ≤10 KiB. No truncation to fit. Order at most 60 unique work items using injected now. Mark expired at expiresAt ≤ now before considering due work. Work is due when both dueAt and eligibleAt ≤ now. The oldest eligible due item (eligibleAt then dueAt then caseId ascending) gets slots 1, 5, 9 and so on. In other slots, order by relevance, then expiry within the next 24 hours ranked earliest, then eligibleAt and caseId. Sort notDue and expired by caseId. Stable equal-time ties use caseId ordinal. Mandatory live-status ordering remains with its owning task.

| Core root schema               | Inferred public type       |
| ------------------------------ | -------------------------- |
| candidateProfileSchema         | CandidateProfileV1         |
| candidateProfileIdentitySchema | CandidateProfileIdentityV1 |
| screeningVacancyInputSchema    | ScreeningVacancyInputV1    |
| screeningInputSchema           | ScreeningInputV1           |
| screeningBasisIdentitySchema   | ScreeningBasisIdentityV1   |
| screeningEvidenceRefSchema     | EvidenceRef                |
| modelScreeningResultSchema     | ModelScreeningResultV1     |
| screeningDecisionSchema        | ScreeningDecisionV1        |
| screeningTriageSchema          | TriageV1                   |
| screeningWorkItemSchema        | ScreeningWorkItem          |
| screeningWorkOrderSchema       | ScreeningWorkOrder         |

```ts
// Core root. The non-exported brand is static only; the capability is verified at runtime.
declare const basisBrand: unique symbol;
export type ScreeningBasisV1 = Readonly<{
  [basisBrand]: true;
  identity: ScreeningBasisIdentityV1;
  input: ScreeningInputV1;
}>;
export declare function getCandidateProfileIdentity(
  profile: unknown,
): Result<CandidateProfileIdentityV1>;
export declare function prepareScreeningBasis(
  profile: unknown,
  vacancy: unknown,
): Result<ScreeningBasisV1>;
export declare function preScreenVacancy(basis: ScreeningBasisV1): Result<TriageV1>;
export declare function validateScreeningDecision(
  basis: ScreeningBasisV1,
  modelResult: unknown,
): Result<ScreeningDecisionV1>;
export declare function orderScreeningWork(
  items: readonly ScreeningWorkItem[],
  now: Instant,
): Result<ScreeningWorkOrder>;
```

Core codes: `invalid_profile`, `unsupported_profile_version`, `invalid_vacancy`, `unsafe_input`, `invalid_work_order`, `binding_mismatch`, `schema_violation`, `invalid_evidence_basis`, `projection_too_large`. Existing ingestion validation/canonicalization remains the basis. Private ingestion utilities are reusable by inward Core imports with no new cross-package path. Parse output data once into detached values and report errors using the fixed Problem shape.

## Admitted request and scripted ADK

```ts
type CatalogCohort = 'held-out' | 'tuning' | 'scope';
type TokenUsage = { input: SafeInt | null; generation: SafeInt | null; reasoning: SafeInt | null };
type ScriptStep =
  | { kind: 'text'; delayMs: SafeInt; text: string; usage: TokenUsage | null }
  | { kind: 'refusal'; delayMs: SafeInt }
  | { kind: 'tool_call'; delayMs: SafeInt; name: Id }
  | { kind: 'failure'; delayMs: SafeInt; detail: Text };
type ScreeningScriptV1 = { schemaVersion: 1; steps: readonly ScriptStep[] };
type ModelVisibleRequestV1 = {
  model: 'jobscout-scripted-v1';
  stream: false;
  contents: readonly [{ role: 'user'; parts: readonly [{ text: string }] }];
  config: {
    systemInstruction: string;
    responseMimeType: 'application/json';
    responseSchema: JsonObject;
    labels: { adk_agent_name: 'vacancy_screener_v1' };
  };
};
type AdmissionV1 = {
  basis: ScreeningBasisIdentityV1;
  instructionVersion: 'early-m3-screening-v1';
  requestHash: Sha256;
  requestBytes: SafeInt;
  envelope: ModelVisibleRequestV1;
};
type ScreeningTelemetry = {
  modelCalls: 0 | 1;
  scriptStarts: 0 | 1;
  capturedRequestHash: Sha256 | null;
  rawOutcome: Verdict | null;
  completion: 'none' | 'schema_valid' | 'schema_invalid';
  responseBytes: SafeInt | null;
  rawTechnical: readonly RequirementClaim[] | null;
  rawLanguages: readonly LanguageClaim[] | null;
  rawEligibility: readonly EligibilityClaim[] | null;
  usage: TokenUsage;
  cleanup: 'not_started' | 'closed' | 'failed' | 'timed_out';
};
type ScreeningExecutionV1 =
  | {
      kind: 'accepted';
      requestHash: Sha256;
      decision: ScreeningDecisionV1;
      telemetry: ScreeningTelemetry;
    }
  | { kind: 'unresolved'; problem: Problem; telemetry: ScreeningTelemetry };
type ScreeningRunOptions = {
  request: AdmittedScreeningRequestV1;
  basis: ScreeningBasisV1;
  model: ScriptedScreeningModelV1;
  signal: AbortSignal;
  now: () => number;
  executionDeadlineMs: number;
  cleanupDeadlineMs: number;
};
```

`JsonObject` is a JSON object recursively composed of plain objects, arrays, scalar strings, finite numbers, booleans and null. Validate both the declared and captured schema projection against the exact supported structured schema generated from the same versioned wire contract. ADK 2.5.0 exports zodObjectToSchema for structural Zod objects. Keep the model-facing projection structural and let Core enforce strict keys, refinements and aggregate evidence limits locally. ModelVisibleRequestV1 has no extra generation fields, tool definitions or metadata aside from the exact SDK label above. The single message text is canonicalIngestionJson(basis.input). Instruction is trusted fixed text tied to its version. It marks all input as data and directs the model to cite exact evidence and preserve uncertainty. The visible envelope consists of the real model ID, stream setting, exact contents and allowed config including application instruction, the output schema, MIME type and the ADK-added label. Use the actual ADK-compatible schema object passed to the agent (normalize only missing/undefined SDK optional properties). Use canonicalIngestionJson and hashIngestionJson on that envelope. The cap is 48 × 1024 UTF-8 bytes after canonical JSON serialization, including the escaping of the inner message. Compare the exact captured structure, bytes and digest at BaseLlm entry. Reject unknown effective fields, nonempty tools dictionaries/allowed tools, history, missing/added instructions, wrong schema, wrong label, streaming or changes before any script step starts. SDK live-only placeholders remain empty/undefined and confer no authority. A mismatched actual capture can enter the local guard (modelCalls=1), but starts no scripted execution (scriptStarts=0) and yields no accepted result. A mismatched request or basis known before ADK admission reaches no model boundary. This is a local check. B1 owns wire, HTTP response reader, tokens, charged units, retry eligibility and remote uncertainty. C owns the Firestore envelope.

`AdmittedScreeningRequestV1` is opaque, with frozen AdmissionV1 metadata under `admission`. `ScriptedScreeningModelV1` is an opaque single-use Agent binding and exposes no ADK objects to Worker. Only Agent's factory supplies it. Unknown or reused handles fail safely. Use a fresh binding per case and never register a string model, resolve a client or provide a live connection. Steps are separate from labels, count 0–2 per script, with delay ≤2,000 ms each. A text response permits a synthetic fault probe at exactly 65,537 UTF-8 bytes (ceiling + 1). Greater text length or invalid Unicode refuses the script. Raw operational doubles may inject non-JSON, oversize or unexpected ADK output to exercise reader behavior without changing the catalog. A fault detail may contain a synthetic sentinel in a test and is never echoed. No live tools or secondary calls. Fixed script IDs or kinds may not be derived from case outcomes or labels.

```ts
// Agent root schemas and inferred types are listed below.
declare const admittedRequestBrand: unique symbol;
declare const scriptedModelBrand: unique symbol;
export type AdmittedScreeningRequestV1 = Readonly<{
  [admittedRequestBrand]: true;
  admission: AdmissionV1;
}>;
export type ScriptedScreeningModelV1 = Readonly<{ [scriptedModelBrand]: true }>;
export declare function buildScreeningRequest(
  basis: ScreeningBasisV1,
): Result<AdmittedScreeningRequestV1>;
export declare function createScriptedScreeningModel(
  script: unknown,
): Result<ScriptedScreeningModelV1>;
export declare function runScreening(options: ScreeningRunOptions): Promise<ScreeningExecutionV1>;
export declare function disableOfflineScreeningSdkLogs(): void;
```

| Agent root schema         | Inferred public type  |
| ------------------------- | --------------------- |
| screeningScriptSchema     | ScreeningScriptV1     |
| screeningTokenUsageSchema | TokenUsage            |
| modelVisibleRequestSchema | ModelVisibleRequestV1 |
| screeningTelemetrySchema  | ScreeningTelemetry    |
| screeningExecutionSchema  | ScreeningExecutionV1  |

Agent codes: `invalid_script`, `binding_mismatch`, `request_too_large`, `request_contract_failure`, `invalid_execution_budget`, `cancelled`, `timeout`, `no_response`, `empty_response`, `invalid_json`, `schema_violation`, `response_too_large`, `multiple_final_events`, `unexpected_output`, `refused`, `model_failure`, `runner_initialization_failed`, `runner_cleanup_failed`, `runner_cleanup_timeout`, `invalid_evidence_basis`, `projection_too_large`. Required numeric fields use nonnegative safe integers. Captured hashes and byte counts mean observed data, with null for absence. Missing or invalid usage fields each remain null. Bound synthetic usage to 1,000,000 per known dimension to retain safe integer totals. Usage is an independent per-attempt observation.

**Lifecycle.** Use one disposable InMemoryRunner, new in-memory session, one LlmAgent, includeContents none, non-streaming mode, no output-state key, no tools, no execution plugins, maxLlmCalls 1 and no live binding. Track attempted entry to BaseLlm and allowed script start separately. Current installed ADK invokes the local BaseLlm with the complete request and AbortSignal. Use the final guard there before first script effect. Reject forbidden structured replies before ADK tool/event processing, including function call/response, transfer, executable code, unexpected media or `set_model_response`. A script with such a terminal kind records a typed disposition without passing a function part into ADK. Intercept raw model fault detail before propagation to the SDK. Do not retry. The tests may use module-level spies at the supported Runner construction, session creation, runAsync and close boundaries for independent faults. No production injection API for arbitrary Runner or provider is required.

Pass the combined cancellation signal to ADK and the cooperative scripted wait. Monotonic offsets use now() in milliseconds. Both absolute deadlines must be finite and ordered. At entry, execution allowance is at most 2,000 ms and cleanup extends no more than 250 ms beyond executionDeadlineMs. An already-aborted caller yields cancelled and an already-expired deadline yields timeout, with zero initialization/calls. During execution, the first observed closure wins. At a simultaneous check, an aborted caller signal has precedence. Terminal execution must complete before its execution deadline. Once it has completed in time, use the separate cleanup allowance. An external cancellation before acceptance, including during cleanup, withholds the result. If no runner exists cleanup is not_started. If construction succeeded, make one bounded close attempt, including session initialization failure. Stop waiting at min(initial cleanup absolute deadline, cleanup start + 250 ms). Bound generator cancellation/return and close together. A cooperative script stops and releases waits. A late value cannot publish. If a synthetic seam fails or never settles, catch late rejection, return without waiting beyond the local allowance and mark cleanup failed or timed_out. A cleanup fault after a candidate success yields runner_cleanup_failed or runner_cleanup_timeout. When an earlier primary failure already exists, preserve it and expose the secondary cleanup status. Worker stops new case admissions after uncertain cleanup. No forced termination promise for arbitrary non-cooperative code or future remote execution.

**Response classification.** Wait for terminal iteration and cleanup before acceptance. Require exactly one attributable non-partial, error-free, pure model text final. Ignore user events and metadata-only events. `isFinalResponse` alone is insufficient. A second final, even identical, yields multiple_final_events. Missing final yields no_response and a text part containing only whitespace yields empty_response. Inspect allowed text at the Agent boundary before JSON parse or ADK output-state parsing. Reject on 64 KiB + 1 and count UTF-8 bytes across parts before concatenation. Disallow ill-formed Unicode and forbidden controls after decoding JSON/escaping where applicable. JSON has max depth 16. Malformed JSON yields invalid_json and strict output errors yield schema_violation. Unexpected tool/control frames yield unexpected_output, explicit scripted refusal yields refused and a model exception or error frame yields model_failure. A JSON support check can strip a false claim or downgrade to grounded uncertainty only after schema and binding checks. Record the first completed text's identifiable outcome from parsed JSON, if bounded and a supported tag, even if its schema is invalid or its publication fails. Capture at most the first completed text's usage and schema status for the single attempt. Keep bounded `rawTechnical`, `rawLanguages` and `rawEligibility` only for a valid parsed wire shape, before grounded filtering. Together they remain within the existing wire claim limits. Use null when no valid wire shape is available. The safe CLI report exposes only counts. Empty, malformed, oversized or noncanonicalizable completed text is schema_invalid. Refusal, no response and precompletion cancellation/failure stay none unless a completed text was already observed. Account for multiple finals as one attempt and preserve the first diagnostic, with the run unresolved. Neither refusal nor invalid output nor cleanup uncertainty becomes a screening outcome. Verify the 10 KiB canonical decision after attaching Core basis provenance. The accepted execution envelope also supplies the captured requestHash and telemetry outside the decision ceiling. Use no display or logging of full content. The standalone process disables ADK SDK logging before execution using the supported Agent root function; that process-only change must not alter existing bootstrap callers.

## Synthetic command and catalog

The exact root entry is `pnpm eval:screening --cohort held-out`. Wire it through `pnpm --filter @job-scout/worker run eval:screening`; the Worker script invokes `node --conditions=@job-scout/source src/screening/evaluate-cli.ts`. Supported parsing is one required `--cohort` followed by one of held-out, tuning or scope, with no other arguments. Operational fault fixtures are separate, test-only and cannot be selected by CLI. Validate arguments and the dedicated capability before catalog or Agent import. JOBSCOUT_ENV unset/local/test is allowed. JOBSCOUT_PROVIDER_MODE unset/offline is allowed. Reject any other value, NODE_ENV=production, or presence of JOBSCOUT_SCREENING_MODEL, including empty. Match the repository's Windows env-key semantics. No env files, legacy local preload, dotenv loader or Firestore-dependent runtime config for this command. Preserve those existing guards and defaults on their present entry points.

Run in the dedicated command process. Read only the named decision settings. Before importing Agent/ADK or executing any case, discard other inherited environment entries without reading their values. If the platform requires system root keys, retain only SystemRoot/WINDIR (case-insensitive on Windows), and never expose them in data. No provider, Firestore, instrumentation exporters, verbose ADK logs, network clients, credential resolution, shell execution or network/source actions are configured. CLI diagnostics are closed enum codes/fields only. A hostile preloaded program, custom runtime loader or compromised checkout/OS lies outside the application trust boundary. Process tests use controlled instrumentation to observe zero real client construction and zero attempted networking, including DNS, HTTP/HTTPS, fetch and sockets. No vendor calls or availability probes. Use actual child execution for process behavior and test-only preloads or controlled spies to observe effects. Run a synthetic private .env sentinel check in temporary storage, never by creating or modifying a repository private dotenv file. Exercise the existing supported Linux and Windows root entries as platform evidence allows, plus both streams for important failures. Inspect command arguments and instrument filesystem access to detect any attempted private dotenv load independent of where the sentinel was created.

The sole catalog root is `fixtures/screening` relative to the source entry's module location, independent of cwd and env. Use fixed regular files named `profile.json`, and `<cohort>.inputs.json`, `<cohort>.scripts.json`, `<cohort>.labels.json` and `<cohort>.adjudication.json` under that root. Only the aggregate evaluator loads labels and adjudication after execution inputs/scripts are independently validated. If cross-cohort integrity is checked before execution, read other cohorts' bounded input manifests without exposing any labels to request construction. On filesystem access reject symlink or junction components from the verified checkout root through data file, nonregular files, escaped resolutions, missing or replaced required files, unexpected selected paths and read failures. Reject changed file identity or length at open/read verification. Read only the named targets, with cap-plus-one bounded reads and fatal UTF-8 decode. Ignore unrelated files without reading them. This is fixed-checkout fixture containment with no public path input. It makes no claim to support hostile concurrent filesystem writers. For the bootstrap select same checkout/module root, no injected root arguments in the CLI. The loader unit seam may use a test-only temporary root. All synthetic links use .example, and contact fields are null. Synthetic observations use Jobicy-shaped numeric identities and synthetic provenance to fit the existing normalized contract. This confers no permission to bind a real source.

| Object                                                | Maximum                                                                                                                                                                                                                                                                                                   |
| ----------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Profile file                                          | 64 KiB                                                                                                                                                                                                                                                                                                    |
| Selected cohort inputs file and separate scripts file | 4 MiB each                                                                                                                                                                                                                                                                                                |
| Selected labels and adjudication files                | 256 KiB each                                                                                                                                                                                                                                                                                              |
| Selected total including profile                      | 9 MiB                                                                                                                                                                                                                                                                                                     |
| Cross-cohort input integrity read                     | Up to two additional inputs files, 4 MiB each, ≤17 MiB total across the command including selected cohort                                                                                                                                                                                                 |
| JSON nesting                                          | 16 containers. Reject excessive nesting safely before recursive validation/canonicalization.                                                                                                                                                                                                              |
| Case rows                                             | Held-out exactly 60. Tuning 1–40. Scope 2–60 with both reference classes present. Test-only operational 1–24, separate cap and no CLI path.                                                                                                                                                               |
| Per-case scripts                                      | At most one record and two response steps per case. Require a record for each case, with an empty script available for non-dispatch/no-response. At most 120 selected steps.                                                                                                                              |
| Test-only operational file                            | A single named operational.json containing inputs/scripts and oracle only, ≤2 MiB. Never read by the CLI.                                                                                                                                                                                                 |
| Effective execution                                   | Sequential cases, ≤2,000 ms execution per attempted case, ≤250 ms cleanup, ≤150,000 ms whole command with last 250 ms reserved for final accounting/output. Phase reserve includes file work, validation, execution, cleanup and bounded output. Bounded file waiting and no new admissions after cutoff. |
| CLI output                                            | One canonical JSON summary on stdout up to 16 KiB, or one safe Problem line up to 512 UTF-8 bytes on startup failure. At most one safe Problem line on stderr for operational diagnostics, up to 512 bytes. No raw fields or per-case records.                                                            |

The fixed schedule permits at most 8,978,432 accepted file-content bytes for the selected catalog and 17,367,040 including both optional cross-cohort inputs. Count physical content reads separately, including any cap-plus-one boundary probes. Even allowing one extra byte per authorized file gives conservative bounds of 8,978,437 and 17,367,047 physical bytes respectively, within the 9 MiB and 17 MiB ceilings. Verify the exact fixed schedule, individual limits and limit-plus-one rejection, and observed cumulative physical bytes. Reject unauthorized, duplicate or unaccounted reads and stop all further catalog content reads after a terminal rejection. Prove aggregate compliance from those constituent bounds and observed accounting. Isolated aggregate ceiling and ceiling-plus-one fixtures are unreachable under the fixed schedule and individual limits.

Start the monotonic command allowance at entry, before environment preflight or reads. Use the earlier of the case and remaining command execution bounds, with cleanup/finalization reserved. Explicitly account for untouched valid cases on cutoff with status pending. After independent scoring and successful emission of a valid bounded report, exit 0 if report.complete is true and exit 2 if it is false. Exit 1 for invalid arguments, environment or catalog, or if the required valid bounded report cannot be produced and emitted. SIGINT and SIGTERM take precedence over ordinary completion and exit 130 and 143 respectively, preserving bounded cancellation and accounting. A fully processed scope result that disagrees with its reference scope class or required proof rule, or a falsely professionally excluded decision-reference row, leaves report.complete false and exits 2 after successful report emission. Reference labels have no influence on execution or scheduling. Exit 0 establishes the existing report completion condition. Model quality, semantic correctness of individual claims and real-model qualification require separate evidence. Invalid fixtures are startup errors. Test failures/timeouts/cleanup use fake clocks. Approved cap values are local Task A safety controls. The 420-second M2 pass and future Early M3 daily allowances are independent.

Source mode reads JSON runtime data outside src/ through bounded filesystem operations. Compile the TypeScript modules under their unchanged rootDir. The deployed Worker continues to start its existing dist/main.js. The evaluator's compiled modules can typecheck and emit successfully, while runtime fixture access is supported only through the documented root source-mode entry. Worker image smoke covers existing deployed bootstrap, and AC-11 directly exercises the actual source-mode command.

## Evaluation inputs, independent adjudication and report

```ts
type CatalogHeader = { schemaVersion: 1; cohort: CatalogCohort; revision: Id };
type EvaluationCase = {
  caseId: Id;
  vacancy: ScreeningVacancyInputV1;
  statusEligible: boolean;
  dueAt: Instant;
  eligibleAt: Instant;
};
type EvaluationInputsV1 = CatalogHeader & { asOf: Instant; cases: readonly EvaluationCase[] };
type EvaluationScriptsV1 = CatalogHeader & {
  cases: readonly { caseId: Id; script: ScreeningScriptV1 }[];
};
type TechnicalAnnotation = { id: Id; reference: RequirementClaim };
type DecisionLabel = {
  kind: 'decision';
  caseId: Id;
  outcome: Verdict;
  critical: boolean;
  expectedHardRuleId: Id | null;
  measureTechnical: boolean;
  technical: readonly TechnicalAnnotation[];
};
type ScopeLabel =
  | { kind: 'reference_out_of_scope'; caseId: Id; rule: ScopeProof['rule'] }
  | { kind: 'reference_reviewable'; caseId: Id; critical: boolean };
type EvaluationLabelsV1 = CatalogHeader & {
  cases: readonly (DecisionLabel | ScopeLabel)[];
};
type ClaimAdjudication =
  | { actual: RequirementClaim; verdict: 'correct'; annotationId: Id }
  | {
      actual: RequirementClaim;
      verdict: 'incorrect' | 'unsupported' | 'fabricated';
      annotationId: Id | null;
    };
type LanguageEligibilityAdjudication<T> = {
  actual: T;
  verdict: 'supported' | 'incorrect' | 'unsupported' | 'fabricated';
};
type EvaluationAdjudicationV1 = CatalogHeader & {
  cases: readonly {
    caseId: Id;
    claims: readonly ClaimAdjudication[];
    languageClaims: readonly LanguageEligibilityAdjudication<LanguageClaim>[];
    eligibilityClaims: readonly LanguageEligibilityAdjudication<EligibilityClaim>[];
  }[];
};
type EvaluationCaseResult =
  | {
      caseId: Id;
      kind: 'decision';
      decision: ScreeningDecisionV1;
      telemetry: ScreeningTelemetry | null;
    }
  | { caseId: Id; kind: 'professional_out_of_scope'; proof: ScopeProof; telemetry: null }
  | {
      caseId: Id;
      kind: 'pending' | 'deferred' | 'failed' | 'refused';
      problem: Problem;
      telemetry: ScreeningTelemetry | null;
    };
type EvaluationRunV1 = CatalogHeader & {
  profileIdentity: CandidateProfileIdentityV1;
  inputsHash: Sha256;
  scriptsHash: Sha256;
  cases: readonly EvaluationCaseResult[];
};
type EvaluationTime = {
  signal: AbortSignal;
  monotonicNow: () => number;
  executionDeadlineMs: number;
  finalizationDeadlineMs: number;
};
type Ratio = { numerator: SafeInt; denominator: SafeInt; value: number | null };
type OutcomeColumn =
  Verdict | 'professional_out_of_scope' | 'pending' | 'deferred' | 'failed' | 'refused' | 'missing';
type MetricName =
  | 'finalFalseSkip'
  | 'worthExploringPrecision'
  | 'worthExploringRecall'
  | 'rawFalseSkip'
  | 'rawFalseSkipUpperBound'
  | 'technicalRecognition'
  | 'completedResponseSchemaValidity'
  | 'falseProfessionalScopeExclusion'
  | 'completionCoverage';
type UsageTotals = {
  input: { totalKnown: SafeInt; unknownCalls: SafeInt };
  generation: { totalKnown: SafeInt; unknownCalls: SafeInt };
  reasoning: { totalKnown: SafeInt; unknownCalls: SafeInt };
};
type CriticalLanguageEligibilityCounts = {
  inventedLanguage: SafeInt;
  inventedEligibility: SafeInt;
  unadjudicatedLanguage: SafeInt;
  unadjudicatedEligibility: SafeInt;
};
type OfflineEvaluationReportV1 = {
  schemaVersion: 1;
  mode: 'offline_scripted';
  cohort: CatalogCohort;
  revision: Id;
  profileIdentity: CandidateProfileIdentityV1;
  inputsHash: Sha256;
  scriptsHash: Sha256;
  labelsHash: Sha256;
  adjudicationHash: Sha256;
  instructionVersion: 'early-m3-screening-v1';
  screeningContractVersion: 1;
  model: 'jobscout-scripted-v1';
  matrix: Record<Verdict, Record<OutcomeColumn, SafeInt>>;
  counts: {
    validCases: SafeInt;
    decisionReferenceCases: SafeInt;
    scopeReferenceCases: SafeInt;
    acceptedDecisions: SafeInt;
    professionalRemovals: SafeInt;
    reviewableAfterScope: SafeInt;
    pending: SafeInt;
    deferred: SafeInt;
    failed: SafeInt;
    refused: SafeInt;
    missing: SafeInt;
    criticalFalseSkips: SafeInt;
    criticalFalseScopeExclusions: SafeInt;
    unsupportedDefinitiveExclusions: SafeInt;
    falseScopeExclusions: SafeInt;
    modelCalls: SafeInt;
    scriptStarts: SafeInt;
    rawCategoriesMissing: SafeInt;
    incorrectClaims: SafeInt;
    unsupportedClaims: SafeInt;
    fabricatedClaims: SafeInt;
    unadjudicatedClaims: SafeInt;
  };
  metrics: Record<MetricName, Ratio>;
  usage: UsageTotals;
  criticalLanguageEligibility: {
    raw: CriticalLanguageEligibilityCounts;
    accepted: CriticalLanguageEligibilityCounts;
  };
  complete: boolean;
};
```

**Worker module surface**, for internal imports/tests only. `evaluate.ts` exports evaluationInputsSchema, evaluationScriptsSchema, evaluationLabelsSchema, evaluationAdjudicationSchema, evaluationRunSchema and offlineEvaluationReportSchema, with inferred types named after the shapes above. Also exports:

```ts
export declare function executeScreeningEvaluation(
  profile: CandidateProfileV1,
  inputs: EvaluationInputsV1,
  scripts: EvaluationScriptsV1,
  time: EvaluationTime,
): Promise<Result<EvaluationRunV1>>;
export declare function scoreScreeningEvaluation(
  run: EvaluationRunV1,
  labels: EvaluationLabelsV1,
  adjudication: EvaluationAdjudicationV1,
): Result<OfflineEvaluationReportV1>;
```

No labels or oracle argument is available to execution, Agent or the scripted factory. The CLI coordinator reads the independent labels and semantic oracle only for scoring. Catalog files are strict and versioned, with one matching row per case and no unknown fields. Resolve an unmatched, duplicate or wrong-version manifest as invalid_catalog. `inputsHash`, `scriptsHash`, `labelsHash` and `adjudicationHash` use hashIngestionJson on their validated fixed documents. File read and cohort failures use invalid_catalog, operational limits use command_budget or case_not_due/case_expired/case_ineligible as applicable, and entry uses invalid_environment or invalid_arguments. The exact Worker codes are invalid_catalog, command_budget, case_not_due, case_expired, case_ineligible, invalid_environment and invalid_arguments. Their fields are respectively catalog, evaluation, environment or arguments. Use observation.expiresAt for ordering. Map refused execution to refused. Record ineligible, not due, expired, request oversize or unsafe projection as deferred. Record untouched or interrupted-by-command-cutoff cases as pending with command_budget. Record other unresolved processing as failed. Use invalid_catalog for inconsistent inputs before execution. Keep only the three published outcomes under decision and all other states explicit.

**Document identity and order.** Hash each validated catalog document with `hashIngestionJson` before any evaluation sort. Preserve all its array order, including case rows, annotations and oracle lists. An effective document edit or permutation of canonically distinct entries changes that document hash. Canonical object-key order and insignificant JSON formatting preserve the canonical document hash. Exact frozen file bytes, including formatting, remain protected by the earlier Git procedure. Only the candidate profile collections already declared set-like are normalized for profile identity. Within execution, preserve semantically ordered source segments and script steps. Reference cases, script rows, observed results, labels and adjudication rows have set-like membership keyed by case ID when joining. Within scoring, unique annotation IDs and canonical oracle claims have set-like membership. These evaluation memberships do not authorize sorting the hashed documents.

**Report equality.** Permuting those case rows and unique scoring annotations/oracle lists preserves `matrix`, `counts`, `metrics`, `usage`, `criticalLanguageEligibility` and `complete` for equal case observations and budgets. Independent tests compare that exact projection separately from identity. Complete report equality includes profile identity and all four document hashes. A permutation in a hashed document can change the full report even when the scoring projection is identical. Permuting only `run.cases` with unchanged document identities and observations preserves the full report. An effective label, script, source or oracle edit invalidates the corresponding document identity. It affects metrics when it changes the assessed observations or reference meanings.

Each held-out case is a reference-screenable decision, status eligible and due at the fixed asOf, with exactly 20 cases per reference verdict. A proved hard skip is eligible for deterministic screening without AI. Tuning and held-out are disjoint by ID and significant normalized content, checked independently of labels. Companion scope is independent with genuine unrelated cases and difficult reviewable cases. Adjudicate it before exposure to results. All fixture groups have distinct IDs, fixed script bytes, independent reference labels and an independently defined semantic oracle. Predeclare critical cases and the technical measurement cohort before implementation/model outputs. Technical reference annotations are bounded (0–16 per decision, unique IDs, 1–2 refs per annotation). At least one measured model-path case has annotated requirements. Model script authors use synthetic input and the wire shape, with no runtime access to labels. The handoff records independent provenance and avoids choosing scripts after implementation output is observed.

Keep the exact oracle claim and its reference annotation (where applicable) keyed by case. At most 16 oracle claims per case. Compare canonical accepted technical claim shape, including evidence, role/use, polarity, applicability and required/preferred status, to the frozen oracle. Ignore reference quotes for absent claims. Each correct annotation counts at most once regardless of duplicate output. Attribute wrong, unsupported, fabricated and unadjudicated claims against rawTechnical, deduplicated by case and canonical claim. Measure recognized requirements from accepted claims only. Unmatched claims are never credited. Independent annotation uses the authoritative context and can classify a genuine quote as semantically misleading. An altered verdict, unauthorized proof or unsupported definitive exclusion is visible through separate reference checks. Scripted probes can deliberately exercise malformed/wrong evidence without re-labeling. The existing fixtures/synthetic-vacancies.json remains the bootstrap dataset, separate from Early M3.

**Independent language and eligibility verification.** Use the same frozen per-case adjudication file. Add separate `languageClaims` and `eligibilityClaims` arrays to the existing technical oracle. Each array permits at most 16 entries, unique by canonical claim within its case and family. Freeze exact expected claim verdicts independently against the normalized source context. Cover required versus preferred, posting language versus actual requirements, stated proficiency versus inferred levels, explicit permitted working countries versus employer country, timezone offsets/restrictions versus work-country rights, and stated contract terms versus generalized eligibility. Include positive controls, missing or contradictory facts, and genuine quotes with misleading polarity or applicability. Keep source wording exact. Strip claims that lack support or retain the applicable unknown state. A text match establishes presence. It grants no permission, proficiency, requirement or legal conclusion.

Score raw schema-valid claims and accepted claims separately for existing critical decision labels and critical reviewable scope labels. Deduplicate by case, stage, family and canonical claim. A language claim is definitive when it asserts required/preferred status, a non-null level or an explicit negative assertion. Every non-unknown eligibility value is an asserted fact for this check, including `wording` or `stated`. Supported claims contribute zero to these counters. Definitive `incorrect`, `unsupported` or `fabricated` claims increment the matching `inventedLanguage` or `inventedEligibility` counter. A missing oracle match on a definitive claim increments the matching `unadjudicated` counter and provides no evidence of zero invented assertions. Schema-invalid data remains in its existing failure accounting. Preserve raw diagnostics for supported coverage and verify the accepted output independently. Adverse scripted probes must show nonzero raw counters for invented definitive claims and zero corresponding accepted claims when the grounding guard works. Supported controls establish correct distinctions. The offline result verifies declared deterministic behavior and metric arithmetic. B2/XQ independently adjudicate instrumented real-model claims against the same semantic distinctions in their authorized evaluation. Their approved EM3-02 zero-invention requirement and every other qualification threshold stay in force.

| Metric                             | Numerator / denominator and required accounting                                                                                                                                                                                                                                                                                                                         |
| ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Final false-skip                   | Final skip among reference worth_exploring/maybe / all reference worth_exploring/maybe, including unresolved and false scope removals.                                                                                                                                                                                                                                  |
| Worth-exploring precision / recall | Final/reference worth_exploring true positives / all final worth_exploring in the decision-reference cohort and / all reference worth_exploring in that cohort respectively.                                                                                                                                                                                            |
| Raw false-skip                     | First identifiable raw skip among reference-reviewable decision inputs admitted to the script / all distinct such inputs with scriptStarts 1. Include missing raw in the denominator. The upper-bound numerator additionally includes all such missing raw. A binding/capture refusal does not start the script. Keep the separately counted guard entry.               |
| Technical recognition              | Unique independently confirmed annotations / all annotations in the predeclared measured cases, even when dispatch or final decision failed. Track incorrect, unsupported, fabricated and unadjudicated claims.                                                                                                                                                         |
| Completed-response schema validity | Single attempts with first completed text schema_valid / attempts with schema_valid or schema_invalid, including malformed, empty and oversized complete texts. A later downgrade or failed cleanup never changes first validation. No response/refusal/cancel/failure without completed text stay outside this denominator while counted in their own states.          |
| False professional-scope removal   | Scope removals among reference-reviewable decision rows and reference_reviewable companion rows / all reference-reviewable for professional consideration in that particular population. The main metric field is the companion ratio and the decision matrix records the held-out count. The denominators include each removed item.                                   |
| Completion coverage                | Reference decisions with any accepted verdict / all decision-reference rows including pending, deferred, failed, refused, missing, or professional_out_of_scope. Positive case keys join from reference to observed trace so absent results count missing.                                                                                                              |
| Separate counts                    | Critical false skip and false scope removal, unsupported definitive exclusions, all dispositions, exact modelCalls/scriptStarts, missing raw categories and token totals with missing called dimensions counted unknown. A declared skip without exact expected hard-rule proof or scope removal without allowed reference rule is an unsupported definitive exclusion. |

Ratios retain counts and value=null at a zero denominator. No undefined required metric can support a qualification. Include every matrix column with explicit zero counts. Canonical serialization uses the existing JSON key order. Canonical reports exclude clock readings, randomized SDK IDs and filesystem paths. Complete means every decision-reference row has a decision, every scope row completes with its reference scope class (reviewable means accepted decision, out-of-scope means its matching authoritative proof), and there is no unresolved case. Completion measures coverage, not model quality. For tuning/held-out, preserve any expected-case missing as an explicit incomplete report. A held-out 60-case scripted positive baseline shows 60 valid decisions. If held-out items are falsely removed, keep them in the matrix and count them as incomplete. B2/XQ apply the approved real-quality thresholds and settlement under separate authorization. Scripted evidence establishes deterministic program and local security behavior, with no estimate of real-model resistance, provider quality, eligibility, tokens, latency, limits or spend.

## Security surfaces and positive controls

All vacancy text and labels, profile free text, model output and evidence quotes cross validated data boundaries. Use a single canonical data message with trusted instructions outside it. Reject malicious structured tool output and keep embedded text inert even when it asks to fetch external URLs, read files, execute commands, override the instruction or reveal secrets. Handle instruction-like content in titles, profile text, source wording and output, as well as misleading genuine quotes, fabricated evidence, source substitution and prototype keys. Raw HTML, ANSI/OSC, bidi formatting controls, escaping and unpaired surrogates must never appear in diagnostics. Preserve allowlisted field paths/codes only and do not echo private paths, raw exceptions, complete prompts, responses, fake credentials or source content in either stream. No side effects are derived from data. Approved synthetic hashes, versions and bounded counts are the only reporting identifiers. Keep raw synthetic case traces and oracle local to tests/evaluator. For exact sizing tests use independent byte oracles and boundary/+1 probes with ASCII, astral and combining characters, JSON escapes and repeated evidence separately. The actual command verifies safe bootstrap capability through the real process entry, and the Agent tests verify the local SDK boundary, counts and late-response suppression.
