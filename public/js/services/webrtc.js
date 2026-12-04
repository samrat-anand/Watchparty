// Mesh WebRTC manager using the "perfect negotiation" pattern.
// Roles are deterministic to avoid SDP glare on first connect: the peer with the
// smaller pid is the caller (creates the audio/video transceivers); the other answers.

const MAX_VIDEO_BITRATE = 600_000; // keep mesh bandwidth sane

export class PeerManager extends EventTarget {
  /** @type {Map<string, any>} */
  peers = new Map();
  #sid = Math.random().toString(36).slice(2, 10);

  constructor({ socket, iceServers, local, myPid }) {
    super();
    this.socket = socket;
    this.iceServers = iceServers;
    this.local = local;
    this.myPid = myPid;
    this.onLocalChange = () => this.attachLocalAll();
    local.addEventListener('change', this.onLocalChange);
  }

  /** Reconcile peers with the participant list from the server. */
  sync(participants) {
    const wanted = new Set();
    for (const p of participants) {
      if (p.pid === this.myPid || !p.connected) continue;
      wanted.add(p.pid);
      this.ensure(p.pid);
    }
    for (const pid of [...this.peers.keys()]) if (!wanted.has(pid)) this.remove(pid);
  }

  ensure(pid) {
    let peer = this.peers.get(pid);
    if (peer) return peer;

    const pc = new RTCPeerConnection({ iceServers: this.iceServers });
    peer = {
      pid,
      pc,
      polite: this.myPid > pid, // smaller pid = impolite caller
      making: false,
      ignoreOffer: false,
      remoteSid: null,
      stream: new MediaStream(),
      disconnectTimer: null,
    };
    this.peers.set(pid, peer);

    pc.onicecandidate = ({ candidate }) => candidate && this.#send(pid, { candidate });

    pc.onnegotiationneeded = async () => {
      try {
        peer.making = true;
        await pc.setLocalDescription();
        this.#send(pid, { description: pc.localDescription });
      } catch (e) {
        console.warn('negotiation failed', e);
      } finally {
        peer.making = false;
      }
    };

    pc.ontrack = ({ track, streams }) => {
      const stream = streams[0] ?? peer.stream;
      if (stream !== peer.stream) peer.stream = stream;
      if (!peer.stream.getTracks().includes(track)) peer.stream.addTrack(track);
      this.dispatchEvent(new CustomEvent('stream', { detail: { pid, stream: peer.stream, track } }));
    };

    pc.onconnectionstatechange = () => {
      const state = pc.connectionState;
      clearTimeout(peer.disconnectTimer);
      if (state === 'failed') pc.restartIce();
      else if (state === 'disconnected') peer.disconnectTimer = setTimeout(() => pc.connectionState !== 'connected' && pc.restartIce(), 4000);
      this.dispatchEvent(new CustomEvent('state', { detail: { pid, state } }));
    };

    if (!peer.polite) {
      // Caller creates the transceivers (this triggers negotiationneeded → offer).
      for (const kind of ['audio', 'video']) pc.addTransceiver(kind, { direction: 'sendrecv', streams: [this.local.stream] });
      this.#attachLocal(peer);
    }
    return peer;
  }

  async handleSignal({ from, data }) {
    if (!data || typeof data !== 'object') return;
    let peer = this.peers.get(from);
    // The remote side restarted (page reload / second tab) – discard stale connection.
    if (peer && peer.remoteSid && data.sid && data.sid !== peer.remoteSid) {
      this.remove(from);
      peer = null;
    }
    peer ??= this.ensure(from);
    if (data.sid) peer.remoteSid = data.sid;
    const { pc } = peer;

    try {
      if (data.description) {
        const desc = data.description;
        const collision = desc.type === 'offer' && (peer.making || pc.signalingState !== 'stable');
        peer.ignoreOffer = !peer.polite && collision;
        if (peer.ignoreOffer) return;
        await pc.setRemoteDescription(desc);
        if (desc.type === 'offer') {
          for (const tx of pc.getTransceivers()) if (tx.currentDirection !== 'stopped') tx.direction = 'sendrecv';
          this.#attachLocal(peer);
          await pc.setLocalDescription();
          this.#send(from, { description: pc.localDescription });
        }
      } else if (data.candidate) {
        try {
          await pc.addIceCandidate(data.candidate);
        } catch (e) {
          if (!peer.ignoreOffer) console.warn('addIceCandidate', e);
        }
      }
    } catch (e) {
      console.warn('signal handling failed', e);
    }
  }

  #send(to, data) {
    this.socket.emit('rtc:signal', { to, data: { ...data, sid: this.#sid } });
  }

  #attachLocal(peer) {
    for (const tx of peer.pc.getTransceivers()) {
      const kind = tx.receiver.track?.kind;
      const track = kind === 'audio' ? this.local.audioTrack : kind === 'video' ? this.local.videoTrack : null;
      const usable = track && track.readyState === 'live' ? track : null;
      if (tx.sender.track === usable) continue;
      tx.sender.replaceTrack(usable).then(() => {
        if (kind !== 'video' || !usable) return;
        const params = tx.sender.getParameters();
        if (!params.encodings?.length) params.encodings = [{}];
        params.encodings[0].maxBitrate = MAX_VIDEO_BITRATE;
        return tx.sender.setParameters(params);
      }).catch(() => {});
    }
  }

  attachLocalAll() {
    for (const peer of this.peers.values()) this.#attachLocal(peer);
  }

  remove(pid) {
    const peer = this.peers.get(pid);
    if (!peer) return;
    clearTimeout(peer.disconnectTimer);
    peer.pc.onicecandidate = peer.pc.ontrack = peer.pc.onnegotiationneeded = peer.pc.onconnectionstatechange = null;
    peer.pc.close();
    this.peers.delete(pid);
    this.dispatchEvent(new CustomEvent('removed', { detail: { pid } }));
  }

  closeAll() {
    for (const pid of [...this.peers.keys()]) this.remove(pid);
  }

  destroy() {
    this.local.removeEventListener('change', this.onLocalChange);
    this.closeAll();
  }
}
