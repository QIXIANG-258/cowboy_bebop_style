# -*- coding: utf-8 -*-
"""把大图缩成可安全读入的小 JPG（记忆教训：read_image 对 1-3MB 大图静默失败）。"""
import os
import sys
import glob
from PIL import Image

src = sys.argv[1]
dst = sys.argv[2] if len(sys.argv) > 2 else 'preview'
width = int(sys.argv[3]) if len(sys.argv) > 3 else 460
os.makedirs(dst, exist_ok=True)

paths = glob.glob(os.path.join(src, '*.png')) if os.path.isdir(src) else [src]
for i, p in enumerate(sorted(paths)):
    im = Image.open(p).convert('RGB')
    if im.width > width:
        k = width / im.width
        im = im.resize((width, max(1, int(im.height * k))), Image.LANCZOS)
    out = os.path.join(dst, 'p%02d.jpg' % i)
    im.save(out, quality=76, optimize=True)
    print('%s -> %s  %dx%d  %.0fKB'
          % (os.path.basename(p), out, im.width, im.height,
             os.path.getsize(out) / 1024.0))
