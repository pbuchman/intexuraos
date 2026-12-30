import { createHash, randomUUID } from 'node:crypto';
import type { Firestore } from '@intexuraos/infra-firestore';
import { InitialSessionReadError, type IncomingMessageHandler } from '../../domain/ports/incomingMessageHandler.js';

export function deduplicateTranscriptions(
  firestore: Firestore,
  handler: IncomingMessageHandler
): IncomingMessageHandler {
  return {
    async handle(input): ReturnType<IncomingMessageHandler['handle']> {
      if (input.transcriptionJobId === undefined) return await handler.handle(input);

      // Pub/Sub IDs change when a preparation lease is reclaimed. Keep the WhatsApp
      // message ID intact for replies and claim the logical job before any turn effects.
      const id = createHash('sha256')
        .update(JSON.stringify([input.userId, input.messageId, input.transcriptionJobId]))
        .digest('hex');
      const ref = firestore.collection('intex_agent_transcription_receipts').doc(id);
      const claimId = randomUUID();
      const sessionId = await firestore.runTransaction(async (transaction) => {
        const snapshot = await transaction.get(ref);
        if (!snapshot.exists) {
          transaction.set(ref, { claimId, startedAt: new Date().toISOString() });
          return undefined;
        }
        const previous: unknown = snapshot.data()?.['sessionId'];
        // An interrupted turn may have already executed tools. Retry delivery for
        // completion or dead-letter inspection without replaying uncertain effects.
        if (typeof previous !== 'string') throw new Error('Transcription turn is unconfirmed');
        return previous;
      });
      if (sessionId !== undefined) return { sessionId };

      let result;
      try {
        result = await handler.handle(input);
      } catch (error) {
        if (error instanceof InitialSessionReadError) {
          // A delayed cleanup must never delete a replacement or completed claim.
          await firestore.runTransaction(async (transaction) => {
            const receipt = (await transaction.get(ref)).data();
            if (receipt?.['claimId'] === claimId && receipt['sessionId'] === undefined) {
              transaction.delete(ref);
            }
          });
        }
        throw error;
      }
      await ref.update({ sessionId: result.sessionId });
      return result;
    },
  };
}
