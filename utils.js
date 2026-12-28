// utils.js
/**
 * 纯函数工具库：浏览器（window）与 Node（CommonJS）双环境可用，便于单元测试。
 * @module utils
 * @author jinbilianshao
 * @license MIT
 */

/**
 * 校验 payload 是否为合法的十六进制字节序列（允许空格分隔，必须为偶数个 hex 字符）
 * @param {string} payload
 * @returns {boolean}
 */
function isValidHexPayload(payload) {
    if (typeof payload !== 'string') return false;
    const hex = payload.replace(/\s/g, '');
    return hex.length > 0 && hex.length % 2 === 0 && /^[0-9a-fA-F]+$/.test(hex);
}

/**
 * HTML 转义，防止 XSS
 * @param {string} str
 * @returns {string}
 */
function escapeHtml(str) {
    return String(str)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

/**
 * 解析 NetAssist 软件的 .cfg 文件
 * 支持 [BATCHSEND] 和 [SHORTCUT] 区域
 * @param {string} cfgData - 文件内容
 * @returns {Array<{name: string, payload: string}>}
 */
function parseCfgCommands(cfgData) {
    const parsedCmds = [];
    const lines = String(cfgData).split(/\r?\n/);
    let inBatchSendSection = false;
    let inShortcutSection = false;

    lines.forEach(line => {
        const trimmed = line.trim();
        if (!trimmed) return;

        if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
            const section = trimmed.toUpperCase();
            inBatchSendSection = (section === '[BATCHSEND]');
            inShortcutSection = (section === '[SHORTCUT]');
            return;
        }

        if (inBatchSendSection) {
            const parts = trimmed.split('=');
            if (parts.length >= 2) {
                const valuePart = parts.slice(1).join('=');
                const fields = valuePart.split('|');
                if (fields.length >= 5) {
                    const name = fields[3].trim();
                    const payload = fields[4].trim();
                    if (name && payload) {
                        parsedCmds.push({ name, payload });
                    }
                }
            }
        }

        if (inShortcutSection) {
            const parts = trimmed.split('=');
            if (parts.length >= 2) {
                const name = parts[0].trim();
                const valuePart = parts.slice(1).join('=');
                const fields = valuePart.split('|');
                if (fields.length >= 4) {
                    const rawPayload = fields[3].trim();
                    const payload = rawPayload.match(/.{1,2}/g)?.join(' ')?.toUpperCase() || '';
                    if (name && payload) {
                        parsedCmds.push({ name, payload });
                    }
                }
            }
        }
    });

    return parsedCmds;
}

/**
 * 规范化命令数组：过滤非法条目（缺字段或 payload 非 hex）
 * @param {Array} arr
 * @returns {Array<{name: string, payload: string}>}
 */
function normalizeCommands(arr) {
    if (!Array.isArray(arr)) return [];
    return arr.filter(cmd => {
        return cmd && typeof cmd.name === 'string' && cmd.name.trim()
            && typeof cmd.payload === 'string' && isValidHexPayload(cmd.payload);
    }).map(cmd => ({ name: cmd.name.trim(), payload: cmd.payload.trim() }));
}

const utf8Decoder = typeof TextDecoder !== 'undefined' ? new TextDecoder() : null;

/**
 * 将十六进制字符串按指定编码解码显示
 * @param {string} rawHex - 无空格的十六进制字符串
 * @param {string} mode - hex | ascii | utf8
 * @returns {string}
 */
function decodeHex(rawHex, mode) {
    try {
        if (mode === 'hex') {
            const len = rawHex.length;
            if (!len) return '';
            const upper = rawHex.toUpperCase();
            if (len <= 2) return upper;
            let out = upper.slice(0, 2);
            for (let i = 2; i < len; i += 2) out += ' ' + upper.slice(i, i + 2);
            return out;
        }
        const count = rawHex.length >>> 1;
        if (mode === 'ascii') {
            let text = '';
            for (let i = 0; i < count; i++) {
                const byte = parseInt(rawHex.slice(i * 2, i * 2 + 2), 16);
                text += byte >= 32 && byte <= 126 ? String.fromCharCode(byte) : '.';
            }
            return text;
        }
        // contextIsolation 下的渲染进程没有 Node Buffer。
        const bytes = new Uint8Array(count);
        for (let i = 0; i < count; i++) {
            bytes[i] = parseInt(rawHex.slice(i * 2, i * 2 + 2), 16);
        }
        const decoder = utf8Decoder || new TextDecoder();
        return decoder.decode(bytes).replace(/[\x00-\x1f\x7f]/g, '.');
    } catch {
        return rawHex;
    }
}

// 序号用于增量刷新和淘汰旧 DOM 节点，暂停时只冻结读视图。
class LogBuffer {
    constructor(capacity = 800) {
        this.capacity = capacity;
        this.clear();
    }

    clear() {
        this.rows = new Array(this.capacity);
        this.total = 0;
        this.sentBytes = 0;
        this.recvBytes = 0;
    }

    append(entry) {
        const id = this.total++;
        this.rows[id % this.capacity] = { id, ...entry };
        if (entry.type === 'sent') this.sentBytes += entry.rawHex.length / 2;
        if (entry.type === 'recv') this.recvBytes += entry.rawHex.length / 2;
    }

    since(start = 0) {
        const rows = [];
        for (let id = Math.max(start, this.total - this.capacity); id < this.total; id++) {
            rows.push(this.rows[id % this.capacity]);
        }
        return rows;
    }
}

const api = {
    LogBuffer,
    isValidHexPayload,
    escapeHtml,
    parseCfgCommands,
    normalizeCommands,
    decodeHex
};

// 双环境导出
if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
}
if (typeof window !== 'undefined') {
    window.NetCmdUtils = api;
}
