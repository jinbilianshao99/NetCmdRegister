window.setupProtocolStudio = ({ target, port, latest, send, log, register }) => {
    const P = window.Protocol;
    const api = window.electronAPI;
    const $ = id => document.getElementById(id);
    const storageKey = 'netCmdProtocolProfiles.v1';
    const types = { fixed: '固定值', data: '数据项', length: '自动长度', check: '校验' };
    let draft = P.example();
    let side = 'request';
    let saved = [];
    let dirty = false;
    let active = '';
    const selected = new Set();

    const status = (text = '', error = false) => {
        $('studio-status').textContent = text;
        $('studio-status').classList.toggle('invalid', error);
    };
    const action = (id, fn) => {
        $(id).onclick = async () => {
            try {
                await fn();
            } catch (err) {
                status(err.message, true);
                if (!$('studio').open) log(err.message, 'error');
            }
        };
    };
    try {
        const stored = JSON.parse(localStorage.getItem(storageKey) || '[]');
        stored.forEach(P.compile);
        saved = stored;
        if (saved.length) draft = window.structuredClone(saved[0]);
    } catch (err) {
        status('本地协议模板无法读取：' + err.message, true);
    }

    const current = () => {
        const request = P.compileFrame(draft.request);
        if (side === 'request') return { frame: request, bytes: request.build() };
        const frame = P.compileFrame(draft.response, request);
        return { frame, bytes: frame.build(request.build()) };
    };

    function preview() {
        $('decode-result').textContent = '';
        $('preview-label').textContent = side === 'request' ? '请求帧预览' : '响应帧预览 · 使用当前请求值';
        const output = $('frame-hex');
        try {
            const { bytes, frame } = current();
            for (const [index, f] of frame.fields.entries()) {
                if (['check', 'length'].includes(f.kind)) {
                    const cell = $('field-rows').rows[index].cells[5];
                    cell.title = '实际偏移 ' + f.start + ' 至 ' + f.end + '，含两端';
                }
            }
            output.textContent = P.hex(bytes);
            $('preview-size').textContent = bytes.length + ' B';
            $('register-frame').disabled = $('send-frame').disabled = false;
            output.classList.remove('invalid');
        } catch (err) {
            output.textContent = err.message;
            $('preview-size').textContent = '';
            $('register-frame').disabled = $('send-frame').disabled = true;
            output.classList.add('invalid');
        }
    }

    function refreshOffsets() {
        let offset = 0;
        draft[side].forEach((f, i) => {
            const row = $('field-rows').rows[i];
            row.cells[0].textContent = f.size > 1 ? offset + '–' + (offset + f.size - 1) : offset;
            offset += f.size;
        });
    }

    function changed(rebuild = false) {
        dirty = true;
        status('有未保存的修改');
        if (rebuild) renderFields();
        else {
            refreshOffsets();
            preview();
        }
    }

    function renderFields() {
        const rows = draft[side];
        const body = $('field-rows');
        body.replaceChildren();
        $('show-request').setAttribute('aria-pressed', String(side === 'request'));
        $('show-response').setAttribute('aria-pressed', String(side === 'response'));
        rows.forEach((f, i) => {
            const row = body.insertRow();
            const cells = Array.from({ length: 7 }, () => row.insertCell());
            const control = (col, tag, title) => {
                const el = document.createElement(tag);
                el.setAttribute('aria-label', (i + 1) + ' · ' + title);
                cells[col].append(el);
                return el;
            };
            function input(col, key, title, numeric = false) {
                const el = control(col, 'input', title);
                el.type = numeric ? 'number' : 'text';
                el.value = f[key] ?? '';
                el.placeholder = title;
                if (numeric) el.min = key === 'size' ? 1 : 0;
                else el.maxLength = key === 'name' ? 48 : 16384;
                el.oninput = () => {
                    f[key] = numeric ? (el.validity.badInput ? NaN : el.value === '' ? null : Number(el.value)) : el.value;
                    changed();
                };
                return el;
            }
            function select(col, key, labels, title, update) {
                const el = control(col, 'select', title);
                for (const [value, label] of labels) el.add(new window.Option(label, value));
                if (key === 'startField' || key === 'endField') el.dataset.boundary = key;
                el.value = f[key] ?? (key === 'range' ? 'byte' : '');
                el.onchange = () => {
                    f[key] = el.value;
                    if (update) update();
                    changed(true);
                };
            }
            const fieldName = input(1, 'name', '字段名');
            fieldName.onchange = () => {
                // 重命名后保留未解析的引用并提示用户重新选择，避免悄悄改变校验范围。
                for (const select of body.querySelectorAll('select[data-boundary]')) {
                    const index = select.closest('tr').sectionRowIndex;
                    const value = rows[index][select.dataset.boundary] ?? '';
                    select.length = 1;
                    for (const r of rows) select.add(new window.Option(r.name, r.name));
                    select.value = value;
                }
            };
            input(2, 'size', '宽度', true).disabled = f.kind === 'check';
            const kinds = Object.entries(types);
            if (side === 'response') kinds.push(['copy', '取请求值']);
            select(3, 'kind', kinds, '字段类型', () => {
                const next = { name: f.name, size: f.size, kind: f.kind };
                if (f.kind === 'check') Object.assign(next, { algorithm: 'xor', size: 1, order: 'be' });
                if (f.kind === 'length') next.order = 'be';
                if (f.kind === 'fixed' || f.kind === 'data') next.value = f.value ?? '';
                if (f.kind === 'copy') next.source = f.name;
                rows[i] = next;
            });
            if (f.kind === 'check' || f.kind === 'length') {
                if (f.kind === 'check') {
                    select(4, 'algorithm', Object.entries(P.algorithms).map(([k, a]) => [k, a[0]]), '算法', () => {
                        f.size = P.algorithms[f.algorithm][1];
                    });
                }
                if (f.kind === 'length' || f.size > 1) select(4, 'order', [['be', '大端'], ['le', '小端']], '字节序');
                select(4, 'range', [['byte', '按偏移'], ['field', '按字段']], '计算范围', () => {
                    delete f.start;
                    delete f.end;
                    delete f.startField;
                    delete f.endField;
                });
                if (f.range === 'field') {
                    const options = rows.map(r => [r.name, r.name]);
                    select(5, 'startField', [['', '帧首'], ...options], '起始字段');
                    select(5, 'endField', [['', f.kind === 'check' ? '校验前' : '帧末'], ...options], '结束字段');
                } else {
                    input(5, 'start', '始', true);
                    input(5, 'end', '末', true);
                }
            } else if (f.kind === 'copy') {
                select(4, 'source', draft.request.map(r => [r.name, r.name]), '来源字段', () => {
                    f.size = draft.request.find(r => r.name === f.source).size;
                });
            } else input(4, 'value', 'HEX');
            const button = (label, title, disabled, run) => {
                const el = control(6, 'button', title);
                el.textContent = label;
                el.disabled = disabled;
                el.onclick = () => { run(); changed(true); };
            };
            button('↑', '上移', i === 0, () => rows.splice(i - 1, 0, ...rows.splice(i, 1)));
            button('↓', '下移', i === rows.length - 1, () => rows.splice(i + 1, 0, ...rows.splice(i, 1)));
            button('×', '删除', rows.length === 1, () => rows.splice(i, 1));
        });
        refreshOffsets();
        preview();
    }

    function renderLibrary() {
        const list = $('profile-list');
        list.replaceChildren(new window.Option('切换已保存模板', ''));
        $('rule-list').replaceChildren();
        for (const profile of saved) {
            list.add(new window.Option(profile.name, profile.name));
            const label = document.createElement('label');
            const box = document.createElement('input');
            box.type = 'checkbox';
            box.checked = selected.has(profile.name);
            box.onchange = () => box.checked ? selected.add(profile.name) : selected.delete(profile.name);
            label.append(box, ' ' + profile.name);
            $('rule-list').append(label);
        }
        if (!saved.length) $('rule-list').textContent = '请先保存一份模板。';
    }

    function load(profile, imported = false) {
        if (dirty && !confirm('放弃当前未保存的修改？')) return;
        draft = window.structuredClone(profile);
        dirty = imported;
        $('profile-name').value = draft.name;
        side = 'request';
        status(imported ? '已载入，保存后可用于自动应答' : '已载入 ' + draft.name);
        renderFields();
    }

    function persist(profiles) {
        localStorage.setItem(storageKey, JSON.stringify(profiles));
        saved = profiles;
        renderLibrary();
    }

    $('profile-name').value = draft.name;
    $('profile-name').oninput = () => {
        draft.name = $('profile-name').value.trim();
        dirty = true;
        status('有未保存的修改');
    };
    $('profile-list').onchange = e => {
        const profile = saved.find(p => p.name === e.target.value);
        if (profile) load(profile);
        e.target.value = '';
    };
    action('sample', () => load(P.example(), true));
    action('save-profile', () => {
        P.compile(draft);
        const index = saved.findIndex(p => p.name === draft.name);
        if (index >= 0 && !confirm('覆盖已保存的模板「' + draft.name + '」？')) return;
        const next = saved.slice();
        next[index < 0 ? next.length : index] = window.structuredClone(draft);
        selected.add(draft.name);
        persist(next);
        dirty = false;
        status('已保存 ' + draft.name + (active ? '，重新启用应答后生效' : ''));
    });
    action('delete-profile', () => {
        if (!saved.some(p => p.name === draft.name)) throw new Error('当前名称尚未保存');
        if (!confirm('删除本地模板「' + draft.name + '」？当前草稿保留。')) return;
        selected.delete(draft.name);
        persist(saved.filter(p => p.name !== draft.name));
        dirty = true;
        status('已删除本地模板，草稿保留' + (active ? '。已启用的规则仍在运行' : ''));
    });
    action('export-profile', async () => {
        P.compile(draft);
        const result = await api.exportProfile(JSON.stringify(draft, null, 2));
        if (!result.canceled) status(result.success ? '模板已导出' : result.error, !result.success);
    });
    action('import-profile', async () => {
        const result = await api.importProfile();
        if (!result.success) return status(result.error);
        const profile = JSON.parse(result.data);
        P.compile(profile);
        load(profile, true);
    });
    action('show-request', () => { side = 'request'; renderFields(); });
    action('show-response', () => { side = 'response'; renderFields(); });
    action('append-field', () => {
        if (draft[side].length >= 64) throw new Error('每帧最多 64 个字段');
        draft[side].push({ name: '', kind: 'data', size: 1, value: '00' });
        changed(true);
        $('field-rows').lastElementChild.querySelector('input').focus();
    });
    action('register-frame', () => {
        const label = draft.name + (side === 'request' ? ' · 请求' : ' · 响应');
        register(label, P.hex(current().bytes));
        $('studio').close();
    });
    action('send-frame', async () => {
        const { ip, port } = target();
        if (!ip || !Number.isInteger(port) || port < 1 || port > 65535) throw new Error('请先在主界面设置目标地址和端口');
        const payload = P.hex(current().bytes);
        await send({ ip, port, payload }, draft.name + (side === 'request' ? ' · 请求' : ' · 响应'));
        status('已发送至 ' + ip + ':' + port);
    });

    action('open-decode', () => {
        $('decode-panel').hidden = !$('decode-panel').hidden;
        if (!$('decode-panel').hidden) $('decode-input').focus();
    });
    $('decode-input').oninput = () => { $('decode-result').textContent = ''; };
    action('last-rx', () => {
        const rx = latest();
        if (!rx) throw new Error('没有接收记录');
        $('decode-input').value = rx.rawHex;
        $('decode-result').textContent = '';
        status(rx.protocol + ' · ' + rx.address + (rx.protocol === 'TCP' ? ' · 数据块可能不完整' : ''));
    });
    action('use-preview', () => {
        $('decode-input').value = P.hex(current().bytes);
        $('decode-result').textContent = '';
    });
    action('decode-frame', () => {
        const output = $('decode-result');
        output.textContent = '';
        const bytes = P.parse($('decode-input').value);
        const { frame } = current();
        const issue = frame.mismatch(bytes, side === 'response' ? P.compileFrame(draft.request).build() : undefined);
        if (issue) throw new Error(issue);
        const parts = frame.fields.map(f => f.name + ' = ' + P.hex(bytes.subarray(f.offset, f.offset + f.size)));
        if (side === 'request') parts.push('模拟响应 → ' + P.hex(P.compile(draft).response.build(bytes)));
        output.textContent = parts.join('\n');
        output.scrollIntoView({ block: 'nearest' });
        status('校验通过' + (side === 'response' ? '，取请求值字段按当前请求核对' : '，仅本地试算'));
    });

    function showActive(text) {
        active = text;
        $('quick-stop').hidden = !text;
        $('quick-stop').textContent = '停止自动应答 · ' + text;
        $('active-rules').textContent = text ? '运行中 · ' + text : '当前未启用自动应答';
        $('disarm').disabled = !text;
        $('arm').textContent = text ? '重新启用' : '启用应答';
    }
    function updatePort() {
        $('reply-port').textContent = port() ? '本地监听端口 ' + port() : '请先回主界面启动 UDP 监听';
        $('arm').disabled = !port();
    }
    action('reply-mode', () => {
        updatePort();
        $('reply-panel').hidden = !$('reply-panel').hidden;
        $('studio').querySelector('.studio-main').scrollTop = 0;
    });
    action('arm', async () => {
        if (dirty) throw new Error('请先保存当前修改，或切换到已保存的模板');
        const profiles = saved.filter(p => selected.has(p.name));
        const peer = $('reply-peer').value.trim();
        const local = port();
        if (!profiles.length) throw new Error('请勾选至少一个已保存的模板');
        await api.configureReply({ peer, profiles, port: local });
        const text = local + ' ← ' + peer + ' · ' + profiles.map(p => p.name).join('、');
        showActive(text);
        status('UDP 自动应答已启用');
        log('启用 UDP 自动应答 · ' + text);
    });
    async function stop() {
        await api.configureReply(null);
        showActive('');
        status('自动应答已停止');
        log('UDP 自动应答已停止');
    }
    action('disarm', stop);
    action('quick-stop', stop);
    api?.onServerStatus(state => {
        if (!state.running) showActive('');
        updatePort();
    });
    action('studio-open', () => {
        const t = target();
        $('target-label').textContent = t.protocol.toUpperCase() + ' → ' + t.ip + ':' + t.port;
        updatePort();
        renderFields();
        $('studio').showModal();
    });
    action('studio-close', () => $('studio').close());
    renderLibrary();
    showActive('');
};
