import type { Component, JSX } from 'solid-js';

import { Badge } from '@manafishrov/ui/badge';
import { Dynamic } from 'solid-js/web';
import BatteryChargingIcon from '~icons/material-symbols/battery-charging-full';
import BatteryIcon from '~icons/material-symbols/battery-full';
import ThermometerIcon from '~icons/material-symbols/device-thermostat';
import HumidityIcon from '~icons/material-symbols/humidity-percentage';
import CircuitIcon from '~icons/material-symbols/memory';
import PowerIcon from '~icons/material-symbols/power-settings-new';
import EthernetIcon from '~icons/material-symbols/settings-ethernet';
import PressureIcon from '~icons/material-symbols/speed';

import type { OverlayWidget } from '@/stores/overlayTypes';

import { useIsOverlayPreview } from '@/features/overlay/OverlayPreview';
import { logError } from '@/lib/log';
import * as m from '@/paraglide/messages';
import { isActionAvailable } from '@/stores/capabilityAvailability';
import { invokeAction } from '@/tauri/capabilities';

import { PoeLimitMenu, poeLimit, poeReadout } from './PoeLimitMenu';
import { CapabilityWidget, useCapabilityReading } from './widgets/CapabilityWidget';
import { readingStateLabel } from './widgets/readingFreshness';

/*
 * Mainboard: the mainboard service's readings (software/src/rov_firmware/
 * board_readings.py) as compact readouts in the style of the built-in ones
 * (DepthIndicator, TemperatureIndicator): icon, short label, value. The ESC
 * power readout is a button that switches ESC power on from "off" and off
 * from "on" or "ramping"; its value is green while on, yellow while ramping.
 * The PoE readout opens a menu that sets the charger's input limit by PSE
 * type (rov.poeLimit.set); a type set by hand shows with an asterisk in yellow.
 * Other readings and displays fall back to the generic CapabilityWidget.
 */
const NONE = '—';
const never = (): boolean => false;
const noClass = (): string => '';
const noAction = (): string => '';

type Spec = {
  label: () => string;
  Icon: Component<{ class?: string }>;
  format: (value: unknown, unit: string) => string;
  critical?: (value: unknown) => boolean;
  valueClass?: (value: unknown) => string;
  /** The action a click sends for this value, or '' when a click does nothing. */
  action?: (value: unknown) => string;
  /** Wraps the readout in its own control (the PoE limit menu). */
  Trigger?: Component<{
    preview: () => boolean;
    value: () => unknown;
    title: () => string;
    children: JSX.Element;
  }>;
};

const stateText = (states: Record<string, () => string>, value: unknown): string => {
  if (typeof value !== 'string') {
    return NONE;
  }
  const state = states[value];
  return state ? state() : value;
};

const lookup = (table: Record<string, string>, value: unknown): string =>
  typeof value === 'string' ? (table[value] ?? '') : '';

const numeric = (label: () => string, Icon: Spec['Icon']): Spec => ({
  label,
  Icon,
  format: (value, unit) =>
    typeof value === 'number' && Number.isFinite(value) ? `${value.toFixed(1)}${unit}` : NONE,
});

const ESC_POWER_STATES: Record<string, () => string> = {
  unavailable: () => NONE,
  off: m.capability_off,
  ramping: m.overlay_mainboard_esc_ramping,
  on: m.capability_on,
  stopping: m.overlay_mainboard_esc_stopping,
};
const ESC_POWER_COLOURS: Record<string, string> = {
  on: 'text-green-500',
  ramping: 'text-yellow-500',
};
const ESC_POWER_ACTIONS: Record<string, string> = {
  off: 'rov.escPower.on',
  ramping: 'rov.escPower.off',
  on: 'rov.escPower.off',
};

const CHARGER_STATES: Record<string, () => string> = {
  charger_suspended: () => NONE,
  battery_detection: m.overlay_mainboard_charger_detecting,
  precharge: m.overlay_mainboard_charger_precharge,
  cc_cv_charge: m.overlay_mainboard_charger_charging,
  ntc_pause: m.overlay_mainboard_charger_paused,
  timer_term: m.overlay_mainboard_charger_full,
  c_over_x_term: m.overlay_mainboard_charger_full,
};
const chargerFault = (value: unknown): boolean =>
  typeof value === 'string' && value.endsWith('_fault');

const SPECS = new Map<string, Spec>([
  [
    'rov.escPower',
    {
      label: m.overlay_mainboard_esc_short,
      Icon: PowerIcon,
      format: (value): string => stateText(ESC_POWER_STATES, value),
      valueClass: (value): string => lookup(ESC_POWER_COLOURS, value),
      action: (value): string => lookup(ESC_POWER_ACTIONS, value),
    },
  ],
  ['rov.batteryVoltage', numeric(m.overlay_mainboard_battery_short, BatteryIcon)],
  [
    'rov.chargerState',
    {
      label: m.overlay_mainboard_charger_short,
      Icon: BatteryChargingIcon,
      format: (value): string =>
        chargerFault(value)
          ? m.overlay_mainboard_charger_fault()
          : stateText(CHARGER_STATES, value),
      critical: chargerFault,
    },
  ],
  [
    'rov.poeType',
    {
      label: m.overlay_mainboard_poe_short,
      Icon: EthernetIcon,
      format: (value): string => poeReadout(poeLimit(), value).text,
      valueClass: (value): string =>
        poeReadout(poeLimit(), value).overridden ? 'text-yellow-500' : '',
      Trigger: PoeLimitMenu,
    },
  ],
  ['rov.hullTemperature', numeric(m.overlay_mainboard_hull_short, ThermometerIcon)],
  ['rov.hullHumidity', numeric(m.overlay_mainboard_humidity_short, HumidityIcon)],
  ['rov.hullPressure', numeric(m.overlay_mainboard_pressure_short, PressureIcon)],
  ['rov.socTemperature', numeric(m.overlay_mainboard_soc_short, CircuitIcon)],
]);

/** The readout of a mainboard reading; undefined for any other reading. */
export const mainboardReadingSpec = (sourceId: string): Spec | undefined => SPECS.get(sourceId);

const COMPACT_DISPLAYS = new Set(['text', 'badge']);

type ReadoutProps = {
  spec: Spec;
  reading: ReturnType<typeof useCapabilityReading>;
  preview: () => boolean;
};

const ReadoutBadge: Component<ReadoutProps> = (props) => {
  const value = (): unknown => props.reading.value();
  const ready = (): boolean => props.reading.ready();
  const critical = createMemo(() => ready() && (props.spec.critical ?? never)(value()));
  const { Icon } = props.spec;
  return (
    <Badge
      data-critical={critical()}
      variant={critical() ? 'destructive' : 'secondary'}
      class='overlay-reading'
    >
      <div class='flex shrink-0 items-center text-muted-foreground'>
        <Icon class='mr-1 size-[1em]' />
        <span class='text-[10px] tracking-wider uppercase'>{props.spec.label()}</span>
      </div>
      <span
        class={`overlay-value ${ready() ? (props.spec.valueClass ?? noClass)(value()) : 'text-muted-foreground'}`}
      >
        {ready()
          ? props.spec.format(value(), props.reading.unit() ?? '')
          : readingStateLabel(props.reading.freshness.state())}
      </span>
    </Badge>
  );
};

const MainboardReading: Component<ReadoutProps> = (props) => {
  const action = (): string =>
    props.reading.ready() && !props.preview()
      ? (props.spec.action ?? noAction)(props.reading.value())
      : '';
  return (
    <div
      class='overlay-surface overlay-readings'
      data-state={props.preview() ? 'preview' : props.reading.freshness.state()}
      title={props.reading.title()}
    >
      <Switch fallback={<ReadoutBadge {...props} />}>
        <Match when={props.spec.Trigger}>
          {(trigger) => (
            <Dynamic
              component={trigger()}
              preview={props.preview}
              value={props.reading.value}
              title={props.reading.title}
            >
              <ReadoutBadge {...props} />
            </Dynamic>
          )}
        </Match>
        <Match when={'action' in props.spec}>
          <button
            type='button'
            class='overlay-reading-action pointer-events-auto'
            disabled={!props.preview() && !isActionAvailable(action())}
            onClick={(event) => {
              // Drop focus so Space or Enter for a bound control cannot click it again.
              event.currentTarget.blur();
              const id = action();
              if (id !== '' && isActionAvailable(id)) {
                invokeAction(id, 'press')
                  .then(() => invokeAction(id, 'release'))
                  .catch(logError);
              }
            }}
          >
            <ReadoutBadge {...props} />
          </button>
        </Match>
      </Switch>
    </div>
  );
};

export const MainboardCapabilityWidget: Component<{ widget: OverlayWidget }> = (props) => {
  const preview = useIsOverlayPreview();
  const reading = useCapabilityReading(props, preview);
  const spec = (): Spec | undefined =>
    props.widget.options.sourceKind === 'action' || !COMPACT_DISPLAYS.has(reading.display())
      ? mainboardReadingSpec('')
      : mainboardReadingSpec(props.widget.options.sourceId ?? '');
  return (
    <Show when={spec()} fallback={<CapabilityWidget widget={props.widget} />}>
      {(current) => <MainboardReading spec={current()} reading={reading} preview={preview} />}
    </Show>
  );
};
