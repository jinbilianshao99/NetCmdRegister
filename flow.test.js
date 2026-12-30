const { setTimeout: delay } = require('node:timers/promises');
const R = require('./flow-model');
const P = require('./protocol');
const { createFlow, createPair } = require('./udp-flow');

const start = 'A5 06 01 10 11 5A';
const channel = 'A5 08 01 90 12 34 B7 5A';
const data = 'A5 09 01 11 12 34 2A 1C 5A';
const ack = 'A5 09 01 91 12 34 00 B6 5A';
const single = (action, profile = P.example()) => ({
    ...R.create(), profiles: [profile], steps: [R.step(profile.name, action)]
});

function harness(flow, port = 8800) {
    const events = [];
    const frames = [];
    const runner = createFlow(flow, {
        port, notify: info => events.push(info),
        send: (bytes, target, name, done) => {
            frames.push({ hex: P.hex(bytes), target, name });
            done();
        }
    });
    runner.start();
    return {
        ...runner, frames, events, last: () => events.at(-1),
        rx: (text, source = port) => runner.receive(P.parse(text), source),
        async waitFor(n) {
            for (let i = 0; i < 100; i++) {
                if (frames.length >= n) return;
                await delay(5);
            }
            runner.stop();
            throw new Error('等待发包超时');
        }
    };
}

describe('流程包与流程预检', () => {
    test.each(['client', 'server', 'pulse'])('内置 %s 示例与独立导入包一致', type => {
        const flow = R.examples(type);
        expect(require('./examples/flow-' + type + '.json')).toEqual(flow);
        expect(R.compile(flow).steps).toHaveLength(flow.steps.length);
    });
    test.each([
        ['模板缺失', r => r.profiles.pop(), /已有模板/],
        ['变量宽度', r => { r.steps[1].fill[0].field = '数据'; }, /字节数/],
        ['跨步缺值', r => { r.steps[0].failure = 2; }, /尚未收到/],
        ['无效跳转', r => { r.steps[1].next = 3; }, /跳转/],
        ['永远无法到达', r => { r.steps[0].next = 'end'; }, /无法到达/],
        ['指向未知字段', r => { r.steps[0].save[0].field = '无'; }, /字段不存在/],
        ['映射覆盖固定值', r => { r.steps[1].fill[0].field = '命令'; }, /数据项/],
        ['递增和变量冲突', r => { r.steps[1].counter = { field: '通道号', order: 'le' }; }, /递增/],
        ['无效时间', r => { r.steps[0].timeout = -1; }, /超时/],
        ['空字段断言', r => { r.steps[1].check.value = ''; }, /HEX/],
        ['非法后台模板', r => r.services.push('无'), /后台/],
        ['禁止主动改写设备', r => { r.steps = [R.step('电源设置', 'publish')]; r.profiles = P.stateExamples(); }, /只读/]
    ])('%s', (name, change, pattern) => {
        const flow = R.examples('client');
        change(flow);
        expect(() => R.compile(flow)).toThrow(pattern);
    });
    test('主动发起者不能依赖来源端口识别', () => {
        expect(() => harness(R.examples('client'), 0)).toThrow(/端口/);
    });
    test('未锁定来源前，经超时分支主动发包需要指定端口', () => {
        const flow = R.examples('server');
        Object.assign(flow.steps[0], { timeout: 50, failure: 2 });
        flow.steps[1] = R.step('数据提交', 'send');
        expect(() => harness(flow, 0)).toThrow(/第 2 步.*端口/);
        const r = harness(flow, 8800);
        r.stop();
    });
});

describe('多步流程交互', () => {
    test('离线对练交换真实字节，双方都结束才完成', async () => {
        const rows = [];
        await new Promise(resolve => {
            createPair(R.examples('client'), R.examples('server'), info => {
                rows.push(info);
                if (info.result) resolve();
            }).start();
        });
        expect(rows.at(-1)).toMatchObject({ result: 'completed', sent: 2, received: 2, offline: true });
        expect(rows.filter(r => r.message.includes(' → ') && !r.number).map(r => r.message.split(' · ').at(-1)))
            .toEqual([start, channel, data, ack]);
    });
    test('对练中一方核对失败，报告流程、步骤和差异', async () => {
        const client = R.examples('client');
        client.steps[1].check.value = '01';
        const last = await new Promise(resolve => {
            createPair(client, R.examples('server'), info => {
                if (info.result) resolve(info);
            }).start();
        });
        expect(last).toMatchObject({ result: 'failed', number: 2, offline: true });
        expect(last.message).toMatch(/甲 · 数据发起方.*结果 不符.*预期 01，实际 00/);
    });
    test('接收方按处理顺序匹配，错误校验或乱序不锁定端口，锁定后忽略第三方', () => {
        const r = harness(R.examples('server'), 0);
        r.rx(data, 1000);
        r.rx(start.replace('11', '00'), 1000);
        expect(r.frames).toHaveLength(0);
        r.rx(start, 2000);
        r.rx(data, 1000);
        expect(r.frames).toHaveLength(1);
        r.rx(data, 2000);
        expect(r.frames.map(x => x.hex)).toEqual([channel, ack]);
        expect(r.last()).toMatchObject({ port: 2000, result: 'completed' });
        r.rx(start, 2000);
        expect(r.frames).toHaveLength(2);
    });
    test('错误的业务字段不能触发应答或写入状态', () => {
        const r = harness(R.examples('server'));
        r.rx(start);
        r.rx('A5 09 01 11 56 78 2A 14 5A');
        expect(r.last()).toMatchObject({ result: 'failed' });
        expect(r.last().message).toMatch(/预期 12 34，实际 56 78/);
        expect(r.frames).toHaveLength(1);
    });
    test('接收请求可使用本步捕获变量填写响应，校验按新值计算', () => {
        const profile = P.example();
        const flow = single('answer', profile);
        const s = flow.steps[0];
        s.save.push({ field: '命令字', key: 'code' });
        s.fill.push({ field: '状态', key: 'code' });
        const r = harness(flow);
        r.rx('AA000A00000001010155');
        expect(r.frames[0].hex).toBe('AA 00 0B 00 00 00 01 81 01 80 55');
    });
    test('只收请求后转为主动发送，回填前一步数据', async () => {
        const flow = R.examples('client');
        flow.steps[0].action = 'receive';
        flow.steps[0].save = [{ field: '序号', key: 'id' }];
        flow.steps[1] = { ...R.step('数据提交', 'send'), fill: [{ field: '序号', key: 'id' }] };
        const r = harness(flow, 0);
        r.rx('A5 06 02 10 12 5A', 6543);
        await r.waitFor(1);
        expect(r.frames[0]).toMatchObject({ target: 6543, hex: 'A5 09 02 11 00 00 2A 39 5A' });
        expect(r.last().result).toBe('completed');
    });
    test('只收响应可核对上一步的变量，无需发包', () => {
        const r = R.examples('client');
        r.steps[0].action = 'listen';
        r.steps[1] = { ...R.step('数据提交', 'listen'), check: { field: '通道号', key: '已分配通道' } };
        const h = harness(r);
        h.rx(channel);
        h.rx(ack);
        expect(h.last()).toMatchObject({ result: 'completed', sent: 0, received: 2 });
    });
    test('错流水号不推进步骤，超时后走指定分支', async () => {
        const flow = R.examples('client');
        Object.assign(flow.steps[0], { next: 'end', timeout: 100, failure: 2 });
        flow.steps[1] = R.step('数据提交', 'send');
        const r = harness(flow);
        await r.waitFor(1);
        r.rx('A5 08 02 90 12 34 B4 5A');
        await r.waitFor(2);
        expect(r.events.some(e => /等待超时.*序号/.test(e.message))).toBe(true);
        expect(r.last()).toMatchObject({ result: 'warning', failures: 1 });
    });
    test('主动发送失败不会显示完成', async () => {
        const e = await new Promise(resolve => createFlow(single('send'), {
            port: 1234, send: (bytes, port, name, done) => done(new Error('发送失败')),
            notify: info => { if (info.result) resolve(info); }
        }).start());
        expect(e.result).toBe('failed');
    });
    test('只读周期推送与后台应答共享设备状态和递增序号', async () => {
        const flow = R.examples('pulse');
        const s = flow.steps[0];
        s.delay = 65;
        const r = harness(flow);
        try {
            await r.waitFor(1);
            expect(r.frames[0].hex).toBe('AA 00 0D 00 00 00 01 00 01 81 00 80 55');
            r.rx('AA 00 0D 00 00 00 01 00 01 02 01 02 55');
            await r.waitFor(3);
            expect(r.frames[1].hex).toBe('AA 00 0D 00 00 00 01 00 01 82 01 82 55');
            expect(r.frames[2].hex).toBe('AA 00 0D 00 00 00 01 00 02 81 01 82 55');
            expect(r.respond.snapshot()).toHaveLength(1);
        } finally { r.stop(); }
        const count = r.frames.length;
        await delay(100);
        expect(r.frames).toHaveLength(count);
    });
    test('递增支持小端及溢出回零，停止后不继续发送', async () => {
        const flow = R.examples('pulse');
        flow.steps[0].counter.order = 'le';
        flow.profiles[0].request[3].value = 'FF FF';
        flow.steps[0].delay = 0;
        const r = harness(flow);
        try {
            await r.waitFor(3);
            expect(r.frames.map(f => f.hex.slice(21, 26))).toEqual(['FF FF', '00 00', '01 00']);
        } finally { r.stop(); }
    });
});

describe('同一批模板的简单操作与自定义步骤', () => {
    test('只应答时按来包端口回复，共享设备状态，停止后不再应答', () => {
        const profiles = P.stateExamples();
        const h = harness({ ...R.create(), profiles, services: profiles.map(p => p.name) }, 0);
        h.rx('AA 00 0B 00 00 00 01 02 01 03 55', 3333);
        h.rx('AA 00 0A 00 00 00 01 01 01 55', 4444);
        expect(h.frames.map(f => f.target)).toEqual([3333, 4444]);
        expect(h.frames[1].hex).toBe('AA 00 0B 00 00 00 01 81 01 80 55');
        h.stop();
        h.rx('AA 00 0A 00 00 00 01 01 01 55', 3333);
        expect(h.frames).toHaveLength(2);
    });
    test('200 条序列保留流水号、整帧预期、字段预期和时间设置', () => {
        const profile = P.stationExamples()[0];
        const lines = P.generateRequests(profile, 200, '流水号', 'be');
        const reply = P.hex(P.responder([profile])(P.parse(lines[0])).reply);
        lines[0] += ' => ' + reply;
        lines[1] += ' => {"工作模式":"01"}';
        const steps = R.fromBatch([profile], lines.join('\n'), { interval: 600, timeout: 800, halt: false });
        expect(steps).toHaveLength(200);
        expect(steps[0]).toMatchObject({ delay: 0, expect: reply, failure: 2 });
        expect(steps[1]).toMatchObject({ delay: 600, timeout: 800, expect: '{"工作模式":"01"}' });
        expect(steps.at(-1).fill).toContainEqual({ field: '流水号', value: '00 C8' });
        expect(R.compile({ ...R.create(), profiles: [profile], steps }).steps).toHaveLength(200);
    });
    test('跨步骤字段填固定值会重算校验，错误宽度在启动前拒绝', async () => {
        const flow = single('send');
        const item = { field: '设备地址', value: '01' };
        flow.steps[0].fill = [item];
        expect(() => R.compile(flow)).toThrow();
        item.value = '00 00 00 02';
        const r = harness(flow);
        await r.waitFor(1);
        expect(r.frames[0].hex).toBe('AA 00 0A 00 00 00 02 01 01 55');
    });
    test('批量字段预期在自动应答对练时同样生效', async () => {
        const profile = P.stationExamples()[0];
        const query = P.generateRequests(profile, 1)[0];
        const flow = { ...R.create(), profiles: [profile], steps: R.fromBatch([profile], query + ' => {"工作模式":"02"}') };
        const peer = { ...R.create(), profiles: [profile], services: [profile.name] };
        const result = await new Promise(resolve => {
            createPair(flow, peer, info => { if (info.result) resolve(info); }).start();
        });
        expect(result.result).toBe('failed');
        expect(result.message).toMatch(/工作模式.*远程.*本地/);
    });
    test('调整顺序和复制时显式跳转跟随原步骤，自然顺序不变', () => {
        const steps = [R.step('甲'), R.step('乙'), R.step('丙')];
        steps[0].failure = 3;
        steps[1].next = 1;
        R.rearrange(steps, 2, 0);
        expect(steps[1]).toMatchObject({ template: '甲', failure: 1, next: 'next' });
        expect(steps[2].next).toBe(2);
        R.rearrange(steps, 1, 2, true);
        expect(steps.map(s => s.template)).toEqual(['丙','甲','甲','乙']);
        expect(steps[1].fill).not.toBe(steps[2].fill);
        expect(steps[3].next).toBe(2);
    });
    test('空步骤必须有应答模板，批量请求不能当成被动对端', () => {
        const flow = { ...R.create(), profiles: [P.example()] };
        expect(() => R.compile(flow)).toThrow(/应答模板/);
        flow.batch = 'AA';
        expect(() => harness(flow)).toThrow(/批量验证/);
    });
});

describe('回归 · 流程判定与方案预检', () => {
    function pairResult(left, right) {
        return new Promise(resolve => {
            createPair(left, right, event => { if (event.result) resolve(event); }).start();
        });
    }
    test('旧版失败分支选结束不能显示验证成功', async () => {
        const client = R.examples('client');
        Object.assign(client.steps[1], { failure: 'end', check: { field: '结果', value: '01' } });
        const last = await pairResult(client, R.examples('server'));
        expect(last).toMatchObject({ result: 'failed', number: 2 });
        expect(last.message).toMatch(/预期 01，实际 00/);
    });
    test('跳转继续后保留异常次数、原始步骤和错误字段', async () => {
        const client = R.examples('client');
        const server = R.examples('server');
        client.steps[0].check = { field: '通道号', value: 'FF FF' };
        client.steps[0].failure = 2;
        client.steps[1].fill = [{ field: '通道号', value: '12 34' }];
        const last = await pairResult(client, server);
        expect(last.result).toBe('warning');
        expect(last.message).toMatch(/1 次异常.*第 1 步.*通道号/);
    });
    test('超时后终止时保留超时原因', async () => {
        const flow = single('answer');
        Object.assign(flow.steps[0], { timeout: 50, failure: 'end' });
        const last = await new Promise(resolve => {
            createFlow(flow, { port: 0, notify: e => { if (e.result) resolve(e); } }).start();
        });
        expect(last).toMatchObject({ result: 'failed', failures: 1, message: '等待超时' });
    });
    test('两个无限等待的被动对端立即提示', () => {
        expect(() => createPair(R.examples('server'), R.examples('server'), () => {})).toThrow(/都在等待/);
    });
    test('批量方案错误引用、无效预期、超出条数均拒绝载入', () => {
        const flow = R.examples('client');
        flow.steps = [];
        flow.services = ['通道申请'];
        for (const batch of [data, start + ' => 00', Array(201).fill(start).join('\n')]) {
            expect(() => R.compile({ ...flow, batch })).toThrow();
        }
        expect(R.compile({ ...flow, batch: start + ' => ' + channel }).steps).toHaveLength(0);
    });
    test('整帧预期必须匹配实际发送的静态回填字段', () => {
        const flow = R.examples('client');
        flow.steps = R.fromBatch(flow.profiles, start + ' => ' + channel);
        flow.steps[0].fill[0].value = '02';
        expect(() => R.compile(flow)).toThrow(/第 1 步.*预期响应.*序号/);
        flow.steps[0].expect = 'A5 08 02 90 12 34 B4 5A';
        expect(R.compile(flow).steps).toHaveLength(1);
    });
    test('动态回填保留到运行时比对，不拿初始值误判', () => {
        const flow = R.examples('client');
        flow.steps[1].expect = ack;
        expect(R.compile(flow).steps).toHaveLength(2);
        flow.steps[1].check.value = '05';
        expect(() => R.compile(flow)).toThrow(/结果.*不一致/);
    });
    test('清空预期不能无声取消断言', () => {
        const flow = R.examples('client');
        flow.steps[1].expect = '';
        expect(() => R.compile(flow)).toThrow(/预期为空/);
    });
});

describe('单向收发与混合序列', () => {
    const profile = require('./examples/request-only.json');
    const raw = P.generateRequests(profile, 1)[0];
    test('导入方案和批量转步骤保留方向，单向请求不生成回包', async () => {
        const profiles = [profile, P.example()];
        const text = raw + '\n' + P.generateRequests(profiles[1], 1)[0];
        const services = profiles.map(p => p.name);
        const flow = { ...R.create(), profiles, services };
        expect(() => R.compile({ ...flow, batch: text })).not.toThrow();
        const steps = R.fromBatch(profiles, text);
        expect(steps.map(s => s.action)).toEqual(['send', 'ask']);
        const server = harness(flow);
        server.rx(raw);
        expect(server.frames).toHaveLength(0);
        server.stop();
        const client = harness(single('send', profile));
        await client.waitFor(1);
        expect(client.last().result).toBe('completed');
        const receiver = harness(single('receive', profile));
        receiver.rx(raw);
        expect(receiver.frames).toHaveLength(0);
        expect(receiver.last().result).toBe('completed');
    });
    test.each(['ask', 'listen', 'publish', 'answer'])('拒绝依赖响应帧的动作 %s', action => {
        expect(() => R.compile(single(action, profile))).toThrow(/第 1 步.*只发请求.*只收请求/);
    });
});
