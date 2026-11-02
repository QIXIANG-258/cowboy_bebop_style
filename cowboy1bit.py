# -*- coding: utf-8 -*-
"""
cowboy1bit —— 星际牛仔 (1-bit) 双色海报滤镜  v4

输出只有两种颜色：墨黑 + 一种纯色。

三种风格
--------
  poster  明暗二值（v2/v3 路线）
          按直方图定比例把画面切成黑/纯色两块，主体外压黑。
          适合：主体与背景明暗反差大的照片（逆光、深背景）。

  ink     先铺色、再上墨（v4 新增，最接近参考图）
          黑底 + 主体整块铺纯色 + 墨线勾结构 + 主体内实心暗块。
          适合：人像、动物、静物 —— 参考海报就是这种结构。

  flat    纯色块（风景/远景/剪影）
          不做主体提取，只按亮度切块。

参考图实测结构（docs/reference_analysis.md）
------------------------------------
  * 全图只有黑 + 一种纯色，无中间调，黑占比 48~50%
  * 黑色出现在两处：① 大面积实心底（头发/外套/背景）
                     ② 勾轮廓与五官的连续墨线
  * 纯色是"形状"，不是"亮部" —— 主体铺色、背景压黑，与亮度无关

关键实现要点
------------
  * 参数一律按**长边比例**给（line_frac / flat_frac），
    否则同一张照片换个分辨率结果完全不同。
  * 1-bit 输出降采样必须用多数票/最近邻，绝不能用双线性 —— 会插出灰边。
  * XDoG 的 tau 必须接近 1（0.95~1.0）。写成 18 会让全图被判成墨线。
  * 显著性不能只靠"局部清晰度+中心先验"：猫这类主体偏暗的照片，
    中心比背景暗，按亮度阈值会把背景判成纯色、主体判成黑 —— 完全反了。
    谱残差（与位置无关）能救这类图。

用法
----
    from cowboy1bit import apply_filter, apply_multicolor, PRESETS
    out = apply_filter(img, color=PRESETS['spike'], style='ink')
    out = apply_filter(img, color=PRESETS['faye'], style='poster', tone_ratio=0.6)
    out = apply_multicolor(img, scheme='bands', palette='orange')

命令行
------
    python cowboy1bit.py in.jpg out.png --style ink --color spike
    python cowboy1bit.py in.jpg out.png --style poster --tone-ratio 0.55
    python cowboy1bit.py in.jpg out.png --style bands --palette blue
    python cowboy1bit.py --batch sample --outdir output --style ink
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

# 从灵感图直接取样的纯色
PRESETS = {
    'spike':   (228, 108, 52),    # 橙  —— 主视觉 / 海报
    'faye':    (224, 64, 160),    # 品红
    'jet':     (110, 154, 72),    # 军绿
    'ed':      (232, 200, 88),    # 土黄
    'vicious': (176, 40, 56),     # 暗红
    'blue':    (32, 96, 168),     # 深夜蓝
    'paper':   (236, 226, 205),   # 米白（反相用）
}

# ink2 双尺度墨块的风格预设（风格名 -> ink2.render 的关键参数）
MASS_PRESETS = {
    # 人像 / 剪影：大色块 + 细墨线，最接近参考图
    'classic': dict(mass_frac=0.50, mid_frac=0.22, blur_frac=0.045,
                    ink_frac=0.55, ink_thick_frac=0.003),
    # 主体结构复杂时：色块更小、墨线更密
    'detail':  dict(mass_frac=0.44, mid_frac=0.30, blur_frac=0.030,
                    ink_frac=0.62, ink_thick_frac=0.0025),
    # 极简：几乎只有大黑块和一大片色
    'bold':    dict(mass_frac=0.56, mid_frac=0.00, blur_frac=0.060,
                    ink_frac=0.50, ink_thick_frac=0.004),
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

STYLES = ('line', 'mass', 'ink', 'poster', 'flat',
          'bands', 'panels', 'subject')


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
    """
    XDoG 线稿 (Winnemöller 2011)。
    tau 必须接近 1：平坦区 D≈(1−tau)·G 是小正数（不画线），
    边缘负侧才画线。tau 写成 18 会让全图都被判成线。
    """
    g1 = cv2.GaussianBlur(g, (0, 0), sigma)
    g2 = cv2.GaussianBlur(g, (0, 0), sigma * k)
    d = g1 - tau * g2
    return (1.0 + np.tanh(phi * (d - eps)) < 1.0)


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


# ---------------------------------------------------------------- ink 风格

def _seg_from_sal(s, min_frac=0.01):
    """从已算好的显著性图上门限分割 + 形态学清理，只保留足够大的块。"""
    m = (s > 0.0).astype(np.uint8)
    return m.astype(bool)


def _seg_saliency(g, rgb, gate=0.45, spectral_w=0.35, min_frac=0.01,
                  sal=None):
    """显著性门限分割 + 形态学清理，只保留足够大的块。"""
    h, w = g.shape
    if sal is None:
        sal = subject_map(g, rgb, 0.45, 0.20, spectral_w,
                          25.0 * max(1.0, max(h, w) / 520.0))
    m = (sal > gate).astype(np.uint8)
    m = cv2.morphologyEx(m, cv2.MORPH_CLOSE,
                         cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (7, 7)))
    n, lab, st, _ = cv2.connectedComponentsWithStats(m, connectivity=8)
    keep = np.zeros(n, np.uint8)
    if n > 1:
        keep[1:] = st[1:, cv2.CC_STAT_AREA] >= (g.size * min_frac)
    return keep[lab].astype(bool)


def _solve_gate(g, rgb, target_frac, spectral_w=0.35, tol=0.02, iters=14):
    """
    二分反解显著性门限，使「显著性 > gate」的面积 ≈ target_frac。

    显著性图是「越大越显著」，所以面积随 gate 单调递减，可以直接二分。
    这就是最初「直方图明暗分布」直觉的正确落点 ——
    分布不作用在灰度上，而作用在**显著性**上，
    这样换任何照片主体面积都稳定。
    """
    h, w = g.shape
    s = subject_map(g, rgb, 0.45, 0.20, spectral_w,
                    25.0 * max(1.0, max(h, w) / 520.0))
    want = float(np.clip(target_frac, 0.02, 0.98))

    lo, hi = 0.01, 0.99
    gate = 0.45
    for _ in range(iters):
        mid = (lo + hi) / 2.0
        frac = float((s > mid).mean())
        gate = mid
        if abs(frac - want) <= tol:
            break
        if frac > want:
            lo = mid
        else:
            hi = mid
    return gate


def _ink_layers(g, subj, bright_pct, dark_abs, dark_min_frac, lines):
    """
    由主体掩码算出「上色区」和「实心暗块」。

    bright_pct  主体内亮度百分位：只有 >= 该百分位的部分铺纯色，其余留黑。
                这是参考图的核心规则 —— 纯色只铺在**受光面**上
                （Spike 的脸是橙，头发和阴影是黑）。
                设 0 = 主体整块铺色（会得到无意义的大色块）。
    dark_abs    额外的绝对暗块阈值（头发/外套级黑），0=关闭。

    注意 dark_abs 必须是**绝对**亮度，不能是「主体内最暗 N%」：
    猫这种整体偏暗的主体，用百分位会把主体自己涂黑，结构全丢。
    """
    h, w = g.shape

    if bright_pct > 0 and subj.any():
        t = np.percentile(g[subj], bright_pct)
        color = subj & (g >= t)
    else:
        color = subj.copy()

    dark = np.zeros((h, w), bool)
    if dark_abs > 0 and subj.any():
        d = subj & (g <= dark_abs)
        d = cv2.morphologyEx(d.astype(np.uint8), cv2.MORPH_CLOSE,
                             cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (3, 3)))
        dark = clean(d.astype(bool), int(g.size * dark_min_frac))

    return color & ~dark, dark, (lines & subj)


def _apply_ink(img, color=(228, 108, 52),
               target_dark=0.50,
               subj_gate=None,
               subj_spectral=0.35,
               subj_min_frac=0.01,
               bright_pct=35.0,
               dark_abs=0.0,
               dark_min_frac=0.0015,
               ink_frac=0.55,
               ink_thick_frac=0.003,
               grad_pct=0.0,
               texture=0.85,
               flat_rounds=3,
               tone_mix=0.0,
               invert=False,
               dark_tol=0.012,
               dark_iters=5):
    """
    先铺色、再上墨（参考图的真实结构）。

    1) 黑底
    2) 主体内**受光面**铺纯色（显著性分割 + 亮度百分位）
    3) 主体内绝对暗块 -> 黑（头发/外套）
    4) XDoG 墨线（+ 可选梯度线）只画在主体上

    target_dark  目标**最终**黑占比（参考图 0.48~0.50）。
                 自动反解显著性门限：主体面积 ∝ (1 − 黑占比)，
                 但亮暗切分和墨线还会再吃掉一部分纯色，所以要在渲染层上迭代校正。
    subj_gate    显式门限；给正值则跳过自动反解。
    bright_pct   主体内亮度百分位，只有比它亮的才铺色（0=主体整块铺色）。
                 参考图规则：脸（受光）橙、头发（暗）黑。
    """
    rgb, g, _ = _prepare_gray(img, 1, flat_rounds, texture, tone_mix)
    h, w = g.shape
    sal = subject_map(g, rgb, 0.45, 0.20, subj_spectral,
                      25.0 * max(1.0, max(h, w) / 520.0))

    # 墨线只跟灰度有关，与主体无关 —— 先算一次
    base_lines = np.zeros((h, w), bool)
    if ink_frac > 0:
        ln = xdog(_rel(g, ink_frac), 1.2, 1.6, 0.98, -0.01, 20.0)
        th = max(1, int(max(h, w) * ink_thick_frac))
        kk = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (2 * th + 1,) * 2)
        ln = cv2.dilate(ln.astype(np.uint8), kk).astype(bool)
        base_lines |= _up(ln, (h, w))
    if grad_pct > 0:
        base_lines |= ink(g, grad_pct,
                          max(1, int(max(h, w) * ink_thick_frac)), 20)

    def measure(gate):
        subj = _seg_saliency(g, rgb, gate, subj_spectral, subj_min_frac,
                             sal=sal)
        colr, dark, lines = _ink_layers(g, subj, bright_pct, dark_abs,
                                        dark_min_frac, base_lines)
        return colr, dark, lines, 1.0 - float(colr.mean())

    if subj_gate is not None and subj_gate > 0:
        colr, dark, lines, _ = measure(subj_gate)
    else:
        # 直接对门限二分：门限↑ -> 主体↓ -> 上色面积↓，单调，保证收敛。
        # 不能用"调目标占比再反解"的双层迭代 —— 分辨率变化时会漂。
        lo, hi = 0.01, 0.99
        best = None
        for _ in range(max(3, dark_iters + 6)):
            mid = (lo + hi) / 2.0
            colr, dark, lines, actual = measure(mid)
            err = abs(actual - target_dark)
            if best is None or err < best[0]:
                best = (err, colr, dark, lines)
            if err <= dark_tol:
                break
            # 门限高 -> 主体小 -> 黑多（actual 大）。
            # 所以 actual 偏大时要往**低门限**方向收缩上界。
            if actual > target_dark:
                hi = mid
            else:
                lo = mid
        _, colr, dark, lines = best

    out = np.zeros((h, w, 3), np.uint8)                  # 1) 黑底
    out[colr] = np.array(color, np.uint8)                # 2) 受光面铺色
    out[dark] = np.array(BLACK, np.uint8)                # 3) 实心暗块
    out[lines] = np.array(BLACK, np.uint8)               # 4) 墨线

    if invert:
        # 反相：纯色作底、黑作墨
        flip = np.all(out == np.array(BLACK, np.uint8), axis=2)
        out[:] = np.array(color, np.uint8)
        out[~flip] = np.array(BLACK, np.uint8)

    return Image.fromarray(out)


# ---------------------------------------------------------------- poster / flat

def _apply_poster(img, color=(228, 108, 52),
                  mode='poster',
                  tone_ratio=0.55,
                  tone_mix=0.0,
                  gamma=1.0,
                  dither=0.05,
                  subj_gate=0.20,
                  subj_strength=0.35,
                  subj_center=0.20,
                  subj_sharp=0.45,
                  subj_spectral=0.35,
                  texture=0.85,
                  ink_pct=96.0,
                  ink_thick=1,
                  ink_min=40,
                  inner_pct=88.0,
                  inner_thick=1,
                  inner_min=15,
                  inner_gate=0.35,
                  flat_rounds=3,
                  despeckle=40,
                  supersample=2,
                  invert=False):
    """明暗二值：按直方图定比例切块，主体外压黑。"""
    rgb, g, ss = _prepare_gray(img, supersample, flat_rounds, texture,
                               tone_mix, gamma)

    use_subj = (mode != 'flat') and ((subj_gate > 0) or (subj_strength > 0))
    s = None
    if use_subj:
        s = subject_map(g, rgb, subj_sharp, subj_center, subj_spectral,
                        25.0 * ss / 2.0)

    g2 = g if (s is None or subj_strength <= 0) else g * (1.0 - subj_strength * (1.0 - s))

    t = float(np.percentile(g2, 100.0 * (1.0 - tone_ratio)))

    h, w = g2.shape
    b = np.tile(BAYER8, (h // 8 + 1, w // 8 + 1))[:h, :w]
    mask = (g2 - t) / max(dither, 1e-4) + b > 0

    if s is not None and subj_gate > 0:
        mask &= (s > subj_gate)

    e = ink(g2, ink_pct, ink_thick, int(ink_min * ss))
    if inner_pct > 0 and s is not None:
        ei = ink(g, inner_pct, inner_thick, int(inner_min * ss))
        e |= (ei & (s > max(subj_gate, inner_gate)))
    mask &= ~e

    mask = clean(mask, int(despeckle * ss * ss))
    mask = _supersample_mask(mask, ss)

    if invert:
        mask = ~mask

    out = np.zeros((*mask.shape, 3), np.uint8)
    out[mask] = np.array(color, np.uint8)
    return Image.fromarray(out)


def apply_filter(img, color=(228, 108, 52), style='ink', **kw):
    """
    统一入口。

    style
    -----
      'ink'     先铺色、再上墨（主体显著性分割，适合人像/动物/静物）
      'mass'    双尺度墨块（大尺度定色块黑块、小尺度墨线，任何照片都能出图）
      'poster'  明暗二值 + 主体压黑（逆光、深背景）
      'flat'    纯色块（风景/远景/剪影）

    其余参数见 _apply_ink / _apply_poster / ink2.render 的签名。
    """
    if style in ('ink', 'ink-reverse'):
        return _apply_ink(img, color=color,
                          invert=(style == 'ink-reverse'), **kw)
    if style in ('mass', 'mass-reverse'):
        import ink2
        return ink2.apply(img, color=color,
                          invert=(style == 'mass-reverse'), **kw)
    if style in ('line', 'line-reverse'):
        import ink5
        return ink5.apply(img, color=color,
                          invert=(style == 'line-reverse'), **kw)
    if style in ('poster', 'flat'):
        return _apply_poster(img, color=color, mode=style, **kw)
    if style in ('bands', 'panels', 'subject'):
        return apply_multicolor(img, scheme=style, **kw)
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
    if s in PRESETS:
        return PRESETS[s]
    return tuple(int(v) for v in s.split(','))


def _cli():
    ap = argparse.ArgumentParser(
        description='星际牛仔 1-bit 双色海报滤镜 v6')
    ap.add_argument('input', nargs='?', help='输入图片，或 --batch 的目录')
    ap.add_argument('output', nargs='?', help='输出图片路径')
    ap.add_argument('--batch', action='store_true', help='input 视为目录，批量处理')
    ap.add_argument('--outdir', default='output', help='批量输出目录')
    ap.add_argument('--style', default='line', choices=list(STYLES),
                    help='line=区域轮廓+连续墨线(推荐) / mass=双尺度墨块 / '
                         'ink=显著性主体上色 / poster=明暗二值 / flat=纯色块 / '
                         'bands,panels,subject=多色分区')
    ap.add_argument('--preset', default='line',
                    help='line 风格预设: line/dense/bold/punch')
    ap.add_argument('--color', default='spike',
                    help='预设名(%s) 或 R,G,B' % '/'.join(PRESETS))
    ap.add_argument('--palette', default='orange',
                    help='bands 色板: %s' % '/'.join(DUO_PALETTES))
    ap.add_argument('--panels', type=int, default=4, help='panels 栏数')
    # ink
    ap.add_argument('--target-dark', type=float, default=0.50,
                    help='ink: 目标黑占比（参考图 0.48~0.50，自动反解门限）')
    ap.add_argument('--subj-gate', type=float, default=0.0,
                    help='ink: 显式主体门限（0=按 target-dark 自动反解）')
    ap.add_argument('--subj-spectral', type=float, default=0.35,
                    help='谱残差权重（0=只用清晰度+中心）')
    ap.add_argument('--bright-pct', type=float, default=35.0,
                    help='ink: 主体内亮度百分位，只给比它亮的铺色（0=整块铺色）')
    ap.add_argument('--dark-abs', type=float, default=0.0,
                    help='ink: 实心暗块的绝对亮度上限（0=关闭）')
    ap.add_argument('--ink-frac', type=float, default=0.55,
                    help='ink: 墨线工作分辨率占长边比例')
    ap.add_argument('--ink-thick', type=float, default=0.003,
                    help='ink: 线宽占长边比例')
    ap.add_argument('--grad-pct', type=float, default=0.0,
                    help='ink: 额外梯度线分位（0=关闭，80 左右线更密）')
    # poster
    ap.add_argument('--tone-ratio', type=float, default=0.55,
                    help='poster: 黑色目标占比')
    ap.add_argument('--tone-mix', type=float, default=0.0)
    ap.add_argument('--texture', type=float, default=0.85,
                    help='纹理压制 0..1（碎密纹理调大）')
    ap.add_argument('--dither', type=float, default=0.05)
    ap.add_argument('--ink-pct', type=float, default=96.0,
                    help='poster: 外轮廓梯度分位')
    ap.add_argument('--inner-pct', type=float, default=88.0,
                    help='poster: 主体内部细节分位')
    ap.add_argument('--invert', action='store_true')
    ap.add_argument('--max-size', type=int, default=2400, help='长边上限')
    ap.add_argument('--ext', default='png', choices=['png', 'jpg'])
    a = ap.parse_args()

    def run(path, dst):
        im = ImageOps.exif_transpose(Image.open(path)).convert('RGB')
        if a.max_size and max(im.size) > a.max_size:
            k = a.max_size / max(im.size)
            im = im.resize((int(im.width * k), int(im.height * k)), Image.LANCZOS)

        if a.style in ('line', 'line-reverse'):
            import ink5
            out = apply_filter(im, color=_parse_color(a.color),
                               style=a.style,
                               **ink5.PRESETS.get(a.preset,
                                                  ink5.PRESETS['line']))
        elif a.style in ('mass', 'mass-reverse'):
            out = apply_filter(im, color=_parse_color(a.color), style=a.style,
                               **MASS_PRESETS.get(a.preset,
                                                  MASS_PRESETS['classic']))
        elif a.style == 'ink':
            out = apply_filter(im, color=_parse_color(a.color), style='ink',
                               target_dark=a.target_dark,
                               subj_gate=(a.subj_gate if a.subj_gate > 0 else None),
                               subj_spectral=a.subj_spectral,
                               bright_pct=a.bright_pct,
                               dark_abs=a.dark_abs, ink_frac=a.ink_frac,
                               ink_thick_frac=a.ink_thick,
                               grad_pct=a.grad_pct, texture=a.texture,
                               invert=a.invert)
        elif a.style in ('poster', 'flat'):
            out = apply_filter(im, color=_parse_color(a.color), style=a.style,
                               tone_ratio=a.tone_ratio, tone_mix=a.tone_mix,
                               dither=a.dither, subj_gate=a.subj_gate,
                               subj_spectral=a.subj_spectral,
                               texture=a.texture, ink_pct=a.ink_pct,
                               inner_pct=a.inner_pct, invert=a.invert)
        else:
            out = apply_multicolor(im, scheme=a.style, palette=a.palette,
                                   n=a.panels, ink_pct=a.ink_pct,
                                   texture=a.texture, dither=a.dither,
                                   tone_mix=a.tone_mix)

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
