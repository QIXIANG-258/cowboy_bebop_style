/* 截一张真实使用状态的图：载入指定样片 -> 等出图 -> 截图。
   用法: node ui/shot.js 3        (样片索引)
*/
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');

const EDGE = process.env.EDGE ||
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const PORT = Number(process.env.CDP_PORT || 9421);
const URL = process.env.APP_URL || 'http://127.0.0.1:8765/';
const OUT = path.join(__dirname, 'probe-out');
const IDX = process.argv[2] || '3';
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

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'edge-shot-'));
  const child = spawn(EDGE, [
    '--headless=new', '--disable-gpu', '--no-proxy-server', '--no-first-run',
    '--hide-scrollbars', '--remote-debugging-port=' + PORT,
    '--user-data-dir=' + profile,
    '--window-size=1440,900', 'about:blank',
  ], { stdio: 'ignore' });

  try {
    let wsUrl = null;
    for (let i = 0; i < 80 && !wsUrl; i++) {
      try {
        const list = await getJSON(`http://127.0.0.1:${PORT}/json/list`);
        const p = list.find(t => t.type === 'page');
        if (p) wsUrl = p.webSocketDebuggerUrl;
      } catch (e) { /* 还没起来 */ }
      if (!wsUrl) await sleep(250);
    }
    if (!wsUrl) throw new Error('CDP 没起来');

    const ws = new WebSocket(wsUrl);
    await new Promise((r, j) => {
      ws.addEventListener('open', r); ws.addEventListener('error', j);
    });

    let id = 0;
    const pend = new Map();
    ws.addEventListener('message', ev => {
      const m = JSON.parse(ev.data);
      if (m.id && pend.has(m.id)) {
        const { res, rej } = pend.get(m.id);
        pend.delete(m.id);
        m.error ? rej(new Error(JSON.stringify(m.error))) : res(m.result);
      }
    });
    const send = (method, params) => new Promise((res, rej) => {
      const i = ++id;
      pend.set(i, { res, rej });
      ws.send(JSON.stringify({ id: i, method, params: params || {} }));
      setTimeout(() => {
        if (pend.has(i)) { pend.delete(i); rej(new Error('timeout ' + method)); }
      }, 60000);
    });
    const ev = async expr => {
      const r = await send('Runtime.evaluate',
        { expression: `(()=>{${expr}})()`, returnByValue: true, awaitPromise: true });
      if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails));
      return r.result.value;
    };

    await send('Runtime.enable');
    await send('Page.enable');
    await send('Page.navigate', { url: URL });

    for (let i = 0; i < 200; i++) {
      if (await ev(`return document.readyState === 'complete'`)) break;
      await sleep(120);
    }
    for (let i = 0; i < 200; i++) {
      if (await ev(`return document.querySelectorAll('#samples button').length > ${IDX}`)) break;
      await sleep(120);
    }

    // 点第 IDX 张样片
    const box = await ev(`
      const b = document.querySelectorAll('#samples button')[${IDX}];
      b.scrollIntoView({block:'center', behavior:'instant'});
      const r = b.getBoundingClientRect();
      return {x: r.left+r.width/2, y: r.top+r.height/2};`);
    await send('Input.dispatchMouseEvent',
      { type: 'mousePressed', x: box.x, y: box.y, button: 'left', clickCount: 1 });
    await send('Input.dispatchMouseEvent',
      { type: 'mouseReleased', x: box.x, y: box.y, button: 'left', clickCount: 1 });

    // 等出图（等到有真实像素）
    let w = 0;
    for (let i = 0; i < 400; i++) {
      w = await ev(`
        const im = document.querySelector('#imgOut');
        return (im.complete && im.naturalWidth > 200) ? im.naturalWidth : 0;`);
      if (w) break;
      await sleep(150);
    }
    await sleep(700);          // 让 busy 遮罩淡出、图片解码完成

    const shot = await send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(OUT, 'demo.png'), Buffer.from(shot.data, 'base64'));
    console.log('demo.png saved, img width =', w);
    process.exitCode = 0;
  } catch (e) {
    console.log('shot 出错: ' + e.message);
    process.exitCode = 2;
  } finally {
    try { child.kill(); } catch (_) { /* 已退出 */ }
    await sleep(300);
    try { fs.rmSync(profile, { recursive: true, force: true }); } catch (_) { /* 占用 */ }
  }
})();
