/* ==========================================================================
 * bebop-engine.js — Pure JavaScript Port of bebop_core.py (v7)
 *
 * Faithful browser / Web Worker / Node.js implementation of the v7
 * Cowboy Bebop 1-bit / 3-tone Notan poster engine:
 *   - CIE Lab conversion (OpenCV D65 [0..1] normalization)
 *   - Fast O(N) box filter & fast separable Gaussian blur
 *   - He & Sun (2015) Fast Guided Color Filter & Rolling Guidance Lab
 *   - Edge-weighted halo-free vignette flattening
 *   - Dual-scale tanh local Notan modeling + border-median chroma pop
 *   - Focus-subject probability map (Laplacian sharpness + 4-strip Lab)
 *   - Bipolar 8-connected island/hole removal + mean-curvature SDF smoothing
 *   - Di Zenzo color gradient tensor + NMS + hysteresis + span pruning +
 *     exact O(N) Meijster-Felzenszwalb 2D Euclidean Distance Transform
 *   - Bicubic upsampling of continuous field + hard 0.5 threshold
 *   - Decoupled 0ms re-colorization & 2x2 four-panel Bebop collage export
 *
 * Zero dependencies · 100% deterministic · runs completely offline.
 * ========================================================================== */
(function (root) {
  "use strict";

  var SPOT_COLORS = [
    { id: "spike",   name: "Spike 橙",   en: "SPIKE",   hex: "#e46c34", rgb: [228, 108, 52] },
    { id: "ed",      name: "Ed 芥末黄",  en: "ED",      hex: "#e8c858", rgb: [232, 200, 88] },
    { id: "faye",    name: "Faye 品红",  en: "FAYE",    hex: "#e040a0", rgb: [224, 64, 160] },
    { id: "jet",     name: "Jet 军绿",   en: "JET",     hex: "#6e9a48", rgb: [110, 154, 72] },
    { id: "vicious", name: "Vicious 暗红", en: "VICIOUS", hex: "#b02838", rgb: [176, 40, 56] },
    { id: "blue",    name: "深夜蓝",     en: "BLUE",    hex: "#2060a8", rgb: [32, 96, 168] },
    { id: "teal",    name: "爵士青",     en: "TEAL",    hex: "#2fa8a0", rgb: [47, 168, 160] },
    { id: "paper",   name: "象牙纸白",   en: "PAPER",   hex: "#ece2cd", rgb: [236, 226, 205] }
  ];

  var STYLE_PRESETS = {
    poster: {
      clean:    { shadow_bias: 0.0,   cleanliness: 0.52, local_detail: 0.45, chroma_pop: 0.35, vignette_fix: 0.65, ink_strength: 0.0,  ink_width: 1.8 },
      bold:     { shadow_bias: 0.06,  cleanliness: 0.75, local_detail: 0.32, chroma_pop: 0.35, vignette_fix: 0.70, ink_strength: 0.0,  ink_width: 1.8 },
      vivid:    { shadow_bias: -0.04, cleanliness: 0.42, local_detail: 0.58, chroma_pop: 0.55, vignette_fix: 0.75, ink_strength: 0.0,  ink_width: 1.8 },
      contrast: { shadow_bias: 0.05,  cleanliness: 0.48, local_detail: 0.25, chroma_pop: 0.20, vignette_fix: 0.30, ink_strength: 0.0,  ink_width: 1.8 }
    },
    ink: {
      classic:  { shadow_bias: 0.0,   cleanliness: 0.50, local_detail: 0.45, chroma_pop: 0.35, vignette_fix: 0.65, ink_strength: 0.42, ink_width: 1.9 },
      fine:     { shadow_bias: -0.02, cleanliness: 0.35, local_detail: 0.55, chroma_pop: 0.40, vignette_fix: 0.65, ink_strength: 0.58, ink_width: 1.5 },
      bold:     { shadow_bias: 0.06,  cleanliness: 0.68, local_detail: 0.35, chroma_pop: 0.35, vignette_fix: 0.70, ink_strength: 0.32, ink_width: 2.6 }
    },
    spotlight: {
      bebop:    { shadow_bias: 0.0,   cleanliness: 0.50, local_detail: 0.48, chroma_pop: 0.40, vignette_fix: 0.80, ink_strength: 0.38, ink_width: 1.8 },
      pure:     { shadow_bias: 0.0,   cleanliness: 0.55, local_detail: 0.48, chroma_pop: 0.40, vignette_fix: 0.80, ink_strength: 0.0,  ink_width: 1.8 },
      drama:    { shadow_bias: 0.10,  cleanliness: 0.60, local_detail: 0.42, chroma_pop: 0.45, vignette_fix: 0.90, ink_strength: 0.30, ink_width: 2.1 }
    },
    cel: {
      anime:    { shadow_bias: 0.0,   cleanliness: 0.50, local_detail: 0.42, chroma_pop: 0.35, vignette_fix: 0.65, ink_strength: 0.35, ink_width: 1.8 },
      clean:    { shadow_bias: 0.0,   cleanliness: 0.58, local_detail: 0.38, chroma_pop: 0.35, vignette_fix: 0.65, ink_strength: 0.0,  ink_width: 1.8 },
      vivid:    { shadow_bias: -0.04, cleanliness: 0.42, local_detail: 0.52, chroma_pop: 0.50, vignette_fix: 0.75, ink_strength: 0.48, ink_width: 1.6 }
    }
  };

  function clamp(v, lo, hi) {
    return v < lo ? lo : (v > hi ? hi : v);
  }

  function reflectIdx(i, n) {
    if (n <= 1) return 0;
    while (i < 0 || i >= n) {
      if (i < 0) i = -i;
      if (i >= n) i = 2 * n - 2 - i;
    }
    return i;
  }

  /* ── sRGB -> OpenCV CIE Lab normalized [0, 1] ── */
  var SRGB_LIN = new Float32Array(256);
  for (var _i = 0; _i < 256; _i++) {
    var _c = _i / 255.0;
    SRGB_LIN[_i] = _c <= 0.04045 ? _c / 12.92 : Math.pow((_c + 0.055) / 1.055, 2.4);
  }
  function labF(t) {
    return t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16.0 / 116.0;
  }

  function rgbaToLab01(rgba, w, h) {
    var n = w * h;
    var L = new Float32Array(n);
    var A = new Float32Array(n);
    var B = new Float32Array(n);
    for (var i = 0, j = 0; i < n; i++, j += 4) {
      var r = SRGB_LIN[rgba[j]];
      var g = SRGB_LIN[rgba[j + 1]];
      var b = SRGB_LIN[rgba[j + 2]];
      var x = (0.412453 * r + 0.357580 * g + 0.180423 * b) / 0.950456;
      var y = (0.212671 * r + 0.715160 * g + 0.072169 * b);
      var z = (0.019334 * r + 0.119193 * g + 0.950227 * b) / 1.088754;
      var fx = labF(x), fy = labF(y), fz = labF(z);
      var lStar = y > 0.008856 ? (116.0 * fy - 16.0) : (903.3 * y);
      var aStar = 500.0 * (fx - fy);
      var bStar = 200.0 * (fy - fz);
      // Match OpenCV 8-bit Lab / 255.0: L*2.55/255 = L/100, (a+128)/255, (b+128)/255
      L[i] = clamp(lStar * 0.01, 0, 1);
      A[i] = clamp((aStar + 128.0) / 255.0, 0, 1);
      B[i] = clamp((bStar + 128.0) / 255.0, 0, 1);
    }
    return [L, A, B];
  }

  /* ── Resize helpers ── */
  function resizeAreaSingle(src, sw, sh, dw, dh) {
    if (sw === dw && sh === dh) return new Float32Array(src);
    var dst = new Float32Array(dw * dh);
    var sx = sw / dw;
    var sy = sh / dh;
    for (var y = 0; y < dh; y++) {
      var y0 = y * sy, y1 = (y + 1) * sy;
      var iy0 = Math.floor(y0), iy1 = Math.min(sh - 1, Math.ceil(y1) - 1);
      for (var x = 0; x < dw; x++) {
        var x0 = x * sx, x1 = (x + 1) * sx;
        var ix0 = Math.floor(x0), ix1 = Math.min(sw - 1, Math.ceil(x1) - 1);
        var sum = 0, wt = 0;
        for (var iy = iy0; iy <= iy1; iy++) {
          var wy = Math.min(iy + 1, y1) - Math.max(iy, y0);
          var row = iy * sw;
          for (var ix = ix0; ix <= ix1; ix++) {
            var wx = Math.min(ix + 1, x1) - Math.max(ix, x0);
            var wxy = wx * wy;
            sum += src[row + ix] * wxy;
            wt += wxy;
          }
        }
        dst[y * dw + x] = wt > 0 ? sum / wt : src[iy0 * sw + ix0];
      }
    }
    return dst;
  }

  function resizeRgbaArea(rgba, sw, sh, dw, dh) {
    if (sw === dw && sh === dh) return new Uint8ClampedArray(rgba);
    var out = new Uint8ClampedArray(dw * dh * 4);
    var sx = sw / dw;
    var sy = sh / dh;
    for (var y = 0; y < dh; y++) {
      var y0 = y * sy, y1 = (y + 1) * sy;
      var iy0 = Math.floor(y0), iy1 = Math.min(sh - 1, Math.ceil(y1) - 1);
      for (var x = 0; x < dw; x++) {
        var x0 = x * sx, x1 = (x + 1) * sx;
        var ix0 = Math.floor(x0), ix1 = Math.min(sw - 1, Math.ceil(x1) - 1);
        var r = 0, g = 0, b = 0, wt = 0;
        for (var iy = iy0; iy <= iy1; iy++) {
          var wy = Math.min(iy + 1, y1) - Math.max(iy, y0);
          var row = iy * sw;
          for (var ix = ix0; ix <= ix1; ix++) {
            var wx = Math.min(ix + 1, x1) - Math.max(ix, x0);
            var wxy = wx * wy;
            var p = (row + ix) * 4;
            r += rgba[p] * wxy;
            g += rgba[p + 1] * wxy;
            b += rgba[p + 2] * wxy;
            wt += wxy;
          }
        }
        var o = (y * dw + x) * 4;
        var inv = wt > 0 ? 1.0 / wt : 1.0;
        out[o]     = Math.round(r * inv);
        out[o + 1] = Math.round(g * inv);
        out[o + 2] = Math.round(b * inv);
        out[o + 3] = 255;
      }
    }
    return out;
  }

  function resizeBilinear(src, sw, sh, dw, dh) {
    if (sw === dw && sh === dh) return new Float32Array(src);
    var dst = new Float32Array(dw * dh);
    var sx = sw / dw;
    var sy = sh / dh;
    for (var y = 0; y < dh; y++) {
      var fy = (y + 0.5) * sy - 0.5;
      var y0 = Math.floor(fy);
      var wy = fy - y0;
      var iy0 = clamp(y0, 0, sh - 1);
      var iy1 = clamp(y0 + 1, 0, sh - 1);
      var r0 = iy0 * sw, r1 = iy1 * sw;
      var dRow = y * dw;
      for (var x = 0; x < dw; x++) {
        var fx = (x + 0.5) * sx - 0.5;
        var x0 = Math.floor(fx);
        var wx = fx - x0;
        var ix0 = clamp(x0, 0, sw - 1);
        var ix1 = clamp(x0 + 1, 0, sw - 1);
        var v0 = src[r0 + ix0] * (1 - wx) + src[r0 + ix1] * wx;
        var v1 = src[r1 + ix0] * (1 - wx) + src[r1 + ix1] * wx;
        dst[dRow + x] = v0 * (1 - wy) + v1 * wy;
      }
    }
    return dst;
  }

  function cubicWeight(t) {
    // Catmull-Rom / OpenCV bicubic (a = -0.75)
    var a = -0.75;
    t = Math.abs(t);
    if (t <= 1) return ((a + 2) * t - (a + 3)) * t * t + 1;
    if (t < 2) return ((a * t - 5 * a) * t + 8 * a) * t - 4 * a;
    return 0;
  }

  function resizeBicubicThreshold(src, sw, sh, dw, dh, thr) {
    var out = new Uint8Array(dw * dh);
    if (sw === dw && sh === dh) {
      for (var k = 0; k < out.length; k++) out[k] = src[k] >= thr ? 1 : 0;
      return out;
    }
    // Two-pass separable bicubic (fast even for 4K exports!)
    var tmp = new Float32Array(dw * sh);
    var sx = sw / dw;
    var sy = sh / dh;

    // Precompute X weights & indices
    var xIdx = new Int32Array(dw * 4);
    var xW = new Float32Array(dw * 4);
    for (var x = 0; x < dw; x++) {
      var fx = (x + 0.5) * sx - 0.5;
      var ix = Math.floor(fx);
      var dx = fx - ix;
      var sumW = 0;
      for (var t = -1; t <= 2; t++) {
        var wv = cubicWeight(dx - t);
        xIdx[x * 4 + t + 1] = clamp(ix + t, 0, sw - 1);
        xW[x * 4 + t + 1] = wv;
        sumW += wv;
      }
      var inv = 1.0 / sumW;
      for (var t2 = 0; t2 < 4; t2++) xW[x * 4 + t2] *= inv;
    }

    for (var y = 0; y < sh; y++) {
      var sRow = y * sw;
      var tRow = y * dw;
      for (var x2 = 0; x2 < dw; x2++) {
        var o4 = x2 * 4;
        tmp[tRow + x2] =
          src[sRow + xIdx[o4]]     * xW[o4] +
          src[sRow + xIdx[o4 + 1]] * xW[o4 + 1] +
          src[sRow + xIdx[o4 + 2]] * xW[o4 + 2] +
          src[sRow + xIdx[o4 + 3]] * xW[o4 + 3];
      }
    }

    for (var y2 = 0; y2 < dh; y2++) {
      var fy = (y2 + 0.5) * sy - 0.5;
      var iy = Math.floor(fy);
      var dy = fy - iy;
      var r0 = clamp(iy - 1, 0, sh - 1) * dw;
      var r1 = clamp(iy,     0, sh - 1) * dw;
      var r2 = clamp(iy + 1, 0, sh - 1) * dw;
      var r3 = clamp(iy + 2, 0, sh - 1) * dw;
      var w0 = cubicWeight(dy + 1);
      var w1 = cubicWeight(dy);
      var w2 = cubicWeight(dy - 1);
      var w3 = cubicWeight(dy - 2);
      var invY = 1.0 / (w0 + w1 + w2 + w3);
      w0 *= invY; w1 *= invY; w2 *= invY; w3 *= invY;
      var oRow = y2 * dw;
      for (var x3 = 0; x3 < dw; x3++) {
        var val = tmp[r0 + x3] * w0 + tmp[r1 + x3] * w1 + tmp[r2 + x3] * w2 + tmp[r3 + x3] * w3;
        out[oRow + x3] = val >= thr ? 1 : 0;
      }
    }
    return out;
  }

  /* ── O(N) Box Filter (separable sliding sum with reflect border) ── */
  function boxFilter(src, w, h, r) {
    if (r <= 0) return new Float32Array(src);
    var tmp = new Float32Array(w * h);
    var dst = new Float32Array(w * h);
    var inv = 1.0 / (2 * r + 1);

    // Horizontal
    for (var y = 0; y < h; y++) {
      var row = y * w;
      var acc = 0;
      for (var k = -r; k <= r; k++) acc += src[row + reflectIdx(k, w)];
      tmp[row] = acc * inv;
      for (var x = 1; x < w; x++) {
        acc += src[row + reflectIdx(x + r, w)] - src[row + reflectIdx(x - r - 1, w)];
        tmp[row + x] = acc * inv;
      }
    }
    // Vertical
    for (var x2 = 0; x2 < w; x2++) {
      var acc2 = 0;
      for (var k2 = -r; k2 <= r; k2++) acc2 += tmp[reflectIdx(k2, h) * w + x2];
      dst[x2] = acc2 * inv;
      for (var y2 = 1; y2 < h; y2++) {
        acc2 += tmp[reflectIdx(y2 + r, h) * w + x2] - tmp[reflectIdx(y2 - r - 1, h) * w + x2];
        dst[y2 * w + x2] = acc2 * inv;
      }
    }
    return dst;
  }

  /* ── Separable Gaussian Blur + Fast Large-Sigma Blur ── */
  function gaussianBlur(src, w, h, sigma) {
    if (sigma <= 0.05) return new Float32Array(src);
    var r = Math.max(1, Math.ceil(sigma * 3.0));
    var klen = 2 * r + 1;
    var ker = new Float32Array(klen);
    var s2 = 2.0 * sigma * sigma;
    var sum = 0;
    for (var i = -r; i <= r; i++) {
      var v = Math.exp(-(i * i) / s2);
      ker[i + r] = v;
      sum += v;
    }
    for (var j = 0; j < klen; j++) ker[j] /= sum;

    var tmp = new Float32Array(w * h);
    var dst = new Float32Array(w * h);
    // Horizontal
    for (var y = 0; y < h; y++) {
      var row = y * w;
      for (var x = 0; x < w; x++) {
        var acc = 0;
        if (x >= r && x < w - r) {
          for (var k = -r; k <= r; k++) acc += src[row + x + k] * ker[k + r];
        } else {
          for (var k2 = -r; k2 <= r; k2++) acc += src[row + reflectIdx(x + k2, w)] * ker[k2 + r];
        }
        tmp[row + x] = acc;
      }
    }
    // Vertical
    for (var y2 = 0; y2 < h; y2++) {
      var dRow = y2 * w;
      var inMid = y2 >= r && y2 < h - r;
      for (var x2 = 0; x2 < w; x2++) {
        var acc2 = 0;
        if (inMid) {
          for (var k3 = -r; k3 <= r; k3++) acc2 += tmp[(y2 + k3) * w + x2] * ker[k3 + r];
        } else {
          for (var k4 = -r; k4 <= r; k4++) acc2 += tmp[reflectIdx(y2 + k4, h) * w + x2] * ker[k4 + r];
        }
        dst[dRow + x2] = acc2;
      }
    }
    return dst;
  }

  function fastBlur(arr, w, h, sigma) {
    if (sigma <= 5.5) return gaussianBlur(arr, w, h, sigma);
    var scale = Math.max(1.0, sigma / 3.5);
    var sw = Math.max(16, Math.round(w / scale));
    var sh = Math.max(16, Math.round(h / scale));
    var small = resizeAreaSingle(arr, w, h, sw, sh);
    var sEff = Math.max(0.8, sigma * (sw / w));
    var blurred = gaussianBlur(small, sw, sh, sEff);
    return resizeBilinear(blurred, sw, sh, w, h);
  }

  /* ── Fast Guided Color Filter (He & Sun 2015) ── */
  function fastGuidedColor(guide, srcChs, w, h, r, eps, sub) {
    var G0 = guide[0], G1 = guide[1], G2 = guide[2];
    var sw = w, sh = h, rs = r;
    var I0 = G0, I1 = G1, I2 = G2;
    var pChs = srcChs;

    if (sub > 1 && Math.min(w, h) >= sub * 16) {
      sw = Math.floor(w / sub);
      sh = Math.floor(h / sub);
      I0 = resizeAreaSingle(G0, w, h, sw, sh);
      I1 = resizeAreaSingle(G1, w, h, sw, sh);
      I2 = resizeAreaSingle(G2, w, h, sw, sh);
      pChs = srcChs.map(function (ch) { return resizeAreaSingle(ch, w, h, sw, sh); });
      rs = Math.max(1, Math.round(r / sub));
    }

    var sn = sw * sh;
    var m0 = boxFilter(I0, sw, sh, rs);
    var m1 = boxFilter(I1, sw, sh, rs);
    var m2 = boxFilter(I2, sw, sh, rs);

    var p00 = new Float32Array(sn), p01 = new Float32Array(sn), p02 = new Float32Array(sn);
    var p11 = new Float32Array(sn), p12 = new Float32Array(sn), p22 = new Float32Array(sn);
    for (var i = 0; i < sn; i++) {
      var a = I0[i], b = I1[i], c = I2[i];
      p00[i] = a * a; p01[i] = a * b; p02[i] = a * c;
      p11[i] = b * b; p12[i] = b * c; p22[i] = c * c;
    }
    var b00 = boxFilter(p00, sw, sh, rs);
    var b01 = boxFilter(p01, sw, sh, rs);
    var b02 = boxFilter(p02, sw, sh, rs);
    var b11 = boxFilter(p11, sw, sh, rs);
    var b12 = boxFilter(p12, sw, sh, rs);
    var b22 = boxFilter(p22, sw, sh, rs);

    var c00 = new Float32Array(sn), c01 = new Float32Array(sn), c02 = new Float32Array(sn);
    var c11 = new Float32Array(sn), c12 = new Float32Array(sn), c22 = new Float32Array(sn);
    var invDet = new Float32Array(sn);
    for (var j = 0; j < sn; j++) {
      var v00 = b00[j] - m0[j] * m0[j] + eps;
      var v01 = b01[j] - m0[j] * m1[j];
      var v02 = b02[j] - m0[j] * m2[j];
      var v11 = b11[j] - m1[j] * m1[j] + eps;
      var v12 = b12[j] - m1[j] * m2[j];
      var v22 = b22[j] - m2[j] * m2[j] + eps;

      var k00 = v11 * v22 - v12 * v12;
      var k01 = -(v01 * v22 - v12 * v02);
      var k02 = v01 * v12 - v11 * v02;
      var k11 = v00 * v22 - v02 * v02;
      var k12 = -(v00 * v12 - v01 * v02);
      var k22 = v00 * v11 - v01 * v01;
      var det = v00 * k00 + v01 * k01 + v02 * k02;
      c00[j] = k00; c01[j] = k01; c02[j] = k02;
      c11[j] = k11; c12[j] = k12; c22[j] = k22;
      invDet[j] = 1.0 / (det > 1e-10 ? det : 1e-10);
    }

    var nFull = w * h;
    var tmp0 = new Float32Array(sn), tmp1 = new Float32Array(sn), tmp2 = new Float32Array(sn);
    var a0s = new Float32Array(sn), a1s = new Float32Array(sn), a2s = new Float32Array(sn);
    var bs  = new Float32Array(sn);

    return pChs.map(function (p) {
      var mp = boxFilter(p, sw, sh, rs);
      for (var k = 0; k < sn; k++) {
        var pv = p[k];
        tmp0[k] = I0[k] * pv;
        tmp1[k] = I1[k] * pv;
        tmp2[k] = I2[k] * pv;
      }
      var bx0 = boxFilter(tmp0, sw, sh, rs);
      var bx1 = boxFilter(tmp1, sw, sh, rs);
      var bx2 = boxFilter(tmp2, sw, sh, rs);
      for (var k2 = 0; k2 < sn; k2++) {
        var cov0 = bx0[k2] - m0[k2] * mp[k2];
        var cov1 = bx1[k2] - m1[k2] * mp[k2];
        var cov2 = bx2[k2] - m2[k2] * mp[k2];
        var id = invDet[k2];
        a0s[k2] = (c00[k2] * cov0 + c01[k2] * cov1 + c02[k2] * cov2) * id;
        a1s[k2] = (c01[k2] * cov0 + c11[k2] * cov1 + c12[k2] * cov2) * id;
        a2s[k2] = (c02[k2] * cov0 + c12[k2] * cov1 + c22[k2] * cov2) * id;
      }
      var ma0 = boxFilter(a0s, sw, sh, rs);
      var ma1 = boxFilter(a1s, sw, sh, rs);
      var ma2 = boxFilter(a2s, sw, sh, rs);
      for (var k3 = 0; k3 < sn; k3++) {
        bs[k3] = mp[k3] - ma0[k3] * m0[k3] - ma1[k3] * m1[k3] - ma2[k3] * m2[k3];
      }
      var mb = boxFilter(bs, sw, sh, rs);

      var A0 = (sw === w && sh === h) ? ma0 : resizeBilinear(ma0, sw, sh, w, h);
      var A1 = (sw === w && sh === h) ? ma1 : resizeBilinear(ma1, sw, sh, w, h);
      var A2 = (sw === w && sh === h) ? ma2 : resizeBilinear(ma2, sw, sh, w, h);
      var BB = (sw === w && sh === h) ? mb  : resizeBilinear(mb,  sw, sh, w, h);

      var out = new Float32Array(nFull);
      for (var m = 0; m < nFull; m++) {
        out[m] = A0[m] * G0[m] + A1[m] * G1[m] + A2[m] * G2[m] + BB[m];
      }
      return out;
    });
  }

  function rollingGuidanceLab(rgba, w, h, sigmaS, iters, r, eps) {
    var lab = rgbaToLab01(rgba, w, h);
    var J = [
      fastBlur(lab[0], w, h, sigmaS),
      fastBlur(lab[1], w, h, sigmaS),
      fastBlur(lab[2], w, h, sigmaS)
    ];
    for (var it = 0; it < iters; it++) {
      J = fastGuidedColor(lab, J, w, h, r, eps, 2);
    }
    for (var c = 0; c < 3; c++) {
      var ch = J[c];
      for (var i = 0; i < ch.length; i++) ch[i] = clamp(ch[i], 0, 1);
    }
    return { raw: lab, abs: J };
  }

  /* ── Fast Exact Percentile (2048-bin histogram or small exact sort) ── */
  function percentile(arr, p, mask) {
    var n = arr.length;
    var lo = Infinity, hi = -Infinity, cnt = 0;
    if (mask) {
      for (var i = 0; i < n; i++) {
        if (!mask[i]) continue;
        var v = arr[i];
        if (v < lo) lo = v;
        if (v > hi) hi = v;
        cnt++;
      }
    } else {
      cnt = n;
      for (var i2 = 0; i2 < n; i2++) {
        var v2 = arr[i2];
        if (v2 < lo) lo = v2;
        if (v2 > hi) hi = v2;
      }
    }
    if (cnt === 0) return 0;
    if (hi - lo < 1e-9) return lo;
    var BINS = 2048;
    var hist = new Uint32Array(BINS);
    var scale = (BINS - 1) / (hi - lo);
    if (mask) {
      for (var j = 0; j < n; j++) {
        if (mask[j]) hist[((arr[j] - lo) * scale) | 0]++;
      }
    } else {
      for (var j2 = 0; j2 < n; j2++) {
        hist[((arr[j2] - lo) * scale) | 0]++;
      }
    }
    var target = (p / 100.0) * (cnt - 1);
    var acc = 0;
    for (var b = 0; b < BINS; b++) {
      acc += hist[b];
      if (acc >= target) return lo + (b + 0.5) / scale;
    }
    return hi;
  }

  function otsu01(arr) {
    var hist = new Uint32Array(256);
    var n = arr.length;
    for (var i = 0; i < n; i++) {
      hist[clamp((arr[i] * 255.0) | 0, 0, 255)]++;
    }
    var sum = 0;
    for (var t = 0; t < 256; t++) sum += t * hist[t];
    var sumB = 0, wB = 0, bestVar = -1, bestThr = 128;
    for (var t2 = 0; t2 < 256; t2++) {
      wB += hist[t2];
      if (wB === 0) continue;
      var wF = n - wB;
      if (wF === 0) break;
      sumB += t2 * hist[t2];
      var mB = sumB / wB;
      var mF = (sum - sumB) / wF;
      var diff = mB - mF;
      var between = wB * wF * diff * diff;
      if (between > bestVar) {
        bestVar = between;
        bestThr = t2;
      }
    }
    return bestThr / 255.0;
  }

  /* ── Scharr 3x3 & Di Zenzo Color Gradient ── */
  function scharrXY(src, w, h) {
    var gx = new Float32Array(w * h);
    var gy = new Float32Array(w * h);
    for (var y = 0; y < h; y++) {
      var ym = reflectIdx(y - 1, h) * w;
      var y0 = y * w;
      var yp = reflectIdx(y + 1, h) * w;
      for (var x = 0; x < w; x++) {
        var xm = reflectIdx(x - 1, w);
        var xp = reflectIdx(x + 1, w);
        var tl = src[ym + xm], tc = src[ym + x], tr = src[ym + xp];
        var ml = src[y0 + xm],                   mr = src[y0 + xp];
        var bl = src[yp + xm], bc = src[yp + x], br = src[yp + xp];
        gx[y0 + x] = -3 * tl + 3 * tr - 10 * ml + 10 * mr - 3 * bl + 3 * br;
        gy[y0 + x] = -3 * tl - 10 * tc - 3 * tr + 3 * bl + 10 * bc + 3 * br;
      }
    }
    return { gx: gx, gy: gy };
  }

  function colorGradient(lab, w, h) {
    var sL = scharrXY(lab[0], w, h);
    var sA = scharrXY(lab[1], w, h);
    var sB = scharrXY(lab[2], w, h);
    var n = w * h;
    var mag = new Float32Array(n);
    var gxx = new Float32Array(n);
    var gyy = new Float32Array(n);
    var gxy = new Float32Array(n);
    for (var i = 0; i < n; i++) {
      var lx = sL.gx[i], ly = sL.gy[i];
      var ax = sA.gx[i] * 1.5, ay = sA.gy[i] * 1.5;
      var bx = sB.gx[i] * 1.5, by = sB.gy[i] * 1.5;
      var xx = lx * lx + ax * ax + bx * bx;
      var yy = ly * ly + ay * ay + by * by;
      var xy = lx * ly + ax * ay + bx * by;
      var d = xx - yy;
      var disc = Math.sqrt(Math.max(d * d + 4.0 * xy * xy, 0));
      gxx[i] = xx; gyy[i] = yy; gxy[i] = xy;
      mag[i] = Math.sqrt(Math.max(0.5 * (xx + yy + disc), 0));
    }
    return { mag: mag, gxx: gxx, gyy: gyy, gxy: gxy };
  }

  /* ── Edge-Weighted Halo-Free Vignette Flattening ── */
  function flattenVignette(Lglob, w, h, strength) {
    if (strength <= 0) return new Float32Array(Lglob);
    var n = w * h;
    var sc = scharrXY(Lglob, w, h);
    var grad = new Float32Array(n);
    for (var i = 0; i < n; i++) grad[i] = Math.hypot(sc.gx[i], sc.gy[i]);
    var gScale = Math.max(percentile(grad, 88.0), 0.08);
    var invG = 1.0 / gScale;
    var wBg = new Float32Array(n);
    var lw = new Float32Array(n);
    for (var j = 0; j < n; j++) {
      var r = grad[j] * invG;
      var wt = clamp(Math.exp(-(r * r) * 4.0), 0.02, 1.0);
      wBg[j] = wt;
      lw[j] = Lglob[j] * wt;
    }
    var sigV = Math.max(20.0, Math.max(w, h) * 0.22);
    var num = fastBlur(lw, w, h, sigV);
    var den = fastBlur(wBg, w, h, sigV);
    var illum = new Float32Array(n);
    for (var k = 0; k < n; k++) illum[k] = num[k] / (den[k] > 1e-4 ? den[k] : 1e-4);
    var medIll = percentile(illum, 50.0);
    var out = new Float32Array(n);
    var kStr = strength * 0.90;
    for (var m = 0; m < n; m++) {
      out[m] = clamp(Lglob[m] - kStr * (illum[m] - medIll), 0, 1);
    }
    return out;
  }

  /* ── Build Notan Tone Field T in [0, 1] ── */
  function buildNotanField(labRaw, labAbs, w, h, localDetail, chromaPop, vignetteFix) {
    var n = w * h;
    var mx = Math.max(w, h);
    var L = labAbs[0], A = labAbs[1], B = labAbs[2];
    var p2 = percentile(L, 2.0);
    var p98 = percentile(L, 98.0);
    var invR = 1.0 / Math.max(p98 - p2, 1e-4);
    var Lglob = new Float32Array(n);
    for (var i = 0; i < n; i++) Lglob[i] = clamp((L[i] - p2) * invR, 0, 1);
    var Lflat = flattenVignette(Lglob, w, h, vignetteFix);

    var T;
    if (localDetail > 0) {
      var Lf = gaussianBlur(labRaw[0], w, h, 0.9);
      var Lmix = new Float32Array(n);
      for (var j = 0; j < n; j++) {
        var lfN = clamp((Lf[j] - p2) * invR, 0, 1);
        Lmix[j] = 0.72 * Lflat[j] + 0.28 * lfN;
      }
      var locMed = fastBlur(Lflat, w, h, Math.max(8.0, mx * 0.055));
      var locSm  = fastBlur(Lmix,  w, h, Math.max(3.0, mx * 0.015));
      T = new Float32Array(n);
      var invD = 1.0 - localDetail;
      for (var k = 0; k < n; k++) {
        var dMed = Math.tanh((Lflat[k] - locMed[k]) * 4.5) * 0.5 + 0.5;
        var dSm  = Math.tanh((Lmix[k]  - locSm[k])  * 5.0) * 0.5 + 0.5;
        var loc = 0.58 * dMed + 0.42 * dSm;
        T[k] = invD * Lflat[k] + localDetail * loc;
      }
    } else {
      T = new Float32Array(Lflat);
    }

    if (chromaPop > 0) {
      var chroma = new Float32Array(n);
      for (var c = 0; c < n; c++) chroma[c] = Math.hypot(A[c] - 0.5, B[c] - 0.5);
      if (percentile(chroma, 98.0) > 0.055) {
        var m = Math.max(4, Math.floor(Math.min(w, h) * 0.07));
        var bmask = new Uint8Array(n);
        for (var y = 0; y < h; y++) {
          var yEdge = y < m || y >= h - m;
          var row = y * w;
          for (var x = 0; x < w; x++) {
            if (yEdge || x < m || x >= w - m) bmask[row + x] = 1;
          }
        }
        var aBg = percentile(A, 50.0, bmask) - 0.5;
        var bBg = percentile(B, 50.0, bmask) - 0.5;
        var cDist = new Float32Array(n);
        for (var c2 = 0; c2 < n; c2++) cDist[c2] = Math.hypot((A[c2] - 0.5) - aBg, (B[c2] - 0.5) - bBg);
        var cScale = Math.max(percentile(cDist, 98.0), 0.05);
        for (var c3 = 0; c3 < n; c3++) cDist[c3] = clamp(cDist[c3] / cScale, 0, 1);
        var cMed = percentile(cDist, 50.0);
        for (var c4 = 0; c4 < n; c4++) T[c4] = clamp(T[c4] + chromaPop * (cDist[c4] - cMed), 0, 1);
      }
    }

    var p1 = percentile(T, 1.0);
    var p99 = percentile(T, 99.0);
    var invT = 1.0 / Math.max(p99 - p1, 1e-4);
    for (var q = 0; q < n; q++) T[q] = clamp((T[q] - p1) * invT, 0, 1);
    return { T: T, Lglob: Lglob };
  }

  /* ── Focus Subject Probability Map (for spotlight style) ── */
  function absLaplacian3(src, w, h) {
    var out = new Float32Array(w * h);
    for (var y = 0; y < h; y++) {
      var ym = reflectIdx(y - 1, h) * w;
      var y0 = y * w;
      var yp = reflectIdx(y + 1, h) * w;
      for (var x = 0; x < w; x++) {
        var xm = reflectIdx(x - 1, w);
        var xp = reflectIdx(x + 1, w);
        var v = src[ym + x] + src[yp + x] + src[y0 + xm] + src[y0 + xp] - 4 * src[y0 + x];
        out[y0 + x] = v < 0 ? -v : v;
      }
    }
    return out;
  }

  function estimateFocusSubject(labRaw, labAbs, Lglob, w, h) {
    var n = w * h;
    var mx = Math.max(w, h);
    var lapL = absLaplacian3(gaussianBlur(labRaw[0], w, h, 0.9), w, h);
    var lapA = absLaplacian3(gaussianBlur(labRaw[1], w, h, 0.9), w, h);
    var lapB = absLaplacian3(gaussianBlur(labRaw[2], w, h, 0.9), w, h);
    var shRaw = new Float32Array(n);
    for (var i = 0; i < n; i++) shRaw[i] = lapL[i] + 1.2 * (lapA[i] + lapB[i]);
    var sh = fastBlur(shRaw, w, h, Math.max(6.0, mx * 0.018));
    var shScale = Math.max(percentile(sh, 98.5), 1e-4);
    for (var i2 = 0; i2 < n; i2++) sh[i2] = clamp(sh[i2] / shScale, 0, 1);

    var Lff = flattenVignette(Lglob, w, h, 1.0);
    var lfA = labAbs[1], lfB = labAbs[2];
    var m = Math.max(6, Math.floor(Math.min(w, h) * 0.05));

    // Collect 4 border strips
    var stripBounds = [
      [0, m, 0, w],
      [h - m, h, 0, w],
      [0, h, 0, m],
      [0, h, w - m, w]
    ];
    var cDist = new Float32Array(n);
    cDist.fill(1e9);

    function medianOf(arr) {
      arr.sort(function (a, b) { return a - b; });
      return arr[arr.length >> 1];
    }

    for (var s = 0; s < 4; s++) {
      var sb = stripBounds[s];
      var ls = [], as = [], bs = [];
      for (var y = sb[0]; y < sb[1]; y++) {
        var row = y * w;
        for (var x = sb[2]; x < sb[3]; x++) {
          var idx = row + x;
          ls.push(Lff[idx]); as.push(lfA[idx]); bs.push(lfB[idx]);
        }
      }
      if (ls.length < 32) continue;
      var medL = medianOf(ls.slice());
      for (var half = 0; half < 2; half++) {
        var gl = [], ga = [], gb = [];
        for (var q = 0; q < ls.length; q++) {
          if (half === 0 ? ls[q] <= medL : ls[q] > medL) {
            gl.push(ls[q]); ga.push(as[q]); gb.push(bs[q]);
          }
        }
        if (gl.length < 16) continue;
        var pL = medianOf(gl), pA = medianOf(ga), pB = medianOf(gb);
        for (var k = 0; k < n; k++) {
          var dl = Lff[k] - pL, da = lfA[k] - pA, db = lfB[k] - pB;
          var d = Math.sqrt(dl * dl + 2.2 * da * da + 2.2 * db * db);
          if (d < cDist[k]) cDist[k] = d;
        }
      }
    }
    var cdScale = Math.max(percentile(cDist, 98.5), 0.06);
    for (var k2 = 0; k2 < n; k2++) cDist[k2] = clamp(cDist[k2] / cdScale, 0, 1);

    var shZone = fastBlur(sh, w, h, Math.max(12.0, mx * 0.042));
    var shZScale = Math.max(percentile(shZone, 92.0), 0.12);
    var fgRaw = new Float32Array(n);
    for (var k3 = 0; k3 < n; k3++) {
      var gate = clamp(shZone[k3] / shZScale, 0.26, 1.0);
      fgRaw[k3] = clamp((0.48 * sh[k3] + 0.36 * cDist[k3] + 0.45 * Math.sqrt(sh[k3] * cDist[k3])) * gate, 0, 1);
    }
    var fgFill = fastBlur(fgRaw, w, h, Math.max(4.5, mx * 0.013));
    var fg = fastGuidedColor(labRaw, [fgFill], w, h, Math.max(10, Math.floor(mx * 0.025)), 0.0006, 2)[0];
    for (var k4 = 0; k4 < n; k4++) fg[k4] = clamp(fg[k4], 0, 1);
    var p5 = percentile(fg, 5.0), p98 = percentile(fg, 98.5);
    var invF = 1.0 / Math.max(p98 - p5, 0.08);
    for (var k5 = 0; k5 < n; k5++) fg[k5] = clamp((fg[k5] - p5) * invF, 0, 1);
    return fg;
  }

  /* ── Bipolar 8-Connected Component Cleaning + Mean-Curvature Smoothing ── */
  function removeSmallComponents(mask, w, h, targetVal, minPx) {
    if (minPx <= 1) return;
    var n = w * h;
    var visited = new Uint8Array(n);
    var queue = new Int32Array(n);
    var comp = new Int32Array(n);
    var flipVal = targetVal ? 0 : 1;

    for (var i = 0; i < n; i++) {
      if (visited[i] || mask[i] !== targetVal) continue;
      var qh = 0, qt = 0, clen = 0;
      queue[qt++] = i;
      visited[i] = 1;
      while (qh < qt) {
        var cur = queue[qh++];
        comp[clen++] = cur;
        var cy = (cur / w) | 0;
        var cx = cur - cy * w;
        var y0 = cy > 0 ? cy - 1 : 0;
        var y1 = cy < h - 1 ? cy + 1 : h - 1;
        var x0 = cx > 0 ? cx - 1 : 0;
        var x1 = cx < w - 1 ? cx + 1 : w - 1;
        for (var ny = y0; ny <= y1; ny++) {
          var row = ny * w;
          for (var nx = x0; nx <= x1; nx++) {
            var ni = row + nx;
            if (!visited[ni] && mask[ni] === targetVal) {
              visited[ni] = 1;
              queue[qt++] = ni;
            }
          }
        }
      }
      if (clen < minPx) {
        for (var c = 0; c < clen; c++) mask[comp[c]] = flipVal;
      }
    }
  }

  function cleanBinaryBoth(mask, w, h, minIsland, minHole) {
    removeSmallComponents(mask, w, h, 1, minIsland);
    removeSmallComponents(mask, w, h, 0, minHole);
  }

  function smoothShapeField(maskIn, w, h, sigmaCurve, passes, minIsland, minHole) {
    var n = w * h;
    var m = new Uint8Array(maskIn);
    cleanBinaryBoth(m, w, h, minIsland, minHole);
    var f = new Float32Array(n);
    for (var i = 0; i < n; i++) f[i] = m[i];

    for (var p = 0; p < passes; p++) {
      f = gaussianBlur(f, w, h, sigmaCurve);
      for (var j = 0; j < n; j++) m[j] = f[j] >= 0.5 ? 1 : 0;
      cleanBinaryBoth(m, w, h, minIsland, minHole);
      for (var k = 0; k < n; k++) f[k] = m[k];
    }
    return gaussianBlur(f, w, h, Math.max(0.75, sigmaCurve * 0.55));
  }

  /* ── Exact O(N) 2D Euclidean Distance Transform (Felzenszwalb & Huttenlocher) ── */
  function edt1d(f, d, v, z, n) {
    var k = 0;
    v[0] = 0;
    z[0] = -1e20;
    z[1] = 1e20;
    for (var q = 1; q < n; q++) {
      var fq = f[q];
      var s;
      while (true) {
        var vk = v[k];
        s = ((fq + q * q) - (f[vk] + vk * vk)) / (2 * q - 2 * vk);
        if (s <= z[k]) {
          k--;
          if (k < 0) { k = 0; break; }
        } else {
          break;
        }
      }
      k++;
      v[k] = q;
      z[k] = s;
      z[k + 1] = 1e20;
    }
    k = 0;
    for (var q2 = 0; q2 < n; q2++) {
      while (z[k + 1] < q2) k++;
      var diff = q2 - v[k];
      d[q2] = diff * diff + f[v[k]];
    }
  }

  function distanceTransformL2(zeroMask, w, h) {
    // zeroMask[i] === 1 means distance = 0 (edge pixel)
    var INF = 1e12;
    var n = w * h;
    var tmp = new Float32Array(n);
    var maxDim = Math.max(w, h);
    var f = new Float32Array(maxDim);
    var d = new Float32Array(maxDim);
    var v = new Int32Array(maxDim);
    var z = new Float32Array(maxDim + 1);

    // Column pass
    for (var x = 0; x < w; x++) {
      for (var y = 0; y < h; y++) f[y] = zeroMask[y * w + x] ? 0 : INF;
      edt1d(f, d, v, z, h);
      for (var y2 = 0; y2 < h; y2++) tmp[y2 * w + x] = d[y2];
    }
    // Row pass
    var out = new Float32Array(n);
    for (var y3 = 0; y3 < h; y3++) {
      var row = y3 * w;
      for (var x2 = 0; x2 < w; x2++) f[x2] = tmp[row + x2];
      edt1d(f, d, v, z, w);
      for (var x3 = 0; x3 < w; x3++) out[row + x3] = Math.sqrt(d[x3]);
    }
    return out;
  }

  /* ── Coherent Accent Ink Lines (Di Zenzo NMS + Hysteresis + Span Pruning + EDT) ── */
  function coherentAccentLines(labAbs, w, h, strength, lineWidth, minSpanFrac) {
    var n = w * h;
    if (strength <= 0) return new Float32Array(n);
    var mx = Math.max(w, h);
    var labClean = [
      gaussianBlur(labAbs[0], w, h, 0.9),
      gaussianBlur(labAbs[1], w, h, 0.9),
      gaussianBlur(labAbs[2], w, h, 0.9)
    ];
    var cg = colorGradient(labClean, w, h);
    var mag = cg.mag, gxx = cg.gxx, gyy = cg.gyy, gxy = cg.gxy;
    var scale = Math.max(percentile(mag, 99.2), 1.6);

    var nms = new Float32Array(n);
    for (var y = 0; y < h; y++) {
      var ym = Math.max(0, y - 1) * w;
      var y0 = y * w;
      var yp = Math.min(h - 1, y + 1) * w;
      for (var x = 0; x < w; x++) {
        var idx = y0 + x;
        var c = mag[idx];
        var theta = 0.5 * Math.atan2(2.0 * gxy[idx], gxx[idx] - gyy[idx]);
        var ang = ((theta * 180.0 / Math.PI) % 180.0 + 180.0) % 180.0;
        var xm = Math.max(0, x - 1);
        var xp = Math.min(w - 1, x + 1);
        var n1, n2;
        if (ang < 22.5 || ang >= 157.5) {
          n1 = mag[y0 + xp]; n2 = mag[y0 + xm];
        } else if (ang < 67.5) {
          n1 = mag[yp + xp]; n2 = mag[ym + xm];
        } else if (ang < 112.5) {
          n1 = mag[yp + x];  n2 = mag[ym + x];
        } else {
          n1 = mag[yp + xm]; n2 = mag[ym + xp];
        }
        if (c >= n1 && c >= n2) nms[idx] = c;
      }
    }

    var hiPct = clamp(98.9 - strength * 6.0, 90.0, 99.3);
    var hiThr = Math.max(percentile(mag, hiPct), 0.42 * scale);
    var loThr = hiThr * 0.45;

    var minSpan = Math.max(16, Math.floor(mx * minSpanFrac));
    var minPx   = Math.max(18, Math.floor(mx * minSpanFrac * 0.95));

    // Connected components over weak edges, keeping only those containing a strong pixel & spanning >= minSpan
    var visited = new Uint8Array(n);
    var queue = new Int32Array(n);
    var comp = new Int32Array(n);
    var edges = new Uint8Array(n);
    var anyEdge = false;

    for (var i = 0; i < n; i++) {
      if (visited[i] || nms[i] < loThr) continue;
      var qh = 0, qt = 0, clen = 0;
      var hasStrong = false;
      var minX = w, maxX = 0, minY = h, maxY = 0;
      queue[qt++] = i;
      visited[i] = 1;
      while (qh < qt) {
        var cur = queue[qh++];
        comp[clen++] = cur;
        if (nms[cur] >= hiThr) hasStrong = true;
        var cy = (cur / w) | 0;
        var cx = cur - cy * w;
        if (cx < minX) minX = cx;
        if (cx > maxX) maxX = cx;
        if (cy < minY) minY = cy;
        if (cy > maxY) maxY = cy;
        var ry0 = cy > 0 ? cy - 1 : 0;
        var ry1 = cy < h - 1 ? cy + 1 : h - 1;
        var rx0 = cx > 0 ? cx - 1 : 0;
        var rx1 = cx < w - 1 ? cx + 1 : w - 1;
        for (var ny = ry0; ny <= ry1; ny++) {
          var rOff = ny * w;
          for (var nx = rx0; nx <= rx1; nx++) {
            var ni = rOff + nx;
            if (!visited[ni] && nms[ni] >= loThr) {
              visited[ni] = 1;
              queue[qt++] = ni;
            }
          }
        }
      }
      var bw = maxX - minX + 1;
      var bh = maxY - minY + 1;
      if (hasStrong && Math.max(bw, bh) >= minSpan && clen >= minPx) {
        for (var c2 = 0; c2 < clen; c2++) edges[comp[c2]] = 1;
        anyEdge = true;
      }
    }

    // Clear 3px border
    for (var by = 0; by < h; by++) {
      for (var bx = 0; bx < w; bx++) {
        if (by < 3 || by >= h - 3 || bx < 3 || bx >= w - 3) edges[by * w + bx] = 0;
      }
    }
    if (!anyEdge) return new Float32Array(n);

    var dist = distanceTransformL2(edges, w, h);
    var halfW = Math.max(0.75, lineWidth * 0.5);
    var stroke = new Float32Array(n);
    for (var k = 0; k < n; k++) {
      stroke[k] = clamp(1.0 - (dist[k] - halfW) / 1.15, 0, 1);
    }
    return stroke;
  }

  /* ── Public API: computeLevels (color-independent discrete layers) ── */
  function computeLevels(rgba, W, H, opts) {
    opts = opts || {};
    var style = opts.style || "poster";
    var shadowBias  = clamp(opts.shadow_bias  != null ? opts.shadow_bias  : 0.0,  -0.40, 0.40);
    var cleanliness = clamp(opts.cleanliness  != null ? opts.cleanliness  : 0.52,  0.0,  1.0);
    var localDetail = clamp(opts.local_detail != null ? opts.local_detail : 0.45,  0.0,  1.0);
    var chromaPop   = clamp(opts.chroma_pop   != null ? opts.chroma_pop   : 0.35,  0.0,  1.0);
    var vignetteFix = clamp(opts.vignette_fix != null ? opts.vignette_fix : 0.65,  0.0,  1.0);
    var inkStrength = clamp(opts.ink_strength != null ? opts.ink_strength : 0.0,   0.0,  1.0);
    var inkWidth    = clamp(opts.ink_width    != null ? opts.ink_width    : 1.9,   0.8,  5.0);
    var invert      = !!opts.invert;
    var workEdge    = opts.work_edge || 760;

    var mxFull = Math.max(W, H);
    var ww = W, wh = H, rgbW = rgba;
    if (mxFull > workEdge) {
      var sc = workEdge / mxFull;
      ww = Math.max(32, Math.round(W * sc));
      wh = Math.max(32, Math.round(H * sc));
      rgbW = resizeRgbaArea(rgba, W, H, ww, wh);
    }

    var sigmaS   = 1.5 + cleanliness * 3.0;
    var rGuide   = Math.max(4, Math.round(4 + cleanliness * 5));
    var epsGuide = 0.0025 + cleanliness * 0.006;

    var rg = rollingGuidanceLab(rgbW, ww, wh, sigmaS, 2, rGuide, epsGuide);
    var nf = buildNotanField(rg.raw, rg.abs, ww, wh, localDetail, chromaPop, vignetteFix);
    var T = nf.T, Lglob = nf.Lglob;

    var tOtsu = otsu01(T);
    var tMed  = percentile(T, 50.0);
    var thresh = clamp(0.55 * tOtsu + 0.45 * tMed + shadowBias, 0.06, 0.94);

    var areaW = ww * wh;
    var minIsland  = Math.max(10, Math.floor(areaW * (0.00020 + cleanliness * 0.00105)));
    var minHole    = Math.max(10, Math.floor(areaW * (0.00018 + cleanliness * 0.00095)));
    var sigmaCurve = 0.9 + cleanliness * 1.55;

    var nW = ww * wh;
    var rawLit = new Uint8Array(nW);

    if (style === "spotlight") {
      var fg = estimateFocusSubject(rg.raw, rg.abs, Lglob, ww, wh);
      var fgT = clamp(0.36 + shadowBias * 0.55, 0.14, 0.78);
      var fgMask = new Uint8Array(nW);
      for (var i = 0; i < nW; i++) fgMask[i] = fg[i] >= fgT ? 1 : 0;
      var subjField = smoothShapeField(fgMask, ww, wh, sigmaCurve * 1.05, 2, minIsland * 2, minHole * 2);
      var subjClean = new Uint8Array(nW);
      var anySubj = false;
      for (var i2 = 0; i2 < nW; i2++) {
        if (subjField[i2] >= 0.5) { subjClean[i2] = 1; anySubj = true; }
      }
      var pct = clamp(25.0 + shadowBias * 40.0, 6.0, 68.0);
      var tIn = anySubj ? percentile(T, pct, subjClean) : 0.35;
      for (var i3 = 0; i3 < nW; i3++) rawLit[i3] = (subjClean[i3] && T[i3] >= tIn) ? 1 : 0;
    } else {
      for (var i4 = 0; i4 < nW; i4++) rawLit[i4] = T[i4] >= thresh ? 1 : 0;
    }

    if (invert) {
      for (var inv = 0; inv < nW; inv++) rawLit[inv] = rawLit[inv] ? 0 : 1;
    }

    var litField = smoothShapeField(rawLit, ww, wh, sigmaCurve, 2, minIsland, minHole);

    if (inkStrength > 0) {
      var stroke = coherentAccentLines(rg.abs, ww, wh, inkStrength, inkWidth, 0.042 + cleanliness * 0.025);
      for (var s = 0; s < nW; s++) {
        var v = 1.0 - stroke[s];
        if (v < litField[s]) litField[s] = v;
      }
    }

    var levels = resizeBicubicThreshold(litField, ww, wh, W, H, 0.5);
    var hiField = null;

    if (style === "cel") {
      var Lcel = new Float32Array(nW);
      for (var c = 0; c < nW; c++) Lcel[c] = invert ? (1.0 - Lglob[c]) : Lglob[c];
      var anyLit = false;
      for (var c2 = 0; c2 < nW; c2++) { if (rawLit[c2]) { anyLit = true; break; } }
      var tHi = anyLit ? percentile(Lcel, 58.0, rawLit) : 0.72;
      var hiMask = new Uint8Array(nW);
      for (var c3 = 0; c3 < nW; c3++) hiMask[c3] = (rawLit[c3] && Lcel[c3] >= tHi) ? 1 : 0;
      hiField = smoothShapeField(hiMask, ww, wh, sigmaCurve, 2, minIsland, minHole);
      var hiFull = resizeBicubicThreshold(hiField, ww, wh, W, H, 0.5);
      for (var c4 = 0; c4 < levels.length; c4++) {
        if (levels[c4] === 1 && hiFull[c4] === 1) levels[c4] = 2;
      }
    }

    return {
      levels: levels,
      width: W,
      height: H,
      workWidth: ww,
      workHeight: wh,
      litField: litField,
      hiField: hiField,
      style: style
    };
  }

  /* Upsample cached continuous fields to full export resolution (for instant 4K export!) */
  function upsampleLevels(litField, hiField, ww, wh, outW, outH, style) {
    var levels = resizeBicubicThreshold(litField, ww, wh, outW, outH, 0.5);
    if (style === "cel" && hiField) {
      var hiFull = resizeBicubicThreshold(hiField, ww, wh, outW, outH, 0.5);
      for (var i = 0; i < levels.length; i++) {
        if (levels[i] === 1 && hiFull[i] === 1) levels[i] = 2;
      }
    }
    return levels;
  }

  function paletteFor(rgb, style, darkRgb) {
    var dk = darkRgb || [0, 0, 0];
    var r = rgb[0], g = rgb[1], b = rgb[2];
    if (style !== "cel") return [dk, [r, g, b]];
    var mid = [Math.round(r * 0.76), Math.round(g * 0.76), Math.round(b * 0.76)];
    var hi = [
      Math.min(255, Math.round(r * 0.65 + 255 * 0.35)),
      Math.min(255, Math.round(g * 0.65 + 248 * 0.35)),
      Math.min(255, Math.round(b * 0.65 + 232 * 0.35))
    ];
    return [dk, mid, hi];
  }

  function colorizeLevelsToRgba(levels, rgb, style, darkRgb) {
    var pal = paletteFor(rgb, style, darkRgb);
    var n = levels.length;
    var out = new Uint8ClampedArray(n * 4);
    var p0 = pal[0], p1 = pal[1], p2 = pal[2] || pal[1];
    for (var i = 0, j = 0; i < n; i++, j += 4) {
      var lv = levels[i];
      var col = lv === 0 ? p0 : (lv === 2 ? p2 : p1);
      out[j]     = col[0];
      out[j + 1] = col[1];
      out[j + 2] = col[2];
      out[j + 3] = 255;
    }
    return out;
  }

  function makeCollage2x2Rgba(levels, w, h, colors, style, darkRgb, gutter) {
    var cols = colors && colors.length >= 4 ? colors : [
      [228, 108, 52],
      [224, 64, 160],
      [110, 154, 72],
      [232, 200, 88]
    ];
    var dk = darkRgb || [0, 0, 0];
    var g = Math.max(4, gutter || Math.round(Math.max(w, h) * 0.015));
    var outW = w * 2 + g * 3;
    var outH = h * 2 + g * 3;
    var out = new Uint8ClampedArray(outW * outH * 4);
    for (var i = 0; i < out.length; i += 4) {
      out[i] = dk[0]; out[i + 1] = dk[1]; out[i + 2] = dk[2]; out[i + 3] = 255;
    }
    var offsets = [
      [g, g],
      [g * 2 + w, g],
      [g, g * 2 + h],
      [g * 2 + w, g * 2 + h]
    ];
    for (var p = 0; p < 4; p++) {
      var pal = paletteFor(cols[p], style, dk);
      var ox = offsets[p][0], oy = offsets[p][1];
      var p0 = pal[0], p1 = pal[1], p2 = pal[2] || pal[1];
      for (var y = 0; y < h; y++) {
        var sRow = y * w;
        var dRow = (oy + y) * outW + ox;
        for (var x = 0; x < w; x++) {
          var lv = levels[sRow + x];
          var col = lv === 0 ? p0 : (lv === 2 ? p2 : p1);
          var di = (dRow + x) * 4;
          out[di] = col[0]; out[di + 1] = col[1]; out[di + 2] = col[2]; out[di + 3] = 255;
        }
      }
    }
    return { rgba: out, width: outW, height: outH };
  }

  function hexToRgb(hex) {
    var m = String(hex || "").trim().match(/^#?([0-9a-f]{6})$/i);
    if (!m) return [228, 108, 52];
    var v = parseInt(m[1], 16);
    return [(v >> 16) & 255, (v >> 8) & 255, v & 255];
  }

  var api = {
    SPOT_COLORS: SPOT_COLORS,
    STYLE_PRESETS: STYLE_PRESETS,
    computeLevels: computeLevels,
    upsampleLevels: upsampleLevels,
    paletteFor: paletteFor,
    colorizeLevelsToRgba: colorizeLevelsToRgba,
    makeCollage2x2Rgba: makeCollage2x2Rgba,
    hexToRgb: hexToRgb
  };

  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  } else {
    root.BebopEngine = api;
  }
})(typeof self !== "undefined" ? self : globalThis);
