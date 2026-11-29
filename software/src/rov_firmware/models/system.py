"""System data models for the ROV firmware."""

from enum import StrEnum

from pydantic import BaseModel, Field

from ..constants import NUM_MOTORS
from ..image_version import IMAGE_VERSION
from .base import CamelCaseModel


class SystemHealth(CamelCaseModel):
    """Model for system health."""

    imu_healthy: bool = False
    pressure_sensor_healthy: bool = False
    mcu_healthy: bool = False


class DeviceInfo(CamelCaseModel):
    """Read-only firmware information reported by connected devices."""

    mcu_firmware_version: str = ""
    mcu_firmware_version_status: str = "querying"
    esc_firmware_versions: list[str | None] = Field(
        default_factory=lambda: [None] * NUM_MOTORS
    )
    esc_firmware_version_status: str = "discovering"
    # Mainboard: the exact image release (1.2.0-mb.1), None without a valid
    # mainboard_release file. firmware_version in the config stays upstream's.
    image_version: str | None = IMAGE_VERSION
    # Mainboard: the generation an in-app rollback would boot (software_update.py).
    previous_image_version: str | None = None
    rollback_available: bool = False
    # Mainboard: the store path of the booted system (/run/booted-system, read at
    # service start), None without one; the app judges an update or rollback by it.
    system_path: str | None = None


class EscFirmwareUpdateStage(StrEnum):
    """Observable stage of the most recent ESC firmware update."""

    IDLE = "idle"
    PREFLIGHT = "preflight"
    UPLOADING = "uploading"
    PROGRAMMING = "programming"
    AWAITING_TELEMETRY = "awaitingTelemetry"
    SUCCEEDED = "succeeded"
    UNCONFIRMED = "unconfirmed"
    VERSION_MISMATCH = "versionMismatch"
    FAILED = "failed"


class EscFirmwareUpdate(CamelCaseModel):
    """Live ESC firmware update state exposed to the desktop app."""

    active: bool = False
    stage: EscFirmwareUpdateStage = EscFirmwareUpdateStage.IDLE
    progress: int = 0
    current_esc: int | None = None
    target_version: str | None = None
    error: str | None = None
    recovery_required: bool = False


class SoftwareUpdatePhase(StrEnum):
    """Mainboard: phase of the in-app CM5 software update (wiki 6.8)."""

    IDLE = "idle"
    RECEIVING = "receiving"
    VERIFYING = "verifying"
    IMPORTING = "importing"
    INSTALLING = "installing"
    REBOOTING = "rebooting"
    FAILED = "failed"


class SoftwareUpdate(CamelCaseModel):
    """Mainboard: in-app CM5 software update state (reading ``rov.softwareUpdate``).

    ``request_id`` is the id the app chose for the attempt (upload header or
    rollback payload), so the app tells its own attempt from another one.
    """

    active: bool = False
    phase: SoftwareUpdatePhase = SoftwareUpdatePhase.IDLE
    request_id: str | None = None
    error: str | None = None


class SoftwareRollbackRequest(CamelCaseModel):
    """Mainboard: payload of ``rollbackSoftwareUpdate``."""

    request_id: str = Field(pattern=r"^[0-9a-f]{32}$")


class SystemStatus(BaseModel):
    """Model for system status."""

    auto_stabilization: bool = False
    depth_hold: bool = False
    battery_percentage: float = 0
    thruster_control_ready: bool = False
    thruster_protocol_state: str = "disconnected"
    thruster_protocol_error: str | None = None
