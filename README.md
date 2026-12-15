<div align="center">

# YoYoCanvas Local · YoYo画布本地版

**本地优先的多模态 AI 创作工作流画布 — 多引擎路由 · 节点式编排 · 解压即用**

[![Release](https://img.shields.io/github/v/release/demon820308/Muse-YoYo-Canvas?style=flat-square&color=f59e0b)](https://github.com/demon820308/Muse-YoYo-Canvas/releases)
[![Platform](https://img.shields.io/badge/Platform-Windows%20x64%20%7C%20Linux%20%7C%20macOS-18181b?style=flat-square)](#快速开始)
[![Runtime](https://img.shields.io/badge/Runtime-Bun%201.4.3-fbf0df?style=flat-square&logo=bun&logoColor=000)](https://bun.sh)
[![TelaUi](https://img.shields.io/badge/Companion-TelaUi-6366f1?style=flat-square)](https://github.com/demon820308/TelaUi)

[快速开始](#快速开始) · [系统架构](#系统架构) · [引擎生态](#多引擎配置指南) · [节点能力](#核心能力) · [目录与数据](#项目结构与数据目录) · [安全边界](#环境变量与安全边界)

</div>

> [!IMPORTANT]
> **🎬 配套本地高速视频/图像推理引擎：TelaUi（Tela-Web）**
>
> 本地 **文生视频（`t2v`）/ 参考生视频（`i2v`）/ 首尾帧 / 超分 / 静帧** 加速推理需配合 **TelaUi** 使用：
>
> [![直达 TelaUi 仓库](https://img.shields.io/badge/%F0%9F%91%89%20%E7%9B%B4%E8%BE%BE%20TelaUi%20%E4%BB%93%E5%BA%93-demon820308%2FTelaUi-6366f1?style=for-the-badge&logo=github)](https://github.com/demon820308/TelaUi)
>
> **直达地址：https://github.com/demon820308/TelaUi**

---

**YoYoCanvas Local** 由云端 YoYo画布 Space 源码独立演进而来，完整保留节点式无限画布体验，并将项目工程、内容寻址媒体库（Blob）、生成记录与配置全部落盘到本地 `./data/` 目录。支持按节点在 **Muse「YoYo桥」**、**[TelaUi](https://github.com/demon820308/TelaUi)**、**ComfyUI**、**AGY 本地引擎** 与 **Gemini 网页版** 之间自由路由。

---

## 快速开始

### Windows 解压即用（推荐普通用户）

1. 前往 [**GitHub Releases**](https://github.com/demon820308/Muse-YoYo-Canvas/releases) 下载最新的 `YoYo-Canvas-Local-*-win-x64.zip`。
2. 解压至任意**纯英文路径**目录（如 `D:\YoYo-Canvas-Local`）。
3. 双击 [`start.bat`](start.bat)，程序将自动启动本地服务并在浏览器打开 `http://127.0.0.1:3737`。

> [!NOTE]
> 发布包已内置 `Bun 1.4.3`、`ffmpeg / ffprobe`、`cloudflared` 与预构建前端资源，无需额外安装 Node.js、Python 或包管理器。

<details>
<summary>Windows 辅助脚本与源码运行命令（开发者适用）</summary>

| 脚本 / 命令 | 说明 |
| --- | --- |
| [`stop.bat`](stop.bat) | 停止占用本地端口（默认 `3737`）的服务进程 |
| [`backup.bat`](backup.bat) | 将 `./data/` 完整备份至 `backup/data-<时间戳>/` |
| [`diagnose.bat`](diagnose.bat) | 运行 [`scripts/diagnose.ts`](scripts/diagnose.ts) 生成脱敏排查报告 |
| `./start.sh` | Linux / macOS 一键构建并启动（需系统已安装 `bun` 与 `ffmpeg`） |

```bash
bun install --frozen-lockfile
bun run build:client    # 构建前端静态资源 → client/dist
bun run local:start     # 启动本地服务 (http://127.0.0.1:3737)
bun run local:dev       # 构建前端并启动服务
bun run typecheck       # 类型检查 (client + server)
bun run test            # 运行全部单元测试
```

</details>

---

## 系统架构

```mermaid
flowchart LR
    UI["React 19 无限画布<br/>(client/dist)"] -->|HTTP / Action| SRV["Bun 本地服务<br/>(local/server.ts · :3737)"]
    SRV --> DB[("SQLite + Drizzle<br/>data/app.db")]
    SRV --> BLOB[("Blob 存储<br/>data/blobs/")]
    SRV --> FF["ffmpeg / ffprobe<br/>抽帧 · 合成 · 转码 · 实测"]

    SRV -->|Tunnel / 队列| BRIDGE["Muse「YoYo桥」<br/>双槽位云端 Space"]
    SRV -->|HTTP API :3000| TELA["TelaUi (Tela-Web)<br/>github.com/demon820308/TelaUi"]
    SRV -->|HTTP / WS| COMFY["ComfyUI<br/>本地 / 局域网工作流"]
    SRV -->|CLI| AGY["AGY 本地引擎<br/>Nano Banana · 推理"]
    SRV -->|Headless| GEMINI["Gemini 网页版<br/>独立 Chrome/Edge 档案"]
```

---

## 核心能力

### 节点与画布工具

| 类别 | 节点 / 工具 | 核心能力 |
| --- | --- | --- |
| **内容与生成** | `text` / `image` / `video` / `audio` / `config` | 8 档生图比例（`16:9` ~ `21:9`）、1–30s 视频、多模式提示词组装 |
| **本地推理节点** | `tela` / `workflow` | 直连 **TelaUi** 模板或 **ComfyUI** 工作流，支持步数 / VRAM 实时进度监控 |
| **媒体工具链** | `video-frames` / `video-relay` / `audio-extract` / `video-compose` | 首尾帧与宫格抽帧、视频接力、音轨提取与配乐合成 |
| **图像增强与蒙版** | `prompt-reverse` / `image-mask` / 悬浮工具栏 | 5 种模式提示词逆推、内置蒙版画板、裁剪 / 宫格切分 / 放大 / 换角度 |
| **工程协作与迁移** | `group` / `sticky-note` / `.yoyo-canvas.zip` | 画布分组便签、整包导入导出、自定义与迁移项目工作目录 |

### 画布 AI Agent 与 Skills

- 支持 **Muse Agent**、**AGY CLI**、**OpenAI 兼容接口**、**Anthropic** 四类后端。
- 支持 `@` 引用画布节点，自动执行增删改连线、触发生成、分组与保存提示词。
- 支持多会话历史与 **Skills 沉淀**（从当前画布或对话一键提取可复用 Skill）。

---

## 多引擎配置指南

| 引擎 | 适用场景 | 接入方式 | 配套项目 / 入口 |
| --- | --- | --- | --- |
| **Tela / TelaUi** | 本地高速视频与图像推理（`t2v` / `i2v` / `still` / `keyframe` / `upscale`） | 本地 HTTP（默认 `:3000`） | [**demon820308/TelaUi**](https://github.com/demon820308/TelaUi) |
| **Muse「YoYo桥」** | 复用云端 Muse 算力，多账号协同与断线续传 | Cloudflare Tunnel + 队列 | 顶部「YoYo桥设置」 / `/bridge-admin` |
| **ComfyUI** | 自定义节点流与局域网多机工作流 | HTTP / WebSocket | 顶部「ComfyUI 设置」 |
| **AGY 本地引擎** | Nano Banana 生图、提示词逆推、画布 Agent | 本地 `agy` CLI | 顶部「AGY 引擎」 |
| **Gemini 网页版** | 免 API Key 复用 Pro 会员无头串行生图 | 独立 Chrome / Edge 档案 | 顶部「Gemini 网页」 |

### 1. Tela / TelaUi（本地视频与图像加速推理）

[![直达 TelaUi 仓库](https://img.shields.io/badge/%F0%9F%91%89%20%E5%89%8D%E5%BE%80%20TelaUi%20%E5%AE%98%E6%96%B9%E4%BB%93%E5%BA%93-https%3A%2F%2Fgithub.com%2Fdemon820308%2FTelaUi-6366f1?style=for-the-badge&logo=github)](https://github.com/demon820308/TelaUi)

- **直达地址**：[**https://github.com/demon820308/TelaUi**](https://github.com/demon820308/TelaUi)
- **接入步骤**：
  1. 启动本地 **TelaUi**（Tela-Web，默认监听 `http://127.0.0.1:3000`）。
  2. 在画布顶部打开「**Tela**」设置弹窗（[`TelaSetupModal.tsx`](client/src/components/TelaSetupModal.tsx)），测试连通性并选择默认生图 / 视频模板。
  3. 添加「**Tela 模板**」节点（[`TelaNodeBody.tsx`](client/src/components/TelaNodeBody.tsx)），或将媒体节点的本地引擎切换为 `Tela`，即可同步调用内置与用户模板，并在节点内实时查看编码 / 采样 / 解码阶段与显存占用。
  4. 在 ComfyUI 与 TelaUi 之间切换本地引擎时，系统会自动尝试释放原引擎常驻显存，避免多引擎并发爆显存。

### 2. Muse「YoYo桥」（双配对槽位与隧道）

- **管理后台**：`http://127.0.0.1:3737/bridge-admin`（配套云端 Space 源码位于 [`YoYo桥/`](YoYo%E6%A1%A5)）。
- **双配对槽位与多账号**：
  - 支持 **配对槽位 1 / 槽位 2** 独立管理，可为每个槽位设置自定义备注名（`label`）、实时监测连接状态（`unpaired` / `connected` / `disconnected`）并支持一键跨槽位迁移。
  - `data/bridge.json` 最多保存 **8 个** Muse 账号档案（或通过 `YOYO_BRIDGE_TOKEN` 临时覆盖）。切换当前账号后，切换前的在途任务仍允许原桥正常回送完成。
- **配对流程**：在 `/bridge-admin` 生成档案并复制令牌 → 使用内置「隧道向导」一键部署 `cloudflared`（仅放行 `/bridge/*`，其余 404）→ 在云端「YoYo桥」Space 填入隧道地址与令牌 → 设为主槽位并验收。

### 3. ComfyUI / AGY / Gemini 网页版

- **ComfyUI**：支持本机与局域网 ComfyUI 地址及多工作流目录，配合 `workflow` 节点直接运行自定义工作流。
- **AGY 本地引擎**：通过 [`AgySetupModal.tsx`](client/src/components/AgySetupModal.tsx) 一键部署 `agy` CLI 并完成 Google 授权。
- **Gemini 网页版**：通过 [`GeminiWebSetupModal.tsx`](client/src/components/GeminiWebSetupModal.tsx) 复用独立浏览器档案目录（`data/gemini-web-profile/`）串行完成无头生图，不干扰日常浏览器。

---

## 项目结构与数据目录

<details>
<summary>代码目录结构</summary>

| 路径 | 职责 |
| --- | --- |
| [`client/`](client) | React 19 前端与本地打包脚本 `build-local.mjs` |
| [`server/`](server) | 核心 Actions（项目 / 画布 / 资产 / 生成分发 / Tela 任务 / 媒体编辑 / 整包迁移） |
| [`local/`](local) | 本地 HTTP 服务（`app.ts` / `server.ts`）、SQLite/Blob、隧道、TelaUi / ComfyUI / AGY / Gemini / Agent 后端 |
| [`packages/local-sdk/`](packages/local-sdk) | `@hatch/space-sdk` 本地适配垫片 |
| [`YoYo桥/`](YoYo%E6%A1%A5) | 配套云端 Muse Space「YoYo桥」源码与部署说明 |
| [`drizzle/`](drizzle) | SQLite 数据库迁移脚本（`0001–0017`） |
| [`scripts/`](scripts) | `diagnose.ts`、`smoke-local.ts`、`migrate-package.ts`、`make-fixture-package.ts` |

</details>

<details>
<summary>运行时数据目录（<code>./data/</code>，首次启动自动创建）</summary>

| 路径 | 用途 |
| --- | --- |
| `data/app.db` | SQLite 主数据库（按序自动执行 `drizzle/0001–0017` 迁移） |
| `data/blobs/` | 内容寻址 Blob 存储（`objects/<sha256前2位>/<sha256>` + `.meta.json`） |
| `data/yoyo-canvas-projects/` | 各项目默认工作目录（参考素材、成片输出、工具产物） |
| `data/bridge.json` / `data/tunnel.json` | YoYo桥多账号档案与 Cloudflare 隧道配置 |
| `data/tela-config.json` | TelaUi 地址、启用开关、默认模板与当前本地引擎（`comfyui` / `tela`） |
| `data/agy-config.json` / `data/gemini-web-config.json` | AGY 与 Gemini 网页版配置 |
| `data/agent-config.json` / `data/agent-history/` | 画布 Agent 模型配置（API Key 仅脱敏下发）与对话/Skills 历史 |
| `data/exports/` / `data/imports/` | `.yoyo-canvas.zip` 项目整包导入导出暂存 |

</details>

### 存量项目迁移

```bash
# 方式一：在画布左上角菜单直接点击「导入项目包」选择 .yoyo-canvas.zip
# 方式二：命令行导入至 ./data
bun scripts/migrate-package.ts <项目包路径.zip>
```

---

## 环境变量与安全边界

> [!WARNING]
> 本地接口、`/tela/*`、`/agy/*`、`/gemini-web/*`、`/agent/*` 与 `/bridge-admin` **均无登录鉴权**。`YOYO_LOCAL_HOST` 默认绑定 `127.0.0.1`，切勿在未做反向代理鉴权的情况下改为 `0.0.0.0` 直接暴露给局域网或公网。

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `YOYO_LOCAL_HOST` | `127.0.0.1` | 本地 HTTP 服务监听地址 |
| `YOYO_LOCAL_PORT` | `3737` | 本地 HTTP 服务监听端口 |
| `YOYO_LOCAL_ROOT` | `./data` | 数据与媒体持久化根目录 |
| `YOYO_TELA_URL` | `http://127.0.0.1:3000` | 覆盖 `data/tela-config.json` 中的 TelaUi 服务地址 |
| `YOYO_BRIDGE_TOKEN` | — | 临时单档案桥令牌覆盖 |
| `FFMPEG_PATH` / `FFPROBE_PATH` | 随包或系统 `PATH` | 自定义 `ffmpeg` / `ffprobe` 可执行文件路径 |
