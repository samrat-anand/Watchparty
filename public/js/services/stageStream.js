// 1-to-many WebRTC media streamer for sharing a browser tab / screen directly into the Watch Party stage.
// Uses `channel: 'stage'` over the existing `rtc:signal` relay so webcam/mic mesh connections stay isolated.

const MAX_STAGE_VIDEO_BITRATE = 2_500_000;

export class StageStream extends EventTarget {
  /** @type {MediaStream | null} */
  localStream = null;
  active = false;
  /** @type {Map<string, any>} viewer pid -> { pc, sid, pendingIce, timer } */
  #senders = new Map();
  /** @type {{ from: string, pc: RTCPeerConnection, sid: string, stream: MediaStream, pendingIce: any[] } | null} */
  #receiver = null;

  constructor({ socket, iceServers, myPid }) {
    super();
    this.socket = socket;
    this.iceServers = iceServers;
    this.myPid = myPid;
  }

  static get supported() {
    return !!navigator.mediaDevices?.getDisplayMedia;
  }

  static async capture() {
    if (!StageStream.supported) {
      throw new Error('Tab / screen sharing is not supported in this browser.');
    }
    return navigator.mediaDevices.getDisplayMedia({
      video: {
        frameRate: { ideal: 30, max: 60 },
        width: { ideal: 1920, max: 1920 },
        height: { ideal: 1080, max: 1080 },
      },
      audio: {
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
      },
      preferCurrentTab: false,
      selfBrowserSurface: 'exclude',
      systemAudio: 'include',
    });
  }

  start(stream, participants = []) {
    this.stop();
    this.stopReceive();
    this.localStream = stream;
    this.active = true;
    const vTrack = stream.getVideoTracks()[0];
    if (vTrack) {
      try { vTrack.contentHint = 'motion'; } catch {}
      vTrack.addEventListener('ended', () => {
        if (!this.active) return;
        this.stop();
        this.dispatchEvent(new Event('ended'));
      }, { once: true });
    }
    this.sync(participants);
  }

  sync(participants) {
    if (!this.active || !this.localStream) return;
    const wanted = new Set();
    for (const p of participants) {
      if (p.pid === this.myPid || !p.connected) continue;
      wanted.add(p.pid);
      if (!this.#senders.has(p.pid)) this.#offerTo(p.pid);
    }
    for (const pid of [...this.#senders.keys()]) {
      if (!wanted.has(pid)) this.#dropSender(pid);
    }
  }

  requestFrom(sharerPid) {
    if (!sharerPid || sharerPid === this.myPid) return;
    this.socket.emit('rtc:signal', { to: sharerPid, data: { channel: 'stage', request: true } });
  }

  async #offerTo(pid) {
    this.#dropSender(pid);
    const sid = Math.random().toString(36).slice(2, 10);
    const pc = new RTCPeerConnection({ iceServers: this.iceServers });
    const entry = { pc, sid, pendingIce: [], timer: null };
    this.#senders.set(pid, entry);

    for (const track of this.localStream.getTracks()) {
      const sender = pc.addTrack(track, this.localStream);
      if (track.kind === 'video') {
        try {
          const params = sender.getParameters();
          if (!params.encodings?.length) params.encodings = [{}];
          params.encodings[0].maxBitrate = MAX_STAGE_VIDEO_BITRATE;
          sender.setParameters(params).catch(() => {});
        } catch {}
      }
    }

    pc.onicecandidate = ({ candidate }) => {
      if (candidate) this.socket.emit('rtc:signal', { to: pid, data: { channel: 'stage', sid, candidate } });
    };
    pc.onconnectionstatechange = () => {
      clearTimeout(entry.timer);
      if (pc.connectionState === 'failed') pc.restartIce();
      else if (pc.connectionState === 'disconnected') {
        entry.timer = setTimeout(() => pc.connectionState !== 'connected' && pc.restartIce(), 4000);
      }
    };

    try {
      const offer = await pc.createOffer();
      if (this.#senders.get(pid) !== entry) return;
      await pc.setLocalDescription(offer);
      this.socket.emit('rtc:signal', { to: pid, data: { channel: 'stage', sid, description: pc.localDescription } });
    } catch (e) {
      console.warn('StageStream offer failed', e);
    }
  }

  async handleSignal({ from, data }) {
    if (!data || data.channel !== 'stage') return;

    if (data.request) {
      if (this.active && this.localStream) this.#offerTo(from);
      return;
    }

    if (this.active) {
      const sender = this.#senders.get(from);
      if (!sender || sender.sid !== data.sid) return;
      try {
        if (data.description?.type === 'answer') {
          await sender.pc.setRemoteDescription(data.description);
          for (const c of sender.pendingIce.splice(0)) await sender.pc.addIceCandidate(c).catch(() => {});
        } else if (data.candidate) {
          if (sender.pc.remoteDescription) await sender.pc.addIceCandidate(data.candidate).catch(() => {});
          else sender.pendingIce.push(data.candidate);
        }
      } catch (e) {
        console.warn('StageStream sender signal failed', e);
      }
      return;
    }

    // Viewer side
    try {
      if (data.description?.type === 'offer') {
        if (!this.#receiver || this.#receiver.from !== from || this.#receiver.sid !== data.sid) {
          this.stopReceive();
          const pc = new RTCPeerConnection({ iceServers: this.iceServers });
          const rec = { from, pc, sid: data.sid, stream: new MediaStream(), pendingIce: [] };
          this.#receiver = rec;
          pc.onicecandidate = ({ candidate }) => {
            if (candidate) this.socket.emit('rtc:signal', { to: from, data: { channel: 'stage', sid: data.sid, candidate } });
          };
          pc.ontrack = ({ track, streams }) => {
            const s = streams[0] ?? rec.stream;
            if (s !== rec.stream) rec.stream = s;
            if (!rec.stream.getTracks().includes(track)) rec.stream.addTrack(track);
            this.dispatchEvent(new CustomEvent('stream', { detail: { from, stream: rec.stream } }));
          };
          pc.onconnectionstatechange = () => {
            if (pc.connectionState === 'failed') this.requestFrom(from);
          };
        }
        const rec = this.#receiver;
        await rec.pc.setRemoteDescription(data.description);
        for (const c of rec.pendingIce.splice(0)) await rec.pc.addIceCandidate(c).catch(() => {});
        const answer = await rec.pc.createAnswer();
        await rec.pc.setLocalDescription(answer);
        this.socket.emit('rtc:signal', { to: from, data: { channel: 'stage', sid: data.sid, description: rec.pc.localDescription } });
      } else if (data.candidate && this.#receiver?.from === from && this.#receiver?.sid === data.sid) {
        const rec = this.#receiver;
        if (rec.pc.remoteDescription) await rec.pc.addIceCandidate(data.candidate).catch(() => {});
        else rec.pendingIce.push(data.candidate);
      }
    } catch (e) {
      console.warn('StageStream viewer signal failed', e);
    }
  }

  #dropSender(pid) {
    const entry = this.#senders.get(pid);
    if (!entry) return;
    clearTimeout(entry.timer);
    entry.pc.onicecandidate = entry.pc.onconnectionstatechange = null;
    entry.pc.close();
    this.#senders.delete(pid);
  }

  stop() {
    this.active = false;
    for (const pid of [...this.#senders.keys()]) this.#dropSender(pid);
    if (this.localStream) {
      for (const t of this.localStream.getTracks()) t.stop();
      this.localStream = null;
    }
  }

  stopReceive() {
    if (!this.#receiver) return;
    this.#receiver.pc.onicecandidate = this.#receiver.pc.ontrack = this.#receiver.pc.onconnectionstatechange = null;
    this.#receiver.pc.close();
    this.#receiver = null;
  }

  removePeer(pid) {
    this.#dropSender(pid);
    if (this.#receiver?.from === pid) this.stopReceive();
  }

  destroy() {
    this.stop();
    this.stopReceive();
  }
}
