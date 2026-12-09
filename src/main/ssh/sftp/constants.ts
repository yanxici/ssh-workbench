export const PROGRESS_THROTTLE_MS = 150
/** 编辑器上限：20 MB 日志/配置要能直接打开，再往上用下载更合适 */
export const EDIT_SIZE_LIMIT = 32 * 1024 * 1024
/** 文本读写超时：20 MB 走慢链路需要几分钟，比元数据操作宽松得多 */
export const EDIT_WRITE_TIMEOUT_MS = 180_000
/**
 * 超过这个大小就走「首屏优先」的流式读取。
 * 4 MB 以下整份读只多花几十毫秒，没必要为它维护一个远端句柄。
 */
export const EDIT_STREAM_THRESHOLD = 4 * 1024 * 1024
/** 首包只读这么多：足够铺满几十屏，又不会把首帧拖到整份文件读完之后 */
export const EDIT_STREAM_FIRST = 256 * 1024
/** 后续每块 2 MB，20 MB 只有 10 次 IPC 往返 */
export const EDIT_STREAM_CHUNK = 2 * 1024 * 1024
/** 远端 gzip 首包（第一段明文或进程退出）的静默等待上限 */
export const EDIT_GZIP_FIRST_TIMEOUT_MS = 1200
/** 连 exec 回调都拿不到时的兜底，避免打开文件卡死 */
export const EDIT_GZIP_EXEC_TIMEOUT_MS = 1200
/** 压缩数据积压到半块就先暂停通道，给解压/渲染留出追赶时间 */
export const EDIT_GZIP_COMPRESSED_HWM = 256 * 1024
/** 首帧低延迟：解出这么多明文就不等整块，先把屏幕铺开 */
export const EDIT_GZIP_FIRST_BYTES = 32 * 1024
/** 已有明文但产量很慢时，最多再等这么久就返回首帧 */
export const EDIT_GZIP_FIRST_SETTLE_MS = 120
export const EDIT_GZIP_STDERR_MAX = 8 * 1024
/** 通道瞬间占满（Channel open failure）时短退避重试一次，不立即放弃 gzip */
export const EDIT_GZIP_RETRY_DELAY_MS = 120
/** 连续超限次数达到该阈值（中间没有任何 gzip 成功）才对该会话禁用 gzip */
export const GZIP_CONSECUTIVE_TIMEOUT_DISABLE = 3

/**
 * 远端 gzip 命令要经过远端 shell，而 SFTP 路径本身允许这些字符。
 *
 * OpenSSH for Windows 默认把命令交给 cmd.exe，单引号不是引号；fish 里单引号
 * 内的反斜杠也会破坏 shQuote。命中任一字符就直接回退 SFTP：慢一点无所谓，
 * 绝不能把路径拼进命令行。
 */
export const GZIP_UNSAFE_PATH_CHARS = /[&|;<>()^%$!"`\\]/

/**
 * 明显已经压缩/二进制的扩展名不再尝试远端 gzip。
 *
 * 这类文件通常压不动，额外起一个远端进程只会多花一次 RTT；真正的文本
 * 日志（.log/.txt/.conf/.json/...) 不在名单里，仍会走压缩通道。
 */
export const COMPRESSED_FILE_EXTENSIONS = new Set([
  '.gz',
  '.tgz',
  '.zip',
  '.rar',
  '.7z',
  '.bz2',
  '.xz',
  '.zst',
  '.lz4',
  '.jar',
  '.war',
  '.apk',
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.bmp',
  '.ico',
  '.pdf',
  '.docx',
  '.xlsx',
  '.pptx',
  '.mp3',
  '.mp4',
  '.mkv',
  '.mov',
  '.avi',
  '.woff',
  '.woff2',
  '.ttf',
  '.otf',
  '.exe',
  '.dll',
  '.so',
  '.dylib',
  '.bin',
  '.iso',
  '.img',
  '.deb',
  '.rpm',
  '.class',
  '.pyc',
  '.sqlite',
  '.db'
])

/**
 * 编辑器流式读取的并行度。
 *
 * SFTP 的 read 每次最多回来 64 KB（老设备 32/16 KB），串行补读 1 MB 就是
 * 16 次 RTT —— 20 MB 要走几百次，链路一有延迟就变成秒级。SFTP 允许同一个
 * 句柄上挂多个带 offset 的 outstanding request，这里切成 32 KB（ssh2 对
 * 非 OpenSSH 服务端的单包上限）并发拉，
 * 把「延迟 × 次数」压成「延迟 × 批数」。
 */
export const EDIT_READ_SEGMENT = 32 * 1024
export const EDIT_READ_CONCURRENCY = 16

/** 分块传输：单块大小与在途并发数（兼顾吞吐与可中断粒度） */
export const CHUNK_SIZE = 256 * 1024
export const CHUNK_INFLIGHT = 6
/** 同时进行的传输任务数（暂停中的任务不会挡住队列里的其他任务） */
export const MAX_CONCURRENT_TRANSFERS = 3

/**
 * 批量列目录的并发度。
 * SFTP 协议允许一个通道上有多个 outstanding request，但嵌入式设备的 sftp-server
 * 往往只有很小的请求队列；8 是「明显快于串行、又不会把老设备打挂」的经验值。
 */
export const LIST_MANY_CONCURRENCY = 8

/** 上传前扫描预览的文件数上限：超过就只报「至少这么多」，避免选中巨大目录时卡住 */
export const SCAN_FILE_LIMIT = 20000
/** 目录上传的文件数上限（与扫描预览同源，但必须显式提示已截断） */
export const UPLOAD_FILE_LIMIT = 20000
/**
 * 目录下载沿用同一上限。
 *
 * 旧实现 walkRemote 既没有上限也没有环检测：远端存在目录环（bind mount、
 * NFS 自引用）时，遍历永不结束 —— 内存里 files 数组一直涨，直到进程被 OOM
 * 杀掉，而界面上只显示「正在扫描」。上传侧早就有这个上限，下载侧漏了。
 */
export const DOWNLOAD_FILE_LIMIT = UPLOAD_FILE_LIMIT
/** 远程递归遍历的深度上限（配合 DOWNLOAD_FILE_LIMIT 兜住目录环） */
export const MAX_WALK_DEPTH = 64
/** 递归删除的深度上限（同上，防止删到一半停不下来） */
export const MAX_REMOVE_DEPTH = 64

/**
 * 单文件断线重试的上限与恢复等待窗口。
 *
 * 现场场景：设备挂在 4G 或劣质网口上，SSH 会毫无征兆地断开几秒再回来。
 * sessionManager 的自动重连是 1/2/4/8/16 秒退避（默认最多 5 次，合计约 31 秒），
 * 所以 90 秒窗口足够覆盖一整轮重连；超过这个量级就不是抖动，而是真离线了。
 */
export const FILE_RETRY_MAX = 8
export const RECOVER_DEADLINE_MS = 90000
export const RECOVER_POLL_MS = 500
/** 一批分块多久无响应就判定链路已死（正常 1.5MB 远小于 1 秒） */
export const CHUNK_TIMEOUT_MS = 30000
/** open / stat 这类控制请求的超时 */
export const META_TIMEOUT_MS = 15000
/**
 * 挂载 SFTP 子系统的等待上限。
 *
 * 比控制请求宽：握手刚完成时服务器可能还在初始化子系统，正常几百毫秒就回来了。
 * 但绝不能再短到正常慢机（跳板机三跳）会误报。10 秒足够。
 */
export const SFTP_MOUNT_TIMEOUT_MS = 10000
/**
 * 关闭句柄的等待上限。比 META_TIMEOUT_MS 短得多：通道断掉时这个 close 无论如何
 * 都不会回包，多等一秒就是把「断线后 3 秒恢复」拖成「断线后 18 秒恢复」。
 */
export const CLOSE_TIMEOUT_MS = 3000
/** 续传时的身份校验：远端/本地文件尾部各读这么多字节做指纹 */
export const FINGERPRINT_BYTES = 64 * 1024

/**
 * 这些错误说明「链路 / 会话本身」出了问题，而不是「服务器上没有 sftp 子系统」。
 *
 * 必须先判它们：`ECONNRESET`、`Channel is not open` 都是链路断掉的通用文案，
 * 而链路错误的描述里经常顺带出现 not found / timed out 这类词。先跑降级正则的话，
 * 一次地铁里断网就会被判成「这台设备没有 sftp-server」，之后整个会话都被钉在
 * shell 通道上 —— 明明是网断了，用户看到的却是文件面板永久降级。
 */
export const CONNECTION_LEVEL_SFTP_ERROR =
  /channel open failure|channel is not open|not connected|connection lost|connection closed|socket hang up|econnreset|etimedout|epipe|timed out/i

/**
 * 只认「服务器明确表示 sftp 子系统起不来」这一种。
 *
 * 单目录的 Permission denied / No such file 不在其列：那是路径的问题，换一条通道
 * （shell）同样读不到，把它们算成降级只会让用户以为自己打开了什么「兼容模式」，
 * 而真正的错误原因被埋掉。
 */
export const SFTP_SUBSYSTEM_MISSING_ERROR =
  /unable to start subsystem|unable to start sftp|while establishing sftp session|unexpected sftp session termination|expected version packet|sftp-server|exit code 127|not found/i
