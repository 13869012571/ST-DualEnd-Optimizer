# 星枢 · 酒馆双端兼容与性能优化引擎 (`ST-DualEnd-Optimizer`)

面向 **SillyTavern `1.18.0 ~ 1.19.1+`** 的**纯酒馆宿主级**浏览器端外部扩展，严格遵守 **「100% 兼容酒馆原生与第三方生态优先，绝不硬编码篡改任何第三方插件或预设私有模板」** 的架构准则，同一套仓库通吃 **Windows/macOS 本地酒馆** 与 **Linux 云端酒馆（含柏宝箱 `sillytavern-baibaoku` 服务端环境）**，支持热停用（`disable`）与彻底清理卸载（`clean`）双级无损还原。

---

## 一键安装（酒馆外部扩展）

打开本地或云端 SillyTavern：
1. 点击顶部 **扩展（Extensions，积木图标）** → **安装扩展（Install Extension）**；
2. 粘贴以下 GitHub 仓库地址并点击安装（可按需选“仅当前用户”或“全局安装”）：

```text
https://github.com/13869012571/ST-DualEnd-Optimizer
```

3. 刷新页面后，在扩展列表展开 **「星枢 · 酒馆双端优化引擎」** 即可查看双端环境诊断、首屏/流式加载审计与实时省流/减负统计。

> **服务端首屏秒开搭配建议**：当拥有多张内嵌数 MB 数据的角色卡时，建议同步在本地与云端 `config.yaml` 中开启 `performance.lazyLoadCharacters: true` 并调大 `performance.memoryCacheCapacity: 256mb`（保持 `requestCompression.enabled: false` 由本扩展接管 `saveSettings` 指纹去重与原生 Gzip 压缩），可将每次 F5 刷新的 `/api/characters/all` 净荷从数十 MB 降至十几 KB。

---

## 针对酒馆源码实测痛点的八大纯宿主核心引擎（v1.4.0 纯宿主零耦合防争抢版）

1. **点卡关键路径 `/api/chats/get` 零争抢并流引擎（`src/card-prefetcher.js` + `src/network-optimizer.js`）**
   - **架构边界**：彻底移除后台开机空闲预热、鼠标划过悬停预取及跨阶段 `/api/worldinfo/get` 并发抢跑，杜绝在小带宽云端挤占 `/api/characters/get` 管道，且零 `HTMLIFrameElement.prototype` 劫持、零第三方插件模板耦合（酒馆助手、STPT、柏宝书或任意预设升级永不失效）。
   - **治理**：严格仅在用户**真实点击角色卡**（桌面端鼠标左键 `pointerdown` 命中 `.character_select[data-chid]` 或移动端/脚本真正发起 `POST /api/characters/get`）瞬间，并行拉起轻量的酒馆核心 `POST /api/chats/get`（仅对非空 `ch.chat` 生效），消掉原生 `unshallowCharacter` → `chats/get` 的串行往返；底层读共享配备最外层全格式（`Request`/`FormData`/`Uint8Array`/JSON）写路由即时失效、`epoch` 代次锁、Single-Flight 并发合并与单次消费即焚，零陈旧脏读。

2. **首屏与流式轻载预算、全楼层异步图像解码与防刷爆顺滑续载引擎（`src/fast-load-governor.js`）**
   - **一键首屏与流式轻载预算 + 增量备份兼容 + 无损回滚**：实时审计服务端 `lazyLoadCharacters`、首屏楼层 `chat_truncation`、流式刷新率 `streaming_fps`（原生默认 `30 FPS` 长回复每秒 30 次全量重跑正则/Markdown/DOM 重建）与可选助手深度；提供显式「🚀 一键套用首屏轻载预算（默认 `20` 楼 + `15 FPS` 步进 5 对齐 + 可选助手深度 `4` 楼）」与「↩ 还原套用前宿主原值」，字段级增量快照完美兼容旧版备份并在 `cleanExtension()` 卸载时自动优先还原。
   - **无状态真实生成态识别**：统一直读宿主 `ctx.streamingProcessor` 与 `document.body.dataset.generating === 'true'`（免疫 `/echo`、`/setvar` 等斜杠命令早退不发 `GENERATION_ENDED` 导致的布尔锁死）。
   - **模板与全楼层异步图像解码 + 视口严锚上滑自动续载**：`#message_template`、`#inline_avatar_template` 与冷热楼层图片（排除 `.TH-render`）内存 `Map` 快照异步解码；主动上滑到顶严格校验 `rect.top >= 0` + `scrollTop <= 20` + 单次手势即焚 + `750ms` 冷却锁顺滑续载。

3. **两阶段读写分离（FastDOM）历史楼层离屏渲染隔离（`src/dom-virtualizer.js`）**
   - **零影响记忆插件**：所有酒馆记忆插件（柏宝书 `ST-BaiBai-Book`、原生 `Memory/Summarize`、`隐藏助手`）均直接读取 JS 内存数组 `ctx.chat`，绝不依赖屏幕外 CSS 像素绘制；`content-visibility: auto` 仅跳过屏幕外纯文本历史楼层的浏览器光栅化排版，不删改任何 DOM 节点或 Shadow DOM 摘要抽屉。
   - **消除强制同步重排抖动（Zero Layout Thrashing）**：严格拆分为 Phase 1（纯读阶段：一次性采集全部楼层状态与新增冷层 `offsetHeight`）与 Phase 2（纯写阶段：集中写入 `--st-deo-floor-h` 与 `st-deo-cold-floor`），将百楼切卡时的 96 次连续强制同步重排压降至 1 次，并在流式生成期间自动静默暂停、生成结束后异步补跑。

4. **巨型设置与存档透明 Gzip 压缩 + 真实落盘批次共享引擎（`src/network-optimizer.js`）**
   - 基于浏览器原生 C++ `CompressionStream('gzip')`（带 `2500ms` 超时熔断、反胀校验及 `400/415` 自动回退）对 `>= 128 KB` 的 `/api/settings/save`、`/api/chats/save`、`/api/worldinfo/edit` 请求启用透明 Gzip 压缩（实测缩减约 `85%`）；对 `/api/settings/save` 采用 **Single-Flight + Shared Pending-Latest 真实落盘批次共享**（零虚假提前 `200 OK`），`fetch` 包装支持栈安全旁路卸载。

5. **流式输出竞态锁高与 26 层毛玻璃 GPU 卸载（`src/stream-gpu-stabilizer.js`）**
   - 流式期间用 `requestAnimationFrame` 单调锁高（自动识别并跳过 `impersonate` 与后台静默总结 `quiet` 生成）并在结束/中止/切聊时同步释放；一键卸载酒馆 `style.css` 全部 26 处 `backdrop-filter: blur()`；通过全局 `Symbol.for` 单例调度壳接入 `1.19.0+` `messageFormatter`，反复启停零钩子泄漏。

6. **`O(N)` 巨型多世界书免卡死虚拟速查台 + 原生编辑器防回滚同步（`src/worldbook-inspector.js`）**
   - 绕过原生 `world-info.js` $O(K^2)$ 关键词扫描与海量 Select2 节点构建，数千条世界书毫秒级按 `[系统]` / `W01` 等前缀分组、全文秒搜并安全切换单条开关（自动调用 `reloadWorldInfoEditor` 防原生闭包静默回滚）。

7. **零 404 静默本地 ↔ 云端兼容桥（`src/compat-bridge.js`）**
   - 启动期零盲目 HTTP 探测（本地零 404 报错）；手动探测严格校验 HTTP `200` + `application/json`；提供独立 `IndexedDB` 存储桥 `window.STDualEndBridge` 与便携双端配置导入/导出（自动剔除本机备份快照与退役键）。

8. **按需可选移动端左下悬浮快捷舱（`src/mobile-quickbar.js`）**
   - **桌面端默认关闭零打扰**，手机端可在设置面板一键勾选启用；自动适配 `env(safe-area-inset-bottom)` 与发送栏高度，折叠动作严格限定为近楼 `.mes_reasoning_details` 与顶层预设 `<details>`。
