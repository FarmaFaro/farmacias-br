import {ProviderError} from './google.js';

// After this many consecutive failures a provider is skipped for the cooldown,
// so requests do not each wait for its timeout.
export class CircuitBreaker {
  constructor({threshold = 3, cooldownMs = 5 * 60_000, now = Date.now} = {}) {
    Object.assign(this, {threshold, cooldownMs, now, failures: 0, openUntil: 0});
  }
  isOpen() { return this.now() < this.openUntil; }
  success() { this.failures = 0; this.openUntil = 0; }
  failure() {
    this.failures++;
    if (this.failures >= this.threshold) { this.openUntil = this.now() + this.cooldownMs; this.failures = 0; }
  }
}

// A driving distance shorter than the straight line, beyond map snapping,
// usually means swapped coordinates or a point in the wrong place.
export function implausible(drivingKm, straightLineKm) {
  return drivingKm < straightLineKm * 0.9 - 0.2;
}

function validate(elements, destinations) {
  let ok = 0, rejected = 0;
  const checked = elements.map((element, i) => {
    if (element.status !== 'ok') return element;
    if (implausible(element.drivingKm, destinations[i].straightLineKm)) {
      rejected++;
      return {destinationId: element.destinationId, status: 'error', rejected: 'shorter_than_straight_line'};
    }
    ok++;
    return element;
  });
  if (rejected && rejected >= Math.max(1, ok)) throw new ProviderError('invalid_response', 'driving distances shorter than straight line');
  return checked;
}

// Tries each driving provider in order and answers with the first that
// answers in full. One provider per answer: a failed batch moves the whole
// request on. Straight line is the caller's last resort.
export function createDistanceChain({providers, store, budgets, timeoutMs = 4000, alert = () => {}, breakers = new Map()}) {
  for (const provider of providers) if (!breakers.has(provider.id)) breakers.set(provider.id, new CircuitBreaker());
  return {
    async driving(origin, destinations) {
      const attempts = [];
      for (const provider of providers) {
        const breaker = breakers.get(provider.id);
        if (provider.configured === false) {
          attempts.push({provider: provider.id, outcome: 'not_configured'});
          alert('not_configured', provider.id);
          continue;
        }
        if (breaker.isOpen()) { attempts.push({provider: provider.id, outcome: 'skipped_circuit_open'}); continue; }
        const {maxDestinations} = provider.batchLimits();
        const batches = [];
        for (let i = 0; i < destinations.length; i += maxDestinations) batches.push(destinations.slice(i, i + maxDestinations));
        let units = 0, refused = null;
        const reservations = [];
        for (const batch of batches) {
          for (const {sku, units: cost} of provider.costUnits(batch.length)) {
            if (!store) { refused = {sku, reason: 'budget_store_unavailable'}; break; }
            const reservation = store.reserve(provider.id, sku, cost, budgets?.[provider.id]?.[sku]);
            if (!reservation.ok) { refused = {sku, reason: 'budget_exhausted', period: reservation.period}; break; }
            reservations.push(reservation);
            units += cost;
          }
          if (refused) break;
        }
        if (refused) {
          attempts.push({provider: provider.id, outcome: refused.reason, detail: [refused.sku, refused.period].filter(Boolean).join(' '), units});
          alert(refused.reason, provider.id);
          continue;
        }
        const started = Date.now();
        try {
          const elements = [];
          for (const batch of batches) elements.push(...validate(await provider.compute({origin, destinations: batch}, timeoutMs), batch));
          breaker.success();
          attempts.push({provider: provider.id, outcome: 'ok', units, ms: Date.now() - started});
          return {provider: provider.id, elements, attempts};
        } catch (error) {
          const kind = error instanceof ProviderError ? error.kind : 'invalid_response';
          // A request refused before any computation is not billed.
          if (error?.notBilled) { for (const reservation of reservations) store.refund(reservation); units = 0; }
          breaker.failure();
          attempts.push({provider: provider.id, outcome: kind, ...(error?.detail && {detail: error.detail}), units, ms: Date.now() - started});
          // A rejected key or a disabled API needs a person to fix the configuration.
          if (kind === 'auth') alert('auth_failed', provider.id, error?.detail);
        }
      }
      return {provider: null, elements: null, attempts};
    },
  };
}
