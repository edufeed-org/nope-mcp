import { describe, it, expect, afterEach } from 'vitest';
import { nip19 } from 'nostr-tools';
import { parseGrantEntries, isGranted, setGrantedPubkeys, grantedFromLists } from '../../src/license/grants.js';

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
      expect(() => parseGrantEntries([bad])).toThrow(/FULLTEXT_GRANTS entry 1/);
      // a pasted secret must not reach the log through the error
      expect(() => parseGrantEntries([bad])).not.toThrow(new RegExp(bad.slice(8)));
    }
  });
});

describe('grant lists', () => {
  const C = 'c'.repeat(64);
  const D = 'd'.repeat(64);
  const pointer = { kind: 30000, pubkey: B, identifier: 'l' };
  const ev = (pubkey: string, d: string, created_at: number, ps: string[], kind = 30000) =>
    ({ id: 'i', sig: 's', content: '', kind, pubkey, created_at, tags: [['d', d], ...ps.map((p) => ['p', p])] });

  it('takes the newest event of the list signer and ignores everything else', () => {
    const events = [
      ev(B, 'l', 5, [C]),
      ev(B, 'l', 9, [C, D, 'not-a-key']),
      ev(A, 'l', 99, [A]), // same d, foreign signer
      ev(B, 'other', 99, [A]), // right signer, other list
      ev(B, 'l', 99, [A], 30142), // right signer and d, wrong kind
    ];
    expect([...grantedFromLists([pointer], events)].sort()).toEqual([C, D]);
    expect(grantedFromLists([pointer], []).size).toBe(0);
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
