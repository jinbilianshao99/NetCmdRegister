// 在与主程序相同的日志通道上验证突发报文。
const { app } = require('electron');
const { setTimeout: delay } = require('node:timers/promises');

const { createPacketLog } = require('./packet-log');
const count = 250;
const rawHex = '41'.repeat(32);
const address = '127.0.0.1:5678';

async function benchmark(contents) {
    await delay(600);
    await contents.executeJavaScript('window.startTime = performance.now()');
    let batches = 0;
    const packets = createPacketLog(rows => {
        batches++;
        contents.send('packet-log', rows);
    });
    for (let i = 0; i < count; i++) {
        packets.append({ type: 'recv', protocol: 'UDP', address, rawHex, time: Date.now() });
    }
    packets.flush();
    const result = await contents.executeJavaScript(`
        new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => {
            const ms = performance.now() - window.startTime;
            const rows = document.querySelectorAll('.log-recv').length;
            resolve({ ms, rows });
        })))
    `);
    console.log({ count, batches, ...result });
    if (result.rows !== count) throw new Error('日志条数异常');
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
