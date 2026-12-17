/*
 * vr-audio-fix.js — VR modunda ses düzeltmesi (3D Periyodik Tablo VR)
 *
 * Sorun 1: Meta Quest tarayıcısında VR (immersive) moduna girince
 *          speechSynthesis (tarayıcı sesli okuma) çalışmıyor / hiç yok.
 * Çözüm 1: Tüm anlatımlar önceden kaydedilmiş Türkçe ses dosyalarından
 *          (voice/*.mp3) Web Audio ile çalınır. Kayıt bulunamazsa ve VR'da
 *          değilsek tarayıcının kendi sesli okumasına geri dönülür.
 *
 * Sorun 2: Efekt sesleri için AudioContext ilk kez el-pinch anında (kullanıcı
 *          tıklaması olmadan) oluşturulduğu için "suspended" kalıyordu.
 * Çözüm 2: Tek bir paylaşılan AudioContext; ilk tıklamada / "VR'a Gir"
 *          butonunda / VR kontrolcü-el "select" olaylarında açılır.
 *
 * Bu dosya, ana uygulama betiğinden ÖNCE yüklenmelidir (index.html <head>).
 */
(function () {
  "use strict";
  if (typeof window === "undefined") return;

  var script = document.currentScript;
  var BASE = new URL("voice/", script ? script.src : location.href).href;

  /* ---------- Paylaşılan, kilidi açılmış AudioContext ---------- */
  var NativeAC = window.AudioContext || window.webkitAudioContext;
  var ctx = null;
  var inXR = false;

  function getCtx() {
    if (!ctx && NativeAC) {
      try { ctx = new NativeAC(); } catch (e) { ctx = null; }
      if (ctx) {
        ctx.addEventListener("statechange", function () {
          if (ctx.state !== "running" && inXR) ctx.resume().catch(function () {});
        });
      }
    }
    return ctx;
  }

  function unlock() {
    var c = getCtx();
    if (!c) return;
    if (c.state !== "running") c.resume().catch(function () {});
    try { // sessiz bir örnek çalmak bazı tarayıcılarda kilidi kesin açar
      var b = c.createBuffer(1, 1, 22050), s = c.createBufferSource();
      s.buffer = b; s.connect(c.destination); s.start(0);
    } catch (e) {}
  }

  if (NativeAC) {
    // Uygulamanın kendi "new AudioContext()" çağrısı da bu paylaşılan bağlamı alır.
    var SharedAC = function () { return getCtx(); };
    SharedAC.prototype = NativeAC.prototype;
    window.AudioContext = SharedAC;
    if (window.webkitAudioContext) window.webkitAudioContext = SharedAC;
  }

  ["pointerdown", "touchend", "click", "keydown"].forEach(function (ev) {
    window.addEventListener(ev, unlock, { capture: true, passive: true });
  });

  /* ---------- WebXR oturumu: giriş anında ve select olaylarında kilit aç ---------- */
  if (navigator.xr && navigator.xr.requestSession) {
    var origRequest = navigator.xr.requestSession.bind(navigator.xr);
    navigator.xr.requestSession = function () {
      unlock(); // "VR'a Gir" tıklaması hâlâ kullanıcı hareketi içindeyken
      return origRequest.apply(null, arguments).then(function (session) {
        inXR = true;
        unlock();
        ["selectstart", "select", "squeezestart"].forEach(function (ev) {
          session.addEventListener(ev, unlock);
        });
        session.addEventListener("visibilitychange", function () {
          if (session.visibilityState === "visible") unlock();
        });
        session.addEventListener("end", function () { inXR = false; });
        return session;
      });
    };
  }

  /* ---------- Hazır ses kayıtları ---------- */
  var manifest = null;
  var manifestReady = fetch(BASE + "manifest.json", { cache: "no-cache" })
    .then(function (r) { return r.ok ? r.json() : {}; })
    .then(function (m) { manifest = m; return m; })
    .catch(function () { manifest = {}; return manifest; });

  var bufferCache = {};
  function loadBuffer(file) {
    if (!bufferCache[file]) {
      var url = /^(blob:|data:|https?:)/.test(file) ? file : BASE + file;
      bufferCache[file] = fetch(url)
        .then(function (r) { if (!r.ok) throw new Error(r.status); return r.arrayBuffer(); })
        .then(function (ab) {
          return new Promise(function (res, rej) { getCtx().decodeAudioData(ab, res, rej); });
        })
        .catch(function (e) { delete bufferCache[file]; throw e; });
    }
    return bufferCache[file];
  }

  var current = null, seq = 0;
  function stopClip() {
    if (current) { try { current.stop(); } catch (e) {} current = null; }
  }

  // true: kayıt çalındı (veya iptal edildi), false: bu metin için kayıt yok
  function playClip(text) {
    var my = ++seq;
    stopClip();
    return manifestReady.then(function () {
      var file = manifest && manifest[text];
      if (!file || !getCtx()) return false;
      unlock();
      return loadBuffer(file).then(function (buf) {
        if (my !== seq) return true; // bu arada başka bir anlatım istendi
        var c = getCtx(), src = c.createBufferSource();
        src.buffer = buf;
        src.connect(c.destination);
        src.onended = function () { if (current === src) current = null; };
        src.start();
        current = src;
        return true;
      });
    });
  }

  /* ---------- speechSynthesis yerine geçen katman ---------- */
  var nativeSS = window.speechSynthesis || null;
  var NativeUtt = window.SpeechSynthesisUtterance || null;

  if (!NativeUtt) {
    // Quest tarayıcısında bu sınıf hiç olmayabiliyor; uygulama yine de çalışsın.
    window.SpeechSynthesisUtterance = function (text) {
      this.text = text || ""; this.lang = ""; this.rate = 1; this.pitch = 1; this.volume = 1;
      this.voice = null; this.onend = null; this.onstart = null; this.onerror = null;
    };
  }

  function nativeSpeak(u) {
    if (!nativeSS || inXR) return;
    try {
      var nu = (NativeUtt && u instanceof NativeUtt) ? u : new NativeUtt(u.text);
      if (nu !== u) { nu.lang = u.lang; nu.rate = u.rate; nu.pitch = u.pitch; }
      nativeSS.speak(nu);
    } catch (e) {}
  }

  var fakeSS = {
    speak: function (u) {
      var text = u && u.text;
      if (!text) return;
      playClip(text).then(function (ok) { if (!ok) nativeSpeak(u); },
                          function () { nativeSpeak(u); });
    },
    cancel: function () {
      seq++; stopClip();
      if (nativeSS) try { nativeSS.cancel(); } catch (e) {}
    },
    pause: function () { if (ctx) ctx.suspend(); if (nativeSS) try { nativeSS.pause(); } catch (e) {} },
    resume: function () { if (ctx) ctx.resume(); if (nativeSS) try { nativeSS.resume(); } catch (e) {} },
    getVoices: function () { return nativeSS ? nativeSS.getVoices() : []; },
    get speaking() { return !!current || !!(nativeSS && nativeSS.speaking); },
    get pending() { return !!(nativeSS && nativeSS.pending); },
    get paused() { return !!(nativeSS && nativeSS.paused); },
    onvoiceschanged: null,
    addEventListener: function () {}, removeEventListener: function () {}, dispatchEvent: function () { return true; }
  };

  try {
    Object.defineProperty(window, "speechSynthesis", { configurable: true, get: function () { return fakeSS; } });
  } catch (e) {
    try { window.speechSynthesis = fakeSS; } catch (e2) {}
  }

  // Test/teşhis için
  window.__vrAudioFix = {
    base: BASE,
    get ctxState() { return ctx ? ctx.state : "none"; },
    get inXR() { return inXR; },
    manifestReady: manifestReady,
    setManifest: function (m) { manifest = m; manifestReady = Promise.resolve(m); },
    unlock: unlock
  };
})();
