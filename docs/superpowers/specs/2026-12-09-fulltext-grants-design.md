# Full-text grants for copyrighted learning resources — design

Status: draft for laoc's approval, 2026-12-09. Lines marked *(my call)* were not decided by laoc.
Covers two repos: `amb-indexer` and `nope-mcp` (this repo, formerly amb-mcp), plus one homelab variable.

## Intent

Some publishers keep their materials under copyright but have granted edufeed the right to use them: index the full text, show it and quote passages in answers. The first case is HoF Halle-Wittenberg (lehre-fuer-lehre.de, 149 records with 119 PDFs, crawler in `nostr-source-crawlers`, bot key `npub1q94y4ltarjzkdxjtlp5urtfy7zwn3d4qr9kr8rghmdl5a286nj2s4gnr39`).

Today both services decide by licence alone (2026-10-28 licence tiers): the copyright URI means match-only indexing without attachments in the indexer and `accessLevel: "metadata-only"` in nope-mcp. A grant is a fact about a publisher and edufeed, not a licence, so the licence on the record stays as it is and the grant is kept separately.

## Goals

- A learning resource (kind 30142) from a granted publisher is treated as full access in the indexer and in nope-mcp: full text stored, attached files (PDFs) indexed, passages shown and quotable. (laoc: "the second one")
- Grants are configured flexibly: single npubs and Nostr lists can be mixed. (laoc)
- The grant list can live on Nostr, so adding a publisher is an edit to a list, not a deployment. (laoc: option 2, "more sustainable")
- Who signs a list is not restricted by the design; whoever configures the service chooses which lists it trusts. (laoc)

## Non-goals

- No change to the licence tag of any record, and no change to the crawlers.
- No grant narrower than a publisher key (no per-site or per-record grants). *(my call: a NIP-51 `p` tag has no place for a URL scope, and granted keys are bot keys that publish one site each)*
- No periodic refresh, no automatic re-walk, no `accessBasis` field on results (cut in review 2026-12-09; add when needed).
- Kinds other than 30142. They are not under the licence-tier policy.
- edufeed-app showing that a record is available by grant.

## Anti-goals

- A granted record must never count as openly licensed: it stays out of `licenseFilter` `open` and `cc-any`, and its licence label stays "Urheberrechtlich geschützt". The grant is to edufeed, not a reuse licence for the reader.
- A failure to load a list must never widen access.

## Constraints

- The indexer and nope-mcp must agree, as they already must for licence classification (`license.go` ↔ `src/license/classify.ts`). Otherwise passages exist that nope-mcp refuses to release, or the reverse.
- nope-mcp already loads NIP-51 follow sets (kind 30000) by naddr at startup (`loadAuthorSets` in `src/authors.ts`, env `AMB_AUTHOR_SETS`). The indexer has a relay client (`relay_client.go`) but no list loader.
- Three nope-mcp instances and one indexer per relay are deployed from the homelab roles `nope-mcp` and `amb-relay`.

## Approaches

Where the grant list lives:

1. Config list of pubkeys in both services. Smallest, but every new publisher is a redeploy and the grant is invisible outside.
2. **Entries that are either a pubkey or the address of a Nostr list — picked by laoc.** One setting, `FULLTEXT_GRANTS`, takes npubs and naddrs of kind 30000 follow sets, mixed. A list entry means "every `p` in that list". This contains approach 1 as the npub-only case.
3. A tag on each record set by the publisher. Self-asserted, so it would need a trusted list behind it anyway; dropped.

## Design

### The setting

`FULLTEXT_GRANTS` — comma-separated, same format in both services, fed from one homelab variable:

- `npub1…`: that publisher is granted.
- `naddr1…` of a kind 30000 event: every pubkey in its `p` tags is granted. The list's signer is whoever the naddr names; relay hints in the naddr are used, plus the service's own relay. Only an event signed by the pubkey in the naddr is accepted.

Empty or unset: no grants, behaviour as today. An entry that does not parse is a startup error. *(my call)*

The granted set is the union of all entries. Lists are loaded once at startup, as nope-mcp already does for `AMB_AUTHOR_SETS`; there is no periodic refresh. (laoc 2026-12-09, after review: cut refresh and automatic re-walk)

Failure rule: a list that cannot be loaded at startup contributes nothing and the failure is logged loudly; npub entries are always in effect.

### amb-indexer

- `Worker.Process` (`worker.go`, where `permissive` is computed for `isLR`): `permissive = licence allowed || author is granted`. Everything downstream already follows from `permissive`: text policy `full`, attachments via `encoding:contentUrl`, `license_permissive: true` on the chunks, full text in the relay `setcontent`, status `fetched`.
- A granted record is not `restricted`, so the text-mining reservation check does not run for it. That is intended: the publisher agreed directly.
- The licence string stored on the chunk stays the record's own licence.
- Nothing re-walks by itself. After the granted set changed and the indexer was restarted, the operator triggers a re-walk (`POST /admin/cursor`). The 30142 hash includes the text policy, so only records whose policy changed are reprocessed.
- A log line at load states how many pubkeys are granted and from which entries.

### nope-mcp

- One module holds the granted set and answers `isGranted(pubkey)`; it reuses the naddr decoding and fetching of `src/authors.ts`.
- `eventLicense(event)` and the resource transform (`src/utils/transform.ts`) return `accessLevel: "full"` when the licence group gives full access **or** the event's pubkey is granted. `group` and `license` are unchanged, so `matchesLicenseFilter` keeps granted copyright records out of `open` and `cc-any` without further code.
- `partitionPassageHits` (`src/tools/passageSelection.ts`): the pubkey is the middle part of `event_coord` (`30142:<pubkey>:<d>`). A hit is released when the indexer did not mark it metadata-only, it has text, and its licence gives full access or its pubkey is granted. The grant is checked before the existing exception for hits without `amb` enrichment: that exception releases a hit under `cc-any` as "CC of unknown licence", which a granted copyright record must never be. A granted hit is released under `any` only.
- Wording (`LICENSE_TEXT.full`, server instructions, tool descriptions): full access also applies "where the publisher has granted edufeed usage rights; such resources keep their copyright licence and are not open for reuse". The instruction to always name licence and creator stays.

### Added after the branch review (2026-12-09)

The two services' granted sets can differ for a while (a failed list load, restart order, a removal before the re-walk). To keep that from widening access:

- The indexer marks chunks and search hits that are full only by grant with `access_basis: "grant"`. This is a signal between the services, not the result field `accessBasis` that was cut.
- nope-mcp releases a hit so marked only when its own set holds the publisher too; otherwise the hit is metadata-only under `any` and absent under `open` and `cc-any`. Without this, such a hit without metadata enrichment passed as "CC of unknown licence".
- Both services take the newest version of a list and require their own relay to answer when lists are loaded; nope-mcp fetches the lists itself instead of going through the author-set loader (which also fetched profiles and could drop loaded lists on a profile timeout).
- A learning resource that is no longer restricted drops its leftover "robots unavailable" row in the indexer, so the recheck poller stops re-enqueueing it.
- A rejected entry is reported by position and first five characters, never in full.

Known and left: a granted hit without enrichment is released under `any` with `license: null`; the Go and TypeScript decoders differ on deliberately malformed bech32 entries.

### Deployment

- Homelab: one variable (list of entries) rendered into `FULLTEXT_GRANTS` in `roles/amb-relay/templates/env.indexer.j2` and in the nope-mcp env template.
- First content: the HoF bot npub, either directly or in a follow set `fulltext-grants` created with `nak`. Which of the two is an operations choice, not part of the build.
- Adding a publisher: edit the list (or the variable), restart the indexer and nope-mcp, trigger the re-walk.
- Removing a publisher: same steps. nope-mcp stops releasing the passages from its restart on; the full text stays in the index and on the relay until the re-walk has run, so the re-walk is part of the removal, not optional.
- First rollout: deploy both services, then set the variable, restart, re-walk. HoF records must already be on the relay (their first publish is a separate go).

### Tests

- Indexer: table test for the `permissive` decision (granted + copyright → full with attachments and no reservation check; not granted → as today; granted + CC → unchanged); list loading with a fake relay, including a list that cannot be loaded.
- nope-mcp: `eventLicense` and `partitionPassageHits` with a granted pubkey under each `licenseFilter`; a granted record is absent from `open` and `cc-any`; list loading failure leaves the set empty.

## Left to the builder

- Names of the Go and TypeScript identifiers and of the metric.
- How nope-mcp's three entry points (`http.ts`, `stdio.ts`, `index.ts`) share the loading code.
- Whether the relay's own search applies a licence gate of its own (not checked for this design).

## Open (laoc)

- Whether other kinds from a granted publisher should ever be covered.
- How edufeed-app should present a granted record.
