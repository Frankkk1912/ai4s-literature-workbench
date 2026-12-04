#!/usr/bin/env node
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { FulltextBroker } from './broker.js';
import { loadConfig } from './config.js';
import { OaAdapter } from './providers/oa.js';
import { createServer } from './server.js';
import { FulltextStore } from './store.js';
import { loadTlsConnectOptions } from './lib/tls.js';
import { createSystemBrowser } from './session/system-browser.js';

async function main(): Promise<void> {
  const config = loadConfig();
  const tls = loadTlsConnectOptions({ logger: { warn: (message) => process.stderr.write(`[literature-fulltext-mcp] ${message}\n`) } });
  const adapter = new OaAdapter({
    timeoutMs: config.httpTimeoutMs,
    maxBytes: config.maxPdfBytes,
    unpaywallEmail: config.unpaywallEmail,
    rateLimit: config.rateLimit,
    tls,
  });
  const broker = new FulltextBroker(new FulltextStore(config.dataDir, config.exchangeRoot), adapter, undefined, {
    resolver: config.institutionalResolver,
    loginUrl: config.institutionalLoginUrl,
    browser: createSystemBrowser(),
  });
  await broker.init();
  const server = createServer(broker);
  await server.connect(new StdioServerTransport());
}

main().catch((error) => {
  process.stderr.write(`[literature-fulltext-mcp] FATAL ${error instanceof Error ? error.stack : String(error)}\n`);
  process.exit(1);
});
