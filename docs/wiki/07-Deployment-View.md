# 7. Deployment View

Status labels: **[upstream]** exists in the imported code, **[done]** done in this repo,
**[planned: Phase N]** from the plan, **[bring-up]** to be measured on the board (step Bx).
Modules: [Building Block View](05-Building-Block-View). Release and tag rules in full:
[CLAUDE.md](https://github.com/Tropaion/Manafish_Mainboard/blob/main/CLAUDE.md).

## 7.1 Nodes

```mermaid
flowchart LR
  subgraph gh["GitHub: Tropaion/Manafish_Mainboard"]
    ci["Actions: firmware-ci, software-ci, software-image, firmware-release"]
    rel["Release assets: mainboard UF2"]
  end
  subgraph ws["Workstation: Nix, uv, qemu binfmt, rpiboot"]
    repo["repo checkout"]
  end
  subgraph rov["ROV hull: mainboard"]
    cm5["CM5 eMMC: NixOS, manafish-firmware, go2rtc, dnsmasq, sshd"]
    mcu["RP2354A flash: mainboard UF2"]
    esc["ESCs: AM32"]
  end
  top["Surface: app on laptop or tablet"]
  repo -->|"push to main, owner approves"| ci
  ci -->|"tag build"| rel
  rel -->|"flake input"| repo
  repo -->|"SD image, rpiboot over J8"| cm5
  repo -->|"rsync over SSH, dev loop"| cm5
  cm5 -->|"USB, hardware BOOTSEL, picotool"| mcu
  mcu -->|"AM32 passthrough"| esc
  top <-->|"tether, direct cable, DHCP"| cm5
  rel -->|"app installers and updates, signed CM5 images"| top
  top -.->|"eMMC image over rpiboot (J8)"| cm5
```

| Node | Runs | Storage | Status |
|---|---|---|---|
| CM5 | NixOS image `cm5-mainboard`: rov_firmware service (manafish-firmware), go2rtc, dnsmasq, sshd, avahi | eMMC, 16 GB or more; any CM5 with eMMC (7.2) | image **[done]** (Phase 3); boot on the CM5 IO Board **[done]** (spike, 2026-11-14); on the board **[bring-up]** (B4) |
| RP2354A (MCU) | Mainboard UF2 from a `firmware-vX.Y.Z-mb.N` release | 2 MB in-package flash | board target, release workflow and releases `firmware-v1.0.4-mb.1` and `-mb.2` **[done]**; bundled in the image **[done]** (Phase 3); flashed from the CM5 (hardware BOOTSEL, 8.4) **[done]** (Phase 4), on the board **[bring-up]** (B7) |
| ESCs | AM32 2.21.1 (`AM32_SKYSTARS_AM60_V2_F421`, manafishrov/esc-firmware `v2.21.1`), flashed through the MCU | ESC flash | **[upstream]** |
| Workstation | Nix with flakes and `extra-platforms = aarch64-linux`, qemu-aarch64 binfmt (F flag), uv, `~/usbboot`. rpiboot is not installed: it runs through `nix shell nixpkgs#rpiboot` (7.3). The `rpi-eeprom` submodule of `~/usbboot`, which the EEPROM update needs, is not initialised yet (7.3) | | **[done]** (Phase 0.1) |
| GitHub Actions | CI and the release builds | 7-day image artifacts, release assets | CI workflows **[done]** (Phase 1); MCU release workflow **[done]** (Phase 2); app CI, app and software release workflows **[done]**, no app or software release yet |
| Surface | The app from `app/`: AppImage or deb on Linux x86_64, NSIS installer on Windows x64, from `app-v*` releases | | port **[done]**; against a board **[bring-up]** |

## 7.2 Building the NixOS image

| Item | Fact | Status |
|---|---|---|
| Build | From `software/`: `nix build --accept-flake-config .#sdImage` → `result/sd-image/*.img.zst` | **[upstream]** |
| Configuration | `nixosConfigurations.cm5-mainboard` = nixos-raspberrypi `raspberry-pi-5.base` (same BCM2712) + `sd-image` + impermanence; `packages.sdImage`/`default` point at it. Flakes are enabled on the device. `pi3-imx477` is gone | **[done]** (Phase 3) |
| File name | `result/sd-image/manafish-cm5-mainboard-<rev>.img.zst`. The sd-image builder names the file after `image.baseName`, which nixos-raspberrypi sets to `nixos-image-rpi5-kernel`; `software/flake.nix` overrides it with `mkForce`. `<rev>` is the monorepo `shortRev` (`<rev>-dirty` for a dirty tree), so any commit (also under `hardware/`) renames the image | **[done]** (Phase 3) |
| Platform | aarch64-linux only (no cross build); on x86_64 it builds under qemu binfmt, or on the ARM CI runner | **[upstream]** |
| Caches | nix-community and nixos-raspberrypi cachix from the flake `nixConfig`; nixos-raspberrypi pinned to `1b9ac7d`. Don't bump the pin before its cachix has the aarch64 builds | **[upstream]** |
| Inputs | Flakes see only git-tracked files: `git add` new files and a changed `flake.lock` first. `firmwareSource = ./..` puts only `software/` on the device | **[upstream]** |
| Gates | `nix fmt -- --ci .`, `nix flake check`, `nix build --accept-flake-config --dry-run .#sdImage` | **[upstream]** |
| Boot | Pi 5 generational `kernel` bootloader: config.txt, kernels, initrds and device trees on the FAT firmware partition (1024 MB), mounted at `/boot/firmware`. The firmware picks the device tree itself; on a CM5 with eMMC its default is `bcm2712-rpi-cm5-cm5io.dtb`, on the IO Board and on the mainboard (no HAT EEPROM) | **[done]**; on the IO Board **[done]** (spike, 2026-11-14); a generation deployed with `nixos-rebuild` boots after a power cycle **[done]** (IO Board, 2026-11-14/15, 7.8) |
| Spike | One day on the CM5 IO Board; checks 1-4 (boot and SSH, config.txt and serial console, cameras, software H.264) were the gate; they passed, so NixOS stays. All eight passed with image 591fafc plus the PiSP fix (8.11). The IO Board had one camera, so check 3 found camera 1 only and check 5 measured one stream; check 7 used 7 power cuts instead of 20 (owner's decision). Results in config.txt below, 7.3, 7.4, 7.8 and 8.11. On the spike's supply (type and cable not confirmed; the CM5 recorded no USB-PD contract) the CM5 logged undervoltage in every boot, with EXT5V down to 4.58 V under camera load. A supply change by the owner stopped early Ethernet link flaps but not the undervoltage. Supply comparison afterwards (2026-11-14/15): the earlier supply idled at EXT5V 4.73 V and the kernel logged 17 "Undervoltage detected" events in that boot; a replacement idled at 5.03 V and held 4.87-4.90 V under a 30 s 4-core load, with `get_throttled` 0x0 and no undervoltage event. The same load took the SoC from 50 to 74 °C in 26 s without a heatsink, so cooling matters for B14. These numbers set the `soc.ext5v` limits of `tools board-check` (7.10) | **[done]** (2026-11-14); supply comparison **[done]** (2026-11-14/15) |

### CM5 variants

One image for every CM5 with eMMC (owner, 2026-11-13; ADR-26). Nothing in `software/nix`
depends on wireless, the RAM size or the eMMC size.

| CM5 | Supported | Note |
|---|---|---|
| eMMC 16 GB or more | yes | `grow-persistent` grows `/persistent` to the end of the eMMC on first boot |
| 2, 4, 8 or 16 GB RAM | yes | tmpfs `/` is capped at 512 MB |
| with or without wireless | yes | `disable-wifi` and `disable-bt` stay: the firmware loads the `-pi5` variants, which only disable the SDIO and Bluetooth nodes; on a CM5 without wireless they have nothing to disable |
| CM5 Lite (no eMMC) | no | the mainboard has no SD card slot |

The owner's unit: CM5 without wireless, 4 GB RAM, 16 GB eMMC. It passed the spike **[done]**
(2026-11-14) and is the only variant tested so far.

### config.txt

Generated by nixos-raspberrypi from `software/nix`. Print it from `software/` with
`nix eval --raw .#nixosConfigurations.cm5-mainboard.config.hardware.raspberry-pi.config-generated`.
Rendering traps at the pinned rev: `false` renders as `key=`, so values are 0/1; extra-config
is appended after the `[cm5]` section, so board.nix starts it with `[all]`; `dt-overlays` is
keyed by name, so the two imx477 lines live in extra-config. Generated after the upstream
v1.2.0 merge **[done]** (2026-11-28):

```
[all]
arm_64bit=1
arm_boost=1
avoid_warnings=1
camera_auto_detect=0
disable_fw_kms_setup=1
disable_overscan=1
display_auto_detect=0
enable_uart=0
force_eeprom_read=0
kernel=kernel.img
max_framebuffers=2
os_prefix=nixos/default/
dtparam=i2c_arm=on
dtparam=i2c_arm_baudrate=400000
dtoverlay=disable-bt
dtoverlay=
dtoverlay=disable-wifi
dtoverlay=
dtoverlay=pwm-2chan
dtoverlay=
dtoverlay=vc4-kms-v3d
dtoverlay=
dtoverlay=w1-gpio
dtoverlay=

[cm4]
otg_mode=1

[cm5]
dtoverlay=dwc2
dtparam=dr_mode=host
dtoverlay=

[all]
initramfs initrd followkernel

[all]
# PoE type detect TYP2/TYP3, active low
gpio=6,12=ip,pu
# RP2354A RUN and QSPI_SS: released, external pull-ups
gpio=24,25=ip,pn
# Camera 2 (J11) power enable
gpio=14=op,dh
# Camera 1 on CAM/DISP0 (J5), camera 2 on CAM/DISP1 (J11)
dtoverlay=imx477,cam0
dtoverlay=imx477
```

| Lines | Why | Set in |
|---|---|---|
| `camera_auto_detect=0`, `display_auto_detect=0` | The cameras are listed explicitly; there is no DSI display | board.nix |
| `force_eeprom_read=0` | No HAT EEPROM; GPIO0/1 are camera 2's I2C (i2c0) | board.nix |
| `enable_uart=0` | GPIO14/15 are camera 2's IO0/IO1, not UART0. The base sets 1 without `mkDefault`, so board.nix uses `mkForce` | board.nix |
| `dtparam=i2c_arm=on`, `i2c_arm_baudrate=400000` | I2C1 for the LTC4162, SHT45, WSEN-PADS and MS5837; the LTC4162 and WSEN-PADS allow at most 400 kHz | `i2c_arm` in sensors.nix; the rate in board.nix (`mkForce` over upstream's 1 MHz) |
| `dtoverlay=pwm-2chan` | Hardware PWM for custom actions on GPIO18/19 (RP1 pwm0 channels 2/3, not upstream's pwmchip0 channels 0/1). Both pins reach only the expansion header J9 (pins 18 and 7) | sensors.nix (upstream v1.2.0) |
| `dtoverlay=w1-gpio` | 1-Wire for custom actions on GPIO4, which reaches only J9 pin 20. No pull-up on the board: the sensor side needs its own 4.7 kΩ to 3V3 | sensors.nix (upstream v1.2.0) |
| `dtoverlay=disable-bt`, `disable-wifi` | Radios off; the firmware maps them to `disable-bt-pi5` and `disable-wifi-pi5` | networking.nix |
| `gpio=6,12=ip,pu` | PoE TYP2/TYP3 detect through optos, active low, no pull-ups on the board | board.nix |
| `gpio=24,25=ip,pn` | RP2354A RUN and QSPI_SS released as inputs without bias; the board has 4.7 kΩ and 10 kΩ pull-ups | board.nix |
| `gpio=14=op,dh` | Camera 2 power enable (J11 IO0). The imx477 overlay cannot switch it: in the CM5 device tree `cam1_reg` is an alias of `cam0_reg` (CAM_GPIO) | board.nix |
| `dtoverlay=imx477,cam0` | Camera 1 on CAM/DISP0 (J5) | board.nix |
| `dtoverlay=imx477` | Camera 2 on CAM/DISP1 (J11, i2c0 on GPIO0/1). The imx477 overlay has no `cam1` parameter | board.nix |
| `[cm5] dtoverlay=dwc2`, `dr_mode=host` | Base default. J8 gadget mode is not used | base |
| `kernel=`, `os_prefix=`, `initramfs` | Generational `kernel` bootloader | base |

Upstream's sensors.nix (v1.2.0) also asks for `dtparam=spi=on` and `core_freq_min=400`, and
turns analog audio off. board.nix drops both with `mkForce`: SPI0 would drive GPIO8 (CE0)
and GPIO11 (SCLK), the RP2354A's SWDIO and SWCLK (I6), so the image has no `/dev/spidev*`;
`core_freq_min` holds the Pi 3 VPU clock, while on the CM5 SPI and I2C sit in RP1 with their
own clock. `tests/test_board_nix.py` checks these overrides and the list of upstream
overlays.

On the CM5 IO Board, GPIO6, 12, 24 and 25 are free header pins, and GPIO14 (header TXD) is
driven high with nothing attached. Plug the cameras in only while the board is unpowered;
the HQ camera needs the 22-to-15-pin cable.

- Camera 1 goes on CAM/DISP 0 and needs no jumper. It is camera index 0 and stream `cam`.
- Camera 2 goes on CAM/DISP 1 and needs both jumpers on the IO Board's J6 (not the
  mainboard's battery connector J6). The silkscreen reads "Fit two jumpers for CAM/DISP 1"
  (CM5IO datasheet, section 5.3); the jumpers route header GPIO0/1 (i2c0) to the connector.
  Without them the second imx477 never answers.
- With a single HQ camera the second imx477 overlay finds no sensor.
- The IO Board keeps CAM/DISP 1 powered all the time, and GPIO14 is only header TXD there.
  So camera 2's GPIO14 power enable is first tested on the mainboard (B8).

The base sets `console=serial0,115200n8`. With `enable_uart=0` the Pi boot firmware rewrites it to the
debug UART, `console=ttyAMA10,115200n8`, and creates no `/dev/serial0` (unused). Spike
check 2 reads `/proc/cmdline` and `pinctrl get 6,12,14,15,24,25`. Expected: 6 and 12
`ip pu`, 14 `op dh`, 24 and 25 `ip pn`, and neither 14 nor 15 as `TXD0`/`RXD0`. Passed on
the IO Board **[done]** (spike, 2026-11-14); repeat on the mainboard at B5 and B8
**[bring-up]**.

## 7.3 Flashing the eMMC and the EEPROM

The owner runs every `sudo` step and every jumper. Write only to the new USB disk that
`lsblk -o NAME,SIZE,MODEL,TRAN,MOUNTPOINTS` shows after step 2, never to a workstation disk.

| Step | CM5 IO Board (dev) | Mainboard |
|---|---|---|
| 1. USB boot mode | Fit J2 pins 1-2 (`nRPIBOOT`, silkscreen "Fit jumper to disable eMMC Boot"). Cable the USB-C port J11 ("Power In / USB Device") to the workstation; J11 also powers the board, so use a powered hub if the port can't | Power the board normally (J8 has no VBUS); fit J7 pins 9-10 (`nRPIBOOT`) |
| 2. Expose the eMMC | `nix shell nixpkgs#rpiboot -c sh -c 'r=$(command -v rpiboot); sudo "$r" -d "${r%/bin/rpiboot}/share/rpiboot/mass-storage-gadget64"'`. Works in fish and zsh; rpiboot is not installed, and a bare `sudo "$(command -v rpiboot)"` runs an empty command. The gadget comes with the nixpkgs package, so flashing needs no usbboot clone | Same, over J8 |
| 3. Write | `lsblk -o NAME,SIZE,MODEL,TRAN,MOUNTPOINTS`. On a re-flash the desktop may mount `FIRMWARE` or `NIXOS_SD`; if so, `sudo umount /dev/sdX1 /dev/sdX2`. Then `zstd -dc <image>.img.zst \| sudo dd of=/dev/sdX bs=4M conv=fsync` | Same; or, once a `software-v*` release exists, the app's "Flash eMMC" page writes the signed image to that disk (on Windows after the Raspberry Pi rpiboot installer's mass-storage-gadget64 option) |
| 4. Boot | Unplug J11, remove the J2 jumper, then connect a 5 V/5 A USB-C supply to J11 | Remove the jumper, power-cycle with the magnet |
| Status | **[done]** (spike, 2026-11-14) | **[bring-up]** (B3); if rpiboot over J8 fails, flash on the IO Board |

EEPROM (bootloader config), first on the IO Board **[planned: Phase 3 spike]** (the steps below;
the rehearsal's jumpers and pass criteria in
[BRINGUP.md](https://github.com/Tropaion/Manafish_Mainboard/blob/main/BRINGUP.md), section 5),
then on the board **[bring-up]** (B3). recovery5's EEPROM image, its `recovery.bin` and
`rpi-eeprom-config` come from the `rpi-eeprom` submodule of `~/usbboot`, which is not
initialised yet.

1. Once, without sudo, with internet: `git -C ~/usbboot submodule update --init --depth 1`.
2. Edit `~/usbboot/recovery5/boot.conf` (settings below), then run
   `cd ~/usbboot/recovery5 && ./update-pieeprom.sh`. The script uses relative paths, so it must
   run from `recovery5`.
3. Put the board into USB boot mode (step 1 above), then run
   `nix shell nixpkgs#rpiboot -c sh -c 'sudo "$(command -v rpiboot)" -d ~/usbboot/recovery5'`.
4. EEPROM write protect must be open: on the IO Board J2 pins 3-4 (`EEPROM_nWP`), on the
   mainboard J7 pins 11-12.

Spike check 1 records `vcgencmd bootloader_version`. Updating the EEPROM before the first boot
of the image is optional; if check 1 fails, update it first. The owner's unit booted the image
with bootloader 2026/05/11 and no update.

| Setting | Why |
|---|---|
| `PSU_MAX_CURRENT=5000` | The CM5 is not powered over USB-C, so it cannot detect the supply |
| `POWER_OFF_ON_HALT=1` | `poweroff` drops CM5 3.3 V, so the MCU and GP14 go off too (6.7) |
| `BOOT_UART=0` | No bootloader output on the UART |

## 7.4 File system on the CM5

The root is tmpfs so that the hard power cut of the magnet switch cannot corrupt it
**[upstream]** ([impermanence.nix](https://github.com/Tropaion/Manafish_Mainboard/blob/main/software/nix/impermanence.nix)).

| Path | Storage | Survives reboot |
|---|---|---|
| `/` (also `/etc`) | tmpfs, 512 MB | no; `systemctl edit` overrides are lost |
| `/persistent` | ext4, label `NIXOS_SD`; `grow-persistent` grows it once on first boot | yes |
| `/nix`, `/boot` | bind mounts from `/persistent` | yes |
| `/home/pi` | persisted directory, mode 0700 | yes |
| `/var/log`, `/var/lib/{nixos,systemd,NetworkManager,iwd}` | persisted directories | yes |
| `/etc/machine-id`, `/etc/ssh/ssh_host_ed25519_key{,.pub}` | persisted files | yes |
| `/persistent/manafish-update` | root-only (0700) copy of a staged update while `manafish-update-install` runs, then deleted (7.7) | only after a cut mid-install; the next install deletes it |
| `/run/manafish-update/` | tmpfs; written only by `manafish-update`: `error` (the reason of a failed unit), `rebooting` (the action, right before the reboot) and `generations.json` (rollback target, at boot and after each failed unit); read by the service | no |

The Pi 5 base boots with the generational kernel loader and keeps the firmware files in
`/boot/firmware`; the `/boot` bind still works (comment in impermanence.nix **[done]**).
Power-cut tests: 7 cuts in the spike **[done]** (2026-11-14; 4 during boot, 3 while running),
50 cuts including a config save **[bring-up]** (B15). In the spike every boot replayed the ext4
journal (`systemd-fsck`: "recovering journal", then clean). No ext4 or FAT errors, no failed units,
and the bundled firmware files and `config.json` kept their checksums. `/boot/firmware` is an
automount that unmounts after 60 s idle, so a cut rarely finds the FAT partition mounted.

| Path in `/home/pi` | Written by | Content | Status |
|---|---|---|---|
| `firmware/` | `manafish-setup` | Copy of the `software/` store path, replaced when the `.nix-source` marker differs | **[upstream]** |
| `firmware/src/rov_firmware/config.json` | the service | `RovConfig` (mode 0600). Kept across image updates; also read by the camera wrapper and `manafish-network` | **[upstream]** |
| `mcu-firmware/` | `manafish-setup` | One `mainboard-v<ver>.uf2`, now `mainboard-v1.0.4-mb.2.uf2`. Other `mainboard-v*.uf2` files are deleted. The service looks for `mainboard-v*.uf2` and flashes it at first boot or on a version mismatch (6.2); before Phase 4 it looked for `pico2-v*.uf2` and never flashed by itself | **[done]** (Phase 3); prefix `mainboard` **[done]** (Phase 4) |
| `esc-firmware/esc-v<ver>.bin` | `manafish-setup` | AM32 binary | **[upstream]** |
| `.local/share/manafish/update/` | the service | Staging of a tether update: `closure.zst`, `closure.zst.minisig`, `request.json` (version and store path) and `request-id` (the attempt, for a service restart). Deleted on every failure and after an install (7.7) | **[done]** |

## 7.5 Services and ports

| Unit | Order | Port | Notes | Status |
|---|---|---|---|---|
| `grow-persistent` | first boot, before setup and firmware | | stamp `/persistent/.partition-expanded` | **[upstream]** |
| `manafish-setup` | oneshot, before `go2rtc` and `manafish-firmware` | | Copies source, UF2 and AM32 bin; restores `config.json`. Re-copies the UF2 and AM32 bin whenever their content differs, and runs `sync` before the source marker and at the end (8.3) | **[upstream]**; content check and `sync` **[done]** (Phase 3) |
| `manafish-network` | oneshot, after NetworkManager | | nmcli static IP from `config.json` `ipAddress`, default 10.10.10.10/24; writes the dnsmasq range | **[upstream]** |
| `dnsmasq` | after `manafish-network` | DHCP on eth0 | Authoritative; range .150-.200 (or .50-.100 when the ROV address is in .150-.200); no router or DNS option except for Android clients | **[upstream]** |
| `go2rtc` | after `manafish-setup`, user `pi` | 1984 (API), 8555 (WebRTC), 8554 (RTSP, the app's object detection) | Stream `cam` = camera 1, `cam2` = camera 2; each camera encodes only while watched. It runs `manafish-camerad`, which also takes full-resolution photos for the firmware on `/run/manafish-camera/photo-<camera>.sock` (`photo-1.sock` for `cam`, `photo-2.sock` for `cam2`). `CPUWeight=50` (board.nix, 8.11) | **[upstream]**; `cam2` and CPU shares **[done]** (Phase 3); photos and RTSP **[upstream]** (v1.2.0), on the board **[bring-up]** (B8) |
| `manafish-firmware` | after setup, network and go2rtc; `Restart=always`, 5 s; user `pi`, in `/home/pi/firmware` | 9000 (WebSocket, config `websocketPort`), 9001 (photo outbox over HTTP, `photo.py`), 9002 (update upload over HTTP, `software_update.py`) | Nix Python env, not uv. `CPUWeight=200` (board.nix) | **[upstream]**; `CPUWeight` **[done]** (Phase 3); 9002 **[done]** |
| `manafish-update-install`, `manafish-update-rollback` | oneshot, started only by the service (polkit: `pi`, verb `start`, these two units); never restarted by a switch; install after `manafish-update-gc` | | Root; `manafish-update install` or `rollback` (7.7); phase as status text (`NotifyAccess=all`); `TimeoutStartSec` 1 h | **[done]**; on a device **[bring-up]** |
| `manafish-update-info` | oneshot at boot, before `manafish-firmware` | | Root; `manafish-update info` writes `/run/manafish-update/generations.json` | **[done]**; on a device **[bring-up]** |
| `manafish-update-gc` | oneshot after `multi-user.target` | | Root; `nix-store --gc` at `Nice=19` and idle I/O, frees the generations an install deleted before its reboot | **[done]**; on a device **[bring-up]** |
| `sshd` | | 22 | Password login, user `pi`, password `manafish` | **[upstream]** |
| `avahi` | | mDNS on eth0 | Host name `manafish` | **[upstream]** |

The firewall is off **[upstream]**.

## 7.6 Network

**Warning:** never connect a board running a Manafish image to a LAN. It uses static
10.10.10.10 and runs an authoritative DHCP server on eth0. Use a direct cable (for example a
USB-Ethernet adapter on the workstation); the CM5 then has no internet. The app connects to
10.10.10.10:9000. Measured link **[bring-up]** (B4, board-check `eth0.link`), PoE and iperf3
**[bring-up]** (B9, B16; error counters in `eth0.errors`). At B9 and B16 the PoE injector or
switch connects only the board and the workstation.

## 7.7 Bundled MCU firmware and the release flow

The MCU UF2 is never built in Nix (the Pico SDK is fetched over the network and its version
is enforced). The software flake fetches it as a GitHub release asset.

```mermaid
sequenceDiagram
  participant Own as Owner
  participant GA as GitHub Actions
  participant Rel as GitHub release
  participant Fl as software flake
  participant Dev as CM5
  Own->>GA: push one tag firmware-vX.Y.Z-mb.N
  GA->>GA: check X.Y.Z against version.h, make build-mainboard
  GA->>Rel: publish mainboard-vX.Y.Z-mb.N.uf2 and BMI270 license
  Own->>Fl: point mcu-firmware at the release URL, nix flake lock, git add
  Fl->>Dev: new image, manafish-setup copies the UF2 to mcu-firmware
  Dev->>Dev: service flashes it on mismatch in the first 60 s, see 6.2
```

| Item | Rule | Status |
|---|---|---|
| MCU tag | `firmware-vX.Y.Z-mb.N`; X.Y.Z from the `MCU_FIRMWARE_VERSION_*` macros in `firmware/src/version.h` (now 1.0.4; the first release is `firmware-v1.0.4-mb.1`). Never `-rc`: `version.py` and the flake reject `X.Y.Z-rc.N-mb.N` | scheme in CLAUDE.md **[done]** (owner-approved) |
| Release workflow | `firmware-release.yml` on `firmware-v*`: version check against `version.h`, no `-rc`, `-DMANAFISH_RELEASE_VERSION=X.Y.Z-mb.N`, memory check, assets `mainboard-vX.Y.Z-mb.N.uf2` with the third-party notices (`NOTICE.md`, BMI270, Pico SDK, pico_printf, TinyUSB and pio-dshot licenses), published, `prerelease: false` (ADR-24), `make_latest: false` (the latest release is the newest stable app release) | **[done]** |
| Flake input | One `mcu-firmware` input: `https://github.com/Tropaion/Manafish_Mainboard/releases/download/firmware-v1.0.4-mb.2/mainboard-v1.0.4-mb.2.uf2`. The pico/pico2 inputs from manafishrov are gone | **[done]** (Phase 3) |
| Version from the lock | `releaseVersionFromLock` accepts `/download/v…/` (AM32) and `/download/firmware-v…/`: `.*/download/(firmware-)?(v[^/]+)/.*` with `elemAt matched 1` (`head` would return the first group). It reads the tracked `flake.lock` | **[done]** (Phase 3) |
| New MCU tag into the image | Change the `mcu-firmware` URL in `software/flake.nix`, run `nix flake lock` from `software/`, `git add software/flake.nix software/flake.lock`. The next image bundles `mainboard-vX.Y.Z-mb.N.uf2` | **[done]** (CLAUDE.md) |
| Software tag | `software-v<pyproject version>-mb.N`, for example `software-v1.2.0-mb.1` or `software-v1.2.0-rc.3-mb.1`; never write `-mb` into `pyproject.toml`. A trailing `-mb.N` alone is stable; `-rc.3-mb.1` is a prerelease | scheme in CLAUDE.md **[done]** |
| Software release workflow | `software-release.yml` on `software-v*`: `software/scripts/check-release-tag.sh` checks the tag against `pyproject.toml` and its N against `software/src/rov_firmware/mainboard_release` ( set it to N in the commit you tag; a new pyproject version starts again at 1), builds `.#sdImage` on `ubuntu-26.04-arm`, then the system toplevel (already built) and exports its closure. It publishes `cm5-mainboard-<v>.img.zst`, `cm5-mainboard-<v>.closure.zst`, `.sha256` (both files) and the manifest `cm5-mainboard-<v>.json` (upstream's generator with this repo's release URLs), each with a minisign `.minisig` from the secret `SOFTWARE_SIGNING_KEY`. One job builds, signs (one `nix shell` for minisign) and creates the release with generated notes from the previous `software-v*` tag. Never latest (`--latest=false`) | **[done]**; no release yet; public key from the owner pending |
| System closure asset | `nix-store --export $(nix-store -qR <toplevel>)` through `zstd -T0 -15 --long=27` (one file, sorted topologically; the device imports it offline; the 2^27 window is zstd's default decoder limit, so the device's `zstd -dc` needs no flag). Fails unless the toplevel's markers read `cm5-mainboard` and `<v>`, and unless the archive is under 2 GiB like the image. Manifest artifact `kind: "system-closure"`, `format: "nix-export-zstd"`, plus `storePath` (the toplevel) and `closureSize` (`nix path-info -S`); older apps ignore the extra fields. The job also fails unless line 2 of `software/nix/update-signing.pub` equals the public key | **[done]**; first real run pending (zstd time on the arm runner, archive size, runner disk) |
| App tag and workflow | `app-v<tauri.conf.json version>-mb.N`, for example `app-v1.1.0-mb.1`. `app-release.yml` builds with `tauri build --config` set to version `X.Y.Z-mb.N` and `MANAFISH_RELEASE_VERSION` for `version.rs` (the source keeps upstream's version): Linux deb (updater compiled out) and AppImage with upstream's WebRTC WebKitGTK, Windows NSIS only (MSI rejects `-mb.N`), `latest.json` signed with `TAURI_SIGNING_PRIVATE_KEY` (and `_PASSWORD`). The assemble job writes `latest.json` and creates the release with generated notes from the previous `app-v*` tag. A stable release becomes the repo's latest, which the updater endpoint `releases/latest/download/latest.json` follows; firmware and software releases never are | **[done]**; no release yet; updater key from the owner pending |
| Versions on the device | `firmwareVersion` stays upstream's pyproject version (1.2.0). The status reading `rov.deviceInfo` adds `imageVersion` = `<pyproject version>-mb.<N>` from `mainboard_release` (`image_version.py`; null without a valid file, absent on older images). The app's firmware card shows it and compares full `-mb.N` versions; without it, upstream versions only | **[done]**; on a built image **[bring-up]** |
| Tag hygiene | Ask first; confirm version and notes; push one tag (`git push origin <tag>`), never `--tags`; never fetch upstream tags (their `v*` tags trigger release workflows) | **[done]** (CLAUDE.md) |
| Storage | GitHub release assets in this repo; no S3. Only `software-v*` assets carry minisign signatures, checked by the app against `SIGNING_PUBLIC_KEY` in `app/src-tauri/src/constants.rs`; the ROV checks the closure again against `software/nix/update-signing.pub` | rule in CLAUDE.md **[done]**; first release `firmware-v1.0.4-mb.1` published **[done]** |

### Releases onto a ROV over the tether

The app's firmware card (desktop) installs the newest stable `software-v*` release on a
connected ROV and rolls it back (sequence and rules: [Runtime View](06-Runtime-View) 6.8).
The ROV has no internet: the app downloads, the ROV only receives. Images flashed before
this feature report no `rov.softwareUpdate` reading; the card then asks for one eMMC flash
(the SD card page) first.

| Item | Rule | Status |
|---|---|---|
| Trust | The app checks the signed manifest and the closure (size, sha256, minisign) like an image. The ROV trusts nothing it receives: the root unit checks the minisign signature against the key built into the image (`update-signing.pub`), the trusted comment must name `cm5-mainboard-<v>.closure.zst`, the request's store path must come out of the archive, and the imported toplevel's markers must read `cm5-mainboard` and `<v>`. `nix-store --import` checks no signatures; the minisign signature is the trust anchor | **[done]** |
| Transfer | One HTTP `PUT /update` on TCP 9002: the archive as body (exact Content-Length, at most 2 GiB), headers `X-Manafish-Version`, `-Store-Path`, `-Sha256`, `-Closure-Size`, `-Request-Id` (32 random hex from the app) and `-Signature` (the `.minisig`, base64). Refusals 400/409/413/507 with a plain-text reason, 202 when the install unit is queued; Cancel closes the connection and is offered only until the last chunk is in the request body. Rollback: WebSocket `rollbackSoftwareUpdate` {`requestId`}; refused while another update runs with an error toast. Status back as the reading `rov.softwareUpdate` (`active`, `phase` idle, receiving, verifying, importing, installing, rebooting or failed, `requestId`, `error`); `deviceInfo.previousImageVersion`, `rollbackAvailable` and `systemPath` (realpath of `/run/booted-system`, read once at service start, null if missing). The app judges an install by `systemPath` = the uploaded store path, a rollback by a changed `systemPath` (and `imageVersion` = `previousImageVersion` when that was known) | **[done]** |
| Paths | Staging `/home/pi/.local/share/manafish/update` (on `/persistent`), root copy `/persistent/manafish-update`, unit results `/run/manafish-update/` (7.4) | **[done]** |
| Install | `switch-to-configuration boot`, then reboot; the service restarts with the new store path, so `manafish-setup` re-copies the source and keeps `config.json` | **[done]**; on a device **[bring-up]** |
| Generations kept | After an install: the new generation and the one that booted; the others are deleted before the reboot and their store paths go in `manafish-update-gc` after it. Old generations' boot entries on the FAT partition go at the next `switch-to-configuration` | **[done]** |
| Rollback | Highest generation below the booted one, then `switch-to-configuration boot` and reboot. Rolling back to an image older than this feature ends tether updates until the next eMMC flash | **[done]**; on a device **[bring-up]** |
| Known limit | A generation that does not boot has no automatic fallback: boot an older generation by hand (`os_prefix=nixos/<N>-default/` in `config.txt` on the FIRMWARE partition, as the nixos-raspberrypi loader documents; this needs the eMMC over rpiboot: hull open, J7 jumper) or reflash over rpiboot (11.2). The next tether install or rollback counts from the generation that booted | owner decision |

## 7.8 Dev loops

| Loop | How | Status |
|---|---|---|
| Python on the device | `rsync -rlt --delete --exclude __pycache__ --exclude "*.egg-info" --exclude config.json software/src/ pi@10.10.10.10:firmware/src/`, then restart the service with `ssh -t pi@10.10.10.10 'sudo systemctl restart manafish-firmware; journalctl -fu manafish-firmware'`. Never overwrite the device config. New Python dependencies need an image rebuild; so does a change that needs a matching Nix change (for example the per-camera photo sockets: synced onto an older image, photos fail). The next new image replaces the synced tree | documented in CLAUDE.md **[done]** |
| App work without hardware | `uv run tools` → "Run Mock Websocket Server Locally" | **[upstream]** |
| App | From `app/`: `nix shell nixpkgs#bun -c bun run tauri dev`; never a plain `bun install` (its `prepare` script installs lefthook hooks into the monorepo). Gates in CLAUDE.md | **[upstream]** loop; rules **[done]** |
| MCU by hand on the device | `sudo systemctl stop manafish-firmware`, wait 35 s, then `tools mcu-reset` (10 ms RUN pulse) or `tools mcu-recover [UF2]` (hardware BOOTSEL, then `picotool load -v -x` of the given or bundled image). Both refuse earlier and while the ESC recovery journal is set (8.4). Without arguments `tools` shows the menu; the image's `tools` script passes its arguments on | **[done]** (Phase 4); on the board **[bring-up]** (B7) |
| Release onto a ROV | The app's firmware card (desktop, ROV connected): "Install over tether" for the newest stable `software-v*` release, "Roll back" to the previous generation (7.7, 6.8). Only signed release closures; for unreleased commits use `update-rov.sh` below. Both make system generations, but the in-app install and rollback count from the booted system (`/run/booted-system`) while `update-rov.sh` switches live without a reboot: reboot the ROV after `update-rov.sh` before an in-app install or rollback, or the install deletes the switched generation and the rollback steps back past it | **[done]**; on a device **[bring-up]** |
| NixOS change without reflashing | `software/scripts/update-rov.sh [--rev REV \| --rollback]` (run it, don't source it). It deploys a commit, default `HEAD`, through `git+file://<repo>?dir=software&rev=<rev>#cm5-mainboard`, and refuses a dirty `software/` tree unless `--rev` is given. It runs the software flake's pinned `nixos-rebuild-ng` (`nix shell --inputs-from`, not the registry) with `--no-reexec --target-host pi@10.10.10.10 --sudo --ask-sudo-password`, so it builds on the workstation (aarch64 through binfmt). It pings and tests ssh first, then asks before switching: if `manafish-firmware` changes it restarts, the MCU is reset and ESC power goes off. `--rollback` switches back to the previous generation. The device keeps `config.json`. The command underneath: `nix shell nixpkgs#nixos-rebuild-ng -c nixos-rebuild switch --flake <url> --target-host pi@10.10.10.10 --sudo --ask-sudo-password` | flakes and `trusted-users` on the device **[done]**; the loop itself **[done]** (spike check 8, 2026-11-14). Generation 3, built from the clean rev 087329c through such a URL, deployed with `nixos-rebuild-ng switch --target-host`: it boots after a power cycle (generational bootloader), `config.json` was kept, the service PATH has `vcgencmd` (`get_throttled` read and logged) and the `tools` script passes `"$@"` (`tools mcu-reset --help` works) **[done]** (IO Board, 2026-11-14/15). `update-rov.sh` and its `--rollback` not yet run on a device **[bring-up]** |
| MCU firmware | `cd firmware && nix develop`, `make test`, `make build-pico2`; `make build-mainboard`, and `flash-mainboard` without `-f` (expects BOOTSEL already) | **[upstream]** / **[done]** |
| MCU bench scripts | `scp firmware/scripts/control_smoke.py firmware/scripts/mainboard_bringup.py pi@10.10.10.10:`, then on the CM5 `python3 <script> --port /dev/manafish-mcu --execute …` with the service stopped (the system Python 3.13 has pyserial 3.5); not in the image. Commands and pass criteria in `BRINGUP.md` (3.2) | **[done]** (Phase 5); on the board **[bring-up]** (B7, B11) |
| Board check | Read-only bring-up check with the service stopped: `sudo systemctl stop manafish-firmware`, `tools board-check [--json]`, `sudo systemctl start manafish-firmware`; ids, criteria and exit codes in [BRINGUP.md](https://github.com/Tropaion/Manafish_Mainboard/blob/main/BRINGUP.md) 3.1 | **[done]** (Phase 5); on the board **[bring-up]** (B4-B10, B14-B16) |

## 7.9 CI workflows

Upstream's own workflows and pre-commit files were removed on import **[done]**, except
`app/.github`, which stays inert (GitHub runs only the root workflows; the app workflows reuse
its scripts). The root
workflows below were added in Phase 1 **[done]**; they run only after an owner-approved push,
and their first runs were green **[done]**. Run the gates in CLAUDE.md by hand
before every commit anyway.

| File | Trigger | Runs | Status |
|---|---|---|---|
| [firmware-ci.yml](https://github.com/Tropaion/Manafish_Mainboard/blob/main/.github/workflows/firmware-ci.yml) | push or PR to `main` touching `firmware/**` or the file; manual | `ubuntu-26.04`, LLVM 19 (`clang-format-19`, `clang-tidy-19`), in `firmware/`: `make test`, `format-check`, `lint-check` (mainboard compile DB), `build-pico`, `build-pico2`, `build-mainboard` | **[done]** |
| [software-ci.yml](https://github.com/Tropaion/Manafish_Mainboard/blob/main/.github/workflows/software-ci.yml) | push or PR to `main` touching `software/**`, `firmware/src/control/**`, `app/src-tauri/src/constants.rs` (`test_update_signing_key.py` compares it with `update-signing.pub`) or the file; manual | Job `python`: `uv sync`, `ruff check --no-fix`, `ruff format --check`, `ty check`, pytest with `PICO_CONTROLLER_SOURCE` (the differential test runs). Job `nix`: `nix fmt -- --ci .`, `nix flake check`, `nix build --accept-flake-config --dry-run .#sdImage`, dependency sync must be a no-op | **[done]** |
| [software-image.yml](https://github.com/Tropaion/Manafish_Mainboard/blob/main/.github/workflows/software-image.yml) | push to `main` touching `software/flake.nix`, `software/flake.lock`, `software/nix/**` or the file; manual | Builds `.#sdImage` on `ubuntu-26.04-arm` (ADR-23), uploads artifact `sd-image` for 7 days. Builds the CM5 image `cm5-mainboard` from the first push of the Phase 3 change on | **[done]** |
| [firmware-release.yml](https://github.com/Tropaion/Manafish_Mainboard/blob/main/.github/workflows/firmware-release.yml) | tag `firmware-v*` | See 7.7 | **[done]** |
| [app-ci.yml](https://github.com/Tropaion/Manafish_Mainboard/blob/main/.github/workflows/app-ci.yml) | push to `main` touching `app/**` or the file; manual | Upstream's desktop checks without macOS and mobile: release identity scripts, `bun run fmt:check`, `lint`, `test`, `build`; `cargo fmt --check`, `clippy -D warnings`, `cargo test` | **[done]**, not run yet |
| [app-release.yml](https://github.com/Tropaion/Manafish_Mainboard/blob/main/.github/workflows/app-release.yml) | tag `app-v*`; manual (test build `X.Y.Z-mb.0`, no release) | See 7.7 | **[done]**, not run yet |
| [software-release.yml](https://github.com/Tropaion/Manafish_Mainboard/blob/main/.github/workflows/software-release.yml) | tag `software-v*` | See 7.7 (image, system closure, manifest, signatures, key checks) | **[done]**, not run yet |
| [actionlint.yaml](https://github.com/Tropaion/Manafish_Mainboard/blob/main/.github/actionlint.yaml) | | Adds the `ubuntu-26.04` and `ubuntu-26.04-arm` labels for actionlint | **[done]** |
| [.pre-commit-config.yaml](https://github.com/Tropaion/Manafish_Mainboard/blob/main/.pre-commit-config.yaml) | commit hook | ruff check (with `--fix`), ruff format and ty through `uv run` in `software/`; clang-format v19.1.7 for `firmware/` without `third_party` and `tests/unity` | **[done]** |

Renovate stays off. Pushes go only to `main`, after owner approval; there are no PRs.

## 7.10 Board bring-up

[BRINGUP.md](https://github.com/Tropaion/Manafish_Mainboard/blob/main/BRINGUP.md) at the repo
root is the procedure for each new board **[done]** (Phase 5): bench rules, equipment per step,
the tools, steps B0 to B16 with pass criteria, the items still open on the CM5 IO Board, and a
record sheet to copy per board. Running it is **[bring-up]** (Phase 6).

| Tool | Where | Use | Status |
|---|---|---|---|
| `tools board-check [--json]` | in the image (`software/src/tools/board_check.py`) | Read-only check of everything the CM5 can see (system, I2C1 parts, PoE type, GPIO lines, MCU on USB, charger, cameras, SoC, eth0, services), run with the service stopped; check ids, criteria, thresholds and exit codes in [BRINGUP.md](https://github.com/Tropaion/Manafish_Mainboard/blob/main/BRINGUP.md) 3.1. Used at B4-B10, B14-B16 | **[done]** (Phase 5); on the board **[bring-up]** |
| `control_smoke.py`, `mainboard_bringup.py` | copied to the CM5 with `scp` (7.8) | MCU smoke test (features 0x3f, 500 Hz, IMU healthy) at B7; ESC power timing at B11; IMU axes at B13 | **[done]**; on the board **[bring-up]** |
| `tools mcu-reset`, `tools mcu-recover` | in the image | RUN pulse and hardware BOOTSEL flash at B7 (8.4) | **[done]** (Phase 4); on the board **[bring-up]** (B7) |
