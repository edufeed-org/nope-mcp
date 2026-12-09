import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type { NostrEvent } from 'nostr-tools';
import { eventLicense, matchesLicenseFilter, LICENSE_TEXT } from '../../src/license/classify.js';
import { setGrantedPubkeys } from '../../src/license/grants.js';
import { eventToAMBResource, toSimplifiedResource } from '../../src/utils/transform.js';
import { partitionPassageHits } from '../../src/tools/passageSelection.js';
import type { PassageHit } from '../../src/indexer/client.js';

// A publisher who granted edufeed usage rights: full access, but never "open".
const G = '0'.repeat(63) + '1';
const OTHER = '0'.repeat(63) + '2';
const COPYRIGHT = 'https://de.wikipedia.org/wiki/Urheberrecht_(Deutschland)';

const event = (pubkey: string): NostrEvent => ({
  id: 'e', pubkey, created_at: 1, kind: 30142, sig: 's', content: '',
  tags: [['d', 'https://example.org/x'], ['type', 'LearningResource'], ['name', 'X'], ['license:id', COPYRIGHT]],
});
const hit = (pubkey: string, extra: Record<string, unknown>): PassageHit =>
  ({ chunk_id: 'c', event_id: 'e', event_coord: `30142:${pubkey}:https://example.org/x`, chunk_idx: 0, snippet: 's', score: 1, ...extra } as PassageHit);

describe('full-text grant', () => {
  beforeEach(() => setGrantedPubkeys(new Set([G])));
  afterEach(() => setGrantedPubkeys(new Set()));

  it('raises accessLevel but leaves licence group and label alone', () => {
    const granted = eventLicense(event(G));
    expect(granted.accessLevel).toBe('full');
    expect(granted.group).toBe('other');
    expect(granted.license?.id).toBe(COPYRIGHT);
    expect(eventLicense(event(OTHER)).accessLevel).toBe('metadata-only');
  });

  it('never satisfies the open or cc-any filter', () => {
    const { group } = eventLicense(event(G));
    expect(matchesLicenseFilter(group, 'open')).toBe(false);
    expect(matchesLicenseFilter(group, 'cc-any')).toBe(false);
    expect(matchesLicenseFilter(group, 'any')).toBe(true);
  });

  it('shows on the simplified resource', () => {
    expect(toSimplifiedResource(eventToAMBResource(event(G))!).accessLevel).toBe('full');
    expect(toSimplifiedResource(eventToAMBResource(event(OTHER))!).accessLevel).toBe('metadata-only');
  });

  it('releases a granted passage under "any" only', () => {
    const h = hit(G, { text: 't', access_level: 'full', amb: { license: COPYRIGHT } });
    expect(partitionPassageHits([h], 'any')).toEqual({ released: [h], metadataOnly: [] });
    expect(partitionPassageHits([h], 'cc-any')).toEqual({ released: [], metadataOnly: [] });
    expect(partitionPassageHits([h], 'open')).toEqual({ released: [], metadataOnly: [] });
    const other = hit(OTHER, { text: 't', access_level: 'full', amb: { license: COPYRIGHT } });
    expect(partitionPassageHits([other], 'any')).toEqual({ released: [], metadataOnly: [other] });
  });

  it('does not pass a granted passage off as CC when its enrichment is missing', () => {
    const h = hit(G, { text: 't', access_level: 'full' });
    expect(partitionPassageHits([h], 'any').released).toEqual([h]);
    expect(partitionPassageHits([h], 'cc-any')).toEqual({ released: [], metadataOnly: [] });
    expect(partitionPassageHits([h], 'open')).toEqual({ released: [], metadataOnly: [] });
  });

  it('keeps a granted passage metadata-only when the indexer did not release it', () => {
    const noText = hit(G, { access_level: 'metadata-only', amb: { license: COPYRIGHT } });
    expect(partitionPassageHits([noText], 'any')).toEqual({ released: [], metadataOnly: [noText] });
  });

  it('never releases a hit the indexer marked as full by grant unless this server holds the grant too', () => {
    // The two services' lists can differ (failed load, restart order, a
    // removal before the re-walk). Without enrichment such a hit used to pass
    // as "CC of unknown licence".
    for (const extra of [{}, { amb: { license: COPYRIGHT } }]) {
      const h = hit(OTHER, { text: 't', access_level: 'full', access_basis: 'grant', ...extra });
      expect(partitionPassageHits([h], 'any')).toEqual({ released: [], metadataOnly: [h] });
      expect(partitionPassageHits([h], 'cc-any')).toEqual({ released: [], metadataOnly: [] });
      expect(partitionPassageHits([h], 'open')).toEqual({ released: [], metadataOnly: [] });
    }
  });

  it('is explained wherever full access is described', () => {
    expect(LICENSE_TEXT.full).toMatch(/granted edufeed usage rights/);
    expect(LICENSE_TEXT.full).toMatch(/not open for reuse/);
  });
});
