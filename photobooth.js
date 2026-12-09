(() => {
  "use strict";

  const $ = (id) => document.getElementById(id);
  const PW = 800, PH = 600; // every photo is stored as 4:3

  /* ---------- Elements ---------- */
  const video = $("video"), viewfinder = document.querySelector(".viewfinder");
  const countdownEl = $("countdown"), flashEl = $("flash"), cameraMsg = $("camera-message");
  const shotsSel = $("shots"), timerSel = $("timer"), mirrorEl = $("mirror");
  const btnStart = $("btn-start-camera"), btnCapture = $("btn-capture");
  const fileInput = $("file-input"), dropzone = document.querySelector(".dropzone");
  const slotEls = [...document.querySelectorAll(".slot")];
  const slotHint = document.querySelector(".slot-hint");
  const filterBtns = [...document.querySelectorAll(".filter")];
  const strengthEl = $("filter-strength"), adjB = $("adj-brightness"), adjC = $("adj-contrast"), adjW = $("adj-warmth");
  const captionEl = $("caption"), fontEl = $("caption-font"), dateEl = $("show-date");
  const frameColorEl = $("frame-color"), textColorEl = $("text-color");
  const stickerBtns = [...document.querySelectorAll(".sticker")];
  const canvas = $("preview-canvas"), ctx = canvas.getContext("2d");
  const btnDownload = $("btn-download"), btnStartOver = $("btn-start-over");

  /* ---------- State ---------- */
  const photos = [null, null, null, null];   // raw 800x600 canvases
  const filtered = [null, null, null, null]; // after filter + adjustments
  let stream = null, busy = false, replaceTarget = null;
  let filterName = "original", selectedSticker = null, drag = null;
  const stickers = []; // { type, nx, ny, nsize, rot } (normalized to the strip size)

  const LAYOUT_COUNT = { "strip-4": 4, "strip-3": 3, "grid-4": 4, polaroid: 1 };
  const getRadio = (name) => document.querySelector(`input[name="${name}"]:checked`).value;
  const layoutCount = () => LAYOUT_COUNT[getRadio("layout")];
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const makeCanvas = (w, h) => Object.assign(document.createElement("canvas"), { width: w, height: h });

  /* =====================================================
     FILTERS (pixel based, so they also work when saving)
     ===================================================== */
  function rng(seed) {
    return () => {
      seed |= 0; seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  function grade(c, w, h, p) {
    const { b = 1, ct = 1, s = 1, sepia = 0, gray = 0, mul = [1, 1, 1], lift = [0, 0, 0] } = p;
    const img = c.getImageData(0, 0, w, h), d = img.data;
    for (let i = 0; i < d.length; i += 4) {
      let r = d[i], g = d[i + 1], bl = d[i + 2];
      if (sepia) {
        const sr = .393 * r + .769 * g + .189 * bl, sg = .349 * r + .686 * g + .168 * bl, sb = .272 * r + .534 * g + .131 * bl;
        r += (sr - r) * sepia; g += (sg - g) * sepia; bl += (sb - bl) * sepia;
      }
      let L = .299 * r + .587 * g + .114 * bl;
      if (gray) { r += (L - r) * gray; g += (L - g) * gray; bl += (L - bl) * gray; }
      if (s !== 1) { L = .299 * r + .587 * g + .114 * bl; r = L + (r - L) * s; g = L + (g - L) * s; bl = L + (bl - L) * s; }
      d[i]     = ((r - 128) * ct + 128) * b * mul[0] + lift[0];
      d[i + 1] = ((g - 128) * ct + 128) * b * mul[1] + lift[1];
      d[i + 2] = ((bl - 128) * ct + 128) * b * mul[2] + lift[2];
    }
    c.putImageData(img, 0, 0);
  }

  function glow(c, w, h, amount) {
    const s = makeCanvas(Math.round(w / 10), Math.round(h / 10));
    const sc = s.getContext("2d");
    sc.imageSmoothingQuality = "high";
    sc.drawImage(c.canvas, 0, 0, s.width, s.height);
    c.save();
    c.globalCompositeOperation = "screen";
    c.globalAlpha = amount;
    c.imageSmoothingQuality = "high";
    c.drawImage(s, 0, 0, w, h);
    c.restore();
  }

  function vignette(c, w, h, strength) {
    const g = c.createRadialGradient(w / 2, h / 2, Math.min(w, h) * .3, w / 2, h / 2, Math.max(w, h) * .75);
    g.addColorStop(0, "rgba(0,0,0,0)");
    g.addColorStop(1, `rgba(0,0,0,${strength})`);
    c.fillStyle = g;
    c.fillRect(0, 0, w, h);
  }

  function grain(c, w, h, amount) {
    const img = c.getImageData(0, 0, w, h), d = img.data, rand = rng(1234);
    for (let i = 0; i < d.length; i += 4) {
      const n = (rand() - .5) * amount;
      d[i] += n; d[i + 1] += n; d[i + 2] += n;
    }
    c.putImageData(img, 0, 0);
  }

  function vhs(c, w, h) {
    const img = c.getImageData(0, 0, w, h), d = img.data, src = new Uint8ClampedArray(d), shift = 6;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = (y * w + x) * 4;
        d[i] = src[(y * w + Math.min(w - 1, x + shift)) * 4];
        d[i + 2] = src[(y * w + Math.max(0, x - shift)) * 4 + 2];
        if (y % 4 === 0) { d[i] *= .8; d[i + 1] *= .8; d[i + 2] *= .8; }
      }
    }
    c.putImageData(img, 0, 0);
  }

  function duotone(c, w, h, dark, light) {
    const img = c.getImageData(0, 0, w, h), d = img.data;
    for (let i = 0; i < d.length; i += 4) {
      const t = Math.min(1, Math.max(0, ((.299 * d[i] + .587 * d[i + 1] + .114 * d[i + 2]) / 255 - .5) * 1.2 + .5));
      d[i] = dark[0] + (light[0] - dark[0]) * t;
      d[i + 1] = dark[1] + (light[1] - dark[1]) * t;
      d[i + 2] = dark[2] + (light[2] - dark[2]) * t;
    }
    c.putImageData(img, 0, 0);
  }

  function pixelate(c, w, h, block) {
    const s = makeCanvas(Math.round(w / block), Math.round(h / block));
    s.getContext("2d").drawImage(c.canvas, 0, 0, s.width, s.height);
    c.save();
    c.imageSmoothingEnabled = false;
    c.drawImage(s, 0, 0, w, h);
    c.restore();
  }

  // Each filter edits the canvas it is given
  const FILTERS = {
    original: null,
    glow:         (c, w, h) => { grade(c, w, h, { b: 1.06, ct: .96, s: 1.1 }); glow(c, w, h, .45); },
    "clean-girl": (c, w, h) => grade(c, w, h, { b: 1.1, ct: .92, s: .9, mul: [1.02, 1, 1], lift: [6, 6, 6] }),
    strawberry:   (c, w, h) => { grade(c, w, h, { b: 1.08, s: 1.25, mul: [1.12, .94, 1.02] }); glow(c, w, h, .25); },
    "soft-pink":  (c, w, h) => grade(c, w, h, { b: 1.1, ct: .9, s: 1.05, lift: [20, 4, 12] }),
    dreamy:       (c, w, h) => { grade(c, w, h, { b: 1.12, ct: .85, s: 1.15, lift: [8, 4, 10] }); glow(c, w, h, .7); },
    y2k:          (c, w, h) => { grade(c, w, h, { ct: 1.15, s: 1.3, mul: [1.05, 1, 1.15] }); glow(c, w, h, .3); },
    vintage:      (c, w, h) => { grade(c, w, h, { sepia: .5, ct: 1.05, b: .98, lift: [12, 10, 8] }); vignette(c, w, h, .45); grain(c, w, h, 16); },
    "retro-70s":  (c, w, h) => { grade(c, w, h, { sepia: .35, s: 1.3, ct: 1.1, mul: [1.12, 1, .8] }); vignette(c, w, h, .3); grain(c, w, h, 10); },
    sunset:       (c, w, h) => grade(c, w, h, { b: 1.03, s: 1.2, mul: [1.15, .97, .82], lift: [10, 0, 0] }),
    cool:         (c, w, h) => grade(c, w, h, { ct: 1.05, s: 1.05, mul: [.9, 1, 1.15] }),
    noir:         (c, w, h) => { grade(c, w, h, { gray: 1, ct: 1.35 }); vignette(c, w, h, .5); },
    vhs:          (c, w, h) => { grade(c, w, h, { s: 1.2, ct: 1.1, lift: [6, 6, 10] }); vhs(c, w, h); grain(c, w, h, 22); },
    grain:        (c, w, h) => { grade(c, w, h, { ct: 1.05, s: .95 }); grain(c, w, h, 46); },
    duotone:      (c, w, h) => duotone(c, w, h, [30, 20, 110], [255, 170, 215]),
    pixel:        (c, w, h) => { pixelate(c, w, h, 12); grade(c, w, h, { s: 1.2 }); },
  };

  // Rough CSS look-alikes for the live camera preview only
  const LIVE_CSS = {
    original: "none",
    glow: "brightness(1.08) saturate(1.1) contrast(.95)",
    "clean-girl": "brightness(1.1) contrast(.92) saturate(.9)",
    strawberry: "saturate(1.3) hue-rotate(-10deg) brightness(1.08)",
    "soft-pink": "brightness(1.1) contrast(.9) sepia(.15) hue-rotate(-20deg)",
    dreamy: "brightness(1.12) contrast(.85) saturate(1.15) blur(.6px)",
    y2k: "contrast(1.15) saturate(1.3) hue-rotate(8deg)",
    vintage: "sepia(.5) contrast(1.05) brightness(.98)",
    "retro-70s": "sepia(.4) saturate(1.3) contrast(1.1)",
    sunset: "sepia(.25) saturate(1.3) hue-rotate(-12deg)",
    cool: "saturate(1.05) hue-rotate(15deg) contrast(1.05)",
    noir: "grayscale(1) contrast(1.35)",
    vhs: "saturate(1.2) contrast(1.1) hue-rotate(-5deg)",
    grain: "contrast(1.05) saturate(.95)",
    duotone: "grayscale(1) sepia(1) hue-rotate(280deg) saturate(2.5)",
    pixel: "saturate(1.2)",
  };

  function renderFiltered(raw) {
    const out = makeCanvas(PW, PH), o = out.getContext("2d");
    o.drawImage(raw, 0, 0);

    const strength = strengthEl.value / 100;
    if (FILTERS[filterName] && strength > 0) {
      const f = makeCanvas(PW, PH), fc = f.getContext("2d");
      fc.drawImage(raw, 0, 0);
      FILTERS[filterName](fc, PW, PH);
      o.globalAlpha = strength;
      o.drawImage(f, 0, 0);
      o.globalAlpha = 1;
    }

    const b = adjB.value / 100, ct = adjC.value / 100, warm = Number(adjW.value);
    if (b !== 1 || ct !== 1 || warm !== 0) {
      grade(o, PW, PH, { b, ct, mul: [1 + warm / 200, 1, 1 - warm / 200] });
    }
    return out;
  }

  /* =====================================================
     RENDER LOOP (batched with requestAnimationFrame)
     ===================================================== */
  let refilterQueued = false, drawQueued = false;

  function queueRefilter() {
    if (refilterQueued) return;
    refilterQueued = true;
    requestAnimationFrame(() => {
      refilterQueued = false;
      photos.forEach((p, i) => { filtered[i] = p ? renderFiltered(p) : null; });
      renderSlots();
      drawStrip();
    });
  }

  function queueDraw() {
    if (drawQueued) return;
    drawQueued = true;
    requestAnimationFrame(() => { drawQueued = false; drawStrip(); });
  }

  function renderSlots() {
    const count = layoutCount();
    slotEls.forEach((li, i) => {
      li.hidden = i >= count;
      li.tabIndex = 0;
      li.setAttribute("role", "button");
      li.setAttribute("aria-label", `Photo ${i + 1}. Click to ${photos[i] ? "retake or replace" : "add"} it`);
      const src = filtered[i] || photos[i];
      const empty = li.querySelector(".slot-empty");
      let cv = li.querySelector("canvas");
      if (src) {
        if (!cv) { cv = document.createElement("canvas"); li.appendChild(cv); }
        cv.width = 200; cv.height = 150;
        cv.getContext("2d").drawImage(src, 0, 0, 200, 150);
        if (empty) empty.hidden = true;
      } else {
        if (cv) cv.remove();
        if (empty) empty.hidden = false;
      }
    });
  }

  /* =====================================================
     STRIP DRAWING
     ===================================================== */
  function geometry(layout, framed) {
    const pad = framed ? 40 : 0, gap = framed ? 20 : 0;
    const slots = [];
    let W, capTop;
    if (layout === "grid-4") {
      const w = 400, h = 300;
      for (let i = 0; i < 4; i++) slots.push({ x: pad + (i % 2) * (w + gap), y: pad + Math.floor(i / 2) * (h + gap), w, h });
      W = pad * 2 + w * 2 + gap; capTop = pad + h * 2 + gap + 10;
    } else if (layout === "polaroid") {
      const w = 520;
      slots.push({ x: pad, y: pad, w, h: w });
      W = pad * 2 + w; capTop = pad + w + 10;
    } else {
      const n = layout === "strip-3" ? 3 : 4, w = 520, h = 390;
      for (let i = 0; i < n; i++) slots.push({ x: pad, y: pad + i * (h + gap), w, h });
      W = pad * 2 + w; capTop = pad + n * h + (n - 1) * gap + 10;
    }
    const last = slots[slots.length - 1];
    const H = framed ? capTop + 140 : last.y + last.h;
    return { W, H, slots, capTop };
  }

  function drawCover(c, src, x, y, w, h) {
    const sw = src.width, sh = src.height, target = w / h;
    let cw = sw, ch = sh;
    if (sw / sh > target) cw = sh * target; else ch = sw / target;
    c.drawImage(src, (sw - cw) / 2, (sh - ch) / 2, cw, ch, x, y, w, h);
  }

  function roundRect(c, x, y, w, h, r) {
    c.beginPath();
    c.moveTo(x + r, y);
    c.arcTo(x + w, y, x + w, y + h, r); c.arcTo(x + w, y + h, x, y + h, r);
    c.arcTo(x, y + h, x, y, r); c.arcTo(x, y, x + w, y, r);
    c.closePath();
  }

  function drawFrameBackground(style, W, H, color) {
    ctx.fillStyle = color;
    ctx.fillRect(0, 0, W, H);

    if (style === "gingham") {
      ctx.fillStyle = "rgba(255,111,163,.28)";
      for (let x = 0; x < W; x += 40) ctx.fillRect(x, 0, 20, H);
      for (let y = 0; y < H; y += 40) ctx.fillRect(0, y, W, 20);
    } else if (style === "hearts") {
      ctx.fillStyle = "rgba(232,69,123,.4)";
      ctx.font = "30px 'Segoe UI Symbol', Arial, sans-serif";
      ctx.textAlign = "center";
      for (let y = 20, row = 0; y < H + 40; y += 64, row++) {
        for (let x = row % 2 ? 36 : 4; x < W + 40; x += 72) ctx.fillText("\u2665", x, y);
      }
    } else if (style === "filmstrip") {
      ctx.fillStyle = "#151515"; ctx.fillRect(0, 0, W, H);
      ctx.fillStyle = "#f6efe2";
      for (let y = 14; y < H; y += 44) { roundRect(ctx, 12, y, 16, 24, 4); ctx.fill(); roundRect(ctx, W - 28, y, 16, 24, 4); ctx.fill(); }
    } else if (style === "lace") {
      ctx.fillStyle = "rgba(255,143,181,.6)";
      const r = 14;
      for (let x = r; x < W + r; x += 28) { ctx.beginPath(); ctx.arc(x, 0, r, 0, Math.PI * 2); ctx.arc(x, H, r, 0, Math.PI * 2); ctx.fill(); }
      for (let y = r; y < H + r; y += 28) { ctx.beginPath(); ctx.arc(0, y, r, 0, Math.PI * 2); ctx.arc(W, y, r, 0, Math.PI * 2); ctx.fill(); }
      ctx.strokeStyle = "rgba(232,69,123,.7)"; ctx.lineWidth = 3; ctx.setLineDash([3, 8]);
      ctx.strokeRect(20, 20, W - 40, H - 40); ctx.setLineDash([]);
    } else if (style === "stars") {
      ctx.fillStyle = "#101a4d"; ctx.fillRect(0, 0, W, H);
      const rand = rng(77);
      ctx.textAlign = "center";
      for (let i = 0; i < 70; i++) {
        ctx.fillStyle = rand() > .5 ? "rgba(255,255,255,.85)" : "rgba(255,201,51,.9)";
        ctx.font = `${10 + rand() * 18}px 'Segoe UI Symbol', Arial, sans-serif`;
        ctx.fillText(rand() > .5 ? "\u2726" : "\u2605", rand() * W, rand() * H);
      }
    }
  }

  const CAPTION_FONTS = {
    script: "italic 900 54px 'Playfair Display', Georgia, serif",
    rounded: "700 52px Karla, 'Trebuchet MS', sans-serif",
    typewriter: "50px 'Special Elite', 'Courier New', monospace",
    bold: "54px Anton, Impact, sans-serif",
  };

  const STICKER_GLYPHS = {
    bow: { ch: "\uD83C\uDF80" },
    cherry: { ch: "\uD83C\uDF52" },
    heart: { ch: "\u2665", fill: "#e8457b" },
    star: { ch: "\u2605", fill: "#ffc933" },
    sparkle: { ch: "\u2726", fill: "#fff3b0" },
    flower: { ch: "\u273F", fill: "#ff8fb5" },
  };

  function drawStrip() {
    const layout = getRadio("layout"), style = getRadio("frame"), framed = style !== "none";
    const g = geometry(layout, framed);
    if (canvas.width !== g.W || canvas.height !== g.H) { canvas.width = g.W; canvas.height = g.H; }

    ctx.clearRect(0, 0, g.W, g.H);
    ctx.textAlign = "left";
    drawFrameBackground(style, g.W, g.H, frameColorEl.value);

    g.slots.forEach((s, i) => {
      const img = filtered[i];
      if (framed) {
        ctx.save();
        ctx.shadowColor = "rgba(0,0,0,.28)"; ctx.shadowBlur = 12; ctx.shadowOffsetY = 4;
        ctx.fillStyle = "#fff"; ctx.fillRect(s.x, s.y, s.w, s.h);
        ctx.restore();
      }
      if (img) {
        drawCover(ctx, img, s.x, s.y, s.w, s.h);
      } else {
        ctx.fillStyle = "rgba(120,100,80,.14)"; ctx.fillRect(s.x, s.y, s.w, s.h);
        ctx.fillStyle = "rgba(60,40,20,.55)";
        ctx.font = "30px 'Special Elite', 'Courier New', monospace";
        ctx.textAlign = "center";
        ctx.fillText(`Photo ${i + 1}`, s.x + s.w / 2, s.y + s.h / 2 + 10);
        ctx.textAlign = "left";
      }
      if (framed) { ctx.strokeStyle = "rgba(0,0,0,.22)"; ctx.lineWidth = 2; ctx.strokeRect(s.x + 1, s.y + 1, s.w - 2, s.h - 2); }
    });

    if (framed) {
      const text = captionEl.value.trim();
      const date = dateEl.checked ? new Date().toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" }) : "";
      ctx.fillStyle = textColorEl.value;
      ctx.textAlign = "center";
      if (text) {
        ctx.font = CAPTION_FONTS[fontEl.value];
        let size = 54;
        while (ctx.measureText(text).width > g.W - 80 && size > 22) { size -= 2; ctx.font = CAPTION_FONTS[fontEl.value].replace(/\d+px/, size + "px"); }
        ctx.fillText(text, g.W / 2, g.capTop + 62);
      }
      if (date) {
        ctx.font = "28px 'Special Elite', 'Courier New', monospace";
        ctx.fillText(date, g.W / 2, g.capTop + (text ? 112 : 78));
      }
    }

    stickers.forEach((s) => {
      const def = STICKER_GLYPHS[s.type], size = s.nsize * g.W;
      ctx.save();
      ctx.translate(s.nx * g.W, s.ny * g.H);
      ctx.rotate(s.rot);
      ctx.font = `${size}px "Apple Color Emoji","Segoe UI Emoji","Noto Color Emoji","Segoe UI Symbol",sans-serif`;
      ctx.textAlign = "center"; ctx.textBaseline = "middle";
      if (def.fill) {
        ctx.lineJoin = "round"; ctx.lineWidth = size * .07; ctx.strokeStyle = "#241a0e";
        ctx.strokeText(def.ch, 0, 0);
        ctx.fillStyle = def.fill;
      }
      ctx.fillText(def.ch, 0, 0);
      ctx.restore();
    });
    ctx.textBaseline = "alphabetic";

    const hasPhoto = photos.some(Boolean);
    btnDownload.disabled = !hasPhoto;
    $("preview-empty").hidden = true;
  }

  /* =====================================================
     PHOTO INPUT: camera
     ===================================================== */
  function note(msg) {
    slotHint.textContent = msg;
    clearTimeout(note.t);
    note.t = setTimeout(() => { slotHint.textContent = "Click a photo to retake or replace it."; }, 5000);
  }

  function setBusy(v) {
    busy = v;
    btnCapture.disabled = v || !stream;
    btnStart.disabled = v;
    shotsSel.disabled = v; timerSel.disabled = v;
  }

  async function startCamera() {
    if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
      cameraMsg.textContent = "The camera only works on https or localhost. Host this page online (like Netlify) or run a local server, then try again.";
      cameraMsg.hidden = false;
      return;
    }
    try {
      stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: "user", width: { ideal: 1280 }, height: { ideal: 720 } }, audio: false });
      video.srcObject = stream;
      await video.play();
      cameraMsg.hidden = true;
      btnStart.textContent = "Stop camera";
      btnCapture.disabled = false;
    } catch (err) {
      stream = null;
      cameraMsg.hidden = false;
      cameraMsg.textContent = err && err.name === "NotAllowedError"
        ? "Camera permission was blocked. Allow the camera in your browser's address bar, then click Start camera again."
        : "Couldn't open a camera. Check that one is connected and not in use by another app.";
    }
  }

  function stopCamera() {
    if (stream) stream.getTracks().forEach((t) => t.stop());
    stream = null;
    video.srcObject = null;
    cameraMsg.textContent = 'Click "Start camera" to begin.';
    cameraMsg.hidden = false;
    btnStart.textContent = "Start camera";
    btnCapture.disabled = true;
  }

  function grabFrame() {
    const c = makeCanvas(PW, PH), cx = c.getContext("2d");
    const vw = video.videoWidth, vh = video.videoHeight;
    let sw = vw, sh = vh;
    if (vw / vh > PW / PH) sw = vh * PW / PH; else sh = vw * PH / PW;
    if (mirrorEl.checked) { cx.translate(PW, 0); cx.scale(-1, 1); }
    cx.drawImage(video, (vw - sw) / 2, (vh - sh) / 2, sw, sh, 0, 0, PW, PH);
    return c;
  }

  async function countdownAndShoot(i) {
    for (let s = Number(timerSel.value); s > 0; s--) {
      if (!stream) return false;
      countdownEl.textContent = s;
      countdownEl.classList.remove("is-ticking");
      void countdownEl.offsetWidth;
      countdownEl.classList.add("is-ticking");
      await wait(1000);
    }
    countdownEl.textContent = "";
    if (!stream) return false;
    flashEl.classList.remove("is-flashing");
    void flashEl.offsetWidth;
    flashEl.classList.add("is-flashing");
    setPhoto(i, grabFrame());
    return true;
  }

  async function takePhotos() {
    if (busy || !stream) return;
    setBusy(true);
    try {
      const n = Math.min(Number(shotsSel.value), layoutCount());
      for (let i = 0; i < n; i++) {
        if (!(await countdownAndShoot(i))) break;
        await wait(600);
      }
    } finally {
      countdownEl.textContent = "";
      setBusy(false);
    }
  }

  function setPhoto(i, c) { photos[i] = c; queueRefilter(); }

  /* =====================================================
     PHOTO INPUT: upload
     ===================================================== */
  async function loadToCanvas(file) {
    let bmp;
    try { bmp = await createImageBitmap(file, { imageOrientation: "from-image" }); }
    catch {
      bmp = await new Promise((resolve, reject) => {
        const url = URL.createObjectURL(file), img = new Image();
        img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
        img.onerror = () => { URL.revokeObjectURL(url); reject(new Error("bad image")); };
        img.src = url;
      });
    }
    const w = bmp.width || bmp.naturalWidth, h = bmp.height || bmp.naturalHeight;
    const c = makeCanvas(PW, PH), cx = c.getContext("2d");
    let cw = w, ch = h;
    if (w / h > PW / PH) cw = h * PW / PH; else ch = w * PH / PW;
    cx.drawImage(bmp, (w - cw) / 2, (h - ch) / 2, cw, ch, 0, 0, PW, PH);
    if (bmp.close) bmp.close();
    return c;
  }

  async function handleFiles(fileList) {
    const files = [...fileList].filter((f) => f.type.startsWith("image/"));
    if (!files.length) { note("That doesn't look like an image. Try a JPG, PNG, or WebP."); replaceTarget = null; return; }
    const targets = replaceTarget !== null ? [replaceTarget] : [...Array(layoutCount()).keys()];
    replaceTarget = null;
    let used = 0;
    for (let k = 0; k < Math.min(files.length, targets.length); k++) {
      try { setPhoto(targets[k], await loadToCanvas(files[k])); used++; }
      catch { note(`Couldn't read "${files[k].name}". Try a JPG or PNG.`); }
    }
    if (files.length > targets.length) note(`Only the first ${targets.length} photo${targets.length > 1 ? "s" : ""} fit this layout.`);
    else if (used) note("Click a photo to retake or replace it.");
  }

  /* =====================================================
     EVENTS
     ===================================================== */
  btnStart.addEventListener("click", () => (stream ? stopCamera() : startCamera()));
  btnCapture.addEventListener("click", takePhotos);

  mirrorEl.addEventListener("change", () => viewfinder.classList.toggle("is-unmirrored", !mirrorEl.checked));

  document.querySelectorAll(".tab").forEach((tab) => {
    tab.addEventListener("click", () => {
      const src = tab.dataset.source;
      document.querySelectorAll(".tab").forEach((t) => t.setAttribute("aria-pressed", String(t === tab)));
      $("panel-camera").hidden = src !== "camera";
      $("panel-upload").hidden = src !== "upload";
      if (src === "upload") stopCamera();
    });
  });

  fileInput.addEventListener("change", () => { handleFiles(fileInput.files); fileInput.value = ""; });
  ["dragenter", "dragover"].forEach((ev) => dropzone.addEventListener(ev, (e) => { e.preventDefault(); dropzone.style.background = "#fff3c4"; }));
  ["dragleave", "drop"].forEach((ev) => dropzone.addEventListener(ev, (e) => { e.preventDefault(); dropzone.style.background = ""; }));
  dropzone.addEventListener("drop", (e) => handleFiles(e.dataTransfer.files));

  // Click a slot: retake with the camera, or pick a replacement file
  function onSlot(i) {
    if (busy) return;
    if (stream) {
      setBusy(true);
      countdownAndShoot(i).finally(() => { countdownEl.textContent = ""; setBusy(false); });
    } else {
      replaceTarget = i;
      fileInput.click();
    }
  }
  slotEls.forEach((li, i) => {
    li.addEventListener("click", () => onSlot(i));
    li.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); onSlot(i); } });
  });

  // Filters
  filterBtns.forEach((btn) => btn.addEventListener("click", () => {
    filterName = btn.dataset.filter;
    filterBtns.forEach((b) => b.setAttribute("aria-pressed", String(b === btn)));
    video.style.filter = LIVE_CSS[filterName] || "none";
    queueRefilter();
  }));

  const setFill = (el) => el.style.setProperty("--fill", `${((el.value - el.min) / (el.max - el.min)) * 100}%`);
  document.querySelectorAll('input[type="range"]').forEach((el) => {
    setFill(el);
    el.addEventListener("input", () => { setFill(el); queueRefilter(); });
  });

  $("btn-reset-adjust").addEventListener("click", () => {
    adjB.value = 100; adjC.value = 100; adjW.value = 0;
    [adjB, adjC, adjW].forEach(setFill);
    queueRefilter();
  });

  // Layout, frame, caption, colors
  document.querySelectorAll('input[name="layout"]').forEach((r) => r.addEventListener("change", () => {
    shotsSel.value = String(layoutCount());
    renderSlots();
    queueDraw();
  }));
  document.querySelectorAll('input[name="frame"]').forEach((r) => r.addEventListener("change", queueDraw));
  [captionEl, fontEl, dateEl, frameColorEl, textColorEl].forEach((el) => el.addEventListener("input", queueDraw));

  // Stickers: pick one, click the strip to place it, drag to move, double-click to remove
  stickerBtns.forEach((btn) => btn.addEventListener("click", () => {
    const type = btn.dataset.sticker;
    selectedSticker = selectedSticker === type ? null : type;
    stickerBtns.forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.sticker === selectedSticker)));
    canvas.style.cursor = selectedSticker ? "crosshair" : "default";
  }));

  const pointer = (e) => {
    const r = canvas.getBoundingClientRect();
    return { x: (e.clientX - r.left) * canvas.width / r.width, y: (e.clientY - r.top) * canvas.height / r.height };
  };
  const hitSticker = (p) => {
    for (let i = stickers.length - 1; i >= 0; i--) {
      const s = stickers[i], r = s.nsize * canvas.width * .55;
      if (Math.hypot(p.x - s.nx * canvas.width, p.y - s.ny * canvas.height) < r) return i;
    }
    return -1;
  };

  canvas.addEventListener("pointerdown", (e) => {
    const p = pointer(e), hit = hitSticker(p);
    if (hit >= 0) {
      const s = stickers.splice(hit, 1)[0]; stickers.push(s); // bring to front
      drag = { s, dx: s.nx * canvas.width - p.x, dy: s.ny * canvas.height - p.y };
      canvas.setPointerCapture(e.pointerId);
    } else if (selectedSticker) {
      stickers.push({ type: selectedSticker, nx: p.x / canvas.width, ny: p.y / canvas.height, nsize: .18, rot: (Math.random() - .5) * .5 });
      queueDraw();
    }
  });
  canvas.addEventListener("pointermove", (e) => {
    if (!drag) return;
    const p = pointer(e);
    drag.s.nx = (p.x + drag.dx) / canvas.width;
    drag.s.ny = (p.y + drag.dy) / canvas.height;
    queueDraw();
  });
  ["pointerup", "pointercancel"].forEach((ev) => canvas.addEventListener(ev, () => { drag = null; }));
  canvas.addEventListener("dblclick", (e) => {
    const hit = hitSticker(pointer(e));
    if (hit >= 0) { stickers.splice(hit, 1); queueDraw(); }
  });
  $("btn-clear-stickers").addEventListener("click", () => { stickers.length = 0; queueDraw(); });

  // Download and reset
  btnDownload.addEventListener("click", () => {
    canvas.toBlob((blob) => {
      if (!blob) return;
      const url = URL.createObjectURL(blob), a = document.createElement("a");
      a.href = url; a.download = "basta-photobooth.png";
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 2000);
    }, "image/png");
  });

  btnStartOver.addEventListener("click", () => {
    photos.fill(null); filtered.fill(null); stickers.length = 0;
    renderSlots(); drawStrip();
  });

  window.addEventListener("pagehide", stopCamera);

  /* ---------- Init ---------- */
  shotsSel.value = String(layoutCount());
  renderSlots();
  drawStrip();
  if (document.fonts) {
    Promise.all([
      "italic 900 40px 'Playfair Display'", "40px 'Special Elite'", "700 40px Karla", "40px Anton",
    ].map((f) => document.fonts.load(f).catch(() => {}))).then(queueDraw);
  }
})();