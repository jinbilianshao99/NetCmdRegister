// main.js
/**
 * Electron 应用的主进程脚本
 * * 主要功能：
 * 1. 创建和管理应用窗口
 * 2. 处理 UDP / TCP 服务端和客户端的生命周期
 * 3. 通过 IPC 与渲染进程通信
 * 4. (新增) 处理文件导入导出逻辑
 * * @file 主进程入口文件
 * @module main
 * @author jinbilianshao
 * @license MIT
 */

const { app, BrowserWindow, ipcMain, dialog, shell } = require('electron');
const path = require('path');
const { pathToFileURL } = require('node:url');
const dgram = require('dgram'); // 用于 UDP 通信的 Node.js 模块
const net = require('net'); // 用于 TCP 通信的 Node.js 模块
const fs = require('fs/promises'); // 用于文件读写

const { createPacketLog } = require('./packet-log');
const { isValidHexPayload } = require('./utils');

/**
 * 创建应用主窗口
 * * 初始化 BrowserWindow 实例并配置相关设置，
 * 同时初始化 UDP 客户端和设置 IPC 通信处理程序
 * * @function createWindow
 * @author jinbilianshao
 */
const createWindow = () => {
    // 创建浏览器窗口实例
    const win = new BrowserWindow({
        show: false,
        width: 1280,    // 窗口初始宽度
        height: 900,    // 窗口初始高度
        minWidth: 960,
        minHeight: 680,
        backgroundColor: '#f2f5f9',
        webPreferences: {
            preload: path.join(__dirname, 'preload.js'), // 预加载脚本路径
            additionalArguments: ['--netcmd-version=' + require('./package.json').version],
            contextIsolation: true // 启用上下文隔离以增强安全性
        }
    });

    const entry = path.join(__dirname, 'index.html');
    const trustedUrl = pathToFileURL(entry).href;
    const isTrustedSender = event => !win.isDestroyed() && event.sender === win.webContents
        && event.senderFrame === win.webContents.mainFrame && event.senderFrame?.url === trustedUrl;
    win.webContents.on('will-navigate', event => event.preventDefault());
    const links = new Set(['https://github.com/jinbilianshao99/NetCmdRegister', 'mailto:2013182991@qq.com']);
    win.webContents.setWindowOpenHandler(({ url }) => {
        if (links.has(url)) shell.openExternal(url).catch(err => console.error(err.message));
        return { action: 'deny' };
    });
    // 首帧已绘制再交给窗口管理器，避免合成器先显示空白窗口再重绘。
    win.once('ready-to-show', () => win.show());
    win.loadFile(entry).catch(err => {
        if (win.isDestroyed() || err.code === 'ERR_ABORTED') return;
        dialog.showErrorBox('无法打开主界面', err.message);
        win.close();
    });

    // UDP 原路应答发往客户端的临时端口，主动上报则通常发往单独的监听端口。
    const packets = createPacketLog(rows => {
        if (!win.isDestroyed()) win.webContents.send('packet-log', rows);
    });
    win.webContents.on('did-start-loading', packets.clear);
    win.webContents.on('render-process-gone', packets.clear);
    const receive = (protocol, msg, address, localPort) => {
        if (win.isDestroyed()) return;
        packets.append({
            type: 'recv', protocol, address, localPort, time: Date.now(), rawHex: msg.toString('hex')
        });
    };
    let trial = null;
    const stopTrial = () => trial?.abort();
    win.webContents.on('did-start-loading', stopTrial);
    win.webContents.on('render-process-gone', stopTrial);
    ipcMain.handle('stop-trial', event => {
        if (isTrustedSender(event)) stopTrial();
    });
    ipcMain.handle('run-trial', async (event, config) => {
        if (!isTrustedSender(event)) throw new Error('非法调用来源');
        if (trial) throw new Error('已有实测任务正在运行');
        const controller = trial = new AbortController();
        const notify = data => {
            if (!win.isDestroyed() && !controller.signal.aborted) win.webContents.send('trial-progress', data);
        };
        try {
            const { runTrial } = require('./trial');
            const report = await runTrial(config, {
                signal: controller.signal,
                onProgress: notify,
                onPacket: (type, bytes, localPort, name) => notify({ packet: {
                    type, localPort, name, time: Date.now(), protocol: config.protocol || 'UDP', framed: true,
                    address: config.ip + ':' + config.port, rawHex: Buffer.from(bytes).toString('hex')
                } })
            });
            return { ...report, version: require('./package.json').version };
        } finally {
            trial = null;
        }
    });

    // 同一监听会话只运行一套设备模拟。主动收发固定对端，应答发回实际来源。
    let simulation = null;
    let nextSession = 0;
    function stopSimulation() {
        simulation?.engine?.stop();
        simulation = null;
    }
    win.webContents.on('did-start-loading', stopSimulation);
    win.webContents.on('render-process-gone', stopSimulation);

    ipcMain.handle('start-flow', async (event, config) => {
        if (!isTrustedSender(event)) throw new Error('非法调用来源');
        const protocol = config?.protocol ?? 'UDP';
        if (!['UDP', 'TCP'].includes(protocol)) throw new Error('模拟协议无效');
        if (simulation && (simulation.tcp || protocol === 'TCP' || !simulation.standalone || config?.pair || config?.flow?.steps?.length !== 0)) {
            throw new Error('请先停止正在运行的模拟');
        }
        const session = ++nextSession;
        const notify = info => {
            if (simulation?.session !== session) return;
            if (info.service) return win.webContents.send('log-message', info.message, 'error');
            if (info.result) {
                packets.flush();
                simulation = null;
            }
            if (!win.isDestroyed()) win.webContents.send('flow-progress', { ...info, session });
        };
        if (protocol === 'TCP') {
            if (config.pair || config.peerPort !== 0 || !config.port) throw new Error('请检查 TCP 模拟端口与任务');
            const { createTcpDevice } = require('./tcp-device');
            const engine = createTcpDevice(config, {
                connections: count => notify({ connections: count }),
                packet: (type, bytes, address, name) => {
                    if (simulation?.session !== session) return;
                    packets.append({ type, protocol, address, name, framed: true, localPort: config.port, time: Date.now(),
                        rawHex: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('hex') });
                },
                log: (message, level = 'info') => {
                    if (simulation?.session === session && !win.isDestroyed()) win.webContents.send('log-message', message, level);
                },
                failed: message => notify({ result: 'failed', message, received: 0, sent: 0, time: Date.now() })
            });
            simulation = { session, tcp: true, standalone: true, engine, respond: engine.respond };
            try {
                await engine.start();
                if (simulation?.session !== session) throw new Error('TCP 监听已取消');
                return { session, variables: engine.respond.variables(), hasState: !!engine.respond.hasState };
            } catch (err) {
                if (simulation?.session === session) stopSimulation();
                throw err;
            }
        }
        const { createFlow, createPair } = require('./udp-flow');
        if (config?.pair) {
            const engine = createPair(config.flow, config.pair, notify);
            simulation = { engine, session };
            engine.start();
            return { session, variables: [] };
        }
        const socket = udpServer;
        if (!socket || socket.address().port !== config?.port) throw new Error('请先启动对应的 UDP 监听');
        const { peer, peerPort, flow } = config;
        if (!net.isIPv4(peer) || Number(peer.split('.')[0]) >= 224 || peer.startsWith('0.')) {
            throw new Error('请指定单个对端 IPv4 地址');
        }
        if (peerPort === config.port && peer.startsWith('127.')) throw new Error('回环测试请使用两个不同的端口');
        const standalone = flow.steps.length === 0;
        if (standalone && peerPort !== 0) throw new Error('自动应答按请求来源端口返回');
        const engine = createFlow(flow, {
            port: peerPort,
            send: (bytes, port, name, done) => {
                const data = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
                socket.send(data, port, peer, err => {
                    if (!err && !win.isDestroyed()) packets.append({
                        type: 'sent', protocol: 'UDP', address: peer + ':' + port, localPort: config.port, time: Date.now(),
                        name: (standalone ? '自动应答 · ' : '流程 · ') + name, rawHex: data.toString('hex')
                    });
                    done(err);
                });
            },
            notify
        });
        stopSimulation();
        simulation = { peer, engine, session, standalone, respond: engine.respond };
        engine.start();
        return { session, variables: engine.respond?.variables() || [], hasState: !!engine.respond?.hasState };
    });

    ipcMain.handle('device-state', (event, request) => {
        if (!isTrustedSender(event) || !simulation || request?.session !== simulation.session) {
            throw new Error('应答会话已改变，请重新打开联调验证');
        }
        const { respond } = simulation;
        if (!respond) throw new Error('当前模拟没有设备状态');
        let change;
        if (request.action === 'reset') respond.reset();
        else if (request.action === 'edit') change = respond.edit(request);
        else if (request.action !== 'snapshot') throw new Error('未知状态操作');
        return { entries: respond.snapshot(), change };
    });
    ipcMain.handle('stop-flow', event => {
        if (isTrustedSender(event)) stopSimulation();
    });

    // 刷新窗口会停用自动应答，仍在运行的监听端口需要重新显示。
    win.webContents.on('did-finish-load', () => {
        if (udpServer) {
            try {
                const port = udpServer.address().port;
                win.webContents.send('server-status', { running: true, port });
            } catch {
                // 尚未完成 bind 时由 listening 事件通知。
            }
        }
    });

    const receiveUDP = (socket) => {
        socket.on('message', (msg, peer) => {
            const address = `${peer.address}:${peer.port}`;
            const localPort = socket.address().port;
            receive('UDP', msg, address, localPort);
            if (!simulation || !peer.port || socket !== udpServer || peer.address !== simulation.peer || win.isDestroyed()) return;
            simulation.engine.receive(msg, peer.port);
        });
    };
    const tcpClients = new Map();
    let udpServer = null;
    const udpClient = dgram.createSocket('udp4');
    receiveUDP(udpClient);
    udpClient.on('error', (err) => {
        if (win.isDestroyed()) return;
        win.webContents.send('log-message', `UDP客户端错误: ${err.stack}`, 'error');
    });

    // --- UDP 服务端管理函数 ---

    /**
     * 启动 UDP 服务端
     * * @param {number} port - 要监听的本地端口号
     * @author jinbilianshao
     */
    const startUDPServer = (port) => new Promise(resolve => {
        if (udpServer) {
            win.webContents.send('log-message', 'UDP 服务正在运行或切换状态。', 'error');
            return resolve(false);
        }

        const socket = dgram.createSocket('udp4');
        udpServer = socket;

        socket.once('close', () => resolve(false));
        socket.on('error', (err) => {
            resolve(false);
            if (win.isDestroyed() || socket !== udpServer) return;
            if (err.code === 'EADDRINUSE') {
                win.webContents.send('log-message',
                    `端口 ${port} 已被占用，无法启动 UDP 服务。请更换端口或先关闭占用该端口的程序。`, 'error');
            } else {
                win.webContents.send('log-message',
                    `UDP服务错误: ${err.stack}`, 'error');
            }
            stopUDPServer();
        });

        receiveUDP(socket);

        socket.on('listening', () => {
            if (win.isDestroyed() || socket !== udpServer) return;
            const address = socket.address();
            resolve(true);
            win.webContents.send('log-message', 
                `UDP服务已启动，监听地址: ${address.address}:${address.port}`, 'info');
            win.webContents.send('server-status', { 
                running: true, 
                port: address.port 
            });
        });
        
        try {
            socket.bind(port);
        } catch (err) {
            win.webContents.send('log-message', 
                `绑定端口 ${port} 失败: ${err.message}`, 'error');
            resolve(false);
            stopUDPServer();
        }
    });

    /**
     * 停止 UDP 服务端
     * @author jinbilianshao
     */
    const stopUDPServer = () => {
        if (!udpServer) {
            win.webContents.send('log-message', 'UDP服务未运行', 'error');
            return;
        }
        
        if (simulation?.peer) stopSimulation();
        const socket = udpServer;
        udpServer = null;
        socket.close(() => {
            if (win.isDestroyed() || udpServer) return;
            win.webContents.send('log-message', 'UDP服务已成功关闭。', 'info');
            win.webContents.send('server-status', { running: false });
        });
    };

    // --- IPC 通信处理 ---

    ipcMain.handle('start-udp-server', (event, port) => {
        if (!isTrustedSender(event)) return;
        if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('监听端口无效');
        return startUDPServer(port);
    });

    ipcMain.handle('stop-udp-server', (event) => {
        if (!isTrustedSender(event)) return;
        stopUDPServer();
    });

    const prepareMessage = (event, command) => {
        if (!isTrustedSender(event)) throw new Error('Untrusted IPC sender.');
        if (!Number.isInteger(command?.port) || command.port < 1 || command.port > 65535 ||
            typeof command.ip !== 'string' || !command.ip.trim()) throw new Error('发送目标无效');
        if (!isValidHexPayload(command.payload)) throw new Error('命令内容不是合法的十六进制');
        return Buffer.from(command.payload.replace(/\s/g, ''), 'hex');
    };

    ipcMain.handle('send-udp-command', (event, command) => {
        const message = prepareMessage(event, command);
        return new Promise((resolve, reject) => {
            udpClient.send(message, command.port, command.ip, err => {
                if (err) return reject(err);
                resolve({ time: Date.now() });
            });
        });
    });

    // 按 host:port 复用 TCP 连接。
    ipcMain.handle('send-tcp-command', (event, command) => {
        const message = prepareMessage(event, command);
        const key = `${command.ip}:${command.port}`;
        let client = tcpClients.get(key);
        if (!client || !client.writable || client.destroyed) {
            client = net.createConnection({ host: command.ip, port: command.port });
            tcpClients.set(key, client);
            // 仅限制建连时间。已连接的设备可能长时间静默后再上报。
            client.setTimeout(5000, () => client.destroy(new Error('连接超时')));
            client.once('connect', () => client.setTimeout(0));
            client.on('data', (chunk) => receive('TCP', chunk, key, client.localPort));
            client.on('error', (err) => {
                if (!win.isDestroyed()) {
                    win.webContents.send('log-message', `TCP 连接 ${key} 错误: ${err.message}`, 'error');
                }
            });
            client.once('close', () => {
                if (tcpClients.get(key) === client) tcpClients.delete(key);
            });
        }
        // net.Socket 在建连期间按调用顺序排队，首条命令也立即入队。
        return new Promise((resolve, reject) => {
            client.write(message, err => err ? reject(err) : resolve({ time: Date.now() }));
        });
    });

    // --- 文件处理 IPC ---
    /**
     * 处理导出命令的请求
     */
    const saveText = async (event, data, options) => {
        if (!isTrustedSender(event)) return { success: false, error: '非法调用来源' };
        const { canceled, filePath } = await dialog.showSaveDialog(win, options);
        if (canceled || !filePath) return { success: false, canceled: true };
        try {
            await fs.writeFile(filePath, data, 'utf8');
            return { success: true };
        } catch (error) {
            return { success: false, error: error.message };
        }
    };
    ipcMain.handle('export-commands', (event, data) => saveText(event, data, {
        title: '导出命令配置',
        defaultPath: 'net-cmd-config.json',
        filters: [{ name: 'JSON Files', extensions: ['json'] }]
    }));
    ipcMain.handle('export-profile', (event, data) => saveText(event, data, {
        title: '导出协议模板',
        defaultPath: 'protocol.json',
        filters: [{ name: 'JSON', extensions: ['json'] }]
    }));
    ipcMain.handle('export-flow', (event, data) => saveText(event, data, {
        title: '导出方案及关联模板', defaultPath: 'netcmd-flow.json',
        filters: [{ name: 'JSON', extensions: ['json'] }]
    }));
    ipcMain.handle('export-trial', (event, data) => saveText(event, data, {
        title: '导出联调验证报告',
        defaultPath: `netcmd-trial-${Date.now()}.json`,
        filters: [{ name: 'JSON', extensions: ['json'] }]
    }));
    ipcMain.handle('export-log', (event, data) => saveText(event, data, {
        title: '导出当前日志',
        defaultPath: `net-cmd-log-${Date.now()}.json`,
        filters: [{ name: 'JSON Files', extensions: ['json'] }]
    }));

    /**
     * 处理导入命令的请求
     */
    ipcMain.handle('import-commands', async (event, profile = false) => {
        if (!isTrustedSender(event)) return { success: false, error: '非法调用来源' };
        const { canceled, filePaths } = await dialog.showOpenDialog({
            title: profile === 'flow' ? '导入方案' : profile ? '导入协议模板' : '导入命令配置',
            filters: [{ name: '配置', extensions: profile ? ['json'] : ['json', 'cfg'] }],
            properties: ['openFile']
        });

        if (!canceled && filePaths.length > 0) {
            try {
                const filePath = filePaths[0];
                const data = await fs.readFile(filePath, 'utf-8');
                return { success: true, data, filePath };
            } catch (error) {
                return { success: false, error: error.message };
            }
        }
        return { success: false, error: '用户取消了操作' };
    });

    win.once('closed', () => {
        packets.clear();
        stopTrial();
        stopSimulation();
        for (const socket of tcpClients.values()) socket.destroy();
        if (udpServer) udpServer.close();
        udpClient.close();
        for (const channel of ['start-flow', 'export-flow', 'run-trial', 'stop-trial', 'export-trial', 'start-udp-server', 'stop-udp-server', 'send-udp-command',
            'send-tcp-command', 'export-commands', 'export-log', 'import-commands', 'stop-flow', 'device-state', 'export-profile']) {
            ipcMain.removeHandler(channel);
        }
    });
};

// --- 应用生命周期管理 ---

app.whenReady().then(() => {
    createWindow();

    app.on('activate', () => {
        if (BrowserWindow.getAllWindows().length === 0) {
            createWindow();
        }
    });
});

app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') {
        app.quit();
    }
});
