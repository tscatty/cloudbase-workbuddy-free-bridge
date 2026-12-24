/**
 * 桥接配置 —— 分享给别人时，只需改这一个文件。
 *
 * ENV_ID：你自己的云开发环境 ID（云开发控制台首页可看到，形如 xcx01-xxxxxxxx）。
 *         必须与 project.config.json 里的 appid 属于同一个账号、且已开通云开发。
 * BASE_URL：本地反代地址，默认 8788，不用改（除非你在 server 端改了端口）。
 */
module.exports = {
  ENV_ID: '在这里填你的云开发环境ID',
  BASE_URL: 'http://127.0.0.1:8788',
  POLL_TIMEOUT: 35000,
  SLOT_COUNT: 2,
};
