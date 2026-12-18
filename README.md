# dsh-image-engine

Image generation engine for DSH: connect any image-model endpoint and give the agent a gated image tool with gallery previews.

图像生成引擎：接入任意生图端点，给 Agent 一个带开关、带图廊预览的生图工具。

![Generation result and composer image switch](assets/screenshot-generation.png)

![Settings page](assets/screenshot-settings.png)


## What it does / 功能

- **Per-session image switch / 按会话的图片开关**：输入框「技能」按钮右侧的「图片」开关（order 120）。灰色 = 关闭（工具从当步工具表移除、`tools.guard` 拒绝调用、系统提示明确禁止生成，三层保证不出图）；蓝色 = 开启（按意图识别，确实缺图才调用）。状态按会话存在 `~/.dsh/.dsh-image-engine/switches.json`，切会话互不影响，重启保留。
- **Two agent tools / 两个工具**：
  - `dsh-image-engine` — 生图。参数：`subject / aspect / purpose / styleId / background / crop / textInImage / count / format`；模型只填结构化字段，提示词由 `lib/prompt.mjs` 规范化拼接（构图、风格、文字、画质、避免项），比例在参数与提示词中保持一致。
  - `image_assets_audit` — 收尾审计「生成了却没被引用」的图片。
- **Gallery cards / 图廊卡片**：生成成功后图片存入 DSH 附件库，工具结果带 `image` 块；聊天卡片优先用宿主 `loadImage` + 附件 ref 渲染缩略图（点开看大图），旧会话回退 `/api/dsh-image-engine/file` 路由，加载失败显示重试。生成中卡片显示耗时与骨架（`tool.call.toolview` 槽位）。
- **Settings page / 设置页**：注册在设置侧边栏（id `image-engine`）。名称 / 协议（OpenAI / Messages / Responses 三选一）/ Base URL / API Key / 保存 + 测试连接（`GET /v1/models` 探测）；高级项：模型名、路径覆盖、超时、`extraBody`。
- **Protocol auto-detection / 协议自动识别**：端点路径含 `wand` / `hunyuan-image` / `v35-generation` / `messages` 时，无论设置选了什么协议都按 Messages 风格发送，首次成功后自动纠正设置页选项。
- **Actionable errors / 可执行的报错**：`classifyHttp()` 给鉴权、模型/路径、审核 422、限流 429、超时、上游 5xx、网络失败等每类错误附「排查：…」提示。
- **Style anchors / 风格锚**：同一任务的后续图片沿用 `styleId`（`style.json` 记录配色与画风），保证跨图一致。
- **Output location / 产物位置**：`<会话工作目录>/图片/`，文件名 `YYYYMMDD-HHmm-<用途>-<序号>.png`，附带 `manifest.json`（路径/尺寸/sha256/用途台账）与 `style.json`。
- **Zero third-party runtime dependencies / 无第三方运行时依赖**：Host 入口 `index.js`，Client 入口 `client.js`（仅用宿主提供的 `react` / `react-dom`），库代码在 `lib/`。

## Install / 安装

- 从 npm（发布后）：`dsh plugin add dsh-image-engine`
- 从源码：克隆或下载本仓库，在 DSH 插件管理中选择 **添加插件** 指向本目录。

安装后刷新浏览器页面，客户端按钮与设置页才会出现。

## Configuration / 配置

首次使用在 **设置 → 图像生成** 里填 Base URL、API Key、模型名并测试连接。仓库不内置任何 API Key；`cordis.patch.yml` 中的默认配置仅提供结构示例，`apiKey` 默认为空。

## Known limitations / 已知限制

- 透明底是否保留 alpha 取决于上游模型；插件保证「参数 + 提示词 + PNG」三件套并在结果中提醒核对。
- 圆形 / 圆角裁剪仅对 PNG 生效（JPEG/WEBP 跳过）。
- 混元 wand 端点以提示词决定画幅、无 `size` 参数；OpenAI `/images/generations` 端点走 `size`。
- 「生成了没引用」审计依赖插件进程的文件视图；个别环境下与工具侧文件视图不一致，需要把文件写进会话工作目录的 `图片/` 才能被审计读到。
