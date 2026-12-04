// Local camera / microphone management.
// The exposed `stream` object is stable; tracks are added/removed so peers can use replaceTrack.

export class LocalMedia extends EventTarget {
  stream = new MediaStream();
  error = null;

  get videoTrack() { return this.stream.getVideoTracks()[0] ?? null; }
  get audioTrack() { return this.stream.getAudioTracks()[0] ?? null; }
  get camOn() { return !!this.videoTrack && this.videoTrack.readyState === 'live'; }
  get micOn() { return !!this.audioTrack && this.audioTrack.readyState === 'live' && this.audioTrack.enabled; }

  #emit() { this.dispatchEvent(new Event('change')); }

  static get supported() {
    return !!navigator.mediaDevices?.getUserMedia;
  }

  async enableCam() {
    if (this.camOn) return true;
    try {
      const s = await navigator.mediaDevices.getUserMedia({
        video: { width: { ideal: 640 }, height: { ideal: 360 }, frameRate: { ideal: 24, max: 30 }, facingMode: 'user' },
      });
      const track = s.getVideoTracks()[0];
      track.addEventListener('ended', () => { this.#drop(track); this.#emit(); });
      this.stream.getVideoTracks().forEach((t) => this.stream.removeTrack(t));
      this.stream.addTrack(track);
      this.error = null;
      this.#emit();
      return true;
    } catch (e) {
      this.error = e;
      this.#emit();
      return false;
    }
  }

  /** Ask for camera + mic in a single prompt; fall back to whichever is available. */
  async enableBoth() {
    if (!LocalMedia.supported) return { cam: false, mic: false };
    try {
      const s = await navigator.mediaDevices.getUserMedia({
        video: { width: { ideal: 640 }, height: { ideal: 360 }, frameRate: { ideal: 24, max: 30 }, facingMode: 'user' },
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
      for (const track of s.getTracks()) {
        track.addEventListener('ended', () => { this.#drop(track); this.#emit(); });
        this.stream.addTrack(track);
      }
      this.error = null;
      this.#emit();
      return { cam: true, mic: true };
    } catch {
      const cam = await this.enableCam();
      const mic = await this.enableMic();
      return { cam, mic };
    }
  }

  disableCam() {
    this.stream.getVideoTracks().forEach((t) => this.#drop(t));
    this.#emit();
  }

  async enableMic() {
    if (this.audioTrack && this.audioTrack.readyState === 'live') {
      this.audioTrack.enabled = true;
      this.#emit();
      return true;
    }
    try {
      const s = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
      const track = s.getAudioTracks()[0];
      track.addEventListener('ended', () => { this.#drop(track); this.#emit(); });
      this.stream.addTrack(track);
      this.error = null;
      this.#emit();
      return true;
    } catch (e) {
      this.error = e;
      this.#emit();
      return false;
    }
  }

  /** Muting keeps the capture open (instant unmute) but sends silence. */
  muteMic() {
    if (this.audioTrack) this.audioTrack.enabled = false;
    this.#emit();
  }

  #drop(track) {
    track.stop();
    this.stream.removeTrack(track);
  }

  stop() {
    this.stream.getTracks().forEach((t) => this.#drop(t));
    this.#emit();
  }
}

export function describeMediaError(e) {
  if (!e) return '';
  if (!window.isSecureContext) return 'Camera and mic need HTTPS (or localhost).';
  switch (e.name) {
    case 'NotAllowedError': return 'Permission denied — allow camera/mic in your browser’s site settings.';
    case 'NotFoundError': return 'No camera or microphone found.';
    case 'NotReadableError': return 'Your camera/mic is in use by another app.';
    default: return `Could not access camera/mic (${e.name}).`;
  }
}
