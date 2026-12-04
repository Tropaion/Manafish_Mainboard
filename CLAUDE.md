# Manafish mainboard

This file overrides `firmware/AGENTS.md` (and its symlink `firmware/CLAUDE.md`)
on commits, tags, releases, CI and pre-commit.

## Repo map

| Path | What | Upstream |
|---|---|---|
| `hardware/` | KiCad: `mainboard/` (4-layer CM5 + RP2354A board), `magnetic_switch/` | — |
| `firmware/` | RP2354A MCU firmware: thrusters, IMU, control loop (C11, Pico SDK 2.3.1) | manafishrov/mcu-firmware |
| `software/` | CM5 software: Python 3.13 import package `rov_firmware` + NixOS SD image | manafishrov/firmware |
| `app/` | Pilot app: Tauri 2 (Rust in `src-tauri/`), Solid.js frontend in `src/`, bun | manafishrov/app |
| `docs/wiki/` | arc42 architecture docs, source of the Gitea wiki (flat pages, links by page name) | — |

Update the matching `docs/wiki/` pages in the same commit as a design change.
Publishing them to the Gitea wiki repo is a push: ask the owner first.

**Naming trap:** upstream's repo called "firmware" lives in `software/`. Keep its
import package `rov_firmware` (distribution name `manafish`) and its device path
`/home/pi/firmware`.

Port status: `software/flake.nix` builds the CM5 image (`cm5-mainboard`) and
bundles the mainboard UF2 from the `firmware-v1.0.4-mb.2` release. It passed
the spike on the CM5 IO Board (2026-11-14). Phase 4 (CM5 Python: mainboard MCU
discovery and flashing, charger, PoE, hull sensors, battery, ESC power) is
unit-tested and waits for bring-up. Phase 5 (`tools board-check`, `BRINGUP.md`)
is done and waits for the boards. `software/` follows upstream v1.2.0 (`dd7acbf`),
`firmware/` follows `2bf4fd8`, and so does the bundled UF2. `app/` follows upstream app
1.1.0 (`5f2f879`), ported to the mainboard: camera 1/2 switch, eMMC flashing
over rpiboot, the RP2354A as the only MCU board, mainboard readings in the
overlay, releases and updates from this repo. First releases (2026-11-29):
`firmware-v1.0.4-mb.2`, `software-v1.2.0-mb.1`, `app-v1.1.0-mb.1`. On the first
mainboard the image boots, reports `rov.deviceInfo.imageVersion` and refuses
an unsigned tether update. Not yet on a device: photos from both cameras (a
socket per camera), `software/scripts/update-rov.sh`, and a real in-app CM5
install and rollback over the tether (wiki 7.7).

## Owner rules

- Ask before every commit and every push, and before `git subtree add/pull`
  (they commit at once). Push only to `main`; there are no PRs.
- The owner runs every `sudo` on the workstation and every jumper and hardware
  step. Give the exact command or action, then wait for the result. On a
  Manafish device (password `manafish`) Claude runs `sudo` itself.
- Never connect a board running a Manafish image to a LAN: it has static
  10.10.10.10 and a DHCP server on eth0. Use a direct cable.
- Prefer simple solutions. Report every pin remap. BOM changes are
  recommendations only.
- LTC4162, WSEN-PADS and SHT45 addresses, scales and bits come from the
  datasheet (LTC4162 also cross-checked against Linux `ltc4162-l-charger.c`),
  never from memory. Charger writes were disabled until bring-up step B9
  (only the `force_telemetry_on` read-modify-write); the owner enabled them
  at B9 step 8 (2026-12-02, `CHARGER_WRITES_ENABLED = True`).
- Commit messages: plain capitalised sentences, imperative, no type prefix; the
  body says why.

## Quality gates

Run them by hand before every commit; CI (`.github/workflows/firmware-ci.yml`,
`software-ci.yml`, `software-image.yml`, `app-ci.yml`) repeats them after a
push. `firmware-release.yml`, `software-release.yml` and `app-release.yml` run
on tags. The root
`.pre-commit-config.yaml` runs ruff, ty and clang-format 19; install it only if
the owner wants the hook (`software/.venv/bin/pre-commit install`).
`actionlint` checks workflow edits.

Firmware, from the repo root (the dev shell provides the LLVM 19 baseline; the
host clang-format formats differently, so never format with it):

```sh
nix develop ./firmware -c make -C firmware test format-check lint-check build-pico build-pico2 build-mainboard
```

Software, from `software/`:

```sh
uv sync
uv run ruff format --check . && uv run ruff check --no-fix . && uv run ty check
PICO_CONTROLLER_SOURCE=$PWD/../firmware/src/control/controller.c uv run pytest
```

- Plain `ruff check` rewrites files (`fix = true`, `unsafe-fixes = true`).
- Without `PICO_CONTROLLER_SOURCE` the C differential test is skipped, not passed.
  A change under `firmware/src/control/` needs this software gate too.
- After Nix changes: `nix fmt -- --ci .`, `nix flake check`,
  `nix build --accept-flake-config --dry-run .#sdImage`.

App, from `app/` (bun from `nix shell nixpkgs#bun`), then from `app/src-tauri/`:

```sh
bun run fmt:check && bun run lint && bun run test && bun run build
python3 ../scripts/prepare-python-editor.py && python3 ../scripts/prepare-linux-detection.py
cargo fmt --check && cargo clippy --all-targets --all-features -- -D warnings && cargo test
```

- Never run plain `bun install`: its `prepare` script runs `lefthook install`
  and puts git hooks into the monorepo. Use
  `bun install --frozen-lockfile --ignore-scripts`.
- The two prepare scripts download a ty binary and the ONNX runtime into
  git-ignored folders; clippy and the build need them.
- Upstream CI uses Rust 1.99.0; if the default toolchain fails, use
  `cargo +1.99.0`.

## Dev loops

- Firmware: `cd firmware && nix develop`, then `make test`, `make build-pico2`.
- Software: `uv run tools` → "Run Mock Websocket Server Locally" for app work
  without hardware. On the device (direct cable), never overwrite its config:
  `rsync -rlt --delete --exclude __pycache__ --exclude "*.egg-info" --exclude config.json software/src/ pi@10.10.10.10:firmware/src/`,
  then restart the service (device `sudo`, so Claude runs it):
  `ssh pi@10.10.10.10 'echo manafish | sudo -S -p "" systemctl restart manafish-firmware'`,
  and follow it with `ssh pi@10.10.10.10 'journalctl -fu manafish-firmware'`.
  New Python dependencies need an image rebuild, and so does a change that
  needs a matching Nix change.
- NixOS over the tether, without reflashing: run (don't source)
  `software/scripts/update-rov.sh` from a committed tree; `--rev REV` deploys
  another commit, `--rollback` returns to the previous generation. It asks before switching, then for the device sudo password
  (`manafish`). A service restart resets the MCU and switches ESC power off.
- Releases onto a ROV: the app's firmware card (desktop) installs the newest
  stable `software-v*` release over the tether and offers a rollback (wiki
  7.7, 6.8). It takes only signed release closures, installs for the next boot
  and reboots; `update-rov.sh` stays the loop for unreleased commits. Both
  make system generations, but the in-app install and rollback count from the
  booted system (`/run/booted-system`) and `update-rov.sh` switches live: after
  `update-rov.sh`, reboot the ROV before an in-app install or rollback (else
  the install deletes the switched generation and the rollback skips it). An
  image without the `rov.softwareUpdate` reading needs one eMMC flash first.

## Nix gotchas

- Flakes see only git-tracked files: `git add` new files and a changed
  `flake.lock` before any `nix` command.
- Two subdirectory flakes, no root flake: `nix develop ./firmware`, `./software`.
  Run `nix fmt` from `software/`.
- The image version is the monorepo `shortRev`, so any commit renames the image.
- New Python dependency: add it to `software/pyproject.toml` as `"name==0"` (the
  sync script only rewrites existing `name==` pins) and to the python-env in
  `software/nix/firmware.nix`. A nixpkgs package goes into `PACKAGES` in
  `software/sync-python-deps.sh`; a non-nixpkgs one needs a flake input, a
  `buildPythonPackage` and a `CUSTOM_*_PACKAGES` entry. Then, from `software/`,
  run `./sync-python-deps.sh && nix develop -c uv lock`, also after any
  nixpkgs/nixos-raspberrypi pin change. Never hand-edit the synced pins,
  including `requires-python`.
- Don't bump the nixos-raspberrypi pin before its cachix has the aarch64 builds.
- The MCU UF2 is never built in Nix: the software flake fetches it as a GitHub
  release asset. `releaseVersionFromLock` in `software/flake.nix` accepts
  `/download/v…/` and `/download/firmware-v…/` URLs. New MCU tag into the image:
  change the `mcu-firmware` URL in `software/flake.nix`, run `nix flake lock`
  from `software/`, `git add software/flake.nix software/flake.lock`; the image
  then bundles `mainboard-vX.Y.Z-mb.N.uf2`.

## Tags and releases

Never tag or release unless asked; confirm the version and the notes first.
Upstream version strings are never edited.

- MCU: `firmware-vX.Y.Z-mb.N`. X.Y.Z comes from the
  `MCU_FIRMWARE_VERSION_MAJOR/MINOR/PATCH` macros in `firmware/src/version.h`
  (not its `"…-rc.N"` fallback string); don't bump them. N counts mainboard
  releases of that X.Y.Z. **Never put `-rc` in it**: `version.py` rejects
  `X.Y.Z-rc.N-mb.N`. The tag runs `.github/workflows/firmware-release.yml`.
  Assets: `mainboard-vX.Y.Z-mb.N.uf2` (the software flake URL depends on this
  name) and the third-party notices (`NOTICE.md`, BMI270, Pico SDK, pico_printf,
  TinyUSB and pio-dshot licenses); published, not a draft. The workflow's
  generated notes are only a compare link: once it has published, set the
  confirmed notes with `gh release edit <tag> --notes-file <file>`.
- Software: `software-v<pyproject version>-mb.N`, e.g. `software-v1.2.0-mb.1`
  or `software-v1.2.0-rc.3-mb.1`. Never write `-mb` into `pyproject.toml`.
  The tag runs `.github/workflows/software-release.yml`. Assets, with
  `<v>` = the tag without `software-v`: `cm5-mainboard-<v>.img.zst`,
  `cm5-mainboard-<v>.closure.zst` (the image's NixOS system closure,
  `nix-store --export` through `zstd -T0 -15 --long=27`, which the app
  installs over the tether; manifest kind `system-closure` with `storePath` and `closureSize`),
  `cm5-mainboard-<v>.sha256` (both files), the manifest
  `cm5-mainboard-<v>.json` (the app's `FirmwareReleaseManifest`) and a
  minisign `.minisig` for each. The image and the closure must each stay
  under 2 GiB, and the closure's `manafish-image-version` marker must equal
  `<v>`, or the workflow fails. The secret
  `SOFTWARE_SIGNING_KEY` holds the unencrypted minisign key (`minisign -G -W`);
  its public key must be `SIGNING_PUBLIC_KEY` in
  `app/src-tauri/src/constants.rs`, or the app rejects the image, and line 2
  of `software/nix/update-signing.pub`, or the ROV rejects the closure (the
  workflow and `software/tests/test_update_signing_key.py` compare them).
  Images built before the keys were set (2026-11-29) refuse every tether
  update. Before tagging, set `software/src/rov_firmware/mainboard_release` to N in the
  commit you tag (a new pyproject version starts again at 1);
  `software/scripts/check-release-tag.sh <tag>` (the workflow runs it)
  refuses a mismatch. The ROV reports `<pyproject>-mb.<N>` as
  `rov.deviceInfo.imageVersion` and the app compares it in full;
  `firmwareVersion` stays upstream's.
- App: `app-v<tauri.conf.json version>-mb.N`, e.g. `app-v1.1.0-mb.1`. Never
  write `-mb` into `tauri.conf.json`, `Cargo.toml` or `package.json`. The tag
  runs `.github/workflows/app-release.yml`, which builds with
  `tauri build --config` set to version `X.Y.Z-mb.N` and the env
  `MANAFISH_RELEASE_VERSION` (read by `version.rs`), so the updater orders
  `-mb.2` after `-mb.1`. Linux: deb (updater compiled out) and AppImage, with
  upstream's WebRTC WebKitGTK; Windows: NSIS only (MSI rejects `-mb.N`). It
  also publishes `latest.json`, signed with the secrets
  `TAURI_SIGNING_PRIVATE_KEY` and `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` (may be
  empty); the matching public key is `plugins.updater.pubkey` in
  `app/src-tauri/tauri.conf.json`. The workflow refuses a tag without the
  `TAURI_SIGNING_PRIVATE_KEY` secret. The private keys live with the owner
  (`~/.manafish-keys`); never read them.
- A trailing `-mb.N` alone is a stable release; other pre-release identifiers
  before it make a prerelease. A stable app release becomes the repo's latest:
  the updater reads `releases/latest/download/latest.json` and orders versions
  with the mainboard comparator in `version.rs`. Firmware and software releases
  are never latest (`make_latest: false`, `--latest=false`). The app lists only
  `software-v*` images and `app-v*` releases.
- App and software releases get GitHub's generated notes from the previous tag
  of the same kind; set the confirmed notes with `gh release edit` as for MCU
  releases.
- Push one tag at a time (`git push origin <tag>`), never `git push --tags`.
- Releases are GitHub release assets in this repo (no S3). Only `software-v*`
  releases carry minisign signatures; app updates use the Tauri signer key.

## Upstream sync

Never fetch upstream tags: both upstreams have `v*` tags that trigger release
workflows. On a fresh clone add the remotes first:
`git remote add --no-tags upstream-mcu https://github.com/manafishrov/mcu-firmware.git`,
`git remote add --no-tags upstream-software https://github.com/manafishrov/firmware.git`
and `git remote add --no-tags upstream-app https://github.com/manafishrov/app.git`.

```sh
git fetch upstream-mcu main
git subtree pull --prefix=firmware --squash upstream-mcu main -m "Update firmware/ to manafishrov/mcu-firmware <sha>"
git fetch upstream-software main
git subtree pull --prefix=software --squash upstream-software main -m "Update software/ to manafishrov/firmware <sha>"
git fetch upstream-app main
git subtree pull --prefix=app --squash upstream-app main -m "Update app/ to manafishrov/app <sha>"
```

- These paths were removed after the import; if a pull brings them back or
  conflicts on them, `git rm -r` them again: `firmware/.github software/.github
  firmware/.pre-commit-config.yaml software/.pre-commit-config.yaml
  software/tests/test_ci_coverage.py software/src/tools/test_imu.py
  software/src/rov_firmware/sensors/imu.py` (the Pi-side BMI270 code would
  write into the charger at 0x68).
- Keep the local patches on conflict: the Releases section of
  `firmware/AGENTS.md`; `git status --porcelain -- .` in
  `firmware/CMakeLists.txt` and `firmware/tests/test_build_identity.py`; the
  bmi270 removal in `software/flake.nix`, `software/flake.lock`,
  `software/nix/firmware.nix`, `software/sync-python-deps.sh`,
  `software/pyproject.toml`, `software/uv.lock`, `software/src/tools/__init__.py`
  and `software/src/tools/test_packages_available.py`; `"$@"` in the tools
  wrapper of `software/nix/firmware.nix` (no test guards it); the 1280x960 /
  4500000 fallbacks and the per-camera
  `--photo-socket ".../photo-$((CAMERA + 1)).sock"` line in
  `software/nix/camera.nix` (`test_board_nix.py` guards it); the
  `image_version` field in `software/src/rov_firmware/models/system.py`, the
  camera argument in `photo.py` and `custom_actions/sdk.py`, the `mallopt` line
  in `software/camera/manafish_camerad.cpp`, and the `imageVersion` sample in
  `software/tests/conftest.py` and `software/tests/fixtures/capability-catalog.json`;
  the `poe_limit` and `charge_limit` fields in `RovConfig` and `PartialRovConfig`
  (`models/config.py`, overlay PoE and charger menus, wiki 8.2);
  the in-app update's edits (wiki 8.9: the `SoftwareUpdate` models and the
  `previousImageVersion`/`rollbackAvailable`/`systemPath` DeviceInfo fields, the
  `rollbackSoftwareUpdate` message, the `softwareUpdate` status field and reading, the
  updater in `rov_state.py` and `main.py`, the flash blocker in
  `websocket/receive/mcu.py`, the mock server) and their samples in the same
  conftest and fixture.
  The other Phase 4 edits to upstream files under
  `software/src` and `software/tests` are listed in wiki 8.9 and guarded by the
  pytest gate (`test_camera_launcher_fallbacks_match_defaults` only keeps the
  camera.nix fallbacks equal to the `Camera()` defaults, which must stay
  1280x960 / 4_500_000).
- `app/.github` stays: GitHub runs only the root `.github/workflows`, and the
  root app workflows reuse its scripts. Keep the app's local patches on
  conflict: every `Mainboard:` comment (`grep -rn "Mainboard:" app/src
  app/src-tauri/src app/src-tauri/build.rs`) and the edits that cannot hold
  one: in `app/src-tauri/tauri.conf.json` the `identifier`, `homepage`,
  metainfo file names, updater `pubkey` and `endpoints` (`productName` stays
  upstream's "Manafish"); the metainfo rename to `io.github.tropaion.manafish-mainboard.metainfo.xml` (also
  in `app/scripts/validate-release-version.py` and its test); the mainboard
  strings in `app/messages/en-gb.json` (including every `rov_update_*` key);
  the `imageVersion`, `previousImageVersion`, `rollbackAvailable`, `systemPath`
  and `rov.softwareUpdate` samples in `app/src/stores/fixtures/capabilityCatalog.json`.
  Never edit upstream's `version` fields.
- `software/nix/board.nix` overrides upstream's `sensors.nix`/`system.nix` with
  `mkForce` (SPI0 off: GPIO8/11 are the RP2354A's SWD lines; I2C at 400 kHz;
  `core_freq_min` off; `enable_uart` 0). `software/tests/test_board_nix.py`
  checks these lines and the list of upstream overlays; if a pull changes
  `sensors.nix`, check its pins against the netlist and grep `config-generated`
  (wiki 7.2) for `spi`, `i2c_arm_baudrate=400000` and `enable_uart=0`.
- If a `software/` pull changes the pyproject version, set
  `software/src/rov_firmware/mainboard_release` to 1 in the merge commit;
  otherwise images built from `main` report a release that doesn't exist and
  the app hides the real one.
- Then run the quality gates of every pulled folder. Read removed upstream
  files with `git show upstream-mcu/main:<path>`,
  `git show upstream-software/main:<path>` or `git show upstream-app/main:<path>`.
