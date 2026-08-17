/* ============================================================================
 * flow-monitor.js — 转写流水线「实时步骤监测 + 单次动作 AI 判定」
 * ----------------------------------------------------------------------------
 * 设计目标（对应用户需求）：
 *   1) 在网页插件实时运行过程中，检测每一步流程逻辑的实际运行状态；
 *   2) 不用等程序跑完 —— 每一步 start/end/fail/progress 即时入环形缓冲；
 *   3) 根据「单次的进程动作」即能做判定（mark 一次就出 SLOW/FAIL verdict，
 *      无需汇总全部步骤）；
 *   4) 用户在最后消息卡住、向 AI 询问时，可导出 snapshot/dump 让 AI 直接判断
 *      （window.__lcFlowDump() 或「📋 导出运行日志」里的 flowMonitor 段）。
 *
 * 双环境可用：浏览器作为全局 FlowMonitor（content_scripts 加载），
 * Node 下 module.exports（standalone-test 验证脚本 require）。
 * ==========================================================================*/
(function (global, factory) {
  if (typeof module !== "undefined" && module.exports) module.exports = factory();
  else global.FlowMonitor = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  /* 流水线规范步骤（有序）。expectedMax=0 表示该步骤时长可变（如下载/模型/推理），
     不按固定时长判 SLOW，改由「无活动看门狗」判 STUCK；>0 表示软上限(秒)，
     结束时若超过则判 SLOW（仅作诊断参考，非硬限制）。 */
  var PHASES = [
    { id: "resolve-stream", name: "解析音视频流",       expectedMax: 30 },
    { id: "download-audio", name: "下载音频",           expectedMax: 180 },
    { id: "model-load",     name: "识别引擎加载(模型)",  expectedMax: 0 },
    { id: "decode",         name: "解码音频为 PCM",      expectedMax: 30 },
    { id: "vad-split",      name: "VAD 语音切分",        expectedMax: 20 },
    { id: "infer-segments", name: "逐段推理",            expectedMax: 0 },
    { id: "post-process",   name: "后处理(去噪/归一化)",  expectedMax: 20 },
    { id: "render",         name: "字幕渲染",            expectedMax: 15 },
    { id: "done",           name: "完成",                expectedMax: 0 }
  ];
  var PHASE_MAP = {};
  PHASES.forEach(function (p) { PHASE_MAP[p.id] = p; });

  function realNow() {
    return (typeof performance !== "undefined" && performance.now) ? performance.now() : Date.now();
  }

  function FlowMonitor() { this.reset(); }

  FlowMonitor.prototype.reset = function () {
    this.events = [];                       /* 环形缓冲：最近 CAP 条原始事件 */
    this.CAP = 600;
    this.active = null;                     /* 当前进行中步骤 {id,name,startMs,meta} */
    this.stepLast = {};                     /* id -> {status,lastMs,lastDur,done,total} */
    this.verdicts = [];                     /* 实时判定（AI 据此判断单次动作） */
    this._seq = 0;
    this._clock = null;                     /* 测试可注入时钟；null=用真实时间 */
    this.onVerdict = null;                  /* 判定回调(可选)，用于写运行日志 */
  };

  /* 测试用：注入固定时钟(ms)，让时间相关判定可确定性验证 */
  FlowMonitor.prototype.setClock = function (ms) { this._clock = ms; };
  FlowMonitor.prototype.now = function () { return this._clock != null ? this._clock : realNow(); };

  FlowMonitor.prototype._push = function (ev) {
    this.events.push(ev);
    if (this.events.length > this.CAP) this.events.shift();
  };

  /* mark：status ∈ "start" | "end" | "fail" | "progress"
     meta：任意附加信息（{reason, done, total, ...}） */
  FlowMonitor.prototype.mark = function (id, status, meta) {
    if (!id) return null;
    var ph = PHASE_MAP[id];
    var name = ph ? ph.name : id;
    var ts = Date.now();
    var ms = this.now();
    var dur = null;
    if (status === "end" || status === "fail") {
      if (this.active && this.active.id === id) {
        dur = ms - this.active.startMs;
        this.active = null;
      }
    } else if (status === "start") {
      /* 上一步没 end 就开新步 → 旧步记 lost（防止状态栏/监测串台） */
      if (this.active && this.active.id !== id) {
        this._push({
          seq: ++this._seq, ts: ts, id: this.active.id, name: this.active.name,
          status: "lost", dur: ms - this.active.startMs
        });
      }
      this.active = { id: id, name: name, startMs: ms, meta: meta || null };
    }
    var ev = { seq: ++this._seq, ts: ts, id: id, name: name, status: status, dur: dur, meta: meta || null };
    this._push(ev);

    var sl = this.stepLast[id] || (this.stepLast[id] = {});
    sl.status = status; sl.lastMs = ts;
    if (dur != null) sl.lastDur = dur;
    if (meta && typeof meta.total === "number") sl.total = meta.total;
    if (meta && typeof meta.done === "number") sl.done = meta.done;

    /* 单次动作即时判定（无需等全流程） */
    var v = this._autoJudge(ev);
    if (v && this.onVerdict) { try { this.onVerdict(v); } catch (e) {} }
    return ev;
  };

  /* progress：仅更新 stepLast 进度，不入环形缓冲（避免刷屏），不做判定 */
  FlowMonitor.prototype.progress = function (id, done, total) {
    var sl = this.stepLast[id] || (this.stepLast[id] = {});
    sl.done = done; sl.total = total; sl.lastMs = Date.now();
  };

  /* 单次动作判定：end 超时→SLOW；fail→FAIL。start 不判（留待 checkStuck）。 */
  FlowMonitor.prototype._autoJudge = function (ev) {
    var ph = PHASE_MAP[ev.id];
    var v = null;
    if (ev.status === "fail") {
      v = {
        ts: ev.ts, level: "error", step: ev.id, stepName: ev.name, verdict: "FAIL",
        reason: (ev.meta && ev.meta.reason) || "该步骤失败", dur: ev.dur
      };
    } else if (ev.status === "end" && ph && ph.expectedMax && ev.dur != null) {
      if (ev.dur > ph.expectedMax * 1000) {
        v = {
          ts: ev.ts, level: "warn", step: ev.id, stepName: ev.name, verdict: "SLOW",
          reason: "耗时 " + (ev.dur / 1000).toFixed(1) + "s，超过预期 " + ph.expectedMax + "s", dur: ev.dur
        };
      }
    }
    if (v) { this.verdicts.push(v); if (this.verdicts.length > 200) this.verdicts.shift(); }
    return v;
  };

  /* 检查当前 active 步骤是否卡死（按 PHASES.expectedMax；可变步骤=0 不判）。
     nowMs 可注入。返回 verdict 或 null。 */
  FlowMonitor.prototype.checkStuck = function (nowMs) {
    if (!this.active) return null;
    var ph = PHASE_MAP[this.active.id];
    if (!ph || !ph.expectedMax) return null;
    var el = (nowMs != null ? nowMs : this.now()) - this.active.startMs;
    if (el > ph.expectedMax * 1000) {
      return {
        ts: Date.now(), level: "warn", step: this.active.id, stepName: this.active.name,
        verdict: "STUCK",
        reason: "已持续 " + (el / 1000).toFixed(1) + "s 未完成（预期 ≤ " + ph.expectedMax + "s），可能卡死",
        dur: el
      };
    }
    return null;
  };

  /* 快照：供导出/查询。含当前步、各步末态、最近判定、最近事件、卡死判定。 */
  FlowMonitor.prototype.snapshot = function () {
    var stuck = this.checkStuck();
    return {
      current: this.active
        ? { id: this.active.id, name: this.active.name, elapsedMs: this.now() - this.active.startMs }
        : null,
      steps: this.stepLast,
      verdicts: this.verdicts.slice(-30),
      recentEvents: this.events.slice(-40),
      stuck: stuck
    };
  };
  FlowMonitor.prototype.dump = function () { return JSON.stringify(this.snapshot(), null, 2); };

  FlowMonitor.PHASES = PHASES;
  FlowMonitor.PHASE_MAP = PHASE_MAP;
  return FlowMonitor;
});
