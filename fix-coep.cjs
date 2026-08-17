// 临时脚本：给 prefetchModelToCache 的跨源模型 fetch 补 Referer/UA，
// 防御 cdn-lfs WAF 的 403（缺 Referer/UA 时直连会 403）。
// 主修复（COEP require-corp -> credentialless）已在 manifest.json 完成。
const fs = require('fs');
const p = 'C:/Users/T/WorkBuddy/2026-08-06-16-50-40/bili-cc-ext/offscreen.js';
let s = fs.readFileSync(p, 'utf8');

const UA = 'Mozilla/5.0';
const REF = 'https://hf-mirror.com';

let n = 0;
// 1) 探测缓存大小用的 Range 请求（url）
s = s.replace(
  /const r = await fetch\(url, \{ headers: \{ Range: "bytes=0-0" \} \}\);/g,
  'const r = await fetch(url, { headers: { Range: "bytes=0-0", "User-Agent": UA, "Referer": REF } });'
);
n += RegExp.lastMatch ? 1 : 0;

// 2) 探测待下载文件总大小用的 Range 请求（it.url）
s = s.replace(
  /const r = await fetch\(it\.url, \{ headers: \{ Range: "bytes=0-0" \} \}\);/g,
  'const r = await fetch(it.url, { headers: { Range: "bytes=0-0", "User-Agent": UA, "Referer": REF } });'
);
n += RegExp.lastMatch ? 1 : 0;

// 3) 实际下载文件用的请求
s = s.replace(
  /const r = await fetch\(it\.url, \{ signal: ctrl\.signal \}\);/g,
  'const r = await fetch(it.url, { signal: ctrl.signal, headers: { "User-Agent": UA, "Referer": REF } });'
);
n += RegExp.lastMatch ? 1 : 0;

fs.writeFileSync(p, s);
console.log('patched fetch calls:', n);
