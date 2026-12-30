// 一组模板、一个运行入口。简单请求走批量验证，只有需要跨帧状态时才展开步骤。
window.createFlowPanel = ({ api, action, status, log, port, chosen, library, install, example, devices, trial, isDirty }) => {
    const $ = id => document.getElementById(id);
    const F = window.FlowModel;
    const P = window.Protocol;
    const advanced = $('advanced');
    const local = $('flow-local');
    const transport = $('transport');
    const protocol = () => advanced.checked ? 'UDP' : transport.value;
    const localPorts = {};
    local.oninput = () => { localPorts[protocol()] = local.value; };
    transport.onchange = () => {
        local.value = localPorts[protocol()] ?? local.value;
        layout();
    };
    const partner = $('flow-partner');
    const trace = $('flow-trace');
    const scenario = $('scenario');
    const editor = window.createFlowSteps({ library, changed, status });
    let mode = 'offline';
    let steps = [];
    let modified = false;
    let other;
    let active;
    let pending = false;
    let early = [];
    function changed() {
        modified = true;
        $('flow-display').hidden = true;
        status('步骤已修改，可导出方案留存');
    }
    function show(id, visible) { $(id).hidden = !visible; }
    function layout() {
        const custom = advanced.checked;
        const offline = mode === 'offline';
        const listen = mode === 'reply';
        const tcp = protocol() === 'TCP';
        const mustStop = listen && active && (tcp || active.protocol === 'TCP');
        const batch = !custom && !listen;
        const fixed = !offline && !batch;
        const busy = active && !active.standalone;
        for (const key of ['offline', 'trial', 'reply']) $(key + '-mode').setAttribute('aria-pressed', String(mode === key));
        $('trial-mode').textContent = custom ? 'UDP 收发' : '下发命令';
        show('reply-mode', !custom);
        show('flow-design', !busy);
        show('trial-target', !busy);
        show('sequence-panel', batch);
        $('trial-target').classList.toggle('local-only', batch && offline);
        show('flow-steps', custom);
        show('partner-label', custom && offline);
        show('transport-label', !offline && !custom);
        show('bind-local', fixed);
        show('peer-ip', !offline);
        show('peer-port', !offline && !listen);
        show('trial-main', mode === 'trial');
        for (const id of ['trial-local', 'timeout-label', 'interval-label', 'halt-label']) show(id, batch && !offline);
        show('running-bar', !!active);
        show('live-state', !$('flow-panel').hidden && !!active?.hasState);
        const bound = tcp ? (active?.protocol === 'TCP' && active.localPort) : port();
        local.disabled = !!bound || trial.running();
        if (bound || !local.value) local.value = bound || $('local-port').value;
        $('execute').disabled = pending || !!mustStop || trial.running();
        $('execute').textContent = offline ? '开始验证' : listen ? (active && !mustStop ? '重启模拟' : '启动模拟') : custom ? '启动收发' : '确认下发';
        $('task-hint').textContent = offline ? (custom ? '仅在内存中交换报文。最多 15 秒或 200 帧。' : '本地检查请求，有响应帧时试算并核对响应。不会发送网络数据。')
            : mustStop ? '要更换模板或监听设置，请先停止当前模拟。停止 TCP 模拟会断开所有客户端。'
            : listen && tcp ? '仅接受指定 IPv4，按模板分帧。仅请求模板只接收，其余在原连接应答。停止模拟会关闭端口。'
            : listen ? '仅请求模板只接收，其余模板回包到请求来源端口。关闭模拟台后继续运行。'
            : custom ? '从本地监听端口收发。先接收时，对端端口填 0 可识别首个匹配来源。关闭模拟台后继续运行。'
            : tcp ? '每批共用一条 TCP 连接，仅请求项不等响应。超时或断线将停止后续下发。'
            : '使用临时 UDP 端口，按顺序发送，仅请求项不等响应。关闭模拟台会停止后续下发。';
    }
    function switchMode(next) {
        mode = next;
        layout();
        $('trial-panel').hidden = $('flow-display').hidden = true;
        if (mode === 'reply' && active?.hasState) return devices.refresh();
    }
    for (const key of ['offline','trial','reply']) action(key + '-mode', () => switchMode(key));
    action('trial-local', () => {
        const dest = protocol() === 'TCP' ? (active?.protocol === 'TCP' && active.localPort) : port();
        if (!dest) throw new Error('请先在「模拟设备」启动 ' + protocol() + ' 应答');
        if (active?.protocol === protocol() && active.peer !== '127.0.0.1') throw new Error('本机联调请将模拟设备允许的对端设为 127.0.0.1 后重新启动');
        trial.setTarget('127.0.0.1', dest);
        status('已填入本机 ' + protocol() + ' 端口。实测可能改写模拟设备状态。');
    });

    function templates() {
        const items = chosen();
        if (!items.length || items.length > 32) throw new Error('请勾选 1 至 32 个模板');
        return items;
    }
    function requests() {
        if (scenario.value.trim()) return scenario.value;
        const profiles = templates();
        if (profiles.length !== 1) throw new Error('请填写请求或点击「填入勾选的请求」核对发送顺序');
        return P.generateRequests(profiles[0], 1)[0];
    }
    action('use-selection', async () => {
        const text = templates().map(p => P.generateRequests(p, 1)[0]).join('\n');
        if (scenario.value.trim() && !await window.confirmAction('用勾选的模板初值替换当前请求序列？')) return;
        scenario.value = text;
        scenario.oninput();
    });
    function basic() {
        advanced.checked = false;
        switchMode('offline');
    }
    function edit(items, name, services = false) {
        steps = items;
        advanced.checked = true;
        $('flow-name').textContent = name;
        $('background').checked = services;
        editor.show(steps);
        modified = false;
    }
    advanced.onchange = async () => {
        try {
            if (advanced.checked) {
                const rebuild = mode !== 'reply' && (scenario.value.trim() || chosen().length === 1);
                const choice = rebuild && steps.length ? await window.confirmAction('用当前请求重新生成步骤？', {
                    title: '自定义步骤', ok: '重新生成', alternate: '沿用原步骤'
                }) : true;
                if (!choice) { advanced.checked = false; return; }
                if (rebuild && choice === true) {
                    const items = F.fromBatch(templates(), requests(), {
                        timeout: $('trial-timeout').valueAsNumber, interval: $('trial-interval').valueAsNumber, halt: $('trial-halt').checked
                    });
                    edit(items, '从请求序列生成');
                } else if (!steps.length) {
                    const profile = chosen()[0] || library()[0];
                    const passive = mode === 'reply';
                    const first = profile ? [F.step(profile.name, profile.response
                        ? (passive ? 'answer' : 'ask') : (passive ? 'receive' : 'send'))] : [];
                    if (first.length && mode === 'reply') first[0].timeout = 0;
                    edit(first, '自定义');
                } else editor.show(steps);
            }
            switchMode(mode === 'reply' ? 'trial' : mode);
        } catch (err) {
            advanced.checked = false;
            layout();
            status(err.message, true);
        }
    };
    $('background').onchange = changed;
    action('flow-add', () => {
        if (steps.length >= 200) throw new Error('最多 200 步');
        const profile = chosen()[0] || library()[0];
        if (!profile) throw new Error('请先保存协议模板或载入示例');
        steps.push(F.step(profile.name, profile.response ? 'ask' : 'send'));
        editor.show(steps, true);
        changed();
        $('flow-rows').lastElementChild.scrollIntoView({ block: 'nearest' });
    });

    function bundle() {
        const standalone = !advanced.checked;
        const services = standalone || $('background').checked ? templates().map(p => p.name) : [];
        const items = standalone ? [] : steps;
        if (!standalone && !items.length) throw new Error('请添加步骤，或取消勾选「自定义步骤」');
        const used = new Set([...services, ...items.map(s => s.template)]);
        const profiles = library().filter(p => used.has(p.name));
        const name = standalone ? profiles[0]?.name : $('flow-name').textContent;
        const flow = { ...F.create(name), services, steps: items, profiles };
        if (standalone && mode !== 'reply') flow.batch = requests();
        F.compile(flow);
        return flow;
    }
    async function load(flow, peer = 'auto') {
        F.compile(flow);
        if (flow.steps.length && modified && !await window.confirmAction('放弃当前未导出的步骤修改？')) return false;
        const names = flow.services.length ? flow.services : flow.profiles.map(p => p.name);
        const aliases = await install(flow.profiles, names, flow.batch);
        if (!aliases) return false;
        if (flow.steps.length) {
            for (const s of flow.steps) s.template = aliases.get(s.template);
            edit(flow.steps, flow.name, !!flow.services.length);
            partner.value = peer;
            switchMode('offline');
        } else {
            advanced.checked = false;
            switchMode(flow.batch ? 'offline' : 'reply');
        }
        status('已载入方案，关联模板已加入协议库，未启动网络。');
        return true;
    }
    $('flow-example').onchange = async () => {
        const type = $('flow-example').value;
        $('flow-example').value = '';
        try {
            if (['power','station'].includes(type)) {
                if (!await example(type)) return;
                basic();
                status('示例已载入，点「开始验证」可检查四条请求。');
            } else if (type) {
                const loaded = await load(F.examples(type), type === 'server' ? 'client' : type === 'client' ? 'server' : 'auto');
                if (loaded && type === 'pulse') switchMode('trial');
            }
        } catch (err) { status(err.message, true); }
    };
    async function read() {
        const file = await api.importFlow();
        if (!file.success) throw new Error(file.error || '已取消导入');
        return JSON.parse(file.data);
    }
    action('flow-import', async () => load(await read()));
    action('flow-export', async () => {
        const flow = bundle();
        const result = await api.exportFlow(JSON.stringify(flow, null, 2));
        if (result.success) {
            if (flow.steps.length) modified = false;
            status('已导出方案及关联模板，未包含网络端点');
        }
        else if (!result.canceled) throw new Error(result.error);
    });
    partner.onchange = async () => {
        if (partner.value !== 'file') return;
        try {
            const file = await read();
            F.compile(file);
            if (file.batch) throw new Error('请先把对端请求序列转为自定义步骤后再导出');
            other = file;
            partner.querySelector('[value="imported"]')?.remove();
            partner.add(new window.Option('文件 · ' + other.name, 'imported'));
            partner.value = 'imported';
        } catch (err) { partner.value = 'auto'; status(err.message, true); }
    };
    function counterpart(flow) {
        if (partner.value === 'imported') return other;
        if (partner.value === 'file') throw new Error('请等待导入完成');
        if (partner.value !== 'auto') return F.examples(partner.value);
        if (!F.active(flow.steps[0].action)) throw new Error('第一步需要接收，请选择会主动发送的对端方案');
        return { ...F.create('自动应答'), profiles: flow.profiles, services: flow.profiles.map(p => p.name) };
    }

    function showClients(count) {
        $('tcp-connections').textContent = count ? '已连接 ' + count + ' 个客户端' : '等待客户端连接';
    }
    function activated(config, text = '') {
        active = config;
        devices.open(config);
        $('quick-stop').hidden = !config;
        $('quick-stop').textContent = '停止模拟 · ' + text;
        $('active-rules').textContent = text;
        show('tcp-connections', config?.protocol === 'TCP');
        showClients(0);
        $('disarm').textContent = config?.offline ? '停止验证' : '停止模拟';
        layout();
    }
    let scrollQueued = false;
    function progress(info) {
        if (pending) { early.push(info); return; }
        if (info.session !== active?.session) return;
        if (info.connections !== undefined) return showClients(info.connections);
        const label = (info.number ? '第 ' + info.number + ' 步 · ' : '') + info.message;
        if (info.result || (info.number && !/^(收|发) · /.test(info.message))) {
            $('flow-status').textContent = label;
            $('flow-status').className = info.result;
        }
        $('flow-counts').textContent = (info.offline ? '本端 · ' : '') + '匹配 ' + info.received + ' · 发送 ' + info.sent;
        const line = document.createElement('div');
        line.className = info.result || (info.number ? '' : 'wire');
        line.textContent = new Date(info.time).toLocaleTimeString('zh-CN') + '.' + String(info.time % 1000).padStart(3, '0') + '  ' + label;
        trace.append(line);
        if (trace.childElementCount > 100) trace.firstChild.remove();
        if (info.result) {
            activated(null);
            log(label, info.result === 'completed' ? 'info' : 'error');
            status(label, info.result !== 'completed');
        }
        if (!scrollQueued && $('studio').open) {
            scrollQueued = true;
            window.requestAnimationFrame(() => {
                scrollQueued = false;
                trace.scrollTop = trace.scrollHeight;
            });
        }
    }
    api?.onFlowProgress(progress);
    async function start() {
        const standalone = !advanced.checked;
        const offline = mode === 'offline';
        if (active && !(standalone && active.standalone)) throw new Error('请先停止当前模拟');
        const flow = bundle();
        const pair = offline ? counterpart(flow) : null;
        const peer = $('trial-ip').value.trim();
        const peerPort = standalone ? 0 : $('trial-port').valueAsNumber;
        const tcp = protocol() === 'TCP';
        const localPort = tcp ? local.valueAsNumber : port() || local.valueAsNumber;
        if (pair) F.compile(pair);
        else {
            const passive = standalone || !F.active(steps[0].action);
            if (!Number.isInteger(peerPort) || peerPort > 65535 || peerPort < (passive ? 0 : 1)) throw new Error('请填写有效对端端口，只有被动接收可填 0');
            if (!Number.isInteger(localPort) || localPort < 1 || localPort > 65535) throw new Error('请填写本地端口 1 至 65535');
            P.validatePeer(peer);
            if (standalone && active?.hasState && !await window.confirmAction('重启模拟会清空当前设备状态，继续吗？')) return;
            if (!standalone) {
                const loop = steps.some((s, i) => s.next <= i + 1 || s.failure <= i + 1);
                if (!await window.confirmAction(`将从本地 UDP ${localPort} 与 ${peer}:${peerPort || '首个匹配端口'} 实际收发。\n共 ${steps.length} 步，后台应答 ${flow.services.length} 条。${loop ? '包含循环。' : ''}\n关闭模拟台后继续运行，可从主界面停止。确认启动？`)) return;
            }
            if (!tcp && !port() && !await api.startUDPServer(localPort)) throw new Error('启动监听失败，请检查端口占用');
        }
        const wire = protocol();
        const config = await api.startFlow(pair ? { flow, pair } : { protocol: wire, flow, port: localPort, peer, peerPort });
        const endpoint = offline ? '本地验证 · ' + pair.name : wire + ' ' + localPort + ' ↔ ' + peer + (standalone ? ' · ' + flow.services.join('、') : ':' + (peerPort || '自动'));
        trace.replaceChildren();
        $('flow-display').hidden = standalone;
        $('trial-panel').hidden = true;
        $('flow-panel').closest('.studio-main').scrollTop = 0;
        activated({ ...config, standalone, offline, protocol: wire, localPort, peer }, endpoint);
        status('运行中 · ' + endpoint);
        log('启动 · ' + endpoint);
    }
    action('execute', async () => {
        if (pending || !$('studio').open) return;
        if (mode !== 'offline' && isDirty() && !await window.confirmAction('协议编辑中有未保存的修改。本次使用已保存的模板，继续吗？')) return;
        if (!advanced.checked && mode !== 'reply') {
            return mode === 'offline' ? trial.offline(requests()) : trial.run(requests());
        }
        pending = true;
        $('flow-design').inert = $('trial-target').inert = $('execute').disabled = true;
        early = [];
        try { await start(); }
        finally {
            pending = false;
            $('flow-design').inert = $('trial-target').inert = false;
            layout();
            early.forEach(progress);
            early = [];
        }
    });
    function clear() {
        if (!active) return;
        activated(null);
        $('flow-status').textContent = '已停止';
        $('flow-status').className = '';
    }
    async function stop() {
        await api.stopFlow();
        clear();
        log('模拟已停止');
        status('模拟已停止');
    }
    action('disarm', stop);
    action('quick-stop', stop);
    api?.onServerStatus(state => {
        if (!state.running && active?.protocol === 'UDP' && !active.offline) clear();
        layout();
    });
    return { basic, running: () => !!active, open() {
        trial.open();
        layout();
        if (advanced.checked && !active) editor.show(steps);
        if (active?.hasState) return devices.refresh();
    } };
};
