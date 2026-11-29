"""Guard the mainboard's overrides of upstream's Raspberry Pi config.

board.nix is a local file, so a subtree pull never conflicts there; these
checks fail instead when upstream's modules change what config.txt claims.
"""

from pathlib import Path
import re


NIX = Path(__file__).resolve().parents[1] / "nix"


def test_board_overrides_upstream_header_ports():
    board = (NIX / "board.nix").read_text()

    # The LTC4162 and WSEN-PADS allow at most 400 kHz.
    assert "i2c_arm_baudrate.value = lib.mkForce 400000;" in board
    # SPI0 would drive GPIO8 and GPIO11, the RP2354A's SWDIO and SWCLK.
    assert "spi.enable = lib.mkForce false;" in board
    assert "core_freq_min.enable = lib.mkForce false;" in board
    # GPIO14/15 are camera 2's IO0/IO1, not UART0.
    assert "enable_uart.value = lib.mkForce 0;" in board


def test_upstream_header_overlays_are_the_checked_ones():
    """A new overlay from upstream may claim mainboard pins: check the netlist
    first, then add it here (pwm-2chan: GPIO18/19, w1-gpio: GPIO4, J9 only)."""
    sensors = (NIX / "sensors.nix").read_text()
    overlays = set(re.findall(r"([\w-]+) = \{\s*enable = true;\s*params", sensors))

    assert overlays == {"pwm-2chan", "w1-gpio"}
    assert "spi0" not in sensors
    assert "spi1" not in sensors


def test_each_camera_serves_photos_on_its_own_socket():
    """camerad replaces any socket file at its path, so the two camera
    processes need one socket each; photo.photo_socket() asks the same paths."""
    launcher = (NIX / "camera.nix").read_text()

    assert re.search(
        r'\n\s*set -- --photo-socket "/run/\$\{photoSocketDirectory\}/photo-\$\(\(CAMERA \+ 1\)\)\.sock" "\$@"\n',
        launcher,
    )


def test_only_pi_may_start_only_the_update_units():
    """Mainboard: the polkit rule and the key the update script trusts (wiki 6.8)."""
    update = (NIX / "update.nix").read_text()

    assert 'action.id == "org.freedesktop.systemd1.manage-units"' in update
    assert 'subject.user == "pi"' in update
    assert 'action.lookup("verb") == "start"' in update
    assert "MANAFISH_UPDATE_KEY=${./update-signing.pub}" in update
