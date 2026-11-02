"""v5 引擎：量化区域 + 连续轮廓墨线 + 边界背景压黑。

这是从"边缘检测"到"区域分割"的转向，也是这一版最关键的决定：

  XDoG / 梯度边缘 -> 得到的是**边缘碎片**，忽粗忽细、断断续续 —— 照片味。
  区域轮廓      -> 得到的是**连续闭合曲线**，正是参考图墨线的来源。

四步：
  1. 强平坦化（双边 x N）杀掉纹理，只剩形状
  2. 亮度量化成 K 档 -> 大块平涂区域
  3. 合并碎小区域，取区域轮廓描边 -> 连续墨线
  4. 亮区铺纯色；**与图像边界连通的大片亮区压黑**（背景压黑）
"""
import numpy as np
import cv2
from PIL import Image

import cowboy1bit as C

BLACK = (0, 0, 0)


def quantize_luma(g, k=4, iters=12, seed=0):
    """把灰度量化成 k 档，返回升序的中心值和标签图。"""
    sample = g.reshape(-1, 1).astype(np.float32)
    if sample.shape[0] > 200000:
        idx = np.random.RandomState(seed).choice(sample.shape[0], 200000,
                                                 replace=False)
        sample = sample[idx]
    crit = (cv2.TERM_CRITERIA_EPS + cv2.TERM_CRITERIA_MAX_ITER, iters, 1e-3)
    _, _, centers = cv2.kmeans(sample, k, None, crit, 3, cv2.KMEANS_PP_CENTERS)
    centers = np.sort(centers.ravel())
    d = np.abs(g[..., None] - centers[None, None, :])
    return centers, np.argmin(d, axis=2).astype(np.int32)


def merge_small(lab, centers, min_frac=0.004, rounds=3):
    """把过小的区域并到邻域多数里 —— 避免墨线被碎块淹没。"""
    h, w = lab.shape
    min_area = max(30, int(h * w * min_frac))
    out = lab.copy()
    for _ in range(rounds):
        changed = False
        for c in range(len(centers)):
            m = (out == c).astype(np.uint8)
            if not m.any():
                continue
            n, cc, st, _ = cv2.connectedComponentsWithStats(m, 8)
            for i in range(1, n):
                if st[i, cv2.CC_STAT_AREA] >= min_area:
                    continue
                comp = (cc == i)
                dil = cv2.dilate(comp.astype(np.uint8),
                                 np.ones((3, 3), np.uint8)).astype(bool)
                nb = out[dil & ~comp]
                vals, cnts = np.unique(nb[nb != c], return_counts=True)
                if vals.size == 0:
                    continue
                out[comp] = vals[np.argmax(cnts)]
                changed = True
        if not changed:
            break
    return out


def border_cover(comp):
    """连通域覆盖图像边界的比例（0..1）—— 大 = 更像背景。"""
    h, w = comp.shape
    m = max(1, int(round(min(h, w) * 0.02)))
    edges = [comp[:m, :].any(axis=0), comp[-m:, :].any(axis=0),
             comp[:, :m].any(axis=1), comp[:, -m:].any(axis=1)]
    lens = [w, w, h, h]
    return sum(e.sum() / float(L) for e, L in zip(edges, lens)) / 4.0


def region_masks(g, k=4, color_levels=2, min_frac=0.004,
                 blur_sigma_frac=0.004, bg_frac=0.15):
    """
    返回 (lit, lines, lab)。

    bg_frac  边界覆盖超过该比例的亮区判为背景并压黑。
             0 = 关闭背景压黑（整片亮区都铺色）。
    """
    h, w = g.shape
    mx = max(h, w)
    gs = cv2.GaussianBlur(g, (0, 0), max(0.8, mx * blur_sigma_frac))
    centers, lab = quantize_luma(gs, k)
    lab = merge_small(lab, centers, min_frac)

    lit = np.isin(lab, list(range(len(centers) - color_levels, len(centers))))

    if bg_frac > 0 and lit.any():
        n, cc, st, _ = cv2.connectedComponentsWithStats(lit.astype(np.uint8), 8)
        kill = np.zeros(n, bool)
        for i in range(1, n):
            if st[i, cv2.CC_STAT_AREA] < (h * w * min_frac * 0.5):
                continue
            if border_cover(cc == i) >= bg_frac:
                kill[i] = True
        keep = lit & ~kill[cc]
        # 兜底：压得太狠就退回不压（否则整张全黑）
        if keep.mean() >= 0.02:
            lit = keep

    th = max(1, int(round(mx * 0.0035)))
    eps = max(0.5, mx * 0.0015)
    canvas = np.zeros((h, w), np.uint8)
    for c in range(len(centers)):
        m = (lab == c).astype(np.uint8)
        cnts, _ = cv2.findContours(m, cv2.RETR_LIST, cv2.CHAIN_APPROX_SIMPLE)
        for ct in cnts:
            if cv2.contourArea(ct) < (h * w * min_frac * 0.5):
                continue
            cv2.polylines(canvas, [cv2.approxPolyDP(ct, eps, True)], True,
                          1, th, cv2.LINE_8)
    return lit, canvas.astype(bool), lab


def render(g, color=(228, 108, 52), k=4, color_levels=2, min_frac=0.004,
           blur_sigma_frac=0.004, bg_frac=0.15, line_frac=0.0035,
           simplify_frac=0.0015):
    h, w = g.shape
    lit, lines, _ = region_masks(g, k, color_levels, min_frac,
                                 blur_sigma_frac, bg_frac)
    out = np.zeros((h, w, 3), np.uint8)
    out[lit] = np.array(color, np.uint8)
    out[lines & lit] = np.array(BLACK, np.uint8)
    return out


def apply(img, color=(228, 108, 52), flat_rounds=3, texture=0.0,
          tone_mix=0.0, invert=False, **kw):
    rgb, g, _ = C._prepare_gray(img, 1, flat_rounds, texture, tone_mix)
    out = render(g, color, **kw)
    if invert:
        m = (out.sum(2) == 0)
        out = np.zeros_like(out)
        out[m] = np.array(color, np.uint8)
    return Image.fromarray(out)
