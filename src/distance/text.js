import {z} from 'zod';

export const distanceBasis = z.enum(['auto', 'driving', 'straight_line']).optional().describe(
  'Distance reported for each branch. When omitted, FarmaFaro reports driving distance where available and straight line otherwise. ' +
  'Set driving only when the shopper explicitly asks how far it is by car (for example “de carro” or “dirigindo”), and straight_line ' +
  'only when they explicitly ask for straight-line distance. Otherwise omit it.');

const oneDecimal = new Intl.NumberFormat('pt-BR', {minimumFractionDigits: 1, maximumFractionDigits: 1});

// Portuguese label for one branch's distance, as the shopper should read it.
export function describeDistance(distance) {
  if (!distance) return null;
  if (distance.basis === 'driving' && Number.isFinite(distance.drivingKm)) {
    const minutes = Number.isFinite(distance.drivingMin) ? Math.max(1, Math.ceil(distance.drivingMin)) : null;
    return oneDecimal.format(distance.drivingKm) + ' km de carro' + (minutes ? ', cerca de ' + minutes + ' min' : '');
  }
  return Number.isFinite(distance.straightLineKm) ? oneDecimal.format(distance.straightLineKm) + ' km em linha reta' : null;
}

// Text a reply must carry before its results, when there is any.
export function distanceNotes(info) {
  return info ? [info.notice, info.guidance].filter(Boolean).join(' ') : '';
}
