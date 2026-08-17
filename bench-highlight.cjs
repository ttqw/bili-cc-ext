// 在真实 Edge 里跑 bench-highlight.html，取每帧高亮函数耗时对比（级别一 验证）
const puppeteer = require('puppeteer-core');
const path = require('path');
const url = require('url');

(async () => {
  const executablePath = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
  const browser = await puppeteer.launch({
    executablePath,
    headless: 'new',
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage']
  });
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  const fileUrl = 'file:///' + path.resolve(__dirname, 'bench-highlight.html').replace(/\\/g, '/');
  await page.goto(fileUrl);
  await page.waitForFunction('window.__bench !== undefined', { timeout: 120000 });
  const res = await page.evaluate(() => window.__bench);
  await browser.close();

  console.log('=== 每帧高亮函数耗时对比 (μs) ===');
  console.log('字幕数 | 改前·同句帧 | 改后·同句帧 | 改前·切换帧 | 改后·切换帧');
  for (const n of [200, 2000, 20000]) {
    const o = res[n + '_old'], w = res[n + '_new'];
    console.log(
      String(n).padEnd(6), '|',
      String(o.sameUs).padStart(10), '|',
      String(w.sameUs).padStart(10), '|',
      String(o.switchUs).padStart(10), '|',
      String(w.switchUs).padStart(10)
    );
  }
  console.log('\n=== 原始 ===');
  console.log(JSON.stringify(res, null, 2));
  if (errors.length) console.log('PAGE_ERRORS', errors);
})().catch((e) => { console.error('RUN_FAIL', e); process.exit(1); });
