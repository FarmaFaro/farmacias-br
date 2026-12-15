import {createHash} from 'node:crypto';
import {homedir} from 'node:os';
import {join} from 'node:path';
import {withSnapshotDatabase} from 'drogasil-cli';
import {createMcpExpressApp} from '@modelcontextprotocol/sdk/server/express.js';
import {createRemoteJWKSet, jwtVerify} from 'jose';
import {createServer, mountMcp} from './server.js';

// The production address. FARMAFARO_RESOURCE_URL gives another environment,
// such as staging, its own address; WorkOS must list it as that environment's
// resource indicator.
export const resource = new URL('https://mcp.farmafaro.com/mcp');
const metadataPath = '/.well-known/oauth-protected-resource';

function resourceAddress(value) {
  const url = new URL(value ?? resource.href);
  if (url.protocol !== 'https:' || url.pathname !== '/mcp' || url.search || url.hash || url.username || url.password) {
    throw new Error('Set the resource to an HTTPS address ending in /mcp, such as https://mcp.farmafaro.com/mcp');
  }
  return url;
}
const connectionMethods = new Set([
  'initialize', 'notifications/initialized', 'ping', 'tools/list',
  'resources/list', 'resources/templates/list', 'prompts/list',
]);

// One fixed window shared across stateless requests. At capacity, fail closed
// for new users until the next window instead of evicting an active user's limit.
function limitBySubject(limit) {
  const counts = new Map();
  let end = 0;
  return (subject, res) => {
    const now = Date.now();
    if (now >= end) {
      counts.clear();
      end = now + 60_000;
    }
    const count = counts.get(subject) ?? 0;
    if (count >= limit || (count === 0 && counts.size >= 10_000)) {
      res.set('Retry-After', String(Math.max(1, Math.ceil((end - now) / 1000)))).sendStatus(429);
      return false;
    }
    counts.set(subject, count + 1);
    return true;
  };
}

export function hostedApp({
  issuer, legacySnapshotSubject, snapshotRoot = join(homedir(), '.local', 'share', 'farmafaro', 'accounts'),
  monitor = null, keys, queue = null, requestsPerMinute = 60, connectionRequestsPerMinute = 600, resourceUrl,
}) {
  const resource = resourceAddress(resourceUrl);
  const challenge = 'Bearer resource_metadata="' + resource.origin + metadataPath + '/mcp"';
  const domain = new URL(issuer);
  if (domain.protocol !== 'https:' || issuer !== domain.origin) throw new Error('Set the HTTPS origin of your WorkOS AuthKit environment');
  if (legacySnapshotSubject && !/^user_[a-zA-Z0-9]+$/.test(legacySnapshotSubject)) throw new Error('Expected a WorkOS user ID for the migrated snapshots');
  for (const limit of [requestsPerMinute, connectionRequestsPerMinute]) {
    if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('Invalid rate limit');
  }
  const jwks = keys ?? createRemoteJWKSet(new URL('/oauth2/jwks', domain));
  const allowOperation = limitBySubject(requestsPerMinute);
  const allowConnection = limitBySubject(connectionRequestsPerMinute);
  const app = createMcpExpressApp({allowedHosts:[resource.hostname]});
  app.disable('x-powered-by');
  app.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    if (req.get('origin') && req.get('origin') !== resource.origin) return res.sendStatus(403);
    next();
  });
  app.get([metadataPath, metadataPath + '/mcp',metadataPath + '/mcp/directory'], (_req, res) => res.json({
    resource:resource.href, authorization_servers:[issuer], bearer_methods_supported:['header'],
  }));
  app.all(['/mcp','/mcp/directory'], async (req, res, next) => {
    const token = /^Bearer ([^\s]+)$/i.exec(req.get('authorization') ?? '')?.[1];
    if (!token) return res.set('WWW-Authenticate', challenge).sendStatus(401);
    let payload;
    try {
      ({payload} = await jwtVerify(token, jwks, {
        algorithms:['RS256'], issuer, audience:resource.href, requiredClaims:['exp', 'sub', 'sid', 'client_id'],
      }));
    } catch (error) {
      if (error instanceof TypeError || ['ERR_JWKS_TIMEOUT', 'ERR_JOSE_GENERIC'].includes(error.code)) return res.sendStatus(503);
      return res.set('WWW-Authenticate', challenge + ', error="invalid_token"').sendStatus(401);
    }
    if (typeof payload.sub !== 'string' || !/^user_[a-zA-Z0-9]+$/.test(payload.sub) ||
        typeof payload.sid !== 'string' || !payload.sid || typeof payload.client_id !== 'string' || !payload.client_id ||
        payload.sub_profile === 'ai_agent') return res.set('WWW-Authenticate', challenge + ', error="invalid_token"').sendStatus(401);
    // Desktop clients can rediscover tools for many open chats at once.
    const connectionRequest = req.method !== 'POST' || connectionMethods.has(req.body?.method);
    const allow = connectionRequest ? allowConnection : allowOperation;
    if (!allow(payload.sub, res)) return;
    // The original account retains its pre-migration database. Tool access is identical.
    const account = createHash('sha256').update(issuer + '\0' + payload.sub).digest('hex');
    res.locals.shopper=account;
    if (payload.sub === legacySnapshotSubject) return next();
    withSnapshotDatabase(join(snapshotRoot, account, 'snapshots.sqlite3'), next);
  });
  mountMcp(app, req => createServer(monitor,{edition:'direct',queue,owner:req.res.locals.shopper}));
  mountMcp(app, () => createServer(monitor,{edition:'directory'}),'/mcp/directory');
  // Keep Express parser errors and stacks out of production logs and replies.
  app.use((error, _req, res, next) => {
    if (res.headersSent) return next(error);
    res.sendStatus(error.status === 413 ? 413 : error.status === 400 ? 400 : 500);
  });
  return app;
}
