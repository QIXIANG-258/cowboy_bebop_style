/* UI 验收探针：真实浏览器里驱动，靠 DOM/几何/网络断言，不靠截图观感。
   用法: node ui/probe.js
   退出码 0=全过 1=有断言失败 2=探针自身崩了
*/
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');

const EDGE = process.env.EDGE ||
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const PORT = Number(process.env.CDP_PORT || 9411);
const URL = process.env.APP_URL || 'http://127.0.0.1:8765/';
const OUT = path.join(__dirname, 'probe-out');

const fails = [];
const oks = [];
function ok(cond, msg, extra) {
  if (cond) { oks.push(msg); console.log('  OK   ' + msg); }
  else {
    fails.push(msg);
    console.log('  FAIL ' + msg + (extra !== undefined ? '  <<< ' + JSON.stringify(extra) : ''));
  }
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

function getJSON(u) {
  return new Promise((res, rej) => {
    http.get(u, r => {
      let b = '';
      r.on('data', c => b += c);
      r.on('end', () => { try { res(JSON.parse(b)); } catch (e) { rej(e); } });
    }).on('error', rej);
  });
}

/* ---------------------------------------------------------------- CDP */

class CDP {
  constructor(ws) {
    this.ws = ws; this.id = 0; this.pending = new Map();
    this.events = [];
    ws.addEventListener('message', ev => {
      const m = JSON.parse(ev.data);
      if (m.id && this.pending.has(m.id)) {
        const { res, rej } = this.pending.get(m.id);
        this.pending.delete(m.id);
        m.error ? rej(new Error(JSON.stringify(m.error))) : res(m.result);
      } else if (m.method) {
        this.events.push(m);
      }
    });
  }
  send(method, params) {
    const id = ++this.id;
    return new Promise((res, rej) => {
      this.pending.set(id, { res, rej });
      this.ws.send(JSON.stringify({ id, method, params: params || {} }));
      setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          rej(new Error('timeout: ' + method));
        }
      }, 60000);
    });
  }
  async ev(expr) {
    const r = await this.send('Runtime.evaluate', {
      expression: `(()=>{${expr}})()`,
      returnByValue: true, awaitPromise: true,
    });
    if (r.exceptionDetails) {
      throw new Error('JS: ' + JSON.stringify(r.exceptionDetails.exception?.description ||
        r.exceptionDetails.text));
    }
    return r.result.value;
  }
}

async function connect() {
  for (let i = 0; i < 80; i++) {
    try {
      const list = await getJSON(`http://127.0.0.1:${PORT}/json/list`);
      const page = list.find(t => t.type === 'page');
      if (page && page.webSocketDebuggerUrl) return page.webSocketDebuggerUrl;
    } catch (e) { /* 还没起来 */ }
    await sleep(250);
  }
  throw new Error('CDP 没起来');
}

/* ------------------------------------------------- 轮询等待（不写死 sleep） */

/* 表达式或语句块都能吃：含 return/const/let/var/if 的按语句块处理，
   其余当作表达式自动 return。早期版本一律包 return (...)，
   导致传语句块时报 "Unexpected token 'const'"。 */
function body(expr) {
  const s = expr.trim();
  return /^(return|const|let|var|if|for|while|try)\b/.test(s)
    ? s : 'return (' + s + ');';
}

/* 直接从 <img> 采样真实像素色，而不是信 DOM 上的文字标签。
   注意：图片是异步换的，任何「读像素」的断言都必须轮询到目标状态，
   不能在事件派发后立刻读 —— 读到的是上一张图。 */
const COLOR_EXPR = `
  const im = document.querySelector('#imgOut');
  const c = document.createElement('canvas');
  c.width = im.naturalWidth; c.height = im.naturalHeight;
  const g = c.getContext('2d'); g.drawImage(im, 0, 0);
  const d = g.getImageData(0,0,c.width,c.height).data;
  const s = new Set();
  for (let i = 0; i < d.length; i += 4) s.add((d[i]<<16)|(d[i+1]<<8)|d[i+2]);
  return Array.from(s).map(v => '#' + v.toString(16).padStart(6,'0'));`;

const readColors = cdp => cdp.ev(COLOR_EXPR);

/* 轮询直到输出里出现指定纯色（或超时返回最后一次采样） */
async function waitColor(cdp, hex, timeout = 25000) {
  const want = hex.replace('#', '').toLowerCase();
  const t0 = Date.now();
  let last = [];
  while (Date.now() - t0 < timeout) {
    last = await readColors(cdp);
    if (last.some(h => h.replace('#', '').toLowerCase() === want)) return last;
    await sleep(130);
  }
  return last;
}

/* 采样一批像素，返回「黑/非黑」位图。反相的语义是这张位图整体取反，
   比黑占比可靠 —— 黑占比接近 50% 时反相前后几乎相等（实测 49.3% vs 50.7%），
   拿它当判据会因为容差比差值还宽而假过。 */
const FLIP_EXPR = `
  const im = document.querySelector('#imgOut');
  const c = document.createElement('canvas');
  c.width = im.naturalWidth; c.height = im.naturalHeight;
  const g = c.getContext('2d'); g.drawImage(im, 0, 0);
  const N = 24;
  const out = [];
  for (let y = 0; y < N; y++) {
    for (let x = 0; x < N; x++) {
      const px = Math.floor((x + 0.5) * c.width / N);
      const py = Math.floor((y + 0.5) * c.height / N);
      const d = g.getImageData(px, py, 1, 1).data;
      out.push((d[0] + d[1] + d[2]) > 0 ? 1 : 0);
    }
  }
  return out;`;

async function waitFlip(cdp, base, timeout = 25000) {
  const t0 = Date.now();
  let last = null;
  let flipped = 0;
  while (Date.now() - t0 < timeout) {
    last = await cdp.ev(FLIP_EXPR);
    flipped = last.reduce((n, v, i) => n + (v !== base[i] ? 1 : 0), 0);
    if (flipped > base.length * 0.2) return { flipped, total: base.length };
    await sleep(130);
  }
  return { flipped, total: base.length };
}

async function waitFor(cdp, expr, label, timeout = 30000) {
  const t0 = Date.now();
  let last;
  const src = body(expr);
  while (Date.now() - t0 < timeout) {
    try {
      last = await cdp.ev(src);
      if (last) return last;
    } catch (e) { last = 'ERR ' + e.message; }
    await sleep(120);
  }
  throw new Error(`等待超时 [${label}] 最后值=${JSON.stringify(last)}`);
}

/* 等「落定」：连采样两次一致，且没有有限动画在跑 */
async function settle(cdp, expr, label, timeout = 15000) {
  const t0 = Date.now();
  const src = body(expr);
  let prev = null;
  while (Date.now() - t0 < timeout) {
    const cur = await cdp.ev(src);
    const anim = await cdp.ev(`
      return document.getAnimations().filter(a=>{
        const t=a.effect&&a.effect.getComputedTiming&&a.effect.getComputedTiming();
        return t && t.endTime !== Infinity;
      }).length;`);
    if (prev !== null && JSON.stringify(prev) === JSON.stringify(cur) && anim === 0) return cur;
    prev = cur;
    await sleep(140);
  }
  throw new Error('未落定: ' + label);
}

/* ---------------------------------------------------------------- 主流程 */

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'edge-ui-'));
  const child = spawn(EDGE, [
    '--headless=new', '--disable-gpu', '--no-proxy-server', '--no-first-run',
    '--hide-scrollbars', '--remote-debugging-port=' + PORT,
    '--user-data-dir=' + profile,
    '--window-size=1440,900', 'about:blank',
  ], { stdio: 'ignore' });

  let cdp;
  try {
    const wsUrl = await connect();
    const ws = new WebSocket(wsUrl);
    await new Promise((r, j) => { ws.addEventListener('open', r); ws.addEventListener('error', j); });
    cdp = new CDP(ws);

    await cdp.send('Runtime.enable');
    await cdp.send('Page.enable');
    await cdp.send('Network.enable');
    await cdp.send('Log.enable');

    // 收集异常（含 console.error）
    const errors = [];
    cdp.ws.addEventListener('message', ev => {
      const m = JSON.parse(ev.data);
      if (m.method === 'Runtime.exceptionThrown') {
        const d = m.params.exceptionDetails;
        errors.push(d.exception?.description || d.text);
      }
      if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') {
        errors.push('console.error: ' +
          m.params.args.map(a => a.value || a.description || '').join(' '));
      }
    });

    console.log('\n[1] 页面加载');
    await cdp.send('Page.navigate', { url: URL });
    await waitFor(cdp, `document.readyState === 'complete'`, 'readyState');
    await waitFor(cdp, `document.querySelectorAll('#samples button').length > 0`,
      '样片列表');

    const nSamples = await cdp.ev(`return document.querySelectorAll('#samples button').length`);
    ok(nSamples >= 8, `样片缩略图 ${nSamples} 张（>0 且 >=8）`, nSamples);

    // 样片图真的加载出来了（不能是空壳 img）。lazy 加载有延迟，要轮询不能立刻断言。
    let sampleImgs = null;
    try {
      sampleImgs = await waitFor(cdp, `
        const imgs = Array.from(document.querySelectorAll('#samples img'));
        const loaded = imgs.filter(i => i.src && i.complete && i.naturalWidth > 0).length;
        return (imgs.length > 0 && loaded === imgs.length)
          ? {total: imgs.length, loaded} : false;`, '样片图加载', 20000);
    } catch (e) {
      sampleImgs = await cdp.ev(`
        const imgs = Array.from(document.querySelectorAll('#samples img'));
        return {total: imgs.length,
          loaded: imgs.filter(i => i.src && i.complete && i.naturalWidth > 0).length,
          srcs: imgs.slice(0,3).map(i => i.src)};`);
    }
    ok(sampleImgs.total > 0 && sampleImgs.loaded === sampleImgs.total,
      `样片图全部真实加载 ${sampleImgs.loaded}/${sampleImgs.total}`, sampleImgs);

    console.log('\n[2] 点样片 -> 出图');
    const box = await cdp.ev(`
      const b = document.querySelector('#samples button');
      b.scrollIntoView({block:'center', behavior:'instant'});
      const r = b.getBoundingClientRect();
      return {x: r.left + r.width/2, y: r.top + r.height/2, w: r.width, h: r.height};`);
    ok(box.w > 8 && box.h > 8, '样片按钮尺寸正常', box);

    await cdp.send('Input.dispatchMouseEvent',
      { type: 'mousePressed', x: box.x, y: box.y, button: 'left', clickCount: 1 });
    await cdp.send('Input.dispatchMouseEvent',
      { type: 'mouseReleased', x: box.x, y: box.y, button: 'left', clickCount: 1 });

    await waitFor(cdp, `
      const im = document.querySelector('#imgOut');
      return !!(im.src && im.src.startsWith('data:image/png') && im.complete
                && im.naturalWidth > 0);`, '首张结果图');

    const first = await cdp.ev(`
      const im = document.querySelector('#imgOut');
      return {w: im.naturalWidth, h: im.naturalHeight,
              dims: document.querySelector('#dims').textContent,
              dark: document.querySelector('#darkInfo').textContent,
              stat: document.querySelector('#stat').textContent,
              empty: !document.querySelector('#empty').hidden};`);
    ok(first.w > 100 && first.h > 100, `结果图有真实像素 ${first.w}×${first.h}`, first);
    ok(!first.empty, '空状态已隐藏', first.empty);
    ok(/黑 \d+\.\d%/.test(first.dark), '黑占比有显示: ' + first.dark, first.dark);
    ok(/\d+ ms/.test(first.stat), '耗时显示: ' + first.stat, first.stat);
    const darkPct = parseFloat(String(first.dark).match(/([\d.]+)%/)[1]) / 100;

    // 结果图必须只有 2 种颜色（引擎核心约束，在浏览器里再验一次）
    const colorCount = await readColors(cdp);
    ok(colorCount.length === 2, `输出恰好 2 色（实测 ${colorCount.length}）`, colorCount);

    console.log('\n[3] 调滑杆 -> 重算');
    const before = await cdp.ev(`
      const im = document.querySelector('#imgOut');
      return {src: im.src.length, dark: document.querySelector('#darkInfo').textContent,
              darkPct: ${darkPct}};`);
    const sl = await cdp.ev(`
      const i = document.querySelector('#sliders input[type=range]');
      i.scrollIntoView({block:'center', behavior:'instant'});
      const r = i.getBoundingClientRect();
      return {x: r.left + r.width*0.8, y: r.top + r.height/2,
              min: +i.min, max: +i.max, val: +i.value, key: i.dataset.key};`);
    await cdp.send('Input.dispatchMouseEvent',
      { type: 'mousePressed', x: sl.x, y: sl.y, button: 'left', clickCount: 1 });
    await cdp.send('Input.dispatchMouseEvent',
      { type: 'mouseReleased', x: sl.x, y: sl.y, button: 'left', clickCount: 1 });

    const changed = await waitFor(cdp, `
      const i = document.querySelector('#sliders input[type=range]');
      return +i.value !== ${sl.val} ? +i.value : false;`, '滑杆值变化');
    ok(changed !== sl.val, `滑杆 ${sl.key} ${sl.val} -> ${changed}`, { sl, changed });

    /* 关键：scheduleRender 有 110ms 去抖，拖完立刻查 busy 会读到「还没开始」
       → 必须等「黑占比真的变了」这个产品级信号，而不是等 busy 落下去。 */
    let afterDark = null;
    try {
      afterDark = await waitFor(cdp, `
        const t = document.querySelector('#darkInfo').textContent;
        return t !== ${JSON.stringify(before.dark)} ? t : false;`,
        '黑占比随参数更新', 25000);
    } catch (e) {
      afterDark = await cdp.ev(`return document.querySelector('#darkInfo').textContent`);
    }
    ok(afterDark !== before.dark,
      `黑占比真的跟着参数变了 ${before.dark} -> ${afterDark}`,
      { before: before.dark, after: afterDark });
    const afterDarkPct = parseFloat(String(afterDark).match(/([\d.]+)%/)[1]) / 100;
    ok(afterDarkPct > before.darkPct,
      `向右拖暗部偏移滑杆时黑占比单调增大 ${(before.darkPct*100).toFixed(1)}% -> ${(afterDarkPct*100).toFixed(1)}%`,
      { before: before.darkPct, after: afterDarkPct });

    await waitFor(cdp, `document.querySelector('#busy').classList.contains('on') === false`,
      '重算结束');
    await settle(cdp, `return document.querySelector('#imgOut').src.length`, '结果图');
    const after = await cdp.ev(`return document.querySelector('#imgOut').src.length`);
    ok(after !== before.src, '结果图数据变了（dataURL 长度不同）',
      { before: before.src, after });

    // 改过之后仍然是 2 色
    const c2 = await readColors(cdp);
    ok(c2.length === 2, `调参后仍是 2 色（实测 ${c2.length}）`, c2);

    console.log('\n[4] 换颜色（验证 0ms 客户端实时换色 + 可编辑色号框 + 暗部底色）');
    // 先等轻量 mask 解码完成，确保 0ms 本地换色链路已就绪
    await sleep(300);
    const renderReqsBefore = cdp.events.filter(
      e => e.method === 'Network.requestWillBeSent' &&
           (e.params.request.url || '').includes('/api/render')
    ).length;

    const sw = await cdp.ev(`
      const b = document.querySelectorAll('#swatches button')[1];
      b.scrollIntoView({block:'center', behavior:'instant'});
      const r = b.getBoundingClientRect();
      return {x: r.left+r.width/2, y: r.top+r.height/2, hex: b.dataset.hex};`);
    await cdp.send('Input.dispatchMouseEvent',
      { type: 'mousePressed', x: sw.x, y: sw.y, button: 'left', clickCount: 1 });
    await cdp.send('Input.dispatchMouseEvent',
      { type: 'mouseReleased', x: sw.x, y: sw.y, button: 'left', clickCount: 1 });

    await waitFor(cdp, `document.querySelector('#colorHex').value === '${sw.hex}'`,
      '色号输入框更新');

    const newCol = await waitColor(cdp, sw.hex);
    const want = sw.hex.replace('#', '').toLowerCase();
    const hasWant = newCol.some(h => h.replace('#', '').toLowerCase() === want);
    ok(hasWant, `输出里含所选纯色 ${sw.hex}`, newCol);
    ok(newCol.length === 2, `换色后仍 2 色（实测 ${newCol.length}）`, newCol);

    const renderReqsAfter = cdp.events.filter(
      e => e.method === 'Network.requestWillBeSent' &&
           (e.params.request.url || '').includes('/api/render')
    ).length;
    ok(renderReqsAfter === renderReqsBefore,
      `0ms 本地实时换色未触发额外 /api/render 请求（${renderReqsBefore} -> ${renderReqsAfter}）`,
      { renderReqsBefore, renderReqsAfter });

    // 可编辑色号框输入自定义十六进制
    await cdp.ev(`
      const inp = document.querySelector('#colorHex');
      inp.value = '#2fa8a0';
      inp.dispatchEvent(new Event('input', {bubbles: true}));
      return 1;`);
    const hexCol = await waitColor(cdp, '#2fa8a0');
    ok(hexCol.some(h => h.toLowerCase() === '#2fa8a0'),
      '手动输入 #2fa8a0 后输出实时变青', hexCol);

    // 暗部底色切换再切回纯黑
    const dk1 = await cdp.ev(`
      const b = document.querySelectorAll('#darkSwatches button')[1];
      b.click();
      return b.dataset.hex;`);
    const dkCol = await waitColor(cdp, dk1);
    ok(dkCol.some(h => h.toLowerCase() === dk1.toLowerCase()),
      `切换暗部底色 ${dk1} 实时生效`, dkCol);
    await cdp.ev(`document.querySelectorAll('#darkSwatches button')[0].click(); return 1;`);
    await waitColor(cdp, '#000000');
    // 切回品红方便后续断言
    await cdp.ev(`document.querySelectorAll('#swatches button')[1].click(); return 1;`);
    await waitColor(cdp, sw.hex);

    console.log('\n[4b] 切换预设 -> 滑杆真实同步（回归：不再撒谎）');
    const prePresetClean = await cdp.ev(`
      return parseFloat(document.querySelector('#sliders input[data-key="cleanliness"]').value);`);
    const boldBtn = await cdp.ev(`
      const b = document.querySelector('#presets button[data-preset="bold"]');
      b.scrollIntoView({block:'center', behavior:'instant'});
      const r = b.getBoundingClientRect();
      return {x: r.left+r.width/2, y: r.top+r.height/2};`);
    await cdp.send('Input.dispatchMouseEvent',
      { type: 'mousePressed', x: boldBtn.x, y: boldBtn.y, button: 'left', clickCount: 1 });
    await cdp.send('Input.dispatchMouseEvent',
      { type: 'mouseReleased', x: boldBtn.x, y: boldBtn.y, button: 'left', clickCount: 1 });
    await waitFor(cdp, `
      document.querySelector('#presets button[data-preset="bold"]').classList.contains('on')`,
      '预设高亮 bold');
    const postPresetClean = await cdp.ev(`
      return parseFloat(document.querySelector('#sliders input[data-key="cleanliness"]').value);`);
    ok(Math.abs(postPresetClean - 0.75) < 0.01 && postPresetClean !== prePresetClean,
      `切到 bold 预设后纯净度滑杆同步为 ${postPresetClean}（原 ${prePresetClean}）`,
      { prePresetClean, postPresetClean });
    await waitFor(cdp, `document.querySelector('#busy').classList.contains('on') === false`,
      '预设重算结束');

    console.log('\n[5] 切风格（poster / ink / spotlight 2 色，cel 3 色）');
    const styleBtns = await cdp.ev(`
      return Array.from(document.querySelectorAll('#styles button'))
        .map(b => b.dataset.style);`);
    ok(styleBtns.length === 4, `风格按钮 ${styleBtns.length} 个: ${styleBtns.join(',')}`, styleBtns);

    for (const [st, wantColors] of [['ink', 2], ['spotlight', 2], ['cel', 3], ['poster', 2]]) {
      const prevSrc = await cdp.ev(`return document.querySelector('#imgOut').src`);
      const p = await cdp.ev(`
        const b = document.querySelector('#styles button[data-style="${st}"]');
        b.scrollIntoView({block:'center', behavior:'instant'});
        const r = b.getBoundingClientRect();
        return {x: r.left+r.width/2, y: r.top+r.height/2};`);
      await cdp.send('Input.dispatchMouseEvent',
        { type: 'mousePressed', x: p.x, y: p.y, button: 'left', clickCount: 1 });
      await cdp.send('Input.dispatchMouseEvent',
        { type: 'mouseReleased', x: p.x, y: p.y, button: 'left', clickCount: 1 });

      await waitFor(cdp, `
        document.querySelector('#styles button[data-style="${st}"]').classList.contains('on')`,
        '风格高亮 ' + st);
      await waitFor(cdp, `
        return document.querySelector('#imgOut').src !== ${JSON.stringify(prevSrc)}`,
        '切换后新图已返回 ' + st, 25000);
      await waitFor(cdp, `document.querySelector('#busy').classList.contains('on') === false`,
        '切换重算结束 ' + st);
      await settle(cdp, `return document.querySelector('#imgOut').src.length`, '风格结果 ' + st);
      const cols = await readColors(cdp);
      ok(cols.length === wantColors, `切到 ${st} 后颜色数=${cols.length}（期望 ${wantColors}）`, cols);
    }

    console.log('\n[6] 对比视图 + 拖动分隔线');
    const seg = await cdp.ev(`
      const b = document.querySelector('#viewSeg button[data-view="split"]');
      const r = b.getBoundingClientRect();
      return {x: r.left+r.width/2, y: r.top+r.height/2};`);
    await cdp.send('Input.dispatchMouseEvent',
      { type: 'mousePressed', x: seg.x, y: seg.y, button: 'left', clickCount: 1 });
    await cdp.send('Input.dispatchMouseEvent',
      { type: 'mouseReleased', x: seg.x, y: seg.y, button: 'left', clickCount: 1 });

    await waitFor(cdp, `document.querySelector('#cmp').hidden === false`, '对比层出现');
    const div0 = await cdp.ev(`
      const d = document.querySelector('#divider');
      const r = d.getBoundingClientRect();
      return {left: parseFloat(d.style.left) || 50,
              x: r.left + r.width/2, y: r.top + r.height/2,
              clip: document.querySelector('#imgOut').style.clipPath};`);
    ok(div0.clip.includes('inset'), '结果图有 clip-path', div0.clip);

    // 真拖：mouseMoved 起手 -> 带 buttons:1 移动 -> 释放
    await cdp.send('Input.dispatchMouseEvent',
      { type: 'mouseMoved', x: div0.x, y: div0.y });
    await cdp.send('Input.dispatchMouseEvent',
      { type: 'mousePressed', x: div0.x, y: div0.y, button: 'left', buttons: 1, clickCount: 1 });
    for (let i = 1; i <= 6; i++) {
      await cdp.send('Input.dispatchMouseEvent',
        { type: 'mouseMoved', x: div0.x + i * 28, y: div0.y, button: 'left', buttons: 1 });
      await sleep(35);
    }
    await cdp.send('Input.dispatchMouseEvent',
      { type: 'mouseReleased', x: div0.x + 168, y: div0.y, button: 'left', buttons: 0, clickCount: 1 });

    await sleep(150);
    const div1 = await cdp.ev(`
      const d = document.querySelector('#divider');
      return {left: parseFloat(d.style.left) || 50,
              clip: document.querySelector('#imgOut').style.clipPath};`);
    ok(Math.abs(div1.left - div0.left) > 5,
      `分隔线真的被拖动了 ${div0.left}% -> ${div1.left}%`, { div0: div0.left, div1: div1.left });
    ok(div1.clip.includes(div1.left.toFixed(0)) ||
       div1.clip !== div0.clip,
      'clip-path 跟着分隔线更新', { before: div0.clip, after: div1.clip });

    // 回到结果视图
    await cdp.ev(`
      document.querySelector('#viewSeg button[data-view="out"]').click();
      return 1;`);
    await sleep(120);
    /* 回归：对比层带 display:flex，会盖掉 hidden 属性自带的 display:none。
       曾经因此「切回结果视图」后分隔线仍浮在图上。这里按几何验，不看属性。 */
    const hiddenOk = await cdp.ev(`
      const d = document.querySelector('#divider');
      const c = document.querySelector('#cmp');
      const r = d.getBoundingClientRect();
      return {
        cmpDisplay: getComputedStyle(c).display,
        cmpHidden: c.hidden,
        divW: Math.round(r.width), divH: Math.round(r.height),
        soloVisible: getComputedStyle(document.querySelector('#soloViewport')).display !== 'none',
      };`);
    ok(hiddenOk.cmpDisplay === 'none' && hiddenOk.divW === 0,
      '切回结果视图后对比层真正消失（几何宽度为 0）', hiddenOk);
    ok(hiddenOk.soloVisible, '结果视图显示单张大图', hiddenOk);

    /* ---- 回归：分隔线必须和「画面真正变化的位置」重合 ----
       旧实现把 clip-path 挂在铺满画布的 img 上（百分比相对画布），
       分隔线也按画布算 —— 但图片是 object-fit:contain 居中的，
       竖图时图片比画布窄一大截，于是分隔线和变化边界错开几十像素。
       这里先切一张竖图（图片盒子必然比画布窄，旧实现才会露馅），
       再拿真实截图找「横向差异最大的一列」，跟分隔线位置比。 */
    console.log('\n[6a] 分隔线与画面边界是否同步');
    {
      // 切到竖图 cat_01（索引 3）
      const sb = await cdp.ev(`
        const b = document.querySelectorAll('#samples button')[3];
        b.scrollIntoView({block:'center', behavior:'instant'});
        const r = b.getBoundingClientRect();
        return {x: r.left+r.width/2, y: r.top+r.height/2};`);
      await cdp.send('Input.dispatchMouseEvent',
        { type: 'mousePressed', x: sb.x, y: sb.y, button: 'left', clickCount: 1 });
      await cdp.send('Input.dispatchMouseEvent',
        { type: 'mouseReleased', x: sb.x, y: sb.y, button: 'left', clickCount: 1 });
      await waitFor(cdp, `
        const im = document.querySelector('#imgSolo');
        const want = document.querySelectorAll('#samples button')[3];
        return want.classList.contains('on');`, '切到竖图样片');
      await waitFor(cdp, `document.querySelector('#busy').classList.contains('on') === false`,
        '竖图重算结束');
      await settle(cdp, `return document.querySelector('#imgOut').src.length`, '竖图结果');

      // 进对比视图
      const sv = await cdp.ev(`
        const b = document.querySelector('#viewSeg button[data-view="split"]');
        const r = b.getBoundingClientRect();
        return {x: r.left+r.width/2, y: r.top+r.height/2};`);
      await cdp.send('Input.dispatchMouseEvent',
        { type: 'mousePressed', x: sv.x, y: sv.y, button: 'left', clickCount: 1 });
      await cdp.send('Input.dispatchMouseEvent',
        { type: 'mouseReleased', x: sv.x, y: sv.y, button: 'left', clickCount: 1 });
      await waitFor(cdp, `document.querySelector('#cmp').hidden === false`, '竖图对比层出现');

      /* 参照盒子一律取 #imgOut 自己的包围盒 —— clip-path 的百分比就是相对它算的，
         所以「分隔线该在哪」有唯一正确答案。不要依赖 #cmpBox 这类只有修复版才有的
         元素：判据挂在新加的结构上，旧代码一跑就崩，等于测不出旧 bug。 */
      const geo0 = await cdp.ev(`
        const d = document.querySelector('#divider');
        const im = document.querySelector('#imgOut');
        const w = document.querySelector('#canvasWrap');
        const rb = im.getBoundingClientRect();
        const rw = w.getBoundingClientRect();
        const r = d.getBoundingClientRect();
        return {boxL: rb.left, boxW: rb.width, boxH: rb.height,
                wrapL: rw.left, wrapW: rw.width, wrapT: rw.top, wrapH: rw.height,
                divX: r.left + r.width/2,
                split: parseFloat(d.style.left) || 50};`);
      ok(geo0.boxW < geo0.wrapW - 20,
        `竖图的实际图片盒子比画布窄（这正是旧实现错位的条件）${Math.round(geo0.boxW)} < ${Math.round(geo0.wrapW)}`,
        geo0);

      await cdp.send('Input.dispatchMouseEvent',
        { type: 'mouseMoved', x: geo0.divX, y: geo0.wrapT + geo0.wrapH/2 });
      await cdp.send('Input.dispatchMouseEvent',
        { type: 'mousePressed', x: geo0.divX, y: geo0.wrapT + geo0.wrapH/2,
          button: 'left', buttons: 1, clickCount: 1 });
      const targetX = geo0.boxL + geo0.boxW * 0.40;
      for (let i = 1; i <= 5; i++) {
        const x = geo0.divX + (targetX - geo0.divX) * i / 5;
        await cdp.send('Input.dispatchMouseEvent',
          { type: 'mouseMoved', x, y: geo0.wrapT + geo0.wrapH/2, button: 'left', buttons: 1 });
        await sleep(30);
      }
      await cdp.send('Input.dispatchMouseEvent',
        { type: 'mouseReleased', x: targetX, y: geo0.wrapT + geo0.wrapH/2,
          button: 'left', buttons: 0, clickCount: 1 });
      await sleep(200);

      const geo1 = await cdp.ev(`
        const d = document.querySelector('#divider');
        const im = document.querySelector('#imgOut');
        const w = document.querySelector('#canvasWrap');
        const rb = im.getBoundingClientRect();
        const rw = w.getBoundingClientRect();
        const r = d.getBoundingClientRect();
        return {boxL: rb.left, boxW: rb.width,
                wrapL: rw.left, wrapW: rw.width, wrapT: rw.top, wrapH: rw.height,
                divX: r.left + r.width/2,
                split: parseFloat(d.style.left) || 50,
                clip: im.style.clipPath};`);

      // 几何：分隔线中心 == 图片盒子左边 + split% * 盒子宽
      const geoWant = geo1.boxL + geo1.boxW * geo1.split / 100;
      const geoErr = Math.abs(geo1.divX - geoWant);
      ok(geoErr <= 3,
        `分隔线落在图片盒子内 ${geo1.split}% 处（误差 ${geoErr.toFixed(1)}px）`,
        { divX: geo1.divX, geoWant: Math.round(geoWant) });

      // 反证：如果还按旧办法（百分比相对画布）算，会差多少
      const oldWay = geo1.wrapL + geo1.wrapW * geo1.split / 100;
      ok(Math.abs(oldWay - geoWant) > 15,
        `若按画布算会错开 ${Math.round(Math.abs(oldWay - geoWant))}px —— 该判据确实能咬住旧 bug`,
        { oldWay: Math.round(oldWay), geoWant: Math.round(geoWant) });

      // 真像素：截图 -> 找横向差异最大的列 -> 与分隔线比
      const shot2 = await cdp.send('Page.captureScreenshot', { format: 'png' });
      const shotPath = path.join(OUT, 'split.png');
      fs.writeFileSync(shotPath, Buffer.from(shot2.data, 'base64'));
      let pix = null;
      try {
        const { execFileSync } = require('child_process');
        const pyOut = execFileSync('python', ['-c', `
import json, sys
import numpy as np
from PIL import Image
p, x0, y0, x1, y1, divx = sys.argv[1], *map(float, sys.argv[2:7])
a = np.asarray(Image.open(p).convert('RGB')).astype(np.int16)
h, w = a.shape[:2]
x0, x1 = max(0, int(x0)), min(w, int(x1))
y0, y1 = max(0, int(y0)), min(h, int(y1))
# 只取图片竖直方向的中段，避开上下留白
ym = (y0 + y1) // 2
band = max(1, (y1 - y0) // 8)
rows = a[max(0, ym - band):min(h, ym + band), x0:x1]
if rows.shape[0] == 0:
    print(json.dumps({'ok': False, 'err': 'empty band'})); sys.exit()
d = np.abs(np.diff(rows, axis=1)).mean(axis=(0, 2))
# 找出差异最大的列（±3 做平滑，避免孤立噪点）
k = np.ones(5) / 5.0
ds = np.convolve(d, k, mode='same')
i = int(ds.argmax())
print(json.dumps({'ok': True, 'boundaryX': x0 + i, 'peak': float(ds[i]),
                  'divX': divx, 'delta': abs(x0 + i - divx)}))
`, shotPath, String(geo1.boxL), String(geo1.wrapT),
           String(geo1.boxL + geo1.boxW), String(geo1.wrapT + geo1.wrapH),
           String(geo1.divX)], { encoding: 'utf8' });
        pix = JSON.parse(pyOut.trim().split('\n').pop());
      } catch (e) { pix = { ok: false, err: String(e.message) }; }

      ok(pix && pix.ok, '截图分析成功', pix);
      if (pix && pix.ok) {
        ok(pix.delta <= 10,
          `画面真正变化的列与分隔线重合（偏差 ${pix.delta.toFixed(1)}px）`, pix);
      }

      // 回结果视图，供后续用例继续
      await cdp.ev(`
        document.querySelector('#viewSeg button[data-view="out"]').click();
        return 1;`);
      await sleep(120);
    }

    console.log('\n[6b] 反相开关');
    // 回到 line 风格（此时已经是），确保按钮可用
    const invBefore = await cdp.ev(`
      const b = document.querySelector('#btnInvert');
      return {disabled: b.disabled, on: b.classList.contains('on'),
              label: b.querySelector('span').textContent};`);
    ok(!invBefore.disabled, '反相按钮可用', invBefore);
    ok(invBefore.label === '关', '反相默认关闭', invBefore);

    /* 必须在开反相「之前」取一次当前像素归属。前面步骤已经改过 target_dark，
       用步骤 2 的初值去比对会算出错误期望（这正是「判据自己也会错」）。 */
    const preInv = await cdp.ev(FLIP_EXPR);
    ok(Array.isArray(preInv) && preInv.length > 0,
      `反相前采样 ${preInv.length} 个点`, preInv.length);

    const invBtn = await cdp.ev(`
      const b = document.querySelector('#btnInvert');
      b.scrollIntoView({block:'center', behavior:'instant'});
      const r = b.getBoundingClientRect();
      return {x: r.left+r.width/2, y: r.top+r.height/2};`);
    await cdp.send('Input.dispatchMouseEvent',
      { type: 'mousePressed', x: invBtn.x, y: invBtn.y, button: 'left', clickCount: 1 });
    await cdp.send('Input.dispatchMouseEvent',
      { type: 'mouseReleased', x: invBtn.x, y: invBtn.y, button: 'left', clickCount: 1 });

    await waitFor(cdp, `
      const b = document.querySelector('#btnInvert');
      return b.classList.contains('on') && b.querySelector('span').textContent === '开';`,
      '反相开启');

    /* 反相的语义是「交换上色与留黑」：黑占比必须从 d 变成 1-d。
       只验按钮变蓝是不够的 —— 那只能证明 UI 状态，证明不了图真的换了。 */
    /* 反相的语义是「上色区与留黑区互换」。用黑占比判会假过：
       这张图黑占比 49.3%，反相后 50.7%，差值 1.4%，比容差还小。
       改用逐点采样：至少有 20% 的采样点归属翻转，才算真的反了。 */
    const flip = await waitFlip(cdp, preInv);
    ok(flip.flipped > flip.total * 0.2,
      `反相真的翻转了归属（${flip.flipped}/${flip.total} 个采样点变了）`, flip);

    const invColors = await readColors(cdp);
    ok(invColors.length === 2, `反相后仍 2 色（实测 ${invColors.length}）`, invColors);

    // 关闭反相，恢复正常态继续后续测试
    await cdp.send('Input.dispatchMouseEvent',
      { type: 'mousePressed', x: invBtn.x, y: invBtn.y, button: 'left', clickCount: 1 });
    await cdp.send('Input.dispatchMouseEvent',
      { type: 'mouseReleased', x: invBtn.x, y: invBtn.y, button: 'left', clickCount: 1 });
    await waitFor(cdp, `
      const b = document.querySelector('#btnInvert');
      return !b.classList.contains('on') && b.querySelector('span').textContent === '关';`,
      '反相关闭');
    await waitFor(cdp, `document.querySelector('#busy').classList.contains('on') === false`,
      '反相关闭重算结束');
    await settle(cdp, `return document.querySelector('#imgOut').src.length`, '反相关闭结果');

    console.log('\n[6c] 缩放控制 + 衬底切换 + 按住 Space 看原图');
    {
      await cdp.ev(`document.querySelector('#btnZoomIn').click(); return 1;`);
      const z1 = await cdp.ev(`return {
        label: document.querySelector('#btnZoomReset').textContent.trim(),
        tf: document.querySelector('#imgSolo').style.transform,
      };`);
      ok(/^\d+%$/.test(z1.label) && z1.tf.includes('scale('),
        `放大控件生效 ${z1.label} (${z1.tf})`, z1);
      await cdp.ev(`document.querySelector('#btnZoomReset').click(); return 1;`);
      const z0 = await cdp.ev(`return document.querySelector('#btnZoomReset').textContent.trim();`);
      ok(z0 === '适应', `复位缩放回到「适应」（实得 ${z0}）`, z0);

      await cdp.ev(`document.querySelector('#backdropSeg button[data-bg="checker"]').click(); return 1;`);
      const bg1 = await cdp.ev(`return document.querySelector('#canvasWrap').dataset.bg;`);
      ok(bg1 === 'checker', `衬底切换为棋盘格（实得 ${bg1}）`, bg1);
      await cdp.ev(`document.querySelector('#backdropSeg button[data-bg="dark"]').click(); return 1;`);

      // Space 按住预览原图，松开恢复结果
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', code: 'Space', key: ' ' });
      await sleep(80);
      const peekOn = await cdp.ev(`return {
        banner: !document.querySelector('#peekBanner').hidden,
        isSrc: document.querySelector('#imgSolo').src === document.querySelector('#imgSrc').src,
      };`);
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', code: 'Space', key: ' ' });
      await sleep(80);
      const peekOff = await cdp.ev(`return {
        banner: !document.querySelector('#peekBanner').hidden,
        isOut: document.querySelector('#imgSolo').src === document.querySelector('#imgOut').src,
      };`);
      ok(peekOn.banner && peekOn.isSrc, '按住 Space 临时预览原图', peekOn);
      ok(!peekOff.banner && peekOff.isOut, '松开 Space 自动恢复结果图', peekOff);
    }

    console.log('\n[7] 真实上传路径（不是样片捷径）');
    // 用 CDP 给 <input type=file> 塞一个真文件，走完整 upload -> render 链路
    const testImg = path.join(OUT, 'upload-test.png');
    {
      // 造一张有明暗层次的测试图，避免纯色图触发退化分支
      const { execFileSync } = require('child_process');
      execFileSync('python', ['-c', `
import numpy as np
from PIL import Image
h, w = 360, 480
y, x = np.mgrid[0:h, 0:w]
v = (np.sin(x/38.0)*0.5 + np.cos(y/27.0)*0.5 + 1) / 2
v = (v*255).astype(np.uint8)
im = Image.fromarray(np.dstack([v, np.roll(v, 40, 1), np.roll(v, 90, 0)]))
im.save(r'${testImg}')
`], { stdio: 'ignore' });
    }
    ok(fs.existsSync(testImg), '测试图已生成', testImg);

    const doc = await cdp.send('DOM.getDocument', { depth: -1 });
    const node = await cdp.send('DOM.querySelector',
      { nodeId: doc.root.nodeId, selector: '#file' });
    ok(node.nodeId > 0, '找到文件输入框', node);
    await cdp.send('DOM.setFileInputFiles',
      { nodeId: node.nodeId, files: [testImg] });

    /* 注意：上传前 #imgOut 里还是上一张图的结果，它同样满足
       「src 是 data:image/png 且 naturalWidth>0」。只判这个会立刻通过、
       拿到旧图（实测就是这样误报成「宽 1000」）。必须等新图自己的尺寸。 */
    const upId = await waitFor(cdp, `
      const im = document.querySelector('#imgOut');
      return (im.complete && im.naturalWidth === 480) ? im.naturalWidth : false;`,
      '上传后出图（宽 480）', 40000);
    ok(upId === 480, `上传的图渲染成功，宽 ${upId}`, upId);

    const upInfo = await cdp.ev(`
      const im = document.querySelector('#imgOut');
      return {w: im.naturalWidth, h: im.naturalHeight,
              dims: document.querySelector('#dims').textContent};`);
    // 480x360 的图，max_side=1000 不缩，宽应约等于 480
    ok(Math.abs(upInfo.w - 480) <= 2,
      `上传图按原尺寸渲染（期望宽 480，实得 ${upInfo.w}）`, upInfo);

    /* 回归：导入外部图片后，侧栏「图片」区必须变成当前图的缩略卡片。
       旧实现里侧栏永远是「拖入图片 / 点击选择」，导完根本看不出有没有进去。 */
    /* 全部按「元素不存在就是 FAIL」写，不能让探针崩在 null 上 ——
       否则拿旧代码一跑就抛异常，等于这个判据根本没测过。 */
    const side = await cdp.ev(`
      const q = s => document.querySelector(s);
      const drop = q('#drop'), prev = q('#dropPrev'), empty = q('#dropEmpty'),
            th = q('#dropThumb'), nm = q('#dropName'), tg = q('#dropTag');
      return {
        has: !!(drop && drop.classList.contains('has')),
        hasPrev: !!prev, hasEmpty: !!empty, hasThumb: !!th,
        prevShown: !!(prev && !prev.hidden),
        emptyShown: !!(empty && !empty.hidden),
        thumbLoaded: !!(th && th.src && th.complete && th.naturalWidth > 0),
        name: nm ? nm.textContent : null,
        tag: tg ? tg.textContent : null,
      };`);
    ok(side.prevShown && !side.emptyShown,
      '导入后侧栏换成当前图片卡片（空态虚线框退场）', side);
    ok(side.thumbLoaded, '侧栏缩略图真实加载', side);
    ok(side.name === path.basename(testImg),
      `侧栏显示导入的文件名 ${side.name}`, side);
    ok(side.tag === '导入', `侧栏角标标为「导入」（实得 ${side.tag}）`, side);

    const dropShot = await cdp.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(OUT, 'sidebar.png'), Buffer.from(dropShot.data, 'base64'));

    const upColors = await readColors(cdp);
    ok(upColors.length === 2, `上传图输出 2 色（实测 ${upColors.length}）`, upColors);

    console.log('\n[8] 导出成功路径');
    const expOk = await cdp.ev(`
      const b = document.querySelector('#btnExport');
      return {disabled: b.disabled, text: b.textContent.trim()};`);
    ok(!expOk.disabled, '导出按钮可用', expOk);

    // 直接打导出接口，验字节：PNG magic + 尺寸 + 仍是 2 色
    const expBytes = await cdp.ev(`
      return fetch('/api/export', {
        method: 'POST',
        headers: {'Content-Type':'application/json'},
        body: JSON.stringify({
          id: window.__lastId || null, style:'poster', preset:'clean',
          color:[228,108,52], params:{}, max_side:0}),
      }).then(async r => {
        if (!r.ok) return {ok:false, status:r.status};
        const b = new Uint8Array(await r.arrayBuffer());
        const magic = Array.from(b.slice(0,8));
        const c = document.createElement('canvas');
        const blob = new Blob([b], {type:'image/png'});
        const bmp = await createImageBitmap(blob);
        c.width = bmp.width; c.height = bmp.height;
        const g = c.getContext('2d'); g.drawImage(bmp, 0, 0);
        const d = g.getImageData(0,0,c.width,c.height).data;
        const s = new Set();
        for (let i = 0; i < d.length; i += 4) s.add((d[i]<<16)|(d[i+1]<<8)|d[i+2]);
        return {ok:true, size:b.length, magic, w:bmp.width, h:bmp.height,
                colors:s.size};
      }).catch(e => ({ok:false, err:String(e)}));`);
    ok(expOk && expBytes.ok, '导出接口返回 200', expBytes);
    if (expBytes.ok) {
      const isPng = expBytes.magic.join(',') === '137,80,78,71,13,10,26,10';
      ok(isPng, '导出确实是 PNG（magic 头正确）', expBytes.magic);
      ok(expBytes.size > 500, `导出索引色 PNG 体积紧凑 ${expBytes.size} 字节`, expBytes.size);
      ok(expBytes.colors === 2, `导出图 2 色（实测 ${expBytes.colors}）`, expBytes);
      ok(expBytes.w >= 480, `导出是原尺寸（${expBytes.w}×${expBytes.h}）`, expBytes);
    }

    console.log('\n[8b] 2×2 四格星际牛仔拼图接口 (/api/collage)');
    const colBtn = await cdp.ev(`return !document.querySelector('#btnCollage').disabled;`);
    ok(colBtn, '四格海报按钮可用', colBtn);
    const colRes = await cdp.ev(`
      return fetch('/api/collage', {
        method: 'POST',
        headers: {'Content-Type':'application/json'},
        body: JSON.stringify({
          id: window.__lastId || null, style:'poster', preset:'clean',
          color:[228,108,52], dark_color:[0,0,0], params:{}, panel_side:480}),
      }).then(async r => {
        if (!r.ok) return {ok:false, status:r.status};
        const b = new Uint8Array(await r.arrayBuffer());
        const magic = Array.from(b.slice(0,8));
        const c = document.createElement('canvas');
        const bmp = await createImageBitmap(new Blob([b], {type:'image/png'}));
        c.width = bmp.width; c.height = bmp.height;
        const g = c.getContext('2d'); g.drawImage(bmp, 0, 0);
        const d = g.getImageData(0,0,c.width,c.height).data;
        const s = new Set();
        for (let i = 0; i < d.length; i += 4) s.add((d[i]<<16)|(d[i+1]<<8)|d[i+2]);
        return {ok:true, size:b.length, magic, w:bmp.width, h:bmp.height, colors:s.size};
      }).catch(e => ({ok:false, err:String(e)}));`);
    ok(colRes.ok, '四格海报接口返回 200', colRes);
    if (colRes.ok) {
      ok(colRes.magic.join(',') === '137,80,78,71,13,10,26,10', '四格海报 PNG magic 正确', colRes.magic);
      ok(colRes.w > 960 && colRes.h > 720, `四格海报尺寸为 2×2 拼接（${colRes.w}×${colRes.h}）`, colRes);
      ok(colRes.colors === 5, `四格海报严格 5 色（黑 + 4 格主色，实测 ${colRes.colors}）`, colRes);
    }

    console.log('\n[9] 异常与资源');
    await sleep(400);
    const netFail = cdp.events.filter(e =>
      e.method === 'Network.loadingFailed' &&
      !(e.params.errorText || '').includes('ERR_ABORTED'));
    ok(netFail.length === 0, `无失败请求（${netFail.length}）`,
      netFail.slice(0, 3).map(e => e.params.errorText));

    const netReq = cdp.events.filter(e => e.method === 'Network.requestWillBeSent')
      .map(e => e.params.request.url);
    const apiCalls = netReq.filter(u => u.includes('/api/render')).length;
    ok(apiCalls > 0, `发生了 ${apiCalls} 次 render 请求`, apiCalls);
    const dupes = netReq.filter(u => u.includes('/style.css') || u.includes('/app.js'));
    ok(dupes.length <= 2, `静态资源各只取一次（${dupes.length}）`, dupes);

    ok(errors.length === 0, `无 JS 异常（${errors.length}）`, errors.slice(0, 3));

    // 截图留档（放最后，避免影响输入坐标状态）
    const shot = await cdp.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(OUT, 'ui.png'), Buffer.from(shot.data, 'base64'));

    console.log('\n=== OK: ' + oks.length + '   FAIL: ' + fails.length + ' ===');
    if (fails.length) { fails.forEach(f => console.log('  - ' + f)); process.exitCode = 1; }
    else process.exitCode = 0;

  } catch (e) {
    console.log('\n!! 探针自身出错: ' + e.message);
    if (cdp) {
      try {
        const shot = await cdp.send('Page.captureScreenshot', { format: 'png' });
        fs.writeFileSync(path.join(OUT, 'error.png'), Buffer.from(shot.data, 'base64'));
      } catch (_) { /* 页面可能已死 */ }
    }
    process.exitCode = 2;
  } finally {
    try { child.kill(); } catch (_) { /* 已退出 */ }
    await sleep(300);
    try { fs.rmSync(profile, { recursive: true, force: true }); } catch (_) { /* 占用中 */ }
  }
})();
