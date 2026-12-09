import { homedir } from 'node:os'
import { join } from 'node:path'
import type { AuthType, ExternalImportSource } from '@shared/types'

/**
 * 外部 SSH 客户端配置导入公共类型、常量与规范化工具。
 *
 * 三条硬约束：
 * 1. 绝不解析加密密码。这些客户端的密码要么用各自的算法加密（SecureCRT 的 Blowfish、
 *    Xshell 的会话密钥），要么绑在用户自己的凭据库里 —— 逆向它们既不合规也不可靠。
 *    导入只搬「连到哪、用什么身份」，密码留给用户第一次连接时自己填。
 * 2. 一切输入都是别人机器上的文件：字段长度、端口范围、协议类型都要校验，
 *    不能直接摊进 connections.json。
 * 3. 路径只来自主进程对话框（见 ipc/connections.ts 的 allowlist），
 *    这里只负责按路径读盘，不做任何路径拼接的用户输入展开。
 */

/** 单个解析结果 —— 与 Connection 的差别：jumpNames 是名字而不是 id（入库时才解析） */
export interface ParsedExternalConnection {
  name: string
  host: string
  port: number
  username: string
  group: string
  authType: AuthType
  privateKeyPath?: string
  /** ProxyJump 里的跳板机名字，入库时换成本机连接 id */
  jumpNames: string[]
}

export interface ParsedExternalBatch {
  connections: ParsedExternalConnection[]
  /** 协议不是 SSH 而被跳过的会话数（RDP / VNC / Telnet ...） */
  skippedNonSsh: number
  /** 字段缺失或格式坏掉、无法成条的会话数 */
  invalid: number
}

export const GROUP_SSH_CONFIG = 'SSH Config'
export const GROUP_MOBA = 'MobaXterm'
export const GROUP_XSHELL = 'Xshell'
export const GROUP_SECURECRT = 'SecureCRT'
export const GROUP_FINALSHELL = 'FinalShell'

/** 目录递归扫描上限：真实客户端目录几千个会话，超过这个量级说明选错了根目录 */
export const MAX_SCAN_FILES = 2000
export const MAX_SCAN_DEPTH = 8

/** 各来源认识的文件扩展名（ssh_config 是单文件，无扩展名） */
export const EXTENSIONS: Record<ExternalImportSource, string[]> = {
  'ssh-config': [],
  mobaxterm: ['.mxtsessions', '.ini'],
  xshell: ['.xsh'],
  securecrt: ['.ini'],
  finalshell: ['.json']
}

export const DEFAULT_GROUP: Record<ExternalImportSource, string> = {
  'ssh-config': GROUP_SSH_CONFIG,
  mobaxterm: GROUP_MOBA,
  xshell: GROUP_XSHELL,
  securecrt: GROUP_SECURECRT,
  finalshell: GROUP_FINALSHELL
}

/**
 * 按 BOM 自动解码。
 *
 * Xshell 的 .xsh 是 UTF-16LE + BOM，按 UTF-8 读出来每个汉字都是替换字符；
 * 而 ssh_config / SecureCRT ini 基本是 UTF-8。BOM 是唯一可靠的判据 ——
 * 猜编码在这种小文件上准确率还不如看前三字节。
 */
export function decodeTextAuto(buf: Buffer): string {
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    return buf.subarray(3).toString('utf8')
  }
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    return buf.subarray(2).toString('utf16le')
  }
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    // swap16 要求偶数字节；末尾落单的字节直接丢掉（UTF-16 本就不该有半个码元）
    const body = buf.length % 2 === 0 ? buf.subarray(2) : buf.subarray(2, buf.length - 1)
    return Buffer.from(body).swap16().toString('utf16le')
  }
  return buf.toString('utf8')
}

export function expandHome(p: string): string {
  if (p === '~') return homedir()
  if (p.startsWith('~/') || p.startsWith('~\\')) return join(homedir(), p.slice(2))
  return p
}

export function isWildcard(alias: string): boolean {
  return alias.includes('*') || alias.includes('?')
}

/** 端口合法性：外部文件里 0 / 负数 / NaN 都出现过，一律回落到 22 */
export function normalizePort(value: number): number {
  return Number.isFinite(value) && value >= 1 && value <= 65535 ? Math.trunc(value) : 22
}

/**
 * ssh_config 的值可以加双引号（`HostName "my host"`、`IdentityFile "~/a b"`）。
 *
 * 不去引号的话，主机名会带着引号去解析 DNS，私钥路径也会带着引号 stat。
 * 只处理成对的双引号：单个引号是用户的笔误，原样留着比猜更安全。
 */
export function dequote(value: string): string {
  const v = value.trim()
  if (v.length >= 2 && v.startsWith('"') && v.endsWith('"')) return v.slice(1, -1)
  return v
}

/**
 * 去重键 —— 必须与 store/connTransfer.ts 的 dupKey 完全一致。
 *
 * 两处导入用不同的键，会导致「从 swconn 导入过的连接，再从 Xshell 导入同一台机器时
 * 又新增一条」，用户看到两条一模一样的记录却查不出原因。
 */
export function dupKey(c: { name: string; host: string; port: number; username: string }): string {
  return c.name + '\u0000' + c.host + '\u0000' + c.port + '\u0000' + c.username
}
