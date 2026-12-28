// 组帧表和在线设备面板共享值控件。未标注的位保留原值。
(() => {
    const P = window.Protocol;
    const $ = id => document.getElementById(id);
    const dialog = $('field-settings');
    const kind = $('view-kind');
    let field;
    let commit;

    function renderOptions() {
        const scaled = kind.value === 'scale';
        $('view-numeric').hidden = !scaled;
        $('view-mapping').hidden = scaled || !kind.value;
        $('view-endian').hidden = !kind.value;
        $('view-help').textContent = kind.value === 'bits'
            ? '每行填写 位号=名称。Bit 0 是最低位，未配置的位保留原值。'
            : '每行填写 十进制编号=名称。遇到未知编号时保留原始值。';
    }
    kind.onchange = renderOptions;
    $('view-cancel').onclick = () => dialog.close();
    $('view-apply').onclick = () => {
        try {
            let view;
            if (kind.value) {
                const spec = { kind: kind.value, order: $('view-order').value };
                if (kind.value === 'scale') {
                    spec.signed = $('view-signed').value === 'signed';
                    spec.scale = $('view-scale').value.trim();
                    spec.offset = $('view-offset').value.trim();
                    spec.unit = $('view-unit').value.trim();
                } else {
                    spec.items = $('view-items').value.split(/\r?\n/).filter(s => s.trim()).map(line => {
                        const i = line.indexOf('=');
                        if (i < 1) throw new Error('请按 编号=名称 填写每一行');
                        return { code: line.slice(0, i).trim(), label: line.slice(i + 1).trim() };
                    });
                }
                view = window.FieldValues.normalize(spec, field.size);
            }
            if (view) field.view = view;
            else delete field.view;
            dialog.close();
            commit();
        } catch (err) {
            $('view-error').textContent = err.message;
        }
    };

    function configure(f, done) {
        field = f;
        commit = done;
        const view = f.view || {};
        $('view-title').textContent = (f.name || '新字段') + ' · ' + f.size + ' B';
        kind.value = view.kind || '';
        $('view-order').value = view.order || 'be';
        $('view-signed').value = view.signed ? 'signed' : 'unsigned';
        $('view-scale').value = view.scale ?? '1';
        $('view-offset').value = view.offset ?? '0';
        $('view-unit').value = view.unit ?? '';
        $('view-items').value = ['enum', 'bits'].includes(view.kind)
            ? view.items.map(item => item.code + '=' + item.label).join('\n') : '';
        $('view-error').textContent = '';
        renderOptions();
        dialog.showModal();
    }

    function mount(host, view, width, raw, title, onChange) {
        host.replaceChildren();
        if (!view) return;
        const message = document.createElement('small');
        message.className = 'value-error';
        let initial;
        try {
            view = window.FieldValues.normalize(view, width);
            if (P.parse(raw).length !== width) throw new Error('请先补齐 HEX');
            initial = P.fieldValue(raw, view);
        } catch (err) {
            message.textContent = err.message;
            host.append(message);
            return;
        }

        function emit(text) {
            let wire;
            try {
                wire = P.encodeField(text, view, width);
            } catch (err) {
                message.textContent = err.message;
                onChange('');
                return;
            }
            message.textContent = '';
            onChange(wire);
        }
        if (view.kind === 'scale') {
            const input = document.createElement('input');
            input.type = 'text';
            input.maxLength = 68;
            input.setAttribute('aria-label', title + ' 工程量');
            input.value = initial;
            input.oninput = () => emit(input.value);
            const unit = document.createElement('span');
            unit.textContent = view.unit;
            host.append(input, unit);
        } else if (view.kind === 'enum') {
            const select = document.createElement('select');
            select.setAttribute('aria-label', title + ' 枚举');
            for (const item of view.items) select.add(new window.Option(item.label + ' · ' + item.code, item.code));
            if (!view.items.some(item => item.code === initial)) {
                select.add(new window.Option('未知枚举 · ' + initial, initial));
            }
            select.value = initial;
            select.onchange = () => emit(select.value);
            host.append(select);
        } else {
            let n = BigInt(initial);
            for (const item of view.items) {
                const label = document.createElement('label');
                const box = document.createElement('input');
                box.type = 'checkbox';
                const mask = 1n << BigInt(item.code);
                box.checked = Boolean(n & mask);
                box.onchange = () => {
                    n = box.checked ? n | mask : n & ~mask;
                    emit(n.toString());
                };
                label.title = 'Bit ' + item.code;
                label.append(box, item.label);
                host.append(label);
            }
        }
        host.append(message);
    }
    window.FieldEditor = { configure, mount };
})();
