#!/usr/bin/env python3
"""星际牛仔 1-bit 滤镜 —— 本地网页 UI。

    python ui/server.py            # 启动并自动开浏览器
    python ui/server.py --port 9000 --no-open

只依赖标准库 + 已有的 cowboy1bit / ink5，不引入任何前端构建步骤。
引擎留在 Python 侧（k-means 量化 + 轮廓描边在 JS 里重写没有意义），
浏览器只负责交互与显示。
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
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

FROZEN = bool(getattr(sys, 'frozen', False))     # 是不是 PyInstaller 打包后的 exe

if FROZEN:
    # exe 所在目录 = 用户看得见的目录（可以往里放自己的 sample/）
    APP_DIR = os.path.dirname(os.path.abspath(sys.executable))
    RES_DIR = getattr(sys, '_MEIPASS', None) or APP_DIR
else:
    APP_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    RES_DIR = APP_DIR
    if APP_DIR not in sys.path:
        sys.path.insert(0, APP_DIR)

ROOT = os.path.join(RES_DIR, 'ui')               # 前端静态文件
PROJ = APP_DIR

from PIL import Image, ImageOps          # noqa: E402

import cowboy1bit as C                   # noqa: E402
import ink5                              # noqa: E402

def _pick_sample_dir():
    # 用户可以在 exe 旁边建 sample/ 放自己的样片，优先用它；否则用打包进去的。
    for d in (os.path.join(APP_DIR, 'sample'), os.path.join(RES_DIR, 'sample')):
        if os.path.isdir(d):
            return d
    return os.path.join(RES_DIR, 'sample')


SAMPLE_DIR = _pick_sample_dir()

# 上传的图存在内存里，前端只传 id，避免每次调参都重传几 MB 的原图。
_STORE = {}
_STORE_LOCK = threading.Lock()
STORE_MAX = 6


# ------------------------------------------------------------------ 工具

def _allowed_keys(func, extra=()):
    """只允许函数真正接受的参数，前端多传一个键不会 500。"""
    try:
        sig = inspect.signature(func)
    except (TypeError, ValueError):
        return None
    names = set(sig.parameters)
    if any(p.kind == p.VAR_KEYWORD for p in sig.parameters.values()):
        return None                      # **kw 透传，不限制
    return names | set(extra)


def _fit(im, max_side):
    if not max_side:
        return im
    if max(im.size) <= max_side:
        return im
    k = max_side / max(im.size)
    return im.resize((max(1, int(round(im.width * k))),
                      max(1, int(round(im.height * k)))), Image.LANCZOS)


def _png_b64(im):
    buf = io.BytesIO()
    im.save(buf, 'PNG', optimize=False, compress_level=6)
    return base64.b64encode(buf.getvalue()).decode('ascii')


def _jpeg_b64(im, q=82):
    buf = io.BytesIO()
    im.convert('RGB').save(buf, 'JPEG', quality=q, subsampling=0)
    return base64.b64encode(buf.getvalue()).decode('ascii')


def _dark_ratio(im):
    import numpy as np
    a = np.asarray(im.convert('RGB'))
    return float((a.sum(2) == 0).mean())


def _store_put(im):
    key = uuid.uuid4().hex[:12]
    with _STORE_LOCK:
        while len(_STORE) >= STORE_MAX:
            _STORE.pop(next(iter(_STORE)))
        _STORE[key] = im
    return key


def _store_get(key):
    with _STORE_LOCK:
        return _STORE.get(key)


# ------------------------------------------------------------------ 渲染

def render_one(im, style, preset, color, params, max_side):
    im = _fit(im, max_side)
    kw = {}
    if style.startswith('line'):
        kw.update(ink5.PRESETS.get(preset) or ink5.PRESETS['line'])
    elif style.startswith('mass'):
        kw.update(C.MASS_PRESETS.get(preset) or {})

    # 白名单过滤：不同风格的参数名不一样，多余的键会让 render 抛 TypeError。
    target = ink5.render if style.startswith('line') else None
    if target is not None:
        ok = _allowed_keys(target)
        if ok is not None:
            params = {k: v for k, v in params.items() if k in ok}
    else:
        ok = _allowed_keys(C.apply_filter, extra=('invert',))
        if ok is not None:
            params = {k: v for k, v in params.items() if k in ok}
    kw.update(params)

    t0 = time.time()
    out = C.apply_filter(im, color=tuple(int(v) for v in color),
                         style=style, **kw)
    return out, (time.time() - t0) * 1000.0


# ------------------------------------------------------------------ HTTP

class Handler(BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'

    def log_message(self, fmt, *a):          # 静音默认访问日志
        pass

    # ---- 响应helper
    def _send(self, code, body, ctype='application/json; charset=utf-8'):
        if isinstance(body, str):
            body = body.encode('utf-8')
        self.send_response(code)
        self.send_header('Content-Type', ctype)
        self.send_header('Content-Length', str(len(body)))
        self.send_header('Cache-Control', 'no-store')
        self.end_headers()
        self.wfile.write(body)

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
        """样片缩略图。原图单张 13MB，12 张一起下会把浏览器拖死。"""
        path = self._safe_sample(name)
        if not path:
            return self._json({'error': 'not found'}, 404)
        im = Image.open(path)
        im.draft('RGB', (320, 320))          # JPEG 快速降采样，不解全图
        im = ImageOps.exif_transpose(im).convert('RGB')
        im.thumbnail((260, 260), Image.LANCZOS)
        buf = io.BytesIO()
        im.save(buf, 'JPEG', quality=80)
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
        im = _store_get(data.get('id', ''))
        if im is None:
            raise ValueError('图片已失效，请重新上传')
        return im

    def _pick(self):
        """从样片目录直接取图进内存。避免前端把 13MB 原图下载再上传一遍。"""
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
        im = self._resolve(d)
        out, ms = render_one(im, d.get('style', 'line'), d.get('preset', 'line'),
                             d.get('color', (228, 108, 52)),
                             d.get('params') or {},
                             int(d.get('max_side') or 1000))
        return self._json({
            'src': 'data:image/png;base64,' + _png_b64(out),
            'ms': round(ms), 'w': out.width, 'h': out.height,
            'dark': round(_dark_ratio(out), 4),
        })

    def _export(self):
        d = self._payload()
        im = self._resolve(d)
        out, ms = render_one(im, d.get('style', 'line'), d.get('preset', 'line'),
                             d.get('color', (228, 108, 52)),
                             d.get('params') or {},
                             int(d.get('max_side') or 0))
        buf = io.BytesIO()
        out.save(buf, 'PNG', compress_level=9)
        return self._send(200, buf.getvalue(), 'image/png')


class Server(ThreadingHTTPServer):
    """Windows 上 SO_REUSEADDR 允许两个进程绑同一个端口，于是 HTTPServer 默认的
    allow_reuse_address = 1 会让「端口已被占用」这件事静默通过：换端口逻辑永远
    不触发，用户机器上同时跑着几个实例，请求随机落到旧进程。必须关掉。"""
    allow_reuse_address = False
    daemon_threads = True


def _port_busy(host, port):
    """真去连一下：能连上就是有人占着。比信 bind 的返回值可靠。"""
    import socket
    s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    s.settimeout(0.25)
    try:
        return s.connect_ex((host, port)) == 0
    finally:
        s.close()


def _serve(host, port):
    """端口被占时自动往后找一个空位 —— 便携版最常撞的就是「开发用的 8765 还开着」。"""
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
    # 重定向到文件/管道时 stdout 是块缓冲，横幅会一直不刷出来；
    # 双击场景控制台是 tty 所以看不出来，但便携版被脚本调用时就一片空白。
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
    print('  星际牛仔 1-bit 滤镜  —  操作界面')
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
