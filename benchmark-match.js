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
    const raw = protocol.hex(packet);
    const { request, response } = protocol.compile(protocol.stationExamples()[0]);
    const query = request.build();
    const reply = response.build(query);
    return {
        '解析 1027 字节 HEX × 2000': () => {
            for (let i = 0; i < 2000; i++) assert.equal(protocol.parse(raw).length, packet.length);
        },
        '核对 20 字节响应 × 50000': () => {
            for (let i = 0; i < 50000; i++) assert.equal(response.mismatch(reply, query), '');
        },
        '匹配 16 条同长规则 × 5000': () => {
            for (let i = 0; i < 5000; i++) assert.equal(route(packet).reply[0], 0);
        }
    };
}

const runs = [benchmark(require('./protocol'))];
if (process.argv[2]) runs.unshift(benchmark(require(path.resolve(process.argv[2]))));
console.log('中位耗时 ms', runs.length > 1 ? '基线 / 当前' : '当前');
for (const name of Object.keys(runs[0])) {
    const results = runs.map(() => []);
    runs.forEach(run => run[name]());
    for (let round = 0; round < 7; round++) {
        for (let j = 0; j < runs.length; j++) {
            const index = (j + round) % runs.length;
            const start = performance.now();
            runs[index][name]();
            results[index].push(performance.now() - start);
        }
    }
    console.log(name, results.map(times => times.sort((a, b) => a - b)[3].toFixed(2)).join(' / '));
}
