#!/usr/bin/env python3
"""星际牛仔 1-bit / 3-tone 滤镜 —— 本地网页 UI 服务（v7 升级版）。

    python ui/server.py            # 启动并自动开浏览器
    python ui/server.py --port 9000 --no-open

特性：
  * 分层遮罩与上色彻底解耦：/api/render 返回无损索引色 PNG + 轻量分层掩码，
    前端换主色、拖取色器、改暗部底色实现 0ms 60fps 瞬时响应；
  * 后端 LRU 缓存分层结果，导出与 2×2 四格海报拼图 (/api/collage) 秒出；
  * 无损调色板模式 (mode='P') PNG 编码，导出体积缩小 5~10 倍且像素 100% 精确；
  * 零前端构建依赖，支持客户端 AbortController 取消旧渲染请求。
"""
import base64
import inspect
import io
import json
import os
import sys
import threading
import time
import uuid
import webbrowser
from collections import OrderedDict
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

FROZEN = bool(getattr(sys, 'frozen', False))

if FROZEN:
    APP_DIR = os.path.dirname(os.path.abspath(sys.executable))
    RES_DIR = getattr(sys, '_MEIPASS', None) or APP_DIR
else:
    APP_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    RES_DIR = APP_DIR
    if APP_DIR not in sys.path:
        sys.path.insert(0, APP_DIR)

ROOT = os.path.join(RES_DIR, 'ui')
PROJ = APP_DIR

import numpy as np                       # noqa: E402
from PIL import Image, ImageOps          # noqa: E402

import bebop_core                        # noqa: E402
import cowboy1bit as C                   # noqa: E402


def _pick_sample_dir():
    for d in (os.path.join(APP_DIR, 'sample'), os.path.join(RES_DIR, 'sample')):
        if os.path.isdir(d):
            return d
    return os.path.join(RES_DIR, 'sample')


SAMPLE_DIR = _pick_sample_dir()

_STORE = {}
_STORE_LOCK = threading.Lock()
STORE_MAX = 6
MAX_BODY_BYTES = 64 * 1024 * 1024        # 64 MB 上传上限防异常大包

# 分层掩码 LRU 缓存：同图同参数下换色/导出/拼四格无需重算
_LEVELS_CACHE = OrderedDict()
_CACHE_LOCK = threading.Lock()
LEVELS_CACHE_MAX = 14

FAVICON_SVG = (
    b'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32">'
    b'<rect width="32" height="32" rx="7" fill="#0d0d0f"/>'
    b'<path d="M5 5h11v11H5z" fill="#e46c34"/>'
    b'<path d="M16 16h11v11H16z" fill="#e040a0"/>'
    b'<path d="M16 5h11v11H16z" fill="#6e9a48" opacity=".9"/>'
    b'<path d="M5 16h11v11H5z" fill="#e8c858" opacity=".9"/>'
    b'<circle cx="16" cy="16" r="5" fill="#0d0d0f"/>'
    b'</svg>'
)


# ------------------------------------------------------------------ 工具

def _allowed_keys(func, extra=()):
    try:
        sig = inspect.signature(func)
    except (TypeError, ValueError):
        return None
    names = set(sig.parameters)
    if any(p.kind == p.VAR_KEYWORD for p in sig.parameters.values()):
        return None
    return names | set(extra)


def _fit(im, max_side):
    if not max_side or max(im.size) <= max_side:
        return im
    k = max_side / float(max(im.size))
    return im.resize((max(1, int(round(im.width * k))),
                      max(1, int(round(im.height * k)))), Image.LANCZOS)


def _png_bytes(im, compress_level=6):
    buf = io.BytesIO()
    im.save(buf, 'PNG', optimize=False, compress_level=compress_level)
    return buf.getvalue()


def _png_b64(im, compress_level=6):
    return base64.b64encode(_png_bytes(im, compress_level)).decode('ascii')


def _jpeg_b64(im, q=84):
    buf = io.BytesIO()
    im.convert('RGB').save(buf, 'JPEG', quality=q, subsampling=0)
    return base64.b64encode(buf.getvalue()).decode('ascii')


def _mask_png_b64(levels):
    """将 {0,1,2} 分层图压成极小无损灰度 PNG（0 / 128 / 255），供前端 0ms 本地换色。"""
    lut = np.array([0, 128, 255], dtype=np.uint8)
    m = Image.fromarray(lut[np.clip(levels, 0, 2)], mode='L')
    return _png_b64(m, compress_level=4)


def _store_put(im):
    key = uuid.uuid4().hex[:12]
    with _STORE_LOCK:
        while len(_STORE) >= STORE_MAX:
            old_key = next(iter(_STORE))
            _STORE.pop(old_key)
            with _CACHE_LOCK:
                for ck in [k for k in _LEVELS_CACHE if k[0] == old_key]:
                    _LEVELS_CACHE.pop(ck, None)
        _STORE[key] = im
    return key


def _store_get(key):
    with _STORE_LOCK:
        return _STORE.get(key)


def _norm_rgb(raw, default=(228, 108, 52)):
    if isinstance(raw, (list, tuple)) and len(raw) == 3:
        return tuple(int(np.clip(int(v), 0, 255)) for v in raw)
    return default


# ------------------------------------------------------------------ 渲染核心

def _parse_style(style, invert_flag=False):
    inv = bool(invert_flag)
    base = str(style or 'poster')
    if base.endswith('-reverse'):
        base = base[:-8]
        inv = not inv
    if base == 'line':
        base = 'ink'
    return base, inv


def _compute_levels_cached(img_id, im, style, preset, params, max_side, invert_flag=False):
    base_style, inv = _parse_style(style, invert_flag)
    if base_style not in bebop_core.CORE_STYLES:
        raise ValueError('unsupported style: ' + base_style)

    ok = _allowed_keys(bebop_core.compute_levels)
    clean = {k: v for k, v in (params or {}).items()
             if (ok is None or k in ok) and k not in ('img', 'style', 'invert')}
    resolved = bebop_core.resolve_params(base_style, preset=preset, overrides=clean)

    # 量化浮点键防止精度漂移破坏缓存命中
    key_items = tuple(sorted(
        (k, round(float(v), 4) if isinstance(v, (int, float)) else v)
        for k, v in resolved.items()
    ))
    ckey = (img_id, base_style, inv, int(max_side or 0), key_items)

    with _CACHE_LOCK:
        hit = _LEVELS_CACHE.get(ckey)
        if hit is not None:
            _LEVELS_CACHE.move_to_end(ckey)
            return hit, base_style, True

    im_fit = _fit(im, max_side)
    levels = bebop_core.compute_levels(im_fit, style=base_style, invert=inv, **resolved)
    with _CACHE_LOCK:
        _LEVELS_CACHE[ckey] = levels
        _LEVELS_CACHE.move_to_end(ckey)
        while len(_LEVELS_CACHE) > LEVELS_CACHE_MAX:
            _LEVELS_CACHE.popitem(last=False)
    return levels, base_style, False


def render_one(img_id, im, style, preset, color, dark_color, params, max_side,
               invert_flag=False, indexed=True):
    t0 = time.time()
    levels, base_style, cached = _compute_levels_cached(
        img_id, im, style, preset, params, max_side, invert_flag=invert_flag
    )
    out = bebop_core.colorize_levels(
        levels, color=color, style=base_style, dark_color=dark_color, indexed=indexed
    )
    dark_ratio = float((levels == 0).mean())
    ms = (time.time() - t0) * 1000.0
    return out, levels, dark_ratio, ms, cached


# ------------------------------------------------------------------ HTTP

class Handler(BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'

    def log_message(self, fmt, *a):
        pass

    def _send(self, code, body, ctype='application/json; charset=utf-8'):
        if isinstance(body, str):
            body = body.encode('utf-8')
        try:
            self.send_response(code)
            self.send_header('Content-Type', ctype)
            self.send_header('Content-Length', str(len(body)))
            self.send_header('Cache-Control', 'no-store')
            self.end_headers()
            self.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
            # 前端 AbortController 主动取消旧请求时静默退出
            pass

    def _json(self, obj, code=200):
        self._send(code, json.dumps(obj, ensure_ascii=False))

    def _file(self, name, ctype):
        path = os.path.join(ROOT, name)
        if not os.path.isfile(path):
            self._json({'error': 'not found: ' + name}, 404)
            return
        with open(path, 'rb') as f:
            self._send(200, f.read(), ctype)

    def _body(self):
        n = int(self.headers.get('Content-Length') or 0)
        if n > MAX_BODY_BYTES:
            raise ValueError('上传体积超过 64 MB 限制')
        return self.rfile.read(n) if n else b''

    # ---- GET
    def do_GET(self):
        p = self.path.split('?')[0]
        if p in ('/', '/index.html'):
            return self._file('index.html', 'text/html; charset=utf-8')
        if p == '/app.js':
            return self._file('app.js', 'application/javascript; charset=utf-8')
        if p == '/style.css':
            return self._file('style.css', 'text/css; charset=utf-8')
        if p == '/favicon.ico':
            return self._send(200, FAVICON_SVG, 'image/svg+xml')
        if p == '/api/presets':
            return self._json({'presets': bebop_core.STYLE_PRESETS})
        if p == '/api/samples':
            return self._samples()
        if p.startswith('/api/sample/'):
            return self._sample_file(p.rsplit('/', 1)[-1])
        if p.startswith('/api/thumb/'):
            return self._sample_thumb(p.rsplit('/', 1)[-1])
        return self._json({'error': 'not found'}, 404)

    def _safe_sample(self, name):
        from urllib.parse import unquote
        name = unquote(name)
        if os.sep in name or '/' in name or name.startswith('.'):
            return None
        path = os.path.join(SAMPLE_DIR, name)
        return path if os.path.isfile(path) else None

    def _sample_thumb(self, name):
        path = self._safe_sample(name)
        if not path:
            return self._json({'error': 'not found'}, 404)
        im = Image.open(path)
        im.draft('RGB', (320, 320))
        im = ImageOps.exif_transpose(im).convert('RGB')
        im.thumbnail((240, 240), Image.LANCZOS)
        buf = io.BytesIO()
        im.save(buf, 'JPEG', quality=82)
        self._send(200, buf.getvalue(), 'image/jpeg')

    def _samples(self):
        out = []
        if os.path.isdir(SAMPLE_DIR):
            for name in sorted(os.listdir(SAMPLE_DIR)):
                if name.lower().rsplit('.', 1)[-1] in ('jpg', 'jpeg', 'png',
                                                       'webp', 'bmp'):
                    out.append({'name': name,
                                'thumb': '/api/thumb/' + name,
                                'url': '/api/sample/' + name})
        return self._json({'samples': out})

    def _sample_file(self, name):
        path = self._safe_sample(name)
        if not path:
            return self._json({'error': 'not found'}, 404)
        with open(path, 'rb') as f:
            data = f.read()
        ext = name.lower().rsplit('.', 1)[-1]
        ctype = {'png': 'image/png', 'webp': 'image/webp',
                 'bmp': 'image/bmp'}.get(ext, 'image/jpeg')
        self._send(200, data, ctype)

    # ---- POST
    def do_POST(self):
        p = self.path.split('?')[0]
        try:
            if p == '/api/upload':
                return self._upload()
            if p == '/api/pick':
                return self._pick()
            if p == '/api/render':
                return self._render()
            if p == '/api/export':
                return self._export()
            if p == '/api/collage':
                return self._collage()
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
            return
        except Exception as e:                       # noqa: BLE001
            import traceback
            traceback.print_exc()
            return self._json({'error': '%s: %s' % (type(e).__name__, e)}, 500)
        return self._json({'error': 'not found'}, 404)

    def _upload(self):
        raw = self._body()
        if not raw:
            return self._json({'error': 'empty body'}, 400)
        im = Image.open(io.BytesIO(raw))
        im = ImageOps.exif_transpose(im).convert('RGB')
        key = _store_put(im)
        thumb = im.copy()
        thumb.thumbnail((1200, 1200), Image.LANCZOS)
        return self._json({
            'id': key,
            'w': im.width, 'h': im.height,
            'src': 'data:image/jpeg;base64,' + _jpeg_b64(thumb, 86),
        })

    def _payload(self):
        return json.loads(self._body().decode('utf-8') or '{}')

    def _resolve(self, data):
        img_id = data.get('id', '')
        im = _store_get(img_id)
        if im is None:
            raise ValueError('图片已失效，请重新上传')
        return img_id, im

    def _pick(self):
        d = self._payload()
        path = self._safe_sample(d.get('name', ''))
        if not path:
            return self._json({'error': '样片不存在'}, 404)
        im = ImageOps.exif_transpose(Image.open(path)).convert('RGB')
        key = _store_put(im)
        thumb = im.copy()
        thumb.thumbnail((1200, 1200), Image.LANCZOS)
        return self._json({
            'id': key, 'w': im.width, 'h': im.height,
            'src': 'data:image/jpeg;base64,' + _jpeg_b64(thumb, 86),
        })

    def _render(self):
        d = self._payload()
        img_id, im = self._resolve(d)
        color = _norm_rgb(d.get('color'), (228, 108, 52))
        dark_color = _norm_rgb(d.get('dark_color'), (0, 0, 0))
        out, levels, dark_ratio, ms, cached = render_one(
            img_id, im, d.get('style', 'poster'), d.get('preset', 'clean'),
            color, dark_color, d.get('params') or {},
            int(d.get('max_side') or 1000),
            invert_flag=bool(d.get('invert', False)),
            indexed=True,
        )
        return self._json({
            'src': 'data:image/png;base64,' + _png_b64(out, compress_level=6),
            'mask': 'data:image/png;base64,' + _mask_png_b64(levels),
            'ms': round(ms), 'w': out.width, 'h': out.height,
            'dark': round(dark_ratio, 4), 'cached': cached,
        })

    def _export(self):
        d = self._payload()
        img_id, im = self._resolve(d)
        color = _norm_rgb(d.get('color'), (228, 108, 52))
        dark_color = _norm_rgb(d.get('dark_color'), (0, 0, 0))
        out, _, _, _, _ = render_one(
            img_id, im, d.get('style', 'poster'), d.get('preset', 'clean'),
            color, dark_color, d.get('params') or {},
            int(d.get('max_side') or 0),
            invert_flag=bool(d.get('invert', False)),
            indexed=True,
        )
        return self._send(200, _png_bytes(out, compress_level=9), 'image/png')

    def _collage(self):
        """一键生成经典 2×2 星际牛仔四色分格海报（无损调色板 PNG）。"""
        d = self._payload()
        img_id, im = self._resolve(d)
        dark_color = _norm_rgb(d.get('dark_color'), (0, 0, 0))
        panel_side = int(d.get('panel_side') or 1000)
        levels, base_style, _ = _compute_levels_cached(
            img_id, im, d.get('style', 'poster'), d.get('preset', 'clean'),
            d.get('params') or {}, panel_side,
            invert_flag=bool(d.get('invert', False)),
        )
        raw_cols = d.get('colors')
        if isinstance(raw_cols, list) and len(raw_cols) >= 4:
            colors = [_norm_rgb(c) for c in raw_cols[:4]]
        else:
            # 以用户当前选中的主色领衔 + 其余三色经典星际牛仔组合
            cur = _norm_rgb(d.get('color'), (228, 108, 52))
            base4 = [(228, 108, 52), (224, 64, 160), (110, 154, 72), (232, 200, 88)]
            colors = [cur] + [c for c in base4 if c != cur]
            colors = colors[:4]
        gutter = max(8, int(round(max(levels.shape) * 0.016)))
        col_im = bebop_core.make_collage_from_levels(
            levels, colors=colors, style=base_style,
            dark_color=dark_color, gutter=gutter,
        )
        return self._send(200, _png_bytes(col_im, compress_level=9), 'image/png')


class Server(ThreadingHTTPServer):
    allow_reuse_address = False
    daemon_threads = True


def _port_busy(host, port):
    import socket
    s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    s.settimeout(0.25)
    try:
        return s.connect_ex((host, port)) == 0
    finally:
        s.close()


def _serve(host, port):
    last = None
    for p in range(port, port + 20):
        if _port_busy(host, p):
            last = 'port %d already in use' % p
            continue
        try:
            srv = Server((host, p), Handler)
        except OSError as e:
            last = e
            continue
        return srv, p
    raise OSError('从 %d 起连续 20 个端口都被占用: %s' % (port, last))


def main():
    import argparse
    try:
        sys.stdout.reconfigure(line_buffering=True)
    except Exception:
        pass
    ap = argparse.ArgumentParser(description='1-bit 滤镜网页 UI')
    ap.add_argument('--port', type=int, default=8765)
    ap.add_argument('--host', default='127.0.0.1')
    ap.add_argument('--no-open', action='store_true')
    a = ap.parse_args()

    try:
        srv, port = _serve(a.host, a.port)
    except OSError as e:
        print('启动失败: %s' % e)
        return 1

    url = 'http://%s:%d/' % (a.host, port)
    print('=' * 54)
    print('  星际牛仔 1-bit / 3-tone 滤镜  —  操作界面')
    print('=' * 54)
    print('  地址   ' + url)
    print('  样片   ' + SAMPLE_DIR)
    if port != a.port:
        print('  注意   你指定的 %d 端口被占用，已自动改用 %d' % (a.port, port))
    print()
    print('  关掉这个窗口（或按 Ctrl+C）就退出。')
    print('=' * 54)
    if not a.no_open:
        threading.Timer(0.6, lambda: webbrowser.open(url)).start()
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        print('\nbye')
    return 0


if __name__ == '__main__':
    sys.exit(main() or 0)
