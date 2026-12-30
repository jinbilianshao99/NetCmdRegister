window.setupProtocolStudio = ({ target, port, latest, send, log, register, recordLog }) => {
    const P = window.Protocol;
    const api = window.electronAPI;
    const $ = id => document.getElementById(id);
    const storageKey = 'netCmdProtocolProfiles.v1';
    const types = { fixed: '固定值', data: '数据项', length: '自动长度', check: '校验' };
    let draft = P.example();
    let parkedResponse = null;
    let side = 'request';
    let saved = [];
    let dirty = false;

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
    let damagedLibrary = null;
    try {
        const raw = localStorage.getItem(storageKey);
        const { valid, skipped } = P.loadLibrary(raw);
        saved = valid;
        if (skipped) {
            damagedLibrary = raw;
            const message = `已跳过 ${skipped} 项异常配置，首次保存前将备份原模板库。`;
            status(message, true);
            log(message, 'error');
        }
        if (saved.length) draft = window.structuredClone(saved[0]);
    } catch (err) {
        status('本地协议模板无法读取：' + err.message, true);
    }

    function simulateOnce(bytes, rule) {
        if (!rule.state) return rule.response.build(bytes);
        const result = P.compiledResponder([rule])(bytes);
        if (!result || result.error) throw new Error(result?.error || '请求与当前规则不匹配');
        return result.reply;
    }

    const current = () => {
        // 始终按保存规则检查整个模板。响应有误时仍允许单独查看和发送有效请求。
        let rule;
        try { rule = P.compile(draft); }
        catch (issue) {
            if (side !== 'request' || issue.side !== 'response') throw issue;
            const frame = P.compileFrame(draft.request);
            return { frame, bytes: frame.build(), issue };
        }
        const input = rule.request.build();
        if (side === 'request') return { frame: rule.request, bytes: input, rule };
        return { frame: rule.response, bytes: simulateOnce(input, rule), input };
    };

    function markIssue(issue) {
        const hint = $('template-issue');
        hint.hidden = !issue || issue.side === side;
        hint.textContent = hint.hidden ? '' : '暂时无法保存 · ' + issue.message;
        for (const el of $('editor-panel').querySelectorAll('[aria-invalid]')) el.removeAttribute('aria-invalid');
        if (issue?.section === 'state') $('state-mode').setAttribute('aria-invalid', 'true');
        if (!issue?.side) return;
        $('show-' + issue.side).setAttribute('aria-invalid', 'true');
        if (side !== issue.side) return;
        const field = $('field-rows').rows[issue.index]?.querySelector('[data-key="' + issue.key + '"]');
        field?.setAttribute('aria-invalid', 'true');
    }

    function validateDraft() {
        try { P.compile(draft); }
        catch (err) {
            if (err.side && side !== err.side) {
                side = err.side;
                renderFields();
            }
            if (!draft.name) $('profile-name').focus();
            else if (err.section === 'state') {
                $('state-panel').hidden = false;
                $('state-mode').setAttribute('aria-pressed', 'true');
                $('state-panel').scrollIntoView({ block: 'nearest' });
            }
            else if (err.side) {
                const field = $('field-rows').querySelector('[aria-invalid]');
                field?.focus();
                field?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
            }
            throw err;
        }
    }

    function preview() {
        $('decode-result').textContent = '';
        $('preview-label').textContent = side === 'request' ? '请求帧预览'
            : draft.state ? '响应帧预览 · 按初始状态试算' : '响应帧预览 · 使用当前请求值';
        const output = $('frame-hex');
        try {
            const { bytes, frame, issue } = current();
            markIssue(issue);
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
            markIssue(err.side || err.section || !draft.name ? err : null);
            output.textContent = err.side === 'response' && side === 'response'
                ? err.message + '\n协议无需回包时，可勾选「仅请求（无需响应）」。' : err.message;
            $('preview-size').textContent = '';
            $('register-frame').disabled = $('send-frame').disabled = true;
            output.classList.add('invalid');
        }
    }

    function refreshOffsets() {
        let offset = 0;
        draft[side].forEach((f, i) => {
            const row = $('field-rows').rows[i];
            const text = f.size > 1 ? offset + '–' + (offset + f.size - 1) : String(offset);
            if (row.cells[0].textContent !== text) row.cells[0].textContent = text;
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
        const fragment = document.createDocumentFragment();
        const oneWay = draft.response === null;
        $('request-only').checked = oneWay;
        $('show-response').hidden = $('show-response').disabled = oneWay;
        $('open-decode').textContent = oneWay ? '解析报文' : '解析报文 / 试算应答';
        $('show-request').setAttribute('aria-pressed', String(side === 'request'));
        $('show-response').setAttribute('aria-pressed', String(side === 'response'));
        rows.forEach((f, i) => {
            const row = document.createElement('tr');
            const cells = Array.from({ length: 7 }, () => {
                const td = document.createElement('td');
                row.appendChild(td);
                return td;
            });
            const control = (col, tag, title) => {
                const el = document.createElement(tag);
                el.setAttribute('aria-label', (i + 1) + ' · ' + title);
                cells[col].append(el);
                return el;
            };
            function input(col, key, title, numeric = false) {
                const el = control(col, 'input', title);
                el.dataset.key = key;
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
                el.dataset.key = key;
                for (const [value, label] of labels) el.add(new window.Option(label, value));
                el.value = f[key] ?? (key === 'range' ? 'byte' : '');
                el.onchange = () => {
                    f[key] = el.value;
                    if (update) update();
                    changed(true);
                };
            }
            const fieldName = input(1, 'name', '字段名');
            fieldName.onchange = () => {
                renderBindings();
                // 重命名后保留未解析的引用并提示用户重新选择，避免悄悄改变校验范围。
                for (const select of body.querySelectorAll('select[data-key="startField"], select[data-key="endField"]')) {
                    const index = select.closest('tr').sectionRowIndex;
                    const value = rows[index][select.dataset.key] ?? '';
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
                if (f.kind === 'fixed' || f.kind === 'data') {
                    next.value = f.value ?? '';
                    if (f.view) next.view = f.view;
                }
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
            } else {
                const raw = input(4, 'value', 'HEX');
                const edit = control(4, 'button', '设置字段格式');
                edit.textContent = { scale: '工程量', enum: '枚举', bits: '状态位' }[f.view?.kind] || '格式';
                edit.className = 'view-button';
                edit.onclick = () => window.FieldEditor.configure(f, () => changed(true));
                const line = document.createElement('div');
                line.className = 'raw-line';
                line.append(raw, edit);
                const host = document.createElement('div');
                host.className = 'typed-value';
                cells[4].append(line, host);
                const typed = () => window.FieldEditor.mount(host, f.view, f.size, f.value, f.name, wire => {
                    raw.value = f.value = wire;
                    changed();
                });
                raw.addEventListener('input', typed);
                cells[2].querySelector('input').addEventListener('input', typed);
                typed();
            }
            const button = (label, title, disabled, run) => {
                const el = control(6, 'button', title);
                el.textContent = label;
                el.disabled = disabled;
                el.onclick = () => { run(); changed(true); };
            };
            button('↑', '上移', i === 0, () => rows.splice(i - 1, 0, ...rows.splice(i, 1)));
            button('↓', '下移', i === rows.length - 1, () => rows.splice(i + 1, 0, ...rows.splice(i, 1)));
            button('×', '删除', rows.length === 1, () => rows.splice(i, 1));
            fragment.appendChild(row);
        });
        body.replaceChildren(fragment);
        renderBindings();
        refreshOffsets();
        preview();
    }

    function renderLibrary() {
        const list = $('profile-list');
        const optionFrag = document.createDocumentFragment();
        const ruleFrag = document.createDocumentFragment();
        optionFrag.appendChild(new window.Option('切换已保存模板', ''));
        for (const profile of saved) {
            const title = profile.name + (profile.response === null ? ' · 仅请求' : '');
            optionFrag.appendChild(new window.Option(title, profile.name));
            const label = document.createElement('label');
            const box = document.createElement('input');
            box.type = 'checkbox';
            box.checked = selected.has(profile.name);
            box.onchange = () => {
                if (box.checked) selected.add(profile.name);
                else selected.delete(profile.name);
                restoreCases();
            };
            label.append(box, ' ' + title);
            ruleFrag.appendChild(label);
        }
        list.replaceChildren(optionFrag);
        if (saved.length) $('rule-list').replaceChildren(ruleFrag);
        else $('rule-list').textContent = '请先保存一份模板。';
    }

    async function load(profile, imported = false) {
        if (dirty && !await window.confirmAction('放弃当前未保存的修改？')) return;
        setMode('edit');
        draft = window.structuredClone(profile);
        parkedResponse = null;
        dirty = imported;
        $('profile-name').value = draft.name;
        side = 'request';
        status(imported ? (draft.response ? '已载入，保存后可用于自动应答' : '已载入仅请求模板，保存后可用于联调') : '已载入 ' + draft.name);
        renderFields();
    }

    function persist(profiles, nextSelection) {
        if (damagedLibrary !== null) {
            localStorage.setItem(storageKey + '.backup.' + Date.now(), damagedLibrary);
            damagedLibrary = null;
        }
        localStorage.setItem(storageKey, JSON.stringify(profiles));
        saved = profiles;
        selected.clear();
        for (const name of nextSelection) selected.add(name);
        renderLibrary();
        restoreCases();
    }

    $('profile-name').value = draft.name;
    $('profile-name').oninput = () => {
        draft.name = $('profile-name').value.trim();
        changed();
    };
    $('profile-list').onchange = e => {
        const profile = saved.find(p => p.name === e.target.value);
        if (profile) load(profile);
        e.target.value = '';
    };
    action('sample', () => load(P.example(), true));
    async function saveProfile(forFlow = false) {
        validateDraft();
        const index = saved.findIndex(p => p.name === draft.name);
        if (forFlow && index < 0 && !await window.confirmAction('将当前协议保存为「' + draft.name + '」并进入联调？')) return;
        const warning = saved[index]?.response && !draft.response ? '\n将改为仅请求，已保存的响应帧和响应读取绑定会被移除。' : '';
        if (index >= 0 && !await window.confirmAction('覆盖已保存的模板「' + draft.name + '」？' + warning)) return;
        const next = saved.slice();
        next[index < 0 ? next.length : index] = window.structuredClone(draft);
        persist(next, [...selected, draft.name]);
        dirty = false;
        status('已保存 ' + draft.name + (flow.running() ? '，重启模拟后生效' : ''));
        return true;
    }
    action('save-profile', saveProfile);
    action('delete-profile', async () => {
        if (!saved.some(p => p.name === draft.name)) throw new Error('当前名称尚未保存');
        if (!await window.confirmAction('删除本地模板「' + draft.name + '」？当前草稿保留。', { title: '删除协议模板', ok: '删除', danger: true })) return;
        persist(saved.filter(p => p.name !== draft.name), [...selected].filter(name => name !== draft.name));
        dirty = true;
        status('已删除本地模板，草稿保留' + (flow.running() ? '。已启用的规则仍在运行' : ''));
    });
    action('export-profile', async () => {
        validateDraft();
        const result = await api.exportProfile(JSON.stringify(draft, null, 2));
        if (!result.canceled) status(result.success ? '模板已导出' : result.error, !result.success);
    });
    action('import-profile', async () => {
        const result = await api.importProfile();
        if (!result.success) return status(result.error);
        const profile = JSON.parse(result.data);
        P.compile(profile);
        await load(profile, true);
    });
    action('show-request', () => { side = 'request'; renderFields(); });
    action('show-response', () => { side = 'response'; renderFields(); });
    $('request-only').onchange = () => {
        const bindings = draft.state?.bindings || [];
        if ($('request-only').checked) {
            // 暂存只属于当前草稿，避免误切换丢失填写内容，也不把禁用的响应写入文件。
            parkedResponse = {
                rows: draft.response, device: draft.state?.device,
                targets: new Map(bindings.map(b => [b, b.target])),
                reads: bindings.map((item, i) => ({ item, i })).filter(({ item }) => item.target && !item.source)
            };
            draft.response = null;
            // 纯读取绑定随响应暂存。带写入的绑定仍可供静默设备更新状态。
            for (const { i } of [...parkedResponse.reads].reverse()) bindings.splice(i, 1);
            for (const b of bindings) b.target = '';
            if (!bindings.length) {
                delete draft.state;
                draft.version = 1;
            }
            side = 'request';
        } else {
            draft.response = parkedResponse?.rows ?? [{ name: '响应', kind: 'fixed', size: 1, value: '' }];
            for (const b of bindings) b.target = parkedResponse?.targets.get(b) ?? '';
            if (parkedResponse?.reads.length) {
                draft.version = 2;
                draft.state ??= { device: parkedResponse.device, bindings };
                for (const { item, i } of parkedResponse.reads) bindings.splice(i, 0, item);
            }
            parkedResponse = null;
            side = 'response';
        }
        changed(true);
        if (!draft.response) status('仅请求 · 保存和导出不包含响应帧，下发时不等待回包');
    };
    action('append-field', () => {
        if (draft[side].length >= 64) throw new Error('每帧最多 64 个字段');
        draft[side].push({ name: '', kind: 'data', size: 1, value: '00' });
        changed(true);
        $('field-rows').lastElementChild.querySelector('input').focus();
    });
    action('register-frame', async () => {
        const label = draft.name + (side === 'request' ? ' · 请求' : ' · 响应');
        const input = await register(label, P.hex(current().bytes));
        $('studio').close();
        input.focus();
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
        const { frame, input, rule, issue: templateIssue } = current();
        const issue = frame.mismatch(bytes, input);
        if (issue) throw new Error(issue);
        const parts = frame.fields.map(f => {
            const raw = P.hex(bytes.subarray(f.offset, f.offset + f.size));
            return f.name + ' = ' + (f.view ? P.describeField(raw, f.view) + '  [' + raw + ']' : raw);
        });
        if (side === 'request' && rule?.response) parts.push('模拟响应 → ' + P.hex(simulateOnce(bytes, rule)));
        output.textContent = parts.join('\n');
        output.scrollIntoView({ block: 'nearest' });
        if (templateIssue) status('请求校验通过，无法试算 · ' + templateIssue.message, true);
        else if (!draft.response) status('请求校验通过，无需响应');
        else status('校验通过' + (side === 'response' ? '，取请求值字段按当前请求核对' : '，仅本地试算'));
    });

    function renderBindings() {
        const sourceFields = draft.request.filter(f => ['data', 'fixed'].includes(f.kind) && f.name);
        const targets = draft.response?.filter(f => f.kind === 'data' && f.name) || [];
        $('state-hint').textContent = draft.response
            ? '同一设备按变量名共享状态。请求写入先于响应读取，未写入时使用响应数据项的 HEX 初值。'
            : '仅请求模板只写入设备状态。请选择请求写入字段，可用同一设备的查询模板读回。';
        const config = draft.state;
        const device = $('device-field');
        function options(select, fields, empty, value) {
            select.replaceChildren(new window.Option(empty, ''));
            for (const f of fields) select.add(new window.Option(f.name + ' · ' + f.size + ' B', f.name));
            if (value && !fields.some(f => f.name === value)) select.add(new window.Option('已失效 · ' + value, value));
            select.value = value || '';
        }
        options(device, sourceFields, '选择地址字段', config ? config.device : '设备地址');
        device.onchange = () => {
            if (!config) return;
            config.device = device.value;
            changed();
        };
        $('state-mode').textContent = config ? '设备状态 · ' + config.bindings.length : '设备状态';
        if (!config) {
            $('bindings').replaceChildren();
            return;
        }
        const bindFrag = document.createDocumentFragment();
        for (const [i, item] of config.bindings.entries()) {
            const row = document.createElement('div');
            row.className = 'binding-row';
            const key = document.createElement('input');
            key.value = item.key;
            key.maxLength = 32;
            key.placeholder = '变量名';
            key.setAttribute('aria-label', '变量名称');
            key.oninput = () => { item.key = key.value; changed(); };
            const source = document.createElement('select');
            source.setAttribute('aria-label', '请求写入字段');
            options(source, sourceFields, '不写入', item.source);
            source.onchange = () => { item.source = source.value; changed(); };
            const target = document.createElement('select');
            target.setAttribute('aria-label', '响应读取字段');
            target.disabled = !draft.response;
            options(target, targets, draft.response ? '不读取' : '无需响应', item.target);
            target.onchange = () => { item.target = target.value; changed(); };
            const remove = document.createElement('button');
            remove.textContent = '删除绑定';
            remove.onclick = () => {
                config.bindings.splice(i, 1);
                if (!config.bindings.length) {
                    delete draft.state;
                    draft.version = 1;
                }
                changed(true);
            };
            row.append('请求写入', source, '变量', key, '响应读取', target, remove);
            bindFrag.appendChild(row);
        }
        $('bindings').replaceChildren(bindFrag);
    }

    action('state-mode', () => {
        $('state-panel').hidden = !$('state-panel').hidden;
        $('state-mode').setAttribute('aria-pressed', String(!$('state-panel').hidden));
        renderBindings();
    });
    action('add-binding', () => {
        if (draft.state?.bindings.length >= 16) throw new Error('最多绑定 16 个变量');
        draft.version = 2;
        draft.state ??= { device: $('device-field').value, bindings: [] };
        draft.state.bindings.push({ key: '', source: '', target: '' });
        changed(true);
        $('bindings').lastElementChild.querySelector('input').focus();
    });

    const chosen = () => saved.filter(p => selected.has(p.name));
    const caseKey = (names = selected) => 'netCmdCases.' + JSON.stringify([...names].sort());
    const caseDrafts = new Map();
    function restoreCases() {
        $('rule-count').textContent = '已选 ' + selected.size + ' 项';
        trial.refreshGenerator();
        $('trial-panel').hidden = true;
        const key = caseKey();
        $('scenario').value = caseDrafts.get(key) ?? localStorage.getItem(key) ?? '';
        $('scenario').placeholder = selected.size === 1
            ? '留空使用模板请求 · ' + P.generateRequests(chosen()[0], 1)[0]
            : '请求 HEX  =>  预期响应（可选）';
    }
    $('scenario').oninput = () => {
        caseDrafts.set(caseKey(), $('scenario').value);
        $('trial-panel').hidden = true;
    };
    action('save-scenario', () => {
        if (!selected.size) throw new Error('请先勾选规则');
        localStorage.setItem(caseKey(), $('scenario').value);
        status('已按勾选的规则组合保存到本机，重新勾选同一组合时恢复');
    });

    const demoText = [
        'AA 00 0A 00 00 00 01 01 01 55 => AA 00 0B 00 00 00 01 81 00 81 55',
        'AA 00 0B 00 00 00 01 02 01 03 55 => AA 00 0B 00 00 00 01 82 01 83 55',
        'AA 00 0A 00 00 00 01 01 01 55 => AA 00 0B 00 00 00 01 81 01 80 55',
        'AA 00 0A 00 00 00 02 01 01 55 => AA 00 0B 00 00 00 02 81 00 81 55'
    ].join('\n');
    const stationCases = [
        'EB 90 00 0D 00 01 00 01 10 25 A0 0D 0A => EB 90 00 14 00 01 00 01 90 FF C9 00 F5 01 00 03 58 99 0D 0A',
        'EB 90 00 0E 00 01 00 02 11 02 11 8A 0D 0A => EB 90 00 0E 00 01 00 02 91 02 70 4A 0D 0A',
        'EB 90 00 0D 00 01 00 03 10 24 C0 0D 0A => EB 90 00 14 00 01 00 03 90 FF C9 00 F5 02 00 03 B1 F9 0D 0A',
        'EB 90 00 0D 00 02 00 04 10 26 B4 0D 0A => EB 90 00 14 00 02 00 04 90 FF C9 00 F5 01 00 03 68 8D 0D 0A'
    ].join('\n');
    async function install(profiles, names, text) {
        const next = saved.slice();
        const aliases = new Map();
        for (const profile of profiles) {
            const base = profile.name;
            let n = 1;
            while (next.some(p => p.name === profile.name && JSON.stringify(p) !== JSON.stringify(profile))) {
                const suffix = ' (' + (++n) + ')';
                profile.name = base.slice(0, 48 - suffix.length) + suffix;
            }
            aliases.set(base, profile.name);
            if (!next.some(p => p.name === profile.name)) next.push(profile);
        }
        const incoming = names.map(name => aliases.get(name));
        const key = caseKey(incoming);
        const existing = caseDrafts.get(key) ?? localStorage.getItem(key);
        if (text !== undefined && existing && existing !== text &&
            !await window.confirmAction('用载入的序列替换当前内容？已保存的序列不会改变。')) {
            status('已取消载入，模板和请求序列未改变');
            return null;
        }
        persist(next, incoming);
        if (text !== undefined) {
            $('scenario').value = text;
            $('scenario').oninput();
        }
        return aliases;
    }
    function example(type) {
        const station = type === 'station';
        const profiles = station ? P.stationExamples() : P.stateExamples();
        return install(profiles, profiles.map(p => p.name), station ? stationCases : demoText);
    }
    const devices = window.createDevicePanel({ api, action, status, log });
    const trial = window.createTrialPanel({ api, action, status, log, recordLog, target, chosen });
    const flow = window.createFlowPanel({
        api, action, status, log, port, chosen, library: () => saved, install, example, devices, trial,
        isDirty: () => dirty
    });
    function setMode(mode) {
        const editing = mode === 'edit';
        $('edit-mode').setAttribute('aria-pressed', String(editing));
        $('flow-mode').setAttribute('aria-pressed', String(!editing));
        $('template-tools').hidden = $('editor-panel').hidden = !editing;
        $('flow-panel').hidden = editing;
        $('studio').querySelector('.studio-main').scrollTop = 0;
        status(dirty ? '编辑中的模板尚未保存，联调使用已保存的模板' : '');
        if (editing) $('live-state').hidden = true;
        else return flow.open();
    }
    action('edit-mode', () => setMode('edit'));
    action('flow-mode', () => setMode('flow'));
    action('use-profile', async () => {
        if ((dirty || !saved.some(p => p.name === draft.name)) && !await saveProfile(true)) return;
        selected.clear();
        selected.add(draft.name);
        renderLibrary();
        restoreCases();
        flow.basic();
        return setMode('flow');
    });
    const open = () => {
        const t = target();
        $('target-label').textContent = t.protocol.toUpperCase() + ' → ' + t.ip + ':' + t.port;
        if (!$('editor-panel').hidden) renderFields();
        $('studio').showModal();
        if (!$('flow-panel').hidden) return flow.open();
    };
    action('studio-close', () => $('studio').close());
    renderLibrary();
    restoreCases();
    return open;
};
