/* Web Worker host for bebop-engine.js — keeps main thread 60fps smooth */
(function () {
  var engineUrl = "./bebop-engine.js";
  try {
    var m = String(self.location && self.location.search || "").match(/[?&]ev=([a-zA-Z0-9_-]{4,24})/);
    if (m) engineUrl = "./bebop-engine.js?v=" + m[1];
  } catch (_) {}
  importScripts(engineUrl);
})();

self.onmessage = function (ev) {
  var msg = ev.data || {};
  var id = msg.id;
  try {
    var t0 = performance.now();
    if (msg.cmd === "compute") {
      var rgba = new Uint8ClampedArray(msg.rgbaBuffer);
      var res = self.BebopEngine.computeLevels(rgba, msg.width, msg.height, msg.opts);
      var ms = Math.round(performance.now() - t0);
      var transfers = [res.levels.buffer, res.litField.buffer];
      if (res.hiField) transfers.push(res.hiField.buffer);
      self.postMessage({
        id: id,
        ok: true,
        cmd: "compute",
        ms: ms,
        width: res.width,
        height: res.height,
        workWidth: res.workWidth,
        workHeight: res.workHeight,
        style: res.style,
        levelsBuffer: res.levels.buffer,
        litFieldBuffer: res.litField.buffer,
        hiFieldBuffer: res.hiField ? res.hiField.buffer : null
      }, transfers);
    } else if (msg.cmd === "upsample") {
      var lit = new Float32Array(msg.litFieldBuffer);
      var hi = msg.hiFieldBuffer ? new Float32Array(msg.hiFieldBuffer) : null;
      var lv = self.BebopEngine.upsampleLevels(lit, hi, msg.workWidth, msg.workHeight, msg.outWidth, msg.outHeight, msg.style);
      var ms2 = Math.round(performance.now() - t0);
      self.postMessage({
        id: id,
        ok: true,
        cmd: "upsample",
        ms: ms2,
        width: msg.outWidth,
        height: msg.outHeight,
        levelsBuffer: lv.buffer
      }, [lv.buffer]);
    }
  } catch (err) {
    self.postMessage({ id: id, ok: false, error: String(err && err.message ? err.message : err) });
  }
};
