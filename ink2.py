"""双尺度墨块引擎（v5 核心）。

参考图的真实结构是「整片平涂色 + 整片实心黑 + 连续墨线」，
不是照片明暗的二值化。所以按**尺度**拆开做，而不是按显著性分割主体：

  大尺度（blur 到只剩明暗块） -> 决定哪里是色块、哪里是实心黑块
  中尺度                       -> 色块内部再压一层暗块，让形状有层次
  小尺度（XDoG 零交叉）        -> 连续墨线，只画在色块上

这样不需要判断"主体在哪"，任何照片都能出图；
背景杂物被大尺度抹平后自然并进黑块，不会碎成沙子。
"""
import numpy as np
import cv2
from PIL import Image

import cowboy1bit as C

BLACK = (0, 0, 0)


def _smooth_gray(g, sigma):
    return C.normalize01(cv2.GaussianBlur(g, (0, 0), max(1.0, sigma)), 2.0, 98.0)


def mass_masks(g, mass_frac=0.50, mid_frac=0.0, mid_gain=1.0,
               blur_frac=0.045, mid_blur_frac=0.012,
               mass_contrast=1.0, min_frac=0.0008):
    """返回 (mass_dark, mid_dark) 两个布尔掩码。"""
    h, w = g.shape
    mx = max(h, w)
    gl = _smooth_gray(g, mx * blur_frac)
    if mass_contrast != 1.0:
        gl = np.clip((gl - 0.5) * mass_contrast + 0.5, 0.0, 1.0)
    t = np.percentile(gl, 100.0 * mass_frac)
    dark = C.clean(gl < t, int(g.size * min_frac))

    dark2 = np.zeros((h, w), bool)
    if mid_frac > 0:
        gm = _smooth_gray(g, mx * mid_blur_frac)
        lit = ~dark
        if lit.any():
            tm = np.percentile(gm[lit], 100.0 * mid_frac)
            d2 = lit & (gm < tm)
            if mid_gain != 1.0:
                d2 = lit & (gm < tm * mid_gain)
            dark2 = C.clean(d2, int(g.size * min_frac))
    return dark, dark2


def line_mask(g, ink_frac=0.55, ink_thick_frac=0.003, phi=20.0,
              tau=0.98, eps=-0.01, sigma=1.2, k=1.6, grad_pct=0.0):
    h, w = g.shape
    mx = max(h, w)
    ln = C.xdog(C._rel(g, ink_frac), sigma, k, tau, eps, phi)
    th = max(1, int(mx * ink_thick_frac))
    kk = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (2 * th + 1,) * 2)
    ln = cv2.dilate(ln.astype(np.uint8), kk).astype(bool)
    ln = C._up(ln, (h, w))
    if grad_pct > 0:
        ln |= C.ink(g, grad_pct, th, 20)
    return ln


def render(g, color=(228, 108, 52), mass_frac=0.50, mid_frac=0.0,
           mid_gain=1.0, blur_frac=0.045, mid_blur_frac=0.012,
           mass_contrast=1.0, min_frac=0.0008,
           ink_frac=0.55, ink_thick_frac=0.003, phi=20.0,
           tau=0.98, eps=-0.01, sigma=1.2, k=1.6, grad_pct=0.0,
           ink_on_color_only=True):
    h, w = g.shape
    dark, dark2 = mass_masks(g, mass_frac, mid_frac, mid_gain,
                             blur_frac, mid_blur_frac, mass_contrast, min_frac)
    ln = line_mask(g, ink_frac, ink_thick_frac, phi, tau, eps, sigma, k,
                   grad_pct) if ink_frac > 0 or grad_pct > 0 else np.zeros((h, w), bool)

    out = np.zeros((h, w, 3), np.uint8)
    lit = ~(dark | dark2)
    out[lit] = np.array(color, np.uint8)
    if ink_on_color_only:
        out[ln & lit] = np.array(BLACK, np.uint8)
    else:
        out[ln] = np.array(BLACK, np.uint8)
    return out


def apply(img, color=(228, 108, 52), flat_rounds=2, texture=0.85,
          tone_mix=0.0, invert=False, **kw):
    rgb, g, _ = C._prepare_gray(img, 1, flat_rounds, texture, tone_mix)
    out = render(g, color, **kw)
    if invert:
        m = (out.sum(2) == 0)
        out = np.zeros_like(out)
        out[m] = np.array(color, np.uint8)
        out[~m] = np.array(BLACK, np.uint8)
    return Image.fromarray(out)
