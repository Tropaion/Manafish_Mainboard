import type { Component, JSX } from 'solid-js';

import * as m from '@/paraglide/messages';
import { capabilityStore } from '@/stores/capabilities';

import { ReadingMenu, type ReadingMenuOption } from './ReadingMenu';
import { NONE, stateText } from './readoutText';

/*
 * Mainboard: the charger readout and its menu. The menu caps the charge
 * current or switches charging off (rov.chargeLimit.set, amps, 0 = off;
 * software/src/rov_firmware/models/charger.py CHARGE_LIMITS_A). Below the full
 * 2.0 A the readout adds an asterisk, and with charging off it reads "Off",
 * both in yellow, so a limit shows in the closed overlay. "no_battery" is the ROV's
 * state while no pack is on the charger with PoE (board_readings.py NO_BATTERY).
 */
const CHARGE_LIMIT_READING = 'rov.chargeLimit';
const CHARGE_LIMIT_ACTION = 'rov.chargeLimit.set';
const FULL_CHARGE_A = 2;
const CHARGE_OFF_A = 0;
export const NO_BATTERY = 'no_battery';

const CHARGER_STATES: Record<string, () => string> = {
  charger_suspended: () => NONE,
  battery_detection: m.overlay_mainboard_charger_detecting,
  precharge: m.overlay_mainboard_charger_precharge,
  cc_cv_charge: m.overlay_mainboard_charger_charging,
  ntc_pause: m.overlay_mainboard_charger_paused,
  timer_term: m.overlay_mainboard_charger_full,
  c_over_x_term: m.overlay_mainboard_charger_full,
};

export const chargerFault = (value: unknown): boolean =>
  typeof value === 'string' && value.endsWith('_fault');

/** The ROV's charge limit in amps; the full 2.0 A for an image without it. */
export const chargeLimit = (): number => {
  const sample = capabilityStore.samples[CHARGE_LIMIT_READING];
  return sample && typeof sample.value === 'number' ? sample.value : FULL_CHARGE_A;
};

export const CHARGE_LIMIT_OPTIONS: readonly ReadingMenuOption[] = [
  { value: '0.0', label: m.overlay_mainboard_charge_off },
  ...['0.5', '1.0', '1.5', '2.0'].map((value) => ({ value, label: () => `${value} A` })),
];

/** The charger readout; ``limited`` adds the asterisk and the yellow colour. */
export const chargerReadout = (
  state: unknown,
  limit: number,
): { text: string; limited: boolean } => {
  if (typeof state !== 'string') {
    return { text: NONE, limited: false };
  }
  if (state === NO_BATTERY) {
    return { text: m.overlay_mainboard_charger_no_pack(), limited: false };
  }
  if (chargerFault(state)) {
    return { text: m.overlay_mainboard_charger_fault(), limited: false };
  }
  if (limit === CHARGE_OFF_A) {
    return { text: m.overlay_mainboard_charge_off(), limited: true };
  }
  const text = stateText(CHARGER_STATES, state);
  return limit < FULL_CHARGE_A ? { text: `${text}*`, limited: true } : { text, limited: false };
};

/** The readout's trigger: ``value`` is rov.chargerState, ``title`` the reading's own. */
export const ChargeLimitMenu: Component<{
  preview: () => boolean;
  value: () => unknown;
  title: () => string;
  children: JSX.Element;
}> = (props) => (
  <ReadingMenu
    actionId={CHARGE_LIMIT_ACTION}
    options={CHARGE_LIMIT_OPTIONS}
    selected={() => chargeLimit().toFixed(1)}
    toValue={Number}
    preview={props.preview}
    title={() => {
      const limit = chargeLimit();
      if (limit === CHARGE_OFF_A) {
        return m.overlay_mainboard_charge_switched_off();
      }
      if (limit < FULL_CHARGE_A) {
        return m.overlay_mainboard_charge_limited({ amps: limit.toFixed(1) });
      }
      return props.title();
    }}
  >
    {props.children}
  </ReadingMenu>
);
