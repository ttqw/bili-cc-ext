/* settings-common.js —— AI 转写设置【单一来源】（content.js 与 offscreen.js 共用，须最先加载）
 * [R320] 历史问题：content.js 与 offscreen.js 各持一份 AI_SETTINGS_DEFAULT / AI_MODELS / 模型链 /
 *        时长自适应分档表 → 双份拷贝漂移打架（实锤：R314 把 content 默认改为 seg=0/threads=2/noSpeech=0.05，
 *        offscreen 兜底还是 seg=300/threads=4/noSpeech=0.0，任何缺键兜底路径拿到相反配置）。
 * 现在默认值、模型表、模型链、adaptiveForDuration 全部收敛到本文件，两端只做引用。
 * 加载顺序：content 侧在 manifest content_scripts 数组里放在 content.js 之前；
 *           offscreen 侧在 offscreen.html 里放在 offscreen.js 之前。 */

/* 设置存储 schema 版本：与 content.js SETTINGS_VER 语义一致（迁移逻辑在 content.js loadAISettings）。
   注意：这里是"执行层兜底默认"，不是迁移版本号——迁移只发生在 content 面板侧。 */
var LC_SETTINGS = (typeof LC_SETTINGS !== "undefined" && LC_SETTINGS) || {};

/* —— AI 转写设置默认值（content.js 与 offscreen.js 共用，改这里即改两端） —— */
LC_SETTINGS.AI_SETTINGS_DEFAULT = {
  aiEngine: "sensevoice", /* 识别引擎默认 sensevoice（本地离线·简体直出·零下载·长视频更快，实测比 whisper 快约 3 倍且中文更准）；whisper 作备选（通用·需下载 80~250MB·中文误识多） */
  model: "small",      /* tiny|base|small（v16 默认 small：中文准确率最高；base 退居「极速档」；tiny 中文几乎不可用） */
  language: "zh",      /* auto|zh|en|ja|ko（transformers.js 只认 ISO 639-1 代码；"chinese" 等名称是非法值会整段失败 R152） */
  beams: 1,            /* 1~10（数值输入，越大越准但更慢；默认 1=greedy：用户实测 beams 档差异极小、速度优先） */
  seg: 0,              /* 分段长度=扫描识别速度旋钮（R275）：0=自动（默认·按视频时长自适应 30/60/120）| 1~300=固定分段，
                          [R314] 原默认 300 被 offscreen adaptiveForDuration 无条件覆盖=永不生效的假值，改 0 让"显示=执行" */
  device: "wasm",      /* 后端固定 WASM（WebGPU 已移除：本机 Intel 核显 fp16 实测输出乱码崩坏） */
  noSpeech: 0.05,      /* 静音过滤阈值 0.0~1.0（越低越灵敏、越不丢段。默认 0.05：Whisper 不再静默丢弃含语音的切片） */
  threads: 2,          /* 推理线程 1~4（默认 2 顺滑优先：4 线程易占满 CPU 致网页卡顿/多线程死锁。硬封顶 4） */
  dtype: "q8",         /* 量化等级 q8 标准 / q4 极速(whisper decoder 反而更大、质量略降，默认 q8) */
  /* —— 推理块长（三路径共用「完整度」旋钮：块尾漏字程度） —— */
  chunkLength: 20,     /* 5~30 全生效。越小块尾越完整（少漏字）但更碎更慢；越大越省时但块尾易被提前判"说完"丢字。实测 30 缺漏明显，默认 20 */
  strideLength: 0,     /* 段间重叠秒数（默认 0=不重叠。重叠会把相邻块边界同一句识别两遍 → 字幕重复，R275） */
  segLen: 40,          /* 段长（SenseVoice 专用）：窗内文本切分目标长度（字符）。越小字幕越碎越像 Whisper，越大越整 */
  batchSec: 600,       /* 单批处理时长上限（60~3600s，默认 600=10 分钟）。超长音频按段原子分批推理、批间重建引擎 */
  /* —— 字幕过滤阈值（注入 lexicon） —— */
  filterOn: true,      /* 总开关：默认开启「保底过滤」——自动清理幻觉/重复/散词 */
  gibberishMinLen: 2,  /* 极短行（汉字数 ≤ 此值）不判垃圾 */
  gibberishCov: 0.2,   /* 覆盖率 < 此值 → 散词/捏造词 */
  fillerCount: 4,      /* 一句填充词 ≥ 此数 → 结构非法 */
  fillerMaxCJK: 6,     /* 连续重复填充词检测的句长下限 */
  hallucMinLen: 12,    /* 循环检测最小字符数 */
  hallucRepeat: 6,     /* 某 2~4 字串重复 ≥ 此数 → 循环幻觉 */
  hallucMinStr: 2,     /* 循环检测的重复串最短长度 */
  hallucMaxStr: 4,     /* 循环检测的重复串最长长度 */
  dedupSec: 120,       /* 长句邻近去重时间窗（秒） */
  dedupMinLen: 10,     /* 进入长句去重的长度门槛 */
  adjGap: 1.5,         /* 相邻去重间隙（秒） */
  /* —— 字幕断行（纯展示层） —— */
  lineMode: "adaptive", /* adaptive=按停顿自动分句 / fixed=按固定字数 / off=不断行 */
  lineMaxLen: 18,      /* 单行最多汉字数 */
  linePause: 0.3       /* 自适应换行停顿阈值（秒） */
};

LC_SETTINGS.AI_MODELS = {
  tiny: "Xenova/whisper-tiny",
  base: "Xenova/whisper-base",
  small: "Xenova/whisper-small"
};

/* 合并默认（执行层兜底：s 缺键时用单一来源默认，不再有"offscreen 兜底 300/4/0.0"的旧坑） */
LC_SETTINGS.aiSettings = function (s) { return Object.assign({}, LC_SETTINGS.AI_SETTINGS_DEFAULT, s || {}); };

/* R294 按时长自适应参数（2026-08-15 用户要求：small 默认 + 按时长调参 + 不卡/不影响网页）。
   [R312] 升级为「按视频长度自动给最快最佳配置」：除 Whisper 的 seg 与 threads 外，
   覆盖 SenseVoice 的 块长(chunkLength)/段长(segLen)/重叠(strideLength)，按时长分三档。
   [R311] 仅兜底、不抢方向盘：只有当用户从未显式手调过该旋钮（settings._userSet[key] 未置位）才自适应；
   用户一旦手调，完全按用户值执行。
   档位（最快最佳 = 在「完整度安全」前提下取最大块长以减少解码次数）：
     短视频 <3min ：块长 20（常单窗，保完整）、段长 40、Whisper seg 30；
     中视频 3~10min：块长 20、段长 40、Whisper seg 60；
     长视频 >10min ：块长 25（略增提速，仍优于 30 的窗尾漏字）、段长 30、Whisper seg 120。 */
LC_SETTINGS.adaptiveForDuration = function (duration, st) {
  if (!(duration > 0)) return st;
  const mins = duration / 60;
  const out = Object.assign({}, st);
  const us = (st && st._userSet) || {};
  const eng = (st && (st.aiEngine || st.engine)) || "sensevoice";
  const isSV = eng === "sensevoice";
  let block, segLen, seg;
  if (mins < 3) { block = 20; segLen = 40; seg = 30; }
  else if (mins < 10) { block = 20; segLen = 40; seg = 60; }
  else { block = 25; segLen = 30; seg = 120; }
  if (isSV) {
    if (!us.chunkLength) out.chunkLength = block;
    if (!us.strideLength) out.strideLength = 0;
    if (!us.segLen) out.segLen = segLen;
  } else {
    if (!us.seg) out.seg = seg;
  }
  /* threads：SenseVoice 的 sv-node.wasm 是单线程构建（sherpa 实测 "WASM does not support multi-threading"
     强制降 1），threads 对 SV 完全无效 → 自动配置【不为 SV 设 threads】（避免"设了不生效"误导）；
     Whisper(transformers.js) 才吃多线程 → 未手调时恒 2（单实例多线程甜点，只占一半 CPU 不卡网页）。 */
  if (!isSV && !us.threads) out.threads = out.threads || 2;
  return out;
};

/* 模型链：选中模型优先，后续按体积降级兜底（medium 已下架，固定 small/base/tiny） */
LC_SETTINGS.aiModelChain = function (s) {
  const st = LC_SETTINGS.aiSettings(s);
  const pick = LC_SETTINGS.AI_MODELS[st.model] ? st.model : "small";
  const order = ["small", "base", "tiny"];
  const idx = order.indexOf(pick);
  return order.slice(idx >= 0 ? idx : 0).map(function (k) { return LC_SETTINGS.AI_MODELS[k]; });
};
LC_SETTINGS.resolveLoadChain = function (s) { return LC_SETTINGS.aiModelChain(s); };

/* [R322/R325] 四意图滑块 → 底层参数映射。speed/completeness/filter/granularity 均为 0~100；50 = 当前 AI_SETTINGS_DEFAULT（均衡）。
   设计：四滑块职责正交、无两两冲突，且 50 精准对齐默认参数，便于"拖动即所见即所得"。
   - speed(0慢稳~100快极)：threads / model(极速降级 base，绝不 tiny——中文铁律)。速度不碰块长/段长（避免与完整度/粒度打架）。
   - completeness(0省算力~100字字不漏)：chunkLength(≤50 略大省算力，>50 减小提完整) / noSpeech(越低越抓全) / strideLength(SV 极致微重叠减少边界漏字)。
   - filter(0关~100狠)：filterOn + gibberishCov / hallucRepeat / dedupSec。
   - granularity(0细短~100粗长·"自适应到最大字数段")：SV→segLen（窗内切分目标字数 20~80）；Whisper→lineMaxLen（单行字数 15~45·纯展示）。
   双引擎：whisper 不调 segLen（SV 专属），sensevoice 走 segLen；lineMaxLen 仅 whisper 生效。 */
LC_SETTINGS.applyIntentSliders = function (st, intent) {
  const out = Object.assign({}, st);
  const cl = function (v) { return Math.max(0, Math.min(100, Number(v) || 0)); };
  /* 缺失的意图键一律按 50（默认）处理，而非 0（极端最小值）；语义上「未设置 = 默认」 */
  const gv = function (k) { return (intent && intent[k] !== undefined) ? cl(intent[k]) : 50; };
  const sp = gv("speed"), cp = gv("completeness"), fp = gv("filter"), gp = gv("granularity");
  const eng = out.aiEngine || "sensevoice";
  const isSV = eng === "sensevoice";
  /* —— 速度 —— */
  out.threads = sp <= 25 ? 1 : sp <= 50 ? 2 : sp <= 75 ? 3 : 4;
  if (sp >= 85 && out.model === "small") out.model = "base"; /* 极速才降级 base；绝不 tiny（中文铁律） */
  /* —— 完整度 —— */
  if (isSV) {
    /* [R331] SV 实测纠正（80s 真实音频参数扫描矩阵，db.json）：小窗又快又全——
       chunk5 RTF0.176/保留386字、chunk10 RTF0.165（全场最快）/365字、chunk20 反而最漏 344 字且 RTF0.221。
       大窗=慢+漏，与 Whisper 相反 → SV 的 chunkLength 恒 10s（不随完整度拉大窗）；
       完整度靠「重叠」杠杆：c10s3 保留 466 字 = 全场最全（重叠 +101 字）。 */
    out.chunkLength = 10;
    out.strideLength = cp >= 80 ? 3 : 0;
  } else {
    /* Whisper：速度=大块（段少快）、完整=小块（防块尾漏字）。[R332] 快端与 offscreen _asrParams 封顶
       一致取 20（原 R331 快端 25/23 都被封顶夹成 20 → "显示≠执行"）；极速提速靠 base 模型+线程，不碰块长。 */
    out.chunkLength = cp <= 50 ? 20 : Math.max(10, 20 - Math.round((cp - 50) / 50 * 10));
  }
  out.noSpeech = Math.round((0.1 - cp / 100 * 0.1) * 100) / 100;
  /* —— 过滤度 —— */
  out.filterOn = fp > 5;
  out.gibberishCov = Math.round((0.3 - fp / 100 * 0.2) * 100) / 100;
  out.hallucRepeat = 8 - Math.round(fp / 100 * 4);
  out.dedupSec = Math.round(fp * 2.4); /* fp50→120(默认) fp100→240(狠) */
  /* —— 字幕粒度（细↔粗） —— */
  if (isSV) out.segLen = Math.round(20 + gp / 100 * 60);   /* 20(细)~80(粗·最大字数段) */
  else out.lineMaxLen = Math.round(15 + gp / 100 * 30);    /* 15(细)~45(粗·长行) */
  return out;
};

/* 显式挂到全局（浏览器两端本就由顶层 var 可见；此行使 node 冒烟测试也可 require 后读取，幂等无害） */
if (typeof globalThis !== "undefined") { globalThis.LC_SETTINGS = LC_SETTINGS; }
