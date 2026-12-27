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
