import { ipcMain } from 'electron'
import type { IpcInvokeChannel } from '@shared/ipc'
import type { IpcInvokeContract } from '@shared/ipcContract'
import { recordError } from '../store/errorLog'
import { validateIpcArgs } from './validators'
import { isTrustedIpcFrame } from '../util/internalPage'

/**
 * IPC 注册包装：主进程异常统一转成 { ok:false, error }，渲染层不感知异常。
 *
 * 放在独立文件而不是 index.ts，是因为拆分之后每个域文件都要用它；
 * 留在入口文件里会让 20 个 ipc/*.ts 全部反过来依赖入口（循环 import）。
 */

/** 通道 → 用户可读的中文错误标题。Record 强制 171 个 invoke 通道全覆盖。 */
const CHANNEL_TITLES: Record<IpcInvokeChannel, string> = {
  'conn:list': '读取连接列表失败',
  'conn:save': '保存连接失败',
  'conn:delete': '删除连接失败',
  'conn:test': '测试连接失败',
  'conn:has-secret': '检查连接凭据失败',
  'conn:parse-ssh-cmd': '解析 SSH 命令失败',
  'conn:pick-key': '选择私钥失败',
  'conn:export': '导出连接失败',
  'conn:import-pick': '选择导入文件失败',
  'conn:import-preview': '预览导入失败',
  'conn:import-apply': '导入连接失败',
  'conn:ext-import-pick': '选择外部配置失败',
  'conn:ext-import-preview': '解析外部配置失败',
  'conn:ext-import-apply': '导入外部配置失败',
  'conn:rename-group': '重命名连接分组失败',
  'conn:delete-group': '删除连接分组失败',
  'conn:delete-many': '批量删除连接失败',
  'conn:update-tags': '批量修改标签失败',

  'session:open': '打开会话失败',
  'session:openLocal': '打开本地终端失败',
  'local:listShells': '枚举本地终端失败',
  'session:openShell': '新建终端失败',
  'session:close': '关闭会话失败',
  'session:write': '终端写入失败',
  'session:resize': '调整终端尺寸失败',
  'session:broadcast': '广播输入失败',
  'session:list': '读取会话列表失败',
  'session:setBaud': '切换串口波特率失败',
  'session:break': '发送 BREAK 失败',
  'session:export-buffer': '导出终端缓冲失败',
  'session:reconnect-cancel': '取消自动重连失败',

  'serial:list': '枚举串口失败',
  'serial:refresh': '刷新串口列表失败',

  'tftp:start': '启动 TFTP 服务端失败',
  'tftp:stop': '停止 TFTP 服务端失败',
  'tftp:state': '读取 TFTP 状态失败',

  'cmd:list': '读取命令列表失败',
  'cmd:save': '保存命令失败',
  'cmd:delete': '删除命令失败',
  'cmd:reorder': '调整命令顺序失败',
  'cmd:renameGroup': '重命名命令分组失败',
  'cmd:deleteGroup': '删除命令分组失败',
  'cmd:import': '导入命令失败',
  'cmd:export': '导出命令失败',
  'cmd:touch': '更新命令使用记录失败',
  'hist:list': '读取命令历史失败',
  'hist:add': '写入命令历史失败',
  'hist:clear': '清空命令历史失败',

  'settings:get': '读取设置失败',
  'settings:set': '保存设置失败',
  'store:paths': '读取存储路径失败',
  'highlight:export': '导出输出高亮规则失败',
  'highlight:import': '导入输出高亮规则失败',
  'known:list': '读取已知主机失败',
  'known:delete': '删除已知主机失败',
  'known:probe': '探测主机指纹失败',
  'known:refresh': '更新主机指纹失败',
  'clip:read': '读取剪贴板失败',
  'clip:write': '写入剪贴板失败',

  'sftp:list': '读取远程目录失败',
  'sftp:list-many': '批量读取远程目录失败',
  'sftp:bootstrap': '初始化文件面板失败',
  'sftp:home': '读取远程主目录失败',
  'sftp:mkdir': '新建远程目录失败',
  'sftp:delete': '删除远程文件失败',
  'sftp:rename': '重命名远程文件失败',
  'sftp:chmod': '修改远程权限失败',
  'sftp:read': '读取远程文件失败',
  'sftp:read-begin': '读取远程文件失败',
  'sftp:read-next': '读取远程文件失败',
  'sftp:read-cancel': '取消读取远程文件失败',
  'sftp:write': '写入远程文件失败',
  'sftp:upload': '上传失败',
  'sftp:download': '下载失败',
  'sftp:upload-dialog': '上传文件失败',
  'sftp:upload-folder-dialog': '上传文件夹失败',
  'sftp:scan-folders': '扫描本地文件夹失败',
  'sftp:download-dialog': '下载文件失败',
  'sftp:downloads-dir': '读取下载目录失败',
  'sftp:pick-download-dir': '选择下载目录失败',
  'sftp:transfer-pause': '暂停传输失败',
  'sftp:transfer-resume': '继续传输失败',
  'sftp:transfer-cancel': '取消传输失败',
  'sftp:open-local': '用本机程序打开文件失败',
  'sftp:stat': '读取远端文件状态失败',
  'sftp:read-range': '读取大日志片段失败',
  'sftp:mode': '读取文件通道模式失败',
  'editor:search-native': '编辑器原生查找失败',
  'editor:search-evict': '释放编辑器索引失败',

  'transfer:record-list': '读取传输记录失败',
  'transfer:record-upsert': '写入传输记录失败',
  'transfer:record-retried': '标记传输重试失败',
  'transfer:record-stats': '读取传输统计失败',
  'transfer:record-sweep': '清理传输记录失败',
  'transfer:reveal': '定位本机文件失败',
  'transfer:open-dir': '打开本机目录失败',

  'zm:confirm': '确认 ZMODEM 接管失败',
  'zm:choose-dir': '选择 ZMODEM 保存目录失败',
  'zm:abort': '中断 ZMODEM 传输失败',
  'zm:state': '读取 ZMODEM 状态失败',

  'trzsz:upload': '开始 trzsz 上传失败',
  'trzsz:cancel': '取消 trzsz 传输失败',

  'local:home': '读取本机主目录失败',
  'local:drives': '枚举本机磁盘失败',
  'local:list': '读取本地目录失败',
  'local:mkdir': '新建本地目录失败',
  'local:delete': '删除本地文件失败',
  'local:rename': '重命名本地文件失败',
  'dialog:pick-dir': '选择目录失败',

  'log:list': '读取会话日志列表失败',
  'log:read': '读取会话日志失败',
  'log:open-index': '打开日志回放索引失败',
  'log:replay-mode': '读取日志回放模式失败',
  'log:read-index': '读取日志回放分页失败',
  'log:close-index': '关闭日志回放索引失败',
  'log:delete': '删除会话日志失败',
  'log:export': '导出会话日志失败',
  'log:open-dir': '打开日志目录失败',
  'err:list': '读取错误日志失败',
  'err:stats': '读取错误统计失败',
  'err:clear': '清空错误日志失败',
  'err:delete': '删除错误日志失败',
  'err:export': '导出错误日志失败',
  'err:runtime-read': '读取运行日志失败',
  'err:runtime-clear': '清空运行日志失败',
  'err:report': '上报错误失败',

  'tunnel:list': '读取隧道列表失败',
  'tunnel:save': '保存隧道失败',
  'tunnel:delete': '删除隧道失败',
  'tunnel:start': '启动端口转发失败',
  'tunnel:stop': '停止端口转发失败',
  'tunnel:states': '读取隧道状态失败',
  'tunnel:discover-ports': '探测远端监听端口失败',
  'tunnel:quick-start': '创建临时转发失败',
  'tunnel:promote': '保存临时转发失败',
  'tunnel:open-local': '打开本机地址失败',

  'diag:sections': '读取巡检项失败',
  'diag:section-save': '保存巡检项失败',
  'diag:section-delete': '删除巡检项失败',
  'diag:run': '诊断巡检失败',
  'diag:cancel': '取消诊断巡检失败',
  'diag:reports': '读取诊断报告列表失败',
  'diag:report-read': '读取诊断报告失败',
  'diag:report-delete': '删除诊断报告失败',
  'diag:report-export': '导出诊断报告失败',
  'diag:report-text': '生成报告文本失败',
  'diag:reports-open-dir': '打开报告目录失败',
  'diag:bundle-preview': '预览诊断包失败',
  'diag:bundle-export': '导出诊断包失败',
  'diag:bundle-reveal': '定位诊断包失败',

  'batch:run': '批量执行失败',
  'batch:cancel': '取消批量执行失败',
  'profile:list': '读取设备档案失败',
  'profile:save': '保存设备档案失败',
  'profile:delete': '删除设备档案失败',
  'metrics:start': '启动资源监控失败',
  'metrics:stop': '停止资源监控失败',
  'metrics:suspend': '挂起资源监控失败',
  'metrics:resume': '恢复资源监控失败',
  'metrics:states': '读取监控会话失败',

  'fw:pick-file': '选择固件文件失败',
  'fw:upload': '上传固件失败',
  'fw:verify': '校验固件失败',
  'fw:upgrade': '执行固件升级失败',
  'fw:cancel': '取消固件升级失败',
  'fw:reboot': '重启设备失败',
  'net:probe': '探测网络端口失败',
  'ssh:exec': '执行远端命令失败',
  'discover:ifaces': '枚举网卡失败',
  'discover:scan': '扫描局域网失败',
  'discover:cancel': '取消局域网扫描失败',
  'discover:mdns': '发现 mDNS 服务失败',

  'backup:list': '读取配置备份失败',
  'backup:create': '创建配置备份失败',
  'backup:delete': '删除配置备份失败',
  'backup:detail': '读取备份详情失败',
  'backup:diff': '对比配置备份失败',
  'backup:restore': '恢复配置备份失败',
  'backup:cancel': '取消配置备份失败',
  'backup:open-dir': '打开备份目录失败',

  'win:minimize': '最小化窗口失败',
  'win:toggle-max': '切换窗口最大化失败',
  'win:close': '关闭窗口失败',
  'win:close-reply': '回应窗口关闭请求失败',
  'win:focus': '激活窗口失败',
  'win:is-focused': '读取窗口焦点状态失败',
  'notify:show': '弹出系统通知失败',
  'update:state': '读取更新状态失败',
  'update:check': '检查更新失败',
  'update:download': '下载更新失败',
  'update:install': '安装更新失败',
  'update:open-release': '打开发布页失败',
  'update:open-mirror': '打开镜像发布页失败',
  'support:bundle': '导出诊断包失败'
}

type ArgsOf<C extends IpcInvokeChannel> =
  IpcInvokeContract[C] extends { args: infer A extends unknown[] } ? A : never
type ResultOf<C extends IpcInvokeChannel> = IpcInvokeContract[C]['result']

/**
 * 注册一个 IPC 处理器，失败自动写错误日志。
 *
 * 在统一出口处记录的好处：不用每个 handler 各写一遍 try/catch，
 * 新增通道自动获得错误记录能力，也不会有人忘记加。
 *
 * 泛型由通道常量反推（C 而不是手写参数/返回类型）：
 * `handle(IPC.SFTP_LIST, (sessionId, path) => ...)` 的参数类型直接来自
 * IpcInvokeContract['sftp:list']，preload 与主进程改错一边都会编译失败。
 * 高危通道在进入 handler 前先跑 validateIpcArgs 的浅层形状校验。
 *
 * 调用方也要校验：只有主窗口自己那一页（file:// 的 index.html，或 dev server 的
 * origin）能进 handler。浏览窗口一旦被导航到外部页面，该页面与主窗口共享同一个
 * webContents、preload 照样注入 —— 不拦这一道，171 个通道全部对外可用。
 * 这一层是 will-navigate 之外的兜底，两道都留。
 */
export function handle<C extends IpcInvokeChannel>(
  channel: C,
  fn: (...args: ArgsOf<C>) => ResultOf<C> | Promise<ResultOf<C>>
): void {
  ipcMain.handle(channel, async (event, ...args: unknown[]) => {
    try {
      if (!isTrustedIpcFrame(event)) {
        const url = event.senderFrame?.url ?? '(unknown)'
        // 记 warn 而不是 error：这是被拦住的可疑调用，不是功能故障
        void recordError({
          level: 'warn',
          source: `ipc:${channel}`,
          title: CHANNEL_TITLES[channel],
          detail: `调用方不是主窗口页面，已拒绝：${url}`
        })
        return { ok: false, error: '不受信任的调用来源' }
      }
      const invalid = validateIpcArgs(channel, args)
      if (invalid) throw new Error(`参数校验失败：${invalid}`)
      const data = await fn(...(args as unknown as ArgsOf<C>))
      return { ok: true, data }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      // 错误日志自身失败不影响返回值（recordError 内部已兜底，这里再保险一次）
      void recordError({
        level: 'error',
        source: `ipc:${channel}`,
        title: CHANNEL_TITLES[channel],
        detail: message
      })
      return { ok: false, error: message }
    }
  })
}
