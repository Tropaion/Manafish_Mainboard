"""Mainboard: in-app CM5 software update over the tether, with rollback (wiki 6.8).

The app downloads a signed system closure (``cm5-mainboard-<v>.closure.zst``)
from a ``software-v*`` release and uploads it in one ``PUT /update`` on
UPDATE_PORT, with the .minisig and the release fields in headers. This service
runs as ``pi`` and trusts nothing it receives: it switches ESC power off,
stages the files, checks size and sha256 and starts
``manafish-update-install.service`` (nix/update.nix). That root unit verifies
the signature with the key built into the image, imports the closure, makes it
the next boot generation and reboots; ``manafish-update-rollback.service``
boots the previous generation instead (websocket ``rollbackSoftwareUpdate``).
The units report their phase as systemd status text, which this service polls
into the ``rov.softwareUpdate`` reading; the app matches its attempt by the
request id it chose.

Uploads and the unit poll run on threads; every change to the update state
happens under one lock and replaces ``state.software_update`` whole, so the
status sender always reads a consistent snapshot.
"""

import asyncio
import base64
import binascii
from collections.abc import Callable, Coroutine
from contextlib import suppress
from dataclasses import dataclass
from email.message import Message
import hashlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from io import BufferedIOBase
import json
from pathlib import Path
import re
import shutil
import socket
import subprocess
import threading
import time
from typing import TYPE_CHECKING, cast, override

from .esc_recovery import mcu_reset_refusal
from .log import log_error, log_info, log_warn
from .models.system import SoftwareUpdate, SoftwareUpdatePhase
from .motor_safety import disruptive_motor_operation_blocker


if TYPE_CHECKING:
    from .rov_state import RovState


UPDATE_PORT = 9002
UPDATE_PATH = "/update"
INSTALL_UNIT = "manafish-update-install.service"
ROLLBACK_UNIT = "manafish-update-rollback.service"
# The script's action, which it writes to RUN_DIRECTORY/rebooting before the
# reboot: systemd forgets a oneshot that exited 0, status text included.
_UNIT_ACTIONS = {INSTALL_UNIT: "install", ROLLBACK_UNIT: "rollback"}
# The root script reads the staged files from the same path.
STAGING = Path("/home/pi/.local/share/manafish/update")
# Written only by the root script: the reason of a failed unit, the reboot
# marker and the rollback target (manafish-update info, at boot and after each
# failed unit).
RUN_DIRECTORY = Path("/run/manafish-update")
# /nix and /home/pi both live on this filesystem (impermanence.nix).
PERSISTENT_PATH = Path("/persistent")
# The system this boot runs, for deviceInfo.systemPath: the app compares it with
# the store path it uploaded, or with the one from before a rollback.
BOOTED_SYSTEM = Path("/run/booted-system")

MAX_ARCHIVE_BYTES = 2 * 1024**3
MAX_SIGNATURE_BYTES = 4096
# Room left after the staged archive plus the larger of its root-only copy
# and the unpacked closure (nix-store --import), which never coexist.
SPACE_MARGIN_BYTES = 512 * 1024**2
# Socket timeout of the upload connection, before the headers too.
UPLOAD_IDLE_TIMEOUT_S = 60.0
# request_off() retries BUSY for up to 10 s, wait_until_off() takes up to 10 s.
POWER_OFF_TIMEOUT_S = 60.0
# How long a refused upload may keep sending, so its client reads the reply.
LINGER_S = 2.0
POLL_S = 1.0
CHUNK_BYTES = 1024 * 1024

ARCHIVE_NAME = "closure.zst"
SIGNATURE_NAME = "closure.zst.minisig"
REQUEST_NAME = "request.json"
# The request id of the running unit, for a service restart.
REQUEST_ID_NAME = "request-id"

VERSION_PATTERN = re.compile(r"\d+\.\d+\.\d+(-rc\.\d+)?-mb\.\d+")
STORE_PATH_PATTERN = re.compile(r"/nix/store/[0-9a-z]{32}-nixos-system-[^/]+")
REQUEST_ID_PATTERN = re.compile(r"[0-9a-f]{32}")
_SHA256_PATTERN = re.compile(r"[0-9a-fA-F]{64}")
_DIGITS = re.compile(r"\d{1,12}")

UPLOAD_TIMED_OUT = "Upload timed out"
UPLOAD_ENDED_EARLY = "The upload ended early"
UPDATE_RUNNING = "A software update is running."
# Reads as "... is blocked because <reason>." (mcu.py).
UPDATE_RUNNING_REASON = "a software update is running"
MCU_FLASH_RUNNING_REASON = (
    "an MCU firmware update or the low-battery power-off is running"
)
NO_PREVIOUS_VERSION = "There is no previous software version on the ROV"

_IDLE_PHASES = (SoftwareUpdatePhase.IDLE, SoftwareUpdatePhase.FAILED)
# Phases the root script reports with systemd-notify --status.
_UNIT_PHASES = frozenset(
    {
        SoftwareUpdatePhase.VERIFYING,
        SoftwareUpdatePhase.IMPORTING,
        SoftwareUpdatePhase.INSTALLING,
        SoftwareUpdatePhase.REBOOTING,
    }
)
_RUNNING_UNIT_STATES = frozenset({"activating", "active", "deactivating", "reloading"})

type CommandRunner = Callable[[list[str]], subprocess.CompletedProcess[str]]


def update_running(state: "RovState") -> bool:
    """From the start of an update to its end or the reboot.

    ESC power on (esc_power.py) and an MCU flash (mcu.py) stay refused.
    """
    return state.software_update.active


def operation_blocker(state: "RovState") -> str | None:
    """Why the vehicle must not reboot into another system now, or None."""
    if state.esc_firmware_recovery_required or mcu_reset_refusal() is not None:
        return "ESC firmware recovery is pending; retry the ESC firmware update first"
    if state.esc_firmware_update.active:
        return "an ESC firmware update is running"
    # An MCU flash holds it through its ESC-off window, the low-battery
    # power-off to the end (esc_power.py _update_blocker).
    if state.mcu_flash_lock.locked():
        return MCU_FLASH_RUNNING_REASON
    return disruptive_motor_operation_blocker(state)


def booted_system_path(link: Path | None = None) -> str | None:
    """The store path of the booted system, or None without a valid one."""
    try:
        target = str((link or BOOTED_SYSTEM).resolve(strict=True))
    except OSError:
        return None
    return target if STORE_PATH_PATTERN.fullmatch(target) else None


class UploadRefusedError(Exception):
    """An upload answered with an HTTP error status and a plain-text reason."""

    def __init__(self, status: int, reason: str) -> None:
        """Keep the status and the reason for the reply."""
        super().__init__(reason)
        self.status = status
        self.reason = reason


@dataclass(frozen=True)
class UploadRequest:
    """The release fields of one upload, from its headers."""

    size: int
    version: str
    store_path: str
    sha256: str
    closure_size: int
    request_id: str
    signature: bytes


def _header(headers: Message, name: str, pattern: re.Pattern[str]) -> str:
    value = (headers.get(name) or "").strip()
    if pattern.fullmatch(value) is None:
        raise UploadRefusedError(400, f"Invalid {name} header")
    return value


def parse_upload(headers: Message) -> UploadRequest:
    """Check the headers of ``PUT /update``; raises UploadRefusedError."""
    size = int(_header(headers, "Content-Length", _DIGITS))
    if size == 0:
        raise UploadRefusedError(400, "Invalid Content-Length header")
    if size > MAX_ARCHIVE_BYTES:
        msg = f"The archive must be at most {MAX_ARCHIVE_BYTES // 1024**3} GiB"
        raise UploadRefusedError(413, msg)
    try:
        signature = base64.b64decode(
            headers.get("X-Manafish-Signature") or "", validate=True
        )
    except (binascii.Error, ValueError):
        signature = b""
    if not 0 < len(signature) <= MAX_SIGNATURE_BYTES:
        raise UploadRefusedError(400, "Invalid X-Manafish-Signature header")
    return UploadRequest(
        size=size,
        version=_header(headers, "X-Manafish-Version", VERSION_PATTERN),
        store_path=_header(headers, "X-Manafish-Store-Path", STORE_PATH_PATTERN),
        sha256=_header(headers, "X-Manafish-Sha256", _SHA256_PATTERN).lower(),
        closure_size=int(_header(headers, "X-Manafish-Closure-Size", _DIGITS)),
        request_id=_header(headers, "X-Manafish-Request-Id", REQUEST_ID_PATTERN),
        signature=signature,
    )


def _run(command: list[str]) -> subprocess.CompletedProcess[str]:
    return subprocess.run(  # noqa: S603
        command, capture_output=True, text=True, check=False, timeout=30
    )


def _unit_running(status: dict[str, str]) -> bool:
    # A queued start job reads inactive until the unit starts.
    return bool(status.get("Job")) or status.get("ActiveState") in _RUNNING_UNIT_STATES


def _unit_phase(status: dict[str, str]) -> SoftwareUpdatePhase | None:
    text = status.get("StatusText", "")
    return SoftwareUpdatePhase(text) if text in _UNIT_PHASES else None


class SoftwareUpdater:
    """The update state of one ROV: upload, rollback and the root units."""

    def __init__(  # noqa: PLR0913 - paths and seams for the tests
        self,
        state: "RovState",
        loop: asyncio.AbstractEventLoop,
        *,
        staging: Path = STAGING,
        run_directory: Path = RUN_DIRECTORY,
        persistent: Path = PERSISTENT_PATH,
        run_command: CommandRunner = _run,
    ) -> None:
        """Create the updater; nothing touches the disk until an update starts."""
        self._state = state
        self._loop = loop
        self.staging = staging
        self._run_directory = run_directory
        self._persistent = persistent
        self._run_command = run_command
        self._lock = threading.Lock()
        # The unit the poll follows, set once systemctl has queued it.
        self._unit: str | None = None
        self._stop = threading.Event()
        self.server: UpdateUploadServer | None = None

    # State; callers hold self._lock.

    def _publish(
        self,
        phase: SoftwareUpdatePhase,
        request_id: str | None,
        error: str | None = None,
    ) -> None:
        self._state.software_update = SoftwareUpdate(
            active=phase not in _IDLE_PHASES,
            phase=phase,
            request_id=request_id,
            error=error,
        )

    def _begin(self, request_id: str, phase: SoftwareUpdatePhase) -> bool:
        """Claim the update for one attempt; False while another one runs."""
        if update_running(self._state):
            return False
        self._publish(phase, request_id)
        return True

    def _end_attempt(self, error: str) -> None:
        self._unit = None
        self._publish(
            SoftwareUpdatePhase.FAILED, self._state.software_update.request_id, error
        )
        log_error(f"Software update failed: {error}")

    def _set_phase(self, phase: SoftwareUpdatePhase) -> None:
        update = self._state.software_update
        if update.phase != phase:
            self._publish(phase, update.request_id)
            log_info(f"Software update: {phase}")

    # Shared steps.

    async def _power_off_checked(self) -> str | None:
        """Check the blockers, switch ESC power off and check them again."""
        reason = operation_blocker(self._state)
        esc_power = self._state.esc_power
        if reason is None and esc_power is not None:
            _ = await esc_power.request_off(notify=False)
            if not await esc_power.wait_until_off():
                reason = f"ESC power did not switch off (it reads {esc_power.reading})"
        # The operator may have started something meanwhile.
        return reason or operation_blocker(self._state)

    def _start_unit(self, unit: str, phase: SoftwareUpdatePhase) -> str | None:
        """Queue a root unit and follow it (worker thread); a reason on failure."""
        with suppress(OSError):
            self.staging.mkdir(parents=True, exist_ok=True)
            request_id = self._state.software_update.request_id or ""
            (self.staging / REQUEST_ID_NAME).write_text(request_id, "utf-8")
        log_info(f"Software update: starting {unit}")
        try:
            result = self._run_command(["systemctl", "start", "--no-block", unit])
        except (OSError, subprocess.SubprocessError) as error:
            return f"{unit} could not be started: {error}"
        if result.returncode != 0:
            failure = (result.stderr or result.stdout).strip()
            return f"{unit} could not be started: {failure or result.returncode}"
        with self._lock:
            self._unit = unit
            self._set_phase(phase)
        return None

    def _clear_staging(self) -> None:
        for name in (ARCHIVE_NAME, SIGNATURE_NAME, REQUEST_NAME):
            with suppress(OSError):
                (self.staging / name).unlink(missing_ok=True)

    def refresh_generation_info(self) -> None:
        """Copy the root script's generations.json into deviceInfo."""
        try:
            info = json.loads(
                (self._run_directory / "generations.json").read_text("utf-8")
            )
        except (OSError, ValueError):
            info = {}
        if not isinstance(info, dict):
            info = {}
        info = cast(dict[str, object], info)
        version = info.get("previousImageVersion")
        device_info = self._state.device_info
        device_info.rollback_available = info.get("rollbackAvailable") is True
        device_info.previous_image_version = (
            version
            if isinstance(version, str) and VERSION_PATTERN.fullmatch(version)
            else None
        )

    # Rollback (websocket, event loop).

    async def rollback(self, request_id: str) -> str | None:
        """Boot the previous generation: the same checks as an install.

        Returns the reason when another update runs; the reading then still
        reports that one, so the caller tells the app. Every later refusal
        is reported in the reading under ``request_id``.
        """
        with self._lock:
            claimed = self._begin(request_id, SoftwareUpdatePhase.INSTALLING)
        if not claimed:
            log_warn(f"Software rollback refused: {UPDATE_RUNNING}")
            return UPDATE_RUNNING
        try:
            await asyncio.to_thread(self.refresh_generation_info)
            reason = (
                await self._power_off_checked()
                if self._state.device_info.rollback_available
                else NO_PREVIOUS_VERSION
            )
            if reason is None:
                reason = await asyncio.to_thread(
                    self._start_unit, ROLLBACK_UNIT, SoftwareUpdatePhase.INSTALLING
                )
        except Exception as error:  # the attempt must end
            reason = f"The rollback failed: {error}"
        if reason is not None:
            with self._lock:
                self._end_attempt(reason)
        return None

    # Upload (HTTP thread).

    def receive(self, headers: Message, body: BufferedIOBase) -> tuple[int, str]:
        """Handle one ``PUT /update``: check, stage, start the install unit."""
        try:
            request = parse_upload(headers)
        except UploadRefusedError as refusal:
            return refusal.status, refusal.reason
        with self._lock:
            claimed = self._begin(request.request_id, SoftwareUpdatePhase.RECEIVING)
        if not claimed:
            return 409, UPDATE_RUNNING
        try:
            self._receive_claimed(request, body)
        except UploadRefusedError as refusal:
            status, reason = refusal.status, refusal.reason
        except Exception as error:  # the attempt must end
            status, reason = 500, f"The update failed: {error}"
        else:
            return 202, ""
        self._clear_staging()
        with self._lock:
            self._end_attempt(reason)
        return status, reason

    def _receive_claimed(self, request: UploadRequest, body: BufferedIOBase) -> None:
        self._check_space(request)
        reason = self._on_loop(self._power_off_checked())
        if reason is not None:
            raise UploadRefusedError(409, reason)
        log_info(f"Software update {request.version}: receiving")
        self._stream(request, body)
        try:
            (self.staging / SIGNATURE_NAME).write_bytes(request.signature)
            (self.staging / REQUEST_NAME).write_text(
                json.dumps(
                    {"version": request.version, "storePath": request.store_path}
                ),
                "utf-8",
            )
        except OSError as error:
            msg = f"The update could not be staged: {error}"
            raise UploadRefusedError(500, msg) from error
        reason = self._start_unit(INSTALL_UNIT, SoftwareUpdatePhase.VERIFYING)
        if reason is not None:
            raise UploadRefusedError(500, reason)

    def _check_space(self, request: UploadRequest) -> None:
        try:
            self.staging.mkdir(parents=True, exist_ok=True)
            self._clear_staging()
            free = shutil.disk_usage(self._persistent).free
        except OSError as error:
            msg = f"The update cannot be staged: {error}"
            raise UploadRefusedError(500, msg) from error
        needed = request.size + max(request.size, request.closure_size)
        needed += SPACE_MARGIN_BYTES
        if free < needed:
            msg = (
                f"Only {free // 1024**2} MB free on the ROV, the update needs "
                f"{needed // 1024**2} MB"
            )
            raise UploadRefusedError(507, msg)

    def _on_loop(self, coroutine: Coroutine[object, object, str | None]) -> str | None:
        future = asyncio.run_coroutine_threadsafe(coroutine, self._loop)
        try:
            return future.result(timeout=POWER_OFF_TIMEOUT_S)
        except TimeoutError:
            _ = future.cancel()
            return "ESC power did not switch off in time"

    def _stream(self, request: UploadRequest, body: BufferedIOBase) -> None:
        """Write the body to the staging directory with its sha256."""
        digest = hashlib.sha256()
        view = memoryview(bytearray(CHUNK_BYTES))
        remaining = request.size
        try:
            with (self.staging / ARCHIVE_NAME).open("wb") as file:
                while remaining:
                    count = body.readinto(view[: min(CHUNK_BYTES, remaining)])
                    if not count:
                        raise UploadRefusedError(400, UPLOAD_ENDED_EARLY)
                    _ = file.write(view[:count])
                    digest.update(view[:count])
                    remaining -= count
        except TimeoutError as error:
            raise UploadRefusedError(400, UPLOAD_TIMED_OUT) from error
        except OSError as error:
            raise UploadRefusedError(400, f"The upload failed: {error}") from error
        if digest.hexdigest() != request.sha256:
            raise UploadRefusedError(
                400, "The archive's sha256 does not match the release"
            )

    # Root units (poll thread).

    def _show(self, unit: str) -> dict[str, str] | None:
        try:
            result = self._run_command(
                [
                    "systemctl",
                    "show",
                    "-p",
                    "ActiveState,Result,StatusText,Job",
                    unit,
                ]
            )
        except (OSError, subprocess.SubprocessError) as error:
            log_warn(f"Software update: cannot query {unit}: {error}")
            return None
        if result.returncode != 0:
            return None
        return dict(
            line.split("=", 1) for line in result.stdout.splitlines() if "=" in line
        )

    def _read_run_file(self, name: str) -> str | None:
        try:
            text = (self._run_directory / name).read_text("utf-8").strip()
        except (OSError, UnicodeDecodeError):
            return None
        return text or None

    def tick(self) -> None:
        """Mirror the followed unit into the reading; end the attempt if it failed."""
        with self._lock:
            unit = self._unit
        if unit is None:
            return
        status = self._show(unit)
        if status is None:
            return
        phase = _unit_phase(status)
        running = _unit_running(status)
        succeeded = status.get("Result") == "success"
        rebooting = (
            not running
            and succeeded
            and self._read_run_file("rebooting") == _UNIT_ACTIONS[unit]
        )
        error = None if running or rebooting else self._read_run_file("error")
        with self._lock:
            if self._unit != unit:
                return
            if running and phase is not None:
                self._set_phase(phase)
            if running:
                return
            if rebooting:
                # The reboot follows; ESC power stays off until then.
                self._unit = None
                self._set_phase(SoftwareUpdatePhase.REBOOTING)
                return
            self._end_attempt(
                error or f"The update service stopped ({status.get('Result')})"
            )
        self._clear_staging()
        # A failed install may have restored the old generation.
        self.refresh_generation_info()

    def adopt_running_unit(self) -> None:
        """After a service restart, follow a unit that is still running."""
        for unit in (INSTALL_UNIT, ROLLBACK_UNIT):
            status = self._show(unit)
            if status is None or not _unit_running(status):
                continue
            try:
                request_id = (self.staging / REQUEST_ID_NAME).read_text("utf-8")
            except (OSError, UnicodeDecodeError):
                request_id = None
            if request_id is not None and not REQUEST_ID_PATTERN.fullmatch(request_id):
                request_id = None
            with self._lock:
                self._unit = unit
                first = (
                    SoftwareUpdatePhase.VERIFYING
                    if unit == INSTALL_UNIT
                    else SoftwareUpdatePhase.INSTALLING
                )
                self._publish(_unit_phase(status) or first, request_id)
            log_warn(f"Software update: following the running {unit}")
            return

    def run_monitor(self) -> None:
        """Read generations.json, adopt a running unit, then poll until close()."""
        self.refresh_generation_info()
        self.adopt_running_unit()
        while not self._stop.wait(POLL_S):
            try:
                self.tick()
            except Exception as error:
                log_error(f"Software update monitor failed: {error}")

    def close(self) -> None:
        """Stop polling and serving uploads."""
        self._stop.set()
        if self.server is not None:
            self.server.shutdown()
            self.server.server_close()


class UpdateUploadHandler(BaseHTTPRequestHandler):
    """``PUT /update``: the archive as body, the release fields as headers."""

    # Applied in setup(), before the request line is read, so a client that
    # never sends its headers cannot hold a thread.
    timeout = UPLOAD_IDLE_TIMEOUT_S

    def do_PUT(self) -> None:
        """Receive one update."""
        if self.path == UPDATE_PATH:
            updater = cast(UpdateUploadServer, self.server).updater
            status, reason = updater.receive(self.headers, self.rfile)
        else:
            status, reason = 404, "Not found"
        body = reason.encode()
        with suppress(OSError):
            self.send_response(status)
            self.send_header("Content-Type", "text/plain; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Connection", "close")
            self.end_headers()
            _ = self.wfile.write(body)
            self.wfile.flush()
        self.close_connection = True
        if status >= 400:  # noqa: PLR2004
            self._linger()

    def _linger(self) -> None:
        """Discard what a refused upload still sends, so its client reads the reply.

        Closing a socket with unread data resets the connection, which drops a
        reply the client has not read yet.
        """
        deadline = time.monotonic() + LINGER_S
        with suppress(OSError):
            self.connection.shutdown(socket.SHUT_WR)
            self.connection.settimeout(LINGER_S)
            while time.monotonic() < deadline and self.connection.recv(CHUNK_BYTES):
                pass

    @override
    def log_message(self, format: str, *args: object) -> None:
        """Keep uploads out of the firmware log."""


class UpdateUploadServer(ThreadingHTTPServer):
    """The upload side channel of one updater."""

    daemon_threads = True

    def __init__(self, port: int, updater: SoftwareUpdater) -> None:
        """Bind on every interface; the app connects over the tether."""
        self.updater = updater
        super().__init__(("", port), UpdateUploadHandler)


def start_update_transfer(
    state: "RovState", port: int = UPDATE_PORT
) -> SoftwareUpdater:
    """Create the updater, poll the units and serve uploads on threads.

    Call it on the event loop. Without the upload server a rollback still works.
    It also reads the booted system once into deviceInfo.
    """
    state.device_info.system_path = booted_system_path()
    updater = SoftwareUpdater(state, asyncio.get_running_loop())
    state.software_updater = updater
    threading.Thread(
        target=updater.run_monitor, name="software_update_monitor", daemon=True
    ).start()
    try:
        updater.server = UpdateUploadServer(port, updater)
    except OSError as error:
        log_error(f"Software update uploads are unavailable: {error}")
        return updater
    threading.Thread(
        target=updater.server.serve_forever,
        name="software_update_upload",
        daemon=True,
    ).start()
    return updater
