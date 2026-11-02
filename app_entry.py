# -*- coding: utf-8 -*-
"""便携版入口：把 CLI 打包成单个 exe，附带默认参数。

双击运行 = 把 exe 同目录（或 drag 进来的）图片批量转换到 out/ 下。
也支持正常命令行参数。
"""
import os
import sys
import glob

# PyInstaller 单文件模式下，脚本目录可能不是 cwd —— 用 exe 所在目录
if getattr(sys, 'frozen', False):
    BASE = os.path.dirname(sys.executable)
else:
    BASE = os.path.dirname(os.path.abspath(__file__))

sys.path.insert(0, BASE)


def main():
    argv = sys.argv[1:]
    if argv:
        import cowboy1bit
        cowboy1bit._cli()
        return

    # 双击模式：找同目录下的图片，批量转换
    files = []
    for e in ('*.jpg', '*.jpeg', '*.png', '*.JPG', '*.PNG'):
        files += glob.glob(os.path.join(BASE, e))
    files = sorted(set(files))
    if not files:
        print('把图片放在本程序同一目录下，或拖拽图片到本程序上。')
        print('命令行用法: cowboy1bit.exe in.jpg out.png --style line --color spike')
        try:
            input('按回车退出...')
        except EOFError:
            pass
        return

    import cowboy1bit
    import ink5
    from PIL import Image, ImageOps

    outdir = os.path.join(BASE, 'out')
    os.makedirs(outdir, exist_ok=True)
    for p in files:
        try:
            im = ImageOps.exif_transpose(Image.open(p)).convert('RGB')
            if max(im.size) > 2400:
                k = 2400.0 / max(im.size)
                im = im.resize((int(im.width * k), int(im.height * k)),
                               Image.LANCZOS)
            out = cowboy1bit.apply_filter(im, color=cowboy1bit.PRESETS['spike'],
                                          style='line', **ink5.PRESETS['line'])
            dst = os.path.join(outdir, os.path.splitext(os.path.basename(p))[0]
                               + '.png')
            out.save(dst)
            print('OK  %s -> %s' % (os.path.basename(p), dst))
        except Exception as ex:
            print('ERR %s: %s' % (os.path.basename(p), ex))
    print('\n完成，输出在: %s' % outdir)
    try:
        input('按回车退出...')
    except EOFError:
        pass


if __name__ == '__main__':
    main()
