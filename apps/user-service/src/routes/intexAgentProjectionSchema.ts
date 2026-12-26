import { DEFAULT_INTEX_AGENT_MODEL, INTEX_AGENT_MODEL_OPTIONS } from '@intexuraos/llm-contract';

export function intexAgentProjectionConsistencySchema(): Readonly<Record<string, unknown>> {
  return {
    oneOf: [
      {
        type: 'object',
        properties: {
          explicitModel: { const: null },
          effectiveModel: { const: DEFAULT_INTEX_AGENT_MODEL },
          source: { const: 'default_absent' },
        },
        required: ['explicitModel', 'effectiveModel', 'source'],
      },
      ...INTEX_AGENT_MODEL_OPTIONS.map(({ id }) => ({
        type: 'object',
        properties: {
          explicitModel: { const: id },
          effectiveModel: { const: id },
          source: { const: 'explicit' },
        },
        required: ['explicitModel', 'effectiveModel', 'source'],
      })),
    ],
  };
}
