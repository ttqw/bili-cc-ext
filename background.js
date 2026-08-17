// background.js — MV3 service worker
// 1) 字幕 CDN 代理（被 CORS 拦截时由扩展上下文代发）
// 2) 媒体流代理（bilivideo 媒体流对 content script 跨站 fetch 会触发 WAF 403，
//    改走 background 长连接分块回传。媒体流是签名 URL，扩展上下文 fetch 也带不上 cookie，
//    但至少不受页面 Sec-Fetch-Site 标记限制，且可附 Referer 头）。
// 3) 模型代理（Whisper 模型从 hf-mirror.com 下载，content script 被 CORS 拦截，
//    走长连接分块回传；meta 必须带 content-length，否则 transformers 的 progress_callback
//    拿不到 total，界面永远显示不出下载百分比）。

// Uint8Array -> base64（长连接分块回传时不用结构化克隆，避免崩溃）
function u8ToB64(u8) {
  let s = "";
  const CH = 0x8000;
  for (let i = 0; i < u8.length; i += CH) {
    s += String.fromCharCode.apply(null, u8.subarray(i, i + CH));
  }
  return btoa(s);
}

// base64 -> Uint8Array（SW 端接收 content script 传来的小文件内容，落盘用）
function b64ToU8(b64) {
  const bin = atob(b64);
  const u8 = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
  return u8;
}

// 通用长连接分块转发（媒体流 / 模型文件共用）
function handlePort(port, name) {
  /* 对端断开即中止 fetch，避免 SW 里流一直读（content 端取消/页面跳转时）。
     ⚠️ onDisconnect 必须在收到第一条消息「之前」就注册——否则端口在发消息前就断开
     （页面快速跳转）会导致 fetch 永不中止、在 SW 里空跑占网络资源。 */
  const ctrl = new AbortController();
  /* ⚠️ 关键修复（2026-08-11）：模型/大文件代理下载此前「无超时」，
     一旦 hf-mirror 在用户网络里连接建立但不回数据（限速/抖动/被墙），
     background 的 fetch 会永久挂起 → offscreen 收不到任何 chunk →
     状态栏一直停在「正在转写」（192s+ 静默冻结），直到 offscreen 10 分钟超时。
     改用「空闲超时」：只要 60s 内没有新数据块到达就 abort（卡连接快速失败），
     正常慢速下载因持续有数据而不断重置计时、照常完成。失败由 offscreen 5 次重试
     后回退 transformers.js 直连（COEP=credentialless 已放行）兜底。 */
  let _idleTimer = setTimeout(() => { try { ctrl.abort(); } catch (e) {} }, 60000);
  const _keepAlive = () => { try { clearTimeout(_idleTimer); _idleTimer = setTimeout(() => { try { ctrl.abort(); } catch (e) {} }, 60000); } catch (e) {} };
  port.onDisconnect.addListener(() => { try { clearTimeout(_idleTimer); ctrl.abort(); } catch (e) {} });
  port.onMessage.addListener(async (msg) => {
    if (msg.type !== "fetch") return;
    try {
      const headers = Object.assign(
        { Referer: "https://www.bilibili.com", "User-Agent": "Mozilla/5.0", "Accept": "*/*" },
        msg.headers || {}
      );
      const res = await fetch(msg.url, {
        method: msg.method || "GET",
        headers,
        /* 匿名公共下载（模型 hf-mirror / 媒体流 bilivideo 签名 URL）一律不带凭据。
           ⚠️ 默认绝不能 "include"：跨站带凭据请求要求响应带 ACAO 且 Allow-Credentials:true，
           而 hf-mirror 只回 ACAO:* → 浏览器按 CORS 拦截（"ACAO 不能为 * when credentials=include"），
           表现为「模型下载被拦截」。omit 后跨站无凭据请求只需 ACAO:* 即放行。 */
        credentials: msg.credentials || "omit",
        signal: ctrl.signal,
      });
      // 先回 meta，让 content script 拿到 ok/status/content-length/content-type
      port.postMessage({
        type: "meta",
        ok: res.ok,
        status: res.status,
        contentType: res.headers.get("content-type") || "",
        contentLength: Number(res.headers.get("content-length") || 0),
      });
      if (!res.ok) { port.postMessage({ type: "error", message: "HTTP " + res.status }); return; }
      const reader = res.body.getReader();
      const CHUNK = 1024 * 1024;
      let buf = new Uint8Array(CHUNK);
      let filled = 0;
      let total = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value && value.length) _keepAlive();   /* 收到数据 → 重置空闲计时，慢速下载不误杀 */
        let offset = 0;
        while (offset < value.length) {
          const need = CHUNK - filled;
          const copy = Math.min(need, value.length - offset);
          buf.set(value.subarray(offset, offset + copy), filled);
          filled += copy;
          offset += copy;
          if (filled === CHUNK) {
            port.postMessage({ type: "chunk", data: u8ToB64(buf) });
            total += CHUNK;
            buf = new Uint8Array(CHUNK);
            filled = 0;
          }
        }
      }
      if (filled > 0) {
        port.postMessage({ type: "chunk", data: u8ToB64(buf.subarray(0, filled)) });
        total += filled;
      }
      try { clearTimeout(_idleTimer); } catch (e) {}
      port.postMessage({ type: "done", total });
    } catch (e) {
      try { clearTimeout(_idleTimer); } catch (e2) {}
      try { port.postMessage({ type: "error", message: String((e && e.message) || e) }); } catch (e2) {}
    }
  });
}

chrome.runtime.onConnect.addListener((port) => {
  if (port.name === "lc-stream-proxy" || port.name === "lc-model-proxy") {
    handlePort(port, port.name);
    return;
  }
});

// offscreen→content 中继用映射：reqId→tabId（结果路由）；_offReadyPending 记「正在等 ready」的 tab（lc-offscreen-ready 无 reqId）
const _offReqTabs = new Map();
const _offReadyPending = new Set();
// content 注册表：注入页面时上报，offscreen 回包查不到 reqId→tabId（port 直连上传路径不经过
// transcribe 命令登记）时，兜底广播给所有注册 tab，由 content 端按 reqId 过滤（防止回包被丢弃
// 导致「转写阶段零输出 + 90s STUCK」——2026-08-11 修复）。
const _contentTabs = new Set();

chrome.tabs.onRemoved.addListener((tabId) => {
  _contentTabs.delete(tabId);
  _offReadyPending.delete(tabId);
  /* reqId→tabId 表里指向已关 tab 的条目滞后清理：done/error 到达时也会删，这里兜底 */
  for (const [rid, tid] of _offReqTabs) if (tid === tabId) _offReqTabs.delete(rid);
});

// 字幕/JSON 代理：一把梭（与之前一样）
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  // ===== offscreen ↔ content 消息中继（修复 MV3 消息隔离）=====
  // MV3：offscreen 用 chrome.runtime.sendMessage 广播到不了网页里的 content script；
  // content 只能被 chrome.tabs.sendMessage 推。故 SW 在此中转：
  //  · 来自 offscreen 的回包（ready/status/segment/done/error）→ 按 reqId→tabId 转回原 tab；
  //    lc-offscreen-ready 无 reqId，转给所有「正在等 ready」的 tab。
  //  · 来自 content 的 offscreen 命令（transcribe/upload/cancel）→ 记 reqId→tabId，命令本身继续广播到 offscreen。
  if (sender && sender.url && sender.url.indexOf("offscreen.html") >= 0) {
    if (msg && msg.type === "lc-offscreen-ready") {
      /* 注意：这里**不** clear() —— content 真正收到 ready 后会回 lc-ready-ack 才移除。
         否则 offscreen 首次主动 ready（offscreen.js 加载完成时）常在 content 注册监听之前发出，
         被转发丢弃后紧接着 clear() 把 tab 移出 pending，导致后续 ping 的 ready 因 pending 已空
         而不再中转 → content 5s 超时误判"offscreen 不可用" → 回退本地单线程（竞态 bug）。 */
      console.log("[BiliCC-DIAG-bg] 收到 offscreen 的 lc-offscreen-ready，pending=", JSON.stringify([..._offReadyPending])); // DIAG
      _offReadyPending.forEach((tabId) => {
        console.log("[BiliCC-DIAG-bg] 转发 ready → tab", tabId); // DIAG
        try { chrome.tabs.sendMessage(tabId, { type: "lc-offscreen-ready" }, () => void chrome.runtime.lastError); } catch (e) {}
      });
      return;
    }
    const tabId = msg && msg.reqId != null ? _offReqTabs.get(msg.reqId) : undefined;
    if (tabId != null) {
      try { chrome.tabs.sendMessage(tabId, msg, () => void chrome.runtime.lastError); } catch (e) {}
      if (msg.type === "transcribe-done" || msg.type === "transcribe-error") _offReqTabs.delete(msg.reqId);
      return;
    }
    /* 查不到 reqId→tabId：port 直连上传路径（lc-upload 分块不经 transcribe 命令登记），
       或预下载等无 reqId 的状态类消息（transcribe-status）。兜底广播给所有注册过的
       content tab——content 端按 reqId 过滤，只有发起方响应，多标签并发安全。
       无注册 tab 则丢弃（tab 已关）。 */
    const _noReqStatus = (msg.reqId == null) && (msg.type === "transcribe-status");
    if (_contentTabs.size && (msg.reqId != null || _noReqStatus)) {
      _contentTabs.forEach((tid) => {
        try { chrome.tabs.sendMessage(tid, msg, () => void chrome.runtime.lastError); } catch (e) {}
      });
      return;
    }
    return; // 查不到 tabId（tab 已关）：丢弃，避免串台
  }
  /* content 注入页面后上报（lc-content-register），供 offscreen 回包兜底路由；幂等 */
  if (msg && msg.type === "lc-content-register") {
    if (sender.tab) _contentTabs.add(sender.tab.id);
    return;
  }
  /* content 真正收到 offscreen ready 后回 ack，才将其移出 pending —— 防止竞态误清空导致 ready 不再中转 */
  if (msg && msg.type === "lc-ready-ack") {
    if (sender.tab) _offReadyPending.delete(sender.tab.id);
    return;
  }
  if (msg && (msg.type === "transcribe" || msg.type === "transcribe-upload" || msg.type === "transcribe-cancel"
      || msg.type === "transcribe-range" || msg.type === "transcribe-online-stop" || msg.type === "lc-prefetch-model")) {
    if (sender.tab && msg.reqId != null) _offReqTabs.set(msg.reqId, sender.tab.id);
    // 不 return：命令继续广播到 offscreen（runtime.sendMessage 会送达到所有扩展上下文）
  }
  if (msg && msg.type === "lc-proxy-fetch") {
    const init = msg.init || {};
    /* 15s 超时：CDN 卡住就弃用，不无限等（AbortController） */
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 15000);
    fetch(msg.url, {
      method: init.method || "GET",
      headers: Object.assign({ Referer: "https://www.bilibili.com" }, init.headers || {}),
      signal: ctrl.signal
    })
      .then((res) => res.text().then((text) => ({ ok: res.ok, status: res.status, text })))
      .then((result) => { clearTimeout(timer); sendResponse(result); })
      .catch((e) => { clearTimeout(timer); sendResponse({ ok: false, error: (e && e.message) || String(e) }); });
    return true;
  }
  /* content script 里 chrome.offscreen 是 undefined（MV3 限制：offscreen API 仅在 SW/扩展页可用），
     必须由 SW 代为创建 offscreen 文档，否则全平台都走本地单线程（慢）。 */
  if (msg && msg.type === "lc-ensure-offscreen") {
    console.log("[BiliCC-DIAG-bg] lc-ensure-offscreen from sender.tab=", sender.tab ? sender.tab.id : "(NO TAB!)", "→ pending=", JSON.stringify([..._offReadyPending])); // DIAG
    if (sender.tab) _offReadyPending.add(sender.tab.id);
    console.log("[BiliCC-DIAG-bg] after add → pending=", JSON.stringify([..._offReadyPending])); // DIAG
    ensureOffscreenDoc(!!msg.force)
      .then((ok) => sendResponse({ ok: !!ok }))
      .catch((e) => sendResponse({ ok: false, error: String((e && e.message) || e) }));
    return true;
  }
  /* 保存小文件（字幕导出 SRT/VTT/TXT 等）：
     MV3 的 content script 里 chrome.downloads 是 undefined（downloads API 仅在扩展上下文可用），
     直接 <a download> 在 B 站等页面又被 CSP 静默拦截 → 导出点击无反应。
     故由 SW 代为调用 chrome.downloads.download 落盘（manifest 已含 downloads 权限）。
     仅收小文件（字幕几 KB~几 MB），base64 跨上下文安全；大文件（音频/视频）不走此通道。 */
  if (msg && msg.type === "lc-save-file") {
    try {
      /* MV3 SW 里 URL.createObjectURL 不可用（实测 is not a function），
         改用 data: URL —— chrome.downloads.download 原生支持，文件名由 filename 参数独立指定。
         ⚠️ Edge/Chrome 对 data: URL 下载会用 mime 推断扩展名（text/plain → .txt）覆盖 filename 的扩展名，
         故必须按 filename 扩展名映射正确的 mime，否则导出的 SRT 会落成 .txt。 */
      const ext = (msg.filename || "").split(".").pop().toLowerCase();
      const mimeByExt = {
        srt: "application/x-subrip",
        vtt: "text/vtt",
        ass: "text/plain;charset=utf-8",
        txt: "text/plain;charset=utf-8",
        json: "application/json;charset=utf-8",
        csv: "text/csv;charset=utf-8",
        m4a: "audio/mp4",
        mp4: "video/mp4",
        webm: "video/webm",
        wav: "audio/wav",
        mp3: "audio/mpeg",
      };
      const url = "data:" + (mimeByExt[ext] || msg.mime || "text/plain;charset=utf-8") + ";base64," + msg.data;
      chrome.downloads.download({
        url,
        filename: msg.filename || ("bilibili_" + Date.now() + ".txt"),
        conflictAction: "uniquify",
        saveAs: !!msg.saveAs,
      }, (id) => {
        if (chrome.runtime.lastError) {
          sendResponse({ ok: false, error: chrome.runtime.lastError.message || "download failed" });
        } else {
          sendResponse({ ok: true, id });
        }
      });
    } catch (e) {
      sendResponse({ ok: false, error: String((e && e.message) || e) });
    }
    return true;
  }
  /* 查「本地已下载」匹配音频文件（chrome.downloads.search）：
     用户之前已从浏览器下载过同视频的 .m4a，扩展无需再触发网络下载，直接拿本地用。
     匹配规则：规范化标题（去括号/空白/特殊符号）后做子串匹配 + 优先选 mime 属 audio/* 的项 */
  if (msg && msg.type === "lc-find-local-audio") {
    (async () => {
      try {
        const title = (msg.title || "").toString().trim();
        const bvid = (msg.bvid || "").toString().trim();
        if (!title && !bvid) return sendResponse({ ok: false, error: "标题为空" });
        const norm = (s) => (s || "").toLowerCase().replace(/[\s()（）【】\[\]「」『』"'!！?？,，。.·…\-_—:：|\\\/]/g, "");
        const tNeedle = norm(title);
        const items = await chrome.downloads.search({ orderBy: ["-startTime"], limit: 200, state: "complete" });
        const matches = [];
        for (const it of items) {
          if (!it || !it.filename) continue;
          const fn = it.filename.toLowerCase();
          const isAudio = /\.(m4a|mp3|m4s|aac|ogg|wav|flac)$/i.test(fn) || (it.mime && /^audio\//i.test(it.mime));
          if (!isAudio) continue;
          const fNorm = norm(fn.replace(/\.[^.]+$/, "")); // 去后缀
          /* 匹配：标题规范化后是文件名（去后缀）的子串；或反之；或含 BVID */
          let hit = false;
          if (bvid && fn.indexOf(bvid) >= 0) hit = true;
          if (!hit && tNeedle.length >= 4 && (fNorm.indexOf(tNeedle) >= 0 || tNeedle.indexOf(fNorm) >= 0)) hit = true;
          if (!hit && tNeedle.length >= 6) {
            /* 弱匹配：标题前 N 字与文件名前 N 字重叠率高 */
            const head = tNeedle.substring(0, 8);
            if (head && fNorm.indexOf(head) >= 0) hit = true;
          }
          if (hit) matches.push({ id: it.id, filename: it.filename, size: it.fileSize || 0, mime: it.mime || "" });
        }
        sendResponse({ ok: true, matches: matches.slice(0, 5) });
      } catch (e) {
        sendResponse({ ok: false, error: String((e && e.message) || e) });
      }
    })();
    return true;
  }
});

/* 在 SW 上下文创建/复用 offscreen 文档（WORKERS 理由，供本地 Whisper 多线程/WebGPU 推理） */
async function ensureOffscreenDoc(force) {
  if (typeof chrome === "undefined" || !chrome.offscreen || !chrome.offscreen.createDocument) return false;
  try {
    if (!force) {
      /* 复用已存在的文档：避免每次转写都销毁重建。多标签页同时转写时尤为关键——
         B 标签 ensureOffscreen 不能误杀 A 标签正在跑的 offscreen（否则 A 的转写 promise
         永远等不到回包，挂到 30 分钟超时）。单标签下还能保留模型实例缓存，免去每次重头实例化。 */
      try {
        const ctxs = await chrome.runtime.getContexts({ contextTypes: ["OFFSCREEN_DOCUMENT"] });
        if (ctxs && ctxs.some((c) => (c.documentUrl || "").endsWith("offscreen.html"))) return true;
      } catch (e) {}
    }
    /* 强制重建（content 端 ping 探测到僵尸文档无响应）：关旧文档 + 建新文档。
       close→create 存在竞态——旧文档尚未完全注销时 create 会抛「已存在」而被 catch，
       导致 offscreen 彻底建不出来、content 端 ping 永远无响应 → 误判「不可用」回退本地。
       故重试若干次规避：每次先 close 再 create，间隔 200ms 等注销落定。 */
    for (let attempt = 0; attempt < 3; attempt++) {
      try { if (chrome.offscreen.closeDocument) await chrome.offscreen.closeDocument(); } catch (e) {}
      try {
        await chrome.offscreen.createDocument({
          url: chrome.runtime.getURL("offscreen.html"),
          reasons: ["WORKERS"],
          justification: "本地 Whisper 推理（多线程 WASM / WebGPU）",
        });
        return true;
      } catch (e) {
        await new Promise((r) => setTimeout(r, 200));
      }
    }
    return false;
  } catch (e) {
    console.warn("[BiliCC-bg] 创建 offscreen 失败:", e && e.message);
    return false;
  }
}