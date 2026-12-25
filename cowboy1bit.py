# -*- coding: utf-8 -*-
"""
cowboy1bit —— 星际牛仔 (1-bit / 3-tone) 双色海报滤镜  v7

核心引擎见 `bebop_core.py`：
  * CIE Lab 快速彩色引导 Rolling Guidance 抽象，彻底消灭脏噪点与碎斑
  * 双极性去孤岛/去针孔 + 均值曲率流 SDF 平滑，两种颜色的分界本身就是矢量级清晰轮廓
  * 无光晕边缘加权去暗角 + 局部明暗造型 + Lab 色度分离
  * 100% 确定性、跨分辨率一致、双三次升采样硬切 0.5（4K 导出无锯齿无灰边）

四种核心风格
------------
  poster     双色界线（默认，严格 1-bit 两色）
             零额外描线，完全靠黑与纯色的平滑分界勾勒轮廓与光影。
  ink        硬边漫线（严格 1-bit 两色）
             双色界线 + 稀疏连贯的 Lab 彩色边缘漫画线（绝不画天空等高线）。
  spotlight  主体压黑（严格 1-bit 两色）
             浅景深/飞鸟/人像/花丛专用：虚化背景与天空暗角压成实黑，主体精准上色。
  cel        三阶赛璐璐（严格 3 色：墨黑 + 深主色 + 亮高光）
             复刻《星际牛仔》分格海报的赛璐璐平涂质感，无光晕。

兼容保留风格：line（映射至新版 ink）、mass、flat、bands、panels、subject。

用法
----
    from cowboy1bit import apply_filter, PRESETS
    out = apply_filter(img, color=PRESETS['spike'], style='poster')
    out = apply_filter(img, color=PRESETS['faye'], style='ink', preset='classic')
    out = apply_filter(img, color=PRESETS['vicious'], style='spotlight')
    out = apply_filter(img, color=PRESETS['blue'], style='cel')

命令行
------
    python cowboy1bit.py in.jpg out.png --style poster --color spike
    python cowboy1bit.py in.jpg out.png --style ink --color #e46c34 --shadow 0.05
    python cowboy1bit.py in.jpg out.png --style spotlight --color vicious --invert
    python cowboy1bit.py --batch sample --outdir output --style poster
"""
import os
import glob
import argparse

import numpy as np
import cv2
from PIL import Image, ImageOps


# ---------------------------------------------------------------- 常量

BAYER8 = np.array([
    [ 0, 32,  8, 40,  2, 34, 10, 42],
    [48, 16, 56, 24, 50, 18, 58, 26],
    [12, 44,  4, 36, 14, 46,  6, 38],
    [60, 28, 52, 20, 62, 30, 54, 22],
    [ 3, 35, 11, 43,  1, 33,  9, 41],
    [51, 19, 59, 27, 49, 17, 57, 25],
    [15, 47,  7, 39, 13, 45,  5, 37],
    [63, 31, 55, 23, 61, 29, 53, 21],
], dtype=np.float32) / 64.0 - 0.5

BLACK = (0, 0, 0)

# 从灵感图取样的经典星际牛仔纯色
PRESETS = {
    'spike':   (228, 108, 52),    # 橙  —— 主视觉 / 海报
    'faye':    (224, 64, 160),    # 品红
    'jet':     (110, 154, 72),    # 军绿
    'ed':      (232, 200, 88),    # 土黄
    'vicious': (176, 40, 56),     # 暗红
    'blue':    (32, 96, 168),     # 深夜蓝
    'teal':    (47, 168, 160),    # 青
    'paper':   (236, 226, 205),   # 米白（反相用）
}

# 多色 bands 方案的三色板：黑 + 主色 + 高光色
DUO_PALETTES = {
    'orange': [(0, 0, 0), (228, 108, 52), (246, 190, 120)],
    'blue':   [(0, 0, 0), (32, 96, 168), (150, 200, 240)],
    'green':  [(0, 0, 0), (110, 154, 72), (176, 210, 130)],
    'red':    [(0, 0, 0), (176, 40, 56), (232, 140, 130)],
}

# 多色 panels 方案的主色序列
PANEL_COLORS = [
    (228, 108, 52),   # 橙
    (224, 64, 160),   # 品红
    (110, 154, 72),   # 军绿
    (232, 200, 88),   # 土黄
    (32, 96, 168),    # 蓝
    (176, 40, 56),    # 暗红
]

STYLES = ('poster', 'ink', 'spotlight', 'cel',
          'line', 'mass', 'flat', 'bands', 'panels', 'subject')


# ---------------------------------------------------------------- 基础工具

def luma(rgb_u8):
    return cv2.cvtColor(rgb_u8, cv2.COLOR_RGB2GRAY).astype(np.float32) / 255.0


def flatten(rgb, rounds=3, d=9, sc=80, ss=80):
    """迭代双边滤波：抹掉纹理但保住大边 —— "手绘平坦色块"的来源。"""
    out = rgb
    for _ in range(rounds):
        out = cv2.bilateralFilter(out, d, sc, ss)
    return out


def normalize01(x, lo=2.0, hi=98.0):
    a, b = np.percentile(x, lo), np.percentile(x, hi)
    return np.clip((x - a) / max(b - a, 1e-6), 0.0, 1.0)


def guided(g, r=8, eps=1e-3):
    """导向滤波（自引导）：输出结构层。"""
    g = g.astype(np.float32)
    mean = cv2.blur(g, (r, r))
    sq = cv2.blur(g * g, (r, r))
    var = np.maximum(sq - mean * mean, 0)
    a = var / (var + eps)
    b = mean - a * mean
    return cv2.blur(a, (r, r)) * g + cv2.blur(b, (r, r))


def suppress_texture(g, strength=1.0, r=8, eps=2e-3):
    """
    结构/纹理分离后压制纹理层 —— 解决"碎密纹理碎成噪点"。
    strength=0 不动；1 = 只剩结构层（花丛/树叶/人群变大块纯色）。
    """
    if strength <= 0:
        return g
    s = guided(g, r, eps)
    t = g - s
    t_lp = cv2.GaussianBlur(t, (0, 0), 2.0)
    return np.clip(s + (1.0 - strength) * t_lp, 0.0, 1.0)


def spectral_residual(rgb):
    """
    谱残差显著性 (Hou & Zhang 2007)。
    用「对数幅度谱 − 局部平均」得到"这个尺度上不寻常的部分"，
    与位置无关 —— 主体偏离画面中心也能被找到。
    """
    small = cv2.resize(rgb, (64, 64), interpolation=cv2.INTER_AREA)
    gray = cv2.cvtColor(small, cv2.COLOR_RGB2GRAY).astype(np.float32) / 255.0
    f = np.fft.fft2(gray)
    amp, phase = np.abs(f), np.angle(f)
    logamp = np.log(amp + 1e-8)
    sr = logamp - cv2.blur(logamp.astype(np.float32), (3, 3))
    out = np.abs(np.fft.ifft2(np.exp(sr + 1j * phase)))
    out = cv2.GaussianBlur((out ** 2).astype(np.float32), (0, 0), 8)
    out = (out - out.min()) / (out.max() - out.min() + 1e-8)
    return cv2.resize(out, (rgb.shape[1], rgb.shape[0]))


def subject_map(g, rgb=None, sharp_w=0.45, center_w=0.20, spectral_w=0.35,
                sigma=25.0, power=1.6):
    """
    主体显著性 = 谱残差 + 局部清晰度(景深线索) + 中心先验。
    不传 rgb 则退化为「清晰度 + 中心」。
    """
    lap = np.abs(cv2.Laplacian(cv2.GaussianBlur(g, (0, 0), 1.0), cv2.CV_32F, ksize=3))
    sh = normalize01(cv2.blur(lap, (15, 15)))

    h, w = g.shape
    yy, xx = np.mgrid[0:h, 0:w].astype(np.float32)
    cy, cx = (h - 1) / 2.0, (w - 1) / 2.0
    r = np.sqrt(((yy - cy) / (h * 0.5)) ** 2 + ((xx - cx) / (w * 0.5)) ** 2) / 1.414
    ct = np.clip(1.0 - r, 0.0, 1.0) ** power

    s = sharp_w * sh + center_w * ct
    tot = sharp_w + center_w
    if spectral_w > 0 and rgb is not None:
        s = s + spectral_w * spectral_residual(rgb)
        tot += spectral_w
    s = s / max(tot, 1e-6)
    return normalize01(cv2.GaussianBlur(s.astype(np.float32), (0, 0), sigma))


def clean(mask, min_area):
    """去掉面积过小的孤立块（照片噪点产生的盐粒）。"""
    if min_area <= 1:
        return mask
    n, lab, stats, _ = cv2.connectedComponentsWithStats(
        mask.astype(np.uint8), connectivity=8)
    if n <= 1:
        return mask
    keep = np.zeros(n, np.uint8)
    keep[1:] = stats[1:, cv2.CC_STAT_AREA] >= min_area
    return keep[lab].astype(bool)


def ink(g, pct=96.0, thick=1, min_len=40):
    """梯度边缘 -> 墨线。pct 是梯度分位阈值：越大线越少。"""
    if pct <= 0:
        return np.zeros(g.shape, bool)
    gx = cv2.Scharr(g, cv2.CV_32F, 1, 0)
    gy = cv2.Scharr(g, cv2.CV_32F, 0, 1)
    mag = np.hypot(gx, gy)
    m = mag > np.percentile(mag, pct)
    m = clean(m, min_len)
    if thick > 0:
        kk = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (2 * thick + 1,) * 2)
        m = cv2.dilate(m.astype(np.uint8), kk).astype(bool)
    return m


def xdog(g, sigma=1.2, k=1.6, tau=0.98, eps=-0.01, phi=20.0):
    """XDoG 线稿基础算子 (Winnemöller 2011)。"""
    g1 = cv2.GaussianBlur(g, (0, 0), sigma)
    g2 = cv2.GaussianBlur(g, (0, 0), sigma * k)
    d = g1 - tau * g2
    return d < eps


def _rel(a, frac):
    """按长边比例缩放到工作分辨率（参数不能给绝对像素，否则换尺寸就崩）。"""
    h, w = a.shape[:2]
    edge = max(48, int(max(h, w) * frac))
    k = edge / float(max(h, w))
    return cv2.resize(a, (max(8, int(w * k)), max(8, int(h * k))))


def _up(m, hw):
    """放大回原尺寸：最近邻，绝不插灰。"""
    return cv2.resize(m.astype(np.float32), (hw[1], hw[0]),
                      interpolation=cv2.INTER_NEAREST) > 0.5


def _supersample_mask(mask, factor):
    """超采样域 -> 目标域，多数票。1-bit 输出不能用插值。"""
    if factor <= 1:
        return mask
    h, w = mask.shape
    h2, w2 = h // factor, w // factor
    m = mask[:h2 * factor, :w2 * factor].astype(np.float32)
    m = m.reshape(h2, factor, w2, factor).mean(axis=(1, 3))
    return m > 0.5


def _downsample_rgb(arr, factor, palette):
    """RGB 降采样：每个块取出现次数最多的颜色（多数票），保证不产生新色。"""
    if factor <= 1:
        return arr
    h, w = arr.shape[:2]
    h2, w2 = h // factor, w // factor
    a = arr[:h2 * factor, :w2 * factor]

    pal = []
    for c in palette:
        c = tuple(int(v) for v in c)
        if c not in pal:
            pal.append(c)

    counts = np.empty((len(pal), h2, w2), np.float32)
    for i, c in enumerate(pal):
        eq = np.all(a == np.array(c, np.uint8), axis=2).astype(np.float32)
        counts[i] = eq.reshape(h2, factor, w2, factor).sum(axis=(1, 3))

    pick = counts.argmax(axis=0)
    out = np.zeros((h2, w2, 3), np.uint8)
    for i, c in enumerate(pal):
        out[pick == i] = np.array(c, np.uint8)
    return out


def _prepare_gray(img, supersample=1, flat_rounds=3, texture=0.0,
                  tone_mix=0.0, gamma=1.0):
    """共享预处理：超采样 -> 平坦化 -> 纹理压制 -> 光照归一 -> 伽马。"""
    rgb = np.asarray(img.convert('RGB'))
    ss = max(1, int(supersample))
    if ss > 1:
        h, w = rgb.shape[:2]
        rgb = cv2.resize(rgb, (w * ss, h * ss), interpolation=cv2.INTER_LANCZOS4)

    f = flatten(rgb, flat_rounds)
    g = luma(f)

    if texture > 0:
        g = suppress_texture(g, texture, max(4, (8 * ss) // 2), 2e-3)

    if tone_mix > 0:
        low = cv2.GaussianBlur(g, (0, 0), 50.0 * ss / 2.0)
        gn = np.clip(g / np.maximum(low, 1e-3) * float(np.median(low)), 0, 1)
        g = (1.0 - tone_mix) * g + tone_mix * gn

    if gamma != 1.0:
        g = np.clip(g, 0, 1) ** gamma

    return rgb, g, ss


# ---------------------------------------------------------------- 旧版兼容分支

def _apply_flat(img, color=(228, 108, 52),
                tone_ratio=0.55,
                tone_mix=0.0,
                gamma=1.0,
                dither=0.05,
                texture=0.85,
                ink_pct=96.0,
                ink_thick=1,
                ink_min=40,
                flat_rounds=3,
                despeckle=40,
                supersample=2,
                invert=False):
    """纯色块二值（保留用于向后兼容 --style flat）。"""
    rgb, g, ss = _prepare_gray(img, supersample, flat_rounds, texture,
                               tone_mix, gamma)
    t = float(np.percentile(g, 100.0 * (1.0 - tone_ratio)))
    h, w = g.shape
    b = np.tile(BAYER8, (h // 8 + 1, w // 8 + 1))[:h, :w]
    mask = (g - t) / max(dither, 1e-4) + b > 0
    e = ink(g, ink_pct, ink_thick, int(ink_min * ss))
    mask &= ~e
    mask = clean(mask, int(despeckle * ss * ss))
    mask = _supersample_mask(mask, ss)
    if invert:
        mask = ~mask
    out = np.zeros((*mask.shape, 3), np.uint8)
    out[mask] = np.array(color, np.uint8)
    return Image.fromarray(out)


def apply_filter(img, color=(228, 108, 52), style='poster', preset=None, **kw):
    """
    统一入口（v7）。

    核心风格（全部走 bebop_core 干净矢量引擎）：
      'poster' / 'poster-reverse'       纯双色界线（零额外描线，推荐）
      'ink' / 'ink-reverse'             双色界线 + 干净连贯漫画线
      'spotlight' / 'spotlight-reverse' 黑底主体聚焦海报（飞鸟/人像/花丛）
      'cel' / 'cel-reverse'             三阶赛璐璐（黑 + 主色 + 高光）

    兼容别名：
      'line' / 'line-reverse'           映射到新版 'ink' / 'ink-reverse'
      'mass' / 'mass-reverse'           映射到新版 'poster' (preset='bold')
      'flat'                            保留旧版纯亮度二值
      'bands' / 'panels' / 'subject'    多色分区
    """
    invert = bool(kw.pop('invert', False))
    base_style = style
    if style.endswith('-reverse'):
        base_style = style[:-8]
        invert = not invert

    # 兼容旧别名 'line' -> 'ink'，'mass' -> 'poster'(bold)
    if base_style in ('line', 'mass'):
        if base_style == 'line':
            base_style = 'ink'
        else:
            base_style = 'poster'
            preset = preset or 'bold'
        if 'target_dark' in kw and 'shadow_bias' not in kw:
            kw['shadow_bias'] = float(kw.pop('target_dark')) - 0.50
        for legacy_k in ('k', 'min_frac', 'blur_sigma_frac', 'line_frac',
                         'simplify_frac', 'max_line_frac', 'clahe', 'clahe_tiles',
                         'detail_frac', 'detail_thick', 'detail_budget',
                         'mass_frac', 'mid_frac', 'blur_frac', 'ink_frac',
                         'ink_thick_frac', 'tol', 'iters', 'flat_rounds',
                         'texture', 'tone_mix'):
            kw.pop(legacy_k, None)

    if base_style in ('poster', 'ink', 'spotlight', 'cel'):
        import bebop_core
        params = bebop_core.resolve_params(base_style, preset=preset, overrides=kw)
        return bebop_core.render(img, color=color, style=base_style,
                                 invert=invert, **params)
    if base_style == 'flat':
        return _apply_flat(img, color=color, invert=invert, **kw)
    if base_style in ('bands', 'panels', 'subject'):
        return apply_multicolor(img, scheme=base_style, **kw)
    raise ValueError('unknown style: %s (choose from %s)' % (style, ', '.join(STYLES)))


# ---------------------------------------------------------------- 多色分区

def _render_bands(g, colors, cuts, ink_pct=96.0, ink_thick=1, ink_min=40,
                  dither=0.05, despeckle=40):
    """按亮度分档上色。colors[0] 对应最暗档，最后一档最亮。"""
    h, w = g.shape
    b = np.tile(BAYER8, (h // 8 + 1, w // 8 + 1))[:h, :w]
    gd = np.clip(g + b * dither, 0.0, 1.0)

    out = np.zeros((h, w, 3), np.uint8)
    edges = list(cuts) + [1.01]
    prev = -0.01
    for i, hi in enumerate(edges):
        m = clean((gd >= prev) & (gd < hi), despeckle)
        out[m] = np.array(colors[min(i, len(colors) - 1)], np.uint8)
        prev = hi

    out[ink(g, ink_pct, ink_thick, ink_min)] = np.array(BLACK, np.uint8)
    return out


def apply_multicolor(img, scheme='bands', palette='orange', n=4,
                     colors=None, cuts=(0.38, 0.62),
                     fg_color=None, bg_color=None,
                     ink_pct=96.0, ink_thick=1, ink_min=40,
                     dither=0.05, despeckle=40,
                     texture=0.85, flat_rounds=3,
                     supersample=2, tone_mix=0.0):
    """
    多色分区 —— 参考图同张海报存在多个色块分区。

    bands     亮度分段：暗档黑、中间档主色、亮档高光色
    panels    空间竖切 n 栏，每栏一种主色（漫画分镜感）
    subject   主体一色、背景另一色
    """
    rgb, g, ss = _prepare_gray(img, supersample, flat_rounds, texture, tone_mix)
    kw = dict(ink_pct=ink_pct, ink_thick=int(ink_thick * ss),
              ink_min=int(ink_min * ss), dither=dither,
              despeckle=int(despeckle * ss * ss))

    if scheme == 'bands':
        pal = list(colors) if colors else list(
            DUO_PALETTES.get(palette, DUO_PALETTES['orange']))
        out = _downsample_rgb(_render_bands(g, pal, cuts, **kw), ss, pal)

    elif scheme == 'panels':
        pal = list(colors) if colors else list(PANEL_COLORS)
        h, w = g.shape
        out = np.zeros((h, w, 3), np.uint8)
        step = max(1, w // n)
        used = [BLACK]
        for i in range(n):
            x0 = i * step
            x1 = w if i == n - 1 else (i + 1) * step
            col = pal[i % len(pal)]
            out[:, x0:x1] = _render_bands(g[:, x0:x1], [BLACK, col, col],
                                          (0.45,), **kw)
            if tuple(col) not in used:
                used.append(tuple(col))
        out = _downsample_rgb(out, ss, used)

    elif scheme == 'subject':
        fg = tuple(fg_color or PRESETS['spike'])
        bg = tuple(bg_color or PRESETS['blue'])
        subj = subject_map(g, rgb, sigma=25.0 * ss / 2.0) > 0.45
        out = np.zeros((g.shape[0], g.shape[1], 3), np.uint8)
        out[:] = np.array(bg, np.uint8)
        base = _render_bands(g, [BLACK, fg, fg], (0.45,), **kw)
        out[subj] = base[subj]
        out = _downsample_rgb(out, ss, [BLACK, fg, bg])
    else:
        raise ValueError('unknown scheme: %s' % scheme)

    return Image.fromarray(out)


# ---------------------------------------------------------------- CLI

def _parse_color(s):
    s = str(s).strip()
    if s in PRESETS:
        return PRESETS[s]
    h = s[1:] if s.startswith('#') else s
    if len(h) == 6 and all(c in '0123456789abcdefABCDEF' for c in h):
        return (int(h[0:2], 16), int(h[2:4], 16), int(h[4:6], 16))
    if len(h) == 3 and all(c in '0123456789abcdefABCDEF' for c in h):
        return (int(h[0] * 2, 16), int(h[1] * 2, 16), int(h[2] * 2, 16))
    parts = [int(v.strip()) for v in s.split(',')]
    if len(parts) != 3 or any(v < 0 or v > 255 for v in parts):
        raise ValueError('invalid color: %r (use preset name, #RRGGBB, or R,G,B)' % s)
    return tuple(parts)


def _cli():
    ap = argparse.ArgumentParser(
        description='星际牛仔 1-bit / 3-tone 双色海报滤镜 v7')
    ap.add_argument('input', nargs='?', help='输入图片，或 --batch 的目录')
    ap.add_argument('output', nargs='?', help='输出图片路径')
    ap.add_argument('--batch', action='store_true', help='input 视为目录，批量处理')
    ap.add_argument('--outdir', default='output', help='批量输出目录')
    ap.add_argument('--style', default='poster', choices=list(STYLES),
                    help='poster=纯双色界线(默认) / ink=双色界线+漫画线 / '
                         'spotlight=黑底主体聚焦 / cel=三阶赛璐璐 / '
                         'line,mass,flat,bands,panels,subject=兼容模式')
    ap.add_argument('--preset', default=None,
                    help='风格预设（poster: clean/bold/vivid/contrast; '
                         'ink: classic/fine/bold; spotlight: bebop/pure/drama; '
                         'cel: anime/clean/vivid）')
    ap.add_argument('--color', default='spike',
                    help='预设名(%s)、十六进制(#e46c34 或 e46c34) 或 R,G,B' % '/'.join(PRESETS))
    ap.add_argument('--palette', default='orange',
                    help='bands 色板: %s' % '/'.join(DUO_PALETTES))
    ap.add_argument('--panels', type=int, default=4, help='panels 栏数')
    # v7 core params (None = use preset default)
    ap.add_argument('--shadow', type=float, default=None,
                    help='暗部偏移 [-0.35..+0.35]，正=更黑，负=更多纯色')
    ap.add_argument('--clean', type=float, default=None,
                    help='画面纯净度 [0..1]，越大越干净平滑')
    ap.add_argument('--local-detail', type=float, default=None,
                    help='局部五官/明暗层次 [0..1]')
    ap.add_argument('--chroma-pop', type=float, default=None,
                    help='色彩分离增强 [0..1]')
    ap.add_argument('--vignette-fix', type=float, default=None,
                    help='背景去暗角 [0..1]')
    ap.add_argument('--ink-strength', type=float, default=None,
                    help='漫画补线强度 [0..1]，0=纯双色界线')
    ap.add_argument('--ink-width', type=float, default=None,
                    help='漫画补线粗细 [1.0..4.0]')
    ap.add_argument('--invert', action='store_true', help='反相（交换主体与背景归属）')
    ap.add_argument('--max-size', type=int, default=2400, help='长边上限（0=不缩放）')
    ap.add_argument('--ext', default='png', choices=['png', 'jpg'])
    a = ap.parse_args()

    if not a.input:
        ap.error('请提供输入图片路径或 --batch 目录')

    col = _parse_color(a.color)

    def run(path, dst):
        im = ImageOps.exif_transpose(Image.open(path)).convert('RGB')
        if a.max_size and max(im.size) > a.max_size:
            k = a.max_size / float(max(im.size))
            im = im.resize((int(im.width * k), int(im.height * k)), Image.LANCZOS)

        core_overrides = {
            'shadow_bias': a.shadow,
            'cleanliness': a.clean,
            'local_detail': a.local_detail,
            'chroma_pop': a.chroma_pop,
            'vignette_fix': a.vignette_fix,
            'ink_strength': a.ink_strength,
            'ink_width': a.ink_width,
        }
        core_overrides = {k: v for k, v in core_overrides.items() if v is not None}

        if a.style in ('poster', 'ink', 'spotlight', 'cel', 'line', 'mass'):
            out = apply_filter(im, color=col, style=a.style, preset=a.preset,
                               invert=a.invert, **core_overrides)
        elif a.style == 'flat':
            out = apply_filter(im, color=col, style='flat', invert=a.invert)
        else:
            out = apply_multicolor(im, scheme=a.style, palette=a.palette,
                                   n=a.panels)

        if a.ext == 'jpg':
            out.save(dst, quality=94)
        else:
            out.save(dst)
        print('%s -> %s (%dx%d)' % (os.path.basename(path), dst, *out.size))

    if a.batch:
        os.makedirs(a.outdir, exist_ok=True)
        files = []
        for e in ('*.jpg', '*.jpeg', '*.png', '*.JPG', '*.PNG'):
            files += glob.glob(os.path.join(a.input, e))
        for p in sorted(set(files)):
            base = os.path.splitext(os.path.basename(p))[0]
            run(p, os.path.join(a.outdir, '%s.%s' % (base, a.ext)))
    else:
        run(a.input, a.output or ('output.' + a.ext))


if __name__ == '__main__':
    _cli()
