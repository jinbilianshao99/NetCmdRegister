// 每个实例属于一个 UDP 监听会话。报文在主进程内匹配，窗口不负责计时。
const { performance } = require('node:perf_hooks');
const { clearTimeout } = require('node:timers');
const P = require('./protocol');
const R = require('./flow-model');

function createFlow(flow, { port, send, notify }) {
    if (flow.batch !== undefined) throw new Error('请求序列请使用批量验证');
    const { steps, respond, services } = R.compile(flow);
    // 不配置步骤时只按勾选的模板原路回复，允许同一 IP 使用多个临时端口。
    if (!steps.length) {
        let stopped = false;
        const error = message => {
            if (!stopped) notify({ message, result: '', port, time: Date.now(), service: true });
        };
        return {
            respond, start() {}, stop() { stopped = true; },
            receive(bytes, source) {
                if (stopped || !source || (port && port !== source)) return;
                try {
                    const result = respond(bytes);
                    if (result?.error) error(result.error);
                    else if (result?.reply) send(result.reply, source, result.name, err => { if (err) error(err.message); });
                } catch (err) { error(err.message); }
            }
        };
    }
    if (!Number.isInteger(port) || port < 0 || port > 65535 || (!port && R.active(steps[0].action))) {
        throw new Error('主动发起时请指定对端端口 1 至 65535');
    }
    if (!port) {
        // 首个接收步骤成功前，只能沿失败分支跳转，此时仍没有发包目标。
        const seen = new Set();
        let index = 1;
        while (typeof index === 'number' && !seen.has(index)) {
            seen.add(index);
            const s = steps[index - 1];
            if (R.active(s.action)) throw new Error('失败分支可能在识别来源前进入第 ' + index + ' 步，请指定对端端口');
            if (!s.timeout && !s.check) break;
            index = s.failure;
        }
    }
    const values = new Map();
    let current;
    let number;
    let timer;
    let waiting = false;
    let stopped = false;
    let lastSent = -Infinity;
    let request;
    let ignored = 0;
    let lastIssue = '';
    let limit = Infinity;
    let sent = 0;
    let received = 0;
    let pending = 0;
    let finishing = false;
    let failures = 0;
    let lastFailure = '';
    const event = (message, result = '', step = number) => notify({
        message, result, number: step, port, sent, received, failures, time: Date.now()
    });
    const preview = bytes => P.hex(bytes.subarray(0, 80)) + (bytes.length > 80 ? ' …' : '');
    function stop() {
        clearTimeout(timer);
        stopped = true;
    }
    function finish(message, result) {
        if (stopped) return;
        stop();
        event(message, result);
    }
    const fail = err => finish(err.message, 'failed');
    function complete() {
        if (failures) return finish('流程结束 · 经历 ' + failures + ' 次异常 · ' + lastFailure, 'warning');
        finish('流程完成', 'completed');
    }
    // 失败分支决定接下来执行什么，不能抹掉本次失败的判定。
    function rejectStep(message) {
        failures++;
        lastFailure = '第 ' + number + ' 步 · ' + message;
        if (current.failure === 'end' || current.failure === 'fail') return finish(message, 'failed');
        advance(current.failure, message);
    }
    function transmit(bytes, name, background = false) {
        const step = number;
        if (!port) throw new Error('尚未收到首个匹配报文，无法确定对端端口');
        pending++;
        send(bytes, port, name, err => {
            if (stopped) return;
            if (err) return fail(err);
            sent++;
            pending--;
            if (!background) event('发 · ' + name + ' · ' + preview(bytes), '', step);
            if (finishing && !pending) complete();
        });
    }
    function advance(target, message) {
        clearTimeout(timer);
        waiting = false;
        event(message);
        if (target === 'end') {
            finishing = true;
            if (!pending) complete();
            return;
        }
        enter(target);
    }
    function expire() {
        if (stopped || !waiting) return;
        const detail = ignored ? `，忽略 ${ignored} 帧，最近一次 · ${lastIssue}` : '';
        rejectStep('等待超时' + detail);
    }
    function wait() {
        waiting = true;
        limit = current.timeout ? performance.now() + current.timeout : Infinity;
        if (current.timeout) timer = setTimeout(expire, current.timeout);
        event(current.rule.name + ' · ' + (current.action === 'ask' ? '已发送，等待响应' : R.actions[current.action]));
    }
    function overrides() {
        const changes = current.fill.map(({ field, key, value }) => {
            if (value) return { offset: field.offset, value };
            if (!values.has(key)) throw new Error('尚未收到变量 ' + key);
            return { offset: field.offset, value: values.get(key) };
        });
        const seq = current.sequence;
        if (seq) {
            const { field, format, value } = seq;
            changes.push({ offset: field.offset, value: P.parse(P.encodeValue(String(value), format, field.size)) });
            seq.value = BigInt.asUintN(field.size * 8, value + 1n);
        }
        return changes;
    }
    function replyFor(bytes, changes) {
        const result = respond.forRule(current.rule.name, bytes, changes);
        if (result.error) throw new Error(result.error);
        return result.reply;
    }
    function initiate() {
        if (stopped) return;
        try {
            const { rule, action } = current;
            request = rule.request.build(null, overrides());
            const bytes = action === 'publish' ? replyFor(request) : request;
            lastSent = performance.now();
            transmit(bytes, rule.name);
            if (stopped) return;
            if (action === 'ask') wait();
            else advance(current.next, rule.name + ' · 已提交发送');
        } catch (err) { fail(err); }
    }
    function enter(index) {
        number = index;
        current = steps[index - 1];
        request = null;
        ignored = 0;
        lastIssue = '';
        if (!R.active(current.action)) return wait();
        // 即使跳转形成零延时循环，也不递归或忙等。
        const delay = Math.max(current.delay, Math.ceil(50 - (performance.now() - lastSent)));
        event(current.rule.name + ' · ' + delay + ' ms 后发送');
        timer = setTimeout(initiate, delay);
    }

    function receive(bytes, source) {
        if (stopped || finishing || !source || (port && port !== source)) return;
        try {
            if (waiting && performance.now() >= limit) return expire();
            const { rx, action, rule, check, save } = current;
            const issue = waiting && rx.mismatch(bytes, request);
            if (waiting && !issue) {
                event('收 · ' + rule.name + ' · ' + preview(bytes));
                const difference = current.checks ? P.fieldDifference(current.checks, bytes)
                    : current.expected && P.difference(current.expected, bytes, rx);
                if (difference) return rejectStep(difference);
                if (check) {
                    const { field, key } = check;
                    const actual = P.hex(bytes.subarray(field.offset, field.offset + field.size));
                    const expected = key ? P.hex(values.get(key)) : check.value;
                    if (actual !== expected) return rejectStep(field.name + ' 不符 · 预期 ' + expected + '，实际 ' + actual);
                }
                if (!port) port = source;
                received++;
                for (const { field, key } of save) {
                    values.set(key, Uint8Array.from(bytes.subarray(field.offset, field.offset + field.size)));
                }
                if (action === 'answer') transmit(replyFor(bytes, overrides()), rule.name);
                if (stopped) return;
                const saved = save.length ? ' · 已保存 ' + save.map(m => m.key + ' = ' + preview(values.get(m.key))).join('、') : '';
                advance(current.next, rule.name + (action === 'answer' ? ' · 已匹配并应答' : ' · 接收匹配') + saved);
                return;
            }
            // 当前步骤优先，后台规则只处理未被步骤消费的请求，不推进流程。
            if (port && services.size) {
                const result = respond(bytes);
                if (result?.error) return event(result.error);
                if (result) {
                    received++;
                    if (result.reply) transmit(result.reply, '后台 · ' + result.name, true);
                    return;
                }
            }
            if (waiting) {
                lastIssue = issue;
                if (!ignored++) event('已忽略 · ' + issue);
            }
        } catch (err) { fail(err); }
    }
    return { start: () => enter(1), receive, stop, respond };
}

// 两套独立状态机通过内存队列交换字节。只使用虚拟端口，不创建网络套接字。
function createPair(left, right, notify) {
    const peers = [left, right];
    const queue = new Set();
    const closed = peers.map(flow => !flow.steps.length);
    if (peers.every(flow => !flow.steps.length || (!R.active(flow.steps[0].action) && flow.steps[0].timeout === 0))) {
        throw new Error('双方都在等待接收，请选择会主动发送的对端');
    }
    const warnings = [];
    const counts = [{ sent: 0, received: 0 }, { sent: 0, received: 0 }];
    let timer;
    let stopped = false;
    let frames = 0;
    function stop() {
        if (stopped) return;
        stopped = true;
        clearTimeout(timer);
        for (const task of queue) clearTimeout(task);
        engines.forEach(e => e.stop());
    }
    function event(message, number, result = '') {
        if (stopped) return;
        if (result) stop();
        notify({ message, result, number, port: 0, time: Date.now(), ...counts[0], offline: true });
    }
    const engines = peers.map((flow, i) => {
        const name = (i ? '乙 · ' : '甲 · ') + flow.name;
        return createFlow(flow, {
            port: 1,
            notify: info => {
                if (info.service) return event(name + ' · ' + info.message, null, 'failed');
                counts[i] = { sent: info.sent, received: info.received };
                if (!info.result && /^(发|收) · /.test(info.message)) return;
                closed[i] = !!info.result;
                if (info.result === 'failed') return event(name + ' · ' + info.message, info.number, 'failed');
                if (info.result === 'warning') warnings.push(name + ' · ' + info.message);
                if (closed.every(Boolean)) {
                    if (warnings.length) return event(warnings.join(' / '), null, 'warning');
                    return event('验证完成 · 共 ' + frames + ' 帧', null, 'completed');
                }
                event(name + ' · ' + info.message + (info.result ? '，等待另一方结束' : ''), info.number);
            },
            send: (bytes, port, template, done) => {
                if (++frames > 200) return done(new Error('离线对练已达 200 帧上限'));
                const task = setTimeout(() => {
                    queue.delete(task);
                    if (stopped) return;
                    event((i ? '乙 → 甲' : '甲 → 乙') + ' · ' + template + ' · ' + P.hex(bytes));
                    engines[1 - i].receive(bytes, port);
                    done();
                }, 0);
                queue.add(task);
            }
        });
    });
    return { stop, start() {
        timer = setTimeout(() => event('对练已达 15 秒上限，请检查双方是否都在等待或持续循环', null, 'failed'), 15000);
        engines.forEach(e => e.start());
    } };
}

module.exports = { createFlow, createPair };
