import {mkdirSync} from 'node:fs';
import {dirname} from 'node:path';

// Usage counters and the CEP cache. Each paid call reserves its units first,
// in one transaction, so concurrent requests and both FarmaFaro processes
// cannot overshoot a limit. Units are never returned: a call that times out
// may still be billed.

// Google bills by calendar month and resets daily quotas at midnight Pacific.
export const vendorTimeZones = {google: 'America/Los_Angeles'};

export function windowKeys(now = new Date(), timeZone = 'UTC') {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {timeZone, year: 'numeric', month: '2-digit', day: '2-digit'})
    .formatToParts(now).map(part => [part.type, part.value]));
  return {day: `${parts.year}-${parts.month}-${parts.day}`, month: `${parts.year}-${parts.month}`};
}

function periodsFor(limits, keys) {
  return Object.entries(limits ?? {}).filter(([, limit]) => Number.isSafeInteger(limit)).map(([period, limit]) => ({period, key: keys[period], limit}));
}

export class MemoryStore {
  constructor() { this.usageRows = new Map(); this.places = new Map(); }
  reserve(provider, sku, units, limits, now = new Date()) {
    const keys = windowKeys(now, vendorTimeZones[provider]);
    const periods = periodsFor(limits, keys);
    for (const {period, key, limit} of periods) {
      const used = this.usageRows.get([provider, sku, period, key].join('|')) ?? 0;
      if (used + units > limit) return {ok: false, period, used, limit};
    }
    for (const {period, key} of periods) {
      const id = [provider, sku, period, key].join('|');
      this.usageRows.set(id, (this.usageRows.get(id) ?? 0) + units);
    }
    return {ok: true, provider, sku, units, periods};
  }
  // Returns units of a request the vendor refused, in the windows they were taken from.
  refund({provider, sku, units, periods}) {
    for (const {period, key} of periods ?? []) {
      const id = [provider, sku, period, key].join('|');
      this.usageRows.set(id, Math.max(0, (this.usageRows.get(id) ?? 0) - units));
    }
  }
  usage(provider, sku, now = new Date()) {
    const keys = windowKeys(now, vendorTimeZones[provider]);
    return Object.fromEntries(Object.entries(keys).map(([period, key]) =>
      [period, this.usageRows.get([provider, sku, period, key].join('|')) ?? 0]));
  }
  cachedOrigin(key, maxAgeMs, now = Date.now()) {
    const row = this.places.get(key);
    return row && now - row.storedAt <= maxAgeMs ? {lat: row.lat, lng: row.lng, provider: row.provider} : null;
  }
  rememberOrigin(key, point, provider, now = Date.now()) {
    this.places.set(key, {...point, provider, storedAt: now});
  }
  close() {}
}

// node:sqlite needs Node 22 or newer, so it loads only when distances are on.
export async function openSqliteStore(path) {
  const {DatabaseSync} = await import('node:sqlite');
  mkdirSync(dirname(path), {recursive: true, mode: 0o700});
  const db = new DatabaseSync(path);
  db.exec('PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL');
  db.exec(`
    CREATE TABLE IF NOT EXISTS usage (
      provider TEXT NOT NULL, sku TEXT NOT NULL, period TEXT NOT NULL, key TEXT NOT NULL, units INTEGER NOT NULL,
      PRIMARY KEY (provider, sku, period, key)
    );
    CREATE TABLE IF NOT EXISTS origins (
      key TEXT PRIMARY KEY, lat REAL NOT NULL, lng REAL NOT NULL, provider TEXT NOT NULL, stored_at INTEGER NOT NULL
    );
  `);
  const read = db.prepare('SELECT units FROM usage WHERE provider=? AND sku=? AND period=? AND key=?');
  const add = db.prepare(`INSERT INTO usage(provider, sku, period, key, units) VALUES (?,?,?,?,?)
    ON CONFLICT(provider, sku, period, key) DO UPDATE SET units = units + excluded.units`);
  const subtract = db.prepare('UPDATE usage SET units = max(0, units - ?) WHERE provider=? AND sku=? AND period=? AND key=?');
  const origin = db.prepare('SELECT lat, lng, provider, stored_at FROM origins WHERE key=?');
  const remember = db.prepare(`INSERT INTO origins(key, lat, lng, provider, stored_at) VALUES (?,?,?,?,?)
    ON CONFLICT(key) DO UPDATE SET lat=excluded.lat, lng=excluded.lng, provider=excluded.provider, stored_at=excluded.stored_at`);
  const prune = db.prepare('DELETE FROM origins WHERE stored_at < ?');
  return {
    reserve(provider, sku, units, limits, now = new Date()) {
      const periods = periodsFor(limits, windowKeys(now, vendorTimeZones[provider]));
      db.exec('BEGIN IMMEDIATE');
      try {
        for (const {period, key, limit} of periods) {
          const used = read.get(provider, sku, period, key)?.units ?? 0;
          if (used + units > limit) {
            db.exec('ROLLBACK');
            return {ok: false, period, used, limit};
          }
        }
        for (const {period, key} of periods) add.run(provider, sku, period, key, units);
        db.exec('COMMIT');
        return {ok: true, provider, sku, units, periods};
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
    usage(provider, sku, now = new Date()) {
      const keys = windowKeys(now, vendorTimeZones[provider]);
      return Object.fromEntries(Object.entries(keys).map(([period, key]) =>
        [period, read.get(provider, sku, period, key)?.units ?? 0]));
    },
    refund({provider, sku, units, periods}) {
      for (const {period, key} of periods ?? []) subtract.run(units, provider, sku, period, key);
    },
    cachedOrigin(key, maxAgeMs, now = Date.now()) {
      const row = origin.get(key);
      return row && now - row.stored_at <= maxAgeMs ? {lat: row.lat, lng: row.lng, provider: row.provider} : null;
    },
    rememberOrigin(key, point, provider, now = Date.now()) {
      remember.run(key, point.lat, point.lng, provider, now);
      prune.run(now - 30 * 86400_000);
    },
    close() { db.close(); },
  };
}
