"""ink5：量化区域轮廓线 + 墨线预算 + 二分阈值。

三次转向后的最终结构：

  1. XDoG / 梯度边缘  -> 边缘碎片，忽粗忽细、断断续续（照片味）  ✗
  2. 区域量化 + 轮廓   -> 连续闭合曲线（参考图的墨线）            ✓
  3. 但低对比图（花丛）量化后碎块爆炸，轮廓线铺满 94%            ✗
     -> 加**墨线预算**：按面积从大到小描边，超过 max_line_frac 就停

铺色用连续阈值二分（量化档位太粗，黑占比会跳档），
墨线来自量化区域边界，所以线是连续闭合的。
"""
import numpy as np
import cv2
from PIL import Image

import cowboy1bit as C
import ink4

BLACK = (0, 0, 0)


def _clahe(g, clip=2.0, tiles=8):
    u8 = np.clip(g * 255, 0, 255).astype(np.uint8)
    cl = cv2.createCLAHE(clipLimit=float(clip), tileGridSize=(tiles, tiles))
    return cl.apply(u8).astype(np.float32) / 255.0


def build_lines(g, k=5, min_frac=0.004, blur_sigma_frac=0.004,
                line_frac=0.0035, simplify_frac=0.0015,
                max_line_frac=0.07):
    """
    量化 + 合并小区域 -> 连续轮廓线。

    max_line_frac  墨线面积上限。低对比图（花丛/树叶）量化后碎块极多，
                   不加这个上限，轮廓线会铺满整张图（实测 94%）。
    """
    h, w = g.shape
    mx = max(h, w)
    gs = cv2.GaussianBlur(g, (0, 0), max(0.8, mx * blur_sigma_frac))
    gs = C.normalize01(gs, 2.0, 98.0)          # 低对比图先拉伸，避免碎块爆炸
    centers, lab = ink4.quantize_luma(gs, k)
    lab = ink4.merge_small(lab, centers, min_frac)

    min_area = h * w * min_frac * 0.5
    items = []
    for c in range(len(centers)):
        m = (lab == c).astype(np.uint8)
        cnts, _ = cv2.findContours(m, cv2.RETR_LIST, cv2.CHAIN_APPROX_SIMPLE)
        for ct in cnts:
            a = cv2.contourArea(ct)
            if a < min_area:
                continue
            items.append((a, ct))
    items.sort(key=lambda x: -x[0])

    th = max(1, int(round(mx * line_frac)))
    eps = max(0.5, mx * simplify_frac)
    canvas = np.zeros((h, w), np.uint8)
    budget = h * w * max_line_frac
    for a, ct in items:
        cv2.polylines(canvas, [cv2.approxPolyDP(ct, eps, True)], True,
                      1, th, cv2.LINE_8)
        if canvas.sum() >= budget:
            break
    return lab, canvas.astype(bool), gs


def render(g, color=(228, 108, 52), target_dark=0.50, k=5,
           min_frac=0.004, blur_sigma_frac=0.004, line_frac=0.0035,
           simplify_frac=0.0015, max_line_frac=0.07,
           clahe=0.0, clahe_tiles=8,
           detail_frac=0.0, detail_thick=0.0018, detail_budget=0.03,
           tol=0.010, iters=16):
    """
    clahe         局部对比归一强度（0=关闭）。低对比照片（花丛、雾天）开 2~4。
    detail_frac   细节墨线工作分辨率占长边比例（0=关闭）。
                  区域轮廓只画有边界的地方；人脸/背景亮度接近时五官没有边界，
                  这层小尺度 XDoG 补回眉/眼/鼻/嘴。
    detail_budget 细节线面积上限（占总像素），防止低对比图细节爆炸。
    """
    h, w = g.shape
    if clahe > 0:
        g = _clahe(g, clahe, clahe_tiles)
    lab, lines, gs = build_lines(g, k, min_frac, blur_sigma_frac,
                                 line_frac, simplify_frac, max_line_frac)
    mx = max(h, w)

    # 细节墨线先在**全图**上算好（与阈值无关），二分时按 lit 门控计入。
    # 若等二分完再叠加，这部分黑像素就没被算进 target_dark，
    # 结果会系统性偏黑（实测 #09 达 0.708）。
    detail = np.zeros((h, w), bool)
    if detail_frac > 0:
        d = C.xdog(C._rel(g, detail_frac), 1.2, 1.6, 0.98, -0.01, 20.0)
        th = max(1, int(round(mx * detail_thick)))
        d = cv2.dilate(d.astype(np.uint8),
                       cv2.getStructuringElement(cv2.MORPH_ELLIPSE,
                                                 (2 * th + 1,) * 2))
        detail = C._up(d.astype(bool), (h, w))
        if detail_budget > 0 and detail.any():
            n, cc, st, _ = cv2.connectedComponentsWithStats(
                detail.astype(np.uint8), 8)
            budget = h * w * detail_budget
            keep = np.zeros((h, w), bool)
            for i in (np.argsort(-st[1:, cv2.CC_STAT_AREA]) + 1):
                keep |= (cc == i)
                if keep.sum() >= budget:
                    break
            detail = keep

    def measure(t):
        lit = gs >= t
        dark_px = ~lit | (lines & lit) | (detail & lit)
        return lit, float(dark_px.mean())

    lo, hi = 0.0, 1.0
    best = None
    for _ in range(iters):
        mid = (lo + hi) / 2.0
        lit, dark = measure(mid)
        err = abs(dark - target_dark)
        if best is None or err < best[0]:
            best = (err, lit, dark)
        if err <= tol:
            break
        if dark > target_dark:
            hi = mid            # 太黑 -> 阈值偏高 -> 往低阈值（更亮）方向收缩
        else:
            lo = mid
    _, lit, dark = best

    out = np.zeros((h, w, 3), np.uint8)
    out[lit] = np.array(color, np.uint8)
    out[(lines | detail) & lit] = np.array(BLACK, np.uint8)
    return out, dark


def apply(img, color=(228, 108, 52), flat_rounds=3, texture=0.0,
          tone_mix=0.0, invert=False, **kw):
    rgb, g, _ = C._prepare_gray(img, 1, flat_rounds, texture, tone_mix)
    out, _ = render(g, color, **kw)
    if invert:
        m = (out.sum(2) == 0)
        out = np.zeros_like(out)
        out[m] = np.array(color, np.uint8)
    return Image.fromarray(out)


# 风格预设（名字 -> render 关键参数）
PRESETS = {
    # 默认：区域轮廓 + 细节补线，人像/静物/工业建筑都稳
    'line':    dict(k=5, max_line_frac=0.07, target_dark=0.50,
                    detail_frac=0.55, detail_budget=0.03),
    # 线条更密、结构更细（建筑、机械、树）
    'dense':   dict(k=6, max_line_frac=0.12, target_dark=0.52,
                    line_frac=0.0030, detail_frac=0.65, detail_budget=0.05),
    # 极简大色块，线很少
    'bold':    dict(k=4, max_line_frac=0.045, target_dark=0.55,
                    line_frac=0.0045),
    # 低对比照片（花丛、雾景）：开 CLAHE 把层次拉开
    'punch':   dict(k=5, max_line_frac=0.09, target_dark=0.50, clahe=3.0,
                    detail_frac=0.55, detail_budget=0.04),
}
