import WebSocketManager from './js/socket.js';
import { createOverlay } from './js/app.js';

const counterPath = window.COUNTER_PATH || '';
const host = window.location.host || '127.0.0.1:24050';

const socket = new WebSocketManager(host, { counterPath });
const overlay = createOverlay({ socket });

overlay.start();
