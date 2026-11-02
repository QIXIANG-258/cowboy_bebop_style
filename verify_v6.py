# -*- coding: utf-8 -*-
"""v6 (line 风格) 全量验证：2 色、分辨率不变性、黑占比、预设覆盖。"""
import os
import glob
import sys
import numpy as np
from PIL import Image

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import cowboy1bit as C
import ink5

files = sorted(glob.glob('sample/*.jpg') + glob.glob('sample/*.png'))
print('samples:', len(files))
fails = []


def colors_of(im):
    a = np.asarray(im.convert('RGB'))
    return [tuple(int(v) for v in c) for c in np.unique(a.reshape(-1, 3), axis=0)]


def load(p, edge):
    im = Image.open(p).convert('RGB')
    im.thumbnail((edge, edge), Image.LANCZOS)
    return im


def dark_of(im):
    a = np.asarray(im.convert('RGB'))
    return float(np.all(a == 0, axis=2).mean())


# ---- 1. 每个预设都必须正好 2 色 ----
for name in sorted(ink5.PRESETS):
    bad = 0
    for p in files:
        im = load(p, 1200)
        out = C.apply_filter(im, color=C.PRESETS['spike'], style='line',
                             **ink5.PRESETS[name])
        cs = colors_of(out)
        if len(cs) != 2:
            bad += 1
            fails.append('line/%s %s -> %d colors %s'
                         % (name, os.path.basename(p), len(cs), cs[:4]))
    print('[1] line/%s 2-color: fails = %d' % (name, bad))

# ---- 2. 颜色必须严格等于 (黑, 传入色) ----
for p in files:
    im = load(p, 900)
    out = C.apply_filter(im, color=C.PRESETS['faye'], style='line',
                         **ink5.PRESETS['line'])
    cs = set(colors_of(out))
    if cs != {(0, 0, 0), tuple(C.PRESETS['faye'])}:
        fails.append('line color %s -> %s' % (os.path.basename(p), sorted(cs)))
print('[2] exact 2-color palette: fails =', len(fails))

# ---- 3. 分辨率不变性 ----
print('\n--- resolution invariance (line/line) ---')
for i, p in enumerate(files):
    fracs = []
    for edge in (400, 800, 1600):
        im = load(p, edge)
        out = C.apply_filter(im, color=C.PRESETS['spike'], style='line',
                             **ink5.PRESETS['line'])
        fracs.append(dark_of(out))
    spread = max(fracs) - min(fracs)
    flag = 'OK  ' if spread < 0.06 else ('WARN' if spread < 0.10 else 'DRIFT')
    print('  #%02d dark: %s  spread=%.3f  %s'
          % (i, ' '.join('%.3f' % f for f in fracs), spread, flag))
    if spread >= 0.10:
        fails.append('#%02d line resolution drift %.3f' % (i, spread))

# ---- 4. 黑占比不能失控（全黑/全色都算失败）----
print('\n--- dark ratio (line/line @1200) ---')
for i, p in enumerate(files):
    im = load(p, 1200)
    out = C.apply_filter(im, color=C.PRESETS['spike'], style='line',
                         **ink5.PRESETS['line'])
    d = dark_of(out)
    flag = 'OK  ' if 0.30 <= d <= 0.70 else 'OUT '
    print('  #%02d dark=%.3f %s' % (i, d, flag))
    if not (0.15 <= d <= 0.85):
        fails.append('#%02d line dark=%.3f out of range' % (i, d))

# ---- 5. invert 必须仍然 2 色 ----
for p in files[:4]:
    im = load(p, 800)
    out = C.apply_filter(im, color=C.PRESETS['paper'], style='line-reverse',
                         **ink5.PRESETS['line'])
    if len(colors_of(out)) != 2:
        fails.append('line-reverse %s -> %d colors'
                     % (os.path.basename(p), len(colors_of(out))))
print('\n[5] line-reverse 2-color: fails =', len(fails))

print('\n=== FAILS: %d ===' % len(fails))
for f in fails:
    print('  ', f)
