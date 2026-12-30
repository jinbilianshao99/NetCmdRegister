// 流程包只包含声明式步骤与模板。网络端点始终由本机运行者指定。
(() => {
    const P = typeof module === 'undefined' ? window.Protocol : require('./protocol');
    const actions = {
        ask: '发请求 → 等响应', answer: '收请求 → 回响应',
        send: '只发请求', receive: '只收请求', publish: '主动推送响应', listen: '只收响应'
    };
    const active = action => ['ask', 'send', 'publish'].includes(action);
    const incoming = action => !['send', 'publish'].includes(action);
    const receiveSide = action => ['ask', 'listen'].includes(action) ? 'response' : 'request';
    const sendSide = action => action === 'answer' ? 'response' : 'request';
    const supports = (profile, action) => profile?.response !== null || action === 'send' || action === 'receive';
    function step(template = '', action = 'ask') {
        return {
            template, action, delay: 0, timeout: 3000, next: 'next', failure: 'fail',
            save: [], fill: [], counter: null, check: null
        };
    }
    function create(name = '新流程') {
        return { kind: 'netcmd-flow', version: 1, name, steps: [], services: [], profiles: [] };
    }

    // 每个可达入口都要能提供引用的变量，超时路径不会捕获报文字段。
    function checkPaths(steps) {
        const known = [new Set()];
        const queue = [0];
        function visit(target, keys) {
            if (typeof target !== 'number') return;
            const i = target - 1;
            const prior = known[i];
            const next = prior ? new Set([...prior].filter(k => keys.has(k))) : keys;
            if (!prior || prior.size !== next.size) {
                known[i] = next;
                queue.push(i);
            }
        }
        while (queue.length) {
            const i = queue.shift();
            const s = steps[i];
            const after = new Set(known[i]);
            for (const item of s.save) after.add(item.key);
            for (const { key } of s.fill) {
                if (!key) continue;
                if (!(s.action === 'answer' ? after : known[i]).has(key)) {
                    throw new Error(`第 ${i + 1} 步可能尚未收到变量「${key}」`);
                }
            }
            if (s.check?.key && !known[i].has(s.check.key)) throw new Error(`第 ${i + 1} 步缺少核对变量「${s.check.key}」`);
            visit(s.next, after);
            if (incoming(s.action) && (s.timeout || s.check)) visit(s.failure, known[i]);
        }
        const unreachable = steps.findIndex((_, i) => !known[i]);
        if (unreachable >= 0) throw new Error('无法到达第 ' + (unreachable + 1) + ' 步，请检查跳转');
    }

    function compile(flow) {
        if (flow?.kind !== 'netcmd-flow' || flow.version !== 1) throw new Error('请使用版本 1 的流程包');
        if (typeof flow.name !== 'string' || !flow.name.trim() || flow.name.length > 48) throw new Error('流程名称需要 1 至 48 个字符');
        if (!Array.isArray(flow.steps) || flow.steps.length > 200) throw new Error('最多可配置 200 个步骤');
        if (!Array.isArray(flow.profiles) || !flow.profiles.length || flow.profiles.length > 32) throw new Error('请使用 1 至 32 个已保存模板');
        const templates = new Map(flow.profiles.map(p => [p.name, P.compile(p)]));
        if (templates.size !== flow.profiles.length) throw new Error('流程包有同名模板');
        if (!Array.isArray(flow.services) || flow.services.some(name => !templates.has(name))) throw new Error('后台应答引用了不存在的模板');
        const services = new Set(flow.services);
        if (flow.batch !== undefined && (typeof flow.batch !== 'string' || flow.steps.length || !flow.batch.trim())) throw new Error('请检查批量请求格式');
        if (!flow.steps.length && !services.size) throw new Error('请选择应答模板或添加步骤');
        if (flow.batch !== undefined) P.planCompiled([...services].map(name => templates.get(name)), flow.batch);
        const local = new Set(services);
        const widths = new Map();
        function variable(key, field) {
            if (typeof key !== 'string' || !key.trim() || key.trim() !== key || key.length > 32) throw new Error('变量名需要 1 至 32 个字符');
            if (widths.has(key) && widths.get(key) !== field.size) throw new Error(key + ' 的字段字节数不一致');
            widths.set(key, field.size);
        }
        const destination = n => n === 'end' || (Number.isInteger(n) && n >= 1 && n <= flow.steps.length);
        const steps = flow.steps.map((raw, index) => {
            try {
                const { template, action, timeout, delay, next, failure, counter, check } = raw;
                const rule = templates.get(template);
                if (!rule) throw new Error('请指定已有模板 · ' + template);
                if (typeof action !== 'string' || !Object.hasOwn(actions, action)) throw new Error('动作无效');
                if (!supports(rule, action)) throw new Error(template + ' 仅支持「只发请求」和「只收请求」');
                if (action === 'answer' || action === 'publish') local.add(template);
                if (action === 'publish' && rule.state?.bindings.some(b => b.from)) {
                    throw new Error('主动推送须使用不写入设备状态的只读模板');
                }
                if (!Number.isInteger(delay) || delay < 0 || delay > 3600000 || (!active(action) && delay)) {
                    throw new Error('仅主动发送可设置 0 至 3600000 ms 等待');
                }
                if (!Number.isInteger(timeout) || timeout < 0 || timeout > 3600000 || (timeout && timeout < 50) || (!timeout && action === 'ask')) {
                    throw new Error('超时须为 50 至 3600000 ms，被动接收可填 0 持续等待');
                }
                if ((next !== 'next' && !destination(next)) || (failure !== 'fail' && !destination(failure))) {
                    throw new Error('跳转步骤不存在');
                }
                const rx = rule[receiveSide(action)];
                const tx = rule[sendSide(action)];
                const find = (frame, name) => {
                    const field = frame.fields.find(f => f.name === name);
                    if (!field) throw new Error('字段不存在 · ' + name);
                    return field;
                };
                function mappings(items, sending) {
                    if (!Array.isArray(items) || items.length > 64) throw new Error('最多配置 64 个字段映射');
                    if (items.length && (sending ? !active(action) && action !== 'answer' : !incoming(action))) {
                        throw new Error('当前动作不支持这项映射');
                    }
                    const seen = new Set();
                    return items.map(({ field, key, value }) => {
                        const f = find(sending ? tx : rx, field);
                        if (sending && (f.kind !== 'data' || (action === 'answer' && rule.state?.bindings.some(b => b.to === f)))) {
                            throw new Error('只能填入未绑定状态的发送数据项');
                        }
                        const literal = sending && value !== undefined;
                        if (!literal) variable(key, f);
                        else if (key !== undefined) throw new Error('同一字段只能填写常量或变量');
                        const id = sending ? field : key;
                        if (seen.has(id)) throw new Error(id + ' 重复赋值');
                        seen.add(id);
                        return literal ? { field: f, value: P.parse(P.encodeValue(value, 'hex', f.size)) } : { field: f, key };
                    });
                }
                const fill = mappings(raw.fill, true);
                const save = mappings(raw.save, false);
                let sequence = null;
                if (counter) {
                    const field = find(tx, counter.field);
                    if (!active(action) || field.kind !== 'data' || field.size > 8 || !['be', 'le'].includes(counter.order)
                        || fill.some(m => m.field === field)) throw new Error('递增字段需要独立的 1 至 8 字节数据项');
                    const format = 'uint-' + counter.order;
                    sequence = { field, format, value: BigInt(P.displayValue(field.value, format)) };
                }
                if (action === 'publish') {
                    for (const m of sequence ? [...fill, sequence] : fill) {
                        if (rule.state?.device !== m.field && !rule.response.fields.some(f => f.kind === 'copy' && f.source === m.field.name)) {
                            throw new Error('推送引用的字段必须被响应回填或用于设备寻址');
                        }
                    }
                }
                let assertion = null;
                if (check) {
                    if (!incoming(action)) throw new Error('仅接收动作可核对字段');
                    const field = find(rx, check.field);
                    if (check.key !== undefined) variable(check.key, field);
                    assertion = { field, key: check.key, value: check.key ? null : P.encodeValue(check.value, 'hex', field.size) };
                }
                let expected, checks;
                if (raw.expect !== undefined) {
                    if (typeof raw.expect !== 'string' || !raw.expect.trim()) throw new Error('预期为空，请填写或移除预期');
                    if (action !== 'ask') throw new Error('预期响应只用于请求后等响应');
                    if (raw.expect.trim().startsWith('{')) {
                        const criteria = JSON.parse(raw.expect);
                        if (!Object.keys(criteria).length) throw new Error('字段预期不能为空');
                        checks = P.fieldChecks(rx, criteria);
                    } else {
                        expected = P.parse(raw.expect);
                        // 在实发前核对静态回填值。运行中的变量和计数器要等收到响应后再核对。
                        const unknown = new Set(fill.filter(m => m.key).map(m => m.field.name));
                        if (sequence) unknown.add(sequence.field.name);
                        if (unknown.size) {
                            for (const f of tx.fields) if (f.kind === 'check') unknown.add(f.name);
                        }
                        const input = tx.build(null, fill.filter(m => m.value).map(m => ({ offset: m.field.offset, value: m.value })));
                        const issue = rx.mismatch(expected, input, unknown);
                        if (issue) throw new Error('预期响应 · ' + issue);
                    }
                }
                if (assertion && !assertion.key) {
                    const f = assertion.field;
                    const prior = expected ? P.hex(expected.subarray(f.offset, f.offset + f.size))
                        : checks?.find(c => c.field === f)?.raw;
                    if (prior && prior !== assertion.value) throw new Error(f.name + ' 的接收核对和批量预期不一致');
                }
                return { rule, action, rx, save, fill, sequence, check: assertion, expected, checks, delay, timeout, failure,
                    next: next === 'next' ? (index + 1 === flow.steps.length ? 'end' : index + 2) : next };
            } catch (err) {
                throw new Error('第 ' + (index + 1) + ' 步 · ' + err.message);
            }
        });
        if (steps.length) checkPaths(steps);
        const respond = local.size && !flow.batch ? P.compiledResponder([...local].map(name => templates.get(name)), { services }) : null;
        return { steps, respond, services, serviceRules: [...services].map(name => templates.get(name)) };
    }

    // 批量 HEX 转步骤时，只保留数据项的实际值。后续编辑会重算长度和校验。
    function fromBatch(profiles, text, { timeout = 1000, interval = 200, halt = true } = {}) {
        const plan = P.planTrial(profiles, text);
        return plan.map(({ name, request, response, input, expected, checks }, i) => {
            const s = step(name, response ? 'ask' : 'send');
            s.delay = i ? interval : 0;
            s.timeout = timeout;
            if (response && !halt && i + 1 < plan.length) s.failure = i + 2;
            s.fill = request.fields.filter(f => f.kind === 'data').map(f => ({
                field: f.name, value: P.hex(input.subarray(f.offset, f.offset + f.size))
            }));
            if (expected) s.expect = P.hex(expected);
            if (checks) s.expect = JSON.stringify(Object.fromEntries(checks.map(c => [c.field.name, c.raw])));
            return s;
        });
    }

    // 移动或复制后，显式跳转仍然指向原步骤。“下一步”总按新的顺序执行。
    function rearrange(steps, index, to, duplicate = false) {
        const original = steps.slice();
        const item = original[index];
        if (duplicate) {
            if (steps.length >= 200) throw new Error('最多 200 步');
            steps.splice(to, 0, JSON.parse(JSON.stringify(item)));
        } else {
            steps.splice(index, 1);
            steps.splice(to, 0, item);
        }
        const positions = new Map(steps.map((s, i) => [s, i + 1]));
        for (const s of steps) for (const key of ['next', 'failure']) {
            if (Number.isInteger(s[key])) s[key] = positions.get(original[s[key] - 1]);
        }
    }

    function examples(type) {
        const fixed = (name, value) => ({ name, kind: 'fixed', size: 1, value });
        const data = (name, value) => ({ name, kind: 'data', size: P.parse(value).length, value });
        const copy = (name, size) => ({ name, kind: 'copy', size, source: name });
        const frame = (command, payload, reply = false) => [
            fixed('帧头', 'A5'), { name: '长度', kind: 'length', size: 1, order: 'be' },
            reply ? copy('序号', 1) : data('序号', '01'), fixed('命令', command), ...payload,
            { kind: 'check', name: '校验', size: 1, algorithm: 'xor', order: 'be', range: 'field', startField: '序号' },
            fixed('帧尾', '5A')
        ];
        const apply = { version: 1, name: '通道申请', request: frame('10', []), response: frame('90', [data('通道号', '12 34')], true) };
        const submit = { version: 1, name: '数据提交', request: frame('11', [data('通道号', '00 00'), data('数据', '2A')]),
            response: frame('91', [copy('通道号', 2), data('结果', '00')], true) };
        if (type === 'pulse') {
            const [read, write] = P.stateExamples();
            read.name = '开关查询';
            write.name = '开关设置';
            const flow = create('周期上报设备');
            const power = { kind: 'enum', order: 'be', items: [{ code: '0', label: '关闭' }, { code: '1', label: '开启' }] };
            write.request[4].view = power;
            for (const profile of [read, write]) {
                profile.response[4].view = power;
                profile.request.splice(3, 0, data('序号', '00 01'));
                profile.response.splice(3, 0, copy('序号', 2));
                for (const frame of [profile.request, profile.response]) frame.find(f => f.kind === 'check').startField = '序号';
            }
            flow.profiles = [read, write];
            flow.services = [read.name, write.name];
            flow.steps = [{ ...step(read.name, 'publish'), delay: 1000, counter: { field: '序号', order: 'be' }, next: 1 }];
            return flow;
        }
        const client = type === 'client';
        const flow = create(client ? '数据发起方' : '数据应答方');
        flow.profiles = [apply, submit];
        const first = step(apply.name, client ? 'ask' : 'answer');
        const second = step(submit.name, first.action);
        if (client) {
            first.save.push({ field: '通道号', key: '已分配通道' });
            second.fill.push({ field: '通道号', key: '已分配通道' });
            second.check = { field: '结果', value: '00' };
        } else {
            first.timeout = second.timeout = 0;
            second.check = { field: '通道号', value: '12 34' };
        }
        flow.steps = [first, second];
        return flow;
    }

    const api = { step, create, compile, fromBatch, rearrange, actions, supports, active, incoming, receiveSide, sendSide, examples };
    if (typeof module !== 'undefined') module.exports = api;
    if (typeof window !== 'undefined') window.FlowModel = api;
})();
