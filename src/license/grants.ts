import { nip19 } from 'nostr-tools';
import { loadAuthorSets } from '../authors.js';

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
  for (const raw of entries) {
    const entry = raw.trim();
    if (!entry) continue;
    let decoded: ReturnType<typeof nip19.decode> | undefined;
    try {
      decoded = nip19.decode(entry);
    } catch {
      // falls through to the error below
    }
    if (decoded?.type === 'npub') pubkeys.push(decoded.data);
    else if (decoded?.type === 'naddr' && decoded.data.kind === 30000) naddrs.push(entry);
    else throw new Error(`FULLTEXT_GRANTS entry "${entry}": want an npub or the naddr of a kind 30000 list`);
  }
  return { pubkeys, naddrs };
}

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
    try {
      // loadAuthorSets matches each list by its naddr's pubkey and d.
      const directory = await loadAuthorSets(naddrs, relays);
      if (directory.sets.length < naddrs.length) {
        console.error(`FULLTEXT_GRANTS: ${naddrs.length - directory.sets.length} list(s) not found — they grant nothing`);
      }
      for (const a of directory.authors) set.add(a.pubkey);
    } catch (error) {
      console.error('Failed to load FULLTEXT_GRANTS lists — they grant nothing until restart:', error);
    }
  }
  setGrantedPubkeys(set);
  if (set.size > 0) console.error(`Full-text grants: ${set.size} publisher(s)`);
}
