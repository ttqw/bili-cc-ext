/* R307 回归测试：isHallucination 曾把合法复现短语当循环幻觉误杀，
 * 导致真实 SenseVoice 转写（"对外贸易"跨全文出现 6 次）整条被 normalizeChunks 丢弃 → 真机导出 0 条。
 * 修复后改为「连续紧挨重复 ≥ 阈值」才判幻觉，既抓真循环又不误杀合法复现。
 * 自包含：直接加载真实 lexicon.js + 内嵌真实转写全文，无需外部依赖。
 * 运行：node test_r307_hallucination_fix.cjs
 */
const fs = require('fs');
const path = require('path');

// 真实 SenseVoice 转写全文（Node 直跑该 m4a 所得，380 字；"对外贸易"恰好出现 6 次）
const REAL = "新华社消息，商务部5号发布公告，对相关进口打印复印办公设备发起了对外贸易国家安全调查。商务部新闻发言人当天表示，此次调查是中国首例对外贸易国家安全调查。发言人说，根据中华人民共和国对外贸易法第41条规定，为维护对外贸易秩序，商务部可以自行或者会同国务院其他有关部门就对外贸易中有关国家安全利益的事项进行调查。发言人介绍，本次调查内容为评估相关装有外国系统软件的进口打印复印办公设备，对我国对外贸易国家安全利益的影响。调查事项包括但不限于调查对象的进口情况，进口产品技术或服务对国家安全利益影响，国内需求情况，进口对国内产业的影响，国内产业满足国家安全利益的能力和水平。相关外国政府政策和措施，对我国国家安全利益的影响等。发言人表示，下一步调查机关将依法开展调查充分保障各利害关系方权益。根据调查结果客观公正做出裁决，坚决维护中国国内产业合法权益和国家安全利益。";

// 真·Whisper 循环幻觉（应仍被抓）
const LOOP = "这次的 这次的 这次的 这次的 这次的 这次的 这次的 每次的 每次的 每次的 每次的 每次的";

const code = fs.readFileSync(path.join(__dirname, 'lexicon.js'), 'utf8');
const LC = new Function(code + '\nreturn LC_LEXICON;')();
LC.configure({ filterOn: false, hallucMinLen: 12, hallucMinStr: 2, hallucMaxStr: 4, hallucRepeat: 6, lineMode: 'off' });

let pass = 0, fail = 0;
function assert(name, cond) { (cond ? (pass++, console.log('  PASS ', name)) : (fail++, console.log('  FAIL ', name))); }

console.log('R307 回归：isHallucination 误杀合法复现');
assert('真实稿不被误杀 (isHallucination=false)', LC.isHallucination(REAL) === false);
const out = LC.normalizeChunks([{ text: REAL, start: 0, end: 80 }], { lineBreak: true });
assert('真实稿 normalizeChunks 保留 1 条', out.length === 1);
assert('Whisper 真循环仍被抓 (isHallucination=true)', LC.isHallucination(LOOP) === true);

console.log(`\n结果: ${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
