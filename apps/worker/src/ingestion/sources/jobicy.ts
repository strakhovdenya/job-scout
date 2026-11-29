import type { FeedSourceAdapter } from '../config.ts';

export const jobicyFeedAdapter: FeedSourceAdapter<'jobicy'> = {
  key: 'jobicy',
  readPage() {
    throw new Error('T1b Jobicy feed is pending implementation');
  },
};
