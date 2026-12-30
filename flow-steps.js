// 步骤编号从 1 开始。删除步骤时保留其他跳转的目标，避免悄悄改变流程。
window.createFlowSteps = ({ library, changed, status }) => {
    const R = window.FlowModel;
    const rows = document.getElementById('flow-rows');
    let steps;
    let expanded = -1;
    let page = 0;
    const pageSize = 10;
    const prev = document.getElementById('flow-prev');
    const next = document.getElementById('flow-next');
    const pageLabel = document.getElementById('flow-page');
    prev.onclick = () => { page--; render(); };
    next.onclick = () => { page++; render(); };
    function node(tag, text = '') {
        const el = document.createElement(tag);
        el.textContent = text;
        return el;
    }
    function button(text, click) {
        const el = node('button', text);
        el.onclick = click;
        return el;
    }
    function select(title, options, value, update) {
        const el = node('select');
        el.setAttribute('aria-label', title);
        const selected = options.find(([key]) => key === value);
        // 大型步骤表仅渲染当前选项。键盘聚焦和鼠标展开都先装入完整列表。
        function populate() {
            el.onpointerdown = el.onfocus = null;
            const fragment = document.createDocumentFragment();
            for (const [key, label] of options) fragment.append(new window.Option(label, key));
            if (!selected) fragment.append(new window.Option('缺失 · ' + value, value));
            el.replaceChildren(fragment);
            el.value = value;
        }
        if (options.length > 24) {
            el.add(new window.Option(selected?.[1] ?? '缺失 · ' + value, value));
            el.onpointerdown = el.onfocus = populate;
        } else populate();
        el.onchange = async () => {
            if (await update(el.value) !== false) changed();
        };
        return el;
    }
    function input(title, obj, key, number = false) {
        const el = node('input');
        el.placeholder = title;
        el.setAttribute('aria-label', title);
        if (number) {
            el.type = 'number';
            el.min = 0;
            el.max = 3600000;
        }
        el.value = obj[key] ?? '';
        el.oninput = () => { obj[key] = number ? el.valueAsNumber : el.value; changed(); };
        return el;
    }
    function label(name, ...items) {
        const el = node('label', name);
        el.append(...items);
        return el;
    }

    function advanced(s, profile) {
        const panel = node('div');
        panel.className = 'flow-advanced';
        if (!profile) {
            panel.textContent = '请先从已保存的协议中选择模板';
            return panel;
        }
        if (!R.supports(profile, s.action)) {
            panel.textContent = '此模板仅有请求帧，请重新选择本端动作';
            return panel;
        }
        const rx = profile[R.receiveSide(s.action)];
        const tx = profile[R.sendSide(s.action)].filter(f => f.kind === 'data' &&
            !(s.action === 'answer' && profile.state?.bindings.some(b => b.target === f.name)));
        const options = fields => fields.map(f => [f.name, f.name + ' · ' + f.size + ' B']);
        function line(...items) {
            const el = node('div');
            el.className = 'studio-line';
            el.append(...items);
            panel.append(el);
        }
        function maps(key, fields, title) {
            const items = s[key];
            items.forEach((item, i) => {
                const field = select(title, options(fields), item.field, name => {
                    item.field = name;
                    if (item.value !== undefined) item.value = fields.find(f => f.name === name).value;
                    render();
                });
                const kind = item.value === undefined ? 'key' : 'value';
                const source = select('填入来源', [['value', '固定 HEX'], ['key', '之前保存的变量']], kind, k => {
                    items[i] = { field: item.field, [k]: '' };
                    render();
                });
                const value = input(kind === 'key' ? '变量名' : '填写 HEX', item, kind);
                const f = fields.find(f => f.name === item.field);
                const typed = node('div');
                typed.className = 'typed-value';
                typed.hidden = kind !== 'value' || !f?.view;
                if (!typed.hidden) {
                    const mount = () => window.FieldEditor.mount(typed, f.view, f.size, item.value, f.name, hex => {
                        item.value = value.value = hex;
                        changed();
                    });
                    value.addEventListener('input', mount);
                    mount();
                }
                line(title, ...(key === 'save' ? [field, '→', value] : [source, value, '→', field, typed]),
                    button('移除', () => { items.splice(i, 1); changed(); render(); }));
            });
            const add = button('＋ ' + title, () => {
                const f = fields.find(f => !items.some(it => it.field === f.name)) || fields[0];
                items.push(key === 'fill' ? { field: f.name, value: f.value } : { field: f.name, key: '' });
                changed();
                render();
            });
            add.disabled = items.length >= 64 || !fields.length;
            return add;
        }
        const buttons = [];
        if (s.action === 'ask' && s.expect !== undefined) {
            const expected = input('整帧 HEX 或字段 JSON', s, 'expect');
            expected.className = 'flow-expect';
            line('批量预期', expected, button('移除', () => { delete s.expect; changed(); render(); }));
        }
        if (R.incoming(s.action)) {
            const field = select('核对接收字段', [['', '不额外核对'], ...options(rx)], s.check?.field || '', name => {
                s.check = name ? { field: name, value: '' } : null;
                render();
            });
            const controls = [label('接收核对 ', field)];
            if (s.check) {
                const kind = s.check.key !== undefined ? 'key' : 'value';
                controls.push(select('预期来源', [['value', '等于 HEX'], ['key', '等于变量']], kind, k => {
                    s.check = { field: s.check.field, [k]: '' };
                    render();
                }), input(kind === 'key' ? '已有变量名' : '预期 HEX', s.check, kind));
            }
            line(...controls);
            buttons.push(maps('save', rx, '接收后保存'));
        }
        if (R.active(s.action)) {
            const counters = tx.filter(f => f.size <= 8);
            const field = select('递增字段', [['', '不递增'], ...options(counters)], s.counter?.field || '', name => {
                s.counter = name ? { field: name, order: 'be' } : null;
                render();
            });
            const controls = [label('请求递增 ', field)];
            if (s.counter) controls.push(select('递增字节序', [['be', '大端'], ['le', '小端']], s.counter.order, v => { s.counter.order = v; }));
            line(...controls);
        }
        if (R.active(s.action) || s.action === 'answer') buttons.push(maps('fill', tx, '发送前填入'));
        line(...buttons, node('span', '同名变量按原始字节传递，字段宽度须一致。'));
        if (s.action === 'publish') line('推送只发送响应帧。递增和填入作用于构造响应的请求字段，在线状态在每次发送前读取。');
        function move(title, to, copy = false) {
            const b = button(title, () => {
                R.rearrange(steps, expanded, to, copy);
                expanded = to;
                page = Math.floor(to / pageSize);
                changed();
                render();
            });
            b.disabled = copy ? steps.length >= 200 : to < 0 || to >= steps.length;
            return b;
        }
        line(move('上移', expanded - 1), move('下移', expanded + 1), move('复制此步', expanded + 1, true));
        return panel;
    }

    function render() {
        const pages = Math.ceil(steps.length / pageSize);
        page = Math.max(0, Math.min(page, pages - 1));
        prev.hidden = next.hidden = pageLabel.hidden = pages <= 1;
        prev.disabled = page === 0;
        next.disabled = page + 1 >= pages;
        pageLabel.textContent = (page + 1) + ' / ' + pages;
        const fragment = document.createDocumentFragment();
        const profiles = library();
        if (!steps.length) fragment.append(node('p', '添加步骤，或从右上角载入示例。'));
        const targets = steps.map((_, i) => [String(i + 1), '第 ' + (i + 1) + ' 步']);
        const profileOptions = profiles.map(p => [p.name, p.name]);
        const successOptions = [['next', '下一步'], ['end', '结束'], ...targets];
        const failureOptions = [['fail', '报错停止'], ...targets];
        const first = page * pageSize;
        steps.slice(first, first + pageSize).forEach((s, offset) => {
            const i = first + offset;
            const row = node('div');
            row.className = 'flow-grid flow-row';
            const profile = profiles.find(p => p.name === s.template);
            const actions = Object.entries(R.actions).filter(([key]) => R.supports(profile, key));
            const action = select('本端动作', actions, s.action, value => reset(s.template, value));
            const template = select('协议模板', profileOptions, s.template, value => reset(value, s.action));
            async function reset(name, type) {
                if (!R.supports(profiles.find(p => p.name === name), type)) type = R.active(type) ? 'send' : 'receive';
                if ((s.save.length || s.fill.length || s.counter || s.check || s.expect) && !await window.confirmAction('更换动作或模板会清除此步的字段配置，继续吗？')) {
                    action.value = s.action;
                    template.value = s.template;
                    return false;
                }
                steps[i] = { ...R.step(name, type), next: s.next, failure: s.failure,
                    delay: R.active(type) ? s.delay : 0, timeout: type === 'ask' && !s.timeout ? 3000 : s.timeout };
                render();
            }
            const delay = input('发送前等待', s, 'delay', true);
            delay.disabled = !R.active(s.action);
            const timeout = input('超时', s, 'timeout', true);
            timeout.disabled = !R.incoming(s.action);
            function link(key) {
                const success = key === 'next';
                // 旧方案的失败“结束”和“报错停止”都按失败退出。
                const value = !success && s[key] === 'end' ? 'fail' : String(s[key]);
                return select(success ? '成功跳转' : '失败跳转', success ? successOptions : failureOptions, value,
                    v => { s[key] = Number(v) || v; });
            }
            const failure = link('failure');
            failure.disabled = timeout.disabled;
            const n = s.save.length + s.fill.length + Number(!!s.counter) + Number(!!s.check) + Number(!!s.expect);
            const toggle = button('字段' + (n ? ' ' + n : ''), () => { expanded = expanded === i ? -1 : i; render(); });
            toggle.setAttribute('aria-expanded', expanded === i);
            const remove = button('×', async () => {
                if (steps.some((r, j) => i !== j && [r.next, r.failure].includes(i + 1))) return status('请先修改指向此步的跳转', true);
                if (!await window.confirmAction('删除第 ' + (i + 1) + ' 步？')) return;
                steps.splice(i, 1);
                for (const r of steps) for (const k of ['next', 'failure']) if (r[k] > i + 1) r[k]--;
                expanded = -1;
                changed();
                render();
            });
            remove.title = '删除此步';
            const tools = node('div');
            tools.append(toggle, remove);
            row.append(node('strong', String(i + 1)), action, template, delay, timeout, link('next'), failure, tools);
            fragment.append(row);
            if (expanded === i) fragment.append(advanced(s, profile));
        });
        rows.replaceChildren(fragment);
    }
    return { show(items, last = false) {
        if (steps !== items) { expanded = -1; page = 0; }
        if (last) page = Math.floor((items.length - 1) / pageSize);
        steps = items;
        render();
    } };
};
