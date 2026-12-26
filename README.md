# cowboy_bebop_style

把照片变成干净、锐利的《星际牛仔》（Cowboy Bebop）风格 **1-bit 双色海报**（以及可选的 **3-tone 赛璐璐分格**）。

[![在线免装工坊](https://img.shields.io/badge/在线工坊-bebop.qxtime.dev-E46C34)](https://bebop.qxtime.dev/) · `v7` · Apache-2.0 · 纯本地运行零上传

> **免安装直接体验**：打开 [**https://bebop.qxtime.dev/**](https://bebop.qxtime.dev/) —— 将同源 v7 核心管线完整移植到纯浏览器 **Web Worker**，照片全程在你的浏览器本地实时计算、**零上传**，支持 0ms 专色套印换色、原寸无损导出与 2×2 四色海报拼图。

![效果墙](examples/wall.png)

## 快速开始

- **方式 A · 浏览器即开即用**：直接访问 [https://bebop.qxtime.dev/](https://bebop.qxtime.dev/)（免装 Python，离线纯前端 Web Worker 运算）
- **方式 B · 本地 Python 桌面界面 / 4K 批处理**：

```bash
pip install -r requirements.txt

# 启动本地网页界面（推荐）
python ui/server.py            # 浏览器自动打开 http://127.0.0.1:8765/
# Windows 也可以直接双击 ui/启动界面.bat

# 命令行单图 / 批量处理
python cowboy1bit.py sample/water_tower_01.jpg out.png --style poster --color spike
python cowboy1bit.py sample/birds_01.jpg out.png --style spotlight --color #e46c34
python cowboy1bit.py sample/cat_wall_01.jpg out.png --style ink --color 2060a8 --shadow 0.04
python cowboy1bit.py --batch sample --outdir out --style poster --color spike
```

---

## 一、核心视觉原理（v7 重写版）

对三张《星际牛仔》参考海报的重新复盘见 [docs/reference_analysis.md](docs/reference_analysis.md)。相比早期基于“灰度 k-means 等高线 + 强制 50% 黑占比”的 v6 路线，v7 核心引擎（`bebop_core.py`）围绕两点彻底重写：

1. **消灭脏噪点**：在 CIE Lab 空间执行快速彩色引导 **Rolling Guidance 抽象**（He & Sun 2015），先抹除地砖颗粒、花瓣碎点、背景虚化等高频杂讯，再沿真实物体色边精准回吸附；随后做**双极性去孤岛/去针孔 + 均值曲率流（SDF）平滑**，并用双三次升采样连续场后硬切 `0.5`——4K 导出同样是矢量般圆润的无锯齿曲线。
2. **双色分界本身就是轮廓（Notan）**：抛弃把蓝天暗角切成同心圆靶子的灰度等高线，通过**无光晕边缘加权去暗角 + 局部立体建模 + Lab 色度分离**，让黑与纯色的平滑分界直接构成轮廓；需要补线时，仅在抽象后的 Lab 图像上用 **Di Zenzo 彩色梯度 + 滞后双阈值 + 跨度剪枝**提取真正连贯的长结构边。
3. **100% 确定性与跨分辨率一致**：无随机 k-means，同图连跑像素差异为 `0`；固定标准工作尺度并做连续场升采样，实测 1000px 预览与 2000px 导出的像素一致率达 **99.4% ~ 99.9%**，2000px 单图耗时约 **280 ~ 520 ms**。

---

## 二、四种核心风格与预设

![四风格对照](examples/presets.png)

| 风格 (`--style`) | 色数 | 适用场景与特点 | 可用预设 (`--preset`) |
|---|---|---|---|
| `poster`（默认） | 严格 2 色 | **双色界线**：零额外描线，完全靠黑与纯色的平滑分界勾勒轮廓 | `clean` / `bold` / `vivid` / `contrast` |
| `ink` | 严格 2 色 | **硬边漫线**：双色界线 + 稀疏连贯的彩色边界漫画线，建筑/人像/猫皆稳 | `classic` / `fine` / `bold` |
| `spotlight` | 严格 2 色 | **主体压黑**：浅景深与暗角天空专用（飞鸟、花丛、特写），虚化背景压成纯黑 | `bebop` / `pure` / `drama` |
| `cel` | 严格 3 色 | **三阶赛璐璐**：墨黑 + 深主色 + 亮高光三色平涂，复刻星际牛仔分格质感 | `anime` / `clean` / `vivid` |

> 兼容保留：`--style line` 自动映射到新版 `ink`，`--style mass` 映射到 `poster`（`bold` 预设）；另保留 `flat` / `bands` / `panels` / `subject`。

### 常用参数对照

| 参数（CLI / UI） | 范围 | 作用 |
|---|---|---|
| `--shadow` / 暗部偏移 | `-0.35 ~ +0.35` | 负值多纯色、正值更黑（单调严格递增） |
| `--clean` / 画面纯净度 | `0.0 ~ 1.0` | 越高越干净圆润，彻底压掉碎斑与颗粒 |
| `--local-detail` / 五官与立体 | `0.0 ~ 1.0` | 在暗部/高光反差大时保留五官与结构层次 |
| `--chroma-pop` / 色彩分离 | `0.0 ~ 1.0` | 让红花、橘猫等高彩主体从灰/暗背景跳出（黑白照自动 0 介入） |
| `--vignette-fix` / 背景去暗角 | `0.0 ~ 1.0` | 抹平天空暗角与渐变，防止天空出现假色带 |
| `--ink-strength` / 漫画补线 | `0.0 ~ 1.0` | `0` 为纯双色分界，调高增加长结构漫画线 |
| `--ink-width` / 补线粗细 | `1.0 ~ 4.0` | 距离场圆滑笔触宽度 |
| `--invert` / 反相 | 开关 | 在描线前翻转亮暗归属，反相后补线仍保持黑色墨线 |

### 配色预设（`--color`）

内置：`spike` `#e46c34`（橙）、`faye` `#e040a0`（品红）、`jet` `#6e9a48`（军绿）、`ed` `#e8c858`（土黄）、`vicious` `#b02838`（暗红）、`blue` `#2060a8`（深夜蓝）、`teal` `#2fa8a0`（青）、`paper` `#ece2cd`（米白）。

同样支持直接传入十六进制（`#e46c34`、`e46c34`、`#f80`）或 RGB（`228,108,52`）。

---

## 三、在线免装工坊（`site/`）与本地网页界面（`ui/`）

仓库同时提供两套界面，共用同一套 v7 核心数学管线：

- **在线纯前端工坊（[`site/`](site/) → [https://bebop.qxtime.dev/](https://bebop.qxtime.dev/)）**：
  - 将 `bebop_core.py` 完整移植为纯 JavaScript 引擎（`site/js/bebop-engine.js` + `bebop.worker.js`），零服务器、零上传，四风格与 Python 版像素一致率达 **97.2%–99.8%**；
  - 支持 0ms 专色换色、纸本 / 暗房双主题切换、拖拽对比与 2×2 四色海报导出，经 `wrangler.jsonc` 托管于 Cloudflare Workers Builds。
- **本地 Python 暗房界面（[`ui/`](ui/)，详见 [ui/README.md](ui/README.md)）**：
  - **0ms 实时换色**：后端解耦分层掩码与调色板着色，点击色块、输入 `#hex`、拖取色器或切换暗部底色全部在浏览器端即时重绘，不触发后端重算。
  - **一屏零滚动布局**：单行横向样片带 + 2×2 风格网格 + 8 列色块一排，全部常用参数同屏可见。
  - **暗房检视体验**：滚轮缩放 / 拖拽平移 / 双击 1:1、深灰/棋盘格/浅灰三种画布衬底（防纯黑海报融边）、全区域点击/拖拽对比、按住 `Space` 临时看原图。
  - **高效导出**：默认输出无损索引色 PNG（体积缩小 5~10 倍，像素 100% 精确）、可选导出尺寸、一键复制图片到剪贴板，以及一键生成 **2×2 星际牛仔四色分格海报**（`examples/collage.png`）。

![新版 Web UI 主界面](docs/screenshot.jpg)

![对比视图](docs/split.jpg)

---

## 四、目录结构

```text
cowboy_bebop_style/
├── bebop_core.py          # 核心引擎（Lab Rolling Guidance / Notan SDF / 彩色边缘补线 / 四格拼图）
├── cowboy1bit.py          # 统一 API 门面与 CLI 命令行入口
├── app_entry.py           # CLI 便携版 PyInstaller 打包入口
├── ui_entry.py            # Web UI 便携版 PyInstaller 打包入口
├── requirements.txt       # Python 依赖清单
├── scripts/
│   ├── verify.py          # 全量自动化验证（色数 / 确定性 / 像素级分辨率不变性 / 单调性 / 索引色 / 拼图）
│   └── make_examples.py   # 一键重生成 examples/ 成品、四风格对照、海报墙与四格拼图
├── wrangler.jsonc         # Cloudflare Workers 静态工坊部署配置（bebop.qxtime.dev）
├── site/                  # 纯浏览器在线工坊（https://bebop.qxtime.dev/，零上传）
│   ├── index.html         # 丝网印工坊主页面（纸本 / 暗房双主题）
│   ├── 404.html / _headers / robots.txt / sitemap.xml / manifest.webmanifest
│   ├── css/style.css      # Blue Note × Saul Bass 丝网印视觉样式
│   ├── js/bebop-engine.js # v7 算法纯 JS 完整移植版（与 Python 版像素一致率 97.2%–99.8%）
│   ├── js/bebop.worker.js # Web Worker 后台计算线程（零卡顿主线程）
│   ├── js/app.js / init.js # 交互控制、0ms 专色重绘与 2×2 拼图导出
│   └── samples/           # 在线工坊内置轻量 WebP 样片
├── ui/
│   ├── server.py          # 本地 HTTP 服务（分层缓存 / 索引色 PNG / /api/collage / /favicon.ico）
│   ├── index.html         # 操作界面页面
│   ├── style.css          # 暗房界面样式
│   ├── app.js             # 0ms 实时换色、缩放平移、快捷键与导出逻辑
│   ├── probe.js           # 68 项无头浏览器真实像素与几何验收探针
│   ├── shot.js            # 界面截图工具
│   ├── 启动界面.bat        # Windows 双击启动脚本（GBK 编码）
│   └── README.md          # Web UI 架构、快捷键、打包命令与探针文档
├── docs/
│   ├── reference_analysis.md  # 参考海报视觉结构分析与算法演进记录
│   ├── screenshot.jpg     # Web UI 主界面截图
│   └── split.jpg          # Web UI 对比视图截图
├── sample/                # 9 张演示样片（无 EXIF）
├── examples/              # 成品示例（wall.png / presets.png / collage.png 与 9 张单图）
└── LICENSE                # Apache-2.0
```

---

## 五、自动化验证

```bash
# 核心引擎验证（色数、0 像素随机漂移、1k/2k 像素一致率、单调性、反相、CLI 色彩解析、索引色与四格拼图）
python scripts/verify.py

# Web UI 68 项浏览器实测探针（需先启动 python ui/server.py）
node ui/probe.js
```

---

## 六、素材与许可

代码以 **Apache License 2.0** 发布，见 [LICENSE](LICENSE)。

`sample/` 与 `examples/` 里的照片是作者本人拍摄的摄影作品，**仅用于演示滤镜效果**，不包含在 Apache 2.0 授权范围内，请勿转载或商用。

《星际牛仔》（Cowboy Bebop）及其视觉设计版权归原作者与版权方所有。本项目是对该视觉风格的独立技术实现，与版权方无关联，也不包含任何原作素材。
