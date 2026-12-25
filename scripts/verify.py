# -*- coding: utf-8 -*-
"""v7 (bebop_core) 全量验证：严格色数、确定性、像素级分辨率不变性、单调调参、反相、CLI 色彩解析。"""
import glob
import os
import sys
import time

import numpy as np
from PIL import Image

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)
import bebop_core
import cowboy1bit as C

files = sorted(
    glob.glob(os.path.join(ROOT, 'sample', '*.jpg')) +
    glob.glob(os.path.join(ROOT, 'sample', '*.png'))
)
print('samples:', len(files))
fails = []


def colors_of(im):
    a = np.asarray(im.convert('RGB'), dtype=np.uint32)
    packed = np.unique((a[..., 0] << 16) | (a[..., 1] << 8) | a[..., 2])
    return [((int(v) >> 16) & 255, (int(v) >> 8) & 255, int(v) & 255) for v in packed]


def load(p, edge):
    im = Image.open(p).convert('RGB')
    im.thumbnail((edge, edge), Image.LANCZOS)
    return im


def dark_of(im):
    a = np.asarray(im.convert('RGB'))
    return float(np.all(a == 0, axis=2).mean())


# ---- 1. 全风格全预设严格色数断言 ----
for style, presets in bebop_core.STYLE_PRESETS.items():
    want_n = 3 if style == 'cel' else 2
    for pname in presets:
        bad = 0
        for p in files:
            im = load(p, 1000)
            out = C.apply_filter(im, color=C.PRESETS['spike'],
                                 style=style, preset=pname)
            cs = colors_of(out)
            if len(cs) != want_n:
                bad += 1
                fails.append('%s/%s %s -> %d colors (want %d) %s'
                             % (style, pname, os.path.basename(p), len(cs), want_n, cs[:4]))
        print('[1] %-10s/%-8s %d-color: fails = %d' % (style, pname, want_n, bad))

# ---- 2. 1-bit 模式颜色严格等于 {(0,0,0), 传入色} ----
faye = tuple(C.PRESETS['faye'])
bad2 = 0
for style in ('poster', 'ink', 'spotlight'):
    for p in files[:4]:
        im = load(p, 900)
        out = C.apply_filter(im, color=faye, style=style)
        cs = set(colors_of(out))
        if cs != {(0, 0, 0), faye}:
            bad2 += 1
            fails.append('%s exact palette %s -> %s'
                         % (style, os.path.basename(p), sorted(cs)))
print('[2] exact 2-color palette: fails =', bad2)

# ---- 3. 100% 确定性（同图连跑两次 0 像素差异）----
bad3 = 0
for style in bebop_core.CORE_STYLES:
    im = load(files[3], 900)
    a = np.asarray(C.apply_filter(im, color=C.PRESETS['spike'], style=style))
    b = np.asarray(C.apply_filter(im, color=C.PRESETS['spike'], style=style))
    diff = int((a != b).any(axis=2).sum())
    if diff != 0:
        bad3 += 1
        fails.append('%s non-deterministic: %d diff pixels' % (style, diff))
print('[3] 100% determinism (0 diff px): fails =', bad3)

# ---- 4. 真·像素级分辨率不变性（600 / 1000 / 2000px）----
print('\n--- resolution invariance (poster/clean @ 600/1000/2000) ---')
for i, p in enumerate(files):
    im6 = load(p, 600)
    im10 = load(p, 1000)
    im20 = load(p, 2000)
    t0 = time.perf_counter()
    o6 = C.apply_filter(im6, color=C.PRESETS['spike'], style='poster')
    o10 = C.apply_filter(im10, color=C.PRESETS['spike'], style='poster')
    t20_0 = time.perf_counter()
    o20 = C.apply_filter(im20, color=C.PRESETS['spike'], style='poster')
    dt20 = (time.perf_counter() - t20_0) * 1000.0

    fracs = [dark_of(o6), dark_of(o10), dark_of(o20)]
    spread = max(fracs) - min(fracs)
    # Compare actual pixels of 2000px downsampled (NEAREST) to 1000px vs native 1000px!
    a10 = np.asarray(o10)
    a20_down = np.asarray(o20.resize(o10.size, Image.NEAREST))
    agree = float(np.all(a10 == a20_down, axis=2).mean())
    flag = 'OK' if (spread < 0.03 and agree >= 0.96) else 'DRIFT'
    print('  #%02d dark: %.3f %.3f %.3f  spread=%.3f  1k/2k_agree=%.1f%%  2k=%.0fms  %s'
          % (i, fracs[0], fracs[1], fracs[2], spread, agree * 100, dt20, flag))
    if spread >= 0.05 or agree < 0.94:
        fails.append('#%02d resolution drift spread=%.3f agree=%.3f' % (i, spread, agree))

# ---- 5. shadow_bias 单调性验证（右拉必更黑，不再反向）----
im_m = load(files[3], 900)
bad5 = 0
for style in ('poster', 'ink', 'spotlight'):
    d_lo = dark_of(C.apply_filter(im_m, style=style, shadow_bias=-0.15))
    d_mid = dark_of(C.apply_filter(im_m, style=style, shadow_bias=0.0))
    d_hi = dark_of(C.apply_filter(im_m, style=style, shadow_bias=0.15))
    if not (d_lo < d_mid < d_hi):
        bad5 += 1
        fails.append('%s shadow_bias non-monotonic: %.3f / %.3f / %.3f' % (style, d_lo, d_mid, d_hi))
    else:
        print('  monotonic %-9s: %.3f < %.3f < %.3f  OK' % (style, d_lo, d_mid, d_hi))
print('[5] shadow_bias monotonicity: fails =', bad5)

# ---- 6. 反相（仍保严格色数 + 真翻转）----
bad6 = 0
for style in ('poster', 'ink', 'spotlight', 'cel'):
    want_n = 3 if style == 'cel' else 2
    im = load(files[3], 800)
    a = C.apply_filter(im, color=C.PRESETS['paper'], style=style)
    b = C.apply_filter(im, color=C.PRESETS['paper'], style=style + '-reverse')
    if len(colors_of(b)) != want_n:
        bad6 += 1
        fails.append('%s-reverse colors=%d (want %d)' % (style, len(colors_of(b)), want_n))
    fl = float((np.asarray(a) != np.asarray(b)).any(axis=2).mean())
    if fl < 0.20:
        bad6 += 1
        fails.append('%s-reverse flip ratio too low: %.3f' % (style, fl))
print('[6] reverse strict colors & real flip: fails =', bad6)

# ---- 7. CLI 颜色解析（预设 / hex / #hex / short hex / RGB）----
bad7 = 0
for raw, want in [
    ('spike', (228, 108, 52)),
    ('e46c34', (228, 108, 52)),
    ('#e46c34', (228, 108, 52)),
    ('#f80', (255, 136, 0)),
    ('228,108,52', (228, 108, 52)),
]:
    got = C._parse_color(raw)
    if got != want:
        bad7 += 1
        fails.append('_parse_color(%r) = %r != %r' % (raw, got, want))
print('[7] CLI _parse_color formats: fails =', bad7)

# ---- 8. 索引色 PNG 逐像素一致性 + 2×2 四格海报 ----
bad8 = 0
im_c = load(files[-1], 900)
for st, want_n in (('poster', 2), ('ink', 2), ('spotlight', 2), ('cel', 3)):
    o_rgb = C.apply_filter(im_c, color=C.PRESETS['spike'], style=st)
    lv = bebop_core.compute_levels(im_c, style=st, **bebop_core.resolve_params(st))
    o_idx = bebop_core.colorize_levels(lv, color=C.PRESETS['spike'], style=st, indexed=True)
    if o_idx.mode != 'P' or not np.array_equal(np.asarray(o_rgb), np.asarray(o_idx.convert('RGB'))):
        bad8 += 1
        fails.append('%s indexed PNG parity mismatch' % st)
col_im = bebop_core.make_collage_from_levels(
    bebop_core.compute_levels(im_c, style='poster', **bebop_core.resolve_params('poster')),
    style='poster',
)
if col_im.mode != 'P' or len(colors_of(col_im)) != 5:
    bad8 += 1
    fails.append('collage mode=%s colors=%d' % (col_im.mode, len(colors_of(col_im))))
print('[8] indexed PNG parity & 4-panel collage: fails =', bad8)

print('\n=== FAILS: %d ===' % len(fails))
for f in fails:
    print('  ', f)
sys.exit(1 if fails else 0)
