// main.js
/**
 * Electron 应用的主进程脚本
 * * 主要功能：
 * 1. 创建和管理应用窗口
 * 2. 处理 UDP 服务端和客户端的生命周期
 * 3. 通过 IPC 与渲染进程通信
 * 4. (新增) 处理文件导入导出逻辑
 * * @file 主进程入口文件
 * @module main
 * @author jinbilianshao
 * @version 1.1.0
 * @license MIT
 */

const { app, BrowserWindow, ipcMain, dialog } = require('electron');
const path = require('path');
const dgram = require('dgram'); // 用于 UDP 通信的 Node.js 模块
const net = require('net'); // 用于 TCP 通信的 Node.js 模块
const fs = require('fs/promises'); // 用于文件读写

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
        width: 1200,    // 窗口初始宽度 (适当加宽以容纳新按钮)
        height: 950,    // 窗口初始高度
        webPreferences: {
            preload: path.join(__dirname, 'preload.js'), // 预加载脚本路径
            contextIsolation: true // 启用上下文隔离以增强安全性
        }
    });

    // 校验 IPC 调用是否来自本应用的渲染进程，防止外部脚本滥用
    const isTrustedSender = (event) => {
        const frameUrl = event.senderFrame && event.senderFrame.url;
        return typeof frameUrl === 'string' && frameUrl.startsWith('file://');
    };

    // 加载应用的 HTML 文件
    win.loadFile('index.html');
    // 开发时取消下面注释可以打开开发者工具
    // win.webContents.openDevTools();

    // UDP 原路应答发往客户端的临时端口，主动上报则通常发往单独的监听端口。
    const receive = (protocol, msg, address, localPort) => {
        if (win.isDestroyed()) return;
        win.webContents.send('recv-message', {
            protocol, address, localPort, time: Date.now(), rawHex: msg.toString('hex')
        });
    };
    const receiveUDP = (socket) => {
        socket.on('message', (msg, peer) => {
            receive('UDP', msg, `${peer.address}:${peer.port}`, socket.address().port);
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
    const startUDPServer = (port) => {
        if (udpServer) {
            win.webContents.send('log-message', 'UDP 服务正在运行或切换状态。', 'error');
            return;
        }

        const socket = dgram.createSocket('udp4');
        udpServer = socket;

        socket.on('error', (err) => {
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
            stopUDPServer();
        }
    };

    /**
     * 停止 UDP 服务端
     * @author jinbilianshao
     */
    const stopUDPServer = () => {
        if (!udpServer) {
            win.webContents.send('log-message', 'UDP服务未运行', 'error');
            return;
        }
        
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
        startUDPServer(port);
    });

    ipcMain.handle('stop-udp-server', (event) => {
        if (!isTrustedSender(event)) return;
        stopUDPServer();
    });

    const prepareMessage = (event, command) => {
        if (!isTrustedSender(event)) throw new Error('Untrusted IPC sender.');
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
    ipcMain.handle('export-log', (event, data) => saveText(event, data, {
        title: '导出当前日志',
        defaultPath: `net-cmd-log-${Date.now()}.json`,
        filters: [{ name: 'JSON Files', extensions: ['json'] }]
    }));

    /**
     * 处理导入命令的请求
     */
    ipcMain.handle('import-commands', async (event) => {
        if (!isTrustedSender(event)) return { success: false, error: '非法调用来源' };
        const { canceled, filePaths } = await dialog.showOpenDialog({
            title: '导入命令配置',
            filters: [{ name: '配置', extensions: ['json', 'cfg'] }],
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
        for (const socket of tcpClients.values()) socket.destroy();
        if (udpServer) udpServer.close();
        udpClient.close();
        for (const channel of ['start-udp-server', 'stop-udp-server', 'send-udp-command',
            'send-tcp-command', 'export-commands', 'export-log', 'import-commands']) {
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