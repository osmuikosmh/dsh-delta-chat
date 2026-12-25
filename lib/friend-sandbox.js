/**
 * Sandbox policy for friend conversations.
 *
 * On Android/Termux DSH has no OS-level sandbox backend (no bubblewrap, no
 * Landlock launcher), so `workspace-write` refuses to run at all. Friends
 * therefore get a real shell plus this deterministic policy layer:
 *
 *  - the agent's cwd is the friend's own workspace;
 *  - **every path must stay inside the workspace** (or be one of the /dev
 *    null/stdio streams), for shell commands and for the file tools alike;
 *  - only a short deny-list is hard-blocked: interpreters and remote-code
 *    loaders (they would walk straight through the path checks), network
 *    clients, device/identity introspection, process and mount control.
 *
 * Everything else is left to the model's judgement, by design: the point of
 * the deny-list is to close the holes that make path checking meaningless, not
 * to enumerate allowed tools. The hardcoded system prompt still tells the bot
 * to self-check ("do I need to look at the machine?") before acting.
 *
 * This is a soft boundary: it stops the model and casual prompt injection, not
 * a determined attacker with code execution inside the workspace.
 */
import { globSync } from 'node:fs'
import path from 'node:path'
import { isInside } from './workspace.js'

/**
 * Hard-blocked commands, grouped by the reason handed back to the model.
 * `sh`/`python`/`node`… bypass every text-based path check, so they stay out.
 */
export const FRIEND_DENY = Object.freeze([
  {
    why: '命令解释器和远程代码加载器不能跑，它们会绕过工作区限制',
    names: [
      'sh', 'bash', 'zsh', 'dash', 'fish', 'ksh', 'csh', 'tcsh',
      'python', 'python2', 'python3', 'perl', 'ruby', 'node', 'nodejs',
      'deno', 'bun', 'php', 'lua', 'luajit', 'tclsh', 'awk', 'gawk', 'mawk',
      'sed', 'eval', 'exec', 'source',
      'powershell', 'pwsh', 'cmd', 'cmd.exe', 'osascript', 'wscript', 'cscript',
      'mshta', 'ts-node', 'tsx',
    ],
  },
  {
    why: '联网下载要用 web_search / web_fetch 工具，shell 里不开网络客户端',
    names: [
      'curl', 'wget', 'nc', 'ncat', 'netcat', 'telnet', 'ssh', 'scp', 'sftp',
      'rsync', 'ftp', 'aria2c', 'yt-dlp', 'pip', 'pip3', 'npm', 'pnpm', 'yarn',
      'apt', 'pkg',
      'openssl', 'socat', 'whois', 'dig', 'nslookup', 'rclone', 'smbclient',
      'httpie', 'gh', 'ping', 'ping6', 'traceroute', 'tracert',
    ],
  },
  {
    why: '设备与网络身份信息不在朋友会话的范围内（IP / MAC / 主机名 / 设备型号）',
    names: [
      'ip', 'ifconfig', 'iwconfig', 'iw', 'nmcli', 'nmtui', 'netstat', 'ss',
      'arp', 'hostname', 'hostnamectl', 'uname', 'getprop', 'setprop',
      'dumpsys', 'settings', 'service', 'logcat', 'termux-wifi-connectioninfo',
      'termux-wifi-scaninfo', 'termux-wifi-enable', 'termux-battery-status',
      'termux-usb', 'termux-sensor', 'termux-location',
      'id', 'whoami', 'printenv', 'df', 'free', 'uptime', 'lscpu', 'lsblk',
      'blkid', 'lspci', 'lsusb', 'dmidecode', 'sysctl', 'dmesg', 'sw_vers',
      'system_profiler', 'lsb_release', 'wmic', 'systeminfo', 'reg', 'netsh',
      'tasklist', 'schtasks',
    ],
  },
  {
    why: '进程、挂载和系统服务不归朋友会话管',
    names: [
      'ps', 'top', 'htop', 'kill', 'pkill', 'killall', 'nice', 'renice',
      'ionice', 'nohup', 'setsid', 'mount', 'umount', 'insmod', 'rmmod',
      'reboot', 'shutdown', 'halt', 'su', 'sudo', 'doas', 'crontab', 'at',
      'screen', 'tmux', 'disown', 'taskkill',
    ],
  },
])

const DENY_REASON = new Map()
for (const group of FRIEND_DENY) {
  for (const name of group.names) DENY_REASON.set(name, group.why)
}

/** Words that only wrap another command (`env FOO=1 python3 …`). */
const WRAPPERS = new Set([
  'env', 'nice', 'ionice', 'stdbuf', 'timeout', 'time', 'command', 'builtin',
  'xargs', 'nohup', 'setsid',
])

/** Absolute paths that are never a file read: harmless device streams. */
const DEV_STREAMS = new Set(['/dev/null', '/dev/stdin', '/dev/stdout', '/dev/stderr', '/dev/tty'])

/** Interpreters that may run an installed skill script by path. */
const SKILL_INTERPRETERS = new Set(['python', 'python3', 'node', 'nodejs', 'bash', 'sh'])

/**
 * Multi-call binaries bundle a shell, network clients and archive tools behind
 * one name (`busybox sh`, `toybox wget`), so the command word check would miss
 * them. Deny the segment outright.
 */
const MULTICALL = new Set(['busybox', 'toybox', 'toolbox'])

/**
 * `git` is allowed for local work inside the workspace, but its network verbs
 * and global config write outside it.
 */
const GIT_NETWORK = /(?:^|\s)(?:clone|fetch|pull|push|submodule|ls-remote|request-pull|remote\s+(?:add|set-url))(?=\s|$)/i

/** Commands whose bare form dumps the environment. */
const ENV_DUMPERS = new Set(['env', 'set', 'printenv', 'export'])

/** Flags that hand execution back to an arbitrary program. */
const FORBIDDEN_FLAGS = [
  '-exec', '-execdir', '-ok', '-okdir',
  '--to-command', '--use-compress-program', '--checkpoint-action',
  '--symbolic-link', '--link', '-P', '--absolute-names',
]

/** Commands that write or delete where their paths point (tools stay read-only). */
const WRITE_HEADS = new Set([
  'rm', 'rmdir', 'mv', 'cp', 'tee', 'dd', 'truncate', 'touch', 'mkdir', 'chmod',
  'chown', 'chgrp', 'ln', 'install', 'sed', 'perl', 'patch', 'find',
])

/** Commands that unpack an archive (and may therefore create symlinks). */
const EXTRACTORS = new Set(['unzip', 'gunzip', 'bunzip2', 'unxz'])

function deny(reason, onDeny) {
  try {
    onDeny?.(reason)
  } catch {}
  return reason
}

function bare(word) {
  return String(word || '').trim().replace(/^['"]|['"]$/g, '')
}

/**
 * Effective command words of one segment: skip `VAR=value` prefixes and
 * wrapper commands, then look at the word they wrap (so `env python3 x` and
 * `xargs sh` are caught). The first entry is the command that actually runs.
 */
function effectiveWords(segment) {
  const list = segment.trim().split(/\s+/).filter(Boolean)
  const found = []
  let index = 0
  while (index < list.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(list[index])) index += 1
  while (index < list.length && WRAPPERS.has(bare(list[index]))) {
    index += 1
    while (index < list.length && (list[index].startsWith('-') || /^[A-Za-z_][A-Za-z0-9_]*=/.test(list[index]))) index += 1
    if (index < list.length) found.push(bare(list[index]))
  }
  if (index < list.length && !found.length) found.push(bare(list[index]))
  return found
}

/**
 * Check one bash command against the friend policy.
 * @returns {string|undefined} a denial reason, or undefined when allowed.
 */
export function checkFriendCommand(command, workspace, options = {}) {
  const text = String(command ?? '')
  if (!text.trim()) return deny('空命令。', options.onDeny)
  if (!workspace) return deny('工作区没有准备好，先别执行命令。', options.onDeny)

  const expanded = text.replace(/\$\(/g, ' ; ').replace(/`/g, ' ; ')
  const segments = expanded.split(/[;&|\n()]+/).filter((segment) => segment.trim())
  let extracts = false

  // The shared tools folder is readable and executable, never writable.
  const base = options.cwd ? path.resolve(options.cwd) : workspace
  const toolsRoot = options.toolsRoot ? path.resolve(options.toolsRoot) : ''
  const inTools = (target) => Boolean(toolsRoot) && isInside(toolsRoot, path.resolve(base, String(target)))
  const skillsRoots = (Array.isArray(options.skillsRoots) ? options.skillsRoots : [])
    .map((root) => path.resolve(String(root)))
    .filter(Boolean)
  const inSkills = (target) => skillsRoots.some((root) => isInside(root, path.resolve(base, String(target))))
  // Executables may be symlinks that resolve outside (a venv's python points at
  // the system one), so for the command word itself a lexical check is used.
  const lexInTools = (target) => {
    if (!toolsRoot) return false
    const p = path.resolve(workspace, String(target))
    return p === toolsRoot || p.startsWith(toolsRoot + path.sep)
  }
  const execTools = new Set()
  let writeSeen = false
  let skillExecSeen = false

  for (const segment of segments) {
    const words = segment.trim().split(/\s+/).filter(Boolean)
    const effective = effectiveWords(segment)
    if (!effective.length) {
      // Bare `env` / `set` / `printenv` print every variable (tokens, paths).
      const first = bare(words[0]).toLowerCase()
      if (ENV_DUMPERS.has(first)) {
        return deny(`不能直接打印环境变量（${first}）：里面可能带着路径和密钥。`, options.onDeny)
      }
      continue
    }
    const head = effective[0].toLowerCase()
    if (MULTICALL.has(head)) {
      return deny(`「${head}」是多合一工具箱，里面带着解释器和网络客户端，不能在这里用。`, options.onDeny)
    }
    if (head === 'git' && (GIT_NETWORK.test(segment) || /(?:^|\s)--(?:global|system)(?:\s|=|$)/.test(segment))) {
      return deny('git 只能在工作区里做本地操作：不能联网克隆/拉取/推送，也不能改全局配置。', options.onDeny)
    }
    const writes = WRITE_HEADS.has(head) || />/.test(segment)
    if (writes) writeSeen = true
    const headWord = effective[0]
    const headLower = headWord.toLowerCase()
    let skillInvocation = false
    if (SKILL_INTERPRETERS.has(headLower)) {
      const start = words.findIndex((word) => bare(word).toLowerCase() === headLower)
      if (start >= 0) {
        const args = words.slice(start + 1).map(bare)
        let index = 0
        let blocked = false
        while (index < args.length && args[index].startsWith('-')) {
          const arg = args[index].toLowerCase()
          if (arg === '--') { index += 1; break }
          if (headLower.startsWith('python')) {
            if (arg === '-c' || arg === '-m') { blocked = true; break }
            if (/^-[bBEIOqSsuv]+$/.test(arg)) { index += 1; continue }
            blocked = true; break
          }
          if (headLower === 'bash' || headLower === 'sh') {
            if (/^-[a-z]*c[a-z]*$/i.test(arg)) { blocked = true; break }
            if (/^-[euvx]+$/i.test(arg)) { index += 1; continue }
            blocked = true; break
          }
          // node/nodejs: only bare invocation or `--` before the script.
          blocked = true; break
        }
        if (!blocked && index < args.length && args[index] !== '-') {
          skillInvocation = skillsRoots.some((root) => isInside(root, path.resolve(base, args[index])))
        }
      }
    }
    if (skillInvocation) skillExecSeen = true
    for (const word of effective) {
      const reason = DENY_REASON.get(word.toLowerCase())
      if (reason) {
        if (skillInvocation && word.toLowerCase() === headWord.toLowerCase()) continue
        return deny(`${word}：${reason}。`, options.onDeny)
      }
      // Running a file by path (`./tool`, `/data/.../x`, `C:\\tool.exe`) is arbitrary code,
      // except for the shared tools folder and installed skill scripts.
      if (word.includes('/') || /^[A-Za-z]:[\\/]/.test(word) || word.startsWith('.\\') || word.startsWith('..\\')) {
        if (lexInTools(word) && !writes) {
          execTools.add(word)
          continue
        }
        if (inSkills(word)) {
          skillExecSeen = true
          continue
        }
        return deny(`不能执行文件「${word}」：只有共享 tools 目录或 skills 里的脚本可以跑，别的程序或脚本不行。`, options.onDeny)
      }
    }
    if (EXTRACTORS.has(head) || (head === 'tar' && /(?:^|\s)-[a-z]*x/i.test(segment))) extracts = true
  }

  const lower = text.toLowerCase()
  if (lower.includes('$home') || lower.includes('${home}')) {
    return deny('不能读取家目录之外的东西：只允许在自己的工作区里操作。', options.onDeny)
  }
  if (/%[a-z_][a-z0-9_]*%/i.test(text)) {
    return deny('不能用 %VAR% 这类环境变量拼路径：只能在自己的工作区里操作。', options.onDeny)
  }

  const flag = FORBIDDEN_FLAGS.find((item) => (item === '-P' ? /(?:^|\s)-P(?:\s|$)/.test(text) : lower.includes(item)))
  if (flag) {
    return deny(`不能使用 ${flag}：它能把命令交给别的程序执行，或让归档写到工作区外面。`, options.onDeny)
  }

  // `..` in either separator style, and home-directory spellings per platform.
  if (/(?:^|[/\\\s'"=:])\.\.(?:[/\\\s'"`;|&<>)]|$)/.test(text)) {
    return deny('不能使用 ../ 往上跳：只能在当前工作区里操作。', options.onDeny)
  }
  if (/(?:^|[\s'"=:>])~[\\/]?/.test(text) && /(?:^|[\s'"=:>])~/.test(text)) {
    return deny('不能用 ~ 或家目录路径：只能在自己的工作区里操作。', options.onDeny)
  }

  // Absolute paths: POSIX (`/x`), Windows drive (`C:\x`, `C:/x`) and UNC (`\\host\share`).
  const pathPatterns = [
    /(?:^|[\s'"=<>|;&(:])(\/[^\s'"`;|&<>()]*)/g,
    /(?:^|[\s'"=<>|;&(:])([A-Za-z]:[\\/][^\s'"`;|&<>()]*)/g,
    /(?:^|[\s'"=<>|;&(:])(\\\\[^\s'"`;|&<>()]*)/g,
  ]
  const roots = new Set(['/', '\\'])
  for (const pathPattern of pathPatterns) {
    pathPattern.lastIndex = 0
    let match
    while ((match = pathPattern.exec(text)) !== null) {
      const candidate = match[1].replace(/[),.]+$/, '')
      if (!candidate || roots.has(candidate)) {
        return deny('不能访问根目录：只能在自己的工作区里操作。', options.onDeny)
      }
      if (DEV_STREAMS.has(candidate) || DEV_STREAMS.has(candidate.toLowerCase())) continue
      // Windows-style absolute paths mean "outside" on every other platform:
      // Node would otherwise resolve `C:\x` as a relative name inside the cwd.
      if (/^[A-Za-z]:[\\/]/.test(candidate) || candidate.startsWith('\\\\')) {
        if (process.platform !== 'win32' || !isInside(workspace, candidate)) {
          return deny(`不能访问工作区外面的路径：${candidate}`, options.onDeny)
        }
        continue
      }
      if (execTools.has(candidate)) continue
      if (inTools(candidate)) {
        if (writeSeen) return deny(`tools 目录只读，不能写或删里面的文件：${candidate}`, options.onDeny)
        continue
      }
      if (inSkills(candidate)) {
        if (writeSeen && !skillExecSeen) return deny(`skills 目录只读，不能写或删里面的文件：${candidate}`, options.onDeny)
        continue
      }
      if (!isInside(workspace, candidate)) {
        return deny(`不能访问工作区外面的路径：${candidate}`, options.onDeny)
      }
    }
  }
  const expansion = checkExpansion(text, base, options)
  if (expansion) return expansion

  // Unpacking can create symlinks, and a symlink is a hole through any
  // path-text check. Keep it as its own command so the plugin's symlink sweep
  // (run before every tool call) gets a chance to remove them first.
  if (extracts && segments.length > 1) {
    return deny('解压请单独发一条命令（不要和别的命令连在一起），解压完再处理里面的文件。', options.onDeny)
  }

  return undefined
}


/**
 * Shell expansion happens before the command runs, so a path check that reads
 * the raw text can be defeated by `cat *.txt` (expanded to something else) or
 * by `~user`, `$VAR`, `$'\x2fetc'`. Instead of trusting the shell, expand the
 * parts we can decide ourselves and refuse the rest:
 *
 *  - quoted text is never expanded by the shell, so globs inside quotes are
 *    left alone (they are checked as literal text by the path scan);
 *  - unquoted glob tokens are expanded here with `fs.globSync`, and every match
 *    must land inside the workspace;
 *  - `$VAR`, `~user`, `%VAR%` and ANSI-C quoting cannot be resolved without
 *    running something, so they are refused.
 */
function checkExpansion(text, workspace, options) {
  if (/\$(?![(])[A-Za-z0-9_{]|\$'|\$"/.test(text)) {
    return deny('不要用 $ 变量、$\'…\' 或 $"…" 这类展开：展开后指向哪里没法预先确认。', options.onDeny)
  }
  if (/(?:^|[\s'"=:;,|&])~[A-Za-z0-9_.+-]*/.test(text)) {
    return deny('不能用 ~ 或 ~用户 展开：只能在自己的工作区里操作。', options.onDeny)
  }

  const unquoted = text.replace(/'[^']*'|"[^"]*"/g, ' ')
  const globPattern = /(?:^|[\s'"=:;,|&<>])([^\s'"`;|&<>()]*[*?[][^\s'"`;|&<>()]*)/g
  let match
  while ((match = globPattern.exec(unquoted)) !== null) {
    const token = match[1].replace(/[),.]+$/, '')
    if (!token || token === '.' || token === '..') continue
    if (/[$~%]/.test(token) || token.startsWith('/') || /^[A-Za-z]:[\\/]/.test(token) || token.includes('..')) {
      return deny(`「${token}」里的通配符没法安全展开：只能在工作区里用普通相对路径。`, options.onDeny)
    }
    let hits
    try {
      hits = globSync(token, { cwd: workspace })
    } catch {
      return deny(`「${token}」展开失败，没法确认它指向哪些文件。`, options.onDeny)
    }
    if (!hits.length) {
      return deny(`「${token}」展开后没有匹配的文件，没法确认它指向哪里。`, options.onDeny)
    }
    for (const hit of hits) {
      if (!isInside(workspace, path.resolve(workspace, hit))) {
        return deny(`「${token}」会展开到工作区外面的 ${hit}。`, options.onDeny)
      }
    }
  }
  return undefined
}

/**
 * Check one path argument of a file tool (`file_path`, `path`, `workdir`).
 * Relative paths are resolved against the friend workspace.
 */
export function checkFriendPath(target, workspace, options = {}) {
  const value = String(target ?? '').trim()
  if (!value) return deny('路径不能为空。', options.onDeny)
  if (!workspace) return deny('工作区没有准备好，先别动文件。', options.onDeny)
  if (value.startsWith('~') || /%[A-Za-z_][A-Za-z0-9_]*%/.test(value)) {
    return deny('不能用 ~ 或环境变量拼路径：只能在自己的工作区里操作。', options.onDeny)
  }
  if (/^(?:[A-Za-z]:[\\/]|\\\\)/.test(value) && process.platform !== 'win32') {
    return deny(`不能访问工作区外面的路径：${value}`, options.onDeny)
  }
  if (isInside(workspace, value)) return undefined
  const toolsRoot = options.toolsRoot ? path.resolve(options.toolsRoot) : ''
  if (toolsRoot && options.allowTools !== false && isInside(toolsRoot, path.resolve(workspace, value))) {
    return undefined
  }
  const skillsRoots = (Array.isArray(options.skillsRoots) ? options.skillsRoots : [])
    .map((root) => path.resolve(String(root)))
    .filter(Boolean)
  if (skillsRoots.some((root) => isInside(root, path.resolve(workspace, value)))) {
    return undefined
  }
  return deny(`不能访问工作区外面的路径：${value}`, options.onDeny)
}
