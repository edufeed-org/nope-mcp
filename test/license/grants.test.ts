import { describe, it, expect, afterEach } from 'vitest';
import { nip19 } from 'nostr-tools';
import { parseGrantEntries, isGranted, setGrantedPubkeys } from '../../src/license/grants.js';

const A = 'a'.repeat(64);
const B = 'b'.repeat(64);

describe('FULLTEXT_GRANTS entries', () => {
  it('takes npubs and naddrs of kind 30000 lists, trimmed, empties ignored', () => {
    const list = nip19.naddrEncode({ kind: 30000, pubkey: B, identifier: 'fulltext-grants' });
    expect(parseGrantEntries([` ${nip19.npubEncode(A)} `, '', list])).toEqual({ pubkeys: [A], naddrs: [list] });
    expect(parseGrantEntries([])).toEqual({ pubkeys: [], naddrs: [] });
  });

  it('rejects anything else: hex pubkey, naddr of another kind, garbage', () => {
    const lr = nip19.naddrEncode({ kind: 30142, pubkey: B, identifier: 'x' });
    for (const bad of [A, lr, 'npub1nonsense']) {
      expect(() => parseGrantEntries([bad])).toThrow(/FULLTEXT_GRANTS/);
    }
  });
});

describe('isGranted', () => {
  afterEach(() => setGrantedPubkeys(new Set()));
  it('is false until a set is installed, and for a missing pubkey', () => {
    expect(isGranted(A)).toBe(false);
    setGrantedPubkeys(new Set([A]));
    expect(isGranted(A)).toBe(true);
    expect(isGranted(B)).toBe(false);
    expect(isGranted(undefined)).toBe(false);
  });
});
