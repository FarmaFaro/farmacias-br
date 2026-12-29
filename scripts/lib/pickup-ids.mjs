// plan_purchase lists pickupPointIds in each MCP quote. The CLI and the other tools return one point per method.
export const pickupIds = offer => offer.methods.filter(m => m.channel === 'pickup-in-point')
  .flatMap(m => m.pickupPointIds ?? m.pickupPointId ?? []);
