#!/usr/bin/env bun
/**
 * nope-mcp (formerly amb-mcp) - Stdio Transport
 *
 * This entry point is designed for use with `cvmi serve` or direct stdio MCP clients.
 * All logging goes to stderr to keep stdout clean for JSON-RPC.
 */

import { McpServer } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';

import { AMBRelayClient } from './relay/client.js';
import { startRulesRefresh } from './search/rulesStore.js';
import { registerTools } from './tools/index.js';
import { registerResources } from './resources/index.js';
import { loadAuthorSets, setAuthorDirectory, setCalendarAuthorDirectory } from './authors.js';
import { initGrants } from './license/grants.js';
import { loadHiddenCalendarSources, setHiddenCalendarSources } from './calendar/hiddenSources.js';
import { SERVER_NAME, SERVER_VERSION, buildServerInstructions } from './server-info.js';
import { IndexerClient } from './indexer/client.js';
import { parseLicenseFilterMax } from './license/classify.js';

// Configuration from environment
const AMB_RELAYS = process.env.AMB_RELAYS?.split(',') || ['wss://relay.edufeed.org'];
const AMB_EXTRA_RELAYS = process.env.AMB_EXTRA_RELAYS?.split(',').filter(Boolean) || [];
const AMB_AUTHOR_SETS = process.env.AMB_AUTHOR_SETS?.split(',').filter(Boolean) || [];
const CALENDAR_RELAYS = process.env.CALENDAR_RELAYS?.split(',').filter(Boolean) || ['wss://relay.edufeed.org'];
const CALENDAR_AUTHOR_SETS = process.env.CALENDAR_AUTHOR_SETS?.split(',').filter(Boolean) || [];
const CALENDAR_HIDDEN_PUBKEYS = process.env.CALENDAR_HIDDEN_PUBKEYS;
const SPELL_RELAYS = process.env.SPELL_RELAYS?.split(',').filter(Boolean) || ['wss://relay.edufeed.org'];
// Unset → undefined (no default): find_community stays unregistered.
const COMMUNITY_RELAYS = process.env.COMMUNITY_RELAYS?.split(',').filter(Boolean);
const indexer = IndexerClient.fromEnv(process.env.INDEXER_ENDPOINTS, process.env.INDEXER_API_TOKEN, process.env.INDEXER_API_TOKENS);
const LICENSE_FILTER_MAX = parseLicenseFilterMax(process.env);

async function main() {
  // All logs to stderr to not interfere with stdio protocol
  console.error('Starting nope-mcp (stdio mode)...');
  console.error(`AMB Relays: ${AMB_RELAYS.join(', ')}`);
  if (AMB_EXTRA_RELAYS.length) console.error(`AMB Extra Relays: ${AMB_EXTRA_RELAYS.join(', ')}`);
  console.error(`Calendar Relays: ${CALENDAR_RELAYS.join(', ')}`);
  if (COMMUNITY_RELAYS?.length) console.error(`Community Relays: ${COMMUNITY_RELAYS.join(', ')}`);

  // Initialize AMB relay client
  const ambClient = new AMBRelayClient(AMB_RELAYS, { extraRelays: AMB_EXTRA_RELAYS });

  // Initialize calendar relay client
  const calendarClient = new AMBRelayClient(CALENDAR_RELAYS);

  // Spell relay client (kind-777 spells + kind-3 contact lists for search_passages)
  const spellClient = new AMBRelayClient(SPELL_RELAYS);

  // Community relay client (COMMUNITY_RELAYS, optional); unset → find_community absent
  const communityClient = COMMUNITY_RELAYS?.length ? new AMBRelayClient(COMMUNITY_RELAYS) : undefined;

  // One server per connection (the factory also runs for a discarded
  // `server/discover` probe); the relay clients above are shared.
  const createServer = () => {
    const server = new McpServer(
      { name: SERVER_NAME, version: SERVER_VERSION },
      { instructions: buildServerInstructions({ licenseFilterMax: LICENSE_FILTER_MAX }) },
    );
    registerTools(server, ambClient, calendarClient, { read: true, extract: true, write: true }, {
      spellClient,
      indexer: indexer ?? undefined,
      licenseFilterMax: LICENSE_FILTER_MAX,
      communityClient,
    });
    registerResources(server, ambClient);
    return server;
  };

  // Search rules shared with the relays (kind-30078 event); unset = built-in rules.
  startRulesRefresh(process.env.SEARCH_RULES, AMB_RELAYS);

  // Load known authors from follow sets if configured
  // Publishers with a full-text grant; a malformed entry aborts startup.
  await initGrants(process.env.FULLTEXT_GRANTS, AMB_RELAYS);

  if (AMB_AUTHOR_SETS.length > 0) {
    console.error(`Loading author sets from ${AMB_AUTHOR_SETS.length} naddr(s)...`);
    try {
      const directory = await loadAuthorSets(AMB_AUTHOR_SETS, AMB_RELAYS);
      setAuthorDirectory(directory);
      console.error(`Loaded ${directory.authors.length} authors from ${directory.sets.length} set(s)`);
    } catch (error) {
      console.error('Failed to load author sets:', error);
    }
  }

  // Load calendar authors from follow sets if configured
  if (CALENDAR_AUTHOR_SETS.length > 0) {
    console.error(`Loading calendar author sets from ${CALENDAR_AUTHOR_SETS.length} naddr(s)...`);
    try {
      const directory = await loadAuthorSets(CALENDAR_AUTHOR_SETS, CALENDAR_RELAYS);
      setCalendarAuthorDirectory(directory);
      console.error(`Loaded ${directory.authors.length} calendar authors from ${directory.sets.length} set(s)`);
    } catch (error) {
      console.error('Failed to load calendar author sets:', error);
    }
  }

  // Hidden bulk calendar sources (event mirrors), dropped from results by default
  if (CALENDAR_HIDDEN_PUBKEYS) {
    try {
      const hidden = await loadHiddenCalendarSources(CALENDAR_HIDDEN_PUBKEYS, CALENDAR_RELAYS);
      setHiddenCalendarSources(hidden);
      console.error(`Hiding ${hidden.size} bulk calendar source(s) by default (CALENDAR_HIDDEN_PUBKEYS)`);
    } catch (error) {
      console.error('Failed to load hidden calendar sources:', error);
    }
  }

  // Serves both protocol eras: the opening exchange (2025 `initialize` or a
  // 2026-07-28 request) pins the connection.
  const handle = serveStdio(createServer);
  console.error('nope-mcp running (stdio)');

  // Handle shutdown
  process.on('SIGINT', async () => {
    console.error('Shutting down...');
    ambClient.close();
    calendarClient.close();
    spellClient.close();
    communityClient?.close();
    await handle.close();
    process.exit(0);
  });

  process.on('SIGTERM', async () => {
    console.error('Shutting down...');
    ambClient.close();
    calendarClient.close();
    spellClient.close();
    communityClient?.close();
    await handle.close();
    process.exit(0);
  });
}

main().catch((error) => {
  console.error('Failed to start server:', error);
  process.exit(1);
});
