# 操作界面（本地网页 · v7）

给 `bebop_core` / `cowboy1bit` 引擎配套的本地暗房操作界面：拖图、调参、0ms 实时换色、缩放检视、全区域对比、一键复制剪贴板与导出 2×2 四格海报。

> 如果不想安装 Python 环境，可直接访问同源纯前端 Web Worker 在线版：[**https://bebop.qxtime.dev/**](https://bebop.qxtime.dev/)（源码见仓库根目录 `site/`，同样全程本地计算、零上传）。

## 启动

双击 **`ui/启动界面.bat`**，浏览器会自动打开 `http://127.0.0.1:8765/`。

或者命令行启动：

```bash
python ui/server.py              # 自动开浏览器
python ui/server.py --port 9000  # 指定端口（若被占用自动顺延）
python ui/server.py --no-open    # 仅起服务，不自动打开浏览器
```

运行依赖仅需 Python 3.8+ 与 `requirements.txt` 中的三个包（`pillow` / `numpy` / `opencv-python-headless`），**无需 Node，无前端构建步骤**。

---

## 核心功能与快捷键

### 界面功能

- **零滚动侧栏**：顶部载入卡片 + 单行横向样片带（支持滚轮横滚）+ 2×2 风格网格 + 8 列色块一排，常规 1080p 屏幕下全部滑杆一屏可见。
- **4 种风格与预设同步**：`双色界线 (poster)`、`硬边漫线 (ink)`、`主体压黑 (spotlight)`、`三阶赛璐璐 (cel)`；切换预设时从 `/api/presets` 同步真实参数，滑杆数值与渲染完全一致。
- **0ms 实时换色**：后端 `/api/render` 同时返回无损索引色 PNG 与轻量分层掩码；点击色块、手动输入 `#hex`、拖动取色器或切换暗部底色（纯黑 / 墨夜蓝 / 炭墨黑 / 复古暗棕）全部在前端 Canvas 即时重绘，不触发后端重算。
- **暗房画布**：支持滚轮缩放 / 拖拽平移 / 双击 1:1 检视；画布外围带微妙画框，支持深灰 / 棋盘格 / 浅灰三档衬底，纯黑底海报不再融边。
- **全区域对比**：对比视图下点击或拖拽画布任意位置即可移动分隔线，带「原图 / 结果」角标。
- **高效导出**：全部输出无损调色板模式（`mode='P'`）PNG（体积缩小 5~10 倍），支持原尺寸 / 2400px / 1600px 三档尺寸、智能文件名、一键复制图片到剪贴板，以及一键导出 **2×2 星际牛仔四色分格海报**（`/api/collage`）。
- **整页拖放与轻提示**：拖文件进窗口任意位置弹出拖放蒙层；支持 `Ctrl+V` 剪贴板粘贴图片；所有反馈走非阻塞 Toast。

### 快捷键一览

| 快捷键 | 动作 |
|---|---|
| 按住 `Space` | 临时预览原图，松开自动恢复结果 |
| `1` / `2` / `3` | 切换「结果 / 对比 / 原图」视图 |
| `+` / `-` / `0` | 放大 / 缩小 / 复位适应画布 |
| `I` | 切换反相（反相后补线仍保持黑色墨线） |
| `R` | 恢复当前预设默认值 |
| `←` / `→` | 上一张 / 下一张样片 |
| `Ctrl+S` | 导出无损 PNG |
| `Ctrl+V` | 从剪贴板粘贴图片 |

---

## 架构与接口

核心计算（Lab Rolling Guidance、Notan 场、SDF 平滑、彩色边缘补线）留在 Python 侧，通过 `ThreadingHTTPServer` 暴露极简本地 API；前端通过 `AbortController` 自动取消拖滑杆产生的过期请求，并缓存分层掩码实现 0ms 本地换色：

| 接口 | 说明 |
|---|---|
| `GET /` `/app.js` `/style.css` `/favicon.ico` | 静态前端与内联 SVG 图标 |
| `GET /api/presets` | 下发 `bebop_core.STYLE_PRESETS` 真理源 |
| `GET /api/samples` `/api/thumb/<name>` | 列出样片并按需生成轻量 JPEG 缩略图 |
| `POST /api/upload` | 接收图片二进制（上限 64 MB），返回句柄与预览原图 |
| `POST /api/pick` | 服务端直读样片进内存（避免浏览器搬运大图） |
| `POST /api/render` | 返回无损索引色 PNG + 分层掩码 `mask` + 耗时与黑占比（带 LRU 缓存） |
| `POST /api/export` | 返回指定分辨率的无损索引色 PNG 二进制 |
| `POST /api/collage` | 基于单次分层结果拼出 2×2 四色分格海报 PNG |

---

## 便携版打包（免装 Python）

入口为项目根目录的 `ui_entry.py`（与命令行版 `app_entry.py` 并列）。本机 PyInstaller `--onefile` 易在系统 Temp 解压 `_MEI` 失败，统一使用 `--onedir`（整文件夹拷贝交付）：

```bash
python -m PyInstaller --noconfirm --onedir --name cowboy1bit-ui --paths "ui" ^
  --add-data "ui/index.html;ui" --add-data "ui/app.js;ui" --add-data "ui/style.css;ui" ^
  --add-data "sample;sample" ^
  --hidden-import=bebop_core --hidden-import=server ^
  --exclude-module=matplotlib --exclude-module=scipy --exclude-module=pandas ^
  --exclude-module=tkinter ui_entry.py
```

在 exe 同目录建一个 `sample/` 文件夹放入自己的图片，`_pick_sample_dir()` 会自动优先加载它，无该目录时回退内置样片。

---

## 自动化验收（68 项 CDP 探针）

```bash
# 先在另一终端运行 python ui/server.py --no-open
node ui/probe.js        # 退出码 0=全过 / 1=断言失败 / 2=探针自身异常
node ui/shot.js 8       # 截取指定样片索引的真实界面图
```

[probe.js](probe.js) 驱动无头 Edge 做真实点击、拖拽、键盘事件、像素采样与接口字节校验，共 **68 项断言**，核心覆盖：

- 样片缩略图全部真实加载（`naturalWidth > 0`），`/favicon.ico` 返回 200
- 首图渲染严格 2 色；向右拖动「暗部偏移」滑杆黑占比严格单调增大
- **0ms 实时换色**：切换色块后真实像素变色且 `/api/render` 请求计数不变；手动输入 `#hex` 与切换暗部底色均实时生效
- **预设同步**：切到 `bold` 后纯净度滑杆真实同步到 `0.75`
- **四风格色数**：`poster` / `ink` / `spotlight` 严格 2 色，`cel` 严格 3 色
- **对比同步**：竖图分隔线误差 ≤3px、截图像素突变列与分隔线重合、切回结果视图后对比层几何宽度为 0
- **反相真翻转**：576 点网格全量验证归属翻转且维持 2 色
- **缩放 / 衬底 / Space 快捷键**：放大复位、棋盘格切换、按住 `Space` 切原图与松开恢复
- **真实文件上传与侧栏卡片**：`DOM.setFileInputFiles` 走完整上传链路，侧栏正确切换为「导入」卡片
- **导出与四格海报**：`/api/export`（2 色无损索引色 PNG）与 `/api/collage`（2×2 尺寸、严格 5 色 PNG）均核验 PNG magic 头与真实像素色数
- 全程 0 失败网络请求、0 未捕获 JS 异常

---

## 工程避坑备忘

1. **`启动界面.bat` 必须为 GBK + CRLF**：cmd.exe 按系统代码页解析批处理，UTF-8 中文会在解析期直接损坏；修改时请用 Python 指定 `encoding='gbk', newline='\r\n'` 写入。
2. **Windows 端口占用检测**：`ThreadingHTTPServer` 默认 `allow_reuse_address = True` 在 Windows 上允许双进程绑同一端口，必须在子类显式设 `allow_reuse_address = False` 并在 `bind` 前用 `connect_ex` 主动探测。
3. **`[hidden]` 兜底**：凡写了 `display:flex` 的容器会覆盖浏览器默认 `[hidden]` 规则，必须保留 `[hidden]{display:none !important}`。
4. **对比层同参照系**：`#imgSrc`、`#imgOut` 与 `#divider` 必须共住在按原图宽高比计算的 `.cmp-box` 内，才能保证竖图拖动不错位。
5. **标准输出行缓冲**：重定向日志或便携版被脚本拉起时需 `sys.stdout.reconfigure(line_buffering=True)`，避免启动横幅卡在块缓冲区。
