import { describe, it, expect } from 'vitest'
import {
  createInputTracker,
  normalizePosix,
  resolveCdPath,
  containsCdCommand,
  parseOsc7,
  parseOscTitlePath,
  resolveDisplayPath,
  parsePromptLine
} from '@/lib/shellCwd'

const HOME = '/home/dev'

describe('shellCwd', () => {
  describe('InputTracker', () => {
    it('普通一行', () => {
      const t = createInputTracker()
      expect(t.feed('ls -la\r')).toBe('ls -la')
    })

    it('未回车返回 null', () => {
      const t = createInputTracker()
      expect(t.feed('cd /va')).toBeNull()
    })

    it('分段送达后拼成一行', () => {
      const t = createInputTracker()
      t.feed('cd /va')
      expect(t.feed('r\r')).toBe('cd /var')
    })

    it('空行不算命令', () => {
      const t = createInputTracker()
      expect(t.feed('\r')).toBeNull()
    })

    it('全空白不算命令', () => {
      const t = createInputTracker()
      expect(t.feed('   \r')).toBeNull()
    })

    it('退格删字符', () => {
      const t = createInputTracker()
      expect(t.feed('cd /etcc\x7f\r')).toBe('cd /etc')
    })

    it('Ctrl-U 清空整行', () => {
      const t = createInputTracker()
      expect(t.feed('garbage\x15cd /tmp\r')).toBe('cd /tmp')
    })

    it('Ctrl-W 删最后一个词后继续输入', () => {
      const t = createInputTracker()
      expect(t.feed('cd /var/log\x17tmp\r')).toBe('cd tmp')
    })

    it('Ctrl-C 放弃且无输出', () => {
      const t = createInputTracker()
      expect(t.feed('cd /etc\x03')).toBeNull()
    })

    it('Tab 补全后整行不可信', () => {
      const t = createInputTracker()
      expect(t.feed('cd /us\tr\r')).toBeNull()
    })

    it('不可信只影响那一行', () => {
      const t = createInputTracker()
      t.feed('cd /us\tr\r')
      expect(t.feed('cd /opt\r')).toBe('cd /opt')
    })

    it('方向键后整行不可信', () => {
      const t = createInputTracker()
      expect(t.feed('cd /ho\x1b[Ame\r')).toBeNull()
    })

    it('方向键只污染当行', () => {
      const t = createInputTracker()
      t.feed('cd /ho\x1b[Ame\r')
      expect(t.feed('cd /srv\r')).toBe('cd /srv')
    })

    it('FocusIn 序列不污染 cd', () => {
      const t = createInputTracker()
      expect(t.feed('\x1b[Icd /var\r')).toBe('cd /var')
    })

    it('FocusOut+FocusIn 不污染 cd', () => {
      const t = createInputTracker()
      expect(t.feed('\x1b[O\x1b[Icd /etc\r')).toBe('cd /etc')
    })

    it('CPR 光标报告不污染 cd', () => {
      const t = createInputTracker()
      expect(t.feed('\x1b[24;1Rcd /tmp\r')).toBe('cd /tmp')
    })

    it('DA1 应答不污染 cd', () => {
      const t = createInputTracker()
      expect(t.feed('\x1b[?1;2ccd /opt\r')).toBe('cd /opt')
    })

    it('DA2 应答不污染 cd', () => {
      const t = createInputTracker()
      expect(t.feed('\x1b[>0;276;0ccd /srv\r')).toBe('cd /srv')
    })

    it('DSR 应答不污染 cd', () => {
      const t = createInputTracker()
      expect(t.feed('\x1b[0ncd /usr\r')).toBe('cd /usr')
    })

    it('OSC 颜色应答不污染 cd', () => {
      const t = createInputTracker()
      expect(t.feed('\x1b]10;rgb:ffff/ffff/ffff\x07cd /bin\r')).toBe('cd /bin')
    })

    it('超长行被丢弃', () => {
      const t = createInputTracker()
      const long = 'x'.repeat(5000)
      expect(t.feed(long + '\r')).toBeNull()
    })

    it('超长行之后恢复正常', () => {
      const t = createInputTracker()
      const long = 'x'.repeat(5000)
      t.feed(long + '\r')
      expect(t.feed('cd /srv\r')).toBe('cd /srv')
    })

    it('粘贴未回车返回 null', () => {
      const t = createInputTracker()
      expect(t.feed('\x1b[200~cd /opt/my app\x1b[201~')).toBeNull()
    })

    it('单行粘贴可识别', () => {
      const t = createInputTracker()
      t.feed('\x1b[200~cd /opt/my app\x1b[201~')
      expect(t.feed('\r')).toBe('cd /opt/my app')
    })

    it('一次 feed 完成整段粘贴+回车', () => {
      const t = createInputTracker()
      expect(t.feed('\x1b[200~cd /a && cd b\x1b[201~\r')).toBe('cd /a && cd b')
    })

    it('多行粘贴整行不可信', () => {
      const t = createInputTracker()
      expect(t.feed('\x1b[200~cd /a\ncd /b\x1b[201~\r')).toBeNull()
    })

    it('多行粘贴后恢复正常', () => {
      const t = createInputTracker()
      t.feed('\x1b[200~cd /a\ncd /b\x1b[201~\r')
      expect(t.feed('cd /srv\r')).toBe('cd /srv')
    })

    it('半个粘贴起始标记暂存', () => {
      const t = createInputTracker()
      expect(t.feed('\x1b[20')).toBeNull()
    })

    it('结束标记也被拆开', () => {
      const t = createInputTracker()
      t.feed('\x1b[20')
      expect(t.feed('0~cd /etc\x1b[201')).toBeNull()
    })

    it('拆开的粘贴标记仍能拼回', () => {
      const t = createInputTracker()
      t.feed('\x1b[20')
      t.feed('0~cd /etc\x1b[201')
      expect(t.feed('~\r')).toBe('cd /etc')
    })

    it('行中粘贴按字面拼接', () => {
      const t = createInputTracker()
      expect(t.feed('cd /a\x1b[200~ cd /b\x1b[201~\r')).toBe('cd /a cd /b')
    })
  })

  describe('normalizePosix', () => {
    it('折叠 ..', () => {
      expect(normalizePosix('/a/b/../c')).toBe('/a/c')
    })

    it('折叠重复斜杠与尾斜杠', () => {
      expect(normalizePosix('/a//b///c/')).toBe('/a/b/c')
    })

    it('去掉 .', () => {
      expect(normalizePosix('/a/./b')).toBe('/a/b')
    })

    it('根之上仍是根', () => {
      expect(normalizePosix('/..')).toBe('/')
    })

    it('根目录', () => {
      expect(normalizePosix('/')).toBe('/')
    })
  })

  describe('containsCdCommand', () => {
    it('裸 cd', () => {
      expect(containsCdCommand('cd /tmp')).toBe(true)
    })

    it('前导空白 + 制表符', () => {
      expect(containsCdCommand('  cd\t/tmp')).toBe(true)
    })

    it('在 && 之后', () => {
      expect(containsCdCommand('ls && cd /tmp')).toBe(true)
    })

    it('在 ; 之后', () => {
      expect(containsCdCommand('echo hi;cd /x')).toBe(true)
    })

    it('abcd 不命中', () => {
      expect(containsCdCommand('ls -l /abcd')).toBe(false)
    })

    it('cdrom 不命中', () => {
      expect(containsCdCommand('mount /dev/cdrom')).toBe(false)
    })

    it('cdrecord 不命中', () => {
      expect(containsCdCommand('cdrecord -v')).toBe(false)
    })
  })

  describe('resolveCdPath', () => {
    const cases: Array<[string, string | null]> = [
      ['cd /etc', '/etc'],
      ['cd /etc/', '/etc'],
      ['cd /etc/../var', '/var'],
      ['cd var', '/home/dev/var'],
      ['cd ..', '/home'],
      ['cd ../..', '/'],
      ['cd ~', '/home/dev'],
      ['cd ~/work', '/home/dev/work'],
      ['cd', '/home/dev'],
      ['cd -- /etc', '/etc'],
      ['cd -P /etc', '/etc'],
      ['cd -LP /etc', '/etc'],
      ['builtin cd /etc', '/etc'],
      ['command cd /etc', '/etc'],
      ['cd "/opt/my app"', '/opt/my app'],
      ["cd '/opt/my app'", '/opt/my app'],
      ['cd /opt/my\\ app', '/opt/my app'],
      ['cd /a && cd b', '/a/b'],
      ['cd /a; cd /b', '/b'],
      ['cd ~other/x', null],
      ['cd $DIR', null],
      ['cd /opt/*', null],
      ['cd `pwd`', null],
      ['cd -', null],
      ['ls -la', null],
      ['echo cd', null],
      ['pushd /etc', null],
      ['z foo', null],
      ['cd /etc && rm -rf $X', '/etc'],
      ['cd /etc && cd $X', null],
      ['cd "/opt/unclosed', null],
      ['cd /a /b', null],
      ['cd /a b', null]
    ]

    cases.forEach(([line, want]) => {
      it(line, () => {
        expect(resolveCdPath(line, HOME, HOME)).toBe(want)
      })
    })

    it('无基准的相对路径 → null', () => {
      expect(resolveCdPath('cd var', '', HOME)).toBeNull()
    })

    it('用当前基准拼相对路径', () => {
      expect(resolveCdPath('cd sub', '/srv/app', HOME)).toBe('/srv/app/sub')
    })

    it('双参数 cd 解析为 null', () => {
      expect(resolveCdPath('cd /a cd /b', HOME, HOME)).toBeNull()
    })
  })

  describe('parseOsc7', () => {
    it('常见载荷', () => {
      expect(parseOsc7('file://host/home/dev')).toBe('/home/dev')
    })

    it('空 host', () => {
      expect(parseOsc7('file:///home/dev')).toBe('/home/dev')
    })

    it('百分号解码', () => {
      expect(parseOsc7('file://host/opt/my%20app')).toBe('/opt/my app')
    })

    it('非法编码按原样', () => {
      expect(parseOsc7('file://host/opt/%zz')).toBe('/opt/%zz')
    })

    it('host 之后的段按绝对路径处理', () => {
      expect(parseOsc7('file://host/rel')).toBe('/rel')
    })

    it('只有 host 没有路径 → null', () => {
      expect(parseOsc7('file://host')).toBeNull()
    })

    it('非 file scheme → null', () => {
      expect(parseOsc7('http://host/x')).toBeNull()
    })

    it('空载荷 → null', () => {
      expect(parseOsc7('')).toBeNull()
    })
  })

  describe('parseOscTitlePath & resolveDisplayPath', () => {
    it('OT0 导出 parseOscTitlePath', () => {
      expect(typeof parseOscTitlePath).toBe('function')
    })

    it('OT0b 导出 resolveDisplayPath', () => {
      expect(typeof resolveDisplayPath).toBe('function')
    })

    it('Ubuntu 默认登录标题', () => {
      expect(parseOscTitlePath('yjy@yjy: ~')).toBe('~')
    })

    it('Ubuntu cd 后的标题', () => {
      expect(parseOscTitlePath('yjy@yjy: ~/dataEMB')).toBe('~/dataEMB')
    })

    it('带空格的目录标题', () => {
      expect(parseOscTitlePath('yjy@yjy: ~/my app/sub')).toBe('~/my app/sub')
    })

    it('RHEL 无空格冒号标题', () => {
      expect(parseOscTitlePath('root@web-01.prod:/etc/nginx')).toBe('/etc/nginx')
    })

    it('根目录标题', () => {
      expect(parseOscTitlePath('root@web-01:/')).toBe('/')
    })

    it('带虚拟环境前缀的标题', () => {
      expect(parseOscTitlePath('(venv) yjy@yjy: ~/proj')).toBe('~/proj')
    })

    it('带 chroot 前缀的标题', () => {
      expect(parseOscTitlePath('(chroot)yjy@yjy: /var/log')).toBe('/var/log')
    })

    it('PROMPT_DIRTRIM 截断路径拒绝', () => {
      expect(parseOscTitlePath('yjy@yjy: ~/.../sub')).toBeNull()
    })

    it('其它用户 ~user 拒绝', () => {
      expect(parseOscTitlePath('yjy@yjy: ~other/sub')).toBeNull()
    })

    it('VIM 标题拒绝', () => {
      expect(parseOscTitlePath('foo.ts (~/proj) - VIM')).toBeNull()
    })

    it('带工具尾巴的标题拒绝', () => {
      expect(parseOscTitlePath('yjy@yjy: ~/proj - VIM')).toBeNull()
    })

    it('preexec 里的 scp 命令拒绝', () => {
      expect(parseOscTitlePath('scp a.txt yjy@yjy:/tmp')).toBeNull()
    })

    it('裸路径拒绝（防 preexec 命令误判）', () => {
      expect(parseOscTitlePath('/usr/bin/htop')).toBeNull()
    })

    it('tmux 标题拒绝', () => {
      expect(parseOscTitlePath('0:bash*')).toBeNull()
    })

    it('~ 展开为 home', () => {
      expect(resolveDisplayPath('~', HOME)).toBe('/home/dev')
    })

    it('~/sub 展开', () => {
      expect(resolveDisplayPath('~/dataEMB', HOME)).toBe('/home/dev/dataEMB')
    })

    it('缺 home 时 ~ 返回 null', () => {
      expect(resolveDisplayPath('~/dataEMB', '')).toBeNull()
    })

    it('绝对路径无需 home', () => {
      expect(resolveDisplayPath('/var/log/', '')).toBe('/var/log')
    })
  })

  describe('parsePromptLine', () => {
    it('PL0 导出 parsePromptLine', () => {
      expect(typeof parsePromptLine).toBe('function')
    })

    it('Ubuntu Tab 补全 cd 行', () => {
      expect(parsePromptLine('yjy@yjy:~$ cd dataEMB/')).toEqual({
        command: 'cd dataEMB/',
        promptPath: '~'
      })
    })

    it('Ubuntu 子目录提示符 + cd', () => {
      expect(parsePromptLine('yjy@yjy:~/dataEMB$ cd log/')).toEqual({
        command: 'cd log/',
        promptPath: '~/dataEMB'
      })
    })

    it('非 cd 行仍提取提示符路径', () => {
      expect(parsePromptLine('yjy@yjy:~/dataEMB$ ls')).toEqual({
        command: 'ls',
        promptPath: '~/dataEMB'
      })
    })

    it('BusyBox/OpenWrt root 提示符', () => {
      expect(parsePromptLine('root@openwrt:/etc/config# cd ..')).toEqual({
        command: 'cd ..',
        promptPath: '/etc/config'
      })
    })

    it('RHEL 方括号绝对路径提示符', () => {
      expect(parsePromptLine('[root@web01 /var/log]# cd nginx/')).toEqual({
        command: 'cd nginx/',
        promptPath: '/var/log'
      })
    })

    it('RHEL 方括号仅基名不误当路径', () => {
      expect(parsePromptLine('[root@web01 dataEMB]$ cd log/')).toEqual({
        command: 'cd log/',
        promptPath: null
      })
    })

    it('极简 Alpine/BusyBox 提示符', () => {
      expect(parsePromptLine('/ # cd /etc/')).toEqual({
        command: 'cd /etc/',
        promptPath: '/'
      })
    })

    it('Starship/P10k 第二行提示符', () => {
      expect(parsePromptLine('❯ cd dataEMB/')).toEqual({
        command: 'cd dataEMB/',
        promptPath: null
      })
    })

    it('oh-my-zsh robbyrussell 提示符', () => {
      expect(parsePromptLine('➜  ~/dataEMB git:(main) ✗ cd log/')).toEqual({
        command: 'cd log/',
        promptPath: '~/dataEMB'
      })
    })

    it('Python REPL 提示符拒绝', () => {
      expect(parsePromptLine('>>> cd /tmp')).toBeNull()
    })

    it('sftp 子程序提示符拒绝', () => {
      expect(parsePromptLine('sftp> cd /tmp')).toBeNull()
    })

    it('mysql 子程序提示符拒绝', () => {
      expect(parsePromptLine('mysql> cd /tmp')).toBeNull()
    })
  })

  describe('端到端', () => {
    it('端到端 cd /var/log', () => {
      const t = createInputTracker()
      const line = t.feed('cd /var/log\r')
      expect(resolveCdPath(line ?? '', HOME, HOME)).toBe('/var/log')
    })

    it('重复 cd 同一路径', () => {
      const t = createInputTracker()
      t.feed('cd /tmp\r')
      expect(resolveCdPath(t.feed('cd /tmp\r') ?? '', '/tmp', HOME)).toBe('/tmp')
    })
  })
})
