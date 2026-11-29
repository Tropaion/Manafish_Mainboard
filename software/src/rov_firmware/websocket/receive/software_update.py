"""Mainboard: WebSocket handler of the in-app CM5 software rollback."""

from ...log import log_warn
from ...models.system import SoftwareRollbackRequest
from ...models.toast import ToastContent, ToastVariant
from ...rov_state import RovState
from ...toast import toast_content


SOFTWARE_UPDATE_TOAST_ID = "software-update"
ROLLBACK_REFUSED = "Software rollback refused"


def _toast_refusal(reason: str) -> None:
    # The reading still reports the other attempt, so only a toast tells the app.
    toast_content(
        identifier=SOFTWARE_UPDATE_TOAST_ID,
        variant=ToastVariant.ERROR,
        content=ToastContent(message=ROLLBACK_REFUSED, description=reason),
        action=None,
    )


async def handle_rollback_software_update(
    state: RovState, request: SoftwareRollbackRequest
) -> None:
    """Boot the previous generation after the same checks as an install."""
    updater = state.software_updater
    if updater is None:
        log_warn(f"{ROLLBACK_REFUSED}: the updater is not running")
        _toast_refusal("The software updater is not running.")
        return
    reason = await updater.rollback(request.request_id)
    if reason is not None:
        _toast_refusal(reason)
