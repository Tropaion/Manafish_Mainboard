"""Mainboard: the exact CM5 image release this source is tagged as.

``firmwareVersion`` stays upstream's pyproject version, because config
migrations and the app's compatibility check rely on it. The image release adds
the ``-mb.N`` counter of the ``software-v<version>-mb.N`` tag, which the tracked
``mainboard_release`` file next to this module holds.
scripts/check-release-tag.sh refuses a tag whose N differs from that file.
"""

from pathlib import Path

from .models.config import CURRENT_FIRMWARE_VERSION


MAINBOARD_RELEASE_PATH = Path(__file__).with_name("mainboard_release")


def _read_image_version() -> str | None:
    try:
        number = int(MAINBOARD_RELEASE_PATH.read_text(encoding="ascii"))
    except (OSError, ValueError):
        return None
    return f"{CURRENT_FIRMWARE_VERSION}-mb.{number}"


IMAGE_VERSION = _read_image_version()
