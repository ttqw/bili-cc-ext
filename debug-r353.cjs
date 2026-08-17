const fs = require("fs"), vm = require("vm"), path = require("path");
const ROOT = "C:/Users/T/WorkBuddy/2026-08-06-16-50-40/bili-cc-ext";
const LEX = fs.readFileSync(path.join(ROOT, "lexicon.js"), "utf8");
const sb = { window: {}, self: {}, document: {}, chrome: undefined, navigator: {}, console };
vm.createContext(sb); vm.runInContext(LEX, sb);
const L = sb.LC_LEXICON;
const d = JSON.parse(fs.readFileSync("D:/Users/T/Downloads/log/bili-cc-log_我国发起首例对外贸易国家安全调查_1786936267549.json", "utf8"));
const caps = d.captions || d.allCaptions || [];
const before = caps.map(c => ({ start: c.start, end: c.end, text: (c.text || "").replace(/\s+/g, "") }));
const inC = before.reduce((s, c) => s + c.text.length, 0);

const r1 = L.resegmentBySegLen(before, { segLen: 40 });
const c1 = r1.reduce((s, c) => s + c.text.length, 0);
console.log("输入字数:", inC, "| 仅resegment:", c1, "差:", c1 - inC);

const norm = L.normalizeChunks(before, { lineBreak: false });
const cN = norm.reduce((s, c) => s + c.text.length, 0);
console.log("normalizeChunks 后字数:", cN, "差:", cN - inC);

const norm2 = L.resegmentBySegLen(norm, { segLen: 40 });
const c2 = norm2.reduce((s, c) => s + c.text.length, 0);
console.log("normalize->resegment 后字数:", c2, "差:", c2 - inC);

// 找出 normalizeChunks 改变了哪些条
console.log("\n--- before vs norm 对照（找多字来源）---");
for (let i = 0; i < Math.max(before.length, norm.length); i++) {
  const b = before[i] ? before[i].text : "<无>";
  const n = norm[i] ? norm[i].text : "<无>";
  if (b !== n) console.log(`  [${i}] before(${b.length}): ${b}\n       norm  (${n.length}): ${n}`);
}
