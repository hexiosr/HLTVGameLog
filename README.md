# HLTV Game Log 实时小窗

一个独立的 Windows 桌面小工具：实时查看 HLTV 任意比赛的 **game log（逐回合事件流）+ 小地图击杀点 + 实时计分板**，支持置顶无边框小窗。

数据直连 HLTV 页面自己使用的 **scorebot 实时接口**（socket.io），比赛列表由后台隐藏窗口自动从 hltv.org 同步。

## 功能

- **比赛列表**：按赛事分组、大赛优先排序、直播中置顶合集（可折叠、带实时比分），折叠状态记忆
- **Game log**：击杀（武器/爆头/穿墙/穿烟）、助攻、闪光助攻、安放/拆除炸弹、回合结算、连杀 Fact，照 HLTV 新版胶囊样式
- **小地图**：HLTV 风雷达点位（玩家头像实时移动、击杀死亡叉、炸弹脉冲圈、C4 携带标记）
- **计分板**：HLTV 对局页统计表——队徽、阵营色、资金/K/A/D/ADR、回合历史条（按胜方队伍行排布、半场/加时换边分隔线）、
  顶栏嵌入对应地图背景、回合开始冻结倒计时、下包红色 C4 倒计时
- **窗口**：无边框置顶小窗，可拖拽调宽三栏、记忆窗口大小与位置、紧凑模式

## 运行

双击 `dist/HLTVGameLog.exe`（PyInstaller 单文件，无需安装 Python / Node / 浏览器），或：

```
py -3.12 -m pip install pywebview
py -3.12 desktop.py
```

## 从源码打包

```
py -3.12 -m PyInstaller --noconfirm --onefile --noconsole --icon assets/hltv.ico ^
  --name HLTVGameLog --add-data "public;public" --distpath dist --workpath build desktop.py
```

## 依赖

- Python 3.12 + [pywebview](https://pywebview.flow.dev/)（Edge WebView2，Windows 10/11 自带）
- 前端为原生 JS，`public/socketio.min.js` 随源码附带，无 Node 依赖

## 目录结构

```
desktop.py          桌面入口：pywebview 窗口、本地 HTTP 服务（列表同步 / token 抓取 / 图片代理）、置顶与拖拽
public/             前端（index.html / app.js / style.css / socketio.min.js）
assets/hltv.ico     图标
data/               运行时数据（列表缓存、token、调试日志，自动生成，不入库）
```

## 免责声明

仅供个人学习使用，数据来自 HLTV 公开接口，请勿用于任何商业用途；请控制请求频率，避免对 HLTV 服务造成压力。
