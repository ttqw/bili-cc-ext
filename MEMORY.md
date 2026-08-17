# bili-cc-ext 长期笔记（权威基线·首读）

## 一、MV3 架构硬约束
- content script 无 `chrome.offscreen`/`chrome.downloads` → 经 background SW 代调。
- 跨上下文二进制须 base64/MessageChannel（Port.postMessage 对 TypedArray 走 JSON 变 `{0:x}` 丢真，R271）。
- sendMessage 是广播，带 reqId 过滤；offscreen 互斥(transcribing finally 释放)。
- **🔴 R324 消息路由**：content 广播可达 offscreen；命令送达靠发送前 `ensureOffscreen()` 建文档（未建则丢消息）。offscreen→content 须 background `tabs.sendMessage(tabId)` 中继(R238)。START 类命令必 ensureOffscreen；CONTROL 类不 re-ensure。
- **🔴 WBI key 死读**(content:2147) 读 `window.__INITIAL_STATE__`：隔离世界 undefined、主世界有 defaultWbiKey；当前 B站 v2 不强制签名→暂不碍事，修法待定。
- COEP `credentialless`；SW 代理跨站 `credentials:"omit"`；host_permissions 含 `<all_urls>`。
- `<video muted>` captureStream 取静音轨 → 实时前 `v.muted=false;v.volume=1`；MediaRecorder 仅默认构造(R146)。
- **E2E 必杀残留 Edge + 新 profile**（旧 SW/offscreen 顶新代码→伪阴性）。信号：`WASM（N线程）`/`path=offscreen`/`[BiliCC-DIAG-path] useOffscreen=true`。

## 二、ASR 引擎（Whisper/SenseVoice WASM）
- 默认 **small + 中文 + 单实例多线程**(P=1)，**绝不能是 tiny**（中文乱语）。
- **🔴 死参数(R167)**：本 build transformers.min.js 中 repetition_penalty 等 7 个参数字符出现 0 次→全死。「加 repetition_penalty 抗幻觉」是假修复；真抗幻觉=缩短 chunk/stride。
- **🔴 R311 自适应铁律**：自适应只能兜底(`if(!us.seg)`)，不得无条件覆盖用户手调；`settings._userSet{key:1}` 仅手改置位，恢复默认须 `delete`。
- **🔴 线程/并发(R290/292/293)**：死锁真因=单段≥chunk(30s)被 pad 成多窗前向；段<chunk 多线程安全。提速=单实例多线程(P恒1)；`_numThreads=max(1,min(want,floor(min(cores-1,8)/P)))`，COI 封顶8、非COI 锁1。
- SenseVoice=sherpa int8 单线程构建(RTF≈0.28)；Whisper=transformers 多线程。**R312 标点**：SenseVoice 自带标点，Whisper 无→`restorePunctuation` 在 punctuated=true 时只清空格不补标点。
- 模型源 hf-mirror；R272 缓存 key 用相对路径否则 miss；R274 transformers 只读缓存→我方补写（offscreen 写扩展 origin；content 写页面 origin）。

## 三、后处理 / 分段 / UI
- 真源 `LC_LEXICON.*`：isGibberish/isCoherent/isHallucination(2~4字重复≥6次丢)/normalizeChunks。
- 分段(R237/291)：产出段必须 **< chunk_length_s**(==chunk 也死锁)→`_segWin` 安全窗封顶20s(`_clampSegs`)。
- R236 字幕标签过滤：仅杀「字幕：/（字幕：」开头。
- **🔴 R339 流式 O(1)**：每批只对**新段**保守去重追加(`_dispCaps/_dispConsumed/_dispRunId` 守卫)；全量排序/合并/去重交终态 `loadCaptions` 一次兜底。
- **🔴 R336 播放条每帧 backdrop 重合成**：`showPlaybackCaption` 内 width/textContent 须按整数%/`tStr` 变更守卫才写 DOM（`.lcp-pb` blur(14px) 每帧重合成掉帧）。
- **🔴 R320 滚动**：自动滚动仅当 active index 变化滚动一次。
- **🔴 R352/R353 碎片重组（R353 已撤除 2026-08-17）**：曾误判 `normalizeChunks` adjGap:1.5s 不合并 SenseVoice 2s 碎片致碎片化；但真机日志(1786940188792)证明当前引擎(SenseVoice chunkLength=10/segLen=50)本就输出**连贯 8 句段，无碎片可重组**。R353 引用未定义 `CFG` 致崩溃(0字幕)且前提错误 → 撤除，恢复 `normalizeChunks` 直出。**教训：vm 跑函数全绿 ≠ 真实作用域可跑；引用变量须先确认其在该作用域存在**。

## 四、设置面板 / 意图滑块
- 四意图滑块(50默认/100极致)→`applyIntentSliders`(settings-common.js) 唯一真相源，11 DERIVED_KEYS 全派生、控件只读(`data-derived=1`)，`seg` 不在派生→仍自动。
- **🔴 R328 作用域**：`applyIntent`/`syncPresetActive` 等共用函数须模块级定义，不得塞函数内；`applyIntent` 显式 `(settings)` 收参。验证须真跑 e2e_panel_check.cjs（静态断言抓不到 ReferenceError）。
- 引擎拆分+配置隔离(R326/327)：`settings._engineCfg={whisper,sensevoice}` 切换整套隔离；WHISPER_ONLY{…}/SENSEVOICE_ONLY{segLen} 整行显隐。

## 五、即时转字幕（online / 预热）
- **🔴 R340 复位**：`transcribeOnline` 起点必复位 `_aiFinalized/_aiCaps/captions/allCaptions/_rowCount=0`（漏则 0 行）。
- **🔴 R341 预热透传**：`_warmupOnline` 必把 `loadAISettings()` 写回 `this._aiSettings`；不写回→null→armOnline 收 null→回落 whisper-small。
- **🔴 R342 合集**：窗口级缓存+重建 `rebuildOnlineCaps`，按窗号=时间序；乱序回包重置 `_dispCaps` 整列重渲保序去重。
- **🔴 R343 收敛终态**：全部窗口缓存后调一次 `LC_LEXICON.normalizeChunks(merged,{lineBreak,punctuated})` 出最干净合集；流式阶段不调（避免每批 O(n) + 重渲抖动）。
- **🔴 R344 ensureModel 幂等**：只守卫创建不守卫 `_ready`→warmup 后二次 arm 重复 postMessage 254MB→OOM。修复=双重守卫(已就绪直复用/在飞复用 initPromise)。回归 `verify-r344-…-idempotent.cjs` ✅。
- **R349 在线 VAD 驱动**：offscreen armOnline 解码后 `LC_VAD.detectSpeech`→blocks；content `onlineWindowHasSpeech` 窗重叠判静音；锚点对齐最近≤10s 语音块起点；识别空+VAD有语音→冷却重试≤3 仍空才标空。
- **R350/R351 极速**：静音窗整窗跳过不推理；回包后立即调度下一窗(串行流水线)；带语音窗用 `onlineDecodeSpan` 只解窗内语音段(跳过窗内静音，省算力+降幻觉)。offscreen 并行池 P=2 仍标记高风险待选项。

## 六、实时采集 / 自愈 / 取消
- AudioContext+worklet 采 Float32→pcmToWav16k；captureStream+MediaRecorder 回退。
- F3看门狗：卡死→ensureOffscreen(true)杀僵尸+单线程重启(封顶2)；F4 首次降级单线程复用到底。
- **🔴 R315 取消粘性**：`cancelled` 跨会话不复位→SenseVoice 永久卡 true。`runTranscribe` 互斥后统一 `cancelled=false` 起点复位。

## 七、规范
- 源码小；发布不含 standalone-test/models/reference/vendor。命名连字符"-"。
- 每日日志 `.workbuddy/memory/YYYY-MM-DD.md`；本文件首读。

## 八、改动规范（用户铁律 2026-08-17）
- **改动前先备份**：`cp <file> <file>.bak-YYYYMMDD`（扩展名前缀，如 `content.js.bak-20260817`）。要改几个文件就备份几个。
- **流程**：备份→直接执行改动→用户实测→不行 `cp .bak` 换回→我看日志找问题→比之前好才采纳。
- git 仓库 main 从未 commit，`.bak` 是唯一可回退手段；不得跳过备份直接改。
