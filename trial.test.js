const dgram = require('node:dgram');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const P = require('./protocol');
const { runTrial } = require('./trial');

const ip = '127.0.0.1';
const query = 'EB90000D000100011025A00D0A';
const initial = 'EB9000140001000190FFC900F501000358990D0A';
const exact = query + ' => ' + initial;
const config = { profiles: P.stationExamples(), ip, port: 10001, text: exact, timeout: 1000, interval: 0, stopOnFailure: true };
const wire = s => Buffer.from(s.replace(/\s/g, ''), 'hex');

async function withPeer(handle, test) {
    const socket = dgram.createSocket('udp4');
    socket.bind(0, ip);
    await once(socket, 'listening');
    const controller = new AbortController();
    const requests = [];
    socket.on('message', (bytes, peer) => {
        requests.push(bytes.toString('hex'));
        handle(bytes, msg => socket.send(msg, peer.port, ip), peer, controller);
    });
    const run = (options, hooks) => runTrial({ ...config, ...options, port: socket.address().port },
        { signal: controller.signal, ...hooks });
    try {
        await test(run, requests, controller);
    } finally {
        controller.abort();
        socket.close();
    }
}

describe('从模板生成与实测预检', () => {
    test('递增流水号并重算 CRC，保留原始模板', () => {
        const [profile] = P.stationExamples();
        const lines = P.generateRequests(profile, 3, '流水号', 'be');
        expect(lines[2]).toBe('EB 90 00 0D 00 01 00 03 10 24 C0 0D 0A');
        expect(profile.request[3].value).toBe('00 01');
        expect(P.planTrial([profile], lines.join('\n'))).toHaveLength(3);
        expect(P.generateRequests(profile, 2, '', 'be')).toEqual([lines[0], lines[0]]);
    });
    test('支持小端、跨字节进位和 64 位精度，拒绝溢出', () => {
        const [p] = P.stationExamples();
        Object.assign(p.request[3], { size: 8, value: 'FF FF FF FF FF FF FF FE' });
        p.response[3].size = 8;
        const lines = P.generateRequests(p, 2, '流水号', 'le');
        expect(lines[1]).toContain('00 00 00 00 00 00 00 FF 10');
        expect(() => P.generateRequests(p, 3, '流水号', 'be')).toThrow(/溢出/);
        expect(() => P.generateRequests(p, 2, '命令', 'be')).toThrow(/数据项/);
        expect(() => P.generateRequests(p, 201, '', 'be')).toThrow(/数量/);
    });
    test('拒绝歧义、错误的预期回填字段和无效请求', () => {
        const [p] = P.stationExamples();
        expect(() => P.planTrial([p, { ...p, name: '另一条' }], exact)).toThrow(/同时命中/);
        expect(() => P.planTrial([p], exact.replace('0190', '0290'))).toThrow(/预期响应.*流水号/);
        expect(() => P.planTrial([p], query.replace('25A0', '0000'))).toThrow(/校验/);
        expect(() => P.planTrial([p], exact + '=> FF')).toThrow(/最多一个/);
    });
    test.each([{ ip: '224.0.0.1' }, { ip: '0.0.0.0' }, { ip: 'localhost' }, { ip: '127.1' }, { ip: '127.0.00.1' }, { ip: '127.0.0.256' }, { port: 65536 },
        { timeout: 49 }, { interval: -1 }, { stopOnFailure: 'false' }])('拒绝非法配置 %j', option => {
        expect(() => P.validateTrialOptions({ ...config, ...option })).toThrow();
    });
    test('最后一条错误，第一条也不发', () => withPeer(() => {}, async (run, requests) => {
        expect(() => run({ text: exact + '\nZZ' })).toThrow(/第 2 条/);
        await delay(30);
        expect(requests).toEqual([]);
    }));
});

describe('真实 UDP 回环实测', () => {
    test('错站、旧流水号、坏校验均不得抢占正确响应，后续仅验帧独立计数', async () => {
        const reply = P.responder(P.stationExamples());
        await withPeer((msg, send) => {
            send(wire('EB9000140002000490FFC900F5010003688D0D0A'));
            send(wire('EB9000140001000390FFC900F5020003B1F90D0A'));
            send(wire(initial.replace('5899', '0000')));
            send(reply(msg).reply);
        }, async (run, requests) => {
            const report = await run({ text: exact + '\n' + query });
            expect(requests).toEqual([query.toLowerCase(), query.toLowerCase()]);
            expect(report.stats).toMatchObject({ passed: 1, validated: 1, failed: 0, ignored: 6 });
            expect(report.results.map(r => r.status)).toEqual(['passed', 'validated']);
            for (const row of report.results) {
                expect(row.ignored).toBe(3);
                expect(row.firstRejected.error).toContain('站址');
                expect(row.summary).toContain('温度 -5.5 ℃');
                expect(row.elapsedMs).toBeGreaterThanOrEqual(0);
            }
        });
    });
    test('仅接收指定源端口的回包', async () => {
        const other = dgram.createSocket('udp4');
        try {
            await withPeer((msg, send, peer) => other.send(wire(initial), peer.port, ip), async run => {
                const report = await run({ timeout: 100 });
                expect(report.results[0]).toMatchObject({ status: 'timeout', ignored: 0 });
            });
        } finally {
            other.close();
        }
    });
    test('只有坏帧时报告诊断，不计为静默超时', () => withPeer((msg, send) => {
        send(wire(initial.replace('5899', '0000')));
    }, async run => {
        const report = await run({ timeout: 120 });
        expect(report.results[0].status).toBe('invalid');
        expect(report.results[0].error).toMatch(/校验.*58 99.*00 00/);
    }));
    test('业务值不符标记首个差异及字段，默认不继续发送', () => withPeer((msg, send) => {
        send(wire('EB9000140001000190010000F5020103A75F0D0A'));
    }, async (run, requests) => {
        const report = await run({ text: exact + '\n' + query });
        expect(report.results[0].status).toBe('mismatch');
        expect(report.results[0].error).toContain('温度 · 偏移 9 · 预期 FF，实际 01');
        expect(report.skipped).toBe(1);
        expect(requests).toHaveLength(1);
    }));
    test('超时后按选项继续，旧流水号不会被认作新响应', async () => {
        const reply = P.responder(P.stationExamples());
        await withPeer((msg, send) => {
            if (msg[7] === 2) {
                send(wire(initial));
                send(reply(msg).reply);
            }
        }, async run => {
            const text = P.generateRequests(config.profiles[0], 2, '流水号', 'be').join('\n');
            const report = await run({ text, timeout: 120, stopOnFailure: false });
            expect(report.stats).toMatchObject({ failed: 1, timeouts: 1, validated: 1 });
            expect(report.results.map(r => r.status)).toEqual(['timeout', 'validated']);
            expect(report.results[1].firstRejected.error).toContain('流水号');
        });
    });
    test('等待响应期间中止，不提交第二条', () => withPeer((msg, send, peer, control) => control.abort(),
        async (run, requests) => {
            const report = await run({ text: exact + '\n' + query });
            expect(report.reason).toBe('cancelled');
            expect(report.results[0].status).toBe('cancelled');
            expect(requests).toHaveLength(1);
        }));
    test('步间等待也可停止，保留已完成结果', () => withPeer((msg, send) => send(wire(initial)),
        async (run, requests, controller) => {
            const report = await run({ text: exact + '\n' + query, interval: 500 }, {
                onProgress: ({ row }) => { if (row) setTimeout(() => controller.abort(), 10); }
            });
            expect(report.reason).toBe('cancelled');
            expect(report.skipped).toBe(1);
            expect(report.results[0].status).toBe('passed');
            expect(requests).toHaveLength(1);
        }));
});

describe('遥测字段断言', () => {
    const check = query + ' => {"工作模式":"02"}';
    const setRemote = 'EB90000E000100021102118A0D0A';
    test('无效字段在提交状态前拦截，正确的写入可由后续读回验证', () => {
        const results = P.runScenario(config.profiles, [
            setRemote + ' => {"不存在":"00"}', check, setRemote + ' => {"工作模式":"02"}', check
        ].join('\n'));
        expect(results[0].error).toContain('不是响应数据项');
        expect(results[1].error).toContain('预期 远程 [02]，实际 本地 [01]');
        expect(results[2]).toMatchObject({ checked: true, error: '' });
        expect(results[3]).toMatchObject({ checked: true, error: '' });
    });
    test.each(['{}', '{"站址":"00 01"}', '{"工作模式":2}', '{"温度":"00"}', '{无效}'])('预检拦截 %s', text => {
        expect(() => P.planTrial(config.profiles, query + ' => ' + text)).toThrow(/第 1 条/);
    });
    test('允许温度改变，同时核对模式与电压，仍强制检查实际 CRC', () => withPeer((msg, send) => {
        send(wire('EB9000140001000190010000F502010300000D0A'));
        send(wire('EB9000140001000190010000F5020103A75F0D0A'));
    }, async run => {
        const text = query + ' => {"工作模式":"02","电压":"00F5"}';
        const data = await run({ text });
        expect(data.stats).toMatchObject({ passed: 0, matched: 1, ignored: 1, failed: 0 });
        expect(data.results[0]).toMatchObject({ status: 'matched', expectedFields: { 工作模式: '02', 电压: '00 F5' } });
    }));
    test('错误模式即使校验合法也失败', () => withPeer((msg, send) => send(wire(initial)), async run => {
        const report = await run({ text: check });
        expect(report.results[0].status).toBe('mismatch');
        expect(report.results[0].error).toMatch(/工作模式.*预期 远程.*实际 本地/);
    }));
});

test('200 条流水号在同一源端口顺序完成，每条仅发一次', async () => {
    const reply = P.responder(config.profiles);
    const ports = new Set();
    await withPeer((msg, send, peer) => {
        ports.add(peer.port);
        send(reply(msg).reply);
    }, async (run, requests) => {
        const lines = P.generateRequests(config.profiles[0], 200, '流水号', 'be');
        const report = await run({ text: lines.map(s => s + ' => {"工作模式":"01"}').join('\n') });
        expect(report.stats.matched).toBe(200);
        expect(requests).toEqual(lines.map(s => wire(s).toString('hex')));
        expect([...ports]).toEqual([report.localPort]);
    });
});

test('连接期间停止时未提交任何请求', () => withPeer(() => {}, async (run, requests, controller) => {
    const promise = run({});
    controller.abort();
    const report = await promise;
    expect(report.skipped).toBe(1);
    await delay(30);
    expect(requests).toEqual([]);
}));

describe('UDP 仅请求下发', () => {
    const control = require('./examples/request-only.json');
    const raw = P.generateRequests(control, 1)[0];
    const profiles = [control, ...config.profiles];
    test('不要求回包，可与查询混排，单向写入单列计数', () => withPeer((bytes, send) => {
        if (bytes.equals(wire(query))) send(wire(initial));
    }, async (run, requests) => {
        const report = await run({ profiles, text: [raw, raw, exact].join('\n') });
        expect(requests).toEqual([wire(raw), wire(raw), wire(query)].map(b => b.toString('hex')));
        expect(report.results.map(r => r.status)).toEqual(['sent', 'sent', 'passed']);
        expect(report.stats).toMatchObject({ sent: 2, passed: 1, failed: 0, timeouts: 0, meanMs: report.results[2].elapsedMs });
        const single = await run({ profiles, text: raw });
        expect(single.stats).toMatchObject({ sent: 1, passed: 0, validated: 0, failed: 0, meanMs: null });
    }));
    test('后续单向请求含响应预期时拒绝发送整组', () => withPeer(() => {}, async (run, requests) => {
        expect(() => run({ profiles, text: exact + '\n' + raw + ' => 00' })).toThrow(/第 2 条.*仅请求/);
        await delay(30);
        expect(requests).toEqual([]);
    }));
});
