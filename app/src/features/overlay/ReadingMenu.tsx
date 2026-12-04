import type { Component, JSX } from 'solid-js';

import { Menu, MenuContent, MenuItem, MenuPositioner, MenuTrigger } from '@manafishrov/ui/menu';
import { Portal } from 'solid-js/web';
import CheckIcon from '~icons/material-symbols/check';
import ExpandMoreIcon from '~icons/material-symbols/expand-more';

import type { CapabilityValue } from '@/stores/capabilityTypes';

import { logError } from '@/lib/log';
import { isActionAvailable } from '@/stores/capabilityAvailability';
import { invokeAction } from '@/tauri/capabilities';

/*
 * Mainboard: a readout that opens a menu of settings (the PoE limit, the charge
 * limit). Picking an entry sends ``actionId`` once with ``toValue`` of the
 * entry; the ROV's own reading of the setting ticks the selected entry. An
 * arrow after the value marks the readout as a menu, like a select's arrow.
 */
export type ReadingMenuOption = { value: string; label: () => string };

const ReadingMenuItems: Component<{
  options: readonly ReadingMenuOption[];
  selected: () => string;
}> = (props) => (
  <Portal>
    <MenuPositioner>
      <MenuContent>
        <For each={props.options}>
          {(option) => (
            <MenuItem value={option.value}>
              <CheckIcon
                class={`mr-2 size-4 ${option.value === props.selected() ? '' : 'invisible'}`}
              />
              {option.label()}
            </MenuItem>
          )}
        </For>
      </MenuContent>
    </MenuPositioner>
  </Portal>
);

export const ReadingMenu: Component<{
  actionId: string;
  options: readonly ReadingMenuOption[];
  /** The value of the entry to tick, or '' for none. */
  selected: () => string;
  /** What the action is sent for an entry; the entry's value by default. */
  toValue?: (value: string) => CapabilityValue;
  preview: () => boolean;
  title: () => string;
  children: JSX.Element;
}> = (props) => {
  let trigger: HTMLButtonElement | null = null;
  return (
    <Menu
      onSelect={(details) => {
        const value = props.toValue ? props.toValue(details.value) : details.value;
        invokeAction(props.actionId, 'press', value).catch(logError);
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
            title={props.title()}
            disabled={props.preview() || !isActionAvailable(props.actionId)}
          >
            {props.children}
            <ExpandMoreIcon class='overlay-reading-menu-arrow' aria-hidden='true' />
          </button>
        )}
      />
      <ReadingMenuItems options={props.options} selected={props.selected} />
    </Menu>
  );
};
