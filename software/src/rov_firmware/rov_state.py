"""Central state management for the ROV firmware."""

import asyncio
from typing import TYPE_CHECKING


if TYPE_CHECKING:
    from .esc_power import EscPowerController
    from .pico_control import PicoControl
    from .software_update import SoftwareUpdater

from .constants import NUM_MOTORS
from .esc_recovery import recovery_journal_exists
from .models.battery import BatteryStatus
from .models.charger import ChargerStatus
from .models.config import RovConfig
from .models.esc_power import EscPowerTelemetry
from .models.hull import HullData
from .models.regulator import RegulatorData
from .models.sensors import ImuData, McuData, PressureData
from .models.soc import SocStatus
from .models.system import (
    DeviceInfo,
    EscFirmwareUpdate,
    SoftwareUpdate,
    SystemHealth,
    SystemStatus,
)
from .models.thruster import ThrusterData


class RovState:
    """Central state class for the ROV."""

    def __init__(self) -> None:
        """Initialize the ROV state."""
        self.rov_config: RovConfig = RovConfig.load()
        self.system_health: SystemHealth = SystemHealth()
        self.system_status: SystemStatus = SystemStatus()
        self.device_info: DeviceInfo = DeviceInfo()
        recovery_required = recovery_journal_exists()
        self.esc_firmware_update: EscFirmwareUpdate = EscFirmwareUpdate(
            recovery_required=recovery_required
        )
        self.imu: ImuData = ImuData()
        self.pressure: PressureData = PressureData()
        self.mcu_telemetry: McuData = McuData()
        self.regulator: RegulatorData = RegulatorData()
        self.thrusters: ThrusterData = ThrusterData()
        self.mcu_flashing: bool = False
        self.esc_firmware_recovery_required: bool = recovery_required
        self.esc_firmware_confirmation_deadline: float | None = None
        self.esc_firmware_confirmation_toasts: bool = False
        self.esc_firmware_confirmation_escs: tuple[int, ...] = tuple(range(NUM_MOTORS))
        self.config_ack_waiters: dict[str, asyncio.Future[None]] = {}
        self.connection_change_task: asyncio.Task[None] | None = None
        self.config_confirmation_tasks: set[asyncio.Task[None]] = set()
        self.mcu_flash_lock = asyncio.Lock()
        self.config_mutation_lock = asyncio.Lock()
        self.pico: PicoControl | None = None
        self.esc_power_telemetry: EscPowerTelemetry = EscPowerTelemetry()
        self.esc_power: EscPowerController | None = None
        # Board-side state (not RovStatus): replaced whole by HullSensors,
        # ChargerMonitor, LowBatteryMonitor and SocMonitor every cycle.
        self.hull: HullData = HullData()
        self.charger: ChargerStatus = ChargerStatus()
        self.battery: BatteryStatus = BatteryStatus()
        self.soc: SocStatus = SocStatus()
        # Mainboard: in-app CM5 software update; main.py starts the updater.
        self.software_update: SoftwareUpdate = SoftwareUpdate()
        self.software_updater: SoftwareUpdater | None = None

    async def set_desired_attitude(
        self, quaternion: tuple[float, float, float, float]
    ) -> None:
        """Await actual Pico apply of absolute body-to-world XYZW for custom actions."""
        if self.pico is None:
            msg = "Pico control is unavailable"
            raise ConnectionError(msg)
        await self.pico.set_desired_attitude(quaternion)

    async def set_desired_depth(self, depth: float) -> None:
        """Await actual Pico apply before changing the local target projection."""
        if self.pico is None:
            msg = "Pico control is unavailable"
            raise ConnectionError(msg)
        await self.pico.set_desired_depth(depth)
