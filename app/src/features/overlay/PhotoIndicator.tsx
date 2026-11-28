import { cn } from '@manafishrov/ui';
import { createMemo, type Component } from 'solid-js';
import PhotoCameraIcon from '~icons/material-symbols/photo-camera';

import { isPhotoCamera } from '@/lib/camera';
import * as m from '@/paraglide/messages';
import { configStore } from '@/stores/config';
import { photoStore } from '@/stores/photo';
import { playConfirmHaptic } from '@/tauri/gamepad';
import { takePhoto } from '@/tauri/photo';

import { useOverlayContentVisible } from './OverlayPreview';
import { OverlayToggle } from './StabilizationIndicator';

/** Shutter button; it stays pressed while the ROV switches the camera mode. */
const PhotoIndicator: Component = () => {
  const isVisible = useOverlayContentVisible();
  // Mainboard: photos come from camera 1 only, so the shutter dims while camera 2 is shown.
  const photoCamera = createMemo(() => isPhotoCamera(configStore.webrtcSignalingApiPath));

  return (
    <div
      class={cn(
        isVisible() ? 'overlay-surface overlay-controls pointer-events-auto' : 'hidden',
        !photoCamera() && 'opacity-50',
      )}
    >
      <OverlayToggle
        active={photoStore.isCapturing}
        label={photoCamera() ? m.controls_take_photo() : m.controls_take_photo_camera_1_only()}
        onToggle={() => {
          playConfirmHaptic(configStore.selectedGamepadId);
          takePhoto().catch(() => {
            // Failures are reported by takePhoto itself.
          });
        }}
        icon={<PhotoCameraIcon class='size-full' />}
      />
    </div>
  );
};

export { PhotoIndicator };
