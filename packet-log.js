// 合并同一轮事件循环内的收发日志。协议处理仍同步执行，发送和计时不等待界面。
const { setImmediate, clearImmediate } = require('node:timers');

function createPacketLog(emit) {
    let queue = [];
    let chars = 0;
    let pending;
    function clear() {
        if (pending) clearImmediate(pending);
        pending = null;
        queue = [];
        chars = 0;
    }
    function flush() {
        const batch = queue;
        clear();
        if (batch.length) emit(batch);
    }
    function append(row) {
        queue.push(row);
        chars += row.rawHex.length;
        if (queue.length >= 64 || chars >= 131072) flush();
        else if (!pending) pending = setImmediate(flush);
    }
    return { append, clear, flush };
}

module.exports = { createPacketLog };
