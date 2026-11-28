import { Button } from '@manafishrov/ui/button';
import {
  Tooltip,
  TooltipArrow,
  TooltipContent,
  TooltipPositioner,
  TooltipTrigger,
} from '@manafishrov/ui/tooltip';
import { createMemo, type JSXElement } from 'solid-js';
import SwitchVideoIcon from '~icons/material-symbols/switch-video';

import { cameraNumber, isSecondCamera, toggledCameraPath } from '@/lib/camera';
import { logError } from '@/lib/log';
import * as m from '@/paraglide/messages';
import { configStore, setConfig } from '@/stores/config';
import { recordingStore } from '@/stores/recording';

import { headerTextButtonSize } from './buttonSize';

/*
 * Mainboard: switches the video between camera 1 (`cam`) and camera 2 (`cam2`)
 * by rewriting the stored signalling path; the stream and object detection
 * reconnect on their own. A recording would lose its track, so it blocks the switch.
 */
const switchCamera = (): void => {
  if (recordingStore.isRecording) {
    return;
  }
  setConfig({
    webrtcSignalingApiPath: toggledCameraPath(configStore.webrtcSignalingApiPath),
  }).catch(logError);
};

const CameraButton = (): JSXElement => {
  const secondCamera = createMemo(() => isSecondCamera(configStore.webrtcSignalingApiPath));
  const label = (): string => {
    if (recordingStore.isRecording) {
      return m.header_camera_switch_blocked_by_recording();
    }
    return secondCamera()
      ? m.header_camera_switch_to_camera_1()
      : m.header_camera_switch_to_camera_2();
  };

  return (
    <Tooltip positioning={{ placement: 'bottom' }}>
      <TooltipTrigger
        tabIndex={-1}
        asChild={(props) => (
          <Button
            {...props()}
            size={headerTextButtonSize}
            variant={secondCamera() ? 'secondary' : 'outline'}
            aria-label={label()}
            aria-disabled={recordingStore.isRecording}
            class={recordingStore.isRecording ? 'opacity-50' : ''}
            onClick={switchCamera}
          >
            <SwitchVideoIcon />
            <span class='tabular-nums'>{cameraNumber(configStore.webrtcSignalingApiPath)}</span>
          </Button>
        )}
      />
      <TooltipPositioner>
        <TooltipContent>
          <span>{label()}</span>
          <TooltipArrow />
        </TooltipContent>
      </TooltipPositioner>
    </Tooltip>
  );
};

export { CameraButton };
