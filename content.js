(() => {
  "use strict";
  if (window.__lcCcPanelInjected) return;
  window.__lcCcPanelInjected = true;
  console.log("[BiliCC] content.js loaded · R152 language-fix — 若你的 console 没这行，说明页面还是旧脚本，请 F5 刷新");

  /* 运行时错误监控（R-monitor）接入：常驻监听 offscreen 上报的 runtime-error，写入运行日志(eventLog)。
     使「📋 导出运行日志」能直接看到 offscreen 实际运行中的错误、堆栈与发生环节（文件:行:列），
     无需用户手动贴控制台。注：content 注入在 B站页面，不挂 window.onerror（会污染主机页错误），
     故只接 offscreen 主动上报的错误。 */
  /* 跨标签页设置同步（R281）：任意标签页保存 lc_ai_settings → 所有标签页即时刷新内存副本。
     否则各标签页 content 的 this._aiSettings 各持一份过期缓存，用户改完设置后
     旧标签页仍按旧配置转写（实证：日志里"设了 seg=300 实际跑 VAD/11 段"的根因之一）。 */
  try {
    chrome.storage.onChanged.addListener((changes, area) => {
      try {
        if (area !== "local" || !changes || !changes.lc_ai_settings) return;
        const nv = changes.lc_ai_settings.newValue;
        if (!nv || typeof nv !== "object") return;
        if (panel) {
          panel._aiSettings = Object.assign({}, nv);
          if (panel.transcriber) panel.transcriber.settings = panel._aiSettings;
        }
        /* [R311] 补齐跨页的过滤/换行配置同步：saveAISettings 里会调 LC_LEXICON.configure，
           但那只作用于"保存所在的那个页面"。其它标签页/SPA 换视频后的新页面只更新了
           _aiSettings，词表 CFG 仍是旧的 → 用户改的「过滤总开关 / 换行模式 / 各阈值」
           在别的标签页看着像没生效。这里补一次 configure，使全部页面即时对齐。 */
        try { if (window.LC_LEXICON && LC_LEXICON.configure) LC_LEXICON.configure(nv); } catch (e) {}
      } catch (e) {}
    });
  } catch (e) {}

  chrome.runtime.onMessage.addListener((msg) => {
    if (msg && msg.type === "runtime-error" && msg.detail) {
      try { if (panel && panel._logEvt) panel._logEvt("error", Object.assign({ source: "offscreen" }, msg.detail)); } catch (e) {}
    } else if (msg && msg.type === "transcribe-status" && panel) {
      /* 非会话状态（无 reqId，如「⬇ 预下载模型」的进度）：直接显示状态栏+进度条。
         转写会话内的 status 都带 reqId（post() 自动补），由会话内 listener 处理，不冲突。 */
      try {
        if (msg.reqId === undefined || msg.reqId == null) {
          panel.setStatus(msg.text || "", !!msg.isErr);
          if (msg.pct != null && msg.pct !== undefined) panel.setProgress(msg.pct);
        }
      } catch (e) {}
    } else if (msg && msg.type === "lc-flow" && msg.step) {
      /* offscreen 上报的流水线步骤（模型加载/解码/逐段推理）：实时记入 FlowMonitor。
         这是「实时监测」的数据源之一——content 据此掌握 offscreen 内部每一步的实际状态，
         无需等转写跑完，单次 lc-flow 动作即触发判定。
         start/end/fail → mark（入环形缓冲+自动判定）；progress → progress()（仅更新步骤进度，不刷缓冲）。 */
      try {
        if (panel && panel._flow) {
          const meta = msg.meta || null;
          if (msg.status === "progress") panel._flow.progress(msg.step, meta && meta.done, meta && meta.total);
          else panel._flow.mark(msg.step, msg.status, meta);
          panel._onFlowActivity();
          if (msg.step === "infer-segments") {
            if (msg.status === "progress") panel._lastInferProgTs = Date.now();
            /* offscreen 上报的单段最长推理预算（毫秒）→ watchdog 用真实预算设阈值，
               而不是用 seg 设置值猜（small+VAD 下 seg=0 恒 90s 阈值会误报 STUCK）。 */
            if (meta && meta.maxSegBudgetMs != null) panel._lastSegBudgetMs = meta.maxSegBudgetMs;
          }
        }
      } catch (e) {}
    }
  });

  function isVideoPage() {
    return /bilibili\.com\/(video|list|bangumi\/play|ep)/.test(location.href);
  }

  /* ===================== 工具函数 ===================== */
  function withTimeout(promise, ms) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("操作超时（" + Math.round(ms / 1000) + "s）")), ms);
      promise.then((v) => { clearTimeout(timer); resolve(v); }, (e) => { clearTimeout(timer); reject(e); });
    });
  }
  function fixUrl(u) {
    if (!u) return u;
    if (u.startsWith("//")) return "https:" + u;
    if (u.startsWith("http://")) return "https://" + u.slice(7);
    return u;
  }
  function pad(n, l = 2) { return String(n).padStart(l, "0"); }
  function fmtSrt(sec) {
    const t = Math.max(0, sec);
    let s = Math.floor(t);
    let ms = Math.round((t - s) * 1000);
    if (ms >= 1000) { ms -= 1000; s += 1; } /* 进位：1.9996s → 00:00:02,000（否则生成非法 ,1000） */
    return `${pad(Math.floor(s / 3600))}:${pad(Math.floor((s % 3600) / 60))}:${pad(s % 60)},${pad(ms, 3)}`;
  }
  function fmtVtt(sec) { return fmtSrt(sec).replace(",", "."); }
  function fmtClock(sec) {
    const s = Math.max(0, Math.floor(sec));
    const h = Math.floor(s / 3600);
    if (h > 0) return `${pad(h)}:${pad(Math.floor((s % 3600) / 60))}:${pad(s % 60)}`;
    return `${pad(Math.floor(s / 60))}:${pad(s % 60)}`;
  }

  /* ===================== 本地 AI 音频转字幕（Whisper，学 live-caption-new） ===================== */
  const HF_MIRROR = "https://hf-mirror.com";
  function b64dec(b64) {
    const bin = atob(b64);
    const len = bin.length;
    const bytes = new Uint8Array(len);
    for (let i = 0; i < len; i++) bytes[i] = bin.charCodeAt(i);
    return bytes;
  }
  let _tf = null;
  function runtimeOk() {
    return typeof chrome !== "undefined" && !!chrome.runtime && !!chrome.runtime.id && typeof chrome.runtime.getURL === "function";
  }
  async function loadTransformers() {
    if (_tf) return _tf;
    if (!runtimeOk()) throw new Error("扩展上下文已断开，请刷新页面（F5）后重试");
    const url = chrome.runtime.getURL("vendor/transformers.min.js");
    _tf = await import(url);
    return _tf;
  }
  /* 创建/复用 Offscreen Document（chrome-extension:// 上下文，多线程 WASM / WebGPU 推理进程）。
     MV3 限制：content script 里 chrome.offscreen 是 undefined，必须发消息给 SW 代为创建。
     关键：创建后必须等 offscreen 的 lc-offscreen-ready 广播（2s 内），确认 listener 已注册才返回 true；
     收不到 ready 直接返回 false 走本地，绝不死等（offscreen 文档创建了但 JS 没加载完 = 消息石沉大海）。 */
  async function ensureOffscreen(forceRecreate) {
    /* 诊断：content script 里 chrome.offscreen 是否可用（MV3 疑点），写入 DOM 供探针读取 */
    try {
      const probe = document.createElement("div");
      probe.id = "lc-cs-diag";
      probe.style.display = "none";
      probe.setAttribute("data-offscreen", (typeof chrome !== "undefined" && chrome.offscreen) ? String(typeof chrome.offscreen.createDocument) : "undefined");
      document.documentElement.appendChild(probe);
    } catch (e) {}
    if (typeof chrome === "undefined" || !chrome.runtime || !chrome.runtime.sendMessage) return false;
    try {
      const resp = await new Promise((resolve) => {
        try {
          chrome.runtime.sendMessage({ type: "lc-ensure-offscreen", force: !!forceRecreate }, (r) => {
            if (chrome.runtime.lastError) { resolve({ ok: false, error: chrome.runtime.lastError.message }); return; }
            resolve(r || { ok: false });
          });
        } catch (e) { resolve({ ok: false, error: (e && e.message) || e }); }
      });
      if (!(resp && resp.ok)) {
        console.warn("[BiliCC] SW 创建 offscreen 失败，回退本地单线程推理：", resp && resp.error);
        return false;
      }
      /* 主动 ping 探测：文档已存在时 offscreen.js 不会重新执行（不会自发 ready），
         必须靠 ping 确认 listener 活着。首建文档时 HTML+脚本还在加载、listener 尚未注册，
         单次 ping + 2s 极易误判"未就绪"而回退本地（慢/像引擎没加载）。
         轮询 ping（每 400ms，最多 5s）：后台已保证每次全新创建（无僵尸复用），
         新文档 1-3s 内必 ready；5s 仍无 ready 说明环境不支持 offscreen，果断放弃不等。 */
      const waitReady = (maxTries) => new Promise((resolve) => {
        let tries = 0;
        const MAX_TRIES = maxTries || 30; // 400ms * 30 ≈ 12s：冷启动/重建文档需 1-3s，给足余量避免误判「不可用」（background.js:131 竞态 bug）
        let iv = null;
        const finish = (v) => {
          if (iv) clearInterval(iv);
          chrome.runtime.onMessage.removeListener(onMsg);
          /* 无论成败都回 ack：成功时让 SW 把本 tab 移出 _offReadyPending（避免竞态残留）；
             失败（5s 超时回退本地）时也清理，避免下次 offscreen ready 仍误转发给已放弃的 tab */
          try { chrome.runtime.sendMessage({ type: "lc-ready-ack" }); } catch (e) {}
          resolve(v);
        };
        const onMsg = (msg) => {
          if (msg && msg.type === "lc-offscreen-ready") { console.log("[BiliCC-DIAG-cs] 收到 lc-offscreen-ready"); finish(true); } // DIAG
        };
        chrome.runtime.onMessage.addListener(onMsg);
        const ping = () => {
          tries++;
          if (tries > MAX_TRIES) { finish(false); return; }
          try { chrome.runtime.sendMessage({ type: "lc-ping" }); } catch (e) { if (tries > MAX_TRIES) finish(false); }
        };
        iv = setInterval(ping, 400);
        ping(); // 立即先 ping 一次（覆盖 offscreen 早已就绪的情况）
      });
      /* 复用路径（无僵尸）文档已就绪，10 次(~4s)足够；强制重建（僵尸替换）走更长 30 次(~12s)冷启动窗口 */
      const ready = await waitReady(forceRecreate ? 30 : 10);
      if (!ready) {
        /* 普通复用请求却探测不到 ready：很可能是「僵尸文档」（SW 仍认为存在，但 JS 崩了/没加载，
           监听不响应 ping）。强制重建一次再试；重建后仍无响应才放弃回退本地。
           注意：正常运行中的文档会立即响应 ping，绝不会被误判为僵尸。 */
        if (!forceRecreate) return ensureOffscreen(true);
        console.warn("[BiliCC] offscreen 重建后仍无响应，回退本地单线程推理");
        return false;
      }
      return true;
    } catch (e) {
      console.warn("[BiliCC] 创建 offscreen 失败，回退本地单线程推理：", e && e.message);
      return false;
    }
  }
  /* 模型下载代理：长连接分块回传（content script 被 CORS 拦 hf-mirror） */
  function modelProxyFetch(url, init) {    return new Promise((resolve, reject) => {
      let port;
      try { port = chrome.runtime.connect({ name: "lc-model-proxy" }); }
      catch (e) { reject(new Error("无法建立模型代理：" + (e.message || e))); return; }
      const chunks = [];
      let meta = null;
      port.onMessage.addListener((msg) => {
        if (msg.type === "meta") {
          meta = msg;
        } else if (msg.type === "chunk") {
          chunks.push(b64dec(msg.data));
        } else if (msg.type === "done") {
          try { port.disconnect(); } catch (e) {}
          if (meta && !meta.ok) {
            reject(new Error("模型文件下载失败（HTTP " + (meta.status || "?") + "），请检查网络能否访问 hf-mirror.com"));
            return;
          }
          const total = chunks.reduce((s, c) => s + c.length, 0);
          const body = new Uint8Array(total);
          let off = 0;
          for (const c of chunks) { body.set(c, off); off += c.length; }
          const headers = new Headers();
          if (meta && meta.contentType) headers.set("content-type", meta.contentType);
          /* 必须回传 content-length：transformers 的 progress_callback 靠它显示百分比 */
          headers.set("content-length", String(total));
          const res = new Response(body, { status: meta ? meta.status : 200, headers });
          tryWriteModelCache(url, res.clone()); /* 下载成功即写缓存（相对 key），刷新/多标签持久命中 */
          resolve(res);
        } else if (msg.type === "error") {
          try { port.disconnect(); } catch (e) {}
          reject(new Error(msg.message || "模型代理失败"));
        }
      });
      port.onDisconnect.addListener(() => {
        if (meta && !meta.ok) return;
        reject(new Error("模型代理连接意外断开"));
      });
      port.postMessage({
        type: "fetch",
        url,
        method: (init && init.method) || "GET",
        headers: init && init.headers ? (init.headers instanceof Headers ? Object.fromEntries(init.headers) : init.headers) : {},
      });
    });
  }
  /* 给 window.fetch 打补丁：transformers.js 内部用 fetch 拉模型，
     hf-mirror.com 被页面 CORS 拦 → 拦截并走扩展代理（学 live-caption-new）。
     注意：onnx 大文件的 resolve 路径会 302 到 us.aws.cdn.hf.co（xet 存储），
     background 代理 follow redirect 拉取（manifest 已授权 *.hf.co / us.aws.cdn.hf.co）。 */
  /* 模型文件写入浏览器缓存（key=【完整 URL】——R277 修正：Cache API 要求合法 scheme，
     相对路径（R272 尝试）在扩展/页面 origin 都会解析成 chrome-extension:// 而 put 报错，
     且 transformers.js 自身的相对路径 match 在扩展环境永远 miss。故统一完整 URL key，
     由 fetch 拦截层（installFetchProxy）命中；content 的 caches 属页面 origin，与
     content 内 transformers.js 的读取同源，闭环。 */
  function tryWriteModelCache(url, res) {
    try {
      if (typeof caches === "undefined") return;
      caches.open("transformers-cache").then((c) => c.put(url, res)).catch(() => {});
    } catch (e) {}
  }
  function installFetchProxy() {
    if (window.__lcCcFetchProxy) return;
    window.__lcCcFetchProxy = true;
    const orig = window.fetch.bind(window);
    window.fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.url;
      if (url && url.indexOf("hf-mirror.com") >= 0) {
        /* 缓存命中层（R277）：完整 URL key 查缓存 → 命中直接返回（刷新/多标签不重下）；
           miss 走代理下载并写缓存。transformers.js 自身的浏览器缓存（相对 key）在扩展环境
           不可用，必须靠这层兜底命中。 */
        try {
          if (typeof caches !== "undefined") {
            const c = await caches.open("transformers-cache");
            const hit = await c.match(url);
            if (hit) return hit;
          }
        } catch (e) {}
        const res = await modelProxyFetch(url, init);
        if (res && res.status === 200) tryWriteModelCache(url, res.clone()); /* 仅完整 200 写缓存（防 206 部分响应污染） */
        return res;
      }
      return orig(input, init);
    };
  }
  /* 繁体→简体（Whisper chinese 默认偏繁体）。
     优先使用 t2s-data.js 的全局完整表（OpenCC 同源 4056 项，content script 先于本文件加载）；
     本表作为兜底（原手写常用字表）。 */
  /* 繁简转换已收敛到 lexicon.js 的 LC_LEXICON.toSimplified（唯一真源，含 fallback 表）；
     此处仅委托，避免 content/offscreen 各维护一份导致漂移（R208）。 */
  function toSimplified(s) {
    return (typeof LC_LEXICON !== "undefined" && LC_LEXICON.toSimplified) ? LC_LEXICON.toSimplified(s) : (s || "");
  }
  /* ArrayBuffer → base64（上传本地音频转写时跨上下文传二进制，避免 JSON 序列化破坏） */
  function bufferToB64(buf) {
    const u8 = new Uint8Array(buf);
    let s = "";
    const CH = 0x8000;
    for (let i = 0; i < u8.length; i += CH) s += String.fromCharCode.apply(null, u8.subarray(i, i + CH));
    return btoa(s);
  }
  /* Uint8Array 小块 → base64（分块上传用，每块 ~1MB，主线程阻塞可忽略） */
  function b64FromU8(u8) {
    let s = "";
    const CH = 0x8000;
    for (let i = 0; i < u8.length; i += CH) s += String.fromCharCode.apply(null, u8.subarray(i, i + CH));
    return btoa(s);
  }

  /* 级别三优化：上传音频分块发送器。
     旧路径 chrome.runtime.sendMessage（广播）——每条 1MB base64 会唤醒 background + 所有标签页 content script 各自 JSON 解析一遍，长音频几十块 = 几十次全局广播。
     新路径 chrome.runtime.connect 长连接 port 点对点传 ArrayBuffer（结构化克隆直传 Uint8Array，免 base64 编解码：省 33% 体积 + 主线程编解码；仅 offscreen 一个接收方，不再广播）。
     两条上传路径发送前都已 ensureOffscreen()，offscreen 必然就绪，port 消息稳定送达。offscreen 不可用（极端崩溃）时 postMessage 抛错自动回退 sendMessage(base64) 旧路径，功能无损。 */
  function makeUploadSender(reqId, settings, opts) {
    let port = null, usePort = false, _acked = false;
    let _ackResolve = null;
    const _ackPromise = new Promise((r) => { _ackResolve = r; });
    /* [R321] online 标记：分块消息带 online:true，offscreen 收齐后走 armOnline（解码驻留）而非完整转写 */
    const _extra = (opts && opts.online) ? { online: true } : {};
    try {
      if (chrome && chrome.runtime && chrome.runtime.connect) {
        port = chrome.runtime.connect({ name: "lc-upload" });
        usePort = !!port;
        if (port) {
          /* 握手：确认对端 offscreen 的 onConnect 已注册（新版代码）。旧版 offscreen 复用时不带此监听，
             握手超时 → 自动回退 sendMessage(base64)，避免分块永远收不齐卡死（最长卡 30 分钟）。 */
          port.onMessage.addListener((m) => {
            if (m && m.type === "lc-upload-ack" && m.reqId === reqId) { _acked = true; _ackResolve(true); }
          });
          try { port.postMessage({ type: "lc-upload-ping", reqId }); } catch (e) {}
        }
      }
    } catch (e) { port = null; usePort = false; }
    return {
      async ready() {
        if (!usePort) return false;
        const ok = await Promise.race([_ackPromise, new Promise((r) => setTimeout(() => r(false), 1500))]);
        if (!ok && port) { try { port.disconnect(); } catch (e) {} usePort = false; }
        if (ok) {
          /* port 直连上传路径不回发 transcribe 命令 → background 的 reqId→tabId 表不会登记本 tab。
             主动上报注册，offscreen 回包（status/segment/done/error/lc-flow）才能兜底路由回来
             （否则被 background 丢弃 → 转写阶段零输出 + 90s 卡死 STUCK）。幂等。 */
          try { chrome.runtime.sendMessage({ type: "lc-content-register" }); } catch (e) {}
        }
        return !!ok;
      },
      post(u8, seq, total, isLast) {
        /* 实测（Edge 151 真机，2026-08-11）：chrome.runtime.Port.postMessage 对 TypedArray 走 JSON 序列化，
           Uint8Array 变成 {0:x,1:y,...} 普通对象 → offscreen 端 instanceof 全不中 →「未知音频数据格式」→
           回退本地单线程（慢 3 倍）。故 port 通道与 sendMessage 回退路径统一发 base64 字符串（可靠）。 */
        let b64 = null;
        const payload = () => (b64 !== null ? b64 : (b64 = b64FromU8(u8)));
        if (usePort && port) {
          try {
            port.postMessage(Object.assign({ type: "chunk", reqId, data: payload(), seq, total, done: isLast, settings }, _extra));
            return;
          } catch (e) { usePort = false; /* 连接中途断开 → 剩余块回退 sendMessage(base64) */ }
        }
        try {
          chrome.runtime.sendMessage(Object.assign({ type: "transcribe-upload", reqId, data: payload(), seq, total, done: isLast, settings }, _extra));
        } catch (e) {}
      },
      close() { if (port) { try { port.disconnect(); } catch (e) {} } }
    };
  }

  /* ===================== 转写进度浮层（HUD）=====================
     转写时页面右下角显示明显的大进度条 + 百分比 + 状态文字，完成/失败自动消失。
     独立于面板（面板里的细条用户注意不到），保证转写进度一定看得见。 */
  let _hudEl = null;
  let _hudStart = 0;
  let _hudTimer = null;
  function _hudElapsed() {
    if (!_hudStart) return "";
    const s = Math.round((Date.now() - _hudStart) / 1000);
    return s >= 60 ? " · 已用 " + Math.floor(s / 60) + "分" + (s % 60) + "秒" : " · 已用 " + s + "秒";
  }
  function showHud(pct, text) {
    try {
      if (!_hudEl) {
        _hudEl = document.createElement("div");
        _hudEl.style.cssText = "position:fixed;right:18px;bottom:18px;z-index:2147483647;width:280px;background:rgba(18,20,26,.94);border:1px solid rgba(255,255,255,.16);border-radius:12px;padding:14px 16px;box-shadow:0 10px 36px rgba(0,0,0,.55);font-family:system-ui,-apple-system,'Segoe UI',sans-serif;";
        _hudEl.innerHTML = '<div class="lc-hud-bar" style="height:14px;background:rgba(255,255,255,.13);border-radius:7px;overflow:hidden;"><i style="display:block;height:100%;width:3%;background:#5b5bd6;border-radius:7px;transition:width .3s;"></i></div><div class="lc-hud-txt" style="margin-top:9px;font-size:13px;color:#d3d7de;line-height:1.5;word-break:break-all;"></div>';
        (document.body || document.documentElement).appendChild(_hudEl);
        if (!_hudStart) _hudStart = Date.now();
        /* 每秒自动刷新"已用时间"：下载/推理卡住时时间仍走动，用户知道没死机 */
        if (_hudTimer) clearInterval(_hudTimer);
        _hudTimer = setInterval(() => {
          const t = _hudEl && _hudEl.querySelector(".lc-hud-txt");
          if (t && t.dataset.base != null) t.textContent = t.dataset.base + _hudElapsed();
        }, 1000);
      }
      const bar = _hudEl.querySelector("i");
      bar.style.width = Math.max(3, Math.min(100, (pct == null || isNaN(pct)) ? 3 : pct)) + "%";
      const txt = _hudEl.querySelector(".lc-hud-txt");
      /* HUD 只显示简短状态（不重复面板内的详细文字）：标签 + 百分比 + 已用时间。
         详细"第 N/M 段 · 已出 K 条 · 本段还差 Xs"留给面板内状态栏。
         分类顺序：出错 > 下载 > 加载模型 > 识别中（出错优先，下载失败应显示"出错"不是"下载中"） */
      const t = text || "";
      let label = "处理中";
      if (/失败|错误|ERR/.test(t)) label = "出错";
      else if (/下载/.test(t)) label = "下载中";
      else if (/模型.*加载|加载模型|接收音频|引擎/.test(t)) label = "加载模型";
      else if (/识别|解码|推理|转写/.test(t)) label = "识别中";
      const pctStr = (pct != null && !isNaN(pct)) ? " " + Math.round(pct) + "%" : "";
      txt.dataset.base = label + pctStr;
      txt.textContent = txt.dataset.base + _hudElapsed();
    } catch (e) {}
  }
  /* 实时字幕条：转写过程中最新识别的一句覆盖式显示在视频下方（类似实时字幕）。
     新句替换旧句，不积累；转写结束隐藏（面板列表已是全量）。 */
  let _liveEl = null;
  function showLiveCaption(text) {
    try {
      if (!text) return;
      if (!_liveEl) {
        _liveEl = document.createElement("div");
        _liveEl.style.cssText = "position:fixed;left:50%;bottom:20%;transform:translateX(-50%);z-index:2147483646;max-width:76%;background:rgba(10,12,20,.88);border-radius:12px;padding:10px 20px;font-size:21px;font-weight:600;color:#fff;text-align:center;line-height:1.6;font-family:system-ui,-apple-system,'PingFang SC','Microsoft YaHei',sans-serif;text-shadow:0 2px 8px rgba(0,0,0,.9);pointer-events:none;transition:opacity .25s;backdrop-filter:blur(10px);box-shadow:0 10px 36px rgba(0,0,0,.5);border:1px solid rgba(255,255,255,.12);";
        (document.body || document.documentElement).appendChild(_liveEl);
      }
      _liveEl.textContent = text;
      _liveEl.style.opacity = "1";
    } catch (e) {}
  }
  function hideLiveCaption() {
    if (_liveEl) {
      try {
        _liveEl.style.opacity = "0";
        setTimeout(() => { try { if (_liveEl) { _liveEl.remove(); _liveEl = null; } } catch (e) {} }, 300);
      } catch (e) { try { _liveEl.remove(); } catch (err) {} _liveEl = null; }
    }
  }

  /* ====== 播放字幕条（live-caption-new 同款效果）：加载字幕/转写完成后，播放时跟随进度显示当前句 ======
     底部居中毛玻璃字幕条，含：
     - 单行/完整切换：无字图标按钮（⇕）点击展开多行历史、再点收起单行；默认单行（记忆 lc_pb_mode）
     - 当前句大字号白字；定稿变小、空闲淡出；完整模式可上翻历史
     独立于转写中的 _liveEl（不冲突）。 */
  let _pbBar = null;
  let _pbCfg = { mode: "single", lastShown: null, lastIdx: -2, captions: [], seek: null, onReload: null, dur: 0, pos: null, lastFillPct: -1, lastTimeStr: null };
  const PB_CSS = `
    .lcp-pb { position: fixed; left: 50%; transform: translateX(-50%); bottom: 80px; width: min(680px, 92vw);
      background: rgba(12,14,22,.92); color: #fff; border: 1px solid rgba(255,255,255,.16); border-radius: 16px;
      padding: 0; z-index: 2147483645; font-family: system-ui,-apple-system,"PingFang SC","Microsoft YaHei",sans-serif;
      backdrop-filter: blur(14px); box-shadow: 0 16px 48px rgba(0,0,0,.6); display: none; overflow: hidden; }
    .lcp-pb.on { display: block; }
    .lcp-pb .pb-head { display: flex; align-items: center; gap: 8px; padding: 8px 12px; cursor: move;
      border-bottom: 1px solid rgba(255,255,255,.08); user-select: none; }
    .lcp-pb .pb-grip { color: rgba(255,255,255,.4); font-size: 14px; line-height: 1; }
    .lcp-pb .pb-title { font-size: 13px; font-weight: 600; flex: 1; }
    .lcp-pb .pb-actions { display: flex; gap: 6px; }
    .lcp-pb .pb-btn { width: 28px; height: 28px; border: none; border-radius: 7px; background: rgba(255,255,255,.1);
      color: #e8eaf3; font-size: 14px; cursor: pointer; display: inline-flex; align-items: center; justify-content: center; }
    .lcp-pb .pb-btn:hover { background: rgba(255,255,255,.22); }
    .lcp-pb .pb-cur { padding: 14px 18px; font-size: 24px; line-height: 1.6; min-height: 32px; text-align: center; white-space: pre-line;
      word-break: break-all; }
    .lcp-pb .pb-cur.empty { display: none; }
    .lcp-pb .pb-log { display: none; max-height: 46vh; overflow-y: auto; padding: 6px 8px 10px; }
    .lcp-pb.mode-full .pb-log { display: block; }
    .lcp-pb .pb-item { display: flex; gap: 10px; padding: 7px 10px; border-radius: 8px; cursor: pointer; align-items: flex-start;
      transition: background .15s; }
    .lcp-pb .pb-item:hover { background: rgba(255,255,255,.06); }
    .lcp-pb .pb-item.cur { background: rgba(91,91,214,.22); }
    .lcp-pb .pb-ts { flex: 0 0 auto; font-size: 12px; color: rgba(255,255,255,.45); font-variant-numeric: tabular-nums;
      padding-top: 3px; font-family: monospace; white-space: nowrap; }
    .lcp-pb .pb-tx { flex: 1; font-size: 15px; line-height: 1.5; word-break: break-all; white-space: pre-line; }
    .lcp-pb .pb-item.cur .pb-tx { color: #fff; }
    .lcp-pb .pb-time { display: flex; align-items: center; gap: 10px; padding: 8px 14px 12px; }
    .lcp-pb .pb-timebar { flex: 1; height: 6px; background: rgba(255,255,255,.12); border-radius: 3px; cursor: pointer;
      position: relative; }
    .lcp-pb .pb-timebar i { position: absolute; left: 0; top: 0; height: 100%; background: #5b5bd6; border-radius: 3px; width: 0%; }
    .lcp-pb .pb-timetxt { font-size: 12px; color: rgba(255,255,255,.5); font-variant-numeric: tabular-nums; font-family: monospace; white-space: nowrap; }
  `;
  function _pbEnsure() {
    if (_pbBar) return _pbBar;
    const style = document.createElement("style");
    style.id = "lcp-pb-style";
    style.textContent = PB_CSS;
    document.documentElement.appendChild(style);
    _pbBar = document.createElement("div");
    _pbBar.className = "lcp-pb";
    _pbBar.innerHTML = '<div class="pb-head" data-role="pb-head"><span class="pb-grip">⠿</span><span class="pb-title">字幕</span><span class="pb-actions"><button class="pb-btn pb-reload" type="button" title="重新加载字幕条">↻</button><button class="pb-btn pb-expand" type="button" title="展开 / 收起完整字幕">▾</button></span></div><div class="pb-cur empty" data-role="pb-cur"></div><div class="pb-log" data-role="pb-log"></div><div class="pb-time"><div class="pb-timebar" data-role="pb-timebar"><i data-role="pb-fill"></i></div><span class="pb-timetxt" data-role="pb-timetxt">00:00 / 00:00</span></div>';
    document.documentElement.appendChild(_pbBar);
    const head = _pbBar.querySelector('[data-role="pb-head"]');
    const expandBtn = _pbBar.querySelector(".pb-expand");
    const reloadBtn = _pbBar.querySelector(".pb-reload");
    const timebar = _pbBar.querySelector('[data-role="pb-timebar"]');
    expandBtn.addEventListener("click", () => {
      _pbCfg.mode = _pbCfg.mode === "full" ? "single" : "full";
      _pbBar.classList.toggle("mode-full", _pbCfg.mode === "full");
      try { chrome.storage.local.set({ lc_pb_mode: _pbCfg.mode }); } catch (e) {}
    });
    reloadBtn.addEventListener("click", () => { try { if (_pbCfg.onReload) _pbCfg.onReload(); } catch (e) {} });
    timebar.addEventListener("click", (e) => {
      const rect = timebar.getBoundingClientRect();
      const ratio = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width));
      if (_pbCfg.seek && _pbCfg.dur > 0) _pbCfg.seek(ratio * _pbCfg.dur);
    });
    try { chrome.storage.local.get("lc_pb_mode", (r) => {
      _pbCfg.mode = (r && r.lc_pb_mode) === "full" ? "full" : "single";
      if (_pbBar) _pbBar.classList.toggle("mode-full", _pbCfg.mode === "full");
    }); } catch (e) {}
    /* 拖拽：按住标题栏移动，位置持久化（lc_pb_pos） */
    let drag = null;
    head.addEventListener("mousedown", (e) => {
      if (e.target.closest(".pb-btn")) return;
      const rect = _pbBar.getBoundingClientRect();
      drag = { dx: e.clientX - rect.left, dy: e.clientY - rect.top };
      _pbBar.style.transform = "none";
      _pbBar.style.bottom = "auto";
      e.preventDefault();
    });
    document.addEventListener("mousemove", (e) => {
      if (!drag) return;
      let x = e.clientX - drag.dx, y = e.clientY - drag.dy;
      x = Math.max(4, Math.min(window.innerWidth - _pbBar.offsetWidth - 4, x));
      y = Math.max(4, Math.min(window.innerHeight - _pbBar.offsetHeight - 4, y));
      _pbBar.style.left = x + "px";
      _pbBar.style.top = y + "px";
    });
    document.addEventListener("mouseup", () => {
      if (!drag) return; drag = null;
      try { _pbCfg.pos = { x: _pbBar.offsetLeft, y: _pbBar.offsetTop }; chrome.storage.local.set({ lc_pb_pos: _pbCfg.pos }); } catch (e) {}
    });
    try { chrome.storage.local.get("lc_pb_pos", (r) => {
      if (r && r.lc_pb_pos) {
        _pbCfg.pos = r.lc_pb_pos;
        _pbBar.style.left = _pbCfg.pos.x + "px";
        _pbBar.style.top = _pbCfg.pos.y + "px";
        _pbBar.style.transform = "none";
        _pbBar.style.bottom = "auto";
      }
    }); } catch (e) {}
    /* [Q1-优化] 缓存常用子节点，消除每帧 querySelector（showPlaybackCaption 60fps 每帧 3 次 DOM 遍历） */
    _pbCfg._curEl = _pbBar.querySelector('[data-role="pb-cur"]');
    _pbCfg._fillEl = _pbBar.querySelector('[data-role="pb-fill"]');
    _pbCfg._ttEl = _pbBar.querySelector('[data-role="pb-timetxt"]');
    _pbCfg._logEl = _pbBar.querySelector('[data-role="pb-log"]');
    return _pbBar;
  }
  function _fmtTime(s) {
    s = Math.max(0, Math.floor(s || 0));
    const m = Math.floor(s / 60), sec = s % 60;
    return (m < 10 ? "0" + m : m) + ":" + (sec < 10 ? "0" + sec : sec);
  }
  /* 注入完整字幕列表（可点击跳转）；并记住 seek 回调与重新加载回调 */
  function pbSetData(captions, seek, onReload) {
    _pbCfg.captions = captions || [];
    _pbCfg.seek = seek || null;
    _pbCfg.onReload = onReload || null;
    if (!_pbCfg.captions.length) { pbHide(); return; }
    const bar = _pbEnsure();
    _renderList();
    hideLiveCaption(); /* 播放字幕条出现时，隐藏转写中实时弹窗，避免双重显示冲突 */
    bar.classList.add("on");
    if (_pbCfg.pos) { bar.style.left = _pbCfg.pos.x + "px"; bar.style.top = _pbCfg.pos.y + "px"; bar.style.transform = "none"; bar.style.bottom = "auto"; }
  }
  /* [Q1-优化] 播放条列表渲染：增量 + 分帧（每帧 60 行），彻底消除「流式每片全量重建千行 DOM」的主线程冻结。
     前缀稳定（start 首尾一致）→ 只 append 新增行；否则清空分帧重建。行为与旧全量重建等价：bar._items 为最终全量缓存。 */
  let _pbRenderRaf = 0;
  function _pbAppendRows(log, caps, fromIdx, bar) {
    const CHUNK = 60;
    const step = () => {
      const end = Math.min(caps.length, fromIdx + CHUNK);
      const frag = document.createDocumentFragment();
      for (let i = fromIdx; i < end; i++) {
        const c = caps[i];
        const it = document.createElement("div");
        it.className = "pb-item";
        it.dataset.start = c.start;
        it.dataset.idx = i;
        const ts = document.createElement("span");
        ts.className = "pb-ts";
        ts.textContent = _fmtTime(c.start);
        const tx = document.createElement("span");
        tx.className = "pb-tx";
        tx.textContent = c.text || "";
        it.appendChild(ts);
        it.appendChild(tx);
        it.addEventListener("click", () => { if (_pbCfg.seek) _pbCfg.seek(Number(c.start) + 0.01); });
        frag.appendChild(it);
      }
      log.appendChild(frag);
      fromIdx = end;
      if (fromIdx < caps.length) { _pbRenderRaf = requestAnimationFrame(step); }
      else { bar._items = Array.from(log.children); }
    };
    step();
  }
  function _renderList() {
    const bar = _pbBar; if (!bar) return;
    if (_pbRenderRaf) { cancelAnimationFrame(_pbRenderRaf); _pbRenderRaf = 0; }
    const log = _pbCfg._logEl || bar.querySelector('[data-role="pb-log"]');
    const caps = _pbCfg.captions || [];
    const r = log.children.length;
    const prefixOk = r > 0 && caps.length >= r &&
      String(caps[0].start) === log.children[0].dataset.start &&
      String(caps[r - 1].start) === log.children[r - 1].dataset.start;
    if (prefixOk) {
      _pbAppendRows(log, caps, r, bar);   /* 尾部扩展：只渲染新增行（O(新增)） */
    } else {
      log.textContent = "";
      bar._items = [];
      if (caps.length) _pbAppendRows(log, caps, 0, bar);
    }
  }
  /* 实时更新：当前句（持久化不闪）、高亮列表对应行、时间条 */
  function showPlaybackCaption(text, idx, curT, dur) {
    try {
      if (!_pbEnabled) { pbHide(); return; }
      const bar = _pbEnsure();
      hideLiveCaption(); /* 播放字幕条出现时，隐藏转写中实时弹窗 */
      bar.classList.add("on");
      const cur = _pbCfg._curEl || bar.querySelector('[data-role="pb-cur"]');
      if (text && text.trim()) {
        if (text !== _pbCfg.lastShown) { _pbCfg.lastShown = text; cur.textContent = text; }
        cur.classList.remove("empty");
      } else {
        /* 无匹配字幕（静音/漏段空档）：清空并隐藏当前句，绝不复用上一条——否则空档期会重复显示
           "前面时间戳的字幕"，被误读为时间戳没重排（R160 修复） */
        if (_pbCfg.lastShown) { _pbCfg.lastShown = null; cur.textContent = ""; }
        cur.classList.add("empty");
      }
      const items = bar._items || [];
      if (idx !== _pbCfg.lastIdx) { /* 仅在当前句变化时改高亮+滚动，避免每帧拖拽列表 */
        _pbCfg.lastIdx = idx;
        items.forEach((it, i) => { it.classList.toggle("cur", i === idx); });
        if (idx >= 0 && bar.classList.contains("mode-full")) {
          const ait = items[idx];
          if (ait) ait.scrollIntoView({ block: "center" });
        }
      }
      if (curT != null) {
        if (dur != null && !isNaN(dur)) _pbCfg.dur = dur;
        const total = _pbCfg.dur || 0;
        const pct = total > 0 ? Math.min(100, (curT / total) * 100) : 0;
        /* [R336] 性能：播放条 backdrop-filter:blur(14px) 每帧重算模糊层极耗 GPU。
           原实现每帧(60fps)无条件写 fill.style.width + tt.textContent → 视频区域每帧重新合成模糊层 →
           视频掉帧/卡顿（用户报"网页卡顿/视频被暂停""出进度导致卡一下"）。
           改为仅当显示值真正变化时才写 DOM：百分比取整、时间文本按秒量化，消除每帧重合成。 */
        const pctInt = Math.round(pct);
        if (pctInt !== _pbCfg.lastFillPct) {
          _pbCfg.lastFillPct = pctInt;
          const fill = _pbCfg._fillEl || bar.querySelector('[data-role="pb-fill"]');
          if (fill) fill.style.width = pctInt + "%";
        }
        const tStr = _fmtTime(curT) + " / " + _fmtTime(total);
        if (tStr !== _pbCfg.lastTimeStr) {
          _pbCfg.lastTimeStr = tStr;
          const tt = _pbCfg._ttEl || bar.querySelector('[data-role="pb-timetxt"]');
          if (tt) tt.textContent = tStr;
        }
      }
    } catch (e) {}
  }
  function pbHide() {
    _pbCfg.lastShown = null;
    _pbCfg.lastFillPct = -1;   /* [R336] 复位节流缓存，下次显示立即刷新进度 */
    _pbCfg.lastTimeStr = null;
    if (_pbBar) {
      try {
        _pbBar.classList.remove("on");
        const cur = _pbBar.querySelector('[data-role="pb-cur"]');
        if (cur) { cur.textContent = ""; cur.classList.add("empty"); }
      } catch (e) {}
    }
  }
  function hidePlaybackCaption() { pbHide(); }
  /* 新一批字幕加载时重置（清空当前行，跟随新字幕时间轴）；保留条带本体与模式偏好 */
  function resetPlaybackBar() { pbHide(); }
  /* 播放字幕条总开关（chrome.storage lc_pb_enabled，默认开）：关闭后不再显示，且立即隐藏当前条 */
  let _pbEnabled = true;
  function pbEnabled() { return _pbEnabled; }
  function setPlaybackBarEnabled(on) {
    _pbEnabled = !!on;
    if (!_pbEnabled) hidePlaybackCaption();
    try { chrome.storage.local.set({ lc_pb_enabled: _pbEnabled }); } catch (e) {}
  }
  try { chrome.storage.local.get("lc_pb_enabled", (r) => { _pbEnabled = (r && r.lc_pb_enabled) !== false; if (!_pbEnabled) hidePlaybackCaption(); }); } catch (e) {}


  function hideHud() {
    if (_hudTimer) { clearInterval(_hudTimer); _hudTimer = null; }
    if (_hudEl) { try { _hudEl.remove(); } catch (e) {} _hudEl = null; }
    _hudStart = 0;
    hideLiveCaption(); /* 转写结束，实时字幕条一起隐藏 */
  }
  /* 环节诊断格式化：转写每步的真实数据（offscreen 记录，出错时随消息带回）。
     展示为多行"步骤 → 结果"，让用户看到到底卡在哪一环、每一环拿到什么。 */
  function fmtDiag(diag) {
    try {
      if (!diag || !diag.length) return "";
      return diag.map((d, i) => (i + 1) + "." + (d.s || "?") + " → " + (d.ok ? "✓ " : "✗ ") + (d.d || "")).join("  ");
    } catch (e) { return ""; }
  }
  function _hudFmt(s) {
    s = Math.max(0, Math.round(s));
    return s >= 60 ? Math.floor(s / 60) + "分" + (s % 60) + "秒" : s + "秒";
  }
  /* 本次识别耗时统计（用户需求 2026-08-08）：
     每次转写开始记录 _aiElapsedStart，完成提示末尾追加「本次识别共用时xx」，
     与「已导出xx条字幕」并列、一眼可见。复用 _hudFmt 格式（秒/分+秒）。 */
  let _aiElapsedStart = 0;
  function markTranscribeStart() { _aiElapsedStart = Date.now(); }
  /* [R346] 识别期间隐藏 B站 原生字幕，避免与 AI 字幕浮层混在一起（用户反馈"应该清楚原来的字幕"）。
     隐藏时记录元素原始内联 display（含用户自己关掉的 'none'），恢复时原样还原——既不强制常显，
     也不会把用户关掉的字幕误重新打开。覆盖新老播放器字幕容器；识别所有退出路径都会恢复，不会卡死隐藏。 */
  function setNativeSubtitleHidden(hidden) {
    try {
      const sels = ".bpx-player-subtitle-wrap, .bilibili-player-video-subtitle, .bpx-player-subtitle, .bpx-player-subtitle-area";
      document.querySelectorAll(sels).forEach((el) => {
        if (!el) return;
        if (hidden) {
          el._lcPrevDisp = el.style.display; /* 记录隐藏前状态（含 'none'=用户本就关） */
          if (el.style.display !== "none") el.style.display = "none";
        } else if (el._lcPrevDisp !== undefined) {
          el.style.display = el._lcPrevDisp; el._lcPrevDisp = undefined; /* 精确还原用户原状态 */
        }
      });
    } catch (e) {}
  }

  /* 分段内估计进度驱动（解决「一卡一下出一点」+「seg=300 整段看不到进度」）：
     Whisper 在单个分段推理期间不发任何进度消息，导致进度条停在 3%（或 seg=300 时整段 0%）直到该段结束才跳。
     这里用「已用时 / 预计总时长」按时间线性推一个估计进度（封顶 95%），与真实分段进度取较大值，
     让进度条在任意分段长度下都连续推进、看起来不卡。真实分段/完成消息到达时通过 setProgress 抬高下限并覆盖。 */
  let _estProg = null;
  let _estRaf = 0;
  let _estLastDomMs = 0;  /* DOM 更新节流：上次刷视图的时间戳 */
  let _estLastMsgMs = 0;   /* 心跳：上次收到 offscreen 消息的时间戳（防静默崩溃时进度条永远跑） */
  const _EST_DOM_INTERVAL = 100;  /* 进度条 DOM 最多 10fps 更新（计算仍每帧跑，保证估计值准确） */
  const _EST_STALE_MS = 120000;  /* 心跳超时：120s 无任何 offscreen 消息 → 判定静默挂起 */
  /* 每帧按「已用时 / 预计总时长」线性推算估计进度（封顶 95%），与真实分段进度取较大值。
     用 rAF 而非 setInterval：转写期间平滑跟随，进度条肉眼可见地连续推进，不再"卡住"；
     offscreen 推理在独立文档、不占 content 主线程，rAF 不会被推理阻塞。
     ★ DOM 写入节流到 ~10fps：style.width + classList 每秒只写 10 次（而非 60 次），长视频大幅减少主线程开销。 */
  function _estTick() {
    const p = _estProg; if (!p) return;
    const active = p.panel._transcribing || p.panel.busy;
    if (!active || p.panel._progFinal) { stopEstProgress(); return; }
    /* ★ 心跳检测：offscreen 超过 120s 无任何消息推送（status/segment/done/error），
       判定为静默挂起（OOM/被浏览器杀掉/异常退出）→ 停止进度条 + 提示用户。
       首次启动时 _estLastMsgMs=0 不触发（模型下载/解码阶段可能很久没消息）。 */
    if (_estLastMsgMs > 0 && (Date.now() - _estLastMsgMs) > _EST_STALE_MS) {
      console.warn("[BiliCC] offscreen 已 " + Math.round((Date.now() - _estLastMsgMs)/1000) + "s 无响应，判定为静默挂起");
      try { p.panel.setStatus("⚠ 推理进程无响应（可能内存不足），请刷新页面后重试", true); } catch(e) {}
      try { p.panel.setProgress(null); } catch(e) {}  /* 强制关闭进度条 */
      return;
    }
    const el = Date.now() - p.start;
    const pct = Math.min(95, (el / p.totalMs) * 100);
    const shown = Math.max(p.panel._realPct || 0, pct);
    /* 节流：计算每帧跑（保证 estimate 准确），但 DOM 只在间隔 >= 100ms 时才写 */
    const now = Date.now();
    if (shown < 100 && now - _estLastDomMs >= _EST_DOM_INTERVAL) {
      _estLastDomMs = now;
      p.panel.setProgress(shown);
    }
    _estRaf = requestAnimationFrame(_estTick);
  }
  function startEstProgress(panel, durationSec, settings) {
    stopEstProgress();
    if (!panel) return;
    const est = estimateTranscribeSec(durationSec, settings);
    const totalMs = (est && est > 0 ? est : Math.max(30, (durationSec > 0 ? durationSec : 60) * 2)) * 1000;
    panel._realPct = 0; panel._progFinal = false; panel._estActive = true;
    _estLastDomMs = 0;  /* 重置节流时间戳 */
    _estLastMsgMs = 0;   /* 重置心跳：启动时不算超时（模型下载/解码阶段可能很久没消息） */
    _estProg = { panel, start: Date.now(), totalMs };
    _estRaf = requestAnimationFrame(_estTick);
  }
  function stopEstProgress() {
    if (_estRaf) cancelAnimationFrame(_estRaf);
    _estRaf = 0;
    if (_estProg && _estProg.panel) _estProg.panel._estActive = false;
    _estProg = null;
  }
  /* 心跳戳：收到 offscreen 任何消息时调用，证明推理进程还活着。
     被 transcribeViaOffscreen 的 listener（status/segment/done/error）统一调用。 */
  function pokeEstProgress() { _estLastMsgMs = Date.now(); }
  function transcribeElapsedNote() {
    if (!_aiElapsedStart) return "";
    return " · 本次识别共用时" + _hudFmt((Date.now() - _aiElapsedStart) / 1000);
  }
  /* 实时用时秒表（用户需求 2026-08-08）：转写中 setStatus 自动追加「 · 用时:xxs」，
     每秒随 offscreen 状态推送刷新，让用户实时看到识别耗时在走。 */
  function transcribeLiveElapsed() {
    if (!_aiElapsedStart) return "";
    const s = Math.max(0, Math.round((Date.now() - _aiElapsedStart) / 1000));
    return " · 用时:" + s + "s";
  }
  /* ===================== [R321] 在线按需识别调度（纯逻辑，可单测） =====================
     seek 驱动：读播放进度 → 定位窗口 → 未缓存才请求识别（识别过的不再重复）；
     用户乱点进度 = 无序单窗识别（立即出该段字幕）；稳定 2.5s 后从头线性补齐。 */
  function onlineWindowSec(chunkLen) {
    const c = (chunkLen && chunkLen >= 5) ? chunkLen : 30; /* 缺省 30 = offscreen _segWin 同式 */
    return Math.max(5, Math.min(c - 2, 20)); /* 与 offscreen _segWin 同式（R318） */
  }
  /* [R349] VAD 窗判定：窗 [wStart,wEnd] 是否与任一语音块重叠（能量判定）。
     无语音块数据（VAD 不可用/全静音）→ 返回 true（不拦截，回退旧行为）。 */
  function onlineWindowHasSpeech(blocks, wStart, wEnd) {
    if (!blocks || !blocks.length) return true;
    for (let i = 0; i < blocks.length; i++) {
      const b = blocks[i];
      if (b.end > wStart && b.start < wEnd) return true;
    }
    return false;
  }
  function onlineWinIdx(t, win) { return Math.max(0, Math.floor(t / win)); }
  function onlineWinRange(idx, win, dur) {
    return { start: idx * win, end: Math.min((idx + 1) * win, dur) };
  }
  /* [R348] 解码窗向后重叠秒数：给 SenseVoice 跨窗上下文，避免硬边界把"对外贸易秩序，商务部可以"
     这类跨窗短语整段切丢（"少了内容"根因）。回包用 onlineKeepCore 只留核心段、丢弃重叠尾巴，
     既不重复、又让边界内容因有上下文被完整识别进本窗核心段。 */
  const ONLINE_OVERLAP_SEC = 1.5;
  const ONLINE_PRE_CTX_SEC = 0.15; /* [R351] 语音段解码前预上下文：首语音块起点前留极小余量，防 VAD 切词头 */
  /* [R351] 窗内语音段解码范围：取窗内语音块交集，解码 [首块起−预上下文, 末块止+重叠]，跳过窗内静音
     （省算力+降幻觉）；保留末块向后重叠给下一窗跨窗断句上下文。无语音块 → 返回 null（调用方标空跳过）。 */
  function onlineDecodeSpan(blocks, rStart, rEnd, dur, preCtx, overlap) {
    if (!blocks || !blocks.length) return { start: rStart, end: Math.min(dur, rEnd + overlap) }; /* 无 VAD → 回退整窗 */
    const _in = blocks.filter((b) => b.end > rStart && b.start < rEnd);
    if (!_in.length) return null; /* 窗内无语音 → 跳过 */
    const _b0 = _in[0].start, _b1 = _in[_in.length - 1].end;
    return { start: Math.max(rStart, _b0 - preCtx), end: Math.min(dur, Math.min(rEnd + overlap, _b1 + overlap)) };
  }
  /* [R348] 从一次（带重叠的）解码回包里，只保留属于本窗核心 [idx*win, (idx+1)*win] 的段，
     丢弃重叠尾巴（属于下一窗）。纯函数，便于独立回归测试。 */
  function onlineKeepCore(chunks, idx, win, dur) {
    const coreEnd = Math.min((idx + 1) * win, dur);
    const out = [];
    for (let i = 0; i < chunks.length; i++) {
      const c = chunks[i];
      const s = (c && c.start != null) ? c.start : 0;
      if (s < coreEnd) out.push(c);
    }
    return out;
  }
  /* 从头找第一个「未缓存且未在飞」的窗口（线性补齐用）；没有返回 null */
  function onlineNextBackfill(cache, inflight, totalIdx) {
    for (let i = 0; i <= totalIdx; i++) {
      if (!cache.has(i) && !inflight.has(i)) return i;
    }
    return null;
  }
  /* [R347] 在 [loIdx, hiIdx] 索引区间内找第一个「未缓存且未在飞」的窗口（已播范围内优先补缺）。
     无空缺返回 null。用于「用户已播放进度范围存在空缺就补充识别」。 */
  function onlineNextGapInRange(cache, inflight, loIdx, hiIdx) {
    if (loIdx > hiIdx) return null;
    for (let i = loIdx; i <= hiIdx; i++) {
      if (!cache.has(i) && !inflight.has(i)) return i;
    }
    return null;
  }
  /* [R349] 即时识别调度优先级（从高到低）：
     ① 当前播放位置(target，最高级，首句最快) → ② 用户点击的某段(clickFill) →
     ③ 从起始进度(anchor)向前到结尾的前向补洞(fwdCursor→totalIdx) →
     ④ 前段空缺回补(0→anchorIdx-1)。offscreen 单区间并发 → 每拍至多一个新请求。 */
  function pickNextWindow(o, t, win, totalIdx) {
    const target = onlineWinIdx(t, win);
    if (!o.cache.has(target) && !o.inflight.has(target)) return target;       /* ① 当前进度 */
    if (o.clickFill) {                                                          /* ② 点击段 */
      const g = onlineNextGapInRange(o.cache, o.inflight, o.clickFill.lo, o.clickFill.hi);
      if (g == null) o.clickFill = null;                                        /* 该段补齐 → 清标记 */
      else return g;
    }
    if (o.fwdCursor <= totalIdx) {                                              /* ③ 前向补洞 */
      const g = onlineNextGapInRange(o.cache, o.inflight, o.fwdCursor, totalIdx);
      if (g == null) { o.fwdCursor = totalIdx + 1; }                            /* 前向完 → 进入回补 */
      else {
        /* [R349] 静音地平线：前向已越过已播范围且连续 ≥3 静音窗 → 证实无人声段，停止前向（转 ④ 回补前段），不浪费识别静音尾 */
        const playedMaxIdx = onlineWinIdx(o.playedMax, o.win);
        if (o.fwdCursor > playedMaxIdx && (o.silentRun || 0) >= 3) { o.fwdCursor = totalIdx + 1; }
        else { return g; }
      }
    }
    if (o.anchorIdx > 0) {                                                      /* ④ 前段回补 */
      const g = onlineNextGapInRange(o.cache, o.inflight, 0, o.anchorIdx - 1);
      if (g != null) return g;
    }
    return null;
  }
  /* [R349] 二次识别沿用「字数多的那一版」：同一窗被识别两次（点击强制重识/前后向都命中），
     保留总字数更多的合集，完善内容而非重叠或完全替换；静音窗(空)被新内容覆盖、旧内容不被空结果冲掉。 */
  function mergeWindowCache(o, idx, chunks) {
    const prev = o.cache.get(idx);
    if (!prev || !prev.length) { o.cache.set(idx, chunks || []); return; }
    if (!chunks || !chunks.length) return; /* 已有内容，新结果静音 → 保留旧 */
    const pc = prev.reduce((s, c) => s + (c.text || "").length, 0);
    const nc = chunks.reduce((s, c) => s + (c.text || "").length, 0);
    if (nc >= pc) o.cache.set(idx, chunks); /* 沿用字数多的 */
  }
  /* [R342] 即时转字幕合集重建：按窗口序号遍历 o.cache。
     窗口由 onlineWinRange 产出、连续不重叠（idx*win ~ (idx+1)*win）→ 窗号序 = 时间序。
     每个窗只取一次 → 天然「时间戳顺序 + 整窗去重」（异步乱序回包只改变位置、不重复）；
     新窗（尾段/晚到窗）按窗号自然落在正确时间位，实现「尾段没重复则加新的 / 没识别出来的按时间凑插入」。 */
  function rebuildOnlineCaps(o) {
    let maxIdx = o.totalIdx || 0;
    for (const k of o.cache.keys()) if (k > maxIdx) maxIdx = k;
    const out = [];
    for (let i = 0; i <= maxIdx; i++) {
      const c = o.cache.get(i);
      if (c && c.length) for (let k = 0; k < c.length; k++) out.push(c[k]);
    }
    return out;
  }
  /* 转写完成统计：总耗时 + 音频时长 + 实时倍率（音频秒/耗时秒），显示 4s 后自动消失 */
  function finishTranscribeHud(duration) {
    try {
      const totalSec = _hudStart ? Math.round((Date.now() - _hudStart) / 1000) : 0;
      const durSec = (duration != null && isFinite(duration)) ? Math.round(duration) : 0;
      let rateTxt = "";
      if (totalSec > 0 && durSec > 0) {
        const rate = durSec / totalSec;
        rateTxt = " · " + (rate >= 10 ? rate.toFixed(1) : rate.toFixed(2)).replace(/\.?0+$/, "") + "x 实时";
      }
      /* [B5] 完成态：HUD 显示 4s 后自动消失（原实现只算 rateTxt 不显示不隐藏 → 浮层常驻 + 1Hz 定时器泄漏） */
      const t = _hudEl && _hudEl.querySelector(".lc-hud-txt");
      if (t) t.textContent = "✅ 转写完成" + rateTxt;
      setTimeout(() => { hideHud(); }, 4000);
    } catch (e) {}
  }

  /* 括号占位词：Whisper 把背景音乐/音效误识成 (大陆)(大王) 这类括号词。
     整条就是括号词（1 个或多个，内部是 ≤6 字短词、无标点）→ 视为占位删除。
     混合了真实文本的（如 "(打拼)你不要死了"）保守保留。与 offscreen.js 同逻辑。 */
  /* 纠错 / 相似度 / 散词检测统一走 lexicon.js（LC_LEXICON.*），本文件不放词表数据 */

  function isPlaceholderText(text) {
    if (!text) return false;
    const t = text.replace(/\s+/g, "");
    if (!t || t.length > 20) return false;
    if (!/^([（(][^（）()]*[）)])+$/.test(t)) return false;
    const inner = t.replace(/[（()）]/g, "");
    if (!inner || inner.length > 6) return false;
    if (/[，。！？、；：""''…—]/.test(inner)) return false;
    return true;
  }

  /* ===================== AI 转写设置（用户可调模型与参数） ===================== */
  /* 设置存储 schema 版本：旧版存储（无 ver）沿用旧默认 noSpeech=0.6，会盖掉新默认 0.4 导致漏识。
     迁移逻辑见 loadAISettings：无 ver 的旧存储自动采用新默认 noSpeech，其余字段保留用户选择。 */
  const SETTINGS_VER = 18; /* v16→v17：修复「坏组合」——tiny 模型 + 过滤关（2026-08-11 用户 160 条字幕被毁实拍）。默认仍 small（质量铁律）；一键配置⚡极速档可随时切 tiny。v18：threads 4→2 顺滑优先（见下方迁移注释）。 */
  /* [R316] 代码版本：随每次发布递增，显示在设置面板底部。MV3 不热更 → 用户最常踩的伪 bug 就是
     "没 reload 顶旧代码"。面板可见版本号后，reload 前后一对照就知道是否真的更新了。
     [R323] 顶到 r322：R322 预热（页面打开即静默 arm）+ 进度可见化修复。
     [R324] 顶到 r324：offscreen 首段预算 150s + 线程阶梯回升（治"5:43 视频被 1 线程拖 25 分钟的降级陷阱"）。
     [R325] 顶到 r325：完整转写复用预热音频时跳过下载循环（R322 只改提示没跳循环）+ 转写前等预热完成。
     [R326] 顶到 r326：识别引擎从下拉框改为两个分开的切换按钮（通用·Whisper / 专用·SenseVoice），
     专属参数组随引擎显隐切换（不再灰显占位）。
     [R327] 顶到 r327：引擎配置隔离——每个引擎独立一套配置+滑块位置（_engineCfg 快照），切换时整套切换。
     [R328] 顶到 r328：修"设置面板实际用不了"——applyIntent 模块级定义裸引用 settings（无该全局变量），
     面板一打开即 ReferenceError（真机 E2E pageerror 实锤）；改为显式传参 st，6 处调用点全部 applyIntent(settings)。
     [R329] 顶到 r329：用户自定义档——把当前四意图滑块位置一键缓存成「自定义 N」档（与内置档同构、持久化
     lc_ai_user_presets、可一键套用/✎更新/🗑删除），syncPresetActive 支持 user: 高亮。
     [R331] 顶到 r331：按 80s 真实音频参数扫描矩阵（bench4dim/db.json，41 条）纠正一键模式——
     SV 的 chunkLength 恒 10s（小窗又快又全：c10 RTF0.165/365字 vs c20 RTF0.221/344字最漏，大窗=慢+漏）；
     Whisper 快端 chunkLength 取 5 的倍数 25（原 cp25→23 怪值）。
     [R332] 顶到 r332：审计"参数设置→执行"链路，修「设置≠执行」：① offscreen _asrParams stride
     `||3` 把重叠=0 顶成 3（Whisper 主路径永远重叠出重复字幕）；② content 本地回退 stride 同款 `||3`；
     ③ Whisper 快端 25/23 均被 _asrParams 封顶夹成 20 → 快端统一 20（显示=执行）。
     [R333] 顶到 r333：SV 扫描矩阵扩至 57 条（补 stride 2/4、chunk 12/15/18，db.json 全量更新）；
     块长滑块有效范围收窄 5~20（>20 被执行层夹回 20；实测 20s 窗漏字最多）；过滤矩阵证实
     「过滤关=不滤 / 开=滤脏不误杀」四档参数真实有效。 */
  const CODE_VER = "20260817-r354-revertR353"; /* R353：复用音频转字幕既有 splitBySegLen（sensevoice-worker.js）做归窗切句+插值，替换 R352 错的 segmentCaptions，修复 2s 碎片退化 */
  /* [R320] 默认值/模型表/模型链/时长自适应分档已收敛到 settings-common.js（content_scripts 数组里
     排在 content.js 之前加载）单一来源——消除与 offscreen.js 双份拷贝的漂移打架。改默认请改 settings-common.js。 */
  const AI_SETTINGS_DEFAULT = LC_SETTINGS.AI_SETTINGS_DEFAULT;
  const AI_MODELS = LC_SETTINGS.AI_MODELS;
  /* 一键预设（场景档）：每档都是按定位「细致微调」的完整参数集（识别+过滤全套键，含块长/重叠/
     静音阈值/束宽/各过滤阈值差异化），不再是只换 model/threads 的粗略档。
     维度约束：模型越大越准越慢；线程越高越快但占 CPU（base 双实例时线程按 P 折半预算不超卖）；
     静音阈值越低越抓弱语音少漏段但易混噪声；块长越大段越少越快但块尾易漏字；
     束宽 beams 越大越准但慢（实测差异极小）；过滤阈值越严越干净但越可能误删。
     预设不覆盖语言/断行/播放弹窗等个人偏好。所有值取滑块 step 整数倍。 */
  /* [R322/R325] 四意图档统一由「四意图滑块映射」派生——单一真相源，杜绝 4×20 字段重复漂移。
     预设 = 默认配置 经 applyIntentSliders(意图点) + 少量档位专属微调（如精准加 beams、强过滤加严过滤阈值）。
     只覆盖意图相关参数；aiEngine/language/断行/批长 等个人偏好不写入，点档不误改引擎。
     每个预设就是一个「四滑块位置」，点一下把四个滑块设到该档（即把离散按钮分化成区间比例滑动）。 */
  const AI_INTENT_PRESETS = {
    speed:   { speed: 100, completeness: 25,  filter: 25,  granularity: 50 }, /* ⚡ 极速：速度拉满（base + 4 线程） */
    balance: { speed: 50,  completeness: 50,  filter: 50,  granularity: 50 }, /* ⚖️ 均衡（默认） */
    quality: { speed: 30,  completeness: 100, filter: 50,  granularity: 50 }, /* 🎯 精准：完整度拉满 + beams 提准 */
    clean:   { speed: 50,  completeness: 50,  filter: 100, granularity: 50 }  /* 🛡️ 强过滤：过滤度拉满 */
  };
  const AI_PRESETS = {};
  Object.keys(AI_INTENT_PRESETS).forEach(function (name) {
    const base = LC_SETTINGS.applyIntentSliders(Object.assign({}, AI_SETTINGS_DEFAULT), AI_INTENT_PRESETS[name]);
    if (name === "quality") base.beams = 10; /* 束宽提准 */
    if (name === "clean") { /* 过滤微阈值全严 */
      base.gibberishMinLen = 3; base.fillerCount = 2; base.fillerMaxCJK = 4;
      base.hallucMinLen = 8; base.dedupMinLen = 6; base.adjGap = 1.0;
    }
    delete base.aiEngine; delete base.language;
    delete base.lineMode; delete base.linePause;
    delete base.batchSec; delete base.device;
    AI_PRESETS[name] = base;
  });
  /* [R325] 四意图滑块=唯一手动旋钮；其余原始分段参数全部由 intent 派生（自动），不再手动暴露。
     DERIVED_KEYS = 四滑块实际驱动的键（面板里这些控件变只读、由 applyIntent 回填）。
     seg（VAD 分段）故意不在此列 → 仍由 adaptiveForDuration 按视频时长自动（"其他分段参数全自适应"）。 */
  const INTENT_KEYS = ["speed", "completeness", "filter", "granularity"];
  const DERIVED_KEYS = ["threads", "model", "chunkLength", "noSpeech", "strideLength",
    "segLen", "lineMaxLen", "filterOn", "gibberishCov", "hallucRepeat", "dedupSec"];
  /* 把 settings._intent（四滑块位置）经 applyIntentSliders 派生写入 settings，并置 _userSet
     （让 adaptiveForDuration 尊重滑块值；seg 除外，仍按时长自动）。幂等，可随时重算。
     [R328] 必须显式传 st：本函数定义在模块级（无 settings 全局），裸引用 settings 会
     ReferenceError → 面板一打开就崩（"配置设置界面实际用不了"真因，真机 E2E 抓到的 pageerror）。 */
  const applyIntent = (st) => {
    const S = st || {};
    const intent = S._intent || { speed: 50, completeness: 50, filter: 50, granularity: 50 };
    const d = LC_SETTINGS.applyIntentSliders(S, intent);
    DERIVED_KEYS.forEach((k) => { if (d[k] !== undefined) S[k] = d[k]; });
    if (!S._userSet || typeof S._userSet !== "object") S._userSet = {};
    DERIVED_KEYS.forEach((k) => { if (k !== "seg") S._userSet[k] = 1; });
    S._intent = { speed: intent.speed, completeness: intent.completeness, filter: intent.filter, granularity: intent.granularity };
  };
  /* [R328 修复] 模块级定义：bindAISettings 的 input 处理器(L1689) 与 openAISettingsModal 的预设高亮都用到，
     原先只定义在 openAISettingsModal 内部（L1893）→ bindAISettings 调用时作用域取不到 ReferenceError，
     导致拖任一意图滑块即抛错（预设高亮不更新）。模块级后两端都可见。
     [R329] 自定义档（AI_USER_PRESETS）也参与高亮匹配（data-preset="user:名字"），且【优先于内置档】——
     用户点自己的档（哪怕值碰巧等于内置档）应高亮自定义档。 */
  const syncPresetActive = (scope, st) => {
    const it = (st && st._intent) || {};
    let active = null;
    for (const n in AI_USER_PRESETS) {
      const p = AI_USER_PRESETS[n];
      if (p && p.speed === it.speed && p.completeness === it.completeness && p.filter === it.filter && p.granularity === it.granularity) { active = "user:" + n; break; }
    }
    if (active === null) {
      for (const k in AI_INTENT_PRESETS) {
        const p = AI_INTENT_PRESETS[k];
        if (p.speed === it.speed && p.completeness === it.completeness && p.filter === it.filter && p.granularity === it.granularity) { active = k; break; }
      }
    }
    scope.querySelectorAll(".ai-preset").forEach((b) => {
      const k = b.getAttribute("data-preset");
      b.classList.toggle("active", k === active);
    });
  };
  /* [R329] 用户自定义档：把当前四意图滑块位置缓存成一个档（与内置档同构 {speed,completeness,filter,granularity}），
     持久化在 chrome.storage.local lc_ai_user_presets——缓存过就有记录、可一键套用、可更新/删除。
     与旧 AI_PRESETS_USER（底层参数覆盖层，R322 后弃用）不同：自定义档是四意图点，走 applyIntentSliders 同一派生路径。 */
  let AI_USER_PRESETS = {};
  function loadUserPresets() {
    return new Promise((res) => {
      if (typeof chrome === "undefined" || !chrome.storage || !chrome.storage.local) { res(); return; }
      try { chrome.storage.local.get("lc_ai_user_presets", (r) => { AI_USER_PRESETS = (r && r.lc_ai_user_presets) || {}; res(); }); }
      catch (e) { res(); }
    });
  }
  function persistUserPresets() {
    try { chrome.storage.local.set({ lc_ai_user_presets: AI_USER_PRESETS }); } catch (e) {}
  }
  /* 自动命名：自定义 1/2/3…（跳过已占用名） */
  function nextUserPresetName() {
    let n = Object.keys(AI_USER_PRESETS).length + 1;
    while (AI_USER_PRESETS["自定义 " + n]) n++;
    return "自定义 " + n;
  }
  /* 预设档可被用户微调并保存：运行时覆盖层（来自 chrome.storage lc_ai_presets），存在则优先于内置 AI_PRESETS */
  let AI_PRESETS_USER = {};
  const PRESET_KEYS = Object.keys(AI_PRESETS.speed); /* 构成一套预设的参数键 */
  const presetValue = (key) => AI_PRESETS_USER[key] || AI_PRESETS[key];
  const loadPresets = () => new Promise((res) => {
    if (typeof chrome === "undefined" || !chrome.storage || !chrome.storage.local) { res(); return; }
    try { chrome.storage.local.get("lc_ai_presets", (r) => { AI_PRESETS_USER = (r && r.lc_ai_presets) || {}; res(); }); }
    catch (e) { res(); }
  });
  const savePreset = (key, settings) => {
    const o = {};
    PRESET_KEYS.forEach((k) => { if (settings[k] !== undefined) o[k] = settings[k]; });
    AI_PRESETS_USER[key] = o;
    try { chrome.storage.local.set({ lc_ai_presets: AI_PRESETS_USER }); } catch (e) {}
  };
  const resetPreset = (key) => {
    delete AI_PRESETS_USER[key];
    try { chrome.storage.local.set({ lc_ai_presets: AI_PRESETS_USER }); } catch (e) {}
  };
  function loadAISettings() {
    return new Promise((resolve) => {
      const dflt = Object.assign({}, AI_SETTINGS_DEFAULT);
      if (typeof chrome === "undefined" || !chrome.storage || !chrome.storage.local) { resolve(dflt); return; }
      try {
        chrome.storage.local.get("lc_ai_settings", (r) => {
          const v = (r && r.lc_ai_settings) || {};
          /* 下架清理：medium 已移除——旧存储含 medium → 回退 small；后端不再暴露，固定 wasm */
          const sanitize = (o) => {
            if (!AI_MODELS[o.model]) o.model = "small";
            o.device = "wasm";
            return o;
          };
          /* 旧版存储（无 ver 字段）沿用旧默认 noSpeech=0.6，会盖掉新默认 0.4 → 漏识。
             仅对「无 ver」的旧存储采用新默认 noSpeech，其余字段保留用户选择；写入 ver 防重复迁移。 */
          if (v.ver === undefined) {
            const migrated = sanitize(Object.assign(dflt, v));
            migrated.noSpeech = AI_SETTINGS_DEFAULT.noSpeech;
            migrated.ver = SETTINGS_VER;
            try { chrome.storage.local.set({ lc_ai_settings: migrated }); } catch (e) {}
            resolve(migrated);
            return;
          }
          /* 已是最新版本：用户上次保存的配置原样返回，绝不再做任何默认覆盖
             （满足「缓存用户最后配置不变」；仅当 ver 低于当前版本才走下方迁移，更新未调过的默认值） */
          if (v.ver === SETTINGS_VER) {
            resolve(sanitize(Object.assign(dflt, v)));
            return;
          }
          /* v2→v3：默认 beams 由 5 改为 1（greedy，用户实测差异极小且要求提速）。
             仅当旧值==旧默认5（用户未显式调过）时重置为新默认 1；显式设过其他值的保留。 */
          if (v.ver < 3 && v.beams === 5) {
            v.beams = AI_SETTINGS_DEFAULT.beams;
            v.ver = 3;
            try { chrome.storage.local.set({ lc_ai_settings: v }); } catch (e) {}
          }
          /* v3→v4：用户指定默认 seg 30→18、noSpeech 0.4→0.25、threads 2→4。
             仅当旧值==对应旧默认（未显式调过）时重置；显式调过的保留。 */
          if (v.ver < 4) {
            let migrated = false;
            if (v.seg === 30) { v.seg = 18; migrated = true; }
            if (v.noSpeech === 0.4) { v.noSpeech = 0.25; migrated = true; }
            if (v.threads === 2) { v.threads = 4; migrated = true; }
            if (migrated) {
              v.ver = 4;
              try { chrome.storage.local.set({ lc_ai_settings: v }); } catch (e) {}
            }
          }
          /* v4→v5：用户指定默认 seg 18→300、noSpeech 0.25→0.2。
             仅当旧值==对应旧默认（未显式调过）时重置；显式调过的保留。 */
          if (v.ver < 5) {
            let migrated = false;
            if (v.seg === 18) { v.seg = AI_SETTINGS_DEFAULT.seg; migrated = true; }
            if (v.noSpeech === 0.25) { v.noSpeech = AI_SETTINGS_DEFAULT.noSpeech; migrated = true; }
            if (migrated) {
              v.ver = 5;
              try { chrome.storage.local.set({ lc_ai_settings: v }); } catch (e) {}
            }
          }
          /* v5→v6：language 旧值含历史 bug（UI option value 误写 "chinese selected"，或名称 chinese/english...）
             → 统一为 ISO 639-1 代码（zh/en/ja/ko）。名称/带 selected 的值是无损映射；非法值回退默认 zh。 */
          if (v.ver < 6 && v.language != null) {
            const oldL = String(v.language);
            const fixedL = langCode(oldL);
            let changed = false;
            if (oldL === "auto") { /* 用户选了自动检测，保留 */ }
            else if (fixedL !== undefined && fixedL !== oldL) { v.language = fixedL; changed = true; }
            else if (fixedL === undefined) { v.language = AI_SETTINGS_DEFAULT.language; changed = true; }
            if (changed) {
              v.ver = 6;
              try { chrome.storage.local.set({ lc_ai_settings: v }); } catch (e) {}
            }
          }
          /* v6→v7：默认模型 small→base（用户反馈实时识别太慢；base 推理约快 2.5~3 倍，中文质量接近 small、远优于 tiny）。
             仅当旧值==旧默认 small（未显式选过其它模型）时迁移；显式选过 tiny 的保留。 */
          if (v.ver < 7 && v.model === "small") {
            v.model = "base";
            v.ver = 7;
            try { chrome.storage.local.set({ lc_ai_settings: v }); } catch (e) {}
          }
          /* v9→v10：用户指定新默认——模型 base→small（质量优先）、seg 300→1、filterOn true→false、chunkLength 20→30。
             仅当旧值==旧默认（未显式调过）时重置；显式调过的保留。 */
          if (v.ver < 10) {
            let _m = false;
            if (v.model === "base") { v.model = "small"; _m = true; }
            if (v.seg === 300) { v.seg = 1; _m = true; }
            if (v.filterOn === true) { v.filterOn = false; _m = true; }
            if (v.chunkLength === 20) { v.chunkLength = 30; _m = true; }
            if (_m) { v.ver = 10; try { chrome.storage.local.set({ lc_ai_settings: v }); } catch (e) {} }
          }
          /* v10→v11：用户确认默认配置——seg 1→300（其余保持 v10 不变）。
             仅当旧值==旧默认 1（未显式调过）时重置；显式调过的保留。 */
          if (v.ver < 11) {
            if (v.seg === 1) { v.seg = AI_SETTINGS_DEFAULT.seg; v.ver = 11; try { chrome.storage.local.set({ lc_ai_settings: v }); } catch (e) {} }
            else { v.ver = 11; try { chrome.storage.local.set({ lc_ai_settings: v }); } catch (e) {} }
          }
          /* v11→v12：用户实测「块长越长缺漏越大」，chunkLength 30→20（缺漏更小）。
             仅当旧值==30（未显式调过）时重置；用户显式调过的保留。 */
          if (v.ver < 12 && v.chunkLength === 30) {
            v.chunkLength = AI_SETTINGS_DEFAULT.chunkLength; v.ver = 12;
            try { chrome.storage.local.set({ lc_ai_settings: v }); } catch (e) {}
          }
          /* v12→v13：按用户「快/准/保底过滤/不卡」四目标重置默认。
             仅当旧值==对应旧默认（未显式调过）时重置；显式调过的保留。 */
          if (v.ver < 13) {
            let _m = false;
            if (v.filterOn === false) { v.filterOn = true; _m = true; }   /* 旧默认关→开保底过滤 */
            if (v.threads === 4) { v.threads = 2; _m = true; }            /* 旧默认 4→2 防卡 */
            if (v.model === "small") { v.model = "tiny"; _m = true; }     /* 旧默认 small（未选过）→tiny 最快 */
            if (_m) { v.ver = 13; try { chrome.storage.local.set({ lc_ai_settings: v }); } catch (e) {} }
          }
          /* v13→v14：静音阈值默认 0.2/0.15→0.05（消除周期性字幕空洞）。仅当用户未显式调过（仍是旧默认）才迁移；手动设过的保留 */
          if (v.ver < 14 && (v.noSpeech === 0.2 || v.noSpeech === 0.15)) {
            v.noSpeech = AI_SETTINGS_DEFAULT.noSpeech; v.ver = 14;
            try { chrome.storage.local.set({ lc_ai_settings: v }); } catch (e) {}
          }
          /* v14→v15：默认模型已由 tiny 升 base。反向迁移 v13 把用户从小模型强制降级到 tiny（中文准确率极低、整段乱语）的回归——把被强制的 tiny 升回 base。
             用户若在 v15 之后才显式选 tiny，则 ver 已是 15、不会进此分支，保留其选择。 */
          if (v.ver < 15 && v.model === "tiny") {
            v.model = "base"; v.ver = 15;
            try { chrome.storage.local.set({ lc_ai_settings: v }); } catch (e) {}
          }
          /* v15→v16：用户反馈「完全不准」，强制套用高精度配置——无论旧存储模型是 tiny/base、语言是 auto，
             一律升 small + 语言 zh + 线程 4。这是「准确率优先」的单向升级（与 v13 强制降级 tiny 的回归相反，
             用户已明确否定降配）。用户可在 ⚙ 面板手动降回 base / 线程 2~3 以换速度。 */
          if (v.ver < 16) {
            v.model = "small";
            v.language = "zh";
            v.threads = 4;
            v.ver = 16;
            try { chrome.storage.local.set({ lc_ai_settings: v }); } catch (e) {}
          }
          /* v16→v17：修复「坏组合」→ 极致又快又好（2026-08-11 用户实拍：160 条字幕被 tiny+过滤关毁掉）。
             model 仍为 tiny → 升 base（铁律：默认绝不 tiny；且 base 在 offscreen 自动开【双实例并行】，
             7 分钟音频推理约 5 分钟，接近 tiny 速度、质量远好）；filterOn 关闭 → 强制打开（循环幻觉/散词
             全靠保底过滤清）；beams>5 → 1（greedy：10 束搜索拖慢约 3 倍且用户实测差异极小，极致速度）。
             其余显式设置（seg/块长/线程等）保留不动。 */
          if (v.ver < 17) {
            let _m = false;
            if (v.model === "tiny") { v.model = "base"; _m = true; }
            if (v.filterOn === false) { v.filterOn = true; _m = true; }
            if ((v.beams || 1) > 5) { v.beams = 1; _m = true; }
            if (_m) { v.ver = 17; try { chrome.storage.local.set({ lc_ai_settings: v }); } catch (e) {} }
          }
          /* v17→v18：threads 4→2 收敛（用户决策 2026-08-15「threads 选 2」）——顺滑优先：
             2 线程 = 4 线程 88% 速度、CPU 减半（正常推理不卡网页视频解码，offscreen 多线程占满核必卡）、
             且缩小 onnx-web 多线程 worker 互等死锁面。v16 曾把存量用户无条件强制升 4（准确率优先单向升级），
             现按用户新决策收敛回 2。仅当旧值==4 时重置（v16 强制值，非用户显式选择）；显式调过 3/2/1 的保留，
             真需要 4 线程的用户可在 ⚙ 面板手动调回（自由配置不做强制覆盖铁律不变）。 */
          if (v.ver < 18 && v.threads === 4) {
            v.threads = 2; v.ver = 18;
            try { chrome.storage.local.set({ lc_ai_settings: v }); } catch (e) {}
          }
          /* 收尾升级：任何低于当前版本的存储，统一升到 SETTINGS_VER 并落盘
             （v7→v8 新增过滤阈值/块长字段，旧存储无这些键，Object.assign(dflt,v) 已用新默认补齐，此处仅补 ver 标记） */
          if (v.ver === undefined || v.ver < SETTINGS_VER) {
            v.ver = SETTINGS_VER;
            try { chrome.storage.local.set({ lc_ai_settings: v }); } catch (e) {}
          }
          /* 用户自由配置：不做强制覆盖（曾加"流畅优先迁移"强制 tiny/低线程，用户明确否定了） */
          resolve(sanitize(Object.assign(dflt, v)));
        });
      } catch (e) { resolve(dflt); }
    });
  }
  function saveAISettings(s) {
    try { chrome.storage.local.set({ lc_ai_settings: s }); } catch (e) {}
    /* 任意参数变更即时注入 lexicon（过滤阈值/块长/总开关），无需重载即可生效 */
    try { if (typeof LC_LEXICON !== "undefined" && LC_LEXICON.configure) LC_LEXICON.configure(s || {}); } catch (e) {}
  }
  /* Whisper 语言名称 → ISO 639-1 代码（transformers.js 只认 zh/en/ja/ko 代码，不认 chinese/english 名称，
     否则报 "Language "chinese selected" is not supported" → 整段转写失败，R152 根因）。
     兼容历史 bug 值：UI option 曾把 value 误写为 "chinese selected"（selected 标记写进 value）。
     双保险：白名单之外一律返回 undefined（自动检测），杜绝非法值传到 pipeline。 */
  const LANG_CODE_MAP = { chinese: "zh", english: "en", japanese: "ja", korean: "ko" };
  const LANG_ALLOWED = ["zh", "en", "ja", "ko"];
  function langCode(l) {
    if (l == null) return undefined;
    const s = String(l).trim().replace(/\s+selected$/, "");
    if (s === "auto") return undefined;
    const code = LANG_CODE_MAP[s] || s;
    return LANG_ALLOWED.includes(code) ? code : undefined;
  }
  function normLang(l) { return langCode(l); }
  /* 设置 → offscreen/本地通用的 asr 附加参数（语言/束搜索/静音阈值）
     束宽 clamp 与 offscreen aiParams 一致（R278：small/base 上限 5、tiny 上限 10），
     防 beams 过高 → 单段推理超时跳段 → 只剩第一段。 */
  function aiSettingsToParams(s) {
    return {
      language: (s.language && s.language !== "auto") ? normLang(s.language) : undefined,
      num_beams: Math.max(1, Math.min(5, s.beams || 1)),
      no_speech_threshold: (s.noSpeech != null) ? s.noSpeech : (AI_SETTINGS_DEFAULT.noSpeech != null ? AI_SETTINGS_DEFAULT.noSpeech : 0.05),
      chunkLength: (s.chunkLength != null) ? s.chunkLength : (AI_SETTINGS_DEFAULT.chunkLength != null ? AI_SETTINGS_DEFAULT.chunkLength : 20),
      strideLength: (s.strideLength != null) ? s.strideLength : 0, /* [R314] 兜底默认 0（与面板/文档一致；原 3=缺键路径悄悄开 3s 重叠→重复字幕） */
      segLen: (s.segLen != null) ? s.segLen : (AI_SETTINGS_DEFAULT.segLen != null ? AI_SETTINGS_DEFAULT.segLen : 40),
    };
  }
  /* 设置 → 模型加载顺序（选中的模型优先，后续按体积降级兜底） */
  /* [R320] 模型链已收敛到 settings-common.js 单一来源（LC_SETTINGS），此处仅留薄包装保持调用点不变 */
  function aiModelChain(s) { return LC_SETTINGS.aiModelChain(s); }
  /* 实际要加载的模型链（原 medium 单线程静默空逻辑已随 medium 下架移除；现固定按体积降级）。 */
  function resolveLoadChain(s /*, isCOI */) { return LC_SETTINGS.resolveLoadChain(s); }
  /* 生成设置表单 HTML（两个面板共用） */
  /* 把 PCM Float32（任意采样率）线性重采样到 16kHz 并打包成标准 WAV（16-bit 单声道）Blob。
     供实时字幕每片转写：decodeAudioData 可直接解 WAV，与 webm/m4s 解码路径一致。 */
  function pcmToWav16k(pcm32, srcRate) {
    const outRate = 16000;
    /* srcRate 缺失/0/NaN → 回退 16000，避免 16000/srcRate 得 Infinity/NaN 后 new Float32Array(NaN) 抛 RangeError（导致尾片静默丢失） */
    const sr = (srcRate && isFinite(srcRate)) ? srcRate : outRate;
    const n = Math.max(1, Math.floor(pcm32.length * outRate / sr));
    const out = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      /* 用已校验回退的 sr（srcRate 异常时=16000），不能用原始 srcRate——
         否则 srcRate=0/NaN 时 pos 恒为 0，重采样退化成首样本平铺的失真音频（防御失效） */
      const pos = i * sr / outRate;
      const i0 = Math.floor(pos);
      const frac = pos - i0;
      const a = pcm32[i0] || 0;
      const b = pcm32[Math.min(i0 + 1, pcm32.length - 1)] || 0;
      out[i] = a + (b - a) * frac;
    }
    const buf = new ArrayBuffer(44 + n * 2);
    const dv = new DataView(buf);
    const wstr = (o, s) => { for (let i = 0; i < s.length; i++) dv.setUint8(o + i, s.charCodeAt(i)); };
    wstr(0, "RIFF"); dv.setUint32(4, 36 + n * 2, true); wstr(8, "WAVE");
    wstr(12, "fmt "); dv.setUint32(16, 16, true); dv.setUint16(20, 1, true); dv.setUint16(22, 1, true);
    dv.setUint32(24, outRate, true); dv.setUint32(28, outRate * 2, true);
    dv.setUint16(32, 2, true); dv.setUint16(34, 16, true);
    wstr(36, "data"); dv.setUint32(40, n * 2, true);
    for (let i = 0; i < n; i++) {
      const s = Math.max(-1, Math.min(1, out[i]));
      dv.setInt16(44 + i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
    }
    return new Blob([buf], { type: "audio/wav" });
  }

  /* 预估总转写耗时（秒）：基于音频时长 × 经验 RTF（模型 + 线程）。
     系数来自本机实测（浏览器多线程 WASM，tiny@2线程≈0.09 / base≈0.26 / small≈0.58，对应约 11x/3.8x/1.7x 实时）。
     线程缩放：threads 越多越快，但 tiny 线程收益弱；公式偏保守给用户留余量。 */
  /* 会话内真实推理耗时校准（由 offscreen 回传的 rtf 滑动平均得到，越用越准）。
     持久化到 localStorage：B站 content script 每次页面加载都会重新注入、局部变量被重置，
     不持久化则设置面板里永远用乐观默认系数、校准形同虚设（用户反馈「时间不准」根因之一）。 */
  const _RTF_CALIB_KEY = "lc_rtf_calib_v1";
  function _loadRtfCalib() {
    try { const s = localStorage.getItem(_RTF_CALIB_KEY); const o = s && JSON.parse(s); if (o && typeof o === "object") return o; } catch (e) {}
    return {};
  }
  let _RTF_CALIB = _loadRtfCalib();
  /* R297b：校准双写 localStorage + chrome.storage.local——此前只写 localStorage，
     但 exportLog 读的是 chrome.storage → 日志里校准永远 null，无法诊断"预计准不准"；
     且 B站不同视频页 localStorage 不共享，校准跨视频丢失。chrome.storage 扩展级共享，真正生效。 */
  function _saveRtfCalib() {
    try { localStorage.setItem(_RTF_CALIB_KEY, JSON.stringify(_RTF_CALIB)); } catch (e) {}
    try { chrome.storage.local.set({ [_RTF_CALIB_KEY]: _RTF_CALIB }); } catch (e) {}
  }
  /* 启动合并：优先 chrome.storage 校准（跨页共享），localStorage 作回退（旧版本遗留） */
  (function _loadSharedCalib() {
    try {
      chrome.storage.local.get(_RTF_CALIB_KEY, (r) => {
        const shared = r && r[_RTF_CALIB_KEY];
        if (shared && typeof shared === "object" && Object.keys(shared).length > Object.keys(_RTF_CALIB).length) {
          _RTF_CALIB = shared;
        }
      });
    } catch (e) {}
  })();
  /* 启动时清理旧版/异常校准：键值不在合理 RTF 区间内的直接删除，避免被错误使用 */
  (function _cleanupRtfCalib() {
    const bounds = { tiny: { min: 0.3, max: 4 }, small: { min: 0.9, max: 10 }, base: { min: 0.4, max: 6 } };
    let changed = false;
    for (const k in _RTF_CALIB) {
      const v = _RTF_CALIB[k];
      const m = k.split("@")[0];
      const b = bounds[m] || bounds.base;
      if (!(v > 0) || !isFinite(v) || v < b.min || v > b.max) { delete _RTF_CALIB[k]; changed = true; continue; }
      /* R299b/R302b：offscreen 实际执行恒 2 线程（adaptiveForDuration 无条件覆盖），校准键必须以 threads=2 为准。
         清理旧脏键：threads≠2 的（如 base@1@1 / base@1@1@20）是旧版"用用户原始 threads 学习"留下的错键——
         实测 RTF 是 2 线程跑的却记到 1/4 线程键下，预估永远读不到。model 级纯键保留（兼容回退）。
         键格式：3 段 = model@threads@beams（旧），4 段 = model@threads@beams@chunk（R302b 新）。 */
      const parts = k.split("@");
      const tIdx = parts.length === 4 ? 1 : (parts.length === 3 ? 1 : -1);
      if (tIdx >= 0 && parts[tIdx] !== "2") { delete _RTF_CALIB[k]; changed = true; }
      /* R302b：旧 3 段键（无 chunk）删除——chunk 进键后旧键无 chunk 维度，会污染新键查找 */
      else if (parts.length === 3) { delete _RTF_CALIB[k]; changed = true; }
    }
    if (changed) _saveRtfCalib();
  })();
  function _calibModelOf(settings) {
    const m = settings && (settings.model === "base" || settings.model === "small" || settings.model === "tiny") ? settings.model : "base";
    return m;
  }
  /* 校准键细化到「模型+设置线程」：同模型不同线程数的 RTF 可相差数倍，混用会导致预计严重跑偏。
     同时保留旧 model 级键作为兼容回退。 */
  /* 校准键 = model@threads@beams@chunk（R302b）：
     - threads：R294 恒 2（adaptive 无条件覆盖），保留维度防未来放开；
     - beams：R297b 纳入（beams10 vs 1 实测差 1.9 倍）；
     - chunk：R302b 纳入——chunk 经安全窗改段数（c10→27段 vs c30→7段，差 4 倍），
       段数直接决定每段固定成本与 RTF，c20 学的校准污染 c30 预计。
     - seg 不进键：仅控制派发，内部 _clampSegs 按安全窗统一切分，实测 s30/s60 无速度差；
     - noSpeech/filterOn/dtype 不进键：影响小或固定（q8 默认），由 RTF 内容相关性隐式吸收。 */
  function _calibKey(settings) {
    const m = _calibModelOf(settings);
    const t = parseInt(settings && settings.threads, 10) || 2;
    const b = parseInt(settings && settings.beams, 10) || 1;
    const c = parseInt(settings && settings.chunkLength, 10) || 30;
    /* R303：加 engine 维度——SenseVoice 与 Whisper 同 model 的 RTF 差数倍
       （SenseVoice small≈0.57 vs Whisper small≈2.74），不隔离会互相污染校准。
       默认 whisper（存量历史校准均为 whisper）。 */
    const e = (settings && settings.aiEngine) || "sensevoice";
    return m + "@" + t + "@" + b + "@" + c + "@" + e;
  }
  /* 各模型合理 RTF 区间：低于下限多为异常（计时/极短音频/下载错误），高于上限多为
     单线程/严重降频/模型加载被误计入。区间内才学习/使用校准。 */
  function _rtfBounds(model, engine) {
    /* 实测（2026-08-15 bench+真机）：tiny 1线程 0.56、base 2线程 0.53 / 4线程 0.47、
       small 2线程 1.51 / 4线程 1.30 / 真机页面 2.18。下限放宽到实测区间内，
       否则 base 的校准值（<0.8）永远学不进去、预计时长永远用默认系数。 */
    if (engine === "sensevoice") {
      /* SenseVoice int8 比 Whisper 快数倍（small 实测 RTF≈0.57，远低于 Whisper small 的 0.9 下限），
         区间下限必须大幅放宽以容纳其真实速度，否则校准永远被拒绝、预计退回默认系数。 */
      if (model === "small") return { min: 0.2, max: 4 };
      if (model === "base") return { min: 0.15, max: 3 };
      return { min: 0.15, max: 3 }; /* tiny */
    }
    if (model === "tiny") return { min: 0.3, max: 4 };
    if (model === "small") return { min: 0.9, max: 10 };
    return { min: 0.4, max: 6 }; /* base：实测 0.47~0.81 */
  }
  /* R299b：统一「实际执行配置」——offscreen adaptiveForDuration 恒 threads=2（R294 用户硬要求不卡网页）、
     seg 按时长 30/60/120。预估（estimateDetails R297e）与校准学习（_learnRtf）必须用同一份配置算键，
     否则用户设 threads=1/4 时学习键是 model@1@4、预估键是 model@2，校准永远读不到（你日志里
     calib={"base@1@1":0.727} 就是实证：实测 2 线程 RTF 记到 1 线程键下）。 */
  function _execSettingsForCalib(settings, durationSec) {
    const s = Object.assign({}, settings || {});
    if (durationSec > 0 && isFinite(durationSec)) {
      const mins = durationSec / 60;
      s.seg = mins < 3 ? 30 : (mins < 10 ? 60 : 120);
      s.threads = 2; /* offscreen adaptiveForDuration 恒 2，校准必须记录实际执行的线程 */
    }
    return s;
  }
  function _learnRtf(settings, rtf, weightArg) {
    if (!(rtf > 0) || !isFinite(rtf)) return;
    const m = _calibModelOf(settings);
    const engine = (settings && settings.aiEngine) || "sensevoice";
    const { min, max } = _rtfBounds(m, engine);
    if (rtf < min || rtf > max) return; /* 拒绝异常值 */
    const key = _calibKey(settings);
    const prev = _RTF_CALIB[key];
    /* 若新值与历史差异过大，降低权重避免异常样本主导。
       R301：段级实时学习用低权重（0.05，单段有抖动）；转写完成整体 RTF 用标准权重（0.3）收口。 */
    let weight = (prev > 0 && (rtf / prev > 3 || prev / rtf > 3)) ? 0.1 : (weightArg != null ? weightArg : 0.3);
    if (weight <= 0) return;
    _RTF_CALIB[key] = prev > 0 ? (prev * (1 - weight) + rtf * weight) : rtf;
    /* 兼容旧 model 级校准：读不到新键时仍可回退。R303 加 engine 维度隔离，
       避免 SenseVoice 把 model 级键（如 small@sensevoice）写成 Whisper 的值（small@whisper）互相污染。 */
    if (!_RTF_CALIB[m + "@" + engine]) _RTF_CALIB[m + "@" + engine] = _RTF_CALIB[key];
    _saveRtfCalib();
  }
  /* 计算 offscreen 实际可用的总工作线程数（含 base 双实例并行）。
     与 offscreen.js ensureModel 的封顶规则保持一致，保证预计和真实速度对齐。 */
  function _effThreads(settings) {
    let want = parseInt(settings && settings.threads, 10);
    if (!(want > 0)) want = 2;
    want = Math.min(want, 4); /* UI/硬封顶 4 */
    const cores = (typeof navigator !== "undefined" && navigator.hardwareConcurrency) || 4;
    const coi = (typeof crossOriginIsolated !== "undefined") ? crossOriginIsolated : true;
    if (!coi) return 1; /* WASM 单线程 */
    const dtype = settings && settings.dtype === "q4" ? "q4" : "q8";
    const model = (settings && (settings.model === "base" || settings.model === "small" || settings.model === "tiny")) ? settings.model : "base";
    /* R293（2026-08-15 bench 实证）：多实例并发被 onnxruntime-web 串行化（P=2 与 P=1 同速），
       P=6 直接死锁 → parallelCountFor 固定 1。此处不再按 base 双实例算 P=2，避免预计线程数虚高。 */
    const P = 1;
    const thBudget = Math.max(1, Math.floor(want / P));
    const perCap = cores <= 4 ? 2 : 4;
    const numThreads = Math.min(thBudget, perCap);
    return numThreads * P;
  }
  function _estRtf(model, effThreads, calibKey, fallbackModelKey, beams) {
    /* 默认经验系数（2026-08-15 真机实测校准，以用户实际使用场景 B站页面为基准，2线程）：
       真机 80s 新闻音频实测：tiny 1线程 0.56 / base 4线程 0.81 / small 4线程 2.18。
       tiny 线程收益≈0（模型太小，WASM 线程同步开销反噬，实测 1T=45s≈4T=45s）→ tiny 各线程
       均取实测 0.56，不按 2 线程逆推；base/small 换算 2 线程基准（×1.35 逆推 1线程、×0.85 逆推 4线程）：
       base ≈0.85 / small ≈2.4（含 B站页面环境开销，约为干净 bench 的 1.6×——视频播放 + SPA 抢占 CPU；
       预估是给用户在页面里看的，必须以页面实测为准）。
       线程缩放用实测非线性加速比（2→4 线程仅快 13%，旧公式 2/eff 假设翻倍导致预估差 2.2 倍）。
       beams 缩放（R297b）：beam 搜索是解码端计算量 ~线性放大（每个候选都要走完整 decoder），
       实测 base beams10=124s vs beams1=65s → 每 +1 beam ≈ ×1.07；tiny decoder 占比高 ×1.12。
       R300：calibrated-compat（model 级键）也应用线程/beams 缩放——否则改 threads/beams 后
       fallback 到旧校准值却不缩放，预计偏差可达 22%（base beams10 实测 124s vs 未缩放预 97s）。 */
    /* R302 首次预估系数（2026-08-16 全量实测统计，替代单点拍脑袋）：
       基准 = 2线程 b1 页面环境。推导：
       - base/small：干净环境 RTF 中位数（0.549/1.713，多音频统计）× 页面系数 1.6
         （真机 80s 新闻 small 174s=2.18 vs bench 1.48 交叉验证）→ 0.88 / 2.74，实测误差 0.92×/1.07×。
       - tiny：页面系数不适用 1.6（模型小，页面开销占比不同；真机 t1 RTF 0.56 vs 干净 0.879
         反而更快=音频难度主导）→ 直接用真机同音频实测 0.56（2线程，tiny 线程无收益恒 1.0）。
       RTF 本质内容相关（±30% 波动），首次预估只能统计最优，精确靠 R301 校准实时学习。 */
    /* R303：从校准键末段推断 engine（键格式 model@t@b@c@engine），供 _rtfBounds 按引擎选区间
       （SenseVoice 比 Whisper 快数倍，下限必须更宽）。 */
    const engine = (calibKey || "").split("@").pop();
    const BASE_RTF = (engine === "sensevoice")
      ? { tiny: 0.45, base: 0.40, small: 0.57 }  /* SenseVoice int8 实测 small≈0.57（74s 音频，单线程）；base/tiny 未实测取保守估计（比 Whisper 快约 4~5×） */
      : { tiny: 0.56, base: 0.88, small: 2.74 }; /* Whisper（2026-08-16 真机实测统计，2线程页面基准） */
    const { min, max } = _rtfBounds(model, engine);
    const valid = (v) => v >= min && v <= max;
    const scaleForEff = () => {
      let scale;
      if (model === "tiny") scale = 1.0;
      else {
        const eff = Math.max(1, Math.min(4, effThreads));
        scale = eff >= 4 ? 0.85 : (eff >= 2 ? 1.0 : 1.35);
      }
      return scale;
    };
    const scaleForBeams = () => {
      const b = parseInt(beams, 10) || 1;
      return b > 1 ? (1 + (b - 1) * (model === "tiny" ? 0.12 : 0.07)) : 1;
    };
    /* R303：legacy 键回退——Whisper 历史校准键不带 engine 维度（如 small@2@1@20），
       新键带 @whisper（small@2@1@20@whisper）。仅 whisper 做 legacy 回退，避免丢历史校准。 */
    const legacyKey = engine === "whisper" ? calibKey.slice(0, -("@whisper".length)) : null;
    let rtf, source;
    if (valid(_RTF_CALIB[calibKey])) {
      rtf = _RTF_CALIB[calibKey]; source = "calibrated";
    } else if (legacyKey && valid(_RTF_CALIB[legacyKey])) {
      rtf = _RTF_CALIB[legacyKey]; source = "calibrated-legacy";
    } else if (valid(_RTF_CALIB[fallbackModelKey])) {
      /* R300：model 级校准是带 engine 的兼容键（R303：small@whisper 等，不再与 SenseVoice 互污染），
         当前配置若线程/beams 与校准基准不同，必须按当前配置缩放 */
      rtf = _RTF_CALIB[fallbackModelKey] * scaleForEff() * scaleForBeams();
      source = "calibrated-compat";
    } else {
      rtf = BASE_RTF[model] || 0.6; source = "default";
    }
    /* 默认经验系数以 eff=2 为基准，线程缩放用实测非线性加速比（非 2/eff 线性假设）。
       tiny 例外：模型太小，WASM 多线程收益≈0（实测 1T=45s、4T≈45s，线程同步开销反噬），线程缩放恒 1.0。
       calibrated 精确键已含实际线程/beams 实测，不重复缩放。 */
    if (source === "default") {
      rtf *= scaleForEff();
      rtf *= scaleForBeams();
    }
    /* 超出合理区间钳制（缩放可能把兼容值推到区间外，如 base beams10 校准 0.6×1.9=1.14 仍在界内；防御性钳制） */
    if (valid(rtf)) return { rtf, source };
    return { rtf: Math.max(min, Math.min(max, rtf)), source };
  }
  function estimateTranscribeSec(durationSec, settings) {
    const d = estimateDetails(durationSec, settings);
    return d ? d.sec : null;
  }
  /* 返回预计明细，方便 UI 展示计算因素（模型/音频/线程/并行/校准来源） */
  function estimateDetails(durationSec, settings) {
    if (!(durationSec > 0) || !isFinite(durationSec)) return null;
    const s = Object.assign({}, settings || {});
    /* [R317] SenseVoice 专用估算：本地内置模型（零下载）、固定 int8 small、sherpa WASM 单线程、
       RTF≈0.45（2026-08-15 Node 实测）。原代码走 Whisper 逻辑会给 SV 用户谎报"下载 145~330MB"且
       RTF/校准键错位 → ETA 永远对不上（显示≠执行）。 */
    if ((s.aiEngine || "") === "sensevoice") {
      const chunk = parseInt(s.chunkLength, 10) || 20;
      const win = Math.max(5, Math.min(chunk, 30));
      const segCount = Math.max(1, Math.ceil(durationSec / win));
      const rtf = 0.45;
      const inferSec = Math.round(durationSec * rtf);
      const cachedSec = inferSec + 3;  /* 本地模型无下载，仅 WASM 初始化 */
      const coldSec = inferSec + 10;   /* 首载编译/加载略久，仍在本地 */
      const sec = Math.round((cachedSec + coldSec) / 2);
      return {
        sec, secMin: cachedSec, secMax: coldSec, cold: false, rtf,
        model: "sensevoice-small(int8)", audio: durationSec,
        threads: s.threads || 2, effThreads: 1,
        chunk, win, segCount, modelMB: 0, dlSec: { min: 0, max: 0 },
        calibKey: "sv@" + s.aiEngine, source: "sensevoice-默认"
      };
    }
    /* [R320] 预计必须按【实际执行】的配置算：与 offscreen 共用 LC_SETTINGS.adaptiveForDuration
       （含 _userSet 尊重——手调过的 seg/threads 不再被自动档覆盖，修掉"预计恒按 2 线程"与执行的打架；
       原内联三档表是第三份重复，已删）。 */
    const _resolved = LC_SETTINGS.adaptiveForDuration(durationSec, s);
    s.seg = _resolved.seg != null ? _resolved.seg : 0;
    s.threads = _resolved.threads != null ? _resolved.threads : 2;
    const model = (s.model === "base" || s.model === "small" || s.model === "tiny") ? s.model : "base";
    const eff = _effThreads(s);
    const key = _calibKey(s);
    /* R303：fallbackModelKey 带 engine（small@whisper 等），与 _learnRtf 写入的 model 级键对齐，
       避免 SenseVoice 的 model 级键污染 Whisper 的兼容回退。 */
    const fallback = _calibModelOf(s) + "@" + ((s && s.aiEngine) || "sensevoice");
    const { rtf, source } = _estRtf(model, eff, key, fallback, s.beams);
    /* R302：取消段开销项（R297c 的 0.4/1.1/2.2 是负优化——实测带它误差 19% vs 不带 9.5%）。
       RTF = infer/音频秒 已隐式包含段数成本（段数多时每段短、总数多，总时间≈音频×RTF），
       再加独立段开销 = 双算，且段开销无法从跨音频差分分离（内容差异淹没段数差异）。
       公式简化为 infer = dur × RTF，段数/chunk 的影响体现在 RTF 的内容相关性里，校准自动学习。 */
    const chunk = parseInt(s.chunkLength, 10) || 30;
    const win = Math.max(5, Math.min(Math.max(chunk, 5) - 10, 20));
    const segCount = Math.max(1, Math.ceil(durationSec / win));
    /* R300：模型加载/下载时间（首载 vs 已缓存）——首次转写要下载权重（80~250MB），
       是预计里最大的不确定项；已缓存后仅 WASM 初始化 ~2-4s。估算模型体积（q8 近似官方大小）：
       tiny≈75MB / base≈145MB / small≈330MB；下载按 2~8 MB/s（B站网络环境），首载给范围。 */
    const MODEL_MB = { tiny: 75, base: 145, small: 330 };
    const mb = MODEL_MB[model] || 145;
    const loadSecMin = 2, loadSecMax = 8; /* 已缓存：WASM 初始化 2~8s */
    const dlMin = mb / 8, dlMax = mb / 2; /* 未缓存：8MB/s 快 ~ 2MB/s 慢 */
    const inferSec = Math.round(durationSec * rtf);
    /* 已缓存总时长 = 推理 + 加载(小)；未缓存 = 推理 + 下载(大)。返回范围让 UI 显示"约 X~Y"。 */
    const cachedSec = inferSec + loadSecMin;
    const coldSec = inferSec + Math.round(dlMax);
    const sec = Math.round((cachedSec + coldSec) / 2); /* 中值展示 */
    return {
      sec, secMin: cachedSec, secMax: coldSec, cold: coldSec - cachedSec > 30,
      rtf, model, audio: durationSec,
      threads: s.threads || 2, effThreads: eff,
      chunk, win, segCount, modelMB: mb, dlSec: { min: Math.round(dlMin), max: Math.round(dlMax) },
      calibKey: key, source
    };
  }
  function estHasCalib(settings) {
    const key = _calibKey(settings);
    const m = _calibModelOf(settings);
    return _RTF_CALIB[key] > 0 || _RTF_CALIB[m] > 0;
  }
  /* 把秒数格式化为友好文本（"N 秒" / "M 分 N 秒"） */
  function fmtEst(sec) {
    if (!(sec > 0)) return "未知";
    if (sec < 60) return sec + " 秒";
    const m = Math.floor(sec / 60), r = sec % 60;
    return m + " 分" + (r ? " " + r + " 秒" : "");
  }
  function aiSettingsHTML() {
    /* 每个参数的详细说明：鼠标悬停整行即弹出（自定义 tooltip，比原生 title 详细、即时、可换行）。
       避免 ASCII 双引号（属性用双引号包裹），中文说明用「」书名号/『』。 */
    const TIPS = {
      model: "识别模型大小。tiny 最快但质量最低；base 平衡；small 最准、质量最高，但推理最慢、最占内存。模型越大中文越准，但延迟明显。一般 small 即可，机器卡或实时模式可换 base/tiny。",
      language: "识别语言。中文选 zh；不确定可「自动检测」让模型自判（略慢、偶尔误判）。英 en / 日 ja / 韩 ko。务必选对，选错语言会整段失败或乱码。",
      beams: "束搜索宽度。1=贪心（最快、质量够用）；越大模型探索越多候选路径、越准但越慢。实测 1~5 中文准确率差异极小，默认 1 求速度，一般 1~5 即可。",
      noSpeech: "「静音阈值」= 段落覆盖率灵敏度，同时驱动离线 VAD 预过滤与实时采集静音跳过。越低越灵敏——弱语音/轻声也保留、漏段更少（消除周期性字幕空洞）；越高越保守——只认明显人声、安静段直接跳过（省算力，但轻声易漏）。之前这是死参数已修复（R204）：现在调它真的影响覆盖率。本次转写出现空洞/漏段，可把它从 0.05 往 0 调（到 0 几乎只跳纯静音）。注意：纯音乐/BGM 段即便保留也可能被模型编出循环垃圾，那种靠「启用过滤」开关在识别后清理——所以遇垃圾先确认「启用过滤」开着，再调此值补空洞。",
      /* [R311] 原此处还有一个重复的 seg 键（被下方 L1385 的 seg 覆盖，属死键、只会误导排查），已删。 */
      threads: "WASM 后端并行计算线程数（1~4，本机硬封顶 4）。越多越快，但占满 CPU 可能让网页卡顿；一般 2~4。\n【自动兜底】你没手动改过时，本项按「不卡网页」策略自动取 2；一旦你手改过，就完全按你的值执行（想回到自动请点「恢复默认」）。",
      dtype: "模型量化等级。q8 标准精度、质量好、文件适中且支持双实例并行；q4 在 Whisper 上是负优化——decoder 用 q4f16 反而文件更大（base q4=142MB vs q8=77MB）、质量略降、且不支持并行。默认 q8，不要换 q4。",
      pbEnabled: "是否在视频下方跟随播放显示字幕条。开启后转写/实时结果实时浮在播放器上；关闭则只生成字幕列表不显示浮层。不影响识别本身。",
      chunkLength: "块长 = 【完整度】旋钮（秒），5~30 全区间生效，决定块尾漏字程度：\n① 越小块尾越完整（模型不容易提前判「这句话说完」而丢字），但块更碎、推理略慢；\n② 越大越省时，但话密段块尾易被提前结束而漏最后几个字（可回调）。\n建议：速度优先 30 / 质量优先 12~20。默认 20（v12 实测 30 缺漏明显故收至 20）。\n注意：块长不决定「扫描段数」——段数由「分段长度」控制。",
      strideLength: "重叠（秒），默认 0 = 不重叠。相邻块边界各多取几秒喂模型，本是防「一句话正好卡在边界被切两半」，但实测副作用明显：边界同一句会被识别两遍 → 字幕重复变长（R275，用户实拍）。一般保持 0；只有遇到固定分段的边界频繁截断句子时，再开 2~3 试（代价是可能重复）。",
      seg: "分段长度 = 【扫描识别速度】旋钮（秒）：0=自动（默认，按视频时长自适应：<3分→30｜3~10分→60｜>10分→120）｜1~300=固定分段。\n固定分段时：段数 ≈ 音频总长 ÷ 分段长度，越大段越少、扫描越快（速度），完整度由「块长」保证（不冲突）。\n例：7 分钟音频设 40 → 约 11 段扫描；设 300 → 约 2 段（最快）。\n【自动兜底】你没手动改过时，本项按视频时长自动取值（0=自动）；一旦你手改过，就完全按你的值执行（想回到自动请点「恢复默认」）。",
      lineMode: "字幕断行策略。自适应：按相邻两句之间的停顿自动断行（一句话说完才换行，最自然）；固定长度：按字数硬断；关闭：保留模型原始块、完全不断行。一般选自适应。",
      lineMaxLen: "字幕一行最多显示多少汉字。fixed 模式作硬上限按字数断行；adaptive 模式作安全阀——即便停顿没到换行阈值，单句累计超此字数也强制换行。新闻/快语速建议 12~18，访谈可 24。",
      linePause: "自适应断行判断「该换行了」的停顿阈值（秒）。相邻两句静音间隙 ≥ 此值，就认为上一句说完、另起一行。越小→换行越频繁（句更碎）；越大→越倾向合并成一行。新闻快语速建议 0.2~0.3，慢速访谈建议 0.8。",
      filterOn: "字幕过滤总开关。【默认开启】关闭=完全保留模型原始输出（不做任何去重/垃圾过滤，排查问题时用）；开启=启用上方全部过滤/去重规则，清理幻觉、重复、散词（日常观看更干净）。你看到的「认词认词」「由来限制」这类几百字循环垃圾，正是靠这个开关在识别后清理——关掉就会原样灌进字幕，无论其它参数怎么调都救不回来。",
      gibberishMinLen: "过滤垃圾/捏造短词时，汉字数 ≤ 此值的行不判为垃圾，避免误删「你好」「哦」这类合法极短句。调大=更宽松（保留更多短句）；调小=更严格。建议 2。",
      gibberishCov: "一句里「真实存在的中文常用词/虚词」占全部词的比例。真实句子必含大量虚词（的/了/是）覆盖率充足；全是生造散词则覆盖率极低。覆盖率低于此值判为散词垃圾。调大=更严格；调小=更宽松。建议 0.2。",
      fillerCount: "一句里「嗯/啊/那个」等填充词出现次数 ≥ 此值，判结构非法（密集堆砌=模型乱语）。调大=更宽松；调小=更严格。建议 4。",
      fillerMaxCJK: "只有汉字数 ≥ 此值的句子才做「连续重复填充词」检测，避免把短应答「嗯嗯」误杀。调大=只对长句查；调小=短句也查。建议 6。",
      hallucMinLen: "循环幻觉检测的最小字符数——太短的串不可能是循环，不查。调小=更早捕获短循环；调大=只查长循环。建议 12。",
      hallucRepeat: "某 2~4 字短串在一段里重复 ≥ 此次数，判为循环幻觉（模型卡住反复输出同一句）。自然「哈哈哈哈」=4、「对对对对对」=5 属正常会放行。调大=更宽松；调小=更严格。建议 6。",
      dedupSec: "长句邻近去重的时间窗口（秒）。只回退到此窗口内的临近句做相似去重，避免删掉真实重复发言。调大=更激进去重；调小=只去紧邻的。建议 120。",
      dedupMinLen: "进入长句去重的长度门槛（汉字 ≥ 此值才查）。太短的句子不去重。调小=短句也去重；调大=只去长句。建议 10。",
      adjGap: "相邻去重判定间隙（秒）。紧接上一条末尾、且时间间隙 < 此值的相似句，判为复读去掉。调大=更多紧邻相似句被视为复读；调小=只去几乎同时的。建议 1.5。"
    };
    const range = (key, min, max, step, unit, label) => `
      <div class="ai-set-row"${TIPS[key] ? ` data-tip="${TIPS[key]}"` : ""}><span class="ai-set-label">${label}</span>
        <span class="ai-set-ctrl">
          <input type="range" data-ai="${key}" min="${min}" max="${max}" step="${step}" />
          <span class="ai-set-val" data-ai-val="${key}"></span>
          ${unit ? `<span class="ai-set-unit">${unit}</span>` : ""}
        </span></div>`;
    const intentSlider = (key, label, hint) => `
      <div class="ai-set-row ai-intent-row" data-tip="${hint}"><span class="ai-set-label">${label}</span>
        <span class="ai-set-ctrl">
          <input type="range" data-ai="intent:${key}" min="0" max="100" step="5" />
          <span class="ai-set-val" data-ai-val="intent:${key}"></span>
          <span class="ai-set-unit">50=默认</span>
        </span></div>`;
    return `
      <div class="ai-presets">
        <span class="ai-presets-label">一键配置（点一下把四个滑块设到该档 · 想微调直接拖上方滑块）</span>
        <div class="ai-preset-list">
          <span class="ai-preset-item"><button type="button" class="ai-preset" data-preset="speed" title="速度优先：base + 4 线程。比 small 快约 1.5 倍、命中低约 19pt；tiny 已实测不可用（幻觉爆炸）不再提供">⚡ 极速</button></span>
          <span class="ai-preset-item"><button type="button" class="ai-preset" data-preset="balance" title="命中率最高的默认组合（推荐）：small + 2 线程 + 块长 20 + greedy，按视频时长自动分段。中文最稳不卡网页">⚖️ 均衡</button></span>
          <span class="ai-preset-item"><button type="button" class="ai-preset" data-preset="quality" title="质量天花板：small + 束宽 10（实测命中 +5pt）+ 小块 10 防漏字 + 静音阈值更灵敏。最慢（beam 搜索约 1.9× 耗时），输出最准">🎯 精准</button></span>
          <span class="ai-preset-item"><button type="button" class="ai-preset" data-preset="clean" title="干净天花板：过滤全严（循环/散词/填充几乎全清）+ 小块 20 少漏字，small 保证内容真实。适合对整洁度要求最高的场景">🛡️ 强过滤</button></span>
        </div>
        <div class="ai-preset-row" style="margin-top:8px;display:flex;align-items:center;gap:8px;">
          <button type="button" class="ai-preset" data-act="prefetch-model" title="提前把当前所选模型的权重下载进浏览器缓存（约 80~250MB，一次性）。下载后：任何页面/刷新/多开标签都直接复用，转写零等待；切模型后需重新预下载该档">⬇ 预下载识别模型</button>
          <span style="font-size:12px;color:var(--lcp-dim,#9aa1ab)">已缓存后转写零等待 · 多标签/刷新共享</span>
        </div>
        <div class="ai-user-preset-bar">
          <button type="button" class="ai-preset ai-preset-add" data-act="save-user-preset" title="把当前四个滑块的位置缓存为一个「自定义档」（与⚡极速/⚖️均衡一样可一键套用）。缓存过就会一直记着，可随时更新/删除。">＋ 缓存当前为自定义档</button>
        </div>
        <div class="ai-user-preset-list"></div>
      </div>
      <div class="ai-est-time" id="ai-est-dur">
        <span class="ai-est-label">⏱ 预计总时长<span class="ai-est-info" id="ai-est-info" data-tip="">ⓘ</span><button type="button" class="ai-est-reset" id="ai-est-reset" title="若预计明显偏快/偏慢，可清除本机历史速度校准，重新从默认系数估算">↺ 重置校准</button></span>
        <span class="ai-est-val" id="ai-est-val">选好视频/音频后显示</span>
      </div>
      <div class="ai-tab-panel" data-tab-panel="basic">
        <details class="ai-set-group" open>
          <summary>意图调节（拖动决定四维度 · 50=默认 · 100=该维度极致）</summary>
          <div>
            ${intentSlider("speed", "识别速度", "往左慢而稳，往右越快。100=极致速度（4 线程 + base 模型，可牺牲部分质量换速度）")}
            ${intentSlider("completeness", "完整度", "往左省算力，往右字字不漏（小块 + 灵敏静音阈值）。50=默认")}
            ${intentSlider("filter", "过滤度", "往左保留原样，往右强过滤（清循环/散词/填充）。50=默认")}
            ${intentSlider("granularity", "字幕粒度", "往左细（碎/短），往右粗（整/长）。100=最大字数段（SV 段长最大 / Whisper 单行最长）")}
          </div>
        </details>
        <details class="ai-set-group" open>
          <summary>速度（模型 / 线程 / 量化）</summary>
          <div>
            <div class="ai-set-row" data-tip="识别引擎两个分开：Whisper（通用）：中文准确率高，模型需下载一次（约 80~250MB）；SenseVoice（专用）：本地离线引擎，中文简体直出、零下载、长视频更快（推荐长片/离线用）。切换后下方参数组自动跟随对应引擎。"><span class="ai-set-label">识别引擎</span>
              <span class="ai-set-ctrl ai-engine-switch">
                <button type="button" class="ai-engine-btn" data-engine="whisper">通用 · Whisper<small>准确率高 · 模型需下载</small></button>
                <button type="button" class="ai-engine-btn" data-engine="sensevoice">专用 · SenseVoice<small>本地零下载 · 长视频更快</small></button>
              </span></div>
            <div class="ai-set-row" data-tip="${TIPS.model}"><span class="ai-set-label">识别模型</span>
              <select data-ai="model" title="识别质量 / 准确度等级：模型越大（small）越准，但推理越慢、越占资源">
                <option value="tiny">tiny（最快·质量最低）</option>
                <option value="base">base（平衡）</option>
                <option value="small">small（较准·质量最高·最慢）</option>
              </select></div>
            ${range("threads", 1, 4, 1, "线程（越高越快但占 CPU 易卡；顺滑建议 2~3）", "推理线程")}
            <div class="ai-set-row" data-tip="${TIPS.dtype}"><span class="ai-set-label">量化等级</span>
              <select data-ai="dtype" title="q4 在 whisper 上是负优化：decoder 用 q4f16 混合精度，文件反而更大，质量还略降；且 q4 不支持双实例并行。默认 q8。">
                <option value="q8" selected>q8（标准·推荐·支持并行）</option>
                <option value="q4">q4（实测更大更慢·不推荐）</option>
              </select></div>
          </div>
        </details>
        <details class="ai-set-group" open>
          <summary>质量（语言 · 解码 · 静音阈值）</summary>
          <div>
            <div class="ai-set-row" data-tip="${TIPS.language}"><span class="ai-set-label">识别语言</span>
              <select data-ai="language">
                <option value="zh" selected>中文</option>
                <option value="auto">自动检测</option>
                <option value="en">英文</option>
                <option value="ja">日文</option>
                <option value="ko">韩文</option>
              </select></div>
            ${range("beams", 1, 10, 1, "束（1~5 即可；所有模型自动上限 5——过高实测第 2 段起推理死锁，且束宽差异极小，默认 1）", "解码质量")}
            ${range("noSpeech", 0, 1, 0.05, "静音阈值（越低越不丢段·消除周期性字幕空洞）。默认 0.05：Whisper 不再静默丢弃含语音的切片，缺口在同一遍推理内补回，零额外耗时；静音/BGM 段可能冒出废话，由保底过滤清空。真要零漏段可拉到 0", "静音阈值")}
          </div>
        </details>
        <details class="ai-set-group">
          <summary>分段参数（高级 · 一般用默认即可，「字幕粒度」只联动段长/单行）</summary>
          <div>
            ${range("seg", 0, 300, 5, "秒（0=自动：按视频时长自适应分段；越大段越少越快。一般用默认即可）", "分段长度")}
            ${range("chunkLength", 5, 20, 5, "秒（喂给模型的音频窗口。有效范围 5~20：实测 20s 窗块尾漏字最多（80s 稿漏 12%），5~15s 更全；大于 20 会被执行层按 20 处理，故滑块上限即 20。一般不用改）", "块长")}
            ${range("strideLength", 0, 10, 1, "秒（默认 0=不重叠：重叠会把边界同一句识别两遍→字幕重复。仅遇句子被块边界切两半时开 2~3）", "重叠")}
            ${range("segLen", 20, 80, 5, "字（SenseVoice 专用：窗内按多少字切成一条字幕。「字幕粒度」滑块直接控制它）", "段长")}
          </div>
        </details>
        <details class="ai-set-group">
          <summary>字幕断行（一行显示多长 · 何时换行）</summary>
          <div class="ai-set-row" data-tip="${TIPS.lineMode}"><span class="ai-set-label">断行方式</span>
            <span class="ai-set-ctrl">
              <select data-ai="lineMode" title="自适应：相邻两句停顿≥换行停顿即另起一行（看一句话说完自动断）；固定长度：按字数硬断；关闭：保留模型原始块不断行">
                <option value="adaptive" selected>自适应（停顿分句）</option>
                <option value="fixed">固定长度</option>
                <option value="off">不断行</option>
              </select>
            </span></div>
          ${range("lineMaxLen", 10, 80, 5, "字（超此值强制换行；新闻建议 12~18，访谈可 24）", "单行字数")}
          ${range("linePause", 0.1, 3.0, 0.1, "秒（越大换行越少；新闻快语速建议 0.2~0.3，慢访谈建议 0.8）", "换行停顿")}
        </details>
        <div class="ai-set-row" data-tip="${TIPS.pbEnabled}"><span class="ai-set-label">播放弹窗</span>
          <span class="ai-set-ctrl">
            <label style="display:flex;align-items:center;gap:4px;cursor:pointer">
              <input type="checkbox" data-ai="pbEnabled" /> 跟随播放显示字幕
            </label>
          </span></div>
      </div>
      <div class="ai-tab-panel" data-tab-panel="filter" style="display:none">
        <details class="ai-set-group" open>
          <summary>总开关（保底过滤）</summary>
          <div class="ai-set-row" data-tip="${TIPS.filterOn}"><span class="ai-set-label">启用过滤</span>
            <span class="ai-set-ctrl">
              <label style="display:flex;align-items:center;gap:4px;cursor:pointer">
                <input type="checkbox" data-ai="filterOn" /> 开启（关闭则保留模型原始输出）
              </label>
            </span></div>
        </details>
        <details class="ai-set-group">
          <summary>垃圾 / 散词过滤</summary>
          ${range("gibberishMinLen", 0, 10, 1, "汉字≤此值不判垃圾（建议 2）", "极短放宽")}
          ${range("gibberishCov", 0, 1, 0.05, "覆盖率＜此值判散词（建议 0.2）", "覆盖率门槛")}
        </details>
        <details class="ai-set-group">
          <summary>填充词 / 循环幻觉过滤</summary>
          ${range("fillerCount", 1, 20, 1, "填充词≥此数判乱语（建议 4）", "填充词密度")}
          ${range("fillerMaxCJK", 2, 40, 1, "≥此汉字才查连续重复（建议 6）", "连续填充句长")}
          ${range("hallucMinLen", 4, 60, 1, "循环检测最小字符（建议 12）", "循环最小长")}
          ${range("hallucRepeat", 2, 40, 1, "某串重复≥此数判幻觉（建议 6）", "循环重复次")}
          <div class="ai-set-row" data-tip="循环检测的重复串长度范围（2~4 字）。越短越易抓短循环、但也可能误伤正常短词重复；越长只查长串。一般 2~4。"><span class="ai-set-label">循环串范围</span>
            <span class="ai-set-ctrl">
              <input type="range" data-ai="hallucMinStr" min="1" max="8" step="1" style="width:70px" />
              <span class="ai-set-val" data-ai-val="hallucMinStr"></span>
              <span class="ai-set-unit">~</span>
              <input type="range" data-ai="hallucMaxStr" min="1" max="8" step="1" style="width:70px" />
              <span class="ai-set-val" data-ai-val="hallucMaxStr"></span>
            </span></div>
        </details>
        <details class="ai-set-group">
          <summary>邻近去重</summary>
          ${range("dedupSec", 0, 600, 10, "秒（仅临近句去重，建议 120）", "去重时间窗")}
          ${range("dedupMinLen", 2, 40, 1, "汉字≥此值才去重（建议 10）", "去重句长")}
          ${range("adjGap", 0, 10, 0.1, "秒（紧邻间隙＜此值判复读，建议 1.5）", "相邻间隙")}
        </details>
      </div>
      <div class="ai-set-actions">
        <button class="lcp-btn" data-ai-act="reset">恢复默认</button>
        <button class="lcp-btn green ai-set-go" data-ai-act="go">🎤 开始转字幕</button>
        <button class="lcp-btn blue ai-set-live" data-ai-act="live" title="随播放进度即时识别当前窗字幕：点进度条立即出该段，识别过的不再重复；需视频正在播放且有声">即时转字幕</button>
      </div>`;
  }
  /* 绑定设置表单：初始化下拉值 + change 保存。返回 settings 引用 */
  function bindAISettings(container, settings, onStart, getDur) {
    /* [R325] 四意图滑块=唯一手动旋钮。确保 _intent 存在并派生底层参数（首次打开 / 老配置缺 _intent 时兜底）。 */
    if (!settings._intent || typeof settings._intent !== "object") {
      settings._intent = { speed: 50, completeness: 50, filter: 50, granularity: 50 };
    }
    applyIntent(settings);
    /* 被四滑块派生的原始控件设为只读（由 applyIntent 回填），用户只拖四滑块即可 */
    DERIVED_KEYS.forEach((k) => {
      const el = container.querySelector('[data-ai="' + k + '"]');
      if (el) { el.disabled = true; el.setAttribute("data-derived", "1"); }
    });
    const estVal = container.querySelector("#ai-est-val");
    const estInfo = container.querySelector("#ai-est-info");
    const estReset = container.querySelector("#ai-est-reset");
    let _estRetry = 0;
    const refreshEst = () => {
      if (!estVal) return;
      const durationSec = getDur();
      if (!(durationSec > 0) || !isFinite(durationSec)) {
        estVal.textContent = "选好视频/音频后显示"; if (estInfo) estInfo.setAttribute("data-tip", "");
        /* 播放器可能晚于面板打开才挂载/出元数据：有限重试（约 8s）拿到时长即刷新预计，拿到后清零。 */
        if (_estRetry < 12) { _estRetry++; setTimeout(refreshEst, 700); }
        return;
      }
      _estRetry = 0;
      const d = estimateDetails(durationSec, settings);
      const label = (d.source === "calibrated" || d.source === "calibrated-compat") ? " · 已按本机校准" : " · 按默认系数估算";
      /* R300：首载模型未缓存 → 显示范围「约 X ~ Y 分」（下载时间不确定）；已缓存或差值小 → 显示单值 */
      const rangeTxt = (d.cold && d.secMax - d.secMin > 60) ? ("约 " + fmtEst(d.secMin) + " ~ " + fmtEst(d.secMax)) : ("约 " + fmtEst(d.sec));
      estVal.textContent = rangeTxt + "（音频 " + fmtClock(durationSec) + "）" + label;
      if (estInfo) {
        const P = d.model === "base" && (settings.dtype !== "q4") ? 2 : 1;
        const per = Math.max(1, Math.floor(d.effThreads / P));
        const paraTxt = d.effThreads > 1 ? per + " 线程×" + P + "实例（共 " + d.effThreads + " 工作线程）" : "1 线程";
        const sourceTxt = d.source === "calibrated" ? "本机历史校准（" + d.calibKey + "）" : (d.source === "calibrated-compat" ? "本机历史校准（兼容模式，已按当前线程/束宽缩放）" : "默认经验系数，运行后自动校准");
        const dlTxt = /^sensevoice/.test(d.model) ? "\n本地内置模型 · 零下载（WASM 初始化 ~2s）"
          : (d.cold ? ("\n⚠ 首次转写需下载模型 ~" + d.modelMB + "MB（已缓存则秒开；下载 2~8MB/s，约 " + d.dlSec.min + "~" + d.dlSec.max + " 秒）") : "\n模型已缓存（WASM 初始化 ~2s）");
        estInfo.setAttribute("data-tip", "预计 = 音频时长 " + fmtClock(d.audio) + " × 实时率 " + d.rtf.toFixed(2) + " + 段数开销" + dlTxt + "\n模型：" + d.model + " · 设置线程：" + d.threads + " · 实际并行：" + paraTxt + "\n依据：" + sourceTxt + "\n音频时长取自当前视频/文件的总时长。");
      }
      /* 调试：打开设置面板时把预计明细打到控制台，方便核对“预计不准” */
      try { console.log("[LC] 预计明细", JSON.stringify({ duration: durationSec, settings: { model: settings.model, threads: settings.threads, dtype: settings.dtype }, estimate: d, calib: _RTF_CALIB })); } catch (e) {}
    };
    /* R310：SenseVoice 现已消费「块长 chunkLength（= 解码窗长）+ 重叠 strideLength」，从 WHISPER_ONLY 移除 →
       选 SenseVoice 时这俩控件不再灰显、可调可存（驱动窗长/窗间重叠）。
      WHISPER_ONLY 余下仍是 SenseVoice 不消费项（固定 int8 模型/量化/束搜索/静音阈值/线程数——
      sv-node.wasm 单线程构建，sherpa 强制 num_threads→1，threads 对 SV 恒无效）。
      另新增 SENSEVOICE_ONLY={segLen}：仅 SenseVoice 窗内切分用，选 Whisper 时灰显，避免误以为在调参。 */
    const WHISPER_ONLY = new Set(["model", "dtype", "beams", "noSpeech", "threads"]);
    const SENSEVOICE_ONLY = new Set(["segLen"]);
    const _syncEngineScopedRows = (root, engine) => {
      root.querySelectorAll(".ai-set-row").forEach((row) => {
        const ctrl = row.querySelector("[data-ai]");
        const k = ctrl && ctrl.getAttribute("data-ai");
        if (!k) return;
        /* R310：双集合——WHISPER_ONLY 在 SenseVoice 下隐藏；SENSEVOICE_ONLY 在 Whisper 下隐藏。
           [R326] 从"灰显+提示"改为"整行显隐"：引擎专属参数随引擎切换真正分开（通用/专用切换处理），
           不再灰显占位误导；共用项（语言/线程/块长/重叠等）两端常显。 */
        let off = false;
        if (WHISPER_ONLY.has(k)) { off = engine === "sensevoice"; }
        else if (SENSEVOICE_ONLY.has(k)) { off = engine === "whisper"; }
        else return;
        row.style.display = off ? "none" : "";
        row.classList.toggle("is-engine-disabled", false);
        const hint = row.querySelector(".ai-engine-hint");
        if (hint) hint.remove();
      });
      /* [R326] 引擎两个切换按钮的高亮同步（点哪个亮哪个） */
      root.querySelectorAll(".ai-engine-btn").forEach((b) => {
        b.classList.toggle("active", b.getAttribute("data-engine") === engine);
      });
    };
    /* [R325] 字幕粒度已并入四意图滑块（intent:granularity），由 applyIntent 统一经 applyIntentSliders 派生
       segLen(SV)/lineMaxLen(Whisper)；旧的独立 syncGranularity 双向映射已删除（滑块不再单独落库）。 */
    const apply = () => {
      container.querySelectorAll("[data-ai]").forEach((el) => {
        const key = el.getAttribute("data-ai");
        if (key === "pbEnabled") { /* 播放弹窗字幕开关：不存进 ai_settings，单独控制 */
          el.checked = pbEnabled();
          return;
        }
        if (key.indexOf("intent:") === 0) { /* [R325] 四意图滑块：值来自 settings._intent */
          const name = key.slice("intent:".length);
          const v = (settings._intent && settings._intent[name] != null) ? settings._intent[name] : 50;
          if (parseFloat(el.value) !== v) el.value = v;
          const display = container.querySelector('[data-ai-val="' + key + '"]');
          if (display) display.textContent = v;
          return;
        }
        if (el.type === "checkbox") { el.checked = !!settings[key]; return; } /* 过滤总开关等普通 checkbox 存 settings */
        const v = settings[key];
        if (v === undefined) return;
        if (el.type === "range") {
          if (parseFloat(el.value) !== v) el.value = v;
          const display = container.querySelector('[data-ai-val="' + key + '"]');
          if (display) display.textContent = v;
        } else {
          if (el.value !== String(v)) el.value = String(v);
        }
      });
      /* [R326] 引擎两个切换按钮的高亮态（点哪个亮哪个，与 settings.aiEngine 一致） */
      container.querySelectorAll(".ai-engine-btn").forEach((b) => {
        b.classList.toggle("active", b.getAttribute("data-engine") === settings.aiEngine);
      });
      refreshEst();
    };
    const saveVal = (key, val) => {
      /* R303c：SenseVoice 引擎下 Whisper 专属项不写、不刷新（避免污染 Whisper 配置；灰显已防误改，此处双保险） */
      if (key && WHISPER_ONLY.has(key) && settings.aiEngine === "sensevoice") return;
      settings[key] = val;
      /* [R311] 记录"用户显式手调过"的旋钮。seg/threads 原先被两端按时长无条件覆盖（面板打开时 +
         offscreen 转写前），置位后两端都改为尊重用户值 → 手调真正生效。
         注意：只认【手动改输入框】这一条路径；预设档一键套用不置位（4 档 seg 均为 300，
         若视作手调会让未真正关心 seg 的用户退回 300 大段，反而回归 R294 之前的卡顿/漏段风险）。 */
      /* [R312] 扩展"用户手调"标记到 块长/重叠/段长：adaptiveForDuration 现在也会按时长自动设这三项，
         不标记则面板手调会被自动值覆盖（同 R311 的 seg/threads 旧症）。预设档一键套用仍不置位（理由见 R311 注释）。 */
      if (key === "seg" || key === "threads" || key === "chunkLength" || key === "strideLength" || key === "segLen") {
        if (!settings._userSet || typeof settings._userSet !== "object") settings._userSet = {};
        settings._userSet[key] = 1;
      }
      saveAISettings(settings);
      refreshEst(); /* 任何设置改动后统一刷新预计总时长（覆盖 range/number/checkbox 全部路径） */
    };
    container.addEventListener("input", (e) => {
      const el = e.target;
      const key = el && el.getAttribute("data-ai");
      if (!key) return;
      /* [R325] 四意图滑块：拖任一即更新 _intent 并派生全部底层参数（其他分段参数全自适应） */
      if (key.indexOf("intent:") === 0) {
        const name = key.slice("intent:".length);
        settings._intent[name] = parseFloat(el.value);
        applyIntent(settings);
        apply();
        saveAISettings(settings);
        refreshEst();
        syncPresetActive(container, settings);
        return;
      }
      if (el.getAttribute("data-derived") === "1") return; /* 派生控件只读，跳过 */
      if (el.type === "range") {
        const v = parseFloat(el.value);
        saveVal(key, v);
        const display = container.querySelector('[data-ai-val="' + key + '"]');
        if (display) display.textContent = v;
        refreshEst();
      } else if (el.type === "number") {
        let v = parseFloat(el.value);
        /* [R316] NaN 防毒：清空输入框 parseFloat("")=NaN，不拦截会 Math.max(lo,NaN)=NaN → JSON 存 null → 配置毒化 */
        if (isNaN(v)) { el.value = (settings[key] != null) ? settings[key] : ""; return; }
        /* clamp to min/max */
        const lo = parseFloat(el.min), hi = parseFloat(el.max);
        if (!isNaN(lo)) v = Math.max(lo, v);
        if (!isNaN(hi)) v = Math.min(hi, v);
        const ROUND_KEYS = { beams: 1, seg: 1, threads: 1, chunkLength: 1, strideLength: 1, segLen: 1, gibberishMinLen: 1, fillerCount: 1, fillerMaxCJK: 1, hallucMinLen: 1, hallucRepeat: 1, hallucMinStr: 1, hallucMaxStr: 1, dedupSec: 1, dedupMinLen: 1, lineMaxLen: 1 };
        if (ROUND_KEYS[key]) v = Math.round(v); /* gibberishCov/adjGap 保留小数 */
        saveVal(key, v);
      }
    });
    /* [R327] 引擎配置隔离：settings._engineCfg = { whisper: {cfg,intent}, sensevoice: {cfg,intent} }，
       每个引擎独立保存自己的一套配置 + 滑块位置；切换时整套快照/恢复，互不污染——
       "切引擎后设置界面的配置跟着变"（用户要求）。控制字段不入快照。 */
    const _ENG_CTRL = new Set(["aiEngine", "_engineCfg", "_userSet", "_intent", "pbEnabled"]);
    const _engineSnap = (st) => {
      const snap = { cfg: {}, intent: Object.assign({}, st._intent || { speed: 50, completeness: 50, filter: 50, granularity: 50 }) };
      Object.keys(st).forEach((k) => { if (!_ENG_CTRL.has(k)) snap.cfg[k] = st[k]; });
      return snap;
    };
    const _engineLoad = (st, eng) => {
      const _engCfg = st._engineCfg || (st._engineCfg = {});
      const _t = _engCfg[eng];
      if (_t && _t.cfg) {
        Object.keys(st).forEach((k) => { if (!_ENG_CTRL.has(k)) delete st[k]; });
        Object.assign(st, _t.cfg);
        st._intent = Object.assign({}, _t.intent || { speed: 50, completeness: 50, filter: 50, granularity: 50 });
      } else {
        Object.keys(AI_SETTINGS_DEFAULT).forEach((k) => { st[k] = AI_SETTINGS_DEFAULT[k]; });
        st._intent = { speed: 50, completeness: 50, filter: 50, granularity: 50 };
      }
      st.aiEngine = eng;
      /* 切换后清手调标记：目标引擎配置按默认/自适应兜底，避免旧引擎手调标记串台 */
      try { delete st._userSet; } catch (e) { st._userSet = undefined; }
      return st;
    };
    /* [R326/R327] 引擎两个分开的切换按钮：点选即切换，整套配置（参数+滑块）快照/恢复 */
    container.querySelectorAll(".ai-engine-btn").forEach((b) => {
      b.addEventListener("click", (e) => {
        e.stopPropagation();
        const eng = b.getAttribute("data-engine");
        if (!eng || eng === settings.aiEngine) return;
        const _old = settings.aiEngine;
        if (!settings._engineCfg) settings._engineCfg = {};
        if (_old) settings._engineCfg[_old] = _engineSnap(settings);   /* 1) 快照当前引擎 */
        _engineLoad(settings, eng);                                    /* 2) 加载目标引擎整套配置 */
        saveAISettings(settings);
        _syncEngineScopedRows(container, eng);
        applyIntent(settings);   /* 3) 用目标引擎的滑块位置重派派生参数 */
        apply();
        /* [R326] 切到 whisper（通用·需下载模型）且本视频从未预热过 → 补一次静默预热（prefetch 模型+音频），
           避免转写时才现下 240MB；sensevoice 本地零下载无需预热模型 */
        if (eng === "whisper") {
          try {
            const _bv = getBvidFromUrl();
            if (panel && !panel._transcribing && !panel._online && _bv && panel._warmBvid !== _bv) {
              panel._warmPromise = panel._warmupOnline();
            }
          } catch (e) {}
        }
      });
    });
    /* select 仍走 change */
    container.addEventListener("change", (e) => {
      const el = e.target;
      const key = el && el.getAttribute("data-ai");
      if (!key || el.type === "range" || el.type === "number") return;
      if (key === "pbEnabled") { setPlaybackBarEnabled(el.checked); return; }
      if (el.type === "checkbox") { saveVal(key, el.checked); return; }
      settings[key] = el.value;
      saveAISettings(settings);
      refreshEst();
      /* R303c：切换引擎时同步 Whisper 专属项的灰显/提示（切到 SenseVoice 灰显，切回 Whisper 恢复）；
         [R325] 同时重算意图派生（granularity 在 SV→segLen、Whisper→lineMaxLen 间重新映射） */
      if (key === "aiEngine") { _syncEngineScopedRows(container, el.value); applyIntent(settings); apply(); }
    });
    /* 设置面板内的「开始转字幕」按钮 */
    const goBtn = container.querySelector('[data-ai-act="go"]');
    if (goBtn && onStart) goBtn.addEventListener("click", (e) => { e.stopPropagation(); onStart(); });
    /* 恢复默认：仅重置 AI 设置字段（pbEnabled 是独立显示开关，不动） */
    const resetBtn = container.querySelector('[data-ai-act="reset"]');
    if (resetBtn) resetBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      Object.keys(AI_SETTINGS_DEFAULT).forEach((k) => { settings[k] = AI_SETTINGS_DEFAULT[k]; });
      /* [R311] 恢复默认必须同时清掉"用户手调"标记（它不在 AI_SETTINGS_DEFAULT 里，否则会残留），
         清掉后 seg/threads 回到"按视频时长自动"兜底行为。 */
      try { delete settings._userSet; } catch (e) { settings._userSet = undefined; }
      /* [R327] 恢复默认同时清掉引擎配置快照（否则切引擎时还会把旧快照翻出来） */
      try { delete settings._engineCfg; } catch (e) { settings._engineCfg = undefined; }
      /* [R325] 四滑块回到默认 50（均衡），并据此重派所有底层参数 */
      settings._intent = { speed: 50, completeness: 50, filter: 50, granularity: 50 };
      applyIntent(settings);
      saveAISettings(settings);
      apply();
      /* [R317] 恢复默认会把 aiEngine 重置回 whisper，必须重跑引擎灰显/提示同步，
         否则界面残留"仅 Whisper 生效（当前为 SenseVoice）"的灰显与提示，状态打架。 */
      _syncEngineScopedRows(container, settings.aiEngine);
    });
    /* 重置本机速度校准 */
    if (estReset) estReset.addEventListener("click", (e) => {
      e.stopPropagation();
      _RTF_CALIB = {};
      _saveRtfCalib();
      refreshEst();
      try { console.log("[LC] 已重置本机速度校准"); } catch (e2) {}
    });
    apply();
    /* R303c：首次渲染后即按当前引擎同步 Whisper 专属项灰显（默认 whisper 不灰显，切过 SenseVoice 再开面板则灰显） */
    _syncEngineScopedRows(container, settings.aiEngine);
    container._apply = apply;
  }
  /* 打开「字幕识别设置」居中弹窗（解决面板过长过窄：标签页拆分基础/过滤 + 宽 460 + 内部滚动 + 遮罩/ESC 关闭） */
  async function openAISettingsModal(root, settings, onStart, onLive, durationSec) {
    if (!root) return;
    await loadPresets(); /* 载入用户微调过的预设档（覆盖层） */
    await loadUserPresets(); /* [R329] 载入用户自定义档（四意图点，持久记录） */
    /* R297e/R299：面板打开时按当前时长自适应 seg/threads 并【写回缓存】——offscreen 实际转写
       无条件按同式覆盖（<3min→seg30/2线程，3~10min→seg60/2线程，>10min→seg120/2线程），
       缓存里的旧 seg（如 300）从不参与实际执行，却会让面板显示错误值。写回后：
       ① 默认进入面板即显示按时长调好的配置；② 下次打开读到的就是自适应值，不再显示过期缓存。 */
    const durs = (typeof durationSec === "function") ? durationSec() : (durationSec || 0);
    /* [R311 · 2026-08-16 修「面板参数不生效」] 原实现每次打开面板就【无条件覆盖并持久化】
       seg/threads，等于把用户手调的值直接写死抹掉 → 用户永远调不动这两项（UI 白设置）。
       现改为：① 仅当用户从未手调过该旋钮时，才按时长填入自适应建议值（纯显示，保持面板与
       执行层一致）；② 不再 saveAISettings 持久化（不污染用户配置，下次打开会重算，显示照样正确）；
       ③ 用户手调过（_userSet 置位）→ 原值照显、原值照跑，offscreen 端 adaptiveForDuration 同步尊重。 */
    /* [R314] 默认/预设 seg 已统一为 0（自动，按视频时长自适应），旧 300 是"永不生效"的假值。
       仅当 seg=0 且未手调时才给按时长建议值（纯显示）；手调/非 0 值照显照跑。 */
    if (durs > 0 && isFinite(durs)) {
      const _us = settings._userSet || {};
      const _mins = durs / 60;
      if (!_us.seg && settings.seg === 0) settings.seg = _mins < 3 ? 30 : (_mins < 10 ? 60 : 120);
      if (!_us.threads) settings.threads = 2;
    }
    const old = root.querySelector("#ai-modal");
    if (old) old.remove();
    const wrap = document.createElement("div");
    wrap.id = "ai-modal";
    wrap.className = "ai-modal-backdrop";
    wrap.innerHTML =
      '<div class="ai-modal" role="dialog" aria-modal="true">' +
        '<div class="ai-modal-head"><span>字幕识别设置</span><span style="font-size:11px;opacity:.55;margin-left:8px">代码 v' + CODE_VER + ' · 设置 schema v' + SETTINGS_VER + '</span><button class="ai-modal-x" data-ai-close type="button" aria-label="关闭">×</button></div>' +
        '<div class="ai-modal-tabs">' +
          '<button class="ai-modal-tab active" data-tab="basic" type="button">基础参数</button>' +
          '<button class="ai-modal-tab" data-tab="filter" type="button">字幕过滤</button>' +
        '</div>' +
        '<div class="ai-modal-body"></div>' +
      '</div>';
    root.appendChild(wrap);
    /* 参数行悬停提示：自定义 tooltip（比原生 title 详细、即时、可换行）。
       注意：每次打开先移除旧 modal 但保留 tip，新 modal 会被 append 到 tip 之后；
       tip 与 modal 同 z-index，后出现的在上 → 重复打开时 modal 会盖住 tip。
       因此这里必须把 tip 重新 append 到末尾，确保它永远绘制在 modal 之上。 */
    let tipEl = root.querySelector(".ai-tip");
    if (!tipEl) { tipEl = document.createElement("div"); tipEl.className = "ai-tip"; }
    root.appendChild(tipEl);
    const body = wrap.querySelector(".ai-modal-body");
    body.innerHTML = aiSettingsHTML();
    bindAISettings(body, settings, onStart, typeof durationSec === "function" ? durationSec : () => durationSec);
    /* R297d：把 body 挂到 window，让 SPA 换视频时能从外部调用 _apply() 重算（getter 自动拿新 video.duration） */
    try { window._lcLastSettingsModalBody = body; } catch (e) {}
    const placeTip = (row) => {
      const txt = row.getAttribute("data-tip");
      if (!txt) { tipEl.classList.remove("show"); return; }
      tipEl.textContent = txt;
      tipEl.classList.add("show");
      const r = row.getBoundingClientRect();
      let x = r.right + 10;
      tipEl.style.left = x + "px";
      tipEl.style.top = r.top + "px";
      requestAnimationFrame(() => {
        const tr = tipEl.getBoundingClientRect();
        if (tr.right > window.innerWidth - 8) x = Math.max(8, r.left - tr.width - 10);
        let y = r.top;
        if (tr.bottom > window.innerHeight - 8) y = Math.max(8, window.innerHeight - tr.height - 8);
        tipEl.style.left = x + "px";
        tipEl.style.top = y + "px";
      });
    };
    body.addEventListener("mouseover", (e) => {
      const row = e.target.closest("[data-tip]");
      if (row) placeTip(row);
    });
    body.addEventListener("mouseout", (e) => {
      const row = e.target.closest("[data-tip]");
      if (row && row.contains(e.relatedTarget)) return; /* 仍在同行内（子元素间移动）不藏 */
      tipEl.classList.remove("show");
    });
    /* 预设档一键套用 + 高亮：套用整套联动参数（含用户微调版），刷新表单，标亮当前档 / 已自定义档 */
    const PRESET_NAME = { speed: "⚡ 极速", balance: "⚖️ 均衡", quality: "🎯 精准", clean: "🛡️ 强过滤" };
    const editbar = body.querySelector("[data-preset-editbar]");
    const editNameEl = body.querySelector("[data-preset-editname]");
    let editingPreset = null;
    body.querySelectorAll(".ai-preset").forEach((btn) => {
      btn.addEventListener("click", () => {
        const key = btn.getAttribute("data-preset");
        /* [R329] 支持自定义档：data-preset="user:名字" → AI_USER_PRESETS；内置档 → AI_INTENT_PRESETS */
        const p = (key && key.indexOf("user:") === 0) ? AI_USER_PRESETS[key.slice(5)] : AI_INTENT_PRESETS[key];
        if (!p) return;
        /* [R325] 预设=把四个滑块设到该档的位置（离散按钮分化成区间比例滑动） */
        settings._intent = { speed: p.speed, completeness: p.completeness, filter: p.filter, granularity: p.granularity };
        applyIntent(settings);
        saveAISettings(settings);
        if (typeof body._apply === "function") body._apply();
        syncPresetActive(body, settings);
      });
    });
    /* [R329] 用户自定义档：渲染列表 + 缓存/更新/删除（事件委托，动态按钮）
       渲染：把 AI_USER_PRESETS 画成可套用的档按钮 + ✎更新 + 🗑删除 */
    const renderUserPresets = () => {
      const listEl = body.querySelector(".ai-user-preset-list");
      if (!listEl) return;
      const names = Object.keys(AI_USER_PRESETS);
      listEl.innerHTML = names.map((n) => {
        const p = AI_USER_PRESETS[n] || {};
        return '<span class="ai-preset-item">' +
          '<button type="button" class="ai-preset" data-preset="user:' + n + '" title="' + n + '（自定义档：速度 ' + p.speed + ' / 完整度 ' + p.completeness + ' / 过滤度 ' + p.filter + ' / 粒度 ' + p.granularity + '，点一下套用）">' + n + '</button>' +
          '<button type="button" class="ai-preset-mini" data-act="update-user-preset" data-name="' + n + '" title="更新为当前滑块位置">✎</button>' +
          '<button type="button" class="ai-preset-mini" data-act="delete-user-preset" data-name="' + n + '" title="删除该档">🗑</button>' +
        '</span>';
      }).join("");
    };
    const syncUserPresetActions = () => { renderUserPresets(); syncPresetActive(body, settings); };
    /* [R329] 初始渲染自定义档列表 + 高亮（AI_USER_PRESETS 已在 openAISettingsModal 内 loadUserPresets 载入） */
    renderUserPresets();
    syncPresetActive(body, settings);
    body.addEventListener("click", (e) => {
      const t = e.target;
      const act = t && t.getAttribute && t.getAttribute("data-act");
      if (act === "save-user-preset") {
        const it = settings._intent || { speed: 50, completeness: 50, filter: 50, granularity: 50 };
        const name = nextUserPresetName();
        AI_USER_PRESETS[name] = { speed: it.speed, completeness: it.completeness, filter: it.filter, granularity: it.granularity };
        persistUserPresets();
        syncUserPresetActions();
        try { if (typeof panel !== "undefined" && panel && panel.setStatus) panel.setStatus("✅ 已缓存自定义档「" + name + "」（可随时 ✎ 更新 / 🗑 删除）", false); } catch (err) {}
      } else if (act === "update-user-preset") {
        const name = t.getAttribute("data-name");
        if (!name || !AI_USER_PRESETS[name]) return;
        const it = settings._intent || { speed: 50, completeness: 50, filter: 50, granularity: 50 };
        AI_USER_PRESETS[name] = { speed: it.speed, completeness: it.completeness, filter: it.filter, granularity: it.granularity };
        persistUserPresets();
        syncUserPresetActions();
      } else if (act === "delete-user-preset") {
        const name = t.getAttribute("data-name");
        if (!name || !AI_USER_PRESETS[name]) return;
        delete AI_USER_PRESETS[name];
        persistUserPresets();
        syncUserPresetActions();
      } else if (t && t.getAttribute && /^user:/.test(t.getAttribute("data-preset") || "")) {
        /* [R329] 自定义档套用走事件委托（动态渲染按钮，静态 forEach 绑不到） */
        const name = t.getAttribute("data-preset").slice(5);
        const p = AI_USER_PRESETS[name];
        if (!p) return;
        settings._intent = { speed: p.speed, completeness: p.completeness, filter: p.filter, granularity: p.granularity };
        applyIntent(settings);
        saveAISettings(settings);
        if (typeof body._apply === "function") body._apply();
        syncPresetActive(body, settings);
      }
    });
    /* ✎ 编辑某档：进入编辑态，显示保存/恢复条 */
    body.querySelectorAll(".ai-preset-edit").forEach((eb) => {
      eb.addEventListener("click", () => {
        editingPreset = eb.getAttribute("data-preset-edit");
        if (editNameEl) editNameEl.textContent = PRESET_NAME[editingPreset] || editingPreset;
        if (editbar) editbar.style.display = "";
        body.querySelectorAll(".ai-preset-edit").forEach((x) => x.classList.toggle("editing", x === eb));
      });
    });
    /* 💾 保存当前表单配置为该档 */
    const saveBtn = body.querySelector('[data-act="save-preset"]');
    if (saveBtn) saveBtn.addEventListener("click", () => {
      if (!editingPreset) return;
      savePreset(editingPreset, settings);
      if (editNameEl) editNameEl.textContent = (PRESET_NAME[editingPreset] || editingPreset) + "（已保存）";
      syncPresetActive(body, settings);
    });
    /* ↺ 恢复该档内置默认 */
    const resetBtn = body.querySelector('[data-act="reset-preset"]');
    if (resetBtn) resetBtn.addEventListener("click", () => {
      if (!editingPreset) return;
      resetPreset(editingPreset);
      Object.assign(settings, AI_PRESETS[editingPreset]);
      /* [R322] 恢复内置预设同「点选套用」：清掉这些键的旧手调锁，让档值立即生效 */
      if (!settings._userSet || typeof settings._userSet !== "object") settings._userSet = {};
      PRESET_KEYS.forEach((k) => { delete settings._userSet[k]; });
      saveAISettings(settings);
      if (typeof body._apply === "function") body._apply();
      if (editNameEl) editNameEl.textContent = (PRESET_NAME[editingPreset] || editingPreset) + "（已恢复默认）";
      syncPresetActive(body, settings);
    });
    /* ⬇ 预下载识别模型：发 offscreen 预下载当前所选模型（约 80~250MB 一次性进缓存，
       之后任何页面/刷新/多标签转写零等待）。[R323] 已缓存则直说"无需下载"，避免误导；
       进度经 transcribe-status 广播显示在状态栏（挂在 onMessage 上的 _prefetchStatusListener 过滤）。 */
    const pfBtn = body.querySelector('[data-act="prefetch-model"]');
    if (pfBtn) pfBtn.addEventListener("click", async () => {
      try {
        const st = Object.assign({}, settings);
        try { if (panel && panel._aiSettings) Object.assign(st, panel._aiSettings); } catch (e) {}
        /* 命中缓存 → 直说"无需下载"；否则显示"正在下载"并起一个短时 status 监听把百分比同步出来 */
        chrome.storage.local.get(["lc_cached_models"], (r) => {
          const cached = (r && r.lc_cached_models) || [];
          const _modelId = (typeof LC_SETTINGS !== "undefined" && LC_SETTINGS && LC_SETTINGS.AI_MODELS && LC_SETTINGS.AI_MODELS[st.model]) || null;
          const _haveModel = Array.isArray(cached) && _modelId && cached.some((m) => m && m.id === _modelId);
          if (_haveModel) {
            try { panel.setStatus("✅ 模型已缓存（无需下载）"); } catch (e) {}
          } else {
            try { panel.setStatus("⬇ 正在预下载模型（80~250MB，进度见状态栏）…"); } catch (e) {}
          }
        });
        /* [R324] 必须先 ensureOffscreen：否则 offscreen 未起时 lc-prefetch-model 被丢弃（与预热同病），
           点了按钮却无任何下载/进度。 */
        try { await ensureOffscreen(); } catch (e) {}
        chrome.runtime.sendMessage({ type: "lc-prefetch-model", settings: st });
      } catch (e) {}
      close();
    });
    syncPresetActive(body, settings);
    const onKey = (e) => { if (e.key === "Escape") close(); };
    const close = () => {
      try { document.removeEventListener("keydown", onKey); } catch (e) {}
      wrap.remove();
    };
    document.addEventListener("keydown", onKey);
    /* 标签页切换 */
    wrap.querySelectorAll(".ai-modal-tab").forEach((tab) => {
      tab.addEventListener("click", () => {
        wrap.querySelectorAll(".ai-modal-tab").forEach((t) => t.classList.remove("active"));
        tab.classList.add("active");
        const name = tab.getAttribute("data-tab");
        wrap.querySelectorAll(".ai-tab-panel").forEach((p) => {
          p.style.display = (p.getAttribute("data-tab-panel") === name) ? "" : "none";
        });
      });
    });
    /* 关闭：遮罩 / × 按钮 */
    wrap.querySelectorAll("[data-ai-close]").forEach((el) => {
      el.addEventListener("click", (e) => { e.stopPropagation(); close(); });
    });
    /* 点弹窗内部不关闭（阻止冒泡到遮罩层） */
    wrap.querySelector(".ai-modal").addEventListener("click", (e) => e.stopPropagation());
    /* 开始 / 实时 后关闭弹窗 */
    const goBtn = body.querySelector('[data-ai-act="go"]');
    if (goBtn) goBtn.addEventListener("click", () => close());
    const liveBtn = body.querySelector('[data-ai-act="live"]');
    if (liveBtn) {
      if (onLive) liveBtn.addEventListener("click", (e) => { e.stopPropagation(); close(); onLive(); });
      else liveBtn.style.display = "none";
    }
  }
  /* Whisper 转写器：整段音频下载 → 本地推理 → 带时间戳字幕（供 loadCaptions 显示） */
  class WhisperTranscriber {
    constructor(onStatus) {
      this.onStatus = onStatus;   // (txt, isErr) => void
      this.pipeline = null;
      this.modelId = "Xenova/whisper-tiny";
      this.gpu = false;
      this.cancelled = false;
    }
    async ensureModel() {
      if (this.pipeline) return true;
      if (!runtimeOk()) { this.onStatus && this.onStatus("扩展上下文已断开，请刷新页面（F5）后重试", true); return false; }
      this.cancelled = false;
      installFetchProxy();   /* 模型走扩展代理（hf-mirror 被页面 CORS 拦） */
      const tf = await loadTransformers();
      const { pipeline, env } = tf;
      env.remoteHost = HF_MIRROR;       // 远端镜像：本地无模型时兜底下载
      env.allowLocalModels = true;      // R178：优先读扩展内 models/ 本地模型（秒加载，免首载等待）
      env.localModelPath = chrome.runtime.getURL("models/");
      env.backends = env.backends || {};
      env.backends.onnx = env.backends.onnx || {};
      env.backends.onnx.wasm = env.backends.onnx.wasm || {};
      const st = this.settings || {};
      const dtype = (st.dtype === "q4") ? "q4" : "q8"; /* 量化等级：q4 极速(q4 文件对 whisper 反而更大) / q8 标准 */
      const _want = parseInt(st.threads, 10);
      const _th = (_want > 0 && _want <= 8) ? Math.min(_want, 4) : 2;
      /* ⚠️ 线程硬封顶 4：实机 threads≥6 全占 CPU 卡网页（用户铁律）；4 核及以下再封顶 2 留核给网页 */
      const _cores = (typeof navigator !== "undefined" && navigator.hardwareConcurrency > 0) ? navigator.hardwareConcurrency : 4;
      this._numThreads = (typeof crossOriginIsolated !== "undefined" && crossOriginIsolated) ? (_cores <= 4 ? Math.min(_th, 2) : Math.min(_th, 4)) : 1;
      env.backends.onnx.wasm.numThreads = this._numThreads;
      env.backends.onnx.wasm.wasmPaths = chrome.runtime.getURL("vendor/");
      /* 后端固定 WASM（WebGPU 已移除：本机 Intel 核显 fp16 实测输出乱码崩坏，GPU 不可用） */
      this.gpu = false;

      const files = new Map();
      let lastPaint = 0;
      const dlT0 = Date.now();
      const onProg = (p) => {
        if (!p || !p.file) return;
        if (p.status === "progress" && p.total) files.set(p.file, { loaded: p.loaded, total: p.total });
        else if (p.status === "done") { const f = files.get(p.file); if (f) f.loaded = f.total; }
        else if (p.status === "initiate") { if (!files.has(p.file)) files.set(p.file, { loaded: 0, total: 0 }); }
        const now = Date.now();
        if (now - lastPaint < 200) return;
        lastPaint = now;
        let loaded = 0, total = 0;
        for (const v of files.values()) { loaded += v.loaded; total += v.total; }
        if (total > 0 && this.onStatus) {
          /* 速度 + 预计剩余时间：用户看到 0.3MB/s 就知道是慢不是卡死（与 offscreen 显示一致） */
          const el = (now - dlT0) / 1000;
          const speed = el > 2 ? (loaded / 1048576) / el : 0;
          const remainMB = (total - loaded) / 1048576;
          const eta = speed > 0.05 ? Math.round(remainMB / speed) : null;
          const etaTxt = eta != null ? (eta >= 60 ? Math.floor(eta / 60) + "分" + (eta % 60) + "秒" : eta + "秒") : "…";
          const spdTxt = speed > 0 ? " · " + speed.toFixed(1) + "MB/s · 预计还需 " + etaTxt : " · 预计还需 " + etaTxt;
          this.onStatus("下载识别模型 " + Math.round((loaded / total) * 100) + "%（" + (loaded / 1048576).toFixed(1) + "/" + (total / 1048576).toFixed(1) + "MB）" + spdTxt);
        }
      };
      const tryLoad = async (device, dtype, label, mid) => {
        if (this.cancelled) throw new Error("cancelled");
        if (this.onStatus) this.onStatus("加载识别引擎 · " + label + "…");
        return pipeline("automatic-speech-recognition", mid, {
          device,
          dtype: { encoder_model: dtype, decoder_model_merged: dtype },
          progress_callback: onProg,
        });
      };
      /* 模型链：用户设置优先，后续按体积降级兜底（保证能跑起来）。后端固定 WASM。 */
      const MODELS = resolveLoadChain(st);
      let loaded = false;
      for (const mid of MODELS) {
        this.modelId = mid;
        const s = mid.split("/").pop();
        try {
          this.pipeline = await tryLoad("wasm", dtype, "WASM · " + s, mid);
          if (this.pipeline) { loaded = true; break; }
        } catch (e) {
          if (/cancelled/.test(e.message || "")) return false;
          console.warn("[BiliCC] 模型 " + mid + " 加载失败，尝试下一个:", e && e.message);
          this.pipeline = null;
        }
      }
      if (!loaded || !this.pipeline) {
        if (this.onStatus) this.onStatus("识别引擎加载失败（请检查网络或磁盘空间）", true);
        return false;
      }
      if (this.onStatus) {
        this.onStatus("识别引擎就绪 · WASM（" + (this._numThreads || 1) + " 线程）· " + this.modelId.split("/").pop());
      }
      return true;
    }
    /* 解码音频 → 分段转写（120s/段 + 2s 重叠，进度精确到段）→ 返回 {text, chunks:[{start,end,text}]}
       onSegment(chunks, doneIdx, totalIdx)：每转完一段就回调，供 UI 边转边显示，不用等全部完成 */
    async transcribeBuffer(arrayBuffer, onProg, onSegment, decoded) {
      if (!this.pipeline) throw new Error("引擎未就绪");
      LC_LEXICON.configure(this.settings || {}); // 双保险：确保本实例 settings（块长/过滤阈值）即时生效
      let f32, duration;
      /* 复用上传路径已解码的 16k PCM（probe 阶段已 decode 一次），跳过第二次整段 decodeAudioData。
         上传 + 本地兜底场景由此省掉一次整段大音频解码；未提供则照常解码（B站/通用路径不受影响）。 */
      if (decoded && decoded.pcm && decoded.pcm.length >= 8000 && decoded.duration > 0.1 && isFinite(decoded.duration)) {
        if (this.onStatus) this.onStatus("复用已解码音频…");
        f32 = decoded.pcm;
        duration = decoded.duration;
      } else {
        if (this.onStatus) this.onStatus("解码音频…");
        /* OfflineAudioContext：只做离线程解码/重采样，不触音频设备、不受自动播放策略挂起、创建更轻 */
        const ctx = new OfflineAudioContext(2, 1, 16000);
        const audioBuf = await ctx.decodeAudioData(arrayBuffer.slice(0));
        if (audioBuf.numberOfChannels <= 1) {
          f32 = audioBuf.getChannelData(0);
        } else {
          const l = audioBuf.getChannelData(0), r = audioBuf.getChannelData(1);
          f32 = new Float32Array(l.length);
          for (let i = 0; i < l.length; i++) f32[i] = (l[i] + r[i]) / 2;
        }
        duration = audioBuf.duration;
        try { ctx.close(); } catch (e) {}
      }

      /* 音频能量检测：区分"下载到静音/错数据"与"有声但模型没识别"——空结果时据此判定根因。
         全音频均匀采样（每 4 帧取 1），避免"前 60s 静音、后面才有声"的视频被误判为静音 */
      let audioEnergy = 0;
      try {
        let e2 = 0, cnt = 0;
        for (let i = 0; i < f32.length; i += 4) { const s = f32[i]; e2 += s * s; cnt++; }
        audioEnergy = cnt ? Math.sqrt(e2 / cnt) : 0;
      } catch (e) {}

      /* 音频完整性检查（与 offscreen 同逻辑）：空/极短/解码失败必须明确报错，
         不能静默落到"未识别到字幕内容（纯音乐/静音）"——区分"没读取到音频"和"音频无语音" */
      if (!f32 || f32.length < 8000 || !(duration > 0.1 && isFinite(duration))) {
        throw new Error("音频解码异常（时长 " + (duration || 0).toFixed(2) + "s，数据可能下载不完整）。请重新解析音频或改用「🎧 上传音频」本地文件");
      }

      /* 分段计划：0=渐进式（首段 30s 快速出第一批，之后加长保吞吐）；60/120=固定秒数 */
      const SR = 16000;
      const st = this.settings || {};
      const fixSeg = parseInt(st.seg, 10) || 0;
      /* 重叠跟随「重叠」设置（R277：原硬编码 2s → strideLength 是死参数）；默认 0 = 不重叠（防边界重复句） */
      const _stOv = Math.min(5, Math.max(0, parseInt(st.strideLength, 10) || 0));
      /* 本地路径 noSpeech 真实生效（R277）：no_speech_threshold 在 transformers.js 中不存在（R167 实锤），
         只能靠 VAD。seg=0 自动模式：VAD 检测语音段 → 推理时对「语音占比过低的静音段」跳过推理
         （阈值随 noSpeech：越大跳过越多、越省算力；越小越全）。seg>0 显式分段不门控（设多少扫多少）。 */
      const _nsLocal = (st.noSpeech != null) ? st.noSpeech : 0.05;
      let _vadSegs = [];
      try {
        if (typeof LC_VAD !== "undefined" && !fixSeg) {
          _vadSegs = LC_VAD.detectSpeech(f32, SR, {
            frameMs: 20,
            silenceThreshold: 0.0008 + _nsLocal * 0.02,
            noiseMul: 2 + _nsLocal * 8,
            medianMul: 0.06 + _nsLocal * 0.4,
            mergeGapMs: 1200 - _nsLocal * 800,
            minSpeechSec: 0.2 + _nsLocal * 0.6
          });
        }
      } catch (e) { _vadSegs = []; }
      const plan = [];
      if (fixSeg > 0) {
        for (let t = 0; t < duration && plan.length < 400; t += fixSeg) plan.push(Math.min(fixSeg, duration - t));
      } else {
        const RAMP = [30, 60, 120];
        for (let t = 0, k = 0; t < duration && plan.length < 400; k++) {
          const len = k < RAMP.length ? RAMP[k] : 120;
          plan.push(Math.min(len, duration - t));
          t += len;
        }
      }
      if (!plan.length) plan.push(duration);
      /* R237+（R282 收紧）：末段并入规则「< ASR 窗一半」才并入（与 offscreen _fixedPlan 保持一致）——
         避免 [30,30,20]→[30,50] 的 50s 大段（>chunk_length_s 被 pad 成 60s 大窗，WASM 多线程实测卡死）。
         例：63s/seg30 → [30,30,3] → [30,33]（3s<15 并入）；80s/seg30 → [30,30,20] 保留（20s≥15）。 */
      const _asrWin = Math.max(5, Math.min(30, (st.chunkLength || 30) | 0));
      if (plan.length >= 2 && plan[plan.length - 1] < _asrWin / 2) {
        plan[plan.length - 2] += plan[plan.length - 1];
        plan.pop();
      }
      const segCount = plan.length;
      const p = aiSettingsToParams(this.settings || {});
      this._noSpeechOverride = null; this._keepRaw = false; /* 全空兜底：首轮全空时临时放宽 no_speech_threshold / 保留原始输出重跑一次 */
      const runPass = async () => {
        const allChunks = [];
        let covered = 0;
        /* 增量下发：onSegment 只发新增字幕，避免消息体膨胀 + content 端全量重建 */
        let sentCount = 0;
        /* 段诊断汇总：每段的原始/过滤/保留计数，空结果时用于定位根因 */
        const allDiag = [];
        /* 段级速率 EMA：避免"30s / 几十ms ≈ 1250x"离谱显示；用最近 3 段实际耗时算速率 */
        const recentRates = [];
        const RATE_WIN = 3;
        for (let i = 0; i < segCount; i++) {
        if (this.cancelled) throw new Error("cancelled");
        const startSec = covered;
        const endSec = Math.min(duration, covered + plan[i]);
        if (endSec <= startSec + 0.05) break;
        /* VAD 静音门控（仅 seg=0 自动模式，noSpeech 真实生效 R277）：
           该段语音占比 < 阈值 → 纯静音段，跳过推理（省算力 + 防静音幻觉），covered 前进到段尾 */
        if (!fixSeg && _vadSegs.length && typeof LC_VAD !== "undefined" && LC_VAD.shouldSkipSegment) {
          const _skipFrac = 0.05 + _nsLocal * 0.3;
          if (LC_VAD.shouldSkipSegment(_vadSegs, startSec, endSec, _skipFrac)) {
            covered = endSec;
            continue;
          }
        }
        const from = Math.max(0, Math.round((startSec - (i > 0 ? _stOv : 0)) * SR));
        const to = Math.min(f32.length, Math.round(endSec * SR));
        const seg = f32.subarray(from, to);
        const offset = from / SR;
        const segPlanLen = endSec - startSec;
        /* 每段开始前让出主线程，保证页面滚动/播放不卡（本地单线程推理是阻塞计算） */
        await new Promise((r) => setTimeout(r, 16));
        if (onProg) onProg(i + 1, segCount, duration);
        /* 段内心跳：本地单线程推理可能跑很久，每秒刷新状态避免"看着像卡死" */
        const segStart = Date.now();
        const hb = setInterval(() => {
          const pct = duration > 0 ? Math.round((covered / duration) * 100) : 0;
          const segEl = (Date.now() - segStart) / 1000;
          const segEtaTxt = segEl < segPlanLen ? Math.max(0, Math.round(segPlanLen - segEl)) + "s" : "即将完成";
          /* 预计剩余总时间：剩余音频秒 / 最近速率（EMA；首段用本段即时速率） */
          const rateNow = recentRates.length
            ? recentRates.reduce((a, b) => a + b, 0) / recentRates.length
            : (segEl > 0.5 ? segPlanLen / segEl : 0);
          let etaTxt = "";
          if (rateNow > 0.05 && isFinite(rateNow)) {
            const etaS = Math.max(0, Math.round((duration - covered) / rateNow));
            etaTxt = etaS >= 60 ? " · 预计还剩 " + Math.floor(etaS / 60) + "分" + (etaS % 60) + "秒" : " · 预计还剩 " + etaS + "秒";
          }
          if (this.onStatus) this.onStatus("识别中 " + pct + "% · 当前 " + fmtClock(covered) + " / " + fmtClock(duration) + " · 第 " + (i + 1) + "/" + segCount + " 段 · 已出 " + allChunks.length + " 条 · 本段已用 " + Math.round(segEl) + "s · 本段还差 " + segEtaTxt + etaTxt, false, pct);
        }, 2000);
        let out = null;
        let segFailed = false;
        try {
          /* 单段超时（R279 回落，与 offscreen 一致）：真死锁尽快跳（10 分钟内），正常留足余量。
             超时 = max(180s, 段计划秒数×20s)。 */
          out = await withTimeout(this.pipeline(seg, {
            /* transformers.js 只认 ISO 639-1 代码；本地全空兜底 _langOverride="auto" 时不传（自动检测） */
            language: this._langOverride === "auto" ? undefined : normLang(this._langOverride || p.language || "chinese"),
            task: "transcribe",
            /* ⚠️ 真实消费参数：本 build(818KB transformers.min.js) 仅认 chunk_length_s/stride_length_s/return_timestamps（R167 实锤其余为死参数）。
               实时块长 20s（R178）：chunk_length_s 跟随块长，避免短块补零浪费；密集语音 EOT 早停丢块尾由"尾部重送"治（R178），不再压小块。 */
            chunk_length_s: (p.chunkLength || 20),
            /* [R332] 保留 0：原 `(p.strideLength || 3)` 把「重叠=0」顶成 3（0||3=3）→ 本地回退路径
               永远重叠 3s 出重复字幕（与 offscreen 1531 同款 bug，R275 明令默认 0=不重叠）。 */
            stride_length_s: (p.strideLength != null && !isNaN(Number(p.strideLength))) ? Number(p.strideLength) : 0,
            return_timestamps: true,
            num_beams: p.num_beams || 1,
            /* 活参数：temperature（build 消费 temperature 本身） */
            temperature: 0,
            /* ↓↓↓ 以下为死参数（R167 实锤本 build 不消费），保留兼容完整版 */
            temperature_increment_on_fallback: 0.2,
            compression_ratio_threshold: 2.4,
            logprob_threshold: -1.0,
            no_speech_threshold: this._noSpeechOverride != null ? this._noSpeechOverride : (p.no_speech_threshold != null ? p.no_speech_threshold : 0.0),
            /* 死参数（本 build 不消费）：condition_on_previous_text 实际未被读取，保留兼容完整版 */
            condition_on_previous_text: false,
            /* 中文识别准确率提升：官方推荐提示词，倾向简体普通话 */
            initial_prompt: "以下是普通话的句子。",
            /* ⚠️ 不设 repetition_penalty / no_repeat_ngram_size：非 Whisper 官方参数，
               会惩罚正常口语自然重复，降低识别质量。回归官方默认 */
          }), Math.max(180000, Math.round(segPlanLen * 20000)));
        } catch (e) {
          if (this.cancelled) throw new Error("cancelled");
          segFailed = true;
          console.warn("[BiliCC] 第 " + (i + 1) + " 段转写失败/超时，已跳过:", e && e.message);
        } finally {
          clearInterval(hb);
        }
        /* 失败/超时也推进 covered，避免后续段从错误位置开始 */
        covered = endSec;
        const segCaps = [];
        /* 段级诊断：追踪模型输出 vs 过滤丢弃，空结果时可定位根因 */
        const segDiag = { raw: 0, emptyTxt: 0, overlapDup: 0, invalid: 0, adjDup: 0, placeholder: 0, kept: 0 };
        if (!segFailed && out) {
          segDiag.raw = (out.chunks || []).length;
          for (const c of (out.chunks || [])) {
            const s = (c.timestamp && c.timestamp[0] != null) ? c.timestamp[0] + offset : null;
            const e = (c.timestamp && c.timestamp[1] != null) ? c.timestamp[1] + offset : null;
            const txt = (c.text || "").trim();
            if (!txt) { segDiag.emptyTxt++; continue; }
            const _t = LC_LEXICON.correct(toSimplified(txt));
            /* R296 幻觉硬过滤（不受 _keepRaw 兜底影响）：循环幻觉是模型失效产物，排查/兜底都不保留 */
            if (LC_LEXICON.isHallucination(_t)) { segDiag.invalid++; continue; }
            if (!this._keepRaw && !LC_LEXICON.isValid(_t)) { segDiag.invalid++; continue; } // 散词/捏造/乱码 或 结构非法（单词沙拉）→ 丢弃（_keepRaw 兜底重试时保留原始）
            /* 段头重叠去重：仅丢"完全相同的真复读"（同一句被识别两遍）；
               更完整的句子（与上条相似但更长 / 包含上条）一律保留——保留更完整文本、
               重叠合并交给 normalizeChunks 在返回前统一处理，避免"中间句子被当重复删" */
            if (i > 0 && s != null && s < startSec - 0.2) {
              const dup = allChunks.some((x) => x.text === _t);
              if (dup) { segDiag.overlapDup++; continue; }
            }
            segCaps.push({ start: s, end: e, text: _t });
          }
          segDiag.kept = segCaps.length;
          /* 相邻重复过滤：静音区复读同一句时删掉重复条（与上一条文本相同） */
          for (let k = segCaps.length - 1; k > 0; k--) {
            if (segCaps[k].text === segCaps[k - 1].text) { segCaps.splice(k, 1); segDiag.adjDup++; }
          }
          /* 时间轴兜底：end 缺失/为 0/小于 start → 补时长（修复导出的 end=00:00:00） */
          for (let k = 0; k < segCaps.length; k++) {
            const c = segCaps[k];
            if (c.start == null) c.start = k > 0 ? segCaps[k - 1].end : startSec;
            if (c.end == null || !isFinite(c.end) || c.end <= c.start) {
              c.end = (k + 1 < segCaps.length && segCaps[k + 1].start != null) ? segCaps[k + 1].start : (c.start || 0) + 2;
            }
            if (!isFinite(c.start)) c.start = startSec;
          }
          /* 括号占位词过滤：整条是 (xx)(xx) 误识（背景音乐/音效） */
          const beforePh = segCaps.length;
          for (let k = segCaps.length - 1; k >= 0; k--) {
            if (isPlaceholderText(segCaps[k].text)) segCaps.splice(k, 1);
          }
          segDiag.placeholder = beforePh - segCaps.length;
          /* chunks 为空但有整段文本：兜底成一条，避免这一段字幕凭空消失 */
          if (!segCaps.length) {
            const whole = ((out && out.text) || "").trim();
            if (whole && !isPlaceholderText(whole)) {
              const _w = LC_LEXICON.correct(toSimplified(whole));
              if (LC_LEXICON.isValid(_w)) segCaps.push({ start: startSec, end: endSec, text: _w });
            }
          }
          /* 段诊断日志：只在结果异常时输出（原始=0 或 全部被过滤），正常转写不刷屏 */
          if (segDiag.raw === 0 || (segDiag.raw > 0 && segDiag.kept === 0 && segDiag.placeholder === 0)) {
            console.warn("[BiliCC] 第" + (i + 1) + "段诊断:", JSON.stringify(segDiag),
              out ? ("| 模型text=" + ((out.text || "").slice(0, 80))) : "| 模型返回null",
              "| failed=", segFailed);
          }
        } else if (segFailed) {
          console.warn("[BiliCC] 第" + (i + 1) + "段转写失败/超时");
        }
        allDiag.push(segFailed ? { failed: true } : segDiag);
        allChunks.push.apply(allChunks, segCaps);
        /* 边转边显示：每段完成即回调增量（只发新增），UI 立刻能看前几段字幕 */
        if (onSegment && allChunks.length > sentCount) {
          try { onSegment(allChunks.slice(sentCount), i + 1, segCount); } catch (e) {}
          sentCount = allChunks.length;
        }
        /* 段级真实速率 = 段计划时长 / 段实际耗时；EMA 滚动平均（最近 RATE_WIN 段） */
        const segEl = (Date.now() - segStart) / 1000;
        const segRate = segEl > 0 ? segPlanLen / segEl : 0;
        if (segRate > 0 && isFinite(segRate)) {
          recentRates.push(segRate);
          if (recentRates.length > RATE_WIN) recentRates.shift();
        }
        const avgRate = recentRates.length ? recentRates.reduce((a, b) => a + b, 0) / recentRates.length : 0;
        const remain = Math.max(0, duration - covered);
        const eta = avgRate > 0.01 ? Math.round(remain / avgRate) : null;
        const etaTxt = eta != null
          ? (eta >= 60 ? Math.floor(eta / 60) + "分" + (eta % 60) + "秒" : eta + "秒")
          : "…";
        const displaySpd = avgRate > 0 ? Math.min(avgRate, 30).toFixed(1) : "—";
        const pct = duration > 0 ? Math.round((covered / duration) * 100) : 0;
        if (this.onStatus) this.onStatus("识别中 " + pct + "% · " + Math.round(covered) + "s/" + Math.round(duration) + "s · 已出 " + allChunks.length + " 条 · 约 " + displaySpd + "x · 预计还需 " + etaTxt, false, pct);
        await new Promise((r) => setTimeout(r, 0));
        }
        return { chunks: allChunks, diag: allDiag };
      };
      const r1 = await runPass();
      let finalChunks = r1.chunks, finalDiag = r1.diag;
      /* 全空阶梯兜底（尊重用户设置，仅真全空时救，正常出字不干预）：
         档1：原 no_speech_threshold > 0.15 时放宽到 0.15 再跑（救弱信号被静音阈值误杀）；
         档2：仍空且音频有声（energy 正常）→ 保留模型原始输出（跳过 LC_LEXICON.isValid 过激过滤、仅去占位词），
              救「模型有输出但被判为散词/单词沙拉删掉」的误杀（用户铁律：少丢句优先）。 */
      if (!finalChunks.length && this._noSpeechOverride == null && (p.no_speech_threshold != null ? p.no_speech_threshold : 0.4) > 0.15) {
        this._noSpeechOverride = 0.15;
        if (this.onStatus) this.onStatus("首轮无字幕，放宽静音过滤重试…", false, null);
        try { const r2 = await runPass(); finalChunks = r2.chunks; finalDiag = r2.diag; } catch (e) { if (!this.cancelled) throw e; }
        this._noSpeechOverride = null;
      }
      if (!finalChunks.length && audioEnergy >= 0.005 && !this._keepRaw) {
        this._keepRaw = true;
        if (this.onStatus) this.onStatus("模型有输出但被过滤，保留原始识别结果重试…", false, null);
        try { const r3 = await runPass(); finalChunks = r3.chunks; finalDiag = r3.diag; } catch (e) { if (!this.cancelled) throw e; }
        this._keepRaw = false;
      }
      /* 前导静音重新锚定（R220）：Whisper 在音频开头有静音/片头时，会把第一句语音的时间戳锚定到 0 而非真实起点，
         造成"开头整体提前几秒、越往后越对齐"。用 VAD 取语音真实起点，按锥形只把开头几秒往后挪到正确位置。 */
      reanchorFrontSilence(f32, SR, finalChunks, duration);
      return { text: finalChunks.map((c) => c.text).join(""), chunks: LC_LEXICON.normalizeChunks(finalChunks), duration, diag: finalDiag, energy: audioEnergy };
    }
    cancel() { this.cancelled = true; }
  }

  /* 前导静音重新锚定（R220 根因+修复）：
     现象：导出字幕"开头提前几秒、越往后越对齐"（实测片头 5s 无语音 → 首条 0s vs 正确 4.96s，末条对齐）。
     根因：Whisper 把含前导静音的音频第一段语音时间戳锚定到 0，而非真实起点；之后几秒内模型自行重新对齐，故仅开头偏移。
     修复：用 VAD 取语音真正起点 onset；仅当模型确实把首句放得过前(delta>0.5s)才纠正——
           按"前重后轻"锥形把开头若干秒的字幕整体往后挪到正确位置，不动后面已对齐的部分，
           避免硬切造成重叠、也避免把已正确的尾部整体后移。delta 上限 30s 防异常。 */
  function reanchorFrontSilence(f32, sr, chunks, duration) {
    if (!f32 || !f32.length || !chunks || !chunks.length) return;
    if (typeof LC_VAD === "undefined" || !LC_VAD.detectSpeech) return;
    let segs;
    try { segs = LC_VAD.detectSpeech(f32, sr, { minSpeechSec: 0.4, mergeGapMs: 500 }); } catch (e) { return; }
    if (!segs || !segs.length) return;
    const onset = segs[0].start;
    let firstStart = null;
    for (const c of chunks) { if (c.start != null && isFinite(c.start)) { firstStart = c.start; break; } }
    if (firstStart == null) return;
    const delta = onset - firstStart;
    if (!(delta > 0.5) || delta > 30) return; /* 只纠正"首句明显过早"；正常或偏晚不动 */
    const ANOM = 18; /* 异常区长度：模型约在前 ~18s 内重新对齐 */
    const sorted = chunks.filter((c) => c.start != null && isFinite(c.start)).sort((a, b) => a.start - b.start);
    for (const c of sorted) {
      const t = (c.start - firstStart) / ANOM;
      const k = Math.max(0, Math.min(1, 1 - t)); /* 开头 k=1 全量纠正，越往后趋近 0 */
      if (k <= 0) continue;
      const sh = delta * k;
      if (c.start != null) c.start += sh;
      if (c.end != null && isFinite(c.end)) c.end += sh;
    }
    /* 顺序保持：移位后确保 start 单调不减（避免反转导致两条字幕倒序显示） */
    for (let i = 1; i < sorted.length; i++) {
      if (sorted[i].start < sorted[i - 1].start) sorted[i].start = sorted[i - 1].start;
      if (sorted[i].end == null || !isFinite(sorted[i].end) || sorted[i].end <= sorted[i].start) sorted[i].end = sorted[i].start + 0.2;
    }
    if (typeof console !== "undefined") console.log("[BiliCC] 前导重锚 onset=" + onset.toFixed(2) + "s delta=+" + delta.toFixed(2) + "s 首条 " + firstStart.toFixed(2) + "→" + (firstStart + delta).toFixed(2) + "s");
  }

  /* 统一网络请求：content script 直接 fetch（带 cookie），跨域由 host_permissions 处理 */
  function request(url, opts = {}) {
    return new Promise((resolve) => {
      const finalUrl = fixUrl(url);
      const headers = Object.assign({ Referer: location.origin }, opts.headers || {});
      /* 必须加超时：B 站 API 在未登录/风控环境下可能挂起不返回，否则 UI 永远卡在"正在获取" */
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), opts.timeout || 10000);
      fetch(finalUrl, { headers, credentials: opts.credentials || "include", signal: ctrl.signal })
        .then((res) => {
          if (!res.ok) throw new Error("HTTP " + res.status);
          if (opts.responseType === "arraybuffer") return res.arrayBuffer().then((d) => ({ ok: true, data: d, status: res.status }));
          return res.text().then((d) => ({ ok: true, data: d, status: res.status }));
        })
        .then((r) => { clearTimeout(timer); resolve(r); })
        .catch(() => { clearTimeout(timer); resolve({ ok: false, status: 0 }); });
    });
  }

  /* 带超时的 fetch（playurl 兜底解析等场景用，挂起时返回 null） */
  function fetchTimeout(url, init, ms) {
    return new Promise((resolve) => {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), ms || 10000);
      fetch(url, Object.assign({}, init, { signal: ctrl.signal }))
        .then((r) => { clearTimeout(timer); resolve(r); })
        .catch(() => { clearTimeout(timer); resolve(null); });
    });
  }

  /* ===================== B 站解析 ===================== */
  function extractPlayinfo() {
    try { if (window.__playinfo__) return window.__playinfo__; } catch (e) {}
    const scripts = document.querySelectorAll("script");
    for (const s of scripts) {
      const t = s.textContent || "";
      const m = t.match(/window\.__playinfo__\s*=\s*(\{[\s\S]*\})\s*;?\s*$/);
      if (m) { try { return JSON.parse(m[1]); } catch (e) {} }
    }
    const html = document.documentElement.innerHTML || "";
    const m2 = html.match(/window\.__playinfo__\s*=\s*(\{[\s\S]*?\})\s*<\/script>/);
    if (m2) { try { return JSON.parse(m2[1]); } catch (e) {} }
    return null;
  }

  function getBvidFromUrl() {
    const usp = new URLSearchParams(location.search);
    let id = usp.get("bvid");
    if (!id) {
      let path = location.pathname;
      if (path.endsWith("/")) path = path.slice(0, -1);
      const paths = path.split("/");
      id = paths[paths.length - 1];
    }
    return (id && /^(av|bv)/i.test(id)) ? id : null;
  }

  async function fetchViewInfo(id) {
    const isAv = /^av/i.test(id);
    const url = isAv
      ? `https://api.bilibili.com/x/web-interface/view?aid=${parseInt(id.slice(2), 10)}`
      : `https://api.bilibili.com/x/web-interface/view?bvid=${id}`;
    const r = await request(url, {});
    if (!r.ok) return null;
    try {
      const j = JSON.parse(r.data);
      if (j.code !== 0 || !j.data) return null;
      return { aid: j.data.aid, cid: j.data.cid, title: j.data.title || "", pages: j.data.pages || [] };
    } catch (e) { return null; }
  }

  /* ===================== WBI 签名（player API 必需，否则返回空 dash） ===================== */
  /* RFC 1321 MD5（已用 node crypto 校验：abc/message digest/quick brown fox 等全部 PASS）。
     注意：不能用 crypto.subtle（不支持 MD5），故在此内置实现。 */
  function md5(str) {
    const utf8 = new TextEncoder().encode(str);
    const msgLen = utf8.length;
    const total = (((msgLen + 8) >> 6) + 1) * 64;
    const buf = new Uint8Array(total);
    buf.set(utf8);
    buf[msgLen] = 0x80;
    const bitLen = msgLen * 8;
    buf[total - 8] = bitLen & 0xff;
    buf[total - 7] = (bitLen >>> 8) & 0xff;
    buf[total - 6] = (bitLen >>> 16) & 0xff;
    buf[total - 5] = (bitLen >>> 24) & 0xff;
    const w = new Uint32Array(total / 4);
    for (let i = 0; i < total; i += 4) w[i / 4] = (buf[i] | (buf[i + 1] << 8) | (buf[i + 2] << 16) | (buf[i + 3] << 24)) >>> 0;
    const s = [7,12,17,22,7,12,17,22,7,12,17,22,7,12,17,22,5,9,14,20,5,9,14,20,5,9,14,20,5,9,14,20,4,11,16,23,4,11,16,23,4,11,16,23,4,11,16,23,6,10,15,21,6,10,15,21,6,10,15,21,6,10,15,21];
    const K = [];
    for (let i = 0; i < 64; i++) K[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 4294967296);
    let a0 = 0x67452301, b0 = 0xefcdab89, c0 = 0x98badcfe, d0 = 0x10325476;
    for (let c = 0; c < w.length; c += 16) {
      let A = a0, B = b0, C = c0, D = d0;
      const M = w.subarray(c, c + 16);
      for (let i = 0; i < 64; i++) {
        let F, g;
        if (i < 16) { F = (B & C) | (~B & D); g = i; }
        else if (i < 32) { F = (D & B) | (~D & C); g = (5 * i + 1) % 16; }
        else if (i < 48) { F = B ^ C ^ D; g = (3 * i + 5) % 16; }
        else { F = C ^ (B | ~D); g = (7 * i) % 16; }
        F = (F + A + K[i] + M[g]) | 0;
        A = D; D = C; C = B;
        B = (B + ((F << s[i]) | (F >>> (32 - s[i])))) | 0;
      }
      a0 = (a0 + A) | 0; b0 = (b0 + B) | 0; c0 = (c0 + C) | 0; d0 = (d0 + D) | 0;
    }
    const toHex = (n) => ((n & 0xff).toString(16).padStart(2, "0")) + ((n >>> 8 & 0xff).toString(16).padStart(2, "0")) + ((n >>> 16 & 0xff).toString(16).padStart(2, "0")) + ((n >>> 24 & 0xff).toString(16).padStart(2, "0"));
    return toHex(a0) + toHex(b0) + toHex(c0) + toHex(d0);
  }

  const WBI_MIXIN_TABLE = [46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49, 33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13, 37, 48, 7, 16, 24, 55, 40, 61, 26, 17, 0, 1, 57, 22, 45, 15, 21, 35, 25, 36, 39, 11, 44, 59, 52, 20, 27, 6, 30, 34, 56, 60, 54, 4, 51, 62, 63, 32, 49, 23, 18, 3, 10, 31, 8, 13, 9, 37, 42];

  function getWbiKeys() {
    try {
      const st = window.__INITIAL_STATE__;
      if (st && st.defaultWbiKey && st.defaultWbiKey.wbiImgKey) {
        return { img: st.defaultWbiKey.wbiImgKey, sub: st.defaultWbiKey.wbiSubKey };
      }
    } catch (e) {}
    return null;
  }

  function wbiSignParams(params) {
    const keys = getWbiKeys();
    if (!keys) return params; /* 无 key 时降级为无签名（兜底） */
    const raw = (keys.img || "") + (keys.sub || "");
    const mixin = WBI_MIXIN_TABLE.map((i) => raw[i] || "").join("").slice(0, 32);
    const wts = Math.floor(Date.now() / 1000);
    const merged = Object.assign({}, params, { wts });
    const query = Object.keys(merged).sort().map((k) => `${encodeURIComponent(k)}=${encodeURIComponent(merged[k])}`).join("&");
    merged.w_rid = md5(mixin + query);
    return merged;
  }

  async function fetchPlayerInfo(aid, cid) {
    const base = "https://api.bilibili.com/x/player/wbi/v2";
    const signed = wbiSignParams({ aid: String(aid), cid: String(cid) });
    const qs = Object.keys(signed).map((k) => `${encodeURIComponent(k)}=${encodeURIComponent(signed[k])}`).join("&");
    const url = `${base}?${qs}`;
    const r = await request(url, {});
    if (!r.ok) return null;
    try {
      const j = JSON.parse(r.data);
      if (j.code !== 0 || !j.data) return null;
      const subs = ((j.data.subtitle && j.data.subtitle.subtitles) || [])
        .filter((s) => s.subtitle_url)
        .map((s) => ({ lan: s.lan, lanDoc: s.lan_doc, url: fixUrl(s.subtitle_url) }));
      const chapters = (j.data.view_points || [])
        .filter((c) => c.type === 2 && (c.content || c.title))
        .map((c) => ({ start: c.from, end: c.to, text: c.content || c.title }));
      /* B 站已移除 window.__playinfo__，音视频流改从 API 的 dash 取 */
      const dash = j.data.dash || {};
      const idMap = { 30216: "64K 标准音质", 30232: "132K 高音质", 30280: "192K 杜比音效", 30250: "杜比全景声", 30251: "Hi-Res 无损" };
      const audio = (dash.audio || []).map((a) => ({
        url: a.baseUrl || a.base_url,
        backup: a.backupUrl || a.backup_url || [],
        id: a.id,
        codecs: a.codecs || "",
        bandwidth: a.bandwidth || 0,
        label: idMap[a.id] || (a.bandwidth ? Math.round(a.bandwidth / 1000) + "Kbps" : "音轨")
      })).sort((x, y) => (y.bandwidth || 0) - (x.bandwidth || 0));
      const videos = (dash.video || []).map((v) => ({
        url: v.baseUrl || v.base_url,
        backup: v.backupUrl || v.backup_url || [],
        id: v.id,
        codecs: v.codecs || "",
        bandwidth: v.bandwidth || 0,
        width: v.width || 0,
        height: v.height || 0,
        label: (v.height ? v.height + "P" : "") + (v.bandwidth ? (v.height ? " · " : "") + Math.round(v.bandwidth / 1000) + "Kbps" : "")
      })).sort((x, y) => (y.height || 0) - (x.height || 0) || (y.bandwidth || 0) - (x.bandwidth || 0));
      return { subtitles: subs, chapters, audio, videos };
    } catch (e) { return null; }
  }

  function getAudioFromPlayinfo() {
    const info = extractPlayinfo();
    if (!info || !info.data) return [];
    const dash = info.data.dash || {};
    const idMap = { 30216: "64K 标准音质", 30232: "132K 高音质", 30280: "192K 杜比音效", 30250: "杜比全景声", 30251: "Hi-Res 无损" };
    return (dash.audio || []).map((a) => ({
      url: a.baseUrl || a.base_url,
      backup: a.backupUrl || a.backup_url || [],
      id: a.id,
      codecs: a.codecs || "",
      bandwidth: a.bandwidth || 0,
      label: idMap[a.id] || (a.bandwidth ? Math.round(a.bandwidth / 1000) + "Kbps" : "音轨")
    }));
  }

  async function getBiliInfo() {
    const id = getBvidFromUrl();
    const usp = new URLSearchParams(location.search);
    const p = parseInt(usp.get("p") || "1", 10) || 1;
    /* 兼容：部分老页面可能仍有 __playinfo__，作为兜底音频源 */
    const audioFallback = getAudioFromPlayinfo();

    if (id) {
      const view = await fetchViewInfo(id);
      if (view) {
        let cid = view.cid;
        if (view.pages && view.pages.length > 1) {
          const page = view.pages.find((pg) => pg.page === p) || view.pages[0];
          cid = page.cid;
        }
        const player = await fetchPlayerInfo(view.aid, cid);
        const subs = player ? player.subtitles : [];
        const audio = (player && player.audio && player.audio.length) ? player.audio : audioFallback;
        const videos = (player && player.videos) || [];
        return {
          ok: true,
          title: view.title || (document.title || "").replace(/[-_]\s*哔哩哔哩.*$/g, "").trim(),
          aid: view.aid, cid,
          subtitles: subs,
          chapters: player ? player.chapters : [],
          audio, videos
        };
      }
    }
    const info = extractPlayinfo();
    if (!info || !info.data) return { ok: false, reason: "未找到视频数据（API 与 __playinfo__ 均失败）" };
    const data = info.data;
    const subs = ((data.subtitle && data.subtitle.subtitles) || [])
      .filter((s) => s.subtitle_url)
      .map((s) => ({ lan: s.lan, lanDoc: s.lan_doc, url: fixUrl(s.subtitle_url) }));
    const title = (document.title || "").replace(/_\s*哔哩哔哩.*$/g, "").replace(/-哔哩哔哩.*$/g, "").trim();
    return { ok: true, title, aid: null, cid: null, subtitles: subs, chapters: [], audio: audioFallback, videos: [] };
  }

  /* 学 live-caption-new：playurl 兜底解析（不依赖 WBI 签名，fnval=16 拿 DASH 流）。
     wbi/v2 拿不到流时使用；优先 durl 合并流（MP4 含音轨，可直接播放）。 */
  async function fetchPlayurlVideos() {
    const bvid = getBvidFromUrl();
    if (!bvid) return null;
    try {
      const usp = new URLSearchParams(location.search);
      const p = parseInt(usp.get("p") || "1", 10) || 1;
      const r1 = await fetchTimeout("https://api.bilibili.com/x/web-interface/view?bvid=" + encodeURIComponent(bvid), { credentials: "include" }, 10000);
      if (!r1) return null;
      const j1 = await r1.json().catch(() => null);
      if (!j1 || j1.code !== 0 || !j1.data) return null;
      const view = j1.data;
      let cid = view.cid;
      if (view.pages && view.pages.length) {
        const pg = view.pages.find((x) => x.page === p) || view.pages[0];
        cid = pg.cid;
      }
      const r2 = await fetchTimeout(
        "https://api.bilibili.com/x/player/playurl?" + (() => {
          const signed = wbiSignParams({ bvid: bvid, cid: String(cid), fnval: 16, fourk: 1 });
          return Object.keys(signed).map((k) => `${encodeURIComponent(k)}=${encodeURIComponent(signed[k])}`).join("&");
        })(),
        { credentials: "include" }, 10000
      );
      if (!r2) return null;
      const j2 = await r2.json().catch(() => null);
      if (j2.code !== 0 || !j2.data) return null;
      const data = j2.data;
      /* durl 合并流优先（含音轨，无需再合并） */
      if (data.durl && data.durl.length) {
        const videos = data.durl.map((x, i) => ({
          url: x.url,
          backup: x.backup_url || [],
          id: 0,
          codecs: "AVC",
          bandwidth: x.size || 0,
          width: 0, height: 0,
          label: "MP4 合并流(含音轨)" + (data.durl.length > 1 ? " #" + (i + 1) : "")
        }));
        return { videos, audio: [] };
      }
      /* DASH 视频流（仅画面）+ 音轨 */
      const dash = data.dash || {};
      const videos = (dash.video || []).map((v) => ({
        url: v.baseUrl || v.base_url,
        backup: v.backupUrl || v.backup_url || [],
        id: v.id,
        codecs: v.codecs || "",
        bandwidth: v.bandwidth || 0,
        width: v.width || 0, height: v.height || 0,
        label: (v.height ? v.height + "P" : "") + (v.bandwidth ? (v.height ? " · " : "") + Math.round(v.bandwidth / 1000) + "Kbps" : "")
      })).sort((x, y) => (y.height || 0) - (x.height || 0) || (y.bandwidth || 0) - (x.bandwidth || 0));
      const audio = (dash.audio || []).map((a) => ({
        url: a.baseUrl || a.base_url,
        backup: a.backupUrl || a.backup_url || [],
        id: a.id,
        codecs: a.codecs || "",
        bandwidth: a.bandwidth || 0,
        label: a.bandwidth ? Math.round(a.bandwidth / 1000) + "Kbps" : "音轨"
      })).sort((x, y) => (y.bandwidth || 0) - (x.bandwidth || 0));
      return { videos, audio };
    } catch (e) { return null; }
  }

  /* 字幕 CDN（aisubtitle.hdslb.com）返回 ACAO: *，带 credentials 会被浏览器整条拒绝。
     参考 live-caption-new：先 credentials:"omit" 直连，失败再走 background 代理（扩展上下文不受 CORS 限制）。 */
  async function proxyFetch(url, init) {
    return new Promise((resolve, reject) => {
      try {
        chrome.runtime.sendMessage({ type: "lc-proxy-fetch", url, init: init || {} }, (resp) => {
          if (chrome.runtime.lastError) return reject(new Error(chrome.runtime.lastError.message));
          if (!resp || !resp.ok) return reject(new Error((resp && resp.error) || "代理请求失败"));
          try { resolve(JSON.parse(resp.text)); }
          catch (e) { reject(new Error("代理返回非 JSON")); }
        });
      } catch (e) { reject(e); }
    });
  }

  /* 媒体流（视频/音频）通过浏览器原生下载器拉取。
     原因：bilivideo.com 等 B 站 CDN 对 content script 的跨站 fetch 直接返回 403（WAF 按
     Sec-Fetch-Site 拦截），带不带 Referer 都拦。chrome.downloads.download 走浏览器下载器，
     不受 WAF/CORS 限制，且可附 Referer 头，是 B 站媒体下载的标准做法。 */
  function downloadViaChrome(url, filename, onProgress) {
    return new Promise((resolve, reject) => {
      if (typeof chrome === "undefined" || !chrome.downloads || !chrome.downloads.download) {
        reject(new Error("no-downloads-api"));
        return;
      }
      let dlId = null;
      const onChanged = (delta) => {
        if (delta.id !== dlId) return;
        if (onProgress && delta.bytesReceived && typeof delta.bytesReceived.current === "number") {
          const rec = delta.bytesReceived.current;
          const tot = (delta.totalBytes && typeof delta.totalBytes.current === "number") ? delta.totalBytes.current : 0;
          onProgress(rec, tot);
        }
        if (delta.state && delta.state.current === "complete") {
          cleanup(); resolve({ ok: true });
        } else if (delta.state && delta.state.current === "interrupted") {
          cleanup(); reject(new Error("下载被中断（HTTP " + (delta.error ? delta.error.current : "?") + "）"));
        }
      };
      const cleanup = () => { if (dlId != null) chrome.downloads.onChanged.removeListener(onChanged); };
      chrome.downloads.download({
        url: fixUrl(url),
        filename: filename,
        conflictAction: "uniquify",
        headers: [
          { name: "Referer", value: "https://www.bilibili.com/" },
          { name: "User-Agent", value: navigator.userAgent },
          { name: "Accept", value: "*/*" }
        ]
      }, (id) => {
        if (chrome.runtime.lastError || id == null) {
          cleanup();
          reject(new Error(chrome.runtime.lastError ? chrome.runtime.lastError.message : "下载启动失败"));
          return;
        }
        dlId = id;
        chrome.downloads.onChanged.addListener(onChanged);
      });
    });
  }

  /* 媒体下载（当前方案）：content 页面内 fetch（同源带 Cookie，绕 CDN 403）
     + 浏览器原生下载（saveBlobAsFile：大文件走页面内 <a download>，无 offscreen/SW 桥接）。 */
  async function downloadViaPage(url, filename, onProgress, mime) {
    const fetched = await fetchStreamInPage(fixUrl(url), onProgress);
    if (!fetched.ok) return { ok: false, error: fetched.reason || "页面内下载失败" };
    const blob = new Blob([fetched.buf], { type: mime || "application/octet-stream" });
    try { await saveBlobAsFile(blob, filename); }
    catch (e) { return { ok: false, error: (e && e.message) || "落盘失败" }; }
    return { ok: true, blob };
  }

  /* 学 live-caption-new：流下载分三级回退，避免单一通道 403 / CORS 卡死。
     1) fetchStreamInPage：页面内 fetch 带 credentials include + referrer location.href，
        能带上 B 站登录 cookie，绕开 WAF 对"无 cookie 跨站 fetch"的 403 拦截。
     2) proxyFetchBinary：扩展上下文长连接分块回传拼 Blob（不依赖 cookie，且扩展 fetch
        不被页面 Sec-Fetch-Site 标记）。
     3) downloadViaChrome：浏览器原生下载器，最后兜底。
     落盘统一走 saveBlobAsFile（页面内 <a download> 优先，最稳）。 */
  async function fetchStreamInPage(url, onProgress) {
    /* 双模式重试：媒体流是签名 URL 本不需要 cookie。
       先 omit（多数 CDN 节点 ACAO:* 可直接读，带 include 反而因 Allow-Credentials 缺失被拒）；
       遇 403/412（WAF 拦无 cookie 请求）或 CORS 拒绝再换 include（带登录 cookie 绕 WAF）。 */
    const tryCred = async (cred) => {
      const ctrl = new AbortController();
      /* 整体超时：120s 没下完弃用（换通道/backup），避免卡死 */
      const tm = setTimeout(() => { try { ctrl.abort(); } catch (e) {} }, 120000);
      try {
        const res = await fetch(url, {
          method: "GET",
          credentials: cred,
          referrer: location.href,
          referrerPolicy: "no-referrer-when-downgrade",
          signal: ctrl.signal,
        });
        if (!res.ok) throw new Error("HTTP " + res.status);
        const total = parseInt(res.headers.get("content-length") || "0", 10) || 0;
        const reader = res.body.getReader();
        const chunks = [];
        let received = 0;
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          chunks.push(value);
          received += value.byteLength;
          if (onProgress) onProgress(received, total);
        }
        const buf = new Uint8Array(received);
        let pos = 0;
        for (const c of chunks) { buf.set(c, pos); pos += c.byteLength; }
        return buf.buffer;
      } finally {
        clearTimeout(tm);
      }
    };
    for (const cred of ["omit", "include"]) {
      try {
        const buf = await tryCred(cred);
        return { ok: true, buf };
      } catch (e) {
        const msg = e.message || String(e);
        if (/HTTP (403|412)/.test(msg) || /CORS|credentials|Failed to fetch|Failed to load|blocked/i.test(msg)) {
          continue; /* 换下一种模式 */
        }
        return { ok: false, reason: "页面内直连失败：" + msg };
      }
    }
    return { ok: false, reason: "页面内直连失败（omit/include 均被拒）" };
  }

  /* 音频魔数校验（与 offscreen.js 同逻辑）：CDN 防盗链 200+HTML 错误页会混进下载流，
     必须看文件头识别。支持 M4A/MP4(ftyp)、MP3(ID3)、FLAC(fLaC)、WAV(RIFF...WAVE)、
     OGG(OggS)、WebM(EBML)、AAC ADTS(0xFFFx) */
  function isAudioMagic(buf) {
    try {
      if (!buf || buf.byteLength < 12) return false;
      const u8 = new Uint8Array(buf, 0, 12);
      const s0 = String.fromCharCode(u8[0], u8[1], u8[2], u8[3]);
      const s4 = String.fromCharCode(u8[4], u8[5], u8[6], u8[7]);
      const s8 = String.fromCharCode(u8[8], u8[9], u8[10], u8[11]);
      if (s4 === "ftyp" || s0 === "ftyp") return true;
      if (u8[0] === 73 && u8[1] === 68 && u8[2] === 51) return true; /* MP3（ID3v2 头=ID3+版本号，只比前 3 字节） */
      if (s0 === "fLaC") return true;
      if (s0 === "RIFF" && s8 === "WAVE") return true;
      if (s0 === "OggS") return true;
      if (u8[0] === 0x1a && u8[1] === 0x45 && u8[2] === 0xdf && u8[3] === 0xa3) return true;
      if (u8[0] === 0xff && (u8[1] & 0xf0) === 0xf0) return true;
      return false;
    } catch (e) { return false; }
  }

  function proxyFetchBinary(url, headers, onProgress, timeoutMs) {
    return new Promise((resolve, reject) => {
      let port;
      try { port = chrome.runtime.connect({ name: "lc-stream-proxy" }); }
      catch (e) { reject(new Error("无法建立流代理连接：" + (e.message || e))); return; }
      const chunks = [];
      let total = 0;
      let meta = null;
      let settled = false;
      const cleanup = () => { try { port.disconnect(); } catch (e) {} };
      const finish = (fn, v) => { if (!settled) { settled = true; clearTimeout(dlTimer); cleanup(); fn(v); } };
      /* 整体超时：默认 60s（音频够用）；视频文件大，调用方传大值（如 600000）避免中途被弃用 */
      const to = timeoutMs || 60000;
      const dlTimer = setTimeout(() => finish(reject, new Error("下载超时（" + Math.round(to / 1000) + "s，视频较大请重试用更高画质或换清晰度）")), to);
      port.onMessage.addListener((msg) => {
        if (settled) return;
        if (msg.type === "meta") {
          meta = msg;
          if (!msg.ok) { finish(reject, new Error("HTTP " + (msg.status || "?"))); }
        } else if (msg.type === "chunk") {
          const bin = atob(msg.data);
          const u8 = new Uint8Array(bin.length);
          for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
          chunks.push(u8);
          total += u8.byteLength;
          if (onProgress) onProgress(total, meta && meta.contentLength || 0);
        } else if (msg.type === "done") {
          const buf = new Uint8Array(total);
          let pos = 0;
          for (const c of chunks) { buf.set(c, pos); pos += c.byteLength; }
          /* 魔数校验：防盗链返回的 200+HTML 错误页当场识破，明确报错而不是进解码 */
          if (!isAudioMagic(buf.buffer)) {
            finish(reject, new Error("下载内容不是有效音频（可能被 CDN 防盗链拦截，返回了错误页）"));
            return;
          }
          finish(resolve, { ok: true, buf: buf.buffer });
        } else if (msg.type === "error") {
          finish(reject, new Error(msg.message || "流代理失败"));
        }
      });
      port.onDisconnect.addListener(() => {
        if (!settled) finish(reject, new Error("流代理连接意外断开"));
      });
      port.postMessage({ type: "fetch", url, headers: headers || {} });
    });
  }

  function saveBlobAsFile(blob, filename, saveAs) {
    return new Promise((resolve, reject) => {
      /* 扩展上下文已断开（重载/卸载）→ 不再直接拒绝：先试页面内 <a download>（不依赖扩展 API），
         B站 CSP 若拦截则显示完整日志文本让用户手动复制（R285：截图「日志导出失败：扩展上下文已断开」）。 */
      if (!runtimeOk()) {
        const a = document.createElement("a");
        let url = null;
        try { url = URL.createObjectURL(blob); } catch (e) {}
        if (url) {
          try {
            a.href = url; a.download = filename; a.style.display = "none";
            document.body.appendChild(a); a.click(); a.remove();
            setTimeout(() => { try { URL.revokeObjectURL(url); } catch (e) {} }, 60000);
            resolve(true);
            return;
          } catch (e) {}
        }
        /* <a download> 不可用（CSP 拦截等）：把日志内容弹出来让用户手动复制 */
        try {
          const txt = typeof blob.text === "function" ? null : null;
          blob.text().then((t) => {
            const w = window.open("", "_blank");
            if (w) { w.document.write("<pre style='white-space:pre-wrap;font-size:12px'>" + String(t).replace(/&/g, "&amp;").replace(/</g, "&lt;") + "</pre>"); w.document.close(); }
          }).catch(() => {});
        } catch (e) {}
        reject(new Error("扩展上下文已断开，无法自动保存。已在新窗口打开日志内容，请手动复制保存，然后刷新页面（F5）"));
        return;
      }
      let url;
      try { url = URL.createObjectURL(blob); }
      catch (e) { reject(e); return; }
      const cleanup = () => { setTimeout(() => { try { URL.revokeObjectURL(url); } catch (e) {} }, 60000); };
      const fallbackAnchor = () => {
        try {
          const a = document.createElement("a");
          a.href = url; a.download = filename; a.style.display = "none";
          document.body.appendChild(a); a.click(); a.remove();
          cleanup();
          resolve(true);
        } catch (e2) { cleanup(); reject(new Error("文件保存失败：" + (e2 && e2.message))); }
      };
      /* 优先走 SW 下载（小文件，如字幕 SRT/VTT/TXT）：
         MV3 content script 里 chrome.downloads 是 undefined（downloads API 仅在扩展上下文可用），
         <a download> 在 B 站等页面又会被 CSP 静默拦截（点了没反应）——必须由 SW 代为落盘。
         仅小文件走 base64 通道（字幕几 KB~几 MB）；大文件（音频/视频）继续页面内 <a download> 兜底。 */
      const isSmall = blob && blob.size > 0 && blob.size <= 8 * 1024 * 1024;
      if (isSmall && typeof chrome !== "undefined" && chrome.runtime && chrome.runtime.sendMessage) {
        blob.arrayBuffer().then((buf) => {
          const b64 = bufferToB64(buf);
          chrome.runtime.sendMessage({
            type: "lc-save-file",
            data: b64,
            filename,
            mime: blob.type || "text/plain;charset=utf-8",
            saveAs: !!saveAs,
          }, (r) => {
            if (r && r.ok) { cleanup(); resolve(true); return; }
            /* SW 不可用/失败 → 回退页面内 <a download>（尽力而为） */
            console.warn("[BiliCC] SW 下载失败，回退 a[download]:", r && r.error);
            fallbackAnchor();
          });
        }).catch(fallbackAnchor);
        return;
      }
      /* 大文件：优先扩展下载 API（若当前上下文可用）；否则 <a download> 兜底 */
      if (typeof chrome !== "undefined" && chrome.downloads && chrome.downloads.download) {
        chrome.downloads.download({ url, filename, conflictAction: "uniquify", saveAs: !!saveAs }, (id) => {
          cleanup();
          if (chrome.runtime.lastError) {
            console.warn("[BiliCC] chrome.downloads 失败，回退 a[download]:", chrome.runtime.lastError.message);
            fallbackAnchor();
          } else {
            resolve(true);
          }
        });
      } else {
        fallbackAnchor();
      }
    });
  }

  /* 浏览器内把分离的视频流 + 音轨合成为单个文件（纯 MediaRecorder，无需 ffmpeg）。
     用隐藏 video/audio 元素同时 1x 播放并录制，输出 MP4（Chrome/Edge 支持）或回退 WebM。 */
  async function _muxBlobsToMp4(videoBlob, audioBlob, onProgress) {
    return new Promise((resolve, reject) => {
      const videoEl = document.createElement("video");
      videoEl.muted = true; videoEl.playsInline = true;
      videoEl.style.cssText = "position:absolute;left:-99999px;top:0;width:320px;height:180px;opacity:0;";
      const audioEl = document.createElement("audio");
      audioEl.muted = true;
      document.body.appendChild(videoEl);
      document.body.appendChild(audioEl);

      const vUrl = URL.createObjectURL(videoBlob);
      const aUrl = URL.createObjectURL(audioBlob);
      videoEl.src = vUrl; audioEl.src = aUrl;

      let cleaned = false;
      const cleanup = () => {
        if (cleaned) return; cleaned = true;
        try { videoEl.pause(); audioEl.pause(); } catch (e) {}
        try { URL.revokeObjectURL(vUrl); } catch (e) {}
        try { URL.revokeObjectURL(aUrl); } catch (e) {}
        try { videoEl.remove(); } catch (e) {}
        try { audioEl.remove(); } catch (e) {}
      };

      let mimeType = "";
      const MR = window.MediaRecorder;
      /* 关键修复（真实 Edge 实测）：显式传 mime 会踩坑——video/mp4 或 start 报错或录 0 字节，
         video/webm;codecs 显式传也会 start 报错；而 `new MediaRecorder(stream)`（默认，不传 mime）
         能正常录制（实际编码 video/webm;codecs=vp8,opus）。故优先用默认，仅默认构造失败才退化显式。 */
      const mimeCandidates = [
        "video/mp4;codecs=avc1.42E01E,mp4a.40.2", "video/mp4",
        "video/webm;codecs=vp9,opus", "video/webm;codecs=vp8,opus", "video/webm",
      ];

      if (!MR || !videoEl.captureStream || !audioEl.captureStream) {
        cleanup();
        reject(new Error("当前浏览器不支持合成（MediaRecorder 不可用）"));
        return;
      }

      const startPlay = () => {
        const dur = (videoEl.duration && isFinite(videoEl.duration)) ? videoEl.duration : 0;
        Promise.all([videoEl.play(), audioEl.play()]).then(async () => {
          /* 关键修复：captureStream 必须在 play() 之后调用，否则在元数据加载前取到 0 条轨道，
             combined MediaStream 为空 → MediaRecorder.start 报 "no audio or video tracks available"。
             加等待循环，直到视频/音频轨道都就绪（个别浏览器首帧前轨道尚未 attach）。 */
          let combined = null;
          for (let i = 0; i < 60; i++) {
            const vs = videoEl.captureStream();
            const as = audioEl.captureStream();
            const vTracks = vs.getVideoTracks();
            const aTracks = as.getAudioTracks();
            if (vTracks.length && aTracks.length) {
              combined = new MediaStream([...vTracks, ...aTracks]);
              break;
            }
            await new Promise((r) => setTimeout(r, 50));
          }
          if (!combined || combined.getTracks().length === 0) {
            cleanup();
            reject(new Error("合成失败：媒体轨道为空（视频/音频流无法解码，可能文件损坏或被防盗链拦截）"));
            return;
          }

          let rec = null, recMime = "";
          /* 默认构造优先（真实 Edge 上只有默认能正常录到数据）；失败才退化显式 mime 候选 */
          try { rec = new MediaRecorder(combined); recMime = rec.mimeType || ""; }
          catch (e) {
            for (const m of mimeCandidates) {
              if (!MR.isTypeSupported(m)) continue;
              try { rec = new MediaRecorder(combined, { mimeType: m }); recMime = rec.mimeType || m; break; }
              catch (e2) {}
            }
          }
          if (!rec) { cleanup(); reject(new Error("合成失败：浏览器无法录制该媒体流")); return; }
          const chunks = [];
          let stopped = false;
          const stopRec = () => { if (!stopped) { stopped = true; try { rec.stop(); } catch (e) {} } };
          rec.ondataavailable = (e) => { if (e.data && e.data.size) chunks.push(e.data); };
          rec.onstop = () => {
            const type = (recMime || "").startsWith("video/mp4") ? "video/mp4" : "video/webm";
            const blob = new Blob(chunks, { type });
            cleanup();
            resolve(blob);
          };
          rec.onerror = () => { cleanup(); reject(new Error("录制失败")); };

          videoEl.onended = stopRec;
          audioEl.onended = stopRec;
          /* 兜底：时长到达后停止，防止 onended 未触发导致录制不结束 */
          if (dur > 0) setTimeout(stopRec, dur * 1000 + 3000);

          try { rec.start(200); }
          catch (e) { cleanup(); reject(new Error("录制启动失败：" + (e && e.message ? e.message : e))); return; }

          if (onProgress) {
            const timer = setInterval(() => {
              if (dur > 0) onProgress(Math.min(1, videoEl.currentTime / dur));
              if (rec.state === "inactive") clearInterval(timer);
            }, 400);
          }
        }).catch((e) => { cleanup(); reject(new Error("播放失败：" + (e && e.message ? e.message : e))); });
      };

      if (videoEl.readyState >= 1) startPlay();
      else videoEl.onloadedmetadata = startPlay;
    });
  }

  async function fetchBiliCC(url) {
    if (!url) return { ok: false, reason: "无字幕地址" };
    const norm = url.replace(/^http:\/\//, "https://").replace(/^\/\//, "https://");
    let json = null;
    try {
      const res = await fetch(norm, { credentials: "omit", headers: { Referer: "https://www.bilibili.com/" } });
      if (!res.ok) throw new Error("HTTP " + res.status);
      json = await res.json();
    } catch (e) {
      try {
        json = await proxyFetch(norm, { method: "GET" });
      } catch (e2) {
        return { ok: false, reason: "字幕文件下载失败：" + (e2 && e2.message ? e2.message : e2) };
      }
    }
    const captions = (json.body || [])
      .filter((b) => b.content)
      .map((b) => ({ start: b.from, end: b.to, text: b.content.trim() }));
    if (!captions.length) return { ok: false, reason: "字幕内容为空" };
    return { ok: true, captions };
  }

  /* 通用 DASH 流下载（视频/音频共用），逐个尝试 baseUrl + backupUrl，带实时进度回调。
     注意：bilivideo CDN 对带 credentials 的跨域请求返回 Access-Control-Allow-Credentials 为空，
     会触发 CORS 拦截。媒体流是签名 URL 不需要 cookie，故不传 credentials。 */
  async function fetchBiliStream(item, onProgress) {
    if (!item || !item.url) return { ok: false, reason: "无媒体流" };
    const urls = [item.url].concat(item.backup || []);
    for (const u of urls) {
      if (!u) continue;
      try {
        const res = await fetch(fixUrl(u), { headers: { Referer: location.origin } });
        if (!res.ok) continue;
        const total = parseInt(res.headers.get("content-length") || "0", 10);
        const reader = res.body.getReader();
        const chunks = [];
        let received = 0;
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          chunks.push(value);
          received += value.length;
          if (onProgress) onProgress(received, total);
        }
        const buf = new Uint8Array(received);
        let pos = 0;
        for (const c of chunks) { buf.set(c, pos); pos += c.length; }
        return { ok: true, buf: buf.buffer };
      } catch (e) { /* 尝试下一个 URL */ }
    }
    return { ok: false, reason: "媒体流下载失败" };
  }
  const fetchBiliAudio = fetchBiliStream; /* 兼容旧调用 */

  /* ===================== 本地字幕解析 ===================== */
  function parseTimeText(text) {
    const out = [];
    const timeRe = /(\d{1,2}):(\d{2}):(\d{2})[,.](\d{1,3})\s*-->\s*(\d{1,2}):(\d{2}):(\d{2})[,.](\d{1,3})/g;
    const toSec = (h, m, s, ms) => (+h) * 3600 + (+m) * 60 + (+s) + (+ms) / (("" + ms).length === 2 ? 100 : 1000);
    let m;
    while ((m = timeRe.exec(text)) !== null) {
      const start = toSec(m[1], m[2], m[3], m[4]);
      const end = toSec(m[5], m[6], m[7], m[8]);
      const segStart = m.index + m[0].length;
      const next = timeRe.exec(text);
      const segEnd = next ? next.index : text.length;
      timeRe.lastIndex = next ? next.index : text.length;
      const block = text.slice(segStart, segEnd);
      const lines = block.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      let body = lines.filter((l) => !/^\d+$/.test(l)).join(" ");
      body = body.replace(/^(align|position|line|size|region):[^\s]*\s*/gi, "").trim();
      if (body) out.push({ start, end, text: body });
    }
    return out;
  }
  function parseAss(text) {
    const out = [];
    const re = /Dialogue:\s*\d+,\s*(\d+):(\d{2}):(\d{2})\.(\d{2}),\s*(\d+):(\d{2}):(\d{2})\.(\d{2}),[^,]*,[^,]*,[^,]*,[^,]*,[^,]*,[^,]*,(.*)/g;
    const toSec = (h, m, s, cs) => (+h) * 3600 + (+m) * 60 + (+s) + (+cs) / 100;
    let m;
    while ((m = re.exec(text)) !== null) {
      const body = m[9].replace(/\{[^}]*\}/g, "").replace(/\\N/g, " ").trim();
      if (body) out.push({ start: toSec(m[1], m[2], m[3], m[4]), end: toSec(m[5], m[6], m[7], m[8]), text: body });
    }
    return out;
  }

  /* ===================== 样式（Shadow DOM 隔离） ===================== */
  const CSS = `
    * { box-sizing: border-box; margin: 0; padding: 0; }
    .lcp {
      font-family: "PingFang SC","Microsoft YaHei",system-ui,-apple-system,sans-serif;
      background: #16181d; color: #e7e9ee;
      border: 1px solid rgba(255,255,255,0.1); border-radius: 8px;
      overflow: hidden; margin: 10px 0 8px;
      box-shadow: 0 6px 20px rgba(0,0,0,0.35);
      font-size: 14px;
    }
    .lcp-head {
      display: flex; align-items: center; gap: 10px; flex-wrap: wrap;
      min-height: 44px; padding: 6px 12px; cursor: move;
      background: rgba(255,255,255,0.05); user-select: none;
    }
    .lcp-head .lcp-btn { cursor: pointer; }
    .lcp-head:hover { background: rgba(255,255,255,0.08); }
    .lcp-title { font-size: 15px; font-weight: 600; display: flex; align-items: center; gap: 8px; flex: 1; min-width: 0; white-space: nowrap; overflow: hidden; }
    .lcp-spacer { flex: 0 0 auto; }
    .lcp-dot { width: 8px; height: 8px; border-radius: 50%; background: #6b7075; flex: none; transition: all .25s; }
    .lcp-dot.on { background: #3ecf8e; box-shadow: 0 0 8px #3ecf8e; }
    .lcp-dot.busy { background: #ffb224; box-shadow: 0 0 8px #ffb224; }
    .lcp-dot.err { background: #f56c6c; box-shadow: 0 0 8px #f56c6c; }
    .lcp-select {
      border: 1px solid rgba(255,255,255,0.14); background: rgba(255,255,255,0.06); border-radius: 6px;
      padding: 4px 8px; font-size: 12px; outline: none; cursor: pointer; color: inherit; max-width: 130px;
    }
    /* ----- design tokens ----- */
    .lcp {
      --bg-card: #16181d;
      --bg-btn: rgba(255,255,255,0.06);
      --bg-btn-h: rgba(255,255,255,0.11);
      --bd-soft: rgba(255,255,255,0.08);
      --bd-strong: rgba(255,255,255,0.14);
      --tx: #e7e9ee;
      --tx-2: rgba(231,233,238,0.62);
      --tx-3: rgba(231,233,238,0.38);

      --c-primary: #4dd4b0;
      --c-primary-d: #38b69a;
      --c-up: #6eb4f0;
      --c-up-bg: rgba(110,180,240,0.10);
      --c-up-bd: rgba(110,180,240,0.28);
      --c-down: #e8a368;
      --c-down-bg: rgba(232,163,104,0.10);
      --c-down-bd: rgba(232,163,104,0.26);
      --c-danger: #ec6a6a;
      --c-danger-bg: rgba(236,106,106,0.10);
      --c-danger-bd: rgba(236,106,106,0.28);

      --r: 8px;
      --r-sm: 6px;
    }
    .lcp-btn {
      position: relative;
      border: 1px solid transparent; border-radius: var(--r);
      padding: 6px 10px; font-size: 12px; font-weight: 500;
      cursor: pointer; background: var(--bg-btn); color: var(--tx);
      white-space: nowrap;
      transition: background .14s ease, border-color .14s ease, color .14s ease, transform .08s ease;
      display: inline-flex; align-items: center; justify-content: center; gap: 6px;
      min-height: 30px; line-height: 1; font-family: inherit;
      -webkit-tap-highlight-color: transparent;
    }
    .lcp-btn:hover { background: var(--bg-btn-h); }
    .lcp-btn:active { transform: translateY(0.5px); }
    .lcp-btn:focus-visible { outline: 2px solid var(--c-primary); outline-offset: 1px; }
    .lcp-btn:disabled { opacity: .38; cursor: not-allowed; transform: none; }

    /* 主操作(全宽) */
    .lcp-btn-primary { width: 100%; padding: 10px 14px; font-size: 13.5px; font-weight: 600; min-height: 40px; border-radius: var(--r); gap: 8px; letter-spacing: .02em; }
    .lcp-btn-primary.green {
      background: linear-gradient(180deg, #4dd4b0 0%, #38b69a 100%);
      color: #0d2a23;
      border-color: rgba(255,255,255,0.15);
      box-shadow: 0 1px 0 rgba(255,255,255,0.18) inset, 0 4px 14px rgba(77,212,176,0.18);
    }
    .lcp-btn-primary.green:hover { background: linear-gradient(180deg, #58dec0 0%, #42c5a8 100%); }
    .lcp-btn-primary.green:disabled { background: linear-gradient(180deg, #4f7569, #3e5a52); color: rgba(255,255,255,0.5); box-shadow: none; }

    /* 上传(克制蓝) */
    .lcp-btn.upload { background: var(--c-up-bg); color: var(--c-up); border-color: var(--c-up-bd); }
    .lcp-btn.upload:hover { background: rgba(110,180,240,0.18); border-color: rgba(110,180,240,0.45); }

    /* 下载(克制橙) */
    .lcp-btn.download { background: var(--c-down-bg); color: var(--c-down); border-color: var(--c-down-bd); }
    .lcp-btn.download:hover { background: rgba(232,163,104,0.18); border-color: rgba(232,163,104,0.45); }

    /* 取消(克制红) */
    .lcp-btn.danger { background: var(--c-danger-bg); color: var(--c-danger); border-color: var(--c-danger-bd); }
    .lcp-btn.danger:hover { background: rgba(236,106,106,0.18); border-color: rgba(236,106,106,0.45); }
    .lcp-btn.blue { background: rgba(110,170,240,0.16); color: #8ec5ff; border-color: rgba(110,170,240,0.5); }
    .lcp-btn.blue:hover { background: rgba(110,170,240,0.26); border-color: rgba(110,170,240,0.7); }

    .lcp-ico { width: 14px; height: 14px; flex-shrink: 0; stroke: currentColor; }
    .lcp-ico.big { width: 16px; height: 16px; }
    .lcp-ico.sm { width: 13px; height: 13px; }
    .lcp-arrow { font-size: 13px; color: #99a2ad; transition: transform .25s; flex: none; }
    .lcp.fold .lcp-arrow { transform: rotate(-90deg); }
    .lcp.fold .lcp-body { display: none; }
    .lcp-body { border-top: 1px solid var(--bd-soft); }
    .lcp-tools { display: flex; flex-direction: column; gap: 13px; padding: 14px 16px 14px; }
    .lcp-section { display: flex; flex-direction: column; gap: 6px; }
    .lcp-section-title {
      font-size: 10.5px; font-weight: 600;
      color: var(--tx-3);
      letter-spacing: .12em; text-transform: uppercase;
      padding: 0 2px;
      user-select: none; -webkit-user-select: none;
      display: flex; align-items: center; gap: 8px;
    }
    .lcp-section-title::after {
      content: ""; flex: 1; height: 1px; background: var(--bd-soft);
    }
    .lcp-section-grid { display: grid; gap: 6px; }
    .lcp-section-grid.cols-2 { grid-template-columns: 1fr 1fr; }
    .lcp-section-grid.cols-2-3 { grid-template-columns: auto 1fr; }
    .lcp-section-grid.cols-5 { grid-template-columns: repeat(5, 1fr); }
    .lcp-section-grid.cols-5 .lcp-btn { padding: 6px 2px; font-size: 11.5px; letter-spacing: .02em; min-height: 32px; }
    .lcp-tools-row { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
    .lcp-chk {
      display: inline-flex; align-items: center; gap: 6px; font-size: 12px;
      color: var(--tx-2); cursor: pointer; user-select: none; -webkit-user-select: none;
      min-height: 30px; padding: 0 10px; border-radius: var(--r);
      background: var(--bg-btn); border: 1px solid transparent;
      transition: background .14s ease, color .14s ease;
    }
    .lcp-chk:hover { background: var(--bg-btn-h); color: var(--tx); }
    .lcp-chk input { width: 13px; height: 13px; accent-color: var(--c-primary); cursor: pointer; margin: 0; }
    .lcp-tools-row .lcp-search { flex: 1; min-width: 0; }
    .lcp-sep { width: 1px; height: 18px; background: var(--bd-strong); margin: 0 2px; flex: none; }
    .lcp-search {
      flex: 1; min-width: 120px; border: 1px solid rgba(255,255,255,0.14); border-radius: 6px;
      padding: 7px 10px; font-size: 12px; outline: none; background: rgba(0,0,0,0.2); color: inherit;
    }
    .lcp-search:focus { border-color: #5b5bd6; }
    .lcp-statusline { padding: 0 14px 8px; font-size: 12px; color: rgba(255,255,255,0.6); line-height: 1.6; word-break: break-word; }
    .lcp-statusline.collapsible { cursor: default; }
    .lcp-status-toggle { display: inline-flex; align-items: flex-start; gap: 4px; cursor: pointer; color: rgba(255,255,255,0.85); }
    .lcp-status-toggle:hover { color: #fff; }
    .lcp-status-caret { display: inline-block; transition: transform 0.12s ease; color: #9aa4b2; }
    .lcp-statusline.expanded .lcp-status-caret { transform: rotate(90deg); }
    .lcp-status-summary { flex: 1; }
    .lcp-status-detail { display: none; margin: 4px 0 0 16px; color: rgba(255,255,255,0.6); white-space: normal; }
    .lcp-statusline.expanded .lcp-status-detail { display: block; }
    .lcp-aisettings { padding: 10px 14px; background: rgba(255,255,255,0.03); max-height: 64vh; overflow-y: auto; }
    .ai-modal-backdrop { position: fixed; inset: 0; background: rgba(0,0,0,0.55); display: flex; align-items: center; justify-content: center; z-index: 2147483646; }
    .ai-modal { width: 560px; max-width: 96vw; max-height: 84vh; background: #161b22; border: 1px solid rgba(255,255,255,0.12); border-radius: 14px; display: flex; flex-direction: column; box-shadow: 0 14px 44px rgba(0,0,0,0.55); overflow: hidden; }
    .ai-modal-head { display: flex; align-items: center; justify-content: space-between; padding: 12px 16px; background: #1c232d; border-bottom: 1px solid rgba(255,255,255,0.1); }
    .ai-modal-head span { font-size: 15px; font-weight: 700; color: #e8eaf3; }
    .ai-modal-x { background: none; border: none; color: #9aa4b2; font-size: 22px; line-height: 1; cursor: pointer; padding: 0 4px; }
    .ai-modal-x:hover { color: #fff; }
    .ai-modal-tabs { display: flex; gap: 8px; padding: 10px 16px 0; background: #1c232d; }
    .ai-modal-tab { flex: 1; padding: 9px 0; font-size: 13px; color: #b6c0cf; background: #232c38; border: 1px solid rgba(255,255,255,0.1); border-bottom: none; border-radius: 9px 9px 0 0; cursor: pointer; }
    .ai-modal-tab.active { color: #00a1d6; background: #161b22; font-weight: 700; }
    .ai-modal-body { padding: 12px 16px 14px; overflow-y: auto; background: #161b22; }
    .ai-modal-body .ai-set-actions { margin-top: 14px; padding-top: 12px; border-top: 1px solid rgba(255,255,255,0.1); display: flex; justify-content: center; gap: 8px; }
    .ai-est-time { position: sticky; top: 0; z-index: 25; display: flex; align-items: center; justify-content: space-between; padding: 10px 16px; margin: 8px 16px; background: rgba(0, 161, 214, 0.16); border: 1px solid rgba(0, 161, 214, 0.25); border-radius: 8px; font-size: 14px; color: rgba(255,255,255,0.9); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; backdrop-filter: blur(6px); }
    .ai-est-time .ai-est-label { font-weight: 600; }
    .ai-est-time .ai-est-val { color: #00d2ff; font-weight: 700; }
    .ai-est-time .ai-est-info { display: inline-flex; align-items: center; justify-content: center; width: 16px; height: 16px; margin-left: 5px; border-radius: 50%; background: rgba(0,210,255,0.15); color: #00d2ff; font-size: 11px; font-weight: 700; cursor: help; }
    .ai-est-time .ai-est-reset { margin-left: 8px; padding: 1px 7px 2px; font-size: 11px; line-height: 1; color: rgba(255,255,255,0.75); background: rgba(255,255,255,0.08); border: 1px solid rgba(255,255,255,0.15); border-radius: 10px; cursor: pointer; }
    .ai-est-time .ai-est-reset:hover { background: rgba(255,255,255,0.15); color: #fff; }
    .ai-set-row { display: flex; align-items: flex-start; gap: 10px; margin: 10px 0; font-size: 14px; line-height: 1.45; }
    .ai-set-label { flex: none; width: 86px; color: rgba(255,255,255,0.9); font-weight: 600; padding-top: 2px; }
    .ai-set-row[data-tip] { cursor: help; }
    .ai-set-row.is-engine-disabled { opacity: .42; cursor: not-allowed; }
    .ai-engine-hint { display: block; width: 100%; margin-top: 2px; font-size: 11px; color: #ffb454; line-height: 1.3; }
    .ai-tip { position: fixed; z-index: 2147483647; max-width: 320px; background: #0f1420; color: #e8eaf3; border: 1px solid #3a4150; border-radius: 8px; padding: 9px 11px; font-size: 12.5px; line-height: 1.55; box-shadow: 0 8px 24px rgba(0,0,0,.45); pointer-events: none; opacity: 0; transition: opacity .12s; white-space: pre-line; word-break: break-word; }
    .ai-tip.show { opacity: 1; }
    .ai-presets { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; padding: 10px 16px; background: #1c232d; border-bottom: 1px solid rgba(255,255,255,0.1); }
    .ai-presets-label { font-size: 12px; color: #9aa4b2; margin-right: 2px; }
    .ai-preset { padding: 6px 12px; font-size: 13px; border-radius: 7px; border: 1px solid rgba(255,255,255,0.18); background: #232c38; color: #cdd6e3; cursor: pointer; }
    .ai-preset:hover { border-color: #00a1d6; color: #fff; }
    .ai-preset.active { background: #00a1d6; border-color: #00a1d6; color: #06222e; font-weight: 700; }
    .ai-preset.user { box-shadow: inset 0 0 0 2px #f0a020; }
    .ai-preset-list { display: flex; flex-wrap: wrap; gap: 4px; align-items: center; }
    .ai-preset-item { display: inline-flex; align-items: stretch; }
    .ai-preset-edit { padding: 6px 7px; font-size: 12px; border-radius: 0 7px 7px 0; border: 1px solid rgba(255,255,255,0.18); border-left: none; background: #2b3543; color: #9aa4b2; cursor: pointer; }
    .ai-preset-edit:hover { color: #fff; border-color: #00a1d6; }
    .ai-preset-item .ai-preset { border-radius: 7px 0 0 7px; }
    .ai-preset-edit.editing { background: #f0a020; color: #2a1a00; border-color: #f0a020; }
    .ai-preset-editbar { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin-top: 8px; padding: 7px 10px; background: #232c38; border: 1px dashed rgba(255,255,255,0.18); border-radius: 8px; }
    .ai-preset-editing { font-size: 12px; color: #9aa4b2; }
    .ai-preset-editing b { color: #f0a020; }
    .ai-preset-save { padding: 5px 10px; font-size: 12px; border-radius: 7px; border: 1px solid #2ec27e; background: #1b3a2c; color: #b8f0d2; cursor: pointer; }
    .ai-preset-save:hover { background: #2ec27e; color: #06281a; }
    .ai-preset-reset { padding: 5px 10px; font-size: 12px; border-radius: 7px; border: 1px solid rgba(255,255,255,0.2); background: #2b3543; color: #cdd6e3; cursor: pointer; }
    .ai-preset-reset:hover { border-color: #00a1d6; color: #fff; }
    .ai-set-ctrl { flex: 1; display: flex; flex-wrap: wrap; align-items: center; gap: 8px; min-width: 0; }
    /* [R326] 引擎两个分开的切换按钮（通用·Whisper / 专用·SenseVoice）：选中的高亮，未选的弱化 */
    .ai-engine-switch { flex: 1; display: flex; gap: 8px; min-width: 0; }
    .ai-engine-btn { flex: 1; padding: 7px 10px; font-size: 13px; border-radius: 7px; border: 1px solid rgba(255,255,255,0.22); background: #222833; color: rgba(255,255,255,0.6); cursor: pointer; text-align: center; transition: all .15s; white-space: nowrap; }
    .ai-engine-btn:hover { border-color: #00a1d6; color: #fff; }
    .ai-engine-btn.active { border-color: #00a1d6; background: rgba(0,161,214,0.16); color: #fff; font-weight: 700; box-shadow: inset 0 0 0 1px rgba(0,161,214,0.35); }
    .ai-engine-btn small { display: block; font-size: 11px; font-weight: 400; color: rgba(255,255,255,0.45); margin-top: 2px; white-space: normal; }
    /* [R329] 用户自定义档：＋缓存按钮 / 档列表 / ✎更新 🗑删除 迷你按钮 */
    .ai-user-preset-bar { margin-top: 8px; }
    .ai-preset-add { border-style: dashed !important; color: #00d2ff !important; opacity: .85; }
    .ai-preset-add:hover { opacity: 1; }
    .ai-user-preset-list { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 6px; }
    .ai-user-preset-list .ai-preset-item { display: inline-flex; align-items: center; gap: 2px; }
    .ai-preset-mini { width: 24px; height: 24px; padding: 0; font-size: 12px; line-height: 1; border-radius: 6px; border: 1px solid rgba(255,255,255,0.18); background: #222833; color: rgba(255,255,255,0.7); cursor: pointer; }
    .ai-preset-mini:hover { border-color: #00a1d6; color: #fff; }
    .ai-set-row select { background: #222833; color: #e8eaf3; border: 1px solid rgba(255,255,255,0.18); border-radius: 6px; padding: 6px 8px; font-size: 14px; flex: 1; min-width: 0; cursor: pointer; }
    .ai-set-row input[type=range] { flex: 1; min-width: 120px; height: 20px; accent-color: #00a1d6; cursor: pointer; }
    .ai-set-row input[type=range][style*="width:70px"] { flex: 0 0 70px; min-width: 70px; }
    .ai-set-unit { font-size: 12px; color: rgba(255,255,255,0.55); white-space: normal; flex: 1 1 100%; min-width: 0; line-height: 1.4; }
    .ai-set-val { font-size: 14px; color: #00d2ff; min-width: 32px; text-align: right; font-weight: 700; flex: none; }
    .ai-set-group { margin: 10px 0; border: 1px solid rgba(255,255,255,0.1); border-radius: 8px; background: rgba(0,0,0,0.15); overflow: hidden; }
    .ai-set-group summary { list-style: none; cursor: pointer; padding: 10px 12px; font-size: 14px; font-weight: 700; color: #00d2ff; display: flex; align-items: center; justify-content: space-between; }
    .ai-set-group summary::-webkit-details-marker { display: none; }
    .ai-set-group summary::after { content: "▸"; font-size: 12px; color: rgba(255,255,255,0.6); transition: transform .2s; }
    .ai-set-group[open] summary::after { transform: rotate(90deg); }
    .ai-set-group > div { padding: 0 12px; }
    .ai-set-group > div:last-child { padding-bottom: 10px; }
    .ai-set-actions { display: flex; justify-content: center; gap: 8px; margin-top: 14px; padding-top: 12px; border-top: 1px solid rgba(255,255,255,0.12); }
    .ai-set-go, .ai-set-live { font-size: 14px; padding: 10px 22px; border-radius: 8px; }
    .lcp-statusline.err { color: #f78989; }
    .lcp-progress { margin: 0 12px 7px; height: 8px; border-radius: 4px; background: rgba(255,255,255,0.15); overflow: hidden; }
    .lcp-progress i { position: relative; overflow: hidden; display: block; height: 100%; width: 0%; background: #5b5bd6; border-radius: 4px; transition: width .15s linear; }
    /* 扫描光带：仅在「进行中(working)」跑；完成/隐藏态不再无限闪，避免「到100%了还在心跳」 */
    .lcp-progress i::after { content: ""; position: absolute; top: 0; left: 0; right: 0; bottom: 0; background: linear-gradient(100deg, transparent 25%, rgba(255,255,255,.45) 50%, transparent 75%); background-size: 220% 100%; }
    .lcp-progress.working i::after { animation: lcp-sheen 1.1s linear infinite; }
    .lcp-progress.indeterminate i { width: 35%; animation: lcp-ind 1.1s ease-in-out infinite; }
    @keyframes lcp-ind { 0% { margin-left: -35%; } 100% { margin-left: 100%; } }
    @keyframes lcp-sheen { 0% { background-position: 220% 0; } 100% { background-position: -220% 0; } }
    .lcp-progress.done { display: none !important; }
    .lcp-list { max-height: 280px; overflow-y: auto; padding: 2px 0 8px; }
    .lcp-list::-webkit-scrollbar { width: 6px; }
    .lcp-list::-webkit-scrollbar-thumb { background: rgba(255,255,255,0.18); border-radius: 3px; }
    .lcp-item {
      display: flex; gap: 10px; padding: 5px 12px; font-size: 13px; line-height: 1.65;
      border-left: 3px solid transparent; cursor: pointer; color: rgba(231,233,238,0.78);
      transition: background .12s, opacity .6s ease;
    }
    .lcp-item:hover { background: rgba(255,255,255,0.06); }
    .lcp-item.active { border-left-color: #5b5bd6; background: rgba(91,91,214,0.22); color: #fff; }
    .lcp-item.fade-out { opacity: 0.3; }
    .lcp-item .t { color: #99a2ad; flex: none; font-variant-numeric: tabular-nums; min-width: 50px; }
    .lcp-empty { padding: 20px 12px; text-align: center; color: rgba(255,255,255,0.4); font-size: 13px; line-height: 1.7; }
    `;

  /* ===================== 面板类 ===================== */
  class CcPanel {
    constructor() {
      this.host = document.createElement("div");
      this.host.id = "lc-cc-panel-host";
      this.host.style.display = "block";
      this.host.style.width = "480px";
      this.host.style.position = "fixed";
      this.host.style.top = "80px";
      this.host.style.right = "20px";
      this.host.style.zIndex = "2147483647";
      this.shadow = this.host.attachShadow({ mode: "open" });
      const style = document.createElement("style");
      style.textContent = CSS;
      this.shadow.appendChild(style);

      this.captions = [];
      this.allCaptions = [];
      this.subtitles = [];
      this.video = null;
      this.listen = null;
      this.curAudioItem = null;
      this.audioItems = [];
      this.videoItems = [];
      this.audioBlob = null;
      this.transcriber = null;
      this._transcribing = false;
      this.parseTimer = null;
      this.chapters = [];
      this._log = [];               /* 运行日志：捕获「消息过程变化」（状态/进度/转写起止/错误） */
      /* 实时步骤监测（FlowMonitor）：每一步 start/end/fail 即时入环形缓冲 + 单次动作判定。
         判定(verdict)直接转写进运行日志(eventLog)，使「📋 导出日志」与 window.__lcFlowDump()
         都能看到「哪一步、实际跑了多久、是否卡死/失败/过慢」，无需等转写跑完。 */
      this._flow = (typeof FlowMonitor !== "undefined") ? new FlowMonitor() : null;
      if (this._flow) {
        const self = this;
        this._flow.onVerdict = function (v) {
          try { self._logEvt("flow", v); } catch (e) {}
        };
      }
      this._flowInferStarted = false;   /* 本地回退路径：infer-segments 是否已 mark start（避免每片重复 start） */
      this._flowStuckEmitted = false;   /* 卡死告警去重：恢复活动前只报一次 */
      this._flowRecovering = false;    /* F3 看门狗自愈：是否正在自愈重启中（防重复触发） */
      this._flowRecoverCount = 0;      /* F3 看门狗自愈：已自愈次数（最多 2 次，避免无限循环） */
      this._aiSafeMode = false;        /* F3 看门狗自愈：安全模式（单线程）标志，restart 时强制 threads=1 */
      this._transcribeReentry = null;  /* F3 看门狗自愈：卡死时自动重入闭包（视频/文件两条入口各自设置） */
      this._lastFlowActivityTs = 0;     /* 最近一次「状态/进度/lc-flow」活动时间，喂给看门狗 */
      this._lastInferProgTs = 0;        /* 最近一次推理进度(lc-flow progress)时间，喂给看门狗 */
      this._lastSegBudgetMs = 0;        /* offscreen 上报的单段最长推理预算（ms），watchdog 阈值基准 */
      this._flowWatch = null;           /* 卡死看门狗定时器句柄 */
      this._lastLogStatus = null;
      this._lastLogPct = null;
      this._autoLog = false;        /* 自动导出日志：每次转写（完整/实时）完成后自动落地 JSON */

      this.build();
      this.mount();
    }

    build() {
      const panel = document.createElement("div");
      panel.className = "lcp";
      panel.innerHTML = `
        <div class="lcp-head">
          <span class="lcp-dot" data-role="dot"></span>
          <span class="lcp-title" data-role="title">字幕列表</span>
          <select class="lcp-select" data-role="langSel" style="display:none"></select>
          <span class="lcp-spacer"></span>
          <span class="lcp-arrow">▾</span>
        </div>
        <div class="lcp-body">
          <div class="lcp-tools">
            <div class="lcp-tools-row">
              <input class="lcp-search" data-role="search" placeholder="搜索字幕内容…">
            </div>

            <!-- 主操作（完整转写 / 即时转字幕 并列） -->
            <div class="lcp-section">
              <div class="lcp-section-grid cols-2">
                <button class="lcp-btn lcp-btn-primary green" data-act="transcribe" title="点击直接开始完整转写（首次需下载模型，可导出全片 SRT；识别过的不再重复）">
                  <svg class="lcp-ico big" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="2" width="6" height="12" rx="3"/><path d="M5 10v2a7 7 0 0 0 14 0v-2"/><line x1="12" y1="19" x2="12" y2="22"/></svg>
                  音频转字幕
                </button>
                <button class="lcp-btn blue" data-act="live" title="随播放进度即时识别当前窗字幕：点进度条立即出该段，识别过的不再重复；需视频正在播放且有声">
                  <svg class="lcp-ico big" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M13 2 3 14h7l-1 8 10-12h-7z"/></svg>
                  即时转字幕
                </button>
              </div>
              <button class="lcp-btn danger" data-act="cancel-ai" title="取消当前转写" style="display:none; width: 100%;">
                <svg class="lcp-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
                取消转写
              </button>
            </div>

            <!-- 转写控制（2 等分） -->
            <div class="lcp-section">
              <div class="lcp-section-title">转写控制</div>
              <div class="lcp-section-grid cols-2">
                <button class="lcp-btn" data-act="ai-settings" title="字幕识别设置（模型/语言/解码质量等）">
                  <svg class="lcp-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a7.06 7.06 0 0 0-1.62.67l-.13-.13a2 2 0 1 0-2.83 2.83l.13.13a7.06 7.06 0 0 0-.67 1.62H4a2 2 0 0 0-2 2v.44a2 2 0 0 0 2 2h.18a7.06 7.06 0 0 0 .67 1.62l-.13.13a2 2 0 1 0 2.83 2.83l.13-.13a7.06 7.06 0 0 0 1.62.67V18a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a7.06 7.06 0 0 0 1.62-.67l.13.13a2 2 0 1 0 2.83-2.83l-.13-.13a7.06 7.06 0 0 0 .67-1.62H20a2 2 0 0 0 2-2v-.44a2 2 0 0 0-2-2h-.18a7.06 7.06 0 0 0-.67-1.62l.13-.13a2 2 0 1 0-2.83-2.83l-.13.13a7.06 7.06 0 0 0-1.62-.67V4a2 2 0 0 0-2-2z"/><circle cx="12" cy="12" r="3"/></svg>
                  字幕识别设置
                </button>
                <button class="lcp-btn" data-act="parse" title="重新解析当前视频字幕">
                  <svg class="lcp-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8"/><path d="M21 3v5h-5"/><path d="M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16"/><path d="M3 21v-5h5"/></svg>
                  重新解析
                </button>
              </div>
            </div>

            <!-- 上传（2 等分） -->
            <div class="lcp-section">
              <div class="lcp-section-title">上传</div>
              <div class="lcp-section-grid cols-2">
                <button class="lcp-btn upload" data-act="audio-file" title="上传本地音频文件（M4A/MP3/WAV）离线转写">
                  <svg class="lcp-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/></svg>
                  上传音频
                </button>
                <button class="lcp-btn upload" data-act="upload" title="上传本地字幕文件">
                  <svg class="lcp-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/></svg>
                  上传字幕
                </button>
              </div>
            </div>

            <!-- 下载（5 等分） -->
            <div class="lcp-section">
              <div class="lcp-section-title">下载</div>
              <div class="lcp-section-grid cols-5">
                <button class="lcp-btn download" data-act="dl-video" title="合并下载 MP4（含音轨，可直接播放）">
                  <svg class="lcp-ico sm" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>
                  MP4
                </button>
                <button class="lcp-btn download" data-act="dl-audio" title="下载音频">
                  <svg class="lcp-ico sm" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>
                  音频
                </button>
                <button class="lcp-btn download" data-act="dl-srt" title="下载 SRT 字幕">
                  <svg class="lcp-ico sm" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>
                  SRT
                </button>
                <button class="lcp-btn download" data-act="dl-vtt" title="下载 VTT 字幕">
                  <svg class="lcp-ico sm" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>
                  VTT
                </button>
                <button class="lcp-btn download" data-act="dl-txt" title="下载纯文本字幕">
                  <svg class="lcp-ico sm" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>
                  TXT
                </button>
              </div>
            </div>

            <!-- 日志 -->
            <div class="lcp-section">
              <div class="lcp-section-title">日志</div>
              <div class="lcp-section-grid cols-2-3">
                <label class="lcp-chk" title="勾选后，每次「音频转字幕」或「实时字幕」完成会自动导出运行日志 JSON">
                  <input type="checkbox" data-act="auto-log"> 自动日志
                </label>
                <button class="lcp-btn" data-act="log" title="一键导出运行日志：当前字幕设置 + 字幕内容 + 消息过程变化记录（JSON）">
                  <svg class="lcp-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="8" y="2" width="8" height="4" rx="1"/><path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2"/></svg>
                  导出日志
                </button>
              </div>
            </div>

          </div>
          <div class="lcp-aisettings" data-role="aisettings" style="display:none"></div>
          <div class="lcp-statusline" data-role="status">正在检测视频字幕…</div>
          <div class="lcp-progress" data-role="progress" style="display:none"><i data-role="bar"></i></div>
          <div class="lcp-list" data-role="list"></div>
        </div>
        <input type="file" data-role="audioInput" accept=".m4a,.mp3,.wav,.webm,.ogg,.aac,audio/*" style="display:none">`;
      this.shadow.appendChild(panel);

      this.el = {
        panel,
        dot: this.q('[data-role="dot"]'),
        title: this.q('[data-role="title"]'),
        status: this.q('[data-role="status"]'),
        progress: this.q('[data-role="progress"]'),
        bar: this.q('[data-role="bar"]'),
        list: this.q('[data-role="list"]'),
        search: this.q('[data-role="search"]'),
        langSel: this.q('[data-role="langSel"]')
      };

      this.q('[data-act="parse"]').addEventListener("click", (e) => { e.stopPropagation(); this.autoParse(true); });
      this.q('[data-act="upload"]').addEventListener("click", (e) => { e.stopPropagation(); this.fileInput.click(); });
      this.q('[data-act="dl-video"]').addEventListener("click", (e) => { e.stopPropagation(); this.showVideoDialog(); });
      this.q('[data-act="dl-audio"]').addEventListener("click", (e) => { e.stopPropagation(); this.showAudioDialog(); });
      this.q('[data-act="transcribe"]').addEventListener("click", (e) => { e.stopPropagation(); this.transcribeAudio(); });
      this.q('[data-act="live"]').addEventListener("click", (e) => { e.stopPropagation(); this.transcribeOnline(); });
      this.q('[data-act="cancel-ai"]').addEventListener("click", (e) => {
        e.stopPropagation();
        /* 取消转写：[R321b] _liveStop 恒置位（在线 arm/下载阶段也靠它中止）；在线模式再走 stopOnline 停调度 */
        this._liveStop = true;
        const wasOnline = !!this._online;
        if (this._online) this.stopOnline();
        if (this._liveStopCapture) { try { this._liveStopCapture(); } catch (err) {} }
        const rid = this._liveReqId || this._aiReqId || null;
        try { chrome.runtime.sendMessage({ type: "transcribe-cancel", reqId: rid }); } catch (err) {}
        this.setStatus(wasOnline ? "在线识别已停止（缓存已清）" : "正在取消转写…");
      });
      this.q('[data-act="audio-file"]').addEventListener("click", (e) => { e.stopPropagation(); this.q('[data-role="audioInput"]').click(); });
      this.q('[data-role="audioInput"]').addEventListener("change", (e) => {
        const f = e.target.files && e.target.files[0];
        e.target.value = "";
        if (f) this.transcribeAudioFromFile(f);
      });
      this.q('[data-act="ai-settings"]').addEventListener("click", (e) => { e.stopPropagation(); this.toggleAISettings(); });
      this.q('[data-act="dl-srt"]').addEventListener("click", (e) => { e.stopPropagation(); this.exportSub("srt"); });
      this.q('[data-act="dl-vtt"]').addEventListener("click", (e) => { e.stopPropagation(); this.exportSub("vtt"); });
      this.q('[data-act="dl-txt"]').addEventListener("click", (e) => { e.stopPropagation(); this.exportSub("txt"); });
      this.q('[data-act="log"]').addEventListener("click", (e) => { e.stopPropagation(); this.exportLog(); });
      this.q('[data-act="auto-log"]').addEventListener("change", (e) => {
        e.stopPropagation();
        this._autoLog = !!e.target.checked;
        try { chrome.storage.local.set({ lc_auto_log: this._autoLog }); } catch (err) {}
        this.setStatus(this._autoLog ? "已开启自动导出日志（每次转写完成后自动保存）" : "已关闭自动导出日志");
      });
      /* 初始化：从存储恢复「自动日志」勾选状态（mount 可能因保活重复触发，读当前值幂等覆盖） */
      try {
        chrome.storage.local.get("lc_auto_log", (r) => {
          this._autoLog = !!(r && r.lc_auto_log);
          const cb = this.q('[data-act="auto-log"]');
          if (cb) cb.checked = this._autoLog;
        });
      } catch (e) {}
      this.q(".lcp-arrow").addEventListener("click", (e) => { e.stopPropagation(); panel.classList.toggle("fold"); });
      this.q(".lcp-head").addEventListener("mousedown", (e) => this._dragStart(e));
      /* 鼠标在面板上移动时转发给播放器容器（节流 80ms）：
         B站播放器检测不到 shadow DOM 内的鼠标活动，会误判"鼠标静止"而隐藏光标/控制条，
         导致操作面板时鼠标消失。转发 mousemove 让播放器持续认为鼠标活跃。 */
      let lastFwd = 0;
      panel.addEventListener("mousemove", (e) => {
        const now = Date.now();
        if (now - lastFwd < 80) return;
        lastFwd = now;
        const v = this.getVideo();
        if (!v) return;
        try {
          const tgt = (v.closest && v.closest(".bpx-player-video-wrap")) || v.parentElement || v;
          tgt.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, clientX: e.clientX, clientY: e.clientY }));
        } catch (err) {}
      });
      this.el.search.addEventListener("input", () => this.applyFilter(this.el.search.value));

      this.el.langSel.addEventListener("change", async () => {
        const url = this.el.langSel.value;
        if (!url) return;
        const name = this.el.langSel.selectedOptions[0].textContent;
        this.setDot("busy");
        this.setStatus("加载字幕 " + name + "…");
        const cc = await fetchBiliCC(url);
        if (cc.ok && cc.captions.length) this.loadCaptions(cc.captions, name + " · " + cc.captions.length + " 条 · 随进度高亮", false);
        else { this.setStatus("该字幕加载失败" + (cc.reason ? "：" + cc.reason : ""), true); this.setDot("err"); }
      });

      this.fileInput = document.createElement("input");
      this.fileInput.type = "file";
      this.fileInput.accept = ".srt,.vtt,.ass,.txt";
      this.fileInput.style.display = "none";
      this.fileInput.addEventListener("change", () => {
        const f = this.fileInput.files && this.fileInput.files[0];
        if (f) this.loadSubtitleFile(f);
        this.fileInput.value = "";
      });
      this.shadow.appendChild(this.fileInput);
    }

    q(sel) { return this.shadow.querySelector(sel); }

    _dragStart(e) {
      if (e.button !== 0) return;
      if (e.target.closest("button")) return; /* 按钮不触发拖动 */
      e.preventDefault();
      const host = this.host;
      const rect = host.getBoundingClientRect();
      const offX = e.clientX - rect.left;
      const offY = e.clientY - rect.top;
      this._dragging = true;
      const move = (ev) => {
        let x = ev.clientX - offX;
        let y = ev.clientY - offY;
        x = Math.max(0, Math.min(x, window.innerWidth - rect.width));
        y = Math.max(0, Math.min(y, window.innerHeight - 30));
        host.style.left = x + "px";
        host.style.top = y + "px";
        host.style.right = "auto";
        host.style.bottom = "auto";
      };
      const up = () => {
        this._dragging = false;
        document.removeEventListener("mousemove", move);
        document.removeEventListener("mouseup", up);
        document.removeEventListener("mouseleave", up);
      };
      document.addEventListener("mousemove", move);
      document.addEventListener("mouseup", up);
      document.addEventListener("mouseleave", up);
    }

    mount() {
      if (this.host.isConnected) { this._armDetachWatch(); return true; }
      this.injectDialogStyles();
      if (!this.host.parentNode) {
        /* R305：挂到 documentElement(<html>) 而非 body。B 站 Vue/React 应用管辖 body 子树，
           冷启动首屏高频重渲染/替换 body 内容会把挂在 body 下的面板整段摘掉 → 首屏不出现/刷新才出；
           挂到 <html> 下（body 的兄弟节点）后 B 站应用不再管辖，从根上规避该竞态。 */
        const root = document.documentElement || document.body;
        root.appendChild(this.host);
      }
      this._armDetachWatch();
      return true;
    }

    /* R305：host 被父节点（documentElement）因 B 站重渲染摘掉时，MutationObserver 亚帧级即时重挂，
       不再等 keepAlive 1s 轮询；父节点变化自动重新 arm。 */
    _armDetachWatch() {
      if (this._detachObserver || !this.host.parentNode) return;
      const self = this; const parent = this.host.parentNode;
      this._detachObserver = new MutationObserver(() => {
        if (!self.host.isConnected) {
          try { self._detachObserver.disconnect(); } catch (e) {}
          self._detachObserver = null;
          self.mount();
        }
      });
      try { this._detachObserver.observe(parent, { childList: true }); } catch (e) { this._detachObserver = null; }
    }

    forceMountToBody() {
      this.injectDialogStyles();
      if (!this.host.parentNode) {
        const root = document.documentElement || document.body;
        if (root.firstChild) root.insertBefore(this.host, root.firstChild);
        else root.appendChild(this.host);
      }
      this._armDetachWatch();
    }

    ensureMounted() {
      if (!this.host.parentNode) this.mount();
    }

    /* 保活：B 站会用 React 周期性重建右侧栏/播放器区，常把插入的节点整段移除。
       用轮询（而非 MutationObserver）检测 host 是否仍在文档中，掉了就立刻重挂。
       状态保留，无需重解析。每次事件写入 window.__ccLog 便于排查。 */
    startKeepAlive() {
      if (this._aliveTimer) return;
      /* 页面真正卸载（关标签页/刷新）时清理保活轮询，避免计时器随 content script 残留 */
      if (!this._aliveHooked) {
        this._aliveHooked = true;
        try {
          window.addEventListener("beforeunload", () => {
            if (this._aliveTimer) { clearInterval(this._aliveTimer); this._aliveTimer = null; }
          });
        } catch (e) {}
      }
      this._ccLog = (window.__ccLog = this._ccLog || []);
      const log = (m) => { this._ccLog.push(Math.round(performance.now()) + " " + m); if (this._ccLog.length > 80) this._ccLog.shift(); };
      log("keepalive-start connected=" + this.host.isConnected);
      this._aliveTimer = setInterval(() => {
        try {
          if (!this.host.isConnected) {
            log("DETACHED -> remount");
            const ok = this.mount();
            log("remount ok=" + ok + " connected=" + this.host.isConnected);
          } else {
            /* 在 DOM 但被祖先 display:none 隐藏时也重挂到可见位置 */
            const hidden = this.host.offsetParent === null && getComputedStyle(this.host).position !== "fixed" && getComputedStyle(this.host).position !== "sticky";
            if (hidden && this._wasVisible !== false) {
              this._wasVisible = false;
              log("HIDDEN -> remount");
              this.mount();
            } else if (!hidden) {
              this._wasVisible = true;
            }
          }
        } catch (e) { log("keepalive-err " + e.message); }
      }, 1000);
    }

    setDot(state) { this.el.dot.className = "lcp-dot" + (state ? " " + state : ""); }
    /* 运行日志：记录「消息过程变化」——状态文本、进度、转写起止、错误等，
       供「📋 导出日志」一键导出排查。按 base 文本 / 整数百分比去重，避免计时器每秒刷屏。
       ⚠️ detail 必须存深拷贝快照：历史日志里引用了 this._aiSettings 等可变对象时，
       后续用户在设置面板改配置会原地修改同一对象 → 已入日志的旧条目跟着变
       （实证：同一份日志两条 session-start 都显示 small/seg300，但第一次实际跑的是
       tiny/VAD——日志失真误导诊断）。序列化失败则回退存引用（保日志不丢）。 */
    _logEvt(kind, detail) {
      try {
        if (!this._log) this._log = [];
        let d = detail || null;
        if (d && typeof d === "object") {
          try { d = JSON.parse(JSON.stringify(d)); } catch (e) { /* 序列化失败（循环引用等）：保引用 */ }
        }
        this._log.push({ t: Date.now(), kind, detail: d });
        if (this._log.length > 3000) this._log.splice(0, this._log.length - 3000);
      } catch (e) {}
    }
    _logSessionStart(mode) {
      try {
        this._lastLogStatus = null; this._lastLogPct = null;
        this._logEvt("session-start", { mode, settings: this._aiSettings || null });
      } catch (e) {}
    }

    /* ── 实时步骤监测辅助（FlowMonitor 接入）──
       看门狗：转写进行中每 5s 检查「最近一次状态/进度/lc-flow 活动时间」。
       若 >90s 无任何进展 → 判定 STUCK（某步卡死/网络中断），写运行日志 + 状态栏告警，
       且只报一次（恢复活动后允许再报）。这样用户在「最后消息卡住」时，日志里已有明确诊断，
       直接贴给 AI 即可判断，无需等流程结束。 */
    _onFlowActivity() { try { this._lastFlowActivityTs = Date.now(); } catch (e) {} }
    _startFlowWatch() {
      this._stopFlowWatch();
      this._lastFlowActivityTs = Date.now();
      this._lastInferProgTs = Date.now();
      this._flowStuckEmitted = false;
      const self = this;
      this._flowWatch = setInterval(() => self._flowWatchTick(), 5000);
    }
    _stopFlowWatch() {
      if (this._flowWatch) { clearInterval(this._flowWatch); this._flowWatch = null; }
    }
    _flowWatchTick() {
      if (!this._flow || !this._transcribing) return;
      const now = Date.now();
      const stuckMs = now - (this._lastFlowActivityTs || 0);
      /* 阈值动态化（R285 修误报根治）：原逻辑只看 seg 设置值——seg=0（VAD 自动）时恒 90s 硬阈值，
         而 small 模型单段 30s 窗实际推理 ~216s（预算 = 段长×RTF×3），第 1 段还没出结果就被判 STUCK
         （用户实拍「逐段推理 已 90s 无进展 · 用时:137s」= 误报）。正确做法：用 offscreen 上报的
         真实单段预算 maxSegBudgetMs 设阈值（含 1.5 倍余量），回退才用 seg 猜测。 */
      let limit = 90000;
      try {
        const act = this._flow.active;
        if (act && act.id === "infer-segments") {
          if (this._lastSegBudgetMs > 0) {
            limit = Math.max(90000, this._lastSegBudgetMs * 1.5);
          } else if (this._aiSettings && Number(this._aiSettings.seg) > 90) {
            limit = Math.max(90000, Number(this._aiSettings.seg) * 4000);
          }
        }
      } catch (e) {}
      if (stuckMs > limit) {
        const cur = (this._flow.active && this._flow.active.name) || "未知步骤";
        if (!this._flowStuckEmitted) {
          this._flowStuckEmitted = true;
          const verdict = {
            ts: now, level: "warn", step: (this._flow.active && this._flow.active.id) || "?",
            stepName: cur, verdict: "STUCK",
            reason: "已持续 " + Math.round(limit / 1000) + "s 无任何状态/进度更新（卡死或网络中断），当前停留：" + cur
          };
          this._flow.verdicts.push(verdict);
          if (this._flow.verdicts.length > 200) this._flow.verdicts.shift();
          try { this._logEvt("flow", verdict); } catch (e) {}
          try { this.setStatus("⚠️ 检测到转写卡住（" + cur + " 已 " + Math.round(limit / 1000) + "s 无进展），正在尝试自动恢复…", true); } catch (e2) {}
        }
        /* F3 看门狗自愈：持久卡死 → 自动以单线程安全模式重启，杜绝「无消息无限停止」（原本要干等 30 分钟硬超时）。
           offscreen 与 content 是独立文档：content 计时器照常触发，可强制重建 offscreen 杀掉卡死的旧多线程实例。
           最多自愈 2 次，仍卡则明确提示用户手动降线程，绝不陷入无限循环。 */
        if (!this._flowRecovering && this._flowRecoverCount < 2 && typeof this._transcribeReentry === "function") {
          this._flowRecovering = true;
          this._aiSafeMode = true;
          const reentry = this._transcribeReentry;
          const attempt = this._flowRecoverCount + 1;
          this._flowRecoverCount = attempt;
          try { this.setStatus("⚠ 转写疑似卡死，正在以单线程安全模式自动重试（第 " + attempt + " 次）…", true); } catch (e) {}
          try { chrome.runtime.sendMessage({ type: "transcribe-cancel", reqId: this._aiReqId || null }); } catch (e) {}
          const restart = () => {
            this._transcribing = false;   /* 清占用，否则重入 transcribeAudio/FromFile 的「进行中」早返回会阻断自愈 */
            this._flowRecovering = false;
            try { reentry(); } catch (e) { console.warn("[BiliCC] 自愈重启失败:", e && e.message); }
          };
          /* 强制重建 offscreen：销毁卡死的旧多线程实例（含其 Worker），新文档以单线程安全模式干净启动 */
          ensureOffscreen(true).then(restart, restart);
        } else if (this._flowRecoverCount >= 2) {
          try { this.setStatus("❌ 多次自动重试仍卡死：请到 ⚙ 设置将「线程」降到 1~2 后重试，或改用 🎤 实时字幕", true); } catch (e) {}
        }
      } else if (this._flowStuckEmitted && stuckMs <= limit) {
        this._flowStuckEmitted = false; /* 恢复活动，允许下次再报 */
      }
    }

    /* 把 offscreen 回传的诊断（VAD/静音过滤统计）回填进运行日志，
       使「📋 导出运行日志」明细能看到「语音段 N 段 / 静音剔除 Xs」。
       之前这些信息只在状态栏完成提示出现，运行日志里完全没有（R231）。 */
    _logDiag(res) {
      try {
        const diag = (res && res.diag) || [];
        if (!diag.length) return;
        for (const d of diag) {
          const s = d.s || "";
          const txt = d.d || "";
          if (!txt) continue;
          if (s === "VAD预过滤" || /静音剔除|语音段|语音时长/.test(txt)) {
            this._logEvt("diag", { tag: "静音过滤(VAD)", text: txt });
          }
        }
      } catch (e) {}
    }
    setStatus(txt, isErr, collapse) {
      try { if (this._transcribing) this._onFlowActivity(); } catch (e) {}
      const el = this.el.status;
      /* 完成类提示：可折叠（默认收起成一行摘要，点击展开看完整空洞明细），避免长消息挡住字幕条 */
      if (collapse && collapse.summary != null) {
        try { if (!this._logCompletionSuppressed) this._logEvt("completion", { summary: collapse.summary, detail: collapse.detail || "" }); } catch (e) {}
        this._logCompletionSuppressed = false;
        const esc = (s) => String(s).replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c]));
        el.className = "lcp-statusline collapsible" + (isErr ? " err" : "");
        el.innerHTML =
          '<span class="lcp-status-toggle" role="button" tabindex="0" title="点击展开/收起">' +
            '<span class="lcp-status-caret">▸</span><span class="lcp-status-summary">' + esc(collapse.summary) + "</span>" +
          "</span>" +
          '<div class="lcp-status-detail">' + esc(collapse.detail || "").replace(/\n/g, "<br>") + "</div>";
        const toggle = el.querySelector(".lcp-status-toggle");
        const onToggle = (e) => { e.stopPropagation(); el.classList.toggle("expanded"); };
        toggle.addEventListener("click", onToggle);
        toggle.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); onToggle(e); } });
        return;
      }
      /* 转写中实时计时：非错误状态且未含「本次识别共用时」（完成提示已带总用时）→ 追加实时秒表。
         每秒随计时器刷新（不依赖 offscreen 推送，offscreen 只在分段结束时才发状态，
         两个分段之间进度条/用时会静止，故用本地 1s 计时器持续走字，看起来不卡）。 */
      let t = txt || "";
      /* 自愈：先剥掉任何残留「· 用时:Ns」后缀，保证 _statusBase 永远是干净基准，
         避免脏值写入后 ticker 守卫永久跳过 → 计时一段后卡死（R+ 修） */
      const _clean = t.replace(/ · 用时:\d+s$/, "");
      if (!isErr && this._transcribing && !/本次识别共用时/.test(_clean)) {
        this._statusBase = _clean;
        t = _clean + transcribeLiveElapsed();
        if (!this._liveTicker) this._startLiveTicker();
      } else {
        this._statusBase = _clean;
      }
      el.textContent = t;
      el.className = "lcp-statusline" + (isErr ? " err" : "");
      /* 记日志：以 base（去掉「· 用时:NNs」计时后缀）去重，只在真实状态变化时才写一条 */
      try {
        const base = this._statusBase;
        if (base !== this._lastLogStatus) { this._lastLogStatus = base; this._logEvt("status", { text: base, isErr: !!isErr }); }
      } catch (e) {}
    }

    /* 字幕增量渲染节流：段完成高频回调时只保留最后一次渲染（防列表重建卡 UI）。
       进度状态仍走 setStatus（轻量文本替换，不节流），保证用户能实时看到推进。 */
    _scheduleCaptionRender(caps, statusTxt, runId) {
      /* 实时字幕条：最新识别的一句覆盖式显示在视频下方（"读一句显示一句"，不经过防抖保证实时） */
      try { const last = caps && caps[caps.length - 1]; if (last && last.text) showLiveCaption(last.text); } catch (e) {}
      if (this._capRenderTimer) clearTimeout(this._capRenderTimer);
      this._capRenderTimer = setTimeout(() => {
        this._capRenderTimer = null;
        this._appendCaptions(caps, statusTxt, runId);
      }, 120);
    }

    /* 增量追加渲染：转写中每段新增字幕**逐条分帧**显示（每帧 3 条 + 80ms 间隔），体感上一句一句冒出来。
       不再一次性 append 全部（几十条同时插入 DOM 会卡 + 没有"实时"感）。
       每条 append 同步更新实时字幕条 = 真正的"读一句显示一句"。
       _makeRow 已绑 click→video.currentTime = c.start（字幕立即可跳转，互不影响）
       ★ normalizeChunks 缓存：caps 只增不减，相同长度直接返回缓存结果（避免 O(n log n) 重复排序+去重） */
    _appendCaptions(caps, statusTxt, runId) {
      /* 竞态守卫：终态已通过 loadCaptions 全量归一化渲染；或本批次属于已被新一次转写取代的旧 run →
         晚到的流式增量回调直接丢弃，避免重复追加（修复"面板末尾出现重复段"） */
      if (this._aiFinalized) return;
      if (runId != null && runId !== this._aiRunId) return;
      /* [R339] 真 O(1) 流式渲染：R333 的 normalizeChunksIncremental 每批仍 O(n) 拷贝全头部
         （实测 3000段=220ms、6000段=699ms/批 → 长视频卡顿未除，已证伪）。
         改维护 this._dispCaps（已展示列表），每批只对【新段】做 O(1) 前一行去重后追加；
         排序/重叠合并/120s 去重全部交给终态 loadCaptions 一次全量 normalizeChunks 兜底（导出/SRT 永远正确）。
         runId 变化（新一轮转写）→ 清展示列表从头追加，防上一轮数组串用。 */
      if (this._dispRunId !== runId) { this._dispCaps = []; this._dispConsumed = 0; this._dispRunId = runId; }
      const newSegs = (caps && caps.length > (this._dispConsumed || 0)) ? caps.slice(this._dispConsumed) : [];
      let last = this._dispCaps.length ? this._dispCaps[this._dispCaps.length - 1] : null;
      for (let si = 0; si < newSegs.length; si++) {
        const c = newSegs[si];
        if (!c || !c.text) continue;
        /* 保守前一行去重：仅当新行 == 上一展示行，或被上一行 ≥70% 包含（窗边界回声/实时复读）才跳过；
           避免 R310b 式激进去重误吞合法不同句（终态 loadCaptions 仍会全量清理残余重复）。 */
        if (last) {
          const a = c.text, b = last.text;
          const shorter = a.length <= b.length ? a : b, longer = a.length <= b.length ? b : a;
          const _echo = (a === b) || (a.length >= 4 && b.length >= 4 && longer.includes(shorter) && shorter.length >= 0.7 * longer.length);
          if (_echo) continue;
        }
        this._dispCaps.push(c);
        last = c;
      }
      this._dispConsumed = caps ? caps.length : (this._dispConsumed || 0);
      const norm = this._dispCaps;
      this.allCaptions = norm;
      this.captions = norm;
      /* 转写期防冲突：通知回放前沿（已转写最晚结束时间），触发从开头渐进回放 */
      if (this._reviewActive) { let f = 0; for (let k = 0; k < norm.length; k++) { const e = norm[k].end || 0; if (e > f) f = e; } this._reviewOnFrontier(f); }
      /* 转写流式进行中即启动播放字幕条同步：让底部居中弹窗随播放进度显示当前句，
         不必等终态 loadCaptions（否则流式阶段只显示右下角 HUD、底部弹窗一直不出现） */
      try { if (norm.length) this.startSync(); } catch (e) {}
      this.setStatus(statusTxt || (norm.length + " 条字幕 · 点击跳转"));
      this.setDot("on");
      if (this._capAppending) {
        /* 上一轮逐条渲染中又有新 chunks：取消旧循环（但 _rowCount 已记录），自然从当前位置续渲染 */
        clearTimeout(this._capAppendTimer);
        if (this._capAppendRaf) cancelAnimationFrame(this._capAppendRaf);
      }
      const total = norm.length;
      /* ★ 重排序检测（修复「乱序 + 前面时间戳出现在末尾 + 时间戳不跟视频对齐」）：
         流式累积时若因重叠合并 / 实时 seek 导致整体顺序相对已渲染行变化，旧「游标续渲染」
         会把重排后的条目追加到末尾 → 列表乱序 + 前面时间戳出现在末尾；且本方法原不更新
         _rowCache，续渲染后高亮/点击缓存仍指旧位置 → 播放字幕条高亮错位（时间戳不跟视频对齐）。
         检测 norm 前 _rowCount 条与已渲染 DOM 行的 start 是否一致；不一致 → 全量重建并刷新
         播放条与 _rowCache，保证 this.captions 顺序、DOM 行顺序、_rowCache 三者一致。 */
      if (this._rowCount > 0 && this._rowCache && this._rowCache.length === this._rowCount && total >= this._rowCount) {
        /* [R334] 长列表窗口化：原全量遍历每段回调 O(n)（流式几千行时每段到达遍历全部 DOM，
           累积 O(n²) 主线程卡顿）。顺序变化只可能发生在 头部(seek 全量重排) 或 尾部(增量合并)：
           ≤500 行保持全检（兜底完整）；>500 行只查 前 20 + 尾 100，其余区间假定稳定
           （增量归一化保证前缀不变；seek 回退走全量路径，头部变化必被前 20 捕获）。 */
        let reordered = false;
        const chkHead = Math.min(this._rowCount, 20);
        for (let k = 0; k < chkHead; k++) {
          const ds = this._rowCache[k] && this._rowCache[k].dataset ? this._rowCache[k].dataset.start : undefined;
          if (String(norm[k] && norm[k].start) !== String(ds)) { reordered = true; break; }
        }
        if (!reordered && this._rowCount > 500) {
          const chkTail = Math.min(this._rowCount, 100);
          for (let k = this._rowCount - chkTail; k < this._rowCount; k++) {
            const ds = this._rowCache[k] && this._rowCache[k].dataset ? this._rowCache[k].dataset.start : undefined;
            if (String(norm[k] && norm[k].start) !== String(ds)) { reordered = true; break; }
          }
        }
        if (reordered) {
          this.renderList();
          try { this.startSync(true); } catch (e) {} /* 重新 pbSetData(this.captions) + 刷新 _rowCache */
          this._rowCount = total;
          this._capAppending = false;
          return;
        }
      }
      /* ⚠️ 长视频防卡：归一化后条数变少（去重掉了刚渲染的行）时，【不再全量 renderList 重建】。
         renderList 清空重建上千行 DOM（O(n) DOM 操作），长视频每段回调都触发 → 页面卡死。
         改为：仅重置续渲染游标 _rowCount，让后续增量从已渲染处自然续上。
         normalizeChunks 幂等，最终导出时全量一致；流式过程面板可能多留极少冗余行，可接受（比卡死强）。 */
      if (total < (this._rowCount || 0)) {
        this._rowCount = total;
        this._capAppending = false;
        return;
      }
      let i = this._rowCount || 0;
      if (i >= total) { this._capAppending = false; return; }
      this._capAppending = true;
      const step = () => {
        const batch = Math.min(3, total - i);
        if (batch <= 0) { this._capAppending = false; return; }
        let lastText = "";
        for (let k = 0; k < batch; k++) {
          const row = this._makeRow(norm[i]);
          this.el.list.appendChild(row);
          if (this._rowCache) this._rowCache.push(row); /* 同步高亮缓存，避免错位（时间戳不跟视频对齐） */
          if (norm[i] && norm[i].text) lastText = norm[i].text;  /* 只记最后一条，批量完再一次性 showLiveCaption */
          i++;
        }
        if (lastText) showLiveCaption(lastText);  /* 每批只更新一次实时字幕条（而非每行都更新） */
        this._rowCount = i;
        /* rAF + setTimeout 让出主线程，避免列表动画期间网页播放/滚动卡顿 */
        this._capAppendRaf = requestAnimationFrame(() => { this._capAppendTimer = setTimeout(step, 80); });
      };
      step();
    }

    /* 空白检测：转写完成后扫描字幕时间轴，发现"开头/中间/结尾"的大段静默空白（模型判定无语音被跳过），
       在状态栏提示具体时间段与可能原因，让用户知道哪里可能漏识，而不是看起来"突然中断"。 */
    _aiGapNote(chunks, duration) {
      try {
        const sorted = (chunks || []).slice().sort((a, b) => (a.start || 0) - (b.start || 0));
        if (!sorted.length) return "";
        const gaps = [];
        if (sorted[0].start > 12) gaps.push("开头 " + fmtClock(0) + "→" + fmtClock(sorted[0].start));
        for (let i = 1; i < sorted.length; i++) {
          const prevEnd = sorted[i - 1].end != null ? sorted[i - 1].end : sorted[i - 1].start;
          const g = (sorted[i].start || 0) - prevEnd;
          if (g > 2.5) gaps.push(fmtClock(prevEnd) + "→" + fmtClock(sorted[i].start) + "(" + Math.round(g) + "s)");
        }
        if (duration && isFinite(duration) && duration > 1) {
          const lastEnd = sorted[sorted.length - 1].end != null ? sorted[sorted.length - 1].end : sorted[sorted.length - 1].start;
          if (lastEnd < duration - 12) gaps.push(fmtClock(lastEnd) + "→" + fmtClock(duration));
        }
        if (gaps.length) {
          const big = gaps.filter((g) => parseInt(g.match(/\((\d+)s\)/)?.[1] || "0", 10) > 20).length;
          return " ⚠️ 检测到 " + gaps.length + " 处字幕空洞（" + (big ? big + " 处 >20s：" : "") + gaps.join("、")
            + "）。若该时段视频有明显语音则属漏段——可在 ⚙ 设置降低「静音阈值」重试，或用「🎧 上传音频」导入完整音频对比（结果下方会标注空洞处音频能量，区分是「无信号」还是「漏识」）";
        }
        return "";
      } catch (e) { return ""; }
    }

    /* 单行构建（renderList / 增量 append 共用） */
    _makeRow(c) {
      const row = document.createElement("div");
      row.className = "lcp-item";
      row.dataset.full = c.text || ""; /* 完整文本：打字机逐字显示后用于恢复 */
      const t = document.createElement("span");
      t.className = "t";
      t.textContent = fmtClock(c.start);
      const txt = document.createElement("span");
      txt.className = "txt";
      txt.textContent = c.text;
      row.appendChild(t);
      row.appendChild(txt);
      row.addEventListener("click", () => {
        const v = this.getVideo();
        if (v) { v.currentTime = c.start; }
        /* [R349] 在线模式点击字幕某段 → 以该段为起始识别节点：跳过已识别窗、补充该段空缺、继续向后识别 */
        if (this._online) { this._onlineFillRange(c.start, (c.end != null ? c.end : c.start + 10), { force: true }); }
      });
      return row;
    }

    async autoParse(manual) {
      this.ensureMounted();
      if (!this.host.parentNode) {
        if (!manual) { this.observePlayer(); }
        else this.setStatus("未找到播放器，请稍候或刷新页面", true);
        return;
      }
      this.setDot("busy");
      this.setStatus("正在解析…");
      const info = await getBiliInfo();
      if (!info.ok) {
        this.setStatus("解析失败：" + info.reason + "（若刚切视频，点「重新解析」）", true);
        this.setDot("err");
        return;
      }
      this.el.title.textContent = info.title || "字幕列表";
      this.subtitles = info.subtitles || [];
      this.curAudioItem = (info.audio && info.audio[0]) || null;
      this.audioItems = info.audio || [];
      this.videoItems = info.videos || [];

      if (this.subtitles.length) {
        // 语言选择器不再显示到标题栏（挡标题、功能冗余）
        // 自动选中中文字幕，直接加载即可
        this.el.langSel.style.display = "none";
        const zhIdx = this.subtitles.findIndex((s) => /zh|cn/i.test(s.lan));
        const sel = this.subtitles[zhIdx >= 0 ? zhIdx : 0];
        const name = sel.lanDoc || sel.lan;
        const cc = await fetchBiliCC(sel.url);
        if (cc.ok && cc.captions.length) {
          this.loadCaptions(cc.captions, name + " · " + cc.captions.length + " 条 · 随进度高亮", false);
          return;
        }
        this.setStatus("字幕加载失败，可换个语言或点「重新解析」", true);
        this.setDot("err");
        return;
      }
      this.el.langSel.style.display = "none";
      this.chapters = info.chapters || [];
      this.allCaptions = [];
      this.captions = [];
      if (this.chapters.length) {
        this.allCaptions = this.chapters.slice();
        this.captions = this.allCaptions;
        this.renderList();
        this.setStatus("无自带 CC 字幕，已显示章节分段（" + this.chapters.length + " 段，点击跳转）。可点「🎤 音频转字幕」用 AI 识别，或「⬆ 上传」加载本地字幕。");
        this.setDot("on");
        this.startSync(true);
      } else {
        this.renderList();
        this.setStatus("该视频无自带 CC 字幕。可点「🎤 音频转字幕」用 AI 识别生成，或「⬆ 上传」加载本地字幕文件（SRT/VTT/ASS/TXT）。");
        this.setDot("err");
      }
    }

    /* 用 MutationObserver 等播放器容器出现，替代固定次数重试（B 站播放器是 JS 异步渲染的） */
    observePlayer() {
      if (this._playerObserver) return;
      if (this.mount()) { this.autoParse(); return; }
      const observer = new MutationObserver(() => {
        if (this.mount()) {
          observer.disconnect();
          this._playerObserver = null;
          this.autoParse();
        }
      });
      observer.observe(document.documentElement, { childList: true, subtree: true });
      this._playerObserver = observer;
      /* 兜底：最多等 10s 仍没出现就强制挂载（挂到主内容区），保证界面一定可见 */
      setTimeout(() => {
        if (this._playerObserver === observer) {
          observer.disconnect();
          this._playerObserver = null;
          if (!this.host.parentNode) {
            this.forceMountToBody();
            this.autoParse(true);
          }
        }
      }, 10000);
    }

    loadCaptions(captions, statusText, isAI) {
      /* [R339] 终态：清流式展示列表（避免与终态全量归一化结果串用），权威全量 normalizeChunks 一次兜底。 */
      this._dispCaps = null; this._dispConsumed = 0;
      /* 终态归一化：保证列表与导出一致（时间升序 / 去重 / 单调递增）。
         normalizeChunks 幂等：已归一化的 res.chunks 或用户上传的 SRT 再跑一遍无副作用。
         isAI=true（AI 转写字幕）才应用"字幕断行"；B站 CC / 上传字幕传 false 跳过（保留其原有断行）。 */
      /* [R354] 撤除 R353：离线路径引用未定义 CFG 致崩溃(0字幕)；真实引擎(SenseVoice chunkLength=10/segLen=50)
         本就输出连贯 ~50 字句段，后置只做归一化保序/去重，不重切。恢复可用基线。 */
      this.allCaptions = LC_LEXICON.normalizeChunks(captions, { lineBreak: false });
      this.applyFilter(this.el.search.value);
      this.setStatus(statusText || (captions.length + " 条字幕 · 点击跳转"));
      this.setDot("on");
      /* 新一批字幕 → 重置播放字幕条（清旧行，跟随新字幕时间轴） */
      resetPlaybackBar();
      this.startSync(true);
    }

    applyFilter(keyword) {
      const kw = (keyword || "").trim().toLowerCase();
      this.captions = kw ? this.allCaptions.filter((c) => c.text.toLowerCase().includes(kw)) : this.allCaptions;
      this.renderList();
    }

    renderList() {
      const list = this.el.list;
      list.innerHTML = "";
      if (!this.captions.length) {
        list.innerHTML = '<div class="lcp-empty">' + (this.allCaptions.length ? "无匹配结果" : "暂无字幕内容") + "</div>";
        this._rowCount = 0;
        return;
      }
      const frag = document.createDocumentFragment();
      this.captions.forEach((c) => {
        frag.appendChild(this._makeRow(c));
      });
      list.appendChild(frag);
      this._rowCount = this.captions.length;
      /* ★ 同步高亮缓存：renderList 是列表重建的权威入口，任何路径（加载/过滤/重排）重建后
         都必须让 _rowCache 与 DOM 行顺序一致，否则 _applyHighlight 用 rows[activeIdx] 会错位
         （字幕高亮/跳转/播放条时间戳不跟视频对齐）。 */
      this._rowCache = Array.from(list.querySelectorAll(".lcp-item"));
    }

    getVideo() {
      return document.querySelector("#bilibili-player video") || document.querySelector(".bpx-player-container video") || document.querySelector("video");
    }

    /* 取当前播放器视频时长。this.video 仅在有 CC/章节时经 startSync 赋值，
       无字幕的普通视频 this.video 恒为 null → 预计总时长永远显示占位符。
       此处兜底直查播放器 video，并回写 this.video（transcribeAudio 的 _vd 也受益）。 */
    getVideoDuration() {
      if (!this.video) this.video = this.getVideo();
      const v = this.video;
      return (v && v.duration && isFinite(v.duration)) ? v.duration : 0;
    }

        startSync(force = false) {
      const video = this.getVideo();
      if (!video) return;
      /* 级别二：同步循环已运行且 video 未变 → 整段跳过，防流式每片被反复重建。
         消除：cancelAnimationFrame + 重挂监听 + querySelectorAll 全量重建 _rowCache + 播放条全量重渲染。
         面板 _rowCache 已在 _appendCaptions 里增量 push 维护，无需每片重建；rAF 持续单次运行。
         注：流式进行中播放字幕条列表不再随片增长（仅首片 + force 刷新），终态 loadCaptions 会 force 还原完整列表，行为等价。 */
      if (!force && this._raf && this.video === video && this._rowCache && this._rowCache.length) return;
      this.video = video;
      pbSetData(this.captions, (t) => { try { this.getVideo().currentTime = t; } catch (e) {} }, () => this.startSync());
      if (this._raf) { try { cancelAnimationFrame(this._raf); } catch (e) {} this._raf = null; }
      if (this.listen) { try { this.video.removeEventListener("timeupdate", this.listen); } catch (e) {} }
      this._rowCache = Array.from(this.el.list.querySelectorAll(".lcp-item"));
      this._lastActive = -2;
      const self = this;
      const loop = () => {
        const v = self.video;
        if (!v) { self._raf = null; return; }
        self._applyHighlight(v.currentTime);
        self._raf = requestAnimationFrame(loop);
      };
      this._raf = requestAnimationFrame(loop);
    }

    /* 由 rAF 高频（≈60fps）调用：实时读取 currentTime 高亮当前句。
       级别一优化（零行为变化）：
       ① 查当前句用「二分 + 线性保底」每帧 O(log n) 而非 O(n)——caps 已按 start 升序
          （normalizeChunks 排序 + 重叠合并）；仅重叠区间等异常时退化线性全扫，结果与原始「首个匹配」完全一致。
       ② 句切换帧只操作 prev / active 两行（classList + 一次 getBoundingClientRect），不再全量遍历 _rowCache。 */
    _applyHighlight(t) {
      const caps = this.captions;
      let activeIdx = -1;
      const len = caps.length;
      if (len > 0) {
        let lo = 0, hi = len - 1;
        while (lo <= hi) {
          const mid = (lo + hi) >> 1;
          const c = caps[mid];
          if (t < c.start - 0.05) hi = mid - 1;
          else if (t > c.end + 0.05) lo = mid + 1;
          else { activeIdx = mid; break; }
        }
        if (activeIdx < 0) {
          for (let i = 0; i < len; i++) {
            if (t >= caps[i].start - 0.05 && t <= caps[i].end + 0.05) { activeIdx = i; break; }
          }
        }
      }
      const _dur = (this.video && this.video.duration) || 0;
      showPlaybackCaption(activeIdx >= 0 ? caps[activeIdx].text : null, activeIdx, t, _dur);
      if (activeIdx === this._lastActive) return;
      this._lastActive = activeIdx;
      const rows = this._rowCache || [];
      const activeRow = activeIdx >= 0 && rows[activeIdx] ? rows[activeIdx] : null;
      const prev = this._lastActiveRow;
      if (prev && prev !== activeRow) {
        prev.classList.remove("active");
        prev.classList.remove("fade-out");
        void prev.offsetWidth;
        prev.classList.add("fade-out");
        clearTimeout(prev._fadeT);
        prev._fadeT = setTimeout(() => { prev.classList.remove("fade-out"); }, 900);
      }
      if (activeRow) {
        activeRow.classList.add("active");
        const cr = activeRow.getBoundingClientRect();
        const pr = this.el.list.getBoundingClientRect();
        if (cr.top < pr.top + 4 || cr.bottom > pr.bottom - 4) {
          activeRow.scrollIntoView({ block: "nearest" });
        }
      }
      this._lastActiveRow = activeRow;
    }

    triggerAudioDownload() {
      if (!this.audioBlob) return;
      const url = URL.createObjectURL(this.audioBlob);
      const a = document.createElement("a");
      a.href = url;
      a.download = ((this.el.title.textContent || "bilibili") + "").replace(/[\\/:*?"<>|]/g, "_") + ".m4a";
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 8000);
    }

    triggerStreamDownload(blob, filename) {
      if (!blob) return;
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 8000);
    }

    /* ====== 注入音频弹窗样式到主文档（仅一次） ====== */
    injectDialogStyles() {
      if (document.getElementById("lc-audio-dl-style")) return;
      const s = document.createElement("style");
      s.id = "lc-audio-dl-style";
      s.textContent = `
        .lcp-mask {
          position: fixed; inset: 0; z-index: 999999;
          background: rgba(0,0,0,0.55); backdrop-filter: blur(2px);
          display: flex; align-items: center; justify-content: center;
          opacity: 0; transition: opacity .2s;
        }
        .lcp-mask.show { opacity: 1; }
        .lcp-modal {
          width: 400px; max-width: 92vw; max-height: 86vh; overflow-y: auto;
          background: #1d1f24; color: #e7e9ee;
          border: 1px solid rgba(255,255,255,0.12); border-radius: 10px;
          box-shadow: 0 12px 40px rgba(0,0,0,0.5);
          transform: translateY(14px); transition: transform .24s cubic-bezier(0.4,0,0.2,1);
        }
        .lcp-mask.show .lcp-modal { transform: translateY(0); }
        .lcp-modal-head {
          display: flex; align-items: center; gap: 8px;
          height: 46px; padding: 0 14px; font-size: 15px; font-weight: 600;
          background: rgba(255,255,255,0.05);
          border-bottom: 1px solid rgba(255,255,255,0.08);
        }
        .lcp-modal-head .x {
          margin-left: auto; cursor: pointer; color: #99a2ad;
          font-size: 17px; line-height: 1; padding: 4px 8px; border-radius: 4px; transition: all .15s;
        }
        .lcp-modal-head .x:hover { background: rgba(255,255,255,0.1); color: #fff; }
        .lcp-modal-body { padding: 14px; }
        .lcp-field { margin-bottom: 14px; }
        .lcp-field:last-child { margin-bottom: 0; }
        .lcp-field-label { font-size: 12px; color: rgba(255,255,255,0.5); margin-bottom: 6px; }
        .lcp-modal-title {
          font-size: 13px; color: #e7e9ee; line-height: 1.5;
          max-height: 40px; overflow: hidden; text-overflow: ellipsis;
          display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical;
        }
        .lcp-tracks { display: flex; flex-direction: column; gap: 6px; }
        .lcp-track {
          display: flex; align-items: center; gap: 9px; padding: 8px 10px;
          border: 1px solid rgba(255,255,255,0.1); border-radius: 6px;
          cursor: pointer; transition: all .15s; font-size: 13px;
        }
        .lcp-track:hover { background: rgba(255,255,255,0.05); }
        .lcp-track.sel { border-color: #5b5bd6; background: rgba(91,91,214,0.15); }
        .lcp-track .radio {
          width: 14px; height: 14px; border-radius: 50%;
          border: 2px solid rgba(255,255,255,0.3); flex: none; transition: all .15s;
        }
        .lcp-track.sel .radio { border-color: #5b5bd6; background: #5b5bd6; box-shadow: inset 0 0 0 2px #1d1f24; }
        .lcp-track .name { flex: 1; }
        .lcp-track .badge { font-size: 11px; color: rgba(255,255,255,0.4); font-family: monospace; }
        .lcp-prog-field { margin-top: 4px; }
        .lcp-progress { height: 6px; background: rgba(255,255,255,0.1); border-radius: 3px; overflow: hidden; }
        .lcp-progress-bar { height: 100%; background: #5b5bd6; width: 0%; }
        .lcp-prog-text { font-size: 12px; color: rgba(255,255,255,0.55); margin-top: 5px; font-variant-numeric: tabular-nums; }
        .lcp-modal-msg { font-size: 12px; padding: 0 14px 8px; color: rgba(255,255,255,0.55); min-height: 16px; line-height: 1.5; }
        .lcp-modal-msg.err { color: #f78989; }
        .lcp-modal-foot { display: flex; justify-content: flex-end; gap: 8px; padding: 0 14px 14px; }
        .lcp-btn {
          border: none; border-radius: 6px; padding: 5px 11px; font-size: 12px; font-weight: 600;
          cursor: pointer; background: rgba(255,255,255,0.1); color: #e7e9ee; white-space: nowrap; transition: opacity .15s;
        }
        .lcp-btn:hover { opacity: .82; }
        .lcp-btn.primary { background: #5b5bd6; color: #fff; }
        .lcp-btn:disabled { opacity: .4; cursor: not-allowed; }
      `;
      document.head.appendChild(s);
    }

    closeAudioDialog() {
      if (this._audioEscHandler) {
        document.removeEventListener("keydown", this._audioEscHandler);
        this._audioEscHandler = null;
      }
      if (this._audioMask) {
        const m = this._audioMask;
        m.classList.remove("show");
        setTimeout(() => { if (m.parentNode) m.remove(); }, 240);
        this._audioMask = null;
      }
    }

    closeVideoDialog() {
      if (this._videoEscHandler) {
        document.removeEventListener("keydown", this._videoEscHandler);
        this._videoEscHandler = null;
      }
      if (this._videoMask) {
        const m = this._videoMask;
        m.classList.remove("show");
        setTimeout(() => { if (m.parentNode) m.remove(); }, 240);
        this._videoMask = null;
      }
    }

    async showAudioDialog() {
      this.closeAudioDialog();
      this.injectDialogStyles();

      /* 确保有音频流列表 */
      let tracks = this.audioItems || [];
      if (!tracks.length) {
        this.setStatus("正在获取音频信息…");
        const info = await getBiliInfo();
        if (info.ok) {
          this.audioItems = info.audio || [];
          this.videoItems = info.videos || [];
          this.curAudioItem = (this.audioItems[0]) || null;
          tracks = this.audioItems;
        }
      }
      if (!tracks.length) {
        this.setStatus("未找到音频流（可能需要登录或视频受限）", true);
        return;
      }

      const title = (this.el.title.textContent || "bilibili") + "";
      const mask = document.createElement("div");
      mask.className = "lcp-mask";
      mask.innerHTML = `
        <div class="lcp-modal">
          <div class="lcp-modal-head">
            <span>🎵 下载音频</span>
            <span class="x" data-role="close">✕</span>
          </div>
          <div class="lcp-modal-body">
            <div class="lcp-field">
              <div class="lcp-field-label">视频标题</div>
              <div class="lcp-modal-title" data-role="title"></div>
            </div>
            <div class="lcp-field">
              <div class="lcp-field-label">选择音轨（共 ${tracks.length} 条）</div>
              <div class="lcp-tracks" data-role="tracks"></div>
            </div>
            <div class="lcp-field lcp-prog-field" data-role="progField" style="display:none">
              <div class="lcp-progress"><div class="lcp-progress-bar" data-role="progBar"></div></div>
              <div class="lcp-prog-text" data-role="progText">下载中…</div>
            </div>
          </div>
          <div class="lcp-modal-msg" data-role="msg"></div>
          <div class="lcp-modal-foot">
            <button class="lcp-btn" data-role="cancel">取消</button>
            <button class="lcp-btn primary" data-role="dl" disabled>下载</button>
          </div>
        </div>`;
      document.body.appendChild(mask);
      mask.querySelector('[data-role="title"]').textContent = title;
      this._audioMask = mask;

      const tracksEl = mask.querySelector('[data-role="tracks"]');
      const dlBtn = mask.querySelector('[data-role="dl"]');
      const msgEl = mask.querySelector('[data-role="msg"]');
      const progField = mask.querySelector('[data-role="progField"]');
      const progBar = mask.querySelector('[data-role="progBar"]');
      const progText = mask.querySelector('[data-role="progText"]');
      let selectedIdx = 0;

      if (this.audioBlob) {
        msgEl.textContent = "已缓存 " + (this.audioBlob.size / 1048576).toFixed(1) + " MB，点击下载直接保存";
      }

      tracks.forEach((t, i) => {
        const el = document.createElement("div");
        el.className = "lcp-track" + (i === 0 ? " sel" : "");
        const radio = document.createElement("span");
        radio.className = "radio";
        const name = document.createElement("span");
        name.className = "name";
        name.textContent = t.label || ("音轨 " + (i + 1));
        const badge = document.createElement("span");
        badge.className = "badge";
        badge.textContent = t.codecs || "";
        el.appendChild(radio);
        el.appendChild(name);
        el.appendChild(badge);
        el.addEventListener("click", () => {
          tracksEl.querySelectorAll(".lcp-track").forEach((r) => r.classList.remove("sel"));
          el.classList.add("sel");
          selectedIdx = i;
        });
        tracksEl.appendChild(el);
      });
      dlBtn.disabled = false;

      dlBtn.addEventListener("click", async () => {
        const item = tracks[selectedIdx];
        if (!item) return;
        /* 主路径：content 页面内 fetch（带 Cookie 绕 403）+ 浏览器原生下载；回退：流代理拉 Blob。 */
        dlBtn.disabled = true;
        progField.style.display = "";
        progBar.style.width = "0%";
        progText.textContent = "下载中…";
        msgEl.textContent = "";
        msgEl.className = "lcp-modal-msg";

        this.curAudioItem = item;
        const audioName = ((this.el.title.textContent || "bilibili") + "").replace(/[\\/:*?"<>|]/g, "_") + ".m4a";
        const dlHeaders = { Referer: "https://www.bilibili.com/", "User-Agent": navigator.userAgent, "Accept": "*/*" };
        const onProg = (received, total) => {
          if (total > 0) {
            const pct = Math.min(100, Math.round((received / total) * 100));
            progBar.style.width = pct + "%";
            progText.textContent = pct + "% · " + (received / 1048576).toFixed(1) + " / " + (total / 1048576).toFixed(1) + " MB";
          } else {
            progText.textContent = "下载中… " + (received / 1048576).toFixed(1) + " MB";
          }
        };
        /* 主路径：经 background 原生下载（快、落盘、不占内存）；回退：流代理拉 Blob（缓存音频） */
        const urls = [item.url].concat(item.backup || []).filter(Boolean);
        let lastErr = null;
        let saved = false;
        for (const u of urls) {
          /* 主路径：content 页面内 fetch + 浏览器原生下载（恢复最初"下载很快"路径） */
          try {
            const r = await downloadViaPage(u, audioName, onProg, "audio/mp4");
            if (r && r.ok) { this.audioBlob = r.blob; saved = true; break; }
            lastErr = new Error((r && r.error) || "页面内下载失败");
          } catch (e) { lastErr = e; }
          /* 回退：扩展上下文流代理拉 Blob（兜底缓存音频） */
          try {
            const r = await proxyFetchBinary(u, dlHeaders, onProg);
            if (r && r.ok) {
              const blob = new Blob([r.buf], { type: "audio/mp4" });
              this.audioBlob = blob;
              try { await saveBlobAsFile(blob, audioName); saved = true; break; }
              catch (e) { lastErr = e; }
            }
          } catch (e) { lastErr = e; }
        }
        if (!saved) {
          progField.style.display = "none";
          msgEl.textContent = "下载失败：" + ((lastErr && lastErr.message) || lastErr || "未知错误");
          msgEl.className = "lcp-modal-msg err";
          dlBtn.disabled = false;
          return;
        }
        progBar.style.width = "100%";
        progText.textContent = "已在浏览器下载管理器开始（" + audioName + "）";
        this.setStatus("已开始下载音频：" + audioName);
        setTimeout(() => this.closeAudioDialog(), 900);
      });

      const close = () => this.closeAudioDialog();
      mask.querySelector('[data-role="close"]').addEventListener("click", close);
      mask.querySelector('[data-role="cancel"]').addEventListener("click", close);
      mask.addEventListener("click", (e) => { if (e.target === mask) close(); });
      this._audioEscHandler = (e) => { if (e.key === "Escape") close(); };
      document.addEventListener("keydown", this._audioEscHandler);

      requestAnimationFrame(() => mask.classList.add("show"));
    }

    async showVideoDialog() {
      this.closeVideoDialog();
      this.injectDialogStyles();

      /* 确保有视频流列表（学 live-caption-new：wbi/v2 失败或拿不到流时，走 playurl fnval=16 兜底） */
      let videos = this.videoItems || [];
      if (!videos.length) {
        this.setStatus("正在获取视频信息…");
        let info = await getBiliInfo();
        if (!(info && info.ok)) {
          info = await fetchPlayurlVideos();
          if (info) info.ok = true;
        } else if (!(info.videos || []).length) {
          const pu = await fetchPlayurlVideos();
          if (pu) { info.videos = pu.videos; info.audio = pu.audio; }
        }
        if (info && info.ok) {
          this.videoItems = info.videos || [];
          this.audioItems = info.audio || this.audioItems;
          videos = this.videoItems;
        }
      }
      if (!videos.length) {
        console.warn("[BiliCC] 下载视频：未找到视频流", {
          infoOk: !!(info && info.ok),
          hasVideos: !!(info && info.videos && info.videos.length),
          hasAudio: !!(info && info.audio && info.audio.length),
          reason: (info && info.reason) || "未知"
        });
        this.setStatus("未找到视频流（可能需要登录或视频受限）", true);
        return;
      }

      const title = (this.el.title.textContent || "bilibili") + "";
      const safeTitle = title.replace(/[\\/:*?"<>|]/g, "_");
      const mask = document.createElement("div");
      mask.className = "lcp-mask";
      mask.innerHTML = `
        <div class="lcp-modal">
          <div class="lcp-modal-head">
            <span>🎬 下载视频</span>
            <span class="x" data-role="close">✕</span>
          </div>
          <div class="lcp-modal-body">
            <div class="lcp-field">
              <div class="lcp-field-label">视频标题</div>
              <div class="lcp-modal-title" data-role="title"></div>
            </div>
            <div class="lcp-field">
              <div class="lcp-field-label">选择画质（共 ${videos.length} 种）</div>
              <div class="lcp-tracks" data-role="tracks"></div>
            </div>
            <div class="lcp-field lcp-prog-field" data-role="progField" style="display:none">
              <div class="lcp-progress"><div class="lcp-progress-bar" data-role="progBar"></div></div>
              <div class="lcp-prog-text" data-role="progText">下载中…</div>
            </div>
          </div>
          <div class="lcp-modal-msg" data-role="msg"></div>
          <div class="lcp-modal-foot">
            <button class="lcp-btn" data-role="cancel">取消</button>
            <button class="lcp-btn primary" data-role="dl-merge">📥 合并下载 MP4</button>
            <button class="lcp-btn blue" data-role="dl" disabled>下载</button>
          </div>`;
      document.body.appendChild(mask);
      mask.querySelector('[data-role="title"]').textContent = title;
      this._videoMask = mask;

      const tracksEl = mask.querySelector('[data-role="tracks"]');
      const dlBtn = mask.querySelector('[data-role="dl"]');
      const mergeBtn = mask.querySelector('[data-role="dl-merge"]');
      const msgEl = mask.querySelector('[data-role="msg"]');
      const progField = mask.querySelector('[data-role="progField"]');
      const progBar = mask.querySelector('[data-role="progBar"]');
      const progText = mask.querySelector('[data-role="progText"]');
      let selectedIdx = 0;
      const isMerged = (t) => /合并流/.test(t.label || "");
      const mb = (n) => (n / 1048576).toFixed(1);
      const dlHeaders = { Referer: "https://www.bilibili.com/", "User-Agent": navigator.userAgent, "Accept": "*/*" };

      /* 下载单个流：主路径 content 页面内 fetch + 浏览器原生下载（恢复最初"下载很快"路径）；回退扩展代理拉 Blob */
      async function downloadOne(item, filename, label, progFn) {
        const urls = [item.url].concat(item.backup || []).filter(Boolean);
        let lastErr = null;
        for (const u of urls) {
          /* 主路径：content 页面内 fetch（带 Cookie 绕 403）+ <a download> 原生落盘 */
          try {
            const r = await downloadViaPage(u, filename, progFn, filename.endsWith(".m4a") ? "audio/mp4" : "video/mp4");
            if (r && r.ok) return { ok: true, blob: r.blob, lastErr: null };
            lastErr = (r && r.error) || lastErr;
          } catch (e) { lastErr = e; }
          /* 回退：扩展上下文流代理拉 Blob（仅兜底） */
          try {
            const r = await proxyFetchBinary(u, dlHeaders, progFn, 600000);
            if (r && r.ok) {
              const blob = new Blob([r.buf], { type: filename.endsWith(".m4a") ? "audio/mp4" : "video/mp4" });
              try { await saveBlobAsFile(blob, filename); return { ok: true, blob, lastErr: null }; }
              catch (e) { lastErr = e; }
            }
          } catch (e) { lastErr = e; }
        }
        return { ok: false, blob: null, lastErr };
      }

      videos.forEach((t, i) => {
        const el = document.createElement("div");
        el.className = "lcp-track" + (i === selectedIdx ? " sel" : "");
        const radio = document.createElement("span");
        radio.className = "radio";
        const name = document.createElement("span");
        name.className = "name";
        name.textContent = t.label || ("画质 " + (i + 1));
        const badge = document.createElement("span");
        badge.className = "badge";
        badge.textContent = t.codecs || "";
        el.appendChild(radio);
        el.appendChild(name);
        el.appendChild(badge);
        el.addEventListener("click", () => {
          tracksEl.querySelectorAll(".lcp-track").forEach((r) => r.classList.remove("sel"));
          el.classList.add("sel");
          selectedIdx = i;
          msgEl.textContent = "";
          msgEl.className = "lcp-modal-msg";
        });
        tracksEl.appendChild(el);
      });
      dlBtn.disabled = false;

      dlBtn.addEventListener("click", async () => {
        const videoItem = videos[selectedIdx];
        if (!videoItem) return;
        dlBtn.disabled = true; mergeBtn.disabled = true;
        progField.style.display = "";
        progBar.style.width = "0%";
        progText.textContent = "准备下载…";
        msgEl.textContent = "";
        msgEl.className = "lcp-modal-msg";

        const vLabel = (videoItem.label || "").replace(/[^\w\u4e00-\u9fa5]+/g, "");
        const safeVideoName = safeTitle + (vLabel ? "_" + vLabel : "") + "_video.mp4";
        const safeAudioName = safeTitle + "_audio.m4a";

        /* 下载视频流 + 音轨（分离保存，原逻辑） */
        const onVideoProg = (received, total) => {
          if (total > 0) {
            const pct = Math.min(100, Math.round((received / total) * 100));
            progBar.style.width = (pct / 2) + "%";
            progText.textContent = "视频流 " + pct + "% · " + mb(received) + " / " + mb(total) + " MB";
          } else {
            progText.textContent = "视频流 " + mb(received) + " MB";
          }
        };
        const vRes = await downloadOne(videoItem, safeVideoName, "视频流", onVideoProg);
        if (!vRes.ok) {
          progField.style.display = "none";
          msgEl.textContent = "视频流下载失败：" + ((vRes.lastErr && vRes.lastErr.message) || vRes.lastErr || "未知");
          msgEl.className = "lcp-modal-msg err";
          dlBtn.disabled = false;
          return;
        }
        progBar.style.width = "50%";

        /* 2) 音轨（取最高音质）；若所选视频本身就是合并流（已含音轨）则跳过 */
        const audioItem = (this.audioItems && this.audioItems[0]) || null;
        if (audioItem && !isMerged(videoItem)) {
          progText.textContent = "下载音轨…";
          const onAudioProg = (received, total) => {
            if (total > 0) {
              const pct = Math.min(100, Math.round((received / total) * 100));
              progBar.style.width = (50 + pct / 2) + "%";
              progText.textContent = "音轨 " + pct + "% · " + mb(received) + " / " + mb(total) + " MB";
            } else {
              progText.textContent = "音轨 " + mb(received) + " MB";
            }
          };
          const aRes = await downloadOne(audioItem, safeAudioName, "音轨", onAudioProg);
          if (aRes.ok) {
            if (aRes.blob) this.audioBlob = aRes.blob; /* 缓存供后续"纠正识别"复用 */
            progBar.style.width = "100%";
            progText.textContent = "完成 · 视频 " + safeVideoName + " + 音轨 " + safeAudioName;
          } else {
            progBar.style.width = "100%";
            progText.textContent = "视频已完成，音轨下载失败：" + ((aRes.lastErr && aRes.lastErr.message) || aRes.lastErr || "未知");
            msgEl.textContent = "音轨下载失败：" + ((aRes.lastErr && aRes.lastErr.message) || aRes.lastErr || "未知") + "（仅保存了视频流）";
            msgEl.className = "lcp-modal-msg err";
          }
        } else {
          progBar.style.width = "100%";
          progText.textContent = isMerged(videoItem)
            ? "完成 · 已保存（所选为合并流，本身含音轨）"
            : "完成 · 视频已保存（无可用音轨）";
        }

        this.setStatus("已开始下载视频 + 音轨（浏览器下载管理器查看）");
        setTimeout(() => this.closeVideoDialog(), 1400);
      });

      /* ===== 「合并下载 MP4」按钮：产出单个带音轨 MP4 ===== */
      mergeBtn.addEventListener("click", async () => {
        const videoItem = videos[selectedIdx];
        if (!videoItem) return;
        mergeBtn.disabled = true; dlBtn.disabled = true;
        progField.style.display = "";
        progBar.style.width = "0%";
        progText.textContent = "准备合并下载…";
        msgEl.textContent = "";
        msgEl.className = "lcp-modal-msg";

        const outName = safeTitle + ".mp4";

        /* 策略 1：现成合并流（durl/FLV）直接下 */
        if (isMerged(videoItem)) {
          const r = await downloadOne(videoItem, outName, "合并视频", (rec, tot) => {
            if (tot > 0) { progBar.style.width = Math.min(100, Math.round(rec/tot*100)) + "%"; progText.textContent = "合并视频 " + Math.round(rec/tot*100) + "%"; }
            else progText.textContent = "合并视频 " + mb(rec) + " MB";
          });
          if (r.ok) {
            progBar.style.width = "100%"; progText.textContent = "完成 · " + outName + "（含音轨）";
            if (r.blob) this.audioBlob = r.blob;
            this.setStatus("已保存 " + outName);
            setTimeout(() => this.closeVideoDialog(), 1400); return;
          }
        }

        /* 策略 2：DASH 分离流 → 浏览器内合成 MP4 */
        const audioItem = (this.audioItems && this.audioItems[0]) || null;
        if (!audioItem) {
          progField.style.display = "none";
          msgEl.textContent = "无音轨可用，无法合成带声音视频（可改用「下载」按钮分离保存）";
          msgEl.className = "lcp-modal-msg err";
          mergeBtn.disabled = false; dlBtn.disabled = false; return;
        }

        progText.textContent = "下载视频流…";
        let vBlob = null, aBlob = null;
        const vUrls = [videoItem.url].concat(videoItem.backup || []).filter(Boolean);
        for (const u of vUrls) {
          try {
            const rv = await fetchStreamInPage(fixUrl(u), (rec, tot) => {
              if (tot > 0) { progBar.style.width = Math.min(100, Math.round(rec/tot*100)/2) + "%"; progText.textContent = "视频 " + Math.round(rec/tot*100) + "%"; }
              else progText.textContent = "视频 " + mb(rec) + " MB";
            });
            if (rv && rv.ok) { vBlob = new Blob([rv.buf], { type: "video/mp4" }); break; }
          } catch (e) {}
        }
        if (!vBlob) {
          progField.style.display = "none";
          msgEl.textContent = "视频流下载失败"; msgEl.className = "lcp-modal-msg err";
          mergeBtn.disabled = false; dlBtn.disabled = false; return;
        }

        progBar.style.width = "50%"; progText.textContent = "下载音轨…";
        const aUrls = [audioItem.url].concat(audioItem.backup || []).filter(Boolean);
        for (const u of aUrls) {
          try {
            const ra = await fetchStreamInPage(fixUrl(u), (rec, tot) => {
              if (tot > 0) { progBar.style.width = (50 + Math.min(50, Math.round(rec/tot*100)/2)) + "%"; progText.textContent = "音轨 " + Math.round(rec/tot*100) + "%"; }
              else progText.textContent = "音轨 " + mb(rec) + " MB";
            });
            if (ra && ra.ok) { aBlob = new Blob([ra.buf], { type: "audio/mp4" }); break; }
          } catch (e) {}
        }
        if (!aBlob) {
          progField.style.display = "none";
          msgEl.textContent = "音轨下载失败"; msgEl.className = "lcp-modal-msg err";
          mergeBtn.disabled = false; dlBtn.disabled = false; return;
        }

        progBar.style.width = "70%"; progText.textContent = "正在合成 MP4（请稍候）…";
        try {
          const merged = await _muxBlobsToMp4(vBlob, aBlob, (pct) => {
            progBar.style.width = (70 + pct * 0.3) + "%";
            progText.textContent = "合成中 " + Math.round(pct) + "%";
          });
          progBar.style.width = "100%";
          try {
            const ext = (merged.type && merged.type.indexOf("webm") >= 0) ? ".webm" : ".mp4";
            const realName = ext === ".webm" ? safeTitle + ".webm" : outName;
            await saveBlobAsFile(merged, realName);
            progText.textContent = "完成 · " + realName;
            this.setStatus("已保存 " + realName);
            this.audioBlob = aBlob;
            setTimeout(() => this.closeVideoDialog(), 1200);
          } catch (e) {
            msgEl.textContent = "文件保存失败（可能被浏览器拦截），请检查下载目录"; msgEl.className = "lcp-modal-msg err";
            mergeBtn.disabled = false; dlBtn.disabled = false;
          }
        } catch (err) {
          progField.style.display = "none";
          msgEl.textContent = "合成失败：" + (err && err.message ? err.message : err); msgEl.className = "lcp-modal-msg err";
          mergeBtn.disabled = false; dlBtn.disabled = false;
        }
      });

      const close = () => this.closeVideoDialog();
      mask.querySelector('[data-role="close"]').addEventListener("click", close);
      mask.querySelector('[data-role="cancel"]').addEventListener("click", close);
      mask.addEventListener("click", (e) => { if (e.target === mask) close(); });
      this._videoEscHandler = (e) => { if (e.key === "Escape") close(); };
      document.addEventListener("keydown", this._videoEscHandler);

      requestAnimationFrame(() => mask.classList.add("show"));
    }

    /* 通过 Offscreen Document 跑推理：content 只传 URL 字符串（JSON 安全），
       offscreen 自己走 background lc-stream-proxy 分块下载音频 → 省内存拷贝 + 跨上下文传二进制不丢失。
       无响应自动降级：5s 内 offscreen 无任何回传（连 status 都没有）→ reject，让上层回退本地转写，
       避免 offscreen 文档异常时死等（"之前能用现在不行"的根因防护）。 */
    transcribeViaOffscreen(urls, headers, onSeg, settings) {
      const self = this;
      return new Promise((resolve, reject) => {
        const reqId = "t" + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
        self._aiReqId = reqId; /* 取消按钮用：通知 offscreen 停止当前请求 */
        let settled = false;
        let gotAny = false; /* 是否收到过任何 offscreen 回传（status/segment/done/error） */
        const done = (fn, v) => { if (!settled) { settled = true; clearTimeout(timer); clearTimeout(noRespTimer); clearTimeout(segTimer); chrome.runtime.onMessage.removeListener(listener); fn(v); } };
        /* 总超时改为「无进展看门狗」：offscreen 单段预算封顶 30min，故连续 35 分钟无任何回传才判死；
           长视频（如 21min@RTF1.5≈31min）正常推进不会被误杀——每次 status/segment 都重置本计时器（见 listener 内 armStuck）。 */
        let timer = setTimeout(onStuck, 35 * 60 * 1000);
        function onStuck() {
          if (!settled) { settled = true; clearTimeout(noRespTimer); clearTimeout(segTimer); chrome.runtime.onMessage.removeListener(listener); self._transcribing = false; self.setProgress(null); reject(new Error("转写超时（推理进程超过 35 分钟无进展），请重试")); }
        }
        function armStuck() { clearTimeout(timer); timer = setTimeout(onStuck, 35 * 60 * 1000); }
        /* 无响应降级：8s 内 offscreen 一句都没回 → 视为 offscreen 不可用，回退本地 */
        const noRespTimer = setTimeout(() => {
          if (!settled && !gotAny) {
            settled = true; clearTimeout(timer); clearTimeout(segTimer); chrome.runtime.onMessage.removeListener(listener); self._transcribing = false; self.setProgress(null);
            reject(new Error("offscreen 未就绪（5s 无回传），自动回退本地转写（可能较慢但能用）"));
          }
        }, 5000);
        /* 10 秒无字幕检测（用户验收规则）：推理开始（识别中/解码）后 10 秒内
           没有任何字幕内容产出 → 判定识别引擎异常，直接报错。
           模型下载阶段不计时（下载进度 status 不含识别中/解码）；出第一条字幕即解除。 */
        let segTimer = null;
        const armSegTimer = (ms) => {
          if (segTimer) return;
          segTimer = setTimeout(() => {
            segTimer = null;
            if (!settled) {
              settled = true; clearTimeout(timer); clearTimeout(noRespTimer); chrome.runtime.onMessage.removeListener(listener); self._transcribing = false; self.setProgress(null);
              reject(new Error("长时间未产出任何字幕（识别引擎异常）。请重试，或改用「🎧 上传音频」本地文件"));
            }
          }, ms || 10000);
        };
        const clearSegTimer = () => { if (segTimer) { clearTimeout(segTimer); segTimer = null; } };
        const listener = (msg) => {
          if (!msg || typeof msg !== "object") return;
          /* reqId 隔离：只处理自己请求的回传，其他标签/面板的广播消息一律忽略（防串台） */
          if (msg.reqId !== undefined && msg.reqId !== reqId) return;
          pokeEstProgress();  /* 心跳：收到任何 offscreen 消息 → 推理进程还活着 */
          armStuck();         /* 无进展看门狗：每次回传重置 35min 静默计时（长视频正常推进不被误杀） */
          if (msg.type === "transcribe-status") {
            gotAny = true;
            self.setStatus(msg.text, msg.isErr);
            if (msg.isErr) { self._transcribing = false; self.setProgress(null); }
            else if (msg.pct == null) { self.setProgressIndeterminate(); }
            else { self.setProgress(msg.pct); }
            if (msg.isErr) { const dg = fmtDiag(msg.diag); if (dg) console.warn("[BiliCC] 转写诊断链:", msg.diag); done(reject, new Error((msg.text || "转写失败") + (dg ? " ｜诊断：" + dg : ""))); }
            /* 推理阶段开始 → 启动无字幕检测：正常 60s；整段兜底（长视频无分段，推理可能数分钟）放宽到 10 分钟 */
            if (!msg.isErr && /识别中|解码|识别引擎就绪/.test(msg.text || "")) armSegTimer(/整段/.test(msg.text) ? 600000 : 60000);
          }
          else if (msg.type === "transcribe-segment") {
            gotAny = true;
            if ((msg.chunks || []).length) { clearSegTimer(); if ((msg.total || 0) > 1) armSegTimer(180000); } /* 逐段模式每段完成重臂 3 分钟：段间卡死也有守卫（旧逻辑出字幕即永久清除=盲区）；整段模式 segment=完成，等 done 无需重臂 */
            /* R301：每段实时写校准——EMA 速率（音频秒/推理秒），取消/失败也不丢；权重低（0.05）防单段抖动 */
            if (msg.rate != null && isFinite(msg.rate) && msg.rate > 0.05) {
              _learnRtf(_execSettingsForCalib(self._aiSettings, msg.duration), msg.rate, 0.05);
            }
            if (onSeg) onSeg(msg.chunks || [], msg.done || 0, msg.total || 0);
          }
          else if (msg.type === "transcribe-done") { if (msg.rtf != null) _learnRtf(_execSettingsForCalib(self._aiSettings, msg.duration), msg.rtf); if (self._flow) { try { self._flow.mark("infer-segments", "end"); self._flowInferStarted = false; } catch (e2) {} } finishTranscribeHud(msg.duration); done(resolve, { chunks: msg.chunks || [] }); self._transcribing = false; self.setProgress(null); }
          else if (msg.type === "transcribe-error") { try { self._logEvt("error", { message: msg.message || null, diag: msg.diag || null }); } catch (e) {} const dg = fmtDiag(msg.diag); if (dg) console.warn("[BiliCC] 转写诊断链:", msg.diag); done(reject, new Error((msg.message || "offscreen 推理失败") + (dg ? " ｜诊断：" + dg : ""))); self._transcribing = false; self.setProgress(null); }
        };
        chrome.runtime.onMessage.addListener(listener);
        try {
          /* reqId：本请求唯一 ID，offscreen 回传同 ID，杜绝多面板/多标签广播串台 */
          chrome.runtime.sendMessage({ type: "transcribe", reqId, urls: urls || [], headers: headers || null, settings: settings || null });
        } catch (e) {
          done(reject, new Error("无法发送音频地址到推理进程：" + (e && e.message || e)));
        }
      });
    }

    /* 转写进度条：pct=undefined 隐藏，100 表示完成。
       记录 _realPct（真实分段进度下限，估计进度不会低于它）与 _progFinal（终态标记，触发估计进度自停）。 */
    setProgress(pct) {
      try { if (this._transcribing) this._onFlowActivity(); } catch (e) {}
      if (!this.el || !this.el.progress || !this.el.bar) return;
      /* 记日志：进度按整数百分比去重，null（不确定进度）单独记一次 */
      try {
        const key = (pct == null) ? "indet" : Math.round(pct);
        if (key !== this._lastLogPct) { this._lastLogPct = key; this._logEvt("progress", { pct: (pct == null ? null : Math.round(pct)) }); }
      } catch (e) {}
      /* 收到 null 即无条件隐藏进度条（终态/取消/导出都走这里直接关，不再判断 _transcribing，
         避免「完成/导出后进度条还在跳/转 indeterminate 动画」）。 */
      if (pct == null) {
        this._progFinal = true;
        stopEstProgress();  /* 任何终态（完成/出错/取消/导出）立即停 rAF，不再闪一帧 */
        this.el.progress.style.display = "none";
        this.el.progress.classList.remove("indeterminate", "working");
        return;
      }
      if (pct >= 100) {
        /* 收到 100% 即视为「结束」：无条件定格完成态并立即停估计进度，
           不依赖 offscreen 的 done 信号（done 可能因后处理延迟到达），
           避免「字幕都已出、进度条却还在心跳闪、假装在跑进度」。 */
        this._progFinal = true;
        stopEstProgress();  /* 立即取消 rAF，进度条不再跳动 */
        this.el.progress.classList.remove("indeterminate", "working");  /* 去心跳/流动动画 */
        this.el.progress.style.display = "";
        this.el.bar.style.width = "100%";
        setTimeout(() => { this.el.progress.style.display = "none"; }, 1500);
        return;
      }
      this._realPct = Math.max(this._realPct || 0, pct); /* 抬高真实下限 */
      this.el.progress.classList.remove("indeterminate");
      this.el.progress.style.display = "";
      /* 最小 3% 宽：推理第 1 段 covered=0 时进度条仍可见（之前 0% 隐形，用户以为没有进度条） */
      this.el.bar.style.width = Math.max(3, Math.min(100, pct)) + "%";
      /* 推理进行中（0~99%）持续呼吸动画 + 平滑过渡：分段之间不会像"死掉"，看起来一直在推进 */
      this.el.progress.classList.toggle("working", pct >= 0 && pct < 100);
    }
    /* 实时用时秒表：转写进行中每 1s 重渲状态行（仅追加「用时:Xs」），不依赖 offscreen 推送。
       _transcribing 翻 false 时自行停止，覆盖所有完成/取消/出错路径，无需各处手动清。 */
    _startLiveTicker() {
      this._stopLiveTicker();
      this._liveTicker = setInterval(() => {
        if (!this._transcribing) { this._stopLiveTicker(); return; }
        const el = this.el && this.el.status;
        if (el && this._statusBase != null && !/本次识别共用时/.test(this._statusBase)) {
          const _base = this._statusBase.replace(/ · 用时:\d+s$/, "");
          el.textContent = _base + transcribeLiveElapsed();
        }
      }, 1000);
    }
    _stopLiveTicker() {
      if (this._liveTicker) { clearInterval(this._liveTicker); this._liveTicker = null; }
    }
    /* 不确定阶段（解码/引擎加载等）：显示流动动画条，让用户知道"还在跑"而不是没反应。
       但估计进度已接管时（_estActive）不切回流动条，避免与数字进度条来回抖动。 */
    setProgressIndeterminate() {
      if (!this.el || !this.el.progress) return;
      if (this._estActive) return;
      this.el.progress.classList.add("indeterminate");
      this.el.progress.style.display = "";
    }

    /* AI 设置面板：打开前强制读磁盘最新配置（用户可能在其他标签页/上次会话改过设置——
       内存缓存会过期，读旧值会让面板显示"没改过"，且转写也用旧值。R281 修）。 */
    async toggleAISettings() {
      this._aiSettings = await loadAISettings();
      /* R297d：getter 取时长——换视频时 this.video.duration 会变，闭包快照会过期；改 getter 让 refreshEst 每次拿最新。
         修复：无 CC/章节的视频 this.video 恒为 null → 预计总时长永远占位；改走 getVideoDuration() 兜底直查播放器。 */
      const _videoDurGetter = () => this.getVideoDuration();
      openAISettingsModal(this.shadow, this._aiSettings, () => this.transcribeAudio(), () => this.transcribeOnline(), _videoDurGetter);
    }

    /* 上传本地音频文件（M4A/MP3/WAV 等）离线转写：不依赖网页视频/音轨，不影响网页播放 */
    async transcribeAudioFromFile(file, safeMode) {
      const MAX = 60 * 1024 * 1024; /* 60MB 上限（分块传输后无单条消息限制问题，纯保护解码内存） */
      if (file.size > MAX) { this.setStatus("音频文件过大（>60MB），请改用较短音频", true); return; }
      /* 若已有转写在进行中，先取消旧任务再开始新的（用户点 🎧 即意图切换） */
      if (this._transcribing) {
        try { chrome.runtime.sendMessage({ type: "transcribe-cancel", reqId: this._aiReqId || null }); } catch (err) {}
        this._transcribing = false;
        this._aiFinalized = true;
        const btn = this.q('[data-act="transcribe"]');
        const cancelBtn = this.q('[data-act="cancel-ai"]');
        if (btn) btn.disabled = false;
        if (cancelBtn) cancelBtn.style.display = "none";
        this.setStatus("已取消上次转写，开始上传新音频…");
      }
      this._transcribing = true;
      this._aiFinalized = false;
      this._aiRunId = (this._aiRunId || 0) + 1; /* 新一次转写：令旧的流式增量回调失效 */
      const _myRun = this._aiRunId;             /* F3 自愈：用于忽略被重启取代的旧 run 迟到 reject（防级联回退） */
      /* F3 看门狗自愈：用户发起的转写复位自愈计数；记录重入闭包（卡死时自动以单线程安全模式重启本文件） */
      if (!safeMode) this._flowRecoverCount = 0;
      this._aiSafeMode = !!safeMode;
      this._transcribeReentry = () => this.transcribeAudioFromFile(file, true);
      /* 修复：此前 transcribeAudio 漏了重置流式渲染游标与列表（transcribeLive / transcribeAudioFromFile 都有）。
         若不重置，上一次转写或已加载的 B 站 CC 字幕留下的非 0 _rowCount 会让 _appendCaptions
         命中 `norm.length < _rowCount` 早返回 → 新字幕永不渲染（面板空 / 残留旧字幕）。
         仅清渲染状态，不动转写质量与用户配置。 */
      this._aiCaps = [];
      this.captions = []; this.allCaptions = [];
      this._rowCount = 0;
      this._rowCache = [];
      this._capAppending = false;
      if (this._capRenderTimer) { clearTimeout(this._capRenderTimer); this._capRenderTimer = null; }
      if (this.el && this.el.list) this.el.list.innerHTML = "";
      markTranscribeStart();
      this.setDot("busy");
      this._uploadProbe = null; /* 清空上次上传残留的解码结果 */
      try {
        this._aiSettings = await loadAISettings();
        this._logSessionStart("upload"); /* 必须在 loadAISettings 之后：日志记录本次真实生效的设置（R281） */
        this.setStatus("正在读取音频文件 " + file.name + "…");
        const buf = await file.arrayBuffer();
        /* 上传场景：转写前先解码拿时长，先告诉预计总时间（失败静默跳过；用副本解码避免 detach 原 buf 影响上传）。
           用 16k 上下文解码：结果即 16k PCM，本地兜底转写可直接复用，省掉第二次整段解码。 */
        try {
          const AC = window.OfflineAudioContext || window.webkitOfflineAudioContext;
          if (AC) {
            const ac = new AC(2, 1, 16000);
            const probe = await ac.decodeAudioData(buf.slice(0));
            const _ed = probe.duration || 0;
            let _pcm = null;
            try {
              if (probe.numberOfChannels <= 1) _pcm = new Float32Array(probe.getChannelData(0));
              else {
                const l = probe.getChannelData(0), r = probe.getChannelData(1);
                _pcm = new Float32Array(l.length);
                for (let i = 0; i < l.length; i++) _pcm[i] = (l[i] + r[i]) / 2;
              }
            } catch (e) {}
            this._uploadProbe = { pcm: _pcm, duration: _ed };
            const _eest = estimateTranscribeSec(_ed, this._aiSettings);
            if (_eest != null) this.setStatus("🎤 已读取 " + file.name + "（" + fmtClock(_ed) + "）· 预计总转写约 " + fmtEst(_eest) + "，准备转写…");
            try { await ac.close(); } catch (e2) {}
          }
        } catch (e) {}
        this._aiCaps = [];
        const _useOff = await ensureOffscreen();
        console.log("[BiliCC-DIAG-path] useOffscreen=" + _useOff);
        if (_useOff) {
          /* offscreen 多线程：分块 base64 上传（每块 1MB，避免单条 80MB 大消息超限/阻塞主线程） */
          try { this.host.dataset.path = "offscreen"; } catch (e) {}
          this.setStatus("正在上传音频并转写（offscreen 多线程）…");
          const res = await this._transcribeFileChunked(buf, this._effectiveAiSettings());
          this._aiCaps = res.chunks.slice();
          this.loadCaptions(res.chunks, "本地音频转写 · " + res.chunks.length + " 条 · 随进度高亮", true);
          this._logDiag(res);
          const gapNote = this._aiGapNote(res.chunks, res.duration);
          const holeDiag = ((res.diag || []).find((d) => d.s === "空洞诊断") || {}).d || "";
          this.setStatus("本地音频转写 · " + res.chunks.length + " 条" + (gapNote || "") + (holeDiag ? "｜" + holeDiag : "") + transcribeElapsedNote());
        } else {
          /* 本地单线程兜底 */
          try { this.host.dataset.path = "main"; } catch (e) {}
          this.setStatus("offscreen 不可用，本地单线程转写（可能较慢）…");
          if (!this.transcriber) {
            this.transcriber = new WhisperTranscriber((txt, isErr, pct) => { this.setStatus(txt, isErr); this.setProgress(pct); showHud(pct, txt); });
          }
          this.transcriber.settings = this._effectiveAiSettings();
          const ready = await this.transcriber.ensureModel();
          if (!ready) { this.setStatus("转写已取消", true); return; }
          const _probe = this._uploadProbe;
          const res = await this.transcriber.transcribeBuffer(buf, null, (caps) => {
            if (caps && caps.length) { this._aiCaps.push.apply(this._aiCaps, caps); this._scheduleCaptionRender(this._aiCaps, "识别中 · 已出 " + this._aiCaps.length + " 条", this._aiRunId); }
          }, (_probe && _probe.pcm && _probe.pcm.length >= 8000) ? _probe : null);
          this._uploadProbe = null;
          finishTranscribeHud(res.duration);
          if (!res.chunks.length) {
            /* 空结果诊断：区分"音频静音" vs "模型判无语音" vs "有输出但被过滤"，让用户知道根因 */
            const dur = (res.duration != null && isFinite(res.duration) && res.duration > 0.5) ? Math.round(res.duration) + " 秒" : "异常（音频可能未正确解码）";
            const diag = res.diag || [];
            const totalSeg = diag.length;
            const emptyModelSeg = diag.filter((d) => d.raw === 0 || d.failed).length;
            const filteredSeg = diag.filter((d) => d.raw > 0 && d.kept === 0).length;
            let hint = "";
            if (totalSeg > 0) {
              if (emptyModelSeg === totalSeg) hint = "（模型全部返回空——可能无人声/纯音乐，或语言与音频不匹配）";
              else if (filteredSeg > 0) hint = "（模型有输出但被过滤 " + filteredSeg + " 段——可换 small 模型或放宽识别设置）";
            }
            const en = res.energy != null ? res.energy : null;
            const enHint = (en != null)
              ? (en < 0.005 ? "（⚠️ 音频能量≈0，近乎静音——文件可能无音轨，请换音频）" : "（音频有信号但模型判无语音——可换 small 模型或确认语言为中文）")
              : "";
            this.setStatus("识别结果为空（音频已解码 " + dur + "）" + hint + enHint, true);
            this.setDot("err");
            return;
          }
          this._aiCaps = res.chunks.slice();
          this.loadCaptions(res.chunks, "本地音频转写 · " + res.chunks.length + " 条", true);
          this._logDiag(res);
          const gapNote = this._aiGapNote(res.chunks, res.duration);
          const holeDiag = ((res.diag || []).find((d) => d.s === "空洞诊断") || {}).d || "";
          this.setStatus("本地音频转写 · " + res.chunks.length + " 条" + (gapNote || "") + (holeDiag ? "｜" + holeDiag : "") + transcribeElapsedNote());
        }
        this.setDot("on");
      } catch (e) {
        if (/cancelled/.test(e.message || "")) throw e;
        /* F3 自愈：若本次转写已被自愈重启取代（runId 已变），旧 run 的迟到 reject 直接忽略 */
        if (this._aiRunId !== _myRun) return;
        console.warn("[BiliCC] 本地音频转写失败:", e && e.message);
        this.setStatus("本地音频转写失败：" + ((e && e.message) || e), true);
        this.setDot("err");
      } finally {
        this._transcribing = false;
        this._aiFinalized = true; /* 终态已全量归一化渲染，丢弃任何晚到的流式增量回调 */
      }
    }

    /* 分块上传音频到 offscreen 转写（每块 ~1MB base64，收齐后 offscreen 开始推理） */
    _transcribeFileChunked(buf, settings, onSeg) {
      const self = this;
      return new Promise((resolve, reject) => {
        const reqId = "u" + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
        this._aiReqId = reqId; /* 取消按钮共用：上传音频转写也可取消 */
        const sender = makeUploadSender(reqId, settings); /* 级别三：port 点对点传分块，避免 sendMessage 广播 */
        let settled = false;
        const done = (fn, v) => { if (!settled) { settled = true; clearTimeout(timer); chrome.runtime.onMessage.removeListener(listener); try { sender.close(); } catch (e) {} fn(v); } };
        /* 总超时改为「无进展看门狗」：连续 35 分钟无任何回传才判死（offscreen 单段预算封顶 30min + 余量）；
           长视频正常推进（每次 status/segment 重置，见 listener 内 armStuck）不会被误杀。 */
        let timer = setTimeout(onStuck, 35 * 60 * 1000);
        function onStuck() {
          if (!settled) { settled = true; chrome.runtime.onMessage.removeListener(listener); try { sender.close(); } catch (e) {} self._transcribing = false; self.setProgress(null); reject(new Error("转写超时（推理进程超过 35 分钟无进展），请重试")); }
        }
        function armStuck() { clearTimeout(timer); timer = setTimeout(onStuck, 35 * 60 * 1000); }
        const listener = (msg) => {
          if (!msg || typeof msg !== "object") return;
          if (msg.reqId !== undefined && msg.reqId !== reqId) return;
          armStuck(); /* 无进展看门狗：每次回传重置 35min 静默计时 */
          if (msg.type === "transcribe-status") {
            self.setStatus(msg.text, msg.isErr);
            if (msg.isErr) { self._transcribing = false; self.setProgress(null); }
            else if (msg.pct == null) { self.setProgressIndeterminate(); }
            else { self.setProgress(msg.pct); }
            if (msg.isErr) { const dg = fmtDiag(msg.diag); if (dg) console.warn("[BiliCC] 转写诊断链:", msg.diag); done(reject, new Error((msg.text || "转写失败") + (dg ? " ｜诊断：" + dg : ""))); }
          } else if (msg.type === "transcribe-segment") {
            if ((msg.chunks || []).length) {
              /* R301：段级实时校准（低权重） */
              if (msg.rate != null && isFinite(msg.rate) && msg.rate > 0.05) {
                _learnRtf(_execSettingsForCalib(self._aiSettings, msg.duration), msg.rate, 0.05);
              }
              if (onSeg) { onSeg(msg.chunks); }
              else {
                self._aiCaps.push.apply(self._aiCaps, msg.chunks);
                self._scheduleCaptionRender(self._aiCaps, "识别中 · 已出 " + self._aiCaps.length + " 条（第 " + (msg.done || 0) + "/" + (msg.total || 0) + " 段）", self._aiRunId);
              }
            }
          } else if (msg.type === "transcribe-done") { if (msg.rtf != null) _learnRtf(_execSettingsForCalib(self._aiSettings, msg.duration), msg.rtf); done(resolve, { chunks: msg.chunks || [] }); self._transcribing = false; self.setProgress(null); }
          else if (msg.type === "transcribe-error") { try { self._logEvt("error", { message: msg.message || null, diag: msg.diag || null }); } catch (e) {} const dg = fmtDiag(msg.diag); if (dg) console.warn("[BiliCC] 转写诊断链:", msg.diag); done(reject, new Error((msg.message || "转写失败") + (dg ? " ｜诊断：" + dg : ""))); self._transcribing = false; self.setProgress(null); }
        };
        chrome.runtime.onMessage.addListener(listener);
        /* 分块发送：先握手确认端口可达（新版 offscreen），否则自动回退 sendMessage（旧 offscreen/端口不可达）。
           握手失败已令 sender 内部 usePort=false，下面 post 会全部走 sendMessage 重发（无块丢失）。 */
        const CH = 1024 * 1024;
        const total = buf.byteLength;
        (async () => {
          try { await sender.ready(); } catch (e) {}
          let seq = 0;
          for (let off = 0; off < total; off += CH) {
            const len = Math.min(CH, total - off);
            const u8 = new Uint8Array(buf, off, len);
            seq++;
            const isLast = off + len >= total;
            try {
              sender.post(u8, seq, total, isLast);
            } catch (e) {
              done(reject, new Error("上传失败：" + ((e && e.message) || e)));
              return;
            }
          }
        })();
      });
    }

    /* ── 转写期「暂停 + 渐进回放」防冲突模式（仅完整下载转写 transcribeAudio 启用；实时/上传不启用）──
       原理：完整转写是后台下载音频 + offscreen 推理，页面视频本就不必播。
       转写期间暂停视频一次，释放解码/主线程资源，避免与 Whisper 推理抢 CPU 导致长视频卡顿；
       不再自动回放/seek（旧逻辑每段 seek 到 0 重播会反复撕裂播放器）。转写结束后自动恢复播放；
       用户点 × 立即恢复。绝不影响字幕转写输出，也绝不干预「⚡实时字幕」（实时靠播放中视频抓音轨，禁止暂停）。 */
    _reviewStart() {
      const v = this.getVideo();
      if (!v) return; /* 无页面视频（如上传模式）不启用 */
      this._reviewActive = true;
      this._reviewFrontier = 0;
      this._reviewUserOverride = false;
      this._reviewLastAutoPause = 0;
      try { v.pause(); } catch (e) {} /* 仅暂停一次释放资源；不再接管播放/seek，避免反复 seek 撕裂播放器 */
      this._reviewShowBanner();
    }
    _reviewTick(v) {
      /* 方案A：已取消自动回放接管，不再在 frontier 边界 pause；播放完全由用户手动控制 */
      return;
    }
    _reviewOnFrontier(sec) {
      if (!this._reviewActive) return;
      if (sec > this._reviewFrontier) this._reviewFrontier = sec; /* 仅记录已转字幕末端，不再 seek/play 接管 */
    }
    _reviewStop() {
      if (!this._reviewActive && !this._reviewBanner) return;
      this._reviewActive = false;
      const v = this.getVideo();
      if (v && !this._reviewUserOverride) { try { v.play(); } catch (e) {} } /* 转写结束：恢复播放（方案A：转写期间仅暂停一次，结束恢复） */
      this._reviewHideBanner();
    }
    _reviewDisable() { this._reviewStop(); } /* 关闭弹窗=退出接管并恢复正常播放 */
    _reviewShowBanner() {
      this._reviewHideBanner();
      const b = document.createElement("div");
      b.setAttribute("style", "position:fixed;left:50%;top:12px;transform:translateX(-50%);z-index:2147483647;max-width:92vw;box-sizing:border-box;background:#1f2430;color:#e8ecf1;font:13px/1.5 system-ui,'Microsoft YaHei',sans-serif;padding:8px 12px;border-radius:8px;box-shadow:0 4px 18px rgba(0,0,0,.45);display:flex;align-items:center;gap:12px;");
      const txt = document.createElement("span");
      txt.textContent = "🎬 转写中已暂停视频以释放资源（不再自动回放）。转写结束后自动恢复播放，点 × 立即恢复。";
      const btn = document.createElement("button");
      btn.textContent = "×";
      btn.setAttribute("style", "flex:0 0 auto;background:#3a4150;color:#fff;border:none;border-radius:6px;width:22px;height:22px;cursor:pointer;font-size:15px;line-height:1;");
      btn.title = "关闭并恢复正常播放";
      btn.addEventListener("click", () => this._reviewDisable());
      b.appendChild(txt); b.appendChild(btn);
      (document.body || document.documentElement).appendChild(b);
      this._reviewBanner = b;
    }
    _reviewHideBanner() {
      if (this._reviewBanner && this._reviewBanner.parentNode) this._reviewBanner.parentNode.removeChild(this._reviewBanner);
      this._reviewBanner = null;
    }

    /* F3 看门狗自愈：安全模式（卡死自动恢复）下强制单线程，保证质量不变且稳定完成 */
    _effectiveAiSettings() {
      if (this._aiSafeMode && this._aiSettings) return Object.assign({}, this._aiSettings, { threads: 1 });
      return this._aiSettings;
    }

    async transcribeAudio(safeMode) {
      if (this._transcribing) { this.setStatus("正在转写中，请耐心等待…"); return; }
      /* [B4] 完整转写与在线区间识别共用同一 offscreen pipeline（非并发安全）→ 先停在线会话 */
      if (this._online) this.stopOnline();
      if (!isVideoPage()) { this.setStatus("请在 B 站视频页使用「🎤 音频转字幕」", true); return; }
      /* 读取 AI 设置（模型/参数），未打开过设置面板也从存储加载 */
      this._aiSettings = await loadAISettings();
      this._logSessionStart("video"); /* 必须在 loadAISettings 之后：日志记录本次真实生效的设置（R281） */
      /* AI 转写开始：清空原字幕列表（CC 字幕被 AI 字幕替换 —— 用户主动点转字幕即要 AI），
         避免 CC + AI 混在一起的"互相矛盾"和视觉冲突造成的"卡顿显示原来的"假象 */
      this.captions = [];
      this.allCaptions = [];
      this._rowCount = 0;
      this._rowCache = [];          /* 同 transcribeAudio：清掉旧行引用，避免高亮错位 */
      this._capAppending = false;
      this._aiCaps = [];
      this._aiFinalized = false;
      this._aiRunId = (this._aiRunId || 0) + 1; /* 新一次转写：令旧的流式增量回调失效 */
      const _myRun = this._aiRunId;             /* F3 自愈：用于忽略被重启取代的旧 run 迟到 reject（防级联回退） */
      if (this.el && this.el.list) this.el.list.innerHTML = "";
      if (!this.transcriber) {
        this.transcriber = new WhisperTranscriber((txt, isErr, pct) => { this.setStatus(txt, isErr); this.setProgress(pct); showHud(pct, txt); });
      }
      this.transcriber.settings = this._effectiveAiSettings();
      const btn = this.q('[data-act="transcribe"]');
      const cancelBtn = this.q('[data-act="cancel-ai"]');
      this._transcribing = true;
      /* F3 看门狗自愈：用户发起的转写复位自愈计数；记录重入闭包（卡死时自动以单线程安全模式重启） */
      if (!safeMode) this._flowRecoverCount = 0;
      this._aiSafeMode = !!safeMode;
      this._transcribeReentry = () => this.transcribeAudio(true);
      if (this._flow) { this._flow.reset(); this._flowInferStarted = false; this._flowStuckEmitted = false; this._startFlowWatch(); }
      this._reviewStart(); /* 转写期防冲突：暂停视频释放资源，不接管播放（仅完整转写；实时/上传不启用） */
      btn.disabled = true;
      if (cancelBtn) cancelBtn.style.display = "";
      /* 立即给反馈（不能让用户以为按钮没反应） */
      markTranscribeStart();
      setNativeSubtitleHidden(true); /* [R346] 完整转写期间隐藏 B站 原生字幕，避免与 AI 字幕混显 */
      const _vd = this.getVideoDuration();
      /* 启动分段内估计进度：seg=300 整段 / 多分段间隙都连续推进，不再一卡一下 */
      startEstProgress(this, _vd, this._aiSettings);
      const _est = estimateTranscribeSec(_vd, this._aiSettings);
      this.setStatus(_est != null
        ? ("🎤 预计总转写约 " + fmtEst(_est) + "（音频 " + fmtClock(_vd) + "），准备中…")
        : "🎤 已收到请求，准备转写…");
      this.setDot("busy");
      try {
        /* 1) 拿音频流（优先已解析的音轨，没有则重新解析） */
        let audioItems = this.audioItems || [];
        let info = null;
        if (!audioItems.length) {
          this.setStatus("正在解析视频音频流…");
          if (this._flow) this._flow.mark("resolve-stream", "start");
          info = await getBiliInfo();
          if (!(info && info.ok)) {
            info = await fetchPlayurlVideos();
            if (info) info.ok = true;
          }
          audioItems = (info && info.audio) || [];
        }
        /* 2) 无独立音频直链（dash.audio 为空）时，不直接放弃：
           用 durl「MP4 合并流(含音轨)」作为音频源——MP4 含完整音轨，decodeAudioData 可直接解码，
           等价于"下载音频然后调取"。仅当也没有合并流时才报错。 */
        if (!audioItems.length && info && info.videos) {
          const merged = info.videos.find((v) => v.url && /合并流/.test(v.label || ""));
          if (merged) {
            audioItems = [{ url: merged.url, backup: merged.backup || [], id: 0, bandwidth: merged.bandwidth || 0, label: merged.label || "MP4 合并流" }];
            this.setStatus("无独立音轨，改用 " + (merged.label || "合并流") + "（含音轨）…");
          }
        }
        if (this._flow) this._flow.mark("resolve-stream", "end");
        if (!audioItems.length) {
          this.setStatus("未获取到音频流（可能需登录或视频受限），无法转写", true);
          this.setDot("err");
          return;
        }
        /* 转写选「最低音质」音轨：Whisper 只吃 16kHz 单声道（AudioContext sampleRate:16000 统一重采样），
           64K/132K/192K/杜比 喂给模型后识别质量无差别。选最低档（30216=64K）文件最小、下载最快，
           offscreen 代理下载省带宽省时间。按 bandwidth 升序取第一个有效 url。 */
        const _lowest = (audioItems.slice().sort((x, y) => (x.bandwidth || 0) - (y.bandwidth || 0))).find((a) => a.url);
        const item = _lowest || audioItems[0];
        if (!item.url) {
          this.setStatus("音频地址为空，无法转写（请在播放页刷新后再试）", true);
          this.setDot("err");
          return;
        }
        if (item.url.startsWith("blob:")) {
          this.setStatus("音频是 blob 流（无法直接下载），改为录制模式…", true);
          /* blob: 走 blobFetcher（转 webm 后用 Whisper），但 B站 m4s blob 解封装复杂；
             直接走 recordAudio 录制视频音频。注意：要先有视频在播放并能 captureStream */
        }
        /* 2) offscreen 多线程推理：
           修复（2026-08-11）：音频下载改在「页面上下文」用 fetchStreamInPage 抓取（带页面 cookie/鉴权），
           不再让 offscreen 经 background SW 代理下载——SW 上下文 fetch 拿不到页面会话，
           B站 CDN 连接建立但不回数据 → 卡 0% 直到 120s 超时（用户实报"0% 一直没下"）。
           下载后二进制经 lc-upload port 结构化克隆直传 offscreen 推理（免 base64，已验证无损）。
           字幕转写质量、实时字幕、用户配置均不变。 */
        let shown = 0;
        let res = null;
        this._aiCaps = []; /* 增量累积：offscreen 每段只发新增字幕，这里 append 而不是全量替换 */
        const useOffscreen = await ensureOffscreen();
        if (useOffscreen) {
          try {
            /* [R325] 转写前等预热完成：_cachedAudio（音频免下载）与模型 prefetch（免重下）就绪后再动手，
               治"页面已预热、点转写又重下一遍音频/模型"（用户实报）。预热未发起/已消费时立即跳过。 */
            const _bvidNow = getBvidFromUrl();
            if (this._warmPromise && this._warmBvid === _bvidNow) {
              try { await this._warmPromise; } catch (e) {}
              this._warmPromise = null;
            }
            const urls = [item.url].concat(item.backup || []).filter(Boolean);
            if (this._flow) this._flow.mark("download-audio", "start");
            let buf = null, lastErr = null;
            /* [R325] 复用在线预热已下载的音频（同 bvid）→ 跳过下载循环。
               R322 只改了提示没跳循环：判"复用"后 for 照跑、buf 被新下载覆盖 = "提示复用却照常重下"（日志实锤）。 */
            const _cb = this._cachedAudio;
            const _reused = !!(_cb && _cb.bvid === _bvidNow && _cb.buf && _cb.buf.byteLength);
            if (_reused) {
              buf = _cb.buf;
              this.setStatus("正在转写识别（复用已下载音频 · " + (item.label || "音轨") + "）…");
            } else {
              this.setStatus("正在下载音频（页面内直连 · " + (item.label || "音轨") + "）…");
              for (const u of urls) {
                try {
                  const r = await fetchStreamInPage(u, (received, total) => {
                    if (total > 0) {
                      const pct = Math.min(100, Math.round((received / total) * 100));
                      /* 第二参数是 isErr，不能传进度数字（truthy → 误标红错），进度条由 setProgress 负责 */
                      this.setStatus("正在下载音频 " + pct + "%（" + (received / 1048576).toFixed(1) + "/" + (total / 1048576).toFixed(1) + " MB）");
                      this.setProgress(pct);
                    } else {
                      this.setStatus("正在下载音频 " + (received / 1048576).toFixed(1) + " MB…", null);
                    }
                  });
                  if (r && r.ok && r.buf && isAudioMagic(r.buf)) { buf = r.buf; break; }
                  if (r && r.ok && r.buf) lastErr = new Error("下载内容不是有效音频（可能被 CDN 防盗链拦截，返回了错误页）");
                } catch (e) { lastErr = e; }
              }
            }
            if (!buf || !buf.byteLength) {
              throw (lastErr && lastErr.message) ? lastErr : new Error("页面内音频下载失败（CORS/防盗链/需登录）");
            }
            this.audioBlob = new Blob([buf], { type: "audio/mp4" });
            if (this._flow) this._flow.mark("download-audio", "end");
            this.setStatus("正在转写识别（" + (item.label || "音轨") + "）…");
            res = await this._transcribeFileChunked(buf, this._effectiveAiSettings());
            this._aiCaps = res.chunks.slice();
            this.loadCaptions(res.chunks, "本地音频转写 · " + res.chunks.length + " 条 · 随进度高亮", true);
            this._logDiag(res);
          } catch (e) {
            if (/cancelled/.test(e.message || "")) throw e;
            /* F3 自愈：若本次转写已被自愈重启取代（runId 已变），旧 run 的迟到 reject 直接忽略，避免触发本地回退级联 */
            if (this._aiRunId !== _myRun) return;
            console.warn("[BiliCC] offscreen 推理/下载失败，回退本地单线程：", e && e.message);
            this.setStatus("offscreen 失败（" + (e.message || e) + "），改本地下载…", true);
          }
        } else {
          this.setStatus("offscreen 不可用，改本地下载…");
        }
        /* 3) offscreen 不可用/失败 → content 自己下载音频 + 本地单线程转写 */
        if (!res && !item.url.startsWith("blob:")) {
          /* 回退本地时重置累积（offscreen 可能已发部分增量，本地全量会重复） */
          this._aiCaps = [];
          if (this._flow) this._flow.mark("download-audio", "start");
          this.setStatus("正在下载音频（" + (item.label || "音轨") + "）…");
          const dlHeaders = { Referer: "https://www.bilibili.com/", "User-Agent": navigator.userAgent, "Accept": "*/*" };
          let buf = null;
          let lastErr = null;
          const urls = [item.url].concat(item.backup || []).filter(Boolean);
          for (const u of urls) {
            try {
              const r = await fetchStreamInPage(u);
              if (r && r.ok && r.buf) { buf = r.buf; break; }
            } catch (e) { lastErr = e; }
            try {
              const r2 = await proxyFetchBinary(u, dlHeaders);
              if (r2 && r2.ok && r2.buf) { buf = r2.buf; break; }
            } catch (e) { lastErr = e; }
          }
          if (!buf || !buf.byteLength) {
            this.setStatus("音频下载失败（" + (lastErr && lastErr.message || "网络/CORS/权限") + "），无法转写", true);
            this.setDot("err");
            return;
          }
          this.audioBlob = new Blob([buf], { type: "audio/mp4" });
          if (this._flow) this._flow.mark("download-audio", "end");
          if (this._flow) this._flow.mark("model-load", "start");
          const ready = await this.transcriber.ensureModel();
          if (this._flow) this._flow.mark("model-load", ready ? "end" : "fail", { reason: ready ? "" : "模型加载失败（本地回退路径）" });
          if (!ready) { this.setStatus("转写已取消", true); return; }
          res = await this.transcriber.transcribeBuffer(buf, null, (segCaps, done, total) => {
            if (this._flow) {
              if (!this._flowInferStarted) { this._flow.mark("infer-segments", "start", { total: total }); this._flowInferStarted = true; }
              this._flow.mark("infer-segments", "progress", { done: done, total: total });
            }
            if (segCaps.length > shown) {
              /* 与 offscreen 路径一致：增量累积进 _aiCaps（本地回退时也不能留空，否则导出/状态条数错） */
              this._aiCaps.push.apply(this._aiCaps, segCaps);
              shown = this._aiCaps.length;
              this._scheduleCaptionRender(this._aiCaps, "AI 识别中 · 已出 " + this._aiCaps.length + " 条（第 " + done + "/" + total + " 段）", this._aiRunId);
            }
          });
          if (this._flow) this._flow.mark("infer-segments", "end");
          finishTranscribeHud(res.duration);
        }
        if (!res) {
          if (item.url && item.url.startsWith("blob:")) {
            this.setStatus("该视频音轨是 blob 流（无法直接下载转写）。请改用「🎧 上传音频」选择本地音频文件，或确认视频在播放后重试", true);
          } else {
            this.setStatus("未能获得转写结果，请稍后重试", true);
          }
          this.setDot("err");
          return;
        }
        this._logDiag(res);
        if (!res.chunks.length) {
          /* 区分"音频没读取到"与"音频正常但无语音"：duration 正常说明音频已完整解码 */
          const dur = (res.duration != null && isFinite(res.duration) && res.duration > 0.5) ? Math.round(res.duration) + " 秒" : "异常（音频可能未正确获取）";
          /* 段诊断：区分"模型没输出"vs"输出了全被过滤"——让用户知道该换模型还是调过滤 */
          const diag = res.diag || [];
          const totalSeg = diag.length;
          const emptyModelSeg = diag.filter((d) => d.raw === 0 || d.failed).length;
          const filteredSeg = diag.filter((d) => d.raw > 0 && d.kept === 0).length;
          let diagHint = "";
          if (totalSeg > 0) {
            if (emptyModelSeg === totalSeg) {
              diagHint = "（模型全部返回空——建议切 small 模型或检查音频源）";
            } else if (filteredSeg > 0) {
              const totalRaw = diag.reduce((s, d) => s + (d.raw || 0), 0);
              const totalInvalid = diag.reduce((s, d) => s + (d.invalid || 0), 0);
              diagHint = "（模型有输出但被过滤 " + totalRaw + "→0 条，invalid=" + totalInvalid + "——可放宽过滤或换模型）";
            }
          }
          /* 音频能量(静音)判定：energy≈0 → 下载到的音轨是静音/错数据；energy 正常 → 模型判无语音 */
          const en = (res.energy != null) ? res.energy : null;
          let energyHint = "";
          if (en != null) {
            energyHint = en < 0.005
              ? "（⚠️ 音频能量≈0，几乎静音——下载到的音轨很可能是静音/错数据，请换视频源或点「🎧 上传音频」）"
              : "（音频有信号，但模型判定无语音——可换 small 模型或放宽静音过滤阈值）";
          }
          this.setStatus("识别结果为空（音频已解码 " + dur + "，无语音/纯音乐，或音轨内容异常）" + diagHint + energyHint + "。请确认视频有声，或改用「🎧 上传音频」本地文件", true);
          return;
        }
        /* 4) 全部完成：最终加载显示到字幕列表（复用现有高亮/跳转/导出） */
        if (this._flow) this._flow.mark("post-process", "start");
        this.loadCaptions(res.chunks, "AI 识别 · " + res.chunks.length + " 条", true);
        if (this._flow) this._flow.mark("post-process", "end");
        if (this._flow) this._flow.mark("render", "start");
        this.setDot("on");
        if (this._flow) this._flow.mark("render", "end");
        const gapNote = this._aiGapNote(res.chunks, res.duration);
        /* R161：offscreen 的空洞诊断（带该区间音频能量）——能量≈0=音频无信号（下载/源问题），
           有信号=模型漏识。附到状态栏，用户一眼定位漏段根因 */
        const holeDiag = ((res.diag || []).find((d) => d.s === "空洞诊断") || {}).d || "";
        const gapCount = (gapNote.match(/检测到\s*(\d+)\s*处/) || [])[1];
        const doneSummary = "AI 转写完成 · " + res.chunks.length + " 条字幕（可导出 SRT/VTT/TXT）"
          + (gapCount ? " · ⚠️ " + gapCount + " 处字幕空洞（点击展开）" : "")
          + transcribeElapsedNote();
        const doneDetail = gapNote + (holeDiag ? "｜" + holeDiag : "");
        if (this._flow) this._flow.mark("done", "start");
        this.setStatus("", false, { summary: doneSummary, detail: doneDetail });
        if (this._flow) this._flow.mark("done", "end");
        this._autoExportLog();   /* 自动日志：静默落盘（silent），不覆盖上面的完成提示 */
      } catch (e) {
        if (/cancelled/.test(e.message || "")) {
          this.setStatus("转写已取消", true);
        } else {
          console.error("[BiliCC] 音频转字幕失败:", e);
          this.setStatus("音频转字幕失败：" + (e.message || e), true);
          this.setDot("err");
        }
      } finally {
        this._transcribing = false;
        this._aiFinalized = true; /* 终态已全量归一化渲染，丢弃任何晚到的流式增量回调 */
        this._reviewStop(); /* 转写结束：释放回放接管，恢复正常播放控制 */
        setNativeSubtitleHidden(false); /* [R346] 完整转写结束，恢复 B站 原生字幕 */
        this._stopFlowWatch(); /* 停卡死看门狗（避免泄漏定时器） */
        btn.disabled = false;
        if (cancelBtn) cancelBtn.style.display = "none";
      }
    }

    /* WebAudio 采集 PCM（实时字幕主路径）：AudioContext + createMediaElementSource(video) 直接采 PCM，
       绕开 captureStream/MediaRecorder 的 mime/轨道状态坑。audio-worklet.js 优先，ScriptProcessor 兜底。
       注意：createMediaElementSource 同一元素只能调用一次（否则抛 InvalidStateError），
       故缓存 ctx/src 供多次点击复用；返回 { sampleRate, onData(cb), stop() }。 */
    async _startWebAudioCapture(v) {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) throw new Error("WebAudio 不可用");
      if (!this._liveCtx) this._liveCtx = new AC();
      const ctx = this._liveCtx;
      try { if (ctx.state === "suspended") await ctx.resume(); } catch (e) {}
      /* 按元素绑定 MediaElementSource：B站是 SPA，切换视频时 <video> 会被替换；
         若仍复用旧（已脱离文档）元素的源，新视频采集到的是旧源（静音/无信号）→ 实时字幕整体空白。
         故以元素引用为 key：元素变了先断开旧源、再为当前元素重建（每个元素 createMediaElementSource 只能一次，但换元素本就该重建）。 */
      if (!this._liveMediaSrc || this._liveMediaSrcEl !== v) {
        if (this._liveMediaSrc) { try { this._liveMediaSrc.disconnect(); } catch (e) {} }
        try { this._liveMediaSrc = ctx.createMediaElementSource(v); }
        catch (e) { throw new Error("视频音频已被页面接管，改用容器录制"); }
        this._liveMediaSrcEl = v;
        /* 必须重新连回扬声器，否则 createMediaElementSource 后视频会无声 */
        try { this._liveMediaSrc.connect(ctx.destination); } catch (e) {}
      }
      let node = null;
      const self = this;
      try {
        if (!runtimeOk()) throw new Error("扩展上下文已断开，请刷新页面（F5）后重试");
        await ctx.audioWorklet.addModule(chrome.runtime.getURL("audio-worklet.js"));
        node = new AudioWorkletNode(ctx, "lc-capture");
        node.port.onmessage = (e) => { if (e && e.data && e.data.length && self._livePcmCb) self._livePcmCb(e.data); };
      } catch (e) {
        node = ctx.createScriptProcessor(4096, 1, 1);
        node.onaudioprocess = (e2) => { const d = e2.inputBuffer && e2.inputBuffer.getChannelData(0); if (d && d.length && self._livePcmCb) self._livePcmCb(new Float32Array(d)); };
      }
      try { this._liveMediaSrc.connect(node); node.connect(ctx.destination); } catch (e) { try { node.disconnect(); } catch (e2) {} throw new Error("采集节点连接失败：" + ((e && e.message) || e)); }
      return {
        sampleRate: ctx.sampleRate,
        stop() {
          self._livePcmCb = null;
          try { node.disconnect(); } catch (e) {}
          try { if (self._liveMediaSrc) self._liveMediaSrc.disconnect(node); } catch (e) {}
          /* 不断 src→destination（保持视频声音），不 close ctx（供下次复用） */
        },
      };
    }

    /* ===================== [R321] 在线按需识别（seek 驱动 · 替代旧实时捕获） =====================
       用户要求：实时没用、太慢 → 改为「读播放进度 → 识别当前窗 → 缓存带时间戳 → 不再重复识别」。
       - 全音频只下载解码一次（offscreen 驻留 PCM）；
       - 点进度条/播放到哪 → 只识别那一窗（无序单段），识别完立即带时间戳显示；
       - 识别过的窗打缓存标记，绝不再识别；
       - 用户不乱点（位置稳定 2.5s）→ 从头线性补齐所有未识别窗，直到当前进度。
       旧 transcribeLive（播放捕获切片）保留未删，仅按钮改走本路径。 */
    /* ===================== [R322] 预热：页面一打开就预下载模型 + 音频并 arm（静默） =====================
       用户反馈"预载模型和音频下载太慢，应该一打开页面就直接触发"——旧逻辑"只要上传就立刻转字幕"与之冲突。
       拆两阶段：_warmupOnline（页面打开/换视频时静默预下载+预 arm，不启动调度）→
       transcribeOnline（点「⚡ 实时字幕」复用预热，零等待；无预热才现下载）。 */
    async _resolveAudioItem() {
      let audioItems = this.audioItems || [];
      let info = null;
      if (!audioItems.length) {
        info = await getBiliInfo();
        if (!(info && info.ok)) { info = await fetchPlayurlVideos(); if (info) info.ok = true; }
        audioItems = (info && info.audio) || [];
      }
      if (!audioItems.length && info && info.videos) {
        const merged = info.videos.find((v) => v.url && /合并流/.test(v.label || ""));
        if (merged) audioItems = [{ url: merged.url, backup: merged.backup || [], id: 0, bandwidth: merged.bandwidth || 0, label: merged.label || "合并流" }];
      }
      if (!audioItems.length) return null;
      const _lowest = (audioItems.slice().sort((x, y) => (x.bandwidth || 0) - (y.bandwidth || 0))).find((a) => a.url);
      const item = _lowest || audioItems[0];
      return (item && item.url) ? item : null;
    }
    async _warmupOnline() {
      try {
        if (this._transcribing || this._online) return;
        if (!isVideoPage()) return;
        const bvid = getBvidFromUrl();
        if (!bvid) return;
        if (this._onlineArmed && this._onlineArmed.bvid === bvid) return; /* 本视频已 arm */
        if (bvid === this._warmBvid) return; /* 本视频已预热过（被消费/失败后不重复折腾） */
        /* 旧视频残留 arm → 先清（offscreen 释放驻留 PCM），避免挡新视频预热 */
        if (this._onlineArmed) { this._onlineArmed = null; }
        this._warmBvid = bvid;
        /* [R324] 预热前先 ensureOffscreen：否则 offscreen 未建起时，content→offscreen 的
           lc-prefetch-model 消息被直接丢弃——模型既不预缓存（状态栏无进度条）、转写时又重新下；
           后续 arm（上传音频）同样要 offscreen 活着。必须在发预下载消息之前确保文档已就绪。 */
        try { await ensureOffscreen(); } catch (e) {}
        /* [R323] 预热进度可见化：暂挂 transcribe-status 监听（仅本预热期间），把 offscreen 的模型下载进度同步到面板状态栏；
           解决"点击预下载后只看到'已发起'、无百分比"（之前预下载进度广播到所有 tab 但没人接 → 看不见）。 */
        const _warmPhase = { active: true };
        const _warmListener = (msg) => {
          if (!_warmPhase.active || !msg) return;
          if (msg.type === "transcribe-status" && typeof msg.text === "string") {
            /* 已缓存走的是"已缓存·无需下载"路径，文本含"已缓存"才显示，否则静默（避免扰民） */
            const txt = msg.text;
            if (/已缓存/.test(txt) || /预下载|模型/.test(txt)) {
              try { this.setStatus(txt, !!msg.isErr); } catch (e) {}
              if (msg.pct != null) { try { this.setProgress(msg.pct); } catch (e) {} }
              if (/预下载识别模型 \d+%/ .test(txt) && /100/.test(txt)) {
                /* 100% 后 offscreen 还会发其它 status（无模型前缀）→ 不再刷，避免盖面板自身状态 */
                _warmPhase.statusDone = true;
              }
            }
          }
        };
        chrome.runtime.onMessage.addListener(_warmListener);
        const _clearWarm = () => { _warmPhase.active = false; try { chrome.runtime.onMessage.removeListener(_warmListener); } catch (e) {} };
        /* 1) 模型预下载（whisper 才需要；sensevoice 本地模型零下载） */
        try {
          /* [R341] 必须写回 this._aiSettings：下面 _uploadOnline(buf, this._effectiveAiSettings())（5897）读的是
             this._aiSettings；若只赋给局部 st 不写回，则预热期间 this._aiSettings 仍为 null →
             _effectiveAiSettings() 返回 null → 分块消息 settings:null → offscreen armOnline 收到 null →
             引擎按默认 whisper-small 建起，用户选的 SenseVoice 设置永远进不去（日志实证：[DIAG-R340b] aiEngine=null）。
             同时写回后 line 6000 的「armed 命中预热 → 跳过重新 arm」才会复用正确引擎。 */
          if (!this._aiSettings) this._aiSettings = await loadAISettings();
          const st = this._aiSettings;
          if ((st.aiEngine || "sensevoice") !== "sensevoice") {
            /* [R323] 已缓存提示：model 已有就直说，避免"已发起 80~250MB"误导 */
            try {
              const cached = await new Promise((res) => {
                try { chrome.storage.local.get(["lc_cached_models"], (r) => res(r && r.lc_cached_models || null)); } catch (e) { res(null); }
              });
              const _modelId = (typeof LC_SETTINGS !== "undefined" && LC_SETTINGS && LC_SETTINGS.AI_MODELS && LC_SETTINGS.AI_MODELS[st.model]) || null;
              const _haveModel = Array.isArray(cached) && _modelId && cached.some((m) => m && m.id === _modelId);
              try { this.setStatus(_haveModel ? "模型已缓存（无需下载）" : "⬇ 正在预下载模型（80~250MB，进度见状态栏）…", false); } catch (e) {}
            } catch (e) {}
            chrome.runtime.sendMessage({ type: "lc-prefetch-model", settings: st });
          }
        } catch (e) {}
        /* 2) 音频解析 + 下载 + 预 arm（静默：不刷状态、不启动调度、不占取消按钮） */
        const item = await this._resolveAudioItem();
        if (!item) { _clearWarm(); this._warmBvid = null; return; }
        let buf = null;
        const urls = [item.url].concat(item.backup || []).filter(Boolean);
        for (const u of urls) {
          try {
            /* [R323] 音频下载进度回调到面板状态栏（与按钮点击下载一样的进度体验） */
            const r = await fetchStreamInPage(u, (received, total) => {
              try {
                if (total > 0) {
                  const pct = Math.min(100, Math.round((received / total) * 100));
                  this.setStatus("⬇ 预下载音频 " + pct + "%（" + (received / 1048576).toFixed(1) + "/" + (total / 1048576).toFixed(1) + " MB）", false);
                } else {
                  this.setStatus("⬇ 预下载音频 " + (received / 1048576).toFixed(1) + " MB…", false);
                }
              } catch (e) {}
            });
            if (r && r.ok && r.buf && isAudioMagic(r.buf)) { buf = r.buf; break; }
          } catch (e) {}
        }
        if (!buf || !buf.byteLength) { _clearWarm(); this._warmBvid = null; return; }
        this._cachedAudio = { bvid, buf }; /* 全转写/再 arm 复用，免二次下载 */
        try { this.setStatus("🔄 预热：音频下载完成，arm 识别引擎…", false); } catch (e) {}
        const armed = await this._uploadOnline(buf, this._effectiveAiSettings(), { silent: true });
        if (armed && armed.reqId) {
          this._onlineArmed = { reqId: armed.reqId, duration: armed.duration, blocks: armed.blocks || [], bvid }; /* [R349] 缓存 VAD 语音块供会话消费 */
          try { this.setStatus("✅ 在线识别预热就绪（点「⚡ 实时字幕」秒级出字幕 · 模型" + (await this._modelIsCached(st.model) ? "已缓存" : "已就绪") + "）", false); } catch (e) {}
        }
        _clearWarm();
      } catch (e) { this._warmBvid = null; }
    }
    /* [R323] 模型是否已在 lc_cached_models 列表中（用于预热就绪提示） */
    async _modelIsCached(modelKey) {
      try {
        const st = this._aiSettings || {};
        const _modelId = (typeof LC_SETTINGS !== "undefined" && LC_SETTINGS && LC_SETTINGS.AI_MODELS && (LC_SETTINGS.AI_MODELS[modelKey || st.model])) || null;
        const r = await new Promise((res) => { try { chrome.storage.local.get(["lc_cached_models"], (rr) => res(rr && rr.lc_cached_models || [])); } catch (e) { res([]); } });
        return !!_modelId && Array.isArray(r) && r.some((m) => m && m.id === _modelId);
      } catch (e) { return false; }
    }
    _uploadOnline(buf, settings, opts) {
      const self = this;
      const silent = !!(opts && opts.silent); /* [R322] 预热模式：静默（不改 _aiReqId / 不刷状态），仅供 _warmupOnline 用 */
      return new Promise((resolve, reject) => {
        const reqId = "ol" + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
        if (!silent) this._aiReqId = reqId;
        else this._warmReqId = reqId;
        const sender = makeUploadSender(reqId, settings, { online: true });
        let settled = false;
        const done = (fn, v) => { if (!settled) { settled = true; clearTimeout(timer); chrome.runtime.onMessage.removeListener(listener); try { sender.close(); } catch (e) {} fn(v); } };
        const timer = setTimeout(() => { if (!settled) { settled = true; chrome.runtime.onMessage.removeListener(listener); try { sender.close(); } catch (e) {} if (!silent) self._transcribing = false; reject(new Error("在线识别准备超时（请重试）")); } }, 30 * 60 * 1000);
        const listener = (msg) => {
          if (!msg || typeof msg !== "object") return;
          /* [R321b] 广播的进度状态只用于显示（无 reqId、其它会话也可能发），不据此判成败；预热静默 */
          if (msg.type === "transcribe-status") { if (!silent) self.setStatus(msg.text, msg.isErr); return; }
          if (msg.reqId !== reqId) return; /* ready/error 必须匹配本会话，防串台 */
          if (msg.type === "transcribe-online-ready") { done(resolve, { reqId, duration: msg.duration || 0, blocks: msg.blocks || [] }); } /* [R349] 透传 VAD 语音块 */
          else if (msg.type === "transcribe-online-error" || msg.type === "transcribe-error") { done(reject, new Error((msg.message || "在线识别准备失败"))); }
        };
        chrome.runtime.onMessage.addListener(listener);
        const CH = 1024 * 1024, total = buf.byteLength;
        (async () => {
          try { await sender.ready(); } catch (e) {}
          let seq = 0;
          for (let off = 0; off < total; off += CH) {
            const len = Math.min(CH, total - off);
            const u8 = new Uint8Array(buf, off, len);
            seq++;
            try { sender.post(u8, seq, total, off + len >= total); }
            catch (e) { done(reject, new Error("上传失败：" + ((e && e.message) || e))); return; }
          }
        })();
      });
    }
    _setLiveBtn(b) { const l = this.q('[data-act="live"]'); if (l) l.disabled = b; }

    async transcribeOnline() {
      if (this._transcribing) { this.setStatus("正在转写中，请耐心等待…"); return; }
      if (!isVideoPage()) { this.setStatus("请在 B 站视频页使用「⚡ 实时字幕」", true); return; }
      this._aiSettings = await loadAISettings();
      this._transcribing = true;
      const btn = this.q('[data-act="transcribe"]');
      const cancelBtn = this.q('[data-act="cancel-ai"]');
      if (btn) btn.disabled = true;
      if (cancelBtn) cancelBtn.style.display = "";
      this._setLiveBtn(true);
      this.setDot("busy");
      /* [R321b] 新会话起点：复位取消标志（arm/下载期间可被取消）+ 递增 runId（令旧转写迟到回调失效） */
      this._liveStop = false;
      this._aiRunId = (this._aiRunId || 0) + 1;
      /* [R340] 在线识别起点：复位上一会话遗留的终态/渲染状态（完整转写、实时捕获等其它入口都做了，唯独这里漏了）。
         缺失会让 _appendCaptions 命中两个早返回：
           · _aiFinalized 仍为 true（上一次完整转写/实时捕获完成时置位未清）→ 直接 return 丢弃全部字幕；
           · _rowCount 仍为上一会话的非零值（如完整转写 300 行）→ `norm.length < _rowCount` 早返回 → 新字幕永不渲染。
         同时清 _aiCaps 避免叠加上次遗留段（时间戳重叠→归一化误合并/显示旧字幕）。 */
      this._aiFinalized = false;
      this._aiCaps = [];
      this.captions = [];
      this.allCaptions = [];
      this._rowCount = 0;
      try {
        /* 1) 音频获取：[R322] 优先命中预热——已 arm → 零等待直接开调度；仅缓存 → 重传缓存不重新下载；
           都没有才现解析+下载（fallback）。 */
        const _bvid = getBvidFromUrl();
        let armed = null, buf = null;
        if (this._warmPromise) { try { await this._warmPromise; } catch (e) {} this._warmPromise = null; } /* 等预热完成再取结果 */
        if (this._onlineArmed && this._onlineArmed.bvid === _bvid && this._onlineArmed.reqId) { armed = this._onlineArmed; }
        else if (this._cachedAudio && this._cachedAudio.bvid === _bvid) { buf = this._cachedAudio.buf; }
        if (!armed && !buf) {
          this.setStatus("正在解析视频音频流…");
          const item = await this._resolveAudioItem();
          if (!item) { this.setStatus("未获取到音频流（可能需登录或视频受限）", true); this.setDot("err"); this._transcribing = false; if (btn) btn.disabled = false; if (cancelBtn) cancelBtn.style.display = "none"; this._setLiveBtn(false); return; }
          this.setStatus("正在下载音频（页面内直连 · " + (item.label || "音轨") + "）…");
          let lastErr = null;
          const urls = [item.url].concat(item.backup || []).filter(Boolean);
          for (const u of urls) {
            try {
              const r = await fetchStreamInPage(u, (received, total) => this.setStatus("正在下载音频 " + (received / 1048576).toFixed(1) + " MB…"));
              if (r && r.ok && r.buf && isAudioMagic(r.buf)) { buf = r.buf; break; }
            } catch (e) { lastErr = e; }
          }
          if (!buf || !buf.byteLength) { this.setStatus("音频下载失败（" + ((lastErr && lastErr.message) || "网络/CORS/权限") + "）", true); this.setDot("err"); this._transcribing = false; if (btn) btn.disabled = false; if (cancelBtn) cancelBtn.style.display = "none"; this._setLiveBtn(false); return; }
          this._cachedAudio = { bvid: _bvid, buf };
        }
        if (this._liveStop) throw new Error("cancelled"); /* 下载/等待预热期间被取消 */
        /* 2) 未 arm → arm（复用缓存音频快传；预热命中则跳过，零等待） */
        if (!armed) {
          this.setStatus("🔄 在线识别：音频就绪，加载识别引擎…");
          armed = await this._uploadOnline(buf, this._effectiveAiSettings());
        }
        if (this._liveStop) { this._transcribing = false; if (btn) btn.disabled = false; if (cancelBtn) cancelBtn.style.display = "none"; this._setLiveBtn(false); return; } /* arm 期间被取消 */
        this._onlineArmed = null; /* 会话已消费（重开再走缓存快传） */
        /* 3) seek 驱动调度：缓存 + 在飞去重 + 无序单窗 + 稳定补齐 */
        const _win = onlineWindowSec((this._aiSettings && this._aiSettings.chunkLength) || 20);
        /* [R349] 锚点 = 用户当前进度往回对齐最近 VAD 语音块起点（句子真实起点，替代固定 −5s——
           固定 5s 若句子更长仍会截断句首；语音块边界=静音间隙=句子边界）。对齐范围限 10s 内，
           超过（用户落在长静音区）回退 −5s 兜底。 */
        const _v0 = this.getVideo();
        const _rawAnchor = (_v0 && isFinite(_v0.currentTime)) ? _v0.currentTime : 0;
        let _anchorPos = Math.max(0, _rawAnchor - 5);
        const _blk = (armed && armed.blocks) || [];
        if (_blk.length) {
          for (let bi = _blk.length - 1; bi >= 0; bi--) {
            if (_blk[bi].start <= _rawAnchor) {
              if (_rawAnchor - _blk[bi].start <= 10) _anchorPos = _blk[bi].start; /* 对齐句子起点 */
              break;
            }
          }
        }
        const _anchorIdx = onlineWinIdx(_anchorPos, _win);
        this._online = {
          win: _win,
          dur: (armed && armed.duration) || this.getVideoDuration() || 0,
          reqId: armed.reqId,
          cache: new Map(), inflight: new Set(),
          pendingErr: new Map(), /* [R321b] 瞬时错误冷却：窗号→最近错误时间，5s 内不重发（防热循环） */
          retries: {},           /* [R349] 空窗重试计数：识别空 + VAD 有语音 → 冷却重试 ≤3 次，仍空才标空 */
          blocks: _blk,          /* [R349] VAD 语音块：静音地平线能量判定 / 锚点对齐 / 空窗自动重试 */
          lastSeekAt: Date.now(), stopped: false, _timer: null,
          /* [R347] 已播放进度凸包：任何播放位置都纳入，供「已播范围内存在空缺就补充识别」 */
          playedMin: _anchorPos, playedMax: _anchorPos, finalizing: false, finalizeDeadline: 0,
          /* [R349] 调度锚点/游标：anchorIdx=起始窗(前向起点)；fwdCursor=前向补洞游标；clickFill=用户点击段；silentRun=前向静音连续计数 */
          anchorPos: _anchorPos, anchorIdx: _anchorIdx, fwdCursor: _anchorIdx, clickFill: null, silentRun: 0
        };
        /* [R321b] seek 追踪：拖进度条期间刷新 lastSeekAt → 暂停补齐；松手 2.5s 才恢复 */
        const _sv = this.getVideo();
        if (_sv) {
          this._onlineSeekH = () => { if (this._online) this._online.lastSeekAt = Date.now(); };
          _sv.addEventListener("seeking", this._onlineSeekH);
          _sv.addEventListener("seeked", this._onlineSeekH);
          this._onlineSeekEl = _sv;
        }
        this._onlineRangeListener = (msg) => {
          if (!msg || msg.type !== "transcribe-range-done" || !this._online) return;
          if (msg.reqId !== this._online.reqId) return;
          const o = this._online;
          const _lang = (this._aiSettings && this._aiSettings.lang) || "zh";
          const idx = onlineWinIdx(msg.start || 0, o.win);
          o.inflight.delete(idx);
          if (msg.error) {
            /* [R321b] 瞬时错误（忙/未就绪/超时）→ 冷却 5s 后重试；终态错误 → 标空缓存停止重试（防 600ms 热循环） */
            if (/进行中|未就绪|超时/.test(msg.error)) { o.pendingErr.set(idx, Date.now()); }
            else { o.cache.set(idx, []); }
            return;
          }
          const chunks = msg.chunks || [];
          /* [R348] 丢弃重叠尾巴（属于下一窗）：只留本窗核心段 → 不重复、边界内容因有上下文被完整识别进本窗。 */
          const kept = onlineKeepCore(chunks, idx, o.win, o.dur);
          /* [R349] VAD 交叉判定：窗内是否有语音（能量判定，替代纯"识别空"——模型幻觉会误判语音
             （纯静音出幻觉→不停、白识别）、漏识会误判静音（弱语音判空→提前停+丢内容）。
             VAD 能量不受模型输出影响，静音地平线停 + 空窗重试都基于它。 */
          const wR = onlineWinRange(idx, o.win, o.dur);
          const hasSpeech = onlineWindowHasSpeech(o.blocks, wR.start, wR.end);
          if (!kept.length && hasSpeech) {
            /* 识别空但 VAD 判有语音 = 弱语音/模型漏识 → 冷却重试（≤3 次），不标空缓存、不判静音；
               3 次仍空才标空（确证模型无法识别该段，防无限重试热循环） */
            const rc = (o.retries[idx] || 0) + 1;
            if (rc >= 3) { o.retries[idx] = rc; o.cache.set(idx, []); o.silentRun = (o.silentRun || 0) + 1; }
            else { o.retries[idx] = rc; o.pendingErr.set(idx, Date.now()); o.silentRun = 0; }
          } else {
            /* [R342/R349] 整窗缓存（已识别过的不重发）；二次识别沿用「字数多的那一版」完善内容 */
            mergeWindowCache(o, idx, kept);
            /* [R349] 静音连续计数（VAD 能量）：窗无语音（真静音/近静音）才 +1 → 前向补洞越过已播范围后
               连续 ≥3 个静音窗 → 证实无人声段，停止前向（不浪费识别后续静音尾） */
            o.silentRun = hasSpeech ? 0 : ((o.silentRun || 0) + 1);
          }
          /* 重建合集：按窗号（=时间序，窗口连续不重叠）遍历缓存 → 时间戳顺序 + 整段去重；
             晚到窗只改位置不重复；新窗（尾段）按窗号自然插入正确时间位。 */
          const prev = this._aiCaps;
          const merged = rebuildOnlineCaps(o);
          let isTailExt = merged.length > prev.length;
          if (isTailExt) { for (let i = 0; i < prev.length; i++) { if (merged[i] !== prev[i]) { isTailExt = false; break; } } }
          this._aiCaps = merged;
          /* [R343] 收敛终态：所有窗口（0..totalIdx）均已缓存 = 识别完毕 → 跑一次权威 normalizeChunks
             （时间窗边界断句合并 + 残余去重 + 标点还原），产出最干净最终合集，落实用户
             「第二遍等所有进度都跑完了，直接过滤」。仅触发一次（此后无新窗回包），不增量、不重渲抖动。 */
          const totalIdx = o.totalIdx;
          let allCached = (totalIdx != null && totalIdx > 0);
          if (allCached) { for (let i = 0; i <= totalIdx; i++) { if (!o.cache.has(i)) { allCached = false; break; } } }
          /* [R347] 收尾时（finalizing）已播范围 [playedMin, playedMax] 内窗口全缓存 → 也触发归一化终态，
             让交付的字幕是「跨窗断句合并 + 去重 + 标点还原」的干净合集，而非逐窗拼接。 */
          let playedAllCached = false;
          if (o.finalizing) {
            const lo = onlineWinIdx(o.playedMin, o.win);
            const hi = onlineWinIdx(o.playedMax, o.win);
            playedAllCached = (hi >= lo);
            if (playedAllCached) { for (let i = lo; i <= hi; i++) { if (!o.cache.has(i)) { playedAllCached = false; break; } } }
          }
          if (allCached || playedAllCached) {
            try {
              const _punct = !!(this._aiSettings && this._aiSettings.aiEngine === "sensevoice");
              this._aiCaps = LC_LEXICON.normalizeChunks(merged.map((c) => ({ ...c })), { lineBreak: true, punctuated: _punct });
            } catch (e) {}
            /* 收敛终态：整列重渲归一化结果（不论是否纯尾增，避免 _dispConsumed 与归一化后长度错位） */
            this._dispCaps = null; this._dispConsumed = 0; this._dispRunId = null;
            try { showHud(100, "在线识别 · 已完成 · 共 " + this._aiCaps.length + " 条"); finishTranscribeHud(o.dur); } catch (e) {}
            this._scheduleCaptionRender(this._aiCaps, "在线识别 · 已完成 · 共 " + this._aiCaps.length + " 条（识别过的不再重复）", this._aiRunId);
          } else {
            /* 仅当顺序真变化（晚到窗致前缀错位）才强制整列重渲；否则走增量（保留逐句动画、避免小数重渲抖动）。
               R339 的 _dispConsumed 游标依赖「只在尾部追加」，乱序回包会让前缀错位 → 必须整列重渲才能保证面板=时间戳顺序、无重复段。 */
            if (!isTailExt) { this._dispCaps = null; this._dispConsumed = 0; this._dispRunId = null; }
            this._scheduleCaptionRender(this._aiCaps, "在线识别 · 已出 " + merged.length + " 条 · 随进度缓存（识别过的不再重复）", this._aiRunId);
            try { const _tot = (o.totalIdx || 0) + 1; const _cov = _tot > 0 ? Math.min(99, Math.round((o.cache.size / _tot) * 100)) : 0; showHud(_cov, "在线识别 · 已出 " + merged.length + " 条"); } catch (e) {}
          }
          /* [R350] 极速流水线：回包后立即调度下一窗（省 600ms tick 等待）——识别完一窗马上推下一窗，
             串行流水线极速覆盖全部语音；finalize（有独立 deadline 逻辑）与停止态不在此调度。 */
          if (!o.stopped && o.inflight.size === 0 && !o.finalizing) {
            const _tidx = o.totalIdx || Math.floor((Math.max(1, o.dur) - 0.01) / o.win);
            const nx = pickNextWindow(o, (this.getVideo() && this.getVideo().currentTime) || 0, o.win, _tidx);
            if (nx != null) this._onlineReq(nx);
          }
        };
        chrome.runtime.onMessage.addListener(this._onlineRangeListener);
        setNativeSubtitleHidden(true); /* [R346] 识别期间隐藏 B站 原生字幕，避免与 AI 字幕混显 */
        this._onlineTick();
        this.setStatus("🔄 在线识别：随播放进度自动识别——点进度条立即出该段字幕，识别过的不再重复");
      } catch (e) {
        setNativeSubtitleHidden(false); /* [R346] 启动失败也恢复 B站 原生字幕 */
        if (!/cancelled/.test((e && e.message) || "")) { this.setStatus("在线识别启动失败：" + ((e && e.message) || e), true); this.setDot("err"); }
        this._transcribing = false;
        if (btn) btn.disabled = false;
        if (cancelBtn) cancelBtn.style.display = "none";
        this._setLiveBtn(false);
      }
    }
    _onlineReq(idx) {
      const o = this._online;
      if (!o || o.stopped || o.inflight.has(idx) || o.cache.has(idx)) return;
      /* [R321b] 瞬时错误冷却：5s 内不重发同一窗（防错误→立即重试→再错的热循环） */
      const pe = o.pendingErr && o.pendingErr.get(idx);
      if (pe && Date.now() - pe < 5000) return;
      const r = onlineWinRange(idx, o.win, o.dur);
      /* [R350/R351] VAD 静音窗/段跳过：窗内无语音 → 直接标空缓存不推理（省算力）；有语音 → 只解码窗内语音段（R351），
         跳过窗内静音、降幻觉，start 仍在窗内 → 回包 onlineWinIdx 与窗缓存键不变。 */
      const _span = onlineDecodeSpan(o.blocks, r.start, r.end, o.dur, ONLINE_PRE_CTX_SEC, ONLINE_OVERLAP_SEC);
      if (!_span) { o.cache.set(idx, []); return; }
      o.inflight.add(idx);
      try { chrome.runtime.sendMessage({ type: "transcribe-range", reqId: o.reqId, start: _span.start, end: _span.end }); } catch (e) {}
      /* 兜底：60s 无回包 → 释放在飞标记并冷却 5s（防调度死等 + 防与仍在跑的慢请求并发重发） */
      setTimeout(() => {
        if (o.inflight.has(idx)) { o.inflight.delete(idx); if (o.pendingErr) o.pendingErr.set(idx, Date.now()); }
      }, 60000);
    }
    _onlineTick() {
      const o = this._online;
      if (!o || o.stopped) return;
      const v = this.getVideo();
      /* [R321b] 视频暂缺（SPA 重渲染）→ 跳过本拍不终止；路由切换由 stopActiveSessions 负责停 */
      if (!v || !isFinite(v.currentTime)) { if (!o.stopped) o._timer = setTimeout(() => this._onlineTick(), 600); return; }
      const t = v.currentTime;
      /* [R347/R348] 维护「已播放进度凸包」[playedMin, playedMax] */
      if (t < o.playedMin) o.playedMin = t;
      if (t > o.playedMax) o.playedMax = t;
      const target = onlineWinIdx(t, o.win);
      const totalIdx = Math.max(target, Math.floor((Math.max(1, o.dur) - 0.01) / o.win));
      o.totalIdx = totalIdx; /* [R342] 供 rebuildOnlineCaps 定上界（晚到窗也会在重建时按 cache 实际最大键自动扩） */
      /* [R349] 向后 seek（target 落回 fwdCursor 之前且未缓存）→ 从前向游标重启，避免新旧位置之间留洞 */
      if (target < o.fwdCursor && !o.cache.has(target)) o.fwdCursor = target;
      /* offscreen 单区间并发 → 每拍至多一个新请求；pickNextWindow 保证优先级 ①→④ */
      if (o.inflight.size === 0) {
        const nxt = pickNextWindow(o, t, o.win, totalIdx);
        if (nxt != null) this._onlineReq(nxt);
      }
      const tickGap = o.finalizing ? 200 : 600;
      if (o.finalizing) {
        /* [R349] 收尾：整段视频[0,totalIdx]无空缺即停（前向→前段回补已由 pickNextWindow 覆盖）；超时强制停防卡死 */
        const gap = onlineNextGapInRange(o.cache, o.inflight, 0, totalIdx);
        if (gap == null || Date.now() > o.finalizeDeadline) { this.stopOnline(); return; }
      }
      if (!o.stopped) o._timer = setTimeout(() => this._onlineTick(), tickGap);
    }
    /* [R349] 用户点击字幕列表某段 → 以该段为起始识别节点：跳过已识别窗、补充该段空缺、继续向后识别。
       force: 清空该段内"静音空窗"使其可被重识（沿用字数多的版本完善内容）。点击后由 _onlineTick 按优先级调度（1 窗/拍）。 */
    _onlineFillRange(t0, t1, opts) {
      const o = this._online;
      if (!o || o.stopped) return;
      const lo = onlineWinIdx(t0, o.win);
      const hi = onlineWinIdx(t1 != null ? t1 : t0, o.win);
      if (opts && opts.force) {
        for (let i = lo; i <= hi; i++) {
          const c = o.cache.get(i);
          if (c && !c.length) o.cache.delete(i); /* 空缓存=未识别，允许重识完善 */
        }
      }
      o.clickFill = { lo, hi }; /* tick 优先补该段空缺 */
      if (hi + 1 > o.fwdCursor) o.fwdCursor = hi + 1; /* 补完该段后继续向后 */
      if (o._timer) { clearTimeout(o._timer); o._timer = null; }
      o._timer = setTimeout(() => this._onlineTick(), 50);
    }
    stopOnline() {
      const o = this._online;
      if (!o) return;
      /* [R349] 收尾补全：点停时若整段视频[0,totalIdx]仍有空缺 → 进入 finalize（从当前进度向后补洞→回补前段），
         把"剩下内容"补全再停（用户诉求：补全剩下内容）。finalize 超时(90s)或二次进入则强制停。 */
      if (!o.finalizing) {
        const totalIdx = Math.floor((Math.max(1, o.dur) - 0.01) / o.win);
        const gap = onlineNextGapInRange(o.cache, o.inflight, 0, totalIdx);
        if (gap != null) {
          o.finalizing = true;
          o.finalizeDeadline = Date.now() + 90000;
          this.setStatus("🔄 在线识别：收尾补全——从当前进度向后补洞并回补前段…");
          if (o._timer) { clearTimeout(o._timer); o._timer = null; }
          o._timer = setTimeout(() => this._onlineTick(), 200);
          return; /* 延迟真实 teardown，等 _onlineTick 收尾循环结束再停 */
        }
      }
      o.stopped = true;
      if (o._timer) { clearTimeout(o._timer); o._timer = null; }
      if (this._onlineRangeListener) { try { chrome.runtime.onMessage.removeListener(this._onlineRangeListener); } catch (e) {} this._onlineRangeListener = null; }
      /* [R321b] 清理 seek 监听（否则换视频后旧 video 元素被回收仍持引用） */
      if (this._onlineSeekEl && this._onlineSeekH) {
        try { this._onlineSeekEl.removeEventListener("seeking", this._onlineSeekH); this._onlineSeekEl.removeEventListener("seeked", this._onlineSeekH); } catch (e) {}
        this._onlineSeekEl = null; this._onlineSeekH = null;
      }
      try { chrome.runtime.sendMessage({ type: "transcribe-online-stop", reqId: o.reqId }); } catch (e) {}
      this._online = null;
      setNativeSubtitleHidden(false); /* [R346] 即时识别结束，恢复 B站 原生字幕 */
      this._transcribing = false;
      this._setLiveBtn(false);
      try { hideHud(); } catch (e) {}
      this.setDot("idle");
    }

    /* 实时字幕模式：捕获正在播放的视频音频，按时间片(默认 10s)切片录制，
       每片录完立即送 offscreen 多线程转写并即时显示 —— 字幕跟着播放走，不再等整段音频下完。
       字幕出现在语音发生后 ≈ CHUNK_MS + 单片推理耗时（约 15-30s），实现"迅速跟进"。
       注：只覆盖"开始之后"的内容；若需整段完整转写/导出，用 ⚙ 字幕识别设置 → 开始转字幕。
       [R321] 已被 transcribeOnline 取代（按钮改走在线按需识别）；本方法保留未删，仅作回退。 */
    async transcribeLive() {
      if (this._transcribing) { this.setStatus("正在转写中，请耐心等待…"); return; }
      if (!isVideoPage()) { this.setStatus("请在 B 站视频页使用「🎤 音频转字幕」", true); return; }
      this._aiSettings = await loadAISettings();
      this._logSessionStart("live"); /* 必须在 loadAISettings 之后：日志记录本次真实生效的设置（R281） */
      /* 实时路径沿用用户所选模型（默认 base）：保准确度；只有用户为速度显式选 tiny 才用 tiny。完整转写同样用所选模型 */
      const liveSettings = Object.assign({}, this._aiSettings, { model: (this._aiSettings && AI_MODELS[this._aiSettings.model]) ? this._aiSettings.model : "base" });
      /* 清空旧字幕，AI 实时字幕替换之 */
      this.captions = []; this.allCaptions = []; this._rowCount = 0; this._aiFinalized = false;
      this._aiCaps = []; /* 关键：实时字幕独立累积数组必须重置，否则会叠加上一次离线/实时遗留的字幕（时间戳重叠→归一化误合并，面板出现重复段） */
      this._liveRtf = 0; /* 实时率（音频秒/推理秒）重置，避免跨视频沿用上次值 */
      this._aiRunId = (this._aiRunId || 0) + 1;
      if (this.el && this.el.list) this.el.list.innerHTML = "";
      const btn = this.q('[data-act="transcribe"]');
      const cancelBtn = this.q('[data-act="cancel-ai"]');
      this._transcribing = true; btn.disabled = true;
      /* F3 看门狗自愈：实时字幕路径不自动重启（避免误重入成完整转写）；其分片 3/10 分钟超时已能 reject→continue 自愈 */
      this._transcribeReentry = null;
      /* 切视频自动跟随开关：本会话是「用户主动开启的实时字幕」→ 路由切换（打开新地址）时
         stopActiveSessions 会置 _liveAutoRestart，本会话优雅结束后自动重启并绑定新视频音频，
         实现「打开新地址自动更换音频实时识别对象」。离线/上传路径不置此标志。 */
      this._liveAutoFollow = true;
      if (cancelBtn) cancelBtn.style.display = "";
      markTranscribeStart();
      setNativeSubtitleHidden(true); /* [R346] 隐藏 B站 原生字幕，避免与实时 AI 字幕混显 */
      this.setStatus("🎤 实时字幕：正在捕获播放音频…");
      this.setDot("busy");
      const CHUNK_MS = 20000; /* 实时切片 20s：Whisper encoder 固定吃 30s 特征窗，块越长利用率越高（20s≈67% vs 10s=33%），吞吐约翻倍（R178） */
      const self = this;
      /* 实时路径与「完整转写」共用同一套过滤配置：把用户在 ⚙ 面板设的 filterOn/阈值注入 lexicon，
         并逐片做与音频路径（1387-1424）对齐的过滤——否则循环/散词/纯音乐段会原样进字幕与导出（文件 9 的垃圾即此因） */
      try { if (typeof LC_LEXICON !== "undefined" && LC_LEXICON.configure) LC_LEXICON.configure(liveSettings); } catch (e) {}
      const _keepRawLive = false;
      const filtLiveChunk = (rel, offset) => {
        if (!rel || !rel.chunks || !rel.chunks.length) return [];
        const out = [];
        for (const c of rel.chunks) {
          const txt = (c.text || "").trim();
          if (!txt) continue;
          const _t = LC_LEXICON.correct(toSimplified(txt));        // 系统误听纠错
          /* R296 幻觉硬过滤（不受 _keepRawLive 兜底影响）：循环幻觉不显示也不导出 */
          if (LC_LEXICON.isHallucination(_t)) continue;
          if (!_keepRawLive && !LC_LEXICON.isValid(_t)) continue;   // 散词/捏造/乱码/循环幻觉 → 直接丢弃（不显示也不导出）
          if (typeof isPlaceholderText === "function" && isPlaceholderText(_t)) continue; // (xx)(xx) 音效误识 → 丢弃
          const s = (c.start != null ? c.start : 0) + offset;
          const e = (c.end != null ? c.end : (c.start != null ? c.start : 0) + 2) + offset;
          out.push({ start: s, end: e, text: _t });
        }
        /* 同片内连续重复句去重（如模型把同一句识别两遍） */
        for (let k = out.length - 1; k > 0; k--) {
          if (out[k].text === out[k - 1].text) out.splice(k, 1);
        }
        return out;
      };
      let wasMuted = false, wasVol = 1, vEl = null;
      try {
        /* 1) 找到正在播放的 B站 主视频（B站播放器 <video>，可能多个，取正在播放/尺寸最大者）。
           「切视频自动重启」场景：新视频可能还在加载，等待重试（最多 ~8s），避免启动即失败；
           手动点击启动则只试一次，找不到立即报错提示用户。 */
        const findMainVideo = () => {
          const vs = Array.from(document.querySelectorAll("video")).filter((x) => (x.clientWidth || 0) > 50);
          return (vs.find((x) => !x.paused && x.readyState >= 2) || vs.sort((a, b) => (b.clientWidth || 0) - (a.clientWidth || 0))[0]) || null;
        };
        let v = findMainVideo();
        if (!v && this._liveRestartPending) {
          for (let tryI = 0; tryI < 10 && !v; tryI++) {
            await new Promise((r) => setTimeout(r, 800));
            v = findMainVideo();
          }
        }
        if (!v) throw new Error("未找到可捕获的视频元素（请先播放视频）");
        vEl = v;
        /* 确保正在播放（点击即用户手势，play 允许） */
        try { if (v.paused) await v.play(); } catch (e) {}
        /* 关键修复：Chrome 中 <video muted> 时 captureStream() 取出的音轨是静音（全零），
           模型必判"无语音"→整段空结果。捕获期间必须取消静音、音量拉满，才能拿到真实音轨。
           记录原状态，录制结束（onstop/finally）后再恢复，避免影响已停止的捕获流。 */
        wasMuted = v.muted; wasVol = v.volume;
        try { v.muted = false; if (v.volume === 0) v.volume = 1; } catch (e) {}
        await new Promise((r) => setTimeout(r, 300));
        if (!v.captureStream) { try { if (wasMuted) v.muted = true; v.volume = wasVol; } catch (e) {} throw new Error("该浏览器不支持音频捕获（captureStream 不可用）"); }
        let stream;
        try { stream = v.captureStream(); } catch (e) { try { if (wasMuted) v.muted = true; v.volume = wasVol; } catch (e2) {} throw new Error("captureStream 失败：" + ((e && e.message) || e)); }
        const audioTracks = stream.getAudioTracks();
        if (!audioTracks || !audioTracks.length) {
          stream.getTracks().forEach((x) => x.stop());
          try { if (wasMuted) v.muted = true; v.volume = wasVol; } catch (e) {}
          throw new Error("该视频没有可捕获的音频轨（可能是无声源）");
        }
        for (const t of audioTracks) {
          if (t.readyState !== "live") {
            stream.getTracks().forEach((x) => x.stop());
            throw new Error("视频音频轨道状态异常（" + t.readyState + "），请先手动播放视频几秒后再试");
          }
        }
        const useOffscreen = await ensureOffscreen();
        if (!useOffscreen) {
          /* offscreen 不可用（可能未重载扩展 / 文档未就绪）→ 回退本地单线程转写，仍可用，只是稍慢 */
          this.setStatus("🎤 实时字幕：offscreen 不可用，使用本地单线程推理（稍慢）…");
          if (!this.transcriber) this.transcriber = new WhisperTranscriber((txt, isErr, pct) => { this.setStatus(txt, isErr); this.setProgress(pct); showHud(pct, txt); });
          this.transcriber.settings = liveSettings || this._aiSettings; /* 实时用 tiny + 用户块长/过滤阈值 */
          const ready = await this.transcriber.ensureModel();
          if (!ready) {
            stream.getTracks().forEach((x) => x.stop());
            this.setStatus("本地模型加载已取消", true);
            this.setDot("err");
            return;
          }
        } else {
          this.setStatus("🎤 实时字幕：offscreen 多线程推理已就绪，准备录制…");
        }

        /* 2) 采集切片：WebAudio PCM 主路径（绕开 MediaRecorder 容器/mime/轨道状态坑）。
           主路径：AudioContext + createMediaElementSource(video)（B站播放器同款 API，MSE 视频可靠）
             → audio-worklet.js 采 Float32 PCM → 攒满 CHUNK_MS → 打包 16k WAV → queue.push(WAV Blob)。
           回退：createMediaElementSource 被站点占用 / AudioContext 失败
             → captureStream + MediaRecorder（默认构造优先 + start 自动重试）。 */
        const queue = [];
        let stopped = false;
        self._liveStop = false;
        let chunkIdx = 0;
        let captureMode = "";
        let stopCapture = null;
        self._liveStopCapture = null;
        try {
          const cap = await self._startWebAudioCapture(v);
          captureMode = "pcm";
          /* 关键：stopCapture 必须置 stopped=true（视频播完/取消/结束都靠它退出消费队列）。
             MediaRecorder 回退靠 onstop 置 stopped；PCM 路径没有事件，必须在 stop 时同步置位，
             否则视频播完后 while(!stopped||queue.length) 永远空转，实时字幕永不结束（R160 bug）。 */
          stopCapture = () => { stopped = true; try { cap.stop(); } catch (e) {} };
          self._liveStopCapture = stopCapture;
          let pcmChunks = [];
          let pcmFrames = 0;
          let diagFrames = 0, diagSq = 0, diagAnnounced = false;
          const SR = cap.sampleRate || 48000;
          /* 首片缩短到 6s：尽快出第一条字幕；出片后恢复正常片长（20s），积压时自适应加长到 30s（R178） */
          const OVERLAP_MS = 3000;     /* 块间重叠：保留上块尾 3s 拼到本块头，防边界半句被切（速度/质量兼得） */
          /* 静音跳过阈值：整块峰值低于此值视为静音，跳过重推理省算力。
             受「静音阈值」滑块驱动（越低越灵敏、越不丢段）：noSpeech=0→0.002(极灵敏) 1→0.052(宽松)。
             之前实时路径用硬编码 0.012，滑块完全无效（R204 修复）。 */
          const _nsLive = (liveSettings && liveSettings.noSpeech != null) ? liveSettings.noSpeech : 0.05;
          const SILENCE_PEAK = 0.002 + _nsLive * 0.05;
          const ADAPT_MAX_MS = 30000;  /* 积压自适应上限：队列积压时块长加到 30s 追进度 */
          let chunkTargetMs = 6000;
          const targetFrames = () => Math.max(1, Math.round(SR * chunkTargetMs / 1000));
          const overlapFrames = () => Math.round(SR * OVERLAP_MS / 1000);
          let tailBuf = new Float32Array(0); /* 重叠尾缓冲：每次出块后保留最后 3s，下一帧拼到块头作上下文 */
          /* 关键：worklet 回调（_startWebAudioCapture 内）送的是 self._livePcmCb，
             必须赋给 _livePcmCb 而不是 cap.onData（否则 PCM 被静默丢弃，队列永远攒不满 → 不出字幕） */
          const emitChunk = () => {
            const merged = new Float32Array(pcmFrames);
            let off = 0;
            for (const c of pcmChunks) { merged.set(c, off); off += c.length; }
            pcmChunks = []; pcmFrames = 0;
            /* 峰值检测（静音跳过）：整块峰值过低直接跳过重推理，仅保留重叠尾供下块上下文 */
            let peak = 0;
            for (let i = 0; i < merged.length; i++) { const a = merged[i] < 0 ? -merged[i] : merged[i]; if (a > peak) peak = a; }
            /* 锚点在「切块（开始攒该块音频）时」记录播放位置，而非出队时——避免 seek/出队延迟导致时间戳错位 */
            const anchorPlay = (v && isFinite(v.currentTime)) ? v.currentTime : 0;
            tailBuf = merged.slice(Math.max(0, merged.length - overlapFrames()));
            if (peak < SILENCE_PEAK) {
              self.setStatus("🎤 实时字幕：静音段已跳过（省算力）…", false);
              return;
            }
            try { queue.push({ wav: pcmToWav16k(merged, SR), anchorPlay, pcm: merged, sr: SR }); } catch (e) {}
            if (chunkTargetMs < CHUNK_MS) {
              chunkTargetMs = CHUNK_MS;
              self.setStatus("🎤 实时字幕：首片已送转写，之后按 " + (CHUNK_MS / 1000) + "s 续片跟进…");
            }
          };
          self._livePcmCb = (f32) => {
            if (stopped) return;
            /* 新积累周期开始（pcmFrames==0）时把重叠尾拼到块头；非首帧不重复拼 */
            if (pcmFrames === 0 && tailBuf.length) { pcmChunks.push(tailBuf); pcmFrames = tailBuf.length; tailBuf = new Float32Array(0); }
            pcmChunks.push(f32);
            pcmFrames += f32.length;
            /* 采集诊断：每 ~1s 报一次 RMS 音量；3s 内近似静音则提示（可能被接管/无声源） */
            diagFrames += f32.length;
            for (let i = 0; i < f32.length; i++) diagSq += f32[i] * f32[i];
            if (diagFrames >= SR) {
              diagFrames = 0;
              const rms = Math.sqrt(diagSq / SR); diagSq = 0;
              if (!diagAnnounced) {
                diagAnnounced = true;
                self.setStatus("🎤 实时字幕：采到音频（音量 " + (rms > 0.0001 ? Math.round(rms * 1000) / 1000 : "近零") + "）…");
              }
              if (rms < 0.005) self.setStatus("⚠ 采集到近乎静音（视频可能被静音或音频被页面接管），仍继续尝试…", false);
            }
            /* 积压自适应：队列≥3 时块长加到 30s 尽快追播放进度 */
            const tgt = (queue.length >= 3) ? ADAPT_MAX_MS : CHUNK_MS;
            if (chunkTargetMs !== tgt) chunkTargetMs = tgt;
            if (pcmFrames >= targetFrames()) emitChunk();
          };
          self.setStatus("🎤 实时字幕：WebAudio 采集 PCM 中（首片约 " + (chunkTargetMs / 1000) + "s 后开始转写）…");
        } catch (e) {
          /* —— 回退：captureStream + MediaRecorder（默认构造优先 + start 自动重试） —— */
          captureMode = "mr";
          const at0 = stream.getAudioTracks()[0];
          if (at0 && at0.muted) {
            self.setStatus("🎤 等待视频音频轨道就绪…", false);
            await new Promise((resolve) => {
              let done = false;
              const timer = setTimeout(finish, 5000);
              function finish() { if (!done) { done = true; clearTimeout(timer); at0.removeEventListener("unmute", onU); resolve(); } }
              function onU() { finish(); }
              at0.addEventListener("unmute", onU);
            });
          }
          const makeRec = () => {
            try { return new MediaRecorder(stream); }
            catch (e2) {
              const cands = ["audio/webm;codecs=opus", "audio/webm", ""];
              let lastErr = e2;
              for (const m of cands) {
                if (m && !MediaRecorder.isTypeSupported(m)) continue;
                try { return m ? new MediaRecorder(stream, { mimeType: m }) : new MediaRecorder(stream); }
                catch (e3) { lastErr = e3; }
              }
              throw lastErr;
            }
          };
          const wireRec = (r) => {
            r.ondataavailable = (ev) => { if (ev.data && ev.data.size) queue.push({ wav: ev.data, anchorPlay: (v && isFinite(v.currentTime)) ? v.currentTime : 0 }); };
            r.onerror = () => { stopped = true; self.setStatus("实时录制出错，已停止", true); };
            r.onstop = () => { stopped = true; try { stream.getTracks().forEach((x) => x.stop()); } catch (e2) {} };
          };
          let rec = makeRec();
          wireRec(rec);
          stopCapture = () => { try { rec.stop(); } catch (e2) {} };
          self._liveStopCapture = stopCapture;
          let started = false, lastStartErr = null;
          for (let attempt = 0; attempt < 3 && !started; attempt++) {
            if (attempt > 0) {
              await new Promise((r) => setTimeout(r, 600));
              try { rec = makeRec(); wireRec(rec); stopCapture = () => { try { rec.stop(); } catch (e2) {} }; self._liveStopCapture = stopCapture; } catch (e2) { lastStartErr = e2; break; }
            }
            try { rec.start(CHUNK_MS); started = true; }
            catch (e2) { lastStartErr = e2; }
          }
          if (!started) {
            stream.getTracks().forEach((x) => x.stop());
            throw new Error("采集启动失败：" + ((lastStartErr && lastStartErr.message) || lastStartErr) + "（可先手动播放视频几秒再点实时字幕）");
          }
          self.setStatus("🎤 实时字幕：容器录制中（WebAudio 不可用，已回退）…");
        }
        const endDetect = () => {
          if (stopped) return;
          if (v.ended || (v.duration && isFinite(v.duration) && v.currentTime >= v.duration - 0.3)) {
            if (stopCapture) { try { stopCapture(); } catch (e) {} }
            return;
          }
          setTimeout(endDetect, 500);
        };
        setTimeout(endDetect, 600);

        /* 进度动态统一（与完整转写一致）：实时字幕启动即显示进度条，随播放推进 */
        self.setProgress(0);

        /* 尾部重送：模型对密集语音 EOT 早停会丢块尾 → 把未覆盖尾部重送推理（治空洞，替代"小块"方案，R178） */
        const TAIL_RESEND_SEC = 4;
        const maybeResendTail = async (pcm, sr, offset, dur, abs) => {
          if (!pcm || !pcm.length) return; /* PCM 路径才有原始音频；MediaRecorder 回退无 pcm，跳过 */
          const last = abs[abs.length - 1];
          const blockEnd = offset + dur;                        /* 本块真实结束时间 */
          const coveredEnd = (last && last.end != null) ? last.end : blockEnd;
          if (blockEnd - coveredEnd <= TAIL_RESEND_SEC) return; /* 模型已覆盖到块尾附近，无早停，无需重送 */
          const tailN = Math.max(1, Math.floor(pcm.length * Math.min(1, TAIL_RESEND_SEC * sr / pcm.length)));
          const tailPcm = pcm.subarray(pcm.length - tailN);
          let tbuf;
          try { tbuf = await pcmToWav16k(tailPcm, sr).arrayBuffer(); } catch (e) { return; }
          if (!tbuf || !tbuf.byteLength) return;
          try {
            const rel2 = await self.transcribeOneChunk(tbuf, liveSettings, chunkIdx, useOffscreen);
            if (!rel2 || !rel2.chunks || !rel2.chunks.length) return;
            const tailDur = rel2.duration || TAIL_RESEND_SEC;
            const off2 = Math.max(coveredEnd - 0.2, blockEnd - tailDur); /* 尾部真实起点 */
            let abs2 = filtLiveChunk(rel2, off2);   /* 同样逐句过滤，循环/散词不入库 */
            abs2 = abs2.filter((c) => c.start >= coveredEnd - 0.5); /* 去重：丢弃与已覆盖区重叠的部分 */
            if (!abs2.length) return;
            self._aiCaps = (self._aiCaps || []).concat(abs2);
            const last2 = abs2[abs2.length - 1];
            if (last2 && last2.text) showLiveCaption(last2.text);
            self._aiCaps.sort((a, b) => (a.start || 0) - (b.start || 0)); /* [R346] 按视频进度（start）排序，避免 seek 跳变后字幕乱序 */
            self._scheduleCaptionRender(self._aiCaps, "🎤 实时字幕 · 已出 " + self._aiCaps.length + " 条（尾部补召）…", self._aiRunId);
          } catch (e) { /* 重送失败不阻断主流程 */ }
        };

        /* 3) 消费队列：逐片转录（串行，避免多片并发覆盖 offscreen 互斥状态） */
        let lastAnchorEnd = 0; /* seek 跳变兜底：记录上一块结束的播放位置（R171） */
        let cumOffset = null;  /* 连续偏移累加器：每块起点 = 上块真实结束，根治逐块独立反推的累积漂移（R+ 修"字幕快了/末尾乱序"） */
        while (!stopped || queue.length) {
          if (self._liveStop) { stopped = true; break; }
          if (!queue.length) { await new Promise((r) => setTimeout(r, 200)); continue; }
          const item = queue.shift();
          const blob = item.wav;
          const anchorPlay = (typeof item.anchorPlay === "number") ? item.anchorPlay : (v && isFinite(v.currentTime) ? v.currentTime : 0);
          const pcm16 = item.pcm, pcmSr = item.sr; /* 供尾部重送（PCM 主路径才有原始音频） */
          let buf;
          try { buf = await blob.arrayBuffer(); } catch (e) { continue; }
          if (!buf || !buf.byteLength) continue;
          chunkIdx++;
          try {
            const rel = await self.transcribeOneChunk(buf, liveSettings, chunkIdx, useOffscreen, chunkIdx === 1);
            if (rel && rel.chunks && rel.chunks.length) {
              /* 连续偏移（根治"字幕快了 / 末尾乱序"）：
                 旧逻辑每块独立用 anchorPlay - dur 反推起点，dur 取模型自报时长；模型对带静音/重叠的
                 WAV 自报时长偶发偏大/偏小 → 逐块累积漂移，越往后整体越"快"，且尾部重送块落点错位 →
                 末尾出现时间轴错乱的字幕。新逻辑：每块起点 = 上一块真实结束（严格首尾相接），
                 杜绝累积漂移；首块用锚点回推对齐视频起点；seek 跳变(>5s)则按当前播放位置重锚。 */
              const _rawDur = (rel.duration && isFinite(rel.duration) && rel.duration > 0.1) ? rel.duration : (CHUNK_MS / 1000);
              /* 权威时长 = 本块实际采集到的 PCM 长度 / 采样率（与转给模型的音频等长，重采样不改时长）。
                 模型自报 rel.duration 对带静音/重叠的 WAV 偶发偏大偏小，绝不能用于时间轴；
                 拿不到 pcm（MediaRecorder 回退）才退而用自报时长并夹到合理区间防飞偏。 */
              const _capDur = (pcm16 && pcm16.length && pcmSr) ? (pcm16.length / pcmSr) : 0;
              const dur = _capDur > 0.1 ? _capDur : ((_rawDur < 5 || _rawDur > 40) ? (CHUNK_MS / 1000) : _rawDur);
              let offset;
              const prevEnd = (lastAnchorEnd > 0) ? lastAnchorEnd : null;
              if (cumOffset == null) {
                offset = Math.max(0, anchorPlay - dur);
              } else if (prevEnd != null && Math.abs(anchorPlay - prevEnd) > 5) {
                /* seek：本块锚点与上块结束脱节，按当前播放位置重锚，避免整体飞偏 */
                offset = Math.max(0, anchorPlay - dur);
              } else {
                offset = cumOffset; /* 严格与上块首尾相接，无累积漂移 */
              }
              cumOffset = offset + dur;
              lastAnchorEnd = cumOffset;
              const abs = filtLiveChunk(rel, offset);   /* 逐句过滤：循环/散词/音效误识直接丢弃（与音频路径一致） */
              if (!abs.length) continue;               /* 整片被过滤（如纯静音/BGM）→ 不入库、不显示 */
              self._aiCaps = (self._aiCaps || []).concat(abs);
              const last = abs[abs.length - 1];
              if (last && last.text) showLiveCaption(last.text); /* 即时反馈：最新一句推到实时字幕条 */
              /* 进度动态统一（与完整转写一致规则）：进度条=视频播放进度，状态带「已覆盖 xx / 共 yy」+ 自动秒表 */
              const _durV = (v.duration && isFinite(v.duration)) ? v.duration : 0;
              self.setProgress(_durV > 0 ? Math.min(100, Math.round((v.currentTime / _durV) * 100)) : null);
              const _posTxt = fmtClock(v.currentTime) + (_durV > 0 ? " / " + fmtClock(_durV) : "");
              self._aiCaps.sort((a, b) => (a.start || 0) - (b.start || 0)); /* [R346] 按视频进度（start）排序，避免 seek 跳变后字幕乱序 */
              self._scheduleCaptionRender(self._aiCaps, "🎤 实时字幕 · 已出 " + self._aiCaps.length + " 条 · 已覆盖 " + _posTxt, self._aiRunId);
              /* 尾部重送：模型 EOT 早停丢块尾 → 把未覆盖尾部重送推理（治空洞） */
              await maybeResendTail(pcm16, pcmSr, offset, dur, abs);
            }
          } catch (e) {
            if (/cancelled/.test(e.message || "")) { stopped = true; break; }
            console.warn("[BiliCC] 实时单片转写失败:", e && e.message);
          }
        }
        finishTranscribeHud(0);
        self._transcribing = false; self.setProgress(null); /* 隐藏进度条 */
        if (!(self._aiCaps && self._aiCaps.length)) {
          self.setStatus("实时字幕无结果：捕获到的音轨可能为空（视频被静音）或为纯音乐/BGM。请确认视频非静音，或改用 ⚙ 设置→开始转字幕 完整转写", true);
          self.setDot("err");
        } else {
          /* 与离线一致：完成时扫描空洞（实时同样可能因静音阈值/模型 EOT 早停漏段），让用户知道哪里漏识 */
          const liveGap = this._aiGapNote(this._aiCaps, (v && isFinite(v.duration)) ? v.duration : 0);
          this.setStatus("🎤 实时字幕结束 · 共 " + (this._aiCaps || []).length + " 条（可导出 SRT/VTT/TXT）" + (liveGap ? " ·" + liveGap : "") + transcribeElapsedNote());
          this.setDot("on");
          this._autoExportLog();   /* 自动日志：静默落盘（silent），不覆盖上面的完成提示 */
        }
      } catch (e) {
        if (/cancelled/.test(e.message || "")) { this.setStatus("实时字幕已取消", true); }
        else {
          console.warn("[BiliCC] 实时字幕失败:", e && e.message);
          this.setStatus("实时字幕失败：" + (e.message || e) + "（可改用 ⚙ 字幕识别设置 → 开始转字幕 走完整下载转写）", true);
          this.setDot("err");
        }
      } finally {
        try { if (vEl && wasMuted) vEl.muted = true; if (vEl) vEl.volume = wasVol; } catch (e) {}
        /* 停止采集（PCM 断节点 / MediaRecorder stop），避免后台继续录制 */
        if (stopCapture) { try { stopCapture(); } catch (e) {} }
        this._liveStopCapture = null; this._livePcmCb = null;
        this._transcribing = false;
        setNativeSubtitleHidden(false); /* [R346] 实时识别结束，恢复 B站 原生字幕 */
        /* 终态最终渲染：先取消 120ms 防抖定时器，同步把最后一帧（含尾部补召）写入 allCaptions，
           再置 _aiFinalized。否则 finally 抢先置位会令晚到的防抖渲染被 _appendCaptions 守卫丢弃，
           导致导出 SRT/VTT/TXT 丢失实时转写的最后约一片（~20s）字幕（竞态 Bug）。 */
        try { if (this._capRenderTimer) { clearTimeout(this._capRenderTimer); this._capRenderTimer = null; } } catch (e) {}
        if (this._aiCaps && this._aiCaps.length) {
          try {
            this._aiCaps.sort((a, b) => (a.start || 0) - (b.start || 0)); /* [R346] 终态也按视频进度排序，导出 SRT 严格时间序 */
            this._appendCaptions(this._aiCaps, "🎤 实时字幕结束 · 共 " + this._aiCaps.length + " 条（可导出 SRT/VTT/TXT）" + transcribeElapsedNote(), this._aiRunId);
          } catch (e) {}
        }
        this._aiFinalized = true;
        try { this.busy = false; this.setProgress(null); } catch (e) {} /* 兜底隐藏进度条（异常/取消也清） */
        if (btn) btn.disabled = false;
        if (cancelBtn) cancelBtn.style.display = "none";
        /* 切视频自动跟随：stopActiveSessions（路由切换 BVid 变化）置了 _liveAutoRestart →
           本会话优雅结束后延迟重启实时字幕，自动绑定新视频音频（打开新地址自动更换识别对象）。
           重启后 transcribeLive 内 _liveRestartPending 等待新视频元素就绪；只重启一次，防循环。 */
        if (this._liveAutoRestart) {
          this._liveAutoRestart = false;
          this._liveRestartPending = true;
          const restart = () => { this._liveRestartPending = false; try { this.transcribeLive(); } catch (e) {} };
          setTimeout(restart, 500);
        } else {
          this._liveRestartPending = false;
        }
        this._liveAutoFollow = false; /* 会话结束（无论是否重启）关闭跟随开关；重启后的新会话会重新开启 */
      }
    }

    /* 把一段实时录制的音频送 offscreen 多线程转写，返回 { chunks, duration }（相对时间戳）。
       复用 transcribe-upload 协议（base64 分块上传，offscreen 收齐后整体推理单片）。 */
    transcribeOneChunk(buf, settings, idx, useOffscreen, firstChunk) {
      const self = this;
      /* 实时降线程：避免 offscreen 多线程占满 CPU 导致视频/页面卡顿。
         tiny 单实例下 1~2 线程已远快于实时（实测 1 线程≈12.7x 实时），降线程对速度几乎无感、流畅度大增。
         cores<=4（弱机）→ 1 线程（留 3 核给页面）；>4 核 → 2 线程。仅影响实时路径（离线走另一通道，保持 4 线程）。 */
      const _cores = (typeof navigator !== "undefined" && navigator.hardwareConcurrency > 0) ? navigator.hardwareConcurrency : 4;
      const _liveThreads = _cores <= 4 ? 1 : 2;
      let effSettings = (settings && (settings.threads == null || settings.threads > _liveThreads))
        ? Object.assign({}, settings, { threads: _liveThreads }) : settings;
      /* F3 看门狗自愈：安全模式下实时分片也强制单线程，保证稳定完成 */
      if (self._aiSafeMode) effSettings = Object.assign({}, effSettings, { threads: 1 });
      /* offscreen 不可用 → 本地单线程兜底：webm/opus 片段 decodeAudioData 可直接解，transcribeBuffer 内部重采样 16k + Whisper，
         返回相对本片的 {chunks, duration}，与 offscreen 协议同构，上层用 endPlay 还原绝对时间轴。 */
      if (!useOffscreen) {
        return new Promise((resolve, reject) => {
          (async () => {
            try {
              if (!self.transcriber) self.transcriber = new WhisperTranscriber((txt, isErr, pct) => { self.setStatus(txt, isErr); self.setProgress(pct); showHud(pct, txt); });
              const res = await self.transcriber.transcribeBuffer(buf);
              resolve({ chunks: res.chunks || [], duration: res.duration || 10 });
            } catch (e) { reject(e); }
          })();
        });
      }
      return new Promise((resolve, reject) => {
        const reqId = "L" + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
        self._liveReqId = reqId;
        const sender = makeUploadSender(reqId, effSettings); /* 级别三：port 点对点传分块，避免 sendMessage 广播 */
        let settled = false;
        const done = (fn, v) => { if (!settled) { settled = true; clearTimeout(timer); chrome.runtime.onMessage.removeListener(listener); try { sender.close(); } catch (e) {} fn(v); } };
        /* 单片超时：普通片 3 分钟足够；但实时第一片需先下载 tiny 模型（慢网可能 >3 分钟），
           超时会被判失败丢弃该片（后片能恢复，但丢首 ~20s）。首片放宽到 10 分钟，确保模型下载完成。 */
        const timer = setTimeout(() => { if (!settled) { settled = true; chrome.runtime.onMessage.removeListener(listener); try { sender.close(); } catch (e) {} reject(new Error("单片转写超时（" + (firstChunk ? "10" : "3") + " 分钟）")); } }, (firstChunk ? 10 : 3) * 60 * 1000);
        const listener = (msg) => {
          if (!msg || typeof msg !== "object") return;
          if (msg.reqId !== undefined && msg.reqId !== reqId) return;
          if (msg.type === "transcribe-status") {
            if (msg.isErr) { const dg = fmtDiag(msg.diag); done(reject, new Error((msg.text || "转写失败") + (dg ? " ｜诊断：" + dg : ""))); }
            else self.setStatus("🎤 实时字幕 · 第 " + idx + " 片：" + (msg.text || "") + (self._liveRtf ? " · 实时率 " + (1 / self._liveRtf).toFixed(2) + " 倍" : ""));
          } else if (msg.type === "transcribe-done") {
            if (msg.rtf != null) { self._liveRtf = msg.rtf; _learnRtf(_execSettingsForCalib(self._liveSettings || self._aiSettings, msg.duration), msg.rtf); }
            if (self._liveRtf) self.setStatus("🎤 实时字幕 · 第 " + idx + " 片完成 · 实时率 " + (1 / self._liveRtf).toFixed(2) + " 倍");
            done(resolve, { chunks: (msg.chunks || []), duration: msg.duration || 0 });
          } else if (msg.type === "transcribe-error") {
            try { self._logEvt("error", { message: msg.message || null, diag: msg.diag || null }); } catch (e) {}
            const dg = fmtDiag(msg.diag); done(reject, new Error((msg.message || "转写失败") + (dg ? " ｜诊断：" + dg : "")));
          }
        };
        chrome.runtime.onMessage.addListener(listener);
        const CH = 1024 * 1024; const total = buf.byteLength;
        (async () => {
          try { await sender.ready(); } catch (e) {}
          let seq = 0;
          for (let off = 0; off < total; off += CH) {
            const len = Math.min(CH, total - off);
            const u8 = new Uint8Array(buf, off, len);
            seq++;
            try { sender.post(u8, seq, total, off + len >= total); }
            catch (e) { done(reject, new Error("上传失败：" + ((e && e.message) || e))); return; }
          }
        })();
      });
    }

    async loadSubtitleFile(file) {
      const text = await file.text();
      const name = (file.name || "").toLowerCase();
      let captions = [];
      try {
        if (name.endsWith(".srt") || name.endsWith(".vtt")) {
          captions = parseTimeText(text);
        } else if (name.endsWith(".ass")) {
          captions = parseAss(text);
        } else {
          captions = text.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)
            .map((s, i) => ({ start: i * 3, end: i * 3 + 3, text: s }));
          this.loadCaptions(captions, "TXT 无时间轴，按 3 秒/条 估算（仅列表，不同步）", false);
          return;
        }
      } catch (e) {
        this.setStatus("字幕解析出错：" + (e.message || e), true);
        return;
      }
      if (!captions.length) {
        this.setStatus("未解析到有效字幕条目（支持 SRT / VTT / ASS）", true);
        return;
      }
      this.loadCaptions(captions, "已加载 " + file.name + " · " + captions.length + " 条 · 随进度高亮", false);
    }

    exportSub(fmt) {
      if (!this.allCaptions.length) { this.setStatus("暂无字幕可导出", true); return; }
      /* 导出前归一化：修「时间戳无序 / 重复 / 错位嵌入」。
         转写中 allCaptions 是流式累积的原始段（段边界重叠、乱序、时间戳非单调）；
         即便最终 loadCaptions 已归一化，导出按钮在转写中可用 → 必须在此兜底再归一遍。
         normalizeChunks 幂等，重复调用安全。 */
      const caps = LC_LEXICON.normalizeChunks(this.allCaptions);
      let content = "";
      if (fmt === "srt") {
        content = caps.map((c, i) => `${i + 1}\n${fmtSrt(c.start)} --> ${fmtSrt(c.end)}\n${c.text}`).join("\n\n") + "\n";
      } else if (fmt === "vtt") {
        content = "WEBVTT\n\n" + caps.map((c) => `${fmtVtt(c.start)} --> ${fmtVtt(c.end)}\n${c.text}`).join("\n\n") + "\n";
      } else {
        content = caps.map((c) => c.text).join("\n");
      }
      const safeTitle = (this.el && this.el.title && this.el.title.textContent) || (this._bvTitle || "") || "bilibili";
      const filename = safeTitle.replace(/[\\/:*?"<>|]/g, "_") + "." + fmt;
      const blob = new Blob([content], { type: "text/plain;charset=utf-8" });
      /* 走 saveBlobAsFile：优先 chrome.downloads.download，避免 <a download> 在 B 站等页面被 CSP 静默拦截（视频下载那次已验证）。 */
      saveBlobAsFile(blob, filename).then(() => {
        this.setProgress(null); /* 导出即强制关闭进度条（无论转写是否仍在进行） */
        this.setStatus("已导出 " + fmt.toUpperCase() + "（" + caps.length + " 条" + (this._transcribing ? "· 转写中可重复导出当前已识别部分" : "") + "）");
      }).catch((e) => {
        console.error("[BiliCC] 导出字幕失败:", e);
        this.setStatus("导出失败：" + (e && e.message ? e.message : e), true);
      });
    }

    /* 一键导出运行日志：当前字幕设置配置 + 字幕内容 + 消息过程变化记录（JSON）。
       用于排查「识别不准 / 没出字 / 中途中断」等问题；与导出 SRT 走同一 saveBlobAsFile 落盘通道。 */
    async exportLog(saveAs, silent) {
      const self = this;
      const title = (this.el && this.el.title && this.el.title.textContent) || this._bvTitle || "";
      const meta = {
        exportedAt: new Date().toISOString(),
        url: (location && location.href) || "",
        title: title,
        userAgent: (navigator && navigator.userAgent) || ""
      };
      let storage = {};
      try {
        storage = await new Promise((res) => {
          try {
            chrome.storage.local.get(
              ["lc_ai_settings", "lc_pb_mode", "lc_pb_pos", "lc_dl_mode", "lc_rtf_calib_v1", "lc_pb_cfg"],
              (r) => res(r || {})
            );
          } catch (e) { res({}); }
        });
      } catch (e) {}
      const subtitles = LC_LEXICON.normalizeChunks(this.allCaptions || []);
      const payload = {
        meta,
        settings: {
          aiSettings: this._aiSettings || null,   /* 当前生效的字幕识别设置（模型/线程/语言/过滤等） */
          storage                                    /* 持久化的相关配置（字幕条位置/模式/下载方式/校准） */
        },
        subtitleCount: subtitles.length,
        subtitles,
        eventLog: (this._log || []).slice(),         /* 消息过程变化：状态文本/进度/转写起止/错误，按时间排序 */
        flowMonitor: (this._flow) ? this._flow.snapshot() : null   /* 实时步骤监测快照：各步实际状态/耗时 + AI 判定(verdicts)，卡死时直接看这里 */
      };
      let json;
      try { json = JSON.stringify(payload, null, 2); }
      catch (e) { json = JSON.stringify({ meta, error: "序列化失败：" + (e && e.message), eventLog: (this._log || []).slice() }); }
      const safeTitle = (title || "bilibili").replace(/[\\/:*?"<>|]/g, "_");
      const bare = "bili-cc-log_" + safeTitle + "_" + Date.now() + ".json";
      /* saveAs=true（自动日志触发）：弹系统「另存为」对话框让用户自选绝对路径，文件名不带 log/ 前缀；
         saveAs=false（手动点按钮）：静默落到浏览器默认下载目录的 log/ 子文件夹 */
      const filename = saveAs ? bare : ("log/" + bare);
      const blob = new Blob([json], { type: "application/json;charset=utf-8" });
      saveBlobAsFile(blob, filename).then(() => {
        if (silent) return;   /* 自动导出：静默落盘，不刷状态栏（避免覆盖完成提示） */
        /* 导出完成：可折叠摘要（默认收起，点 ▸ 展开看过程记录 / 字幕明细），
           与完成提示同一套交互，长列表不挡字幕条；JSON eventLog 仍含全部记录。 */
        const evlog = (self._log || []);
        self._logCompletionSuppressed = true;   /* 导出提示本身不进日志，避免自引用 */
        const det = evlog.map((e) => {
          const d = e.detail || {};
          const when = new Date(e.t).toLocaleTimeString();
          if (e.kind === "completion") {
            const dl = (d.detail || "").split("\n").map((x) => "    " + x).join("\n");
            return "[" + when + "] 完成：" + d.summary + (dl ? "\n" + dl : "");
          }
          if (e.kind === "diag") {
            return "[" + when + "] 【" + (d.tag || "诊断") + "】" + (d.text || "");
          }
          let line = "[" + when + "] " + e.kind;
          if (d.text != null) line += "：" + d.text;
          else if (d.pct != null) line += "：" + d.pct + "%";
          return line;
        }).join("\n");
        const summary = "已导出运行日志（" + evlog.length + " 条过程记录 · " + subtitles.length + " 条字幕）";
        self.setStatus("", false, { summary: summary, detail: det || "（无过程记录）" });
      }).catch((e) => {
        if (silent) return;   /* 自动导出失败也静默，不影响用户看完成提示 */
        self.setStatus("日志导出失败：" + (e && e.message ? e.message : e), true);
      });
    }

    /* 勾选「自动日志」时，在转写（完整/实时）完成后自动导出一次运行日志。
       静默落盘（saveAs=false）→ 写入浏览器默认下载目录的 log/ 子文件夹；
       该子文件夹已用目录联接(junction)映射到 C:\Users\T\WorkBuddy\2026-08-06-16-50-40\bili-cc-ext\log，
       即文件物理落在用户指定地址，全程不弹「另存为」对话框。 */
    _autoExportLog() {
      if (!this._autoLog) return;
      try { this.exportLog(false, true); } catch (e) { console.warn("[BiliCC] 自动导出日志失败:", e); }
    }

    resetForRoute() {
      this.allCaptions = [];
      this.captions = [];
      this.audioBlob = null;
      this.curAudioItem = null;
      this.audioItems = [];
      this.videoItems = [];
      this.chapters = [];
      /* SPA 换视频：清掉实时采集的旧 MediaElementSource 缓存，下个视频会为当前元素重建（否则采集旧源静音） */
      this._liveMediaSrc = null; this._liveMediaSrcEl = null;
      this.closeVideoDialog();
      this.el.langSel.style.display = "none";
      this.el.search.value = "";
      if (this.listen && this.video) {
        try { this.video.removeEventListener("timeupdate", this.listen); } catch (e) {}
      }
      this.listen = null;
      hidePlaybackCaption(); /* SPA 换视频：播放字幕条一并隐藏（新视频重解析后再显示） */
      this.renderList();
    }
    /* SPA 切到不同视频时彻底终止当前会话：停止实时采集 + 取消正在进行的离线路径转写，
       避免旧（已脱离文档的）视频音频被继续采集、转写并塞进新面板产生垃圾字幕（泄漏/竞态 Bug）。
       旧的转写 promise 会因 cancel/stop 自然结束，其 finally 仅做清理，不会渲染陈旧字幕（已清空 _aiCaps）。 */
    stopActiveSessions() {
      try {
        /* [R321b] 在线按需识别：路由切换直接停（不自动重启，重启靠用户再点「⚡ 实时字幕」） */
        if (this._online) this.stopOnline();
        /* 实时字幕跟随：若当前是「用户主动开启的实时字幕」且正在运行 → 路由切换（打开新地址）时
           允许自动重启并绑定新视频（transcribeLive 的 finally 检测 _liveAutoRestart 后自动重启）。
           离线/上传/取消按钮（3070 行）不置此标志 → 保持原有"切换即停止"行为。 */
        const wasLive = !!this._liveAutoFollow && this._transcribing;
        /* 1) 实时采集：立即置停止标志 + 调 stopCapture（PCM 断节点 / MediaRecorder stop） */
        this._liveStop = true;
        if (this._liveStopCapture) { try { this._liveStopCapture(); } catch (e) {} }
        this._livePcmCb = null;
        this._liveStopCapture = null;
        /* 2) 取消离线路径（B站视频页 + 通用页）正在进行的 offscreen 转写 */
        if (this._aiReqId) { try { chrome.runtime.sendMessage({ type: "transcribe-cancel", reqId: this._aiReqId }); } catch (e) {} }
        if (this._genReqId) { try { chrome.runtime.sendMessage({ type: "transcribe-cancel", reqId: this._genReqId }); } catch (e) {} }
        /* 实时在途单片也需取消：否则路由切换后旧片仍在 offscreen 占用推理、延迟新会话首片 */
        if (this._liveReqId) { try { chrome.runtime.sendMessage({ type: "transcribe-cancel", reqId: this._liveReqId }); } catch (e) {} }
        this._transcribing = false;
        this.busy = false;
        this._aiFinalized = true;
        this._aiCaps = [];
        this._genCaps = [];
        if (wasLive) this._liveAutoRestart = true; /* 交给 transcribeLive 的 finally 优雅重启 */
        setNativeSubtitleHidden(false); /* [R346] 全局停会话兜底：恢复 B站 原生字幕 */
      } catch (e) {}
    }
  }

  /* ===================== 通用 AI 转字幕（非 B 站网页，平台无关） =====================
     任何带 <video> 的页面都可一键把视频音频转成字幕。
     音频来源优先级：
       1) <video>.src/.currentSrc 是 http 直链 → background 代理下载（快）
       2) blob:/MSE 流 → captureStream()+MediaRecorder 静音播放录制（1x 实时）
     转写复用 offscreen 多线程推理（跨平台，与 B 站无关）。结果渲染到独立悬浮字幕面板。 */
  /* 收集所有 video：穿透 shadow DOM（小红书等 SPA 常把播放器放进 shadowRoot） */
  function collectAllVideos(root) {
    const out = [];
    const walk = (node) => {
      if (!node) return;
      if (node.nodeName === "VIDEO") out.push(node);
      if (node.querySelectorAll) {
        try {
          node.querySelectorAll("video").forEach((v) => { if (!out.includes(v)) out.push(v); });
        } catch (e) {}
      }
      /* 穿透 shadow root */
      if (node.shadowRoot) walk(node.shadowRoot);
      /* 子节点递归（含非元素节点） */
      if (node.children) Array.from(node.children).forEach((c) => walk(c));
    };
    walk(root || document);
    return out;
  }

  function findGenericVideo() {
    const all = collectAllVideos(document).filter((v) => {
      const s = v.currentSrc || v.src || "";
      return !!s;
    });
    if (!all.length) {
      /* 兜底：同源 iframe 里找（部分站点把播放器放 iframe） */
      try {
        for (const f of window.frames) {
          try {
            const v = f.document && f.document.querySelector && f.document.querySelector("video");
            if (v && (v.currentSrc || v.src)) return v;
          } catch (e) {}
        }
      } catch (e) {}
      return document.querySelector("video") || null;
    }
    /* 排序：非 blob 直链优先（能直接下载）→ 面积大优先 → 已加载优先 → 正在播放优先 → 时长长优先 */
    return all.sort((a, b) => {
      const aBlob = (a.currentSrc || a.src || "").startsWith("blob:") ? 0 : 1;
      const bBlob = (b.currentSrc || b.src || "").startsWith("blob:") ? 0 : 1;
      const aArea = (a.videoWidth || 0) * (a.videoHeight || 0);
      const bArea = (b.videoWidth || 0) * (b.videoHeight || 0);
      const aReady = a.readyState;
      const bReady = b.readyState;
      const aPlay = a.paused ? 0 : 1;
      const bPlay = b.paused ? 0 : 1;
      const aDur = a.duration && isFinite(a.duration) ? a.duration : 0;
      const bDur = b.duration && isFinite(b.duration) ? b.duration : 0;
      return (bBlob - aBlob) || (bArea - aArea) || (bReady - aReady) || (bPlay - aPlay) || (bDur - aDur);
    })[0];
  }

  class GenericTranscriber {
    constructor() {
      this.panel = null;
      this.video = null;
      this.busy = false;
    }

    ensureFab() {
      if (document.getElementById("lc-gen-fab")) return;
      const fab = document.createElement("button");
      fab.id = "lc-gen-fab";
      fab.textContent = "🎤";
      fab.title = "本地 AI 音频转字幕（所有视频平台可用）";
      const s = document.createElement("style");
      s.id = "lc-gen-style";
      s.textContent = `
        #lc-gen-fab{
          position:fixed; right:20px; bottom:84px; z-index:2147483646;
          width:46px; height:46px; border-radius:50%; border:none; cursor:pointer;
          background:#5b5bd6; color:#fff; font-size:19px;
          box-shadow:0 4px 14px rgba(91,91,214,.45); display:flex; align-items:center; justify-content:center;
          transition:transform .2s, box-shadow .2s;
        }
        #lc-gen-fab:hover{ transform:scale(1.08); box-shadow:0 6px 20px rgba(91,91,214,.6); }
        #lc-gen-panel{
          position:fixed; right:20px; bottom:140px; z-index:2147483646;
          width:360px; max-height:60vh; display:flex; flex-direction:column;
          background:#1e1e1e; color:#eee; border:1px solid #444; border-radius:10px;
          box-shadow:0 8px 28px rgba(0,0,0,.5); overflow:hidden; font:13px/1.5 system-ui,sans-serif;
        }
        #lc-gen-panel.hide{ display:none; }
        #lc-gen-panel .g-head{
          display:flex; align-items:center; gap:8px; padding:8px 12px;
          background:#2a2a2a; border-bottom:1px solid #444; flex:0 0 auto;
        }
        #lc-gen-panel .g-head .g-title{ font-weight:500; flex:1; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
        #lc-gen-panel .g-head button{ background:none; border:none; color:#bbb; cursor:pointer; font-size:15px; }
        #lc-gen-panel .g-status{ padding:6px 12px; color:#9ecbff; font-size:12px; flex:0 0 auto; border-bottom:1px solid #333; }
        #lc-gen-panel .g-aisettings{ padding:10px 14px; background:rgba(255,255,255,0.03); max-height:64vh; overflow-y:auto; }
        #lc-gen-panel .ai-modal-backdrop{ position:fixed; inset:0; background:rgba(0,0,0,.55); display:flex; align-items:center; justify-content:center; z-index:2147483646; }
        #lc-gen-panel .ai-modal{ width:560px; max-width:96vw; max-height:84vh; background:#161b22; border:1px solid rgba(255,255,255,.12); border-radius:14px; display:flex; flex-direction:column; box-shadow:0 14px 44px rgba(0,0,0,.55); overflow:hidden; }
        #lc-gen-panel .ai-modal-head{ display:flex; align-items:center; justify-content:space-between; padding:12px 16px; background:#1c232d; border-bottom:1px solid rgba(255,255,255,.1); }
        #lc-gen-panel .ai-modal-head span{ font-size:15px; font-weight:700; color:#e8eaf3; }
        #lc-gen-panel .ai-modal-x{ background:none; border:none; color:#9aa4b2; font-size:22px; line-height:1; cursor:pointer; padding:0 4px; }
        #lc-gen-panel .ai-modal-x:hover{ color:#fff; }
        #lc-gen-panel .ai-modal-tabs{ display:flex; gap:8px; padding:10px 16px 0; background:#1c232d; }
        #lc-gen-panel .ai-modal-tab{ flex:1; padding:9px 0; font-size:13px; color:#b6c0cf; background:#232c38; border:1px solid rgba(255,255,255,.1); border-bottom:none; border-radius:9px 9px 0 0; cursor:pointer; }
        #lc-gen-panel .ai-modal-tab.active{ color:#00a1d6; background:#161b22; font-weight:700; }
        #lc-gen-panel .ai-modal-body{ padding:12px 16px 14px; overflow-y:auto; background:#161b22; }
        #lc-gen-panel .ai-modal-body .ai-set-actions{ margin-top:14px; padding-top:12px; border-top:1px solid rgba(255,255,255,.1); display:flex; justify-content:center; gap:8px; }
        #lc-gen-panel .ai-est-time{ position:sticky; top:0; z-index:25; display:flex; align-items:center; justify-content:space-between; padding:10px 16px; margin:8px 16px; background:rgba(0,161,214,.16); border:1px solid rgba(0,161,214,.25); border-radius:8px; font-size:14px; color:rgba(255,255,255,.9); white-space:nowrap; overflow:hidden; text-overflow:ellipsis; backdrop-filter:blur(6px) }
        #lc-gen-panel .ai-est-time .ai-est-label{ font-weight:600 }
        #lc-gen-panel .ai-est-time .ai-est-val{ color:#00d2ff; font-weight:700 }
        #lc-gen-panel .ai-est-time .ai-est-info{ display:inline-flex; align-items:center; justify-content:center; width:16px; height:16px; margin-left:5px; border-radius:50%; background:rgba(0,210,255,.15); color:#00d2ff; font-size:11px; font-weight:700; cursor:help }
        #lc-gen-panel .ai-est-time .ai-est-reset{ margin-left:8px; padding:1px 7px 2px; font-size:11px; line-height:1; color:rgba(255,255,255,.75); background:rgba(255,255,255,.08); border:1px solid rgba(255,255,255,.15); border-radius:10px; cursor:pointer }
        #lc-gen-panel .ai-est-time .ai-est-reset:hover{ background:rgba(255,255,255,.15); color:#fff }
        #lc-gen-panel .ai-set-actions button{ font-size:13px; padding:8px 14px; border-radius:8px; cursor:pointer; border:none; }
        #lc-gen-panel .ai-set-row{ display:flex; align-items:flex-start; gap:10px; margin:10px 0; font-size:14px; line-height:1.45 }
        #lc-gen-panel .ai-set-label{ flex:none; width:86px; color:#eee; font-weight:600; padding-top:2px }
        #lc-gen-panel .ai-set-row[data-tip]{ cursor:help }
        #lc-gen-panel .ai-set-row.is-engine-disabled { opacity: .42; cursor: not-allowed; }
        #lc-gen-panel .ai-engine-hint { display: block; width: 100%; margin-top: 2px; font-size: 11px; color: #ffb454; line-height: 1.3; }
        #lc-gen-panel .ai-tip{ position:fixed; z-index:2147483647; max-width:320px; background:#0f1420; color:#e8eaf3; border:1px solid #3a4150; border-radius:8px; padding:9px 11px; font-size:12.5px; line-height:1.55; box-shadow:0 8px 24px rgba(0,0,0,.45); pointer-events:none; opacity:0; transition:opacity .12s; white-space:pre-line; word-break:break-word }
        #lc-gen-panel .ai-tip.show{ opacity:1 }
        #lc-gen-panel .ai-presets{ display:flex; flex-wrap:wrap; align-items:center; gap:6px; padding:10px 16px; background:#1c232d; border-bottom:1px solid rgba(255,255,255,.1) }
        #lc-gen-panel .ai-presets-label{ font-size:12px; color:#9aa4b2; margin-right:2px }
        #lc-gen-panel .ai-preset{ padding:6px 12px; font-size:13px; border-radius:7px; border:1px solid rgba(255,255,255,.18); background:#232c38; color:#cdd6e3; cursor:pointer }
        #lc-gen-panel .ai-preset:hover{ border-color:#00a1d6; color:#fff }
        #lc-gen-panel .ai-preset.active{ background:#00a1d6; border-color:#00a1d6; color:#06222e; font-weight:700 }
        #lc-gen-panel .ai-preset.user{ box-shadow: inset 0 0 0 2px #f0a020 }
        #lc-gen-panel .ai-preset-list{ display:flex; flex-wrap:wrap; gap:4px; align-items:center }
        #lc-gen-panel .ai-preset-item{ display:inline-flex; align-items:stretch }
        #lc-gen-panel .ai-preset-edit{ padding:6px 7px; font-size:12px; border-radius:0 7px 7px 0; border:1px solid rgba(255,255,255,.18); border-left:none; background:#2b3543; color:#9aa4b2; cursor:pointer }
        #lc-gen-panel .ai-preset-edit:hover{ color:#fff; border-color:#00a1d6 }
        #lc-gen-panel .ai-preset-item .ai-preset{ border-radius:7px 0 0 7px }
        #lc-gen-panel .ai-preset-edit.editing{ background:#f0a020; color:#2a1a00; border-color:#f0a020 }
        #lc-gen-panel .ai-preset-editbar{ display:flex; flex-wrap:wrap; align-items:center; gap:8px; margin-top:8px; padding:7px 10px; background:#232c38; border:1px dashed rgba(255,255,255,.18); border-radius:8px }
        #lc-gen-panel .ai-preset-editing{ font-size:12px; color:#9aa4b2 }
        #lc-gen-panel .ai-preset-editing b{ color:#f0a020 }
        #lc-gen-panel .ai-preset-save{ padding:5px 10px; font-size:12px; border-radius:7px; border:1px solid #2ec27e; background:#1b3a2c; color:#b8f0d2; cursor:pointer }
        #lc-gen-panel .ai-preset-save:hover{ background:#2ec27e; color:#06281a }
        #lc-gen-panel .ai-preset-reset{ padding:5px 10px; font-size:12px; border-radius:7px; border:1px solid rgba(255,255,255,.2); background:#2b3543; color:#cdd6e3; cursor:pointer }
        #lc-gen-panel .ai-preset-reset:hover{ border-color:#00a1d6; color:#fff }
        #lc-gen-panel .ai-set-ctrl{ flex:1; display:flex; flex-wrap:wrap; align-items:center; gap:8px; min-width:0 }
        #lc-gen-panel .ai-set-row select{ background:#222833; color:#e8eaf3; border:1px solid rgba(255,255,255,.18); border-radius:6px; padding:6px 8px; font-size:14px; flex:1; cursor:pointer }
        #lc-gen-panel .ai-set-row input[type=range]{ flex:1; min-width:120px; height:20px; accent-color:#00a1d6; cursor:pointer }
        #lc-gen-panel .ai-set-row input[type=range][style*="width:70px"]{ flex:0 0 70px; min-width:70px }
        #lc-gen-panel .ai-set-unit{ font-size:12px; color:#999; white-space:normal; flex:1 1 100%; min-width:0; line-height:1.4 }
        #lc-gen-panel .ai-set-val{ font-size:14px; color:#00d2ff; min-width:32px; text-align:right; font-weight:700; flex:none }
        #lc-gen-panel .ai-set-group{ margin:10px 0; border:1px solid rgba(255,255,255,.1); border-radius:8px; background:rgba(0,0,0,.15); overflow:hidden }
        #lc-gen-panel .ai-set-group summary{ list-style:none; cursor:pointer; padding:10px 12px; font-size:14px; font-weight:700; color:#00d2ff; display:flex; align-items:center; justify-content:space-between }
        #lc-gen-panel .ai-set-group summary::-webkit-details-marker{ display:none }
        #lc-gen-panel .ai-set-group summary::after{ content:"▸"; font-size:12px; color:rgba(255,255,255,.6); transition:transform .2s }
        #lc-gen-panel .ai-set-group[open] summary::after{ transform:rotate(90deg) }
        #lc-gen-panel .ai-set-group > div{ padding:0 12px }
        #lc-gen-panel .ai-set-group > div:last-child{ padding-bottom:10px }
        #lc-gen-panel .ai-set-actions{ display:flex; justify-content:center; gap:8px; margin-top:14px; padding-top:12px; border-top:1px solid rgba(255,255,255,.12) }
        #lc-gen-panel .g-status.err{ color:#ff8a8a; }
        #lc-gen-panel .g-progress{ margin:0 12px 6px; height:8px; border-radius:4px; background:#3a3a3a; overflow:hidden; flex:0 0 auto; display:none; }
        #lc-gen-panel .g-progress i{ position:relative; overflow:hidden; display:block; height:100%; width:0%; background:#5b5bd6; border-radius:4px; transition:width .15s linear; }
        #lc-gen-panel .g-progress i::after{ content:""; position:absolute; top:0; left:0; right:0; bottom:0; background:linear-gradient(100deg,transparent 25%,rgba(255,255,255,.45) 50%,transparent 75%); background-size:220% 100%; }
        #lc-gen-panel .g-progress.working i::after{ animation:lcp-sheen 1.1s linear infinite; }
        #lc-gen-panel .g-progress.on{ display:block; }
        #lc-gen-panel .g-progress.ind i{ width:35%; animation:lcp-ind 1.1s ease-in-out infinite; }
        #lc-gen-panel .g-list{ overflow-y:auto; flex:1 1 auto; padding:6px 0; }
        #lc-gen-panel .g-item{ display:flex; gap:8px; padding:3px 12px; border-left:2px solid transparent; }
        #lc-gen-panel .g-item.active{ background:#333; border-left-color:#5b5bd6; }
        #lc-gen-panel .g-item .g-time{ color:#8f9bb3; font-variant-numeric:tabular-nums; flex:0 0 auto; }
        #lc-gen-panel .g-item .g-text{ color:#ddd; }
        #lc-gen-panel .g-actions{ padding:8px 12px; border-top:1px solid #444; display:flex; gap:8px; flex:0 0 auto; }
        #lc-gen-panel .g-actions button{
          flex:1; padding:6px; border:none; border-radius:6px; cursor:pointer;
          background:#3a3a3a; color:#ddd; font-size:12px;
        }
        #lc-gen-panel .g-actions button:hover{ background:#4a4a4a; }
      `;
      (document.head || document.documentElement).appendChild(s);
      fab.addEventListener("click", () => this.toggle());
      document.body.appendChild(fab);
      this.fab = fab;
    }

    ensurePanel() {
      if (this.panel) { this.panel.classList.remove("hide"); return this.panel; }
      const p = document.createElement("div");
      p.id = "lc-gen-panel";
      p.innerHTML = `
        <div class="g-head">
          <span class="g-title">🎤 本地 AI 转字幕</span>
          <button data-g="settings" title="AI 转写设置">⚙</button>
          <button data-g="close" title="收起">✕</button>
        </div>
        <div class="g-aisettings" data-g="aisettings" style="display:none"></div>
        <div class="g-status" data-g="status">就绪</div>
        <div class="g-progress" data-g="progress"><i data-g="bar"></i></div>
        <div class="g-list" data-g="list"></div>
        <div class="g-actions">
          <button data-g="transcribe">🎤 开始转字幕</button>
          <button data-g="export">导出 SRT</button>
        </div>`;
      document.body.appendChild(p);
      this.panel = p;
      p.querySelector('[data-g="close"]').addEventListener("click", () => { p.classList.add("hide"); });
      p.querySelector('[data-g="transcribe"]').addEventListener("click", () => this.start());
      p.querySelector('[data-g="export"]').addEventListener("click", () => this.exportSrt());
      p.querySelector('[data-g="settings"]').addEventListener("click", () => this.toggleAISettings());
      return p;
    }

    /* AI 设置面板：打开前强制读磁盘最新配置（用户可能在其他标签页/上次会话改过设置——
       内存缓存会过期，读旧值会让面板显示"没改过"，且转写也用旧值。R281 修）。 */
    async toggleAISettings() {
      this._aiSettings = await loadAISettings();
      const d = (this._durationHint && isFinite(this._durationHint) && this._durationHint > 0) ? this._durationHint : 0;
      openAISettingsModal(this.panel, this._aiSettings, () => this.start(), null, d);
    }

    setStatus(txt, isErr) {
      const st = this.panel && this.panel.querySelector('[data-g="status"]');
      if (!st) return;
      /* 转写中实时计时：同 CcPanel，非错误且未含完成用时 → 追加实时秒表（本地 1s 计时器持续走字） */
      let t = txt || "";
      const _clean = t.replace(/ · 用时:\d+s$/, "");
      if (!isErr && this.busy && !/本次识别共用时/.test(_clean)) {
        this._statusBase = _clean;
        t = _clean + transcribeLiveElapsed();
        if (!this._liveTicker) this._startLiveTicker();
      } else {
        this._statusBase = _clean;
      }
      st.textContent = t;
      st.classList.toggle("err", !!isErr);
    }

    /* 转写进度条：pct=undefined/100 隐藏，0-99 显示。
       记录 _realPct 真实下限 + _progFinal 终态标记，配合 startEstProgress 让 seg=300 整段也连续推进。 */
    setProgress(pct) {
      if (!this.panel) return;
      const bar = this.panel.querySelector('[data-g="bar"]');
      const wrap = this.panel.querySelector('[data-g="progress"]');
      if (!bar || !wrap) return;
      /* 收到 null 即无条件隐藏进度条（终态/取消/导出直接关，不再判断 busy，避免「完成后还在跳」） */
      if (pct == null) {
        this._progFinal = true;
        stopEstProgress();  /* 任何终态立即停 rAF，不再闪一帧 */
        wrap.classList.remove("on"); wrap.classList.remove("ind"); wrap.classList.remove("working");
        return;
      }
      if (pct >= 100) {
        /* 100% 即结束：无条件定格完成态 + 立即停估计进度，不依赖 busy/done，避免完成后还心跳闪 */
        this._progFinal = true;
        stopEstProgress();
        wrap.classList.remove("ind"); wrap.classList.add("on"); wrap.classList.remove("working");
        bar.style.width = "100%";
        return;
      }
      this._realPct = Math.max(this._realPct || 0, pct);
      wrap.classList.remove("ind");
      wrap.classList.add("on");
      wrap.classList.add("working");
      bar.style.width = Math.max(3, Math.min(100, pct)) + "%";
    }
    /* 实时用时秒表：busy 期间每 1s 重渲状态行，busy 翻 false 时自停 */
    _startLiveTicker() {
      this._stopLiveTicker();
      this._liveTicker = setInterval(() => {
        if (!this.busy) { this._stopLiveTicker(); return; }
        const st = this.panel && this.panel.querySelector('[data-g="status"]');
        if (st && this._statusBase != null && !/本次识别共用时/.test(this._statusBase)) {
          const _base = this._statusBase.replace(/ · 用时:\d+s$/, "");
          st.textContent = _base + transcribeLiveElapsed();
        }
      }, 1000);
    }
    _stopLiveTicker() {
      if (this._liveTicker) { clearInterval(this._liveTicker); this._liveTicker = null; }
    }
    /* 不确定阶段：流动动画条 */
    setProgressIndeterminate() {
      if (!this.panel) return;
      if (this._estActive) return; /* 估计进度已接管，不切回流动条 */
      const wrap = this.panel.querySelector('[data-g="progress"]');
      if (!wrap) return;
      wrap.classList.add("on");
      wrap.classList.add("ind");
    }

    /* 增量渲染节流：段回调高频时只保留最后一次渲染；增量模式只 append 新行不重建 */
    _scheduleRender(caps) {
      /* 实时字幕条：最新一句覆盖显示（Generic 路径同样"读一句显示一句"） */
      try { const last = caps && caps[caps.length - 1]; if (last && last.text) showLiveCaption(last.text); } catch (e) {}
      if (this._renderTimer) clearTimeout(this._renderTimer);
      this._renderTimer = setTimeout(() => {
        this._renderTimer = null;
        this._appendCaps(caps);
      }, 120);
    }

    /* 增量追加：只渲染新增行（转写中字幕逐段累积），避免全量重建卡 UI */
    /* 通用面板逐条分帧渲染（同 CcPanel _appendCaptions：每帧 3 条 + 80ms，让出主线程） */
    _appendCaps(caps) {
      const list = this.panel.querySelector('[data-g="list"]');
      if (!list) return;
      if (this._genAppending) {
        clearTimeout(this._genAppendTimer);
        if (this._genAppendRaf) cancelAnimationFrame(this._genAppendRaf);
      }
      const total = caps.length;
      let i = this._rowCount || 0;
      if (i >= total) { this._genAppending = false; return; }
      this._genAppending = true;
      const step = () => {
        const batch = Math.min(3, total - i);
        if (batch <= 0) { this._genAppending = false; return; }
        let lastText = "";
        for (let k = 0; k < batch; k++) {
          list.appendChild(this._makeGenRow(caps[i]));
          if (caps[i] && caps[i].text) lastText = caps[i].text;  /* 只记最后一条 */
          i++;
        }
        this._rowCount = i;
        if (lastText) showLiveCaption(lastText);  /* 每批只更新一次实时字幕条 */
        this._genAppendRaf = requestAnimationFrame(() => { this._genAppendTimer = setTimeout(step, 80); });
      };
      step();
    }

    _makeGenRow(c) {
      const row = document.createElement("div");
      row.className = "g-item";
      const t = document.createElement("span");
      t.className = "g-time";
      t.textContent = fmtClock(c.start != null ? c.start : 0) + " - " + fmtClock(c.end != null ? c.end : 0);
      const tx = document.createElement("span");
      tx.className = "g-text";
      tx.textContent = c.text;
      row.appendChild(t);
      row.appendChild(tx);
      return row;
    }

    renderList(caps, activeTime) {
      const list = this.panel.querySelector('[data-g="list"]');
      if (!list) return;
      list.innerHTML = "";
      this._rowCount = 0;
      if (!caps.length) { list.innerHTML = '<div class="g-item"><span class="g-text">（暂无字幕）</span></div>'; return; }
      const frag = document.createDocumentFragment();
      caps.forEach((c) => {
        const row = this._makeGenRow(c);
        if (activeTime != null && c.start != null && c.end != null && activeTime >= c.start && activeTime <= c.end) row.classList.add("active");
        frag.appendChild(row);
      });
      list.appendChild(frag);
      this._rowCount = caps.length;
    }

    syncWithVideo() {
      if (!this.video || !this._caps) return;
      pbSetData(this._caps, (t) => { try { this.video.currentTime = t; } catch (e) {} }, () => this.syncWithVideo());
      if (this._raf) { try { cancelAnimationFrame(this._raf); } catch (e) {} this._raf = null; }
      if (this._syncCb) { try { this.video.removeEventListener("timeupdate", this._syncCb); } catch (e) {} }
      this._rowCache = Array.from(this.panel.querySelectorAll(".g-item"));
      this._lastActive = -2;
      const self = this;
      const loop = () => {
        const v = self.video;
        if (!v) { self._raf = null; return; }
        self._genApply(v.currentTime);
        self._raf = requestAnimationFrame(loop);
      };
      this._raf = requestAnimationFrame(loop);
    }

    /* rAF 高频同步：实时跟住说话；仅在当前句变化时改行高亮 */
    _genApply(t) {
      const caps = this._caps;
      let active = -1;
      for (let i = 0; i < caps.length; i++) {
        const c = caps[i];
        if (t >= (c.start != null ? c.start : -1) - 0.05 && t <= (c.end != null ? c.end : Infinity) + 0.05) { active = i; break; }
      }
      const dur = this.video.duration;
      showPlaybackCaption(active >= 0 && caps[active] ? caps[active].text : null, active, t, dur);
      if (active === this._lastActive) return;
      this._lastActive = active;
      const rows = this._rowCache || [];
      rows.forEach((r, i) => {
        const on = i === active;
        if (r.classList.contains("active") !== on) r.classList.toggle("active", on);
      });
    }

    /* 获取音频来源：
       返回 { url, durationHint, source:'url'|'record' }
       - source='url'：video 是 http 直链 → 交给 offscreen 下载（多线程，快）
       - source='record'：blob/MSE → 必须录制（1x 实时） */
    async getAudio() {
      const v = this.video = findGenericVideo();
      if (!v) throw new Error("当前页面未找到可转写的视频：请先打开/播放一个视频，再点「🎤 开始转字幕」");
      /* currentSrc 可能为空（未开始播放），回退 src 属性；都为空则必须录制 */
      const src = v.currentSrc || v.src || "";
      if (src && !src.startsWith("blob:")) {
        return { url: src, durationHint: v.duration, source: "url" };
      }
      return { url: null, durationHint: v.duration, source: "record" };
    }

    recordAudio(v, opts) {
      const wantRate = (opts && opts.rate) || 2;
      return new Promise((resolve, reject) => {
        const fail = (msg) => { this.setStatus(msg, true); reject(new Error(msg)); };
          if (!v.captureStream) { fail("该视频不支持音频捕获（无 captureStream）"); return; }
          /* 等待元数据就绪（duration/currentTime 有效才能录） */
          const waitMeta = () => {
            const dur = v.duration;
            if (!isFinite(dur) || dur <= 0 || isNaN(dur)) {
              if (v.readyState >= 1) { fail("视频时长未知（可能为直播流或未加载），无法录制"); return; }
              v.addEventListener("loadedmetadata", waitMeta, { once: true });
              setTimeout(() => { if (!isFinite(v.duration) || v.duration <= 0) fail("等待视频元数据超时"); }, 5000);
              return;
            }
            startRec();
          };
          const startRec = () => {
            /* 必须先让视频真正播放，MediaStreamTrack 才是 "live" 状态；
               否则 captureStream 拿到的轨道是 ended，MediaRecorder.start() 立刻报
               "There was an error starting the MediaRecorder"。 */
            const wasMuted = v.muted, wasPaused = v.paused, wasTime = v.currentTime, wasRate = v.playbackRate;
            const restore = () => {
              v.muted = wasMuted;
              if (wasPaused) v.pause();
              try { v.playbackRate = wasRate; } catch (e) {}
              if (typeof wasTime === "number" && wasTime >= 0) { try { v.currentTime = wasTime; } catch (e) {} }
            };
            const failAndRestore = (msg) => { restore(); fail(msg); };
            if (v.paused || v.ended || v.currentTime >= (v.duration || 0) - 0.5) {
              try { v.currentTime = 0; } catch (e) {}
            }
            v.muted = true;
            /* 加速录制：2x 播放，录制时间缩短一半；录出的音频也是加速的，转写后按实测比值还原时间戳 */
            try { v.playbackRate = wantRate; } catch (e) {}
            const rateLabel = wantRate > 1 ? "（" + wantRate + "x 加速）" : "";
            v.play().then(() => new Promise((r) => setTimeout(r, 250))).then(() => {
              let stream;
              try { stream = v.captureStream(); } catch (e) { failAndRestore("captureStream 失败：" + (e && e.message || e)); return; }
              const audioTracks = stream.getAudioTracks();
              if (!audioTracks || !audioTracks.length) {
                stream.getTracks().forEach((x) => x.stop());
                failAndRestore("该视频没有可捕获的音频轨（可能是无声源，或浏览器音频被禁用）");
                return;
              }
              /* 关键：检查每个 track 是否 live，否则 start() 失败 */
              for (const t of audioTracks) {
                if (t.readyState !== "live") {
                  stream.getTracks().forEach((x) => x.stop());
                  failAndRestore("视频音频轨道状态异常（" + t.readyState + "），可能该视频已被站点限制或加密，请先手动播放视频几秒后再试");
                  return;
                }
              }
              /* 关键修复（真实 Edge 实测）：显式传 audio/webm mime 会让 start() 抛 "There was an error
                 starting the MediaRecorder"；默认构造（不传 mime）能正常录制。故优先默认，失败才退化显式。 */
              let rec;
              try { rec = new MediaRecorder(stream); }
              catch (e) {
                try { rec = new MediaRecorder(stream, { mimeType: "audio/webm;codecs=opus" }); }
                catch (e2) { try { rec = new MediaRecorder(stream, { mimeType: "audio/webm" }); } catch (e3) { failAndRestore("创建 MediaRecorder 失败：" + ((e && e.message) || e)); return; } }
              }
              const chunks = [];
              let stopped = false;
              rec.ondataavailable = (e) => { if (e.data && e.data.size) chunks.push(e.data); };
              rec.onstop = () => {
                if (stopped) return;
                stopped = true;
                restore();
                /* 显式停止 captureStream 轨道，释放音频捕获资源（video 销毁前就断开，避免长久占用） */
                try { stream.getTracks().forEach((x) => x.stop()); } catch (e) {}
                if (!chunks.length) { fail("录制未捕获到任何音频数据"); return; }
                const blob = new Blob(chunks, { type: rec.mimeType || "audio/webm" });
                blob.arrayBuffer().then((buf) => {
                  /* 实测加速比：解码录出的音频时长，与视频原时长比较。
                     完全加速时 audioDur ≈ duration/rate；若浏览器未加速则 audioDur ≈ duration（rate=1 不还原时间戳）。 */
                  try {
                    const ctx = new OfflineAudioContext(1, 1, 44100);
                    ctx.decodeAudioData(buf.slice(0)).then((ab) => {
                      const audioDur = ab.duration || 0;
                      const dur = v.duration;
                      let rate = 1;
                      if (dur > 0 && audioDur > 0.5) rate = Math.min(Math.max(dur / audioDur, 1), 4);
                      try { ctx.close(); } catch (e) {}
                      resolve({ buffer: buf, durationHint: audioDur || dur, rate: Math.round(rate * 100) / 100 });
                    }).catch(() => { try { ctx.close(); } catch (e2) {} resolve({ buffer: buf, durationHint: v.duration, rate: 1 }); });
                  } catch (e) { try { ctx.close(); } catch (e2) {} resolve({ buffer: buf, durationHint: v.duration, rate: 1 }); }
                }).catch((e) => fail("录制数据读取失败：" + (e && e.message || e)));
              };
              rec.onerror = (e) => { restore(); fail("录制出错：" + String((e && e.error && e.error.message) || (e && e.error) || "未知")); };
              try { rec.start(500); }
              catch (e) {
                failAndRestore("MediaRecorder 启动失败：" + (e && e.message || e) + "（请先点击视频让其播放几秒后重试）");
                return;
              }
              this.setStatus("录制音频" + rateLabel + " 0s / " + Math.round(v.duration || 0) + "s…");
              const startT = Date.now();
              const poll = () => {
                if (stopped) return;
                /* 页面 JS 可能重置 playbackRate，录制期间保持加速 */
                if (wantRate > 1 && Math.abs((v.playbackRate || 1) - wantRate) > 0.1) { try { v.playbackRate = wantRate; } catch (e) {} }
                if (v.ended || (v.currentTime >= (v.duration || 0) - 0.3)) {
                  try { rec.stop(); } catch (e) {}
                  return;
                }
                this.setStatus("录制音频" + rateLabel + " " + Math.round(v.currentTime) + "s / " + Math.round(v.duration || 0) + "s…");
                if (Date.now() - startT > (v.duration || 0) * 1000 + 15000) {
                  try { rec.stop(); } catch (e) {}
                  restore();
                  fail("录制超时（视频未播放，可能被站点禁止自动播放）");
                  return;
                }
                setTimeout(poll, 500);
              };
              setTimeout(poll, 500);
            }).catch((e) => {
              restore();
              fail("无法播放视频以采集音频：" + (e && e.message || e) + "（请先点击视频让其播放后重试）");
            });
          };
          waitMeta();
        });
      }
  
    async start() {
      /* 若已有转写在进行中，先取消旧任务再开始新的 */
      if (this.busy) {
        try { chrome.runtime.sendMessage({ type: "transcribe-cancel", reqId: this._genReqId || null }); } catch (err) {}
        this.busy = false;
        this.setStatus("已取消上次转写，开始新转写…");
      }
      this.busy = true;
      markTranscribeStart();
      try {
        /* 读取 AI 设置（模型/参数），未打开过设置面板也从存储加载 */
        this._aiSettings = await loadAISettings();
        const src = await this.getAudio();
        this._durationHint = (src && src.durationHint && isFinite(src.durationHint) && src.durationHint > 0) ? src.durationHint : 0;
        const _d = this._durationHint;
        const _est = estimateTranscribeSec(_d, this._aiSettings);
        if (_est != null) this.setStatus("🎤 预计总转写约 " + fmtEst(_est) + "（音频 " + fmtClock(_d) + "），准备中…");
        /* 启动分段内估计进度：seg=300 整段 / 多分段间隙都连续推进 */
        startEstProgress(this, _d, this._aiSettings);
        const hdrs = { Referer: location.origin, "User-Agent": navigator.userAgent, "Accept": "*/*" };
        let res = null;
        let shown = 0;
        const errs = []; /* 收集每一层音频获取失败的原因，最终明确报错（不再静默吞掉） */
        this._genCaps = []; /* 增量累积：offscreen 每段只发新增字幕 */
        /* 1) 直链 → 页面内 fetch 抓取（带页面 cookie/鉴权，恢复 SW 代理拿不到 cookie 导致卡 0% 的能力）
               → 二进制经 lc-upload port 直传 offscreen 推理（免 SW 代理下载 / 免 base64，已验证无损） */
        if (src.source === "url" && src.url && await ensureOffscreen()) {
          try {
            const urls = [src.url].concat(src.backup || []).filter(Boolean);
            this.setStatus("正在下载音频…");
            let buf = null, lastErr = null;
            for (const u of urls) {
              try {
                const r = await fetchStreamInPage(fixUrl(u), (received, total) => {
                  if (total && total > 0) this.setProgress(Math.min(99, Math.round(received / total * 100)));
                  else this.setProgressIndeterminate();
                });
                if (r && r.ok && r.buf && r.buf.byteLength) {
                  if (!isAudioMagic(r.buf)) { lastErr = new Error("下载内容不是有效音频（可能被 CDN 防盗链拦截，返回了错误页）"); continue; }
                  buf = r.buf; break;
                }
                if (r && r.ok && !r.buf?.byteLength) lastErr = new Error("下载内容为空");
              } catch (e) { lastErr = e; }
            }
            if (!buf || !buf.byteLength) throw (lastErr && lastErr.message) ? lastErr : new Error("页面内音频下载失败（CORS/防盗链/需登录）");
            this.setStatus("已下载音频（" + Math.round(buf.byteLength / 1048576 * 10) / 10 + "MB），转写中…");
            res = await this._transcribeFileChunked(buf, this._aiSettings, (chunks) => {
              if (chunks && chunks.length) {
                this._genCaps.push.apply(this._genCaps, chunks);
                shown = this._genCaps.length;
                this._scheduleRender(this._genCaps);
              }
            });
          } catch (e) {
            if (/cancelled/.test(e.message || "")) throw e;
            errs.push("网页音轨下载失败：" + ((e && e.message) || e));
            console.warn("[BiliCC-gen] offscreen 转写失败，改本地:", e && e.message);
          }
        }
        /* 2) 直链但 offscreen 不可用/失败 → content 页内下载（带页面 cookie，避免 SW 代理拿不到鉴权卡 0%）+ 本地转写 */
        if (!res && src.url) {
          try {
            this.setStatus("正在下载音频…");
            const r = await fetchStreamInPage(fixUrl(src.url), (received, total) => {
              if (total && total > 0) this.setProgress(Math.min(99, Math.round(received / total * 100)));
              else this.setProgressIndeterminate();
            });
            if (r && r.ok && r.buf && r.buf.byteLength) {
              if (!isAudioMagic(r.buf)) { errs.push("本地下载内容不是有效音频（CDN 防盗链拦截，返回错误页）"); }
              else {
                res = await this._transcribeLocal(r.buf, src.durationHint, (caps) => {
                  if (caps && caps.length) { this._genCaps.push.apply(this._genCaps, caps); shown = this._genCaps.length; this._scheduleRender(this._genCaps); }
                });
              }
            } else {
              errs.push("本地下载失败：" + ((r && r.error) || "返回空内容"));
            }
          } catch (e) {
            if (/cancelled/.test(e.message || "")) throw e;
            errs.push("本地下载异常：" + ((e && e.message) || e));
            console.warn("[BiliCC-gen] 本地下载失败，改录制:", e && e.message);
          }
        }
        /* 3) blob/MSE 或上述都失败 → 录制（默认 2x 加速播放）+ 本地转写。
           录制音频是加速的，转写时间戳基于加速时间轴，按实测 rec.rate 还原为真实视频时间 */
        if (!res) {
          try {
            const rec = await this.recordAudio(this.video);
            res = await this._transcribeLocal(rec.buffer, rec.durationHint, (caps) => {
              if (caps && caps.length) { this._genCaps.push.apply(this._genCaps, caps); shown = this._genCaps.length; this._scheduleRender(this._genCaps); }
            });
            if (rec.rate && rec.rate > 1.05 && res && res.chunks) {
              const r = rec.rate;
              res.chunks.forEach((c) => {
                if (c.start != null) c.start = Math.round(c.start * r * 100) / 100;
                if (c.end != null) c.end = Math.round(c.end * r * 100) / 100;
              });
              this._genCaps = res.chunks.slice();
              this._scheduleRender(this._genCaps);
            }
          } catch (e) {
            if (/cancelled/.test(e.message || "")) throw e;
            errs.push("录制失败：" + ((e && e.message) || e));
          }
        }
        /* 全部失败 → 明确报"拿不到音频"及每层原因（用户之前看到 2-3 秒完成但没字幕 = 失败被吞） */
        if (!res) {
          throw new Error("无法获取该视频的音频（" + (errs.length ? errs.join("；") : "未找到可用音轨") + "）。请确认视频已开始播放且有声，或改用「🎧 上传音频」本地文件转写");
        }
        if (!res.chunks.length) {
          const dur = (res.duration != null && isFinite(res.duration) && res.duration > 0.5) ? Math.round(res.duration) + " 秒" : "异常（音频可能未正确获取）";
          const diag = res.diag || [];
          const totalSeg = diag.length;
          const emptyModelSeg = diag.filter((d) => d.raw === 0 || d.failed).length;
          const filteredSeg = diag.filter((d) => d.raw > 0 && d.kept === 0).length;
          let diagHint = "";
          if (totalSeg > 0) {
            if (emptyModelSeg === totalSeg) diagHint = "（模型全部返回空——建议切 small 模型或检查音频源）";
            else if (filteredSeg > 0) {
              const totalRaw = diag.reduce((s, d) => s + (d.raw || 0), 0);
              const totalInvalid = diag.reduce((s, d) => s + (d.invalid || 0), 0);
              diagHint = "（模型有输出但被过滤 " + totalRaw + "→0 条，invalid=" + totalInvalid + "）";
            }
          }
          /* 音频能量(静音)判定：energy≈0 → 下载到的音轨是静音/错数据；energy 正常 → 模型判无语音 */
          const en = (res.energy != null) ? res.energy : null;
          let energyHint = "";
          if (en != null) {
            energyHint = en < 0.005
              ? "（⚠️ 音频能量≈0，几乎静音——下载到的音轨很可能是静音/错数据，请换视频源或点「🎧 上传音频」）"
              : "（音频有信号，但模型判定无语音——可换 small 模型或放宽静音过滤阈值）";
          }
          this.setStatus("识别结果为空（音频已解码 " + dur + "，无语音/纯音乐，或音轨内容异常）" + diagHint + energyHint + "。请确认视频有声，或改用「🎧 上传音频」本地文件", true);
          return;
        }
        this._caps = res.chunks;
        this.renderList(res.chunks);
        this.syncWithVideo();
        this.setStatus("转写完成 · " + res.chunks.length + " 条" + transcribeElapsedNote());
      } catch (e) {
        console.error("[BiliCC-gen] 转字幕失败:", e);
        this.setStatus("转字幕失败：" + (e.message || e), true);
      } finally {
        this.busy = false;
      }
    }

    /* 通过 offscreen 转写（传 URL，offscreen 自己下载）。复用 CcPanel 同名方法逻辑，仅回显到通用面板。
       无响应自动降级：8s 内 offscreen 无任何回传 → reject 让上层回退本地 */
    transcribeViaOffscreen(urls, headers, onSeg, settings) {
      return new Promise((resolve, reject) => {
        const reqId = "t" + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
        let settled = false;
        let gotAny = false;
        const done = (fn, v) => { if (!settled) { settled = true; clearTimeout(timer); clearTimeout(noRespTimer); clearTimeout(segTimer); chrome.runtime.onMessage.removeListener(listener); fn(v); } };
        /* 总超时改为「无进展看门狗」：连续 35 分钟无任何回传才判死（offscreen 单段预算封顶 30min + 余量）；
           长视频正常推进（每次 status/segment 重置，见 listener 内 armStuck）不会被误杀。 */
        let timer = setTimeout(onStuck, 35 * 60 * 1000);
        function onStuck() {
          if (!settled) { settled = true; clearTimeout(noRespTimer); clearTimeout(segTimer); chrome.runtime.onMessage.removeListener(listener); this.busy = false; this.setProgress(null); reject(new Error("转写超时（推理进程超过 35 分钟无进展），请重试")); }
        }
        function armStuck() { clearTimeout(timer); timer = setTimeout(onStuck, 35 * 60 * 1000); }
        /* 无响应降级：8s 内一句回传都没有 → offscreen 不可用，回退本地 */
        const noRespTimer = setTimeout(() => {
          if (!settled && !gotAny) {
            settled = true; clearTimeout(timer); clearTimeout(segTimer); chrome.runtime.onMessage.removeListener(listener); this.busy = false; this.setProgress(null);
            reject(new Error("offscreen 未就绪（5s 无回传），自动回退本地转写（可能较慢但能用）"));
          }
        }, 5000);
        /* 10 秒无字幕检测（用户验收规则）：推理开始后 10 秒内没有任何字幕内容 → 识别引擎异常。
           模型下载阶段不计时（下载进度 status 不含识别中/解码）；出第一条字幕即解除。 */
        let segTimer = null;
        const armSegTimer = (ms) => {
          if (segTimer) return;
          segTimer = setTimeout(() => {
            segTimer = null;
            if (!settled) {
              settled = true; clearTimeout(timer); clearTimeout(noRespTimer); chrome.runtime.onMessage.removeListener(listener); this.busy = false; this.setProgress(null);
              reject(new Error("长时间未产出任何字幕（识别引擎异常）。请重试，或改用「🎧 上传音频」本地文件"));
            }
          }, ms || 10000);
        };
        const clearSegTimer = () => { if (segTimer) { clearTimeout(segTimer); segTimer = null; } };
        const listener = (msg) => {
          if (!msg || typeof msg !== "object") return;
          /* reqId 隔离：只处理自己请求的回传，其他标签/面板的广播消息一律忽略（防串台） */
          if (msg.reqId !== undefined && msg.reqId !== reqId) return;
          pokeEstProgress();  /* 心跳：收到任何 offscreen 消息 → 推理进程还活着 */
          armStuck();         /* 无进展看门狗：每次回传重置 35min 静默计时（长视频正常推进不被误杀） */
          if (msg.type === "transcribe-status") {
            gotAny = true;
            this.setStatus(msg.text, msg.isErr);
            if (msg.isErr) { this.busy = false; this.setProgress(null); }
            else if (msg.pct == null) { this.setProgressIndeterminate(); }
            else { this.setProgress(msg.pct); }
            if (msg.isErr) { const dg = fmtDiag(msg.diag); if (dg) console.warn("[BiliCC] 转写诊断链:", msg.diag); done(reject, new Error((msg.text || "转写失败") + (dg ? " ｜诊断：" + dg : ""))); }
            if (!msg.isErr && /识别中|解码|识别引擎就绪/.test(msg.text || "")) armSegTimer(/整段/.test(msg.text) ? 600000 : 60000);
          }
          else if (msg.type === "transcribe-segment") {
            gotAny = true;
            if ((msg.chunks || []).length) { clearSegTimer(); if ((msg.total || 0) > 1) armSegTimer(180000); } /* 逐段模式每段完成重臂 3 分钟（同上） */
            /* R301：段级实时校准（低权重） */
            if (msg.rate != null && isFinite(msg.rate) && msg.rate > 0.05) {
              _learnRtf(_execSettingsForCalib(this._aiSettings, msg.duration), msg.rate, 0.05);
            }
            if (onSeg) onSeg(msg.chunks || [], msg.done || 0, msg.total || 0);
          }
          else if (msg.type === "transcribe-done") { if (msg.rtf != null) _learnRtf(_execSettingsForCalib(this._aiSettings, msg.duration), msg.rtf); finishTranscribeHud(msg.duration); done(resolve, { chunks: msg.chunks || [] }); this.busy = false; this.setProgress(null); }
          else if (msg.type === "transcribe-error") { try { this._logEvt("error", { message: msg.message || null, diag: msg.diag || null }); } catch (e) {} const dg = fmtDiag(msg.diag); if (dg) console.warn("[BiliCC] 转写诊断链:", msg.diag); done(reject, new Error((msg.message || "offscreen 推理失败") + (dg ? " ｜诊断：" + dg : ""))); this.busy = false; this.setProgress(null); }
        };
        chrome.runtime.onMessage.addListener(listener);
        try { chrome.runtime.sendMessage({ type: "transcribe", reqId, urls, headers, settings: settings || null }); }
        catch (e) { done(reject, new Error("无法发送音频地址到推理进程：" + (e && e.message || e))); }
      });
    }

    async _transcribeLocal(buffer, durationHint, onCaps) {
      if (!this._transcriber) this._transcriber = new WhisperTranscriber((txt, isErr, pct) => { this.setStatus(txt, isErr); this.setProgress(pct); showHud(pct, txt); });
      this._transcriber.settings = this._aiSettings;
      this._logSessionStart("local"); /* 必须在设置就绪后：日志记录本次真实生效的设置（R281） */
      const ready = await this._transcriber.ensureModel();
      if (!ready) throw new Error("识别引擎加载失败");
      const res = await this._transcriber.transcribeBuffer(buffer, null, (caps) => {
        if (onCaps) onCaps(caps);
      });
      finishTranscribeHud(res.duration);
      return res;
    }

    exportSrt() {
      const caps = LC_LEXICON.normalizeChunks(this._caps || []);
      if (!caps.length) { this.setStatus("暂无可导出的字幕", true); return; }
      const body = caps.map((c, i) => `${i + 1}\n${fmtSrt(c.start != null ? c.start : 0)} --> ${fmtSrt(c.end != null ? c.end : 0)}\n${c.text}\n`).join("\n");
      const filename = "AI字幕_" + Date.now() + ".srt";
      const blob = new Blob([body], { type: "text/plain;charset=utf-8" });
      /* 走 saveBlobAsFile：优先 chrome.downloads.download，避免 <a download> 静默失败（同 B 站面板修复）。 */
      saveBlobAsFile(blob, filename).then(() => {
        this.setProgress(null); /* 导出即强制关闭进度条 */
        this.setStatus("已导出 SRT（" + caps.length + " 条）");
      }).catch((e) => {
        console.error("[BiliCC] 导出字幕失败:", e);
        this.setStatus("导出失败：" + (e && e.message ? e.message : e), true);
      });
    }

    toggle() {
      const p = this.ensurePanel();
      /* 刚创建时默认应显示；点击在「显示」和「隐藏」间切换 */
      if (!p.classList.contains("hide") && this._openedOnce) {
        p.classList.add("hide");
      } else {
        p.classList.remove("hide");
        this._openedOnce = true;
      }
    }
  }

  /* ===================== 启动 + SPA 路由监听 ===================== */
  let panel = null;
  let genericT = null;
  let routeTimer = null;
  let lastHref = location.href;
  let lastBvid = getBvidFromUrl();

  /* 通用转字幕：非 B 站页面都注入 FAB（不再要求有 video，点了再找；
     因为小红书等站首页没有 video 元素，但进入视频页/详情页会有）。
     用 MutationObserver 兜底：video 出现后再确保 FAB 存在。 */
  function ensureGeneric() {
    if (isVideoPage()) return;
    if (genericT) return;
    genericT = new GenericTranscriber();
    genericT.ensureFab();
  }

  let genObserver = null;
  function watchGenericVideo() {
    if (genObserver || isVideoPage()) return;
    ensureGeneric();
    genObserver = new MutationObserver(() => {
      ensureGeneric();
      if (genericT && genObserver) { genObserver.disconnect(); genObserver = null; }
    });
    genObserver.observe(document.documentElement, { childList: true, subtree: true });
  }

  function activate() {
    if (!isVideoPage()) return;
    if (!panel) panel = new CcPanel();
    panel.ensureMounted();
    panel.startKeepAlive();
    panel.autoParse();
    /* [R322] 视频页首现即预热：预下载模型 + 音频并 arm（静默），点「⚡ 实时字幕」零等待 */
    try { setTimeout(() => { try { if (panel) { panel._warmPromise = panel._warmupOnline(); } } catch (e) {} }, 1200); } catch (e) {}
    /* 实时监测入口：卡住时在页面控制台执行 window.__lcFlowDump() 即可取各步骤状态/判定，贴给 AI */
    try {
      window.__lcFlowDump = () => (panel && panel._flow ? panel._flow.dump() : "null");
      window.__lcFlow = panel; /* 备用：可 window.__lcFlow._flow.snapshot() */
    } catch (e) {}
  }

  function onRouteChange() {
    if (location.href === lastHref) return;
    lastHref = location.href;
    const bvid = getBvidFromUrl();
    const bvidChanged = bvid && bvid !== lastBvid;
    if (bvid) lastBvid = bvid;
    if (routeTimer) clearTimeout(routeTimer);
    routeTimer = setTimeout(() => {
      routeTimer = null;
      if (!isVideoPage()) {
        /* 非 B 站 SPA 切页：重置通用转写器（旧视频失效），重新检测新 video */
        if (genericT) genericT = null;
        ensureGeneric();
        if (!genericT) watchGenericVideo();
        return;
      }
      if (!panel) { activate(); return; }
      /* 真正换了视频（BVid 变化）才终止进行中的会话：停止实时采集 + 取消离线路径转写，
         避免旧（已脱离文档）视频的音频被继续采集转写、塞进新面板产生垃圾字幕（泄漏/竞态 Bug）。
         同视频页内 pushState（如打开评论区）不终止，避免误杀用户正在进行的转写。 */
      if (bvidChanged && panel.stopActiveSessions) panel.stopActiveSessions();
      panel.resetForRoute();
      panel.ensureMounted();
      panel.autoParse();
      /* [R322] 换视频后预热新视频（模型 + 音频，静默 arm） */
      try { setTimeout(() => { try { if (panel) { panel._warmPromise = panel._warmupOnline(); } } catch (e) {} }, 1200); } catch (e) {}
      /* R297d：换视频后若设置面板已开，触发 _apply 让 refreshEst 用 getter 拿新 video.duration。
         autoParse 异步重置 this.video，apply 内部 getDur() 取到新值（若 video 还在加载则仍是 0，用户重开或下次点 UI 自动跟上）。 */
      try { if (window._lcLastSettingsModalBody && typeof window._lcLastSettingsModalBody._apply === "function") window._lcLastSettingsModalBody._apply(); } catch (e) {}
    }, 600);
  }

  const origPush = history.pushState;
  const origReplace = history.replaceState;
  history.pushState = function () {
    const r = origPush.apply(this, arguments);
    onRouteChange();
    return r;
  };
  history.replaceState = function () {
    const r = origReplace.apply(this, arguments);
    onRouteChange();
    return r;
  };
  window.addEventListener("popstate", onRouteChange);

  function boot() {
    activate();
    /* R305：冷启动/中转页/延迟 SPA 渲染时，URL 可能稍后才变成视频页（或 B 站先弹登录/年龄验证占位，
       首屏 document_end 时还不是真正视频页），单次 1500ms 重试容易错过 → 改持久轮询：
       每 600ms 检查，一旦 isVideoPage 为真立即 activate 挂载面板，直到稳定挂载或超时(15s)兜底。
       这样无需手动刷新即可自动出现，根治"首屏不出现、刷新好几次才出"。 */
    const _actT0 = Date.now();
    const _actPoll = () => {
      if (panel && panel.host && panel.host.isConnected && isVideoPage()) return; /* 已稳定挂载 */
      if (Date.now() - _actT0 > 15000) {
        if (!panel && isVideoPage()) activate(); /* 末次兜底：错过轮询窗口也挂上 */
        return;
      }
      if (isVideoPage()) {
        if (!panel) activate();
        else if (!panel.host.isConnected) { panel.ensureMounted(); panel.startKeepAlive(); }
      }
      setTimeout(_actPoll, 600);
    };
    setTimeout(_actPoll, 1500);
    /* 非 B 站：延迟尝试注入通用转字幕按钮（等 <video> 出现），并监听动态创建的 video */
    setTimeout(ensureGeneric, 800);
    setTimeout(watchGenericVideo, 1500);
    setTimeout(watchGenericVideo, 3500);
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot, { once: true });
  } else {
    boot();
  }
})();
