"""Mainboard: the pi side of the in-app CM5 software update (software_update.py).

Nothing here starts a unit or touches /nix: systemctl is a recorded fake, and
the staging and run directories live in tmp_path. The ESC power steps run on
an event loop in a background thread, as they do behind the upload server.
"""

import asyncio
import base64
from email.message import Message
import hashlib
import http.client
import io
import json
from pathlib import Path
import socket
import subprocess
import threading
from types import SimpleNamespace
from typing import cast

import pytest

from rov_firmware import software_update as su
from rov_firmware.esc_power import EscPowerController
from rov_firmware.models.config import ThrusterTest
from rov_firmware.models.system import SoftwareUpdatePhase
from rov_firmware.models.toast import ToastContent, ToastVariant
from rov_firmware.serial import SerialManager
from rov_firmware.websocket.handler import handle_message
from rov_firmware.websocket.receive import software_update as receive_update
from rov_firmware.websocket.send.status import build_status_update
from rov_firmware.websocket.server import websocket_message_adapter


ARCHIVE = b"nix-export-zstd archive " * 1000
SIGNATURE = b"untrusted comment: signature\nRUQ...\ntrusted comment: t\nabc\n"
REQUEST_ID = "ab" * 16
OTHER_ID = "cd" * 16
STORE_PATH = "/nix/store/" + "a" * 32 + "-nixos-system-manafish-25.11"
VERSION = "1.2.0-mb.2"
INSTALL = su.INSTALL_UNIT
ROLLBACK = su.ROLLBACK_UNIT
# handle_message passes it only to ESC firmware updates.
NO_SERIAL = cast(SerialManager, None)


class FakeSystemctl:
    """Records `systemctl start`; answers `systemctl show` from units."""

    def __init__(self) -> None:
        self.starts: list[str] = []
        self.shows = 0
        self.returncode = 0
        self.units: dict[str, dict[str, str]] = {}

    def set(self, unit: str, active: str, result="success", text="", job="") -> None:
        self.units[unit] = {
            "ActiveState": active,
            "Result": result,
            "StatusText": text,
            "Job": job,
        }

    def __call__(self, command: list[str]) -> subprocess.CompletedProcess[str]:
        unit = command[-1]
        if command[1] == "show":
            self.shows += 1
            status = self.units.get(unit, {"ActiveState": "inactive", "Job": ""})
            out = "".join(f"{key}={value}\n" for key, value in status.items())
            return subprocess.CompletedProcess(command, 0, out, "")
        self.starts.append(unit)
        if self.returncode == 0:
            # Queued: the unit reads inactive until its job runs.
            self.set(unit, "inactive", job="42")
        return subprocess.CompletedProcess(command, self.returncode, "", "denied")


class FakeEscPower:
    def __init__(self, state, *, turns_off: bool = True, meanwhile=None) -> None:
        self.state = state
        self.turns_off = turns_off
        self.meanwhile = meanwhile
        self.calls: list[str] = []
        self.off = False
        self.reading = "on"

    async def request_off(self, *, notify: bool = True) -> bool:
        self.calls.append(f"off notify={notify}")
        return True

    async def wait_until_off(self) -> bool:
        self.calls.append("wait")
        if self.meanwhile is not None:
            self.meanwhile(self.state)
        self.off = self.turns_off
        return self.turns_off


class Body(io.BytesIO):
    """The request body; remembers whether ESC power was off at the first read."""

    def __init__(self, data: bytes, esc_power: FakeEscPower | None = None) -> None:
        super().__init__(data)
        self.esc_power = esc_power
        self.off_at_first_read: bool | None = None

    def readinto(self, buffer) -> int:
        if self.off_at_first_read is None and self.esc_power is not None:
            self.off_at_first_read = self.esc_power.off
        return super().readinto(buffer)


class StalledBody(io.BytesIO):
    def readinto(self, _buffer) -> int:
        raise TimeoutError


def headers(body: bytes = ARCHIVE, /, **changes: str | None) -> Message:
    fields: dict[str, str | None] = {
        "Content-Length": str(len(body)),
        "X-Manafish-Version": VERSION,
        "X-Manafish-Store-Path": STORE_PATH,
        "X-Manafish-Sha256": hashlib.sha256(body).hexdigest(),
        "X-Manafish-Closure-Size": "1000",
        "X-Manafish-Request-Id": REQUEST_ID,
        "X-Manafish-Signature": base64.b64encode(SIGNATURE).decode(),
    }
    fields.update(changes)
    message = Message()
    for name, value in fields.items():
        if value is not None:
            message[name] = value
    return message


@pytest.fixture
def loop():
    loop = asyncio.new_event_loop()
    thread = threading.Thread(target=loop.run_forever, daemon=True)
    thread.start()
    yield loop
    loop.call_soon_threadsafe(loop.stop)
    thread.join(timeout=5)
    loop.close()


@pytest.fixture
def env(rov_state, tmp_path, loop):
    systemctl = FakeSystemctl()
    run_directory = tmp_path / "run"
    run_directory.mkdir()
    updater = su.SoftwareUpdater(
        rov_state,
        loop,
        staging=tmp_path / "update",
        run_directory=run_directory,
        persistent=tmp_path,
        run_command=systemctl,
    )
    rov_state.software_updater = updater
    rov_state.esc_power = FakeEscPower(rov_state)
    return SimpleNamespace(
        state=rov_state,
        updater=updater,
        loop=loop,
        systemctl=systemctl,
        run=run_directory,
        staging=tmp_path / "update",
    )


def upload(env, stream=None, **changes: str | None):
    return env.updater.receive(headers(**changes), stream or Body(ARCHIVE))


def rollback(env, request_id: str = REQUEST_ID) -> str | None:
    future = asyncio.run_coroutine_threadsafe(
        env.updater.rollback(request_id), env.loop
    )
    return future.result(timeout=5)


def on_loop(env, coroutine):
    return asyncio.run_coroutine_threadsafe(coroutine, env.loop).result(timeout=5)


def write_generations(env, available=True, version: object = "1.2.0-mb.1") -> None:
    (env.run / "generations.json").write_text(
        json.dumps({"rollbackAvailable": available, "previousImageVersion": version})
    )


def staged(env) -> list[str]:
    return sorted(path.name for path in env.staging.iterdir())


def update(env) -> dict[str, object]:
    return env.state.software_update.model_dump(mode="json", by_alias=True)


def failed(error: str, request_id: str | None = REQUEST_ID) -> dict[str, object]:
    return {
        "active": False,
        "phase": "failed",
        "requestId": request_id,
        "error": error,
    }


# Upload.


def test_upload_switches_esc_power_off_first_then_stages_and_starts_install(env):
    env.staging.mkdir()
    (env.staging / "closure.zst").write_bytes(b"an earlier attempt")
    body = Body(ARCHIVE, env.state.esc_power)

    assert upload(env, stream=body) == (202, "")

    assert env.state.esc_power.calls == ["off notify=False", "wait"]
    assert body.off_at_first_read is True
    assert (env.staging / "closure.zst").read_bytes() == ARCHIVE
    assert (env.staging / "closure.zst.minisig").read_bytes() == SIGNATURE
    assert json.loads((env.staging / "request.json").read_text()) == {
        "version": VERSION,
        "storePath": STORE_PATH,
    }
    assert (env.staging / "request-id").read_text() == REQUEST_ID
    assert env.systemctl.starts == [INSTALL]
    assert update(env) == {
        "active": True,
        "phase": "verifying",
        "requestId": REQUEST_ID,
        "error": None,
    }


def test_update_blocks_esc_power_on_and_mcu_flash(env):
    assert not su.update_running(env.state)
    upload(env)

    assert su.update_running(env.state)
    assert EscPowerController(env.state).enable_blocker() == su.UPDATE_RUNNING


@pytest.mark.parametrize(
    ("changes", "status"),
    [
        ({"Content-Length": None}, 400),
        ({"Content-Length": "0"}, 400),
        ({"Content-Length": "-1"}, 400),
        ({"Content-Length": str(su.MAX_ARCHIVE_BYTES + 1)}, 413),
        ({"X-Manafish-Version": "1.2.0"}, 400),
        ({"X-Manafish-Version": "1.2.0-rc.1-mb.x"}, 400),
        ({"X-Manafish-Store-Path": "/nix/store/short-nixos-system-x"}, 400),
        ({"X-Manafish-Store-Path": STORE_PATH + "/bin"}, 400),
        ({"X-Manafish-Sha256": "xyz"}, 400),
        ({"X-Manafish-Closure-Size": "-1"}, 400),
        ({"X-Manafish-Request-Id": "AB" * 16}, 400),
        ({"X-Manafish-Request-Id": None}, 400),
        ({"X-Manafish-Signature": "not base64!"}, 400),
        ({"X-Manafish-Signature": ""}, 400),
        (
            {
                "X-Manafish-Signature": base64.b64encode(
                    b"x" * (su.MAX_SIGNATURE_BYTES + 1)
                ).decode()
            },
            400,
        ),
    ],
)
def test_bad_headers_are_refused_before_anything_else(env, changes, status):
    result = upload(env, **changes)

    assert result[0] == status
    assert env.state.software_update.phase == SoftwareUpdatePhase.IDLE
    assert env.state.esc_power.calls == []


def test_upper_case_sha256_is_accepted(env):
    assert upload(
        env, **{"X-Manafish-Sha256": hashlib.sha256(ARCHIVE).hexdigest().upper()}
    ) == (202, "")


def test_esc_power_that_stays_on_refuses_before_the_body(env):
    env.state.esc_power = FakeEscPower(env.state, turns_off=False)
    body = Body(ARCHIVE)

    result = upload(env, stream=body)

    reason = "ESC power did not switch off (it reads on)"
    assert result == (409, reason)
    assert body.tell() == 0
    assert update(env) == failed(reason)
    assert not su.update_running(env.state)
    assert env.systemctl.starts == []


@pytest.mark.parametrize(
    ("block", "reason"),
    [
        (
            lambda state: setattr(state, "esc_firmware_recovery_required", True),
            "ESC firmware recovery is pending",
        ),
        (
            lambda state: setattr(state.esc_firmware_update, "active", True),
            "an ESC firmware update is running",
        ),
        (
            lambda state: setattr(state.thrusters, "test_thruster", ThrusterTest(1)),
            "a thruster test is active",
        ),
        (lambda state: setattr(state, "mcu_flashing", True), "a firmware update"),
        (
            lambda state: setattr(state.system_status, "depth_hold", True),
            "depth hold is active",
        ),
    ],
)
def test_vehicle_operations_refuse_the_update(env, block, reason):
    block(env.state)

    status, message = upload(env)

    assert status == 409
    assert reason in message
    assert update(env) == failed(message)
    assert env.state.esc_power.calls == []


def test_mcu_flash_or_low_battery_power_off_refuses_install_and_rollback(env):
    # Held by an MCU flash through its ESC-off window and by the low-battery
    # power-off: a reboot then would cut either short.
    write_generations(env)
    assert on_loop(env, env.state.mcu_flash_lock.acquire())
    try:
        status, message = upload(env)
        rollback(env, OTHER_ID)
    finally:
        env.state.mcu_flash_lock.release()

    assert (status, message) == (409, su.MCU_FLASH_RUNNING_REASON)
    assert update(env) == failed(su.MCU_FLASH_RUNNING_REASON, OTHER_ID)
    assert env.state.esc_power.calls == []
    assert env.systemctl.starts == []


def test_pending_recovery_journal_refuses_the_update(env, tmp_path):
    (tmp_path / "esc-firmware-update.json").write_text("{}")

    status, message = upload(env)

    assert status == 409
    assert "ESC firmware recovery" in message


def test_operation_started_while_esc_power_switches_off_refuses(env):
    env.state.esc_power = FakeEscPower(
        env.state,
        meanwhile=lambda state: setattr(state.system_status, "depth_hold", True),
    )

    assert upload(env) == (409, "depth hold is active")
    assert env.systemctl.starts == []


@pytest.mark.parametrize("closure_size", [1000, 10 * len(ARCHIVE)])
def test_free_space_counts_archive_its_copy_or_closure_and_margin(
    env, monkeypatch, closure_size
):
    needed = len(ARCHIVE) + max(len(ARCHIVE), closure_size) + su.SPACE_MARGIN_BYTES
    usage = SimpleNamespace(free=needed - 1)
    monkeypatch.setattr(su.shutil, "disk_usage", lambda _path: usage)
    size = {"X-Manafish-Closure-Size": str(closure_size)}

    status, message = upload(env, **size)
    assert status == 507
    assert "free on the ROV" in message
    assert env.state.esc_power.calls == []

    usage.free = needed
    assert upload(env, **size) == (202, "")


def test_second_upload_while_an_update_runs_is_refused(env):
    upload(env)
    first = env.state.software_update

    result = upload(env, **{"X-Manafish-Request-Id": OTHER_ID})

    assert result == (409, su.UPDATE_RUNNING)
    assert env.state.software_update == first
    assert env.systemctl.starts == [INSTALL]


@pytest.mark.parametrize(
    ("stream", "status", "reason"),
    [
        (Body(ARCHIVE[:-1]), 400, su.UPLOAD_ENDED_EARLY),
        (StalledBody(), 400, su.UPLOAD_TIMED_OUT),
        (
            Body(b"x" * len(ARCHIVE)),
            400,
            "The archive's sha256 does not match the release",
        ),
    ],
)
def test_bad_upload_fails_and_drops_the_staged_files(env, stream, status, reason):
    assert upload(env, stream=stream) == (status, reason)

    assert update(env) == failed(reason)
    assert staged(env) == []
    assert env.systemctl.starts == []


def test_systemctl_failure_fails_the_update(env):
    env.systemctl.returncode = 1

    reason = f"{INSTALL} could not be started: denied"
    assert upload(env) == (500, reason)
    assert update(env) == failed(reason)


def test_failed_update_can_be_retried(env):
    env.state.mcu_flashing = True
    upload(env)
    env.state.mcu_flashing = False

    assert upload(env) == (202, "")
    assert env.state.software_update.error is None


# Units.


def started(env) -> None:
    assert upload(env) == (202, "")


def test_queued_unit_counts_as_running(env):
    started(env)

    env.updater.tick()

    assert env.state.software_update.phase == SoftwareUpdatePhase.VERIFYING
    assert env.state.software_update.active


def test_unit_status_text_is_mirrored(env):
    started(env)

    for phase in ("verifying", "importing", "installing", "rebooting"):
        env.systemctl.set(INSTALL, "activating", text=phase, job="42")
        env.updater.tick()
        assert env.state.software_update.phase == phase
        assert env.state.software_update.active


def start_rollback(env) -> None:
    write_generations(env)
    rollback(env)


@pytest.mark.parametrize(
    ("unit", "action", "start"),
    [(INSTALL, "install", started), (ROLLBACK, "rollback", start_rollback)],
)
def test_rebooting_unit_keeps_esc_power_off_until_the_reboot(env, unit, action, start):
    start(env)
    # What systemd shows once the oneshot exited 0: it forgot the unit and its
    # status text; the script's marker names the action that rebooted.
    (env.run / "rebooting").write_text(f"{action}\n")
    env.systemctl.set(unit, "inactive")

    env.updater.tick()
    shows = env.systemctl.shows
    env.updater.tick()

    assert update(env)["phase"] == "rebooting"
    assert su.update_running(env.state)
    # Nothing changes before the reboot: the poll stops.
    assert env.systemctl.shows == shows


@pytest.mark.parametrize(
    ("result", "text", "run_file", "error"),
    [
        (
            "exit-code",
            "importing",
            "The importing step failed: zstd\n",
            "The importing step failed: zstd",
        ),
        ("signal", "importing", None, "The update service stopped (signal)"),
        # A job that never ran (cancelled) leaves no reboot marker.
        ("success", "", None, "The update service stopped (success)"),
        # A marker of the other unit does not count.
        ("success", "", "rollback", "The update service stopped (success)"),
    ],
)
def test_stopped_unit_ends_the_update(env, result, text, run_file, error):
    started(env)
    write_generations(env, available=False, version=None)
    env.state.device_info.rollback_available = True
    if run_file is not None:
        name = "rebooting" if result == "success" else "error"
        (env.run / name).write_text(run_file)
    active = "inactive" if result == "success" else "failed"
    env.systemctl.set(INSTALL, active, result=result, text=text)

    env.updater.tick()

    assert update(env) == failed(error)
    assert not su.update_running(env.state)
    assert staged(env) == ["request-id"]
    # A failed install may have restored the old generation.
    assert env.state.device_info.rollback_available is False


@pytest.mark.parametrize(
    ("unit", "text", "phase"),
    [(INSTALL, "importing", "importing"), (ROLLBACK, "", "installing")],
)
def test_running_unit_is_adopted_after_a_service_restart(env, unit, text, phase):
    env.staging.mkdir()
    (env.staging / "request-id").write_text(REQUEST_ID)
    env.systemctl.set(unit, "activating", text=text, job="42")

    env.updater.adopt_running_unit()

    assert update(env) == {
        "active": True,
        "phase": phase,
        "requestId": REQUEST_ID,
        "error": None,
    }
    env.systemctl.set(unit, "activating", text="installing", job="42")
    env.updater.tick()
    assert update(env)["phase"] == "installing"


def test_stopped_units_are_not_adopted(env):
    env.systemctl.set(INSTALL, "failed", result="exit-code", text="importing")

    env.updater.adopt_running_unit()

    assert env.state.software_update.phase == SoftwareUpdatePhase.IDLE


# Rollback.


def test_rollback_switches_esc_power_off_and_starts_the_rollback_unit(env):
    write_generations(env)

    rollback(env)

    assert env.state.esc_power.calls == ["off notify=False", "wait"]
    assert env.systemctl.starts == [ROLLBACK]
    assert update(env) == {
        "active": True,
        "phase": "installing",
        "requestId": REQUEST_ID,
        "error": None,
    }
    assert env.state.device_info.previous_image_version == "1.2.0-mb.1"


def test_rollback_without_an_older_generation_is_refused(env):
    write_generations(env, available=False, version=None)

    rollback(env)

    assert update(env) == failed(su.NO_PREVIOUS_VERSION)
    assert env.state.esc_power.calls == []
    assert env.systemctl.starts == []


def test_rollback_is_refused_during_a_thruster_test(env):
    write_generations(env)
    env.state.thrusters.test_thruster = ThrusterTest(0)

    rollback(env)

    assert update(env) == failed("a thruster test is active")
    assert env.systemctl.starts == []


def test_rollback_leaves_a_running_update_alone(env):
    write_generations(env)
    started(env)
    first = env.state.software_update

    assert rollback(env, OTHER_ID) == su.UPDATE_RUNNING

    assert env.state.software_update == first
    assert env.systemctl.starts == [INSTALL]


def test_refused_rollback_is_toasted(env, monkeypatch):
    toasts: list[tuple[ToastVariant | None, ToastContent]] = []

    def record(**toast) -> None:
        toasts.append((toast["variant"], toast["content"]))

    monkeypatch.setattr(receive_update, "toast_content", record)
    write_generations(env)
    started(env)
    message = websocket_message_adapter.validate_python(
        {"type": "rollbackSoftwareUpdate", "payload": {"requestId": OTHER_ID}}
    )

    on_loop(env, handle_message(env.state, NO_SERIAL, message))
    env.state.software_updater = None
    on_loop(env, handle_message(env.state, NO_SERIAL, message))

    assert [(variant, content.description) for variant, content in toasts] == [
        (ToastVariant.ERROR, su.UPDATE_RUNNING),
        (ToastVariant.ERROR, "The software updater is not running."),
    ]
    assert env.systemctl.starts == [INSTALL]


@pytest.mark.parametrize(
    ("content", "available", "version"),
    [
        (
            {"rollbackAvailable": True, "previousImageVersion": "1.2.0-mb.1"},
            True,
            "1.2.0-mb.1",
        ),
        ({"rollbackAvailable": True, "previousImageVersion": "1.2.0"}, True, None),
        ({"rollbackAvailable": "yes", "previousImageVersion": 3}, False, None),
        ([], False, None),
        (None, False, None),
    ],
)
def test_generations_file_reaches_device_info(env, content, available, version):
    if content is not None:
        (env.run / "generations.json").write_text(json.dumps(content))

    env.updater.refresh_generation_info()

    device_info = build_status_update(env.state).payload.device_info
    assert device_info.rollback_available is available
    assert device_info.previous_image_version == version


# WebSocket and HTTP wiring.


def test_rollback_message_reaches_the_updater(env):
    write_generations(env)
    message = websocket_message_adapter.validate_python(
        {"type": "rollbackSoftwareUpdate", "payload": {"requestId": REQUEST_ID}}
    )

    future = asyncio.run_coroutine_threadsafe(
        handle_message(env.state, NO_SERIAL, message), env.loop
    )
    future.result(timeout=5)

    assert env.systemctl.starts == [ROLLBACK]
    with pytest.raises(ValueError, match="requestId"):
        websocket_message_adapter.validate_python(
            {"type": "rollbackSoftwareUpdate", "payload": {"requestId": "x"}}
        )


def test_status_reports_the_update_in_camel_case(env):
    upload(env)

    payload = build_status_update(env.state).payload.model_dump(
        mode="json", by_alias=True
    )

    assert payload["softwareUpdate"] == {
        "active": True,
        "phase": "verifying",
        "requestId": REQUEST_ID,
        "error": None,
    }
    assert payload["deviceInfo"]["previousImageVersion"] is None
    assert payload["deviceInfo"]["rollbackAvailable"] is False
    assert payload["deviceInfo"]["systemPath"] is None


class FakeLink:
    def __init__(self, target: str | None) -> None:
        self.target = target

    def resolve(self, *, strict: bool) -> Path:
        assert strict
        if self.target is None:
            raise FileNotFoundError
        return Path(self.target)


@pytest.mark.parametrize(
    ("target", "expected"),
    [
        (STORE_PATH, STORE_PATH),
        (None, None),
        ("/nix/store/" + "a" * 32 + "-source", None),
        ("/home/pi/elsewhere", None),
    ],
)
def test_booted_system_path(target, expected):
    assert su.booted_system_path(cast(Path, FakeLink(target))) == expected


def test_missing_booted_system_reads_none(tmp_path):
    assert su.booted_system_path(tmp_path / "booted-system") is None


@pytest.fixture
def server(env):
    upload_server = su.UpdateUploadServer(0, env.updater)
    thread = threading.Thread(target=upload_server.serve_forever, daemon=True)
    thread.start()
    yield upload_server
    upload_server.shutdown()
    upload_server.server_close()
    thread.join(timeout=5)


def put(server, path: str, body: bytes) -> tuple[int, str]:
    connection = http.client.HTTPConnection(
        "127.0.0.1", server.server_address[1], timeout=10
    )
    try:
        connection.request("PUT", path, body=body, headers=dict(headers(body).items()))
        response = connection.getresponse()
        return response.status, response.read().decode()
    finally:
        connection.close()


def test_http_upload(env, server):
    assert put(server, "/other", ARCHIVE)[0] == 404
    assert put(server, su.UPDATE_PATH, ARCHIVE) == (202, "")

    assert env.state.software_update.phase == SoftwareUpdatePhase.VERIFYING
    assert (env.staging / "closure.zst").read_bytes() == ARCHIVE


def test_refused_upload_reply_reaches_a_client_that_is_still_sending(
    env, server, monkeypatch
):
    monkeypatch.setattr(
        su.shutil, "disk_usage", lambda _path: SimpleNamespace(free=2**40)
    )
    env.state.system_status.depth_hold = True
    request = "".join(
        f"{name}: {value}\r\n"
        for name, value in headers(b"x" * su.MAX_ARCHIVE_BYTES).items()
    )

    with socket.create_connection(("127.0.0.1", server.server_address[1])) as client:
        client.settimeout(10)
        client.sendall(f"PUT /update HTTP/1.1\r\nHost: rov\r\n{request}\r\n".encode())
        client.sendall(b"x" * 4 * 1024 * 1024)
        reply = b""
        while chunk := client.recv(65536):
            reply += chunk

    assert reply.startswith(b"HTTP/1.0 409 ")
    assert reply.endswith(b"depth hold is active")


def test_staging_is_the_directory_the_root_script_reads():
    script = (
        Path(__file__).resolve().parents[1] / "nix" / "manafish-update.sh"
    ).read_text()

    assert f"staging=$root{su.STAGING}\n" in script
    assert f"run_dir=$root{su.RUN_DIRECTORY}\n" in script


@pytest.mark.parametrize("port_free", [True, False])
def test_start_update_transfer_always_creates_the_updater(
    rov_state, monkeypatch, port_free
):
    monkeypatch.setattr(su.SoftwareUpdater, "run_monitor", lambda _self: None)
    monkeypatch.setattr(su, "BOOTED_SYSTEM", FakeLink(STORE_PATH))
    if not port_free:

        def refuse(*_args, **_kwargs):
            msg = "Address already in use"
            raise OSError(msg)

        monkeypatch.setattr(su.UpdateUploadServer, "__init__", refuse)

    async def scenario():
        return su.start_update_transfer(rov_state, port=0)

    updater = asyncio.run(scenario())

    assert rov_state.software_updater is updater
    assert (updater.server is not None) is port_free
    # Read once at service start, whether or not uploads work.
    assert rov_state.device_info.system_path == STORE_PATH
    updater.close()
