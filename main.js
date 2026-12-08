/**
 * Session Summary —— 入口（真实运行环境）
 * 由 index.html 以 <script type="module"> 加载。
 * tosu 会在页面里注入 window.COUNTER_PATH，Settings API 靠它匹配设置值。
 */
import WebSocketManager from './js/socket.js';
import { createOverlay } from './js/app.js';

const counterPath = (typeof window !== 'undefined' && window.COUNTER_PATH) ? window.COUNTER_PATH : '';
const host = (typeof window !== 'undefined' && window.location.host) ? window.location.host : '127.0.0.1:24050';

const socket = new WebSocketManager(host, { counterPath });
const overlay = createOverlay({ socket });

overlay.start();

// 调试用（浏览器控制台 / tosu 面板旁边的 DevTools）：
//   sessionSummary.store.summary()                     看本次统计的原始数据
//   sessionSummary.applySettings({ mainMetric: 'AvgAcc', showRecent: true })
//   sessionSummary.store.reset()                       清空本次统计
window.sessionSummary = overlay;

export default overlay;
