/*
 * 「默认分组」的数据值，与界面语言无关。
 *
 * 为什么必须是一个独立常量文件：
 * 分组名在这里是**数据键**不是文案 —— 主进程落库、settings 里的 commandGroups、
 * 命令对象自己的 group 字段、左侧索引的 scope.group 全用它做匹配。
 * 旧实现直接在渲染层写 `tNow('cmd.defaultGroup')`（中文 '默认' / 英文 'Default'），
 * 于是英文界面下：
 *   ① 新建命令不填分组 → 存成 'Default'，与主进程兜底的 '默认' 成了两个组；
 *   ② 点左侧『默认』分组过滤 → scope.group 是 'Default'，命令的 group 是 '默认'，
 *      两边永不相等，默认分组里看起来「一条命令都没有」。
 * 中文界面恰好两边同字，所以这个 bug 只在英文界面暴露。
 *
 * 约束：这两个值改动会破坏既有 JSON 数据，只能加不能改。显示时用
 * t('cmd.defaultGroup') / t('conn.ui.defaultGroup') 翻译。
 */

/** 未分组命令的 group 值（与主进程 src/main/store/repo/commands.ts 的兜底一致） */
export const DEFAULT_COMMAND_GROUP = '默认'

/** 未分组连接的 group 值（与主进程 src/main/store/repo/connections.ts 的兜底一致） */
export const DEFAULT_CONNECTION_GROUP = '默认'
