# 星枢 · 酒馆双端兼容与性能优化引擎 (`ST-DualEnd-Optimizer`)

面向 **SillyTavern `1.18.0 ~ 1.19.1+`** 的纯浏览器端原生外部扩展，同一套仓库直接通吃 **Windows/macOS 本地酒馆** 与 **Linux 云端酒馆（含柏宝箱 `sillytavern-baibaoku` 服务端环境）**，无需修改酒馆源码与 `config.yaml`，关闭或卸载即可无损还原全部宿主行为。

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

## 针对酒馆源码实测痛点的六大核心引擎

1. **巨型设置与存档自动 Gzip 压缩 + 去重合并引擎（`src/network-optimizer.js`）**
   - **根因**：重型预设常在 `oai_settings.extensions` 内嵌数 MB 的助手脚本（导致 `settings.json` 高达 `5~6 MB`），而酒馆默认 `requestCompression.enabled: false`，每次触发 `saveSettingsDebounced()` 均全量上传数 MB 未压缩 JSON，移动网络访问云酒馆极易阻塞。
   - **治理**：基于浏览器原生 C++ `CompressionStream('gzip')` 自动对 `>= 128 KB` 的 `/api/settings/save`、`/api/chats/save`、`/api/worldinfo/edit` 请求启用透明 Gzip 压缩（服务端 `bodyParser.json` 原生自动解压，实测体积缩减约 `85%`），并对连续相同设置执行 64 位指纹去重与并发在途合并。

2. **长楼层 CSS 渲染隔离与历史 `<iframe>` 休眠池（`src/dom-virtualizer.js`）**
   - **根因**：酒馆原生 `style.css` 对 `.mes` 零 `contain` 隔离；重型角色卡每层挂载状态栏/内嵌页 `<iframe>`，数十层累积后大量子窗口上下文常驻吃满手机浏览器内存。
   - **治理**：对历史楼层动态施加 `content-visibility: auto` 与 `contain: layout style`（严格豁免最新活跃楼层，不干扰酒馆助手自适应量高）；仅保留最近 `N` 楼（默认 2 楼）的活 `<iframe>`，更早楼层的 `<iframe>` 自动休眠为轻量唤醒条，点按即可无损恢复原面板。

3. **流式输出防抖锁高与 26 层毛玻璃 GPU 卸载（`src/stream-gpu-stabilizer.js`）**
   - **根因**：`StreamingProcessor.onProgressStreaming` 高频重写 `.mes_text.innerHTML`，配合预设思维链/状态 `<details>` 折叠块与符号闭合补全会造成楼层高度上下抽搐；原生 `style.css` 叠加 26 处 `backdrop-filter: blur()` 严重拖垮手机端滚动帧率。
   - **治理**：流式期间以 `requestAnimationFrame` 施加单调水位 `min-height` 锁并在生成结束自动释放；一键卸载 26 层高耗能毛玻璃模糊并补齐移动端软键盘 `100dvh` 视口高度；在 `1.19.0+` 自动接入 `messageFormatter` 清理空 `<style>` 冗余节点。

4. **`O(N)` 巨型多世界书免卡死虚拟速查台（`src/worldbook-inspector.js`）**
   - **根因**：酒馆原生 `world-info.js` 的 `updateWorldEntryKeyOptionsCache` 存在 `forEach + Array.find` 的 $O(K^2)$ 关键词扫描及海量 Select2 `<option>` 节点注入，打开上千条的多世界书极易卡死标签页。
   - **治理**：内置自动将危险的超大 `WI_PerPage` 限流回 `25`；同时提供独立的 `O(N)` 内存级速查弹窗（支持 `/wb-fast` 指令、扩展面板与左下悬浮舱一键唤出），数千条世界书毫秒级按 `[系统]` / `W01` / `W02` 等前缀自动分组、全文秒搜并直接切换单条启用/禁用。

5. **本地 ↔ 云端自适应兼容桥（`src/compat-bridge.js`）**
   - 自动探测云端 `sillytavern-baibaoku`（`/api/plugins/baibaoku/v1`）及 `JS-Slash-Runner`、`ST-Prompt-Template`、`ST-BaiBai-Book`、`hide` 等同装扩展：云端与本地暴露统一的 `window.STDualEndBridge` 离线 `IndexedDB` 键值存储（彻底杜绝向 `settings.json` 塞缓存），已装 `hide` 时自动礼让不抢楼层隐藏控制权，并支持一键导入/导出双端优化配置 JSON。

6. **移动端左下角单手悬浮快捷舱（`src/mobile-quickbar.js`）**
   - 默认停靠左下角（避开右侧伴读挂件），支持自由拖拽：一键跳读最新楼层开头、一键跳底、一键批量收起/展开思维链与小总结 `<details>` 折叠块、一键休眠旧 `<iframe>`、一键秒查世界书。
