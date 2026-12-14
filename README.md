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

3. 刷新页面后，在扩展列表展开 **「星枢 · 酒馆双端优化引擎」** 即可查看双端环境诊断、首屏/流式加载审计与实时点卡缓存/减负统计。

> **服务端首屏与点卡双秒开搭配建议**：当拥有多张内嵌巨型世界书的角色卡（单卡 `/api/characters/get` JSON 可达 `5 ~ 22 MB`）时，建议在本地与云端 `config.yaml` 中开启 `performance.lazyLoadCharacters: true` 并调大 `performance.memoryCacheCapacity: 256mb`（保持 `requestCompression.enabled: false`）。开启后每次 F5 刷新主页仅拉十几 KB 浅载目录，而点进角色卡则由本扩展的 **`HEAD /characters/*` ETag 强校验本机持久化缓存 + 两级自适应并流引擎** 实现零脏数据秒进。

---

## 针对酒馆源码实测痛点的八大纯宿主核心引擎（v1.5.0 点卡秒进与零拷贝架构版）

1. **`HEAD /characters/*` ETag 强校验角色卡体持久化缓存 + 带宽感知两级自适应并流引擎（`src/character-idb-cache.js` + `src/card-prefetcher.js` + `src/network-optimizer.js`）**
   - **原生 `HEAD` 强校验零脏数据持久化缓存**：针对开启 `lazyLoadCharacters: true` 后每次刷新点卡均需重复下载数 MB `POST /api/characters/get`（宿主 `characters.js` 将内嵌 `character_book` 与 `json_data` 双倍装入响应，单卡可达 `22 MB` Raw / `6.5 MB` Gzip，且 `POST` 不走浏览器 HTTP 缓存）的头号痛点，利用酒馆原生 `/characters/*` 静态路由的 `0` 字节 `HEAD` 响应（`ETag` 精确编码文件字节数与毫秒级 `mtimeMs`，免疫 Windows NTFS `ctimeMs` 隧道效应；严格 `redirect: 'manual'` + `200` + `image/*` 阻断登录页重定向伪命中），在 `t = 0` 同步绑定指纹，于 `CHAT_LOADED + 1800ms` 闲时通过 **Transferable Blob Web Worker** 离主线程剥离动态尾字段并 Gzip 压缩存入按账号 `idbScopeId` 物理隔离的 IndexedDB（LRU 上限 `6` 张卡 / `32 MB`）。命中时零 `JSON.parse` 直接流式解压静态前缀并拼接 `~150B` 实时浅载统计尾部，改卡或外部替换 PNG 1 毫秒内 `ETag` 即变自动刷新。
   - **零拷贝流式直通 + 两级带宽感知并流**：彻底废除读取路径上的 `arrayBuffer() + slice(0)` 双倍内存拷贝，未命中与单飞直交全程零拷贝原生 `Response` 流直通，未消费流全路径 `body.cancel()` 干净释放；热卡（已在内存或命中本机缓存，无需占带宽下卡体）点击 `0ms` 同步并流 `chats/get` 与角色绑定 `worldinfo/get`（基于会话实测已加载集与 `getWorldInfoNames()` 校验，重复点击当前已打开角色自动短路），冷卡则避让小水管待卡体交付瞬间再把 `worldinfo/get` 与首屏 20 层 DOM 排版重叠。

2. **首屏与流式轻载预算、全楼层异步图像解码与防刷爆顺滑续载引擎（`src/fast-load-governor.js`）**
   - **一键首屏与流式轻载预算 + 增量备份兼容 + 无损回滚**：实时审计服务端 `lazyLoadCharacters`、首屏楼层 `chat_truncation`、流式刷新率 `streaming_fps` 与可选助手深度；提供显式「🚀 一键套用首屏轻载预算（默认 `20` 楼 + `15 FPS` 步进 5 对齐 + 可选助手深度 `4` 楼）」与「↩ 还原套用前宿主原值」，`cleanExtension()` 卸载时自动优先还原。
   - **无状态真实生成态识别**：统一直读宿主 `ctx.streamingProcessor` 与 `document.body.dataset.generating === 'true'`（免疫 `/echo`、`/setvar` 斜杠命令早退锁死）。
   - **模板与全楼层异步图像解码 + 视口严锚上滑自动续载**：排除 `.TH-render` 的内存 `Map` 快照异步解码；上滑到顶严格校验 `rect.top >= 0` + `scrollTop <= 20` + 单次手势即焚 + `750ms` 冷却锁。

3. **两阶段读写分离（FastDOM）与首屏零抢占历史楼层离屏隔离（`src/dom-virtualizer.js`）**
   - **首屏绘制零抢占 + 零影响记忆插件**：`MutationObserver` 与聊天事件统一经 `360ms` 首屏安静防抖窗口调度，绝不在 `printMessages()` 首屏第 1 帧抢读 `offsetHeight` 干扰首次绘制与美化帧挂载；`content-visibility: auto` 仅跳过屏幕外纯文本冷楼层像素光栅化，对直接读取内存 `ctx.chat` 的柏宝书 `ST-BaiBai-Book`、原生 `Memory` 等记忆插件零影响。
   - **消除强制同步重排抖动（Zero Layout Thrashing）**：严格拆分为 Phase 1 纯读阶段与 Phase 2 纯写阶段，流式生成期间自动静默暂停。

4. **巨型设置与存档透明 Gzip 压缩 + 真实落盘批次共享引擎（`src/network-optimizer.js`）**
   - 对 `>= 128 KB` 的 `/api/settings/save`、`/api/chats/save`、`/api/worldinfo/edit` 请求启用基于并发 `Blob.stream().pipeThrough(CompressionStream)` 的零背压死锁透明原生 Gzip 压缩（缩减约 `85%`，`5.4 MB` 巨型设置实测 `~240ms` 压完）；对 `/api/settings/save` 采用 **Single-Flight + Shared Pending-Latest 真实落盘批次共享**（零虚假提前 `200 OK`）。

5. **流式输出竞态锁高与 26 层毛玻璃 GPU 卸载（`src/stream-gpu-stabilizer.js`）**
   - 流式期间单调锁高（自动跳过 `impersonate` 与后台静默总结 `quiet` 生成）；一键卸载酒馆全部 26 处 `backdrop-filter: blur()`；全局 `Symbol.for` 单例接入 `1.19.0+` `messageFormatter`。

6. **`O(N)` 巨型多世界书免卡死虚拟速查台 + 原生编辑器防回滚同步（`src/worldbook-inspector.js`）**
   - 数千条世界书毫秒级按 `[系统]` / `W01` 等前缀分组、全文秒搜并安全切换单条开关。

7. **按需惰性体积审计、零 404 本机静默与柏宝箱（BaiBaoKu）四态健康哨兵（`src/compat-bridge.js`）**
   - 启动期闭合抽屉零多 MB `JSON.stringify` 序列化阻塞（展开抽屉时按需快速零分配审计并缓存）；本机回环地址（`localhost` / `127.0.0.1`）严格零自动探测不刷 `404`，非回环云端站点在已启用柏宝书或曾确认在线时于 `APP_READY + 1200ms` 闲时自动核验真实 `GET /api/plugins/baibaoku/v1/status`（严格校验 `ok === true && data.driver.available === true`），一旦检测到服务端向量驱动崩溃（`degraded`）或升级掉线（`regression_offline`），立即主动弹窗并红牌告警，彻底堵死柏宝书静默退化无感知盲区；便携配置导出自动剔除本机备份快照与账号作用域 `idbScopeId`。

8. **按需可选移动端左下悬浮快捷舱（`src/mobile-quickbar.js`）**
   - 桌面端默认关闭零打扰，手机端可按需勾选启用。
