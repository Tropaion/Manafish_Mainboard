# PoE Limit Override Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let the operator pick "Auto" or a PSE type (T1-T4) from the overlay's PoE readout; the ROV stores it and uses it in place of the detected type for the LTC4162 input limit.

**Architecture:** A new `poeLimit` field in the ROV config, changed by a new string action `rov.poeLimit.set` through the existing `handle_set_config` path and reported by a new reading `rov.poeLimit`. `ChargerMonitor` maps (detected type, setting) to the type it hands to `charger_targets`. The app's PoE readout becomes a menu button; `tools board-check` reads the setting from `config.json`.

**Tech Stack:** Python 3.13 / pydantic (software/), Solid.js + Ark UI menu from `@manafishrov/ui/menu`, paraglide messages (app/).

**Spec:** `docs/superpowers/specs/2026-12-02-poe-limit-override-design.md`

## Global Constraints

- Values on the wire and in `config.json`: `"auto"` (default), `"type1"`, `"type2"`, `"type3"`, `"type4"`; JSON key `poeLimit`.
- `CHARGER_WRITES_ENABLED` stays `False` (`software/src/rov_firmware/sensors/charger.py:66`); turning it on is the owner's B9 step 8, not part of this plan.
- The limits stay in one table: `power_policy.INPUT_LIMIT_CODES` (6 / 14 / 29 / 41). Thermal halving and the suspend apply on top of the chosen type.
- With no PoE (`PoeType.NONE`) the setting has no effect.
- Menu entries: "Auto (detected T1)", "T1 · 10 W · 0.44 A", "T2 · 22 W · 0.94 A", "T3 · 45 W · 1.9 A", "T4 · 63 W · 2.6 A". Closed override: `T4*` in `text-yellow-500`, tooltip "Set by hand, detected T1".
- `models/config.py` is an upstream file: the edit goes into the CLAUDE.md patch list and wiki 8.9.
- App edits in upstream-shaped files carry a `Mainboard:` comment.
- No commit per task. After the last task: all quality gates (CLAUDE.md), /review, /simplify, then ask the owner before the single commit (spec + plan + code + docs).

## Review Focus

1. Invalid action values (`"type5"`, `""`, `"TYPE4"`, a number) → the action raises `ValueError`, `config.json` and `state.rov_config` unchanged. Test in Task 2.
2. An override with a hot hull → the chosen type's code halved (type4 → `halved_code(41)` = 20), and suspended above 55 °C. Test in Task 1.
3. An override below the detected type (detected type4, set type1) → code 6 in the same cycle, without the two-read debounce. Test in Task 1.
4. A `config.json` without `poeLimit` (every existing ROV, and an app export) → loads as `auto`. Test in Task 1.
5. An image without `rov.poeLimit` / `rov.poeLimit.set` (older ROV) → the PoE readout looks as today and its button is disabled. Test in Task 4.

---

### Task 1: Setting, config field and charger use

**Files:**
- Modify: `software/src/rov_firmware/models/charger.py` (new `PoeLimit`, new `ChargerStatus.limit_type` field)
- Modify: `software/src/rov_firmware/models/config.py:416` (`RovConfig`), `:590` (`PartialRovConfig`)
- Modify: `software/src/rov_firmware/power_policy.py` (new `limit_type`)
- Modify: `software/src/rov_firmware/sensors/charger.py:154-200` (`_read_charger`), `:279-301` (`_log_status`)
- Test: `software/tests/test_power_policy.py`, `software/tests/test_charger_monitor.py`, `software/tests/test_mainboard_config.py`

**Interfaces:**
- Produces: `class PoeLimit(StrEnum)` with `AUTO = "auto"`, `TYPE_1 = "type1"` … `TYPE_4 = "type4"` in `models/charger.py`.
- Produces: `power_policy.limit_type(detected: PoeType, limit: PoeLimit) -> PoeType`: `detected` when `limit` is `AUTO` or `detected` is `NONE`, else `PoeType(limit.value)` (also overrides `UNKNOWN`).
- Produces: `ChargerStatus.limit_type: PoeType | None = None`, the type the targets were computed for.
- Produces: `RovConfig.poe_limit: PoeLimit = PoeLimit.AUTO`; `PartialRovConfig.poe_limit: PoeLimit | None = None`.

- [ ] **Step 1: Write the failing tests**

`test_power_policy.py`:
```python
@pytest.mark.parametrize(("detected", "limit", "expected"), [
    (PoeType.TYPE_1, PoeLimit.AUTO, PoeType.TYPE_1),
    (PoeType.TYPE_1, PoeLimit.TYPE_4, PoeType.TYPE_4),
    (PoeType.TYPE_4, PoeLimit.TYPE_1, PoeType.TYPE_1),
    (PoeType.UNKNOWN, PoeLimit.TYPE_3, PoeType.TYPE_3),
    (PoeType.NONE, PoeLimit.TYPE_4, PoeType.NONE),
])
def test_limit_type_overrides_only_with_poe(detected, limit, expected):
    assert limit_type(detected, limit) == expected
```

`test_charger_monitor.py` (build the monitor the way the file's other tests do; Type 1 pins = both high, PoE present):
- `test_override_raises_the_input_limit`: rov_config `poe_limit=PoeLimit.TYPE_4`, Type 1 pins → `status.targets.iin_limit_target == 41`, `status.poe_type == PoeType.TYPE_1`, `status.limit_type == PoeType.TYPE_4`.
- `test_override_lowers_the_limit_at_once`: Type 4 pins, two cycles on auto (code 41), then set `TYPE_1` → the next cycle has code 6.
- `test_override_keeps_thermal_halving`: `TYPE_4` with the hull at 50 °C → code 20; at 60 °C → `config_bits & SUSPEND_CHARGER`.
- `test_override_without_poe_does_nothing`: `TYPE_4`, `vin_gt_4p2v` clear → `limit_type == PoeType.NONE`, code 6.
- `test_effective_limit_change_is_logged`: switching auto → type4 logs one info line containing `"type4"` and `"detected type1"`.

`test_mainboard_config.py` (uses the `config_path` fixture):
- `test_poe_limit_defaults_to_auto`: `RovConfig().poe_limit == PoeLimit.AUTO`; a `config.json` written without `poeLimit` loads as `AUTO`.
- `test_poe_limit_round_trips`: `RovConfig(poe_limit=PoeLimit.TYPE_4).save()` → file has `"poeLimit": "type4"` → `RovConfig.load().poe_limit == PoeLimit.TYPE_4`.

- [ ] **Step 2: Run them, expect FAIL** (`ImportError: limit_type` / `PoeLimit`)

Run (from `software/`): `uv run pytest tests/test_power_policy.py tests/test_charger_monitor.py tests/test_mainboard_config.py -q`

- [ ] **Step 3: Implement**

- `PoeLimit` next to `PoeType`, docstring: operator choice from the overlay, "auto" uses the detected type.
- The two config fields, each with a `# Mainboard:` comment.
- `limit_type` in `power_policy.py` after `poe_type`.
- In `_read_charger`: `effective = limit_type(self._limit_type(poe), self._state.rov_config.poe_limit)`, pass `poe=effective` to `charger_targets`, set `limit_type=effective` on the returned `ChargerStatus`. The debounce (`_limit_type`, `_last_poe`) stays on the detected type.
- In `_log_status`: when `status.limit_type != previous.limit_type` and `status.limit_type is not None`, `log_info(f"PoE input limit for {status.limit_type} (detected {status.poe_type}, setting {self._state.rov_config.poe_limit})")`.

- [ ] **Step 4: Run them, expect PASS** (same command)

---

### Task 2: Action and reading

**Files:**
- Modify: `software/src/rov_firmware/custom_actions/builtins.py:63-81` (`ACTION_DEFINITIONS`), `_invoke_special`
- Modify: `software/src/rov_firmware/board_readings.py` (`BOARD_READING_DEFINITIONS`, `board_readings`)
- Modify: `software/src/tools/mock_websocket_server.py` (reading and action, like `escPower`)
- Modify if a test compares against them: `software/tests/fixtures/capability-catalog.json`, `app/src/stores/fixtures/capabilityCatalog.json`
- Test: `software/tests/test_board_readings.py`, `software/tests/test_mock_websocket_server.py`

**Interfaces:**
- Consumes: `PoeLimit`, `RovConfig.poe_limit`, `PartialRovConfig.poe_limit` (Task 1).
- Produces: action `rov.poeLimit.set`, `("poeLimit.set", "Set PoE limit", "string")`, mode `once`; reading `rov.poeLimit`, `("PoE limit", "string", None)`, value `state.rov_config.poe_limit.value` (not freshness-gated: it is a setting).
- Produces: `async def _set_poe_limit(state: RovState, value: str) -> None` in `builtins.py`: `PoeLimit(value)` or `ValueError("PoE limit must be auto, type1, type2, type3 or type4")`, then `await handle_set_config(state, PartialRovConfig(poe_limit=limit))`.

- [ ] **Step 1: Write the failing tests**

`test_board_readings.py`:
- `test_poe_limit_action_is_a_string_once_action`: `input_type == "string"`, `modes == ["once"]`.
- `test_poe_limit_action_persists_and_reports` (`config_path` patched as in `test_mainboard_config.py`): `runtime.invoke("rov.poeLimit.set", "press", "type4")` → `rov_state.rov_config.poe_limit == PoeLimit.TYPE_4`, the saved file has `"poeLimit": "type4"`, `board_readings(rov_state)["poeLimit"] == "type4"`.
- `test_poe_limit_action_refuses_other_values`, parametrized over `"type5"`, `""`, `"TYPE4"`: raises `ValueError`; `poe_limit` stays `AUTO`; file unchanged.
- Extend the existing readings test: `readings["poeLimit"] == "auto"`.

`test_mock_websocket_server.py`: the mock publishes `rov.poeLimit` = `"auto"` and `rov.poeLimit.set` with `"type2"` changes it to `"type2"`.

- [ ] **Step 2: Run them, expect FAIL**

Run: `uv run pytest tests/test_board_readings.py tests/test_mock_websocket_server.py -q`

- [ ] **Step 3: Implement** as in Interfaces. Comment the `ACTION_DEFINITIONS` line: `# Mainboard: overlay PoE menu; values as PoeLimit`. Import `handle_set_config` from `..websocket.receive.config`; if that import cycles, import it inside `_set_poe_limit`.

- [ ] **Step 4: Run the whole software gate, expect PASS**

Run (from `software/`): the three commands of "Software" in CLAUDE.md, with `PICO_CONTROLLER_SOURCE`. Update the capability catalog fixtures only where a test compares the generated catalog with them.

---

### Task 3: board-check reads the setting

**Files:**
- Modify: `software/src/tools/board_check.py:212` (`Board`), `:509` (`settings_match`), `:533` (`_charger_settings`)
- Test: `software/tests/test_board_check.py`

**Interfaces:**
- Consumes: `PoeLimit`, `limit_type` (Task 1).
- Produces: `Board.rov_config: Path = RovConfig._config_path` (`# noqa: SLF001`, as in `mock_websocket_server.py`).
- Produces: `configured_poe_limit(path: Path) -> PoeLimit`: `poeLimit` from the JSON file; `AUTO` when the file is missing, unreadable, not JSON, or the value is not a `PoeLimit`. Never writes the file (do not call `RovConfig.load()`, it writes defaults).
- Produces: `settings_match(settings, poe, *, by_hand: bool = False) -> str`; with `by_hand` the names read `"service targets (type4 set by hand, normal)"`.

- [ ] **Step 1: Write the failing tests**
- `test_configured_poe_limit`: parametrized file contents `{"poeLimit": "type4"}` → `TYPE_4`; `{}` → `AUTO`; `{"poeLimit": "type9"}` → `AUTO`; `"not json"` → `AUTO`; no file → `AUTO`.
- `test_charger_settings_follow_the_poe_limit`: Type 1 pins, PoE present, config file `{"poeLimit": "type4"}`, regs = the Type 4 targets (`{0x29: 0, 0x1A: 19, 0x15: 41, 0x14: 0x04}`) → PASS, `details["matches"] == "service targets (type4 set by hand, normal)"`, `details["poe_limit"] == "type4"`.
- The `board` fixture sets `rov_config=tmp_path / "rov-config.json"` (absent), so the existing tests keep their names.

- [ ] **Step 2: Run, expect FAIL** — `uv run pytest tests/test_board_check.py -q`

- [ ] **Step 3: Implement.** In `_charger_settings`: `limit = configured_poe_limit(board.rov_config)`, `detected = _service_poe(board)`, `poe = limit_type(detected, limit)`, `matches = settings_match(settings, poe, by_hand=poe != detected)`, add `"poe_limit": limit.value` to the details.

- [ ] **Step 4: Run, expect PASS** (same command, then the full software gate)

---

### Task 4: App PoE menu

**Files:**
- Modify: `app/src/features/overlay/MainboardReading.tsx`
- Modify: `app/messages/en-gb.json` (after `overlay_mainboard_poe_short`)
- Test: `app/src/features/overlay/mainboardReading.test.ts`

**Interfaces:**
- Consumes: reading `rov.poeLimit`, action `rov.poeLimit.set` (Task 2), from `capabilityStore.samples` and `isActionAvailable`.
- Produces (exported for tests):
  - `POE_LIMIT_OPTIONS: readonly { value: string; label: (detected: string) => string }[]` in menu order `auto, type1..type4`; `auto` → `m.overlay_mainboard_poe_auto({ detected })`, the types → the fixed strings from Global Constraints.
  - `poeReadout(limit: unknown, detected: unknown): { text: string; overridden: boolean }`: for `limit` `type1`-`type4` → `{ text: 'T4*', overridden: true }`; otherwise the detected type formatted as today (`T1`, `—`, `?`) with `overridden: false`.
- New messages: `"overlay_mainboard_poe_auto": "Auto (detected {detected})"`, `"overlay_mainboard_poe_set_by_hand": "Set by hand, detected {detected}"`.

- [ ] **Step 1: Write the failing tests**
```ts
it('mark a PoE limit set by hand', () => {
  expect(poeReadout('type4', 'type1')).toEqual({ text: 'T4*', overridden: true });
  expect(poeReadout('type1', 'type4')).toEqual({ text: 'T1*', overridden: true });
  expect(poeReadout('auto', 'type1')).toEqual({ text: 'T1', overridden: false });
  expect(poeReadout(undefined, 'none')).toEqual({ text: '—', overridden: false }); // older image
});
it('list Auto and the four PSE types', () => {
  expect(POE_LIMIT_OPTIONS.map((o) => o.value)).toEqual(['auto', 'type1', 'type2', 'type3', 'type4']);
  expect(POE_LIMIT_OPTIONS.map((o) => o.label('T1'))).toEqual([
    'Auto (detected T1)', 'T1 · 10 W · 0.44 A', 'T2 · 22 W · 0.94 A', 'T3 · 45 W · 1.9 A', 'T4 · 63 W · 2.6 A',
  ]);
});
```

- [ ] **Step 2: Run, expect FAIL** — from `app/`: `bun run test -- mainboardReading`

- [ ] **Step 3: Implement**
- The `rov.poeType` spec formats with `poeReadout(limit, value).text` and colours `text-yellow-500` when `overridden`; the limit comes from `capabilityStore.samples['rov.poeLimit']?.value`.
- A `PoeLimitMenu` component renders the `rov.poeType` readout: `Menu` / `MenuTrigger asChild` wrapping the readout button (same classes and blur as the ESC button) / `Portal` / `MenuPositioner` / `MenuContent` with one `MenuItem` per option; a `~icons/material-symbols/check` icon marks the active value (`auto` when the reading is missing). Selecting calls `invokeAction('rov.poeLimit.set', 'press', value).catch(logError)`.
- Trigger disabled in preview or when `!isActionAvailable('rov.poeLimit.set')`. `title` is `m.overlay_mainboard_poe_set_by_hand({ detected })` while overridden, else the reading's title.
- Header comment of the file: one sentence on the PoE menu.

- [ ] **Step 4: Run, expect PASS**, then the whole app gate from CLAUDE.md (bun and cargo parts).

- [ ] **Step 5: Check by eye** against the mock server (`uv run tools` → "Run Mock Websocket Server Locally"): open the menu, pick T4 → readout `T4*` in yellow with the tooltip; pick Auto → `T3`.

---

### Task 5: Docs

**Files:**
- Modify: `docs/wiki/05-Building-Block-View.md` (overlay readouts row: PoE menu; new reading and action)
- Modify: `docs/wiki/06-Runtime-View.md` (charger cycle: setting applied after detection, before thermal derating)
- Modify: `docs/wiki/08-Crosscutting-Concepts.md` (8.2 "PoE type limits": a paragraph on the override, Type 1 vs non-classifying PSE; 8.9: the `poe_limit` edit to `models/config.py`)
- Modify: `docs/wiki/11-Risks-and-Technical-Debt.md` (an override above the PSE's budget makes it cut power under charge load; visible as `T4*`)
- Modify: `BRINGUP.md` (B9: with a non-classifying PSE set the limit by hand; `charger.settings` `matches` "set by hand" names and `poe_limit` detail in 3.1; component references IC9 PoE module, IC10/IC11 optocouplers in B0 and the record sheet, replacing IC5)
- Modify: `CLAUDE.md` (upstream patch list: `poe_limit` in `models/config.py`)

- [ ] **Step 1:** Write the edits; one line per fact, the spec's values verbatim.
- [ ] **Step 2:** `grep -rn "IC5" BRINGUP.md docs/wiki` returns nothing about the PoE module; `grep -rn "poeLimit\|poe_limit" docs/wiki BRINGUP.md CLAUDE.md` shows every page above.

---

### Finish

- [ ] All gates: software, app (CLAUDE.md "Quality gates"); firmware is untouched.
- [ ] Deploy to the board over the direct cable (rsync line in CLAUDE.md "Dev loops", restart the service), set T4 from the app, check the journal line and `rov.poeLimit`; `tools board-check` (service stopped) shows `poe_limit` "type4".
- [ ] /review, /simplify, fix.
- [ ] Ask the owner before the commit.
