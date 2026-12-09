#!/usr/bin/env node
/**
 * nope-mcp (formerly amb-mcp) - Streamable HTTP Transport
 *
 * Third entry point alongside `src/index.ts` (Nostr/ContextVM) and
 * `src/stdio.ts` (stdio). Mounts MCP at `/mcp` so web-based MCP clients
 * (Claude.ai connectors, MCP Inspector, custom browser apps) can connect.
 */

import { fileURLToPath } from 'node:url';
import {
  loadAuthorSets,
  setAuthorDirectory,
  setCalendarAuthorDirectory,
} from './authors.js';
import { initGrants } from './license/grants.js';
import { startRulesRefresh } from './search/rulesStore.js';
import { loadHiddenCalendarSources, setHiddenCalendarSources } from './calendar/hiddenSources.js';
import { startHttpServer, SessionConfigError } from './transport/http.js';
import { createJwtVerifier } from './transport/auth.js';
import { buildSessionServer } from './session.js';
import {
  buildRelayCatalog,
  parseRelayNames,
  UnknownRelayNameError,
} from './relay/catalog.js';
import { SERVER_NAME, SERVER_VERSION } from './server-info.js';
import type { ToolProfile } from './tools/index.js';
import { AMBRelayClient } from './relay/client.js';
import { IndexerClient } from './indexer/client.js';
import { parseLicenseFilterMax, type LicenseFilter } from './license/classify.js';

// Deliberate deviation: insufficient scope yields a session built WITHOUT those tools
// (absent from tools/list; a call returns MCP method-not-found) rather than HTTP 403.
export function scopesToProfile(scopes: string[]): ToolProfile {
  return {
    read: scopes.includes('mcp:read'),
    extract: scopes.includes('mcp:extract'),
    write: false, // write/signing tools are never exposed over HTTP
  };
}

/**
 * Decide a session's relay split from the URL its connector was added with.
 *
 * `?relays=sodix,oersi` makes exactly those relays the session's default set
 * (searched on every query) and demotes the rest of the deployment's relays
 * to extras (still selectable per call). Clients like Claude.ai only offer a
 * name and a URL field, so the URL is the only place to express this.
 *
 * Names resolve through the catalog of relays this deployment already serves;
 * an arbitrary URL is refused, so the endpoint never becomes an open
 * WebSocket proxy. Anything unresolvable fails the connection loudly rather
 * than silently falling back to the server default, which would leave the
 * user searching a corpus they did not ask for.
 */
export function resolveSessionRelays(
  query: URLSearchParams,
  config: { defaults: string[]; extras: string[] },
): { defaults: string[]; extras: string[]; fromConnectorUrl: boolean } {
  const raw = query.get('relays');
  if (raw === null) {
    return { ...config, fromConnectorUrl: false };
  }

  const catalog = buildRelayCatalog([...config.defaults, ...config.extras]);
  const names = parseRelayNames(raw);
  if (names.length === 0) {
    throw new SessionConfigError(
      'The relays parameter names no relays.',
      { knownNames: catalog.knownNames() },
    );
  }

  let defaults: string[];
  try {
    defaults = catalog.resolve(names);
  } catch (err) {
    if (err instanceof UnknownRelayNameError) {
      throw new SessionConfigError(err.message, {
        unknownNames: err.unknownNames,
        knownNames: err.knownNames,
      });
    }
    throw err;
  }

  return {
    defaults,
    extras: catalog.entries()
      .map((entry) => entry.url)
      .filter((url) => !defaults.includes(url)),
    fromConnectorUrl: true,
  };
}

/**
 * Builds the MCP server for a session or for one standalone request.
 *
 * A session gets relay clients of its own, closed with it. Standalone
 * requests (one server per HTTP request) share long-lived clients — one AMB
 * client per relay config (`?relays=`), one calendar client — so a call does
 * not open new WebSockets every time. Only connections are shared: scopes
 * still decide each server's tools, and a profile with relay-mutating (write)
 * tools never gets a shared client.
 */
export function createMcpServerFactory(config: {
  ambRelays: string[];
  ambExtraRelays: string[];
  calendarRelays: string[];
  spellClient?: AMBRelayClient;
  indexer?: IndexerClient;
  licenseFilterMax?: LicenseFilter;
  /** Process-wide like spellClient (read only); unset → no find_community. */
  communityClient?: AMBRelayClient;
  /** Scopes → tool profile; the HTTP mapping (never write) unless a test injects another. */
  profileFor?: (scopes: string[]) => ToolProfile;
  /** `?relays=` is caller-chosen: past this many configs a request gets its own client again. */
  maxSharedClients?: number;
}) {
  const maxShared = config.maxSharedClients ?? 32;
  const shared = new Map<string, AMBRelayClient>();
  let sharedCalendar: AMBRelayClient | undefined;

  const sharedClients = (defaults: string[], extras: string[]) => {
    const key = JSON.stringify([defaults, extras]);
    let ambClient = shared.get(key);
    if (!ambClient) {
      if (shared.size >= maxShared) return undefined;
      ambClient = new AMBRelayClient(defaults, { extraRelays: extras });
      shared.set(key, ambClient);
    }
    sharedCalendar ??= new AMBRelayClient(config.calendarRelays);
    return { ambClient, calendarClient: sharedCalendar };
  };

  return {
    build({ scopes, query, standalone }: { scopes: string[]; query: URLSearchParams; standalone: boolean }) {
      // Relay split: the configured defaults, or the ?relays= set named in
      // the URL of the initialize request (session) or of the request itself.
      const relays = resolveSessionRelays(query, {
        defaults: config.ambRelays,
        extras: config.ambExtraRelays,
      });
      const profile = (config.profileFor ?? scopesToProfile)(scopes);
      // Shared clients only for a request that cannot mutate them; a
      // write-capable one gets clients of its own (buildSessionServer also
      // refuses the combination).
      const shareable = standalone && !profile.write;
      return buildSessionServer(relays.defaults, config.calendarRelays, profile, {
        ambExtraRelays: relays.extras,
        defaultsFromConnectorUrl: relays.fromConnectorUrl,
        spellClient: config.spellClient,
        indexer: config.indexer,
        licenseFilterMax: config.licenseFilterMax,
        communityClient: config.communityClient,
        clients: shareable ? sharedClients(relays.defaults, relays.extras) : undefined,
      });
    },
    close() {
      for (const client of shared.values()) client.close();
      shared.clear();
      sharedCalendar?.close();
      sharedCalendar = undefined;
    },
  };
}

// Configuration from environment
const AMB_RELAYS = process.env.AMB_RELAYS?.split(',') || ['wss://relay.edufeed.org'];
const AMB_EXTRA_RELAYS = process.env.AMB_EXTRA_RELAYS?.split(',').filter(Boolean) || [];
const AMB_AUTHOR_SETS = process.env.AMB_AUTHOR_SETS?.split(',').filter(Boolean) || [];
const CALENDAR_RELAYS =
  process.env.CALENDAR_RELAYS?.split(',').filter(Boolean) || ['wss://relay.edufeed.org'];
const CALENDAR_AUTHOR_SETS =
  process.env.CALENDAR_AUTHOR_SETS?.split(',').filter(Boolean) || [];
const CALENDAR_HIDDEN_PUBKEYS = process.env.CALENDAR_HIDDEN_PUBKEYS;
const SPELL_RELAYS = process.env.SPELL_RELAYS?.split(',').filter(Boolean) || ['wss://relay.edufeed.org'];
// Unset → undefined (no default): find_community stays unregistered.
const COMMUNITY_RELAYS = process.env.COMMUNITY_RELAYS?.split(',').filter(Boolean);
const indexer = IndexerClient.fromEnv(process.env.INDEXER_ENDPOINTS, process.env.INDEXER_API_TOKEN, process.env.INDEXER_API_TOKENS);
const LICENSE_FILTER_MAX = parseLicenseFilterMax(process.env);

const HTTP_PORT = Number(process.env.HTTP_PORT ?? 3000);
const HTTP_HOST = process.env.HTTP_HOST ?? '0.0.0.0';
const OAUTH_ISSUER = process.env.OAUTH_ISSUER || 'https://auth.edufeed.org/realms/edufeed';
// Comma-separated; a token whose aud contains ANY of these is accepted.
// `amb-mcp` stays accepted: Keycloak still issues it (edufeed-app, claude.ai).
const OAUTH_AUDIENCE = (process.env.OAUTH_AUDIENCE || 'nope-mcp,amb-mcp')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);
const OAUTH_JWKS_URI =
  process.env.OAUTH_JWKS_URI || `${OAUTH_ISSUER}/protocol/openid-connect/certs`;
// Fallback PRM resource for hosts outside HTTP_ALLOWED_HOSTS; allowed hosts
// (or any host, when the list is unset) get a resource derived per request.
const OAUTH_RESOURCE_URL =
  process.env.OAUTH_RESOURCE_URL || 'https://mcp.amb.edufeed.org/mcp';
const HTTP_ALLOWED_HOSTS = process.env.HTTP_ALLOWED_HOSTS?.split(',').map((s) => s.trim()).filter(Boolean);
const HTTP_ALLOWED_ORIGINS = process.env.HTTP_ALLOWED_ORIGINS?.split(',').map((s) => s.trim()).filter(Boolean);

/**
 * `SESSION_IDLE_MS`, default 30 minutes (same validation as
 * `parseRelayQueryTimeoutMs`): stock MCP SDK clients don't re-initialise on
 * the 404 an expired session gets, so humans in Claude Desktop/connectors
 * need more idle room than a tool-call-driven client like edufeed-app.
 */
export function parseSessionIdleMs(env: { SESSION_IDLE_MS?: string }): number {
  const raw = env.SESSION_IDLE_MS?.trim();
  if (!raw) return 30 * 60_000;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) {
    throw new Error(
      `Invalid SESSION_IDLE_MS "${env.SESSION_IDLE_MS}": expected a positive number of milliseconds.`,
    );
  }
  return n;
}

async function main() {
  const SESSION_IDLE_MS = parseSessionIdleMs(process.env);
  console.log('Starting nope-mcp (HTTP mode)...');
  console.log(`AMB Relays: ${AMB_RELAYS.join(', ')}`);
  if (AMB_EXTRA_RELAYS.length) console.log(`AMB Extra Relays: ${AMB_EXTRA_RELAYS.join(', ')}`);
  console.log(`Calendar Relays: ${CALENDAR_RELAYS.join(', ')}`);
  if (COMMUNITY_RELAYS?.length) console.log(`Community Relays: ${COMMUNITY_RELAYS.join(', ')}`);
  console.log(`HTTP bind: ${HTTP_HOST}:${HTTP_PORT}`);
  console.log(`Auth: OAuth (issuer ${OAUTH_ISSUER}, audience ${OAUTH_AUDIENCE.join(' | ')})`);
  if (HTTP_ALLOWED_HOSTS?.length) console.log(`Allowed hosts: ${HTTP_ALLOWED_HOSTS.join(', ')}`);
  if (HTTP_ALLOWED_ORIGINS?.length) console.log(`Allowed origins: ${HTTP_ALLOWED_ORIGINS.join(', ')}`);

  // Load author sets once at startup; setAuthorDirectory mutates module
  // state shared across all sessions.
  // Search rules shared with the relays (kind-30078 event); unset = built-in rules.
  startRulesRefresh(process.env.SEARCH_RULES, AMB_RELAYS);

  // Publishers with a full-text grant; a malformed entry aborts startup.
  await initGrants(process.env.FULLTEXT_GRANTS, AMB_RELAYS);

  if (AMB_AUTHOR_SETS.length > 0) {
    console.log(`Loading author sets from ${AMB_AUTHOR_SETS.length} naddr(s)...`);
    try {
      const directory = await loadAuthorSets(AMB_AUTHOR_SETS, AMB_RELAYS);
      setAuthorDirectory(directory);
      console.log(
        `Loaded ${directory.authors.length} authors from ${directory.sets.length} set(s)`,
      );
    } catch (error) {
      console.error('Failed to load author sets:', error);
    }
  }

  if (CALENDAR_AUTHOR_SETS.length > 0) {
    console.log(`Loading calendar author sets from ${CALENDAR_AUTHOR_SETS.length} naddr(s)...`);
    try {
      const directory = await loadAuthorSets(CALENDAR_AUTHOR_SETS, CALENDAR_RELAYS);
      setCalendarAuthorDirectory(directory);
      console.log(
        `Loaded ${directory.authors.length} calendar authors from ${directory.sets.length} set(s)`,
      );
    } catch (error) {
      console.error('Failed to load calendar author sets:', error);
    }
  }

  // Hidden bulk calendar sources (event mirrors), dropped from results by default
  if (CALENDAR_HIDDEN_PUBKEYS) {
    try {
      const hidden = await loadHiddenCalendarSources(CALENDAR_HIDDEN_PUBKEYS, CALENDAR_RELAYS);
      setHiddenCalendarSources(hidden);
      console.log(`Hiding ${hidden.size} bulk calendar source(s) by default (CALENDAR_HIDDEN_PUBKEYS)`);
    } catch (error) {
      console.error('Failed to load hidden calendar sources:', error);
    }
  }

  const verify = createJwtVerifier({ issuer: OAUTH_ISSUER, audience: OAUTH_AUDIENCE, jwksUri: OAUTH_JWKS_URI });

  // Shared across all sessions (unlike ambClient/calendarClient): kind-777
  // spells and kind-3 contact lists are not session-scoped state, so one
  // long-lived client — same lifecycle as `indexer` — serves every session's
  // search_passages calls.
  const spellClient = new AMBRelayClient(SPELL_RELAYS);

  // Community relay client (COMMUNITY_RELAYS, optional): shared across
  // sessions like spellClient, since the community list is global config,
  // not session-scoped. Unset → find_community is never registered.
  const communityClient = COMMUNITY_RELAYS?.length ? new AMBRelayClient(COMMUNITY_RELAYS) : undefined;

  const factory = createMcpServerFactory({
    ambRelays: AMB_RELAYS,
    ambExtraRelays: AMB_EXTRA_RELAYS,
    calendarRelays: CALENDAR_RELAYS,
    spellClient,
    indexer: indexer ?? undefined,
    licenseFilterMax: LICENSE_FILTER_MAX,
    communityClient,
  });

  const handle = await startHttpServer({
    port: HTTP_PORT,
    host: HTTP_HOST,
    auth: {
      verify,
      resourceUrl: OAUTH_RESOURCE_URL,
      issuer: OAUTH_ISSUER,
      scopes: ['mcp:read', 'mcp:extract'],
    },
    allowedHosts: HTTP_ALLOWED_HOSTS,
    allowedOrigins: HTTP_ALLOWED_ORIGINS,
    sessionIdleMs: SESSION_IDLE_MS,
    serverName: SERVER_NAME,
    serverVersion: SERVER_VERSION,
    buildMcpServer: (ctx) => factory.build(ctx),
  });

  console.log(`✓ nope-mcp listening at http://${HTTP_HOST}:${HTTP_PORT}/mcp`);
  console.log(`  Health: http://${HTTP_HOST}:${HTTP_PORT}/healthz`);
  console.log('Press Ctrl+C to stop');

  const shutdown = async (signal: string) => {
    console.log(`\nReceived ${signal}, shutting down...`);
    try {
      // Closes all active session transports, each of which disposes its
      // own relay clients via the onclose hook.
      await handle.close();
    } catch (err) {
      console.error('Error closing HTTP server:', err);
    }
    factory.close();
    spellClient.close();
    communityClient?.close();
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

// Only run main() when executed directly (not imported as a module in tests).
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((error) => {
    console.error('Failed to start server:', error);
    process.exit(1);
  });
}
