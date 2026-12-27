// 声明式定长二进制协议。主进程和渲染进程共用，不执行模板中的代码。
(() => {
    const algorithms = {
        xor: ['异或 XOR8', 1], sum: ['累加 SUM8', 1], lrc: ['补码 LRC8', 1],
        sum16: ['累加 SUM16', 2], modbus: ['CRC16/MODBUS', 2], ccitt: ['CRC16/CCITT-FALSE', 2]
    };

    function checksum(kind, bytes) {
        if (kind === 'modbus' || kind === 'ccitt') {
            let crc = 0xffff;
            for (const byte of bytes) {
                if (kind === 'modbus') {
                    crc ^= byte;
                    for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ (crc & 1 ? 0xa001 : 0);
                } else {
                    crc ^= byte << 8;
                    for (let i = 0; i < 8; i++) crc = ((crc << 1) ^ (crc & 0x8000 ? 0x1021 : 0)) & 0xffff;
                }
            }
            return crc;
        }
        if (!Object.hasOwn(algorithms, kind)) throw new Error('未知校验算法');
        let result = 0;
        for (const byte of bytes) result = kind === 'xor' ? result ^ byte : result + byte;
        if (kind === 'lrc') result = -result;
        return result & (kind === 'sum16' ? 0xffff : 0xff);
    }

    function hex(bytes) {
        return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join(' ').toUpperCase();
    }

    function parse(text) {
        if (typeof text !== 'string') throw new Error('请输入 HEX 字节');
        const value = text.replace(/\s/g, '');
        if (!value || value.length % 2 || !/^[a-f0-9]+$/i.test(value) || value.length > 8192) {
            throw new Error('请输入完整 HEX 字节，最多 4096 字节');
        }
        return Uint8Array.from(value.match(/../g), b => parseInt(b, 16));
    }

    function integer(value, field) {
        if (value >= 256 ** field.size) throw new Error(field.name + ' 的长度值超出字节宽度');
        const bytes = new Uint8Array(field.size);
        for (let i = 0; i < field.size; i++) {
            bytes[field.order === 'le' ? i : field.size - 1 - i] = value & 255;
            value >>>= 8;
        }
        return bytes;
    }

    function compileFrame(rows, request) {
        if (!Array.isArray(rows) || !rows.length || rows.length > 64) throw new Error('每帧需要 1 至 64 个字段');
        const names = new Set();
        let size = 0;
        const fields = rows.map(row => {
            const f = { ...row, offset: size, bytes: undefined };
            if (typeof f.name !== 'string' || !f.name.trim() || names.has(f.name) || f.name.length > 48) {
                throw new Error('字段名不能为空、重复或超过 48 个字符');
            }
            names.add(f.name);
            if (!Number.isInteger(f.size) || f.size < 1 || (size += f.size) > 4096) {
                throw new Error(f.name + ' 宽度须为正整数，整帧最多 4096 字节');
            }
            if (f.kind === 'fixed' || f.kind === 'data') {
                try { f.bytes = parse(f.value); } catch (err) { throw new Error(f.name + ' · ' + err.message); }
                if (f.bytes.length !== f.size) throw new Error(f.name + ' 需要 ' + f.size + ' 字节');
            } else if (f.kind === 'copy') {
                const source = request?.fields.find(r => r.name === f.source);
                if (!source || source.size !== f.size) throw new Error(f.name + ' 需要选择等宽的请求字段');
                f.sourceOffset = source.offset;
            } else if (f.kind === 'length' || f.kind === 'check') {
                if (!['le', 'be'].includes(f.order)) throw new Error(f.name + ' 字节序无效');
                if (f.kind === 'length' && ![1, 2, 4].includes(f.size)) throw new Error('长度字段支持 1、2 或 4 字节');
                if (f.kind === 'check' && (!Object.hasOwn(algorithms, f.algorithm) || algorithms[f.algorithm][1] !== f.size)) {
                    throw new Error(f.name + ' 校验算法与宽度不匹配');
                }
            } else throw new Error(f.name + ' 类型无效');
            return f;
        });

        const base = new Uint8Array(size);
        const checks = fields.filter(f => f.kind === 'check');
        const copies = fields.filter(f => f.kind === 'copy');
        function boundary(name, end) {
            if (!name) return null;
            const field = fields.find(f => f.name === name);
            if (!field) throw new Error('范围引用的字段不存在：' + name);
            return field.offset + (end ? field.size - 1 : 0);
        }
        for (const f of fields) {
            if (f.bytes) base.set(f.bytes, f.offset);
            if (!['length', 'check'].includes(f.kind)) continue;
            if (f.range === 'field') {
                f.start = boundary(f.startField, false);
                f.end = boundary(f.endField, true);
            } else if (f.range != null && f.range !== 'byte') throw new Error('未知范围类型');
            f.start = f.start ?? 0;
            f.end = f.end ?? (f.kind === 'length' ? size - 1 : f.offset - 1);
            if (![f.start, f.end].every(Number.isInteger) || f.start < 0 || f.start > f.end || f.end >= size) {
                throw new Error(f.name + ' 范围无效，请检查起止偏移');
            }
            if (f.kind === 'length') base.set(integer(f.end - f.start + 1, f), f.offset);
            else if (checks.some(c => f.start < c.offset + c.size && f.end >= c.offset)) {
                throw new Error(f.name + ' 的计算范围不能包含校验字段');
            }
        }

        const checkBytes = (f, bytes) => integer(checksum(f.algorithm, bytes.subarray(f.start, f.end + 1)), f);
        function build(input) {
            const bytes = base.slice();
            for (const f of copies) {
                if (!input || input.length !== request.size) throw new Error('缺少完整请求帧');
                bytes.set(input.subarray(f.sourceOffset, f.sourceOffset + f.size), f.offset);
            }
            for (const f of checks) bytes.set(checkBytes(f, bytes), f.offset);
            return bytes;
        }

        // 数据项按宽度提取。回填字段在提供对应请求时额外比对。
        function mismatch(bytes, input, describe = true) {
            if (bytes.length !== size) return !describe || `帧长应为 ${size} B，实际 ${bytes.length} B`;
            for (const f of fields) {
                if (f.kind === 'data' || (f.kind === 'copy' && !input)) continue;
                let expected = base.subarray(f.offset, f.offset + f.size);
                if (f.kind === 'check') expected = checkBytes(f, bytes);
                if (f.kind === 'copy') expected = input.subarray(f.sourceOffset, f.sourceOffset + f.size);
                if (expected.some((b, i) => b !== bytes[f.offset + i])) {
                    if (!describe) return true;
                    return `${f.name} 不匹配，期望 ${hex(expected)}，实际 ${hex(bytes.subarray(f.offset, f.offset + f.size))}`;
                }
            }
            return '';
        }
        const matches = bytes => !mismatch(bytes, undefined, false);
        return { size, fields, build, mismatch, matches };
    }

    function compile(profile) {
        if (profile?.version !== 1 || typeof profile.name !== 'string' || !profile.name.trim() || profile.name.length > 48) {
            throw new Error('请使用版本 1 的模板，名称为 1 至 48 个字符');
        }
        const request = compileFrame(profile.request);
        const response = compileFrame(profile.response, request);
        return { name: profile.name, request, response };
    }

    function responder(profiles) {
        if (!Array.isArray(profiles) || !profiles.length || profiles.length > 32) throw new Error('请选择 1 至 32 条规则');
        const rules = profiles.map(compile);
        for (const rule of rules) {
            if (!rule.request.fields.some(f => f.kind === 'fixed')) throw new Error(rule.name + ' 请求至少需要一个固定字段');
        }
        return bytes => {
            const matches = rules.filter(r => r.request.matches(bytes));
            if (!matches.length) return null;
            if (matches.length > 1) return { error: '多条请求规则同时命中，已跳过应答' };
            const rule = matches[0];
            const reply = rule.response.build(bytes);
            if (rules.some(r => r.request.matches(reply))) return { error: '响应也符合请求规则，为避免循环已跳过' };
            return { name: rule.name, reply };
        };
    }

    function example() {
        const common = () => [
            { name: '帧头', size: 1, kind: 'fixed', value: 'AA' },
            { name: '长度', size: 2, kind: 'length', order: 'be' },
            { name: '设备地址', size: 4, kind: 'data', value: '00 00 00 01' }
        ];
        const tail = () => [
            { name: '校验', size: 1, kind: 'check', algorithm: 'xor', order: 'be', range: 'field', startField: '命令字' },
            { name: '帧尾', size: 1, kind: 'fixed', value: '55' }
        ];
        const response = common();
        response[2] = { name: '设备地址', size: 4, kind: 'copy', source: '设备地址' };
        return {
            version: 1, name: '状态查询',
            request: [...common(), { name: '命令字', size: 1, kind: 'fixed', value: '01' }, ...tail()],
            response: [...response, { name: '命令字', size: 1, kind: 'fixed', value: '81' },
                { name: '状态', size: 1, kind: 'data', value: '00' }, ...tail()]
        };
    }

    const api = { algorithms, checksum, hex, parse, compileFrame, compile, responder, example };
    if (typeof module !== 'undefined') module.exports = api;
    if (typeof window !== 'undefined') window.Protocol = api;
})();
