"""Mainboard: the exact image release reported next to upstream's version."""

from pathlib import Path
import re
import shutil
import subprocess

import pytest

from rov_firmware.custom_actions import builtins
from rov_firmware.image_version import IMAGE_VERSION, MAINBOARD_RELEASE_PATH
from rov_firmware.models.config import CURRENT_FIRMWARE_VERSION, RovConfig
from rov_firmware.models.system import DeviceInfo
from rov_firmware.version import is_valid_semver
from rov_firmware.websocket.send import status
from tools import mock_websocket_server


SOFTWARE_DIR = Path(__file__).resolve().parents[1]
CHECK_SCRIPT = SOFTWARE_DIR / "scripts" / "check-release-tag.sh"


def test_tracked_file_names_this_source_release():
    # Plain digits and one newline, the N of the software-v<version>-mb.N tag.
    text = MAINBOARD_RELEASE_PATH.read_text(encoding="ascii")
    assert re.fullmatch(r"[1-9][0-9]*\n", text)
    expected = f"{CURRENT_FIRMWARE_VERSION}-mb.{int(text)}"
    assert expected == IMAGE_VERSION
    assert is_valid_semver(IMAGE_VERSION)


def test_firmware_version_stays_upstreams():
    config = RovConfig().model_dump(mode="json", by_alias=True)
    assert config["firmwareVersion"] == CURRENT_FIRMWARE_VERSION
    assert "-mb" not in CURRENT_FIRMWARE_VERSION
    assert "imageVersion" not in config


def test_status_and_capabilities_report_the_image_version(rov_state):
    rov_state.device_info = DeviceInfo()
    payload = status.build_status_update(rov_state).model_dump(by_alias=True)
    assert payload["payload"]["deviceInfo"]["imageVersion"] == IMAGE_VERSION
    readings = builtins.values(rov_state)
    assert readings["rov.deviceInfo"]["imageVersion"] == IMAGE_VERSION


def test_mock_server_device_info_matches_the_model():
    device_info = mock_websocket_server._status_readings(0.0)["deviceInfo"]
    assert device_info["imageVersion"] == IMAGE_VERSION
    expected = DeviceInfo().model_dump(mode="json", by_alias=True)
    assert set(device_info) == set(expected)


def _check_tag(tmp_path, tag, release_file):
    """Run check-release-tag.sh in a copy of software/ with this release file."""
    scripts = tmp_path / "scripts"
    scripts.mkdir()
    shutil.copy2(CHECK_SCRIPT, scripts)
    shutil.copy(SOFTWARE_DIR / "pyproject.toml", tmp_path)
    package = tmp_path / "src" / "rov_firmware"
    package.mkdir(parents=True)
    if release_file is not None:
        (package / "mainboard_release").write_text(release_file)
    return subprocess.run(  # noqa: S603
        [scripts / CHECK_SCRIPT.name, tag],
        capture_output=True,
        text=True,
        check=False,
    )


def test_release_tag_check_accepts_the_tag_of_the_tracked_file(tmp_path):
    release = MAINBOARD_RELEASE_PATH.read_text()
    tag = f"software-v{CURRENT_FIRMWARE_VERSION}-mb.{int(release)}"
    result = _check_tag(tmp_path, tag, release)
    assert result.returncode == 0, result.stderr
    prerelease = "true" if "-" in CURRENT_FIRMWARE_VERSION else "false"
    assert result.stdout == (
        f"version={CURRENT_FIRMWARE_VERSION}-mb.{int(release)}\n"
        f"prerelease={prerelease}\n"
    )


@pytest.mark.parametrize(
    ("tag_suffix", "release_file", "message"),
    [
        ("-mb.2", "1\n", "says mb.1, the tag says mb.2"),
        ("-mb.1", "01\n", "says mb.01, the tag says mb.1"),
        ("-mb.1", None, "says mb., the tag says mb.1"),
    ],
)
def test_release_tag_check_rejects_a_different_release_number(
    tmp_path, tag_suffix, release_file, message
):
    tag = f"software-v{CURRENT_FIRMWARE_VERSION}{tag_suffix}"
    result = _check_tag(tmp_path, tag, release_file)
    assert result.returncode != 0
    assert message in result.stderr
    assert result.stdout == ""


def test_release_tag_check_rejects_a_different_base_version(tmp_path):
    result = _check_tag(tmp_path, "software-v0.0.1-mb.1", "1\n")
    assert result.returncode != 0
    assert "Release tag must be" in result.stderr
