# -*- coding: utf-8 -*-
"""生成 v7（bebop_core）全套示例：单图成品、四风格对照、海报墙与 2×2 四格分格海报。"""
import glob
import os
import sys

import numpy as np
from PIL import Image, ImageDraw

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)
import bebop_core
import cowboy1bit as C

SAMPLE_DIR = os.path.join(ROOT, 'sample')
OUT = os.path.join(ROOT, 'examples')
os.makedirs(OUT, exist_ok=True)

files = sorted(
    glob.glob(os.path.join(SAMPLE_DIR, '*.jpg')) +
    glob.glob(os.path.join(SAMPLE_DIR, '*.png'))
)

# 为每张样片配最贴合题材的风格 + 星际牛仔配色
RECIPES = {
    'birds_01.jpg':       ('spotlight', 'bebop',   (228, 108, 52)),   # spike 橙
    'birds_02.jpg':       ('spotlight', 'bebop',   (224, 64, 160)),   # faye 品红
    'birds_03.jpg':       ('spotlight', 'bebop',   (110, 154, 72)),   # jet 军绿
    'cat_01.jpg':         ('spotlight', 'bebop',   (232, 200, 88)),   # ed 土黄
    'cat_wall_01.jpg':    ('ink',       'classic', (32, 96, 168)),    # 深夜蓝
    'flowers_01.jpg':     ('spotlight', 'bebop',   (176, 40, 56)),    # vicious 暗红
    'mountain_01.jpg':    ('poster',    'clean',   (32, 96, 168)),    # 深夜蓝
    'rooftop_01.jpg':     ('ink',       'classic', (228, 108, 52)),   # spike 橙
    'water_tower_01.jpg': ('poster',    'clean',   (224, 64, 160)),   # faye 品红
}

# 清理旧命名残留（如 line_*.png）
for old in glob.glob(os.path.join(OUT, 'line_*.png')) + glob.glob(os.path.join(OUT, '[0-9][0-9]_*.png')):
    os.remove(old)

H = 1400
rendered = []
for i, p in enumerate(files):
    bn = os.path.basename(p)
    stem = os.path.splitext(bn)[0]
    style, preset, col = RECIPES.get(bn, ('poster', 'clean', (228, 108, 52)))
    im = Image.open(p).convert('RGB')
    im.thumbnail((H, H), Image.LANCZOS)
    lv = bebop_core.compute_levels(im, style=style, **bebop_core.resolve_params(style, preset))
    out_p = bebop_core.colorize_levels(lv, color=col, style=style, indexed=True)
    out_rgb = out_p.convert('RGB')
    d = float((lv == 0).mean())
    name = '%02d_%s_%s.png' % (i, stem, style)
    out_p.save(os.path.join(OUT, name), compress_level=9)
    rendered.append((bn, style, out_rgb))
    print('%-32s %-10s %sx%s dark=%.3f' % (name, style, out_rgb.width, out_rgb.height, d))

# 同图四风格对照（cat_01 + water_tower_01 双排）
im_a = Image.open(os.path.join(SAMPLE_DIR, 'cat_01.jpg')).convert('RGB')
im_a.thumbnail((600, 600), Image.LANCZOS)
im_b = Image.open(os.path.join(SAMPLE_DIR, 'water_tower_01.jpg')).convert('RGB')
im_b.thumbnail((600, 600), Image.LANCZOS)

styles_demo = [
    ('poster',    'clean',   'poster (pure 2-color)'),
    ('ink',       'classic', 'ink (+clean edges)'),
    ('spotlight', 'bebop',   'spotlight (black bg)'),
    ('cel',       'anime',   'cel (3-tone)'),
]
cw = 420
rows_im = []
for im_x, col in [(im_a, (232, 200, 88)), (im_b, (228, 108, 52))]:
    ch = int(round(im_x.height * cw / float(im_x.width)))
    row = Image.new('RGB', (cw * 4 + 24, ch + 28), (18, 18, 22))
    dr = ImageDraw.Draw(row)
    for k, (st, pr, lb) in enumerate(styles_demo):
        o = C.apply_filter(im_x, color=col, style=st, preset=pr)
        x0 = k * (cw + 8)
        row.paste(o.resize((cw, ch), Image.NEAREST), (x0, 26))
        dr.text((x0 + 6, 6), lb, fill=(235, 235, 235))
    rows_im.append(row)

tot_h = sum(r.height for r in rows_im) + 8
sheet = Image.new('RGB', (rows_im[0].width, tot_h), (18, 18, 22))
sheet.paste(rows_im[0], (0, 0))
sheet.paste(rows_im[1], (0, rows_im[0].height + 8))
sheet.save(os.path.join(OUT, 'presets.png'), compress_level=9)
print('presets.png', sheet.size)

# 海报墙（NEAREST 缩略保持严格 1-bit 锋利边界）
thumbs = []
for _, _, o in rendered:
    sc = min(320.0 / o.width, 320.0 / o.height)
    thumbs.append(o.resize((max(1, int(round(o.width * sc))),
                            max(1, int(round(o.height * sc)))), Image.NEAREST))

cols, cell_w, cell_h = 3, 336, 336
rows = (len(thumbs) + cols - 1) // cols
wall = Image.new('RGB', (cols * cell_w + 16, rows * cell_h + 16), (16, 16, 20))
for k, t in enumerate(thumbs):
    cx = (k % cols) * cell_w + 8 + (cell_w - t.width) // 2
    cy = (k // cols) * cell_h + 8 + (cell_h - t.height) // 2
    wall.paste(t, (cx, cy))
wall.save(os.path.join(OUT, 'wall.png'), compress_level=9)
print('wall.png', wall.size)

# 2×2 四格星际牛仔分格海报示例（water_tower_01）
im_wt = Image.open(os.path.join(SAMPLE_DIR, 'water_tower_01.jpg')).convert('RGB')
im_wt.thumbnail((700, 700), Image.LANCZOS)
lv_wt = bebop_core.compute_levels(im_wt, style='poster', **bebop_core.resolve_params('poster', 'clean'))
collage = bebop_core.make_collage_from_levels(lv_wt, style='poster', gutter=12)
collage.save(os.path.join(OUT, 'collage.png'), compress_level=9)
print('collage.png', collage.size, collage.mode)
