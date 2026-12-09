# Full-text grants Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

Review 2026-12-09: A1/B1 collapse to one `LoadGrants`/`loadGrants` per service (parse errors returned before any fetch); two redundant worker tests cut.

**Goal:** Learning resources (kind 30142) from publishers listed in `FULLTEXT_GRANTS` are full access in amb-indexer and nope-mcp although their licence is not open.

**Architecture:** Each service resolves `FULLTEXT_GRANTS` (npubs and naddrs of kind-30000 follow sets) once at startup into a set of hex pubkeys. The indexer ORs "author is granted" into its existing `permissive` decision; nope-mcp ORs it into `accessLevel` and into the passage release rule. Licence group and label are never changed, so licence filters keep excluding granted records from `open` and `cc-any`.

**Tech Stack:** Go + nostrlib fork (`fiatjaf.com/nostr`) in `~/coding/edufeed/amb-indexer`; TypeScript + nostr-tools + vitest in `~/coding/edufeed/amb-mcp` (the nope-mcp repo); Ansible in `~/coding/homelab`.

**Spec:** `docs/superpowers/specs/2026-12-09-fulltext-grants-design.md` (this repo)

Three repos, three parts. Parts A and B are independent and each ships working software; C only wires config. Each part gets its own branch in its repo.

## Global Constraints

- Setting name `FULLTEXT_GRANTS`, comma-separated, identical format in both services: `npub1…` or `naddr1…` of a kind 30000 event. Empty or unset = no grants = today's behaviour.
- An entry that is neither a valid npub nor a naddr of kind 30000 is a startup error.
- A list event counts only when its pubkey, kind and `d` match the naddr. Granted pubkeys are its `p` tag values.
- Lists load once at startup. No refresh, no automatic re-walk, no `accessBasis` field.
- A list that cannot be loaded contributes nothing and is logged as an error; npub entries still apply.
- Only kind 30142 is affected.
- A granted record keeps its licence string and label and never matches `licenseFilter` `open` or `cc-any`.

## Review Focus

- nope-mcp passage hit of a granted pubkey **without** `amb` enrichment, indexer says `full`: must be released under `any` only, never under `cc-any`. (Task B2 test)
- A kind-30000 event from another pubkey with the same `d`, returned by the relay: its `p` tags grant nothing. (Tasks A1, B1 tests)
- Granted publisher whose site reserves text mining (robots/header): the reservation check is not called and the record is indexed in full. (Task A2 test)
- Grant removed: the same event reprocessed without the grant gets empty `setcontent`, status `license_denied`, match-only chunks. (Task A2 test)
- Entry with surrounding spaces or an empty item (`"npub1…, ,naddr1…"`): trimmed, empties ignored; a hex pubkey or a naddr of kind 30142 fails startup. (Tasks A1, B1 tests)

---

## Part A — amb-indexer

### Task A1: Resolve `FULLTEXT_GRANTS`

**Files:** create `grants.go`, `grants_test.go`; modify `config.go` (field + env), `config_test.go`

**Interfaces — produces:**

```go
// Config
FulltextGrants []string // splitCSV(os.Getenv("FULLTEXT_GRANTS"))

// Grants is the set of granted authors, keyed by lower-case hex pubkey.
type Grants map[string]bool

// GrantList is one naddr entry.
type GrantList struct{ PubKeyHex, D string; Relays []string }

func ParseGrantEntries(entries []string) (pubkeys []string, lists []GrantList, err error)

// fetch returns the events a relay set has for a filter (FetchMany-style, ends on EOSE).
type grantFetch func(ctx context.Context, relays []string, f nostr.Filter) ([]nostr.Event, error)

// LoadGrants never fails on a list: a fetch error or a missing list is logged and skipped.
func LoadGrants(ctx context.Context, fetch grantFetch, pubkeys []string, lists []GrantList, relayURL string) Grants
```

- [ ] **Step 1: Failing tests** (`grants_test.go`), keys generated in the test:
  - `TestParseGrantEntries`: `[" npub1A ", "", "naddr(30000, B, "fulltext-grants")"]` → pubkeys `[hexA]`, one list `{hexB, "fulltext-grants"}`; a 64-char hex string → error; a naddr of kind 30142 → error; `nil` → empty, no error.
  - `TestLoadGrants`: fake `fetch` returns for B's list one event by B (`d`=`fulltext-grants`, `p` C, `p` D) **and** one kind-30000 event by X with the same `d` and `p` E → result contains A (npub entry), C, D; not E, not B.
  - `TestLoadGrantsListUnavailable`: `fetch` returns an error → result is exactly `{A}`.
- [ ] **Step 2:** `go test -run 'Grant' .` fails (undefined).
- [ ] **Step 3: Implement.** Decode with the nostrlib nip19 package; relays for a list = naddr hints + `relayURL`; filter `{Kinds:[30000], Authors:[pubkey], Tags:{"d":[d]}}`; take the newest matching event.
- [ ] **Step 4:** tests pass. **Step 5: Commit** `feat(grants): resolve FULLTEXT_GRANTS from npubs and follow sets`.

### Task A2: Granted author is permissive

**Files:** modify `worker.go` (struct field + the `isLR` branch at "Tier 1 is decided by the license alone"), `main.go` (resolve at startup, pass to every worker, log), `worker_test.go`, `CLAUDE.md` (worker pipeline step 3 and the env list), `README.md` (env table)

**Interfaces — consumes:** `Grants`, `ParseGrantEntries`, `LoadGrants` (A1). **Produces:** `Worker.Grants Grants`.

- [ ] **Step 1: Failing tests** in `worker_test.go`, built on `newWorkerFixture`, modelled on `TestWorkerRestrictedNoReservation` and `TestWorker_Process_LicenseDenied`. Event: kind 30142, `license:id` = `https://de.wikipedia.org/wiki/Urheberrecht_(Deutschland)`, `d` = page URL, one `encoding:contentUrl` PDF/HTML on the test server.
  - `TestWorkerGrantedCopyrightIsFull`: `Grants{author: true}` → `setcontent` text non-empty and contains the attachment's text, status `fetched`, upserted chunks have `license_permissive: true` and text policy full, the fixture's TDM checker is set to "reserved" and was **not** called, the chunk's licence string is still the Urheberrecht URI.
  - `TestWorkerGrantRemovedTurnsMatchOnly`: process once with the grant, then the same event with `Grants{}` → second `setcontent` has empty text and status `license_denied`; chunks are match-only.
- [ ] **Step 2:** run, fail.
- [ ] **Step 3: Implement.** In the `isLR` branch: `permissive = licenseCodeAllowed(...) || w.Grants[<author hex>]`. Nothing else in `Process` changes. `main.go`: `ParseGrantEntries` error → fatal; `LoadGrants` with a fetch built on the existing pool (`Pool.FetchMany`, as `RelayClient.FetchEventsByCoord` does) and a bounded timeout; log `fulltext grants: N pubkeys (M direct, K lists, J lists unavailable)`.
- [ ] **Step 4:** `go vet ./... && go test ./...` pass.
- [ ] **Step 5: Commit** `feat(worker): full text for learning resources of granted publishers`.

---

## Part B — nope-mcp (`~/coding/edufeed/amb-mcp`)

### Task B1: Granted set

**Files:** create `src/license/grants.ts`, `test/license/grants.test.ts`

**Interfaces — produces:**

```ts
export function parseGrantEntries(entries: string[]): { pubkeys: string[]; lists: AddressPointer[] } // throws on a bad entry
export async function loadGrants(entries: string[], defaultRelays: string[]): Promise<Set<string>>   // never rejects on a list failure
export function setGrantedPubkeys(set: Set<string>): void
export function isGranted(pubkey: string | undefined): boolean                                        // false until set
```

- [ ] **Step 1: Failing tests** mirroring A1: parse cases (trim, empty item, hex → throws, naddr kind 30142 → throws); `grantedFromEvents(pointers, events)` — a pure helper `loadGrants` uses — ignores the foreign-pubkey event with the same `d`; `isGranted` is false before `setGrantedPubkeys` and for `undefined`.
- [ ] **Step 2:** `npx vitest run test/license/grants.test.ts` fails.
- [ ] **Step 3: Implement.** Reuse `decodeAuthorSetNaddrs` and the pool/timeout pattern of `loadAuthorSets` in `src/authors.ts`; do not fetch profiles.
- [ ] **Step 4:** passes. **Step 5: Commit** `feat(license): granted publishers from FULLTEXT_GRANTS`.

### Task B2: Access level and passage release

**Files:** modify `src/license/classify.ts` (`eventLicense`, `LICENSE_TEXT.full`), `src/utils/transform.ts` (`toSimplifiedResource`, has `nostr.pubkey`), `src/tools/passageSelection.ts` (`partitionPassageHits`), `src/server-info.ts` and the tool descriptions that quote `LICENSE_TEXT.full`, `src/http.ts`, `src/stdio.ts`, `src/index.ts` (load at startup next to `AMB_AUTHOR_SETS`), `README.md` (env table); tests `test/license/classify.test.ts`, `test/tools/passageSelection.test.ts`, `test/utils/transform.test.ts`, `test/server-info.test.ts`

**Interfaces — consumes:** `isGranted`, `loadGrants`, `setGrantedPubkeys`, `parseGrantEntries` (B1).

- [ ] **Step 1: Failing tests.** Granted pubkey `G`, copyright licence `https://de.wikipedia.org/wiki/Urheberrecht_(Deutschland)`:
  - `eventLicense(event by G)` → `accessLevel: "full"`, `group: "other"`, `license.id` unchanged; by another pubkey → `"metadata-only"`.
  - `toSimplifiedResource` for a resource by G → `accessLevel: "full"`.
  - `partitionPassageHits`, hit `event_coord: "30142:G:<d>"`, text present, `access_level: "full"`, `amb.license` = copyright: released under `any`; absent from both lists under `open` and `cc-any`.
  - Same hit with `amb` undefined: released under `any`; **not** released under `cc-any` or `open`.
  - Same hit with `access_level: "metadata-only"` → in `metadataOnly` under `any`.
  - `matchesLicenseFilter(eventLicense(event by G).group, "cc-any")` is false.
  - Server instructions contain the grant sentence.
- [ ] **Step 2:** run, fail.
- [ ] **Step 3: Implement.** `accessLevel = accessLevelFor(group) === 'full' || isGranted(pubkey) ? 'full' : 'metadata-only'` at the two classification sites. In `partitionPassageHits`, read the pubkey from `event_coord` and handle a granted hit **before** the `amb === undefined` exception: only filter `any` passes; then full when `access_level !== 'metadata-only'` and text present. Append to `LICENSE_TEXT.full`: `, and resources whose publisher has granted edufeed usage rights (these keep their copyright licence and are not open for reuse)`. Startup: `parseGrantEntries` throwing aborts startup; `loadGrants` then `setGrantedPubkeys`; log the count.
- [ ] **Step 4:** `npm test` and `npm run build` pass.
- [ ] **Step 5: Commit** `feat(license): full access for granted publishers, never as open`.

---

## Part C — homelab (`~/coding/homelab`)

### Task C1: One variable, two templates

**Files:** `inventory/group_vars/all/main.yml` (new `edufeed_fulltext_grants: ""`), `roles/amb-relay/templates/env.indexer.j2` (`FULLTEXT_GRANTS={{ edufeed_fulltext_grants }}`), `roles/nope-mcp/templates/docker-compose.yml.j2` (`- "FULLTEXT_GRANTS={{ edufeed_fulltext_grants }}"`), the roles' README or defaults comment with the runbook below.

- [ ] **Step 1:** add the variable (empty) and both template lines.
- [ ] **Step 2:** `ansible-playbook … --check --diff` for both roles shows only the new empty env line.
- [ ] **Step 3:** runbook text: *Add or remove a publisher: edit the list or the variable → restart indexer and nope-mcp → `POST /admin/cursor` re-walk. On removal the full text stays indexed until the re-walk has run.*
- [ ] **Step 4: Commit** `feat(grants): FULLTEXT_GRANTS for indexer and nope-mcp`.

Not in this plan (each needs laoc's go): releasing and deploying the two services, setting the variable to the HoF bot npub or a list, publishing such a list, the first publish of the HoF records, the re-walk.
