// 声明式定长二进制协议。主进程和渲染进程共用，不执行模板中的代码。
(() => {
    const values = typeof module !== 'undefined' ? require('./field-values') : window.FieldValues;
    const algorithms = {
        xor: ['异或 XOR8', 1], sum: ['累加 SUM8', 1], lrc: ['补码 LRC8', 1],
        sum16: ['累加 SUM16', 2], modbus: ['CRC16/MODBUS', 2], ccitt: ['CRC16/CCITT-FALSE', 2]
    };

    const HEX_TABLE = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, '0').toUpperCase());
    const CRC16_MODBUS_TABLE = new Uint16Array(256);
    const CRC16_CCITT_TABLE = new Uint16Array(256);
    for (let i = 0; i < 256; i++) {
        let modbus = i;
        let ccitt = i << 8;
        for (let j = 0; j < 8; j++) {
            modbus = (modbus >>> 1) ^ (modbus & 1 ? 0xa001 : 0);
            ccitt = ((ccitt << 1) ^ (ccitt & 0x8000 ? 0x1021 : 0)) & 0xffff;
        }
        CRC16_MODBUS_TABLE[i] = modbus;
        CRC16_CCITT_TABLE[i] = ccitt;
    }

    function checksum(kind, bytes) {
        if (typeof kind !== 'string' || !Object.hasOwn(algorithms, kind)) throw new Error('未知校验算法');
        const len = bytes.length;
        if (kind === 'modbus') {
            let crc = 0xffff;
            for (let i = 0; i < len; i++) crc = (crc >>> 8) ^ CRC16_MODBUS_TABLE[(crc ^ bytes[i]) & 0xff];
            return crc;
        }
        if (kind === 'ccitt') {
            let crc = 0xffff;
            for (let i = 0; i < len; i++) crc = ((crc << 8) & 0xffff) ^ CRC16_CCITT_TABLE[((crc >>> 8) ^ bytes[i]) & 0xff];
            return crc;
        }
        let result = 0;
        if (kind === 'xor') {
            for (let i = 0; i < len; i++) result ^= bytes[i];
            return result & 0xff;
        }
        for (let i = 0; i < len; i++) result += bytes[i];
        if (kind === 'lrc') result = -result;
        return result & (kind === 'sum16' ? 0xffff : 0xff);
    }

    function hex(bytes) {
        const len = bytes.length;
        if (!len) return '';
        let out = HEX_TABLE[bytes[0]];
        for (let i = 1; i < len; i++) out += ' ' + HEX_TABLE[bytes[i]];
        return out;
    }

    const nibbles = new Int8Array(128).fill(-1);
    for (let i = 0; i < 16; i++) {
        const digit = i.toString(16);
        nibbles[digit.charCodeAt(0)] = nibbles[digit.toUpperCase().charCodeAt(0)] = i;
    }

    function parse(text) {
        if (typeof text !== 'string') throw new Error('请输入 HEX 字节');
        const invalid = '请输入完整 HEX 字节，最多 4096 字节';
        // 一次扫描完成空白处理、合法性检查和转换，避免逐字节切片。
        const out = new Uint8Array(Math.min(4096, text.length >>> 1));
        let high = -1;
        let count = 0;
        for (let i = 0; i < text.length; i++) {
            const c = text.charCodeAt(i);
            if (c === 32 || (c >= 9 && c <= 13)) continue;
            if (c >= 128 && /\s/.test(text[i])) continue;
            if (c >= 128 || nibbles[c] < 0 || count === 4096) throw new Error(invalid);
            if (high < 0) high = nibbles[c];
            else {
                out[count++] = high * 16 + nibbles[c];
                high = -1;
            }
        }
        if (high >= 0 || !count) throw new Error(invalid);
        return count === out.length ? out : out.subarray(0, count);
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
        // 预览、保存和导入共用诊断，编辑器按结构化位置定位，避免解析中文错误文本。
        function invalid(reason, index, key) {
            const side = request ? 'response' : 'request';
            const name = rows?.[index]?.name;
            const field = typeof name === 'string' && name.trim() ? '「' + name + '」' : '';
            const where = index == null ? '' : ' · 第 ' + (index + 1) + ' 行' + field;
            const label = request ? '响应帧' : '请求帧';
            return Object.assign(new Error(label + where + ' · ' + reason), { side, index, key });
        }
        if (!Array.isArray(rows) || !rows.length || rows.length > 64) throw invalid('每帧需要 1 至 64 个字段');
        const names = new Set();
        let size = 0;
        const fields = rows.map((row, i) => {
            const f = { ...row, offset: size, bytes: undefined };
            if (typeof f.name !== 'string' || !f.name.trim() || names.has(f.name) || f.name.length > 48) {
                throw invalid('字段名不能为空、重复或超过 48 个字符', i, 'name');
            }
            names.add(f.name);
            if (!Number.isInteger(f.size) || f.size < 1 || (size += f.size) > 4096) {
                throw invalid('宽度须为正整数，整帧最多 4096 字节', i, 'size');
            }
            if (f.view != null) {
                if (!['fixed', 'data'].includes(f.kind)) throw invalid('仅固定值和数据项支持字段格式', i, 'kind');
                try { f.view = values.normalize(f.view, f.size); }
                catch (err) { throw invalid(err.message, i, 'value'); }
            }
            if (f.kind === 'fixed' || f.kind === 'data') {
                if (typeof f.value !== 'string' || !f.value.trim()) throw invalid('请填写 ' + f.size + ' 字节 HEX 值', i, 'value');
                try { f.bytes = parse(f.value); }
                catch { throw invalid('请输入完整的 HEX 字节，每字节两位，共 ' + f.size + ' 字节', i, 'value'); }
                if (f.bytes.length !== f.size) throw invalid('需要 ' + f.size + ' 字节，当前 ' + f.bytes.length + ' 字节', i, 'value');
            } else if (f.kind === 'copy') {
                const source = request?.fields.find(r => r.name === f.source);
                if (!source || source.size !== f.size) throw invalid('需要选择等宽的请求字段', i, 'source');
                f.sourceOffset = source.offset;
            } else if (f.kind === 'length' || f.kind === 'check') {
                if (!['le', 'be'].includes(f.order)) throw invalid('字节序无效', i, 'order');
                if (f.kind === 'length' && ![1, 2, 4].includes(f.size)) throw invalid('长度字段支持 1、2 或 4 字节', i, 'size');
                if (f.kind === 'check' && (typeof f.algorithm !== 'string' || !Object.hasOwn(algorithms, f.algorithm) || algorithms[f.algorithm][1] !== f.size)) {
                    throw invalid('校验算法与宽度不匹配', i, 'algorithm');
                }
            } else throw invalid('类型无效', i, 'kind');
            return f;
        });

        const base = new Uint8Array(size);
        const checks = fields.filter(f => f.kind === 'check');
        const copies = fields.filter(f => f.kind === 'copy');
        function boundary(name, end, index) {
            if (name == null || name === '') return null;
            const field = fields.find(f => f.name === name);
            if (!field) throw invalid('范围引用的字段不存在：' + name, index, end ? 'endField' : 'startField');
            return field.offset + (end ? field.size - 1 : 0);
        }
        for (const [i, f] of fields.entries()) {
            if (f.bytes) base.set(f.bytes, f.offset);
            if (!['length', 'check'].includes(f.kind)) continue;
            if (f.range === 'field') {
                f.start = boundary(f.startField, false, i);
                f.end = boundary(f.endField, true, i);
            } else if (f.range != null && f.range !== 'byte') throw invalid('未知范围类型', i, 'range');
            f.start = f.start ?? 0;
            f.end = f.end ?? (f.kind === 'length' ? size - 1 : f.offset - 1);
            if (![f.start, f.end].every(Number.isInteger) || f.start < 0 || f.start > f.end || f.end >= size) {
                throw invalid('范围无效，请检查起止偏移', i, f.range === 'field' ? 'startField' : (f.end >= size ? 'end' : 'start'));
            }
            if (f.kind === 'length') {
                try { base.set(integer(f.end - f.start + 1, f), f.offset); }
                catch (err) { throw invalid(err.message, i, 'size'); }
            } else if (checks.some(c => f.start < c.offset + c.size && f.end >= c.offset)) {
                throw invalid('计算范围不能包含校验字段', i, f.range === 'field' ? 'endField' : 'end');
            }
        }

        function checkValue(f, bytes) {
            return checksum(f.algorithm, bytes.subarray(f.start, f.end + 1));
        }
        function validCheck(f, bytes, sum) {
            if (f.size === 1) return bytes[f.offset] === sum;
            return f.order === 'le'
                ? bytes[f.offset] === (sum & 255) && bytes[f.offset + 1] === (sum >>> 8)
                : bytes[f.offset] === (sum >>> 8) && bytes[f.offset + 1] === (sum & 255);
        }
        function build(input, overrides = []) {
            const bytes = base.slice();
            for (const f of copies) {
                if (!input || input.length !== request.size) throw new Error('缺少完整请求帧');
                bytes.set(input.subarray(f.sourceOffset, f.sourceOffset + f.size), f.offset);
            }
            for (const { offset, value } of overrides) bytes.set(value, offset);
            for (const f of checks) {
                const sum = checkValue(f, bytes);
                if (f.size === 1) bytes[f.offset] = sum;
                else {
                    const le = f.order === 'le';
                    bytes[f.offset] = le ? sum : sum >>> 8;
                    bytes[f.offset + 1] = le ? sum >>> 8 : sum;
                }
            }
            return bytes;
        }

        // 路由时先检查已知字节，只有候选规则才需要遍历载荷计算校验。
        const known = fields.filter(f => f.kind === 'fixed' || f.kind === 'length');
        function matches(bytes) {
            if (bytes.length !== size) return false;
            for (let k = 0; k < known.length; k++) {
                const f = known[k];
                const end = f.offset + f.size;
                for (let i = f.offset; i < end; i++) {
                    if (base[i] !== bytes[i]) return false;
                }
            }
            for (let k = 0; k < checks.length; k++) {
                const f = checks[k];
                if (!validCheck(f, bytes, checkValue(f, bytes))) return false;
            }
            return true;
        }

        // 成功路径按偏移比较。仅在失败时切片和格式化诊断文本。
        const inspected = fields.filter(f => f.kind !== 'data');
        function mismatch(bytes, input, unknownSources) {
            if (bytes.length !== size) return `帧长应为 ${size} B，实际 ${bytes.length} B`;
            for (const f of inspected) {
                let expected;
                if (f.kind === 'check') {
                    const sum = checkValue(f, bytes);
                    if (validCheck(f, bytes, sum)) continue;
                    expected = integer(sum, f);
                } else {
                    const copy = f.kind === 'copy';
                    if (copy && (!input || unknownSources?.has(f.source))) continue;
                    const source = copy ? input : base;
                    const offset = copy ? f.sourceOffset : f.offset;
                    let i = 0;
                    while (i < f.size && source[offset + i] === bytes[f.offset + i]) i++;
                    if (i === f.size) continue;
                    expected = source.subarray(offset, offset + f.size);
                }
                return `${f.name} 不匹配，期望 ${hex(expected)}，实际 ${hex(bytes.subarray(f.offset, f.offset + f.size))}`;
            }
            return '';
        }
        return { size, fields, build, mismatch, matches };
    }

    function compileState(state, request, response) {
        if (!Array.isArray(state?.bindings) || !state.bindings.length || state.bindings.length > 16) {
            throw new Error('每条规则需要 1 至 16 个状态变量');
        }
        const device = request.fields.find(f => f.name === state.device && ['fixed', 'data'].includes(f.kind));
        if (!device || device.size > 32) throw new Error('请在设备状态中选择请求地址字段，最多 32 字节');
        const keys = new Set();
        const targets = new Set();
        const bindings = state.bindings.map(({ key, source, target }) => {
            if (typeof key !== 'string' || !key.trim() || key !== key.trim() || key.length > 32 || keys.has(key)) {
                throw new Error('状态变量名须为 1 至 32 个字符，不能重复或带首尾空格');
            }
            keys.add(key);
            const from = request.fields.find(f => f.name === source && ['fixed', 'data'].includes(f.kind));
            if (!response && (target || !source)) throw new Error(key + ' · 仅请求模板须选择请求写入字段，不能绑定响应读取');
            const to = response?.fields.find(f => f.name === target && f.kind === 'data');
            if ((!from && !to) || (source && !from) || (target && !to)) {
                throw new Error(key + ' 需要有效的请求来源或响应数据项');
            }
            if (to && targets.has(target)) throw new Error(target + ' 只能绑定一个状态变量');
            if (to) targets.add(target);
            const width = (from || to).size;
            if (width > 64 || (to && width !== to.size)) throw new Error(key + ' 的读写宽度必须一致且不超过 64 字节');
            return { key, from, to, width };
        });
        return { device, bindings };
    }

    function compile(profile) {
        if (![1, 2].includes(profile?.version)) throw new Error('请使用版本 1 或 2 的模板');
        if (typeof profile.name !== 'string' || !profile.name.trim() || profile.name.length > 48) {
            throw new Error('模板名称需要 1 至 48 个字符');
        }
        const request = compileFrame(profile.request);
        // 仅显式 null 表示单向协议。缺失、空数组或残缺的响应不能悄悄变成只发不验。
        const response = profile.response === null ? null : compileFrame(profile.response, request);
        if (profile.version === 1 && profile.state != null) throw new Error('设备状态需要版本 2 模板');
        let state = null;
        if (profile.version === 2) {
            try { state = compileState(profile.state, request, response); }
            catch (err) { throw Object.assign(new Error('设备状态 · ' + err.message), { section: 'state' }); }
        }
        return { name: profile.name, request, response, state };
    }

    // 会话内按地址和变量名共享状态。先计算候选值，再通过循环检查，最后统一提交。
    function responder(profiles, { summaries = false, services = null } = {}) {
        if (!Array.isArray(profiles) || !profiles.length || profiles.length > 32) throw new Error('请选择 1 至 32 条规则');
        return compiledResponder(profiles.map(compile), { summaries, services });
    }

    // 已经编译的步骤、自动应答与状态操作共用字段定义。按名称和长度分别建索引。
    function compiledResponder(rules, { summaries = false, services = null } = {}) {
        const byName = services && new Map(rules.map(rule => [rule.name, rule]));
        const schema = new Map();
        const memory = new Map();
        const rulesBySize = new Map();
        for (const rule of rules) {
            if ((rule.response || rule.state) && !rule.request.fields.some(f => f.kind === 'fixed')) {
                throw new Error(rule.name + ' 请求至少需要一个固定字段');
            }
            const bucket = rulesBySize.get(rule.request.size);
            if (bucket) bucket.push(rule);
            else rulesBySize.set(rule.request.size, [rule]);
            if (!rule.state) continue;
            for (const { key, width, to } of rule.state.bindings) {
                const addrSize = rule.state.device.size;
                const prior = schema.get(key);
                const initial = to && hex(to.bytes);
                if (prior && (prior.width !== width || prior.addrSize !== addrSize ||
                    (initial && prior.initial && initial !== prior.initial))) {
                    throw new Error(key + ' 在不同规则中的地址宽度、变量宽度或初始值不一致');
                }
                const item = prior || { width, addrSize, fixed: [] };
                if (to) {
                    if (item.view && to.view && JSON.stringify(item.view) !== JSON.stringify(to.view)) {
                        throw new Error(key + ' 在不同响应中的字段格式不一致');
                    }
                    item.view ??= to.view;
                    item.initial = initial;
                    const device = rule.state.device;
                    const address = hex(device.bytes);
                    item.address ??= address;
                    if (device.kind === 'data') item.wildcard = true;
                    else if (!item.fixed.includes(address)) item.fixed.push(address);
                }
                schema.set(key, item);
            }
        }
        // 后台只遍历启用的规则，回包循环保护仍覆盖所有模板。
        const routes = services && services.size < rules.length
            ? new Map(Array.from(rulesBySize, ([size, bucket]) => [size, bucket.filter(r => services.has(r.name))]))
            : rulesBySize;
        function respond(bytes, criteria, expected) {
            const candidates = routes.get(bytes.length);
            if (!candidates) return null;
            let rule = null;
            for (let i = 0; i < candidates.length; i++) {
                if (candidates[i].request.matches(bytes)) {
                    if (rule) return { error: '多条请求规则同时命中，已跳过应答' };
                    rule = candidates[i];
                }
            }
            if (!rule) return null;
            checkExpectation(rule.response, expected, criteria);
            return buildReply(rule, bytes, criteria);
        }

        function buildReply(rule, bytes, criteria, overrides = []) {
            // 离线断言先校验字段定义，错误的用例不能改写后续步骤读取的状态。
            const checks = summaries && criteria ? fieldChecks(rule.response, criteria) : null;
            const updates = [];
            if (rule.state) {
                const { device, bindings } = rule.state;
                const address = hex(bytes.subarray(device.offset, device.offset + device.size));
                let newKeys = 0;
                for (const { key, from, to } of bindings) {
                    const id = address + ':' + key;
                    const value = from
                        ? Uint8Array.from(bytes.subarray(from.offset, from.offset + from.size))
                        : memory.get(id)?.value || to.bytes;
                    if (from) {
                        if (!memory.has(id)) newKeys++;
                        updates.push({ id, address, key, value });
                    }
                    if (to) overrides.push({ offset: to.offset, value });
                }
                if (memory.size + newKeys > 1024) {
                    return { error: '已达到 1024 个地址与变量组合，请重置设备状态' };
                }
            }
            const reply = rule.response ? rule.response.build(bytes, overrides) : null;
            const replyCandidates = reply && rulesBySize.get(reply.length);
            if (replyCandidates) {
                for (let i = 0; i < replyCandidates.length; i++) {
                    if (replyCandidates[i].response && replyCandidates[i].request.matches(reply)) {
                        return { error: '响应也符合请求规则，为避免循环已跳过' };
                    }
                }
            }
            for (const change of updates) memory.set(change.id, change);
            const result = { name: rule.name, reply };
            if (checks) result.issue = fieldDifference(checks, reply);
            if (summaries) result.summary = reply ? summarize(rule.response, reply) : summarize(rule.request, bytes);
            return result;
        }
        // 步骤指定模板，与后台应答共享设备状态及循环保护。
        if (services) respond.forRule = (name, bytes, overrides) => {
            const rule = byName.get(name);
            if (!rule?.request.matches(bytes)) throw new Error('请求与步骤模板不符');
            return buildReply(rule, bytes, null, overrides);
        };
        respond.hasState = schema.size > 0;
        respond.snapshot = () => Array.from(memory.values(), ({ address, key, value }) => ({ address, key, value: hex(value) }));
        // 仅暴露可被查询的变量。限制固定设备地址，避免写入永远无法读回的记录。
        respond.variables = () => Array.from(schema, ([key, item]) => ({
            key, width: item.width, addrSize: item.addrSize, initial: item.initial, view: item.view,
            address: item.address, fixed: item.wildcard ? [] : [...item.fixed]
        })).filter(item => item.initial !== undefined);
        respond.edit = ({ address, key, value, expected }) => {
            const item = schema.get(key);
            if (!item?.initial) throw new Error('请选择运行中可读取的变量');
            const addr = parse(address);
            if (addr.length !== item.addrSize) throw new Error('设备地址需要 ' + item.addrSize + ' 字节');
            address = hex(addr);
            if (!item.wildcard && !item.fixed.includes(address)) throw new Error('没有匹配此地址的查询规则');
            const id = address + ':' + key;
            const prior = memory.get(id);
            const actual = prior ? hex(prior.value) : null;
            if (actual !== expected) throw new Error('设备状态已改变，请刷新快照后再应用');
            if (value === null) {
                memory.delete(id);
            } else {
                const bytes = parse(value);
                if (bytes.length !== item.width) throw new Error(key + ' 需要 ' + item.width + ' 字节');
                if (!prior && memory.size >= 1024) throw new Error('状态已满，请先恢复部分变量');
                memory.set(id, { id, address, key, value: bytes });
            }
            return { address, key, before: actual ?? item.initial, after: value === null ? item.initial : hex(memory.get(id).value) };
        };
        respond.reset = () => memory.clear();
        return respond;
    }

    function scenarioLines(text) {
        const lines = text.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
        if (!lines.length || lines.length > 200) throw new Error('请输入 1 至 200 条请求');
        return lines;
    }

    function parseStep(line) {
        const separator = line.indexOf('=>');
        if (separator < 0) return { input: parse(line), expected: null };
        const input = parse(line.slice(0, separator));
        const text = line.slice(separator + 2).trim();
        if (text.startsWith('{')) {
            let criteria;
            try { criteria = JSON.parse(text); }
            catch { throw new Error('字段预期请用 JSON，例如 {"工作模式":"02"}'); }
            if (!Object.keys(criteria).length) throw new Error('字段预期不能为空');
            return { input, criteria, expected: null };
        }
        if (text.includes('=>')) throw new Error('每行最多一个 =>');
        return { input, expected: parse(text) };
    }

    function checkExpectation(response, expected, criteria) {
        if (!response && (expected || criteria)) throw new Error('仅请求模板没有响应帧，请移除 => 及响应预期');
    }

    function fieldChecks(response, criteria) {
        return Object.entries(criteria).map(([name, value]) => {
            const field = response.fields.find(f => f.name === name && f.kind === 'data');
            if (!field) throw new Error(name + ' 不是响应数据项');
            const bytes = parse(value);
            if (bytes.length !== field.size) throw new Error(name + ' 预期需要 ' + field.size + ' 字节');
            return { field, raw: hex(bytes) };
        });
    }

    function fieldDifference(checks, bytes) {
        for (const { field, raw } of checks) {
            const actual = hex(bytes.subarray(field.offset, field.offset + field.size));
            if (raw === actual) continue;
            const show = value => field.view ? describeField(value, field.view) + ' [' + value + ']' : value;
            return `${field.name} · 偏移 ${field.offset} · 预期 ${show(raw)}，实际 ${show(actual)}`;
        }
        return '';
    }

    function summarize(frame, bytes) {
        return frame.fields.filter(f => f.view).map(f => {
            const raw = hex(bytes.subarray(f.offset, f.offset + f.size));
            return f.name + ' ' + describeField(raw, f.view);
        }).join(' · ');
    }

    function difference(expected, actual, frame) {
        if (!expected) return '';
        let offset = 0;
        while (offset < expected.length && expected[offset] === actual[offset]) offset++;
        if (offset === expected.length && offset === actual.length) return '';
        const field = frame?.fields.find(f => offset >= f.offset && offset < f.offset + f.size);
        const prefix = field ? field.name + ' · ' : '';
        return prefix + `偏移 ${offset} · 预期 ${HEX_TABLE[expected[offset]] ?? '结束'}，实际 ${HEX_TABLE[actual[offset]] ?? '结束'}`;
    }

    function runScenario(profiles, text) {
        const route = responder(profiles, { summaries: true });
        return scenarioLines(text).map(line => {
            try {
                const { input, expected, criteria } = parseStep(line);
                const result = route(input, criteria, expected);
                if (!result) throw new Error('没有匹配的请求，请检查长度、固定值与校验');
                if (result.error) throw new Error(result.error);
                if (!result.reply) {
                    return { name: result.name, requestOnly: true, actual: null, error: '', checked: false, summary: result.summary };
                }
                const issue = difference(expected, result.reply);
                const error = issue ? issue + '\n预期 ' + hex(expected) : result.issue || '';
                return { name: result.name, actual: hex(result.reply), error, checked: !!(expected || criteria), criteria, summary: result.summary };
            } catch (err) {
                return { error: err.message };
            }
        });
    }

    function validatePeer(ip) {
        const octets = typeof ip === 'string' ? ip.split('.') : [];
        if (octets.length !== 4 || octets.some(n => !/^(0|[1-9]\d{0,2})$/.test(n) || Number(n) > 255)
            || Number(octets[0]) === 0 || Number(octets[0]) >= 224) {
            throw new Error('请指定单个设备的 IPv4 地址');
        }
    }

    function validateTrialOptions({ ip, port, timeout, interval, stopOnFailure, protocol = 'UDP' }) {
        if (!['UDP', 'TCP'].includes(protocol)) throw new Error('实测协议须为 UDP 或 TCP');
        validatePeer(ip);
        if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('目标端口须为 1 至 65535');
        if (!Number.isInteger(timeout) || timeout < 50 || timeout > 60000) throw new Error('超时须为 50 至 60000 ms');
        if (!Number.isInteger(interval) || interval < 0 || interval > 60000) throw new Error('间隔须为 0 至 60000 ms');
        if (typeof stopOnFailure !== 'boolean') throw new Error('请指定失败处理方式');
    }

    // 实测必须先校验整组请求，避免发出前几条控制指令后才发现后续用例有误。
    function planTrial(profiles, text) {
        if (!Array.isArray(profiles) || !profiles.length || profiles.length > 32) throw new Error('请勾选 1 至 32 条规则');
        return planCompiled(profiles.map(compile), text);
    }

    function planCompiled(templates, text) {
        const rules = new Map();
        for (const rule of templates) {
            const size = rule.request.size;
            if (!rules.has(size)) rules.set(size, []);
            rules.get(size).push(rule);
        }
        return scenarioLines(text).map((line, i) => {
            try {
                const { input, expected, criteria } = parseStep(line);
                const sameLength = rules.get(input.length) || [];
                const matches = sameLength.filter(r => r.request.matches(input));
                if (!matches.length) {
                    const hint = sameLength.length === 1 ? sameLength[0].request.mismatch(input) : '请核对帧长、固定值和校验';
                    throw new Error('请求未匹配 · ' + hint);
                }
                if (matches.length > 1) throw new Error('请求同时命中 ' + matches.map(r => r.name).join('、'));
                const { name, request, response } = matches[0];
                checkExpectation(response, expected, criteria);
                if (expected) {
                    const issue = response.mismatch(expected, input);
                    if (issue) throw new Error('预期响应 · ' + issue);
                }
                const checks = criteria ? fieldChecks(response, criteria) : null;
                return { name, request, response, input, expected, checks };
            } catch (err) {
                throw new Error('第 ' + (i + 1) + ' 条 · ' + err.message);
            }
        });
    }

    // 只覆盖选中的请求数据项。每次从原模板重建，自动更新所有校验字段。
    function generateRequests(profile, count, fieldName, order) {
        const { request } = compile(profile);
        if (!Number.isInteger(count) || count < 1 || count > 200) throw new Error('生成数量须为 1 至 200');
        const field = request.fields.find(f => f.name === fieldName);
        if (!fieldName) return Array(count).fill(hex(request.build()));
        if (field?.kind !== 'data' || field.size > 8 || !['be', 'le'].includes(order)) {
            throw new Error('递增字段须为 1 至 8 字节的数据项，请选择字节序');
        }
        const format = 'uint-' + order;
        const first = BigInt(displayValue(field.value, format));
        if (first + BigInt(count) > (1n << BigInt(field.size * 8))) throw new Error(field.name + ' 递增将溢出，请减少数量或调整模板初值');
        return Array.from({ length: count }, (_, i) => {
            const value = parse(encodeValue(String(first + BigInt(i)), format, field.size));
            return hex(request.build(null, [{ offset: field.offset, value }]));
        });
    }

    // 演示协议，所有编码均为本地示例约定。
    function stationExamples() {
        const fixed = (name, value) => ({ name, kind: 'fixed', size: parse(value).length, value });
        const data = (name, value, view) => ({ ...fixed(name, value), kind: 'data', ...(view ? { view } : {}) });
        const mode = value => data('工作模式', value, {
            kind: 'enum', order: 'be',
            items: [{ code: '0', label: '待机' }, { code: '1', label: '本地' }, { code: '2', label: '远程' }]
        });
        const telemetry = () => [
            data('温度', 'FF C9', { kind: 'scale', order: 'be', signed: true, scale: '0.1', offset: '0', unit: '℃' }),
            data('电压', '00 F5', { kind: 'scale', order: 'be', signed: false, scale: '0.1', offset: '0', unit: 'V' }),
            mode('01'),
            data('状态字', '00 03', {
                kind: 'bits', order: 'be',
                items: [{ code: '0', label: '接收锁定' }, { code: '1', label: '时钟同步' },
                    { code: '8', label: '过温告警' }, { code: '9', label: '电源告警' }]
            })
        ];
        const frame = (response, command, payload) => [
            fixed('帧头', 'EB 90'),
            { name: '帧长', size: 2, kind: 'length', order: 'be' },
            ...['站址', '流水号'].map(name => response
                ? { name, size: 2, kind: 'copy', source: name } : data(name, '00 01')),
            fixed('命令', command), ...payload,
            { name: '校验', size: 2, kind: 'check', algorithm: 'modbus', order: 'le', range: 'field', startField: '站址' },
            fixed('帧尾', '0D 0A')
        ];
        const fields = telemetry();
        return [
            {
                version: 2, name: '站控 · 遥测查询',
                request: frame(false, '10', []), response: frame(true, '90', fields),
                state: { device: '站址', bindings: fields.map(f => ({ key: f.name, source: '', target: f.name })) }
            },
            {
                version: 2, name: '站控 · 模式设置',
                request: frame(false, '11', [mode('02')]), response: frame(true, '91', [mode('01')]),
                state: { device: '站址', bindings: [{ key: '工作模式', source: '工作模式', target: '工作模式' }] }
            }
        ];
    }

    function stateExamples() {
        const query = example();
        query.version = 2;
        query.name = '电源查询';
        query.state = { device: '设备地址', bindings: [{ key: '电源', source: '', target: '状态' }] };
        const control = example();
        control.version = 2;
        control.name = '电源设置';
        control.request[3].value = '02';
        control.request.splice(4, 0, { name: '开关', size: 1, kind: 'data', value: '01' });
        control.response[3].value = '82';
        control.state = { device: '设备地址', bindings: [{ key: '电源', source: '开关', target: '状态' }] };
        return [query, control];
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

    // 使用 BigInt 保持 64 位整数精度，HEX 始终采用线上的字节顺序。
    function encodeValue(text, format, width) {
        if (!Number.isInteger(width) || width < 1 || width > 64) throw new Error('变量宽度无效');
        if (format === 'hex') {
            const value = parse(text);
            if (value.length !== width) throw new Error('请输入 ' + width + ' 字节 HEX');
            return hex(value);
        }
        if (!/^(u?int)-(le|be)$/.test(format) || width > 8) throw new Error('整数格式仅支持 1 至 8 字节');
        if (!/^-?\d+$/.test(text.trim())) throw new Error('请输入十进制整数');
        const n = BigInt(text.trim());
        const bits = width * 8;
        const min = format.startsWith('int') ? -(1n << BigInt(bits - 1)) : 0n;
        const max = min + (1n << BigInt(bits)) - 1n;
        if (n < min || n > max) throw new Error(`允许范围 ${min} 至 ${max}`);
        const bytes = parse(BigInt.asUintN(bits, n).toString(16).padStart(width * 2, '0'));
        return hex(format.endsWith('le') ? bytes.reverse() : bytes);
    }

    function displayValue(raw, format) {
        if (format === 'hex') return raw;
        const bytes = parse(raw);
        if (format.endsWith('le')) bytes.reverse();
        const n = BigInt('0x' + hex(bytes).replaceAll(' ', ''));
        return String(format.startsWith('int') ? BigInt.asIntN(bytes.length * 8, n) : n);
    }

    function fieldValue(hexValue, view) {
        const raw = displayValue(hexValue, (view.signed ? 'int-' : 'uint-') + view.order);
        return view.kind === 'scale' ? values.toEngineering(raw, view) : raw;
    }

    function encodeField(text, view, width) {
        const raw = view.kind === 'scale' ? values.toInteger(text, view) : text;
        return encodeValue(raw, (view.signed ? 'int-' : 'uint-') + view.order, width);
    }

    function describeField(hexValue, view) {
        if (!view) return hexValue;
        const value = fieldValue(hexValue, view);
        if (view.kind === 'scale') return (value + ' ' + view.unit).trim();
        if (view.kind === 'enum') return view.items.find(item => item.code === value)?.label ?? '未知枚举 ' + value;
        const labels = [];
        let unknown = BigInt(value);
        for (const { code, label } of view.items) {
            const mask = 1n << BigInt(code);
            if (unknown & mask) labels.push(label);
            unknown &= ~mask;
        }
        if (unknown) labels.push('未定义位 0x' + unknown.toString(16).toUpperCase());
        return labels.join('、') || '无置位';
    }

    function loadLibrary(raw) {
        const valid = [];
        const names = new Set();
        let skipped = 0;
        try {
            const all = JSON.parse(raw ?? '[]');
            if (!Array.isArray(all)) throw new Error('模板库格式不符');
            for (const profile of all) {
                try {
                    compile(profile);
                    if (names.has(profile.name)) { skipped++; continue; }
                    names.add(profile.name);
                    valid.push(profile);
                } catch {
                    skipped++;
                }
            }
        } catch {
            skipped++;
        }
        return { valid, skipped };
    }

    const api = { fieldValue, encodeField, describeField, encodeValue, displayValue, loadLibrary, algorithms, checksum, hex, parse, compileFrame, compile, responder, example, stateExamples, stationExamples, runScenario,
        compiledResponder, fieldChecks, planTrial, planCompiled, validatePeer, validateTrialOptions, generateRequests, summarize, difference, fieldDifference };
    if (typeof module !== 'undefined') module.exports = api;
    if (typeof window !== 'undefined') window.Protocol = api;
})();
