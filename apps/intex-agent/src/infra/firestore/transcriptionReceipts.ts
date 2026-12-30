import { createHash } from 'node:crypto';
import type { Firestore } from '@intexuraos/infra-firestore';
import type { IncomingMessageHandler, IntexIncomingMessage, IncomingMessageHandlerResult } from '../../domain/ports/incomingMessageHandler.js';

export function deduplicateTranscriptions(
  firestore: Firestore,
  prepare: (input: IntexIncomingMessage) => Promise<() => Promise<IncomingMessageHandlerResult>>
): IncomingMessageHandler {
  return {
    async handle(input): ReturnType<IncomingMessageHandler['handle']> {
      if (input.transcriptionJobId === undefined) {
        const execute = await prepare(input);
        return await execute();
      }

      // Pub/Sub IDs change when a preparation lease is reclaimed. Keep the WhatsApp
      // message ID intact for replies and claim the logical job before any turn effects.
      const id = createHash('sha256')
        .update(JSON.stringify([input.userId, input.messageId, input.transcriptionJobId]))
        .digest('hex');
      const ref = firestore.collection('intex_agent_transcription_receipts').doc(id);
      const existing = await ref.get();
      if (existing.exists) return confirmedTurn(existing.data()?.['sessionId']);

      // A failed session read leaves nothing to clean up during a Firestore outage.
      const execute = await prepare(input);
      const previous = await firestore.runTransaction(async (transaction) => {
        const snapshot = await transaction.get(ref);
        if (snapshot.exists) return confirmedTurn(snapshot.data()?.['sessionId']);
        transaction.set(ref, { startedAt: new Date().toISOString() });
        return undefined;
      });
      if (previous !== undefined) return previous;

      const result = await execute();
      await ref.update({ sessionId: result.sessionId });
      return result;
    },
  };
}

function confirmedTurn(sessionId: unknown): IncomingMessageHandlerResult {
  // An interrupted turn may have executed tools. Never replay uncertain effects.
  if (typeof sessionId !== 'string') throw new Error('Transcription turn is unconfirmed');
  return { sessionId };
}
