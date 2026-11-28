import { expect, it, vi } from 'vitest';

import { detectionStreamUrl } from './detection';

vi.mock('@/lib/platform', () => ({ isAndroid: false }));

// Mainboard: detection reads the RTSP stream of the camera the video shows.
it('detects on the selected camera stream', () => {
  expect(detectionStreamUrl('10.10.10.10', '/api/webrtc?src=cam')).toBe(
    'rtsp://10.10.10.10:8554/cam',
  );
  expect(detectionStreamUrl('10.10.10.10', '/api/webrtc?src=cam2')).toBe(
    'rtsp://10.10.10.10:8554/cam2',
  );
});
