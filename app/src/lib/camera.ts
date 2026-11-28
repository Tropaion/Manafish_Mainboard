/**
 * Mainboard: the CM5 image streams camera 1 (MIPI0) as go2rtc stream `cam` and
 * camera 2 (MIPI1) as `cam2`. The selected camera is the `src` of the existing
 * WebRTC signalling path, so the video, object detection and photos follow one
 * stored setting.
 */

export const FIRST_CAMERA_STREAM = 'cam';
export const SECOND_CAMERA_STREAM = 'cam2';

const splitPath = (path: string): [string, URLSearchParams] => {
  const [base = '', ...query] = path.split('?');
  return [base, new URLSearchParams(query.join('?'))];
};

/** The go2rtc stream a signalling path selects; go2rtc serves RTSP under the same name. */
export const cameraStream = (path: string): string =>
  splitPath(path)[1].get('src') ?? FIRST_CAMERA_STREAM;

export const isSecondCamera = (path: string): boolean =>
  cameraStream(path) === SECOND_CAMERA_STREAM;

export const SECOND_CAMERA = 2;

/** The camera number the header shows and photos are taken with: 2 for `cam2`, else 1. */
export const cameraNumber = (path: string): number => (isSecondCamera(path) ? SECOND_CAMERA : 1);

export const withCameraStream = (path: string, stream: string): string => {
  const [base, query] = splitPath(path);
  query.set('src', stream);
  return `${base}?${query.toString()}`;
};

/** Camera 2 from camera 1 and back; any other stream switches to camera 2. */
export const toggledCameraPath = (path: string): string =>
  withCameraStream(path, isSecondCamera(path) ? FIRST_CAMERA_STREAM : SECOND_CAMERA_STREAM);
