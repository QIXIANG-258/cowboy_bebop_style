# -*- coding: utf-8 -*-
"""bebop_core —— 星际牛仔风格 1-bit / 3-tone 干净矢量感海报滤镜引擎（v7 重写版）

核心设计原则（针对旧版 ink5 等高线/噪点问题的彻底重构）：
  1. 彻底消灭“脏噪点”：
     在 CIE Lab 色彩空间做快速彩色引导 Rolling Guidance 抽象（先抹除高频微纹理，
     再把大尺度边界精准吸附回真实物体边缘），并在二值形态上做双极性去孤岛/去针孔
     与均值曲率流平滑（Mean-Curvature / SDF 平滑），杜绝混凝土颗粒、花瓣碎点、
     毛发沙砾与锯齿毛刺。
  2. 两种颜色的分界本身就是明确线条轮廓（Notan 思想）：
     彻底抛弃“灰度 k-means 量化等高线”（不再把蓝天暗角切成同心圆靶子），
     通过无光晕边缘加权去暗角 + 局部明暗造型 + Lab 色度分离，让黑与纯色的分界
     自然贴合主体轮廓与五官光影。
  3. 克制、干净、连续的漫画补线（可选）：
     仅在抽象后的 Lab 图像上用 Di Zenzo 彩色梯度 + 滞后双阈值 + 跨度剪枝提取真正
     的长结构边缘，并用距离场渲染出圆润均匀的矢量笔触——绝不在平滑天空或虚化背景
     上乱画线条，绝不产生散落黑点。
  4. 100% 确定性 & 跨分辨率一致 & 高速导出：
     固定标准工作分辨率计算连续平滑场，再用双三次插值升采样回原生分辨率后硬切 0.5：
     4K/6K 导出与 1000px 预览构图高度一致、曲线如矢量般顺滑、严格 2 色（cel 为 3 色），
     且单图耗时稳定在 ~200–500ms。
"""
import cv2
import numpy as np
from PIL import Image

BLACK = (0, 0, 0)

# 四种核心风格（除 cel 外均严格 2 色 1-bit）
CORE_STYLES = ('poster', 'ink', 'spotlight', 'cel')

# 每种风格的默认参数与预设（UI 滑杆和 CLI 共用同一份真理源，防止滑杆撒谎）
STYLE_PRESETS = {
    'poster': {
        'clean': dict(
            shadow_bias=0.0, cleanliness=0.52, local_detail=0.45,
            chroma_pop=0.35, vignette_fix=0.65, ink_strength=0.0, ink_width=1.8,
        ),
        'bold': dict(
            shadow_bias=0.06, cleanliness=0.75, local_detail=0.32,
            chroma_pop=0.35, vignette_fix=0.70, ink_strength=0.0, ink_width=1.8,
        ),
        'vivid': dict(
            shadow_bias=-0.04, cleanliness=0.42, local_detail=0.58,
            chroma_pop=0.55, vignette_fix=0.75, ink_strength=0.0, ink_width=1.8,
        ),
        'contrast': dict(
            shadow_bias=0.05, cleanliness=0.48, local_detail=0.25,
            chroma_pop=0.20, vignette_fix=0.30, ink_strength=0.0, ink_width=1.8,
        ),
    },
    'ink': {
        'classic': dict(
            shadow_bias=0.0, cleanliness=0.50, local_detail=0.45,
            chroma_pop=0.35, vignette_fix=0.65, ink_strength=0.42, ink_width=1.9,
        ),
        'fine': dict(
            shadow_bias=-0.02, cleanliness=0.35, local_detail=0.55,
            chroma_pop=0.40, vignette_fix=0.65, ink_strength=0.58, ink_width=1.5,
        ),
        'bold': dict(
            shadow_bias=0.06, cleanliness=0.68, local_detail=0.35,
            chroma_pop=0.35, vignette_fix=0.70, ink_strength=0.32, ink_width=2.6,
        ),
    },
    'spotlight': {
        'bebop': dict(
            shadow_bias=0.0, cleanliness=0.50, local_detail=0.48,
            chroma_pop=0.40, vignette_fix=0.80, ink_strength=0.38, ink_width=1.8,
        ),
        'pure': dict(
            shadow_bias=0.0, cleanliness=0.55, local_detail=0.48,
            chroma_pop=0.40, vignette_fix=0.80, ink_strength=0.0, ink_width=1.8,
        ),
        'drama': dict(
            shadow_bias=0.10, cleanliness=0.60, local_detail=0.42,
            chroma_pop=0.45, vignette_fix=0.90, ink_strength=0.30, ink_width=2.1,
        ),
    },
    'cel': {
        'anime': dict(
            shadow_bias=0.0, cleanliness=0.50, local_detail=0.42,
            chroma_pop=0.35, vignette_fix=0.65, ink_strength=0.35, ink_width=1.8,
        ),
        'clean': dict(
            shadow_bias=0.0, cleanliness=0.58, local_detail=0.38,
            chroma_pop=0.35, vignette_fix=0.65, ink_strength=0.0, ink_width=1.8,
        ),
        'vivid': dict(
            shadow_bias=-0.04, cleanliness=0.42, local_detail=0.52,
            chroma_pop=0.50, vignette_fix=0.75, ink_strength=0.48, ink_width=1.6,
        ),
    },
}


# ---------------------------------------------------------------- 基础算子

def _fast_blur(arr, sigma):
    """任意大 sigma 的快速等价高斯模糊（下采样到有效 sigma≈3.5，快 100~1000 倍）。"""
    if sigma <= 5.5:
        return cv2.GaussianBlur(arr, (0, 0), sigma, borderType=cv2.BORDER_REFLECT)
    h, w = arr.shape[:2]
    scale = max(1.0, sigma / 3.5)
    sw = max(16, int(round(w / scale)))
    sh = max(16, int(round(h / scale)))
    small = cv2.resize(arr, (sw, sh), interpolation=cv2.INTER_AREA)
    s_eff = sigma * (sw / float(w))
    blurred = cv2.GaussianBlur(small, (0, 0), max(0.8, s_eff),
                               borderType=cv2.BORDER_REFLECT)
    return cv2.resize(blurred, (w, h), interpolation=cv2.INTER_LINEAR)


def _fast_guided_color(guide_f, src_f, r, eps, sub=2):
    """快速彩色引导滤波（He & Sun 2015）：O(N/sub^2)，严格边缘吸附。"""
    h, w = guide_f.shape[:2]
    squeeze = (src_f.ndim == 2)
    if squeeze:
        src_f = src_f[..., None]

    if sub > 1 and min(h, w) >= sub * 16:
        sh, sw = h // sub, w // sub
        g_s = cv2.resize(guide_f, (sw, sh), interpolation=cv2.INTER_AREA)
        p_s = cv2.resize(src_f, (sw, sh), interpolation=cv2.INTER_AREA)
        if p_s.ndim == 2:
            p_s = p_s[..., None]
        rs = max(1, int(round(r / float(sub))))
    else:
        g_s, p_s, rs = guide_f, src_f, r
        sh, sw = h, w

    ksize = (2 * rs + 1, 2 * rs + 1)
    box = lambda x: cv2.boxFilter(x, cv2.CV_32F, ksize,
                                  borderType=cv2.BORDER_REFLECT)

    I0, I1, I2 = g_s[..., 0], g_s[..., 1], g_s[..., 2]
    m0, m1, m2 = box(I0), box(I1), box(I2)

    v00 = box(I0 * I0) - m0 * m0 + eps
    v01 = box(I0 * I1) - m0 * m1
    v02 = box(I0 * I2) - m0 * m2
    v11 = box(I1 * I1) - m1 * m1 + eps
    v12 = box(I1 * I2) - m1 * m2
    v22 = box(I2 * I2) - m2 * m2 + eps

    c00 = v11 * v22 - v12 * v12
    c01 = -(v01 * v22 - v12 * v02)
    c02 = v01 * v12 - v11 * v02
    c11 = v00 * v22 - v02 * v02
    c12 = -(v00 * v12 - v01 * v02)
    c22 = v00 * v11 - v01 * v01
    inv_det = 1.0 / np.maximum(v00 * c00 + v01 * c01 + v02 * c02, 1e-10)

    out = np.empty((h, w, src_f.shape[2]), np.float32)
    G0, G1, G2 = guide_f[..., 0], guide_f[..., 1], guide_f[..., 2]
    for ch in range(src_f.shape[2]):
        p = p_s[..., ch]
        mp = box(p)
        cov0 = box(I0 * p) - m0 * mp
        cov1 = box(I1 * p) - m1 * mp
        cov2 = box(I2 * p) - m2 * mp

        a0 = box((c00 * cov0 + c01 * cov1 + c02 * cov2) * inv_det)
        a1 = box((c01 * cov0 + c11 * cov1 + c12 * cov2) * inv_det)
        a2 = box((c02 * cov0 + c12 * cov1 + c22 * cov2) * inv_det)
        b = box(mp - a0 * m0 - a1 * m1 - a2 * m2)

        if (sh, sw) != (h, w):
            a0 = cv2.resize(a0, (w, h), interpolation=cv2.INTER_LINEAR)
            a1 = cv2.resize(a1, (w, h), interpolation=cv2.INTER_LINEAR)
            a2 = cv2.resize(a2, (w, h), interpolation=cv2.INTER_LINEAR)
            b = cv2.resize(b, (w, h), interpolation=cv2.INTER_LINEAR)

        out[..., ch] = a0 * G0 + a1 * G1 + a2 * G2 + b

    return out[..., 0] if squeeze else out


def _rolling_guidance_lab(rgb_u8, sigma_s=3.0, iters=2, r=6, eps=0.005):
    """Lab 空间 Rolling Guidance 抽象：先杀高频脏纹理，再沿真实色边锐化恢复大轮廓。"""
    lab = cv2.cvtColor(rgb_u8, cv2.COLOR_RGB2LAB).astype(np.float32) / 255.0
    J = _fast_blur(lab, sigma_s)
    for _ in range(iters):
        J = _fast_guided_color(lab, J, r=r, eps=eps, sub=2)
    return lab, np.clip(J, 0.0, 1.0)


def _clean_binary_both(mask, min_island_px, min_hole_px):
    """双极性连通域清理：同时清掉黑块里的小彩点和彩块里的小黑点（消灭脏噪点）。"""
    m = mask.astype(np.uint8)
    if min_island_px > 1:
        n, lab, st, _ = cv2.connectedComponentsWithStats(m, connectivity=8)
        if n > 1:
            keep = np.zeros(n, np.uint8)
            keep[1:] = st[1:, cv2.CC_STAT_AREA] >= min_island_px
            m = keep[lab]
    if min_hole_px > 1:
        inv = (1 - m).astype(np.uint8)
        n, lab, st, _ = cv2.connectedComponentsWithStats(inv, connectivity=8)
        if n > 1:
            keep_bg = np.zeros(n, np.uint8)
            keep_bg[1:] = st[1:, cv2.CC_STAT_AREA] >= min_hole_px
            m = 1 - keep_bg[lab]
    return m.astype(bool)


def _smooth_shape_field(mask, sigma_curve=1.7, passes=2,
                        min_island_px=40, min_hole_px=40):
    """均值曲率流平滑：把锯齿毛边化作干净圆润的矢量轮廓，返回 [0,1] 连续场供无锯齿升采样。"""
    m = _clean_binary_both(mask, min_island_px, min_hole_px)
    f = m.astype(np.float32)
    for _ in range(passes):
        f = cv2.GaussianBlur(f, (0, 0), sigma_curve, borderType=cv2.BORDER_REFLECT)
        m = _clean_binary_both(f >= 0.5, min_island_px, min_hole_px)
        f = m.astype(np.float32)
    return cv2.GaussianBlur(f, (0, 0), max(0.75, sigma_curve * 0.55),
                            borderType=cv2.BORDER_REFLECT)


def _otsu(t01):
    u8 = np.clip(t01 * 255.0, 0, 255).astype(np.uint8)
    thr, _ = cv2.threshold(u8, 0, 255, cv2.THRESH_BINARY + cv2.THRESH_OTSU)
    return float(thr) / 255.0


def _color_gradient(lab_f):
    """Di Zenzo 彩色梯度张量：同时感知亮度边界与色相边界（如橘猫/灰墙、红花/绿叶）。"""
    L, a, b = lab_f[..., 0], lab_f[..., 1], lab_f[..., 2]
    gx_L = cv2.Scharr(L, cv2.CV_32F, 1, 0)
    gy_L = cv2.Scharr(L, cv2.CV_32F, 0, 1)
    gx_a = cv2.Scharr(a, cv2.CV_32F, 1, 0) * 1.5
    gy_a = cv2.Scharr(a, cv2.CV_32F, 0, 1) * 1.5
    gx_b = cv2.Scharr(b, cv2.CV_32F, 1, 0) * 1.5
    gy_b = cv2.Scharr(b, cv2.CV_32F, 0, 1) * 1.5
    gxx = gx_L * gx_L + gx_a * gx_a + gx_b * gx_b
    gyy = gy_L * gy_L + gy_a * gy_a + gy_b * gy_b
    gxy = gx_L * gy_L + gx_a * gy_a + gx_b * gy_b
    disc = np.sqrt(np.maximum((gxx - gyy) ** 2 + 4.0 * gxy * gxy, 0.0))
    mag = np.sqrt(np.maximum(0.5 * (gxx + gyy + disc), 0.0))
    return mag, gxx, gyy, gxy


def _flatten_vignette(L_glob, strength=0.65):
    """无光晕边缘加权低频去暗角：只在平滑区域（天空/虚化）估光照，剪影边缘不生光晕。"""
    if strength <= 0:
        return L_glob
    h, w = L_glob.shape
    mx = max(h, w)
    gx = cv2.Scharr(L_glob, cv2.CV_32F, 1, 0)
    gy = cv2.Scharr(L_glob, cv2.CV_32F, 0, 1)
    grad = np.hypot(gx, gy)
    g_scale = max(float(np.percentile(grad, 88.0)), 0.08)
    w_bg = np.clip(np.exp(-((grad / g_scale) ** 2) * 4.0), 0.02, 1.0).astype(np.float32)

    sig_v = max(20.0, mx * 0.22)
    illum = _fast_blur(L_glob * w_bg, sig_v) / np.maximum(_fast_blur(w_bg, sig_v), 1e-4)
    med_ill = float(np.median(illum))
    return np.clip(L_glob - float(strength) * 0.90 * (illum - med_ill),
                   0.0, 1.0).astype(np.float32)


def _build_notan_field(lab_raw, lab_abs, local_detail=0.45, chroma_pop=0.35,
                       vignette_fix=0.65):
    """构造干净、去暗角、保色彩分离的 Notan 影调场 T ∈ [0, 1]。"""
    h, w = lab_abs.shape[:2]
    mx = max(h, w)
    L = lab_abs[..., 0]
    a = lab_abs[..., 1] - 0.5
    b = lab_abs[..., 2] - 0.5

    p2, p98 = np.percentile(L, [2.0, 98.0])
    L_glob = np.clip((L - float(p2)) / max(float(p98 - p2), 1e-4),
                     0.0, 1.0).astype(np.float32)
    L_flat = _flatten_vignette(L_glob, strength=vignette_fix)

    if local_detail > 0:
        L_fine = cv2.GaussianBlur(lab_raw[..., 0], (0, 0), 0.9,
                                  borderType=cv2.BORDER_REFLECT)
        L_fine = np.clip((L_fine - float(p2)) / max(float(p98 - p2), 1e-4),
                         0.0, 1.0).astype(np.float32)
        L_mix = 0.72 * L_flat + 0.28 * L_fine
        loc_med = _fast_blur(L_flat, max(8.0, mx * 0.055))
        loc_sm = _fast_blur(L_mix, max(3.0, mx * 0.015))
        d_med = np.tanh((L_flat - loc_med) * 4.5) * 0.5 + 0.5
        d_sm = np.tanh((L_mix - loc_sm) * 5.0) * 0.5 + 0.5
        L_local = 0.58 * d_med + 0.42 * d_sm
        T = (1.0 - local_detail) * L_flat + local_detail * L_local
    else:
        T = L_flat

    # 仅对有真实彩度的照片启用色度对比提升（黑白照自动 0 介入）
    if chroma_pop > 0:
        chroma = np.hypot(a, b)
        if float(np.percentile(chroma, 98.0)) > 0.055:
            m = max(4, int(min(h, w) * 0.07))
            bmask = np.zeros((h, w), bool)
            bmask[:m, :] = bmask[-m:, :] = bmask[:, :m] = bmask[:, -m:] = True
            a_bg = float(np.median(a[bmask]))
            b_bg = float(np.median(b[bmask]))
            c_dist = np.hypot(a - a_bg, b - b_bg)
            c_dn = np.clip(c_dist / max(float(np.percentile(c_dist, 98.0)), 0.05),
                           0.0, 1.0)
            T = np.clip(T + chroma_pop * (c_dn - float(np.median(c_dn))), 0.0, 1.0)

    p1, p99 = np.percentile(T, [1.0, 99.0])
    T = np.clip((T - float(p1)) / max(float(p99 - p1), 1e-4),
                0.0, 1.0).astype(np.float32)
    return T, L_glob


def _estimate_focus_subject(lab_raw, lab_abs, L_glob):
    """边缘贴合的前景主体概率图（用于 spotlight 黑底海报模式）。

    结合景深清晰度（合焦主体 vs 虚化天空/散景）与完全去暗角后的四边背景色差，
    再用彩色引导滤波贴合回原图真实边界。100% 确定性。
    """
    h, w = lab_raw.shape[:2]
    mx = max(h, w)

    # 1. 合焦锐度能量（亮度 + 色度高频）
    lap_L = np.abs(cv2.Laplacian(cv2.GaussianBlur(lab_raw[..., 0], (0, 0), 0.9),
                                 cv2.CV_32F, ksize=3))
    lap_a = np.abs(cv2.Laplacian(cv2.GaussianBlur(lab_raw[..., 1], (0, 0), 0.9),
                                 cv2.CV_32F, ksize=3))
    lap_b = np.abs(cv2.Laplacian(cv2.GaussianBlur(lab_raw[..., 2], (0, 0), 0.9),
                                 cv2.CV_32F, ksize=3))
    sh = _fast_blur(lap_L + 1.2 * (lap_a + lap_b), max(6.0, mx * 0.018))
    sh = np.clip(sh / max(float(np.percentile(sh, 98.5)), 1e-4), 0.0, 1.0)

    # 2. 完全去暗角后的四边背景原色差（蓝天暗角不再被误判为前景）
    L_full_flat = _flatten_vignette(L_glob, strength=1.0)
    lab_flat = lab_abs.copy()
    lab_flat[..., 0] = L_full_flat

    m = max(6, int(min(h, w) * 0.05))
    strips = [
        lab_flat[:m, :].reshape(-1, 3),
        lab_flat[-m:, :].reshape(-1, 3),
        lab_flat[:, :m].reshape(-1, 3),
        lab_flat[:, -m:].reshape(-1, 3),
    ]
    w_lab = np.array([1.0, 2.2, 2.2], np.float32)
    c_dist = np.full((h, w), 1e9, np.float32)
    for stp in strips:
        medL = float(np.median(stp[:, 0]))
        for grp in (stp[stp[:, 0] <= medL], stp[stp[:, 0] > medL]):
            if len(grp) < 16:
                continue
            proto = np.median(grp, axis=0)
            d = np.sqrt(((lab_flat - proto) ** 2 * w_lab).sum(axis=2))
            c_dist = np.minimum(c_dist, d)
    c_dist = np.clip(c_dist / max(float(np.percentile(c_dist, 98.5)), 0.06), 0.0, 1.0)

    # 3. 柔和锐度门控：压制完全无细节的纯天空亮块，同时保留主体内部的平滑受光面
    sh_zone = _fast_blur(sh, max(12.0, mx * 0.042))
    sh_gate = np.clip(sh_zone / max(float(np.percentile(sh_zone, 92.0)), 0.12),
                      0.26, 1.0)

    fg_raw = np.clip((0.48 * sh + 0.36 * c_dist + 0.45 * np.sqrt(sh * c_dist)) * sh_gate,
                     0.0, 1.0).astype(np.float32)
    fg_fill = _fast_blur(fg_raw, max(4.5, mx * 0.013))
    fg = _fast_guided_color(lab_raw, fg_fill,
                            r=max(10, int(mx * 0.025)), eps=0.0006, sub=2)
    fg = np.clip(fg, 0.0, 1.0)
    p5, p98 = np.percentile(fg, [5.0, 98.5])
    return np.clip((fg - float(p5)) / max(float(p98 - p5), 0.08),
                   0.0, 1.0).astype(np.float32)


def _coherent_accent_lines(lab_abs, strength=0.40, line_width=1.9,
                           min_span_frac=0.045):
    """干净、长连贯的彩色边界漫画线（滞后双阈值 + 跨度剪枝 + 距离场圆滑笔触）。"""
    if strength <= 0:
        return np.zeros(lab_abs.shape[:2], np.float32)

    h, w = lab_abs.shape[:2]
    mx = max(h, w)
    lab_clean = cv2.GaussianBlur(lab_abs, (0, 0), 0.9, borderType=cv2.BORDER_REFLECT)
    mag, gxx, gyy, gxy = _color_gradient(lab_clean)

    scale = max(float(np.percentile(mag, 99.2)), 1.6)
    theta = 0.5 * np.arctan2(2.0 * gxy, gxx - gyy)
    ang = np.degrees(theta) % 180.0
    m_pad = np.pad(mag, 1, mode='edge')
    c = m_pad[1:-1, 1:-1]
    d0 = (ang < 22.5) | (ang >= 157.5)
    d45 = (ang >= 22.5) & (ang < 67.5)
    d90 = (ang >= 67.5) & (ang < 112.5)

    n1 = np.where(d0, m_pad[1:-1, 2:],
                  np.where(d45, m_pad[2:, 2:],
                           np.where(d90, m_pad[2:, 1:-1], m_pad[2:, :-2])))
    n2 = np.where(d0, m_pad[1:-1, :-2],
                  np.where(d45, m_pad[:-2, :-2],
                           np.where(d90, m_pad[:-2, 1:-1], m_pad[:-2, 2:])))
    nms = np.where((c >= n1) & (c >= n2), c, 0.0)

    hi_pct = np.clip(98.9 - float(strength) * 6.0, 90.0, 99.3)
    hi_thr = max(float(np.percentile(mag, hi_pct)), 0.42 * scale)
    lo_thr = hi_thr * 0.45

    strong = nms >= hi_thr
    weak = nms >= lo_thr
    n_cc, cc, st, _ = cv2.connectedComponentsWithStats(weak.astype(np.uint8), 8)
    keep = np.zeros(n_cc, bool)
    min_span = max(16, int(mx * min_span_frac))
    min_px = max(18, int(mx * min_span_frac * 0.95))
    if n_cc > 1:
        for cid in np.unique(cc[strong]):
            if cid == 0:
                continue
            bw = st[cid, cv2.CC_STAT_WIDTH]
            bh = st[cid, cv2.CC_STAT_HEIGHT]
            area = st[cid, cv2.CC_STAT_AREA]
            if max(bw, bh) >= min_span and area >= min_px:
                keep[cid] = True

    edges = keep[cc]
    edges[:3, :] = edges[-3:, :] = edges[:, :3] = edges[:, -3:] = False
    if not edges.any():
        return np.zeros((h, w), np.float32)

    dist = cv2.distanceTransform((~edges).astype(np.uint8), cv2.DIST_L2, 5)
    half_w = max(0.75, float(line_width) * 0.5)
    return np.clip(1.0 - (dist - half_w) / 1.15, 0.0, 1.0).astype(np.float32)


# ---------------------------------------------------------------- 统一渲染入口

def compute_levels(img, style='poster',
                   shadow_bias=0.0,
                   cleanliness=0.52,
                   local_detail=0.45,
                   chroma_pop=0.35,
                   vignette_fix=0.65,
                   ink_strength=0.0,
                   ink_width=1.9,
                   invert=False,
                   work_edge=800):
    """
    计算与颜色无关的离散分层图（uint8，值域 {0, 1} 或 cel 的 {0, 1, 2}）。
      0 = 暗部 / 墨线（默认纯黑）
      1 = 主色（cel 下为深主色）
      2 = cel 亮高光色

    把「结构计算」与「上色」解耦后，UI 换色/拖取色器/拼四格海报无需重跑算法，可 0ms 瞬时响应。
    """
    if style not in CORE_STYLES:
        raise ValueError('unknown core style: %s' % style)

    cleanliness = float(np.clip(cleanliness, 0.0, 1.0))
    local_detail = float(np.clip(local_detail, 0.0, 1.0))
    chroma_pop = float(np.clip(chroma_pop, 0.0, 1.0))
    vignette_fix = float(np.clip(vignette_fix, 0.0, 1.0))
    ink_strength = float(np.clip(ink_strength, 0.0, 1.0))
    shadow_bias = float(np.clip(shadow_bias, -0.40, 0.40))

    rgb_full = np.asarray(img.convert('RGB'))
    H, W = rgb_full.shape[:2]
    mx_full = max(H, W)
    if mx_full > work_edge:
        sc = work_edge / float(mx_full)
        ww, wh = max(32, int(round(W * sc))), max(32, int(round(H * sc)))
        rgb_w = cv2.resize(rgb_full, (ww, wh), interpolation=cv2.INTER_AREA)
    else:
        rgb_w = rgb_full
        wh, ww = H, W

    sigma_s = 1.5 + cleanliness * 3.0
    r_guide = max(4, int(round(4 + cleanliness * 5)))
    eps_guide = 0.0025 + cleanliness * 0.006

    lab_raw, lab_abs = _rolling_guidance_lab(rgb_w, sigma_s=sigma_s, iters=2,
                                             r=r_guide, eps=eps_guide)
    T, L_glob = _build_notan_field(lab_raw, lab_abs, local_detail=local_detail,
                                   chroma_pop=chroma_pop, vignette_fix=vignette_fix)

    t_otsu = _otsu(T)
    t_med = float(np.median(T))
    t_base = 0.55 * t_otsu + 0.45 * t_med
    thresh = float(np.clip(t_base + shadow_bias, 0.06, 0.94))

    area_w = float(wh * ww)
    min_island = max(10, int(area_w * (0.00020 + cleanliness * 0.00105)))
    min_hole = max(10, int(area_w * (0.00018 + cleanliness * 0.00095)))
    sigma_curve = 0.9 + cleanliness * 1.55

    if style == 'spotlight':
        fg = _estimate_focus_subject(lab_raw, lab_abs, L_glob)
        fg_t = float(np.clip(0.36 + shadow_bias * 0.55, 0.14, 0.78))
        subj_field = _smooth_shape_field(fg >= fg_t,
                                         sigma_curve=sigma_curve * 1.05,
                                         passes=2,
                                         min_island_px=min_island * 2,
                                         min_hole_px=min_hole * 2)
        subj_clean = subj_field >= 0.5
        if subj_clean.any():
            pct = float(np.clip(25.0 + shadow_bias * 40.0, 6.0, 68.0))
            t_in = float(np.percentile(T[subj_clean], pct))
        else:
            t_in = 0.35
        raw_lit = subj_clean & (T >= t_in)
    else:
        raw_lit = (T >= thresh)

    if invert:
        raw_lit = ~raw_lit

    lit_field = _smooth_shape_field(raw_lit, sigma_curve=sigma_curve, passes=2,
                                    min_island_px=min_island,
                                    min_hole_px=min_hole)

    if ink_strength > 0:
        stroke = _coherent_accent_lines(lab_abs, strength=ink_strength,
                                        line_width=ink_width,
                                        min_span_frac=0.042 + cleanliness * 0.025)
        lit_field = np.minimum(lit_field, 1.0 - stroke)

    if (wh, ww) != (H, W):
        lit_full = cv2.resize(lit_field, (W, H),
                              interpolation=cv2.INTER_CUBIC) >= 0.5
    else:
        lit_full = lit_field >= 0.5

    levels = lit_full.astype(np.uint8)
    if style != 'cel':
        return levels

    L_cel = L_glob if not invert else (1.0 - L_glob)
    if raw_lit.any():
        t_hi = float(np.percentile(L_cel[raw_lit], 58.0))
    else:
        t_hi = 0.72
    hi_field = _smooth_shape_field(raw_lit & (L_cel >= t_hi),
                                   sigma_curve=sigma_curve, passes=2,
                                   min_island_px=min_island,
                                   min_hole_px=min_hole)
    if (wh, ww) != (H, W):
        hi_full = cv2.resize(hi_field, (W, H),
                             interpolation=cv2.INTER_CUBIC) >= 0.5
    else:
        hi_full = hi_field >= 0.5

    levels[lit_full & hi_full] = 2
    return levels


def palette_for(color, style='poster', dark_color=BLACK):
    """返回该风格的精确调色板 [(R,G,B), ...]，长度 2（1-bit）或 3（cel）。"""
    dk = tuple(int(np.clip(v, 0, 255)) for v in dark_color)
    col = tuple(int(np.clip(v, 0, 255)) for v in color)
    if style != 'cel':
        return [dk, col]
    c_f = np.array(col, np.float32)
    c_mid = tuple(int(v) for v in np.clip(c_f * 0.76, 0, 255))
    c_hi = tuple(int(v) for v in np.clip(c_f * 0.65 + np.array([255.0, 248.0, 232.0]) * 0.35, 0, 255))
    return [dk, c_mid, c_hi]


def colorize_levels(levels, color=(228, 108, 52), style='poster',
                    dark_color=BLACK, indexed=False):
    """把分层图瞬时着色为 PIL Image；indexed=True 时输出无损调色板 P 模式（PNG 体积小 5~10 倍）。"""
    pal = palette_for(color, style=style, dark_color=dark_color)
    if indexed:
        im = Image.fromarray(levels.astype(np.uint8), mode='P')
        flat = []
        for rgb in pal:
            flat.extend(rgb)
        flat.extend([0] * (768 - len(flat)))
        im.putpalette(flat)
        return im

    lut = np.array(pal, dtype=np.uint8)
    out = lut[np.clip(levels, 0, len(pal) - 1)]
    return Image.fromarray(out)


def make_collage_from_levels(levels, colors=None, style='poster',
                             dark_color=BLACK, gutter=14):
    """用单次算出的分层图瞬时拼接经典 2×2 星际牛仔四色分格海报（无损 P 模式 PNG）。"""
    if not colors or len(colors) < 4:
        colors = [
            (228, 108, 52),   # Spike 橙
            (224, 64, 160),   # Faye 品红
            (110, 154, 72),   # Jet 军绿
            (232, 200, 88),   # Ed 土黄
        ]
    h, w = levels.shape
    g = max(4, int(gutter))
    dk = tuple(int(np.clip(v, 0, 255)) for v in dark_color)
    out_h = h * 2 + g * 3
    out_w = w * 2 + g * 3
    canvas = np.zeros((out_h, out_w), dtype=np.uint8)

    pal_colors = [dk]
    positions = [(g, g), (g, g * 2 + w), (g * 2 + h, g), (g * 2 + h, g * 2 + w)]
    for idx, (y0, x0) in enumerate(positions):
        panel_pal = palette_for(colors[idx], style=style, dark_color=dark_color)
        base_idx = len(pal_colors)
        pal_colors.extend(panel_pal[1:])
        tile = np.zeros_like(levels, dtype=np.uint8)
        tile[levels == 1] = base_idx
        if style == 'cel' and len(panel_pal) > 2:
            tile[levels == 2] = base_idx + 1
        canvas[y0:y0 + h, x0:x0 + w] = tile

    im = Image.fromarray(canvas, mode='P')
    flat = []
    for rgb in pal_colors:
        flat.extend(rgb)
    flat.extend([0] * (768 - len(flat)))
    im.putpalette(flat)
    return im


def render(img, color=(228, 108, 52), style='poster',
           shadow_bias=0.0,
           cleanliness=0.52,
           local_detail=0.45,
           chroma_pop=0.35,
           vignette_fix=0.65,
           ink_strength=0.0,
           ink_width=1.9,
           invert=False,
           dark_color=BLACK,
           work_edge=800):
    """
    核心渲染函数（完全确定性、无噪点、矢量级光滑分界）。

    参数
    ----
      style         'poster'（纯双色界线）/ 'ink'（双色界线+干净漫画线）/
                    'spotlight'（黑底主体聚焦海报）/ 'cel'（三阶赛璐璐）
      shadow_bias   暗部偏移 [-0.35, +0.35]：增大→更黑/剪影更强，减小→更亮/色块更大
      cleanliness   画面纯净度 [0.0, 1.0]：越大越干净圆润，彻底消灭碎噪点
      local_detail  局部立体/五官建模 [0.0, 1.0]：保留暗部五官与层次
      chroma_pop    色彩分离增强 [0.0, 1.0]：让红花/橘猫等彩色主体从灰/暗背景跳出
      vignette_fix  背景去暗角 [0.0, 1.0]：消除蓝天/虚化渐变带来的假色带
      ink_strength  漫画补线强度 [0.0, 1.0]：0=完全靠双色分界勾勒轮廓
      ink_width     漫画补线粗细（标准分辨率下像素）[1.0, 4.0]
      invert        反相：交换主体与背景的亮暗归属（反相后补线仍保持黑色墨线）
      dark_color    暗部底色，默认纯黑 (0, 0, 0)
    """
    levels = compute_levels(
        img, style=style, shadow_bias=shadow_bias, cleanliness=cleanliness,
        local_detail=local_detail, chroma_pop=chroma_pop,
        vignette_fix=vignette_fix, ink_strength=ink_strength,
        ink_width=ink_width, invert=invert, work_edge=work_edge,
    )
    return colorize_levels(levels, color=color, style=style,
                           dark_color=dark_color, indexed=False)


def default_preset_name(style):
    presets = STYLE_PRESETS.get(style) or {}
    return next(iter(presets), '')


def resolve_params(style, preset=None, overrides=None):
    """合并风格预设与用户覆盖，保证 UI 与 CLI 行为完全一致。"""
    presets = STYLE_PRESETS.get(style) or {}
    pname = preset if preset in presets else default_preset_name(style)
    kw = dict(presets.get(pname, {}))
    if overrides:
        for k, v in overrides.items():
            if v is not None:
                kw[k] = v
    return kw
