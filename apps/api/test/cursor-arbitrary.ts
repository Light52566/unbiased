// fast-check arbitrary for feed cursors. The Filter arbitrary is shared with
// packages/shared and lives in `@unbiased/shared/testing`.
import * as fc from 'fast-check';
import { timestampArb } from '@unbiased/shared/testing';

import type { FeedCursor } from '../src/feed.js';

/** A cursor as the API issues them (UTC, microseconds). */
export const cursorArb: fc.Arbitrary<FeedCursor> = fc
  .record({ at: timestampArb, us: fc.integer({ min: 0, max: 999 }), id: fc.uuid({ version: 4 }) })
  .map(({ at, us, id }) => ({
    publishedAt: at.replace('Z', `${String(us).padStart(3, '0')}Z`),
    id,
  }));
