# Session Summary by Hermes

把**本次 osu! 的游玩成绩**汇总成一块小面板：每次结算（results screen）出现时把这一把记下来，
实时累计 **总 pp / 游玩次数 / 平均 ACC / 最佳一把**，其余（最近游玩列表、打图时长、时段、
累计分数、MISS、等级分布、状态胶囊）都在 tosu 面板里一键开。

数据全部来自 tosu 自带的 v2 websocket + Settings API，无外部依赖、无 npm 包、不联网。

```
+80.9PP                      ← 主数值：总 pp（可换成 最高pp / 次数 / 平均ACC / 时长）
6 PLAYS · 95.95% ACC         ← 统计行
BEST +23.2PP · Camellia - …  ← 最佳一把
```

## 安装 / 使用

1. 整个文件夹放进 `tosu/static/`（已经放好了就是现在这个位置）。
2. 打开 tosu 面板（`http://127.0.0.1:24050`）→ Counters 里能看到 **Session Summary**，
   点 Settings 调显示项；点 Open 可以直接在浏览器里预览。
3. **游戏内叠加**：按 `Ctrl + Shift + I` 打开 in-game overlay 编辑器 → 添加 overlay → 选这个 counter，
   拖到顺手的位置（默认 320×92，按需缩放）。
4. **OBS**：浏览器源 → `http://127.0.0.1:24050/Session%20Summary%20by%20Hermes/`，
   勾选「关闭时关闭源」不需要，宽高按面板实际大小设；想要常驻就把「显示时机」改成 `Always`。

> counter 页面必须经由 tosu 的地址打开（`window.COUNTER_PATH` 是 tosu 注入的，
> Settings API 靠它匹配设置值），不要用 `file://` 直接打开。

## 记录到文件夹（sessions/）

counter 是网页，写不了磁盘文件，所以配了一个常驻小服务（Python 标准库，无第三方依赖）：

```
tools/session-recorder.py    监听 http://127.0.0.1:8788
        ↑ 首个有效帧后确认进程身份；结算/字段补全直接推送，定时同步不依赖绘制循环
sessions/
  2026-09-24 19-14-16.json   ← 同一 osu! 进程运行一份权威档案，多页面幂等合并
  index.json                 各节概要（新的在前）
  recorder.log               运行日志
  cleaned/history.json       旧记录的去重副本与来源映射，原始文件不删除
```

- **分场依据是真实进程身份**：Win32 PID + 进程创建时间，而不是网页启动时间、45 秒断档或 `session.playTime`。
  客户端先读 `GET /run`；身份未确认时只缓存，不把上一场成绩写进当前场。
- 文件内容：`osuStartedAt`（osu! 启动时间）、`counterStartedAt`、`endedAt`（osu! 退出后自动补上）、
  `playCount`、`attempts`、`playMs`/`playSeconds`、`ppTotal`、`accAvg`、`scoreTotal`、`missTotal`、
  `grades`、`best`，以及每把的原始明细 `plays[]`。
- **开机自启**（当前用户的启动项，不需要管理员权限，无窗口）：
  ```
  reg query "HKCU\Software\Microsoft\Windows\CurrentVersion\Run" /v SessionSummaryRecorder
  ```
  不想要了：
  ```
  reg delete "HKCU\Software\Microsoft\Windows\CurrentVersion\Run" /v SessionSummaryRecorder /f
  # 去任务管理器只结束命令行含 tools/session-recorder.py 的那个进程，不要结束全部 Python。
  ```
- 手动起停：`pythonw tools/session-recorder.py`；自检：`python tools/session-recorder.py --once`；
  健康检查：`curl http://127.0.0.1:8788/health`。
- **服务没在跑时继续本地采集**：不会根据断档误清空。已确认 runId 的待发送数据保存在独立 localStorage outbox，
  网络/HTTP 错误后独立重试，只有收到成功写入确认才移出队列。身份始终未知的旧记录不冒险归到新进程。
  把「记录服务地址」留空 = 只用本地缓存；此时无法获得权威进程身份，不能保证自动识别游戏重开。
- 网页启动后先读取 tosu 保存的记录地址，再开始发送。改地址后，新地址从切换时起接收新记录，待发记录保留原地址，切回时继续重试。
  旧版队列没有地址字段，只会在使用默认地址 `http://127.0.0.1:8788` 时重试。
- 服务对同场成绩做集合合并，旧快照不删除已保存成绩；晚到 pp/scoreId 会补全，结束时间不会被残留 POST 撤销。
  多页面时长按已确认的游玩时间区间求并集，不加总每个页面的时长。归档不再限制 200 把。
- 手动清空和按小时分节只重置面板统计，不删除当前进程的完整磁盘档案。
- 文件就在 counter 目录里，tosu 跑着时可以直接浏览：
  `http://127.0.0.1:24050/Session%20Summary%20by%20Hermes/sessions/`
- **旧版开销参考**（下表是 1.0 的历史实测，不代表 2.0 修复版当前性能）：

  | 项目 | 实测 |
  | --- | --- |
  | 内存 | 25 MB 工作集（Python 解释器基线），不随运行时长增长 |
  | CPU（空闲、没有记录在进行） | 20 秒内 0.0000 s（只 sleep，不枚举进程） |
  | CPU（有记录在进行） | 每 5 s 枚举一次进程、每次 ~5 ms → 约 0.11% 单核 |
  | 每把结算的写盘 | 8~9 ms、1~7 KB；HTTP 往返 18 ms |
  | 网络 | 只绑 `127.0.0.1:8788`，不出网、不对局域网开放 |

  想更省可以把 `IDLE_INTERVAL_S` / `WATCH_INTERVAL_S` 调大（代价是 osu! 退出后的 `endedAt` 会更晚补上）。

## 统计口径

| 概念 | 定义 |
| --- | --- |
| 一次「游玩」 | osu! 结算界面出现的一把，数值取自 tosu v2 的 `resultsScreen`（含失败/退出的结算屏） |
| 一次「会话」 | 从 counter 开始观察算起，记录存在 localStorage，刷新页面 / 重开 tosu 都不丢。**重新打开 osu! 会自动开新的一节**（默认开，见下） |
| osu! 重开自动重置 | 本机记录服务返回的 PID + 创建时间发生变化，且收到属于新进程的有效帧后才切换。断网/重连/长时间无帧本身不清空；游戏关着时保留上一场统计 |
| 打图时长 `PLAYED` | 只累计相邻有效数据帧确认的 `play` / `watching` / `multiplayerplay` 且未暂停区间；超过 1 秒的未知断档不补算，rAF 不推测时长。多页面重叠区间只算一次；精确显示到秒 |
| 时段 `SESSION` | 第一把到最近一把的本地钟点与跨度 |
| 自动分节 | 「自动分节（小时）」> 0 时，距上一把超过 N 小时 → 下一把自动开新的一节（开了「osu! 重开时重新统计」后一般用不到） |
| 清空 | 面板里勾选「清空本次统计」重置显示统计，不删除完整磁盘档案（清空后取消勾选，方便下次再勾）；首次同步已保存的勾选值不会重复清空 |

只记「走到结算界面」的游玩：中途放弃/重开不会算进次数（但会算进开了「进入打图次数」后的 `TRIES`）。
`pp` 取结算界面的 `resultsScreen.pp.current`，可能暂时为 0 并随后补全。这里的总 pp 是记录中单把 pp 的合计，不是账号 pp 增长。

## 显示项（默认值）

| 设置 | 默认 | 说明 |
| --- | --- | --- |
| 顶部标题 | 空 | 主数值上方的小字 |
| 主数值口径 | `TotalPP` | TotalPP / BestPP / Plays / AvgAcc / PlayTime |
| 统计行 | 开 | 次数 · 平均ACC（已经在主数值里显示的那项不重复）；**宽度不够时自动丢掉末尾项**，不会被省略号截成半截 |
| 最佳一把 | 开 | `BEST +18.4PP · 谱面`；一次 pp 都没有时改为按分数。窄窗口下先丢艺术家名（`BEST +203.6PP · Tenshi Kourin [Empyrean]`） |
| 累计打图时长 | 关 | `PLAYED 2m 06s`（精确到秒） |
| 本次时段 | 关 | `SESSION 21:10 → 22:03 · 53m`；窄窗口下先丢跨度、再丢 `SESSION` 前缀 |
| 累计分数 / 累计 MISS / 等级分布 / 进入打图次数 | 关 | `SCORE …` / `MISS …` / `SS×1 · S×4` / `TRIES` |
| 最近游玩列表 | 关 | 倒序最多 10 行（谱面 / 等级 / ACC / pp） |
| 状态提示胶囊 | 关 | 未连接 tosu / 等待 osu! 数据 |
| 显示时机 | `Play+Results` | 打图与结算时显示；`Always` 常驻；另有 `Play only` / `Results only` |
| osu! 重开时重新统计 | **开** | 重新打开 osu! 自动清零；关掉就变成一直累计（配合自动分节/手动清空） |
| 记录服务地址 | `http://127.0.0.1:8788` | 落盘服务（见上一节）；留空 = 只用 localStorage |
| 外观 | 34px 纯白 + Soft 泛光 | 字号 / 文字色 / 强调色 / 字体 / 泛光(Off·Soft·Strong) / 背景不透明度 |

外观默认跟参考插件 AccuracyPP 对齐：Roboto Mono + Montserrat、纯白泛光、右对齐堆叠、
隐藏时 opacity 0 + 下沉 15px。

> **窗口尺寸**：叠加窗口比内容矮的话，下面几行会被直接裁掉（webview 不会滚动）。
> 高度 ≈ 主数值 37px + 每行副信息 21px + 行间隙 3px + 内边距 4px：
> 默认三行（主数值 + 统计行 + 最佳一把）刚好 92px；开到 7 行（再开时长 / 时段 / 等级分布）需要 ~185px。
> 宽度 320 时最佳一把与时段行会自动降级显示，想看到完整谱面名可以拉到 460~520 宽。

## 数据来源（tosu v2）

```
/websocket/v2   + applyFilters:  # 白名单，只订阅用到的字段
  state.name            → resultScreen 判定（含 result 的都能命中）
  game.paused           → 暂停时不算打图时长
  resultsScreen.*       → 每把的 分数/ACC/pp/等级/mods/hits/谱面
  beatmap.{checksum,artist,title,version,stats} → 谱面标签与去重
/websocket/commands     + getSettings:<COUNTER_PATH>  → 面板设置热更新
```

去重覆盖整份记录集合，不仅检查上一把：优先 `scoreId`，使用 checksum/createdAt/玩家/mode/mods 等身份桥接晚到字段；
缺少时间和 ID 时使用明确的谱面/成绩组合身份。不同已知 scoreId 不合并，取消了跨谱面的「同分同 ACC 12 秒」抑制。
重看已记录成绩不会增加次数，pp/ID/等级等晚到内容会更新已有条目；完整档案与最多 10 行的最近展示列表相互独立。

旧记录整理输出 `sessions/cleaned/history.json`：43 条不同已保存成绩、每条成绩的全部来源映射。
原来的 35 个 JSON 保留，不应直接累加各文件统计。旧版时长存在断流与重叠问题，整理文件不伪造精确总时长或尝试数。

## 本地开发 / 验证（不用开 osu!）

```bash
# 语法检查（ESM）
cp main.js /tmp/a.mjs && node --check /tmp/a.mjs        # js/*.js、dev/*.js 同理

# settings.json ↔ js/settings.js 一致性（字段名/类型/默认值）
node dev/check-settings.mjs

# 基础逻辑、完整记录、进程身份、应用保存与隔离 HTTP 回归
node dev/test-session.mjs
node --test dev/test-session-regression.mjs dev/test-app-recording.mjs dev/test-integration-regression.mjs dev/test-recorder-client.mjs
python -B dev/test-recorder.py
python -B dev/test-recorder-extra.py

# 真实 Chrome + 原生产 JS + 隔离 HTTP/磁盘集成（仅游戏帧和进程切换是 fixture）
# 需要本机 Chrome；不会启动 tosu，也不会向生产 8788 写测试成绩
python -B dev/test-browser.py

# 可视化预览：任意静态服务器起在本目录
python -m http.server 8099
#   http://127.0.0.1:8099/dev/preview.html?plays=6&opts=recent,span,score,misses,grades,badge&recent=5

# 同步到 tosu 插件目录（只覆盖代码/资源，绝不触碰 sessions/；支持 -WhatIf / -IncludeDev / -Prune / -RestartRecorder）
.\dev\sync-to-tosu.ps1 -WhatIf
.\dev\sync-to-tosu.ps1
```

`dev/preview.html` 的参数（假 socket，脚本推送数据，跑完停在 `end` 指定的状态）：

| 参数 | 说明 |
| --- | --- |
| `plays=6` | 模拟游玩几把 |
| `step=900` | 每把「打图阶段」的毫秒数 |
| `end=results` | 跑完后停在 `results` / `play` / `menu` |
| `visibility=Always` | 显示时机（默认 Always 方便截图） |
| `main=TotalPP` | 主数值口径 |
| `opts=recent,span,score,misses,grades,attempts,playtime,badge,label` | 打开对应显示项 |
| `recent=5` | 最近游玩列表行数（同时打开列表） |
| `offline=1` / `noframes=1` | 模拟「tosu 没连上」/「tosu 连上了但 osu! 没开」，用来看状态胶囊 |
| `ppscale=10` | 把假数据的 pp 放大 N 倍（用来验证三位数 pp 的列宽/排版） |
| `playms=126000` | 预置「累计打图时长」（用来看 `2m 06s` 这类分钟级排版） |
| `op=0.35`、`font=34`、`glow=Soft`、`color=#ffffff` | 外观 |

截图核对（真实视口，避免 Chrome `--window-size` 与布局视口不一致导致误判裁切）：

```bash
chrome --headless=new --remote-debugging-port=9222 --user-data-dir=<临时目录> about:blank
node <skill>/scripts/cdp-shot.mjs 9222 "http://127.0.0.1:8099/dev/preview.html?plays=6&end=results" \
     320 250 shot.png 9000 "" "#session"
```

## 文件

```
metadata.txt         counter 元信息（名称/分辨率/usecase）
settings.json        tosu 面板表单定义（字段名必须与 js/settings.js 的 DEFAULT_SETTINGS 一致）
index.html           结构（每行一个显示项，隐藏的行不占 gap）
main.css             AccuracyPP 那套视觉语言 + --ss-* 变量
main.js              入口：真 socket → createOverlay()
js/socket.js         WebSocket 管理（v2 / precise / commands + 自动重连）
js/app.js            数据装配 + 渲染（要加显示项就改这里的 WIDGET 部分与 index.html）
js/session.js        本次统计的存储（localStorage）与聚合
js/recorder-client.js 进程身份确认、持久待发送队列、独立同步和重试
js/settings.js       默认值 + normalize + CSS 变量
js/format.js         数字/时间/谱面标签格式化
dev/preview.html/js  离线预览（假 socket，带脚本化场景）
dev/check-settings.mjs  settings.json ↔ settings.js 一致性检查
dev/test-session.mjs    逻辑单测（时长累加 / 结算去重 / 自动分节 / 格式化）
dev/sync-to-tosu.ps1    从本仓库同步代码/资源到 tosu 插件目录（不触碰 sessions/）
tools/session-recorder.py  常驻记录服务：把这一节落成 sessions/<osu!启动时间>.json
sessions/                  记录文件夹（一节一份 JSON + index.json）
```
