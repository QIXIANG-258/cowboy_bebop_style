'use strict';

/* ============================================================
   星际牛仔 1-bit / 3-tone 滤镜 —— 前端（v7 全面升级版）
   * 分层掩码缓存 + 0ms 客户端实时换色（主色 + 暗部底色）
   * AbortController 取消过期请求，连拖滑杆不排队
   * 画布滚轮缩放 / 拖拽平移 / 双击 1:1 / 按住 Space 临时看原图
   * 全区域对比拖拽 / 画布衬底切换 / 一键复制剪贴板 / 2×2 四格海报
   ============================================================ */

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => Array.from(r.querySelectorAll(s));

const state = {
  id: null,
  src: '',
  out: '',
  style: 'poster',
  preset: 'clean',
  color: [228, 108, 52],
  darkColor: [0, 0, 0],
  params: {},
  invert: false,
  view: 'out',
  seq: 0,
  busy: 0,
  custom: false,
  imgW: 0,
  imgH: 0,
  name: '',
  // 0ms 本地换色缓存
  levels: null,      // Uint8Array (0/1/2)
  maskW: 0,
  maskH: 0,
  // 缩放与平移（zoom=0 表示适应画布）
  zoom: 0,
  panX: 0,
  panY: 0,
  peeking: false,
  sampleNames: [],
  sampleIdx: -1,
};

const CAN_INVERT = { poster: 1, ink: 1, spotlight: 1, cel: 1 };

/* ------------------------------------------------------------
   参数表与预设表（与后端 bebop_core.STYLE_PRESETS 同步）
   ------------------------------------------------------------ */

const P = (key, label, min, max, step, def, hint) =>
  ({ key, label, min, max, step, def, hint });

const CORE_SLIDERS_BASE = [
  P('shadow_bias', '暗部偏移', -0.35, 0.35, 0.01, 0.00, '左多色 · 右更黑'),
  P('cleanliness', '画面纯净度', 0.00, 1.00, 0.01, 0.52, '越高越圆润无噪点'),
  P('local_detail', '五官 / 立体', 0.00, 1.00, 0.01, 0.45, '保留暗部轮廓层次'),
  P('chroma_pop', '色彩分离', 0.00, 1.00, 0.05, 0.35, '红花/橘猫跳出背景'),
  P('vignette_fix', '背景去暗角', 0.00, 1.00, 0.05, 0.65, '消除天空假色带'),
];

const CORE_SLIDERS_INK = [
  ...CORE_SLIDERS_BASE,
  P('ink_strength', '漫画补线', 0.00, 1.00, 0.01, 0.42, '0=纯双色分界'),
  P('ink_width', '补线粗细', 1.0, 4.0, 0.1, 1.9, ''),
];

let PRESET_VALUES = {
  poster: {
    clean:    { shadow_bias: 0.00, cleanliness: 0.52, local_detail: 0.45, chroma_pop: 0.35, vignette_fix: 0.65, ink_strength: 0.00, ink_width: 1.8 },
    bold:     { shadow_bias: 0.06, cleanliness: 0.75, local_detail: 0.32, chroma_pop: 0.35, vignette_fix: 0.70, ink_strength: 0.00, ink_width: 1.8 },
    vivid:    { shadow_bias:-0.04, cleanliness: 0.42, local_detail: 0.58, chroma_pop: 0.55, vignette_fix: 0.75, ink_strength: 0.00, ink_width: 1.8 },
    contrast: { shadow_bias: 0.05, cleanliness: 0.48, local_detail: 0.25, chroma_pop: 0.20, vignette_fix: 0.30, ink_strength: 0.00, ink_width: 1.8 },
  },
  ink: {
    classic:  { shadow_bias: 0.00, cleanliness: 0.50, local_detail: 0.45, chroma_pop: 0.35, vignette_fix: 0.65, ink_strength: 0.42, ink_width: 1.9 },
    fine:     { shadow_bias:-0.02, cleanliness: 0.35, local_detail: 0.55, chroma_pop: 0.40, vignette_fix: 0.65, ink_strength: 0.58, ink_width: 1.5 },
    bold:     { shadow_bias: 0.06, cleanliness: 0.68, local_detail: 0.35, chroma_pop: 0.35, vignette_fix: 0.70, ink_strength: 0.32, ink_width: 2.6 },
  },
  spotlight: {
    bebop:    { shadow_bias: 0.00, cleanliness: 0.50, local_detail: 0.48, chroma_pop: 0.40, vignette_fix: 0.80, ink_strength: 0.38, ink_width: 1.8 },
    pure:     { shadow_bias: 0.00, cleanliness: 0.55, local_detail: 0.48, chroma_pop: 0.40, vignette_fix: 0.80, ink_strength: 0.00, ink_width: 1.8 },
    drama:    { shadow_bias: 0.10, cleanliness: 0.60, local_detail: 0.42, chroma_pop: 0.45, vignette_fix: 0.90, ink_strength: 0.30, ink_width: 2.1 },
  },
  cel: {
    anime:    { shadow_bias: 0.00, cleanliness: 0.50, local_detail: 0.42, chroma_pop: 0.35, vignette_fix: 0.65, ink_strength: 0.35, ink_width: 1.8 },
    clean:    { shadow_bias: 0.00, cleanliness: 0.58, local_detail: 0.38, chroma_pop: 0.35, vignette_fix: 0.65, ink_strength: 0.00, ink_width: 1.8 },
    vivid:    { shadow_bias:-0.04, cleanliness: 0.42, local_detail: 0.52, chroma_pop: 0.50, vignette_fix: 0.75, ink_strength: 0.48, ink_width: 1.6 },
  },
};

const STYLE_DEFS = {
  poster: {
    name: '双色界线',
    desc: '零额外描线：黑与纯色的平滑分界本身即清晰轮廓（推荐）',
    presets: ['clean', 'bold', 'vivid', 'contrast'],
    params: CORE_SLIDERS_BASE,
  },
  ink: {
    name: '硬边漫线',
    desc: '双色界线 + 稀疏连贯的彩色边界漫画线（无等高线噪点）',
    presets: ['classic', 'fine', 'bold'],
    params: CORE_SLIDERS_INK,
  },
  spotlight: {
    name: '主体压黑',
    desc: '虚化背景与天空压成纯黑，飞鸟/猫/人像/花丛海报专用',
    presets: ['bebop', 'pure', 'drama'],
    params: CORE_SLIDERS_INK,
  },
  cel: {
    name: '三阶赛璐璐',
    desc: '墨黑 + 深主色 + 亮高光三色平涂（复刻星际牛仔分格海报）',
    presets: ['anime', 'clean', 'vivid'],
    params: CORE_SLIDERS_INK,
  },
};

const COLORS = [
  { name: 'spike 橙', hex: '#e46c34' },
  { name: 'faye 品红', hex: '#e040a0' },
  { name: 'jet 军绿', hex: '#6e9a48' },
  { name: 'ed 土黄', hex: '#e8c858' },
  { name: 'vicious 暗红', hex: '#b02838' },
  { name: '深夜蓝', hex: '#2060a8' },
  { name: '青', hex: '#2fa8a0' },
  { name: '米白', hex: '#ece2cd' },
];

const DARK_COLORS = [
  { name: '纯黑（标准 1-bit）', hex: '#000000' },
  { name: '墨夜蓝', hex: '#0b101a' },
  { name: '炭墨黑', hex: '#161418' },
  { name: '复古暗棕', hex: '#1a100c' },
];

const parseHex = raw => {
  const s = String(raw || '').trim().replace(/^#/, '');
  if (/^[0-9a-fA-F]{6}$/.test(s)) {
    return [0, 2, 4].map(i => parseInt(s.slice(i, i + 2), 16));
  }
  if (/^[0-9a-fA-F]{3}$/.test(s)) {
    return [0, 1, 2].map(i => parseInt(s[i] + s[i], 16));
  }
  return null;
};
const hex2rgb = h => parseHex(h) || [228, 108, 52];
const rgb2hex = c => '#' + c.map(v => Math.max(0, Math.min(255, v | 0)).toString(16).padStart(2, '0')).join('');

/* ------------------------------------------------------------
   轻提示 Toast
   ------------------------------------------------------------ */

let toastTimer = null;
function showToast(msg, isErr = false) {
  const el = $('#toast');
  if (!el) return;
  el.textContent = msg;
  el.classList.toggle('err', !!isErr);
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, isErr ? 3600 : 2200);
}

/* ------------------------------------------------------------
   API & 0ms 客户端实时换色引擎
   ------------------------------------------------------------ */

async function api(path, opt) {
  const r = await fetch(path, opt);
  if (!r.ok) {
    let msg = r.status + ' ' + r.statusText;
    try { msg = (await r.json()).error || msg; } catch (_) {}
    throw new Error(msg);
  }
  return r.json();
}

const _recolorCanvas = document.createElement('canvas');
const _recolorCtx = _recolorCanvas.getContext('2d', { willReadFrequently: true });

/* 与 bebop_core.palette_for() 逐字节对齐 */
function paletteFor(color, style, darkColor) {
  const dk = darkColor || [0, 0, 0];
  if (style !== 'cel') return [dk, color];
  const mid = [
    Math.min(255, Math.max(0, Math.trunc(color[0] * 0.76))),
    Math.min(255, Math.max(0, Math.trunc(color[1] * 0.76))),
    Math.min(255, Math.max(0, Math.trunc(color[2] * 0.76))),
  ];
  const hi = [
    Math.min(255, Math.max(0, Math.trunc(color[0] * 0.65 + 255 * 0.35))),
    Math.min(255, Math.max(0, Math.trunc(color[1] * 0.65 + 248 * 0.35))),
    Math.min(255, Math.max(0, Math.trunc(color[2] * 0.65 + 232 * 0.35))),
  ];
  return [dk, mid, hi];
}

function decodeMaskToLevels(maskUrl, seq) {
  return new Promise(resolve => {
    if (!maskUrl) { resolve(false); return; }
    const im = new Image();
    im.onload = () => {
      if (seq !== state.seq) { resolve(false); return; }
      const w = im.naturalWidth, h = im.naturalHeight;
      _recolorCanvas.width = w;
      _recolorCanvas.height = h;
      _recolorCtx.drawImage(im, 0, 0);
      const data = _recolorCtx.getImageData(0, 0, w, h).data;
      const lv = new Uint8Array(w * h);
      for (let i = 0, p = 0; i < lv.length; i++, p += 4) {
        const v = data[p];
        lv[i] = v < 64 ? 0 : (v < 192 ? 1 : 2);
      }
      state.levels = lv;
      state.maskW = w;
      state.maskH = h;
      resolve(true);
    };
    im.onerror = () => resolve(false);
    im.src = maskUrl;
  });
}

function recolorLocal() {
  if (!state.levels || !state.maskW || !state.maskH) return false;
  const t0 = performance.now();
  const w = state.maskW, h = state.maskH;
  _recolorCanvas.width = w;
  _recolorCanvas.height = h;
  const imgData = _recolorCtx.createImageData(w, h);
  const dst = imgData.data;
  const lv = state.levels;
  const pal = paletteFor(state.color, state.style, state.darkColor);
  const maxIdx = pal.length - 1;
  for (let i = 0, p = 0; i < lv.length; i++, p += 4) {
    const rgb = pal[lv[i] <= maxIdx ? lv[i] : maxIdx];
    dst[p] = rgb[0];
    dst[p + 1] = rgb[1];
    dst[p + 2] = rgb[2];
    dst[p + 3] = 255;
  }
  _recolorCtx.putImageData(imgData, 0, 0);
  const url = _recolorCanvas.toDataURL('image/png');
  state.out = url;
  $('#imgOut').src = url;
  if (state.view === 'out' && !state.peeking) {
    $('#imgSolo').src = url;
  }
  const dt = Math.max(0, Math.round(performance.now() - t0));
  $('#stat').textContent = dt <= 1 ? '0 ms 实时换色' : (dt + ' ms 实时换色');
  return true;
}

/* ------------------------------------------------------------
   渲染调度（带 AbortController 取消过期请求）
   ------------------------------------------------------------ */

function payload(maxSide) {
  const style = state.invert && CAN_INVERT[state.style]
    ? state.style + '-reverse' : state.style;
  return {
    id: state.id,
    style,
    preset: state.preset,
    color: state.color,
    dark_color: state.darkColor,
    params: state.params,
    max_side: maxSide,
  };
}

let renderTimer = null;
let renderAbort = null;

function scheduleRender(delay = 100) {
  clearTimeout(renderTimer);
  renderTimer = setTimeout(doRender, delay);
}

function setActionEnabled(on) {
  $('#btnExport').disabled = !on;
  $('#btnCopy').disabled = !on;
  $('#btnCollage').disabled = !on;
}

async function doRender() {
  if (!state.id) return;
  if (renderAbort) {
    try { renderAbort.abort(); } catch (_) {}
  }
  renderAbort = new AbortController();
  const my = ++state.seq;
  state.busy++;
  $('#busy').hidden = false;
  $('#busy').classList.add('on');

  try {
    const d = await api('/api/render', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload(1000)),
      signal: renderAbort.signal,
    });
    if (my !== state.seq) return;
    state.out = d.src;
    $('#imgOut').src = d.src;
    if (!state.peeking) $('#imgSolo').src = state.view === 'src' ? state.src : d.src;
    $('#dims').textContent = d.w + ' × ' + d.h;
    $('#darkInfo').textContent = '黑 ' + (d.dark * 100).toFixed(1) + '%';
    $('#stat').textContent = d.cached ? (d.ms + ' ms (缓存)') : (d.ms + ' ms');
    showStage();
    setActionEnabled(true);
    // 异步解码轻量分层掩码，供后续 0ms 本地换色
    if (d.mask) decodeMaskToLevels(d.mask, my);
  } catch (e) {
    if (e.name === 'AbortError') return;
    if (my === state.seq) {
      $('#stat').textContent = '出错：' + e.message;
      showToast('渲染失败：' + e.message, true);
    }
  } finally {
    state.busy--;
    if (state.busy <= 0) {
      state.busy = 0;
      $('#busy').classList.remove('on');
      setTimeout(() => { if (!state.busy) $('#busy').hidden = true; }, 150);
    }
  }
}

/* ------------------------------------------------------------
   舞台视图 + 缩放 / 平移 + Space 原图预览
   ------------------------------------------------------------ */

function updateHintText() {
  const el = $('#stageHint');
  if (!el) return;
  if (state.view === 'split') {
    el.textContent = '在画布任意位置点击或拖动即可左右对比 · 按住 Space 临时看原图 · 1/2/3 切视图';
  } else {
    el.textContent = '滚轮缩放画布 · 双击 1:1 检视 · 放大后拖拽平移 · 按住 Space 看原图 · 换色 0ms 实时生效';
  }
}

function applyZoomTransform() {
  const vp = $('#soloViewport');
  const img = $('#imgSolo');
  const btn = $('#btnZoomReset');
  if (!img || !vp) return;
  if (state.zoom <= 0) {
    img.style.maxWidth = '100%';
    img.style.maxHeight = '100%';
    img.style.transform = '';
    vp.classList.remove('pannable', 'panning');
    if (btn) btn.textContent = '适应';
  } else {
    img.style.maxWidth = 'none';
    img.style.maxHeight = 'none';
    img.style.transform = `translate(${state.panX}px, ${state.panY}px) scale(${state.zoom})`;
    vp.classList.add('pannable');
    if (btn) btn.textContent = Math.round(state.zoom * 100) + '%';
  }
}

function setZoom(z, resetPan = false) {
  if (z <= 0) {
    state.zoom = 0;
    state.panX = 0;
    state.panY = 0;
  } else {
    state.zoom = Math.max(0.25, Math.min(4.0, z));
    if (resetPan) { state.panX = 0; state.panY = 0; }
  }
  applyZoomTransform();
}

function stepZoom(dir) {
  if (!state.out) return;
  if (state.view === 'split') setView('out');
  const steps = [0.25, 0.5, 0.75, 1.0, 1.5, 2.0, 3.0, 4.0];
  let cur = state.zoom;
  if (cur <= 0) {
    const img = $('#imgSolo');
    cur = (img && img.naturalWidth) ? (img.getBoundingClientRect().width / img.naturalWidth) : 1.0;
  }
  const next = dir > 0
    ? (steps.find(s => s > cur + 0.04) || 4.0)
    : ([...steps].reverse().find(s => s < cur - 0.04) || 0.25);
  setZoom(next);
}

function showStage() {
  const has = !!state.out;
  $('#empty').hidden = has;
  const split = state.view === 'split' && !state.peeking;
  $('#cmp').hidden = !has || !split;
  $('#soloViewport').hidden = !has || split;
  $('#peekBanner').hidden = !has || !state.peeking;

  if (!split && has) {
    $('#imgSolo').src = (state.peeking || state.view === 'src') ? state.src : state.out;
    applyZoomTransform();
  }
  if (split) {
    syncCmpBox();
    setSplit(splitPct);
  }
  updateHintText();
}

function setView(v) {
  state.view = v;
  $$('#viewSeg button').forEach(x => x.classList.toggle('on', x.dataset.view === v));
  showStage();
}

/* ------------------------------------------------------------
   加载图片
   ------------------------------------------------------------ */

async function loadFile(file) {
  if (!file) return;
  if (!file.type || !file.type.startsWith('image/')) {
    showToast('仅支持图片文件（JPG / PNG / WebP / BMP）', true);
    return;
  }
  $('#stat').textContent = '读取中…';
  try {
    const raw = await file.arrayBuffer();
    const d = await api('/api/upload', {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: raw,
    });
    d.name = file.name || '粘贴的图片';
    state.custom = true;
    state.sampleIdx = -1;
    applyImage(d);
    $$('#samples button').forEach(b => b.classList.remove('on'));
    await doRender();
  } catch (e) {
    $('#stat').textContent = '';
    showToast('图片导入失败：' + e.message, true);
  }
}

async function loadSample(name, btn) {
  $('#stat').textContent = '读取中…';
  $$('#samples button').forEach(b => b.classList.remove('on'));
  if (btn) {
    btn.classList.add('on');
    btn.scrollIntoView({ behavior: 'smooth', inline: 'nearest', block: 'nearest' });
  }
  state.sampleIdx = state.sampleNames.indexOf(name);
  try {
    const d = await api('/api/pick', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name }),
    });
    d.name = d.name || name;
    state.custom = false;
    applyImage(d);
    await doRender();
  } catch (e) {
    $('#stat').textContent = '';
    showToast('读取样片失败：' + e.message, true);
  }
}

function applyImage(d) {
  state.id = d.id;
  state.src = d.src;
  state.out = '';
  state.levels = null;
  state.maskW = 0;
  state.maskH = 0;
  state.imgW = d.w || 0;
  state.imgH = d.h || 0;
  state.zoom = 0;
  state.panX = 0;
  state.panY = 0;
  if (d.name) state.name = d.name;
  window.__lastId = d.id;
  $('#imgSrc').src = d.src;
  $('#soloViewport').hidden = true;
  $('#cmp').hidden = true;
  $('#empty').hidden = true;
  $('#dims').textContent = d.w + ' × ' + d.h;
  $('#darkInfo').textContent = '';
  setActionEnabled(false);
  syncDrop();
  syncCmpBox();
}

function syncDrop() {
  const drop = $('#drop');
  const has = !!state.id;
  drop.classList.toggle('has', has);
  $('#dropEmpty').hidden = has;
  $('#dropPrev').hidden = !has;
  if (!has) return;
  $('#dropThumb').src = state.src;
  $('#dropName').textContent = state.name || '未命名';
  $('#dropName').title = state.name || '';
  $('#dropTag').textContent = state.custom ? '导入' : '样片';
}

/* ------------------------------------------------------------
   控件构建
   ------------------------------------------------------------ */

function buildStyles() {
  const box = $('#styles');
  box.innerHTML = '';
  Object.entries(STYLE_DEFS).forEach(([key, def]) => {
    const b = document.createElement('button');
    b.textContent = def.name;
    b.title = def.desc;
    b.dataset.style = key;
    b.onclick = () => setStyle(key);
    box.appendChild(b);
  });
  syncStyles();
}

function syncStyles() {
  $$('#styles button').forEach(b =>
    b.classList.toggle('on', b.dataset.style === state.style));
}

function buildPresets() {
  const box = $('#presets');
  const def = STYLE_DEFS[state.style];
  box.innerHTML = '';
  if (!def.presets.length) {
    $('#presetRow').hidden = true;
    return;
  }
  $('#presetRow').hidden = false;
  def.presets.forEach(name => {
    const b = document.createElement('button');
    b.textContent = name;
    b.dataset.preset = name;
    b.onclick = () => setPreset(name);
    box.appendChild(b);
  });
  syncPresets();
}

function syncPresets() {
  $$('#presets button').forEach(b =>
    b.classList.toggle('on', b.dataset.preset === state.preset));
}

function buildSwatches() {
  const box = $('#swatches');
  box.innerHTML = '';
  COLORS.forEach(c => {
    const b = document.createElement('button');
    b.style.background = c.hex;
    b.title = c.name + ' (' + c.hex + ')';
    b.dataset.hex = c.hex;
    b.onclick = () => setColor(hex2rgb(c.hex));
    box.appendChild(b);
  });

  const dbox = $('#darkSwatches');
  dbox.innerHTML = '';
  DARK_COLORS.forEach(c => {
    const b = document.createElement('button');
    b.style.background = c.hex;
    b.title = c.name + ' (' + c.hex + ')';
    b.dataset.hex = c.hex;
    b.onclick = () => setDarkColor(hex2rgb(c.hex));
    dbox.appendChild(b);
  });

  syncSwatches();
}

function syncSwatches() {
  const hex = rgb2hex(state.color);
  const hexIn = $('#colorHex');
  if (document.activeElement !== hexIn) hexIn.value = hex;
  $('#colorPick').value = hex;
  document.documentElement.style.setProperty('--live', hex);
  $$('#swatches button').forEach(b =>
    b.classList.toggle('on', b.dataset.hex === hex));

  const dhex = rgb2hex(state.darkColor);
  $$('#darkSwatches button').forEach(b =>
    b.classList.toggle('on', b.dataset.hex === dhex));
}

function currentPresetDefaults() {
  const byStyle = PRESET_VALUES[state.style] || {};
  return byStyle[state.preset] || {};
}

function buildSliders() {
  const box = $('#sliders');
  const def = STYLE_DEFS[state.style];
  const pdefs = currentPresetDefaults();
  box.innerHTML = '';
  def.params.forEach(p => {
    const val = state.params[p.key] !== undefined
      ? state.params[p.key]
      : (pdefs[p.key] !== undefined ? pdefs[p.key] : p.def);
    const wrap = document.createElement('div');
    wrap.className = 'sl';
    wrap.innerHTML =
      '<div class="sl-top"><span>' + p.label +
      (p.hint ? '<em>' + p.hint + '</em>' : '') +
      '</span><b>' + fmt(p, val) + '</b></div>';
    const inp = document.createElement('input');
    inp.type = 'range';
    inp.min = p.min; inp.max = p.max; inp.step = p.step;
    inp.value = val;
    inp.dataset.key = p.key;
    inp.oninput = () => {
      const v = p.step >= 1 ? parseInt(inp.value, 10) : parseFloat(inp.value);
      state.params[p.key] = v;
      wrap.querySelector('b').textContent = fmt(p, v);
      scheduleRender(95);
    };
    wrap.appendChild(inp);
    box.appendChild(wrap);
  });
}

const fmt = (p, v) => {
  if (p.step >= 1) return String(v);
  const digits = p.step < 0.001 ? 4 : p.step < 0.01 ? 3 : p.step < 0.1 ? 2 : 1;
  const s = Number(v).toFixed(digits);
  return (p.min < 0 && Number(v) > 0) ? '+' + s : s;
};

function syncInvert() {
  const btn = $('#btnInvert');
  const can = !!CAN_INVERT[state.style];
  btn.disabled = !can;
  btn.classList.toggle('on', can && state.invert);
  btn.querySelector('span').textContent = can && state.invert ? '开' : '关';
}

/* ------------------------------------------------------------
   切换控制
   ------------------------------------------------------------ */

function setStyle(key) {
  if (state.style === key) return;
  state.style = key;
  state.params = {};
  state.preset = STYLE_DEFS[key].presets[0] || '';
  if (!CAN_INVERT[key]) state.invert = false;
  syncStyles();
  buildPresets();
  buildSliders();
  syncInvert();
  scheduleRender(0);
}

function setPreset(name) {
  if (state.preset === name) return;
  state.preset = name;
  state.params = {};
  syncPresets();
  buildSliders();
  scheduleRender(0);
}

function setColor(rgb) {
  state.color = rgb;
  syncSwatches();
  if (!state.id) return;
  // 0ms 客户端实时换色，完全不发网络请求；仅在 mask 尚未解码完成时回退后端
  if (!recolorLocal()) scheduleRender(60);
}

function setDarkColor(rgb) {
  state.darkColor = rgb;
  syncSwatches();
  if (!state.id) return;
  if (!recolorLocal()) scheduleRender(60);
}

/* ------------------------------------------------------------
   对比分隔线（整个对比图区域可点可拖）
   ------------------------------------------------------------ */

let splitPct = 50;
const wrapEl = $('#canvasWrap');

function syncCmpBox() {
  const box = $('#cmpBox');
  const w = wrapEl.clientWidth, h = wrapEl.clientHeight;
  if (!w || !h || !state.imgW || !state.imgH) {
    box.style.width = w ? w + 'px' : '';
    box.style.height = h ? h + 'px' : '';
    return;
  }
  const a = state.imgW / state.imgH;
  let bw = w, bh = w / a;
  if (bh > h) { bh = h; bw = h * a; }
  box.style.width = Math.round(bw) + 'px';
  box.style.height = Math.round(bh) + 'px';
}

function setSplit(pct) {
  splitPct = Math.max(0, Math.min(100, pct));
  syncCmpBox();
  $('#imgOut').style.clipPath = 'inset(0 0 0 ' + splitPct + '%)';
  $('#divider').style.left = splitPct + '%';
}

window.addEventListener('resize', () => { if (state.view === 'split') syncCmpBox(); });

function initSplit() {
  const box = $('#cmpBox');
  let dragging = false;

  const pct = e => {
    const r = box.getBoundingClientRect();
    return ((e.clientX - r.left) / r.width) * 100;
  };

  box.addEventListener('pointerdown', e => {
    if (e.button !== 0) return;
    dragging = true;
    box.setPointerCapture(e.pointerId);
    setSplit(pct(e));
    e.preventDefault();
  });
  box.addEventListener('pointermove', e => {
    if (dragging) setSplit(pct(e));
  });
  const stop = e => {
    if (!dragging) return;
    dragging = false;
    try { box.releasePointerCapture(e.pointerId); } catch (_) {}
  };
  box.addEventListener('pointerup', stop);
  box.addEventListener('pointercancel', stop);
}

/* ------------------------------------------------------------
   画布缩放与拖拽平移
   ------------------------------------------------------------ */

function initZoomPan() {
  const vp = $('#soloViewport');
  let dragging = false, sx = 0, sy = 0, ox = 0, oy = 0;

  vp.addEventListener('wheel', e => {
    if (!state.out) return;
    e.preventDefault();
    const img = $('#imgSolo');
    let cur = state.zoom;
    if (cur <= 0) {
      cur = (img && img.naturalWidth) ? (img.getBoundingClientRect().width / img.naturalWidth) : 1.0;
    }
    const factor = e.deltaY < 0 ? 1.15 : (1 / 1.15);
    setZoom(cur * factor);
  }, { passive: false });

  vp.addEventListener('dblclick', () => {
    if (!state.out) return;
    setZoom(state.zoom <= 0 ? 1.0 : 0, true);
  });

  vp.addEventListener('pointerdown', e => {
    if (e.button !== 0 || state.zoom <= 0) return;
    dragging = true;
    sx = e.clientX; sy = e.clientY;
    ox = state.panX; oy = state.panY;
    vp.classList.add('panning');
    vp.setPointerCapture(e.pointerId);
    e.preventDefault();
  });
  vp.addEventListener('pointermove', e => {
    if (!dragging) return;
    state.panX = ox + (e.clientX - sx);
    state.panY = oy + (e.clientY - sy);
    applyZoomTransform();
  });
  const stop = e => {
    if (!dragging) return;
    dragging = false;
    vp.classList.remove('panning');
    try { vp.releasePointerCapture(e.pointerId); } catch (_) {}
  };
  vp.addEventListener('pointerup', stop);
  vp.addEventListener('pointercancel', stop);

  $('#btnZoomIn').onclick = () => stepZoom(1);
  $('#btnZoomOut').onclick = () => stepZoom(-1);
  $('#btnZoomReset').onclick = () => setZoom(state.zoom <= 0 ? 1.0 : 0, true);
}

/* ------------------------------------------------------------
   导出 / 复制剪贴板 / 四格星际牛仔拼图
   ------------------------------------------------------------ */

function smartBaseName() {
  const raw = (state.name || 'cowboy1bit').replace(/\.[^.]+$/, '');
  return raw.replace(/[\\/:*?"<>|]/g, '_').slice(0, 48) || 'cowboy1bit';
}

function downloadBlob(blob, filename) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
}

async function doExport() {
  if (!state.id) return;
  const btn = $('#btnExport');
  btn.disabled = true;
  btn.textContent = '导出中…';
  const maxSide = parseInt($('#exportSize').value, 10) || 0;
  try {
    const r = await fetch('/api/export', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload(maxSide)),
    });
    if (!r.ok) {
      let msg = '导出失败';
      try { msg = (await r.json()).error || msg; } catch (_) {}
      throw new Error(msg);
    }
    const blob = await r.blob();
    const hex = rgb2hex(state.color).slice(1);
    const fname = `${smartBaseName()}_${state.style}_${hex}.png`;
    downloadBlob(blob, fname);
    showToast(`已导出 ${fname} (${Math.round(blob.size / 1024)} KB)`);
  } catch (e) {
    showToast('导出失败：' + e.message, true);
  } finally {
    btn.disabled = false;
    btn.textContent = '导出 PNG';
  }
}

async function doCopy() {
  if (!state.id || !state.out) return;
  const btn = $('#btnCopy');
  btn.disabled = true;
  try {
    if (!navigator.clipboard || typeof ClipboardItem === 'undefined') {
      throw new Error('当前浏览器环境不支持图片剪贴板 API');
    }
    const blob = await (await fetch(state.out)).blob();
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
    showToast('已复制到剪贴板，可直接 Ctrl+V 粘贴');
  } catch (e) {
    showToast('复制失败：' + e.message, true);
  } finally {
    btn.disabled = false;
  }
}

async function doCollage() {
  if (!state.id) return;
  const btn = $('#btnCollage');
  btn.disabled = true;
  btn.textContent = '拼图中…';
  try {
    const maxSide = parseInt($('#exportSize').value, 10) || 0;
    const panelSide = maxSide > 0 ? Math.min(1200, Math.round(maxSide / 2)) : 1000;
    const body = Object.assign(payload(panelSide), { panel_side: panelSide });
    const r = await fetch('/api/collage', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!r.ok) {
      let msg = '拼图失败';
      try { msg = (await r.json()).error || msg; } catch (_) {}
      throw new Error(msg);
    }
    const blob = await r.blob();
    const fname = `${smartBaseName()}_bebop_4panel.png`;
    downloadBlob(blob, fname);
    showToast(`已导出 2×2 四格海报 (${Math.round(blob.size / 1024)} KB)`);
  } catch (e) {
    showToast('四格海报失败：' + e.message, true);
  } finally {
    btn.disabled = false;
    btn.textContent = '四格海报';
  }
}

/* ------------------------------------------------------------
   画布衬底 & 键盘快捷键 & 全局拖放
   ------------------------------------------------------------ */

function setBackdrop(bg) {
  wrapEl.dataset.bg = bg;
  $$('#backdropSeg button').forEach(b => b.classList.toggle('on', b.dataset.bg === bg));
  try { localStorage.setItem('bebop_bg', bg); } catch (_) {}
}

function isTypingTarget(el) {
  if (!el) return false;
  const tag = el.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el.isContentEditable;
}

function initShortcuts() {
  window.addEventListener('keydown', e => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
      if (state.id) {
        e.preventDefault();
        doExport();
      }
      return;
    }
    if (isTypingTarget(e.target)) return;

    if (e.code === 'Space') {
      if (state.out && !e.repeat) {
        e.preventDefault();
        state.peeking = true;
        showStage();
      }
      return;
    }
    if (e.key === '1') { setView('out'); return; }
    if (e.key === '2') { setView('split'); return; }
    if (e.key === '3') { setView('src'); return; }
    if (e.key === '0') { setZoom(0, true); return; }
    if (e.key === '+' || e.key === '=') { stepZoom(1); return; }
    if (e.key === '-') { stepZoom(-1); return; }
    if (e.key.toLowerCase() === 'i') { $('#btnInvert').click(); return; }
    if (e.key.toLowerCase() === 'r') { $('#btnReset').click(); return; }
    if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
      const btns = $$('#samples button');
      if (!btns.length) return;
      e.preventDefault();
      const dir = e.key === 'ArrowRight' ? 1 : -1;
      const next = state.sampleIdx < 0
        ? (dir > 0 ? 0 : btns.length - 1)
        : (state.sampleIdx + dir + btns.length) % btns.length;
      btns[next].click();
    }
  });

  window.addEventListener('keyup', e => {
    if (e.code === 'Space' && state.peeking) {
      state.peeking = false;
      showStage();
    }
  });
  window.addEventListener('blur', () => {
    if (state.peeking) { state.peeking = false; showStage(); }
  });
}

function initGlobalDrop() {
  const overlay = $('#dropOverlay');
  let depth = 0;

  window.addEventListener('dragenter', e => {
    e.preventDefault();
    depth++;
    overlay.hidden = false;
  });
  window.addEventListener('dragover', e => e.preventDefault());
  window.addEventListener('dragleave', e => {
    e.preventDefault();
    depth = Math.max(0, depth - 1);
    if (depth === 0) overlay.hidden = true;
  });
  window.addEventListener('drop', e => {
    e.preventDefault();
    depth = 0;
    overlay.hidden = true;
    $('#drop').classList.remove('over');
    const f = e.dataTransfer && e.dataTransfer.files[0];
    if (f) loadFile(f);
  });
}

/* ------------------------------------------------------------
   初始化
   ------------------------------------------------------------ */

function init() {
  buildStyles();
  buildPresets();
  buildSwatches();
  buildSliders();
  syncInvert();
  initSplit();
  initZoomPan();
  initShortcuts();
  initGlobalDrop();

  // 画布衬底偏好
  $$('#backdropSeg button').forEach(b => {
    b.onclick = () => setBackdrop(b.dataset.bg);
  });
  try {
    const savedBg = localStorage.getItem('bebop_bg');
    if (savedBg && ['dark', 'checker', 'light'].includes(savedBg)) setBackdrop(savedBg);
  } catch (_) {}

  // 视图切换
  $$('#viewSeg button').forEach(b => {
    b.onclick = () => setView(b.dataset.view);
  });

  // 侧栏点击选择与局部悬停高亮
  const drop = $('#drop');
  const fileInput = $('#file');
  drop.onclick = () => fileInput.click();
  fileInput.onchange = () => {
    if (fileInput.files[0]) loadFile(fileInput.files[0]);
    fileInput.value = '';
  };
  ['dragenter', 'dragover'].forEach(ev =>
    drop.addEventListener(ev, e => { e.preventDefault(); drop.classList.add('over'); }));
  ['dragleave', 'drop'].forEach(ev =>
    drop.addEventListener(ev, e => { e.preventDefault(); drop.classList.remove('over'); }));

  // 横向样片带支持鼠标滚轮横滚
  const sampleStrip = $('#samples');
  sampleStrip.addEventListener('wheel', e => {
    if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
      e.preventDefault();
      sampleStrip.scrollLeft += e.deltaY;
    }
  }, { passive: false });

  // 粘贴图片
  window.addEventListener('paste', e => {
    if (isTypingTarget(e.target)) return;
    const items = Array.from(e.clipboardData?.items || []);
    const it = items.find(x => x.type.startsWith('image/'));
    if (it) loadFile(it.getAsFile());
  });

  // 实时取色器 + 可编辑十六进制色号框
  $('#colorPick').oninput = e => setColor(hex2rgb(e.target.value));
  const hexIn = $('#colorHex');
  hexIn.addEventListener('input', () => {
    const raw = hexIn.value.trim().replace(/^#/, '');
    if (/^[0-9a-fA-F]{6}$/.test(raw)) {
      setColor(parseHex(raw));
    }
  });
  hexIn.addEventListener('change', () => {
    const rgb = parseHex(hexIn.value);
    if (rgb) setColor(rgb);
    else hexIn.value = rgb2hex(state.color);
  });
  hexIn.addEventListener('blur', () => {
    hexIn.value = rgb2hex(state.color);
  });

  // 反相
  $('#btnInvert').onclick = () => {
    if (!CAN_INVERT[state.style]) return;
    state.invert = !state.invert;
    syncInvert();
    scheduleRender(0);
  };

  // 重置
  $('#btnReset').onclick = () => {
    state.params = {};
    buildSliders();
    scheduleRender(0);
  };

  // 导出 / 复制 / 四格海报
  $('#btnExport').onclick = doExport;
  $('#btnCopy').onclick = doCopy;
  $('#btnCollage').onclick = doCollage;

  loadPresets();
  loadSamples();
}

async function loadPresets() {
  try {
    const d = await api('/api/presets');
    if (d && d.presets) {
      PRESET_VALUES = d.presets;
      buildSliders();
    }
  } catch (_) {}
}

async function loadSamples() {
  try {
    const d = await api('/api/samples');
    const box = $('#samples');
    box.innerHTML = '';
    state.sampleNames = d.samples.slice(0, 12).map(s => s.name);
    d.samples.slice(0, 12).forEach(s => {
      const b = document.createElement('button');
      b.title = s.name;
      const img = document.createElement('img');
      img.src = s.thumb;
      img.loading = 'lazy';
      img.alt = s.name;
      b.appendChild(img);
      b.onclick = () => loadSample(s.name, b);
      box.appendChild(b);
    });
  } catch (_) {}
}

document.addEventListener('DOMContentLoaded', init);
