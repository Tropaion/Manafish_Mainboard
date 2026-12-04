/*
 * Mainboard: text helpers shared by the mainboard readouts (MainboardReading,
 * PoeLimitMenu, ChargeLimitMenu).
 */
/** A missing or meaningless value. */
export const NONE = '—';

/** A state's short text from ``states``; the raw state if unknown, a dash if none. */
export const stateText = (states: Record<string, () => string>, value: unknown): string => {
  if (typeof value !== 'string') {
    return NONE;
  }
  const state = states[value];
  return state ? state() : value;
};
