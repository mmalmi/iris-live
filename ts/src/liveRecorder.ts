export const WEBM_LIVE_MIME_TYPE = 'video/webm;codecs=vp8,opus';
export const WEBM_LIVE_VIDEO_ONLY_MIME_TYPE = 'video/webm;codecs=vp8';
export const WEBM_LIVE_AUDIO_ONLY_MIME_TYPE = 'audio/webm;codecs=opus';
export const HLS_MP4_MIME_TYPES = [
  'video/mp4;codecs=avc1.42E01E,mp4a.40.2',
  'video/mp4;codecs=avc1,mp4a.40.2',
  'video/mp4',
] as const;
export const HLS_MP4_VIDEO_ONLY_MIME_TYPES = [
  'video/mp4;codecs=avc1.42E01E',
  'video/mp4;codecs=avc1',
  'video/mp4',
] as const;

export function selectLiveSourceMimeTypes(hasVideo: boolean, hasAudio: boolean): string[] {
  if (!hasVideo) return [WEBM_LIVE_AUDIO_ONLY_MIME_TYPE, 'audio/webm', 'audio/mp4'];
  return hasAudio
    ? [WEBM_LIVE_MIME_TYPE, 'video/mp4;codecs=avc1.42E01E,mp4a.40.2', 'video/mp4']
    : [WEBM_LIVE_VIDEO_ONLY_MIME_TYPE, 'video/webm', 'video/mp4;codecs=avc1.42E01E', 'video/mp4'];
}

export function selectLiveHlsMimeType(
  hasAudio: boolean,
  isTypeSupported: (mime: string) => boolean = type => Boolean(globalThis.MediaRecorder?.isTypeSupported(type)),
): string | undefined {
  const candidates = hasAudio ? HLS_MP4_MIME_TYPES : HLS_MP4_VIDEO_ONLY_MIME_TYPES;
  return candidates.find(type => isTypeSupported(type));
}

/** Request bytes without forcing WebM to start a new cluster between video keyframes. */
export function startLiveRecorder(recorder: MediaRecorder): () => void {
  // Chromium's MP4 muxer holds the entire movie until stop when no timeslice is
  // specified; requestData alone does not produce live fragments.
  if (recorder.mimeType?.startsWith('video/mp4')) {
    recorder.start(1000);
    return () => {};
  }
  recorder.start();
  const timer = globalThis.setInterval(() => {
    if (recorder.state === 'recording') recorder.requestData();
  }, 1000);
  return () => globalThis.clearInterval(timer);
}
