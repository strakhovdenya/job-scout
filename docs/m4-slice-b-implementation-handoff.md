# Implementation Engineer handoff — M4 Slice B (Google OAuth single-owner auth + vacancy Save/Dismiss persistence)

## Approved scope and Git references

- **Approved PRD:** `docs/m4-job-inbox-prd.md` (`FR-4`, `FR-5`, `AC-M4-3`, `AC-M4-4`)
- **Auth dependency decision:** Option B — lightweight custom Google OIDC helper using Node built-in `crypto` and `fetch` (**zero new npm dependencies**, zero lockfile changes).
- **Base branch and SHA:** `main` @ `b79394884eb5d7d3cfee4b41bab10fbafbd4769d`
- **Task branch:** `test/m4-slice-b-auth-decisions`
- **Original frozen test baseline SHA:** `9db45af2a2be59ba473a64739c9f87be3c0df0cf`
- **Test handoff SHA:** `70f94ace9b2743be17d8e6dcba819ff8cc936939`

## Protected baseline integrity & approved correction

Four of five frozen test files are byte-for-byte unchanged against `9db45af2a2be59ba473a64739c9f87be3c0df0cf`:

- `packages/core/src/inbox-decisions.test.ts` — **unchanged**
- `apps/web/src/server/auth.test.ts` — **unchanged**
- `apps/web/src/server/decision-route.test.ts` — **unchanged**
- `apps/web/src/components/job-inbox-decisions.test.tsx` — **unchanged**

**Owner-approved baseline correction (recorded):**

- File: `packages/firestore/src/inbox-decisions.test.ts`
- Reason: `undecidedVacancy` used `source: 'himalayas'` with `externalId: '502'`, which failed `sourceIdentitySchema` in `packages/core/src/ingestion/observation.ts` (`Invalid source external ID`, because Himalayas requires a `https://himalayas.app/companies/<slug>/jobs/<slug>` URL). Session 1 stopped at the earlier missing `VACANCY_DECISIONS_COLLECTION` assertion on line 452.
- Applied minimal correction (explicitly approved by owner in Session 2): updated `createStoredVacancy` to derive `jobUrl` from `input.externalId` for Himalayas and set `undecidedVacancy.externalId` to `'https://himalayas.app/companies/remote-eu-ag/jobs/senior-full-stack-engineer'`.

## GREEN-to-REFACTOR (`code-simplifier`) findings and dispositions

1. **Removed `import 'server-only'` from `apps/web/src/server/auth.ts` and `apps/web/src/server/vacancy-decision-handler.ts`** — matches existing `apps/web/src/server/health.ts` pattern so Vitest can import pure server modules directly without bundler condition overrides.
2. **Removed `zod` import from `apps/web/src/server/auth.ts`** — `apps/web` does not declare `zod` as a direct dependency; replaced with explicit strict runtime type guards (`isPlainRecord`, `hasExactKeys`, `isNonEmptyString`, `isPositiveSafeInt`) to maintain zero new dependencies and zero lockfile changes.
3. **Deduplicated OIDC config resolution in `apps/web/src/server/auth.ts`** — collapsed repeated production and non-production OIDC env-reading blocks into a single shared path after rejecting production mock auth and returning non-production mock config early.
4. **Extracted `callbackError` helper in `apps/web/src/app/api/auth/callback/route.ts`** — replaced 5 repeated `Response.json` + `clearStateCookieHeader` + `no-store` blocks with one small local helper.
5. **Fixed 4 ESLint findings** — applied optional chaining (`config?.mode !== 'oidc'`, `authConfig?.mode !== 'oidc'`) and omitted `nowMs: Date.now()` in `apps/web/src/app/page.tsx` render path (relies on `getAuthenticatedOwner`'s default clock).

## Verification results

| Check                                                                | Result                                                                                                                                                                                                                                                                                                      |
| -------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pnpm.cmd exec prettier --check .` (via `pnpm.cmd check`)            | **PASS** — All matched files use Prettier code style                                                                                                                                                                                                                                                        |
| `pnpm.cmd exec eslint --max-warnings=0 <17 changed/new files>`       | **PASS** — 0 errors, 0 warnings (full-repo `eslint --max-warnings=0 .` hit default 2 GB Windows Node heap limit)                                                                                                                                                                                            |
| `pnpm.cmd run lint:architecture`                                     | **PASS** — Architecture boundaries passed                                                                                                                                                                                                                                                                   |
| `pnpm.cmd run lint:skills`                                           | **PASS** — Skill identities, references and canonical templates passed                                                                                                                                                                                                                                      |
| `pnpm.cmd run typecheck`                                             | **PASS** — Root + all 5 workspace packages (`next typegen && tsc -p tsconfig.json`)                                                                                                                                                                                                                         |
| Frozen Slice B unit suites (5 files, 6 tests)                        | **PASS** — 5/5 files, 6/6 tests                                                                                                                                                                                                                                                                             |
| `pnpm.cmd run test`                                                  | **83/87 files, 743/751 tests passed.** All `packages/core`, `packages/firestore`, `packages/agent`, and `apps/web` tests passed. 4 pre-existing unrelated Windows/POSIX failures (`craftsmanship.test.ts`, `manual-foreground/session.test.ts`, and 2 `private-report-publication` symlink/hardlink tests). |
| `pnpm.cmd run build`                                                 | **PASS** — All 5 workspace packages including `next build` (Turbopack)                                                                                                                                                                                                                                      |
| `package.json` / `pnpm-lock.yaml`                                    | **Unchanged** (zero new dependencies)                                                                                                                                                                                                                                                                       |
| `git diff 9db45af2a2be59ba473a64739c9f87be3c0df0cf -- <4 untouched>` | **Empty** (byte-for-byte intact)                                                                                                                                                                                                                                                                            |

## Known limitations / follow-ups

- Cloud Run Service Terraform (`infra/terraform/web.tf`) and manual WIF `deploy-web.yml` CD workflow are out of scope (M4 Slice C).
- OAuth ID token signature verification relies on direct TLS-authenticated server-to-server token exchange with Google's `https://oauth2.googleapis.com/token` endpoint (per OIDC Core §3.1.3.7), strictly validating `iss`, `aud`, `exp`, `nonce`, `email_verified === true`, and case-normalized `JOBSCOUT_ALLOWED_EMAIL`.
