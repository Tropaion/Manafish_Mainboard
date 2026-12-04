# Charger limits, "No pack" and AppImage video Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The LTC4162 regulates its own die temperature (90 → 100 °C) and charges to 4.10 V/cell; the operator caps the charge current from the overlay; the overlay shows "No pack" without false battery warnings; the AppImage plays video on hosts with a newer NSS.

**Architecture:** Two more registers (0x10/0x11) and a lower vcharge code join the existing charger target set; the charge limit follows the `poeLimit` path (config field, action, reading, charger target, board-check); the battery monitor latches pack presence and the readings use it. In the app, PoE and charge share one generic readout menu. The AppImage stops bundling NSS.

**Tech Stack:** Python 3.13 (pydantic, pytest), Solid.js + Ark UI (vitest), GitHub Actions (linuxdeploy).

**Spec:** `docs/superpowers/specs/2026-12-04-charger-limits-and-no-pack-design.md` (approved 2026-12-04; the owner added 4.10 V/cell and the NSS fix the same day).

## Global Constraints

- Ask the owner before every commit and every push (CLAUDE.md). Commit messages: plain capitalised imperative, body says why, the session's attribution lines.
- LTC4162 facts from the datasheet (Rev A): 0x10/0x11 signed 16-bit, defaults 17897 (120 °C) / 18130 (125 °C); die_temp °C = code × 0.0215 − 264.4 (also Linux `ltc4162-l-charger.c`); vcharge = 3.8125 V + code × 12.5 mV per cell, code 23 = 4.10 V; charge current (code + 1) × 1 mV / 10 mΩ.
- Thermal regulation: start 90.0 °C = 16484, end 100.0 °C = 16949. The service's 100 °C die suspend stays.
- Charge voltage code 23 (4.10 V/cell, 20.5 V for 5S), owner 2026-12-04 (pack protection board cuts at 4.20 ± 0.03 V/cell).
- Charge limit: amps, one of 0.5, 1.0, 1.5, 2.0; default 2.0; config key `chargeLimit`; action `rov.chargeLimit.set` (input type `number`); reading `rov.chargeLimit` (unit A). Codes 4 / 9 / 14 / 19.
- `rov.chargerState` = `no_battery` and `rov.batteryVoltage` = null while the pack is latched missing and PoE is present.
- App copy: "No pack" (grey); "Charge current limited to {amps} A" tooltip; limited readout gets `*` in yellow; menu entries "0.5 A", "1.0 A", "1.5 A", "2.0 A".
- Gates: software `uv run ruff format --check . && uv run ruff check --no-fix . && uv run ty check` and `PICO_CONTROLLER_SOURCE=$PWD/../firmware/src/control/controller.c uv run pytest` (from `software/`); app `bun run fmt:check && bun run lint && LC_ALL=en_GB.UTF-8 bun run test && bun run build` (from `app/`, bun via `nix shell nixpkgs#bun`); `actionlint` for workflows.
- Every change gets `/simplify` and `/code-review` before its commit.

## Review Focus

1. A charge limit while the thermal suspend is active: suspend still wins and the limit code is kept (test in Task 3).
2. A pack plugged in while "No pack" is latched on PoE: detection (unknown) keeps "no_battery" until the pack reads present, then the real state and vbat return (test in Task 4).
3. No PoE (pack only): the latch clears and readings are never "no_battery" (test in Task 4).
4. A `config.json` with an invalid `chargeLimit` (e.g. 3.0): board-check falls back to 2.0 instead of failing (test in Task 3).
5. A chip reset (en_jeita reads 1) rewrites all seven registers in the documented order, 0x10/0x11 included (test in Task 3).

---

### Task 1: AppImage without bundled NSS

**Files:**
- Modify: `.github/workflows/app-release.yml` (Build AppImage step, `LINUXDEPLOY_EXCLUDED_LIBRARIES`)

- [ ] **Step 1:** Append `libnss3.so*;libnssutil3.so*;libnspr4.so*;libplc4.so*;libplds4.so*;libsmime3.so*;libssl3.so*` to `LINUXDEPLOY_EXCLUDED_LIBRARIES`, with a comment: NSS must come from the host as one set; a bundled `libnssutil3` older than the host's `libsoftokn3` stops NSS from starting, libsrtp fails ("err 5") and WebRTC drops every video packet (seen with host NSS 3.134, 2026-12-04).
- [ ] **Step 2:** Run `actionlint .github/workflows/app-release.yml`. Expected: no output.
- [ ] **Step 3:** `/simplify`, `/code-review`, then ask the owner; commit "Stop bundling NSS in the AppImage".

### Task 2: PoE readout arrow and hand cursor (built)

**Files:** `app/src/features/overlay/PoeLimitMenu.tsx`, `app/src/features/overlay/overlay.css`, `app/src/features/overlay/PoeLimitMenuArrow.test.tsx`, `docs/wiki/05-Building-Block-View.md`

- [ ] **Step 1:** App gates. Expected: all pass (`PoeLimitMenuArrow.test.tsx` failed before the arrow existed: done).
- [ ] **Step 2:** `/simplify`, `/code-review`, then ask the owner; commit "Mark clickable overlay readouts". Task 6 later moves the arrow into the shared menu; its test moves with it.

### Task 3: Charger registers, 4.10 V and the charge limit (ROV)

**Files:**
- Modify: `software/src/rov_firmware/sensors/ltc4162.py`, `models/charger.py`, `power_policy.py`, `sensors/charger.py`, `models/config.py`, `custom_actions/builtins.py`, `board_readings.py`, `custom_actions/defaults/blackbox.py`, `software/src/tools/board_check.py`, `software/src/tools/mock_websocket_server.py`, `software/tests/fixtures/capability-catalog.json`, `software/tests/conftest.py` (sample)
- Test: `software/tests/test_ltc4162.py`, `test_power_policy.py`, `test_charger_monitor.py`, `test_mainboard_config.py`, `test_board_readings.py`, `test_board_check.py`, `test_mock_websocket_server.py`

**Interfaces:**
- Produces: `ltc4162.THERMAL_REG_START_TEMP = 0x10`, `ltc4162.THERMAL_REG_END_TEMP = 0x11` (field 0xFFFF); `ltc4162.die_temp_code(celsius: float) -> int` (rounded); `ltc4162.charge_current_code(amps: float) -> int`; `ChargerSettings` gains `thermal_reg_start_temp: int`, `thermal_reg_end_temp: int` (all construction by keyword); `models.charger.CHARGE_LIMITS_A = (0.5, 1.0, 1.5, 2.0)` and `ChargeLimitA = Literal[0.5, 1.0, 1.5, 2.0]`; `RovConfig.charge_limit: ChargeLimitA = 2.0`, `PartialRovConfig.charge_limit: ChargeLimitA | None = None`; `power_policy.charger_targets(*, poe, thermal, chemistry_fault, charge_limit_a: float)`; board-check `configured_charge_limit(path: Path) -> float`, `settings_match(settings, poe, *, charge_limit_a: float, by_hand: bool = False)`.

- [ ] **Step 1: Failing tests.**
  - `test_die_temp_code_matches_the_datasheet_defaults`: `die_temp_code(120.3855) == 17897`, `die_temp_code(90.0) == 16484`, `die_temp_code(100.0) == 16949`.
  - `test_charge_current_code_for_each_limit`: `[charge_current_code(a) for a in CHARGE_LIMITS_A] == [4, 9, 14, 19]`.
  - `test_defaults_include_the_thermal_regulation_window`: `DEFAULT_SETTINGS.thermal_reg_start_temp == 17897` and `.thermal_reg_end_temp == 18130`.
  - Extend `test_en_jeita_reading_one_means_a_reset_and_rewrites_everything` and `test_apply_clears_en_jeita_first_then_writes_in_order`: written order `(0x29, 0x1B, 0x1A, 0x10, 0x11, 0x15, 0x14)`.
  - `test_targets_charge_to_4_10_v_with_the_chip_regulating_90_to_100_c`: `charger_targets(poe=TYPE_4, thermal=NORMAL, chemistry_fault=False, charge_limit_a=2.0)` has `vcharge_setting == 23`, `charge_current_setting == 19`, `thermal_reg_start_temp == 16484`, `thermal_reg_end_temp == 16949`.
  - `test_charge_limit_sets_the_charge_current_and_survives_a_suspend`: limit 0.5 with `thermal=SUSPENDED` → `charge_current_setting == 4` and `config_bits & SUSPEND_CHARGER`.
  - `test_charge_limit_is_stored_and_refuses_other_values`: `RovConfig().charge_limit == 2.0`; `PartialRovConfig(charge_limit=1.5)` ok; `PartialRovConfig(charge_limit=3.0)` raises `ValidationError`; a config JSON with `"chargeLimit": 1.0` loads as 1.0.
  - `test_charge_limit_action_saves_the_setting` (charger monitor or builtins test, like the PoE one): `rov.chargeLimit.set` with 1.0 → `state.rov_config.charge_limit == 1.0` and the next targets use code 9.
  - `test_board_readings_report_the_charge_limit`: `board_readings(state)["chargeLimit"] == 2.0`.
  - `test_configured_charge_limit_falls_back_to_2_a`: missing file, `"chargeLimit": 3.0` and non-JSON → 2.0; `"chargeLimit": 1.5` → 1.5.
  - Board-check `settings_match` names targets for the stored limit ("service targets (type4, normal, 1.0 A)" when below 2.0 A; unchanged text at 2.0 A).
  - Mock server: `rov.chargeLimit.set` with 0.5 updates `SYSTEM_STATUS["chargeLimit"]`.
- [ ] **Step 2:** Run `uv run pytest tests/test_ltc4162.py tests/test_power_policy.py tests/test_mainboard_config.py tests/test_board_readings.py tests/test_board_check.py tests/test_mock_websocket_server.py tests/test_charger_monitor.py`. Expected: the new tests fail (missing names, code 31 instead of 23).
- [ ] **Step 3: Implement.**
  - `ltc4162.py`: the two registers in `SETTING_FIELDS` between 0x1A and 0x15 (dict order is the write order); `read_settings`, `apply_settings` and `describe_settings` cover them (describe as "thermal regulation 90.0-100.0 °C"); `DEFAULT_SETTINGS` gets 17897/18130.
  - `power_policy.py`: `CHARGE_VOLTAGE_CODE = 23` with the owner note (2026-12-04, pack protection board); `THERMAL_REG_START_C = 90.0`, `THERMAL_REG_END_C = 100.0`; `charger_targets` takes `charge_limit_a` and uses `ltc4162.charge_current_code`. Remove `CHARGE_CURRENT_CODE` if nothing else uses it.
  - `sensors/charger.py`: pass `self._state.rov_config.charge_limit`.
  - `models/config.py`: the field in both models with a `# Mainboard:` comment.
  - `builtins.py`: `("chargeLimit.set", "Set charge limit", "number")` and the handler through `handle_set_config(state, PartialRovConfig(charge_limit=value))`.
  - `board_readings.py`: `"chargeLimit": ("Charge limit", "number", "A")`, value `state.rov_config.charge_limit`.
  - `blackbox.py` COLUMNS, `mock_websocket_server.py` (sample 2.0, action), the capability fixture and conftest sample: `chargeLimit` next to `poeLimit`.
  - `board_check.py`: `configured_charge_limit`, `settings_match(..., charge_limit_a=...)`, `details["charge_limit_a"]`.
- [ ] **Step 4:** Software gates. Expected: all pass, C differential test not skipped.
- [ ] **Step 5:** `/simplify`, `/code-review`, ask the owner; commit "Let the charger regulate its own heat and cap the charge current".

### Task 4: "No pack" on the ROV

**Files:**
- Modify: `software/src/rov_firmware/models/battery.py`, `battery.py`, `board_readings.py`
- Test: `software/tests/test_battery_monitor.py`, `test_board_readings.py`

**Interfaces:**
- Produces: `BatteryStatus.pack_missing: bool = False` (latched: set on ABSENT, cleared on PRESENT, kept on UNKNOWN).

- [ ] **Step 1: Failing tests.**
  - `test_no_pack_on_poe_never_counts_vbat`: PoE, `bat_missing_fault` and battery detection alternating (vbat 0, then 21.15 V detection voltage) for 120 s → level stays NORMAL, no toast.
  - `test_a_pulled_pack_drops_a_critical_level_without_a_toast`: level CRITICAL, then ABSENT → NORMAL, no "Battery no longer critical" toast, one journal line.
  - `test_pack_missing_latches_until_the_pack_reads_present`: ABSENT → `pack_missing`; UNKNOWN (detection) → still True; PRESENT → False.
  - `test_no_poe_clears_pack_missing`: latched, then PoE gone (presence PRESENT) → False.
  - `test_readings_show_no_battery_while_the_pack_is_missing`: latched with PoE → `chargerState == "no_battery"`, `batteryVoltage is None`; cleared → the chip state name and vbat.
- [ ] **Step 2:** Run `uv run pytest tests/test_battery_monitor.py tests/test_board_readings.py`. Expected: the new tests fail.
- [ ] **Step 3: Implement** in `LowBatteryMonitor`: `_evaluate` takes `presence`; not PRESENT → windows reset, return False; ABSENT also sets the level to NORMAL (log_info, no toast, `_critical_toast_at` reset). The latch is a monitor attribute published in `BatteryStatus`. `board_readings` uses it when `state.battery.is_fresh(now)` and `charger.poe_present`.
- [ ] **Step 4:** Software gates. Expected: all pass.
- [ ] **Step 5:** `/simplify`, `/code-review`, ask the owner; commit "Show a missing pack instead of a critical battery".

### Task 5: Shared readout menu and the charge limit menu (app)

**Files:**
- Create: `app/src/features/overlay/ReadingMenu.tsx`, `app/src/features/overlay/ChargeLimitMenu.tsx`
- Modify: `app/src/features/overlay/PoeLimitMenu.tsx`, `MainboardReading.tsx`, `app/messages/en-gb.json`
- Test: move `PoeLimitMenuArrow.test.tsx` to `ReadingMenu.test.tsx`; `app/src/features/overlay/chargeLimitMenu.test.ts`; `mainboardReading.test.ts`

**Interfaces:**
- Produces: `ReadingMenu: Component<{ preview: () => boolean; title: () => string; actionId: string; selected: () => string; options: readonly { value: string; label: () => string }[]; toValue?: (value: string) => unknown; children: JSX.Element }>`; `chargeLimit(): number` (2.0 without the reading); `CHARGE_LIMIT_OPTIONS`; `chargerReadout(state: unknown, limit: number): { text: string; limited: boolean }`.

- [ ] **Step 1: Failing tests.**
  - `ReadingMenu.test.tsx`: arrow after the children, `aria-hidden="true"` (the moved PoE test).
  - `chargeLimitMenu.test.ts`: options `['0.5', '1.0', '1.5', '2.0']` with labels `'0.5 A' … '2.0 A'`; `chargerReadout('cc_cv_charge', 2)` → `{ text: 'Charge', limited: false }`; `chargerReadout('cc_cv_charge', 1)` → `{ text: 'Charge*', limited: true }`; `chargerReadout('no_battery', 1)` → `{ text: 'No pack', limited: false }`; `chargerReadout('bat_missing_fault', 2).text === 'Fault'`.
  - `mainboardReading.test.ts`: `no_battery` is not critical; `*_fault` still is.
- [ ] **Step 2:** `bun run test -- src/features/overlay`. Expected: the new tests fail.
- [ ] **Step 3: Implement.** `ReadingMenu` holds the Menu, tick, arrow, blur-on-close and disabled logic from `PoeLimitMenu`; `PoeLimitMenu` keeps its exports (`poeReadout`, `poeLimit`, `POE_LIMIT_OPTIONS`) and renders `ReadingMenu`. `ChargeLimitMenu` sends `rov.chargeLimit.set` with `Number(value)` and shows the "limited" tooltip below 2.0 A. The charger spec uses `chargerReadout`, `valueClass` yellow when limited, `Trigger: ChargeLimitMenu`. New messages `overlay_mainboard_charger_no_pack`, `overlay_mainboard_charge_limited`.
- [ ] **Step 4:** App gates. Expected: all pass.
- [ ] **Step 5:** `/simplify`, `/code-review`, ask the owner; commit "Let the operator cap the charge current from the overlay".

### Task 6: Docs, device test

**Files:** `docs/wiki/05`, `06`, `08`, `11`, `12`, `CLAUDE.md` (upstream patch list: `charge_limit`), `BRINGUP.md` (B9/B10 rows: 4.10 V / 20.5 V, 0x10/0x11, charge limit)

- [ ] **Step 1:** Update the pages: wiki 8.2 (thermal regulation window, 4.10 V/cell with the pack datasheet reason, charge limit, "No pack"), 6 (charger cycle), 5 (overlay rows), 11 (retire the R20 question: keep 10 mΩ, pack allows 4 A; risk of an old app showing raw `no_battery`), 12 (glossary), CLAUDE.md patch list.
- [ ] **Step 2:** Device: rsync + restart; journal shows "rewrote 0x29, 0x1B, 0x1A, 0x10, 0x11, 0x15, 0x14" once; `uv run tools board-check` (`charger.settings` matches); with the pack charging, die settles near 95 °C without `charger_suspended`; set 1.0 A in the app (mock or ROV) and see ibat ≈ 1.0 A; PoE only: "No pack", no critical toast.
- [ ] **Step 3:** `/simplify`, `/code-review`, ask the owner; commit "Document the charger limits and the missing-pack display"; then ask about pushing and the releases (software `-mb.3`, app `-mb.4`).
