// 一个监听会话共享一份设备状态，每条 TCP 连接独立组帧并原路应答。
const net = require('node:net');
const { setImmediate: yieldTurn } = require('node:timers/promises');
const P = require('./protocol');
const F = require('./flow-model');
const { compileFraming } = require('./tcp-framing');

function waitWritable(socket) {
    return new Promise(resolve => {
        function resume() {
            socket.off('close', resume);
            socket.off('drain', resume);
            resolve();
        }
        socket.once('close', resume);
        socket.once('drain', resume);
    });
}

function createTcpDevice({ flow, peer, port }, { packet, log, failed, connections = () => {} }) {
    P.validatePeer(peer);
    if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('TCP 监听端口无效');
    if (flow?.steps?.length || flow?.batch !== undefined) throw new Error('TCP 模拟设备只使用勾选的应答模板');
    const { respond, serviceRules } = F.compile(flow);
    const createDecoder = compileFraming(serviceRules, 'request');
    const clients = new Set();
    const controller = new AbortController();
    const { signal } = controller;
    let listening = false;
    async function serve(socket, address) {
        const decoder = createDecoder();
        let count = 0;
        for await (const chunk of socket) {
            for (const bytes of decoder.split(chunk)) {
                if (signal.aborted || socket.destroyed) return;
                packet('recv', bytes, address);
                const result = respond(bytes);
                if (result?.error) log(address + ' · ' + result.error, 'error');
                else if (result?.reply) {
                    const ready = socket.write(result.reply, err => {
                        if (!err && !signal.aborted) packet('sent', result.reply, address, '自动应答 · ' + result.name);
                    });
                    if (!ready) await waitWritable(socket);
                }
                if (++count % 128 === 0) await yieldTurn();
            }
        }
        if (decoder.buffered.length && !signal.aborted) {
            log(`${address} 断开，丢弃未收全的 TCP 帧（已收 ${decoder.buffered.length} B）`, 'error');
        }
        socket.end();
    }
    let nextWarning = 0;
    const server = net.createServer({ allowHalfOpen: true }, socket => {
        if (signal.aborted) return socket.destroy();
        if (socket.remoteAddress !== peer || clients.size >= 16) {
            if (Date.now() >= nextWarning) {
                nextWarning = Date.now() + 1000;
                log(socket.remoteAddress !== peer ? 'TCP 来源未获允许 · ' + socket.remoteAddress : 'TCP 已达到 16 条连接上限', 'error');
            }
            return socket.destroy();
        }
        const address = peer + ':' + socket.remotePort;
        clients.add(socket);
        connections(clients.size);
        socket.setNoDelay(true);
        socket.once('close', () => {
            clients.delete(socket);
            if (!signal.aborted) connections(clients.size);
        });
        log('TCP 已连接 · ' + address);
        serve(socket, address).catch(err => {
            if (!signal.aborted) log('TCP ' + address + ' · ' + err.message, 'error');
            socket.destroy();
        });
    });
    function stop() {
        controller.abort();
        for (const client of clients) client.destroy();
    }
    function start() {
        return new Promise((resolve, reject) => {
            server.on('error', err => {
                const message = err.code === 'EADDRINUSE' ? 'TCP 端口 ' + port + ' 已被占用，请更换端口' : err.message;
                if (!listening) reject(new Error(message));
                else if (!signal.aborted) failed(message);
                stop();
            });
            server.once('close', () => {
                if (!listening) reject(new Error('TCP 监听已取消'));
            });
            server.listen({ port, host: peer.startsWith('127.') ? '127.0.0.1' : '0.0.0.0', signal }, () => {
                listening = true;
                resolve(server.address().port);
            });
        });
    }
    return { respond, start, stop };
}

module.exports = { createTcpDevice };
