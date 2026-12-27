// 在旧版根目录复制本脚本并执行 electron benchmark-log.js --legacy，模拟旧版双 IPC。
const { app } = require('electron');
const { setTimeout: delay } = require('node:timers/promises');

const legacy = process.argv.includes('--legacy');
const count = 250;
const rawHex = '41'.repeat(32);
const address = '127.0.0.1:5678';

async function benchmark(contents) {
    await delay(600);
    await contents.executeJavaScript('window.startTime = performance.now()');
    for (let i = 0; i < count; i++) {
        contents.send('recv-message', { protocol: 'UDP', address, rawHex, time: Date.now() });
        if (legacy) {
            contents.send('log-message', `从 ${address} 收到回执: ${'41 '.repeat(32).trim()}`, 'recv');
        }
    }
    const result = await contents.executeJavaScript(`
        new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => {
            const ms = performance.now() - window.startTime;
            const rows = document.querySelectorAll('${legacy ? '#log-container > div:not(#log-empty-state)' : '.log-recv'}').length;
            resolve({ ms, rows });
        })))
    `);
    console.log({ legacy, count, ...result });
    if (result.rows !== count * (legacy ? 2 : 1)) throw new Error('日志条数异常');
}

app.once('browser-window-created', (_, win) => {
    win.webContents.once('did-finish-load', () => {
        benchmark(win.webContents).then(() => app.exit(0)).catch(err => {
            console.error(err);
            app.exit(1);
        });
    });
});
require('./main');
