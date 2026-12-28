// 工程量使用定点十进制运算。模板中的 value 仍然是原始 HEX 字节。
(() => {
    // 64 位原始值与 32 位十进制系数相乘，工程量整数部分可能达到 52 位。
    const decimal = (text, maxDigits = 32) => {
        if (typeof text !== 'string' || !/^[+-]?\d{1,52}(\.\d{1,12})?$/.test(text) ||
            text.split('.')[0].replace(/^[+-]/, '').length > maxDigits) {
            throw new Error(`请输入十进制数，最多 ${maxDigits} 位整数和 12 位小数`);
        }
        const [whole, fraction = ''] = text.split('.');
        return { n: BigInt(whole + fraction), digits: fraction.length };
    };
    const align = (value, digits) => value.n * 10n ** BigInt(digits - value.digits);
    function format(n, digits) {
        const sign = n < 0n ? '-' : '';
        const s = (n < 0n ? -n : n).toString().padStart(digits + 1, '0');
        if (!digits) return sign + s;
        return sign + (s.slice(0, -digits) + '.' + s.slice(-digits)).replace(/\.?0+$/, '');
    }

    function normalize(view, width) {
        if (!Number.isInteger(width) || width < 1 || width > 8) throw new Error('字段格式支持 1 至 8 字节');
        const { kind, order } = view;
        if (!['be', 'le'].includes(order)) throw new Error('请选择字节序');
        if (kind === 'scale') {
            const { signed, scale, offset, unit } = view;
            if (typeof signed !== 'boolean') throw new Error('请指定整数符号');
            if (typeof unit !== 'string' || unit.length > 16) throw new Error('单位最多 16 个字符');
            if (decimal(scale).n === 0n) throw new Error('比例系数不能为零');
            decimal(offset);
            return { kind, order, signed, scale, offset, unit };
        }
        if (!['enum', 'bits'].includes(kind)) throw new Error('不支持的字段格式');
        if (!Array.isArray(view.items) || !view.items.length || view.items.length > 128) {
            throw new Error('请设置 1 至 128 个选项');
        }
        const limit = kind === 'bits' ? BigInt(width * 8) : 1n << BigInt(width * 8);
        const codes = new Set();
        const labels = new Set();
        const items = view.items.map(({ code, label }) => {
            if (typeof code !== 'string' || !/^\d{1,20}$/.test(code) || BigInt(code) >= limit) {
                throw new Error('编号须为 0 至 ' + (limit - 1n) + ' 的十进制整数');
            }
            code = BigInt(code).toString();
            if (typeof label !== 'string' || !label.trim() || label.length > 48 || /[\r\n]/.test(label)) {
                throw new Error('选项名称需要 1 至 48 个字符');
            }
            label = label.trim();
            if (codes.has(code) || labels.has(label)) throw new Error('选项编号和名称不能重复');
            codes.add(code);
            labels.add(label);
            return { code, label };
        }).sort((a, b) => BigInt(a.code) < BigInt(b.code) ? -1 : 1);
        return { kind, order, items };
    }

    function toEngineering(raw, view) {
        const scale = decimal(view.scale);
        const offset = decimal(view.offset);
        const digits = Math.max(scale.digits, offset.digits);
        return format(BigInt(raw) * align(scale, digits) + align(offset, digits), digits);
    }

    function toInteger(text, view) {
        const value = decimal(text.trim(), 52);
        const scale = decimal(view.scale);
        const offset = decimal(view.offset);
        const digits = Math.max(value.digits, scale.digits, offset.digits);
        const delta = align(value, digits) - align(offset, digits);
        const step = align(scale, digits);
        if (delta % step !== 0n) throw new Error('数值无法按比例系数 ' + view.scale + ' 精确表示');
        return (delta / step).toString();
    }

    const api = { normalize, toEngineering, toInteger };
    if (typeof module !== 'undefined') module.exports = api;
    if (typeof window !== 'undefined') window.FieldValues = api;
})();
