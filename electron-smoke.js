// 真实 Electron 窗口和本机回环，不读取用户命令，不连接外部设备。
const { app, dialog } = require('electron');
const assert = require('node:assert/strict');
const dgram = require('node:dgram');
const net = require('node:net');
const fs = require('node:fs');
const path = require('node:path');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');

const profile = fs.mkdtempSync(path.join(app.getPath('temp'), 'netcmd-test-'));
app.setPath('userData', profile);
const filePath = path.join(profile, 'log.json');
dialog.showOpenDialog = async () => {
    await delay(100);
    return { canceled: false, filePaths: [filePath] };
};
dialog.showSaveDialog = async () => ({ canceled: false, filePath });

async function testWindow(win) {
    const host = '127.0.0.1';
    const udp = dgram.createSocket('udp4');
    let connections = 0;
    const tcp = net.createServer(socket => {
        connections++;
        socket.pipe(socket);
    });
    udp.on('message', (msg, peer) => udp.send(msg, peer.port, peer.address));
    udp.bind(0, host);
    tcp.listen(0, host);
    await Promise.all([once(udp, 'listening'), once(tcp, 'listening')]);

    const evaluate = code => win.webContents.executeJavaScript(code);
    const until = async condition => {
        for (let i = 0; i < 100; i++) {
            if (await evaluate(condition)) return;
            await delay(40);
        }
        throw new Error('等待超时 ' + await evaluate("document.getElementById('studio-status').textContent") + condition + '\n' + await evaluate('logContainer.innerText'));
    };
    await evaluate(`
        commandNameInput.value = '查询版本';
        commandPayloadTextarea.value = '41 E4 BD A0';
        addCommandBtn.click();
        destPortInput.value = '${udp.address().port}';
        selectAllCheckbox.click();
        roundInput.value = '2';
        sendIntervalInput.value = '100';
        toggleScheduledSendBtn.click();
    `);
    await until("logContainer.innerText.includes('已完成 2 轮') && logs.recvBytes === 8");
    assert.equal(await evaluate('logs.sentBytes'), 8);

    // 单独的 UDP 监听端口，一次上报只记一次。
    await evaluate('window.electronAPI.startUDPServer(0)');
    await until('isServerRunning');
    const port = await evaluate('Number(udpStatusText.textContent.match(/[0-9]+/)[0])');
    udp.send(Buffer.from('OK'), port, host);
    await until("document.querySelectorAll('.log-recv').length === 3");
    await evaluate(`
        pauseLog.click();
        logFilter.value = 'recv';
        logFilter.dispatchEvent(new Event('change'));
        decodeSelect.value = 'utf8';
        decodeSelect.dispatchEvent(new Event('change'));
        protocolSelect.value = 'tcp';
        destPortInput.value = '${tcp.address().port}';
        document.querySelector('.send-btn').click();
    `);
    await until('logs.recvBytes >= 14');
    assert.equal(await evaluate('logs.recvBytes'), 14);
    assert.equal(await evaluate('logRows.childElementCount'), 3);
    assert.match(await evaluate('logRows.innerText'), /A你/);
    await evaluate('exportLog.click()');
    await until("logStatus.textContent.includes('已导出')");
    const rows = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    assert.deepEqual(rows.map(row => row.rawHex), ['41e4bda0', '41e4bda0', '4f4b']);
    await evaluate('pauseLog.click()');
    await until("logRows.innerText.includes('TCP 接收块')");
    await evaluate("clearLogBtn.click(); addLog('已清空', 'info')");
    await until('!logEmptyState.hidden');
    await evaluate("logFilter.value = ''; logFilter.dispatchEvent(new Event('change'))");
    assert.equal(await evaluate('logRows.childElementCount'), 1);
    assert.equal(await evaluate('logs.recvBytes + logs.sentBytes'), 0);
    // 空闲超过建连超时后仍复用原连接，且停止时不能继续发送同轮第二条。
    await delay(5100);
    await evaluate(`
        commandNameInput.value = '第二条';
        commandPayloadTextarea.value = 'AA';
        addCommandBtn.click();
        selectAllCheckbox.click();
        roundInput.value = '0';
        toggleScheduledSendBtn.click();
        toggleScheduledSendBtn.click();
    `);
    await until('logs.recvBytes >= 4');
    await delay(200);
    assert.equal(connections, 1);
    assert.equal(await evaluate('logs.sentBytes'), 4);
    assert.equal(await evaluate('logs.recvBytes'), 4);
    // 模拟外部设备：独立套接字只记录数据，不做回显。
    const peer = dgram.createSocket('udp4');
    const packets = [];
    peer.on('message', (msg, source) => packets.push([msg.toString('hex'), source.port]));
    peer.bind(0, host);
    await once(peer, 'listening');
    await evaluate(`
        window.clickId = id => document.getElementById(id).click();
        window.example = value => {
            const selector = document.getElementById('flow-example');
            selector.value = value;
            selector.dispatchEvent(new Event('change'));
        };
        window.textOf = id => document.getElementById(id).textContent;
        protocolSelect.value = 'udp';
        destPortInput.value = '${peer.address().port}';
        clickId('studio-open');
    `);
    await until("document.getElementById('studio').open");
    assert.equal(await evaluate("textOf('frame-hex')"), 'AA 00 0A 00 00 00 01 01 01 55');
    const sent = once(peer, 'message');
    await evaluate("clickId('send-frame')");
    await sent;
    assert.equal(packets.shift()[0], 'aa000a00000001010155');
    await evaluate("clickId('show-response')");
    assert.equal(await evaluate("textOf('frame-hex')"), 'AA 00 0B 00 00 00 01 81 00 81 55');
    await evaluate(`
        const statusField = document.querySelector('#field-rows tr:nth-child(5) td:nth-child(5) input');
        statusField.value = '02';
        statusField.dispatchEvent(new Event('input'));
        clickId('show-request');
        clickId('open-decode');
        document.getElementById('decode-input').value = 'aa000a12345678010155';
        clickId('decode-frame');
    `);
    assert.match(await evaluate("textOf('decode-result')"), /AA 00 0B 12 34 56 78 81 02 83 55/);
    await evaluate("clickId('save-profile'); clickId('export-profile')");
    await until("textOf('studio-status').includes('已导出')");
    assert.equal(JSON.parse(fs.readFileSync(filePath)).response[4].value, '02');
    await evaluate('toggleUdpBtn.click()');
    await until('!isServerRunning');
    await evaluate(`
        clickId('open-decode');
        clickId('use-profile');
        document.getElementById('flow-local').value = '${port}';
        clickId('reply-mode');
        document.getElementById('trial-ip').value = '127.0.0.2';
        clickId('execute');
    `);
    await until("textOf('active-rules').includes('127.0.0.2')");
    assert.equal(await evaluate("isServerRunning"), true);
    const query = Buffer.from('aa000a12345678010155', 'hex');
    peer.send(query, port, host);
    await delay(100);
    assert.equal(packets.length, 0);
    await evaluate("document.getElementById('trial-ip').value = '127.0.0.1'; clickId('execute')");
    await until("textOf('active-rules').includes('127.0.0.1')");
    await evaluate("clickId('studio-close')");
    peer.send(Buffer.from('aa000a12345678010055', 'hex'), port, host);
    await delay(100);
    assert.equal(packets.length, 0);
    const answered = once(peer, 'message');
    peer.send(query, port, host);
    await answered;
    assert.deepEqual(packets, [['aa000b1234567881028355', port]]);
    await until("logRows.innerText.includes('自动应答 · 状态查询')");
    await evaluate("clickId('quick-stop')");
    await until("document.getElementById('quick-stop').hidden");
    peer.send(query, port, host);
    await delay(100);
    assert.equal(packets.length, 1);
    // 同一地址设置后再查询，另一地址保持初值。离线批测与在线状态隔离。
    assert.equal(await evaluate("textOf('app-version')"), 'v' + require('./package.json').version);
    await evaluate("clickId('studio-open'); clickId('offline-mode'); example('power')");
    await evaluate("clickId('execute')");
    assert.equal(await evaluate("textOf('trial-summary')"), '4 通过 · 0 失败 · 0 未断言');
    await evaluate("clickId('save-scenario'); clickId('advanced')");
    assert.equal(await evaluate("document.querySelectorAll('#flow-rows .flow-row').length"), 4);
    await evaluate("clickId('execute')");
    await until("textOf('flow-status').includes('验证完成') && textOf('flow-status').includes('8 帧')");
    await evaluate("clickId('advanced'); clickId('reply-mode'); clickId('execute')");
    await until("textOf('active-rules').includes('电源查询')");
    const exchange = async (hex, expected) => {
        const rx = once(peer, 'message');
        peer.send(Buffer.from(hex, 'hex'), port, host);
        const [reply, source] = await rx;
        assert.equal(source.port, port);
        assert.equal(reply.toString('hex'), expected);
    };
    await exchange('aa000b0000000102010355', 'aa000b0000000182018355');
    // 第 1 台刚被对端写入，编辑器仍是旧快照。禁止用旧值覆盖最新状态。
    await evaluate(`
        window.setInput = (id, value, event = 'input') => {
            const el = document.getElementById(id);
            el.value = value;
            el.dispatchEvent(new Event(event));
        };
        setInput('live-value', '02');
        clickId('apply-state');
    `);
    await until("textOf('studio-status').includes('设备状态已改变')");
    await exchange('aa000a00000001010155', 'aa000b0000000181018055');
    await evaluate("clickId('refresh-state')");
    await until("textOf('state-values').includes('00 00 00 01  ·  电源 = 01')");
    await evaluate("clickId('offline-mode'); clickId('execute')");
    assert.equal(await evaluate("textOf('trial-summary')"), '4 通过 · 0 失败 · 0 未断言');
    await exchange('aa000a00000001010155', 'aa000b0000000181018055');
    await exchange('aa000a00000002010155', 'aa000b0000000281008155');
    await evaluate("clickId('reply-mode')");
    await until("textOf('studio-status').includes('已刷新在线状态')");
    await evaluate(`
        setInput('live-address', '00 00 00 02');
        setInput('live-format', 'uint-be', 'change');
        setInput('live-value', '256');
    `);
    assert.equal(await evaluate("document.getElementById('apply-state').disabled"), true);
    await evaluate("setInput('live-value','2'); clickId('apply-state')");
    await until("textOf('state-values').includes('00 00 00 02  ·  电源 = 02')");
    await exchange('aa000a00000002010155', 'aa000b0000000281028355');
    await exchange('aa000a00000001010155', 'aa000b0000000181018055');
    await evaluate("clickId('restore-state')");
    await until("textOf('studio-status').includes('手动恢复')");
    await exchange('aa000a00000002010155', 'aa000b0000000281008155');
    await evaluate("window.confirmAction = () => true; clickId('reset-state')");
    await until("textOf('studio-status').includes('全部设备状态已恢复')");
    await exchange('aa000a00000001010155', 'aa000b0000000181008155');
    await evaluate("clickId('reply-mode'); clickId('disarm')");
    await until("document.getElementById('quick-stop').hidden");
    // 故意保留另一组模板的未保存草稿。切换和取消不能覆盖当前选择。
    await evaluate("setInput('scenario', 'AA BB CC')");
    // 站控示例。先离线核对响应，再使用同一套规则在线修改工程量、枚举和状态位。
    await evaluate("clickId('offline-mode'); example('station')");
    await evaluate("clickId('execute')");
    assert.equal(await evaluate("textOf('trial-summary')"), '4 通过 · 0 失败 · 0 未断言');
    assert.match(await evaluate("textOf('trial-results')"), /温度 -5.5 ℃.*电压 24.5 V.*工作模式 远程/);
    const selectedCases = await evaluate("document.getElementById('scenario').value");
    await evaluate("window.confirmAction = () => false; example('power'); window.confirmAction = () => true; void 0");
    assert.match(await evaluate("textOf('studio-status')"), /已取消载入/);
    assert.equal(await evaluate("document.getElementById('scenario').value"), selectedCases);
    assert.match(await evaluate("document.querySelector('#rule-list input:checked').parentElement.textContent"), /遥测查询/);
    // 200 步按页渲染，键盘进入下拉框时可选全部目标。
    await evaluate(`
        const scenarioInput = document.getElementById('scenario');
        setInput('scenario', Array(50).fill(scenarioInput.value).join('\\n'));
        clickId('advanced');
    `);
    await evaluate(`
        clickId('flow-next');
    `);
    assert.equal(await evaluate("document.querySelectorAll('#flow-rows .flow-row').length"), 10);
    assert.equal(await evaluate("document.querySelector('#flow-rows .flow-row strong').textContent"), '11');
    assert.equal(await evaluate(`(() => {
        const link = document.querySelector('#flow-rows [aria-label="成功跳转"]');
        link.focus();
        link.value = '200';
        link.dispatchEvent(new Event('change'));
        return link.length;
    })()`), 202);
    await evaluate("clickId('flow-prev'); clickId('flow-next')");
    assert.equal(await evaluate(`document.querySelector('#flow-rows [aria-label="成功跳转"]').value`), '200');
    await evaluate(`
        clickId('advanced');
        setInput('scenario', ${JSON.stringify(selectedCases)});
        clickId('advanced');
    `);
    await evaluate(`
        document.querySelectorAll('#flow-rows .flow-row')[1].querySelector('button').click();
    `);
    assert.equal(await evaluate(`document.querySelector('#flow-rows [aria-label="工作模式 枚举"]').value`), '2');
    await evaluate("clickId('advanced'); clickId('reply-mode'); clickId('execute')");
    await until("textOf('active-rules').includes('站控 · 遥测查询')");
    // 实际 UDP 收发。先验证取消确认不发包，再用在线应答会话跑同一组站控用例。
    const savedProfile = fs.readFileSync(filePath);
    const beforeCancel = packets.length;
    await evaluate(`
        window.confirmAction = () => false;
        clickId('trial-mode');
        setInput('trial-interval', '20');
        clickId('execute');
    `);
    await delay(100);
    assert.equal(packets.length, beforeCancel);
    await evaluate(`
        window.confirmAction = () => true;
        clickId('trial-local');
        clickId('execute');
    `);
    await until("textOf('trial-summary').includes('4 通过')");
    assert.match(await evaluate("textOf('trial-results')"), /工作模式 远程/);
    await evaluate("clickId('trial-export')");
    await until("textOf('studio-status').includes('已导出 UDP 实测报告')");
    const report = JSON.parse(fs.readFileSync(filePath));
    assert.equal(report.version, require('./package.json').version);
    assert.equal(report.stats.passed, 4);
    assert.equal(report.port, port);
    assert.equal(report.results.length, 4);
    assert.equal(report.results[2].actual, report.results[2].expected);
    assert.equal(report.reason, 'completed');
    fs.writeFileSync(filePath, savedProfile);
    await evaluate(`
        setInput('scenario', '');
        clickId('generate-toggle');
        setInput('generate-profile', '站控 · 遥测查询', 'change');
        setInput('generate-field', '流水号', 'change');
        setInput('generate-count', '3');
        clickId('generate-append');
    `);
    assert.match(await evaluate("document.getElementById('scenario').value"), /00 03 10 24 C0 0D 0A$/);
    await evaluate("clickId('execute')");
    await until("textOf('trial-summary').includes('3 验帧')");
    assert.equal(await evaluate("document.querySelectorAll('#trial-results .validated').length"), 3);
    // 同一条遥测分别按远程、本地模式断言，筛选器应只保留不符的第二条。
    await evaluate(`
        setInput('scenario', '');
        setInput('generate-count', '1');
        setInput('generate-check', '工作模式', 'change');
        setInput('generate-raw', '01');
        const modeSelector = document.querySelector('#generate-typed select');
        modeSelector.value = '2';
        modeSelector.dispatchEvent(new Event('change'));
        clickId('generate-append');
        modeSelector.value = '1';
        modeSelector.dispatchEvent(new Event('change'));
        clickId('generate-append');
        clickId('execute');
    `);
    await until("textOf('trial-summary').includes('1 字段通过') && textOf('trial-summary').includes('1 失败')");
    assert.match(await evaluate("textOf('trial-results')"), /预期 本地.*实际 远程/);
    await evaluate("clickId('trial-errors')");
    assert.equal(await evaluate("document.querySelectorAll('#trial-results .case-row').length"), 2);
    assert.equal(await evaluate("document.getElementById('trial-results').innerText.includes('字段通过')"), false);
    await evaluate("clickId('trial-errors'); clickId('generate-toggle')");
    await evaluate(`
        setInput('trial-port', '${peer.address().port}');
        clickId('execute');
    `);
    await until("textOf('trial-state').includes('等待响应')");
    await evaluate("clickId('trial-stop')");
    await until("textOf('trial-summary').includes('1 未执行')");
    assert.equal(await evaluate("document.getElementById('scenario').disabled"), false);
    await evaluate("clickId('execute')");
    await until("textOf('trial-state').includes('等待响应')");
    await evaluate("clickId('studio-close')");
    await until("textOf('trial-state').includes('已停止') && !document.getElementById('execute').hidden");
    await evaluate("clickId('studio-open')");
    await delay(100);
    assert.equal(packets.length, beforeCancel + 2);
    // 恢复初值供后续手动编辑，并验证实测写入确实作用于在线设备。
    await evaluate("clickId('reply-mode')");
    await until("textOf('state-values').includes('工作模式 = 02')");
    await evaluate("clickId('reset-state')");
    await until("textOf('studio-status').includes('全部设备状态已恢复')");
    await evaluate(`
        window.editValue = (selector, value, event = 'input') => {
            const el = document.querySelector(selector);
            el.value = value;
            el.dispatchEvent(new Event(event));
        };
        editValue('#live-typed input', '25.65');
    `);
    assert.equal(await evaluate("document.getElementById('apply-state').disabled"), true);
    await evaluate("editValue('#live-typed input', '25.6'); clickId('apply-state')");
    await until("textOf('state-values').includes('温度 = 01 00')");
    await evaluate(`
        setInput('live-key', '工作模式', 'change');
        editValue('#live-typed select', '2', 'change');
        clickId('apply-state');
    `);
    await until("textOf('state-values').includes('工作模式 = 02')");
    await evaluate(`
        setInput('live-key', '状态字', 'change');
        document.querySelector('#live-typed [title="Bit 8"] input').click();
        clickId('apply-state');
    `);
    await until("textOf('state-values').includes('状态字 = 01 03')");
    await exchange('eb90000d000100011025a00d0a', 'eb9000140001000190010000f5020103a75f0d0a');
    await evaluate(`
        setInput('live-address', '00 02');
        setInput('live-key', '工作模式', 'change');
    `);
    assert.equal(await evaluate("document.getElementById('live-address').value"), '00 02');
    assert.equal(await evaluate("document.querySelector('#live-typed select').value"), '1');
    await exchange('eb90000d000200041026b40d0a', 'eb9000140002000490ffc900f5010003688d0d0a');
    await evaluate("clickId('disarm')");
    await until("document.getElementById('quick-stop').hidden");
    await evaluate(`
        clickId('edit-mode');
        setInput('profile-list', '站控 · 遥测查询', 'change');
        clickId('show-response');
        editValue('#field-rows [aria-label="温度 工程量"]', '25.6');
        editValue('#field-rows [aria-label="工作模式 枚举"]', '2', 'change');
        editValue('#field-rows tr:nth-child(9) .raw-line input', '80 03');
        document.querySelector('#field-rows [title="Bit 8"] input').click();
    `);
    assert.equal(await evaluate("textOf('frame-hex')"), 'EB 90 00 14 00 01 00 01 90 01 00 00 F5 02 81 03 C6 9F 0D 0A');
    await evaluate("clickId('open-decode'); clickId('use-preview'); clickId('decode-frame')");
    assert.match(await evaluate("textOf('decode-result')"), /过温告警、未定义位 0x8000/);
    await evaluate(`
        clickId('open-decode');
        document.querySelector('#field-rows tr:nth-child(6) .view-button').click();
        setInput('view-scale','0');
        clickId('view-apply');
    `);
    assert.match(await evaluate("textOf('view-error')"), /不能为零/);
    await evaluate("setInput('view-scale','0.01'); clickId('view-apply')");
    assert.equal(await evaluate('document.querySelector(\'#field-rows [aria-label="温度 工程量"]\').value'), '2.56');
    await evaluate(`
        const library = document.getElementById('profile-list');
        library.value = '电源设置';
        library.dispatchEvent(new Event('change'));
    `);
    await evaluate(`
        clickId('state-mode');
    `);
    assert.equal(await evaluate("document.querySelector('.binding-row input').value"), '电源');
    await evaluate("clickId('studio-close')");
    await evaluate("clickId('studio-open'); clickId('import-profile')");
    // 上一份模板的提示同样包含“已载入”，等待导入真正切换了表单。
    await until("document.getElementById('profile-name').value === '状态查询' && textOf('studio-status').includes('保存后可用于自动应答')");
    await evaluate("clickId('show-response')");
    assert.equal(await evaluate("textOf('frame-hex')"), 'AA 00 0B 00 00 00 01 81 02 83 55');
    await evaluate(`
        const algorithm = document.querySelector('#field-rows tr:nth-child(6) td:nth-child(5) select');
        algorithm.value = 'modbus';
        algorithm.dispatchEvent(new Event('change'));
    `);
    assert.match(await evaluate("textOf('frame-hex')"), /^AA 00 0C 00 00 00 01 81 02 .. .. 55$/);
    await evaluate("clickId('register-frame')");
    assert.equal(await evaluate('commandPayloadTextarea.value'), await evaluate("textOf('frame-hex')"));
    // 先在内存中配对，再用独立 UDP 对端分别扮演交互双方。
    await evaluate("clickId('studio-open'); clickId('flow-mode'); example('client')");
    await evaluate("clickId('flow-export')");
    await until("textOf('studio-status').includes('已导出方案')");
    const flow = JSON.parse(fs.readFileSync(filePath));
    assert.equal(flow.profiles.length, 2);
    assert.equal(flow.peer, undefined);
    const beforePair = packets.length;
    await evaluate("clickId('execute')");
    await until("document.getElementById('flow-status').className === 'completed'");
    assert.match(await evaluate("textOf('flow-trace')"), /A5 09 01 11 12 34 2A 1C 5A/);
    assert.match(await evaluate("textOf('flow-status')"), /验证完成.*4 帧/);
    assert.equal(beforePair, packets.length);
    await evaluate("document.querySelector('#flow-rows .flow-row button').click()");
    assert.match(await evaluate("textOf('flow-rows')"), /接收后保存/);
    await evaluate(`document.querySelectorAll('#flow-rows .flow-row')[1].querySelector('button').click();
        editValue('#flow-rows [aria-label="预期 HEX"]', '01'); clickId('execute')`);
    await until("document.getElementById('flow-status').className === 'failed'");
    assert.match(await evaluate("textOf('flow-status')"), /第 2 步.*预期 01，实际 00/);
    assert.equal(beforePair, packets.length);
    await evaluate("setInput('flow-example', 'server', 'change')");
    await evaluate("clickId('trial-mode'); setInput('trial-port','0'); clickId('execute')");
    await until("!document.getElementById('running-bar').hidden");
    await exchange('a5060110115a', 'a50801901234b75a');
    await exchange('a509011112342a1c5a', 'a5090191123400b65a');
    await until("document.getElementById('running-bar').hidden && textOf('flow-status').includes('流程完成')");
    await evaluate("clickId('flow-import')");
    await until("textOf('flow-name') === '数据发起方'");
    const firstFlow = once(peer, 'message');
    await evaluate(`clickId('trial-mode'); setInput('trial-port','${peer.address().port}'); clickId('execute')`);
    const [apply, sender] = await firstFlow;
    assert.equal(sender.port, port);
    assert.equal(apply.toString('hex'), 'a5060110115a');
    const secondFlow = once(peer, 'message');
    peer.send(Buffer.from('a50801905678bf5a', 'hex'), port, host);
    const [submit] = await secondFlow;
    assert.equal(submit.toString('hex'), 'a509011156782a145a');
    peer.send(Buffer.from('a5090191567800be5a', 'hex'), port, host);
    await until("document.getElementById('running-bar').hidden && textOf('flow-status').includes('流程完成')");
    await evaluate(`
        setInput('flow-example','pulse','change');
    `);
    await evaluate(`
        editValue('#flow-rows [aria-label="发送前等待"]', '500');
        clickId('execute');
    `);
    await until("!document.getElementById('live-state').hidden");
    const [initialPulse] = await once(peer, 'message');
    assert.equal(initialPulse.toString('hex'), 'aa000d00000001000181008055');
    const nextPulse = once(peer, 'message');
    await evaluate("editValue('#live-typed select', '1', 'change'); clickId('apply-state')");
    await until("textOf('state-values').includes('电源 = 01')");
    const [changedPulse] = await nextPulse;
    assert.equal(changedPulse.toString('hex'), 'aa000d00000001000281018255');
    await evaluate("clickId('studio-close'); clickId('quick-stop')");
    await until("document.getElementById('quick-stop').hidden");
    const afterStop = packets.length;
    await delay(600);
    assert.equal(packets.length, afterStop);
    // 请求中的长度正确、响应中的同名字段为空。保存应定位到隐藏的错误，单向切换不丢草稿。
    await evaluate("clickId('studio-open'); clickId('edit-mode'); setInput('profile-list', '电源查询', 'change')");
    await until("document.getElementById('profile-name').value === '电源查询'");
    await evaluate("clickId('request-only')");
    assert.equal(await evaluate("textOf('template-issue')"), '');
    assert.equal(await evaluate("textOf('state-mode')"), '设备状态');
    await evaluate("clickId('request-only')");
    assert.equal(await evaluate("textOf('state-mode')"), '设备状态 · 1');
    assert.equal(await evaluate("textOf('template-issue')"), '');
    await evaluate("setInput('profile-list', '状态查询', 'change')");
    await until("document.getElementById('show-request').getAttribute('aria-pressed') === 'true'");
    await evaluate(`
        setInput('profile-name', '单向测试');
        clickId('show-response');
        editValue('#field-rows [aria-label="2 · 字段类型"]', 'fixed', 'change');
        clickId('show-request');
    `);
    assert.equal(await evaluate("textOf('frame-hex')"), 'AA 00 0A 00 00 00 01 01 01 55');
    assert.match(await evaluate("textOf('template-issue')"), /响应帧.*第 2 行「长度」.*2 字节/);
    await evaluate("clickId('save-profile')");
    await until("document.activeElement.matches('#field-rows [aria-invalid]') && textOf('studio-status').includes('响应帧')");
    assert.equal(await evaluate("document.activeElement.getAttribute('aria-label')"), '2 · HEX');
    await evaluate("clickId('request-only'); clickId('request-only')");
    assert.equal(await evaluate(`document.querySelector('#field-rows [aria-label="2 · 字段类型"]').value`), 'fixed');
    await evaluate("clickId('request-only'); clickId('save-profile'); clickId('export-profile')");
    await until("textOf('studio-status').includes('模板已导出')");
    assert.equal(JSON.parse(fs.readFileSync(filePath)).response, null);
    await evaluate("setInput('profile-list', '状态查询', 'change'); clickId('import-profile')");
    await until("document.getElementById('request-only').checked && document.getElementById('show-response').hidden");
    assert.equal(await evaluate("textOf('template-issue')"), '');
    await evaluate("clickId('open-decode'); clickId('use-preview'); clickId('decode-frame')");
    assert.match(await evaluate("textOf('decode-result')"), /长度 = 00 0A/);
    assert.doesNotMatch(await evaluate("textOf('decode-result')"), /模拟响应/);
    await evaluate("clickId('open-decode'); clickId('use-profile')");
    await until("!document.getElementById('flow-panel').hidden && textOf('rule-count').includes('已选 1 项')");
    await evaluate("clickId('execute')");
    assert.match(await evaluate("textOf('trial-summary')"), /1 请求有效/);
    const oneWay = once(peer, 'message');
    await evaluate(`clickId('trial-mode'); setInput('trial-port', '${peer.address().port}'); clickId('execute')`);
    await until("textOf('trial-summary').includes('1 已发送')");
    assert.equal((await oneWay)[0].toString('hex'), 'aa000a00000001010155');
    await evaluate("clickId('advanced')");
    await until(`document.querySelector('#flow-rows [aria-label="本端动作"]').value === 'send'`);
    assert.equal(await evaluate(`document.querySelector('#flow-rows [aria-label="本端动作"]').length`), 2);
    await evaluate("clickId('advanced'); clickId('studio-close')");
    peer.close();
    // TCP 服务与主界面的 UDP 监听互不占用。复用模拟设备模板完成一批设置、回读与报告导出。
    const probe = net.createServer();
    probe.listen(0, host);
    await once(probe, 'listening');
    const devicePort = probe.address().port;
    await new Promise(resolve => probe.close(resolve));
    await evaluate(`
        clickId('studio-open');
        example('power');
    `);
    await evaluate(`
        clickId('reply-mode');
        setInput('transport', 'TCP', 'change');
        setInput('flow-local', '${devicePort}');
        setInput('trial-ip', '127.0.0.1');
        clickId('execute');
    `);
    await until("textOf('active-rules').includes('TCP " + devicePort + "')");
    assert.equal(await evaluate('isServerRunning'), true);
    await evaluate("window.electronAPI.stopUDPServer()");
    await until('!isServerRunning');
    assert.equal(await evaluate("document.getElementById('quick-stop').hidden"), false);
    const inspector = net.createConnection(devicePort, host);
    await once(inspector, 'connect');
    await until("textOf('tcp-connections').includes('已连接 1')");
    inspector.end();
    await until("textOf('tcp-connections').includes('等待客户端')");
    await evaluate("clickId('trial-mode'); clickId('trial-local'); clickId('execute')");
    await until("textOf('trial-state').includes('TCP') && textOf('trial-summary').includes('4 通过')");
    await until("logRows.innerText.includes('TCP 接收帧')");
    await evaluate("clickId('trial-export')");
    await until("textOf('studio-status').includes('已导出 TCP 实测报告')");
    const tcpReport = JSON.parse(fs.readFileSync(filePath));
    assert.equal(tcpReport.protocol, 'TCP');
    assert.equal(tcpReport.port, devicePort);
    assert.equal(tcpReport.stats.passed, 4);
    await evaluate("clickId('reply-mode')");
    await until("textOf('state-values').includes('电源 = 01')");
    await evaluate("clickId('studio-close'); clickId('quick-stop')");
    await until("document.getElementById('quick-stop').hidden");
    probe.listen(devicePort, host);
    await once(probe, 'listening');
    probe.close();
    udp.close();
    tcp.close();
    await require('./electron-ui').testEditor(win);
    win.close();
}

const fail = err => {
    console.error(err);
    app.exit(1);
};
setTimeout(() => fail('Electron 测试超时'), 50000).unref();
app.once('browser-window-created', (_, win) => {
    win.webContents.once('did-finish-load', () => testWindow(win).then(() => {
        console.log('UDP / TCP 回环、定时轮数、日志暂停、筛选、解码、导出、清空、协议组帧、UDP / TCP 自动应答与实测、设备状态、工程量、枚举、状态位、离线联调、报告导出、流程双向交互、离线对练与动态推送通过');
        app.exit(0);
    }).catch(fail));
});
app.on('quit', () => fs.rmSync(profile, { recursive: true, force: true }));
require('./main');
