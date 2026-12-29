import { JobInbox } from '@/components/job-inbox';
import { loadInboxSnapshot } from '@/server/inbox';

export const dynamic = 'force-dynamic';

export default async function HomePage() {
  const { snapshot, errorMessage } = await loadInboxSnapshot();
  return <JobInbox snapshot={snapshot} errorMessage={errorMessage} />;
}
