// preload.js
/**
 * Electron 预加载脚本
 *
 * @file 预加载脚本
 * @module preload
 * @author jinbilianshao
 * @license MIT
 */

const { contextBridge, ipcRenderer } = require('electron');

/**
 * 暴露给渲染进程的 Electron API
 * @namespace electronAPI
 */
contextBridge.exposeInMainWorld('electronAPI', {
    /**
     * 发送 UDP 命令到主进程
     */
    sendUDPCommand: (command) => ipcRenderer.invoke('send-udp-command', command),

    /**
     * 通过 TCP 发送命令到主进程
     */
    sendTCPCommand: (command) => ipcRenderer.invoke('send-tcp-command', command),

    /**
     * 启动 UDP 服务
     */
    startUDPServer: (port) => ipcRenderer.invoke('start-udp-server', port),

    /**
     * 停止 UDP 服务
     */
    stopUDPServer: () => ipcRenderer.invoke('stop-udp-server'),
    
    /**
     * (新增) 导出命令到文件
     * @param {string} commandsData - JSON 格式的命令字符串
     * @returns {Promise<{success: boolean, error?: string}>}
     */
    exportCommands: (commandsData) => ipcRenderer.invoke('export-commands', commandsData),
    exportProfile: data => ipcRenderer.invoke('export-profile', data),
    importProfile: () => ipcRenderer.invoke('import-commands', true),
    version: process.argv.find(arg => arg.startsWith('--netcmd-version='))?.split('=')[1],
    deviceState: request => ipcRenderer.invoke('device-state', request),
    stopFlow: () => ipcRenderer.invoke('stop-flow'),
    onAutoReply: callback => {
        const handler = (_event, data) => callback(data);
        ipcRenderer.on('auto-reply', handler);
        return () => ipcRenderer.removeListener('auto-reply', handler);
    },
    importFlow: () => ipcRenderer.invoke('import-commands', 'flow'),
    startFlow: config => ipcRenderer.invoke('start-flow', config),
    exportFlow: data => ipcRenderer.invoke('export-flow', data),
    onFlowProgress: callback => {
        const handler = (_event, data) => callback(data);
        ipcRenderer.on('flow-progress', handler);
        return () => ipcRenderer.removeListener('flow-progress', handler);
    },
    runTrial: config => ipcRenderer.invoke('run-trial', config),
    stopTrial: () => ipcRenderer.invoke('stop-trial'),
    exportTrial: data => ipcRenderer.invoke('export-trial', data),
    onTrialProgress: callback => {
        const handler = (_event, data) => callback(data);
        ipcRenderer.on('trial-progress', handler);
        return () => ipcRenderer.removeListener('trial-progress', handler);
    },
    exportLog: (data) => ipcRenderer.invoke('export-log', data),

    /**
     * (新增) 从文件导入命令
     * @returns {Promise<{success: boolean, data?: string, error?: string}>}
     */
    importCommands: () => ipcRenderer.invoke('import-commands'),

    /**
     * 监听日志消息事件
     */
    onLogMessage: (callback) => {
        const handler = (_event, message, type) => callback(message, type);
        ipcRenderer.on('log-message', handler);
        return () => ipcRenderer.removeListener('log-message', handler);
    },

    /**
     * 监听服务器状态变化事件
     */
    onServerStatus: (callback) => {
        const handler = (_event, status) => callback(status);
        ipcRenderer.on('server-status', handler);
        return () => ipcRenderer.removeListener('server-status', handler);
    },

    /**
     * 监听原始接收数据（用于按不同编码解码显示）
     */
    onRecvMessage: (callback) => {
        const handler = (_event, data) => callback(data);
        ipcRenderer.on('recv-message', handler);
        return () => ipcRenderer.removeListener('recv-message', handler);
    }
});