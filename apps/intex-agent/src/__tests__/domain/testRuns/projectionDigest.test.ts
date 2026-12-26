import { expect, it } from 'vitest';

import { digestMatrixCorpusFinalizationProjection } from '../../../domain/testRuns/projectionDigest.js';
import { testRunRecord } from './testRunFixtures.js';

it('matches the stored finalization digest for the original preflight record', () => {
  expect(digestMatrixCorpusFinalizationProjection(testRunRecord(), [])).toBe(
    '5bd3286e0fc5cfbe075ead9b7467fc68178118365b7d1bf446ef1f060895b661'
  );
});
