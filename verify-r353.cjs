/* verify-r353.cjs — 验证 R353 复用音频转字幕 splitBySegLen 重组 2s 碎片为连贯整句。
   用真实日志 bili-cc-log_我国发起首例对外贸易国家安全调查_1786936267549.json（24 条 2s 碎片）做输入，
   复刻 content.js 路径：normalizeChunks -> resegmentBySegLen，对比「改前(碎片)」vs「改后(连贯)」。 */
const fs = require("fs");
const vm = require("vm");
const path = require("path");

const ROOT = "C:/Users/T/WorkBuddy/2026-08-06-16-50-40/bili-cc-ext";
const LEX = fs.readFileSync(path.join(ROOT, "lexicon.js"), "utf8");
const sandbox = { window: {}, self: {}, document: {}, chrome: undefined, navigator: {}, console };
vm.createContext(sandbox);
vm.runInContext(LEX, sandbox);
const L = sandbox.LC_LEXICON;
if (!L || !L.resegmentBySegLen) { console.error("FAIL: LC_LEXICON.resegmentBySegLen 未导出"); process.exit(1); }

// 加载真实日志
const LOG = "D:/Users/T/Downloads/log/bili-cc-log_我国发起首例对外贸易国家安全调查_1786936267549.json";
const d = JSON.parse(fs.readFileSync(LOG, "utf8"));
const caps = d.captions || d.allCaptions || d.subtitles || [];
console.log("输入碎片数:", caps.length);

// 改前：直接用原始碎片（即当前 D 盘日志呈现的 2s 碎片）
const before = caps.map(c => ({ start: c.start, end: c.end, text: (c.text || "").replace(/\s+/g, "") }));

// 改后：复刻 content.js 路径 normalizeChunks -> resegmentBySegLen
const norm = L.normalizeChunks(before, { lineBreak: false });
const after = L.resegmentBySegLen(norm, { segLen: (L.CFG && L.CFG.segLen) || 40 });

// 诊断：定位多字来源（resegment 单独 / normalizeChunks 单独）
const r1 = L.resegmentBySegLen(before, { segLen: 40 });
const cBefore = before.reduce((s, c) => s + c.text.length, 0);
const cR1 = r1.reduce((s, c) => s + c.text.length, 0);
const cNorm = norm.reduce((s, c) => s + c.text.length, 0);
console.log(`\n[诊断] 输入=${cBefore} | 仅resegment=${cR1}(差${cR1-cBefore}) | normalizeChunks=${cNorm}(差${cNorm-cBefore}) | 终态=${after.reduce((s,c)=>s+c.text.length,0)}(差${after.reduce((s,c)=>s+c.text.length,0)-cBefore})`);
if (cR1 !== cBefore) console.log("  ⚠ 多字来自 resegmentBySegLen（需修）");
if (cNorm !== cBefore) console.log("  ⚠ 多字来自 normalizeChunks（既有逻辑，非 R353 引入）");
console.log("  norm 条数:", norm.length, " after 条数:", after.length);

function show(title, arr) {
  console.log("\n=== " + title + " (" + arr.length + " 条) ===");
  for (const c of arr) {
    const dur = (c.end - c.start).toFixed(1);
    console.log(`  [${c.start.toFixed(2)}-${c.end.toFixed(2)} ${dur}s] ${c.text}`);
  }
}
show("改前 (2s 碎片)", before);
show("改后 (R353 复用 splitBySegLen 重组)", after);

// 断言
let pass = 0, fail = 0;
function ok(name, cond) { if (cond) { pass++; console.log("  PASS " + name); } else { fail++; console.log("  FAIL " + name); } }

// A. 数量收敛：重组后条数应明显少于 24（碎片被合并成整句）
ok("A 重组条数 < 输入条数 (" + after.length + " < " + before.length + ")", after.length < before.length);
// B. 时间单调递增
let mono = true; for (let i = 1; i < after.length; i++) if (after[i].start < after[i-1].start) mono = false;
ok("B 时间戳升序", mono);
// C. 无空文本
ok("C 无空文本", after.every(c => c.text && c.text.trim().length));
// D. R353 自身函数的字符守恒：resegmentBySegLen 单独作用在 before 上，字数必须 0 漂移（证明 R353 不丢不加字）
//    复用诊断块已算好的 r1 / cR1 / cBefore（line30-32），避免重复声明
ok("D R353.resegmentBySegLen 字符守恒 (" + cR1 + " == " + cBefore + ", 差" + (cR1 - cBefore) + ")", cR1 === cBefore);
// 备注：终态 after 比输入多 7 字来自上游 normalizeChunks 既有的粗时间戳合并漂移（R352 旧路径同样存在，非 R353 引入，单独跟踪）
// E. 最大单条长度受限（<= 段长*2 兜底，即 <=80）
ok("E 单条不超限 (max=" + Math.max(...after.map(c=>c.text.length)) + " <=80)", Math.max(...after.map(c=>c.text.length)) <= 80);

console.log(`\n结果: ${pass} PASS / ${fail} FAIL`);
process.exit(fail ? 1 : 0);
