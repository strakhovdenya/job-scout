import Alert from '@mui/material/Alert';
import Button from '@mui/material/Button';
import Container from '@mui/material/Container';
import Paper from '@mui/material/Paper';
import Stack from '@mui/material/Stack';
import Typography from '@mui/material/Typography';
import { headers } from 'next/headers';
import { parseInboxSearchParams } from '@/components/inbox-query';
import { JobInbox } from '@/components/job-inbox';
import { getAuthenticatedOwner } from '@/server/auth';
import { loadInboxSnapshot } from '@/server/inbox';

export const dynamic = 'force-dynamic';

function AuthGateCard({
  reason,
}: {
  readonly reason: 'unauthenticated' | 'forbidden' | 'misconfigured';
}) {
  if (reason === 'misconfigured') {
    return (
      <Container component="main" maxWidth="sm" sx={{ py: 8 }}>
        <Paper variant="outlined" sx={{ p: 4 }}>
          <Stack spacing={2}>
            <Typography component="h1" variant="h5" sx={{ fontWeight: 700 }}>
              Service unavailable
            </Typography>
            <Alert severity="error" role="alert">
              Authentication is not properly configured on this server. Access
              is denied until the issue is resolved.
            </Alert>
          </Stack>
        </Paper>
      </Container>
    );
  }

  if (reason === 'forbidden') {
    return (
      <Container component="main" maxWidth="sm" sx={{ py: 8 }}>
        <Paper variant="outlined" sx={{ p: 4 }}>
          <Stack spacing={2}>
            <Typography component="h1" variant="h5" sx={{ fontWeight: 700 }}>
              Access denied
            </Typography>
            <Alert severity="warning" role="alert">
              Your signed-in account is not authorized to access this private
              Job Inbox.
            </Alert>
            <Stack direction="row" spacing={1}>
              <form action="/api/auth/logout" method="POST">
                <Button type="submit" variant="outlined">
                  Sign out
                </Button>
              </form>
              <Button href="/api/auth/login" variant="contained">
                Switch account
              </Button>
            </Stack>
          </Stack>
        </Paper>
      </Container>
    );
  }

  return (
    <Container component="main" maxWidth="sm" sx={{ py: 8 }}>
      <Paper variant="outlined" sx={{ p: 4 }}>
        <Stack spacing={2.5}>
          <Typography component="h1" variant="h5" sx={{ fontWeight: 700 }}>
            JobScout Job Inbox
          </Typography>
          <Typography variant="body2" color="text.secondary">
            Sign in with your authorized Google account to review screened
            vacancies.
          </Typography>
          <Button href="/api/auth/login" variant="contained">
            Sign in with Google
          </Button>
        </Stack>
      </Paper>
    </Container>
  );
}

interface HomePageProps {
  readonly searchParams: Promise<Record<string, string | string[] | undefined>>;
}

export default async function HomePage({ searchParams }: HomePageProps) {
  const requestHeaders = await headers();
  const owner = getAuthenticatedOwner({
    env: process.env,
    cookieHeader: requestHeaders.get('cookie'),
  });

  if (!owner.ok) {
    return <AuthGateCard reason={owner.reason} />;
  }

  const [{ snapshot, errorMessage }, rawSearchParams] = await Promise.all([
    loadInboxSnapshot(),
    searchParams,
  ]);
  const urlState = parseInboxSearchParams(rawSearchParams);

  return (
    <JobInbox
      snapshot={snapshot}
      errorMessage={errorMessage}
      ownerEmail={owner.email}
      authMode={owner.mode}
      initialDecisionFilter={urlState.decision ?? 'new'}
      initialVerdictFilter={urlState.verdict ?? 'all'}
      initialRemoteFilter={urlState.remote ?? 'all'}
      initialSourceFilter={urlState.source ?? 'all'}
      initialSearchQuery={urlState.searchQuery ?? ''}
      initialSortOrder={urlState.sort ?? 'recommended'}
      initialSelectedRecordId={urlState.selectedRecordId ?? null}
    />
  );
}
