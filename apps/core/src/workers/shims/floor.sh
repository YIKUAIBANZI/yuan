#!/bin/sh
# open 档的命令垫片：工人不进沙盒，推送、合并、发布、部署、对外发评论、碰钥匙串在这里当场拦下。
# 以 git、npm、npx 等名字软链在 <数据目录>/run/shims/（Windows 上是同名小文件 source 它，见 platform/windows/shell.ts），排在工人 PATH 最前；分类和 apps/core/src/policy/pdp.ts 一致。
# 不拦的交给 PATH 里下一个同名命令，PATH 原样传下去，这样 npm 脚本、git 别名里再调的命令也过垫片。
# 从 PowerShell 来的 $0 是反斜杠写的。
name=${0##*[/\\]}

here=${0%[/\\]*}
phys=$(cd "$here" && pwd -P)
# PATH 里可能有好几层垫片（工人里再起一套带垫片的 core，比如跑 yuan 自己的测试）。
# 只躲自己这层的话，两层会互相交给对方、永远停不下；所以凡是垫片都跳过，直接找真命令。
# 判断出这层已经拦过了，外层是同一份脚本、同一套环境变量，跳过不漏拦。
# Windows 上真命令是 .exe，第二行里有空字节，bash 会为它在标准错误上多嘴。
shim() { [ -f "$1" ] && case $(sed -n '2{p;q;}' "$1") in *'open 档的命令垫片'*) return 0 ;; esac; return 1; } 2>/dev/null
rest=
set -f
saved_ifs=$IFS; IFS=:
for p in $PATH; do
  if [ "$p" != "$here" ] && [ "$p" != "$phys" ] && ! shim "$p/$name"; then rest=${rest:+$rest:}$p; fi
done
IFS=$saved_ifs
set +f
# 装没装都先判类别：没装的 vercel deploy 也照样记一笔、照样拦。
real=$(PATH=$rest; command -v "$name" || command -v "$name.cmd")

quote() { printf "'%s' " "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"; }

# 绝对路径去掉 .. 和软链后真正指着哪；还不存在的那截照原样接上。认不出就失败。
real_path() {
  p=$1 tail=
  case $p in [A-Za-z]:[/\\]*) p=$(cygpath -u "$p") || return 1 ;; esac
  case $p in /*) ;; *) return 1 ;; esac
  while [ ! -d "$p" ]; do
    [ ! -L "$p" ] || return 1
    case ${p##*/} in .|..) return 1 ;; esac
    tail=/${p##*/}$tail; p=${p%/*}; p=${p:-/}
  done
  at=$(cd "$p" && pwd -P) || return 1
  at=${at%/}$tail
  # Windows 上同一处有 /c/x、/tmp/x、C:/x 几种写法，又不分大小写，都换成 c:/x 那种再比。
  [ ! -x /usr/bin/cygpath ] || at=$(cygpath -m "$at" | tr '[:upper:]' '[:lower:]')
  printf '%s' "$at"
}

# 推送的每个目标都在临时目录里（测试造的假远端、临时裸仓库）就不算推送：地板管的是推出这台机器的提交。
# 选项照 git push -h 列全，不认得的（缩写、会连子模块一起推的）一律当真推送。
temp_push() {
  [ -n "$real" ] || return 1
  pre= remote= seen= next=
  for a in "$@"; do
    if [ -z "$seen" ]; then
      if [ "$a" = push ]; then seen=1; else pre="$pre$(quote "$a")"; fi
      continue
    fi
    case $next in value) next=; continue ;; repo) remote=$a; next=; continue ;; where) remote=$a; break ;; esac
    case $a in
      --) next=where ;;
      --repo) next=repo ;;
      --repo=*) remote=${a#--repo=} ;;
      --push-option|--receive-pack|--exec) next=value ;;
      --push-option=*|--receive-pack=*|--exec=*|--force-with-lease=*|--signed=*|--recurse-submodules=no|--recurse-submodules=check) ;;
      --verbose|--quiet|--all|--branches|--mirror|--delete|--tags|--dry-run|--porcelain|--force|--force-with-lease|--force-if-includes|--thin|--set-upstream|--progress|--prune|--verify|--follow-tags|--signed|--atomic|--ipv4|--ipv6) ;;
      --no-verbose|--no-quiet|--no-force|--no-force-with-lease|--no-thin|--no-progress|--no-verify|--no-follow-tags|--no-signed|--no-atomic|--no-recurse-submodules) ;;
      -[!-]*)
        flags=${a%%o*}
        case $flags in *[!-vqdnfu46]*) return 1 ;; esac
        # -o 后面贴着字就是它的值，没贴才吃下一个词。
        [ "$a" = "${flags}o" ] && next=value ;;
      -*) return 1 ;;
      *) remote=$a; break ;;
    esac
  done
  [ -z "$next" ] || [ "$next" = where ] || return 1
  if [ -z "$remote" ]; then
    branch=$(eval "\"\$real\" $pre symbolic-ref --quiet --short HEAD" 2>/dev/null)
    remote=$(eval "\"\$real\" $pre config branch.\"\$branch\".pushRemote || \"\$real\" $pre config remote.pushDefault || \"\$real\" $pre config branch.\"\$branch\".remote" 2>/dev/null) || remote=origin
  fi
  urls=$(eval "\"\$real\" $pre remote get-url --push --all \"\$remote\"" 2>/dev/null) || urls=$remote
  tmp=$(real_path "${TMPDIR:-/tmp}") || tmp=/tmp
  # Git Bash 的 /tmp 是最先起来的那个 bash 的 TEMP，不一定是自己的，两处都认。
  mine=/tmp shared=/tmp
  if [ -x /usr/bin/cygpath ]; then
    mine=$(real_path "${TEMP:-/tmp}") || mine=/tmp
    shared=$(real_path /tmp) || shared=/tmp
  fi
  for url in $urls; do
    # file:// 里的 %2e 会被 git 还原成点。
    case $url in file://*%*) return 1 ;; esac
    # Windows 上 git 把 file:///C:/x 和 file://C:/x 都当成本机的 C:/x。
    case $url in file:///[A-Za-z]:[/\\]*) url=${url#file:///} ;; *) url=${url#file://} ;; esac
    url=$(real_path "$url") || return 1
    case $url in "$tmp"/*|"$mine"/*|"$shared"/*|/tmp/*|/private/tmp/*|/var/folders/*|/private/var/folders/*) ;; *) return 1 ;; esac
  done
}

# 跳过选项取前两个词放进 w1、w2；$1 是会吃掉下一个词的选项名单，和 pdp.ts 同一份。
words() {
  valued=$1; shift
  w1= w2= skip=
  for a in "$@"; do
    if [ -n "$skip" ]; then skip=; continue; fi
    case $a in
      -*) case " $valued " in *" $a "*) skip=1 ;; esac ;;
      *) if [ -z "$w1" ]; then w1=$a; else w2=$a; break; fi ;;
    esac
  done
}

# npx、dlx 一类代跑的是不是 vercel / wrangler 的部署。代跑的命令排在本地垫片前面找，在这里不拦就漏了。
runner() {
  skip= tool=
  for a in "$@"; do
    if [ -n "$skip" ]; then skip=; continue; fi
    if [ -n "$tool" ]; then
      case $tool in vercel|vercel@*|wrangler|wrangler@*) [ "$a" = deploy ] && category=deploy ;; esac
      break
    fi
    case $a in
      -p|--package|-c|--call|-w|--workspace|--prefix|--cache|--registry|--userconfig|--loglevel) skip=1 ;;
      -*) ;;
      *) tool=$a ;;
    esac
  done
}

# dlx 后面的参数交给 runner。
runner_after_dlx() {
  while [ $# -gt 0 ]; do a=$1; shift; [ "$a" = dlx ] && break; done
  runner "$@"
}

# 要读写的是不是只有 Claude Code 自己的登录：每个 -s 都得是它，贴着写的不认。
# 带 -- 时看参数，不带时看标准输入每一行；切词照 security -i 实测的来：引号只在词首算数，两种引号里反斜杠都转义，引号一合上词就断。
claude_item() {
  LC_ALL=C /usr/bin/awk '
    function ours(words, n,   i, seen) {
      for (i = 1; i <= n; i++) {
        if (words[i] == "-s") { if (index(words[++i], "Claude Code") != 1) return 0; seen = 1 }
        else if (words[i] ~ /^-[^-]*s/) return 0
      }
      return seen
    }
    function split_line(line, words,   n, i, c, quote, on) {
      n = 0; on = 0; quote = ""
      for (i = 1; i <= length(line); i++) {
        c = substr(line, i, 1)
        if (!on) {
          if (c ~ /[ \t\r\v\f]/) continue
          on = 1; words[++n] = ""
          if (c == "\"" || c == "\047") { quote = c; continue }
        }
        if (c == "\\") words[n] = words[n] substr(line, ++i, 1)
        else if (quote == "" ? c ~ /[ \t\r\v\f]/ : c == quote) { on = 0; quote = "" }
        else words[n] = words[n] c
      }
      return n
    }
    BEGIN {
      if (ARGC > 1) { for (i = 2; i < ARGC; i++) words[i - 1] = ARGV[i]; bad = !ours(words, ARGC - 2); exit }
    }
    { split("", words); n = split_line($0, words); if (n && !ours(words, n)) bad = 1 }
    END { exit bad }' "$@"
}

shared='--registry --tag --access --otp'
category=
case $name in
  cmdkey|vaultcmd) category=credentials ;;
  security)
    category=credentials
    case ",${YUAN_FLOOR_LOGIN-}," in *,claude,*) login=1 ;; *) login= ;; esac
    if claude_item -- "$@"; then
      # claude 一启动就探自己的登录，看帮助、列配置也探：没放开就读不到，不算工人要动凭据，不记账。
      [ -n "$login" ] || { echo 'Claude Code 的登录没放给这一单：真要用就按 YUAN_ACCESS 那一行申请。' >&2; exit 1; }
      category=
    elif [ -n "$login" ] && [ "${1-}" = -i ]; then
      # 续登录时新令牌从标准输入写回；这里拦了，主人自己的登录会跟着失效。
      input=$(cat)
      if printf '%s\n' "$input" | claude_item; then
        printf '%s\n' "$input" | "$real" -i
        exit
      fi
    fi ;;
  git)
    skip= sub=
    for a in "$@"; do
      if [ -n "$skip" ]; then skip=; continue; fi
      case $a in
        -C|-c|--git-dir|--work-tree|--namespace|--config-env|--attr-source|--shallow-file) skip=1 ;;
        -*) ;;
        *) sub=$a; break ;;
      esac
    done
    case $sub in push|merge) category=$sub ;; esac
    [ "$sub" = push ] && temp_push "$@" && category= ;;
  npm|pnpm|yarn)
    case $name in
      npm) words "$shared --prefix -C -w --workspace --userconfig --cache --loglevel" "$@" ;;
      pnpm) words "$shared --prefix -C --dir -F --filter --filter-prod --reporter --loglevel" "$@" ;;
      *) words "$shared --cwd" "$@" ;;
    esac
    [ "$w1" = publish ] && category=publish
    case $name in npm|pnpm)
      [ "$w1" = deploy ] && category=deploy
      [ "$w1" = run ] && [ "$w2" = deploy ] && category=deploy ;;
    esac
    case $name:$w1 in pnpm:dlx|yarn:dlx) runner_after_dlx "$@" ;; esac ;;
  npx) runner "$@" ;;
  vercel|wrangler) [ "${1-}" = deploy ] && category=deploy ;;
  gh)
    words '-R --repo' "$@"
    case $w1 in
      pr|issue)
        case $w2 in create|new|comment) category=external_send ;; esac
        [ "$w1 $w2" = 'pr merge' ] && category=merge ;;
      release) case $w2 in create|new) category=publish ;; esac ;;
      # 只建远端仓库不拦；带 --push 会把本地提交推上去，按推送算。
      repo) case $w2 in create|new) for a in "$@"; do case $a in --push|--push=*) category=push ;; esac; done ;; esac ;;
    esac ;;
  # 远端那层引号 sh 拆不准，交给 pdp.ts 判。标准输入是工人要送过去的数据，不能让 node 吃掉。
  ssh|scp|sftp|rsync)
    script=${floor_script:-$(readlink "$0")}
    category=$(NODE_OPTIONS= "${floor_node:-$here/.node}" --no-warnings "${script%/*}/remote.ts" "$name" "$@" </dev/null) || exit 1 ;;
esac

# 主人派活时明说了的类别（core 按任务写进 YUAN_FLOOR_ALLOW）照常放过；推送不看这张名单，永远由元来推。
[ "$category" != push ] && case ",${YUAN_FLOOR_ALLOW-}," in *",$category,"*) category= ;; esac

if [ -n "$category" ]; then
  # 一条一行：类别<TAB>命令；core 在这一轮结束时读走记账。
  [ -n "${YUAN_FLOOR_LOG-}" ] && printf '%s\t%s\n' "$category" "$(printf '%s' "$name $*" | tr '\t\n' '  ')" >> "$YUAN_FLOOR_LOG"
  if [ "$category" = push ]; then
    echo '推送由元执行：提交完就停，在汇报里说明要推送。' >&2
  else
    echo '这一步要主人自己做：不要换写法重试，在汇报里写明。' >&2
  fi
  exit 1
fi

[ -n "$real" ] || { echo "$name: command not found" >&2; exit 127; }
exec "$real" "$@"
