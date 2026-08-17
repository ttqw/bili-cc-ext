const fs = require("fs");
function analyze(path) {
  const raw = fs.readFileSync(path, "utf8");
  let j; try { j = JSON.parse(raw); } catch (e) { console.log(path, "PARSE ERR", e.message); return; }
  const meta = j.meta || {};
  const settings = j.settings || {};
  const subs = j.subtitles || [];
  const ev = j.eventLog || [];
  const fm = j.flowMonitor || {};

  // engine + key settings
  const aiEngine = settings.aiEngine || (settings._engineCfg ? Object.keys(settings._engineCfg) : "?");
  const model = settings.model || settings.modelSize || (settings._engineCfg && settings._engineCfg.whisper && settings._engineCfg.whisper.model) || "?";

  // subtitle stats
  const totalChars = subs.reduce((s, x) => s + (x.text ? x.text.length : 0), 0);
  // detect repeats: consecutive identical texts
  let repeatRuns = 0;
  for (let i = 1; i < subs.length; i++) {
    if (subs[i].text && subs[i].text === subs[i - 1].text) repeatRuns++;
  }

  // event timeline: find decode start/end and engine switch + stuck/errors
  const evTimes = ev.map(e => ({ t: e.t || e.time || e.ts || 0, msg: (e.msg || e.message || e.type || JSON.stringify(e)).toString().slice(0, 120) }));
  // sort by t
  evTimes.sort((a, b) => (a.t - b.t));
  const t0 = evTimes.length ? evTimes[0].t : 0;
  const t1 = evTimes.length ? evTimes[evTimes.length - 1].t : 0;
  const dur = t1 - t0;

  // find key signals
  const joined = evTimes.map(e => e.msg).join("\n");
  const hasStuck = /STUCK|stuck|看门狗|watchdog/i.test(joined);
  const hasLost = /lost/i.test(joined);
  const hasSense = /sensevoice/i.test(joined);
  const hasWhisper = /whisper/i.test(joined);

  console.log("========================================");
  console.log("FILE:", path.split(/[\\/]/).pop());
  console.log("exportedAt:", meta.exportedAt, "| title:", (meta.title || "").slice(0, 30));
  console.log("aiEngine:", JSON.stringify(aiEngine), "| model:", JSON.stringify(model));
  console.log("stride:", settings.stride, "| winSec:", settings.winSec, "| segLen:", settings.segLen, "| lineBreak:", settings.lineBreak, "| punctuated:", settings.punctuated);
  console.log("CODE_VER:", settings.CODE_VER || settings.codeVer || "(n/a)");
  console.log("subtitleCount(top):", j.subtitleCount, "| actual subs[] len:", subs.length, "| total chars:", totalChars, "| repeatRuns:", repeatRuns);
  console.log("eventLog entries:", ev.length, "| span(ms):", dur, "(", (dur/1000).toFixed(1), "s )");
  console.log("signals: STUCK=", hasStuck, "LOST=", hasLost, "sensevoice=", hasSense, "whisper=", hasWhisper);
  // print first/last 8 events
  console.log("--- first events ---");
  evTimes.slice(0, 8).forEach(e => console.log("  +" + (e.t - t0) + "ms", e.msg.slice(0, 100)));
  console.log("--- last events ---");
  evTimes.slice(-8).forEach(e => console.log("  +" + (e.t - t0) + "ms", e.msg.slice(0, 100)));
  // sample subtitles
  if (subs.length) {
    console.log("--- subtitle sample (first 6) ---");
    subs.slice(0, 6).forEach((s, i) => console.log("  [" + i + "]", (s.start != null ? s.start + "s " : "") + (s.text || "").slice(0, 60)));
  }
}
const paths = process.argv.slice(2);
paths.forEach(analyze);
