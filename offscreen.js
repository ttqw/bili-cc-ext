/*
 * offscreen.js — 本地 Whisper 推理进程
 *
 * 跑在 chrome-extension:// 上下文（Offscreen Document），天生 crossOriginIsolated，
 * 因此 onnxruntime-web 的多线程 WASM（SharedArrayBuffer）能真正并行，numThreads 可 4-8。
 * 同时 WebGPU 在此上下文也可用。相比 content script（B站页面，非 crossOriginIsolated，
 * 多线程被锁 1 线程），这是音频转字幕提速的治本方案。
 *
 * 通信：content.js 通过 chrome.runtime.sendMessage({type:'transcribe', urls, headers}) 传音频地址，
 *       本文件通过 background 的 lc-stream-proxy 分块代理下载音频（避免跨上下文传二进制丢失），
 *       逐段回传 transcribe-status / transcribe-segment / transcribe-done / transcribe-error。
 * 模型直接 fetch hf-mirror（manifest 已授权 host_permissions），无需 CORS 代理。
 */
(() => {
  "use strict";
  console.log("[BiliCC] offscreen.js loaded · R152 language-fix — 若此文件未加载，实时字幕会回退本地单线程");
  /* 环境自检：offscreen.js 必须跑在扩展上下文（chrome-extension://）。若被当成本地文件
     直接用 file:// 打开（调试时常发生），chrome 为 undefined，下面所有 chrome.runtime.* 注册都会崩，
     并产生 "Cannot read properties of undefined (reading 'onConnect')" 这类误导报错。
     此处提前识别并干净退出，避免 file:// 调试产物污染对真实 offscreen 的判断。 */
  if (typeof chrome === "undefined" || !chrome.runtime || !chrome.runtime.id) {
    console.warn("[BiliCC] offscreen.js 在非扩展上下文加载（chrome.runtime 不可用）。" +
      "若你是从 file:// 直接打开 offscreen.html 调试，属正常现象，不影响扩展真实的 offscreen 文档；" +
      "请通过扩展正常入口（B站页面点转字幕）触发，offscreen 会由 background 以 chrome-extension:// 创建。");
    return;
  }
  /* 运行时错误监控（R-monitor）：捕获实际运行中未处理的异常 / 未决 Promise，断言出错位置
     （文件:行:列）并上报 content 写入运行日志(eventLog)。无需用户手动贴控制台，
     即可在「📋 导出运行日志」中看到真实错误、堆栈与发生环节。
     紧贴 file:// 守卫之后注册 —— 仅对真实扩展上下文生效（file:// 已在上面早退）。 */
  function _recordRuntimeError(phase, err) {
    const e = (err && err.error) ? err.error : (err && err.reason) ? err.reason : err;
    const msg = (e && e.message) || (err && err.message) || String(err);
    const stack = (e && e.stack) || "";
    const loc = (err && err.filename) ? (String(err.filename).split("/").pop() + ":" + (err.lineno || "?") + ":" + (err.colno || "?")) : "";
    const detail = { phase: phase || "offscreen", message: msg, stack: stack, loc: loc, at: Date.now() };
    try { post({ type: "runtime-error", detail: detail }); } catch (_) {}
    console.error("[BiliCC-offscreen][runtime-error] " + (phase ? ("[" + phase + "] ") : "") + msg + (loc ? (" @ " + loc) : "") + (stack ? ("\n" + stack) : ""));
    return detail;
  }
  /* 显式断言：条件不成立时记录失败原因并落到运行日志（断言位置 + 上下文），返回布尔。
     用于关键入口（音频缓冲非空、模型已就绪等）把晦涩崩溃转成可读诊断。 */
  function _assertLoc(label, cond, ctx) {
    if (cond) return true;
    _recordRuntimeError("assert:" + label, new Error("断言失败[" + label + "]：" + (ctx || "")));
    return false;
  }
  if (typeof window !== "undefined") {
    window.addEventListener("error", (ev) => _recordRuntimeError("uncaught", ev));
    window.addEventListener("unhandledrejection", (ev) => _recordRuntimeError("unhandledrejection", ev));
  }
  /* ⚠️ 尽早注册 ping 响应：只要脚本一开始执行就能回 ready，不再依赖后面初始化（含 handleTranscribe 等）
     是否成功。修复"offscreen 未就绪（8s 内无 ready）"——此前完整 listener 在文件末尾(1246)注册，
     若中间某步初始化抛错/卡住，listener 不注册 → ping 无响应 → content 误判未就绪 → 回退本地单线程（慢）。 */
  try {
    chrome.runtime.onMessage.addListener((msg) => {
      if (msg && msg.type === "lc-ping") {
        try { chrome.runtime.sendMessage({ type: "lc-offscreen-ready" }); } catch (e) {}
      }
    });
  } catch (e) {}

  const HF_MIRROR = "https://hf-mirror.com";

  /* 模型 fetch 缓存层（R277 修正）：transformers.js 在扩展环境的浏览器缓存（相对路径 key）不可用
     ——Cache API 要求合法 scheme，chrome-extension 相对解析不可存储/匹配必失败 → 其兜底直连下载
     每次重复。故覆写 fetch：hf-mirror 请求 → 先查缓存（完整 URL key，与 prefetchModelToCache 同 key）
     命中直接返回；miss 直连下载并写缓存。双向命中，刷新/多标签不重下。 */
  try {
    if (typeof window !== "undefined" && typeof window.fetch === "function") {
      const _origFetch = window.fetch.bind(window);
      window.fetch = async (input, init) => {
        const url = typeof input === "string" ? input : (input && input.url);
        if (url && url.indexOf("hf-mirror.com") >= 0) {
          try {
            if (typeof caches !== "undefined") {
              const c = await caches.open("transformers-cache");
              const hit = await c.match(url);
              if (hit) return hit;
            }
          } catch (e) {}
          /* miss 兜底直连：60s 无完成即 abort（防 hf-mirror 挂起导致模型加载永久卡死）；
             成功（status 200）写缓存。仅完整 200 响应写（Range 探测的 206 部分响应不能存，会污染缓存） */
          const _ctrl = new AbortController();
          const _t = setTimeout(() => { try { _ctrl.abort(); } catch (e) {} }, 60000);
          let res;
          try {
            res = await _origFetch(input, Object.assign({}, init, { signal: _ctrl.signal }));
          } catch (e) {
            clearTimeout(_t);
            throw e;
          }
          clearTimeout(_t);
          try {
            if (res && res.status === 200 && typeof caches !== "undefined") {
              const c = await caches.open("transformers-cache");
              await c.put(url, res.clone());
            }
          } catch (e) {}
          return res;
        }
        return _origFetch(input, init);
      };
    }
  } catch (e) {}

  /* 繁简转换已收敛到 lexicon.js 的 LC_LEXICON.toSimplified（唯一真源，含 fallback 表）；
     此处仅委托，避免 content/offscreen 各维护一份导致漂移（R208）。 */
  function toSimplified(s) {
    return (typeof LC_LEXICON !== "undefined" && LC_LEXICON.toSimplified) ? LC_LEXICON.toSimplified(s) : (s || "");
  }

  let _tf = null;
  async function loadTransformers() {
    if (_tf) return _tf;
    const url = chrome.runtime.getURL("vendor/transformers.min.js");
    _tf = await import(url);
    return _tf;
  }

  /* Whisper 转写器（从 content.js 搬入；offscreen 下多线程 WASM 真正生效） */
  // ── SenseVoice 引擎（sherpa-onnx 浏览器构建，离线中文专精；接口对齐 WhisperTranscriber）──
class SenseVoiceTranscriber {
  constructor(onStatus) {
    this.onStatus = onStatus || (() => {});
    this.modelId = "sherpa-onnx-sensevoice-zh-en-ja-ko-yue-int8-2024-07-17";
    this.settings = null;
    this.diag = [];
    this._energy = undefined;
    this._worker = null;
    this._ready = false;
    this._cache = new Map();
    this._workerUrl = (typeof chrome !== "undefined" && chrome.runtime && chrome.runtime.getURL)
      ? chrome.runtime.getURL("sensevoice/sensevoice-worker.js")
      : "/sensevoice/integ/sensevoice-worker.js";
    this._assets = null;
    this._pending = null;
    this._initResolve = null;
    this._initReject = null;
    this._initPromise = null; /* [R344] init 在飞 Promise：并发 ensureModel 复用同一份，避免重复 postMessage 254MB */
    this._cfg = { lang: "zh", threads: 1, seg: 0, itn: 1 };
    this.cancelled = false; /* R303g：取消标志（cancel() 设置，transcribeBuffer 多个 await 后校验） */
    this._segments = []; /* R303j：逐窗 segment 收集（worker 每窗发一条 segment），done.segmented 时据此组 chunks */
  }
  _status(s) { try { this.onStatus(s); } catch (e) {} }
  async _getBytes(url) {
    if (this._cache.has(url)) return this._cache.get(url);
    const r = await fetch(url);
    if (!r.ok) throw new Error("fetch " + url + " -> " + r.status);
    const b = new Uint8Array(await r.arrayBuffer());
    this._cache.set(url, b);
    return b;
  }
  _readSettings(opts) {
    const s = opts || this.settings || {};
    this._cfg.lang = s.language || s.lang || s.aiLang || "zh"; /* R303c：面板字段是 language，原读 s.lang 永远回退中文（选 SenseVoice 后语言设置失效 bug） */
    this._cfg.threads = s.threads || 1;
    /* R310：SenseVoice 分段三旋钮俱由面板驱动（不再写死）。
       块长=面板「块长」chunkLength（与 Whisper 同一旋钮，优先），seg 作回退，缺省 30s 自动；
       间隔=面板「重叠」strideLength（窗间重叠秒数，默认 0）；
       段长=面板新增「段长」segLen（窗内文本切分目标长度，默认 40 字）。
       R303j：seg 早期曾被误判"分窗出空字"退整段单窗；现实证分窗正常，整段单窗喂长音频会卡死/误杀，故用分窗。 */
    const _block = (s.chunkLength && s.chunkLength > 0) ? s.chunkLength : ((s.seg && s.seg > 0) ? s.seg : 0);
    this._cfg.seg = _block;
    this._cfg.stride = (s.strideLength && s.strideLength > 0) ? s.strideLength : 0;
    this._cfg.segLen = (s.segLen && s.segLen > 0) ? s.segLen : 40;
    if (s.itn !== undefined) this._cfg.itn = s.itn;
    return s;
  }
  async ensureModel(opts) {
    const s = this._readSettings(opts);
    const base = s.modelBaseUrl || s.senseVoiceModel
      || (typeof chrome !== "undefined" && chrome.runtime && chrome.runtime.getURL
        ? chrome.runtime.getURL("sensevoice") : "/sensevoice");
    /* R304：模型默认读扩展本地 sensevoice/model.int8.onnx（已随扩展打包/侧载），
       不再默认联网 hf-mirror 拉 239MB（浪费且慢）。需联网时由设置 senseVoiceModel/modelUrl 指定。 */
    const modelBase = s.senseVoiceModel || base;
    const WASM_URL = s.wasmUrl || base + "/sv-node.wasm";
    const MODEL_URL = s.modelUrl || modelBase + "/model.int8.onnx";
    const TOKENS_URL = s.tokensUrl || modelBase + "/tokens.txt";
    /* [R344] 已初始化：直接复用，绝不再向 Worker postMessage 254MB init（否则内存爆 →
       "Data cannot be cloned, out of memory"）。实证：warmup 已 arm 并初始化 Worker 后，
       transcribeOnline 因 _onlineArmed 未交接而二次 arm → 复用同一 transcriber → ensureModel 又被调用
       → 重复 postMessage 254MB → OOM → 字幕 0 条（日志 bili-cc-log_DeepSeek…1786890075836.json）。 */
    if (this._ready && this._worker) return true;
    /* [R344] 正在初始化中（首调 postMessage 254MB 后 Worker 编译 239MB 模型期间）：并发的二次调用
       复用同一 init Promise，而不是再 postMessage 254MB → OOM。worker 被取消置 null 时跳过此分支。 */
    if (this._initPromise && this._worker) return this._initPromise.then(() => true); /* [R344] 复用同一 init，成功即就绪 */
    this._status("SenseVoice 拉取模型…");
    this._assets = {
      wasm: await this._getBytes(WASM_URL),
      model: await this._getBytes(MODEL_URL),
      tokens: await this._getBytes(TOKENS_URL),
    };
    if (!this._worker) {
      this._worker = new Worker(this._workerUrl);
      this._worker.onmessage = (e) => this._onWorker(e.data);
      /* R303c 修复：worker 加载/运行错误必须 reject 挂起的 init/transcribe Promise，
         否则 importScripts 失败或 worker 抛错时 init Promise 永久挂起 → 卡在"加载引擎"无报错 */
      this._worker.onerror = (e) => {
        const msg = "SenseVoice Worker 错误：" + String((e && e.message) || e || "未知");
        this._err = msg;
        if (this._initReject) { const r = this._initReject; this._initReject = null; r(new Error(msg)); }
        else if (this._pending) { const p = this._pending; this._pending = null; p.reject(new Error(msg)); }
      };
    }
    this._status("SenseVoice 加载引擎（Worker 同步编译）…");
    this._initPromise = new Promise((resolve, reject) => {
      this._initResolve = resolve; this._initReject = reject;
      this._worker.postMessage({
        type: "init",
        wasm: this._assets.wasm.slice().buffer,
        model: this._assets.model.slice().buffer,
        tokens: this._assets.tokens.slice().buffer,
        config: this._cfg,
      });
    });
    try {
      await this._initPromise;
      this._ready = true;
      this._status("SenseVoice 就绪");
      return true;
    } catch (e) {
      /* init 失败：清就绪标志，允许下次重建（不残留 _initPromise 死锁） */
      this._ready = false;
      throw e;
    } finally {
      this._initPromise = null;
    }
  }
  async _decode16k(arrayBuffer) {
    /* R305：必须用 OfflineAudioContext 而非 AudioContext——
       offscreen 文档无用户手势，`new AudioContext()` 被自动播放策略挂起（suspended），
       suspended context 上的 decodeAudioData 挂起不 resolve → 状态永远停在"SenseVoice 解码音频…"、
       无错误无下文（用户实拍"解码音频异常，一直加载但没跑起来"；日志停在该行后无任何回传）。
       Whisper 路径（:499）早已用 OfflineAudioContext 绕开此坑（注释"不受自动播放策略挂起"），SenseVoice 对齐。
       length 传 1 仅是占位（decodeAudioData 的 length 参数无意义），与 Whisper 同款。 */
    const tmp = new OfflineAudioContext(2, 1, 16000);
    const buf = await tmp.decodeAudioData(arrayBuffer.slice(0));
    let samples;
    if (buf.sampleRate === 16000 && buf.numberOfChannels === 1) {
      samples = buf.getChannelData(0);
    } else {
      const ch = Math.ceil(buf.duration * 16000);
      const oac = new OfflineAudioContext(1, ch, 16000);
      const src = oac.createBufferSource();
      src.buffer = buf; src.connect(oac.destination); src.start();
      samples = await oac.startRendering().then((r) => r.getChannelData(0));
    }
    return { samples, rate: 16000 };
  }
  async transcribeBuffer(arrayBuffer, onProg, onSegment) {
    if (!this._ready) await this.ensureModel();
    if (this.cancelled) throw new Error("cancelled");
    this._readSettings(this.settings);
    this._status("SenseVoice 解码音频…");
    const { samples, rate } = await this._decode16k(arrayBuffer);
    if (this.cancelled) throw new Error("cancelled");
    onProg && onProg(0, 1);
    const chunks = await new Promise((resolve, reject) => {
      this._segments = [];
      this._pending = { resolve, reject, onSegment, onProg };
      this._worker.postMessage({ type: "transcribe", samples, rate, config: this._cfg });
    });
    const dur = samples.length / rate;
    this._status("SV诊断: offscreen-chunks " + chunks.length + " 段 文本总长=" + (chunks.reduce((a, c) => a + (c.text ? c.text.length : 0), 0)));
    if (onSegment) onSegment(chunks, chunks.length, chunks.length);
    onProg && onProg(1, 1);
    return { chunks: chunks, duration: dur, energy: undefined, diag: this.diag };
  }
  dispose() {
    /* 引擎切换（sensevoice↔whisper）时释放旧实例：terminate worker，避免常驻泄漏；
       清空字节缓存（254MB 模型/14.8MB wasm 不再占内存）。 */
    try { if (this._worker) { this._worker.terminate(); this._worker = null; } } catch (e) {}
    try { this._cache = new Map(); } catch (e) {}
    this._ready = false;
    this._initResolve = null; this._initReject = null; this._initPromise = null; this._pending = null;
  }
  cancel() {
    /* R303g：取消转写。SenseVoice 的 worker 一次性解码整段、无分段间检查点，
       故必须：①置取消标志；②拒绝挂起的 init（模型加载中取消）与 transcribe（推理中取消）
       Promise（均抛 "cancelled"，runTranscribe 的 catch 据 /cancelled/ 特判为"已取消"）；
       ③terminate worker 真正中断后台解码。terminate 后 _worker=null 且 _ready=false，
       下次转写经 ensureModel 重建 worker，干净无残留。 */
    this.cancelled = true;
    if (this._initReject) { const r = this._initReject; this._initReject = null; this._initResolve = null; r(new Error("cancelled")); }
    if (this._pending) { const p = this._pending; this._pending = null; p.reject(new Error("cancelled")); }
    try { if (this._worker) { this._worker.terminate(); this._worker = null; this._ready = false; } } catch (e) {}
    this._initPromise = null; /* [R344] 取消时清在飞 init，避免旧 Promise 残留导致后续复用卡死 */
  }
  _onWorker(m) {
    if (!m) return;
    if (m.type === "ready") {
      if (this._initResolve) { const r = this._initResolve; this._initResolve = null; this._initReject = null; r(); }
    } else if (m.type === "ready-worker") {
    } else if (m.type === "status") {
      this._status(m.msg);
    } else if (m.type === "segment") {
      /* R303j+R309：worker 发带时间戳 chunk；R309 起已升级为【句级】segment（窗内逐句 + 比例插值子时间戳），
         粒度接近 Whisper。边收边推给 onSegment 做渐进字幕；最终 done.segmented 时把累积的 _segments 作为 chunks 返回。 */
      this._segments.push({ text: m.text || "", start: (m.start || 0), end: (m.end || 0) });
      if (this._pending && this._pending.onSegment) {
        try { this._pending.onSegment(this._segments.slice(), (m.index || this._segments.length), (m.total || this._segments.length)); } catch (e) {}
      }
    } else if (m.type === "done") {
      if (this._pending) {
        const p = this._pending; this._pending = null;
        if (m.segmented) p.resolve((this._segments && this._segments.length) ? this._segments : []);
        else p.resolve([{ text: m.text || "", start: 0, end: (m.dur || 0) }]);
      }
    } else if (m.type === "error") {
      if (this._pending) { const p = this._pending; this._pending = null; p.reject(new Error(m.message)); }
      else if (this._initReject) { const r = this._initReject; this._initReject = null; r(new Error(m.message)); }
    }
  }
}
  class WhisperTranscriber {
    constructor(onStatus) {
      this.onStatus = onStatus;   // (txt, isErr, pct) => void
      this.diag = [];             /* 环节诊断：每次转写记录每步真实数据（解码/推理/覆盖/降级），出错时带回给 content 展示 */
      this.pipeline = null;          /* 当前活跃实例（单实例缓存或并行池[0]） */
      this._instances = new Map();   /* 实例缓存：key=`${modelId}@${dtype}` → pipeline（实时tiny/完整base 互不干扰） */
      this._pipelines = []; /* 并行推理池：同一 key 下加载 N 个独立实例（别名模型目录）并发推理数段 */
      this._parallelCount = 1;
      this._parallelActive = 1;
      this.modelId = "Xenova/whisper-small"; /* 默认 small（准确率优先）；ensureModel 按设置覆盖 */
      this._lastLoadError = null; /* 最近一次模型加载/下载失败的底层错误，供失败原因诊断与日志 */
      this.gpu = false;
      this.cancelled = false;
      this.settings = null; /* 用户设置：{model,language,beams,seg,device,noSpeech} */
    }
    /* R304：跨引擎/模型切换时销毁旧实例，避免 offscreen 复用缓存导致引擎切换失效。 */
    dispose() {
      try {
        for (const v of this._instances.values()) { try { if (v && typeof v.dispose === "function") v.dispose(); } catch (e) {} }
        this._instances.clear();
        this._pipelines = [];
        this.pipeline = null;
      } catch (e) {}
    }
    async ensureModel() {
      this.cancelled = false;
      const tf = await loadTransformers();
      const { pipeline, env } = tf;
      env.remoteHost = HF_MIRROR;       // 远端镜像：本地无模型时兜底下载
      env.allowLocalModels = true;      // R178：优先读扩展内 models/ 本地模型（秒加载，免首载等待）
      env.localModelPath = chrome.runtime.getURL("models/");
      env.backends = env.backends || {};
      env.backends.onnx = env.backends.onnx || {};
      env.backends.onnx.wasm = env.backends.onnx.wasm || {};
      /* offscreen 是 chrome-extension:// 上下文（manifest 已配 COEP=credentialless / COOP=same-origin）→ crossOriginIsolated
         → SharedArrayBuffer 可用，WASM 多线程真正并行。
         ⚠️ COEP 用 credentialless 而非 require-corp：二者都给 crossOriginIsolated（SAB 照常），
            但 credentialless 对跨站请求剥离凭证后放行、不强制 CORP/CORS 头 → 模型从 hf-mirror 直拉不再被 COEP 拦下。
            同域资源（vendor/wasm/worker 均 chrome-extension:// 同源）不受影响。
         线程数由用户设置控制（1~4，默认 4）。⚠️ 实机 threads≥6 全占 CPU 卡网页，硬封顶 4（不论核数）；4 核及以下机器进一步封顶 2：
         推理线程全占 CPU 时视频解码/网页必卡（用户实测），封顶保证留核给网页。
         WebGPU 后端时 numThreads 无影响（GPU 推理）。 */
      const coi = (typeof crossOriginIsolated !== "undefined") ? crossOriginIsolated : false;
      const st = aiSettings(this.settings);
      const want = parseInt(st.threads, 10);
      /* 线程硬封顶 4：用户指定默认 4，≥6 全占 CPU 卡网页（用户实机铁律）；设置 >4 一律降到 4。
         4 核及以下再封顶 2，保证留核给网页（用户实测全占 CPU 卡）。 */
      const th = (want > 0 && want <= 8) ? Math.min(want, 4) : 2;
      const cores = (typeof navigator !== "undefined" && navigator.hardwareConcurrency > 0) ? navigator.hardwareConcurrency : 4;
      /* 量化等级（提前到这里声明：并行度 / 线程预算 / 实例池加载都依赖它）：
         q8 标准（whisper 官方 quantized，体积小质量稳）/ q4（whisper 的 decoder 用 q4f16 混合精度，
         实测体积反而更大——base q4=142MB vs q8=77MB，属负优化，仅作可选项保留） */
      const dtype = (st.dtype === "q4") ? "q4" : "q8";
      const _P = parallelCountFor(st.model, cores, dtype);
      /* [R292 改动·原逻辑已注释，可一键回退]
      const _totalCap = Math.max(1, Math.min(4, (cores > 1 ? cores - 1 : 4)));
      this._numThreads = Math.max(1, Math.min(want, 2, Math.floor(_totalCap / _P)));
      原问题（见 6:47 视频日志"WASM 1线程 × 1实例"）：_totalCap 硬封 4，而 base 的 _P 随核数放大到 4~6
      → floor(4/_P)=0 → 线程被饿成 1；且别名并行实例在镜像上常缺失→静默塌成 1 实例 → 最终 1实例×1线程，极慢。
      R291 已证 segment<chunk 时多线程本身安全（bench small+4线程+20s段 RTF1.0），故恢复真实多线程提速。 */
      const _threadBudget = (coi) ? Math.min(cores - 1, 8) : 1;   /* COI 环境吃满核数(封顶8)；非 COI 无 SAB 只能单线程 */
      const _perInst = Math.max(1, Math.floor(_threadBudget / Math.max(1, _P)));
      this._numThreads = Math.max(1, Math.min(want, _perInst));   /* 即便 _P 塌成 1，主实例也跑满多线程 */
      /* [R292 改动结束] */
      env.backends.onnx.wasm.numThreads = this._numThreads;
      env.backends.onnx.wasm.wasmPaths = chrome.runtime.getURL("vendor/");
      /* 后端固定 WASM（WebGPU 已移除：本机 Intel 核显 fp16 实测输出乱码崩坏） */
      this.gpu = false;

      /* 模型链：用户所选优先，后续按体积降级兜底（保证能跑起来） */
      const MODELS = resolveLoadChain(st, coi);
      const short = (mid) => (mid || "").split("/").pop();
      /* 先预下载第一个模型（带超时+重试，防 transformers.js 单次 fetch 卡死）：
         写入 transformers-cache 后，transformers.js 加载直接命中，秒开 */
      if (MODELS.length) {
        /* 实例缓存：同模型+dtype 已加载则秒切（实时tiny/完整base 各自只加载一次，切换不重载） */
        const _cacheKey = (MODELS[0] || "Xenova/whisper-base") + "@" + dtype;
        /* 缓存命中：恢复该模型的完整并行池（主实例 + 别名实例），秒切不重载 */
        if (this._instances.has(_cacheKey)) {
          this.pipeline = this._instances.get(_cacheKey);
          const P = _P;
          const pool = [this.pipeline];
          for (let pi = 1; pi < P; pi++) {
            const akey = (MODELS[0] + "-p" + pi) + "@" + dtype;
            const inst = this._instances.get(akey);
            if (inst) pool.push(inst);
          }
          this._active = pool;
          this._parallelActive = pool.length;
          this._parallelCount = pool.length;
          this._pipelines = pool.slice();
          this.modelId = MODELS[0]; /* ⚠️ 必须同步：实时(tiny)↔完整(base) 来回切时，缓存命中若不更新 modelId，
                                       状态栏/诊断会一直显示上一个模型，误导排障 */
          if (this.onStatus) this.onStatus("识别引擎就绪 · 复用 · " + _cacheKey.split("@")[0].split("/").pop() + "（" + (this._numThreads || 1) + " 线程 × " + pool.length + " 实例）");
          return true;
        }
        const localFirst = await isLocalModel(MODELS[0], dtype); /* R178：本地已打包(q4/q8 同名随 dtype)则跳过远端预下载 */
        if (localFirst) {
          if (this.onStatus) this.onStatus("加载本地识别引擎 · " + short(MODELS[0]) + "（已打包，秒加载）…", false, null);
        } else {
          const prefetched = await prefetchModelToCache(MODELS[0], dtype, (loadedMB, totalMB, speedMBps) => {
            if (this.onStatus && totalMB > 0) {
              const pct = Math.round((loadedMB / totalMB) * 100);
              /* 显示下载速度：用户看到 0.3MB/s 就知道是慢不是卡死 */
              const spdTxt = speedMBps > 0 ? " · " + speedMBps.toFixed(1) + "MB/s" : "";
              this.onStatus("下载识别模型 " + pct + "%（" + loadedMB.toFixed(1) + "/" + totalMB.toFixed(1) + "MB）" + spdTxt, false, pct);
            } else if (this.onStatus) {
              this.onStatus("下载识别模型 " + loadedMB.toFixed(1) + "MB…", false, null);
            }
          });
          /* 预下载失败（网络差/镜像限流）→ 明确提示，避免静默走 transformers.js 挂死 */
          if (!prefetched && this.onStatus) {
            this.onStatus("模型预下载失败（网络波动），尝试默认下载方式…", true);
          }
        }
      }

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
          const pct = Math.round((loaded / total) * 100);
          /* 速度 + 预计剩余时间：让用户知道下载在推进、还要等多久 */
          const el = (now - dlT0) / 1000;
          const speed = el > 2 ? (loaded / 1048576) / el : 0;
          const remainMB = (total - loaded) / 1048576;
          const eta = speed > 0.05 ? Math.round(remainMB / speed) : null;
          const etaTxt = eta != null ? (eta >= 60 ? Math.floor(eta / 60) + "分" + (eta % 60) + "秒" : eta + "秒") : "…";
          const spdTxt = speed > 0 ? " · " + speed.toFixed(1) + "MB/s · 预计还需 " + etaTxt : " · 预计还需 " + etaTxt;
          this.onStatus("下载识别模型 " + pct + "%（" + (loaded / 1048576).toFixed(1) + "/" + (total / 1048576).toFixed(1) + "MB）" + spdTxt, false, pct);
        }
      };
      const tryLoad = async (device, dtype, label, mid) => {
        if (this.cancelled) throw new Error("cancelled");
        if (this.onStatus) this.onStatus("加载识别引擎 · " + label + "…", false, null);
        return pipeline("automatic-speech-recognition", mid, {
          device,
          dtype: { encoder_model: dtype, decoder_model_merged: dtype },
          progress_callback: onProg,
        });
      };
      /* 并行实例池：按模型大小决定并行度（base→双实例提速；tiny 已快→单实例；small 保内存→单实例）。
         用别名模型目录（whisper-base-p2）保证"不同 modelId 字符串→pipeline 缓存不同键→独立实例"，
         规避同 modelId 并发覆盖（记忆铁律）。spike 已验证别名独立实例并发 await 返回非空。
         加载阶段对 P 个实例串行加载（本地模型秒加载），推理阶段并发（见 _runSegments）。 */
      const P = _P;
      this._active = [];
      let chosenMid = null;
      for (const mid of MODELS) {
        const insts = [];
        for (let pi = 0; pi < P; pi++) {
          const alias = pi === 0 ? mid : (mid + "-p" + pi);
          const akey = alias + "@" + dtype;
          let inst = this._instances.get(akey);
          if (!inst) {
            try {
              inst = await tryLoad("wasm", dtype, "WASM 并行 · " + short(alias) + (pi > 0 ? "（实例" + (pi + 1) + "）" : ""), alias);
            } catch (e) {
              if (/cancelled/.test(e.message || "")) return false;
              this._lastLoadError = e;
              console.warn("[BiliCC-offscreen] 并行实例 " + alias + " 加载失败:", e && e.message);
              inst = null;
            }
            if (inst) this._instances.set(akey, inst);
          }
          if (inst) insts.push(inst);
        }
        if (insts.length) { chosenMid = mid; this._active = insts; break; }
        if (this.onStatus) this.onStatus("模型 " + short(mid) + " 加载失败，自动切换更小模型…", true);
      }
      if (!this._active.length) {
        const _reason = this._lastLoadError ? classifyModelError(this._lastLoadError, "transformers-load").text : "请检查网络或磁盘空间";
        if (this.onStatus) this.onStatus("识别引擎加载失败：" + _reason, true);
        this._parallelActive = 1;
        this._pipelines = [];
        return false;
      }
      this.pipeline = this._active[0];   /* 兼容 _runWhole 等单实例调用 */
      this.modelId = chosenMid;
      this._parallelActive = this._active.length;
      this._pipelines = this._active.slice();
      /* 实例缓存上限（LRU 按插入序）：来回切 tiny/base/small 会不断堆权重进内存，
         超过 4 个就释放最老的、且不在当前池里的实例。 */
      const MAX_INST = 4;
      if (this._instances.size > MAX_INST) {
        for (const [k, v] of Array.from(this._instances)) {
          if (this._instances.size <= MAX_INST) break;
          if (this._active.indexOf(v) !== -1) continue; /* 当前正在用，不能释放 */
          this._instances.delete(k);
          try { if (v && typeof v.dispose === "function") v.dispose(); } catch (e) {}
          console.log("[BiliCC-offscreen] 释放缓存实例:", k);
        }
      }
      if (this.onStatus) {
        this.onStatus("识别引擎就绪 · WASM（" + (this._numThreads || 1) + " 线程" + (this._numThreads > 1 ? " 多线程" : " 单线程") + " × " + this._parallelActive + " 实例并行）· " + short(this.modelId));
      }
      this._parallelCount = this._parallelActive;
      /* 模型加载确认日志（定位"pipeline 存在但返回空"问题） */
      console.log("[BiliCC-offscreen] 模型就绪:", this.modelId, "后端: WASM", "线程:", this._numThreads, "并行实例:", this._parallelActive, "pipeline类型:", typeof this.pipeline);
      return true;
    }
    /* 解码音频 → 分级推理：渐进分段(30→60→120→240→300s，边转边显示) → 120s 等分(容错) → 整段(兜底)。
       前级失败自动降级；chunks 空但有 text 时兜底成单条，绝不出现空字幕 */
    async transcribeBuffer(arrayBuffer, onProg, onSegment) {
      if (this.cancelled) throw new Error("cancelled");
      if (!this.pipeline) throw new Error("引擎未就绪");
      this.diag = [];
      this._noSpeechOverride = null; /* 全空兜底：首次全空时临时放宽 no_speech_threshold 重跑一次 */
      this._langOverride = null;     /* 全空兜底：放宽静音仍空时临时强制语言自动检测重跑一次 */
      const t0 = Date.now();
      this.diag.push({ s: "配置", ok: true, d: (this.settings && this.settings.model || "?") + " · " + this.backendLabel() + " · beams=" + ((this.settings && this.settings.beams) || 1) + " · seg=" + ((this.settings && this.settings.seg) || 0) + "s · threads=" + ((this.settings && this.settings.threads) || 2) });
      if (this.onStatus) this.onStatus("解码音频…（后端：" + this.backendLabel() + "）");
      try { post({ type: "lc-flow", step: "decode", status: "start", meta: { bytes: arrayBuffer.byteLength } }); } catch (e) {}
      /* OfflineAudioContext：offscreen 无真实音频输出，离线程解码/重采样更轻、不受自动播放策略挂起 */
      const ctx = new OfflineAudioContext(2, 1, 16000);
      const audioBuf = await ctx.decodeAudioData(arrayBuffer.slice(0));
      let f32;
      if (audioBuf.numberOfChannels <= 1) {
        f32 = audioBuf.getChannelData(0);
      } else {
        const l = audioBuf.getChannelData(0), r = audioBuf.getChannelData(1);
        f32 = new Float32Array(l.length);
        for (let i = 0; i < l.length; i++) f32[i] = (l[i] + r[i]) / 2;
      }
      const duration = audioBuf.duration;
      try { ctx.close(); } catch (e) {}
      this.diag.push({ s: "解码", ok: true, d: "时长 " + duration.toFixed(1) + "s / 样本 " + f32.length + " / " + audioBuf.numberOfChannels + " 声道" });
      try { post({ type: "lc-flow", step: "decode", status: "end", meta: { duration: Math.round(duration) } }); } catch (e) {}

      /* 音频完整性检查（防"假装识别导出空字幕"）：音频为空/极短/解码失败 →
         必须明确报错，不允许静默出空结果 */
      if (!f32 || f32.length < 8000 || !(duration > 0.1 && isFinite(duration))) {
        throw new Error("音频解码异常（时长 " + (duration || 0).toFixed(2) + "s，数据可能下载不完整）。请重新解析音频或检查网络后重试");
      }

      /* 解码诊断：全音频能量 + 每秒能量桶。低能量区间（对应字幕空洞）可据此区分
         "音频无信号"（下载缺失/源静音）vs "有信号但模型没出字"（漏识）——一步定位漏段根因。
         全音频能量每 4 帧取 1 采样，避免"前段静音、后面有声"被误判为静音。 */
      let audioEnergy = 0;
      let energyBands = null;
      try {
        const BAND = 16000; /* 1s 桶（16k 采样率） */
        const nb = Math.max(1, Math.ceil(f32.length / BAND));
        energyBands = new Float32Array(nb);
        let e = 0, cnt = 0;
        for (let i = 0; i < f32.length; i++) {
          const s = f32[i];
          if (i % 4 === 0) { e += s * s; cnt++; }
          energyBands[Math.min(nb - 1, Math.floor(i / BAND))] += s * s;
        }
        for (let k = 0; k < nb; k++) {
          const n = Math.min(BAND, f32.length - k * BAND);
          energyBands[k] = n > 0 ? Math.sqrt(energyBands[k] / n) : 0;
        }
        audioEnergy = cnt ? Math.sqrt(e / cnt) : 0;
        this._energy = audioEnergy;
        this._energyBands = energyBands;
        if (audioEnergy < 0.005 && this.onStatus) {
          this.onStatus("注意：音频整体几乎无信号（下载不完整或音频本身静音），字幕可能缺失", true);
        }
      } catch (e) {}

      /* VAD 预过滤：检测语音段，后续仅把语音区间送 Whisper（静音/近静音不送模型 → 提速 + 防静音幻觉乱码）。
         自适应阈值（本底噪声倍数 + 中位数倍数），对"整体轻声"也能自适应，不会把轻人声全当静音。 */
      try { post({ type: "lc-flow", step: "vad-split", status: "start", meta: { audioSec: Math.round(duration) } }); } catch (e) {}
      let _vadSegs = [];
      try {
        if (typeof LC_VAD !== "undefined") {
        /* R204：noSpeech 驱动 VAD 灵敏度（之前 Whisper 的 no_speech_threshold 在本构建是死参数，
           真正决定覆盖率的是 VAD）。越低越灵敏、越不丢段：
             silenceThreshold 0→0.0008(极灵敏) 1→0.0208(宽松)
             noiseMul        0→2(几乎不跳)    1→10(激进跳)
             medianMul       0→0.06           1→0.46
             mergeGapMs      0→1200ms(大合并,少空洞) 1→400ms
             minSpeechSec    0→0.2(保留极短语音) 1→0.8 */
        const _ns = (this.settings && this.settings.noSpeech != null) ? this.settings.noSpeech : 0.05;
        _vadSegs = LC_VAD.detectSpeech(f32, 16000, {
          frameMs: 20,
          silenceThreshold: 0.0008 + _ns * 0.02,
          noiseMul: 2 + _ns * 8,
          medianMul: 0.06 + _ns * 0.4,
          mergeGapMs: 1200 - _ns * 800,
          minSpeechSec: 0.2 + _ns * 0.6
        });
        }
      } catch (e) { _vadSegs = []; }
      this._vad = _vadSegs;
      /* VAD 块上限 12s（R164 设 15s 修"长块丢段"；但话密段仍会在块尾 EOT 提前结束 → 空洞，
         故进一步收到 12s：块越短越不易在尾部丢、且 12s 仍够上下文、不过碎）。 */
      /* VAD 处理块上限跟随用户「块长(chunkLength)」设置（clamp 5~30，与面板滑块一致）：
         原来硬编码 12s 使 chunkLength 对 VAD 路径成死参数（用户调了不生效，日志里恒 7 段/11-13s 每段）。
         12s 是防"话密段块尾 EOT 早停丢字"的实测安全值；调大（如 30）块数更少、推理更快
         （80s 音频 7 段→3 段，30s 窗无补零浪费），但长块尾部可能丢字（可回调）；调小更稳但更碎更慢。 */
      const _chL = (this.settings && this.settings.chunkLength != null) ? Number(this.settings.chunkLength) : 30;
      const _vadMax = (isFinite(_chL) && _chL >= 5) ? Math.min(30, Math.max(5, _chL)) : 12;
      const _vadPlan = (_vadSegs && _vadSegs.length) ? LC_VAD.buildPlan(_vadSegs, { maxChunkSec: _vadMax }) : null;
      /* R287 双保险：VAD plan 任何块若仍 > 安全窗（chunk_length_s），再切分一次——
         块 > chunk_length_s 会 pad 成 2+ 窗一次前向 → onnx 多线程死锁（R283 实证）。
         buildPlan 已保证并入不超窗，这里兜底防御（如外部直接构造超窗块/未来改动引入）。 */
      if (_vadPlan && _vadPlan.length) {
        const _win = this._segWin(_chL);
        const _safe = [];
        for (const b of _vadPlan) {
          if (b.durationSec <= _win + 0.1) { _safe.push(b); continue; }
          let t = b.start;
          while (t < b.end - 1e-3) {
            const e = Math.min(t + _win, b.end);
            _safe.push({ start: t, end: e, durationSec: e - t });
            t = e;
          }
        }
        if (_safe.length) _vadPlan.length = 0, _vadPlan.push.apply(_vadPlan, _safe);
      }
      const _vadSpan = (_vadSegs && _vadSegs.length)
        ? { start: _vadSegs[0].start, end: _vadSegs[_vadSegs.length - 1].end }
        : null;
      const _vadSpeechSec = _vadSegs ? LC_VAD.speechDuration(_vadSegs) : 0;
      this.diag.push({
        s: "VAD预过滤", ok: true,
        d: "语音段 " + _vadSegs.length + " 段 / 语音时长 " + _vadSpeechSec.toFixed(1) + "s / 静音剔除 " + Math.max(0, duration - _vadSpeechSec).toFixed(1) + "s" + (_vadPlan ? " / 处理块 " + _vadPlan.length : "")
      });
      try { post({ type: "lc-flow", step: "vad-split", status: "end", meta: { segs: _vadSegs.length, speechSec: Math.round(_vadSpeechSec) } }); } catch (e) {}

      const p = aiParams(this.settings, this._langOverride);
      /* 分级推理（语义 R275+R276）：
         - 分段长度(seg)>0（用户显式设）→【固定分段唯一】：段数 ≈ ceil(音频/seg)，设多少就是多少，
           静音滤除/VAD 完全不再介入段数（用户铁律 R276：分段长度=扫描速度旋钮，硬性生效）。
           每段内部完整度由块长(chunkLength)窗决定；末段不足一块并入上一块（防补零幻觉 R237）。
           仅固定分段整体失败（无结果/覆盖差）才落整段兜底。
         - seg=0（自动）→ VAD 自然分段优先（跳过静音、质量好），块长=完整度旋钮；
           渐进分段为第二级、整段兜底。 */
      const fixSeg = p.seg > 0 ? p.seg : 0;
      const vadTier = (fixSeg === 0 && _vadPlan && _vadPlan.length)
        ? [{ name: "VAD", plan: _vadPlan, vad: true }]
        : [];
      const fixTier = (fixSeg > 0)
        ? [{ name: fixSeg + "s", plan: this._fixedPlan(duration, fixSeg, p.chunkLength) }]
        : [];
      const levels = fixTier.concat(vadTier).concat(
        (fixSeg === 0 ? [{ name: "渐进", plan: this._rampPlan(duration, p.chunkLength) }] : []),
        [{ name: "整段", plan: null }]
      );
      let lastErr = null;
      const runLevels = async () => {
        for (const lvl of levels) {
          if (this.cancelled) throw new Error("cancelled");
          const lt0 = Date.now();
          try {
            if (this.onStatus) this.onStatus("本地推理中（音频 " + Math.round(duration) + "s）· " + lvl.name + "识别 · 后端：" + this.backendLabel() + (this._noSpeechOverride != null ? " · 已放宽静音过滤" : ""));
            const chunks = !lvl.plan
              ? await this._runWhole(f32, duration, onSegment)
              : await this._runSegments(f32, lvl.plan, duration, onSegment, false, !!lvl.vad);
            if (chunks.length) {
              /* 覆盖度检查（修复"缺前 61 秒"）：分段结果若开头/尾部大段缺失
                 （首条 >60s 或末条 < 总长-45s，且音频 >150s），说明该级被静音误判跳过了大段，
                 继续降级用下一级/整段兜底，直到覆盖全 */
              const lvlCovBad = lvl.plan
                ? _coverageBad(chunks, duration, lvl.vad ? _vadSpan.start : null, lvl.vad ? _vadSpan.end : null)
                : _coverageBad(chunks, duration, 0, duration);
              if (lvlCovBad) {
                const cov = "首条 " + Math.round(Math.min.apply(null, chunks.map((c) => c.start != null ? c.start : 0))) + "s / 末条 " + Math.round(Math.max.apply(null, chunks.map((c) => c.end != null ? c.end : 0))) + "s / 总 " + Math.round(duration) + "s";
                if (lvl.plan) {
                  this.diag.push({ s: "推理·" + lvl.name, ok: false, d: "产出 " + chunks.length + " 条但覆盖不全（" + cov + "），继续降级兜底" });
                  console.warn("[BiliCC-offscreen] " + lvl.name + " 结果覆盖不全（" + cov + "），继续降级兜底");
                  continue;
                }
                /* 整段级（已无更低级可降级）：段数上限/异常致尾部缺失不再静默接受，明确标注到诊断链 */
                this.diag.push({ s: "推理·整段", ok: false, d: "产出 " + chunks.length + " 条但覆盖不全（" + cov + "）—— 可能为超长视频段数上限截断，尾部字幕或缺失" });
              }
              this.diag.push({ s: "推理·" + lvl.name, ok: true, d: "产出 " + chunks.length + " 条 · 耗时 " + Math.round((Date.now() - lt0) / 100) / 10 + "s · 覆盖正常" });
              reanchorFrontSilence(f32, 16000, chunks, duration);
              return { text: chunks.map((c) => c.text).join(""), chunks };
            }
            this.diag.push({ s: "推理·" + lvl.name, ok: false, d: "产出 0 条" + (this._noSpeechOverride != null ? "（已放宽静音过滤）" : "") + "，降级重试" });
          } catch (e) {
            if (this.cancelled) throw new Error("cancelled");
            lastErr = e;
            this.diag.push({ s: "推理·" + lvl.name, ok: false, d: "异常：" + String((e && e.message) || e) });
            console.warn("[BiliCC-offscreen] " + lvl.name + " 推理失败，降级重试:", e && e.message);
          }
        }
        return null;
      };
      let resChunks = await runLevels();
      /* 全空兜底（R172/R167）：no_speech_threshold 在本 build(818KB) 为死参数（R167 实锤 0 次出现），
         逐级放宽的 3× 完整重推理无法改变输出、纯浪费算力 → 跳过该循环。
         真全空多为语言不匹配 → 直接「自动语言检测重试」（唯一真有效救援；原嵌套在 no_speech 守卫内、
         用户设 noSpeech=0 时会被误跳过，现提升为独立守卫，无论 noSpeech 设置均生效）。 */
      if (!resChunks && !this.cancelled && this._langOverride == null) {
        this._langOverride = "auto";
        this.diag.push({ s: "语言自动检测", ok: true, d: "基准产出 0 条，改模型自动识别语言重试" });
        if (this.onStatus) this.onStatus("首轮无字幕，尝试自动识别语言重试…", false, null);
        try { resChunks = await runLevels(); } catch (e) { if (!this.cancelled) lastErr = e; }
        this._langOverride = null;
      }
      if (!resChunks) {
        this.diag.push({ s: "结果", ok: false, d: "全部推理级均无产出" + (lastErr ? "，最后错误：" + String(lastErr.message || lastErr) : "") });
        /* 兜底排查：全部级别失败时输出完整堆栈（定位"Assignment to constant variable"等运行时错误的确切位置） */
        if (lastErr) console.warn("[BiliCC-offscreen] 全部推理级失败，堆栈:\n", lastErr && lastErr.stack);
        if (lastErr && !this.cancelled) throw lastErr;
        return { text: "", chunks: [], duration, diag: this.diag, energy: this._energy || 0 };
      }
      /* 空洞诊断（R161）：字幕间隔 >2.5s 的空洞，查该区间音频能量桶——区分"音频无信号"
         （下载缺失/源音频静音，非过滤问题）vs "有信号但没转出来"（模型/VAD 漏识），
         用户重跑后一眼定位漏段根因，不用再猜 */
      if (resChunks && resChunks.chunks && this._energyBands) {
        try {
          const sorted = resChunks.chunks.slice().sort((a, b) => (a.start || 0) - (b.start || 0));
          const GAP = 2.5;
          const holes = [];
          for (let i = 1; i < sorted.length; i++) {
            const g = (sorted[i].start || 0) - (sorted[i - 1].end || 0);
            if (g > GAP) holes.push({ s: sorted[i - 1].end, e: sorted[i].start, g });
          }
          if (holes.length) {
            const bandAvg = (s, e) => {
              const b0 = Math.max(0, Math.floor(s)), b1 = Math.min(this._energyBands.length - 1, Math.floor(e));
              let se = 0, n = 0;
              for (let k = b0; k <= b1; k++) { se += this._energyBands[k]; n++; }
              return n ? se / n : 0;
            };
            let hint = "";
            for (const h of holes) {
              const avg = bandAvg(h.s, h.e);
              hint += " " + h.s.toFixed(1) + "-" + h.e.toFixed(1) + "s(空" + h.g.toFixed(1) + "s,能量" + (avg < 0.003 ? "≈0" : avg.toFixed(3)) + ")";
            }
            const allSilent = holes.every((h) => bandAvg(h.s, h.e) < 0.003);
            this.diag.push({
              s: "空洞诊断", ok: true,
              d: "字幕空洞" + holes.length + " 处：" + hint
                + (allSilent ? " · 空洞处音频能量≈0（疑似音频下载缺失/源音频静音，非过滤问题）"
                  : " · 空洞处音频有信号但未出字（疑似模型/VAD 漏识）"),
            });
          }
        } catch (e) {}
      }
      reanchorFrontSilence(f32, 16000, resChunks.chunks, duration);
      return { text: resChunks.text, chunks: LC_LEXICON.normalizeChunks(resChunks.chunks), duration, diag: this.diag, energy: this._energy || 0 };
    }

    async _runWhole(f32, duration, onSegment) {
      /* R291：一律走分段（复用 _runSegments + _fixedPlan），禁止把整段音频直接喂 pipeline——
         整段音频（哪怕 ≤300s）被 transformers.js 当 30s chunk 序列内部做多窗口前向，
         onnx-web 多线程 WASM 在长窗前向时 worker 同步互等死锁（段≥chunk 触发，与音频总长无关）。
         _fixedPlan 经 _clampSegs 把每段压到 ≤_segWin(≤20s) 单窗口，彻底规避死锁。 */
      return this._runSegments(f32, this._fixedPlan(duration, 120, this._asrParams().chunk_length_s), duration, onSegment, false, false);
    }

    /* 渐进式分段：首段只切 30s（几秒就出第一批字幕），随后 60→120→240→300 逐步加长，
       兼顾「第一条字幕出得快」和「后段吞吐高（段数少、开销小）」。 */
    _rampPlan(duration, asrWin) {
      const RAMP = [30, 60, 120];
      const plan = [];
      let t = 0, i = 0;
      while (t < duration) {
        const len = i < RAMP.length ? RAMP[i] : 120;
        plan.push(Math.min(len, duration - t));
        t += len; i++;
        if (plan.length > 3000) break; /* 段数上限提到 3000：原 400 会静默截断 4h+ 视频尾部（R295 分批在 plan 构建之后，截不到补救）；死锁已 R283/R290 根治，长视频多段不再卡死 */
      }
      if (!plan.length) return [duration];
      return this._clampSegs(plan, asrWin);
    }
    _fixedPlan(duration, segLenSec, asrWin) {
      const plan = [];
      for (let t = 0; t < duration; t += segLenSec) {
        plan.push(Math.min(segLenSec, duration - t));
        if (plan.length > 3000) break; /* 段数上限提到 3000（原 400 静默截断长视频尾部）；死锁已 R283/R290 根治，多段不再卡死 */
      }
      if (!plan.length) return [duration];
      /* R237+（R282 收紧）：末段并入规则从「< ASR 窗」改为「< ASR 窗一半」才并入——
         旧规则 [30,30,20] 并入成 [30,50]，50s 段 > chunk_length_s(30) 被模型内部 pad 成 60s 大窗，
         WASM 多线程长输入实测卡死 80s+（09:13 run 第 2 段）。20s 末段 pad 到 30s 窗只补 10s，可接受。 */
      const win = this._segWin(asrWin);
      if (plan.length >= 2 && plan[plan.length - 1] < win / 2) {
        plan[plan.length - 2] += plan[plan.length - 1];
        plan.pop();
      }
      /* [B2b] jitter 借位会把全部 borrowed 塞给末段（seg 整除时长时相邻段全等 → 末段 = 段长 + n-1s，
         实测 seg=10/1000s → 59s、seg=18/4h → 417s，超安全窗 → 多窗前向死锁面回归）。故 jitter 后再 clamp 一次。 */
      return this._clampSegs(this._jitterSegs(this._clampSegs(plan, asrWin), win), win);
    }
    /* R290 安全窗必须严格小于 chunk_length_s（2026-08-15 真机 bench 实证根治多线程死锁）：
       段长 == chunk(30s) 仍会被 transformers.js 内部 pad/滑窗成 2+ 窗一次前向，
       onnxruntime-web 多线程 WASM 在长窗前向时死锁（worker 同步互等，推理永不返回，
       表现为"转写进度卡住/整段无输出"）。R283 的 _clampSegs 把段切到 ≤30 仍不够——
       30s==chunk 照样死锁；必须把安全窗压到严格 <chunk。
       首轮 90s small 4线程 + win=20 在真机干净跑通（5 段全单窗口、RTF1.0、无死锁、转写正确）；
       222s 也走到多段单窗口路径（仅本会话沙箱反复拉起 Edge 后偶发渲染崩溃，非死锁）。
       [R318] 余量从 10s 收紧到 2s（cap 20）：原 `c-10` 令默认块长 20 → 安全窗仅 10s →
       每段都被 pad 到整窗推理，吞吐直接减半（用户"慢了"实拍）。2s 余量仍保证单窗口（<chunk），
       线程阶梯（4→2→1 + 段级超时）是兜底安全网：即便个别段在 4/2 线程仍死锁，也会降级重跑，
       不会卡死整场。 */
    _segWin(asrWin) {
      const c = (asrWin && asrWin >= 5) ? asrWin : 30;
      return Math.max(5, Math.min(c - 2, 20));
    }
    /* R283 大段防卡切分（2026-08-11 实证根治）：
       log 铁证——固定分段产生的大段全卡、VAD 块(≤30s)全过：
         09:01 seg=300 → 单段 324s 卡死；09:08 seg=60 → [60,20] 首段 60s 卡死；
         09:11 seg=30 → R237 并入 [30,50] 第 2 段 50s 卡死；
         08:57/09:02/09:18 seg=0 VAD（每块 ≤ 30s）全部成功。
       根因：段 > chunk_length_s 时模型 pad 成 2+ 个窗一次前向，onnxruntime-web
       多线程长输入死锁（worker 同步互等）。把任何 >win 的段切成 ≤win 子段，
       单次前向窗口 ≤30s 即安全；VAD 计划每块天然 ≤win，不受影响。
       切分对结果质量等价（transformers.js 内部本按 chunk_length_s 切窗、stride 默认 0）。 */
    _clampSegs(plan, asrWin) {
      const win = this._segWin(asrWin);
      const out = [];
      for (const s of plan) {
        if (!(s > win + 0.1)) { out.push(s); continue; }
        let rest = s;
        while (rest > win + 0.1) { out.push(win); rest -= win; }
        if (rest > 0.1) out.push(rest);
        if (out.length > 3000) break; /* 切分后段数上限提到 3000（原 400 会静默丢长视频尾部） */
      }
      return out.length ? out : plan;
    }
    /* R289 段长扰动（多线程死锁规避实验，2026-08-11）：固定 seg 切分后常出现 [30,30,20] 这类
       「相邻同形状满窗段」。onnxruntime-web 多线程对同形状连续 run 疑似死锁（VAD 参差段全过、
       固定同 30s 满窗重复卡）。这里给相邻相同段借 1s 给末尾可吸收段，使相邻段长错开
       （mel 帧数不同）→ 破坏"同形状连续调用"，总时长不变。无效时回退 R285 固定 seg 单线程。 */
    _jitterSegs(plan, win) {
      if (!plan || plan.length < 2) return plan;
      const out = plan.slice();
      let borrowed = 0;
      for (let i = 1; i < out.length; i++) {
        if (out[i] === out[i - 1] && out[i] > 1) { out[i] -= 1; borrowed += 1; }
      }
      if (borrowed > 0) {
        for (let i = out.length - 1; i >= 0; i--) {
          if (out[i] < win) { out[i] += borrowed; break; }
        }
      }
      return out;
    }

    /* R295 分批转写（用户方案 2026-08-15「设置处理时长，超出极限停止，从进度再开始，整合一个字幕文件」）：
       音频超出 batchSec 时按「段原子」切成多批（批次边界=段边界，处理完上一段再停），逐批推理，
       批间重建引擎（释放 onnx-web worker 池/内存累积 → 死锁面与状态重置回基线），最后合并成一个字幕序列。
       —— 为什么必须分批：段数 × 每段死锁概率 = 指数累积（1h≈180 段、4h≈720 段 → 30-51% 死锁风险），
       且 _fixedPlan/_clampSegs 的 400 段上限会静默截断 4h 视频尾部。分批让每批段数可控（默认 600s → 30 段/批），
       批间重建把 p 重置回基线 + 恢复成本降为「重跑当前批」。所有批时间戳绝对 → 直接合并。 */
    async _runSegments(f32, plan, duration, onSegment, wasmRetried, gateByVad) {
      const _bs = Number((this.settings && this.settings.batchSec != null) ? this.settings.batchSec : 600);
      const _batchSec = (_bs >= 60) ? Math.min(3600, _bs) : 0;
      const _useBatch = (_batchSec > 0) && duration > _batchSec && plan.length >= 2;
      if (!_useBatch) return this._runSegmentsInner(f32, plan, duration, onSegment, wasmRetried, gateByVad);
      const batches = this._splitBatches(plan, _batchSec);
      const allChunks = [];
      let globalSent = 0, batchStart = 0;
      for (let bi = 0; bi < batches.length; bi++) {
        if (this.cancelled) throw new Error("cancelled");
        if (bi > 0) {
          const ok = await this._resetForBatch(bi, batches.length);
          if (!ok) throw new Error("批次引擎重建失败（第 " + (bi + 1) + "/" + batches.length + " 批），请重试");
        }
        if (this.onStatus) this.onStatus("本地推理中（音频 " + Math.round(duration) + "s）· 第 " + (bi + 1) + "/" + batches.length + " 批（每批 ≤" + Math.round(_batchSec) + "s）· 后端：" + this.backendLabel(), 0);
        /* 批内 onSegment 包装成「全局增量」：批次间字幕连续追加，content 端不重复不丢；
           doneIdx 映射到全局段号（进度平滑）。inner 返回值忽略——gOnSeg 已全量收集。 */
        const gOnSeg = (batchChunks, doneIdx, totalIdx, rate) => {
          try {
            if (batchChunks && batchChunks.length) allChunks.push.apply(allChunks, batchChunks);
            if (allChunks.length > globalSent && onSegment) {
              onSegment(allChunks.slice(globalSent), batchStart + (doneIdx || 0), plan.length, rate);
              globalSent = allChunks.length;
            }
          } catch (e) {}
        };
        await this._runSegmentsInner(f32, batches[bi], duration, gOnSeg, false, gateByVad);
        batchStart += batches[bi].length;
      }
      return allChunks;
    }
    /* 按段原子切批：批内累计秒数 ≥ batchSec 即开新批（不切段，段是推理原子单元）。 */
    _splitBatches(plan, batchSec) {
      const batches = [];
      let cur = [], acc = 0;
      for (const item of plan) {
        const len = (item && typeof item === "object" && item.durationSec != null) ? item.durationSec : (typeof item === "number" ? item : 30);
        cur.push(item); acc += len;
        if (acc >= batchSec - 1e-6) { batches.push(cur); cur = []; acc = 0; }
      }
      if (cur.length) batches.push(cur);
      return batches;
    }
    /* 批间重置：删当前模型实例缓存（其余模型缓存保留）→ 强制全新建 pipeline/session → 新 worker 池，
       重置多线程同步状态与内存累积。模型文件已在 transformers-cache（prefetch 缓存），重建秒级、不重复下载。 */
    async _resetForBatch(bi, total) {
      try { this.diag.push({ s: "批次重置", ok: true, d: "第" + bi + "/" + total + "批完成，重建引擎（重置多线程状态/内存）" }); } catch (e) {}
      try { if (this.onStatus) this.onStatus("第 " + bi + "/" + total + " 批完成 · 重建引擎（清死锁面）…", false, 0); } catch (e) {}
      try {
        const mid = (this.modelId || "");
        if (this._instances && typeof this._instances.keys === "function") {
          const keys = [];
          for (const k of this._instances.keys()) { if (k.indexOf(mid) === 0) keys.push(k); }
          for (const k of keys) this._instances.delete(k);
        }
      } catch (e) {}
      this.pipeline = null; this._active = null; this._pipelines = null;
      this._parallelActive = 0; this._parallelCount = 0;
      try { if (globalThis.gc) globalThis.gc(); } catch (e) {}
      return this.ensureModel();
    }

    async _runSegmentsInner(f32, plan, duration, onSegment, wasmRetried, gateByVad) {
      const SR = 16000, ovlSec = 2;
      let covered = 0; /* 已产出字幕覆盖到的秒数（循环内同步累加，不依赖推理结果） */
      const n = plan.length;
      const t0 = Date.now();
      /* 实时步骤监测：逐段推理开始（多级降级链中每级都算一次独立 start，FlowMonitor 自动标 lost）。
         ⚠️ 附带 maxSegBudgetMs：单段最长推理预算（按段长×RTF×3、下限 90s 算）——
         content 端 watchdog 用它设阈值，而不是用 seg 设置值。否则 small+VAD（seg=0）场景下
         VAD 块虽 ≤30s，但 small 单块推理实际要 ~216s，watchdog 按 90s 硬阈值必然误报 STUCK
         （用户实拍"逐段推理 已 90s 无进展 · 用时:137s"，实际是第 1 段还没出结果）。 */
      let maxSegBudgetMs = 150000; /* [R324] 90s→150s：首段冷启动（WASM 初始化+首次前向分配）常 >90s，
          90s 下限会让慢机器第一段被误判卡死 → 降级 1 线程 → 长视频永久单线程（用户实拍 5:43 视频 25 分钟没出字幕）。 */
      try {
        const _rtfBase = { tiny: 0.7, base: 1.4, small: 2.4, medium: 3.5 }[(this.settings && this.settings.model) || ""] || 1.5;
        for (const item of plan) {
          const len = (item && typeof item === "object" && item.durationSec != null) ? item.durationSec : (typeof item === "number" ? item : 30);
          const b = Math.max(150000, Math.round(len * _rtfBase * 3000));
          if (b > maxSegBudgetMs) maxSegBudgetMs = b;
        }
      } catch (e) {}
      try { post({ type: "lc-flow", step: "infer-segments", status: "start", meta: { n, duration: Math.round(duration), maxSegBudgetMs } }); } catch (e) {}
      /* 并发推理池：base 双实例并行推理数段（别名独立实例，spike 已验证并发安全）。
         数字 plan 的 covered 在循环内同步累加；推理任务并发（窗口=P）缩短长视频耗时。 */
      const pool = (this._active && this._active.length) ? this._active : [this.pipeline];
      const P = Math.max(1, pool.length);
      const buckets = new Array(n);   /* 每段最终 chunks（按 i 存，保序合并） */
      const meta = new Array(n);      /* 每段 {startSec,endSec,offset,segStart,segPlanLen} */
      const running = new Set();
      let pi = 0;
      /* 方案A 线程阶梯自愈（R283 死锁根治，取代 R290 硬锁单线程 + R284 仅 4→1 缺 2 级）：
         主池线程数 = this._numThreads（起步封顶4）；若 onnx-web 多线程 worker 同步互等死锁，
         则段级包超时 + 卡住判定（上段平均耗时×因子）→ 降级下一级线程数重跑本段（断点续跑、
         已完成段不重算），4→2→1 直到正常。每级各自建独立实例池（并发安全，避免单 pipeline 并发覆盖）。 */
      const topThreads = this._numThreads;
      const LADDER = (() => { const a = []; let t = topThreads; while (t >= 1) { a.push(t); t = Math.floor(t / 2); } return a; })();
      let ladderIdx = 0;               /* 当前生效（起始）线程级，随降级粘性下降 */
      const ladderPools = {};          /* 每线程级独立实例池（key=线程数_p） */
      const ladderPi = {};             /* 每级 pick 游标 */
      const pickInst = () => pool[(pi++) % P];
      const getLadderInst = async (level) => {
        const th = LADDER[level];
        if (th === topThreads) return pickInst();            /* 主池（level 0） */
        const key = "t" + th + "_p" + P;
        if (!ladderPools[key]) {
          ladderPools[key] = (async () => {
            const arr = [];
            for (let i = 0; i < P; i++) { const inst = await this._buildTempPipeline(th); if (inst) arr.push(inst); }
            return arr.length ? arr : null;
          })();
        }
        const pa = await ladderPools[key];
        if (!pa) return null;
        ladderPi[level] = (ladderPi[level] || 0) % pa.length;
        return pa[ladderPi[level]++];
      };
      /* 段级真实耗时（墙钟秒），用于卡住判定基线 */
      const doneDurations = [];
      const STUCK_FACTOR = 4;          /* 超过已完成段平均耗时 4 倍即判卡住 → 降级 */
      const MIN_BASELINE = 3;           /* 至少 3 段才有可靠基线，否则用固定下限 90s */
      /* 增量下发：onSegment 只发新增字幕（上次已发数量之后的），避免消息体随进度膨胀、content 端全量重建 */
      let sentCount = 0;
      /* 段级速率 EMA：避免第一段完成瞬间"30s / 几十ms ≈ 1250x"的离谱数字；
         用最近 3 段实际耗时 vs 段计划时长算出的速率滚动平均，永远合理 */
      const recentRates = [];
      const RATE_WIN = 3;
      const all = [];        /* 保序合并后的最终字幕 */
      let flushIdx = 0;      /* 已合并到 all 的连续前缀下标（乱序完成也保证按段顺序出字） */
      let doneCount = 0;     /* 已完成推理的段数 */
      let doneAudio = 0;     /* 已完成推理的音频秒数（算速率/ETA） */
      /* flush：只合并"已连续完成的前缀"，保证增量下发顺序与串行一致（后段先完成也不会插队） */
      const flush = () => {
        while (flushIdx < n && buckets[flushIdx] !== undefined) {
          const m = meta[flushIdx] || {};
          for (const c of buckets[flushIdx]) {
            /* 段头重叠区去重：仅丢"完全相同的真复读"（同一句被识别两遍）。
               更完整的句子一律保留，重叠合并交给 normalizeChunks 统一处理 */
            if (flushIdx > 0 && c.start != null && m.startSec != null && c.start < m.startSec - 0.2) {
              if (all.some((x) => x.text === c.text)) continue;
            }
            all.push(c);
          }
          flushIdx++;
        }
        if (onSegment && all.length > sentCount) {
          /* R301：段回调带实时速率（音频秒/推理秒 EMA），content 端每段实时写校准——取消/失败也不丢速率 */
          const _emaRate = recentRates.length
            ? recentRates.reduce((a, b) => a + b, 0) / recentRates.length
            : (doneAudio > 0 ? doneAudio / Math.max(1, Date.now() - (this._segStartT0 || Date.now())) : 0);
          try { onSegment(all.slice(sentCount), Math.max(1, flushIdx), n, (_emaRate > 0 && isFinite(_emaRate)) ? _emaRate : undefined); } catch (e) {}
          sentCount = all.length;
        }
      };
      /* 在飞段登记：idx → {at:派发时刻, planLen:段计划时长}。心跳靠它做"段内插值"，
         否则并发下 pct 只在段完成时跳，中间十几秒静止像卡死 */
      const flying = new Map();
      /* 全局心跳：进度 = (已完成段 + 在飞段插值比例) / 总段数；
         速率 EMA（音频秒/墙钟秒）× 在飞实例数 = 并发有效速率，ETA 按它算 */
      let lastPct = -1;
      let lastHbTs = 0; /* 段内活动心跳上次发送时间（防大段推理期间看门狗误报 STUCK） */
      const hbAll = setInterval(() => {
        const now = Date.now();
        const el = (now - t0) / 1000;
        const inflight = running.size;
        const avgRate = recentRates.length ? recentRates.reduce((a, b) => a + b, 0) / recentRates.length : 0;
        let fracSeg = 0;
        for (const v of flying.values()) {
          const el2 = (now - v.at) / 1000;
          const est = avgRate > 0.01 ? (v.planLen / avgRate) : Math.max(2, v.planLen); /* 未知速率时按 1x 实时估 */
          fracSeg += Math.min(0.95, est > 0 ? el2 / est : 0);
        }
        const pct = n > 0 ? Math.min(99, Math.round(((doneCount + fracSeg) / n) * 100)) : 0;
        /* 有效速率：已完成音频秒 / 墙钟秒（天然含并行加速，无需再乘实例数） */
        const eff = el > 1 ? doneAudio / el : 0;
        const remain = Math.max(0, duration - doneAudio);
        const eta = eff > 0.01 ? Math.round(remain / eff) : null;
        const etaTxt = eta != null ? (eta >= 60 ? Math.floor(eta / 60) + "分" + (eta % 60) + "秒" : eta + "秒") : "…";
        if (pct === lastPct) {
          /* 段内推理中 pct 不变（大段 seg=300 单段可跑十几分钟）：每 5s 发「活动心跳」——
             ① lc-flow progress 刷看门狗活动时间（防误报 STUCK）；
             ② 同时发可见状态文字——否则大段推理期间状态栏纹丝不动，用户以为卡死
             （08:59 实拍：small+seg300 单段 11.7 分钟，中间无任何可见进度）。 */
          if (inflight > 0 && Date.now() - (lastHbTs || 0) > 5000) {
            lastHbTs = Date.now();
            try { post({ type: "lc-flow", step: "infer-segments", status: "progress", meta: { done: Math.min(n, doneCount + inflight), total: n, pct } }); } catch (e) {}
            try {
              postStatus("识别中 " + pct + "% · 第 " + Math.min(n, doneCount + inflight) + "/" + n + " 段（大段推理中）· 已用 " + Math.round(el) + "s · 预计还需 " + etaTxt
                + " · " + this.backendLabel(), pct);
            } catch (e) {}
          }
          return;
        }
        lastPct = pct;
        try { post({ type: "lc-flow", step: "infer-segments", status: "progress", meta: { done: Math.min(n, doneCount + inflight), total: n, pct } }); } catch (e) {}
        postStatus("识别中 " + pct + "% · 第 " + Math.min(n, doneCount + inflight) + "/" + n + " 段"
          + (P > 1 ? "（" + P + " 实例并行）" : "")
          + " · 已出 " + all.length + " 条 · 约 " + (eff > 0 ? Math.min(eff, 60).toFixed(1) : "—") + "x · 预计还需 " + etaTxt
          + " · " + this.backendLabel(), pct);
      }, 1000);
      try {
      for (let i = 0; i < n; i++) {
        if (this.cancelled) throw new Error("cancelled");
        const item = plan[i];
        /* plan 项支持两种形态：
           - 数字：每段时长(s)，按 covered 累加（历史渐进/固定分段）
           - 对象 {start,end}：VAD 语音计划，使用绝对时间（静音间隔已被剔除） */
        let startSec, endSec;
        if (item && typeof item === "object" && item.start != null) {
          startSec = item.start;
          endSec = Math.min(duration, item.end != null ? item.end : (startSec + (item.durationSec || 0)));
        } else {
          startSec = covered;
          endSec = Math.min(duration, covered + (typeof item === "number" ? item : 0));
        }
        if (endSec <= startSec + 0.05) {
          if (item && typeof item === "object") { buckets[i] = []; continue; } /* VAD 计划：该块为空，跳到下一个有效块（占位空桶，别卡住保序 flush） */
          else break;
        }
        /* VAD 段级门控：仅 VAD 计划启用 —— 该段语音占比<阈值(≈纯静音)直接跳过模型推理，
           既不浪费算力，也避免 Whisper 在静音段产生 "(((((" / "啊啊啊" 等静音幻觉乱码。
           （VAD 计划本身已是语音块，不会被跳过；此处门控主要兜住对象计划里的边界碎片。）
           阈值受 noSpeech 驱动：越低越不跳、覆盖越全（R204）。 */
        if (gateByVad && this._vad && this._vad.length && typeof LC_VAD !== "undefined") {
          const _ns = (this.settings && this.settings.noSpeech != null) ? this.settings.noSpeech : 0.05;
          const _minFrac = 0.05 + _ns * 0.3;
          if (LC_VAD.shouldSkipSegment(this._vad, startSec, endSec, _minFrac)) {
            this.diag.push({ s: "VAD跳过", ok: true, d: "第" + (i + 1) + "块 " + startSec.toFixed(0) + "-" + endSec.toFixed(0) + "s 语音占比<" + Math.round(_minFrac * 100) + "%，跳过推理" });
            covered = endSec;
            buckets[i] = []; /* 占位空桶：保证保序 flush 不被跳过的段卡住 */
            doneCount++;
            doneAudio += (endSec - startSec);
            continue;
          }
        }
        /* 段头重叠（治边界截断）：VAD 块 0 重叠（静音已剔除，重叠纯浪费）；非 VAD 块（固定分段/
           渐进/整段）重叠秒数 = 用户「重叠(strideLength)」设置（默认 0 = 不重叠）。R275：
           重叠会把相邻块边界同一句识别两遍 → 字幕重复（用户实拍"完全就是重复句子"），故默认关。 */
        const _stOv = (this.settings && this.settings.strideLength != null)
          ? Math.min(5, Math.max(0, Number(this.settings.strideLength) || 0)) : 0;
        const _ovl = gateByVad ? 0 : (i > 0 ? _stOv : 0);
        const from = Math.max(0, Math.round((startSec - _ovl) * SR));
        const to = Math.min(f32.length, Math.round(endSec * SR));
        const seg = f32.subarray(from, to);
        const offset = from / SR;
        /* 段内心跳：推理期间每秒刷新状态，避免长时间静止看起来像卡死。
           关键：段内推理时 covered 还没更新（段完成才跳）→ 进度条冻结。
           用「段内插值」让进度条实时平滑：pct = (已覆盖秒数 + 段内已完成比例×段长) / 总长。
           段内比例 = 已用时间/段计划时长，封顶 1；段完成时 covered 跳到真实值，正好衔接无跳变。 */
        /* ── 并发派发：本段交给池里一个独立实例推理，不在这里 await 结果；
           窗口满（在飞 = P）时才 await 最先完成的一个，稳定保持 P 段同时在跑。
           结果写进 buckets[idx]，由 flush() 按下标连续前缀合并 → 输出顺序与串行完全一致。 */
        const idx = i;
        const segPlanLen = endSec - startSec;
        const segStartSec = startSec, segEndSec = endSec, segOffset = offset;
        meta[idx] = { startSec: segStartSec, endSec: segEndSec, offset: segOffset, segPlanLen };
        const segStart = Date.now();
        flying.set(idx, { at: segStart, planLen: segPlanLen });
        const task = (async () => {
          let out = null;
          /* 卡顿即时日志（用户要求：从最快起步，一旦开始卡顿立即输出日志）：
             段内起软阈值定时器：本段已耗时超过「上段平均耗时×2（下限45s）」仍未返回，立即打 ⚠ 疑似卡顿
             日志 + 写入 diag（导出日志可见），不等到硬超时（avg×4 / 90s）才报错。仅触发一次。 */
          const _avgSoft = doneDurations.length >= MIN_BASELINE
            ? doneDurations.reduce((a, b) => a + b, 0) / doneDurations.length : 0;
          const _softMs = Math.max(45000, _avgSoft * 2000);
          let _softFired = false;
          let _softTimer = null;
          let _curLevel = ladderIdx;
          try {
            /* 方案A 线程阶梯自愈（R283 死锁根治）：
               本段从 ladderIdx（当前生效线程级）起步，逐级尝试 LADDER[level] 线程数；每级都包超时。
               卡住判定：非末级预算 = 已完成段平均耗时(墙钟) × STUCK_FACTOR(4)；不足 3 段基线用固定下限 90s。
               超过即判卡住 → 立刻降级下一级线程数重跑本段（断点续跑：buckets[idx] 覆盖重算，已完成段不动）。
               末级(=1 线程，构造上不可能死锁)：给充足预算（按单线程最慢 RTF 估，封顶 30min），宁可慢不可丢。
               某级成功 → ladderIdx 粘性降到该级（后续段用更稳线程数，直到正常为止）。 */
            _curLevel = ladderIdx;
            _softTimer = setTimeout(() => {
              if (_softFired || this.cancelled) return;
              _softFired = true;
              const _el = Math.round((Date.now() - segStart) / 1000);
              console.warn("[BiliCC-offscreen] ⚠ 第 " + (idx + 1) + " 段疑似卡顿：已耗时 " + _el + "s 未出结果（软阈值 " + Math.round(_softMs/1000) + "s，当前线程级 " + LADDER[_curLevel] + "），可能死锁");
              try { this.diag.push({ s: "卡顿预警", ok: false, d: "第" + (idx + 1) + "段已耗时" + _el + "s未返回，疑似多线程死锁，将自动降级线程数续跑" }); } catch (e3) {}
            }, _softMs);
            let level = ladderIdx;
            let attemptOk = false;
            while (level < LADDER.length) {
              _curLevel = level;
              const thAt = LADDER[level];
              const useInst = (thAt === topThreads) ? pickInst() : (await getLadderInst(level));
              if (!useInst) { level++; continue; }   /* 该级实例构建失败 → 直接降级 */
              let _budget;
              const isFinal = level >= LADDER.length - 1;
              if (!isFinal) {
                if (doneDurations.length >= MIN_BASELINE) {
                  const _avg = doneDurations.reduce((a, b) => a + b, 0) / doneDurations.length;
                  _budget = Math.max(150000, _avg * STUCK_FACTOR * 1000); /* [R324] 下限 90s→150s（首段冷启动防误降级） */
                } else {
                  _budget = 150000;   /* 前 3 段无基线：固定下限 150s（原 90s 让慢机器首段误判卡死→降 1 线程） */
                }
              } else {
                const _rtfBase = { tiny: 0.7, base: 1.4, small: 2.4, medium: 3.5 }[(this.settings && this.settings.model) || ""] || 1.5;
                const _est = segPlanLen * Math.max(6, _rtfBase * 3) * 3000;   /* 单线程最慢约 RTF6 */
                _budget = Math.min(30 * 60 * 1000, Math.max(90000, _est));
              }
              const _t0s = Date.now();
              try {
                out = await this._withSegTimeout(useInst(seg, this._asrParams()), _budget);
                const _dt = (Date.now() - _t0s) / 1000;
                if (level === ladderIdx) doneDurations.push(_dt);   /* 仅记起始级真实耗时做基线 */
                ladderIdx = level;    /* 成功即粘性降级到该级 */
                /* [R324] 阶梯回升：连续 3 段在降级级成功（说明之前 2 线程卡顿是冷启动/瞬时）→ 下一段升回上一级试探。
                   升级段若再卡，while 会沿 level++ 自动回落到本级（代价仅一段），长视频不再"一次卡顿永久单线程慢死"
                   （用户实拍 5:43 视频被 1 线程拖成 25 分钟没出字幕）。 */
                this._ladderUp = (this._ladderUp || 0) + 1;
                if (level > 0 && this._ladderUp >= 3) { this._ladderUp = 0; ladderIdx = level - 1; }
                attemptOk = true;
                break;
              } catch (e) {
                if (this.cancelled) throw e;
                if (/cancelled/.test((e && e.message) || "")) throw e;
                this._ladderUp = 0; /* [R324] 一次超时/失败即清零回升进度（防病态级反复试探） */
                console.warn("[BiliCC-offscreen] 第 " + (idx + 1) + " 段 @" + thAt + "线程 超时/失败，降级下一级:", (e && e.message) || e);
                try { this.diag.push({ s: "线程降级", ok: true, d: "第" + (idx + 1) + "段 @" + thAt + "线程卡住，降到 " + (LADDER[level + 1] != null ? LADDER[level + 1] : 1) + "线程重试（断点续跑）" }); } catch (e3) {}
                level++;
                continue;   /* 断点续跑：同一 seg 重新推理，不丢已完成段 */
              }
            }
            clearTimeout(_softTimer);
            if (!attemptOk) {
              console.warn("[BiliCC-offscreen] 第 " + (idx + 1) + " 段所有线程级均失败/超时，跳过（不丢后续段）");
              out = null;
            }
            /* 逐段诊断（定位"模型全部返回空"根因）：前 3 段 + 每 10 段打一条 */
            if (idx < 3 || idx % 10 === 0) {
              const segDiag = {
                seg: idx + 1, segLen: seg.length, segDur: segPlanLen.toFixed(1) + "s",
                outType: out === null ? "null" : out === undefined ? "undefined" : typeof out,
                hasChunks: !!(out && out.chunks), chunksLen: (out && out.chunks && out.chunks.length) || 0,
                textLen: (out && out.text && out.text.length) || 0,
                textPreview: (out && out.text || "").slice(0, 80),
                chunkPreview: (out && out.chunks && out.chunks[0]) ? JSON.stringify(out.chunks[0]).slice(0, 120) : "",
                keys: out ? Object.keys(out).join(",") : ""
              };
              console.log("[BiliCC-offscreen] 第" + (idx + 1) + "段诊断:", JSON.stringify(segDiag));
              let se = 0; const sn = Math.min(seg.length, 16000);
              for (let si = 0; si < sn; si++) se += seg[si] * seg[si];
              console.log("[BiliCC-offscreen] 第" + (idx + 1) + "段音频能量 RMS:", Math.sqrt(se / (sn || 1)).toFixed(4), "样本数:", seg.length);
            }
          } catch (e) {
            clearTimeout(_softTimer);
            if (this.cancelled) { out = null; }
            else { console.warn("[BiliCC-offscreen] 第 " + (idx + 1) + " 段推理异常:", (e && e.message) || e); out = null; }
          }
          /* 任务内部吞掉所有异常：并发窗口用 Promise.race，任何 reject 都会炸掉整串 */
          try {
            buckets[idx] = (out ? this._extractChunks(out, duration, segOffset, segStartSec, segEndSec) : []) || [];
          } catch (e) { buckets[idx] = []; }
          flying.delete(idx);
          doneCount++;
          doneAudio += segPlanLen;
          /* 段级真实速率 = 段计划时长 / 段实际耗时；EMA 滚动平均（最近 RATE_WIN 段） */
          const segEl = (Date.now() - segStart) / 1000;
          const segRate = segEl > 0 ? segPlanLen / segEl : 0;
          if (segRate > 0 && isFinite(segRate)) {
            recentRates.push(segRate);
            if (recentRates.length > RATE_WIN) recentRates.shift();
          }
          running.delete(task);
          flush(); /* 每段完成即增量显示（按连续前缀，顺序不乱） */
        })();
        running.add(task);
        covered = endSec;
        if (running.size >= P) await Promise.race(running);
        if (covered >= duration - 0.05) break;
      }
      /* 收尾：等所有在飞任务落地 → 未派发/中断的段补空桶 → 最后一次保序合并 */
      if (running.size) await Promise.all(Array.from(running));
      for (let k = 0; k < n; k++) if (buckets[k] === undefined) buckets[k] = [];
      flush();
      if (this.cancelled) throw new Error("cancelled");
      try { post({ type: "lc-flow", step: "infer-segments", status: "end", meta: { n, caps: all.length } }); } catch (e) {}
      return all;
      } finally {
        clearInterval(hbAll);
      }
    }


    _asrParams() {
      const p = aiParams(this.settings, this._langOverride);
      return {
        language: p.language, /* 已映射为 ISO 639-1 代码（zh/en/ja/ko）或 undefined=auto；不能回退 "chinese"（不合法） */
        task: "transcribe",
        /* ⚠️ 真实消费参数：本 build(818KB transformers.min.js) 仅认 chunk_length_s/stride_length_s/return_timestamps（R167 实锤其余为死参数）。
           chunk_length_s / stride_length_s 现已跟随用户设置（aiParams 已输出 clamp 到 5~30 / 0~(chunk-1)），
           离线主路径与实时路径共用——用户在面板调的「块长/重叠」真正生效（旧版硬编码 20/3 失效，R230 修）。
           块越长段尾 EOT 早停丢字越多（缺漏大）；重叠 3s 治边界截断。 */
        chunk_length_s: p.chunkLength,
        stride_length_s: p.strideLength,
        return_timestamps: true,
        num_beams: p.num_beams || 1,
        /* 活参数：temperature（build 消费 temperature 本身） */
        temperature: 0,
        /* ↓↓↓ 以下 3 项为本 build 死参数（R167 实锤 transformers.min.js 字符出现 0 次）：不消费、不影响运行，
           保留仅为兼容完整版 transformers；换完整版后会自动生效（抗幻觉/复读/温度回退）。 */
        temperature_increment_on_fallback: 0.2,
        compression_ratio_threshold: 2.4,
        logprob_threshold: -1.0,
        /* 死参数（本 build 不消费）：_noSpeechOverride 全空兜底机制实际无效，保留逻辑兼容完整版 */
        no_speech_threshold: this._noSpeechOverride != null ? this._noSpeechOverride : (p.no_speech_threshold != null ? p.no_speech_threshold : 0.0),
        /* 死参数（本 build 不消费）：condition_on_previous_text 实际未被读取，保留兼容完整版 */
        condition_on_previous_text: false,
        /* 中文识别准确率提升：官方推荐的提示词，让模型倾向输出简体普通话、人名/术语更准 */
        initial_prompt: "以下是普通话的句子。",
        /* ⚠️ 不设 repetition_penalty / no_repeat_ngram_size：非 Whisper 官方参数
           （GPT 类模型才用），会惩罚正常口语的自然重复（"对对对"），反而降低识别质量。
           回归官方默认：官方靠 temperature 回退 + compression_ratio/logprob 阈值抗幻觉 */
      };
    }

    /* 提取字幕：segStart/segEnd 为本段真实起止（兜底单条时用段范围，避免"整条 0-整段时长"的时间轴错误） */
    _extractChunks(out, duration, offset, segStart, segEnd) {
      const raw = (out && out.chunks) || [];
      if (raw.length) {
        const list = raw
          .map((c) => ({
            start: (c.timestamp && c.timestamp[0] != null) ? c.timestamp[0] + offset : null,
            end: (c.timestamp && c.timestamp[1] != null) ? c.timestamp[1] + offset : null,
            text: (function () {
              const t = LC_LEXICON.correct(toSimplified((c.text || "").trim()));
              return LC_LEXICON.isValid(t) ? t : ""; // 散词/捏造/乱码 或 结构非法（单词沙拉）→ 丢弃
            })(),
          }))
          .filter((c) => c.text);
        /* 相邻重复过滤：静音区 Whisper 复读同一句时，删掉与前一条文本相同的重复条 */
        let clean = dedupeAdjacent(list);
        /* 时间轴兜底：start 缺失用段内前一条 end（首条用段偏移）；end 缺失/为 0/小于 start 补时长 */
        for (let i = 0; i < clean.length; i++) {
          const c = clean[i];
          /* 段内首条 start 缺失时 fallback 用段真实起点 segStart（而非含重叠头的 offset），
             避免段边界时间戳整体前移 _ovl 秒 → 字幕段跑到不该出现的时间 */
          if (c.start == null || !isFinite(c.start)) c.start = i > 0 ? clean[i - 1].end : (segStart != null ? segStart : (offset || 0));
          if (c.end == null || !isFinite(c.end) || c.end <= c.start) {
            c.end = (i + 1 < clean.length && clean[i + 1].start != null) ? clean[i + 1].start : (c.start || 0) + 2;
          }
        }
        /* 段边界裁剪：丢弃重叠头（c.start < segStart）与越段尾（c.end > segEnd）的字幕。
           段头多取 _ovl 秒重叠喂模型，模型对这 _ovl 秒的输出时间戳落在 [segStart-_ovl, segStart]，
           必须丢弃（注释承诺"只保留 startSec 之后"，此前从未实现 → 段边界字幕时间错位/重复，
           表现为"字幕段出现在不该出现的时间"）。前一段已覆盖到 segStart，故丢弃不会漏识。 */
        const _clipBeforeSeg = clean.length;
        const _segStart = (segStart != null && isFinite(segStart)) ? segStart : 0;
        const _segEnd = (segEnd != null && isFinite(segEnd)) ? segEnd : (duration || _segStart + 2);
        clean = clean.filter((c) => c.start != null && isFinite(c.start) && c.start >= _segStart - 0.1 && (c.end == null || c.end <= _segEnd + 0.3));
        const _afterSeg = clean.length;
        /* 括号占位词过滤：整条就是 (xx) 或 (xx)(xx) 连缀的（Whisper 对背景音乐/音效的误识） */
        clean = clean.filter((c) => !isPlaceholderText(c.text));
        /* 关键修复：chunks 非空但全被过滤（误杀/占位）时，退回整段 out.text，
           避免"模型有输出却凭空得到空结果"（与 content.js 本地路径行为一致） */
        if (!clean.length) {
          /* 段边界裁剪后变空、但裁剪前确有有效文本（_afterSeg>0）：本段输出全落在重叠头/越段尾，
             前/后段已覆盖该区域，返回空 —— 不再兜底生成整段单条，避免重复前段内容
             （这正是"前面的时间戳出现在不该出现的地方"的另一诱因）。
             仅当文本被占位/误杀清空（_afterSeg===0 但 _clipBeforeSeg>0）才回退整段兜底。 */
          if (_afterSeg > 0 && _clipBeforeSeg > 0) return [];
          const txt = toSimplified((out && out.text || "").trim());
          if (txt && !isPlaceholderText(txt)) {
            const s = (segStart != null && isFinite(segStart)) ? segStart : (offset || 0);
            const e = (segEnd != null && isFinite(segEnd)) ? segEnd : (duration || s + 2);
            return [{ start: s, end: Math.max(e, s + 0.5), text: txt }];
          }
        }
        return clean;
      }
      /* chunks 为空但有 text：兜底生成单条，时间轴用本段范围（segStart/segEnd），
         修复原实现写死 0-整段时长 导致的时间轴错误 + 覆盖度检查失效 */
      const txt = toSimplified((out && out.text || "").trim());
      if (txt && !isPlaceholderText(txt)) {
        const s = (segStart != null && isFinite(segStart)) ? segStart : 0;
        const e = (segEnd != null && isFinite(segEnd)) ? segEnd : (duration || s + 2);
        return [{ start: s, end: Math.max(e, s + 0.5), text: txt }];
      }
      return [];
    }
    cancel() { this.cancelled = true; }
    /* 实际推理后端标签：用于状态栏显式展示，不再静默回退 */
    backendLabel() {
      if (!this.pipeline) return "引擎未就绪";
      const t = this._numThreads || 1;
      return "WASM（" + t + "线程" + (t > 1 ? "多线程" : "单线程") + "）";
    }
    /* 方案A 线程阶梯自愈：按指定线程数临时建独立 pipeline 实例（session 线程数在建实例时锁定，
       改 env 对已建实例无效 → 必须新建），用于线程降级时重跑本段（断点续跑）。
       R283 死锁根因 = onnx-web 多线程 worker 同步互等；单线程(1 worker)构造上不可能死锁。
       每次调用设置全局 env.numThreads=threads 后建实例并恢复，实例独立不污染主池缓存。 */
    async _buildTempPipeline(threads) {
      try {
        const tf = await loadTransformers();
        const { pipeline, env } = tf;
        env.backends = env.backends || {};
        env.backends.onnx = env.backends.onnx || {};
        env.backends.onnx.wasm = env.backends.onnx.wasm || {};
        const prev = env.backends.onnx.wasm.numThreads;
        env.backends.onnx.wasm.numThreads = Math.max(1, threads || 1);
        const st = this.settings || {};
        const dtype = st.dtype || "q8";
        try {
          return await pipeline("automatic-speech-recognition", this.modelId, {
            device: "wasm",
            dtype: { encoder_model: dtype, decoder_model_merged: dtype },
            progress_callback: () => {},
          });
        } finally {
          env.backends.onnx.wasm.numThreads = prev;
        }
      } catch (e) { return null; }
    }
    /* 单段推理超时：10 分钟上限（推理偶发死锁时跳过该段，不整串卡死） */
    _withSegTimeout(promise, ms) {
      const t = ms || 10 * 60 * 1000;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("单段推理超时（" + Math.round(t / 1000) + "s）")), t);
        promise.then((v) => { clearTimeout(timer); resolve(v); }, (e) => { clearTimeout(timer); reject(e); });
      });
    }
  }

  /* 时间格式化：秒 → "mm:ss"（进度条里告诉用户"识别到哪一刻"） */
  function fmtClockSec(sec) {
    const s = Math.max(0, Math.round(sec || 0));
    const m = Math.floor(s / 60), r = s % 60;
    return (m < 10 ? "0" : "") + m + ":" + (r < 10 ? "0" : "") + r;
  }

  /* 相邻重复去重：文本与上一条完全相同（静音区复读）视为复读，丢弃当前条 */
  function dedupeAdjacent(list) {
    const out = [];
    for (const c of list) {
      const prev = out.length ? out[out.length - 1] : null;
      if (prev && c.text === prev.text) continue;
      out.push(c);
    }
    return out;
  }

  /* 覆盖度检查（修复"缺前 61 秒"）：分段转写结果若开头/尾部大段缺失 → 视为覆盖不全，
     上层继续降级到更大段/整段兜底。短视频（<150s）不做检查（段少，缺一段占比大反而正常）。 */
  function _coverageBad(chunks, duration, spanStart, spanEnd) {
    /* VAD 计划下，覆盖度应相对"语音区间"判定，而非整段视频时长（否则静音段会被误判为缺覆盖）。 */
    if (spanStart == null) spanStart = 0;
    if (spanEnd == null) spanEnd = duration;
    if (duration < 150) return false;
    const starts = [];
    const segs = [];
    let lastEnd = 0;
    for (const c of chunks) {
      if (c.start != null && isFinite(c.start)) starts.push(c.start);
      if (c.end != null && isFinite(c.end) && c.end > lastEnd) lastEnd = c.end;
      if (c.start != null && isFinite(c.start) && c.end != null && isFinite(c.end)) segs.push([c.start, c.end]);
    }
    if (!starts.length) return true;
    const first = Math.min.apply(null, starts);
    if (first > spanStart + 60) return true;             /* 开头缺 60s+ */
    if (lastEnd < spanEnd - 45) return true; /* 尾部缺 45s+ */
    /* 中间空洞：相邻字幕间隔 > 45s（整段被静音误判/推理失败跳过），修复"中间缺了一点" */
    segs.sort((a, b) => a[0] - b[0]);
    for (let i = 1; i < segs.length; i++) {
      if (segs[i][0] - segs[i - 1][1] > 45) return true;
    }
    return false;
  }

  /* 括号占位词：Whisper 把背景音乐/音效误识成 (大陆)(大王) 这类括号词。
     整条就是括号词（1 个或多个，内部是 ≤6 字短词、无标点）→ 视为占位删除。
     混合了真实文本的（如 "(打拼)你不要死了"）保守保留。 */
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

  /* 前导静音重新锚定（R220，与 content.js 同逻辑）：Whisper 在音频开头有静音/片头时把第一句时间戳锚定到 0，
     造成"开头提前几秒、越往后越对齐"。用 VAD 取语音真实起点 onset，仅当首句明显过早(delta>0.5s)时，
     按"前重后轻"锥形把开头几秒字幕往后挪到正确位置，不动后面已对齐部分。 */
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
    if (!(delta > 0.5) || delta > 30) return;
    const ANOM = 18;
    const sorted = chunks.filter((c) => c.start != null && isFinite(c.start)).sort((a, b) => a.start - b.start);
    for (const c of sorted) {
      const t = (c.start - firstStart) / ANOM;
      const k = Math.max(0, Math.min(1, 1 - t));
      if (k <= 0) continue;
      const sh = delta * k;
      if (c.start != null) c.start += sh;
      if (c.end != null && isFinite(c.end)) c.end += sh;
    }
    for (let i = 1; i < sorted.length; i++) {
      if (sorted[i].start < sorted[i - 1].start) sorted[i].start = sorted[i - 1].start;
      if (sorted[i].end == null || !isFinite(sorted[i].end) || sorted[i].end <= sorted[i].start) sorted[i].end = sorted[i].start + 0.2;
    }
    if (typeof console !== "undefined") console.log("[BiliCC] 前导重锚 onset=" + onset.toFixed(2) + "s delta=+" + delta.toFixed(2) + "s 首条 " + firstStart.toFixed(2) + "→" + (firstStart + delta).toFixed(2) + "s");
  }

  /* ===================== AI 转写设置（从 transcribe 消息透传） ===================== */
  /* [R316] 与 content.js CODE_VER 同步递增；随 transcribe-done 回传，日志可对照两端是否同一版代码 */
  /* [R323] 顶到 r322：R322 预热（页面打开即静默 arm）+ 预下载进度可见化 */
  /* [R324] 顶到 r324：首段预算 90s→150s + 线程阶梯回升（治"一次卡顿永久单线程 25 分钟"） */
  /* [R325] 顶到 r325：prefetchModelToCache 进行中去重（预热与转写并发只下一份模型） */
  /* [R326] 顶到 r326：与 content 对齐（引擎 UI 拆分切换，逻辑层无改动） */
  /* [R327] 顶到 r327：与 content 对齐（引擎配置隔离，逻辑层无改动） */
  /* [R328] 顶到 r328：与 content 对齐（修面板 applyIntent 引用 bug，逻辑层无改动） */
  /* [R329] 顶到 r329：与 content 对齐（用户自定义档，逻辑层无改动） */
  /* [R331] 顶到 r331：与 content 对齐（一键模式按实测矩阵纠正，逻辑层无改动） */
  /* [R332] 顶到 r332：修 stride=0 被 `||3` 顶成 3（设置「重叠=0」形同虚设） */
  /* [R333] 顶到 r333：与 content 对齐（矩阵扩展+块长有效范围收窄，逻辑层无改动） */
  const CODE_VER = "20260816-r333";
  /* [R320] 默认值/模型表/模型链/时长自适应分档已收敛到 settings-common.js（offscreen.html 先加载）单一来源。
     旧 offscreen 自带副本曾与 content.js 漂移打架（offscreen 兜底 seg=300/threads=4/noSpeech=0.0 vs 面板 0/2/0.05），
     任何缺键兜底路径拿到相反配置——现在两端共用一份，不可能再漂移。 */
  const AI_SETTINGS_DEFAULT = LC_SETTINGS.AI_SETTINGS_DEFAULT;
  const AI_MODELS = LC_SETTINGS.AI_MODELS;
  function aiSettings(s) { return Object.assign({}, AI_SETTINGS_DEFAULT, s || {}); }
  const adaptiveForDuration = LC_SETTINGS.adaptiveForDuration;
  function aiModelChain(s) { return LC_SETTINGS.aiModelChain(s); }
  /* 实际要加载的模型链（medium 已下架，固定按体积降级）。 */
  function resolveLoadChain(s /*, isCOI */) { return LC_SETTINGS.resolveLoadChain(s); }
  /* 并行推理数：base → 2 实例（完整转写提速主战场）；tiny / small → 1。
     前提：offscreen 是 crossOriginIsolated 多线程环境，且 ASR pipeline 非并发安全 → 必须用
     【独立 pipeline 实例】并行（各自加载一份权重、走别名目录 whisper-base-p2），
     不能在同一实例上并发 await（同实例并发会互相覆盖内部状态 → 全段返回 0 chunks）。
     只给 base 开 2 实例的理由：tiny 已快、实时路径延迟敏感（多一份权重反而拖首载）；
     small 权重 ~250MB，翻倍内存不划算。内存账：base q8 77MB×2 ≈ 155MB，可接受。
     总线程 = numThreads × P，ensureModel 里已按 P 折半线程预算，不超卖 CPU。 */
  function parallelCountFor(model, hardwareConcurrency, dtype) {
    const cores = (hardwareConcurrency > 0) ? hardwareConcurrency : 4;
    /* [R293 · 2026-08-15 真机基准推翻 R290 的"多实例并发"路线]
       并发实例（P>1）实测无提速、高并发致死锁：
       - P=2（2 个单线程实例）：74s 音频推理耗时与 P=1 完全一致（51.5s）→ onnxruntime-web
         多会话共享同一 WASM 模块，session.run() 在主线程被串行化 → 实例并发不产生任何并行度
         （"CPU 没占满"的真正根源是单线程，不是 P 不够）。
       - P=6（6 个单线程实例）：直接 0% CPU 死锁（run() 卡死在原生层，连段超时都救不回）。
       结论：P 固定 = 1。真正的提速 = 单实例 + 多线程（numThreads>1 走 worker 线程、真正并行；
       R291 已证 segment<chunk 时 4 线程安全 RTF1.0，线程阶梯自愈 + F4 粘性降级兜底防死锁）。
       P=1 时 R292 的线程预算全部留给主实例（_perInst=min(cores-1,8)）→ 用户设置的多线程完整生效。 */
    return 1;
  }
  function aiParams(s, langOverride) {
    const st = aiSettings(s);
    /* langOverride：null=用用户设置；"auto"=强制模型自动检测语言（全空兜底档，救语言不匹配）；
       其它字符串=强制该语言 */
    let language;
    if (langOverride === "auto") language = undefined;
    else if (langOverride) language = langOverride;
    else language = (st.language && st.language !== "auto") ? st.language : undefined;
    /* transformers.js whisper 只认 ISO 639-1 代码（zh/en/ja/ko），不认名称（chinese/english...）。
       旧设置存的是名称 → 必须映射，否则报 "Language "chinese selected" is not supported" → 整段失败（R152 根因）。
       双保险：白名单之外一律 undefined（自动检测），杜绝非法值。 */
    const LANG_CODE_MAP = { chinese: "zh", english: "en", japanese: "ja", korean: "ko" };
    const LANG_ALLOWED = ["zh", "en", "ja", "ko"];
    if (language && language !== "auto") {
      const code = LANG_CODE_MAP[language] || language;
      language = LANG_ALLOWED.includes(code) ? code : undefined;
    } else {
      language = undefined;
    }
    /* 块长/重叠真实生效区间：chunk 下限降到 5（更细粒度、段尾 EOT 缺漏更小，代价推理更慢、补零多）；
       上限 30 是 Whisper v3 位置编码硬天花板（30s 上下文），不可突破——UI 选 30+ 会被夹到 30，故 UI 上限也锁 30 避免假区间。
       stride 必须 < chunk（否则相邻窗口全重叠/无新信息，transformers.js 行为异常），故上限取 chunk-1。 */
    /* [R292 改动·原逻辑已注释，可一键回退]
    const _chunkLen = Math.min(30, Math.max(5, parseInt(st.chunkLength, 10) || 20));
    原 30s 长窗给 Whisper 过多空白上下文→易幻觉复读（用户实测 210-230s 段"你发现…你发现"循环）。
    本 build 仅消费 chunk_length_s/stride（R167 实锤 repetition_penalty 等为死参数），故唯一有效抗幻觉杠杆=缩短窗。
    封顶 20s（_segWin 段窗=min(chunk-10,20)→段≤10s，严格 < chunk，R291 死锁不回归）。 */
    const _chunkLen = Math.min(20, Math.max(5, parseInt(st.chunkLength, 10) || 20));
    /* [R292 改动结束] */
    /* [R332 修复] stride 必须保留 0：原 `parseInt(st.strideLength,10) || 3` 把「重叠=0(不重叠)」顶成 3
       （0||3=3）→ Whisper 路径永远重叠 3s → 相邻窗边界同一句识别两遍 → 重复字幕（设置 0 形同虚设）。
       R275 明令默认 0=不重叠；此 bug 是旧硬编码 3 的漏网（渐进路径 _stOv 已是 ||0 正确，此处漏改）。 */
    const _sv = parseInt(st.strideLength, 10);
    const _strideLen = Math.min(_chunkLen - 1, Math.max(0, isNaN(_sv) ? 0 : _sv));
    return {
      language: language,
      /* 束宽 clamp（R278+R279 防死锁/超时跳段）：beam search 在 WASM 单实例下不并行，近似线性放大耗时。
         small/base/tiny 统一上限 5——tiny+beams10 实测第 2 段起 onnx 推理死锁（beams1 从不卡），
         且用户实测 beams 档差异极小（默认 1）。被 clamp 时 diag/状态会看到实际束宽。 */
      num_beams: Math.max(1, Math.min(5, st.beams || 1)),
      no_speech_threshold: (st.noSpeech != null) ? st.noSpeech : 0.0,
      seg: parseInt(st.seg, 10) || 0,
      device: "wasm" /* 后端固定 WASM，推理参数不再尝试 GPU */
      /* chunk_length_s / stride_length_s 跟随用户设置（clamp 安全范围），
         离线主路径与实时路径共用——面板调的「块长/重叠」真正生效（旧版硬编码 20/3 失效，R230 修） */
      , chunkLength: _chunkLen
      , strideLength: _strideLen
    };
  }

  /* ===================== 与 content.js 通信 ===================== */
  let transcriber = null;
  /* 当前转写请求 ID：所有回传消息自动附带，content 端只认自己的 reqId，
     杜绝"多标签/多面板广播串台"（A 标签转写 → B 标签面板收到并误响应） */
  let currentReqId = null;
  /* 转写互斥：offscreen 单实例，同一时刻只处理一个转写请求 */
  let transcribing = false;
  /* [R321] 在线按需识别（seek 驱动）：音频驻留 + 任意区间切片转写。
     _online = { f32: 16k 单声道驻留 PCM, dur }; _onlineBusy = 区间转写互斥（调度器串行）。 */
  let _online = null;
  let _onlineBusy = false;

  function post(msg) {
    try {
      /* R205：仅当消息自身未带 reqId 时才补 currentReqId。
         上传分块阶段（handleUploadChunk 解码/base64 失败、total<=0）会显式带 reqId:id 回错误，
         此时若用 Object.assign({}, msg, {reqId:currentReqId}) 会把 id 覆盖成「上一片正在跑的 reqId」
         （两片之间 currentReqId 已被置 null），导致该错误被 content 端监听器因 reqId 不匹配而丢弃，
         对应实时片 promise 永不 settle，静默挂到 10 分钟超时。故显式 reqId 必须优先保留。 */
      const m = Object.assign({}, msg);
      if (m.reqId === undefined && currentReqId != null) m.reqId = currentReqId;
      chrome.runtime.sendMessage(m);
    } catch (e) {}
  }
  /* 状态消息带进度百分比（pct 0-100；undefined 表示隐藏进度条） */
  function postStatus(text, pct) {
    post({ type: "transcribe-status", text, isErr: false, pct: pct != null ? Math.max(0, Math.min(100, pct)) : undefined });
  }

  /* 通过 background lc-stream-proxy 分块下载音频（base64 中继，避免跨上下文传二进制丢失）
     onProg(pct, loadedMB, totalMB)：下载进度回调（meta 带 content-length）
     120s 整体超时：URL 卡住就弃用（换 backup 或走录制），不无限等 */
  function _downloadViaProxy(urls, headers, onProg) {
    return new Promise((resolve, reject) => {
      const port = chrome.runtime.connect({ name: "lc-stream-proxy" });
      let metaOk = null;
      let contentLength = 0;
      const chunks = [];
      let done = false;
      let loaded = 0;
      /* 整体超时：120s（大音频慢网也够用）；卡住弃用换 backup */
      const dlTimer = setTimeout(() => {
        if (!done) {
          done = true;
          try { port.disconnect(); } catch (e) {}
          reject(new Error("音频下载超时（120s），已弃用该地址"));
        }
      }, 120000);

      port.onMessage.addListener((msg) => {
        if (done) return;
        if (msg.type === "meta") {
          metaOk = msg.ok;
          contentLength = Number(msg.contentLength || 0);
          if (!msg.ok) {
            done = true;
            clearTimeout(dlTimer);
            port.disconnect();
            reject(new Error("HTTP " + msg.status + "（音频地址可能已过期，请重新解析或刷新页面）"));
          }
        } else if (msg.type === "chunk") {
          const bin = Uint8Array.from(atob(msg.data), (c) => c.charCodeAt(0));
          chunks.push(bin);
          loaded += bin.length;
          if (onProg) {
            if (contentLength > 0) {
              const pct = Math.min(100, Math.round((loaded / contentLength) * 100));
              try { onProg(pct, loaded / 1048576, contentLength / 1048576); } catch (e) {}
            } else {
              /* 无 content-length：无法算百分比，但要让用户看到"在下载"（否则状态栏卡 0% 像没下载） */
              try { onProg(-1, loaded / 1048576, 0); } catch (e) {}
            }
          }
        } else if (msg.type === "done") {
          done = true;
          clearTimeout(dlTimer);
          port.disconnect();
          const total = chunks.reduce((s, c) => s + c.length, 0);
          if (!total) {
            reject(new Error("下载内容为空（音频地址可能已失效）"));
            return;
          }
          const merged = new Uint8Array(total);
          let off = 0;
          for (const c of chunks) { merged.set(c, off); off += c.length; }
          resolve(merged.buffer);
        } else if (msg.type === "error") {
          done = true;
          clearTimeout(dlTimer);
          port.disconnect();
          reject(new Error(msg.message || "代理下载失败"));
        }
      });
      port.onDisconnect.addListener(() => {
        if (!done) { done = true; clearTimeout(dlTimer); reject(new Error("代理连接中断")); }
      });
      port.postMessage({ type: "fetch", url: urls[0], headers });
    });
  }

  /* 通过 background lc-model-proxy 端口下载模型文件（base64 中继，绕开 offscreen 文档 COEP 跨站限制）。
     与 _downloadViaProxy（音频）同一套机制：SW 服务端 fetch hf-mirror（无 COEP 限制，速度快），
     分块 base64 回传；缓存键 = 完整 URL（与 transformers.js 内部下载键一致 → 实例化时命中，不再直连。 */
  function _downloadViaModelProxy(url, onProg) {
    return new Promise((resolve, reject) => {
      const port = chrome.runtime.connect({ name: "lc-model-proxy" });
      const chunks = [];
      let loaded = 0, contentLength = 0, done = false;
      const timer = setTimeout(() => {
        if (!done) { done = true; try { port.disconnect(); } catch (e) {} reject(new Error("模型下载超时（10分钟）")); }
      }, 600000);
      port.onMessage.addListener((msg) => {
        if (done) return;
        if (msg.type === "meta") {
          contentLength = Number(msg.contentLength || 0);
          if (!msg.ok) { done = true; clearTimeout(timer); port.disconnect(); reject(new Error("模型下载 HTTP " + msg.status)); }
        } else if (msg.type === "chunk") {
          const bin = Uint8Array.from(atob(msg.data), (c) => c.charCodeAt(0));
          chunks.push(bin); loaded += bin.length;
          if (onProg) { try { onProg(loaded / 1048576, contentLength > 0 ? contentLength / 1048576 : 0); } catch (e) {} }
        } else if (msg.type === "done") {
          done = true; clearTimeout(timer); port.disconnect();
          const total = chunks.reduce((s, c) => s + c.length, 0);
          if (!total) { reject(new Error("模型下载为空")); return; }
          const merged = new Uint8Array(total);
          let off = 0;
          for (const c of chunks) { merged.set(c, off); off += c.length; }
          resolve(merged.buffer);
        } else if (msg.type === "error") {
          done = true; clearTimeout(timer); port.disconnect();
          const _e = classifyModelError(new Error(msg.message || "未知错误"), "lc-model-proxy");
          reject(new Error("模型代理下载失败：" + _e.text));
        }
      });
      port.onDisconnect.addListener(() => { if (!done) { done = true; clearTimeout(timer); reject(new Error("模型代理连接中断")); } });
      port.postMessage({ type: "fetch", url, method: "GET", headers: {} });
    });
  }

  /* 逐个 URL 重试下载，返回 ArrayBuffer 或抛错 */
  /* 音频魔数校验：B站/视频站 CDN 防盗链或 WAF 拦截时可能返回 HTTP 200 + HTML 错误页
     （blob.size>0 拦不住，必须看文件头）。支持 M4A/MP4(ftyp)、MP3(ID3)、FLAC(fLaC)、
     WAV(RIFF...WAVE)、OGG(OggS)、WebM(EBML 0x1A45DFA3)、AAC ADTS(0xFFFx) */
  function isAudioMagic(buf) {
    try {
      if (!buf || buf.byteLength < 12) return false;
      const u8 = new Uint8Array(buf, 0, 12);
      const s0 = String.fromCharCode(u8[0], u8[1], u8[2], u8[3]);
      const s4 = String.fromCharCode(u8[4], u8[5], u8[6], u8[7]);
      const s8 = String.fromCharCode(u8[8], u8[9], u8[10], u8[11]);
      if (s4 === "ftyp" || s0 === "ftyp") return true;          /* MP4 / M4A */
      if (u8[0] === 73 && u8[1] === 68 && u8[2] === 51) return true; /* MP3（ID3v2 头=ID3+版本号，只比前 3 字节） */
      if (s0 === "fLaC") return true;                            /* FLAC */
      if (s0 === "RIFF" && s8 === "WAVE") return true;           /* WAV */
      if (s0 === "OggS") return true;                            /* OGG */
      if (u8[0] === 0x1a && u8[1] === 0x45 && u8[2] === 0xdf && u8[3] === 0xa3) return true; /* WebM/EBML */
      if (u8[0] === 0xff && (u8[1] & 0xf0) === 0xf0) return true; /* AAC ADTS */
      return false;
    } catch (e) { return false; }
  }

  /* 模型加载/下载失败原因归类：把底层错误（CORS/超时/空/HTTP/磁盘）翻译成人类可读原因，
     并尽量点出根因（如 credentials 与 ACAO:* 不兼容），供状态栏与运行日志（eventLog）呈现，
     避免只甩笼统的"加载失败"。函数声明会 hoist，_downloadViaModelProxy 等前置调用处也可见。 */
  function classifyModelError(err, ctx) {
    const raw = (err && (err.message || String(err))) || "未知错误";
    const src = ctx ? "（" + ctx + "）" : "";
    let cat = "unknown";
    let text = raw;
    if (/CORS|cross-origin|blocked|Failed to fetch|NetworkError|net::ERR|跨站|ACAO|Access-Control/i.test(raw)) {
      cat = "cors";
      text = "跨站请求被浏览器拦截（CORS）" + src + "：模型源 hf-mirror 未返回允许跨域的响应头（或其 ACAO:* 与带凭据请求不兼容），或本地网络/代理不通。建议：确认扩展已重新加载且网络可访问 hf-mirror.com。";
    } else if (/超时|timeout|10分钟|timed out/i.test(raw)) {
      cat = "timeout";
      text = "模型下载超时" + src + "：网络过慢或被镜像限流，10 分钟内未下完。建议：换网络或稍后重试。";
    } else if (/空|empty|0 bytes|内容为空|空内容/i.test(raw)) {
      cat = "empty";
      text = "模型下载为空" + src + "：源返回了空响应（常被 CDN/WAF 拦截成错误页）。建议：检查网络与镜像可用性。";
    } else if (/HTTP\s*[45]|status\s*[45]|40\d|50\d/i.test(raw)) {
      cat = "http";
      text = "模型源返回 HTTP 错误" + src + "：" + raw + "。";
    } else if (/QuotaExceeded|磁盘|disk|空间|storage/i.test(raw)) {
      cat = "disk";
      text = "磁盘空间不足" + src + "：无法写入模型缓存（需约 250MB 空间）。";
    }
    return { category: cat, text, raw };
  }

  async function _downloadBest(urls, headers, onProg) {
    const errs = [];
    for (const u of urls) {
      try {
        // 每次连接新 port，单 URL 下载
        const buf = await _downloadViaProxy([u], headers, onProg);
        if (buf && buf.byteLength) {
          /* 魔数校验：CDN 拦截时 200+HTML 错误页会混进来，必须当场识破 */
          if (!isAudioMagic(buf)) {
            errs.push("下载内容不是有效音频（可能被 CDN 防盗链拦截，返回了错误页）");
            continue;
          }
          return buf;
        }
      } catch (e) {
        errs.push((e && e.message) || "下载失败");
        console.warn("[BiliCC-offscreen] 音频下载失败:", u.slice(0, 80) + "…", e && e.message);
      }
    }
    throw new Error("所有音频源下载失败" + (errs.length ? "（" + errs.join("；") + "）" : ""));
  }

  /* 预下载模型到 transformers-cache（transformers.js 的缓存）。
     ⚠️ 缓存 key 必须用【完整 URL】（如 "https://hf-mirror.com/Xenova/whisper-base/resolve/main/onnx/encoder_model_quantized.onnx"），
        与 transformers.js 内部的 cache key 完全一致，预下载才能被加载时命中（否则每次转写都重新下载 250MB）。
     自己控制下载：单文件 10 分钟超时 + 失败重试 5 次，避免 transformers.js 内部单次 fetch 挂死（"卡在 90%"）。
     onProgress(loadedMB, totalMB)：整体进度（含已缓存文件）。返回 true=预下载完成。 */
  /* 本地模型探测：扩展内 models/<modelId> 是否已打包（免远端下载）。
     HEAD 探测失败（扩展内资源不支 HEAD 等）→ 返回 false，走原 prefetch 远端兜底（安全回退，功能不破）。 */
  async function isLocalModel(mid, dtype) {
    try {
      const suf = (dtype === "q4") ? "q4" : "quantized";
      const url = chrome.runtime.getURL("models/") + mid + "/onnx/encoder_model_" + suf + ".onnx";
      const r = await fetch(url, { method: "HEAD" });
      return r.ok || r.status === 206;
    } catch (e) { return false; }
  }

  /* [R325] prefetch 进行中去重：页面预热与转写 ensureModel 可能同时调 prefetchModelToCache，
     同 modelId@dtype 并发时只下一份（后到者复用进行中 Promise），治"预热了转写还重下模型"（用户实报）。
     不同模型/量化互不干扰；完成后自动清理。 */
  const _pfInflight = new Map();
  async function prefetchModelToCache(modelId, dtype, onProgress) {
    const _k = modelId + "@" + dtype;
    if (_pfInflight.has(_k)) return _pfInflight.get(_k);
    const _p = _prefetchImpl(modelId, dtype, onProgress);
    _pfInflight.set(_k, _p);
    try { return await _p; } finally { if (_pfInflight.get(_k) === _p) _pfInflight.delete(_k); }
  }
  async function _prefetchImpl(modelId, dtype, onProgress) {
    try {
      if (typeof caches === "undefined") return false;
      const pfT0 = Date.now(); /* 下载测速起点 */
      const cache = await caches.open("transformers-cache");
      const base = HF_MIRROR + "/" + modelId + "/resolve/main/";
      const suf = (dtype === "q4") ? "q4" : (dtype === "fp16" ? "fp16" : "quantized");
      const enc = "onnx/encoder_model_" + suf + ".onnx";
      const dec = "onnx/decoder_model_merged_" + suf + ".onnx";
      const files = ["config.json", "generation_config.json", "preprocessor_config.json", "tokenizer.json", "tokenizer_config.json", enc, dec];
      /* 1) 已缓存的文件直接计入进度（续传）；缓存 key = 模型相对路径。
         缓存完整性校验：与远端真实大小对比，不匹配（下载中断残留的损坏缓存）→ 删除重下，
         治"一个模型下载了一半之后永远下不了/加载报错"（缓存键在但文件是坏的） */
      const todo = [];
      let loaded = 0;
      for (const f of files) {
        const url = base + f;
        /* 缓存 key = 【完整 URL】（R277 修正，撤销 R272 的相对路径尝试）：
           R272 曾改成相对路径（以为与 transformers.js 一致），但 Cache API 要求合法 scheme，
           chrome-extension:// 相对解析不可存储 → cache.put 抛 "Request scheme 'chrome-extension'
           is unsupported" → 预下载整体失败、每次都回退重下（用户实拍）。
           transformers.js 自身的浏览器缓存（相对路径 match）在扩展环境本就永远 miss，
           正确做法是：完整 URL key 存缓存 + 我方 fetch 拦截层（content installFetchProxy /
           offscreen fetch 覆写）命中它——transformers.js 的请求被拦截后走缓存，不重复下载。 */
        const key = url;
        try {
          const hit = await cache.match(key);
          if (hit) {
            const sz = Number(hit.headers.get("content-length")) || 0;
            let remoteSz = 0;
            try {
              const r = await fetch(url, { headers: { Range: "bytes=0-0", "User-Agent": UA, "Referer": REF } });
              const cr = r.headers.get("content-range") || "";
              remoteSz = Number(cr.split("/")[1]) || 0;
            } catch (e) {}
            if (sz > 0 && (remoteSz === 0 || Math.abs(sz - remoteSz) < 1024)) { loaded += sz; continue; }
            if (sz > 0 && remoteSz > 0) {
              /* 大小不匹配 = 损坏/不完整缓存，删除重下（否则该模型永远加载失败） */
              try { await cache.delete(key); } catch (e) {}
              console.warn("[BiliCC-offscreen] 缓存损坏，删除重下: " + key + "（缓存 " + sz + "B / 远端 " + remoteSz + "B）");
            }
          }
        } catch (e) {}
        todo.push({ url, key });
      }
      /* 2) 探测待下载文件总大小（Range 0-0 拿 content-range）；并行探测（7 个文件串行每个一次请求，
         并发后启动更快） */
      const fileSize = new Map(); /* url -> 已知大小（探针或代理 meta）；用于进度分母，避免探针失败时分母失真爆炸 */
      for (const it of todo) fileSize.set(it.url, 0);
      await Promise.all(todo.map(async (it) => {
        try {
          const r = await fetch(it.url, { headers: { Range: "bytes=0-0", "User-Agent": UA, "Referer": REF } });
          const cr = r.headers.get("content-range") || "";
          const totalB = Number(cr.split("/")[1]) || 0;
          if (totalB > 0) { fileSize.set(it.url, totalB); }
        } catch (e) {}
      }));
      /* 3) 并发下载：走 lc-model-proxy 端口（SW 服务端 fetch，绕开 COEP 跨站限制），单文件 10 分钟超时，
         失败重试 5 次。CONC=2：hf-mirror 单连接常被限速，双连接叠加显著提速；不超 2 避免占满带宽拖慢页面。
         进度回调按「累计已下载 / 累计总量」（含已缓存文件）上报，状态栏显示总进度 + 实时速度。 */
      if (todo.length) {
        /* 立即给出可见信号：代理下载在「建连 / 首块到达前」可能静默数秒~数分钟，
           先占位一条状态，避免状态栏一直停在「正在转写」像卡死（用户实报 192s 冻结）。 */
        try { post({ type: "transcribe-status", text: "正在下载识别模型（hf-mirror 代理）…", isErr: false, pct: null }); } catch (e2) {}
      }
      const cachedBytes = loaded; /* 起始已缓存字节（不再被下载累加修改） */
      let downloadedBytes = 0;    /* 已完成下载字节 */
      const perFile = new Map(); /* url -> 当前已下载字节（并发汇总） */
      /* 进度分母：已缓存 + 各待下载文件已知大小；未知大小的文件用其已下载字节兜底，
         且整体不低于已下载分子 → 百分比恒在 0~100%，杜绝探针失败导致分母定格 0.3MB、比值爆到 41962% 的异常。
         文件真实大小由代理 meta（contentLength，来自 SW 实际 fetch hf-mirror 的 Content-Length）兜底修正，
         比直接 Range 探针更可靠——探针在某些文件上返回 0 时，此处仍能拿到真实大小。 */
      const dlCum = () => { let d = cachedBytes + downloadedBytes; for (const v of perFile.values()) d += v; return d; };
      const estTotal = () => {
        let t = cachedBytes;
        for (const it of todo) {
          const s = fileSize.get(it.url) || 0;
          t += Math.max(s, perFile.get(it.url) || 0);
        }
        return Math.max(t, dlCum());
      };
      let idx = 0;
      const CONC = Math.min(2, todo.length);
      const workers = [];
      for (let w = 0; w < CONC; w++) {
        workers.push((async () => {
          while (idx < todo.length) {
            const it = todo[idx++];
            let done = false; let _lastErr = null;
            for (let attempt = 0; attempt < 5 && !done; attempt++) {
              try {
                const buf = await _downloadViaModelProxy(it.url, (loadedMB, contentLengthMB) => {
                  try {
                    perFile.set(it.url, Math.round(loadedMB * 1048576));
                    if (contentLengthMB > 0) fileSize.set(it.url, Math.round(contentLengthMB * 1048576));
                  } catch (e) {}
                  if (onProgress) { try {
                    const el = (Date.now() - pfT0) / 1000;
                    const d = dlCum();
                    onProgress(d / 1048576, estTotal() / 1048576, el > 2 ? d / 1048576 / el : 0);
                  } catch (e) {} }
                });
                const headers = {
                  "Content-Length": String(buf.byteLength),
                  "Content-Type": "application/octet-stream",
                };
                await cache.put(it.key, new Response(buf, { headers }));
                perFile.delete(it.url);
                downloadedBytes += buf.byteLength;
                done = true;
              } catch (e) {
                _lastErr = e;
                console.warn("[BiliCC-offscreen] 模型代理下载重试 " + it.url.slice(0, 90) + " (" + (attempt + 1) + "/5):", e && e.message);
              }
            }
            if (!done) { if (_lastErr) { try { post({ type: "transcribe-status", text: "模型文件预下载失败：" + classifyModelError(_lastErr, "prefetch:" + (it.url || "").slice(0, 60)).text + "，将尝试默认下载方式", isErr: true }); } catch (e2) {} } throw new Error("prefetch-file-failed"); }
          }
        })());
      }
      try { await Promise.all(workers); } catch (e) { return false; }
      /* [R324] 写缓存标记 lc_cached_models：UI 据此显示"模型已缓存（无需下载）"。
         此前该标记从未被写入 → _haveModel 永远 false → 即使 Cache API 已缓存，UI 也总显示"正在预下载"、误判重下。
         收敛到 prefetch 成功这一单一出口（ensureModel 复用同函数）→ 标记与真实缓存永远一致。 */
      try {
        const entry = { id: modelId, dtype: dtype, ts: Date.now() };
        chrome.storage.local.get(["lc_cached_models"], (r) => {
          const arr = Array.isArray(r && r.lc_cached_models) ? r.lc_cached_models : [];
          const next = arr.filter((m) => !(m && m.id === entry.id && m.dtype === entry.dtype));
          next.push(entry);
          try { chrome.storage.local.set({ lc_cached_models: next }); } catch (e2) {}
        });
      } catch (e) {}
      return true;
    } catch (e) {
      const _e = classifyModelError(e, "prefetch-cache");
      console.warn("[BiliCC-offscreen] 预下载失败，走默认下载:", _e.text);
      try { post({ type: "transcribe-status", text: "模型预下载异常：" + _e.text + "，将尝试默认下载方式", isErr: true }); } catch (e2) {}
      return false;
    }
  }

  async function handleTranscribe(msg) {
    /* 先设 reqId：下载阶段的进度消息也要带正确 reqId，否则被 content 端过滤（看不到下载进度） */
    currentReqId = (msg && msg.reqId) || null;
    try {
      let audioBuf = null;
      if (msg.urls && msg.urls.length) {
        let lastPct = -1;
        postStatus("正在下载音频 0%…", 0);
        audioBuf = await _downloadBest(msg.urls, msg.headers || {}, (pct, mb, totalMB) => {
          if (pct === lastPct) return;
          lastPct = pct;
          if (pct < 0 || !totalMB) {
            /* 响应无 content-length：显示已下载量，避免状态栏卡在 0% 像"没下载" */
            postStatus("正在下载音频 " + mb.toFixed(1) + " MB…", null);
          } else {
            postStatus("正在下载音频 " + pct + "%（" + mb.toFixed(1) + "/" + totalMB.toFixed(1) + " MB）", pct);
          }
        });
      } else if (msg.audio && msg.audio.byteLength) {
        /* 兼容旧路径（content 传 buf；实际已被 JSON 序列化破坏，不会走到） */
        audioBuf = msg.audio;
      } else {
        throw new Error("未收到音频数据或下载地址");
      }
      await runTranscribe(audioBuf, msg.settings, currentReqId);
      audioBuf = null; /* 释放 27MB 音频 + ort tensor（runTranscribe 已用完） */
    } finally {
      /* 下载阶段失败未进入 runTranscribe 时，也要清 reqId（否则残留旧值污染后续消息） */
      if (!transcribing) currentReqId = null;
    }
  }

  /* ===================== [R321] 在线按需识别（seek 驱动） =====================
     content 点「⚡ 实时字幕」→ 下载全音频上传一次（online:true）→ offscreen 解码驻留 PCM →
     后续 content 按播放进度发 transcribe-range{start,end} 单窗切片 → 识别后带绝对时间戳回传。
     识别过的不再识别（content 侧缓存）；用户乱点进度条 = 无序单窗识别；稳定后从头补齐。 */
  function pcmToWav16k(f32, srcRate) {
    const rate = 16000;
    const n = f32.length;
    const dataSize = n * 2;
    const buf = new ArrayBuffer(44 + dataSize);
    const v = new DataView(buf);
    const ws = (off, s) => { for (let i = 0; i < s.length; i++) v.setUint8(off + i, s.charCodeAt(i)); };
    ws(0, "RIFF"); v.setUint32(4, 36 + dataSize, true); ws(8, "WAVE");
    ws(12, "fmt "); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
    v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
    ws(36, "data"); v.setUint32(40, dataSize, true);
    let o = 44;
    for (let i = 0; i < n; i++) {
      const s = Math.max(-1, Math.min(1, f32[i]));
      v.setInt16(o, s < 0 ? s * 0x8000 : s * 0x7fff, true);
      o += 2;
    }
    return buf;
  }
  /* 音频魔数探测：decodeAudioData 对「非音频字节」（B 站防盗链返回的 HTML 错误页等）只抛
     "Unable to decode audio data" 这种晦涩错，定位极难。先读前 16 字节判断真实格式，
     非音频直接给明确原因；解码失败时也把 magic 带进错误信息，便于真机日志反查。 */
  function _audioMagicInfo(buf) {
    try {
      if (!buf || buf.byteLength < 4) return "empty";
      const u = new Uint8Array(buf, 0, Math.min(16, buf.byteLength));
      const c = (i) => u[i];
      const tag = (o, str) => { for (let i = 0; i < str.length; i++) if (c(o + i) !== str.charCodeAt(i)) return false; return true; };
      if (tag(0, "RIFF") && tag(8, "WAVE")) return "wav";
      if (tag(0, "OggS")) return "ogg";
      if (tag(0, "fLaC")) return "flac";
      if (tag(0, "ID3") || tag(0, "TAG")) return "mp3(id3)";
      /* MP4/M4A/MOV：首 4 字节是 box size，第 5 字节起才是 "ftyp"，不能 startsWith */
      if (tag(4, "ftyp")) return "mp4/m4a";
      if (c(0) === 0xFF && (c(1) & 0xE0) === 0xE0) return "mp3";
      if (c(0) === 0x1A && c(1) === 0x45 && c(2) === 0xDF && c(3) === 0xA3) return "webm";
      return "unknown:0x" + [c(0), c(1), c(2), c(3)].map((x) => x.toString(16).padStart(2, "0")).join("");
    } catch (e) { return "err:" + ((e && e.message) || e); }
  }
  /* decodeAudioData 稳健封装：最多重试 3 次（每次新建 OfflineAudioContext）。
     背景：Chromium 在 offscreen 文档内、前一次转写/在线会话残留 AudioContext 状态下，
     decodeAudioData 偶发 reject（"Unable to decode audio data"），重试一次通常即过。
     单次硬解码会让整个在线会话或整段转写直接崩。 */
  async function _safeDecodeAudioData(audioBuf) {
    let lastErr = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const ctx = new OfflineAudioContext(2, 1, 16000);
        const dab = await ctx.decodeAudioData(audioBuf.slice(0));
        if (dab && dab.length > 0) return dab;
      } catch (e) { lastErr = e; }
      if (attempt < 2) { try { post({ type: "transcribe-status", text: "音频解码重试中（" + (attempt + 1) + "/3）…", isErr: false }); } catch (e) {} }
    }
    if (lastErr) throw lastErr;
    throw new Error("decodeAudioData 返回空音频");
  }
  /* 在线就绪：按引擎建 transcriber（同 runTranscribe 选择逻辑）→ ensureModel → 解码全音频驻留 */
  async function armOnline(audioBuf, settings, reqId) {
    try {
      const _engine = (settings && settings.aiEngine) || "sensevoice";
      if (!transcriber || transcriber._engine !== _engine) {
        if (transcriber && typeof transcriber.dispose === "function") { try { transcriber.dispose(); } catch (e) {} }
        if (_engine === "sensevoice") {
          transcriber = new SenseVoiceTranscriber((txt, isErr) => post({ type: "transcribe-status", text: txt, isErr: !!isErr }));
        } else {
          transcriber = new WhisperTranscriber((txt, isErr) => post({ type: "transcribe-status", text: txt, isErr: !!isErr }));
        }
        transcriber._engine = _engine;
      }
      transcriber.cancelled = false;
      transcriber.settings = settings || null;
      try { if (typeof LC_LEXICON !== "undefined" && LC_LEXICON.configure) LC_LEXICON.configure(settings || {}); } catch (e) {}
      const _dur = Number((settings && settings.duration) || 0);
      if (_dur > 0) transcriber.settings = adaptiveForDuration(_dur, transcriber.settings || {});
      const ready = await transcriber.ensureModel();
      if (!ready) {
        post({ type: "transcribe-online-error", reqId, message: "识别引擎加载失败（请检查网络或磁盘空间）" });
        return;
      }
      const _magic = _audioMagicInfo(audioBuf);
      if (!/^(wav|ogg|flac|mp3|mp4|webm)/.test(_magic)) {
        post({ type: "transcribe-online-error", reqId, message: "音频数据无效（疑似被 B 站防盗链拦截返回网页，或下载到非音频内容）：magic=" + _magic });
        return;
      }
      let dab;
      try { dab = await _safeDecodeAudioData(audioBuf); }
      catch (e) {
        post({ type: "transcribe-online-error", reqId, message: "无法解码音频数据（格式=" + _magic + "）：" + String((e && e.message) || e) });
        return;
      }
      let f32;
      if (dab.numberOfChannels <= 1) { f32 = dab.getChannelData(0); }
      else { const l = dab.getChannelData(0), r = dab.getChannelData(1); f32 = new Float32Array(l.length); for (let i = 0; i < l.length; i++) f32[i] = (l[i] + r[i]) / 2; }
      /* [R349] VAD 语音块（能量判定）：content 调度据此做「静音地平线停（替代识别空——模型幻觉/漏识会失真）
         + 锚点对齐句子起点 + 空窗自动重试（识别空但 VAD 有语音=弱语音漏识）」。参数与 Whisper VAD 预过滤同款。 */
      let _vblocks = [];
      try {
        if (typeof LC_VAD !== "undefined") {
          const _ns = Number((settings && settings.noSpeech != null) ? settings.noSpeech : 0.05);
          _vblocks = LC_VAD.detectSpeech(f32, 16000, {
            frameMs: 20,
            silenceThreshold: 0.0008 + _ns * 0.02,
            noiseMul: 2 + _ns * 8,
            medianMul: 0.06 + _ns * 0.4,
            mergeGapMs: 1200 - _ns * 800,
            minSpeechSec: 0.2 + _ns * 0.6
          }) || [];
        }
      } catch (e) { _vblocks = []; }
      _online = { f32, dur: f32.length / 16000, reqId, blocks: _vblocks };  /* [B3] owner reqId：防跨标签串台 */
      post({ type: "transcribe-online-ready", reqId, duration: _online.dur, blocks: _vblocks });
    } catch (e) {
      post({ type: "transcribe-online-error", reqId, message: "在线识别准备失败：" + String((e && e.message) || e) });
    }
  }
  /* 在线区间识别：切 sub → 小 WAV → transcribeBuffer → chunks 偏移到绝对时间戳 */
  async function handleOnlineRange(msg) {
    const reqId = msg.reqId || null;
    if (!_online) { post({ type: "transcribe-range-done", reqId, chunks: [], error: "在线音频未就绪" }); return; }
    /* [B3] owner 校验：range 必须归属当前 _online 会话（防跨标签拿别人音频切片） */
    if (_online.reqId && reqId && _online.reqId !== reqId) {
      post({ type: "transcribe-range-done", reqId, chunks: [], error: "在线会话已被其它标签页接管，请重新点击「即时转字幕」" });
      return;
    }
    if (_onlineBusy) { post({ type: "transcribe-range-done", reqId, chunks: [], error: "已有区间识别进行中" }); return; }
    if (transcribing) { post({ type: "transcribe-range-done", reqId, chunks: [], error: "完整转写进行中，请先取消" }); return; }
    _onlineBusy = true;
    try {
      const SR = 16000;
      const start = Math.max(0, Number(msg.start) || 0);
      const end = Math.min(_online.dur, Number(msg.end) || _online.dur);
      const s0 = Math.max(0, Math.round(start * SR));
      const s1 = Math.min(_online.f32.length, Math.round(end * SR));
      if (s1 <= s0) { post({ type: "transcribe-range-done", reqId, chunks: [], start, end }); return; }
      const sub = _online.f32.subarray(s0, s1);
      const wav = pcmToWav16k(sub, SR);
      transcriber.cancelled = false;
      const res = await transcriber.transcribeBuffer(wav, null, null);
      const chunks = ((res && res.chunks) || []).map((c) => ({
        start: ((c.start != null ? c.start : 0)) + start,
        end: ((c.end != null ? c.end : (end - start))) + start,
        text: c.text || ""
      }));
      post({ type: "transcribe-range-done", reqId, chunks, start, end });
    } catch (e) {
      if (!/cancelled/.test((e && e.message) || "")) {
        post({ type: "transcribe-range-done", reqId, chunks: [], error: String((e && e.message) || e) });
      }
    } finally { _onlineBusy = false; }
  }

  /* 公共转写执行（互斥 + reqId + 模型加载 + 转写 + 回传）：
     URL 下载路径与上传音频分块路径共用 */
  async function runTranscribe(audioBuf, settings, reqId) {
    /* 断言：音频缓冲必须有效（非空 ArrayBuffer）。早期缺这步时，后续 ffmpeg/ONNX 解码会因拿到
       undefined / 0 长度缓冲抛出晦涩 WASM 错误，难以定位。此处直接断言并记录真实原因，
       同时给用户侧回明确的 transcribe-error（不再静默卡死或导出空字幕）。 */
    if (!_assertLoc("audioBuf", audioBuf && audioBuf instanceof ArrayBuffer && audioBuf.byteLength > 0,
        "audioBuf=" + (audioBuf ? ("ArrayBuffer(" + audioBuf.byteLength + ")") : String(audioBuf)))) {
      post({ type: "transcribe-error", reqId: reqId || null, message: "转写失败：音频数据为空或损坏（未收到有效音频缓冲）" });
      return;
    }
    /* 互斥：同一时刻只处理一个转写请求（offscreen 单实例，并发会互相覆盖 settings/状态） */
    if (transcribing) {
      /* 关键：互斥报错必须带「被拒绝方」自己的 reqId，不能用 currentReqId。
         此刻 currentReqId 属于正在跑的另一个会话：若漏写 reqId，post() 会补上 currentReqId，
         导致该错误被错标成「正在跑的会话」的回包 → 无辜会话被误判失败，而真正被拒绝的会话
         收不到错误、静默挂到超时（R202 复用 offscreen + R205 post 补 reqId 叠加出的串台 bug）。
         显式带 reqId 后，错误只路由到本次被拒的新会话，正在跑的会话不受影响。 */
      post({ type: "transcribe-error", reqId: reqId || null, message: "已有转写任务进行中，请稍候或先取消当前任务" });
      return;
    }
    /* [B4] 对偶守卫：range 侧检查 transcribing，完整转写侧必须检查 _onlineBusy，
       否则在线区间识别进行中点完整转写 → 同 pipeline 并发推理（transformers.js 非并发安全）。 */
    if (_onlineBusy) {
      post({ type: "transcribe-error", reqId: reqId || null, message: "在线区间识别进行中，请先停止「即时转字幕」" });
      return;
    }
    transcribing = true;
    currentReqId = reqId || null;
    try {
      /* R303d 修复（据 2026-08-15 真机日志）：原 `if (!transcriber)` 只在首次建实例，单例跨会话常驻。
         会话1跑 whisper 建出 WhisperTranscriber 后，会话2/3 即便在面板选了 sensevoice，`!transcriber`
         仍为 false → SenseVoiceTranscriber 永不创建 → 全程复用 whisper（日志实证："识别引擎就绪 · 复用 · whisper-small"）。
         改为每次按本次请求的 aiEngine 重判：引擎与当前实例不一致则先 dispose 旧实例（释放 worker/内存）再重建。
         同引擎重复转写仍走各 Transcriber 内部缓存（whisper 实例缓存 / sensevoice worker 复用），不退化。 */
      const _engine = (settings && settings.aiEngine) || "sensevoice";
      if (!transcriber || transcriber._engine !== _engine) {
        if (transcriber && typeof transcriber.dispose === "function") {
          try { transcriber.dispose(); } catch (e) {}
        }
        if (_engine === "sensevoice") {
          transcriber = new SenseVoiceTranscriber((txt, isErr) => post({ type: "transcribe-status", text: txt, isErr: !!isErr }));
        } else {
          transcriber = new WhisperTranscriber((txt, isErr) => post({ type: "transcribe-status", text: txt, isErr: !!isErr }));
        }
        transcriber._engine = _engine;
      }
      /* R315 修复：每次新转写必须把 cancelled 复位为 false。
         transcriber 是跨会话复用的单例，cancel() 仅置 true 而从不复位；
         Whisper 的 ensureModel 内部会复位 cancelled，但 SenseVoice 的 ensureModel 不会，
         导致一次取消（或看门狗/视频切换发的 transcribe-cancel）后，cancelled 永久为 true
         → 下次点转写时 transcribeBuffer 第一行即 `if (this.cancelled) throw "cancelled"`
         → 内容页瞬间显示「转写已取消」（用户实报：点击转写就自动取消转写）。
         在 runTranscribe 这一权威起点统一复位，两引擎都干净；本次运行期间若用户真取消，
         cancel() 会再次置 true，正常走取消流程，不受影响。 */
      transcriber.cancelled = false;
      /* 透传用户设置（模型/语言/解码质量/分段/后端） */
      transcriber.settings = settings || null;
      /* 关键修复：把用户过滤配置注入本 offscreen 文档独立拥有的 LC_LEXICON 实例。
         否则离线路径（URL 下载/上传音频/实时单片）永远用出厂默认过滤，
         用户在 ⚙ 面板关过滤或调阈值对它无效，与本地回退路径行为不一致（Bug）。 */
      try { if (typeof LC_LEXICON !== "undefined" && LC_LEXICON.configure) LC_LEXICON.configure(settings || {}); } catch (e) {}
      /* R294 按时长自适应（2026-08-15 用户要求：small 默认 + 时长自适应 + 不卡死/不影响网页）：
         在 ensureModel（线程锁定点）之前，先离线程快速解码拿时长，按档位定 seg/threads：
         短视频(<3min) → seg=30 + 2线程（够快且最省 CPU、留核给网页）；中(3~10min) → seg=60 + 4线程；
         长(>10min) → seg=120 + 4线程。threads 仍受 ensureModel 硬封顶 4 / 低核封顶 2 约束；
         P=1（R293）杜绝并发死锁；线程阶梯自愈 + F3/F4 看门狗兜底"不能卡"。解码在 offscreen
         离线程执行，不碰网页主线程 → 不影响页面显示。content 若已传 duration 则直接用、跳过解码。 */
      try {
        if (audioBuf instanceof ArrayBuffer && audioBuf.byteLength > 0) {
          let _dur = Number((transcriber.settings && transcriber.settings.duration) || 0);
          if (!(_dur > 0)) {
            try {
              const _dab = await _safeDecodeAudioData(audioBuf);
              if (_dab && _dab.duration > 0) _dur = _dab.duration;
            } catch (e) { /* 时长探测失败：保持用户设置，不影响主流程 */ }
          }
          if (_dur > 0) transcriber.settings = adaptiveForDuration(_dur, transcriber.settings || {});
        }
      } catch (e) { /* 时长探测失败：保持用户设置，不影响主流程 */ }
      /* 实时步骤监测：模型加载开始（content 端 FlowMonitor 据此判定 SLOW/FAIL/STUCK，无需等转写跑完） */
      try { post({ type: "lc-flow", step: "model-load", status: "start", meta: { model: (settings && settings.model) || "small" } }); } catch (e) {}
      const ready = await transcriber.ensureModel();
      if (!ready) {
        /* 必须发 transcribe-error，否则 content 端的 promise 永远 pending（卡死假象）。
           失败原因从底层错误归类（CORS/超时/空/HTTP/磁盘），明确写进状态与日志，不再笼统。 */
        const _reason = (transcriber && transcriber._lastLoadError) ? classifyModelError(transcriber._lastLoadError, "transformers-load").text : "模型下载失败或磁盘不足";
        try { post({ type: "lc-flow", step: "model-load", status: "fail", meta: { reason: _reason } }); } catch (e) {}
        post({ type: "transcribe-status", text: "识别引擎加载失败：" + _reason, isErr: true });
        post({ type: "transcribe-error", message: "识别引擎加载失败：" + _reason, diag: [{ s: "模型加载", d: _reason }] });
        return;
      }
      try { post({ type: "lc-flow", step: "model-load", status: "end", meta: { threads: (transcriber && transcriber._numThreads) || 1 } }); } catch (e) {}
      const _t0 = performance.now();
      let res = await transcriber.transcribeBuffer(audioBuf, null, (chunks, done, total, rate) => {
        /* R301：透传段速率（EMA），content 端实时校准 */
        post({ type: "transcribe-segment", chunks, done, total, rate });
      });
      const _inferSec = (performance.now() - _t0) / 1000;
      /* 结果为空 → 明确报错（不允许"假装识别导出空字幕"）：可能是音频无语音或降级链全失败 */
      if (!res.chunks || !res.chunks.length) {
        const en = (res.energy != null) ? res.energy : (transcriber && transcriber._energy);
        const energyHint = (en != null && en < 0.005)
          ? "（⚠️ 音频前60秒能量≈0，几乎静音——下载到的音轨很可能是静音/错数据，请换视频源或用「🎧 上传音频」）"
          : "（音频有信号，但模型判定无语音——可换 small 模型或放宽静音过滤阈值）";
        post({ type: "transcribe-status", text: "识别结果为空（音频无语音或内容异常）" + energyHint, isErr: true });
        post({ type: "transcribe-error", message: "识别结果为空（音频无语音、纯音乐或下载不完整）" + energyHint + "。请更换音频源或检查网络后重试", diag: res.diag || transcriber.diag });
        return;
      }
      const _dur = (res && res.duration) || 0;
      const _rtf = _dur > 0 ? _inferSec / _dur : 0;
      if (transcriber && transcriber.diag) transcriber.diag.push({ s: "速度", ok: _rtf <= 1, d: "实时率 " + (_rtf > 0 ? (1 / _rtf).toFixed(2) : "?") + " 倍（音频 " + _dur.toFixed(1) + "s / 推理 " + _inferSec.toFixed(1) + "s）· " + (transcriber._numThreads || 1) + " 线程" });
      post({ type: "transcribe-done", chunks: res.chunks, duration: res.duration, rtf: _rtf, inferSec: _inferSec, diag: transcriber.diag, energy: res.energy, codeVer: CODE_VER });
      /* chunks 文本对象（累积字幕）发完后让 res 引用置 null，便于 GC 回收 */
      res.chunks = null;
      res = null;
    } catch (e) {
      if (/cancelled/.test(e && e.message || "")) {
        post({ type: "transcribe-status", text: "转写已取消", isErr: true });
      } else {
        console.error("[BiliCC-offscreen] 推理失败:", e);
        post({ type: "transcribe-error", message: String((e && e.message) || e), diag: (transcriber && transcriber.diag) || [] });
      }
    } finally {
      /* 无论成功/失败都释放互斥 + 清 reqId（否则下次转写会被误判"进行中"或串台） */
      transcribing = false;
      currentReqId = null;
    }
  }

  /* 上传音频分块传输（content → offscreen，每块 ~1MB base64，避免单条大消息超限/阻塞）
     收齐判断按 size>=total（消息可能乱序，不依赖 done 标志） */
  const uploadParts = new Map(); /* reqId -> { chunks:[], size, settings } */
  function handleUploadChunk(msg) {
    const id = msg.reqId || "u";
    const total = Number(msg.total || 0);
    if (!uploadParts.has(id)) uploadParts.set(id, { chunks: [], size: 0, settings: msg.settings || null, online: !!msg.online });
    const acc = uploadParts.get(id);
    if (msg.data) {
      try {
        let bin = null;
        if (typeof msg.data === "string") {
          bin = Uint8Array.from(atob(msg.data), (c) => c.charCodeAt(0)); /* 旧 sendMessage base64 回退路径 */
        } else if (msg.data instanceof ArrayBuffer) {
          bin = new Uint8Array(msg.data); /* 新 port 路径：结构化克隆直传 ArrayBuffer，免 base64 */
        } else if (msg.data instanceof Uint8Array) {
          bin = msg.data; /* 防御：个别环境克隆出 Uint8Array */
        } else if (typeof msg.data === "object" && msg.data !== null && typeof msg.data.length === "number"
            && msg.data.length > 0 && msg.data[0] !== undefined) {
          /* 兜底：Port.postMessage 对 TypedArray 走 JSON 序列化时 Uint8Array 变 {0:x,1:y,...} 普通对象
             （Edge 实测），此处按数值键恢复成 Uint8Array，避免「未知音频数据格式」→ 回退本地单线程。 */
          try {
            bin = new Uint8Array(msg.data.length);
            for (let _i = 0; _i < msg.data.length; _i++) bin[_i] = msg.data[_i] || 0;
          } catch (e) { bin = null; }
        }
        if (!bin) throw new Error("未知音频数据格式");
        acc.chunks.push(bin);
        acc.size += bin.length;
        if (total > 0 && (msg.seq % 4 === 0)) {
          postStatus("正在接收音频 " + (acc.size / 1048576).toFixed(1) + "/" + (total / 1048576).toFixed(1) + " MB…", null);
        }
      } catch (e) {
        uploadParts.delete(id);
        post({ type: "transcribe-error", reqId: id, message: "音频数据解析失败：" + ((e && e.message) || e) });
        return;
      }
    }
    /* 防御：total<=0（上游未传总大小）时 size>=total 恒成立 → 首块即误触发收齐，转写损坏音频。
       直接报错，避免永久挂起或产出损坏结果（正常上传路径必带 total） */
    if (total <= 0) {
      uploadParts.delete(id);
      post({ type: "transcribe-error", reqId: id, message: "音频分块总大小缺失（total=0），无法收齐" });
      return;
    }
    if (total > 0 && acc.size >= total) {
      uploadParts.delete(id);
      const merged = new Uint8Array(acc.size);
      let off = 0;
      for (const c of acc.chunks) { merged.set(c, off); off += c.length; }
      acc.chunks.length = 0;
      /* [R321] online 上传 = 在线按需识别（只解码驻留，不整段转写）；否则走完整转写 */
      if (acc.online) armOnline(merged.buffer, acc.settings, id);
      else runTranscribe(merged.buffer, acc.settings, id);
    }
  }

  /* 级别三：上传音频分块改用 port 长连接点对点传输（替代 sendMessage 广播 1MB base64）。
     只连接 offscreen 一个接收方，不再唤醒 background + 所有标签页 content script；直传 ArrayBuffer 免 base64 编解码。 */
  chrome.runtime.onConnect.addListener((port) => {
    if (!port || port.name !== "lc-upload") return;
    port.onMessage.addListener((msg) => {
      if (!msg) return;
      if (msg.type === "lc-upload-ping") {
        /* 握手应答：content 端据此确认本端口 onConnect 已注册（新版代码），否则回退 sendMessage */
        if (msg.reqId) port._reqId = msg.reqId;
        try { port.postMessage({ type: "lc-upload-ack", reqId: msg.reqId }); } catch (e) {}
        return;
      }
      if (msg.type === "chunk") {
        if (msg.reqId) port._reqId = msg.reqId; /* 记录 reqId，便于 onDisconnect 清理未收齐分块 */
        handleUploadChunk(msg);
      }
    });
    port.onDisconnect.addListener(() => {
      /* 附带修复：取消上传时 content 端 port.disconnect() → 清理 offscreen 残留的半成品 uploadParts 条目。
         （旧 sendMessage 路径 transcribe-cancel 不清理，每次取消都泄漏一个 Map 条目，永不回收） */
      const id = port._reqId;
      if (id && uploadParts.has(id)) {
        uploadParts.delete(id);
        try { post({ type: "transcribe-error", reqId: id, message: "上传连接已断开（已取消）" }); } catch (e) {}
      }
    });
  });

  chrome.runtime.onMessage.addListener((msg) => {
    if (msg && msg.type === "transcribe") {
      handleTranscribe(msg);
    } else if (msg && msg.type === "transcribe-upload") {
      /* 上传音频分块：收齐后转写（离线，不碰网页播放） */
      handleUploadChunk(msg);
    } else if (msg && msg.type === "transcribe-cancel") {
      /* 取消转写：置取消标志（当前段推理结束后即停），reqId 匹配当前请求才生效（防串台） */
      if (transcribing && transcriber) {
        if (!msg.reqId || msg.reqId === currentReqId) transcriber.cancel();
      }
      /* [R321] 在线模式取消：同时中止在飞区间 + 释放驻留音频 */
      if (msg.type === "transcribe-cancel" && msg.reqId && _online) {
        /* [B3] owner 校验：仅归属 reqId 的取消才清在线会话（防 tabA 误杀 tabB） */
        if (_online.reqId && _online.reqId !== msg.reqId) { post({ type: "transcribe-online-stopped", reqId: msg.reqId }); return; }
        if (transcriber) { try { transcriber.cancel(); } catch (e) {} }
        _online = null; _onlineBusy = false;
        post({ type: "transcribe-online-stopped", reqId: msg.reqId });
      }
    } else if (msg && msg.type === "transcribe-range") {
      /* [R321] 在线按需识别：单窗切片转写（content 按播放进度驱动） */
      handleOnlineRange(msg);
    } else if (msg && msg.type === "transcribe-online-stop") {
      /* [B3] owner 校验：他人 stop 不影响本会话 */
      if (msg.reqId && _online && _online.reqId && _online.reqId !== msg.reqId) {
        post({ type: "transcribe-online-stopped", reqId: msg.reqId });
        return;
      }
      if (transcriber) { try { transcriber.cancel(); } catch (e) {} }
      _online = null; _onlineBusy = false;
      post({ type: "transcribe-online-stopped", reqId: msg.reqId || null });
    } else if (msg && msg.type === "lc-ping") {
      /* ping 探测：listener 活着就回 ready（文档已存在时不会重新加载 JS，靠这个确认可用） */
      console.log("[BiliCC-DIAG-off] 收到 lc-ping（晚期监听），回 lc-offscreen-ready"); // DIAG
      post({ type: "lc-offscreen-ready" });
    } else if (msg && msg.type === "lc-prefetch-model") {
      /* 模型预下载（设置面板「⬇ 预下载模型」按钮触发）：提前把用户所选模型拉进缓存，
         转写时零等待。复用 prefetchModelToCache（并发 2 下载 + 进度回调），
         完成后广播状态；转写互斥不受影响（预下载只动缓存，不占推理）。 */
      const st = msg.settings || {};
      const dtype = (st.dtype === "q4") ? "q4" : "q8";
      const mid = (AI_MODELS && AI_MODELS[st.model]) ? st.model : "base";
      const onProg = (loadedMB, totalMB, speedMBps) => {
        try {
          if (totalMB > 0) {
            const pct = Math.round((loadedMB / totalMB) * 100);
            const spdTxt = speedMBps > 0 ? " · " + speedMBps.toFixed(1) + "MB/s" : "";
            post({ type: "transcribe-status", text: "预下载识别模型 " + pct + "%（" + loadedMB.toFixed(1) + "/" + totalMB.toFixed(1) + "MB）" + spdTxt, isErr: false, pct });
          } else {
            post({ type: "transcribe-status", text: "预下载识别模型 " + loadedMB.toFixed(1) + "MB…", isErr: false, pct: null });
          }
        } catch (e) {}
      };
      prefetchModelToCache(AI_MODELS[mid], dtype, onProg).then((ok) => {
        try { post({ type: "transcribe-status", text: ok ? "✅ 识别模型预下载完成（" + mid + "），之后转写零等待" : "预下载未完成（网络问题），转写时会自动重试", isErr: !ok, pct: ok ? 100 : undefined }); } catch (e) {}
      }).catch(() => {
        try { post({ type: "transcribe-status", text: "预下载模型失败（网络问题），转写时会自动重试", isErr: true }); } catch (e) {}
      });
    }
    return false;
  });

  /* 首次加载完成主动广播一次 ready（新建文档时无需 ping 也能被确认） */
  try {
    console.log("[BiliCC-DIAG-off] 首次加载完成，主动广播 lc-offscreen-ready"); // DIAG
    post({ type: "lc-offscreen-ready" });
  } catch (e) {
    console.warn("[BiliCC-offscreen] ready 广播失败:", e && e.message);
  }
})();
