/* CallMe service worker: push notifications + versioned app-shell caching. */
const CACHE_VERSION = "callme-v7-2026-12-18-fix-apk-browser-wake-connect";
const APP_CACHE = `app-${CACHE_VERSION}`;
// Shell lokal (modular) diprecache agar install/update tidak meninggalkan
// chunk JS hilang saat offline. Aset CDN cross-origin tetap network-only.
const PRECACHE_URLS = [
  "./",
  "./index.html",
  "./manifest.webmanifest",
  "./push-config.js",
  "./assets/logo-32.png",
  "./assets/logo-180.png",
  "./assets/logo-192.png",
  "./assets/callme-icons.svg",
  "./scripts/vendor/peerjs-adapter.js",
  "./scripts/core/identity.js",
  "./scripts/core/profile-repository.js",
  "./scripts/core/shell-bridge.js",
  "./scripts/core/icons.js",
  "./scripts/core/app-version.js",
  "./scripts/core/error-report.js",
  "./scripts/core/update-toast.js",
  "./scripts/core/app.js",
  "./scripts/core/push.js",
  "./scripts/core/web-push.js",
  "./scripts/storage/indexeddb.js",
  "./scripts/p2p/transport.js",
  "./scripts/p2p/facade.js",
  "./scripts/media/image.js",
  "./scripts/p2p/presence.js",
  "./scripts/core/sound.js",
  "./scripts/media/calls.js",
  "./scripts/core/file-transfer.js",
  "./scripts/media/attachments.js",
  "./scripts/core/security.js",
  "./scripts/features/chat-utils.js",
  "./scripts/features/friends.js",
  "./scripts/features/chat.js",
  "./scripts/features/location.js",
  "./scripts/features/settings.js",
  "./scripts/features/about.js",
  "./scripts/features/chat-export.js",
  "./scripts/i18n/locale-id.js",
  "./scripts/i18n/locale-en.js",
  "./scripts/i18n/translator.js",
  "./scripts/features/profile.js",
  "./scripts/features/admin.js",
];

self.addEventListener("install", (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(APP_CACHE);
    await Promise.allSettled(PRECACHE_URLS.map((url) => cache.add(url)));
    await self.skipWaiting();
  })());
});

self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter((k) => k.startsWith("app-") && k !== APP_CACHE).map((k) => caches.delete(k)));
    await self.clients.claim();
  })());
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  const isNav = req.mode === "navigate" || (req.headers.get("accept") || "").includes("text/html");
  if (isNav) {
    event.respondWith((async () => {
      try {
        const fresh = await fetch(req);
        const cache = await caches.open(APP_CACHE);
        cache.put("./index.html", fresh.clone()).catch(() => {});
        return fresh;
      } catch (_) {
        const cached = await caches.match(req, { ignoreSearch: true }) || await caches.match("./index.html");
        if (cached) return cached;
        throw _;
      }
    })());
    return;
  }
  // File unduhan (APK/zip/setup) harus selalu terbaru - jangan cache-first.
  const isDownload = /\/download\//i.test(url.pathname) || /\.(apk|zip|exe)$/i.test(url.pathname);
  if (isDownload) {
    event.respondWith((async () => {
      try {
        return await fetch(req);
      } catch (_) {
        const cached = await caches.match(req);
        if (cached) return cached;
        throw _;
      }
    })());
    return;
  }
  event.respondWith((async () => {
    const cached = await caches.match(req);
    const fetchPromise = fetch(req).then((res) => {
      if (res && res.ok) {
        const copy = res.clone();
        caches.open(APP_CACHE).then((c) => c.put(req, copy)).catch(() => {});
      }
      return res;
    }).catch(() => null);
    return cached || (await fetchPromise) || Response.error();
  })());
});

function pushBare(value) {
  return String(value || "").replace(/^cm-/i, "").trim().toLowerCase();
}

function getActivePushUser() {
  return new Promise(function (resolve) {
    try {
      var req = indexedDB.open("callme-v2", 5);
      req.onerror = req.onblocked = function () { resolve(""); };
      req.onsuccess = function () {
        var db = req.result;
        try {
          if (!db.objectStoreNames.contains("settings")) { db.close(); resolve(""); return; }
          var tx = db.transaction("settings", "readonly");
          var get = tx.objectStore("settings").get("web-push-active-user");
          get.onsuccess = function () {
            var row = get.result || null;
            try { db.close(); } catch (_) {}
            resolve(pushBare(row && row.value));
          };
          get.onerror = function () { try { db.close(); } catch (_) {} resolve(""); };
        } catch (_) { try { db.close(); } catch (e) {} resolve(""); }
      };
    } catch (_) { resolve(""); }
  });
}

function hasFocusedClient(clients) {
  for (var i = 0; i < clients.length; i++) {
    var c = clients[i];
    if (c && (c.focused || c.visibilityState === "visible")) return true;
  }
  return false;
}

function isCallEndKind(kind) {
  var k = String(kind || "").trim().toLowerCase();
  return /^(call-cancel|call-cancelled|call-canceled|call-hangup|call-end|call-ended|call-missed|missed)$/.test(k);
}
function isCallResponseKind(kind) {
  var k = String(kind || "").trim().toLowerCase();
  return k === "call-accepted" || k === "call-declined" || isCallEndKind(k);
}

function shouldDeliverPush(data, activeUser, clients) {
  var recipient = pushBare(data && (data.recipient || data.to));
  // Tanpa pengguna aktif (logout), jangan tampilkan notif milik akun lain.
  if (!activeUser) return false;
  // Jika penerima diketahui, harus cocok dengan akun login aktif.
  if (recipient && recipient !== activeUser) return false;
  // Sinyal kontrol, bukan notifikasi pengguna.
  if (data.kind === "call-accepted" || data.kind === "call-declined") return true;
  // Pesan/media: app sudah di depan & terlihat → cukup in-app, hindari notif ganda.
  if ((data.kind === "message" || data.kind === "media") && hasFocusedClient(clients || [])) return false;
  // Panggilan: tetap tampilkan sebagai jaring pengaman (bangun/perhatian/aksi)
  // meski ada klien, karena UI in-app belum tentu siap menangani.
  return true;
}

self.addEventListener("push", function (event) {
  var data = {};
  try { data = event.data ? event.data.json() : {}; } catch (_) {}
  data = data.data || data;
  event.waitUntil(Promise.all([
    getActivePushUser(),
    self.clients.matchAll({ type: "window", includeUncontrolled: true })
  ]).then(function (res) {
    var activeUser = res[0];
    var clients = res[1] || [];
    if (!shouldDeliverPush(data, activeUser, clients)) return undefined;
    var kind = String(data.kind || "").trim().toLowerCase();
    if (isCallResponseKind(kind)) {
      clients.forEach(function (client) {
        client.postMessage({ type: "callme:call-response", detail: { kind: kind, peerId: data.sender || data.title || "", callId: data.id || "" } });
      });
      if (isCallEndKind(kind)) {
        return self.registration.getNotifications().then(function (list) {
          list.forEach(function (n) {
            var nd = n.data || {};
            if (nd.kind === "call") n.close();
          });
        }).catch(function () {});
      }
      return undefined;
    }
    return showCallMeNotification(data);
  }));
});

function showCallMeNotification(data) {
  data = data || {};
  var kind = String(data.kind || "message");
  var title = String(data.title || "CallMe");
  var body = String(data.body || "");
  var options = {
    body: body,
    icon: "./assets/logo-192.png",
    badge: "./assets/logo-192.png",
    tag: "callme-" + kind + "-" + String(data.id || data.sender || Date.now()),
    data: {
      url: new URL("./", self.location.href).href,
      sender: String(data.sender || "").replace(/^cm-/i, "").toLowerCase(),
      recipient: String(data.recipient || "").replace(/^cm-/i, "").toLowerCase(),
      callId: String(data.id || ""),
      kind: kind,
      video: /video/i.test(body),
    },
  };
  if (kind === "call") {
    options.requireInteraction = true;
    options.renotify = true;
    options.vibrate = [300, 120, 300, 120, 300, 120, 600];
    options.actions = [
      { action: "answer", title: "Jawab", icon: new URL("assets/call-answer.svg", self.location.href).href },
      { action: "decline", title: "Tolak", icon: new URL("assets/call-decline.svg", self.location.href).href },
    ];
  }
  return self.registration.showNotification(title, options);
}

self.addEventListener("notificationclick", function (event) {
  event.notification.close();
  var info = event.notification.data || {};
  if (event.action === "decline" && info.kind === "call") {
    var endpoint = "https://script.google.com/macros/s/AKfycbyYbl54n8yvy_z12mZuw3KHIuXCXrgZ6XV5JGSTiKlRLUDswhNa1ZEgeIMFK6xw2FDR5w/exec";
    event.waitUntil(fetch(endpoint, {
      method: "POST",
      mode: "no-cors",
      headers: { "Content-Type": "text/plain;charset=utf-8" },
      body: JSON.stringify({ action: "push-notify", to: info.sender, kind: "call-declined", title: info.recipient || "CallMe", body: "Panggilan ditolak", sender: info.recipient || "", id: info.callId || "" }),
    }));
    return;
  }
  var destinationUrl = new URL(info.url || "./", self.location.href);
  if (info.sender) destinationUrl.searchParams.set("cmOpenPeer", info.sender);
  if (info.kind) destinationUrl.searchParams.set("cmNotificationKind", info.kind);
  if (info.callId) destinationUrl.searchParams.set("cmCallId", info.callId);
  if (info.kind === "call") {
    destinationUrl.searchParams.set("cmAcceptCall", "1");
    destinationUrl.searchParams.set("cmCallMode", info.video ? "video" : "voice");
  }
  var destination = destinationUrl.href;
  var detail = { sender: info.sender || "", kind: info.kind || "message", video: Boolean(info.video), callId: info.callId || "", acceptCall: info.kind === "call" };
  event.waitUntil(self.clients.matchAll({ type: "window", includeUncontrolled: true }).then(function (clients) {
    for (var i = 0; i < clients.length; i++) {
      if ("focus" in clients[i] && clients[i].url.indexOf(self.location.origin) === 0) {
        var client = clients[i];
        client.postMessage({ type: "callme:notification-open", detail: detail });
        return client.focus();
      }
    }
    return self.clients.openWindow(destination);
  }));
});
