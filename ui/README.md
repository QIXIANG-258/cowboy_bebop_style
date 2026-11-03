# 操作界面（本地网页）

给 `cowboy1bit` 引擎套了一层图形界面：拖图进来、拖滑杆、换纯色，实时看结果。

## 启动

双击 **`ui/启动界面.bat`**，浏览器会自动打开 `http://127.0.0.1:8765/`。

或者手动：

```bash
python ui/server.py              # 自动开浏览器
python ui/server.py --port 9000  # 换端口
python ui/server.py --no-open    # 不开浏览器
```

依赖只有 Python 3.8+ 和 `pillow / numpy / opencv-python-headless`（引擎本来就要），
**不需要 Node，也没有前端构建步骤**。

## 界面能做什么

- **拖图 / 点击选图 / Ctrl+V 粘贴**，或直接点左侧样片缩略图
- **4 种风格**：区域轮廓（推荐）、双尺度墨块、主体上色、明暗二值
- **7~8 个滑杆**随风格变化，改完自动重算（预览固定 1000px 长边，约 0.5~1 秒）
- **8 个纯色预设** + 任意取色器
- **反相开关**：交换「上色」与「留黑」两侧。亮背景、逆光剪影图常常要打开它
  （猫图正相是黑猫剪影+橙背景，反相就变成橙猫+黑背景，两种都能用）
- **对比视图**：拖动中间分隔线左右看原图/结果
- **导出原尺寸**：预览是缩小的，导出走完整分辨率

## 为什么引擎留在 Python 侧

量化、轮廓描边、二分反解这些都在 Python 里，浏览器只负责交互和显示。
把引擎搬到 JS 里重写一遍没有收益 —— 反而会出现两套实现、结果对不上。

所以架构是：**本地 HTTP 服务 + 静态前端**，`/api/render` 收参数返回 PNG 的 base64。

## 九个踩过的坑

1. **样片原图单张十几 MB**。十几张缩略图一起下 ≈ 150MB，浏览器根本加载不出来
   （探针实测 `0/12 张加载成功`）。现在服务端用 `Image.draft()` 快速降采样出
   260px 缩略图（10KB），点选时也是服务端直接读文件进内存，不让浏览器搬原图。

2. **`.bat` 必须是 GBK**。cmd.exe 按当前代码页解析批处理文件，UTF-8 的中文会在
   解析阶段就崩成「`'?·' 不是内部或外部命令`」，`chcp 65001` 写在文件里也救不回来
   （那行自己也可能已被误读）。所以 `启动界面.bat` 是按 GBK 落盘的，
   改它请用 Python 写，不要用编辑器存成 UTF-8。

3. **`[hidden]` 被 `display:flex` 覆盖**。对比层写了 `.cmp{display:flex}`，
   于是切回「结果」视图时 `hidden` 属性失效 —— 分隔线手柄还浮在图上。
   加一条 `[hidden]{display:none !important}` 兜住。

4. **反相不能只翻转黑占比**。`line-reverse` 是在铺色二分之后交换两侧，
   所以 `dark ≈ 1 - dark`；但黑占比接近 50% 时前后只差 1.4%（49.3% → 50.7%），
   拿它当验收判据会因为容差比差值还宽而**假过**。见下面「判据自己也会错」。

5. **侧栏不跟着变**。`applyImage()` 只更新 `state` 和画布，从不碰 `#drop`，
   于是载入任何图（上传或点样片）之后，侧栏还是「拖入图片 / 点击选择」的
   空态虚线框 —— 图明明进去了，用户看不出来有没有成功。修法是加 `syncDrop()`，
   显示缩略图 + 文件名 + 「导入 / 样片」角标。注意 `loadFile` / `loadSample`
   必须**先**设 `state.custom` **再**调 `applyImage`，顺序反了角标会读到旧值。

6. **分隔线和 clip 用的不是同一个参照系**。`clip-path: inset(0 0 0 N%)` 的
   百分比相对**图片自己的盒子**，而 `.divider{left:N%}` 相对**整个画布**。
   图片 `object-fit:contain` 一居中，竖图时图片盒子只有画布的一半宽
   （实测 523 vs 1086），两个百分比立刻错开（用户截图里差 80px）。
   修法是给图片和分隔线套一个**按原图宽高比算出来的 `.cmp-box`**，
   两者住进同一个盒子，百分比天然同参照系；拖拽的坐标换算也必须量这个盒子，
   按画布算分隔线会追不上鼠标。

7. **打包后 `import server` 找不到**。`server.py` 在 `ui/` 子目录里，
   不在 PyInstaller 的模块搜索路径上，`--hidden-import=server` 单独写是没用的：
   exe 一启动就 `ModuleNotFoundError: No module named 'server'` +
   `[PYI-42232:ERROR] Failed to execute script 'ui_entry'`。
   必须同时加 `--paths "ui"`。另外 `--onefile` 在本机直接起不来
   （`Could not create temporary directory!`），只能 `--onedir`，
   交付时整个文件夹一起给。

8. **端口回退在 Windows 上是假的**。`HTTPServer` 默认
   `allow_reuse_address = 1`，而 Windows 的 `SO_REUSEADDR` 语义允许
   **两个进程绑同一个端口**（不是 Linux 的 TIME_WAIT 复用）——
   于是 `ThreadingHTTPServer((host, p))` 在端口已被占用时照样 bind 成功，
   我写的「连续试 20 个端口」逻辑一次都不会触发。实测 8765 上同时挂着
   3 个进程，请求随机落到旧的那个（改了代码看不到效果，或结果时好时坏）。
   修法两件：子类里 `allow_reuse_address = False`；bind 之前先
   `connect_ex` 探一下，能连上就直接跳过这个端口。
   改完实测：第一个实例占 8765，第二个自动落到 8766。

9. **启动横幅在重定向时消失**。`sys.stdout` 重定向到文件/管道时是块缓冲，
   那 300 字节横幅一直躺在缓冲区里，脚本调用便携版就一片空白（双击时是 tty
   所以看不出来）。加 `sys.stdout.reconfigure(line_buffering=True)` 兜住。

## 便携版（不用装 Python）

`release/cowboy1bit-ui/` 是打包好的免安装版本：双击 `cowboy1bit-ui.exe`
就能用，Python / numpy / OpenCV / Pillow 全部打在里面，约 181MB。

打包命令（`--paths "ui"` 不能省，见上面第 7 条）：

```bash
python -m PyInstaller --noconfirm --onedir --name cowboy1bit-ui --paths "ui" \
  --add-data "ui/index.html;ui" --add-data "ui/app.js;ui" --add-data "ui/style.css;ui" \
  --add-data "sample;sample" \
  --hidden-import=ink5 --hidden-import=ink4 --hidden-import=ink2 --hidden-import=ink3 \
  --hidden-import=server \
  --exclude-module=matplotlib --exclude-module=scipy --exclude-module=pandas \
  --exclude-module=tkinter ui_entry.py
```

入口是项目根目录的 `ui_entry.py`（和命令行版的 `app_entry.py` 并列）。

打包后 `__file__` 会指到 `_internal/` 里，所以 `server.py` 的路径逻辑分两种：

- frozen：`APP_DIR = dirname(sys.executable)`（用户看得见的目录）、
  `RES_DIR = sys._MEIPASS`（打包资源）
- 源码：`APP_DIR = RES_DIR = 项目根`

样片目录 `_pick_sample_dir()` **优先 `APP_DIR/sample`**，没有才用内置的。
这样用户在 exe 旁边建个 `sample/` 就能换成自己的图 —— 实测放一张
`我的猫.jpg` 进去，`/api/samples` 就只列出它，中文名走 URL 编码正常取到缩略图。

## 验收

```bash
node ui/probe.js        # 需要先启动服务
node ui/shot.js 8       # 截图（参数是样片索引）
```

用 CDP 驱动无头 Edge 跑 **52 项断言**，全部靠 DOM / 几何 / 真实像素判定，不靠截图：

- 样片缩略图**全部真实加载**（`naturalWidth > 0`，防空壳 img）
- 点样片 → 出图，且**输出恰好 2 色**（用 canvas 读真实像素统计）
- 拖滑杆 → 黑占比真的变了（49.3% → 62.8%），不是只改了个数字
- 换颜色 → 输出里真的出现那个色号，且仍是 2 色
- 切风格 → 每种风格都出得了图
- 对比层拖动 → 分隔线真的移动、clip-path 跟着变
- **分隔线落在图片盒子里的位置 = clip 的百分比**（竖图误差 ≤2px，
  并同时算出「若按画布算会错开多少 px」，确保这个判据在旧实现上真的会红）
- **画面真正变化的列与分隔线重合**（截图像素级核对，不只看 CSS 值）
- **导入后侧栏换成当前图片卡片**：缩略图真实加载、显示文件名、角标为「导入」
- **切回结果视图 → 对比层几何宽度为 0**（专治上面第 3 个坑）
- **反相 → 576 个采样点里至少 20% 归属翻转**（专治下面这个假过）
- 真实上传路径（`DOM.setFileInputFiles` 塞真文件）→ 按原尺寸渲染
- 导出 → PNG magic 头正确、原尺寸、2 色

退出码：`0` 全过 / `1` 有断言失败 / `2` 探针自身崩了。

### 判据自己也会错（最花时间的一类）

写探针时踩的三个坑，全都表现为「看着是绿的，其实没验到」：

1. **等图不能只等 `src` 存在**：上一张图还在 DOM 里，同样满足
   「`src` 是 dataURL 且 `naturalWidth > 0`」→ 立刻通过、拿到旧图
   （实测把 480px 的测试图误报成 1000px）。要等**新图自己的尺寸**。

2. **别用「等 busy 落下去」代替「等结果变了」**：重算有 110ms 去抖，
   去抖期间 `busy` 还是 `false`，等于什么都没等。判据要落在产品信号上
   （黑占比文字、像素色号）。

3. **反相用黑占比判会假过**：容差 0.03 比实际差值 0.014 还宽，
   初始值一上来就满足条件，`waitFor` 立刻返回旧值 ——
   报告写「49.3% → 49.3%（期望 50.7%）」却显示 OK。
   换成逐点采样后，故意把反相逻辑改坏（payload 永远用原 style），
   探针报 `34/576 个采样点变了` 并 FAIL；恢复后 542/576 通过。
   **判据要自己做过破坏性验证，否则绿灯没有意义。**

4. **`Runtime.evaluate` 的表达式包装**：一律包 `return (...)` 会让语句块
   （含 `const`）报 `Unexpected token 'const'`，得按首关键字分流。

5. **判据不能挂在新加的结构上**。同步判据的第一版量的是 `#cmpBox` 包围盒 ——
   可这个盒子是修复版才有的。拿修复前的代码一跑就
   `TypeError: Cannot read properties of null (reading 'getBoundingClientRect')`，
   探针直接崩，等于这条判据**从没测过那个旧 bug**。改成量 `#imgOut` 自己的
   包围盒（clip 的百分比本来就相对它），新旧代码都能跑：旧代码 5 条 FAIL、
   退出码 1；修复后 52 条全绿。**判据要能在坏代码上跑出红，才算验收。**

