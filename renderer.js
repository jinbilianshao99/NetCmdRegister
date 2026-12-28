// renderer.js
/**
 * 渲染进程主脚本 - 用户界面交互逻辑
 * * @file 渲染进程主脚本
 * @module renderer
 * @author jinbilianshao
 * @license MIT
 */

// --- 全局变量 ---
let commands = [];
let isServerRunning = false;
let schedule = null;

// --- DOM 元素 ---
const commandNameInput = document.getElementById('command-name');
const commandPayloadTextarea = document.getElementById('command-payload');
const addCommandBtn = document.getElementById('add-command-btn');
const registeredCommandsList = document.getElementById('registered-commands-list');
const selectAllCheckbox = document.getElementById('select-all-checkbox');
const importCommandsBtn = document.getElementById('import-commands-btn');
const exportCommandsBtn = document.getElementById('export-commands-btn');
const destIpInput = document.getElementById('dest-ip');
const destPortInput = document.getElementById('dest-port');
const protocolSelect = document.getElementById('protocol-select');
const sendSelectedBtn = document.getElementById('send-selected-btn');
const commandSearchInput = document.getElementById('command-search-input');
const decodeSelect = document.getElementById('decode-select');
const localPortInput = document.getElementById('local-port');
const udpStatusPill = document.getElementById('udp-status-pill');
const udpStatusIndicator = document.getElementById('udp-status-indicator');
const udpStatusText = document.getElementById('udp-status-text');
const toggleUdpBtn = document.getElementById('toggle-udp-btn');
const logContainer = document.getElementById('log-container');
const clearLogBtn = document.getElementById('clear-log-btn');
const logEmptyState = document.getElementById('log-empty-state');
const roundInput = document.getElementById('round-input');
const sendIntervalInput = document.getElementById('send-interval-input');
const toggleScheduledSendBtn = document.getElementById('toggle-scheduled-send-btn');
const scheduledSendBtnText = document.getElementById('scheduled-send-btn-text');
const playIcon = toggleScheduledSendBtn.querySelector('.play-icon');
const stopIcon = toggleScheduledSendBtn.querySelector('.stop-icon');
const intervalWarning = document.getElementById('interval-warning');
const tabListBtn = document.getElementById('tab-list-btn');
const tabAddBtn = document.getElementById('tab-add-btn');
const tabPanelList = document.getElementById('tab-panel-list');
const tabPanelAdd = document.getElementById('tab-panel-add');
const deleteSelectedBtn = document.getElementById('delete-selected-btn');
const commandCountBadge = document.getElementById('command-count');
const payloadHint = document.getElementById('payload-hint');
const themeToggleBtn = document.getElementById('theme-toggle');

// --- 工具函数 ---
const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

// 纯函数工具从 utils.js 引入（window.NetCmdUtils，由 index.html 先加载）
// 注意：utils.js 在全局作用域用 function 声明了同名函数，这里不能再用 const 解构，否则重复声明报 SyntaxError
const NCU = window.NetCmdUtils;

/**
 * 根据当前选中的协议发送命令（UDP 或 TCP）
 * @param {{ip: string, port: number, payload: string}} command
 * @param {string} name
 * @returns {Promise<void>}
 */
const sendCommand = async (command, name) => {
    if (!window.electronAPI) {
        return Promise.reject(new Error('当前环境无 Electron 桥接，无法发送命令。'));
    }
    const proto = protocolSelect ? protocolSelect.value : 'udp';
    const { time } = proto === 'tcp'
        ? await window.electronAPI.sendTCPCommand(command)
        : await window.electronAPI.sendUDPCommand(command);
    recordLog({
        time, type: 'sent', protocol: proto.toUpperCase(),
        address: `${command.ip}:${command.port}`, name,
        rawHex: command.payload.replace(/\s/g, '').toLowerCase()
    });
};

// parseCfgCommands 已移至 utils.js（window.NetCmdUtils.parseCfgCommands）

// --- 日志处理 ---
const logs = new NCU.LogBuffer();
const logFilter = document.getElementById('log-filter');
const logStats = document.getElementById('log-stats');
const logStatus = document.getElementById('log-status');
const pauseLog = document.getElementById('pause-log');
const exportLog = document.getElementById('export-log');
const logRows = document.createElement('div');
logContainer.appendChild(logRows);
let frozen = null;
let rendered = 0;
let framePending = false;

const pad2 = n => (n < 10 ? '0' + n : '' + n);
const pad3 = n => (n < 10 ? '00' + n : n < 100 ? '0' + n : '' + n);
const formatTime = (time) => {
    const d = new Date(time);
    return pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds()) + '.' + pad3(d.getMilliseconds());
};

const matchesFilter = row => !logFilter.value || row.type === logFilter.value;

const createLogNode = row => {
    const node = document.createElement('div');
    node.dataset.id = row.id;
    node.className = 'log-' + row.type;
    const stamp = document.createElement('span');
    stamp.textContent = formatTime(row.time) + ' ';
    node.appendChild(stamp);
    if (row.rawHex === undefined) {
        node.append(row.message);
    } else {
        const rx = row.type === 'recv';
        const direction = rx ? (row.protocol === 'TCP' ? '接收块' : '接收') : '发送';
        const port = rx && row.localPort ? ` → 本地:${row.localPort}` : '';
        const text = NCU.decodeHex(row.rawHex, rx ? decodeSelect.value : 'hex');
        const label = rx ? '' : row.name + ' · ';
        node.append(`${row.protocol} ${direction} · ${row.rawHex.length / 2} B\n${row.address}${port}\n${label}${text}`);
    }
    return node;
};

const refreshLog = (reset = false) => {
    if (reset) {
        logRows.replaceChildren();
        rendered = 0;
    }
    const first = logs.total - logs.capacity;
    while (!frozen && logRows.firstChild && Number(logRows.firstChild.dataset.id) < first) {
        logRows.firstChild.remove();
    }
    const fragment = document.createDocumentFragment();
    for (const row of frozen?.rows || logs.since(rendered)) {
        if (matchesFilter(row)) fragment.appendChild(createLogNode(row));
    }
    rendered = logs.total;
    logRows.appendChild(fragment);
    const count = logRows.childElementCount;
    logEmptyState.hidden = count > 0;
    logEmptyState.textContent = logFilter.value ? '暂无匹配日志' : '日志为空';
    exportLog.disabled = !count || !window.electronAPI;
    const stats = frozen || logs;
    logStats.textContent = `${frozen ? '已暂停 · ' : ''}显示 ${count} 条 · 发 ${stats.sentBytes} B · 收 ${stats.recvBytes} B`;
    logContainer.scrollTop = logContainer.scrollHeight;
};

const recordLog = entry => {
    logs.append(entry);
    if (entry.type === 'error' && (frozen || !matchesFilter(entry))) {
        logStatus.textContent = entry.message;
    }
    if (framePending || frozen) return;
    framePending = true;
    window.requestAnimationFrame(() => {
        framePending = false;
        if (!frozen && rendered !== logs.total) refreshLog();
    });
};

const addLog = (message, type = 'info') => recordLog({ time: Date.now(), type, message });
const logHint = '保留最近 800 条 · 暂停仅冻结显示，收发继续';
const resetLog = () => {
    logs.clear();
    frozen = null;
    pauseLog.textContent = '暂停显示';
    pauseLog.setAttribute('aria-pressed', 'false');
    logStatus.textContent = logHint;
    refreshLog(true);
};

pauseLog.addEventListener('click', () => {
    frozen = frozen ? null : { rows: logs.since(), sentBytes: logs.sentBytes, recvBytes: logs.recvBytes };
    pauseLog.textContent = frozen ? '恢复显示' : '暂停显示';
    pauseLog.setAttribute('aria-pressed', String(!!frozen));
    refreshLog(true);
});
logFilter.addEventListener('change', () => refreshLog(true));
decodeSelect.addEventListener('change', () => refreshLog(true));
clearLogBtn.addEventListener('click', resetLog);
exportLog.addEventListener('click', async () => {
    const rows = (frozen?.rows || logs.since()).filter(matchesFilter);
    if (!rows.length) return;
    try {
        const result = await window.electronAPI.exportLog(JSON.stringify(rows, null, 2));
        if (result.canceled) return;
        logStatus.textContent = result.success ? `已导出 ${rows.length} 条日志（时间为 Unix 毫秒）` : `导出失败：${result.error}`;
    } catch (err) {
        logStatus.textContent = `导出失败：${err.message}`;
    }
});
resetLog();

// --- 命令列表渲染 ---
const renderRegisteredCommands = () => {
    if (commandCountBadge) commandCountBadge.textContent = String(commands.length);
    const keyword = commandSearchInput ? commandSearchInput.value.trim().toLowerCase() : '';
    const filtered = [];
    for (let i = 0; i < commands.length; i++) {
        const cmd = commands[i];
        if (!keyword || cmd.name.toLowerCase().includes(keyword) || cmd.payload.toLowerCase().includes(keyword)) {
            filtered.push({ cmd, index: i });
        }
    }
    if (commands.length === 0) {
        registeredCommandsList.innerHTML = `<li class="cmd-empty">暂无命令，请在「添加 / 编辑」页签中新增。</li>`;
    } else if (filtered.length === 0) {
        registeredCommandsList.innerHTML = `<li class="cmd-empty">没有匹配 "${NCU.escapeHtml(keyword)}" 的命令。</li>`;
    } else {
        const fragment = document.createDocumentFragment();
        for (const { cmd, index } of filtered) {
            const li = document.createElement('li');
            li.className = 'cmd-item';
            const safeName = NCU.escapeHtml(cmd.name);
            const safePayload = NCU.escapeHtml(cmd.payload);
            li.innerHTML = `
                <div class="cmd-item-main">
                    <input type="checkbox" class="checkbox-input command-checkbox" data-index="${index}">
                    <div class="cmd-item-info">
                        <span class="cmd-item-name">${safeName}</span>
                        <p class="cmd-item-payload">${safePayload}</p>
                    </div>
                </div>
                <div class="cmd-item-actions">
                    <button class="send-btn" data-index="${index}">发送</button>
                    <button class="edit-btn" title="编辑" aria-label="编辑 ${safeName}" data-index="${index}">
                        <svg viewBox="0 0 20 20" fill="currentColor" aria-hidden="true"><path d="M17.414 2.586a2 2 0 00-2.828 0L7 10.172V13h2.828l7.586-7.586a2 2 0 000-2.828z" /><path fill-rule="evenodd" d="M2 6a2 2 0 012-2h4a1 1 0 010 2H4v10h10v-4a1 1 0 112 0v4a2 2 0 01-2 2H4a2 2 0 01-2-2V6z" clip-rule="evenodd" /></svg>
                    </button>
                    <button class="delete-btn" title="删除" aria-label="删除 ${safeName}" data-index="${index}">
                        <svg viewBox="0 0 20 20" fill="currentColor" aria-hidden="true"><path fill-rule="evenodd" d="M9 2a1 1 0 00-.894.553L7.382 4H4a1 1 0 000 2v10a2 2 0 002 2h8a2 2 0 002-2V6a1 1 0 100-2h-3.382l-.724-1.447A1 1 0 0011 2H9zM7 8a1 1 0 012 0v6a1 1 0 11-2 0V8zm5-1a1 1 0 00-1 1v6a1 1 0 102 0V8a1 1 0 00-1-1z" clip-rule="evenodd" /></svg>
                    </button>
                </div>`;
            fragment.appendChild(li);
        }
        registeredCommandsList.replaceChildren(fragment);
    }
    updateSelectAllCheckboxState();
};

// --- 全选状态更新 ---
const updateSelectAllCheckboxState = () => {
    const allCheckboxes = document.querySelectorAll('.command-checkbox');
    const checkedCount = document.querySelectorAll('.command-checkbox:checked').length;
    if (allCheckboxes.length === 0) {
        selectAllCheckbox.checked = false;
        selectAllCheckbox.indeterminate = false;
        return;
    }
    selectAllCheckbox.checked = checkedCount === allCheckboxes.length;
    selectAllCheckbox.indeterminate = checkedCount > 0 && checkedCount < allCheckboxes.length;
};

// --- 本地存储 ---
const saveCommands = () => {
    try {
        localStorage.setItem('netCmdRegisterCommands', JSON.stringify(commands));
    } catch (e) {
        addLog(`保存命令失败：${e.message}`, 'error');
    }
};

const loadCommands = () => {
    try {
        const stored = localStorage.getItem('netCmdRegisterCommands');
        commands = stored ? JSON.parse(stored) : [];
    } catch {
        commands = [];
    }
    renderRegisteredCommands();
};

// --- UI 更新 ---
const updateServerStatusUI = (running, port = null) => {
    isServerRunning = running;
    localPortInput.disabled = running;
    if (running) localPortInput.value = port;
    const btnSpan = toggleUdpBtn.querySelector('span');
    if (udpStatusPill) udpStatusPill.classList.toggle('is-running', running);
    udpStatusIndicator.classList.toggle('is-running', running);
    udpStatusText.textContent = running ? `运行中 (端口: ${port})` : '服务已停止';
    btnSpan.textContent = running ? '停止服务' : '启动服务';
    toggleUdpBtn.classList.toggle('btn-danger', running);
    toggleUdpBtn.classList.toggle('btn-success', !running);
};

// --- TAB 切换 ---
const switchTab = (tabName) => {
    if (tabName === 'add') {
        tabPanelAdd.classList.remove('hidden');
        tabPanelList.classList.add('hidden');
        tabAddBtn.classList.add('active');
        tabListBtn.classList.remove('active');
    } else {
        tabPanelAdd.classList.add('hidden');
        tabPanelList.classList.remove('hidden');
        tabAddBtn.classList.remove('active');
        tabListBtn.classList.add('active');
    }
};

// --- 事件处理 ---
// 添加命令
const handleAddCommand = () => {
    const name = commandNameInput.value.trim();
    const payload = commandPayloadTextarea.value.trim();
    if (!name || !payload) {
        addLog('命令名称和内容不能为空！', 'error');
        return;
    }
    if (!NCU.isValidHexPayload(payload)) {
        addLog('命令内容应为完整的十六进制字节，例如 01 03 FF。', 'error');
        return;
    }
    const idx = commands.findIndex(cmd => cmd.name === name);
    if (idx !== -1) {
        commands[idx] = { name, payload };
        addLog(`命令 "${name}" 已更新。`);
    } else {
        commands.push({ name, payload });
        addLog(`命令 "${name}" 已添加。`);
    }
    commandNameInput.value = '';
    commandPayloadTextarea.value = '';
    addCommandBtn.querySelector('span').textContent = '添加/更新命令';
    updatePayloadHint();
    saveCommands();
    renderRegisteredCommands();
    selectAllCheckbox.checked = false;
    switchTab('list');
};

// 发送所选
const handleSendSelectedCommands = async () => {
    const checked = document.querySelectorAll('.command-checkbox:checked');
    if (checked.length === 0) {
        addLog('没有选中任何命令，无法发送。', 'error');
        return;
    }
    const destIp = destIpInput.value.trim();
    const destPort = Number(destPortInput.value);
    if (!destIp || !Number.isInteger(destPort) || destPort < 1 || destPort > 65535) {
        addLog('请填写有效的目标IP和端口！', 'error');
        return;
    }
    const cmds = Array.from(checked)
        .map(cb => commands[parseInt(cb.dataset.index, 10)])
        .filter(Boolean);
    const results = await Promise.all(cmds.map(cmd =>
        sendCommand({ ip: destIp, port: destPort, payload: cmd.payload }, cmd.name)
            .then(() => ({ cmd, ok: true }))
            .catch(err => ({ cmd, ok: false, err }))
    ));
    let okCount = 0;
    for (const { cmd, ok, err } of results) {
        if (ok) {
            okCount++;
        } else {
            addLog(`发送失败: "${cmd.name}" ${err.message}`, 'error');
        }
    }
    addLog(`批量发送完成: 成功 ${okCount}/${cmds.length} 条。`);
};

// 列表操作（编辑/删除/发送）
const handleRegisteredListActions = (e) => {
    const target = e.target.closest('button, input');
    if (!target) return;
    const idx = parseInt(target.dataset.index, 10);
    if (target.classList.contains('delete-btn')) {
        const name = commands[idx].name;
        commands.splice(idx, 1);
        addLog(`命令 "${name}" 已删除。`);
        saveCommands();
        renderRegisteredCommands();
    } else if (target.classList.contains('edit-btn')) {
        const cmd = commands[idx];
        commandNameInput.value = cmd.name;
        commandPayloadTextarea.value = cmd.payload;
        addCommandBtn.querySelector('span').textContent = `更新 "${cmd.name}"`;
        updatePayloadHint();
        switchTab('add');
    } else if (target.classList.contains('send-btn')) {
        const cmd = commands[idx];
        const destIp = destIpInput.value.trim();
        const destPort = Number(destPortInput.value);
        if (!destIp || !Number.isInteger(destPort) || destPort < 1 || destPort > 65535) {
            addLog('请填写有效的目标IP和端口！', 'error');
            return;
        }
        sendCommand({ ip: destIp, port: destPort, payload: cmd.payload }, cmd.name)
            .catch(err => addLog(`发送失败: "${cmd.name}" ${err.message}`, 'error'));
    } else if (target.classList.contains('command-checkbox')) {
        updateSelectAllCheckboxState();
    }
};

// UDP 服务
const handleToggleUdpService = async () => {
    if (!window.electronAPI) {
        addLog('当前环境无 Electron 桥接，无法启停服务。', 'error');
        return;
    }
    const localPort = Number(localPortInput.value);
    if (!Number.isInteger(localPort) || localPort < 1 || localPort > 65535) {
        addLog('本地监听端口无效！', 'error');
        return;
    }
    if (isServerRunning) {
        await window.electronAPI.stopUDPServer();
    } else {
        await window.electronAPI.startUDPServer(localPort);
    }
};

// 全选
const handleSelectAll = () => {
    const isChecked = selectAllCheckbox.checked;
    document.querySelectorAll('.command-checkbox').forEach(cb => cb.checked = isChecked);
    updateSelectAllCheckboxState();
};

// 导入命令
const handleImportCommands = async () => {
    if (!window.electronAPI) return addLog('当前环境无 Electron 桥接，无法导入。', 'error');
    const result = await window.electronAPI.importCommands();
    if (!result || !result.success) return;
    try {
        const rawImported = result.filePath.toLowerCase().endsWith('.json')
            ? JSON.parse(result.data)
            : NCU.parseCfgCommands(result.data);
        if (!Array.isArray(rawImported)) {
            addLog('导入失败: 文件内容不是有效的命令数组。', 'error');
            return;
        }
        const imported = NCU.normalizeCommands(rawImported);
        if (imported.length === 0) {
            addLog('导入失败: 没有解析到任何合法命令（检查字段与十六进制格式）。', 'error');
            return;
        }
        const skipped = rawImported.length - imported.length;

        // 询问合并还是覆盖（当前已有命令时）
        let mode = 'overwrite';
        if (commands.length > 0) {
            mode = confirm('已有命令。点击「确定」按名称合并，点击「取消」可选择覆盖或退出。')
                ? 'merge'
                : 'overwrite';
            if (mode === 'overwrite' && !confirm('覆盖全部已有命令？此操作无法撤销。')) return;
        }

        if (mode === 'merge') {
            const nameSet = new Set(commands.map(c => c.name));
            let mergedCount = 0;
            for (const cmd of imported) {
                if (!nameSet.has(cmd.name)) {
                    commands.push(cmd);
                    nameSet.add(cmd.name);
                    mergedCount++;
                }
            }
            addLog(`合并导入完成: 新增 ${mergedCount} 条，跳过重名 ${imported.length - mergedCount} 条${skipped ? `，忽略非法 ${skipped} 条` : ''}。`);
        } else {
            commands = imported;
            addLog(`覆盖导入完成: 共 ${commands.length} 条命令${skipped ? `，忽略非法 ${skipped} 条` : ''}。`);
        }
        saveCommands();
        renderRegisteredCommands();
    } catch (err) {
        addLog(`导入失败: ${err.message}`, 'error');
    }
};

// 导出命令
const handleExportCommands = async () => {
    if (!window.electronAPI) return addLog('当前环境无 Electron 桥接，无法导出。', 'error');
    if (commands.length === 0) return addLog('没有可导出的命令。', 'error');
    const result = await window.electronAPI.exportCommands(JSON.stringify(commands, null, 2));
    if (result.success) addLog('命令已成功导出。');
};

// --- 定时发送 ---
// 每轮重新读取选择，轮内使用快照。旧任务在异步返回后不能继续发送或停止新任务。
const stopSchedule = (reason) => {
    const run = schedule;
    schedule = null;
    window.clearTimeout(run.timer);
    updateScheduledSendUI();
    const pending = run.inFlight ? ' 另有 1 条已提交，结果待返回。' : '';
    addLog(`${reason} 已完成 ${run.round} 轮，发送成功 ${run.ok} 条，失败 ${run.failed} 条。${pending}`);
};

const runRound = async (run) => {
    if (schedule !== run) return;
    const selected = Array.from(document.querySelectorAll('.command-checkbox:checked'),
        cb => commands[Number(cb.dataset.index)]);
    if (!selected.length) return stopSchedule('没有选中命令，定时发送已停止。');

    const start = window.performance.now();
    for (const [i, cmd] of selected.entries()) {
        if (i > 0) await sleep(50);
        if (schedule !== run) return;
        run.inFlight = true;
        try {
            await sendCommand({ ip: run.ip, port: run.port, payload: cmd.payload }, cmd.name);
            run.ok++;
        } catch (err) {
            run.failed++;
            addLog(`定时发送 "${cmd.name}" 失败：${err.message}`, 'error');
        }
        run.inFlight = false;
        if (schedule !== run) return;
    }
    run.round++;
    if (run.round === run.limit) return stopSchedule('定时发送完成。');
    scheduledSendBtnText.textContent = `停止定时 (${run.round}/${run.limit || '∞'})`;
    const wait = Math.max(0, run.interval - (window.performance.now() - start));
    run.timer = setTimeout(() => runRound(run), wait);
};

const handleToggleScheduledSend = () => {
    if (schedule) return stopSchedule('定时发送已停止。');
    const interval = Number(sendIntervalInput.value);
    const limit = Number(roundInput.value);
    const ip = destIpInput.value.trim();
    const port = Number(destPortInput.value);
    if (!ip || !Number.isInteger(port) || port < 1 || port > 65535) {
        return addLog('请填写有效的目标 IP 和端口！', 'error');
    }
    if (!Number.isInteger(interval) || interval < 1 || interval > 2147483647) {
        return addLog('发送间隔无效！', 'error');
    }
    if (!roundInput.value || !Number.isSafeInteger(limit) || limit < 0) {
        return addLog('请输入非负整数轮数，0 表示不限。', 'error');
    }
    if (!document.querySelector('.command-checkbox:checked')) {
        return addLog('请至少选择一个命令！', 'error');
    }
    schedule = { interval, limit, ip, port, round: 0, ok: 0, failed: 0 };
    updateScheduledSendUI();
    addLog(`定时发送启动，间隔 ${interval} ms，${limit || '不限'} 轮。`);
    runRound(schedule);
};

// UI 更新定时状态
const updateScheduledSendUI = () => {
    const running = Boolean(schedule);
    for (const field of [sendSelectedBtn, sendIntervalInput, roundInput, destIpInput, destPortInput, protocolSelect]) {
        field.disabled = running;
    }
    scheduledSendBtnText.textContent = running ? '停止定时' : '开始定时';
    toggleScheduledSendBtn.classList.toggle('btn-danger', running);
    toggleScheduledSendBtn.classList.toggle('btn-primary', !running);
    playIcon.classList.toggle('hidden', running);
    stopIcon.classList.toggle('hidden', !running);
};

// 发送间隔提示
const handleIntervalChange = (e) => {
    const val = parseInt(e.target.value, 10);
    intervalWarning.classList.toggle('hidden', isNaN(val) || val >= 20);
};

// 命令内容 HEX 实时校验提示
const updatePayloadHint = () => {
    if (!payloadHint) return;
    const raw = commandPayloadTextarea.value.trim();
    if (!raw) {
        payloadHint.textContent = '';
        payloadHint.classList.remove('is-valid', 'is-invalid');
        return;
    }
    const valid = NCU.isValidHexPayload(raw);
    payloadHint.classList.toggle('is-valid', valid);
    payloadHint.classList.toggle('is-invalid', !valid);
    payloadHint.textContent = valid
        ? `${raw.replace(/\s/g, '').length / 2} B · HEX 合法`
        : 'HEX 格式需为偶数位十六进制字节';
};

// 主题切换（浅色 / 深色）
const syncThemeIcons = (dark) => {
    if (!themeToggleBtn) return;
    themeToggleBtn.querySelector('.theme-icon-moon')?.classList.toggle('hidden', dark);
    themeToggleBtn.querySelector('.theme-icon-sun')?.classList.toggle('hidden', !dark);
    themeToggleBtn.setAttribute('aria-pressed', String(dark));
};

const applyTheme = (theme) => {
    const dark = theme === 'dark';
    if (dark) document.documentElement.dataset.theme = 'dark';
    else delete document.documentElement.dataset.theme;
    syncThemeIcons(dark);
    try {
        localStorage.setItem('netCmdTheme', dark ? 'dark' : 'light');
    } catch {
        // 忽略存储受限环境
    }
};

syncThemeIcons(document.documentElement.dataset.theme === 'dark');
themeToggleBtn?.addEventListener('click', () => {
    applyTheme(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark');
});

// --- 绑定事件 ---
addCommandBtn.addEventListener('click', handleAddCommand);
commandPayloadTextarea.addEventListener('input', updatePayloadHint);
registeredCommandsList.addEventListener('click', handleRegisteredListActions);
toggleUdpBtn.addEventListener('click', handleToggleUdpService);
selectAllCheckbox.addEventListener('click', handleSelectAll);
sendSelectedBtn.addEventListener('click', handleSendSelectedCommands);
importCommandsBtn.addEventListener('click', handleImportCommands);
exportCommandsBtn.addEventListener('click', handleExportCommands);
toggleScheduledSendBtn.addEventListener('click', handleToggleScheduledSend);
sendIntervalInput.addEventListener('input', handleIntervalChange);
commandSearchInput.addEventListener('input', renderRegisteredCommands);
tabListBtn.addEventListener('click', () => switchTab('list'));
tabAddBtn.addEventListener('click', () => {
    updatePayloadHint();
    switchTab('add');
});
deleteSelectedBtn.addEventListener('click', () => {
    const checked = document.querySelectorAll('.command-checkbox:checked');
    if (checked.length === 0) {
        addLog('没有选中任何命令，无法删除。', 'error');
        return;
    }

    if (!confirm(`确定要删除选中的 ${checked.length} 条命令吗？`)) return;

    const indexes = Array.from(checked).map(cb => parseInt(cb.dataset.index, 10)).sort((a,b) => b - a);
    indexes.forEach(idx => commands.splice(idx, 1));

    addLog(`已删除 ${indexes.length} 条命令。`);
    saveCommands();
    renderRegisteredCommands();
    selectAllCheckbox.checked = false;
});

// --- 主进程事件监听 ---
// 无 electronAPI 时（如纯浏览器调试）跳过监听，避免中断整个脚本
if (window.electronAPI) {
    window.electronAPI.onLogMessage((msg, type) => addLog(msg, type));
    window.electronAPI.onServerStatus((status) => updateServerStatusUI(status.running, status.port));
    window.electronAPI.onAutoReply(data => recordLog({ ...data, type: 'sent' }));
    window.electronAPI.onRecvMessage(data => recordLog({ ...data, type: 'recv' }));
} else {
    addLog('当前环境无 Electron 桥接（纯浏览器模式），网络功能不可用。', 'error');
}

// --- 初始化 ---
window.addEventListener('load', () => {
    loadCommands();
    switchTab('list');
});

// 协议工作台沿用主界面的目标地址、连接、发送日志与监听服务。
window.setupProtocolStudio({
    target: () => ({ ip: destIpInput.value.trim(), port: Number(destPortInput.value), protocol: protocolSelect.value }),
    port: () => isServerRunning ? Number(localPortInput.value) : null,
    latest: () => (frozen?.rows || logs.since()).findLast(row => row.type === 'recv'),
    register: (name, payload) => {
        if ((commandNameInput.value || commandPayloadTextarea.value) && !confirm('替换添加/编辑页中未保存的内容？')) {
            throw new Error('已保留原命令草稿');
        }
        commandNameInput.value = name;
        commandPayloadTextarea.value = payload;
        addCommandBtn.querySelector('span').textContent = '添加/更新命令';
        updatePayloadHint();
        switchTab('add');
        commandNameInput.focus();
    },
    recordLog,
    send: sendCommand,
    log: addLog
});
