# 星枢 · 酒馆双端兼容与性能优化引擎 (`ST-DualEnd-Optimizer`)

面向 **SillyTavern `1.18.0 ~ 1.19.1+`** 的纯浏览器端原生外部扩展，同一套仓库直接通吃 **Windows/macOS 本地酒馆** 与 **Linux 云端酒馆（含柏宝箱 `sillytavern-baibaoku` 服务端环境）**，支持热停用（`disable`）与彻底清理卸载（`clean`）双级无损还原。

---

## 一键安装（酒馆外部扩展）

打开本地或云端 SillyTavern：
1. 点击顶部 **扩展（Extensions，积木图标）** → **安装扩展（Install Extension）**；
2. 粘贴以下 GitHub 仓库地址并点击安装（可按需选“仅当前用户”或“全局安装”）：

```text
https://github.com/13869012571/ST-DualEnd-Optimizer
```

3. 刷新页面后，在扩展列表展开 **「星枢 · 酒馆双端优化引擎」** 即可查看双端环境诊断、首屏加载审计与实时省流/减负统计。

> **服务端首屏秒开搭配建议**：当拥有多张内嵌数 MB 数据的角色卡时，建议同步在本地与云端 `config.yaml` 中开启 `performance.lazyLoadCharacters: true` 并调大 `performance.memoryCacheCapacity: 256mb`（保持 `requestCompression.enabled: false` 由本扩展接管 `saveSettings` 指纹去重与原生 Gzip 压缩），可将每次 F5 刷新的 `/api/characters/all` 净荷从数十 MB 降至十几 KB。

---

## 针对酒馆源码实测痛点的九大核心引擎（v1.3.0 点卡折瀑布与美化帧零外链提速版）

1. **酒馆助手正文美化帧零外链瘦身加速引擎（`src/iframe-accelerator.js`）**
   - **根因**：`JS-Slash-Runner` 在每个 `TH-message--*` `srcdoc` 消息美化帧（状态栏、思维链折叠、小总结、剧情选项按钮等，单层楼常多达 7~8 个独立 iframe）的 `<head>` 硬注入 `254 KB` `tailwindcss.min.js` Play CDN JIT 实时编译器及 8 条无版本锁定的 `testingcf.jsdelivr.net` 外链（`fontawesome`、`jquery`、`jquery-ui`、`vue`、`vue-router`、`log.js`），且 Chromium 对 `<iframe srcdoc>` 忽略 `loading="lazy"`，导致进卡瞬间主线程同步编译数百 MB 冗余脚本并阻塞等待跨境 CDN。
   - **治理**：严格仅针对带 `JS-Slash-Runner` 消息帧双特征的 `srcdoc` 外层 `<head>` 做去 Base64 干扰的保守依赖裁剪（绝不触碰后台 `TH-script--*` 模块帧与用户 `<body>` 内容）：自动剥除未使用的 Tailwind JIT、Vue、VueRouter、jQuery-UI 与 FontAwesome（命中 `fa-regular`/`far` 等宿主未内置字重时自动回退原 CDN）；将父文档已加载同源完整 `jquery` 与 `log.js` 预热为单份内存 `blob:` URL（100% 保留 `$('html').css(...)` 等完整原生 jQuery API，跨境 CDN 请求清零）；`disableExtension()` 支持栈顶安全还原与 `5000ms` 宽限期释放。

2. **点卡三路串行折瀑布与常用浅载卡静默预热引擎（`src/card-prefetcher.js` + `src/network-optimizer.js`）**
   - **根因**：开启 `lazyLoadCharacters: true` 后，点击巨型角色卡串行等待 `POST /api/characters/get`（数 MB Gzip）→ `POST /api/chats/get` → `POST /api/worldinfo/get`（数 MB Gzip）三轮瀑布往返。
   - **治理**：桌面端鼠标悬停 `120ms` / 左键按下（严格排除右键与移动端触屏滑动误触）并行预取三路数据；移动端轻点进卡在 `/api/characters/get` 起步瞬间自动并发拉起 `chats/get`（仅已有聊天卡）与 `loadWorldInfo`；`APP_READY` `2.5s` 空闲期静默串行预热最近游玩的 Top-2 浅载卡。底层读共享采用有界单次消费（consume-once）+ `/api/worldinfo/get` Single-Flight + 最外层全格式（`Request`/`FormData`/`Uint8Array`/JSON）写路由即时失效与 `epoch` 代次锁，零陈旧脏读。

3. **首屏极速轻载预算、全楼层异步图像解码与防刷爆顺滑续载引擎（`src/fast-load-governor.js`）**
   - **根因**：`chat_truncation: 100` 叠加数十条预设正则与酒馆助手 `render.depth: 0`（无限楼层注入 Play CDN Tailwind JIT iframe）会导致切卡与进档时主线程一次性同步构建上百层 DOM 假死；原生消息与角色列表头像模板未设 `decoding="async"`。
   - **治理**：
     - **一键首屏轻载预算 + 真实落盘握手 + 无损回滚**：实时审计服务端 `lazyLoadCharacters` 状态、首屏渲染楼层与酒馆助手活帧深度；提供显式「🚀 一键套用首屏轻载预算（默认 `20` 楼 + 助手活帧 `4` 楼）」与「↩ 还原套用前宿主原值」，首次套用自动备份宿主原值，严格监听 `SETTINGS_UPDATED` 真落盘事件（显式 `.on` + `removeListener` 杜绝自研 `EventEmitter.once` 泄漏）后再引导刷新，并在 `cleanExtension()` 卸载时自动优先还原宿主原值。
     - **模板与全楼层异步图像解码**：对 `#message_template`、`#inline_avatar_template`、活跃热楼层（仅 `decoding="async"`）及历史冷楼层图片（`decoding="async"` + `loading="lazy"`，均排除 `.TH-render`）采用内存 `Map` 快照原始属性并自动清理脱树节点（`.mes_text` 零 `data-*` 属性污染）。
     - **视口严锚上滑自动续载**：开启首屏截断后，用户主动上滑到顶时严格对齐 `utils.js` `isElementInViewport`（`rect.top >= 0`）+ `scrollTop <= 20` + 单次手势即焚 + `750ms` 冷却锁，自动无感续载上一批历史楼层，绝不丢失阅读滚动锚点，绝不惯性连环刷爆。

4. **巨型设置与存档透明 Gzip 压缩 + 真实落盘批次共享引擎（`src/network-optimizer.js`）**
   - 基于浏览器原生 C++ `CompressionStream('gzip')`（带 `2500ms` 超时熔断、反胀校验及 `400/415` 自动回退）对 `>= 128 KB` 的 `/api/settings/save`、`/api/chats/save`、`/api/worldinfo/edit` 请求启用透明 Gzip 压缩（实测缩减约 `85%`）；对 `/api/settings/save` 采用 **Single-Flight + Shared Pending-Latest 真实落盘批次共享**（零虚假提前 `200 OK`），`fetch` 包装支持栈安全旁路卸载。

5. **零拆帧长楼层离屏渲染隔离与酒馆助手原生深度协同（`src/dom-virtualizer.js`）**
   - 零拆装保护 `JS-Slash-Runner` 托管帧；对非活跃、非编辑态且不含活 `<iframe>` 的历史纯文本楼层实测高度写入 `--st-deo-floor-h` 并施加 `content-visibility: auto`；未装 `hide` 扩展时可选启用外部兄弟槽位旧楼层折叠（零污染聊天原文）。

6. **流式输出竞态锁高与 26 层毛玻璃 GPU 卸载（`src/stream-gpu-stabilizer.js`）**
   - 流式期间用 `requestAnimationFrame` 单调锁高并在结束/中止/切聊时同步释放；一键卸载酒馆 `style.css` 全部 26 处 `backdrop-filter: blur()`；通过全局 `Symbol.for` 单例调度壳接入 `1.19.0+` `messageFormatter`，反复启停零钩子泄漏。

7. **`O(N)` 巨型多世界书免卡死虚拟速查台 + 原生编辑器防回滚同步（`src/worldbook-inspector.js`）**
   - 绕过原生 `world-info.js` $O(K^2)$ 关键词扫描与海量 Select2 节点构建，数千条世界书毫秒级按 `[系统]` / `W01` 等前缀分组、全文秒搜并安全切换单条开关（自动调用 `reloadWorldInfoEditor` 防原生闭包静默回滚）。

8. **零 404 静默本地 ↔ 云端兼容桥（`src/compat-bridge.js`）**
   - 启动期零盲目 HTTP 探测（本地零 404 报错）；手动探测严格校验 HTTP `200` + `application/json`；提供独立 `IndexedDB` 存储桥 `window.STDualEndBridge` 与便携双端配置导入/导出（自动剔除本机备份快照防跨机污染）。

9. **按需可选移动端左下悬浮快捷舱（`src/mobile-quickbar.js`）**
   - **桌面端默认关闭零打扰**，手机端可在设置面板一键勾选启用；自动适配 `env(safe-area-inset-bottom)` 与发送栏高度，折叠动作严格限定为近楼 `.mes_reasoning_details` 与顶层预设 `<details>`。
