# Charger thermal regulation, charge limit and "No pack" (design)

Status: approved by the owner, 2026-12-04, with two additions the same day:

- **Charge voltage 4.10 V/cell** (code 23, 20.5 V): the pack (Defond DF-C1617,
  21700-5S1P, Samsung 40T) protection board cuts charging at 4.20 ± 0.03 V/cell,
  and the LTC4162 is ±0.5 % (±1.5 % over temperature). R20 stays 10 mΩ: the
  pack allows 4 A, above the chip's 3.2 A default.
- **AppImage without bundled NSS:** a bundled `libnssutil3` older than the
  host's `libsoftokn3` (NSS 3.134) stops NSS, libsrtp fails and WebRTC drops
  every video packet. Tested by the owner with NSS removed from the AppImage.

## Why

- **Heat:** the first 2 A charge (POE380S, Type 4) took the LTC4162 die to
  100 °C within about 4 minutes. The service then suspended charging, the die
  fell to 95 °C within seconds, and charging resumed: about a minute on, then a
  pause, again and again. The owner wants the chip to lower the current
  smoothly instead.
- **Charge limit:** the owner wants to cap the charge current from the app,
  for example to charge cooler on the bench.
- **No pack:** with PoE and no pack, the charger retries battery detection
  about every 30 s. The overlay then flips between "Fault" and "Detect", and
  the low-battery check reads 0 V or the detection voltage, so it shows "Battery
  critical" and a toast every 60 s. The owner wants to see whether a pack is
  detected.
- **PoE readout:** nothing showed that it is clickable (done in the same change,
  see App).

## Goals

- The chip itself reduces the charge current from about 94 °C and reaches
  zero at 100 °C, so the die settles near 95 °C.
- A charge limit of 0.5, 1.0, 1.5 or 2.0 A from the charger readout,
  stored on the ROV, applied at once.
- "No pack" in the charger readout while no pack is found; no low-battery
  levels or toasts without a pack.

## Non-goals

- No change to the input limits or the hull derating.
- No charge current above 2.0 A.
- No new overlay widget: the existing charger and battery readouts change.

## Anti-goals

- A charge limit that is not visible in the closed overlay.
- A missing pack that hides a real charger fault (those stay red "Fault").

## Approaches

- **A (chosen):** the chip's thermal regulation (0x10/0x11); the charge limit
  as a menu on the charger readout like the PoE menu; presence shown in the
  existing charger and battery readouts.
- B: a lower fixed charge current (1.5 A). Simpler, but always slower, also
  in cold water.
- C: a separate "Battery present" reading and badge. More to wire up and
  another overlay badge for the same information.

## Design

ROV (`software/`):

- **Thermal regulation:** the charger targets gain `thermal_reg_start_temp`
  (0x10) = 16484 (90.0 °C) and `thermal_reg_end_temp` (0x11) = 16949
  (100.0 °C). Code = (T + 264.4 °C) / 0.0215 °C, the die_temp scale of the
  datasheet (Rev A, 0x10/0x11 defaults 17897 = 120 °C and 18130 = 125 °C) and
  of Linux `ltc4162-l-charger.c`. They are written and read back with the
  other targets (after 0x29, as today). The chip caps `icharge_dac` linearly
  from 31 at 90 °C to 0 at 100 °C, so at 2.0 A (step 19) it starts at about
  94 °C. The service's 100 °C suspend stays as a backstop.
- **Charge limit:** `RovConfig.charge_limit` (`config.json` key `chargeLimit`),
  amps, one of 0.5, 1.0, 1.5, 2.0 (default 2.0); also in `PartialRovConfig`,
  an upstream patch like `poe_limit`. Action `rov.chargeLimit.set` (input
  type `number`) through `handle_set_config`; reading `rov.chargeLimit`. The
  charge current target is step = amps / 0.1 A - 1 (4, 9, 14, 19).
- **No pack:** the battery monitor counts vbat only while the pack is present.
  When it is absent, the level returns to normal without a toast (the journal
  logs it). While presence is unknown, the level stays and the windows restart,
  as for missing telemetry. A latch remembers the last definite answer: absent
  stays until present. While it is set and PoE is present,
  `rov.chargerState` reads `no_battery` in place of `bat_missing_fault` and
  `battery_detection` (other states, faults included, show as is) and
  `rov.batteryVoltage` is null.
- `tools board-check`: `charger.settings` compares 0x10/0x11 and the charge
  current for the stored `chargeLimit`.

App (`app/`):

- The charger readout becomes a menu like the PoE readout: arrow, tick, and the
  entries "0.5 A", "1.0 A", "1.5 A", "2.0 A". Below 2.0 A the closed readout
  adds an asterisk in yellow ("Charge*"), with the tooltip "Charge current
  limited to 1.0 A".
- `no_battery` shows as "No pack" in grey; `*_fault` stays red "Fault".
- The battery readout shows "—" for null, as for any missing value.
- **PoE readout (already built):** an arrow after the value marks it as a
  menu. Clickable readouts (ESC, PoE, depth) show the hand cursor and a
  stronger hover while enabled.

Docs: wiki 5 (overlay), 6 (charger cycle), 8.2 (thermal regulation, charge
limit), 8.9 and CLAUDE.md (the `charge_limit` upstream patch), 11 (risks), 12
(glossary), BRINGUP (board-check rows). Releases afterwards: software
`-mb.3`, app `-mb.4`.

## Calls made by Claude

- The PoE and charge menus share one generic readout-menu component, so
  `PoeLimitMenu.tsx` becomes a thin use of it.
- The charge limit is stored in amps, not as a chip step, so `config.json`
  stays readable and `power_policy` keeps the only conversion.
- The mock server, blackbox columns and the capability fixtures get the new
  reading, as for `rov.poeLimit`.
