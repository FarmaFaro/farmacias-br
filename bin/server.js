#!/usr/bin/env node
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { parseArgs } from 'node:util';
import { deploymentEnvironment } from '../src/environment.js';
import { createMonitoring } from '../src/monitoring.js';
import { createServer, localApp } from '../src/server.js';

// Rejects an unknown FARMAFARO_ENVIRONMENT before anything starts.
deploymentEnvironment();
const { values } = parseArgs({ options: { http: { type: 'boolean' }, port: { type: 'string' }, hosted: { type: 'boolean' } } });
const monitor = createMonitoring(process.env.FARMACIAS_SENTRY_DSN);
if (monitor) {
  const stop = async () => { await monitor.close(); process.exit(0); };
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
}
if (values.hosted && values.http) throw new Error('Choose either --hosted or --http');
if (values.http || values.hosted) {
  const port = Number(values.port ?? 8787);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid --port');
  const queue = values.hosted && process.env.FARMAFARO_PANVEL_DB
    ? new (await import('../src/panvel-queue.js')).PanvelQueue(process.env.FARMAFARO_PANVEL_DB) : null;
  const app = values.hosted
    ? (await import('../src/hosted.js')).hostedApp({queue,issuer:process.env.FARMAFARO_AUTHKIT_ISSUER, legacySnapshotSubject:process.env.FARMAFARO_LEGACY_SNAPSHOT_SUB ?? process.env.FARMAFARO_OWNER_SUB, monitor})
    : localApp(monitor);
  app.listen(port, '127.0.0.1', err => {
    if (err) throw err;
    console.error(`Listening at http://127.0.0.1:${port}/mcp`);
  });
} else {
  if (values.port != null) throw new Error('--port requires --http or --hosted');
  await createServer(monitor).connect(new StdioServerTransport());
}
