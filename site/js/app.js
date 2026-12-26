/* ==========================================================================
 * bebop.qxtime.dev — Interactive Silkscreen Workshop App
 *   - Pure browser-local Web Worker compute (zero upload)
 *   - 0ms decoupled spot-color re-inking (canvas + entire page UI)
 *   - Drag split-screen proofing curtain + Space hold original peek
 *   - Full-resolution bicubic SDF upsampled PNG export + 2x2 collage export
 * ========================================================================== */
(function () {
  "use strict";

  var Engine = window.BebopEngine;
  if (!Engine) return;

  var SAMPLES = {
    water_tower: { label: "水塔",   file: "samples/water_tower.webp", style: "poster",    preset: "clean",   spot: "spike" },
    cat_wall:    { label: "墙上猫", file: "samples/cat_wall.webp",    style: "ink",       preset: "classic", spot: "blue" },
    red_flower:  { label: "红花",   file: "samples/red_flower.webp",  style: "spotlight", preset: "bebop",   spot: "vicious" },
    rooftop:     { label: "天台",   file: "samples/rooftop.webp",     style: "cel",       preset: "anime",   spot: "teal" }
  };

  var PRESET_LABELS = {
    clean: "干净", bold: "大块", vivid: "鲜明", contrast: "硬朗",
    classic: "经典", fine: "细腻",
    bebop: "爵士", pure: "纯双色", drama: "戏剧",
    anime: "动画"
  };

  var state = {
    sampleId: "water_tower",
    sourceName: "water_tower",
    origWidth: 0,
    origHeight: 0,
    origImage: null,       // HTMLImageElement or ImageBitmap
    previewWidth: 0,
    previewHeight: 0,
    previewRgba: null,     // Uint8ClampedArray for compute input
    levels: null,          // Uint8Array (preview resolution)
    litField: null,        // Float32Array (work resolution, kept for full-res export)
    hiField: null,         // Float32Array | null
    workWidth: 0,
    workHeight: 0,

    style: "poster",
    preset: "clean",
    spotId: "spike",
    spotHex: "#E46C34",
    spotName: "SPIKE",
    darkHex: "#000000",

    shadow_bias: 0.0,
    cleanliness: 0.52,
    local_detail: 0.45,
    chroma_pop: 0.35,
    vignette_fix: 0.65,
    ink_strength: 0.0,
    ink_width: 1.8,
    invert: false,

    view: "split",         // "poster" | "split" | "orig"
    splitPct: 28,
    spacePeeking: false,
    lastMs: 0,
    busy: false
  };

  /* ── DOM References ── */
  var $ = function (id) { return document.getElementById(id); };
  var origCanvas = $("origCanvas");
  var outCanvas = $("outCanvas");
  var canvasFrame = $("canvasFrame");
  var proofStage = $("proofStage");
  var splitCurtain = $("splitCurtain");
  var statusDot = $("statusDot");
  var telemetryText = $("telemetryText");
  var busyPill = $("busyPill");
  var liveSpotText = $("liveSpotText");
  var toneCountBadge = $("toneCountBadge");
  var presetRow = $("presetRow");
  var swatchGrid = $("swatchGrid");
  var colorPicker = $("colorPicker");
  var hexInput = $("hexInput");
  var fileInput = $("fileInput");
  var themeToggle = $("themeToggle");
  var toastEl = $("toast");
  var squeegeeBlade = $("squeegeeBlade");
  var regLoadingTargets = document.querySelectorAll(".brand-stamp .reg-mark, #proofStage .stage-reg");

  function prefersReducedMotion() {
    return !!(window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches);
  }

  function triggerSqueegee() {
    if (!squeegeeBlade || prefersReducedMotion()) return;
    squeegeeBlade.classList.remove("is-wiping");
    void squeegeeBlade.offsetWidth;
    squeegeeBlade.classList.add("is-wiping");
  }

  if (squeegeeBlade) {
    squeegeeBlade.addEventListener("animationend", function () {
      squeegeeBlade.classList.remove("is-wiping");
    });
  }

  var sliders = {
    shadow_bias:  { el: $("sShadow"),   val: $("vShadow"),   fmt: function (v) { return (v > 0 ? "+" : "") + v.toFixed(2); } },
    cleanliness:  { el: $("sClean"),    val: $("vClean"),    fmt: function (v) { return v.toFixed(2); } },
    local_detail: { el: $("sLocal"),    val: $("vLocal"),    fmt: function (v) { return v.toFixed(2); } },
    chroma_pop:   { el: $("sChroma"),   val: $("vChroma"),   fmt: function (v) { return v.toFixed(2); } },
    vignette_fix: { el: $("sVignette"), val: $("vVignette"), fmt: function (v) { return v.toFixed(2); } },
    ink_strength: { el: $("sInkStr"),   val: $("vInkStr"),   fmt: function (v) { return v.toFixed(2); } },
    ink_width:    { el: $("sInkW"),     val: $("vInkW"),     fmt: function (v) { return v.toFixed(1) + " px"; } }
  };
  var chkInvert = $("chkInvert");

  /* ── Toast helper ── */
  var toastTimer = null;
  function showToast(msg) {
    toastEl.textContent = msg;
    toastEl.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () {
      toastEl.classList.remove("show");
    }, 2400);
  }

  /* ── Color luminance / contrast for live site re-inking ── */
  function relLum(rgb) {
    var s = rgb.map(function (c) {
      var u = c / 255;
      return u <= 0.03928 ? u / 12.92 : Math.pow((u + 0.055) / 1.055, 2.4);
    });
    return 0.2126 * s[0] + 0.7152 * s[1] + 0.0722 * s[2];
  }

  function applySpotTheme(hex, label) {
    var norm = "#" + hex.replace(/^#/, "").toUpperCase();
    var rgb = Engine.hexToRgb(norm);
    var L = relLum(rgb);
    // Choose crisp foreground ink on top of spot-colored fills
    var spotInk = L > 0.26 ? "#0D0D0F" : "#FAF6EE";
    // Ensure registration marks / text highlights on warm light paper remain crisp
    var isDarkTheme = document.documentElement.getAttribute("data-theme") === "dark";
    var spotMark = norm;
    if (!isDarkTheme && L > 0.45) {
      // Darken very bright spot colors (e.g. paper #ECE2CD or ed #E8C858) for light-bg ink legibility
      var factor = L > 0.65 ? 0.36 : 0.62;
      var dr = Math.round(rgb[0] * factor);
      var dg = Math.round(rgb[1] * factor);
      var db = Math.round(rgb[2] * factor);
      spotMark = "rgb(" + dr + "," + dg + "," + db + ")";
    } else if (isDarkTheme && L < 0.14) {
      // Lift very dark spot colors on darkroom background
      var lr = Math.min(255, Math.round(rgb[0] + (255 - rgb[0]) * 0.35));
      var lg = Math.min(255, Math.round(rgb[1] + (255 - rgb[1]) * 0.35));
      var lb = Math.min(255, Math.round(rgb[2] + (255 - rgb[2]) * 0.35));
      spotMark = "rgb(" + lr + "," + lg + "," + lb + ")";
    }

    var rootStyle = document.documentElement.style;
    rootStyle.setProperty("--spot", norm);
    rootStyle.setProperty("--spot-ink", spotInk);
    rootStyle.setProperty("--spot-mark", spotMark);
    try {
      localStorage.setItem("qx_bebop_spot", JSON.stringify({ hex: norm, name: label || "CUSTOM" }));
    } catch (_) {}

    state.spotHex = norm;
    state.spotName = label || "CUSTOM";
    if (liveSpotText) liveSpotText.textContent = state.spotName + " · " + norm;
    if (colorPicker) colorPicker.value = norm.toLowerCase();
    if (hexInput && document.activeElement !== hexInput) hexInput.value = norm;
  }

  /* ── Web Worker Management (fingerprinted engine URL passthrough) ── */
  var worker = null;
  var reqSeq = 0;
  var pendingComputeId = 0;
  var pendingCallbacks = {};

  function createWorker() {
    var workerLink = document.querySelector("link[data-worker]");
    var workerUrl = workerLink ? workerLink.getAttribute("href") : "js/bebop.worker.js";
    var engineScript = document.querySelector('script[src*="bebop-engine.js"]');
    if (engineScript) {
      var m = String(engineScript.getAttribute("src") || "").match(/[?&]v=([a-zA-Z0-9_-]{4,24})/);
      if (m) {
        workerUrl += (workerUrl.indexOf("?") >= 0 ? "&" : "?") + "ev=" + m[1];
      }
    }
    var w = new Worker(workerUrl);
    w.onmessage = function (ev) {
      var msg = ev.data || {};
      var cb = pendingCallbacks[msg.id];
      if (cb) {
        delete pendingCallbacks[msg.id];
        cb(msg);
      }
    };
    w.onerror = function (err) {
      setBusy(false);
      telemetryText.textContent = "Worker 出错：" + (err.message || "未知错误");
    };
    return w;
  }

  function setBusy(flag) {
    state.busy = flag;
    statusDot.classList.toggle("busy", flag);
    busyPill.classList.toggle("show", flag);
    regLoadingTargets.forEach(function (el) {
      el.classList.toggle("is-loading", flag);
    });
  }

  function updateTelemetry() {
    if (!state.origWidth) return;
    var tones = state.style === "cel" ? "3 色" : "2 色";
    toneCountBadge.textContent = tones;
    telemetryText.textContent =
      state.style.toUpperCase() + " · " +
      state.origWidth + "×" + state.origHeight + " · " +
      tones + " · " + state.lastMs + " ms";
  }

  /* ── 0ms Colorization directly on main thread ── */
  function renderColorized() {
    if (!state.levels || !state.previewWidth) return;
    var rgb = Engine.hexToRgb(state.spotHex);
    var dk = Engine.hexToRgb(state.darkHex);
    var rgba = Engine.colorizeLevelsToRgba(state.levels, rgb, state.style, dk);
    if (outCanvas.width !== state.previewWidth || outCanvas.height !== state.previewHeight) {
      outCanvas.width = state.previewWidth;
      outCanvas.height = state.previewHeight;
    }
    var ctx = outCanvas.getContext("2d");
    var imgData = new ImageData(rgba, state.previewWidth, state.previewHeight);
    ctx.putImageData(imgData, 0, 0);
  }

  /* ── Trigger Worker Compute (debounced for sliders) ── */
  var computeTimer = null;
  var pendingWipe = false;
  function scheduleCompute(delayMs, wantWipe) {
    if (wantWipe) pendingWipe = true;
    clearTimeout(computeTimer);
    if (!delayMs) {
      runCompute();
    } else {
      computeTimer = setTimeout(runCompute, delayMs);
    }
  }

  function runCompute() {
    if (!state.previewRgba || !state.previewWidth) return;
    if (!worker) worker = createWorker();
    var id = ++reqSeq;
    pendingComputeId = id;
    setBusy(true);

    // Copy buffer so previewRgba stays reusable across slider tweaks
    var copy = new Uint8ClampedArray(state.previewRgba);
    pendingCallbacks[id] = function (msg) {
      if (id !== pendingComputeId) return; // stale result superseded by newer tweak
      setBusy(false);
      var shouldWipe = pendingWipe;
      pendingWipe = false;
      if (!msg.ok) {
        telemetryText.textContent = "运算失败：" + msg.error;
        return;
      }
      state.levels = new Uint8Array(msg.levelsBuffer);
      state.litField = new Float32Array(msg.litFieldBuffer);
      state.hiField = msg.hiFieldBuffer ? new Float32Array(msg.hiFieldBuffer) : null;
      state.workWidth = msg.workWidth;
      state.workHeight = msg.workHeight;
      state.lastMs = msg.ms;
      renderColorized();
      updateTelemetry();
      if (shouldWipe) triggerSqueegee();
    };

    worker.postMessage({
      id: id,
      cmd: "compute",
      width: state.previewWidth,
      height: state.previewHeight,
      rgbaBuffer: copy.buffer,
      opts: {
        style: state.style,
        shadow_bias: state.shadow_bias,
        cleanliness: state.cleanliness,
        local_detail: state.local_detail,
        chroma_pop: state.chroma_pop,
        vignette_fix: state.vignette_fix,
        ink_strength: state.ink_strength,
        ink_width: state.ink_width,
        invert: state.invert,
        work_max_dim: 920
      }
    }, [copy.buffer]);
  }

  /* ── Load Image Source (Sample or Local File) ── */
  var PREVIEW_MAX_DIM = 1080;

  function ingestImageElement(img, name, wantWipe) {
    var nw = img.naturalWidth || img.width;
    var nh = img.naturalHeight || img.height;
    if (!nw || !nh) return;
    state.origImage = img;
    state.origWidth = nw;
    state.origHeight = nh;
    state.sourceName = name || "photo";

    var scale = Math.min(1, PREVIEW_MAX_DIM / Math.max(nw, nh));
    var pw = Math.max(1, Math.round(nw * scale));
    var ph = Math.max(1, Math.round(nh * scale));
    state.previewWidth = pw;
    state.previewHeight = ph;

    origCanvas.width = pw;
    origCanvas.height = ph;
    outCanvas.width = pw;
    outCanvas.height = ph;

    var octx = origCanvas.getContext("2d", { willReadFrequently: true });
    octx.drawImage(img, 0, 0, pw, ph);
    var imgData = octx.getImageData(0, 0, pw, ph);
    state.previewRgba = new Uint8ClampedArray(imgData.data);

    scheduleCompute(0, !!wantWipe);
  }

  function loadSample(sampleId, applyRecommended, wantWipe) {
    var info = SAMPLES[sampleId];
    if (!info) return;
    state.sampleId = sampleId;

    document.querySelectorAll(".sample-btn").forEach(function (btn) {
      btn.setAttribute("aria-pressed", btn.dataset.sample === sampleId ? "true" : "false");
    });

    if (applyRecommended) {
      setStyleAndPreset(info.style, info.preset, false);
      selectSpotById(info.spot, false);
    }

    setBusy(true);
    telemetryText.textContent = "加载样片「" + info.label + "」…";
    var img = new Image();
    img.decoding = "async";
    img.onload = function () {
      ingestImageElement(img, sampleId, wantWipe !== false);
    };
    img.onerror = function () {
      setBusy(false);
      telemetryText.textContent = "样片加载失败";
    };
    img.src = info.file;
  }

  function loadLocalFile(file) {
    if (!file || !file.type || file.type.indexOf("image/") !== 0) {
      showToast("请选择 JPG / PNG / WebP 图片文件");
      return;
    }
    state.sampleId = null;
    document.querySelectorAll(".sample-btn").forEach(function (btn) {
      btn.setAttribute("aria-pressed", "false");
    });
    var url = URL.createObjectURL(file);
    var img = new Image();
    img.onload = function () {
      URL.revokeObjectURL(url);
      var stem = (file.name || "local").replace(/\.[^.]+$/, "").replace(/[^a-zA-Z0-9_-]+/g, "_").slice(0, 32) || "photo";
      ingestImageElement(img, stem, true);
      showToast("已载入本地照片（" + img.naturalWidth + "×" + img.naturalHeight + "）");
    };
    img.onerror = function () {
      URL.revokeObjectURL(url);
      showToast("无法解码该图片");
    };
    img.src = url;
  }

  /* ── Style, Presets & Sliders Sync ── */
  function syncSlidersToUI() {
    Object.keys(sliders).forEach(function (k) {
      var item = sliders[k];
      item.el.value = String(state[k]);
      item.val.textContent = item.fmt(state[k]);
    });
    chkInvert.checked = !!state.invert;
  }

  function renderPresetPills() {
    var map = Engine.STYLE_PRESETS[state.style] || {};
    presetRow.innerHTML = "";
    Object.keys(map).forEach(function (key) {
      var btn = document.createElement("button");
      btn.type = "button";
      btn.className = "preset-pill";
      btn.dataset.preset = key;
      btn.setAttribute("aria-pressed", state.preset === key ? "true" : "false");
      btn.textContent = PRESET_LABELS[key] || key;
      btn.addEventListener("click", function () {
        setStyleAndPreset(state.style, key, true);
      });
      presetRow.appendChild(btn);
    });
  }

  function setStyleAndPreset(styleName, presetName, triggerCompute) {
    var map = Engine.STYLE_PRESETS[styleName];
    if (!map) return;
    var pKey = presetName && map[presetName] ? presetName : Object.keys(map)[0];
    var p = map[pKey];
    state.style = styleName;
    state.preset = pKey;
    state.shadow_bias = p.shadow_bias;
    state.cleanliness = p.cleanliness;
    state.local_detail = p.local_detail;
    state.chroma_pop = p.chroma_pop;
    state.vignette_fix = p.vignette_fix;
    state.ink_strength = p.ink_strength;
    state.ink_width = p.ink_width;

    document.querySelectorAll(".style-card").forEach(function (card) {
      card.setAttribute("aria-pressed", card.dataset.style === styleName ? "true" : "false");
    });
    toneCountBadge.textContent = styleName === "cel" ? "3 色" : "2 色";
    renderPresetPills();
    syncSlidersToUI();
    if (triggerCompute) scheduleCompute(0, true);
  }

  /* ── Spot Color Swatches ── */
  function buildSwatches() {
    swatchGrid.innerHTML = "";
    Engine.SPOT_COLORS.forEach(function (sc) {
      var btn = document.createElement("button");
      btn.type = "button";
      btn.className = "swatch-btn";
      btn.dataset.spot = sc.id;
      btn.setAttribute("aria-pressed", sc.id === state.spotId ? "true" : "false");
      btn.title = sc.name + " " + sc.hex.toUpperCase();

      var chip = document.createElement("span");
      chip.className = "swatch-btn__chip";
      chip.style.background = sc.hex;

      var label = document.createElement("span");
      label.className = "swatch-btn__name";
      label.textContent = sc.name;

      btn.appendChild(chip);
      btn.appendChild(label);
      btn.addEventListener("click", function () {
        selectSpotById(sc.id, true);
      });
      swatchGrid.appendChild(btn);
    });
  }

  function selectSpotById(spotId, redraw) {
    var found = null;
    for (var i = 0; i < Engine.SPOT_COLORS.length; i++) {
      if (Engine.SPOT_COLORS[i].id === spotId) {
        found = Engine.SPOT_COLORS[i];
        break;
      }
    }
    if (!found) return;
    state.spotId = found.id;
    document.querySelectorAll(".swatch-btn").forEach(function (b) {
      b.setAttribute("aria-pressed", b.dataset.spot === found.id ? "true" : "false");
    });
    applySpotTheme(found.hex, found.en);
    if (redraw) renderColorized();
  }

  function applyCustomHex(raw) {
    var m = String(raw || "").trim().match(/^#?([0-9a-fA-F]{6})$/);
    if (!m) return false;
    var hex = "#" + m[1].toUpperCase();
    state.spotId = "custom";
    document.querySelectorAll(".swatch-btn").forEach(function (b) {
      b.setAttribute("aria-pressed", "false");
    });
    applySpotTheme(hex, "CUSTOM");
    renderColorized();
    return true;
  }

  /* ── Split Curtain & View Controls ── */
  function setSplitPct(pct) {
    var clamped = Math.max(0, Math.min(100, pct));
    state.splitPct = clamped;
    canvasFrame.style.setProperty("--split", clamped.toFixed(2) + "%");
    splitCurtain.setAttribute("aria-valuenow", String(Math.round(clamped)));
  }

  function setViewMode(mode) {
    state.view = mode;
    if (!state.spacePeeking) {
      canvasFrame.setAttribute("data-view", mode);
    }
    document.querySelectorAll('[data-view].seg-btn').forEach(function (btn) {
      btn.setAttribute("aria-pressed", btn.dataset.view === mode ? "true" : "false");
    });
  }

  function bindSplitDrag() {
    var dragging = false;
    function updateFromClientX(clientX) {
      var rect = canvasFrame.getBoundingClientRect();
      if (rect.width <= 0) return;
      var pct = ((clientX - rect.left) / rect.width) * 100;
      setSplitPct(pct);
    }

    canvasFrame.addEventListener("pointerdown", function (ev) {
      if (state.view !== "split") return;
      dragging = true;
      canvasFrame.setPointerCapture(ev.pointerId);
      updateFromClientX(ev.clientX);
    });

    canvasFrame.addEventListener("pointermove", function (ev) {
      if (!dragging) return;
      updateFromClientX(ev.clientX);
    });

    function endDrag(ev) {
      if (!dragging) return;
      dragging = false;
      try { canvasFrame.releasePointerCapture(ev.pointerId); } catch (_) {}
    }
    canvasFrame.addEventListener("pointerup", endDrag);
    canvasFrame.addEventListener("pointercancel", endDrag);

    splitCurtain.addEventListener("keydown", function (ev) {
      if (ev.key === "ArrowLeft") {
        ev.preventDefault();
        setSplitPct(state.splitPct - (ev.shiftKey ? 10 : 3));
      } else if (ev.key === "ArrowRight") {
        ev.preventDefault();
        setSplitPct(state.splitPct + (ev.shiftKey ? 10 : 3));
      }
    });
  }

  /* ── Export Full-Resolution PNG (via Worker upsample of continuous SDF field) ── */
  function requestUpsampledLevels(outW, outH, callback) {
    if (!state.litField) {
      callback(null);
      return;
    }
    if (outW === state.previewWidth && outH === state.previewHeight && state.levels) {
      callback(state.levels);
      return;
    }
    if (!worker) worker = createWorker();
    var id = ++reqSeq;
    var litCopy = new Float32Array(state.litField);
    var hiCopy = state.hiField ? new Float32Array(state.hiField) : null;
    var transfers = [litCopy.buffer];
    if (hiCopy) transfers.push(hiCopy.buffer);

    pendingCallbacks[id] = function (msg) {
      if (!msg.ok) {
        showToast("导出失败：" + msg.error);
        callback(null);
        return;
      }
      callback(new Uint8Array(msg.levelsBuffer));
    };

    worker.postMessage({
      id: id,
      cmd: "upsample",
      workWidth: state.workWidth,
      workHeight: state.workHeight,
      outWidth: outW,
      outHeight: outH,
      style: state.style,
      litFieldBuffer: litCopy.buffer,
      hiFieldBuffer: hiCopy ? hiCopy.buffer : null
    }, transfers);
  }

  function downloadBlob(blob, filename) {
    var url = URL.createObjectURL(blob);
    var a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(function () { URL.revokeObjectURL(url); }, 1500);
  }

  function exportFullPng() {
    if (!state.litField) return;
    // Cap at 4096px long edge so mobile browsers stay safe from canvas OOM
    var scale = Math.min(1, 4096 / Math.max(state.origWidth, state.origHeight));
    var outW = Math.max(1, Math.round(state.origWidth * scale));
    var outH = Math.max(1, Math.round(state.origHeight * scale));
    setBusy(true);
    requestUpsampledLevels(outW, outH, function (levels) {
      setBusy(false);
      if (!levels) return;
      var rgb = Engine.hexToRgb(state.spotHex);
      var dk = Engine.hexToRgb(state.darkHex);
      var rgba = Engine.colorizeLevelsToRgba(levels, rgb, state.style, dk);
      var c = document.createElement("canvas");
      c.width = outW;
      c.height = outH;
      c.getContext("2d").putImageData(new ImageData(rgba, outW, outH), 0, 0);
      c.toBlob(function (blob) {
        if (!blob) return;
        var fn = "bebop-" + state.sourceName + "-" + state.style + "-" + state.spotHex.slice(1).toLowerCase() + ".png";
        downloadBlob(blob, fn);
        showToast("已导出原寸海报 " + outW + "×" + outH + " PNG");
      }, "image/png");
    });
  }

  function exportCollage2x2() {
    if (!state.levels) return;
    setBusy(true);
    requestAnimationFrame(function () {
      var activeRgb = Engine.hexToRgb(state.spotHex);
      var classic = [
        [228, 108, 52],  // Spike
        [224, 64, 160],  // Faye
        [110, 154, 72],  // Jet
        [232, 200, 88]   // Ed
      ];
      // Put current spot color in panel 1 if it isn't already Spike orange
      var cols = [activeRgb];
      for (var i = 0; i < classic.length && cols.length < 4; i++) {
        var c = classic[i];
        if (Math.abs(c[0] - activeRgb[0]) + Math.abs(c[1] - activeRgb[1]) + Math.abs(c[2] - activeRgb[2]) > 40) {
          cols.push(c);
        }
      }
      while (cols.length < 4) cols.push(classic[cols.length]);

      var dk = Engine.hexToRgb(state.darkHex);
      var res = Engine.makeCollage2x2Rgba(state.levels, state.previewWidth, state.previewHeight, cols, state.style, dk);
      var c = document.createElement("canvas");
      c.width = res.width;
      c.height = res.height;
      c.getContext("2d").putImageData(new ImageData(res.rgba, res.width, res.height), 0, 0);
      c.toBlob(function (blob) {
        setBusy(false);
        if (!blob) return;
        var fn = "bebop-" + state.sourceName + "-collage2x2.png";
        downloadBlob(blob, fn);
        showToast("已导出 2×2 四色分格海报（" + res.width + "×" + res.height + "）");
      }, "image/png");
    });
  }

  function copyPosterToClipboard() {
    if (!state.levels) return;
    if (!navigator.clipboard || typeof ClipboardItem === "undefined") {
      showToast("当前浏览器不支持剪贴板图片写入，请点击导出 PNG");
      return;
    }
    outCanvas.toBlob(function (blob) {
      if (!blob) return;
      navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]).then(function () {
        showToast("已复制丝网印成品到剪贴板");
      }).catch(function () {
        showToast("剪贴板复制被拦截，请改用导出 PNG");
      });
    }, "image/png");
  }

  /* ── Theme Toggle (Paper Light vs Darkroom) ── */
  function syncThemeButton() {
    var isDark = document.documentElement.getAttribute("data-theme") === "dark";
    themeToggle.textContent = isDark ? "纸本模式" : "暗房模式";
    var meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute("content", isDark ? "#0E0E10" : "#F2ECE1");
    applySpotTheme(state.spotHex, state.spotName);
  }

  themeToggle.addEventListener("click", function () {
    var next = document.documentElement.getAttribute("data-theme") === "dark" ? "light" : "dark";
    var apply = function () {
      document.documentElement.setAttribute("data-theme", next);
      try { localStorage.setItem("qx_bebop_theme", next); } catch (_) {}
      syncThemeButton();
    };
    if (!document.startViewTransition || prefersReducedMotion()) {
      apply();
      return;
    }
    var rect = themeToggle.getBoundingClientRect();
    var x = rect.left + rect.width / 2;
    var y = rect.top + rect.height / 2;
    var maxR = Math.hypot(
      Math.max(x, window.innerWidth - x),
      Math.max(y, window.innerHeight - y)
    );
    var rootStyle = document.documentElement.style;
    rootStyle.setProperty("--vt-x", x.toFixed(1) + "px");
    rootStyle.setProperty("--vt-y", y.toFixed(1) + "px");
    rootStyle.setProperty("--vt-r", Math.ceil(maxR) + "px");
    try {
      document.startViewTransition(apply);
    } catch (_) {
      apply();
    }
  });

  /* ── Wire Up All Events ── */
  document.querySelectorAll(".sample-btn").forEach(function (btn) {
    btn.addEventListener("click", function () {
      loadSample(btn.dataset.sample, true, true);
    });
  });

  document.querySelectorAll(".style-card").forEach(function (card) {
    card.addEventListener("click", function () {
      setStyleAndPreset(card.dataset.style, null, true);
    });
  });

  document.querySelectorAll(".note-card").forEach(function (card) {
    card.addEventListener("click", function () {
      var st = card.dataset.tryStyle;
      var smp = card.dataset.trySample;
      if (st) {
        setStyleAndPreset(st, null, !smp);
      }
      if (smp) {
        loadSample(smp, false, true);
      }
      var ws = $("workshop");
      if (ws) ws.scrollIntoView({ behavior: prefersReducedMotion() ? "auto" : "smooth", block: "start" });
    });
  });

  Object.keys(sliders).forEach(function (k) {
    var item = sliders[k];
    item.el.addEventListener("input", function () {
      var v = parseFloat(item.el.value);
      state[k] = v;
      item.val.textContent = item.fmt(v);
      state.preset = null;
      document.querySelectorAll(".preset-pill").forEach(function (p) {
        p.setAttribute("aria-pressed", "false");
      });
      scheduleCompute(140, false);
    });
  });

  chkInvert.addEventListener("change", function () {
    state.invert = chkInvert.checked;
    scheduleCompute(0, true);
  });

  $("resetBtn").addEventListener("click", function () {
    state.invert = false;
    setStyleAndPreset(state.style, null, true);
    showToast("已重置当前风格默认参数");
  });

  colorPicker.addEventListener("input", function () {
    applyCustomHex(colorPicker.value);
  });

  hexInput.addEventListener("change", function () {
    if (!applyCustomHex(hexInput.value)) {
      hexInput.value = state.spotHex;
      showToast("请输入 6 位十六进制色值，如 #E46C34");
    }
  });

  document.querySelectorAll(".dark-dot").forEach(function (dot) {
    dot.addEventListener("click", function () {
      state.darkHex = dot.dataset.dark;
      document.querySelectorAll(".dark-dot").forEach(function (d) {
        d.setAttribute("aria-pressed", d === dot ? "true" : "false");
      });
      renderColorized();
    });
  });

  document.querySelectorAll('[data-view].seg-btn').forEach(function (btn) {
    btn.addEventListener("click", function () {
      setViewMode(btn.dataset.view);
    });
  });

  document.querySelectorAll('[data-bg].seg-btn').forEach(function (btn) {
    btn.addEventListener("click", function () {
      proofStage.setAttribute("data-bg", btn.dataset.bg);
      document.querySelectorAll('[data-bg].seg-btn').forEach(function (b) {
        b.setAttribute("aria-pressed", b === btn ? "true" : "false");
      });
    });
  });

  fileInput.addEventListener("change", function () {
    if (fileInput.files && fileInput.files[0]) {
      loadLocalFile(fileInput.files[0]);
      fileInput.value = "";
    }
  });

  /* Drag-and-drop onto proofing stage */
  ["dragenter", "dragover"].forEach(function (evt) {
    proofStage.addEventListener(evt, function (ev) {
      ev.preventDefault();
      proofStage.classList.add("is-dragging");
    });
  });
  ["dragleave", "drop"].forEach(function (evt) {
    proofStage.addEventListener(evt, function (ev) {
      ev.preventDefault();
      proofStage.classList.remove("is-dragging");
    });
  });
  proofStage.addEventListener("drop", function (ev) {
    var dt = ev.dataTransfer;
    if (dt && dt.files && dt.files[0]) {
      loadLocalFile(dt.files[0]);
    }
  });

  /* Clipboard Ctrl+V image paste */
  window.addEventListener("paste", function (ev) {
    var items = ev.clipboardData && ev.clipboardData.items;
    if (!items) return;
    for (var i = 0; i < items.length; i++) {
      if (items[i].type && items[i].type.indexOf("image/") === 0) {
        var f = items[i].getAsFile();
        if (f) {
          loadLocalFile(f);
          break;
        }
      }
    }
  });

  /* Space hold to peek original photo */
  window.addEventListener("keydown", function (ev) {
    if (ev.code !== "Space" || ev.repeat) return;
    var tag = (ev.target && ev.target.tagName || "").toUpperCase();
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "BUTTON" || tag === "A") return;
    ev.preventDefault();
    state.spacePeeking = true;
    canvasFrame.setAttribute("data-view", "orig");
  });
  window.addEventListener("keyup", function (ev) {
    if (ev.code !== "Space" || !state.spacePeeking) return;
    state.spacePeeking = false;
    canvasFrame.setAttribute("data-view", state.view);
  });

  $("exportPngBtn").addEventListener("click", exportFullPng);
  $("exportCollageBtn").addEventListener("click", exportCollage2x2);
  $("copyPngBtn").addEventListener("click", copyPosterToClipboard);

  var copyCliBtn = $("copyCliBtn");
  if (copyCliBtn) {
    copyCliBtn.addEventListener("click", function () {
      var txt = [
        "git clone https://github.com/QIXIANG-258/cowboy_bebop_style.git",
        "cd cowboy_bebop_style && pip install -r requirements.txt",
        "python ui/server.py"
      ].join("\n");
      if (navigator.clipboard) {
        navigator.clipboard.writeText(txt).then(function () {
          showToast("已复制命令行指令");
        }).catch(function () {
          showToast("请手动选中复制");
        });
      }
    });
  }

  /* ── Quiet daily-deduped visit ping to universe.qxtime.dev ── */
  (function pingVisit() {
    try {
      if (location.hostname === "127.0.0.1" || location.hostname === "localhost") return;
      var today = new Date().toISOString().slice(0, 10);
      var key = "qx_visit_bebop";
      if (localStorage.getItem(key) === today) return;
      localStorage.setItem(key, today);
      fetch("https://universe.qxtime.dev/api/visits?site=bebop", {
        method: "POST",
        mode: "cors",
        keepalive: true
      }).catch(function () {});
    } catch (_) {}
  })();

  /* ── M4 & M5: One-shot Scroll Reveals & Footer Cowboy Typewriter ── */
  function initMotionObservers() {
    var cardGroups = [
      document.querySelectorAll(".cards-4 .bebop-reveal"),
      document.querySelectorAll(".pipe-grid .bebop-reveal"),
      document.querySelectorAll(".tech-callout.bebop-reveal")
    ];
    var footerCowboy = $("footerCowboy");

    if (!("IntersectionObserver" in window) || prefersReducedMotion()) {
      cardGroups.forEach(function (list) {
        list.forEach(function (el) { el.classList.add("is-visible"); });
      });
      if (footerCowboy) footerCowboy.classList.add("is-visible");
      return;
    }

    var revealIO = new IntersectionObserver(function (entries) {
      entries.forEach(function (entry) {
        if (!entry.isIntersecting) return;
        entry.target.classList.add("is-visible");
        revealIO.unobserve(entry.target);
      });
    }, { threshold: 0.12 });

    cardGroups.forEach(function (list) {
      list.forEach(function (el, idx) {
        if (!el.style.getPropertyValue("--stagger-delay")) {
          el.style.setProperty("--stagger-delay", (idx * 45) + "ms");
        }
        revealIO.observe(el);
      });
    });

    if (footerCowboy) {
      var footerTarget = footerCowboy.closest(".site-footer") || footerCowboy.parentElement || footerCowboy;
      var cowboyIO = new IntersectionObserver(function (entries) {
        entries.forEach(function (entry) {
          if (!entry.isIntersecting) return;
          footerCowboy.classList.add("is-visible");
          cowboyIO.unobserve(footerTarget);
        });
      }, { threshold: 0.1 });
      cowboyIO.observe(footerTarget);
    }
  }

  /* ── Boot ── */
  buildSwatches();
  setSplitPct(28);
  bindSplitDrag();
  syncThemeButton();
  setStyleAndPreset("poster", "clean", false);
  selectSpotById("spike", false);
  initMotionObservers();
  loadSample("water_tower", false, false);
})();
