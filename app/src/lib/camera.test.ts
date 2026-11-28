import { describe, expect, it } from 'vitest';

import {
  cameraNumber,
  cameraStream,
  isSecondCamera,
  SECOND_CAMERA,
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

  it('numbers the cameras as the header shows them', () => {
    expect(cameraNumber('/api/webrtc?src=cam')).toBe(1);
    expect(cameraNumber('/api/webrtc?src=cam2')).toBe(SECOND_CAMERA);
    expect(cameraNumber('/api/webrtc')).toBe(1);
    expect(isSecondCamera('/api/webrtc?src=cam2')).toBe(true);
    expect(isSecondCamera('/api/webrtc?src=cam')).toBe(false);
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
