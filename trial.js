// 每批使用一个独立的 UDP 套接字或 TCP 连接。同一时刻只等待一条响应。
const dgram = require('node:dgram');
const net = require('node:net');
const { compileFraming } = require('./tcp-framing');
const { performance } = require('node:perf_hooks');
const { clearTimeout } = require('node:timers');
const P = require('./protocol');

function statistics(rows) {
    const count = status => rows.filter(r => r.status === status).length;
    const passed = count('passed');
    const validated = count('validated');
    const matched = count('matched');
    const sent = count('sent');
    const cancelled = count('cancelled');
    const failed = rows.length - passed - matched - validated - cancelled - sent;
    const times = rows.filter(r => r.actual).map(r => r.elapsedMs);
    return {
        passed, matched, validated, sent, cancelled, failed, timeouts: count('timeout'),
        ignored: rows.reduce((sum, row) => sum + row.ignored, 0),
        meanMs: times.length ? Math.round(times.reduce((a, b) => a + b, 0) * 100 / times.length) / 100 : null
    };
}

function runTrial(config, { signal, onProgress = () => {}, onPacket = () => {} }) {
    P.validateTrialOptions(config);
    const plan = P.planTrial(config.profiles, config.text);
    const { ip, port, timeout, interval, stopOnFailure, protocol = 'UDP' } = config;
    const tcp = protocol === 'TCP';
    const replies = tcp ? plan.filter(step => step.response) : [];
    const decoder = replies.length ? compileFraming(replies, 'response')() : null;
    const report = {
        protocol, ip, port, timeout, interval, stopOnFailure, startedAt: Date.now(),
        total: plan.length, results: []
    };
    const socket = tcp ? new net.Socket() : dgram.createSocket('udp4');
    return new Promise((resolve, reject) => {
        let timer;
        let pending;
        let started;
        let done = false;
        function finish(reason, error) {
            if (done) return;
            done = true;
            clearTimeout(timer);
            signal.removeEventListener('abort', stop);
            if (tcp) socket.destroy();
            else socket.close();
            if (error && !report.results.length) return reject(error);
            if (error) report.error = error.message;
            const skipped = plan.length - report.results.length;
            resolve({ ...report, reason, skipped, stats: statistics(report.results), endedAt: Date.now() });
        }
        function complete(status, error = '', actual = null, ended = performance.now()) {
            const row = pending;
            pending = null;
            clearTimeout(timer);
            row.elapsedMs = Math.round((ended - started) * 100) / 100;
            row.status = status;
            row.error = error;
            if (actual) {
                row.actual = P.hex(actual);
                row.summary = P.summarize(plan[row.index - 1].response, actual);
            }
            report.results.push(row);
            onProgress({ row });
            if (done) return;
            if (status === 'cancelled') return finish('cancelled');
            if (status === 'error') return finish('error');
            // TCP 超时后不能假定下一段数据属于下一步，也不重发可能已经执行的控制命令。
            if (error && (stopOnFailure || (tcp && ['timeout', 'invalid'].includes(status)))) return finish('failed');
            if (row.index === plan.length) return finish('completed');
            timer = setTimeout(sendNext, interval);
        }
        function stop() {
            if (pending) complete('cancelled', '已停止等待，已提交的请求无法撤回');
            else finish('cancelled');
        }
        function fail(err) {
            if (done) return;
            if (pending) complete('error', err.message + partial());
            else finish('error', err);
        }
        function partial() {
            if (!decoder?.buffered.length) return '';
            pending.partial = P.hex(decoder.buffered);
            return ' · TCP 帧未收全，已收 ' + decoder.buffered.length + ' B';
        }
        function expire() {
            if (!plan[pending.index - 1].response) return complete('error', '请求写入超时，已停止下发');
            if (pending.ignored) complete('invalid', '未收到合格响应 · ' + pending.firstRejected.error + partial());
            else complete('timeout', `等待 ${timeout} ms 未收到完整响应` + partial());
        }
        function sendNext() {
            if (done) return;
            if (decoder?.buffered.length) return fail(new Error('步间收到不完整的 TCP 帧，已停止后续下发'));
            const i = report.results.length;
            const { name, input, response, expected, checks } = plan[i];
            const row = pending = {
                index: i + 1, name, request: P.hex(input), expected: expected ? P.hex(expected) : null,
                expectedFields: checks ? Object.fromEntries(checks.map(c => [c.field.name, c.raw])) : null,
                time: Date.now(), ignored: 0
            };
            onProgress({ index: row.index, name, requestOnly: !response });
            started = performance.now();
            if (done) return;
            timer = setTimeout(expire, timeout);
            try {
                const sent = err => {
                    if (err) {
                        if (pending === row) fail(err);
                        return;
                    }
                    onPacket('sent', input, report.localPort, protocol + ' 实测 · ' + name);
                    // 只在系统完成写入后推进，不把发送成功计作设备确认。
                    if (!response && pending === row && !done) complete('sent');
                };
                if (tcp) socket.write(input, sent);
                else socket.send(input, sent);
            } catch (err) {
                fail(err);
            }
        }
        socket.on('error', fail);
        function receive(bytes) {
            if (!pending || done) return;
            const { input, expected, response, checks } = plan[pending.index - 1];
            if (!response) return;
            const received = performance.now();
            if (received - started >= timeout) return expire();
            const issue = response.mismatch(bytes, input);
            if (issue) {
                // 错站、旧流水号及坏帧都不能抢占本次响应。仅保留首个样本，不延长超时。
                if (!pending.ignored) {
                    pending.firstRejected = { error: issue, rawHex: P.hex(bytes.subarray(0, 4096)), size: bytes.length };
                    onPacket('recv', bytes, report.localPort);
                }
                pending.ignored++;
                return;
            }
            onPacket('recv', bytes, report.localPort);
            const error = checks ? P.fieldDifference(checks, bytes) : P.difference(expected, bytes, response);
            const success = checks ? 'matched' : expected ? 'passed' : 'validated';
            complete(error ? 'mismatch' : success, error, bytes, received);
        }
        if (tcp) {
            socket.setNoDelay(true);
            socket.on('data', chunk => {
                if (!decoder || done) return;
                try {
                    for (const frame of decoder.split(chunk)) {
                        receive(frame);
                        if (done) break;
                    }
                } catch (err) { fail(err); }
            });
            socket.on('end', () => fail(new Error('TCP 对端已断开连接')));
            timer = setTimeout(() => fail(new Error('TCP 连接超时')), 5000);
        } else socket.on('message', receive);
        if (signal.aborted) return stop();
        signal.addEventListener('abort', stop, { once: true });
        try {
            socket.connect(port, ip, () => {
                if (done) return;
                clearTimeout(timer);
                report.localPort = socket.address().port;
                sendNext();
            });
        } catch (err) {
            fail(err);
        }
    });
}

module.exports = { runTrial };
