import { nip19, SimplePool, type NostrEvent } from 'nostr-tools';
import type { AddressPointer } from 'nostr-tools/nip19';
import { decodeAuthorSetNaddrs, WS_IMPL } from '../authors.js';

/**
 * Full-text grants (FULLTEXT_GRANTS, docs/superpowers/specs/2026-12-09-fulltext-grants-design.md):
 * publishers who granted edufeed the right to index, show and quote their
 * kind-30142 resources although the licence is not open. amb-indexer reads
 * the same setting (grants.go) and both must agree.
 *
 * A grant raises the access level only. It never changes a resource's
 * licence group or label, so granted resources stay out of the `open` and
 * `cc-any` license filters.
 */
let granted: ReadonlySet<string> = new Set();

export function setGrantedPubkeys(set: ReadonlySet<string>): void {
  granted = set;
}

export function isGranted(pubkey: string | undefined): boolean {
  return pubkey !== undefined && granted.has(pubkey);
}

/** Entries are `npub1…` (one publisher) or the `naddr1…` of a kind 30000 follow set. Anything else throws. */
export function parseGrantEntries(entries: string[]): { pubkeys: string[]; naddrs: string[] } {
  const pubkeys: string[] = [];
  const naddrs: string[] = [];
  entries.forEach((raw, i) => {
    const entry = raw.trim();
    if (!entry) return;
    let decoded: ReturnType<typeof nip19.decode> | undefined;
    try {
      decoded = nip19.decode(entry);
    } catch {
      // falls through to the error below
    }
    if (decoded?.type === 'npub') pubkeys.push(decoded.data);
    else if (decoded?.type === 'naddr' && decoded.data.kind === 30000) naddrs.push(entry);
    // never echo the entry: a pasted nsec would land in the log
    else throw new Error(`FULLTEXT_GRANTS entry ${i + 1} (${entry.slice(0, 5)}…): want an npub or the naddr of a kind 30000 list`);
  });
  return { pubkeys, naddrs };
}

/**
 * The pubkeys granted by the lists: per list, the `p` tags of the newest
 * kind-30000 event signed by the list's own pubkey with its `d` (the same
 * rule as amb-indexer LoadGrants). The relays' answer is not trusted to
 * match the filter.
 */
export function grantedFromLists(pointers: AddressPointer[], events: NostrEvent[]): Set<string> {
  const set = new Set<string>();
  for (const p of pointers) {
    const newest = events
      .filter((e) => e.kind === 30000 && e.pubkey === p.pubkey && e.tags.some((t) => t[0] === 'd' && t[1] === p.identifier))
      .sort((a, b) => b.created_at - a.created_at)[0];
    if (!newest) {
      console.error(`FULLTEXT_GRANTS: list ${p.pubkey}:${p.identifier} not found — it grants nothing until restart`);
      continue;
    }
    for (const t of newest.tags) if (t[0] === 'p' && /^[0-9a-f]{64}$/.test(t[1] ?? '')) set.add(t[1]);
  }
  return set;
}

const FETCH_TIMEOUT = 15000;

/**
 * Resolve FULLTEXT_GRANTS and install the result. A malformed entry throws
 * (startup must not continue with a half-read setting). Lists that cannot be
 * loaded grant nothing: a failure never widens access.
 * shortcut: resolved once at startup, no refresh; restart after a list changed.
 */
export async function initGrants(setting: string | undefined, relays: string[]): Promise<void> {
  const { pubkeys, naddrs } = parseGrantEntries((setting ?? '').split(','));
  const set = new Set(pubkeys);
  if (naddrs.length > 0) {
    const pointers = decodeAuthorSetNaddrs(naddrs);
    const all = [...new Set([...relays, ...pointers.flatMap((p) => p.relays ?? [])])];
    const pool = new SimplePool({ websocketImplementation: WS_IMPL } as ConstructorParameters<typeof SimplePool>[0]);
    try {
      // The server's own relay must answer; hint relays are extra. Otherwise
      // an outage there would let an older copy on a hint relay pass as current.
      if (relays[0]) await pool.ensureRelay(relays[0]);
      const events = await Promise.race([
        pool.querySync(all, {
          kinds: [30000],
          authors: pointers.map((p) => p.pubkey),
          '#d': pointers.map((p) => p.identifier),
        }),
        new Promise<NostrEvent[]>((_, reject) =>
          setTimeout(() => reject(new Error('Timeout fetching FULLTEXT_GRANTS lists')), FETCH_TIMEOUT),
        ),
      ]);
      for (const pk of grantedFromLists(pointers, events)) set.add(pk);
    } catch (error) {
      console.error('Failed to load FULLTEXT_GRANTS lists — they grant nothing until restart:', error);
    } finally {
      pool.close(all);
    }
  }
  setGrantedPubkeys(set);
  if (set.size > 0) console.error(`Full-text grants: ${set.size} publisher(s)`);
}
