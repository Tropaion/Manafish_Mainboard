// Mainboard: CM5 software update over the tether, with rollback, for PiFirmwareVersionCard.
// Desktop only: it needs the release download.
import { Button } from '@manafishrov/ui/button';
import { Show, type Component, type JSXElement } from 'solid-js';

import { ConfirmUpdateButton } from '@/features/update/ConfirmUpdateButton';
import { logError } from '@/lib/log';
import * as m from '@/paraglide/messages';
import { capabilityStore } from '@/stores/capabilities';
import { rovStatusStore, type SoftwareUpdate } from '@/stores/rovStatus';
import { findVersionEntry } from '@/stores/sdFlash';
import {
  canCancelRovUpdate,
  cancelRovSoftwareUpdate,
  currentSoftwareUpdate,
  installRovSoftwareUpdate,
  isRovUpdateBusy,
  isRovUpdateSupported,
  rollbackRovSoftwareUpdate,
  rovUpdateStore,
  type RovUpdateStage,
} from '@/tauri/rovUpdate';

const [UNSET]: undefined[] = [];

const ROV_PHASE_MESSAGES: Partial<Record<SoftwareUpdate['phase'], () => string>> = {
  receiving: m.rov_update_status_receiving,
  verifying: m.rov_update_status_verifying,
  importing: m.rov_update_status_importing,
  installing: m.rov_update_status_installing,
  rebooting: m.rov_update_status_rebooting,
};

const rovPhaseStatus = (): string | null => {
  if (!capabilityStore.connected) {
    return m.rov_update_status_waiting();
  }
  const update = currentSoftwareUpdate();
  if (!update) {
    return null;
  }
  const message = ROV_PHASE_MESSAGES[update.phase];
  return message ? message() : null;
};

const idleStatus = (): string | null => {
  const update = currentSoftwareUpdate();
  if (!update) {
    return null;
  }
  if (update.phase === 'failed' && update.error !== null) {
    return m.rov_update_status_failed({ error: update.error });
  }
  return update.active ? rovPhaseStatus() : null;
};

const STAGE_STATUS: Record<RovUpdateStage, () => string | null> = {
  idle: idleStatus,
  downloading: () =>
    m.rov_update_status_downloading({
      version: rovUpdateStore.targetVersion ?? '',
      percent: rovUpdateStore.percent,
    }),
  uploading: () => m.rov_update_status_uploading({ percent: rovUpdateStore.percent }),
  sent: () =>
    rovPhaseStatus() ?? m.rov_update_status_uploading({ percent: rovUpdateStore.percent }),
  installing: () => rovPhaseStatus() ?? m.rov_update_status_waiting(),
  succeeded: () =>
    rovUpdateStore.targetVersion === null
      ? m.rov_update_status_rolled_back()
      : m.rov_update_status_succeeded({ version: rovUpdateStore.targetVersion }),
  failed: () => m.rov_update_status_failed({ error: rovUpdateStore.error ?? '' }),
  cancelled: m.rov_update_status_cancelled,
};

const rovUpdateStatus = (): string | null => STAGE_STATUS[rovUpdateStore.stage]();

const startInstall = (version: string): void => {
  const entry = findVersionEntry(version);
  if (entry) {
    installRovSoftwareUpdate(entry).catch(logError);
  }
};

const startRollback = (): void => {
  rollbackRovSoftwareUpdate().catch(logError);
};

const confirmDescription = (): JSXElement => <p>{m.rov_update_confirm_description()}</p>;

const InstallOverTether: Component<{ version: string }> = (props) => (
  <Show
    when={isRovUpdateSupported()}
    fallback={
      <Show when={capabilityStore.connected}>
        <p class='text-sm text-muted-foreground'>{m.rov_update_needs_sd_card()}</p>
      </Show>
    }
  >
    <span>
      <ConfirmUpdateButton
        buttonLabel={m.rov_update_install_button()}
        confirmLabel={m.rov_update_install_confirm_action()}
        title={m.rov_update_install_confirm_title({ version: props.version })}
        description={confirmDescription()}
        disabled={isRovUpdateBusy()}
        onConfirm={(): void => {
          startInstall(props.version);
        }}
      />
    </span>
  </Show>
);

const RollbackOverTether: Component = () => (
  <Show when={isRovUpdateSupported() && rovStatusStore.deviceInfo.rollbackAvailable === true}>
    <span>
      <ConfirmUpdateButton
        buttonLabel={(() => {
          const previous = rovStatusStore.deviceInfo.previousImageVersion;
          return typeof previous === 'string'
            ? m.rov_update_rollback_button({ version: previous })
            : m.rov_update_rollback_button_previous();
        })()}
        confirmLabel={m.rov_update_rollback_confirm_action()}
        title={m.rov_update_rollback_confirm_title()}
        description={confirmDescription()}
        disabled={isRovUpdateBusy()}
        onConfirm={startRollback}
      />
    </span>
  </Show>
);

const RovUpdateProgress: Component = () => (
  <Show when={rovUpdateStatus()}>
    {(status) => (
      <div class='flex flex-wrap items-center gap-3'>
        <p class='text-sm text-muted-foreground'>{status()}</p>
        <Show when={canCancelRovUpdate()}>
          <Button
            type='button'
            variant='outline'
            onClick={(): void => {
              cancelRovSoftwareUpdate().catch(logError);
            }}
          >
            {m.rov_update_cancel()}
          </Button>
        </Show>
      </div>
    )}
  </Show>
);

export const TetherUpdate: Component<{ latestNewer: string | undefined }> = (props) => (
  <>
    <Show
      when={
        capabilityStore.connected &&
        (props.latestNewer !== UNSET || rovStatusStore.deviceInfo.rollbackAvailable === true)
      }
    >
      <div class='flex flex-wrap items-center gap-2'>
        <Show when={props.latestNewer}>
          {(version) => <InstallOverTether version={version()} />}
        </Show>
        <RollbackOverTether />
      </div>
    </Show>
    <RovUpdateProgress />
  </>
);
