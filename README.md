# 星枢 · 酒馆双端兼容与性能优化引擎 (`ST-DualEnd-Optimizer`)

面向 **SillyTavern `1.18.0 ~ 1.19.1+`** 的纯浏览器端原生外部扩展，同一套仓库直接通吃 **Windows/macOS 本地酒馆** 与 **Linux 云端酒馆（含柏宝箱 `sillytavern-baibaoku` 服务端环境）**，无需修改酒馆源码与 `config.yaml`，支持热停用（`disable`）与彻底清理卸载（`clean`）双级无损还原。

---

## 一键安装（酒馆外部扩展）

打开本地或云端 SillyTavern：
1. 点击顶部 **扩展（Extensions，积木图标）** → **安装扩展（Install Extension）**；
2. 粘贴以下 GitHub 仓库地址并点击安装（可按需选“仅当前用户”或“全局安装”）：

```text
https://github.com/13869012571/ST-DualEnd-Optimizer
```

3. 刷新页面后，在扩展列表展开 **「星枢 · 酒馆双端优化引擎」** 即可查看双端环境诊断与实时省流/减负统计。

---

## 针对酒馆源码实测痛点的六大核心引擎（v1.1.0 架构加固版）

1. **巨型设置与存档透明 Gzip 压缩 + 真实落盘批次共享引擎（`src/network-optimizer.js`）**
   - **根因**：重型预设常在 `oai_settings.extensions` 内嵌数 MB 助手脚本（导致 `settings.json` 高达 `5~6 MB`），而酒馆默认 `requestCompression.enabled: false`，每次触发 `saveSettingsDebounced()` 均全量上传数 MB 未压缩 JSON。
   - **治理**：基于浏览器原生 C++ `CompressionStream('gzip')`（带 `2500ms` 超时熔断、反胀校验及 `400/415` 自动回退）对 `>= 128 KB` 的 `/api/settings/save`、`/api/chats/save`、`/api/worldinfo/edit` 请求启用透明 Gzip 压缩（服务端 `bodyParser.json` 原生自动解压，实测体积缩减约 `85%`）；对 `/api/settings/save` 采用 **Single-Flight + Shared Pending-Latest 真实落盘批次共享**（绝不伪造提前 `200 OK`、绝不吞错误或抢跑刷新，且不影响 `saveChat` 完整性校验）；`fetch` 包装支持栈安全旁路卸载，不破坏后装扩展。

2. **零拆帧长楼层离屏渲染隔离与酒馆助手原生深度协同（`src/dom-virtualizer.js`）**
   - **根因**：酒馆原生 `style.css` 对 `.mes` 零 `contain` 隔离；而外部暴力拆装 `div.TH-render` 内的 `<iframe>` 会撕裂 `JS-Slash-Runner` 的 Vue `<Teleport>` 与 `blob:` 生命周期。
   - **治理**：零拆装保护 `JS-Slash-Runner` 托管帧并实时诊断其原生渲染深度；对非活跃、非编辑态且不含活 `<iframe>` 的历史纯文本楼层先实测高度写入 `--st-deo-floor-h`，再施加 `content-visibility: auto; contain-intrinsic-size: auto var(--st-deo-floor-h, 340px); contain: layout style;`；未装 `hide` 扩展时可选启用外部兄弟槽位旧楼层折叠（严格挂载在 `.mes_text` 外部，零污染聊天原文）。

3. **流式输出竞态锁高与 26 层毛玻璃 GPU 卸载（`src/stream-gpu-stabilizer.js`）**
   - **根因**：`StreamingProcessor.onProgressStreaming` 高频重写 `.mes_text.innerHTML` 引发折叠块高度抽搐；原生 `style.css` 叠加 26 处 `backdrop-filter: blur()` 严重拖垮手机端滚动帧率；`1.19.1` 的 `MessageFormatter.addHook` 无卸载 API。
   - **治理**：流式期间自动跳过 `impersonate` 与 `dryRun`，用 `requestAnimationFrame` 单调锁高并在生成结束/中止/切聊/切回复时同步 `cancelAnimationFrame` 释放；一键卸载 26 层高耗能毛玻璃模糊；通过全局 `Symbol.for` 单例调度壳接入 `1.19.0+` `messageFormatter`，反复启停零钩子泄漏。

4. **`O(N)` 巨型多世界书免卡死虚拟速查台 + 原生编辑器防回滚同步（`src/worldbook-inspector.js`）**
   - **根因**：原生 `world-info.js` 的 `updateWorldEntryKeyOptionsCache` 存在 `forEach + Array.find` 的 $O(K^2)$ 关键词扫描及海量 Select2 `<option>` 节点注入。
   - **治理**：提供独立的 `O(N)` 内存级速查弹窗（支持 `/wb-fast` 指令、扩展面板与左下悬浮舱唤出），数千条世界书毫秒级按 `[系统]` / `W01` / `W02` 等前缀分组、全文秒搜并切换单条启用/禁用；写入前检测原生世界书面板未失焦编辑焦点防冲突，写入后自动调用 `reloadWorldInfoEditor` 同步原生闭包防静默回滚，并提供超大分页风险提示与手动安全重置。

5. **零 404 静默本地 ↔ 云端兼容桥（`src/compat-bridge.js`）**
   - 启动期零盲目 HTTP 探测（本地酒馆控制台零 404 报错）；手动点击探测时严格校验 HTTP `200` + `application/json` 合法响应（杜绝 `400/401/405` 网关假阳性）；暴露独立 `IndexedDB` 存储桥 `window.STDualEndBridge`（绝不向 `settings.json` 塞缓存），支持一键导入/导出双端配置 JSON。

6. **安全区自适应移动端左下悬浮快捷舱（`src/mobile-quickbar.js`）**
   - 自动适配 `env(safe-area-inset-bottom)` 与发送栏高度，横竖屏旋转自动钳制回可视区内；折叠动作严格限定为近楼 `.mes_reasoning_details` 与顶层预设 `<details>`（绝不误伤 `.TH-render` 卡内界面）。
