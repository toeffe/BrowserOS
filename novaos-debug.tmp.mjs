// Debug: what does the DOM look like at each step of the shot script?
import { chromium } from 'playwright';

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1440, height: 810 } });
const errors = [];
page.on('pageerror', (err) => errors.push(`pageerror: ${err}`));
page.on('console', (msg) => {
  if (msg.type() === 'error') errors.push(`console: ${msg.text()}`);
});

const dump = async (label) => {
  const info = await page.evaluate(() => ({
    taskbar: !!document.querySelector('.nova-taskbar'),
    themeBtn: !!document.querySelector('.nova-theme-button'),
    buttons: [...document.querySelectorAll('.nova-taskbar button')].map((b) => b.className),
    bodyChildren: [...document.body.children].map((c) => c.className || c.tagName),
  }));
  console.log(label, JSON.stringify(info));
};

await page.goto('http://localhost:4173', { waitUntil: 'networkidle' });
await page.waitForSelector('.nova-taskbar', { timeout: 15000 });
await page.waitForTimeout(400);
await dump('boot:');

await page.click('.nova-desktop-icon:has-text("Terminal")');
await page.waitForTimeout(600);
await dump('after terminal:');

await page.click('.nova-desktop-icon:has-text("Files")');
await page.waitForTimeout(800);
await dump('after files:');

await page.click('.nova-launcher-button');
await page.waitForTimeout(400);
await dump('launcher open:');

await page.keyboard.press('Escape');
await page.waitForTimeout(300);
await dump('after escape:');

console.log(`errors: ${errors.length}`);
for (const e of errors) console.log(' ', e);
await browser.close();