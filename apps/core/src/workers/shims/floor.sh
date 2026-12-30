#!/bin/sh
# open 档的命令垫片：工人不进沙盒，推送、合并、发布、部署、对外发评论、碰钥匙串在这里当场拦下。
# 以 git、npm、npx 等名字软链在 <数据目录>/run/shims/，排在工人 PATH 最前；分类和 apps/core/src/policy/pdp.ts 一致。
# 不拦的交给 PATH 里下一个同名命令，PATH 原样传下去，这样 npm 脚本、git 别名里再调的命令也过垫片。
name=${0##*/}

here=${0%/*}
phys=$(cd "$here" && pwd -P)
# PATH 里可能有好几层垫片（工人里再起一套带垫片的 core，比如跑 yuan 自己的测试）。
# 只躲自己这层的话，两层会互相交给对方、永远停不下；所以凡是垫片都跳过，直接找真命令。
# 判断出这层已经拦过了，外层是同一份脚本、同一套环境变量，跳过不漏拦。
shim() { [ -f "$1" ] && case $(sed -n 2p "$1" 2>/dev/null) in *'open 档的命令垫片'*) return 0 ;; esac; return 1; }
rest=
set -f
saved_ifs=$IFS; IFS=:
for p in $PATH; do
  if [ "$p" != "$here" ] && [ "$p" != "$phys" ] && ! shim "$p/$name"; then rest=${rest:+$rest:}$p; fi
done
IFS=$saved_ifs
set +f
# 装没装都先判类别：没装的 vercel deploy 也照样记一笔、照样拦。
real=$(PATH=$rest; command -v "$name")

quote() { printf "'%s' " "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"; }

# 推送的每个目标都在临时目录里（测试造的假远端、临时裸仓库）就不算推送：地板管的是推出这台机器的提交。
temp_push() {
  [ -n "$real" ] || return 1
  pre= remote= seen=
  for a in "$@"; do
    if [ -z "$seen" ]; then
      if [ "$a" = push ]; then seen=1; else pre="$pre$(quote "$a")"; fi
      continue
    fi
    case $a in --repo=*) remote=${a#--repo=}; break ;; -*) ;; *) remote=$a; break ;; esac
  done
  if [ -z "$remote" ]; then
    branch=$(eval "\"\$real\" $pre symbolic-ref --quiet --short HEAD" 2>/dev/null)
    remote=$(eval "\"\$real\" $pre config branch.\"\$branch\".pushRemote || \"\$real\" $pre config remote.pushDefault || \"\$real\" $pre config branch.\"\$branch\".remote" 2>/dev/null) || remote=origin
  fi
  urls=$(eval "\"\$real\" $pre remote get-url --push --all \"\$remote\"" 2>/dev/null) || urls=$remote
  tmp=${TMPDIR:-/tmp}; tmp=${tmp%/}
  for url in $urls; do
    url=${url#file://}
    case $url in "$tmp"/*|/tmp/*|/private/tmp/*|/var/folders/*|/private/var/folders/*) ;; *) return 1 ;; esac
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

# 命令要读写的是不是 Claude Code 自己的登录。
claude_item() {
  next=
  for a in "$@"; do
    if [ -n "$next" ]; then case $a in 'Claude Code'*) return 0 ;; *) return 1 ;; esac; fi
    [ "$a" = -s ] && next=1
  done
  return 1
}

shared='--registry --tag --access --otp'
category=
case $name in
  security)
    category=credentials
    case ",${YUAN_FLOOR_LOGIN-}," in *,claude,*) login=1 ;; *) login= ;; esac
    if claude_item "$@"; then
      # claude 一启动就探自己的登录，看帮助、列配置也探：没放开就读不到，不算工人要动凭据，不记账。
      [ -n "$login" ] || { echo 'Claude Code 的登录没放给这一单：真要用就按 YUAN_ACCESS 那一行申请。' >&2; exit 1; }
      category=
    elif [ -n "$login" ] && [ "${1-}" = -i ]; then
      # 续登录时新令牌从标准输入写回；这里拦了，主人自己的登录会跟着失效。
      input=$(cat)
      if ! printf '%s\n' "$input" | grep -v '^$' | grep -qv ' -s "Claude Code'; then
        printf '%s\n' "$input" | "$real" -i
        exit
      fi
    fi ;;
  git)
    skip= sub=
    for a in "$@"; do
      if [ -n "$skip" ]; then skip=; continue; fi
      case $a in
        -C|-c|--git-dir|--work-tree|--namespace) skip=1 ;;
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
        case $w2 in create|comment) category=external_send ;; esac
        [ "$w1 $w2" = 'pr merge' ] && category=merge ;;
      release) [ "$w2" = create ] && category=publish ;;
      # 只建远端仓库不拦；带 --push 会把本地提交推上去，按推送算。
      repo) if [ "$w2" = create ]; then for a in "$@"; do [ "$a" = --push ] && category=push; done; fi ;;
    esac ;;
  # 远端那层引号 sh 拆不准，交给 pdp.ts 判。标准输入是工人要送过去的数据，不能让 node 吃掉。
  ssh|scp|sftp|rsync)
    script=$(readlink "$0")
    category=$(NODE_OPTIONS= "$here/.node" --no-warnings "${script%/*}/remote.ts" "$name" "$@" </dev/null) || exit 1 ;;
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
