// 离线和实测共享请求文本。只有明确点击实测并确认后，才把完整序列交给主进程。
window.createTrialPanel = ({ api, action, status, log, recordLog, target, chosen }) => {
    const $ = id => document.getElementById(id);
    const P = window.Protocol;
    const scenario = $('scenario');
    const profiles = $('generate-profile');
    const fields = $('generate-field');
    const results = $('trial-results');
    const state = $('trial-state');
    let running = false;
    let report = null;
    let total = 0;

    const check = $('generate-check');
    const raw = $('generate-raw');
    const expectedField = () => chosen()[profiles.selectedIndex]?.response?.find(f => f.name === check.value);
    function mountExpected() {
        const f = expectedField();
        if (!f) return;
        window.FieldEditor.mount($('generate-typed'), f.view, f.size, raw.value, '预期' + f.name, wire => {
            raw.value = wire;
        });
    }
    raw.oninput = mountExpected;
    check.onchange = () => {
        const f = expectedField();
        $('generate-expected').hidden = !f;
        raw.value = f?.value ?? '';
        mountExpected();
    };

    function updateFields() {
        const profile = chosen()[profiles.selectedIndex];
        check.closest('label').hidden = profile?.response === null;
        check.replaceChildren(new window.Option('不指定数据项', ''));
        for (const f of profile?.response || []) {
            if (f.kind === 'data') check.add(new window.Option(f.name, f.name));
        }
        check.onchange();
        fields.replaceChildren(new window.Option('不递增', ''));
        for (const f of profile?.request || []) {
            if (f.kind !== 'data' || f.size > 8) continue;
            const copied = profile.response?.some(r => r.kind === 'copy' && r.source === f.name);
            fields.add(new window.Option(f.name + (copied ? ' · 回填' : ''), f.name));
        }
        $('generate-order').disabled = true;
        $('generate-append').disabled = !profile;
    }
    profiles.onchange = updateFields;
    fields.onchange = () => { $('generate-order').disabled = !fields.value; };
    function refreshGenerator() {
        const previous = profiles.value;
        profiles.replaceChildren(...chosen().map(p => new window.Option(p.name, p.name)));
        if ([...profiles.options].some(o => o.value === previous)) profiles.value = previous;
        updateFields();
    }
    action('generate-toggle', () => {
        const panel = $('generate-panel');
        panel.hidden = !panel.hidden;
        $('generate-toggle').setAttribute('aria-expanded', String(!panel.hidden));
        if (!panel.hidden && !profiles.length) status('请先勾选已保存的规则', true);
    });
    action('generate-append', () => {
        const profile = chosen()[profiles.selectedIndex];
        if (!profile) throw new Error('请先勾选模板');
        const lines = P.generateRequests(profile, Number($('generate-count').value), fields.value, $('generate-order').value);
        const f = expectedField();
        let suffix = '';
        if (f) {
            const bytes = P.parse(raw.value);
            if (bytes.length !== f.size) throw new Error(f.name + ' 预期需要 ' + f.size + ' 字节');
            suffix = ' => ' + JSON.stringify({ [f.name]: P.hex(bytes) });
        }
        const text = [scenario.value.trimEnd(), ...lines.map(line => line + suffix)].filter(Boolean).join('\n');
        if (text.split('\n').filter(s => s.trim()).length > 200) throw new Error('追加后超过 200 条，原序列已保留');
        scenario.value = text;
        scenario.oninput();
        scenario.scrollTop = scenario.scrollHeight;
        status('已追加 ' + lines.length + ' 条请求，未发包。');
    });

    const labels = {
        unchecked: '未断言', passed: '通过', matched: '字段通过', validated: '验帧', mismatch: '不符', invalid: '无效帧',
        timeout: '超时', cancelled: '中止', error: '错误', sent: '已发送', request: '请求有效'
    };
    function resultNode(row) {
        const el = document.createElement('div');
        el.className = 'case-row';
        if (row.error || row.ignored) el.classList.add('anomaly');
        const badge = document.createElement('strong');
        badge.textContent = labels[row.status];
        badge.className = row.error ? 'failed' : ['sent', 'request', 'validated'].includes(row.status) ? 'validated'
            : row.status === 'unchecked' ? 'unchecked' : 'passed';
        const title = document.createElement('span');
        title.textContent = row.index + ' · ' + row.name + (row.elapsedMs === undefined ? '' : '\n' + row.elapsedMs + ' ms');
        const body = document.createElement('code');
        body.textContent = [
            row.error, row.summary, '请求 ' + row.request, row.actual && '响应 ' + row.actual,
            row.partial && '未完整接收 ' + row.partial,
            row.expectedFields && '核对 ' + JSON.stringify(row.expectedFields),
            row.status === 'mismatch' && row.expected && '预期 ' + row.expected,
            row.ignored && `忽略 ${row.ignored} 帧 · 首帧 ${row.firstRejected.error}`,
            row.ignored && '首帧 HEX ' + row.firstRejected.rawHex
        ].filter(Boolean).join('\n');
        el.append(badge, title, body);
        return el;
    }

    api?.onTrialProgress(({ index, name, row, packet, requestOnly }) => {
        if (packet) return recordLog(packet);
        if (!running) return;
        if (row) {
            results.append(resultNode(row));
            state.textContent = `已执行 ${row.index} / ${total} · ${labels[row.status]}`;
        }
        else state.textContent = (requestOnly ? '正在发送' : '等待响应') + ` · ${index} / ${total} · ${name}`;
    });

    function renderReport(data) {
        report = data;
        const rows = data.results;
        const { passed, matched, validated, sent, failed, cancelled, timeouts, ignored, meanMs } = data.stats;
        const counts = [];
        if (sent) counts.push(sent + ' 已发送（无需响应）');
        if (passed || !sent) counts.push(passed + ' 通过');
        if (matched) counts.push(matched + ' 字段通过');
        if (validated || !sent) counts.push(validated + ' 验帧');
        counts.push(failed + ' 失败' + (timeouts ? '（含 ' + timeouts + ' 超时）' : ''));
        if (cancelled) counts.push('1 中止');
        if (data.skipped) counts.push(data.skipped + ' 未执行');
        if (ignored) counts.push('忽略 ' + ignored + ' 帧');
        if (meanMs !== null) counts.push('平均响应 ' + meanMs.toFixed(2) + ' ms');
        const end = { completed: '已执行完毕', failed: '失败后停止', cancelled: '已停止', error: '通信错误' }[data.reason];
        state.textContent = '上次实测 · ' + data.protocol + ' ' + data.ip + ':' + data.port + ' · ' + new Date(data.startedAt).toLocaleTimeString('zh-CN') + ' · ' + end;
        if (data.error) state.textContent += ' · ' + data.error;
        state.className = failed || cancelled || data.error ? 'issue' : 'success';
        $('trial-filter').hidden = !rows.some(r => r.error || r.ignored);
        $('trial-summary').textContent = counts.join('  ·  ');
        // 增量结果已渲染，只补齐尚未到达的进度事件。
        if (results.childElementCount < rows.length) results.append(...rows.slice(results.childElementCount).map(resultNode));
        const firstIssue = results.querySelector('.anomaly');
        if (firstIssue && $('studio').open) firstIssue.scrollIntoView({ block: 'nearest' });
        log(state.textContent + ' · ' + counts.join(' · '), failed || data.error ? 'error' : 'info');
    }

    $('trial-errors').onchange = () => {
        results.classList.toggle('errors-only', $('trial-errors').checked);
        results.scrollTop = 0;
    };

    function setRunning(value) {
        running = value;
        $('flow-design').inert = value;
        $('scenario').disabled = value;
        for (const el of document.querySelectorAll('#studio header button:not(#studio-close), #trial-target input, #transport, #trial-target button:not(#trial-stop)')) el.disabled = value;
        $('execute').hidden = value;
        $('trial-stop').hidden = !value;
        $('trial-export').disabled = value || !report;
    }
    function setTarget(ip, dest) {
        $('trial-ip').value = ip;
        $('trial-port').value = dest;
    }
    function useMain() {
        const t = target();
        setTarget(t.ip, t.port);
    }
    let initialized = false;
    function open() {
        if (!initialized) useMain();
        initialized = true;
    }
    action('trial-main', () => {
        const wire = target().protocol.toUpperCase();
        if (wire === 'TCP' && $('advanced').checked) throw new Error('自定义步骤仅支持 UDP，请取消勾选后再使用 TCP 目标');
        $('transport').value = wire;
        $('transport').onchange();
        useMain();
        status('已填入主界面 ' + wire + ' 目标，请确认地址和端口');
    });
    function prepare() {
        $('flow-display').hidden = true;
        $('trial-panel').hidden = false;
        $('trial-errors').checked = false;
        results.classList.remove('errors-only');
        results.replaceChildren();
    }
    function offline(text) {
        const rows = P.runScenario(chosen(), text);
        const lines = text.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
        const data = rows.map((r, i) => ({
            ...r, index: i + 1, name: r.name || '请求', request: lines[i].split('=>')[0].trim(),
            expectedFields: r.criteria, status: r.error ? 'mismatch' : r.requestOnly ? 'request' : r.criteria ? 'matched' : r.checked ? 'passed' : 'unchecked'
        }));
        const failed = rows.filter(r => r.error).length;
        const passed = rows.filter(r => !r.error && r.checked).length;
        const requests = rows.filter(r => r.requestOnly).length;
        prepare();
        report = { protocol: 'offline', version: api?.version, startedAt: Date.now(), text, results: data };
        state.textContent = '本地验证 · 未发送网络数据';
        state.className = failed ? 'issue' : 'success';
        $('trial-export').disabled = false;
        $('trial-filter').hidden = !failed;
        const unchecked = rows.length - passed - failed - requests;
        const counts = [];
        if (requests) counts.push(requests + ' 请求有效（无需响应）');
        if (passed || !requests) counts.push(passed + ' 通过');
        counts.push(failed + ' 失败');
        if (unchecked || !requests) counts.push(unchecked + ' 未断言');
        $('trial-summary').textContent = counts.join(' · ');
        results.append(...data.map(resultNode));
        status('本地验证已完成，未影响正在运行的模拟设备');
    }
    async function run(text) {
        if (running || !$('studio').open) return;
        const config = {
            protocol: $('transport').value,
            profiles: chosen(), text, ip: $('trial-ip').value.trim(), port: Number($('trial-port').value),
            timeout: Number($('trial-timeout').value), interval: $('trial-interval').valueAsNumber,
            stopOnFailure: $('trial-halt').checked
        };
        const plan = P.planTrial(config.profiles, config.text);
        total = plan.length;
        const exact = plan.filter(step => step.expected).length;
        const partial = plan.filter(step => step.checks).length;
        P.validateTrialOptions(config);
        const dest = config.ip + ':' + config.port;
        const names = [...new Set(plan.map(step => step.name))].join('、');
        const oneWay = plan.filter(step => !step.response).length;
        const unlinked = plan.some(step => step.response && !step.response.fields.some(f => f.kind === 'copy'));
        const hint = unlinked ? '\n部分响应未回填请求字段，请注意同类迟到包。' : '';
        const summary = [];
        if (oneWay) summary.push('只发不等响应 ' + oneWay + ' 条');
        if (oneWay < total) summary.push(`整帧比对 ${exact} 条，字段比对 ${partial} 条，仅验帧 ${total - exact - partial - oneWay} 条`);
        if (!await window.confirmAction(`向 ${dest} 发送 ${total} 条 ${config.protocol} 请求？\n${names}\n${summary.join('，')}。${hint}\n控制指令可能改变设备状态，已发出的请求无法撤回。`)) return;
        prepare();
        setRunning(true);
        status('正在实测，关闭模拟台会停止后续请求。');
        $('trial-filter').hidden = true;
        state.className = '';
        state.textContent = '正在连接 ' + dest;
        $('trial-summary').textContent = '';
        report = null;
        try {
            const data = await api.runTrial(config);
            renderReport(data);
            if (data.error || data.stats.failed) status(data.error || '存在失败项，请查看步骤详情或导出报告。', true);
            else if (data.reason === 'cancelled') status('已停止下发，已发出的请求无法撤回。');
            else if (oneWay) status('仅请求项的「已发送」表示本机完成写入，设备是否执行请另行查询。');
            else status('通过表示整帧一致，字段通过仅核对指定数据项。所有合格响应均检查帧结构、回填字段和校验。');
        } catch (err) {
            state.textContent = '实测未完成';
            throw err;
        } finally {
            setRunning(false);
        }
    }
    async function stop() {
        if (running) await api.stopTrial();
    }
    action('trial-stop', stop);
    $('studio').addEventListener('close', () => stop().catch(err => log(err.message, 'error')));
    action('trial-export', async () => {
        if (!report || running) return;
        const result = await api.exportTrial(JSON.stringify(report, null, 2));
        if (result.canceled) return;
        if (!result.success) throw new Error(result.error);
        status(report.protocol === 'offline' ? '已导出本地验证报告' : '已导出 ' + report.protocol + ' 实测报告');
    });
    refreshGenerator();
    return { open, refreshGenerator, offline, run, setTarget, running: () => running };
};
