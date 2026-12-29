// 从模板的固定字节与长度字段推导帧边界。只看已经到齐的字节，不以 data 事件作为边界。
function compileFraming(templates, side) {
    const frames = [...new Map(templates.map(t => [t[side], t])).values()].map(t => {
        const frame = t[side];
        const bytes = frame.build(side === 'response' ? t.request.build() : undefined);
        const known = new Int16Array(frame.size).fill(-1);
        for (const f of frame.fields) {
            if (f.kind === 'fixed' || f.kind === 'length') {
                known.set(bytes.subarray(f.offset, f.offset + f.size), f.offset);
            }
        }
        return { name: t.name, size: frame.size, known, probes: new Set() };
    });
    // 不同长度的任意两条规则，在较短帧结束前必须有至少一个可区分的字节。
    for (let i = 0; i < frames.length; i++) {
        const a = frames[i];
        for (const b of frames.slice(i + 1)) {
            if (a.size === b.size) continue;
            const offset = a.known.findIndex((v, j) => v >= 0 && b.known[j] >= 0 && b.known[j] !== v);
            if (offset < 0) {
                const label = side === 'request' ? '请求' : '响应';
                throw new Error(`TCP 无法区分「${a.name}」和「${b.name}」的${label}帧长，请增加固定命令字或长度字段，或分开运行`);
            }
            a.probes.add(offset);
            b.probes.add(offset);
        }
    }
    const min = Math.min(...frames.map(f => f.size));
    const max = Math.max(...frames.map(f => f.size));
    // 在每个可能的帧长处检查区分字节。最短候选已收全时，其他长度一定已被排除。
    function nextSize(bytes) {
        let next = Infinity;
        candidate: for (const frame of frames) {
            if (frame.size < bytes.length) continue;
            for (const i of frame.probes) {
                if (i < bytes.length && bytes[i] !== frame.known[i]) continue candidate;
            }
            if (frame.size === bytes.length) return frame.size;
            next = Math.min(next, frame.size);
        }
        if (!Number.isFinite(next)) throw new Error('TCP 帧长无法识别，请检查模板的长度或固定字段');
        return next;
    }

    return function createDecoder() {
        // 每条连接只保存一个未完成帧。整帧在当前数据块内时直接使用视图。
        const partial = Buffer.allocUnsafe(max);
        let used = 0;
        let need = min;
        function* split(chunk) {
            let offset = 0;
            while (offset < chunk.length) {
                const available = chunk.length - offset;
                if (!used && available >= min) {
                    let size = min;
                    while (min !== max && size <= available) {
                        const next = nextSize(chunk.subarray(offset, offset + size));
                        if (next === size) break;
                        size = next;
                    }
                    if (size <= available) {
                        const start = offset;
                        offset += size;
                        yield chunk.subarray(start, offset);
                        continue;
                    }
                    need = size;
                }
                const take = Math.min(available, need - used);
                partial.set(chunk.subarray(offset, offset + take), used);
                offset += take;
                used += take;
                if (used < need) continue;
                const bytes = partial.subarray(0, used);
                if (min !== max) need = nextSize(bytes);
                if (used === need) {
                    used = 0;
                    need = min;
                    yield Buffer.from(bytes);
                }
            }
        }
        return { split, get buffered() { return partial.subarray(0, used); } };
    };
}

module.exports = { compileFraming };
