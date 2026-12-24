const cfg = require('./config');
const bridge = require('./bridge');

App({
  globalData: { bridge },
  onLaunch() {
    if (wx.cloud && cfg.ENV_ID && cfg.ENV_ID.indexOf('在这里填') < 0) {
      wx.cloud.init({ env: cfg.ENV_ID, traceUser: false });
    }
    bridge.startBridge();
  },
});
