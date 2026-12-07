# B站本地实时字幕（Whisper）

给**本身没有字幕**的 B 站视频生成实时字幕：本机把整段音频下载下来，用 faster-whisper 转写成带时间轴的文字并缓存；播放时按播放进度把当前这句盖在播放器上。

和常见的「B 站字幕助手」区别：那些是**读取 B 站已经上传的字幕**（CC / AI 字幕），视频没有字幕就是空白。这个项目是**本地 ASR 现场生成**，视频有没有字幕都能用；代价是首次打开要等十几秒到几分钟（取决于视频长度和模型），之后走缓存。

![扩展菜单](docs/popup.png)

## 特性

- **本地转写，不上传音频**：只下音轨（m4a，不转码），faster-whisper 在本机 GPU/CPU 上跑。
- **点按钮才转写**：总开关只负责"允许使用"；每个视频页右上角有一个「▶ 本地字幕」按钮，点了才入队，逛到别的视频不会误加任务。
- **不用手动开服务**：点按钮时扩展通过 Native Messaging 自动拉起后端，空闲一段时间自动退出。
- **全程无黑窗**：native host 是一个 GUI 子系统的 `host.exe`（安装时用系统自带 csc 编译），服务用 `pythonw.exe` 启动，不会闪 cmd 窗口。
- **不会重复拉起**：native host 用命名互斥锁串行化，后台还有在途请求去重，服务端再用端口占用兜底，多开标签页也只会有一个服务实例。
- **播放同步**：字幕贴着 `<video>` 元素定位（不依赖 B 站播放器 class），全屏、稍后再看、合集页都能用。
- **边转边看**：转写过程中就能显示已经转好的段落。
- **缓存管理**：菜单里分页列出本地缓存，可单条删除、可清空，可按天数自动过期（默认 7 天）。
- **不重复转写**：同一个视频/分P 命中缓存直接秒出；关掉页面不取消任务，让它转完进缓存。
- **可调外观**：字号、垂直位置、背景三档。

## 工作原理

```
扩展图标（popup）= 总开关 + 字幕设置 + 缓存管理
   │
   ├─ OFF：不发请求、不插节点，页面上无事发生
   │
   └─ ON：
      内容脚本(content.js)
        │ ① 取 bvid / 分P（/video/BV... 或 /list/...?bvid=BV...）
        ▼
      后台(background.js)  ──② HTTP──▶  127.0.0.1:8765
        │                                ▲
        │ 没有在跑？                      │
        └─③ Native Messaging ──▶ native-host/host.py
                                    └─ 拉起 server.py（detached，无窗口）
      本地服务(server/server.py)
        ├─ yt-dlp 只下音频
        ├─ faster-whisper 转写（GPU，边转边出）
        ├─ 写 server/cache/<bvid>_p<N>.json
        └─ HTTP API：prepare/status/subs/cancel/cache/settings/shutdown
      内容脚本 ④ 按 video.currentTime 二分查找当前段落 → 贴到播放器上
```

- 服务只监听 `127.0.0.1`，不对外网开放；音频和文字都不离开本机（除了向 B 站下载音轨）。
- **不需要 ffmpeg**：faster-whisper 用 PyAV 直接解 m4a。
- 服务空闲到 `exit_after_idle_minutes`（默认 5 分钟）自己退出；下次扩展再把它拉起来。

## 安装

### 0. 环境要求

| 依赖 | 说明 |
|---|---|
| Python 3.10+ | 需要能 `import faster_whisper`（本项目在 `whisper-venv` 里装好，见 `tools/download-model.py` 注释） |
| faster-whisper | `pip install faster-whisper`；GPU 需要 `nvidia-cublas-cu12` / `nvidia-cudnn-cu12`（`server.py` 会自动把这些 DLL 目录加进 PATH） |
| 模型 | `Systran/faster-whisper-small / medium / large-v3` 任意一款，用 `tools/download-model.py` 下 |
| yt-dlp | 在 PATH 里即可 |
| Edge / Chrome | 88+，支持 Manifest V3 |

### 1. 一键准备（推荐）

```bat
setup.bat
```

它会依次：找（或创建）带 faster-whisper 的 Python → 缺模型就下载（默认 small，走 hf-mirror）→ 写 `server/config.json` → 编译并注册 native host。

常用参数：

```bat
setup.bat -Model medium          :: 用更准的模型（约 1.5GB）
setup.bat -PythonPath "C:\...\python.exe"
setup.bat -SkipModel             :: 已有模型目录，只做环境与注册
setup.bat -NoNativeHost          :: 只准备环境（之后手动开 start-server.bat）
```

### 2. 加载扩展

1. `edge://extensions`（或 `chrome://extensions`）→ 打开 **开发人员模式**
2. **加载解压缩的扩展** → 选仓库里的 `extension` 目录
3. 记下扩展 ID：应当固定为 `gaolppahglpffklopbcmopmkilnekcjj`（manifest 里写死了公钥）

> 必须点按钮加载；现代 Chrome/Edge 不支持拖文件夹安装，Chrome 137+ 也禁用了命令行的 `--load-extension`。

### 3. 装 Native Messaging Host（可选，一键准备已包含）

```
native-host\install.bat
```

它会：找到你装了 faster-whisper 的 python（可用 `-PythonPath` 指定）→ 写 `native-host\python-path.txt` → **用 csc 编译出无控制台的 `host.exe`** → 生成 `native-host\com.bili.livecaption.json` → 在 `HKCU` 下给 Chrome / Edge / Chromium 注册 host。

> 如果系统里没有 `csc.exe`（极少数精简版 Windows），会退回 `host.bat`，那时启动服务可能会闪一下 cmd 窗口。

**为什么需要它**：浏览器扩展没有权限直接启动本地进程，Native Messaging 是唯一正规通道。装好之后，扩展按需自动启动后端，空闲自动退出。不装也能用，只是每次要自己开 `start-server.bat`。

### 4. 从旧版本升级

早期版本没有固定扩展 ID、也不带 native host，升级时：

1. `edge://extensions` 里**移除**旧的「B站本地实时字幕」
2. 重新加载 `extension` 目录
3. 跑一次 `setup.bat`（或 `native-host\install.bat`）

## 分发给别人

三种方式，按对方的技术水平选：

| 方式 | 适合谁 | 步骤 |
|---|---|---|
| **发 GitHub Release 包**（推荐） | 会用电脑就行 | 对方下载 `bili-live-caption-vX.zip` → 解压 → 双击 `setup.bat` → 按提示加载 `extension` |
| **发仓库链接** | 有开发环境 | `git clone` 或下载 ZIP → `setup.bat` → 加载扩展 |
| **整目录拷贝**（含模型） | 对方没网 / 网络差 | 把整个目录（含 `models\`、`venv\`）拷过去 → 跑一次 `native-host\install.bat`（路径变了要重注册） |

对方需要知道的三件事：

1. **不需要 B 站账号**（除非视频是会员/充电专属，那种要在 `server/config.json` 里设 `cookies_from_browser`）。
2. **首次会等一会儿**：没缓存时按视频长度转写，373 秒的视频用 medium 约 40~50 秒。
3. **模型可以自己换**：`setup.bat -Model medium` / `large-v3`，或改 `server/config.json` 的 `model`。

## 使用

点工具栏图标打开菜单：

| 区域 | 作用 |
|---|---|
| 第一行 | **总开关**：`已关闭` ↔ `开启中`。开启只是"允许使用"——视频页会出现入口按钮，点按钮才开始转写 |
| 字幕设置 | 字号（80%~160%）、位置（距底部 5%~25%）、背景（无 / 半透明 / 深色），改完立即生效 |
| 本地缓存 | 分页列表（每页 6 条）、单条删除、一键清空；「保留 N 天」可改，默认 7 天，保存时立刻清理过期项 |
| 底部 | 服务状态（运行中 / 已停止、模型是否已加载、正在转写几个任务、空闲秒数，每 1.5 秒自动刷新）+ 手动「启动服务 / 停止服务」 |

打开开关后，**不会自动转写任何视频**：每个视频页右上角会出现一个「▶ 本地字幕」小按钮，点它才把这个视频加入转写队列。点过之后，本次会话里切回来会直接恢复（命中缓存就秒出）。

点按钮后，右上角变成进度胶囊：

```
本地字幕：启动本地服务… → 本地字幕：下载音频 62% → 本地字幕：转写中 37%（56 段）
→ 绿色「本地字幕已就绪 · 117 段」
```

- **转写中就能看**：已转好的段落先显示，播放到未转的部分暂时没有。
- 快捷键 `Alt+Shift+S` 也能开关总开关（不依赖菜单）。
- 关闭开关会撤掉字幕并**取消**当前视频正在跑的任务（排队作废、转写中的在当前段边界停，不写缓存）。

### 缓存管理

- 位置：`server/cache/<bvid>_p<N>.json`；菜单里能看到标题、分P、时长、段数、写入时间、文件大小。
- 删除某条 = 下次看这个视频重新转写；清空 = 全部重来。
- 保留天数存在 `server/settings.json`，服务启动时、每小时一次、以及保存设置时都会清理过期缓存。
- **换模型后旧缓存自动失效**（服务比对 json 里的 `model` / `language`）。

### 服务生命周期

| 时机 | 行为 |
|---|---|
| 点视频右上角「本地字幕」/ 菜单里「启动服务」 | 后台探活，没在跑就经 native host 拉起 |
| 转写中 | 一直跑，直到任务结束（关页面/切走**不会**取消，保证转完进缓存） |
| 空闲 10 分钟（默认） | 卸载模型，释放约 2 GB 显存 |
| 空闲 5 分钟（默认） | 整个服务退出，扩展下次需要时再拉起 |
| 主动关总开关 | 取消当前任务，UI 立即清理 |

## 资源占用（实测，medium / cuda / RTX 4060 Laptop）

| 状态 | 内存 | 显存 | CPU |
|---|---|---|---|
| 服务在跑但没转过（刚被拉起） | ~25 MB | 0 | 近似 0 |
| 转过一条视频后（模型常驻） | ~195 MB | +约 2.0 GB（总 2733 MiB） | 空闲≈0 |
| 空闲 10 分钟（模型已卸载） | ~600 MB（CUDA 上下文） | 回落到基线（约 700 MB） | 0 |
| 空闲 5 分钟（服务已退出） | 0 | 0 | 0 |

> CUDA 上下文那 ~600 MB 只有进程退出才能还回去，所以默认空闲 5 分钟直接退服务。

## 配置

`server/config.json`（从 `server/config.example.json` 复制，不入库）：

| 字段 | 默认 | 说明 |
|---|---|---|
| `port` | 8765 | 改端口要同步改 `extension/background.js` 的 `BASE` 和 `native-host/host.py` 的 `PORT` |
| `model` | `E:\Software\models\whisper-medium` | 模型目录（换成你自己的路径） |
| `device` / `compute_type` | `cuda` / `float16` | 没 N 卡就改 `cpu` / `int8` |
| `language` | `zh` | 中文视频固定 zh，别用 auto |
| `beam_size` | 5 | 3 更快、5 更准 |
| `vad_filter` | false | 开 VAD 可跳过长静音，但个别视频会被滤成空字幕 |
| `initial_prompt` | `以下是普通话的句子。` | 提示中文输出与标点 |
| `simplified_chinese` | true | whisper 中文输出常夹繁体，默认用 `zhconv` 统一转简体（需要 `pip install zhconv`，setup 会装） |
| `cookies_from_browser` | 空 | 会员/充电/地区限制视频填 `edge` 或 `chrome` |
| `keep_audio` | false | true 则把音频留到 `cache/<key>/` |
| `preheat` | false | 启动就加载模型（立刻占约 2 GB 显存）；默认首次转写才加载 |
| `idle_unload_minutes` | 10 | 空闲多久卸载模型；`0` = 永不卸载 |
| `exit_after_idle_minutes` | 5 | 空闲多久服务退出；`0` = 不退出 |

`server/settings.json` 由菜单维护：`{"retention_days": 7}`。

## 模型

用 `tools/download-model.py` 下载（默认走 hf-mirror）：

```powershell
python tools\download-model.py --repo Systran/faster-whisper-medium --dest E:\Software\models\whisper-medium
```

| 模型 | 体积 | 373 秒音频耗时（4060） | 中文效果 |
|---|---|---|---|
| small | 0.5 GB | 12~15 秒 | 能读懂，术语常错 |
| medium（推荐） | 1.5 GB | 42 秒 | 术语正确率明显提升 |
| large-v3 | 3.1 GB | 57 秒 | 最准，断句最自然 |

改 `server/config.json` 的 `model` 后重启服务（或让它在菜单里「停止服务」再启动）。

## 本机实测

| 项目 | 结果 |
|---|---|
| 下载 373 秒视频音轨 | 约 3 秒 / 3.8 MB（只下音轨，不转码） |
| 转写 373 秒音频（medium，cuda） | 42 秒，RTF≈0.11 |
| 首次打开到字幕就绪 | 约 50 秒；进程刚启动的第一次多约 8 秒 |
| 二次打开同一视频 | <1 秒（读缓存） |
| 2 小时 28 分课程视频 | 2979 段，缓存 282 KB |
| 段落粒度 | 平均 2~4 秒/段，长段按标点切到 ≤24 字 / ≤6.5 秒 |

## 常见问题

| 现象 | 处理 |
|---|---|
| 启动服务时闪 cmd 黑窗 | 正常版本不会：install 会编译 `host.exe`（GUI 子系统）+ 用 `pythonw.exe` 起服务。若仍闪窗，看 install 输出是否「编译 host.exe 失败」，多半是没有 `csc.exe`，退回 `host.bat` 了 |
| 同时冒出好几个服务进程 | 已做三层保护：native host 命名互斥锁、后台 ensure 在途去重（15 秒 TTL）、服务端端口占用直接退出。若仍看到多个 `pythonw`，注意那是 **venv 的 redirector + 真实解释器** 两个进程，属于一个服务实例 |
| 菜单里显示「服务：已停止」 | 点「启动服务」；若提示找不到 native host，说明没跑 `native-host\install.bat` |
| 点开关后页面没动静 | 页面是在装/重载扩展之前打开的：点一次开关会自动补注入；不行再 F5 |
| 提示「本地服务启动失败」 | 看 `native-host/host.log` 和服务窗口日志；多半是 python 路径或 faster-whisper 没装好 |
| `cublas64_12.dll is not found` | venv 里的 nvidia DLL 没被找到；用 `install.bat` / `start-server.bat` 启动，别手工换 python |
| 字幕慢半句 / 串行 | whisper 段落边界误差；调小 `server.py` 里 `split_segment(...)` 的 `max_dur` / `max_chars` |
| 播放到某段没字幕 | 该段还没转完，或 `vad_filter` 把静音滤掉了 |
| 会员/充电视频失败 | `config.json` 里设 `cookies_from_browser: "edge"`（该浏览器需已登录 B 站） |
| 番剧页不生效 | 目前只支持 `/video/` 和 `/list/`，番剧用 ep/ss 号，还没接 |

## 已知限制

- 只显示当前一句，没有侧边逐字稿、逐字高亮、翻译、说话人分离。
- 首次必须整段下载+转写；超长视频（2 小时）medium 约 15 分钟，期间可以先看已转部分。
- 只处理点播视频，直播不在范围。
- 不判断视频是否本来就有字幕：开着开关时所有视频都会本地再转一遍。

## 目录结构

```
.
├─ setup.bat / setup.ps1     一键准备（Python 环境 / 模型 / 注册 native host）
├─ extension/                MV3 扩展（加载这一层）
│  ├─ manifest.json          权限、popup、content script、固定公钥
│  ├─ background.js          HTTP 代理、native 拉起服务、徽章、补注入
│  ├─ content.js             bvid 解析、进度、字幕同步、外观设置
│  ├─ popup.html/css/js      菜单：开关 / 字幕设置 / 缓存
│  ├─ caption.css            字幕样式（可被 popup 设置覆盖）
│  └─ icons/
├─ server/
│  ├─ server.py              下载 + 转写 + 缓存 + HTTP API + 过期清理
│  ├─ config.example.json    配置样例
│  └─ cache/                 缓存（git 忽略）
├─ native-host/
│  ├─ host.cs                无控制台 host 源码（install 时编译成 host.exe）
│  ├─ host.exe               编译产物（git 忽略）
│  ├─ host.py                备用实现（host.exe 编译失败时才用到）
│  ├─ host.bat               备用入口（纯 ASCII）
│  ├─ install.ps1/.bat       一次性注册 + 编译
├─ tools/
│  ├─ download-model.py      下载 faster-whisper 模型
│  └─ cdp-popup.mjs          开发用：CDP 打开 popup 抓文本/截图
├─ start-server.bat          手动启动后端（调试/没有 native host 时用）
└─ docs/popup.png
```

## 开发备注

- 改完扩展代码：`edge://extensions` 点「刷新」；改 `manifest.json` 的 content script 匹配时记得刷新已有标签页。
- 只测后端：双击 `start-server.bat`，然后 `http://127.0.0.1:8765/health`。
- 抓 popup 渲染结果：
  ```powershell
  node tools/cdp-popup.mjs 9333 "chrome-extension://gaolppahglpffklopbcmopmkilnekcjj/popup.html" docs/popup.png 5000
  ```
- `.bat` 里只写 ASCII：cmd 按 GBK 解析 UTF-8 文件会串行报错。

## License

[MIT](LICENSE)
