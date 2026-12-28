// 一次实测使用一个独立的、连接到指定对端的 UDP 套接字。同一时刻只等待一条响应。
const dgram = require('node:dgram');
const { performance } = require('node:perf_hooks');
const { clearTimeout } = require('node:timers');
const P = require('./protocol');

function statistics(rows) {
    const count = status => rows.filter(r => r.status === status).length;
    const passed = count('passed');
    const validated = count('validated');
    const matched = count('matched');
    const cancelled = count('cancelled');
    const failed = rows.length - passed - matched - validated - cancelled;
    const times = rows.filter(r => r.actual).map(r => r.elapsedMs);
    return {
        passed, matched, validated, cancelled, failed, timeouts: count('timeout'),
        ignored: rows.reduce((sum, row) => sum + row.ignored, 0),
        meanMs: times.length ? Math.round(times.reduce((a, b) => a + b, 0) * 100 / times.length) / 100 : null
    };
}

function runTrial(config, { signal, onProgress = () => {}, onPacket = () => {} }) {
    P.validateTrialOptions(config);
    const plan = P.planTrial(config.profiles, config.text);
    const { ip, port, timeout, interval, stopOnFailure } = config;
    const report = {
        protocol: 'UDP', ip, port, timeout, interval, stopOnFailure, startedAt: Date.now(),
        total: plan.length, results: []
    };
    const socket = dgram.createSocket('udp4');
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
            socket.close();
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
            if (error && stopOnFailure) return finish('failed');
            if (row.index === plan.length) return finish('completed');
            timer = setTimeout(sendNext, interval);
        }
        function stop() {
            if (pending) complete('cancelled', '已停止等待，已提交的请求无法撤回');
            else finish('cancelled');
        }
        function fail(err) {
            if (done) return;
            if (pending) complete('error', err.message);
            else finish('error', err);
        }
        function expire() {
            if (pending.ignored) complete('invalid', '未收到合格响应 · ' + pending.firstRejected.error);
            else complete('timeout', `等待 ${timeout} ms 未收到响应`);
        }
        function sendNext() {
            if (done) return;
            const i = report.results.length;
            const { name, input, expected, checks } = plan[i];
            const row = pending = {
                index: i + 1, name, request: P.hex(input), expected: expected ? P.hex(expected) : null,
                expectedFields: checks ? Object.fromEntries(checks.map(c => [c.field.name, c.raw])) : null,
                time: Date.now(), ignored: 0
            };
            onProgress({ index: row.index, name });
            started = performance.now();
            if (done) return;
            timer = setTimeout(expire, timeout);
            try {
                socket.send(input, err => {
                    if (err) {
                        if (pending === row) fail(err);
                        return;
                    }
                    onPacket('sent', input, report.localPort, 'UDP 实测 · ' + name);
                });
            } catch (err) {
                fail(err);
            }
        }
        socket.on('error', fail);
        socket.on('message', bytes => {
            if (!pending || done) return;
            const received = performance.now();
            if (received - started >= timeout) return expire();
            const { input, expected, response, checks } = plan[pending.index - 1];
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
        });
        if (signal.aborted) return stop();
        signal.addEventListener('abort', stop, { once: true });
        try {
            socket.connect(port, ip, () => {
                if (done) return;
                report.localPort = socket.address().port;
                sendNext();
            });
        } catch (err) {
            fail(err);
        }
    });
}

module.exports = { runTrial };
