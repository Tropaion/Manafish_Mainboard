# PoE limit override from the overlay (design)

Status: proposed, 2026-12-02.

## Why

The board learns the PoE power budget only from the Ag59824's TYP2/TYP3 outputs
(GPIO6/GPIO12, wiki 8.2 "PoE type limits"). A PSE that skips the IEEE 802.3bt
physical classification looks exactly like a Type 1 PSE (both pins high). The
owner's 90 W "Plug & Play" injector does this (B9, 2026-12-02: both optocoupler
LEDs at 0.1 V, no LLDP frames in 70 s), so the charger would be held to the
Type 1 input limit (0.4375 A) although the injector supplies 90 W. Type 1,
non-classifying and LLDP-waiting PSEs cannot be told apart electrically.

The operator also wants to lower the limit on purpose, for example to cut heat
in the hull, even when the type was detected.

## Goals

- Click the PoE readout in the overlay, pick "Auto" or a PSE type from a list.
- The ROV keeps the choice across restarts and uses it in place of the detected
  type for the LTC4162 input limit, upwards or downwards.
- While a choice other than Auto is active, the closed readout shows it.

## Non-goals

- No free current value (only the four PoE classes).
- No LLDP on the CM5.
- No change to thermal derating or the chemistry suspend: they still apply on
  top of the chosen type.

## Anti-goals

- An override that is not visible in the closed overlay.
- An override that bypasses the hull-temperature halving or the charge suspend.

## Approaches

- **A (chosen): ROV setting, list in the overlay.** The choice lives in the ROV
  config, the PoE readout opens the list. What the owner asked for.
- B: same setting, list in the app's ROV settings page; the overlay only marks
  it. Less new UI, but not what the owner asked for.
- C: free input current in amps. Easy to mistype; the four classes cover the
  real PSEs.

## Design

ROV (`software/`):

- `RovConfig.poe_limit` (`config.json` key `poeLimit`): `"auto"` (default),
  `"type1"`, `"type2"`, `"type3"` or `"type4"`; also in `PartialRovConfig`. An
  edit to upstream's `models/config.py`, listed with the other local patches
  (CLAUDE.md, wiki 8.9).
- New action `rov.poeLimit.set`, input type `"string"`, value one of the five
  words. It applies the value through the existing `handle_set_config` path
  (lock, validation, persistence, canonical config to the app). Anything else is
  refused with an error.
- New reading `rov.poeLimit` (string): the stored choice. `rov.poeType` stays
  the detected type.
- Charger (`sensors/charger.py`): while PoE is present, the type for
  `charger_targets` is the chosen type instead of the debounced detected one;
  "auto" keeps today's behaviour. Thermal halving and suspend are unchanged.
  The journal logs each change of the effective limit with both types.
- The override only acts once charger writes are on (`CHARGER_WRITES_ENABLED`,
  B9 step 8); before that the ROV stores and reports it, and the charger keeps
  its power-on defaults.
- `tools board-check`: `charger.settings` reads `poeLimit` from `config.json`, so
  `matches` names the targets for the chosen type ("service targets (type4
  set by hand, normal)").

App (`app/`, in `MainboardReading.tsx` and its spec table):

- The PoE readout becomes a button like the ESC box. A click opens a list:
  "Auto (detected T1)", "T1 · 10 W · 0.44 A", "T2 · 22 W · 0.94 A",
  "T3 · 45 W · 1.9 A", "T4 · 63 W · 2.6 A", with a tick on the active entry.
  Choosing an entry sends `rov.poeLimit.set` with that value.
- Closed readout: Auto shows the detected type as today (`T1`, `—`, `?`); an
  override shows the chosen type with an asterisk in yellow (`T4*`) and the
  tooltip "Set by hand, detected T1".
- Disabled in the overlay preview and while the action is unavailable (older
  image), like the ESC box.

Docs: wiki 5 (overlay row), 6 (charger cycle), 8.2 (PoE type limits: override),
8.9 (upstream patch), 11 (risk: an override above the PSE's budget makes the PSE
cut power under charge load; visible as `T4*`), BRINGUP B9 (use the override
with a non-classifying PSE), CLAUDE.md patch list.

## Calls made by Claude

- The list offers PSE types, not watts or amps, so the ROV keeps one table
  (`INPUT_LIMIT_CODES`) as the only source of the limits.
- The setting goes through the normal config path instead of a separate file,
  so it is saved, validated and echoed like every other ROV setting. The app's
  full-config export drops it (its Rust `RovConfig` ignores unknown keys). An
  import merges onto the ROV's config, so importing such a file keeps the
  current choice; only Auto in the menu resets it.
- With no PoE present the choice is kept but has no effect.
