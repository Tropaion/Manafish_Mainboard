import { describe, expect, it } from 'vitest';

import {
  cameraStream,
  isPhotoCamera,
  isSecondCamera,
  toggledCameraPath,
  withCameraStream,
} from './camera';

describe('mainboard camera selection', () => {
  it('reads the go2rtc stream from the signalling path', () => {
    expect(cameraStream('/api/webrtc?src=cam')).toBe('cam');
    expect(cameraStream('/api/webrtc?src=cam2')).toBe('cam2');
    expect(cameraStream('/api/webrtc?src=dive')).toBe('dive');
    expect(cameraStream('/api/webrtc')).toBe('cam');
  });

  it('only takes photos with camera 1', () => {
    expect(isPhotoCamera('/api/webrtc?src=cam')).toBe(true);
    expect(isPhotoCamera('/api/webrtc?src=cam2')).toBe(false);
    expect(isSecondCamera('/api/webrtc?src=cam2')).toBe(true);
  });

  it('switches between camera 1 and camera 2 and keeps other parameters', () => {
    expect(toggledCameraPath('/api/webrtc?src=cam')).toBe('/api/webrtc?src=cam2');
    expect(toggledCameraPath('/api/webrtc?src=cam2')).toBe('/api/webrtc?src=cam');
    expect(toggledCameraPath('/api/webrtc')).toBe('/api/webrtc?src=cam2');
    expect(withCameraStream('/api/webrtc?media=video&src=cam', 'cam2')).toBe(
      '/api/webrtc?media=video&src=cam2',
    );
  });
});
