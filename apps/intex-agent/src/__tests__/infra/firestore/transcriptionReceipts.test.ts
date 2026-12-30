import { createFakeFirestore, type Firestore } from '@intexuraos/infra-firestore';
import { describe, expect, it, vi } from 'vitest';
import { deduplicateTranscriptions } from '../../../infra/firestore/transcriptionReceipts.js';
import { decodeIntexMessageIngestPush } from '../../../infra/pubsub/decoder.js';

function delivery(jobId?: string): ReturnType<typeof decodeIntexMessageIngestPush> {
  const data = Buffer.from(JSON.stringify({
    type: 'intex.message.ingest',
    userId: 'user-audio',
    messageId: 'wamid.voice.1',
    transcriptionJobId: jobId,
    sourceType: 'whatsapp_audio_transcript',
    text: 'synthetic',
    timestamp: '2026-12-27T11:53:00.000Z',
  })).toString('base64');
  return decodeIntexMessageIngestPush({ message: { data } });
}

describe('transcription intake', () => {
  it('processes one turn across republished jobs and independent consumers', async () => {
    const firestore = createFakeFirestore() as unknown as Firestore;
    const handle = vi.fn(async () => ({ sessionId: 'session' }));
    const first = deduplicateTranscriptions(firestore, async () => handle);
    const retry = deduplicateTranscriptions(firestore, async () => handle);
    const result = await first.handle(delivery('job-123'));
    expect(await retry.handle(delivery('job-123'))).toEqual(result);
    expect(handle).toHaveBeenCalledTimes(1);
    await retry.handle(delivery('other'));
    await retry.handle(delivery());
    expect(handle).toHaveBeenCalledTimes(3);
  });

  it.each([{ startedAt: expect.any(String) }, { sessionId: 'completed' }])(
    'preserves a receipt changed during the initial read (%j)',
    async (change) => {
      const firestore = createFakeFirestore() as unknown as Firestore;
      const receipts = firestore.collection('intex_agent_transcription_receipts');
      const execute = vi.fn();
      const winner = deduplicateTranscriptions(firestore, async () => async (): Promise<{ sessionId: string }> => {
        if ('startedAt' in change) throw new Error('interrupted');
        return { sessionId: 'completed' };
      });
      const consumer = deduplicateTranscriptions(firestore, async () => {
        const concurrent = winner.handle(delivery('job'));
        if ('startedAt' in change) await expect(concurrent).rejects.toThrow('interrupted');
        else await concurrent;
        return execute;
      });

      const result = consumer.handle(delivery('job'));
      if ('startedAt' in change) await expect(result).rejects.toThrow('unconfirmed');
      else await expect(result).resolves.toEqual(change);
      expect(execute).not.toHaveBeenCalled();
      expect((await receipts.get()).docs[0]?.data()).toMatchObject(change);
    }
  );

  it('does not repeat an uncertain turn or acknowledge it as completed', async () => {
    const firestore = createFakeFirestore() as unknown as Firestore;
    const handle = vi.fn().mockRejectedValue(new Error('interrupted'));
    const consumer = deduplicateTranscriptions(firestore, async () => handle);
    await expect(consumer.handle(delivery('job'))).rejects.toThrow('interrupted');
    await expect(consumer.handle(delivery('job'))).rejects.toThrow('unconfirmed');
    expect(handle).toHaveBeenCalledTimes(1);
  });
});
