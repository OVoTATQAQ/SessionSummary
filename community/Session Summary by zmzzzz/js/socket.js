/**
 * Minimal reconnecting WebSocket manager for tosu v2 data and settings commands.
 */
export default class WebSocketManager {
    constructor(host = (typeof window !== 'undefined' ? window.location.host : '127.0.0.1:24050'), { counterPath = '' } = {}) {
        this.host = host;
        this.counterPath = counterPath;
        this.sockets = {};
        this.onConnectionChange = null;
        this.pendingCommands = new Map();
        this.reconnectTimers = new Map();
        this.destroyed = false;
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
                console.error('[SessionSummary] WebSocket creation failed:', error);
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
                    if (data.error || data.message?.error) return;
                    callback(data);
                } catch (error) {
                    console.error('[SessionSummary] Failed to parse WebSocket message:', error);
                }
            };
        };

        connect();
    }

    api_v2(callback, filters) {
        this.createConnection('/websocket/v2', callback, filters, {
            onOpen: () => this.onConnectionChange?.(true),
            onClose: () => this.onConnectionChange?.(false),
        });
    }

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
            } catch {
                break;
            }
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
