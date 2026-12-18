(function () {
  let peer = null,
    lastIdentity = "",
    registerTimer = null,
    turnEscalated = false,
    directFailCount = 0,
    // stop() harus mematikan semua event dari peer lama: reconnect yang terjadi
    // saat destroy membuka socket baru yang dipegang server sebagai "cm-<user>"
    // yatim — login berikutnya selalu kena unavailable-id sampai refresh.
    sessionStopping = false,
    // Berapa kali ID yang bentrok dicoba ulang. Bentrok umumnya berasal dari
    // socket yatim (proses lama mati mendadak saat HP tidur) yang akan ditutup
    // server setelah heartbeat habis; hitungan dibatasi agar sesi kedua yang
    // sungguhan tetap berhenti di status konflik, bukan mencoba selamanya.
    idConflictRetries = 0,
    peerOpenTimer = null,
    serverStatus = "idle";
  // Irama 1 detik memangkas jeda setelah server melepas socket yatim:
  // pendaftaran ulang menempel sedekat mungkin pada momen pelepasan, jadi
  // putar ulang pemanggil (1 dtk) menemukan kita di siklus berikutnya.
  // Jendela tetap 60 detik (60×1 dtk) — sama dengan versi lama 30×2 dtk,
  // jadi tidak ada percobaan yang terbuang, hanya jaraknya yang dirapatkan.
  // === Config (murni, tanpa state runtime) ===
  const TRANSPORT_CONFIG = Object.freeze({
    ID_CONFLICT_RETRY_DELAY: 1000,
    ID_CONFLICT_RETRY_LIMIT: 60,
    DIRECT_FAIL_LIMIT: 3,
    STUN_SERVERS: Object.freeze([
      { urls: "stun:stun.l.google.com:19302" },
      { urls: "stun:stun1.l.google.com:19302" },
      { urls: "stun:stun2.l.google.com:19302" },
      { urls: "stun:stun.relay.metered.ca:80" },
    ]),
    TURN_ONLY_SERVERS: Object.freeze([
      {
        urls: "turn:global.relay.metered.ca:80",
        username: "466494188ac3580fb1c6df34",
        credential: "f8Qc+SUXdyhuVIgB",
      },
      {
        urls: "turn:global.relay.metered.ca:80?transport=tcp",
        username: "466494188ac3580fb1c6df34",
        credential: "f8Qc+SUXdyhuVIgB",
      },
      {
        urls: "turn:global.relay.metered.ca:443",
        username: "466494188ac3580fb1c6df34",
        credential: "f8Qc+SUXdyhuVIgB",
      },
      {
        urls: "turns:global.relay.metered.ca:443?transport=tcp",
        username: "466494188ac3580fb1c6df34",
        credential: "f8Qc+SUXdyhuVIgB",
      },
    ]),
  });
  const ID_CONFLICT_RETRY_DELAY = TRANSPORT_CONFIG.ID_CONFLICT_RETRY_DELAY;
  const ID_CONFLICT_RETRY_LIMIT = TRANSPORT_CONFIG.ID_CONFLICT_RETRY_LIMIT;
  const DIRECT_FAIL_LIMIT = TRANSPORT_CONFIG.DIRECT_FAIL_LIMIT;
  const STUN_SERVERS = TRANSPORT_CONFIG.STUN_SERVERS;
  const TURN_ONLY_SERVERS = TRANSPORT_CONFIG.TURN_ONLY_SERVERS;

  // === State runtime ===
  const connections = new Map(),
    readyConnections = new Set(),
    pending = new Map(),
    mediaParts = new Map(),
    completedFiles = new Map(),
    presenceTimers = new Map(),
    routeByPeer = new Map(),
    listeners = new Set();
  const clearPeerOpenTimer = () => {
    clearTimeout(peerOpenTimer);
    peerOpenTimer = null;
  };

  // === Util/ICE murni ===
  const isNoTurnMode = () => {
    try { return localStorage.getItem("callme-v2-no-turn") === "1"; } catch { return false; }
  };
  const iceServers = () => {
    if (isNoTurnMode()) return [...STUN_SERVERS];
    // TURN selalu tersedia agar ICE bisa fallback alami tanpa reboot peer yang mengganggu.
    return [...STUN_SERVERS, ...TURN_ONLY_SERVERS];
  };
  const normalizePeerIdentity = (value) =>
    window.CallMeIdentity?.withoutPeerPrefix?.(value) ||
    window.CallMeApp?.normalize?.(value) ||
    String(value || "")
      .replace(/^cm-/i, "")
      .toLowerCase();
  function escalateToTurn(reason) {
    if (isNoTurnMode() || !lastIdentity) return false;
    directFailCount++;
    console.warn("[transport] direct failure", directFailCount, "/", DIRECT_FAIL_LIMIT, reason || "");
    if (directFailCount < DIRECT_FAIL_LIMIT) return false;
    if (!turnEscalated) {
      turnEscalated = true;
      console.warn("[transport] TURN/relay sudah tersedia di ICE config; menunggu fallback ICE tanpa reboot peer.", reason || "");
    }
    return false;
  }
  function publishPeerServerStatus(status, detail = {}) {
    serverStatus = status;
    window.dispatchEvent(
      new CustomEvent("callme:peer-server-status", {
        detail: { status, ...detail },
      }),
    );
  }
  const blocked = () =>
    JSON.parse(localStorage.getItem("callme-v2-blocked") || "[]").map(
      (value) => `cm-${normalizePeerIdentity(value)}`,
    );
  function start(userId) {
    if (!userId) {
      publishPeerServerStatus("unavailable", { reason: "missing-user" });
      return false;
    }
    if (typeof Peer !== "function") {
      publishPeerServerStatus("unavailable", { reason: "peerjs-unavailable" });
      return false;
    }
    const identity =
        window.CallMeApp?.normalize?.(userId) || String(userId).toLowerCase(),
      id = `cm-${identity}`;
    lastIdentity = identity;
    clearTimeout(registerTimer);
    if (peer && !peer.destroyed && peer.id === id) {
      publishPeerServerStatus(peer.open ? "online" : "connecting", { peerId: id });
      return true;
    }
clearPeerOpenTimer();
    if (peer)
      try {
        peer.__disposed = true;
        peer.destroy();
      } catch {}
    sessionStopping = false;
    publishPeerServerStatus("connecting", { peerId: id });
    let instance;
    try {
      instance = new Peer(id, {
        debug: 3,
        config: {
          iceServers: iceServers(),
          iceTransportPolicy: "all",
          sdpSemantics: "unified-plan",
          iceCandidatePoolSize: 2,
        },
      });
    } catch (error) {
      publishPeerServerStatus("unavailable", { reason: "constructor-error", error });
      window.dispatchEvent(new CustomEvent("callme:p2p-error", { detail: error }));
      return false;
    }
    peer = instance;
    peerOpenTimer = setTimeout(() => {
      if (peer !== instance || instance.open || instance.destroyed || sessionStopping) return;
      publishPeerServerStatus("timeout", { peerId: id, reason: "registration-timeout" });
    }, 15000);
    // Event dari instance yang sudah diganti/dihancurkan/di-stop wajib
    // diabaikan: handler "disconnected" yang reconnect saat destroy justru
    // membuat socket yatim sehingga start() berikutnya selalu konflik.
    const isCurrent = () =>
      !sessionStopping &&
      peer === instance &&
      !instance.destroyed &&
      !instance.__disposed;
    instance.on("open", () => {
      if (!isCurrent()) return;
      // Terdaftar berhasil → bentrok sebelumnya sudah selesai.
      idConflictRetries = 0;
clearPeerOpenTimer();
      publishPeerServerStatus("online", { peerId: instance.id });
      window.dispatchEvent(new CustomEvent("callme:peer-ready", { detail: { peerId: instance.id } }));
    });
    instance.on("connection", (next) => {
      if (!isCurrent()) return;
      next.__incoming = true;
      attach(next);
    });
    instance.on("call", (incoming) => {
      if (!isCurrent()) return;
      window.dispatchEvent(
        new CustomEvent("callme:incoming-call", { detail: incoming }),
      );
    });
    instance.on("error", (error) => {
      if (!isCurrent()) return;
      const idInUse =
        error?.type === "unavailable-id" ||
        /id .* is taken/i.test(error?.message || "");
      // PeerJS also emits peer-level errors for an individual outgoing link.
      // A missing/offline recipient must not destroy our own registered peer.
      if (error?.type === "peer-unavailable" || error?.type === "webrtc") {
        window.dispatchEvent(
          new CustomEvent("callme:p2p-error", {
            detail: { scope: "connection", error },
          }),
        );
        if (error?.type === "webrtc" && !turnEscalated && !isNoTurnMode()) escalateToTurn("peer-webrtc-error");
        return;
      }
clearPeerOpenTimer();
      publishPeerServerStatus(idInUse ? "conflict" : "offline", {
        error,
        reason: error?.type || error?.message || "peer-error",
      });
      window.dispatchEvent(
        new CustomEvent("callme:p2p-error", { detail: error }),
      );
      instance.__disposed = true;
      try {
        instance.destroy();
      } catch {}
      // ID yang bentrok tidak selalu permanen: saat HP bangun dari tidur,
      // proses lama bisa mati mendadak dan meninggalkan socket yatim yang
      // masih dipegang server sampai heartbeat-nya habis. Tanpa percobaan
      // ulang, penerima tetap offline dan panggilan/putar ulang pemanggil
      // tidak pernah berdering (chatroom terbuka tanpa panel panggilan).
      // Ulangi dengan jeda sampai server melepas socket lama; bila sesi kedua
      // memang aktif, status konflik dipertahankan setelah batas percobaan.
      const conflictDelay = idInUse ? ID_CONFLICT_RETRY_DELAY : 1000;
      const canRetry = idInUse ? idConflictRetries < ID_CONFLICT_RETRY_LIMIT : true;
      if (lastIdentity && canRetry) {
        if (idInUse) idConflictRetries++;
        registerTimer = setTimeout(() => start(lastIdentity), conflictDelay);
      }
    });
    instance.on("disconnected", () => {
      if (!isCurrent()) return;
clearPeerOpenTimer();
      publishPeerServerStatus("offline", { reason: "disconnected" });
      try {
        instance.reconnect();
      } catch {
        if (lastIdentity)
          registerTimer = setTimeout(() => start(lastIdentity), 1000);
      }
    });
    return true;
  }
  function attach(next) {
    const existing = connections.get(next.peer);
    if (existing && existing !== next) {
      // Glare: jika kedua sisi membuka koneksi hampir bersamaan, gunakan
      // tie-breaker deterministik - sisi dengan ID lebih kecil mempertahankan
      // koneksi keluar, sisi dengan ID lebih besar menerima koneksi masuk dari
      // sisi kecil. Untuk koneksi pengganti (peer reconnect/koneksi lama
      // stale), koneksi masuk baru dari peer diprioritaskan.
      const selfId = String(peer?.id || "").toLowerCase();
      const remoteId = String(next.peer || "").toLowerCase();
      const weAreLower = selfId < remoteId;
      const existingReady = readyConnections.has(existing);
      const existingHealthy =
        existingReady ||
        (existing.__lastPresence && Date.now() - existing.__lastPresence <= 10000);
      const existingFreshAttempt =
        !existingHealthy &&
        Date.now() - (existing.__createdAt || 0) < 12000;
      const preferIncomingReplacement = !existingHealthy && !existingFreshAttempt;

      let keep;
      if (next.__incoming) {
        if (existingHealthy) {
          // Koneksi lama masih sehat; pertahankan agar stabil.
          keep = existing;
        } else if (existingFreshAttempt) {
          // Kedua sisi mencoba bersamaan: hormati tie-breaker ID.
          keep = weAreLower ? existing : next;
        } else {
          // Koneksi lama stale/zombie; terima koneksi baru dari peer.
          keep = next;
        }
      } else {
        // next adalah koneksi keluar yang kita buat.
        if (existingHealthy) {
          keep = existing;
        } else if (existingFreshAttempt) {
          keep = weAreLower ? next : existing;
        } else {
          keep = next;
        }
      }
      if (keep === existing) {
        try {
          next.close();
        } catch {}
        return;
      }
      try {
        existing.close();
      } catch {}
      readyConnections.delete(existing);
    }
    connections.set(next.peer, next);
    const detectRoute = async () => {
      const pc = next.peerConnection;
      if (!pc?.getStats) return false;
      try {
        const stats = await pc.getStats();
        let selected = null;
        let selectedId = null;
        stats.forEach((item) => {
          if (item.type === "transport" && item.selectedCandidatePairId) selectedId = item.selectedCandidatePairId;
          if (item.type === "candidate-pair" && (item.selected || item.nominated) && item.state === "succeeded") selected = item;
        });
        if (!selected && selectedId) selected = stats.get(selectedId);
        if (!selected) return false;
        const local = stats.get(selected.localCandidateId);
        const remote = stats.get(selected.remoteCandidateId);
        const localType = local?.candidateType || local?.type;
        const remoteType = remote?.candidateType || remote?.type;
        const isRelay = localType === "relay" || remoteType === "relay";
        // Hindari label menyesatkan: "Direct" hanya jika kedua kandidat diketahui
        // dan bukan relay. Jika tipe belum lengkap (kecuali sudah pasti relay),
        // coba lagi sampai statistik kandidat tersedia.
        if (!isRelay && (!localType || !remoteType)) return false;
        const route = isRelay ? "TURN (relay)" : "Direct (P2P)";
        routeByPeer.set(next.peer, route);
        window.dispatchEvent(new CustomEvent("callme:p2p-route", { detail: { peerId: next.peer, route } }));
        return true;
      } catch { return false; }
    };
    const detectRouteUntilReady = () => {
      let attempts = 0;
      const retry = async () => {
        if (await detectRoute() || attempts++ >= 20 || !connections.has(next.peer)) return;
        setTimeout(retry, 300);
      };
      void retry();
    };
    const watchIceFailure = () => {
      const pc = next.peerConnection;
      if (!pc || pc.__callmeIceWatched) return;
      pc.__callmeIceWatched = true;
      pc.addEventListener("iceconnectionstatechange", () => {
        if (pc.iceConnectionState === "failed" && connections.get(next.peer) === next) {
          escalateToTurn("ice-failed:" + next.peer);
        }
      });
    };
    next.on("open", () => {
      if (connections.get(next.peer) !== next) return;
      watchIceFailure();
      const self = normalizePeerIdentity(
        sessionStorage.getItem("callme-v2-session-user") ||
          localStorage.getItem("callme-v2-user") ||
          "",
      );
      const other = normalizePeerIdentity(next.peer);
      next.__callmeRoom = [self, other].sort().join("::");
      try {
        next.send({ type: "hello", user: self, room: next.__callmeRoom });
      } catch {}
      // Status online dikirim setelah hello/hello-ack, bukan saat DataChannel
      // baru terbuka.
      const queue = pending.get(next.peer) || [];
      while (queue.length && next.open) next.send(queue.shift());
      pending.delete(next.peer);
    });
    setTimeout(watchIceFailure, 300);
    setTimeout(watchIceFailure, 1500);
    next.on("data", (data) => {
      if (connections.get(next.peer) !== next) return;
      if (data?.kind === "presence-ping") {
        const visible = document.visibilityState !== "hidden";
        next.send({
          kind: "presence-pong",
          awake: visible,
          // Hanya layar login berarti pengguna belum masuk. Tampilan friends
          // adalah kondisi normal saat aplikasi aktif dan siap menerima call.
          active: visible && (typeof window.CallMeApp?.current !== "function" || window.CallMeApp.current() !== "login"),
        });
        return;
      }
      if (data?.type === "hello" || data?.type === "hello-ack") {
        const self = normalizePeerIdentity(
          sessionStorage.getItem("callme-v2-session-user") ||
            localStorage.getItem("callme-v2-user") ||
            "",
        );
        const other = normalizePeerIdentity(data.user || next.peer);
        const room = [self, other].sort().join("::");
        if (!self || !other || data.room !== room || other === self) {
          try {
            next.close();
          } catch {}
          return;
        }
        next.__callmeRoom = room;
        readyConnections.add(next);
        next.__lastPresence = Date.now();
        directFailCount = 0;
        if (data.type === "hello")
          try {
            next.send({ type: "hello-ack", user: self, room });
          } catch {}
        try { next.send({ kind: "presence-ping" }); } catch {}
        window.dispatchEvent(
          new CustomEvent("callme:p2p-status", {
            detail: { peerId: next.peer, status: "online" },
          }),
        );
        detectRouteUntilReady();
        return;
      }
      if (data?.kind === "presence-pong") {
        next.__lastPresence = Date.now();
        clearTimeout(presenceTimers.get(next.peer));
        presenceTimers.delete(next.peer);
        window.dispatchEvent(
          new CustomEvent("callme:presence-pong", {
            detail: { peerId: next.peer, awake: data.awake === true, active: data.active === true },
          }),
        );
        return;
      }
      if (data?.kind === "file-chunk-ack") {
        window.dispatchEvent(
          new CustomEvent("callme:file-chunk-ack", {
            detail: { id: data.id, index: data.index, peerId: next.peer },
          }),
        );
        return;
      }
      if (data?.kind === "file-complete-ack") {
        window.dispatchEvent(
          new CustomEvent("callme:file-complete-ack", {
            detail: { id: data.id, peerId: next.peer },
          }),
        );
        return;
      }
      if (data?.kind === "file-cancel") {
        const bucket = mediaParts.get(data.id);
        if (bucket?.timer) clearTimeout(bucket.timer);
        mediaParts.delete(data.id);
        completedFiles.delete(data.id);
        return;
      }
      if (blocked().includes(next.peer)) return;
      if (data?.kind === "delete-message") {
        document
          .querySelector(`[data-message-id="${CSS.escape(data.id)}"]`)
          ?.remove();
        return;
      }
      if (data?.kind === "message-ack") {
        window.dispatchEvent(
          new CustomEvent("callme:message-ack", {
            detail: { id: data.id, peerId: next.peer },
          }),
        );
        return;
      }
      // Protokol kompatibel dengan Blogspot: {type:file, i, total, part}.
      if (data?.type === "file" && typeof data.part === "string") {
        const declaredTotal = Number(data.total),
          declaredIndex = Number(data.i),
          part = data.part;
        // Batasi envelope agar WebView tidak menerima paket yang dapat
        // menghabiskan memori atau membuat array chunk tidak terkontrol.
        if (
          typeof data.id !== "string" ||
          !data.id ||
          !Number.isSafeInteger(declaredTotal) ||
          declaredTotal < 1 ||
          declaredTotal > 100000 ||
          !Number.isSafeInteger(declaredIndex) ||
          declaredIndex < 0 ||
          declaredIndex >= declaredTotal ||
          part.length > 40000 ||
          (data.roomId && data.roomId !== next.__callmeRoom)
        )
          return;
        const completedAt = completedFiles.get(data.id);
        if (completedAt && Date.now() - completedAt < 300000) {
          try {
            next.send({ kind: "file-complete-ack", id: data.id });
          } catch {}
          return;
        }
        if (completedAt) completedFiles.delete(data.id);
        const index = Number(data.i),
          bucket = mediaParts.get(data.id) || {
            parts: [],
            received: 0,
            total: declaredTotal,
            originalKind: String(data.mime || "").startsWith("audio/")
              ? "audio"
              : "media",
          };
        if (
          bucket.total !== declaredTotal ||
          bucket.total !== Number(data.total) ||
          index !== declaredIndex
        )
          return;
        if (typeof bucket.parts[index] !== "string") {
          bucket.parts[index] = data.part;
          bucket.received++;
        }
        // Konfirmasi per chunk. DataChannel reliable tetap dapat kehilangan
        // state di WebView ketika antrean besar atau koneksi berganti; ACK ini
        // membuat pengirim hanya maju setelah chunk benar-benar diterima.
        try {
          next.send({
            kind: "file-chunk-ack",
            id: data.id,
            index,
            total: bucket.total,
          });
        } catch {}
        window.dispatchEvent(
          new CustomEvent("callme:file-chunk-ack", {
            detail: { id: data.id, index, peerId: next.peer },
          }),
        );
        mediaParts.set(data.id, bucket);
        window.dispatchEvent(
          new CustomEvent("callme:file-receive-progress", {
            detail: {
              id: data.id,
              name: data.name,
              received: bucket.received,
              total: bucket.total,
            },
          }),
        );
        clearTimeout(bucket.timer);
        bucket.timer = setTimeout(() => mediaParts.delete(data.id), 300000);
        if (bucket.received < bucket.total) return;
        clearTimeout(bucket.timer);
        mediaParts.delete(data.id);
        data = {
          ...data,
          kind: bucket.originalKind,
          source: bucket.parts.join(""),
        };
        delete data.type;
        delete data.i;
        delete data.total;
        delete data.part;
        const row = { ...data, senderPeerId: next.peer, mine: false, createdAt: data.createdAt || Date.now() };
        const save = window.CallMeStorage?.put?.("messages", row);
        const acknowledge = () => {
          const completedAt = Date.now();
          completedFiles.set(data.id, completedAt);
          setTimeout(() => {
            if (completedFiles.get(data.id) === completedAt)
              completedFiles.delete(data.id);
          }, 300000);
          try { if (next.open) next.send({ kind: "file-complete-ack", id: data.id }); } catch {}
        };
        if (save && typeof save.then === "function")
          save.then(acknowledge, (error) => console.warn("Lampiran diterima, tetapi gagal disimpan", error));
        else if (save !== undefined) acknowledge();
      }
      if (data?.kind === "media-chunk") {
        const bucket = mediaParts.get(data.id) || {
          parts: [],
          received: 0,
          total: data.total,
          originalKind: data.originalKind || "media",
        };
        if (
          bucket.total !== data.total ||
          data.index < 0 ||
          data.index >= data.total
        )
          return;
        if (typeof bucket.parts[data.index] !== "string") {
          bucket.parts[data.index] = data.part;
          bucket.received++;
        }
        mediaParts.set(data.id, bucket);
        window.dispatchEvent(
          new CustomEvent("callme:file-receive-progress", {
            detail: {
              id: data.id,
              name: data.name,
              received: bucket.received,
              total: bucket.total,
            },
          }),
        );
        clearTimeout(bucket.timer);
        bucket.timer = setTimeout(() => mediaParts.delete(data.id), 300000);
        if (bucket.received < bucket.total) return;
        clearTimeout(bucket.timer);
        mediaParts.delete(data.id);
        data = {
          ...data,
          kind: bucket.originalKind,
          source: bucket.parts.join(""),
        };
        delete data.index;
        delete data.total;
        delete data.part;
      }
      if (data?.id && data.kind !== "media" && data.kind !== "audio") {
        const ack = { kind: "message-ack", id: data.id };
        const sendAck = () => {
          try { if (next.open) next.send(ack); } catch {}
        };
        if (data.kind === "text" || data.kind === "call-log") {
          const persist = async () => {
            let row = { ...data, senderPeerId: next.peer, mine: false, createdAt: data.createdAt || Date.now() };
            if (data.kind === "call-log") {
              try {
                const existing = await window.CallMeStorage?.get?.("messages", data.id);
                if (existing) {
                  row = {
                    ...existing,
                    ...data,
                    senderPeerId: next.peer,
                    mine: existing.mine,
                    direction: existing.direction || data.direction,
                    callType: existing.callType || data.callType,
                    createdAt: existing.createdAt || data.createdAt || Date.now(),
                  };
                }
              } catch {}
            }
            return window.CallMeStorage?.put?.("messages", row);
          };
          const save = persist();
          if (save && typeof save.then === "function")
            save.then(sendAck, (error) => console.warn("Pesan diterima, tetapi gagal disimpan", error));
          else if (save !== undefined) sendAck();
        } else sendAck();
      }
      const message = { ...data, senderPeerId: next.peer };
      window.dispatchEvent(
        new CustomEvent("callme:p2p-message", { detail: message }),
      );
      listeners.forEach((listener) => listener(message));
    });
    next.on("close", () => {
      clearTimeout(presenceTimers.get(next.peer));
      presenceTimers.delete(next.peer);
      readyConnections.delete(next);
      // Event dari koneksi lama tidak boleh menimpa status koneksi pengganti.
      if (connections.get(next.peer) !== next) return;
      connections.delete(next.peer);
      routeByPeer.delete(next.peer);
      window.dispatchEvent(
        new CustomEvent("callme:p2p-status", {
          detail: { peerId: next.peer, status: "offline" },
        }),
      );
    });
    // Satu paket yang gagal tidak berarti room terputus. PeerJS biasanya
    // mengirim event close bila DataConnection benar-benar berakhir; hanya
    // close yang boleh memicu pencarian ulang.
    next.on("error", (error) => {
      if (connections.get(next.peer) !== next) return;
      readyConnections.delete(next);
      clearTimeout(presenceTimers.get(next.peer));
      presenceTimers.delete(next.peer);
      try { next.close(); } catch {}
      connections.delete(next.peer);
      routeByPeer.delete(next.peer);
      window.dispatchEvent(
        new CustomEvent("callme:p2p-error", {
          detail: { peerId: next.peer, error },
        }),
      );
      window.dispatchEvent(
        new CustomEvent("callme:p2p-status", {
          detail: { peerId: next.peer, status: "offline", reason: "connection-error" },
        }),
      );
      if (!turnEscalated && !isNoTurnMode()) escalateToTurn("connection-error:" + next.peer);
    });
  }
  function connect(peerId, allowStandby = false) {
    if (!allowStandby && window.CallMeApp?.current?.() === "friends") return null;
    if (!peer || !peerId) return null;
    const identity = normalizePeerIdentity(peerId);
    const id = `cm-${identity}`,
      existing = connections.get(id);
    if (existing?.open) {
      if (!readyConnections.has(existing)) {
        if (Date.now() - (existing.__createdAt || 0) < 8000) return existing;
        try { existing.close(); } catch {}
        readyConnections.delete(existing);
        if (connections.get(id) === existing) connections.delete(id);
        routeByPeer.delete(id);
      } else {
        try {
          existing.send({ kind: "presence-ping" });
        } catch {}
        clearTimeout(presenceTimers.get(id));
        presenceTimers.set(
          id,
          setTimeout(() => {
            if (connections.get(id) !== existing || !existing.open) return;
            try {
              existing.close();
            } catch {}
            readyConnections.delete(existing);
            if (connections.get(id) === existing) connections.delete(id);
            window.dispatchEvent(
              new CustomEvent("callme:p2p-status", {
                detail: {
                  peerId: id,
                  status: "offline",
                  reason: "presence-timeout",
                },
              }),
            );
          }, 10000),
        );
        return existing;
      }
    }
    if (
      existing &&
      !existing.open &&
      Date.now() - (existing.__createdAt || 0) < 8000
    )
      return existing;
    // Koneksi pending yang tidak pernah terbuka (mis. tujuan tidak ada di
    // server sehingga PeerJS hanya memancarkan EXPIRE tanpa menutup
    // koneksi) harus dibuang agar chatroom bisa mencoba ulang tanpa refresh.
    if (existing && !existing.open) {
      try {
        existing.close();
      } catch {}
      readyConnections.delete(existing);
      if (connections.get(id) === existing) connections.delete(id);
    }
    // Anti-glare: jika dua sisi sama-sama memulai, sisi dengan ID lebih besar
    // menunggu koneksi masuk (kecuali allowStandby/panggilan wake).
    const myId = String(peer?.id || "");
    if (!allowStandby && myId && myId > id) {
      return null;
    }
    const next = peer.connect(id, { reliable: true });
    // PeerJS mengembalikan undefined saat peer sedang terputus dari server.
    if (!next) return null;
    next.__incoming = false;
    next.__createdAt = Date.now();
    attach(next);
    return next;
  }
  async function send(data, peerId) {
    const self =
        sessionStorage.getItem("callme-v2-session-user") ||
        localStorage.getItem("callme-v2-user") ||
        "",
      parts = String(data?.roomId || "").split("::"),
      rawTarget = String(
        peerId || data?.peerId || parts.find((id) => id && id !== self) || "",
      ),
      identity = normalizePeerIdentity(rawTarget);
    const target = `cm-${identity}`,
      next = isReadyConnection(connections.get(target))
        ? connections.get(target)
        : [...connections.values()].find((item) => item?.peer === target && isReadyConnection(item));
    if (!next) {
      window.dispatchEvent(
        new CustomEvent("callme:p2p-send-wait", {
          detail: { peerId: target, id: data?.id },
        }),
      );
      if (identity) connect(identity);
      return false;
    }
    try {
      // Biarkan PeerJS/WebRTC mengatur antrean internal seperti pada
      // callme-single.txt. Tidak ada timeout bufferedAmount buatan aplikasi.
      next.send(data);
      return true;
    } catch (error) {
      try {
        next.close();
      } catch {}
      readyConnections.delete(next);
      if (connections.get(target) === next) connections.delete(target);
      window.dispatchEvent(
        new CustomEvent("callme:p2p-error", { detail: error }),
      );
      return false;
    }
  }
  function sendCallControl(data, peerId) {
    const identity = normalizePeerIdentity(peerId), target = `cm-${identity}`;
    if (!identity) return false;
    const existing = connections.get(target);
    if (isReadyConnection(existing)) {
      try { existing.send(data); return true; } catch {}
    }
    // Hangup hanya berlaku untuk sesi yang masih berlangsung. Jangan antrekan
    // untuk kanal berikutnya, karena dapat menutup panggilan selanjutnya.
    if (data?.kind === "call-hangup") return false;
    const queue = pending.get(target) || [];
    queue.push(data);
    pending.set(target, queue);
    connect(identity, true);
    return false;
  }
  function disconnect(peerId) {
    const identity = normalizePeerIdentity(peerId);
    const id = `cm-${identity}`;
    const connection = connections.get(id);
    routeByPeer.delete(id);
    if (connection) connection.close();
    clearTimeout(presenceTimers.get(id));
    presenceTimers.delete(id);
    connections.delete(id);
  }
  function call(peerId, stream, metadata) {
    if (!peer || !peerId) return null;
    const raw = String(peerId).trim().replace(/^cm-/i, "");
    const identity = window.CallMeApp?.normalize?.(raw) || raw.toLowerCase();
    return peer.call(`cm-${identity}`, stream, { metadata: metadata || {} });
  }
  function stop() {
    clearTimeout(registerTimer);
clearPeerOpenTimer();
    registerTimer = null;
    idConflictRetries = 0;
    directFailCount = 0;
    turnEscalated = false;
    lastIdentity = "";
    connections.forEach((item) => item.close());
    for (const timer of presenceTimers.values()) clearTimeout(timer);
    presenceTimers.clear();
    connections.clear();
    routeByPeer.clear();
    sessionStopping = true;
    if (peer) peer.__disposed = true;
    peer?.destroy();
    peer = null;
    serverStatus = "idle";
    pending.clear();
    mediaParts.forEach((bucket) => clearTimeout(bucket.timer));
    mediaParts.clear();
    completedFiles.clear();
  }
  window.addEventListener("pagehide", (event) => {
    if (!event.persisted) stop();
  });
  window.addEventListener("beforeunload", () => stop());
  function isReadyConnection(connection) {
    return Boolean(connection?.open && readyConnections.has(connection));
  }
  function isConnected(peerId) {
    const identity = normalizePeerIdentity(peerId);
    return isReadyConnection(connections.get(`cm-${identity}`));
  }
  function probe(peerId, timeout = 3000) {
    const identity = normalizePeerIdentity(peerId), target = `cm-${identity}`;
    if (!identity || target === peer?.id) return Promise.resolve(false);
    return new Promise((resolve) => {
      let settled = false;
      const finish = (active) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        window.removeEventListener("callme:presence-pong", onPong);
        window.removeEventListener("callme:p2p-status", onStatus);
        resolve(active);
      };
      const ping = () => {
        const connection = connections.get(target);
        if (!isReadyConnection(connection)) return false;
        try {
          connection.send({ kind: "presence-ping" });
          return true;
        } catch {
          return false;
        }
      };
      const onPong = (event) => {
        if (event.detail?.peerId !== target) return;
        finish(event.detail.awake === true && event.detail.active === true);
      };
      const onStatus = (event) => {
        if (normalizePeerIdentity(event.detail?.peerId) !== identity) return;
        if (event.detail?.status === "online" && isConnected(identity)) ping();
        else if (event.detail?.status === "offline") finish(false);
      };
      const timer = setTimeout(() => finish(false), timeout);
      window.addEventListener("callme:presence-pong", onPong);
      window.addEventListener("callme:p2p-status", onStatus);
      if (isConnected(identity)) {
        if (!ping()) finish(false);
      } else if (!connect(identity, true)) {
        finish(false);
      }
    });
  }
  function hasConnection(peerId) {
    const identity = normalizePeerIdentity(peerId);
    const connection = connections.get(`cm-${identity}`);
    return Boolean(
      connection &&
        (connection.open ||
          connection.state === "connecting" ||
          connection.readyState === "connecting"),
    );
  }
  function isPeerReady() {
    return Boolean(peer && !peer.destroyed && peer.open && peer.id);
  }
  function whenPeerReady(timeoutMs = 60000) {
    if (isPeerReady()) return Promise.resolve(true);
    return new Promise((resolve) => {
      let settled = false;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        window.removeEventListener("callme:peer-ready", onReady);
        resolve(value);
      };
      const onReady = () => { if (isPeerReady()) finish(true); };
      const timer = setTimeout(() => finish(isPeerReady()), Math.max(0, Number(timeoutMs) || 0));
      window.addEventListener("callme:peer-ready", onReady);
    });
  }
  function getRoute(peerId) {
    return routeByPeer.get(`cm-${normalizePeerIdentity(peerId)}`) || "";
  }
  window.CallMeTransport = {
    start,
    connect,
    disconnect,
    send,
    sendCallControl,
    call,
    stop,
    on(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getId() {
      return peer?.id || null;
    },
    getStatus() {
      return serverStatus;
    },
    isConnected,
    probe,
    hasConnection,
    isPeerReady,
    whenPeerReady,
    getRoute,
  };
})();
