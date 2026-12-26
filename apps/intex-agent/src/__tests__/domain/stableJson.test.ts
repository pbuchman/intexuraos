import { describe, expect, it } from 'vitest';

import { stableJson } from '../../domain/stableJson.js';

describe('stableJson', () => {
  it('preserves the UTF-8 bytes of stored digests, including locale ordering and escaping', () => {
    const value = { Z: 'Zażółć 🌲', a: { text: '"\n\\', id: 'wamid' } };
    const expected = '{"a":{"id":"wamid","text":"\\"\\n\\\\"},"Z":"Zażółć 🌲"}';
    expect(Buffer.from(stableJson(value), 'utf8')).toEqual(Buffer.from(expected, 'utf8'));
  });

  it('preserves array order, missing values and nested object ordering', () => {
    const value = [{ z: true, b: null, a: [3, 1], absent: undefined }, undefined, false];
    const expected = '[{"a":[3,1],"b":null,"z":true},null,false]';
    expect(Buffer.from(stableJson(value), 'utf8')).toEqual(Buffer.from(expected, 'utf8'));
  });
});
