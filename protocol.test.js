const P = require('./protocol');

describe('独立校验向量', () => {
    test.each([
        ['xor', 0x31], ['sum', 0xdd], ['lrc', 0x23], ['sum16', 0x1dd],
        ['modbus', 0x4b37], ['ccitt', 0x29b1]
    ])('%s · ASCII 123456789', (algorithm, value) => {
        expect(P.checksum(algorithm, Buffer.from('123456789'))).toBe(value);
    });
});

describe('协议模板', () => {
    test('示例，地址回填、状态变化及校验重算', () => {
        const profile = P.example();
        profile.response[4].value = '02';
        const { request, response } = P.compile(profile);
        expect(P.hex(request.build())).toBe('AA 00 0A 00 00 00 01 01 01 55');
        const query = P.parse('AA000A12345678010155');
        expect(request.mismatch(query)).toBe('');
        expect(P.hex(response.build(query))).toBe('AA 00 0B 12 34 56 78 81 02 83 55');
        expect(response.mismatch(response.build(query), request.build())).toMatch(/设备地址/);
    });

    test('移动字段后校验范围仍跟随命令字，长度支持自定偏移和小端', () => {
        const { request } = P.example();
        request.splice(3, 0, { name: '序号', kind: 'data', size: 1, value: 'FF' });
        Object.assign(request[1], { order: 'le', start: 3, end: 8 });
        expect(P.hex(P.compileFrame(request).build())).toBe('AA 06 00 00 00 00 01 FF 01 01 55');
        Object.assign(request[5], { range: 'byte', start: 6, end: 7, algorithm: 'sum' });
        expect(P.hex(P.compileFrame(request).build())).toBe('AA 06 00 00 00 00 01 FF 01 00 55');
    });

    test('CRC16 可按小端发送，支持校验位后方的计算范围', () => {
        const frame = P.compileFrame([
            { name: 'CRC', kind: 'check', algorithm: 'modbus', order: 'le', size: 2, start: 2, end: 10 },
            { name: '参数', kind: 'data', size: 9, value: '313233343536373839' }
        ]);
        expect(P.hex(frame.build())).toBe('37 4B 31 32 33 34 35 36 37 38 39');
        const corrupted = frame.build();
        corrupted[10] ^= 1;
        expect(frame.mismatch(corrupted)).toMatch(/CRC/);
    });

    test('长度超出可用宽度会被拒绝', () => {
        expect(() => P.compileFrame([
            { name: '帧长', kind: 'length', size: 1, order: 'be' },
            { name: '占位', kind: 'data', size: 255, value: '00'.repeat(255) }
        ])).toThrow(/超出/);
    });

    test.each([
        [0, { name: '帧尾' }], [0, { size: 0 }], [1, { end: 10 }], [1, { start: -1 }],
        [1, { order: 'unknown' }], [2, { value: '00' }], [2, { value: 'GG' }],
        [4, { startField: '已删除' }], [4, { endField: '校验' }],
        [4, { algorithm: 'modbus' }], [4, { algorithm: 'unknown' }]
    ])('无效字段 %i %o', (index, change) => {
        const profile = P.example();
        Object.assign(profile.request[index], change);
        expect(() => P.compile(profile)).toThrow();
    });

    test('拒绝回填来源缺失或宽度不符的响应', () => {
        const profile = P.example();
        profile.response[2].source = '命令字';
        expect(() => P.compile(profile)).toThrow(/等宽/);
        profile.response[2].source = 'missing';
        expect(() => P.compile(profile)).toThrow(/等宽/);
    });
});

describe('应答路由', () => {
    test.each(['aa', 'bb000a00000001010155', 'aa000b00000001010155', 'aa000a00000001020255',
        'aa000a00000001010055', 'aa000a00000001010154'])('错误请求 %s 不应答', raw => {
        expect(P.responder([P.example()])(P.parse(raw))).toBeNull();
    });

    test('命中唯一命令并拒绝歧义和循环', () => {
        const a = P.example();
        const b = P.example();
        b.name = '复位查询';
        b.request[3].value = '02';
        const query = P.parse('aa000a00000001020255');
        expect(P.responder([a, b])(query).name).toBe(b.name);
        expect(P.responder([b, b])(query).error).toMatch(/多条/);
        b.response = b.request;
        expect(P.responder([b])(query).error).toMatch(/循环/);
    });
});

test('随附模板能直接使用并回填地址和序号', () => {
    const basic = require('./examples/status-xor.json');
    const sequence = require('./examples/sequence-crc16.json');
    expect(basic).toEqual(P.example());
    const route = P.responder([basic, sequence]);
    const query = P.parse('AA 07 00 00 00 00 01 34 12 01 96 52 55');
    expect(P.hex(route(query).reply)).toBe('AA 08 00 00 00 00 01 34 12 81 00 B3 AE 55');
    const other = P.compile(sequence);
    sequence.request[3].value = 'FF 00';
    const different = P.compile(sequence).request.build();
    const reply = route(different).reply;
    expect(P.hex(reply.slice(7, 9))).toBe('FF 00');
    expect(other.response.mismatch(reply, different)).toBe('');
});

describe('设备状态与批量联调', () => {
    const get1 = P.parse('AA000A00000001010155');
    const get2 = P.parse('AA000A00000002010155');
    const set1 = P.parse('AA000B0000000102010355');

    test('联动示例随包发布，状态按地址隔离，响应先取值再校验', () => {
        const profiles = [require('./examples/power-query.json'), require('./examples/power-set.json')];
        expect(profiles).toEqual(P.stateExamples());
        const run = P.responder(profiles);
        expect(run(get1).reply[8]).toBe(0);
        expect(P.hex(run(set1).reply)).toBe('AA 00 0B 00 00 00 01 82 01 83 55');
        expect(P.hex(run(get1).reply)).toBe('AA 00 0B 00 00 00 01 81 01 80 55');
        expect(run(get2).reply[8]).toBe(0);
        expect(run.snapshot()).toEqual([{ address: '00 00 00 01', key: '电源', value: '01' }]);
        expect(P.responder(profiles)(get1).reply[8]).toBe(0);
        run.reset();
        expect(run(get1).reply[8]).toBe(0);
        expect(run.snapshot()).toEqual([]);
    });

    test('校验错误、规则冲突和响应循环均不能改写变量', () => {
        const [read, write] = P.stateExamples();
        const run = P.responder([read, write]);
        const bad = set1.slice();
        bad[9] = 0;
        expect(run(bad)).toBeNull();
        expect(run.snapshot()).toEqual([]);
        const ambiguous = P.responder([write, write]);
        expect(ambiguous(set1).error).toMatch(/多条/);
        expect(ambiguous.snapshot()).toEqual([]);
        write.response[3].value = '02';
        const cycle = P.responder([write]);
        expect(cycle(set1).error).toMatch(/循环/);
        expect(cycle.snapshot()).toEqual([]);
    });

    test('支持只写绑定和非零默认值，同地址的变量独立', () => {
        const [read, write] = P.stateExamples();
        read.response[4].value = '02';
        write.state.bindings[0].target = '';
        write.state.bindings.push({ key: '命令', source: '命令字', target: '' });
        const run = P.responder([read, write]);
        expect(run(get1).reply[8]).toBe(2);
        run(set1);
        expect(run(get1).reply[8]).toBe(1);
        expect(run.snapshot().map(e => e.value)).toEqual(['01', '02']);
    });

    test('拒绝无效的设备字段、变量宽度、来源和不一致的初始值', () => {
        const [a, b] = P.stateExamples();
        b.response[4].value = 'FF';
        expect(() => P.responder([a, b])).toThrow(/初始值/);
        a.state.bindings[0].source = '设备地址';
        expect(() => P.compile(a)).toThrow(/宽度/);
        a.state.bindings[0].source = '未知';
        expect(() => P.compile(a)).toThrow(/来源/);
        a.state.device = '长度';
        expect(() => P.compile(a)).toThrow(/地址/);
        a.version = 1;
        expect(() => P.compile(a)).toThrow(/版本 2/);
    });

    test('离线模式区分断言、仅展示和失败，格式错误的步骤不执行', () => {
        const results = P.runScenario(P.stateExamples(), [
            P.hex(set1) + ' => 0',
            P.hex(get1) + ' => AA000B0000000181008155',
            P.hex(set1),
            P.hex(get1) + ' => 00',
            'FF'
        ].join('\n'));
        expect(results[0].error).toMatch(/完整/);
        expect(results[1]).toMatchObject({ checked: true, error: '' });
        expect(results[2].checked).toBe(false);
        expect(results[3].error).toMatch(/预期/);
        expect(results[3].actual).toContain('81 01 80');
        expect(results[4].error).toMatch(/没有匹配/);
    });
});

describe('模板库恢复及快速匹配', () => {
    test('数组型算法不会静默退化为累加，坏模板不影响其他模板', () => {
        const invalid = P.example();
        invalid.request[4].algorithm = ['xor'];
        expect(() => P.compile(invalid)).toThrow(/校验算法/);
        expect(() => P.checksum(['xor'], [1, 1])).toThrow();
        const valid = P.stateExamples();
        expect(P.loadLibrary(JSON.stringify([valid[0], invalid, valid[1]]))).toEqual({ valid, skipped: 1 });
        expect(P.loadLibrary('{')).toEqual({ valid: [], skipped: 1 });
        expect(P.loadLibrary(JSON.stringify([valid[0], valid[0], valid[1]]))).toEqual({ valid, skipped: 1 });
        expect(P.loadLibrary(null)).toEqual({ valid: [], skipped: 0 });
    });

    test.each(Object.keys(P.algorithms))('%s · 快速匹配和逐字段诊断结果一致', algorithm => {
        const { request } = P.example();
        Object.assign(request[4], { algorithm, size: P.algorithms[algorithm][1], startField: '设备地址' });
        const frame = P.compileFrame(request);
        const bytes = frame.build();
        expect(frame.matches(bytes)).toBe(true);
        for (let i = 0; i < bytes.length; i++) {
            const changed = bytes.slice();
            changed[i] ^= 0x80;
            expect(frame.matches(changed)).toBe(!frame.mismatch(changed));
            expect(frame.matches(changed)).toBe(false);
        }
    });

    test('离线比对给出首个偏移，覆盖长度不同的情况', () => {
        const hex = 'AA000A00000001010155';
        const results = P.runScenario(P.stateExamples(), hex + ' => AA00FF\n' + hex + ' => AA00');
        expect(results[0].error).toContain('偏移 2 · 预期 FF，实际 0B');
        expect(results[1].error).toContain('偏移 2 · 预期 结束，实际 0B');
    });
});

describe('在线设备状态', () => {
    const write = { address: '00000001', key: '电源', value: '02', expected: null };
    test('手动写入后响应使用新值和新校验，单个恢复不影响其他设备', () => {
        const run = P.responder(P.stateExamples());
        expect(run.variables()[0]).toMatchObject({ key: '电源', width: 1, initial: '00', addrSize: 4 });
        expect(run.edit(write)).toMatchObject({ before: '00', after: '02' });
        run.edit({ ...write, address: '00000002' });
        const query = P.parse('AA000A00000001010155');
        expect(P.hex(run(query).reply)).toBe('AA 00 0B 00 00 00 01 81 02 83 55');
        run.edit({ ...write, value: null, expected: '02' });
        expect(run(query).reply[8]).toBe(0);
        expect(run.snapshot()).toEqual([{ address: '00 00 00 02', key: '电源', value: '02' }]);
    });
    test('只能操作允许的设备、变量及宽度，旧快照不覆盖控制命令', () => {
        const profiles = P.stateExamples();
        for (const rule of profiles) rule.request[2].kind = 'fixed';
        const run = P.responder(profiles);
        expect(() => run.edit({ ...write, address: '00000002' })).toThrow(/地址/);
        expect(() => run.edit({ ...write, key: '温度' })).toThrow(/变量/);
        expect(() => run.edit({ ...write, value: '0001' })).toThrow(/字节/);
        expect(run.snapshot()).toEqual([]);
        run(P.parse('AA000B0000000102010355'));
        expect(() => run.edit(write)).toThrow(/已改变/);
        expect(() => run.edit({ ...write, value: null })).toThrow(/已改变/);
        expect(run.snapshot()[0].value).toBe('01');
    });
    test('写满后允许覆盖及恢复，不驱逐其他记录', () => {
        const run = P.responder(P.stateExamples());
        for (let i = 0; i < 1024; i++) run.edit({ ...write, address: i.toString(16).padStart(8, '0') });
        expect(() => run.edit({ ...write, address: 'FFFFFFFF' })).toThrow(/已满/);
        run.edit({ ...write, expected: '02', value: 'FF' });
        run.edit({ ...write, expected: 'FF', value: null });
        run.edit({ ...write, address: 'FFFFFFFF' });
        expect(run.snapshot()).toHaveLength(1024);
    });
    test.each([
        ['int-le', '-2', 2, 'FE FF'],
        ['uint-be', '256', 2, '01 00'],
        ['uint-le', '18446744073709551615', 8, 'FF FF FF FF FF FF FF FF'],
        ['int-be', '-9223372036854775808', 8, '80 00 00 00 00 00 00 00']
    ])('精确转换 %s %s', (format, text, size, hex) => {
        expect(P.encodeValue(text, format, size)).toBe(hex);
        expect(P.displayValue(hex, format)).toBe(text);
    });
    test('拒绝溢出、非整数和错误的字节数', () => {
        for (const text of ['-129', '128', '1.5', '1e2', '']) {
            expect(() => P.encodeValue(text, 'int-le', 1)).toThrow();
        }
        expect(() => P.encodeValue('-1', 'uint-be', 2)).toThrow();
        expect(() => P.encodeValue('01', 'hex', 2)).toThrow();
    });
});

describe('站控工程量与状态位', () => {
    const scale = { kind: 'scale', signed: true, order: 'le', unit: '℃', scale: '0.1', offset: '-40' };
    test.each([
        ['-40', '00 00'], ['-40.1', 'FF FF'], ['-3316.8', '00 80'], ['3236.7', 'FF 7F'], ['25.6', '90 02']
    ])('温度 %s 的精确往返', (value, raw) => {
        expect(P.encodeField(value, scale, 2)).toBe(raw);
        expect(P.describeField(raw, scale)).toBe(value + ' ℃');
    });
    test('不允许隐式截断、越界或浮点近似', () => {
        for (const text of ['0.01', '25.65', '3236.8', '-3316.9', 'NaN', '1e4']) {
            expect(() => P.encodeField(text, scale, 2)).toThrow();
        }
        const precise = { ...scale, offset: '0', scale: '0.000000000001' };
        const raw = 'FF FF FF FF FF FF FF 7F';
        expect(P.fieldValue(raw, precise)).toBe('9223372.036854775807');
        expect(P.encodeField('9223372.036854775807', precise, 8)).toBe(raw);
        expect(P.encodeField('0.3', { ...scale, scale: '-0.1', offset: '0' }, 1)).toBe('FD');
    });
    test('最大无符号整数与大比例系数相乘后仍能回填', () => {
        const view = { ...scale, signed: false, scale: '9'.repeat(32) + '.99' };
        const raw = 'FF FF FF FF FF FF FF FF';
        expect(P.encodeField(P.fieldValue(raw, view), view, 8)).toBe(raw);
    });
    test('同名规则也按实际匹配的响应字段生成离线摘要', () => {
        const profiles = P.stationExamples();
        profiles[1].name = profiles[0].name;
        const [result] = P.runScenario(profiles, 'EB90000D000100011025A00D0A');
        expect(result.summary).toContain('温度 -5.5 ℃');
    });
    test('示例模板和内置配置相同，设备地址和流水号按请求回填', () => {
        const profiles = [require('./examples/station-query.json'), require('./examples/station-mode.json')];
        expect(profiles).toEqual(P.stationExamples());
        const route = P.responder(profiles);
        expect(route.variables().map(v => v.view.kind)).toEqual(['scale', 'scale', 'enum', 'bits']);
        const initial = route(P.parse('EB90000D000100011025A00D0A'));
        expect(P.hex(initial.reply)).toBe('EB 90 00 14 00 01 00 01 90 FF C9 00 F5 01 00 03 58 99 0D 0A');
        expect(route(P.parse('EB90000E000100021102118A0D0A')).reply[9]).toBe(2);
        expect(route(P.parse('EB90000D000100031024C00D0A')).reply[13]).toBe(2);
        expect(route(P.parse('EB90000D000200041026B40D0A')).reply[13]).toBe(1);
    });
    test('标注不改变线上报文，未知枚举和保留位可见', () => {
        const [query] = P.stationExamples();
        const { response } = P.compile(query);
        const mode = response.fields[7].view;
        const bits = response.fields[8].view;
        expect(P.describeField('FF', mode)).toBe('未知枚举 255');
        expect(P.describeField('81 01', bits)).toBe('接收锁定、过温告警、未定义位 0x8000');
        expect(P.describeField('00 00', bits)).toBe('无置位');
        expect(P.describeField('01 00', { ...bits, order: 'le' })).toBe('接收锁定');
        const other = P.stationExamples()[0];
        for (const f of other.response) delete f.view;
        const raw = P.compile(query).request.build();
        expect(P.compile(other).response.build(raw)).toEqual(response.build(raw));
    });
    test.each([
        [5, { scale: '0' }], [5, { offset: 0 }], [5, { signed: 'true' }], [5, { order: 'xx' }],
        [7, { items: [{ code: '256', label: '越界' }] }],
        [7, { items: [{ code: '1', label: 'A' }, { code: '01', label: 'B' }] }],
        [8, { items: [{ code: '16', label: '越界' }] }],
        [8, { items: [{ code: '0', label: '重复' }, { code: '1', label: '重复' }] }]
    ])('拒绝字段 %i 的非法格式 %o', (index, change) => {
        const [query] = P.stationExamples();
        Object.assign(query.response[index].view, change);
        expect(() => P.compile(query)).toThrow();
    });
    test('多个读取模板共用变量时不能使用冲突的解释', () => {
        const profiles = P.stationExamples();
        profiles[1].response[5].view.items[1].label = '不同模式';
        expect(() => P.responder(profiles)).toThrow(/格式不一致/);
    });
});

describe('回归 · HEX 编解码及匹配', () => {
    test('允许大小写及空白，拒绝空串、非 HEX、半字节和超长内容', () => {
        expect(P.hex(P.parse(' 0\tA\nFf\u00a0A\u3000b '))).toBe('0A FF AB');
        expect(P.parse('aF '.repeat(4096))).toHaveLength(4096);
        for (const s of ['', ' ', '0', '０0', 'gg', '000', 'FF'.repeat(4097)]) expect(() => P.parse(s)).toThrow();
    });
    test.each(Object.keys(P.algorithms))('%s 在两种字节序下组帧、匹配和错误偏移一致', algorithm => {
        for (const order of ['be','le']) {
            const f = { name: '校验', kind: 'check', order, algorithm, size: P.algorithms[algorithm][1] };
            const bytes = Uint8Array.from({ length: 256 }, (_, i) => i);
            const frame = P.compileFrame([{ name: '数据', kind: 'data', size: bytes.length, value: P.hex(bytes) }, f]);
            const packet = frame.build();
            const sum = P.checksum(algorithm, bytes);
            const expected = f.size === 1 ? [sum] : [sum >>> 8, sum & 255];
            expect([...packet.slice(256)]).toEqual(order === 'le' ? expected.reverse() : expected);
            expect(frame.mismatch(packet)).toBe('');
            expect(frame.matches(packet)).toBe(true);
            packet[256] ^= 1;
            expect(frame.matches(packet)).toBe(false);
            expect(frame.mismatch(packet)).toMatch(/校验 不匹配.*期望.*实际/);
        }
    });
});

describe('仅请求模板和保存诊断', () => {
    const profile = require('./examples/request-only.json');
    const raw = 'A0 06 00 00 00 00 01 01 06';
    test('控制通道配置保持小端范围长度和异或校验，可往返模板库、解析并本地验证', () => {
        expect(P.loadLibrary(JSON.stringify([profile]))).toEqual({ valid: [profile], skipped: 0 });
        expect(P.generateRequests(profile, 1)).toEqual([raw]);
        const { request, response } = P.compile(profile);
        expect(response).toBeNull();
        expect(request.mismatch(P.parse(raw))).toBe('');
        const results = P.runScenario([profile], raw + '\n' + raw.slice(0, -2) + '07');
        expect(results[0]).toMatchObject({ requestOnly: true, checked: false, actual: null, error: '' });
        expect(results[1].error).toMatch(/没有匹配/);
    });
    test('残缺的双向模板不自动变成单向，错误定位到帧、行、字段及缺少的宽度', () => {
        const p = P.example();
        for (const response of [[], undefined, false]) expect(() => P.compile({ ...p, response })).toThrow(/响应帧/);
        p.response[1] = { name: '长度', size: 2, kind: 'fixed', value: '  ' };
        expect(() => P.compile(p)).toThrow(/响应帧.*第 2 行「长度」.*填写 2 字节 HEX/);
        p.response[1].value = '6';
        expect(() => P.compile(p)).toThrow(/响应帧.*第 2 行.*完整/);
        p.response[1].value = '06';
        expect(() => P.compile(p)).toThrow(/响应帧.*第 2 行.*当前 1 字节/);
        p.request[4].startField = '旧字段';
        expect(() => P.compile(p)).toThrow(/请求帧.*第 5 行「校验」.*旧字段/);
        expect(P.loadLibrary(JSON.stringify([p, profile]))).toEqual({ valid: [profile], skipped: 1 });
    });
    test.each(['AA', '{"状态":"00"}'])('拒绝单向预期 %s 且不写入后续查询的状态', expected => {
        const [read, write] = P.stateExamples();
        write.response = null;
        expect(() => P.compile(write)).toThrow(/仅请求.*响应读取/);
        write.state.bindings[0].target = '';
        const command = P.generateRequests(write, 1)[0];
        const query = P.generateRequests(read, 1)[0];
        const text = [command + ' => ' + expected, query, command, query].join('\n');
        expect(() => P.planTrial([write, read], text)).toThrow(/第 1 条.*仅请求/);
        const rows = P.runScenario([write, read], text);
        expect(rows[0].error).toMatch(/仅请求/);
        expect(rows[1].actual).toContain('81 00 81');
        expect(rows[2].requestOnly).toBe(true);
        expect(rows[3].actual).toContain('81 01 80');
    });
});
