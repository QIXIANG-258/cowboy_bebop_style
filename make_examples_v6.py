# -*- coding: utf-8 -*-
"""生成 line 风格全套示例。"""
import glob
import os
import numpy as np
from PIL import Image
import cowboy1bit as C
import ink5

files = sorted(glob.glob('sample/*'))
COLORS = [(228, 108, 52), (224, 64, 160), (110, 154, 72), (232, 200, 88),
          (32, 96, 168), (176, 40, 56), (8, 88, 152), (228, 108, 52),
          (224, 64, 160), (110, 154, 72), (232, 200, 88), (32, 96, 168),
          (176, 40, 56)]
OUT = 'examples_line'
os.makedirs(OUT, exist_ok=True)

H = 1400
for i, p in enumerate(files):
    im = Image.open(p).convert('RGB')
    im.thumbnail((H, H), Image.LANCZOS)
    col = COLORS[i % len(COLORS)]
    out = C.apply_filter(im, color=col, style='line', **ink5.PRESETS['line'])
    a = np.asarray(out.convert('RGB'))
    d = float(np.all(a == 0, axis=2).mean())
    name = 'line_%02d_%02x%02x%02x.png' % (i, col[0], col[1], col[2])
    out.save(os.path.join(OUT, name))
    print('%-34s %sx%s dark=%.3f' % (name, a.shape[1], a.shape[0], d))

# 同图四预设对照
im = Image.open(files[3]).convert('RGB')
im.thumbnail((900, 900), Image.LANCZOS)
cells = []
for name in ('line', 'dense', 'bold', 'punch'):
    o = C.apply_filter(im, color=(228, 108, 52), style='line',
                       **ink5.PRESETS[name])
    cells.append(o)
w = sum(c.size[0] for c in cells) + 8 * (len(cells) - 1)
h = max(c.size[1] for c in cells)
sheet = Image.new('RGB', (w, h), (255, 255, 255))
x = 0
for c in cells:
    sheet.paste(c, (x, 0))
    x += c.size[0] + 8
sheet.save(os.path.join(OUT, 'presets.png'))
print('presets.png', sheet.size)

# 海报墙
thumbs = []
for p in files:
    im = Image.open(p).convert('RGB')
    im.thumbnail((H, H), Image.LANCZOS)
    i = files.index(p)
    o = C.apply_filter(im, color=COLORS[i % len(COLORS)], style='line',
                       **ink5.PRESETS['line'])
    o.thumbnail((320, 320), Image.LANCZOS)
    thumbs.append(o)
cols, cw, ch = 4, 330, 360
rows = (len(thumbs) + cols - 1) // cols
wall = Image.new('RGB', (cols * cw, rows * ch), (255, 255, 255))
for k, t in enumerate(thumbs):
    wall.paste(t, ((k % cols) * cw + 5, (k // cols) * ch + 5))
wall.save(os.path.join(OUT, 'wall.png'))
print('wall.png', wall.size)
