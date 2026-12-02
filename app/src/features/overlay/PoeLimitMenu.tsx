import type { Component, JSX } from 'solid-js';

import { Menu, MenuContent, MenuItem, MenuPositioner, MenuTrigger } from '@manafishrov/ui/menu';
import { Portal } from 'solid-js/web';
import CheckIcon from '~icons/material-symbols/check';

import { logError } from '@/lib/log';
import * as m from '@/paraglide/messages';
import { capabilityStore } from '@/stores/capabilities';
import { isActionAvailable } from '@/stores/capabilityAvailability';
import { invokeAction } from '@/tauri/capabilities';

/*
 * Mainboard: the PoE readout's menu. It sets the PSE type the charger's input
 * limit is set for (rov.poeLimit.set, software/src/rov_firmware/models/
 * charger.py PoeLimit): Auto uses the type the TYP2/TYP3 pins report, a type
 * set by hand stands in for it, higher or lower. The readout then shows that
 * type with an asterisk.
 */
const POE_LIMIT_READING = 'rov.poeLimit';
const POE_LIMIT_ACTION = 'rov.poeLimit.set';
const POE_STATES: Record<string, string> = { none: '—', unknown: '?' };

/** "type3" as "T3"; no PoE as a dash, unreadable pins as "?". */
const poeTypeText = (value: unknown): string => {
  if (typeof value !== 'string') {
    return '—';
  }
  return value.startsWith('type') ? `T${value.slice('type'.length)}` : (POE_STATES[value] ?? value);
};

/** The ROV's PoE limit setting; "auto" for an image without it. */
export const poeLimit = (): unknown => {
  const sample = capabilityStore.samples[POE_LIMIT_READING];
  return sample ? sample.value : 'auto';
};

/**
 * The menu: Auto, then the PSE types with their input limit at 24 V. The amps
 * repeat power_policy.INPUT_LIMIT_CODES on the ROV (codes 6 / 14 / 29 / 41).
 */
export const POE_LIMIT_OPTIONS: readonly { value: string; label: (detected: string) => string }[] =
  [
    { value: 'auto', label: (detected) => m.overlay_mainboard_poe_auto({ detected }) },
    { value: 'type1', label: () => 'T1 · 10 W · 0.44 A' },
    { value: 'type2', label: () => 'T2 · 22 W · 0.94 A' },
    { value: 'type3', label: () => 'T3 · 45 W · 1.9 A' },
    { value: 'type4', label: () => 'T4 · 63 W · 2.6 A' },
  ];

/** A PSE type chosen in the menu, not Auto. */
const isSetByHand = (limit: unknown): boolean =>
  limit !== 'auto' && POE_LIMIT_OPTIONS.some((option) => option.value === limit);

/** The PoE readout: the type set by hand with an asterisk, else the detected type. */
export const poeReadout = (
  limit: unknown,
  detected: unknown,
): { text: string; overridden: boolean } =>
  isSetByHand(limit)
    ? { text: `${poeTypeText(limit)}*`, overridden: true }
    : { text: poeTypeText(detected), overridden: false };

const PoeLimitItems: Component<{ value: () => unknown }> = (props) => (
  <Portal>
    <MenuPositioner>
      <MenuContent>
        <For each={POE_LIMIT_OPTIONS}>
          {(option) => (
            <MenuItem value={option.value}>
              <CheckIcon class={`mr-2 size-4 ${option.value === poeLimit() ? '' : 'invisible'}`} />
              {option.label(poeTypeText(props.value()))}
            </MenuItem>
          )}
        </For>
      </MenuContent>
    </MenuPositioner>
  </Portal>
);

/** The readout's trigger: ``value`` is rov.poeType, ``title`` the reading's own. */
export const PoeLimitMenu: Component<{
  preview: () => boolean;
  value: () => unknown;
  title: () => string;
  children: JSX.Element;
}> = (props) => {
  let trigger: HTMLButtonElement | null = null;
  const title = (): string =>
    isSetByHand(poeLimit())
      ? m.overlay_mainboard_poe_set_by_hand({ detected: poeTypeText(props.value()) })
      : props.title();
  return (
    <Menu
      onSelect={(details) => {
        invokeAction(POE_LIMIT_ACTION, 'press', details.value).catch(logError);
      }}
      onOpenChange={(details) => {
        /* The menu hands focus back to the button; drop it so Space or Enter
           for a bound control cannot open the menu again. */
        if (!details.open) {
          requestAnimationFrame(() => {
            if (trigger) {
              trigger.blur();
            }
          });
        }
      }}
    >
      <MenuTrigger
        asChild={(triggerProps) => (
          <button
            {...triggerProps()}
            ref={(element) => {
              trigger = element;
            }}
            type='button'
            class='overlay-reading-action pointer-events-auto'
            title={title()}
            disabled={props.preview() || !isActionAvailable(POE_LIMIT_ACTION)}
          >
            {props.children}
          </button>
        )}
      />
      <PoeLimitItems value={props.value} />
    </Menu>
  );
};
