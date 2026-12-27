// node benchmark-match.js [旧版 protocol.js 路径]，交替测量相同请求的规则匹配。
const { performance } = require('node:perf_hooks');
const path = require('node:path');
const assert = require('node:assert/strict');

function benchmark(protocol) {
    const profiles = Array.from({ length: 16 }, (_, i) => {
        const rule = protocol.example();
        rule.request = [
            { name: '载荷', kind: 'data', size: 1024, value: 'AA'.repeat(1024) },
            { name: '校验', kind: 'check', size: 2, order: 'le', algorithm: 'modbus' },
            { name: '类型', kind: 'fixed', size: 1, value: i.toString(16).padStart(2, '0') }
        ];
        rule.response = rule.request.slice(-1);
        return rule;
    });
    const route = protocol.responder(profiles);
    const packet = protocol.compile(profiles[0]).request.build();
    return () => {
        const start = performance.now();
        for (let i = 0; i < 1000; i++) assert.equal(route(packet).reply[0], 0);
        return Math.round(performance.now() - start);
    };
}

const runs = [benchmark(require('./protocol'))];
if (process.argv[2]) runs.unshift(benchmark(require(path.resolve(process.argv[2]))));
runs.forEach(run => run());
const results = Array.from({ length: 5 }, () => runs.map(run => run()));
console.log('每轮耗时 (ms)', results);
console.log('中位数 (ms)', runs.map((_, i) => results.map(row => row[i]).sort((a, b) => a - b)[2]));
