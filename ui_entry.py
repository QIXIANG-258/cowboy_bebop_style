# -*- coding: utf-8 -*-
"""便携版 UI 入口：被打包成 exe 后双击即启动本地服务并打开浏览器。

开发时不打包也可以直接跑：
    python ui_entry.py            # 等同 python ui/server.py
    python ui_entry.py --port 9000 --no-open

和 `app_entry.py`（命令行/批量版）并列，两者共用同一套引擎。
"""
import os
import sys


def _boot_paths():
    """把 ui/ 目录和项目根目录塞进 sys.path，让 `import server` 与 `import bebop_core` 都能找到。

    打包后 PyInstaller 已经把模块编进 bundle，不需要也不应该再动 sys.path；
    但 `--onedir` 下如果用户把 exe 单独拷出来，路径判断会给出不存在的目录，
    所以这里只在非 frozen 模式下加路径。
    """
    if getattr(sys, 'frozen', False):
        return
    here = os.path.dirname(os.path.abspath(__file__))
    for d in (os.path.join(here, 'ui'), here):
        if d not in sys.path:
            sys.path.insert(0, d)


_boot_paths()

import server as ui_server            # noqa: E402


def main():
    return ui_server.main()


if __name__ == '__main__':
    sys.exit(main() or 0)
