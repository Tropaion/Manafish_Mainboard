"""Mainboard: the image's update key is the app's release key (wiki 6.8).

The ROV verifies an in-app update with nix/update-signing.pub; the app verifies
the same release with SIGNING_PUBLIC_KEY. software-release.yml checks both
against the key of SOFTWARE_SIGNING_KEY; this test keeps the two files equal.
"""

from pathlib import Path
import re


SOFTWARE = Path(__file__).resolve().parents[1]
PUBLIC_KEY = SOFTWARE / "nix" / "update-signing.pub"
APP_CONSTANTS = SOFTWARE.parent / "app" / "src-tauri" / "src" / "constants.rs"


def test_update_key_matches_the_app_signing_key():
    lines = PUBLIC_KEY.read_text().splitlines()
    match = re.search(
        r'pub const SIGNING_PUBLIC_KEY: &str = "([^"]*)";', APP_CONSTANTS.read_text()
    )

    assert len(lines) == 2
    assert lines[0].startswith("untrusted comment: ")
    assert match is not None
    assert lines[1] == match.group(1)
