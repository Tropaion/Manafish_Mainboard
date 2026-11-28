"""A missing MCU that may be flashed is retried; a live one is never reset.

Mainboard: the RP2354A is soldered, so it cannot be unplugged. Before the first
connection of a run any missing MCU qualifies (hardware BOOTSEL recovers one
that does not enumerate). After a connection only an MCU waiting in BOOTSEL
(2e8a:000f) qualifies: a USB loss must not reset a live MCU (wiki 6.2).
"""

import asyncio

import pytest

from rov_firmware import serial as serial_module
from rov_firmware.constants import (
    MCU_FIRST_BOOT_FLASH_ATTEMPTS,
    MCU_FIRST_BOOT_RETRY_LIMIT,
)
from rov_firmware.mcu_usb import BOOTSEL_PRODUCT, CDC_PRODUCT
from rov_firmware.serial import SerialManager
from rov_firmware.websocket.receive import mcu


# (connected before, MCU in BOOTSEL): the two cases in which a flash may run.
FLASHABLE = [
    pytest.param(False, False, id="never-connected"),
    pytest.param(True, True, id="bootsel-after-a-connection"),
]


def _missing_mcu(
    rov_state,
    monkeypatch,
    results: list[bool],
    *,
    connected: bool = False,
    bootsel: bool = True,
) -> list[int]:
    manager = SerialManager(rov_state)
    if connected:
        # As after a connection that was lost again.
        manager._connection_generation = 1

    async def no_port(*, log_missing: bool = True) -> None:
        del log_missing

    monkeypatch.setattr(manager, "_find_mcu_port", no_port)
    monkeypatch.setattr(
        serial_module,
        "rp_usb_products",
        lambda: {BOOTSEL_PRODUCT} if bootsel else {CDC_PRODUCT},
    )
    flashes: list[int] = []

    async def flash(_state, _board, *, show_toasts: bool) -> bool:
        assert show_toasts
        flashes.append(lookups)
        return results.pop(0)

    monkeypatch.setattr(mcu, "flash_mcu_firmware", flash)
    lookups = 0

    async def run() -> None:
        nonlocal lookups
        while lookups < 6 * MCU_FIRST_BOOT_RETRY_LIMIT:
            lookups += 1
            assert not await manager.initialize(notify=False)

    asyncio.run(run())
    return flashes


@pytest.mark.parametrize(("connected", "bootsel"), FLASHABLE)
def test_failed_first_boot_flash_is_retried_until_it_succeeds(
    rov_state, monkeypatch, connected, bootsel
):
    # udev may not have granted access to a fresh BOOTSEL device yet.
    flashes = _missing_mcu(
        rov_state, monkeypatch, [False, True], connected=connected, bootsel=bootsel
    )

    assert flashes == [MCU_FIRST_BOOT_RETRY_LIMIT, 2 * MCU_FIRST_BOOT_RETRY_LIMIT]


@pytest.mark.parametrize(("connected", "bootsel"), FLASHABLE)
def test_first_boot_flash_attempts_are_capped(
    rov_state, monkeypatch, connected, bootsel
):
    flashes = _missing_mcu(
        rov_state, monkeypatch, [False] * 10, connected=connected, bootsel=bootsel
    )

    assert len(flashes) == MCU_FIRST_BOOT_FLASH_ATTEMPTS


def test_live_mcu_is_not_flashed_after_a_connection(rov_state, monkeypatch):
    assert _missing_mcu(rov_state, monkeypatch, [], connected=True, bootsel=False) == []
