const cfg = require('../../config');
const bridge = require('../../bridge');

Page({
  data: {
    appId: '',
    envId: cfg.ENV_ID,
    proxyUrl: cfg.BASE_URL + '/v1',
    enabled: false,
    connected: false,
    statusText: '启动中',
    detail: '',
    runningTasks: 0,
    completed: 0,
    failed: 0,
    lastPollAgoMs: -1,
    testing: false,
    testResult: '',
    logs: [],
  },

  onShow() {
    const appId = (wx.getAccountInfoSync().miniProgram || {}).appId || '';
    this.setData({ appId });
    this.unsubscribe = bridge.onChange((s) => {
      let statusText = '运行中（等待任务）';
      if (!s.enabled) statusText = '已停止';
      else if (s.connected && s.runningTasks > 0) statusText = `执行中（${s.runningTasks} 个并发任务）`;
      else if (s.connected) statusText = '已连接 8788，正常轮询';
      else statusText = '重连中（检查本地 8788 是否启动）';
      const detail = s.lastError
        ? s.lastError
        : (s.lastPollAgoMs >= 0 ? `最近与本地反代通信：${Math.round(s.lastPollAgoMs / 1000)} 秒前` : '尚未与本地反代通信');
      this.setData({
        enabled: s.enabled,
        connected: s.connected,
        statusText,
        detail,
        runningTasks: s.runningTasks,
        completed: s.completed,
        failed: s.failed,
        logs: s.logs,
      });
    });
  },

  onHide() {
    if (this.unsubscribe) { this.unsubscribe(); this.unsubscribe = null; }
  },

  onUnload() {
    if (this.unsubscribe) { this.unsubscribe(); this.unsubscribe = null; }
  },

  startBridge() {
    bridge.startBridge();
  },

  stopBridge() {
    bridge.stopBridge();
  },

  async selfTest() {
    if (this.data.testing) return;
    this.setData({ testing: true, testResult: '正在通过 wx.cloud.extend.AI 调用 hy4-flash ...' });
    try {
      const r = await bridge.selfTest();
      this.setData({ testResult: `小程序直连 AI 成功：${r.content}\nusage=${JSON.stringify(r.usage || {})}` });
    } catch (e) {
      this.setData({ testResult: '直连 AI 失败：' + (e.errMsg || e.message || String(e)) });
    } finally {
      this.setData({ testing: false });
    }
  },
});
