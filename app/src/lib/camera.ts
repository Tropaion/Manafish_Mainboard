/**
 * Mainboard: the CM5 image streams camera 1 (MIPI0) as go2rtc stream `cam` and
 * camera 2 (MIPI1) as `cam2`. The selected camera is the `src` of the existing
 * WebRTC signalling path, so the video, object detection and the photo control
 * follow one stored setting.
 */

export const PHOTO_CAMERA_STREAM = 'cam';
export const SECOND_CAMERA_STREAM = 'cam2';

const splitPath = (path: string): [string, URLSearchParams] => {
  const [base = '', ...query] = path.split('?');
  return [base, new URLSearchParams(query.join('?'))];
};

/** The go2rtc stream a signalling path selects; go2rtc serves RTSP under the same name. */
export const cameraStream = (path: string): string =>
  splitPath(path)[1].get('src') ?? PHOTO_CAMERA_STREAM;

/** The ROV only takes photos with camera 1. */
export const isPhotoCamera = (path: string): boolean => cameraStream(path) === PHOTO_CAMERA_STREAM;

export const isSecondCamera = (path: string): boolean =>
  cameraStream(path) === SECOND_CAMERA_STREAM;

export const withCameraStream = (path: string, stream: string): string => {
  const [base, query] = splitPath(path);
  query.set('src', stream);
  return `${base}?${query.toString()}`;
};

/** Camera 2 from camera 1 and back; any other stream switches to camera 2. */
export const toggledCameraPath = (path: string): string =>
  withCameraStream(path, isSecondCamera(path) ? PHOTO_CAMERA_STREAM : SECOND_CAMERA_STREAM);
