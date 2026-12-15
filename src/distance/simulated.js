// For staging only. Answers every request without calling a vendor, so test
// runs never spend or exhaust a budget. The driving distance is derived from
// the straight line: plausible for testing, never real. config.js refuses
// this provider when FARMAFARO_ENVIRONMENT is production.
export function simulatedRoutes({detour = 1.35, extraKm = 0.3, speedKmh = 25} = {}) {
  return {
    id: 'simulated',
    configured: true,
    supportsTraffic: false,
    batchLimits() { return {maxDestinations: 625}; },
    costUnits() { return []; },
    async compute({destinations}) {
      return destinations.map(destination => {
        const drivingKm = Math.round((destination.straightLineKm * detour + extraKm) * 1000) / 1000;
        return {destinationId: destination.id, status: 'ok', drivingKm, drivingMin: drivingKm / speedKmh * 60};
      });
    },
  };
}
