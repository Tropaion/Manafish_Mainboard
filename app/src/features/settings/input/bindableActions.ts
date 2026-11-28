import type { ActionDescriptor } from '@/stores/capabilityTypes';

/**
 * Mainboard: the ESC power switch is the only built-in control pilots may bind
 * to keys and gamepad buttons; the ROV ignores the release edge of built-ins.
 */
const BINDABLE_ROV_ACTION_IDS: ReadonlySet<string> = new Set([
  'rov.escPower.on',
  'rov.escPower.off',
]);

/** Momentary actions, excluding the ROV's own controls that the app already binds elsewhere. */
export const isBindableAction = (action: Pick<ActionDescriptor, 'id' | 'inputType'>): boolean =>
  action.inputType === 'none' &&
  (!action.id.startsWith('rov.') || BINDABLE_ROV_ACTION_IDS.has(action.id));
