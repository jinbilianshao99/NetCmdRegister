// 面板仅使用主进程返回的已启用规则，避免把未保存的模板当作在线设备。
window.createDevicePanel = ({ api, action, status, log }) => {
    const P = window.Protocol;
    const $ = id => document.getElementById(id);
    const key = $('live-key');
    const address = $('live-address');
    const format = $('live-format');
    const value = $('live-value');
    const preview = $('live-preview');
    let session = null;
    let variables = [];
    let entries = [];
    let sequence = 0;
    const variable = () => variables.find(v => v.key === key.value);

    function lookup() {
        const item = variable();
        const bytes = P.parse(address.value);
        if (bytes.length !== item.addrSize) throw new Error('设备地址需要 ' + item.addrSize + ' 字节');
        const addr = P.hex(bytes);
        if (item.fixed.length && !item.fixed.includes(addr)) throw new Error('设备地址不在已启用的查询规则中');
        const previous = entries.find(e => e.key === item.key && e.address === addr);
        return { key: item.key, address: addr, expected: previous?.value ?? null };
    }

    function renderValue(load = false) {
        const item = variable();
        if (!item) return;
        $('apply-state').disabled = true;
        $('restore-state').disabled = true;
        try {
            const { expected } = lookup();
            const current = expected ?? item.initial;
            $('restore-state').disabled = expected === null;
            if (load) value.value = P.displayValue(current, format.value);
            const wire = P.encodeValue(value.value, format.value, item.width);
            preview.textContent = '当前 ' + current + ' → 新值 ' + wire + ' · 初值 ' + item.initial;
            preview.classList.remove('invalid');
            $('apply-state').disabled = wire === current;
        } catch (err) {
            preview.textContent = err.message;
            preview.classList.add('invalid');
        }
    }

    function selectKey() {
        const item = variable();
        if (!item) return;
        address.value = item.address;
        format.value = 'hex';
        for (const option of format.options) option.disabled = item.width > 8 && option.value !== 'hex';
        renderValue(true);
    }

    function open(config) {
        sequence++;
        session = config?.session ?? null;
        variables = config?.variables ?? [];
        entries = [];
        $('state-editor').hidden = !variables.length;
        key.replaceChildren(...variables.map(v => new window.Option(v.key + ' · ' + v.width + ' B', v.key)));
        $('state-values').textContent = '尚无写入记录，查询使用模板初始值。';
        selectKey();
    }

    async function update(operation = 'snapshot', restore = false) {
        if (!session) return;
        const request = { session, action: operation };
        if (operation === 'edit') {
            Object.assign(request, lookup());
            request.value = restore ? null : P.encodeValue(value.value, format.value, variable().width);
        }
        const ticket = ++sequence;
        const result = await api.deviceState(request);
        if (ticket !== sequence) return;
        entries = result.entries;
        $('state-values').textContent = entries.map(e => e.address + '  ·  ' + e.key + ' = ' + e.value).join('\n')
            || '尚无写入记录，查询使用模板初始值。';
        renderValue(true);
        if (result.change) {
            const { address, key, before, after } = result.change;
            const detail = `手动${restore ? '恢复' : '修改'} · ${address} · ${key} · ${before} → ${after}`;
            log(detail);
            status(detail);
        } else if (operation === 'reset') {
            log('已重置 UDP 模拟设备状态');
            status('全部设备状态已恢复初值');
        } else status('已刷新在线状态');
    }

    key.onchange = selectKey;
    address.oninput = () => renderValue(true);
    format.onchange = () => renderValue(true);
    value.oninput = () => renderValue();
    action('apply-state', () => update('edit'));
    action('restore-state', () => update('edit', true));
    action('refresh-state', () => update());
    action('reset-state', () => {
        if (confirm('将运行中所有设备的变量恢复为模板初值？')) return update('reset');
    });
    return { open, refresh: () => update() };
};
