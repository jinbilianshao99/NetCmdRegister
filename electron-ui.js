// 使用集成测试的临时配置，实际点击确认框并发送键盘输入，避免 confirm 桩掩盖失焦问题。
const assert = require('node:assert/strict');
const dgram = require('node:dgram');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');

async function testEditor(win) {
    const web = win.webContents;
    const run = code => web.executeJavaScript(code);
    async function until(condition) {
        for (let i = 0; i < 100; i++) {
            if (await run(condition)) return;
            await delay(30);
        }
        throw new Error('等待界面超时 ' + condition + ' · ' + await run("document.getElementById('studio-status').textContent"));
    }
    async function click(id) {
        const point = await run(`(() => {
            const el = byId('${id}');
            el.scrollIntoView({ block: 'nearest' });
            const r = el.getBoundingClientRect();
            const x = Math.round(r.x + r.width / 2), y = Math.round(r.y + r.height / 2);
            if (!el.contains(document.elementFromPoint(x, y))) throw new Error('无法点击 ${id}');
            return { x, y };
        })()`);
        for (const type of ['mouseDown', 'mouseUp']) web.sendInputEvent({ type, ...point, button: 'left', clickCount: 1 });
        await delay(30);
    }
    async function type(id) {
        await click(id);
        await until(`document.hasFocus() && document.activeElement === byId('${id}')`);
        web.sendInputEvent({ type: 'keyDown', keyCode: 'A', modifiers: ['control'] });
        web.sendInputEvent({ type: 'keyUp', keyCode: 'A', modifiers: ['control'] });
        web.sendInputEvent({ type: 'char', keyCode: 'B' });
        await until(`byId('${id}').value === 'B'`);
    }

    // 模拟上次保存的长列表以及一条损坏的记录。
    await run(`localStorage.clear();
        localStorage.setItem('netCmdRegisterCommands', JSON.stringify([
            ...Array.from({length: 250}, (_,i) => ({name:'测试命令'+i, payload:'AA'})), null
        ]));`);
    const ready = once(web, 'did-finish-load');
    web.reload();
    await ready;
    await run("window.byId = id => document.getElementById(id); void 0");
    assert.equal(await run("typeof window.setupProtocolStudio"), 'undefined');
    assert.equal(await run("commandCountBadge.textContent"), '250');
    assert.equal(await run("document.querySelectorAll('.cmd-item').length"), 32);
    await click('studio-open');
    await until("byId('studio').open");
    await delay(220);
    await click('save-profile');
    await until("byId('profile-list').options.length === 2");
    for (const action of ['close', 'cancel', 'ok', 'escape']) {
        await click('delete-profile');
        await until("byId('confirm-action').open");
        if (action === 'escape') {
            web.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' });
            web.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' });
        } else await click('confirm-' + action);
        await until("!byId('confirm-action').onclose");
        assert.equal(await run("byId('studio').open"), true);
        assert.equal(await run("byId('profile-list').options.length"), action === 'ok' ? 1 : 2);
        await type('profile-name');
        await run("byId('profile-name').value='状态查询'; byId('profile-name').dispatchEvent(new Event('input'))");
        if (action === 'ok') await click('save-profile');
    }
    // 保存失败不可丢失原选择，恢复后再次删除可正常操作。
    await run(`window.originalSet = Storage.prototype.setItem;
        Storage.prototype.setItem = () => { throw new Error('模拟空间不足'); }; void 0`);
    await click('delete-profile');
    await click('confirm-ok');
    await until("byId('studio-status').textContent.includes('模拟空间不足')");
    assert.equal(await run("byId('profile-list').options.length"), 2);
    assert.equal(await run("document.querySelector('#rule-list input').checked"), true);
    await click('studio-close');
    await click('tab-add-btn');
    await type('command-name');
    await type('command-payload');
    await run("commandPayloadTextarea.value='AB'; addCommandBtn.click()");
    assert.equal(await run("commands.length"), 250);
    assert.equal(await run("commandNameInput.value"), 'B');
    await run("Storage.prototype.setItem=window.originalSet; tabListBtn.click(); selectAllCheckbox.click(); registeredCommandsList.scrollTop=registeredCommandsList.scrollHeight");
    await until("document.querySelector('.command-checkbox[data-index=\"249\"]')?.checked");
    await run(`document.querySelector('.command-checkbox[data-index="249"]').click();
        registeredCommandsList.scrollTop = 0;`);
    await until("document.querySelector('.command-checkbox[data-index=\"0\"]')?.checked");
    assert.equal(await run('selectedIndexes().length'), 249);
    // 筛选后全选、删除须覆盖屏幕外命中项，同时保留其他命令。
    await run(`commandSearchInput.value='命令1'; commandSearchInput.dispatchEvent(new Event('input'));
        selectAllCheckbox.click();`);
    const peer = dgram.createSocket('udp4');
    try {
        peer.bind(0, '127.0.0.1');
        await once(peer, 'listening');
        const first = once(peer, 'message');
        await run(`destIpInput.value='127.0.0.1'; destPortInput.value='${peer.address().port}'; sendSelectedBtn.click();`);
        await until("logs.sentBytes === 111");
        assert.equal((await first)[0].toString('hex'), 'aa');
        assert.equal(await run("logs.since().filter(r => r.type === 'sent' && r.name.startsWith('测试命令1')).length"), 111);
    } finally {
        peer.close();
    }
    await click('delete-selected-btn');
    await until("byId('confirm-action').open");
    assert.match(await run("byId('confirm-message').textContent"), /111 条/);
    await click('confirm-close');
    assert.equal(await run('commands.length'), 250);
    await click('delete-selected-btn');
    await click('confirm-ok');
    await until("commands.length === 139");
    assert.equal(await run("commands.some(c => c.name.startsWith('测试命令1'))"), false);
    assert.equal(await run("Object.keys(localStorage).some(k=>k.startsWith('netCmdRegisterCommands.backup.'))"), true);
    console.log('确认框关闭、取消、确认、Esc 后输入，写入失败保留原数据，大列表滚动和筛选删除通过');
}
module.exports = { testEditor };
