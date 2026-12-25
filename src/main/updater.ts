/**
 * 应用内自动更新。
 *
 * 设计目标：打开软件 → 标题栏旁边出现「更新」小按钮 → 点一下下载 → 下完点重启，
 * 全程不跳浏览器、不手动找安装包。
 *
 * 国内直连通道设计（零成本、零域名）：
 *   1. 默认「自动」模式在未配代理时优先走 Gitee 同源仓库（w3554334905/ssh-workbench）：
 *      通过 Gitee 公开 API 解析最新 tag，再把该 tag 的下载目录设为 generic feed，
 *      同时关闭差量下载（Gitee 附件 CDN 对 Range 返回 200 全量，关闭可避免白下一次）；
 *   2. 任意官方通道失败（超时 / 404 / 限流 / 返回 HTML 验证页）时，仅在另一跳官方源
 *      （Gitee / GitHub）间自动回退，单通道探测 8 秒快速失败，不卡死界面；
 *   3. 第三方公共代理（gh-proxy.com / ghfast.top）不会在自动模式下静默连接，
 *      仅当用户主动选定预设或填自定义镜像时启用；若检查阶段已从一跳官方源
 *      拿到可信 sha512，第三方代理仍强制校验 sha512 一致才允许下载；
 *   4. 配了更新专用代理时，「自动」模式优先走 GitHub 官方以享受 .blockmap 差量更新。
 */

export {
  dismiss,
  getUpdateStatus,
  isUpdateAvailable,
  openMirrorPage,
  openReleasePage,
  quitAndInstall,
  registerDeferredUpdaterInit,
  setUpdateProxy
} from './updater/state'
export {
  checkForUpdates,
  downloadUpdate
} from './updater/operations'
export {
  applyUpdatePrefs,
  initUpdater,
  type InitUpdaterOptions
} from './updater/lifecycle'
