"""实验：区域轮廓线（region contour）而不是 XDoG 边缘碎片。

XDoG 给的是"边缘的碎片"，忽粗忽细、断断续续 —— 这是照片味。
参考图的墨线是**连续的闭合曲线**，因为它来自区域边界。

做法：
  1. 强平坦化（bilateral x N）杀掉纹理
  2. 亮度量化成 K 档（k-means），得到大块平涂区
  3. 合并碎小区域
  4. 取每块区域的轮廓 -> 用相对线宽描边（连续闭合线）
  5. 亮区铺纯色，暗区压黑
"""
import numpy as np
import cv2
from PIL import Image

import cowboy1bit as C

BLACK = (0, 0, 0)


def quantize_luma(g, k=4, iters=12, seed=0):
    """把灰度量化成 k 档，返回每档的代表亮度（升序）和标签图。"""
    h, w = g.shape
    sample = g.reshape(-1, 1).astype(np.float32)
    if sample.shape[0] > 200000:
        idx = np.random.RandomState(seed).choice(sample.shape[0], 200000,
                                                 replace=False)
        sample = sample[idx]
    crit = (cv2.TERM_CRITERIA_EPS + cv2.TERM_CRITERIA_MAX_ITER, iters, 1e-3)
    _, _, centers = cv2.kmeans(sample, k, None, crit, 3,
                               cv2.KMEANS_PP_CENTERS)
    centers = np.sort(centers.ravel())
    # 按最近中心分配
    d = np.abs(g[..., None] - centers[None, None, :])
    lab = np.argmin(d, axis=2).astype(np.int32)
    return centers, lab


def merge_small(lab, centers, min_frac=0.004):
    """把过小的区域并到邻居里（按邻域多数）。"""
    h, w = lab.shape
    min_area = max(30, int(h * w * min_frac))
    out = lab.copy()
    for _ in range(3):
        changed = False
        for c in range(len(centers)):
            m = (out == c).astype(np.uint8)
            if m.sum() == 0:
                continue
            n, cc, st, _ = cv2.connectedComponentsWithStats(m, 8)
            for i in range(1, n):
                if st[i, cv2.CC_STAT_AREA] >= min_area:
                    continue
                comp = (cc == i)
                # 膨胀一圈看邻居都是什么
                dil = cv2.dilate(comp.astype(np.uint8), np.ones((3, 3), np.uint8)).astype(bool)
                ring = dil & ~comp
                nb = out[ring]
                if nb.size == 0:
                    continue
                vals, cnts = np.unique(nb[nb != c], return_counts=True)
                if vals.size == 0:
                    continue
                out[comp] = vals[np.argmax(cnts)]
                changed = True
        if not changed:
            break
    return out


def region_ink(im, color=(228, 108, 52), k=4, color_levels=2,
               min_frac=0.004, line_frac=0.0035, flat_rounds=3,
               blur_sigma_frac=0.004, simplify_frac=0.0015):
    """
    color_levels  最亮的多少档铺纯色（其余压黑）
    line_frac     线宽占长边比例
    """
    rgb, g, _ = C._prepare_gray(im, 1, flat_rounds, 0.0, 0.0)
    h, w = g.shape
    mx = max(h, w)

    gs = cv2.GaussianBlur(g, (0, 0), max(0.8, mx * blur_sigma_frac))
    centers, lab = quantize_luma(gs, k)
    lab = merge_small(lab, centers, min_frac)

    out = np.zeros((h, w, 3), np.uint8)
    lit_levels = set(range(len(centers) - color_levels, len(centers)))
    lit = np.isin(lab, list(lit_levels))
    out[lit] = np.array(color, np.uint8)

    # 区域轮廓 -> 连续墨线
    th = max(1, int(round(mx * line_frac)))
    eps = max(0.5, mx * simplify_frac)
    canvas = np.zeros((h, w), np.uint8)
    for c in range(len(centers)):
        m = (lab == c).astype(np.uint8)
        cnts, _ = cv2.findContours(m, cv2.RETR_LIST, cv2.CHAIN_APPROX_SIMPLE)
        for ct in cnts:
            if cv2.contourArea(ct) < (h * w * min_frac * 0.5):
                continue
            ct = cv2.approxPolyDP(ct, eps, True)
            cv2.polylines(canvas, [ct], True, 1, th, cv2.LINE_8)
    out[canvas.astype(bool)] = np.array(BLACK, np.uint8)
    return out


if __name__ == '__main__':
    import glob, os, sys
    files = sorted(glob.glob('sample/*'))
    picks = [(0, 'bird'), (3, 'portrait'), (8, 'cat'), (7, 'flower'),
             (9, 'roof'), (11, 'tower')]
    os.makedirs('preview_v6', exist_ok=True)
    for idx, tag in picks:
        im = Image.open(files[idx]).convert('RGB')
        w0, h0 = im.size
        sc = 760.0 / max(w0, h0)
        im = im.resize((max(1, int(w0 * sc)), max(1, int(h0 * sc))), Image.LANCZOS)
        for k, cl in [(4, 2), (5, 2), (4, 3)]:
            arr = region_ink(im, k=k, color_levels=cl)
            Image.fromarray(arr).save('preview_v6/%s_k%d_c%d.png' % (tag, k, cl))
        print(tag, 'done')
