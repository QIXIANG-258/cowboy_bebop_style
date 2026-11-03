'use strict';

/* ============================================================
   星际牛仔 1-bit 滤镜 —— 前端
   渲染在 Python 侧，这里只做交互与显示。
   ============================================================ */

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => Array.from(r.querySelectorAll(s));

const state = {
  id: null,          // 服务端图片句柄
  src: '',           // 原图 dataURL（缩略）
  out: '',           // 结果 dataURL
  style: 'line',
  preset: 'line',
  color: [228, 108, 52],
  params: {},        // 用户改过的参数（覆盖预设）
  invert: false,     // 反相：交换「上色」与「留黑」两侧
  view: 'out',
  seq: 0,            // 请求序号，丢弃过期响应
  busy: 0,
  custom: false,     // 当前图是导入的还是样片（侧栏角标用）
  imgW: 0, imgH: 0,  // 原图像素尺寸（对比层按它算图片盒子）
  name: '',          // 当前图片名，显示在侧栏
};

/* 哪些风格支持反相（引擎侧有 -reverse 分支） */
const CAN_INVERT = { line: 1, mass: 1, ink: 1 };

/* ------------------------------------------------------------
   参数表
   ------------------------------------------------------------ */

const P = (key, label, min, max, step, def, hint) =>
  ({ key, label, min, max, step, def, hint });

const STYLE_DEFS = {
  line: {
    name: '区域轮廓',
    desc: '量化区域边界 → 连续墨线（推荐）',
    presets: ['line', 'dense', 'bold', 'punch'],
    params: [
      P('target_dark', '黑占比', 0.30, 0.70, 0.01, 0.50, '参考图 0.48~0.50'),
      P('k', '色阶数', 3, 8, 1, 5, '量化档位'),
      P('max_line_frac', '线条量', 0.01, 0.20, 0.005, 0.07, '墨线面积上限'),
      P('detail_frac', '五官细节', 0, 1, 0.05, 0.55, '补弱边界'),
      P('detail_budget', '细节上限', 0, 0.12, 0.005, 0.03, ''),
      P('line_frac', '线宽', 0.001, 0.010, 0.0005, 0.0035, ''),
      P('clahe', '对比增强', 0, 5, 0.5, 0, '低对比图 2~4'),
    ],
  },
  mass: {
    name: '双尺度墨块',
    desc: '大尺度定色块 + 小尺度墨线',
    presets: ['classic', 'bold'],
    params: [
      P('mass_frac', '黑块占比', 0.30, 0.75, 0.01, 0.50, ''),
      P('mid_frac', '中间块', 0, 0.5, 0.01, 0.22, ''),
      P('blur_frac', '色块尺度', 0.02, 0.09, 0.005, 0.045, ''),
      P('ink_frac', '墨线密度', 0.2, 0.9, 0.05, 0.55, ''),
      P('ink_thick_frac', '线宽', 0.001, 0.008, 0.0005, 0.003, ''),
    ],
  },
  ink: {
    name: '主体上色',
    desc: '显著性分割，只给受光面上色',
    presets: [],
    params: [
      P('target_dark', '黑占比', 0.30, 0.70, 0.01, 0.50, ''),
      P('bright_pct', '受光阈值', 0, 90, 1, 35, '主体内亮度百分位'),
      P('dark_abs', '暗块阈值', 0, 0.6, 0.01, 0, '0=关闭'),
      P('ink_frac', '墨线密度', 0.2, 0.9, 0.05, 0.55, ''),
      P('ink_thick_frac', '线宽', 0.001, 0.008, 0.0005, 0.003, ''),
      P('subj_spectral', '显著性权重', 0, 1, 0.05, 0.35, ''),
    ],
  },
  poster: {
    name: '明暗二值',
    desc: '直方图分位 + 主体压黑',
    presets: [],
    params: [
      P('tone_ratio', '黑占比', 0.30, 0.75, 0.01, 0.55, ''),
      P('ink_pct', '轮廓分位', 85, 99.5, 0.5, 96, ''),
      P('inner_pct', '内部细节', 0, 99, 1, 88, '0=关闭'),
      P('dither', '抖动', 0, 0.3, 0.01, 0.05, ''),
    ],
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

const hex2rgb = h => {
  h = h.replace('#', '');
  return [0, 2, 4].map(i => parseInt(h.slice(i, i + 2), 16));
};
const rgb2hex = c => '#' + c.map(v => v.toString(16).padStart(2, '0')).join('');

/* ------------------------------------------------------------
   API
   ------------------------------------------------------------ */

async function api(path, opt) {
  const r = await fetch(path, opt);
  if (!r.ok) {
    let msg = r.status + ' ' + r.statusText;
    try { msg = (await r.json()).error || msg; } catch (e) { /* 非 JSON */ }
    throw new Error(msg);
  }
  return r.json();
}

/* ------------------------------------------------------------
   渲染
   ------------------------------------------------------------ */

function payload(maxSide) {
  const style = state.invert && CAN_INVERT[state.style]
    ? state.style + '-reverse' : state.style;
  return {
    id: state.id,
    style,
    preset: state.preset,
    color: state.color,
    params: state.params,
    max_side: maxSide,
  };
}

let renderTimer = null;

function scheduleRender(delay = 120) {
  clearTimeout(renderTimer);
  renderTimer = setTimeout(doRender, delay);
}

async function doRender() {
  if (!state.id) return;
  const my = ++state.seq;
  state.busy++;
  $('#busy').hidden = false;
  $('#busy').classList.add('on');

  try {
    const d = await api('/api/render', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload(1000)),
    });
    if (my !== state.seq) return;          // 已经有更新的请求，丢弃
    state.out = d.src;
    $('#imgOut').src = d.src;
    $('#imgSolo').src = d.src;
    $('#dims').textContent = d.w + ' × ' + d.h;
    $('#darkInfo').textContent = '黑 ' + (d.dark * 100).toFixed(1) + '%';
    $('#stat').textContent = d.ms + ' ms';
    showStage();
    $('#btnExport').disabled = false;
  } catch (e) {
    if (my === state.seq) $('#stat').textContent = '出错：' + e.message;
  } finally {
    state.busy--;
    if (state.busy <= 0) {
      state.busy = 0;
      $('#busy').classList.remove('on');
      setTimeout(() => { if (!state.busy) $('#busy').hidden = true; }, 160);
    }
  }
}

function showStage() {
  const has = !!state.out;
  $('#empty').hidden = has;
  const split = state.view === 'split';
  $('#cmp').hidden = !has || !split;
  $('#imgSolo').hidden = !has || split;
  if (!split && has) {
    $('#imgSolo').src = state.view === 'src' ? state.src : state.out;
  }
  if (split) { syncCmpBox(); setSplit(splitPct); }
}

/* ------------------------------------------------------------
   加载图片
   ------------------------------------------------------------ */

async function loadFile(file) {
  if (!file || !file.type.startsWith('image/')) return;
  $('#stat').textContent = '读取中…';
  const raw = await file.arrayBuffer();
  const d = await api('/api/upload', {
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream' },
    body: raw,
  });
  d.name = file.name || '粘贴的图片';
  state.custom = true;
  applyImage(d);
  $$('#samples button').forEach(b => b.classList.remove('on'));
  await doRender();
}

async function loadSample(name, btn) {
  $('#stat').textContent = '读取中…';
  $$('#samples button').forEach(b => b.classList.remove('on'));
  if (btn) btn.classList.add('on');
  const d = await api('/api/pick', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name }),
  });
  d.name = d.name || name;
  state.custom = false;
  applyImage(d);
  await doRender();
}

function applyImage(d) {
  state.id = d.id;
  state.src = d.src;
  state.out = '';
  state.imgW = d.w || 0;
  state.imgH = d.h || 0;
  if (d.name) state.name = d.name;
  window.__lastId = d.id;          // 给验收探针读，便于直测导出接口
  $('#imgSrc').src = d.src;
  $('#imgSolo').hidden = true;
  $('#cmp').hidden = true;
  $('#empty').hidden = true;
  $('#dims').textContent = d.w + ' × ' + d.h;
  $('#darkInfo').textContent = '';
  syncDrop();
  syncCmpBox();
}

/* 侧栏「图片」区：载入前是虚线拖放框，载入后换成当前图的缩略卡片。
   早期这里永远是「拖入图片 / 点击选择」，导入外部图片后侧栏毫无反应 ——
   用户看不出自己导的图到底进去了没有。 */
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
    b.title = c.name;
    b.dataset.hex = c.hex;
    b.onclick = () => setColor(hex2rgb(c.hex));
    box.appendChild(b);
  });
  syncSwatches();
}

function syncSwatches() {
  const hex = rgb2hex(state.color);
  $('#colorHex').textContent = hex;
  $('#colorPick').value = hex;
  $$('#swatches button').forEach(b =>
    b.classList.toggle('on', b.dataset.hex === hex));
}

function buildSliders() {
  const box = $('#sliders');
  const def = STYLE_DEFS[state.style];
  box.innerHTML = '';
  def.params.forEach(p => {
    const val = state.params[p.key] !== undefined ? state.params[p.key] : p.def;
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
      scheduleRender(110);
    };
    wrap.appendChild(inp);
    box.appendChild(wrap);
  });
}

const fmt = (p, v) => (p.step >= 1 ? String(v) : Number(v).toFixed(
  p.step < 0.001 ? 4 : p.step < 0.01 ? 3 : 2));

function syncInvert() {
  const btn = $('#btnInvert');
  const can = !!CAN_INVERT[state.style];
  btn.disabled = !can;
  btn.classList.toggle('on', can && state.invert);
  btn.querySelector('span').textContent = can && state.invert ? '开' : '关';
  $('#invertRow').hidden = false;
}

/* ------------------------------------------------------------
   切换
   ------------------------------------------------------------ */

function setStyle(key) {
  if (state.style === key) return;
  state.style = key;
  state.params = {};                     // 参数名跨风格不通用，清空回到默认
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
  state.params = {};                     // 预设已含参数，清掉手动覆盖
  syncPresets();
  buildSliders();
  scheduleRender(0);
}

function setColor(rgb) {
  state.color = rgb;
  syncSwatches();
  scheduleRender(110);
}

/* ------------------------------------------------------------
   对比分隔线
   ------------------------------------------------------------ */

let splitPct = 50;
const wrapEl = $('#canvasWrap');

/* 对比层的图片盒子尺寸。
   clip-path 的百分比是相对「图片自己的盒子」算的，分隔线百分比是相对父盒子算的。
   只要两个盒子不是同一个，竖图（图片比画布窄很多）一拖就会错开 ——
   这就是「分隔线和变化边界不同步」的根因。
   所以这里按原图比例算出一个刚好装下图片的 .cmp-box，
   让 img、分隔线都住在这个盒子里，百分比天然一致。 */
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

/* 窗口尺寸一变，图片盒子要重算，否则分隔线又跟图片脱钩 */
window.addEventListener('resize', () => { if (state.view === 'split') syncCmpBox(); });

function initSplit() {
  const div = $('#divider');
  let dragging = false;

  /* 鼠标位置必须换算到「图片盒子」上，而不是整个画布：
     图片盒子居中且可能比画布窄，拿画布算会让分隔线追不上鼠标。 */
  const pct = e => {
    const r = $('#cmpBox').getBoundingClientRect();
    return ((e.clientX - r.left) / r.width) * 100;
  };

  div.addEventListener('pointerdown', e => {
    dragging = true;
    div.setPointerCapture(e.pointerId);
    e.preventDefault();
  });
  div.addEventListener('pointermove', e => {
    if (dragging) setSplit(pct(e));
  });
  const stop = e => {
    if (!dragging) return;
    dragging = false;
    try { div.releasePointerCapture(e.pointerId); } catch (_) { /* 已释放 */ }
  };
  div.addEventListener('pointerup', stop);
  div.addEventListener('pointercancel', stop);
}

/* ------------------------------------------------------------
   事件绑定
   ------------------------------------------------------------ */

function init() {
  buildStyles();
  buildPresets();
  buildSwatches();
  buildSliders();
  syncInvert();
  initSplit();

  // 视图切换
  $$('#viewSeg button').forEach(b => {
    b.onclick = () => {
      state.view = b.dataset.view;
      $$('#viewSeg button').forEach(x => x.classList.toggle('on', x === b));
      showStage();
    };
  });

  // 拖放 / 选择
  const drop = $('#drop');
  const fileInput = $('#file');
  drop.onclick = () => fileInput.click();
  fileInput.onchange = () => {
    if (fileInput.files[0]) loadFile(fileInput.files[0]);
    fileInput.value = '';
  };
  ['dragenter', 'dragover'].forEach(ev =>
    drop.addEventListener(ev, e => {
      e.preventDefault(); drop.classList.add('over');
    }));
  ['dragleave', 'drop'].forEach(ev =>
    drop.addEventListener(ev, e => {
      e.preventDefault(); drop.classList.remove('over');
    }));
  drop.addEventListener('drop', e => {
    const f = e.dataTransfer.files[0];
    if (f) loadFile(f);
  });

  // 整页也接受拖放（避免必须精确落在小框里）
  window.addEventListener('dragover', e => e.preventDefault());
  window.addEventListener('drop', e => {
    e.preventDefault();
    const f = e.dataTransfer && e.dataTransfer.files[0];
    if (f) loadFile(f);
  });

  // 粘贴
  window.addEventListener('paste', e => {
    const items = Array.from(e.clipboardData?.items || []);
    const it = items.find(x => x.type.startsWith('image/'));
    if (it) loadFile(it.getAsFile());
  });

  // 自定义颜色
  $('#colorPick').oninput = e => setColor(hex2rgb(e.target.value));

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

  // 导出
  $('#btnExport').onclick = async () => {
    if (!state.id) return;
    const btn = $('#btnExport');
    btn.disabled = true;
    btn.textContent = '导出中…';
    try {
      const r = await fetch('/api/export', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload(0)),
      });
      if (!r.ok) throw new Error('导出失败');
      const blob = await r.blob();
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = 'cowboy1bit_' + Date.now() + '.png';
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 4000);
    } catch (e) {
      alert(e.message);
    } finally {
      btn.disabled = false;
      btn.textContent = '导出原尺寸';
    }
  };

  loadSamples();
}

async function loadSamples() {
  try {
    const d = await api('/api/samples');
    const box = $('#samples');
    box.innerHTML = '';
    d.samples.slice(0, 12).forEach(s => {
      const b = document.createElement('button');
      b.title = s.name;
      const img = document.createElement('img');
      img.src = s.thumb;                 // 缩略图，不是 13MB 原图
      img.loading = 'lazy';
      img.alt = s.name;
      b.appendChild(img);
      b.onclick = () => loadSample(s.name, b);
      box.appendChild(b);
    });
  } catch (e) { /* 样片列表失败不影响主流程 */ }
}

document.addEventListener('DOMContentLoaded', init);
