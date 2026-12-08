/**
 * tosu WebSocket 管理器（v2 / v2-precise / commands）
 *
 * 用法：
 *   const socket = new WebSocketManager(window.location.host, { counterPath: window.COUNTER_PATH });
 *   socket.api_v2((data) => { ... }, FILTERS);   // 主数据流
 *   socket.commands((data) => { ... });          // Settings API 回包
 *   socket.requestSettings();
 *
 * 说明：
 *  - `?l=<counterPath>` 让 tosu 知道这条连接属于哪个 counter，Settings API 靠它匹配。
 *  - 断线自动重连（1s 一次），重连后自动重发 filters。
 *  - `onConnectionChange(connected)` 用来区分「tosu 没起来」和「osu! 没运行」。
 */
export default class WebSocketManager {
    constructor(host = (typeof window !== 'undefined' ? window.location.host : '127.0.0.1:24050'), { counterPath = '' } = {}) {
        this.host = host;
        this.counterPath = counterPath;
        this.sockets = {};
        this.onConnectionChange = null;   // (connected: boolean) => void
        this.pendingCommands = new Map();
        this.reconnectTimers = new Map();
        this.destroyed = false;
    }

    setHost(host, reconnect = true) {
        const normalized = typeof host === 'string' ? host.trim() : '';
        if (!normalized || normalized === this.host) return false;

        this.host = normalized;
        if (reconnect) {
            for (const socket of Object.values(this.sockets)) {
                try { socket.close(); } catch { /* 忽略，交给重连循环 */ }
            }
        }
        return true;
    }

    _buildUrl(path) {
        const query = `?l=${encodeURIComponent(this.counterPath ?? '')}`;
        return `ws://${this.host}${path}${query}`;
    }

    createConnection(path, callback, filters, hooks = {}) {
        let reconnectTimer = null;

        const connect = () => {
            if (this.destroyed) return;
            let socket;
            try {
                socket = new WebSocket(this._buildUrl(path));
            } catch (error) {
                console.log('[SessionSummary] websocket create failed:', error);
                reconnectTimer = setTimeout(connect, 2000);
                this.reconnectTimers.set(path, reconnectTimer);
                return;
            }
            this.sockets[path] = socket;

            socket.onopen = () => {
                if (this.destroyed || this.sockets[path] !== socket) return;
                if (reconnectTimer) clearTimeout(reconnectTimer);
                this.reconnectTimers.delete(path);
                if (Array.isArray(filters)) socket.send(`applyFilters:${JSON.stringify(filters)}`);
                hooks.onOpen?.();
            };

            socket.onclose = () => {
                if (this.sockets[path] !== socket) return;
                delete this.sockets[path];
                hooks.onClose?.();
                if (!this.destroyed) {
                    reconnectTimer = setTimeout(connect, 1000);
                    this.reconnectTimers.set(path, reconnectTimer);
                }
            };

            socket.onmessage = (event) => {
                if (this.destroyed || this.sockets[path] !== socket) return;
                try {
                    const data = JSON.parse(event.data);
                    if (!data || typeof data !== 'object') return;
                    if (data.error || data.message?.error) return;   // tosu 未就绪时回的 { error: 'not_ready' }
                    callback(data);
                } catch (error) {
                    console.log('[SessionSummary] message parse error:', error);
                }
            };
        };

        connect();
    }

    /** tosu 自有 API：state / resultsScreen / beatmap 等 */
    api_v2(callback, filters) {
        this.createConnection('/websocket/v2', callback, filters, {
            onOpen: () => this.onConnectionChange?.(true),
            onClose: () => this.onConnectionChange?.(false),
        });
    }

    /** 高精度数据（按键、hit error…），本 counter 暂时用不到 */
    api_v2_precise(callback, filters) {
        this.createConnection('/websocket/v2/precise', callback, filters);
    }

    /** Settings API 通道 */
    commands(callback) {
        this.createConnection('/websocket/commands', (data) => callback(data), undefined, {
            onOpen: () => {
                this.pendingCommands.set('getSettings', encodeURIComponent(this.counterPath ?? ''));
                this._flushCommands();
            },
        });
    }

    _flushCommands() {
        const path = '/websocket/commands';
        const socket = this.sockets[path];
        if (!socket || socket.readyState !== WebSocket.OPEN || this.destroyed) return;
        for (const [name, command] of this.pendingCommands) {
            try {
                socket.send(`${name}:${command}`);
                this.pendingCommands.delete(name);
            } catch { break; }
        }
    }

    sendCommand(name, command) {
        if (this.destroyed) return;
        if (!this.pendingCommands.has(name) && this.pendingCommands.size >= 16) {
            this.pendingCommands.delete(this.pendingCommands.keys().next().value);
        }
        this.pendingCommands.set(name, command);
        this._flushCommands();
    }

    /** 请求当前 counter 的设置值（tosu 会以 `getSettings` 命令回包） */
    requestSettings() {
        this.sendCommand('getSettings', encodeURIComponent(this.counterPath ?? ''));
    }

    destroy() {
        this.destroyed = true;
        for (const timer of this.reconnectTimers.values()) clearTimeout(timer);
        this.reconnectTimers.clear();
        for (const socket of Object.values(this.sockets)) socket.close();
        this.sockets = {};
        this.pendingCommands.clear();
    }
}
