const net = require('node:net');
const { once } = require('node:events');
const P = require('./protocol');
const F = require('./flow-model');
const { compileFraming } = require('./tcp-framing');
const { createTcpDevice } = require('./tcp-device');
const { runTrial } = require('./trial');

const ip = '127.0.0.1';
const profiles = P.stateExamples();
const flow = { ...F.create(), profiles, services: profiles.map(p => p.name) };
const [query, control] = profiles.map(p => Buffer.from(P.compile(p).request.build()));
const wire = hex => Buffer.from(hex, 'hex');
const off = wire('aa000b0000000181008155');
const ack = wire('aa000b0000000182018355');
const on = wire('aa000b0000000181018055');
const read = P.hex(query) + ' => ' + P.hex(off);
const config = { ip, profiles, protocol: 'TCP', timeout: 1000, interval: 0, stopOnFailure: true, text: read };

function device(options = {}) {
    const frames = [];
    const logs = [];
    const engine = createTcpDevice({ flow, peer: ip, port: 0, ...options }, {
        packet: (type, bytes, address) => frames.push({ type, bytes: Buffer.from(bytes), address }),
        log: msg => logs.push(msg),
        failed: msg => logs.push(msg)
    });
    return { ...engine, frames, logs };
}

async function withDevice(run, options) {
    const server = device(options);
    const sockets = [];
    try {
        const port = await server.start();
        const connect = async () => {
            const client = net.createConnection(port, ip);
            sockets.push(client);
            await once(client, 'connect');
            return client;
        };
        await run(server, port, connect);
    } finally {
        for (const client of sockets) client.destroy();
        server.stop();
    }
}

async function readAll(socket) {
    const chunks = [];
    for await (const chunk of socket) chunks.push(chunk);
    return Buffer.concat(chunks);
}

async function withPeer(respond, run) {
    const clients = new Set();
    const requests = [];
    const server = net.createServer(socket => {
        clients.add(socket);
        socket.on('error', () => {});
        socket.on('close', () => clients.delete(socket));
        socket.on('data', data => {
            requests.push(data);
            respond(socket, data, controller);
        });
    });
    server.listen(0, ip);
    await once(server, 'listening');
    const controller = new AbortController();
    try {
        const start = (options, hooks = {}) => runTrial({ ...config, port: server.address().port, ...options },
            { signal: controller.signal, ...hooks });
        await run(start, requests, controller);
    } finally {
        controller.abort();
        for (const socket of clients) socket.destroy();
        server.close();
    }
}

describe('TCP 流分帧', () => {
    test('混合长度、连续多帧、任意拆分位置和逐字节输入保持相同边界', () => {
        const rules = [...profiles, ...P.stationExamples()].map(P.compile);
        const expected = [...rules, ...rules.reverse()].map(t => Buffer.from(t.request.build()));
        const all = Buffer.concat(expected);
        const decoder = compileFraming(rules, 'request');
        for (let step = 1; step <= all.length; step++) {
            const d = decoder();
            const received = [];
            for (let i = 0; i < all.length; i += step) received.push(...d.split(all.subarray(i, i + step)));
            expect(received).toEqual(expected);
            expect(d.buffered.length).toBe(0);
        }
    });
    test('同一帧头且较长两条规则只能在最短帧之后区分', () => {
        const fields = bytes => bytes.map((v, i) => ({ name: String(i), kind: 'fixed', value: v, size: 1 }));
        const rules = [['01'], ['02','11'], ['02','12','55']].map(bytes => ({ request: P.compileFrame(fields(bytes)) }));
        const d = compileFraming(rules, 'request')();
        expect([...d.split(wire('010212'))]).toEqual([wire('01')]);
        expect([...d.split(wire('550211'))]).toEqual([wire('021255'), wire('0211')]);
        expect(() => [...d.split(wire('03'))]).toThrow(/无法识别/);
    });
    test('只能依靠数据值或校验区分的不同长度请求在监听前拒绝', () => {
        const [a,b] = P.stateExamples();
        b.request = [...a.request.map(f => ({ ...f })), { kind: 'data', name: '尾', size: 1, value: '00' }];
        a.request.splice(1, 1);
        b.request.splice(1, 1);
        b.state = a.state;
        expect(() => compileFraming([a,b].map(P.compile), 'request')).toThrow(/电源查询.*电源设置.*请求帧长/);
    });
    test('不同长度响应不可区分时，发送第一个请求前终止', () => {
        const [a,b] = P.stateExamples();
        a.response.splice(1, 1);
        b.response = [...a.response, { kind: 'data', name: '尾', size: 1, value: '00' }];
        const text = P.hex(query) + '\n' + P.hex(control);
        expect(() => runTrial({ ...config, profiles: [a,b], port: 1, text }, { signal: new AbortController().signal })).toThrow(/响应帧长/);
    });
    test('未知传输模式不能隐式回退到 UDP', () => {
        expect(() => P.validateTrialOptions({ ...config, protocol: 'tcp', port: 9000 })).toThrow(/协议/);
    });
});

describe('TCP 模拟设备', () => {
    test('监听就绪前取消，不遗留监听或未完成的启动任务', async () => {
        const server = device();
        const ready = server.start();
        server.stop();
        await expect(ready).rejects.toThrow(/取消/);
    });
    test('多个客户端同时连接时限制会话数量，释放一个名额后可重连', () => withDevice(async (engine, port, connect) => {
        const clients = [];
        for (let i = 0; i < 16; i++) clients.push(await connect());
        expect(await readAll(await connect())).toHaveLength(0);
        expect(engine.logs.join(' ')).toMatch(/上限/);
        clients[0].end();
        await readAll(clients[0]);
        const next = await connect();
        next.end(query);
        expect(await readAll(next)).toEqual(off);
    }));
    test('两条连接各自组帧，状态按设备地址共享，半关闭后仍返回所有回复', () => withDevice(async (engine, port, connect) => {
        const first = await connect();
        const second = await connect();
        first.write(query.subarray(0, 3));
        const bad = Buffer.from(control);
        bad[9] ^= 1;
        second.end(Buffer.concat([bad, query, control, query]));
        expect(await readAll(second)).toEqual(Buffer.concat([off, ack, on]));
        first.end(query.subarray(3));
        expect(await readAll(first)).toEqual(on);
        expect(engine.frames.filter(f => f.type === 'recv')).toHaveLength(5);
        expect(engine.respond.snapshot()[0].value).toBe('01');
    }));
    test('断开时丢弃残帧，重连从空缓冲开始', () => withDevice(async (engine, port, connect) => {
        const a = await connect();
        a.end(control.subarray(0, 9));
        expect(await readAll(a)).toHaveLength(0);
        expect(engine.logs.join(' ')).toMatch(/已收 9 B/);
        const b = await connect();
        b.end(query);
        expect(await readAll(b)).toEqual(off);
    }));
    test('仅允许指定来源，其他连接不得写状态', () => withDevice(async (engine, port, connect) => {
        const client = await connect();
        expect(await readAll(client)).toHaveLength(0);
        expect(engine.frames).toHaveLength(0);
    }, { peer: '127.0.0.2' }));
    test('占用端口时给出诊断，停止后断开已有客户端并可复用端口', () => withDevice(async (engine, port, connect) => {
        const client = await connect();
        const conflict = device({ port });
        await expect(conflict.start()).rejects.toThrow(/已被占用/);
        const closed = once(client, 'close');
        engine.stop();
        await closed;
        const replacement = device({ port });
        try { expect(await replacement.start()).toBe(port); }
        finally { replacement.stop(); }
    }));
    test('异长不明的请求被拦截，后面的字节不会变成控制命令', () => withDevice(async (engine, port, connect) => {
        const client = await connect();
        const malformed = Buffer.from(query);
        malformed[2] = 13;
        client.end(Buffer.concat([malformed, control]));
        await readAll(client);
        expect(engine.logs.join(' ')).toMatch(/帧长无法识别/);
        expect(engine.respond.snapshot()).toHaveLength(0);
    }));
});

describe('TCP 下发与联调报告', () => {
    test('切换响应长度并核对状态和 CRC', () => {
        const profiles = P.stationExamples();
        const flow = { ...F.create(), profiles, services: profiles.map(p => p.name) };
        const text = [profiles[1], profiles[0]].map(p => P.generateRequests(p, 1)[0] + ' => {"工作模式":"02"}').join('\n');
        return withDevice(async (engine, port) => {
            const report = await runTrial({ ...config, profiles, port, text }, { signal: new AbortController().signal });
            expect(report.stats.matched).toBe(2);
            expect(report.results.map(r => P.parse(r.actual).length)).toEqual([14,20]);
        }, { flow });
    });
    test('一批复用一个连接，控制、回读、不同地址与手动改值共用状态', () => withDevice(async (engine, port) => {
        const text = [read, P.hex(control) + ' => ' + P.hex(ack), P.hex(query) + ' => {"状态":"01"}',
            read.replaceAll('00 00 00 01', '00 00 00 02')].join('\n');
        const start = text => runTrial({ ...config, port, text }, { signal: new AbortController().signal });
        const report = await start(text);
        expect(report).toMatchObject({ protocol: 'TCP', reason: 'completed', stats: { passed: 3, matched: 1, failed: 0 } });
        expect(new Set(engine.frames.map(f => f.address)).size).toBe(1);
        engine.respond.edit({ key: '电源', address: '00 00 00 01', value: '00', expected: '01' });
        expect((await start(read)).stats.passed).toBe(1);
    }));
    test('无效回包和正确帧粘在一起，核对完整响应且记录忽略样本', () => withPeer(socket => {
        const bad = Buffer.from(off);
        bad[9] ^= 1;
        socket.write(bad.subarray(0, 6));
        setTimeout(() => socket.write(Buffer.concat([bad.subarray(6), off])), 15);
    }, async run => {
        const report = await run();
        expect(report.stats).toMatchObject({ passed: 1, ignored: 1 });
        expect(report.results[0].firstRejected.error).toMatch(/校验/);
    }));
    test('超时后即使关闭失败即停，也不继续发送后面的控制请求', () => withPeer(socket => {
        socket.write(off.subarray(0, 4));
    }, async (run, requests) => {
        const report = await run({ timeout: 120, stopOnFailure: false, text: read + '\n' + P.hex(control) });
        expect(report.results[0]).toMatchObject({ status: 'timeout', partial: 'AA 00 0B 00' });
        expect(report.skipped).toBe(1);
        expect(requests).toHaveLength(1);
    }));
    test('中途断线给出残帧，不自动重连或重发', () => withPeer(socket => socket.end(off.subarray(0, 3)), async (run, requests) => {
        const report = await run({ text: read + '\n' + read });
        expect(report.results[0]).toMatchObject({ status: 'error', partial: 'AA 00 0B' });
        expect(report.results[0].error).toMatch(/断开.*已收 3 B/);
        expect(requests).toHaveLength(1);
    }));
    test('上一步多收的半帧不能用于后一步', () => withPeer(socket => socket.write(Buffer.concat([off, off.subarray(0, 3)])),
        async (run, requests) => {
            const report = await run({ text: read + '\n' + read, interval: 50 });
            expect(report.error).toMatch(/步间/);
            expect(report.skipped).toBe(1);
            expect(requests).toHaveLength(1);
        }));
    test('等待期间手动中止，停止后续请求', () => withPeer((socket, data, controller) => controller.abort(), async (run, requests) => {
        expect((await run({ text: read + '\n' + read })).reason).toBe('cancelled');
        expect(requests).toHaveLength(1);
    }));
});

describe('TCP 仅请求下发与静默接收', () => {
    const profiles = P.stateExamples();
    profiles[1].response = null;
    profiles[1].state.bindings[0].target = '';
    const flow = { ...F.create(), profiles, services: profiles.map(p => p.name) };
    test('同一连接写入后查询，只有查询产生响应', () => withDevice(async (engine, port) => {
        const text = P.hex(control) + '\n' + P.hex(query) + ' => ' + P.hex(on);
        const report = await runTrial({ ...config, profiles, text, port }, { signal: new AbortController().signal });
        expect(report.results.map(row => row.status)).toEqual(['sent', 'passed']);
        expect(report.stats).toMatchObject({ sent: 1, passed: 1, failed: 0, ignored: 0 });
        expect(engine.frames.filter(f => f.type === 'sent').map(f => f.bytes)).toEqual([on]);
    }, { flow }));
    test('纯发送不构造响应分帧器，连续写入不超时', () => withDevice(async (engine, port) => {
        const text = [P.hex(control), P.hex(control)].join('\n');
        const report = await runTrial({ ...config, profiles, text, port }, { signal: new AbortController().signal });
        expect(report.stats).toMatchObject({ sent: 2, passed: 0, failed: 0, timeouts: 0, meanMs: null });
        expect(engine.frames.some(f => f.type === 'sent')).toBe(false);
    }, { flow }));
});
