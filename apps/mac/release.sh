#!/bin/zsh
# 打一份能发给别人的元：里面自己带 Node、core、看板、编好的两个 Swift 助手，对方不用装 Node、pnpm、Xcode。
#   release.sh --node <Node 官方包里的 bin/node> [--notary <notarytool 存在钥匙串里的凭据名>]
#   release.sh --local-test --node "$(which node)"    拿 Homebrew 的 node 在这台机器上试打，不能发给别人
# 出 apps/mac/build/release/ 下的 .app 和 .dmg；没有 Developer ID 证书时名字里带「本机测试」。日常自用仍走 build.sh。
set -euo pipefail
here=${0:A:h}
root=${here:h:h}
kit=$here/release
source $kit/shell-app.sh

node= notary= local_test=
while (( $# )); do
  case $1 in
    --node) node=${2:A}; shift 2 ;;
    --notary) notary=$2; shift 2 ;;
    --local-test) local_test=1; shift ;;
    *) print -u2 "不认识的参数：$1"; exit 2 ;;
  esac
done
die() { print -u2 "$1"; exit 1; }
[[ -x $node ]] || die "用 --node 指一个 Node 可执行文件：nodejs.org 上 darwin-$(uname -m) 那个 tar.gz 解开后的 bin/node"

arch=$(uname -m)   # node_modules 里只装了这台机器架构的依赖，别的架构打不了
system=14.0        # 电脑操控的助手用到的 CADisplayLink 从 macOS 14 才有
"$node" -e 'const [a, b] = process.versions.node.split(".").map(Number); process.exit(a > 22 || (a === 22 && b >= 19) ? 0 : 1)' || die "Node 要 22.19 以上，这个是 $("$node" --version)"
[[ " $(lipo -archs "$node") " == *" $arch "* ]] || die "这个 Node 是 $(lipo -archs "$node") 的，这台机器是 $arch"
foreign=$(otool -L "$node" | sed -n 's/^\t\([^ ]*\) (.*/\1/p' | grep -v -e '^/usr/lib/' -e '^/System/' || true)
if [[ -n $foreign && -z $local_test ]]; then die "这个 Node 要用系统以外的动态库，别人机器上没有，换 nodejs.org 的官方包：
$foreign"; fi
license=${node:h:h}/LICENSE
[[ -f $license || -n $local_test ]] || die "Node 的 LICENSE 要一起发：--node 指官方包解开后的 bin/node，别单独拷出来"

version=$("$node" -p 'require(process.argv[1]).version' $root/package.json)
identity=$(security find-identity -v -p codesigning | sed -n 's/.*"\(Developer ID Application: .*\)"/\1/p' | head -1)
[[ -n $local_test ]] && identity=
if [[ -n $identity ]]; then
  name=元 id=cn.yikuaibanz.yuan stamp=(--timestamp)
else
  # 名字和标识都跟真的分开：不占真元在系统里拿到的权限，也不会看混。
  name=元-本机测试 id=cn.yikuaibanz.yuan.test stamp=(--timestamp=none)
  identity=$(security find-identity -v -p codesigning | sed -n 's/.*"\(Apple Development: .*\)"/\1/p' | head -1)
  [[ -n $identity ]] || die "钥匙串里没有能签名的证书"
  [[ -z $notary ]] || die "公证要 Developer ID Application 证书，钥匙串里没有"
fi

out=$here/build/release
app=$out/$name.app
dmg=$out/$name-$version-$arch.dmg
tmp=$(mktemp -d "${${TMPDIR:-/tmp}%/}/yuan-release.XXXXXX")
mkdir -p $out
for old in $app $dmg; do [[ -e $old ]] && trash $old; done
core=$app/Contents/Resources/core
mkdir -p $app/Contents/MacOS $core/runtime/bin $core/tools $core/apps/core/native

echo "壳和助手"
compile_shell $app $tmp $arch $system
make_icon $app $tmp
write_plist $app $name $id $version $system
sdk=$(xcrun --show-sdk-path)
swiftc -sdk $sdk -target $arch-apple-macos$system -O $root/apps/core/src/computer/*.swift -o $core/apps/core/native/computer-helper
# 转写用的系统模型从 macOS 26 才有；旧系统上 core 不会去起它。
swiftc -sdk $sdk -target $arch-apple-macos26.0 -O -parse-as-library $root/apps/core/src/channels/transcribe.swift -o $core/apps/core/native/transcribe

echo "core 和依赖"
"$node" $kit/bundle-core.mjs $core $arch $app/Contents/Resources/第三方许可证.txt
# 构建写到暂存目录：仓库里的 apps/web/dist 是正在跑的元给主人看的那份。
(cd $root/apps/web && "$node" node_modules/vite/bin/vite.js build --outDir $tmp/dist --emptyOutDir --logLevel error)
mkdir -p $core/apps/web && cp -R $tmp/dist $core/apps/web/dist
cp $kit/yuan $core/yuan
cp "$node" $core/runtime/bin/node
[[ -f $license ]] && cp $license $core/runtime/LICENSE
# Homebrew 的 node 主体在旁边的 libnode 里，按相对位置找。
if [[ -n $local_test && $foreign == *@rpath/libnode* ]]; then mkdir $core/runtime/lib && cp ${node:h:h}/lib/libnode.*.dylib $core/runtime/lib/; fi
# 「忘掉」要用 rg，干净的 Mac 上没有；codex 的包里正好带着一个（ripgrep，Unlicense 或 MIT）。
rg=($core/node_modules/.pnpm/@openai+codex@*-darwin-$arch/node_modules/@openai/codex/vendor/*/codex-path/rg(N))
(( $#rg )) || die "依赖里没找到 rg"
cp $rg[1] $core/tools/rg
# 「忘掉」改写记忆仓库的历史靠它：一个 Python 文件（MIT），用命令行工具里的 python3 跑。
filter=$(whence -p git-filter-repo) || die "先 brew install git-filter-repo，它要一起发"
[[ $(head -1 $filter) == '#!/usr/bin/env python3' ]] || die "$filter 的头一行指着这台机器上的 python，发出去跑不了"
cp $filter:A $core/tools/git-filter-repo

echo "签名：$identity"
# 从里到外。原厂已经按公证的要求签好的（Developer ID、hardened runtime、时间戳、没有调试权限）留着它的签名，其余全部重签。
notarizable() {
  local seen; seen=$(codesign -dvv --entitlements - --xml "$1" 2>&1 | tr -d '\0') || return 1
  [[ $seen == *"Authority=Developer ID Application"* && $seen == *"(runtime)"* && $seen == *"Timestamp="* && $seen != *get-task-allow* ]]
}
sign() { codesign --force --options runtime $stamp --sign "$identity" "$@" 2>$tmp/sign.log || die "签名失败：$(<$tmp/sign.log)"; }
# 权限清单里不能写注释（codesign 不认），理由写在这里：
# node 只要 allow-jit，V8 边跑边生成机器码；官方签名里另外几项用不着，其中 get-task-allow 会让公证不过。
# 试打时多一项 disable-library-validation：Homebrew 的 node 要装载 /opt/homebrew 里别家签名的动态库。
# 壳要麦克风（听写）；core 和工人跑的 osascript 记在元.app 名下，开了 hardened runtime 就得写明能发 Apple 事件。
entitlements=$kit/node.entitlements
[[ -n $local_test ]] && entitlements=$kit/node-local-test.entitlements
find $core -type f -print0 | xargs -0 file -N -F '|' | sed -n 's/|.*Mach-O.*//p' | sort -u | while IFS= read -r binary; do
  if [[ $binary == $core/runtime/bin/node ]]; then sign --entitlements $entitlements $binary
  elif ! notarizable $binary; then sign $binary; fi
done
sign --entitlements $kit/app.entitlements $app
codesign --verify --deep --strict $app
# 签完真起一次：权限给少了，V8 在这里就起不来。
$core/yuan --help >/dev/null

if [[ -n $notary ]]; then
  # 这一段还没真跑过：要先有 Developer ID 证书和 notarytool store-credentials 存好的凭据。没过的话 staple 会失败，脚本停在这里；原因用 notarytool log 看。
  ditto -c -k --keepParent $app $tmp/app.zip
  xcrun notarytool submit $tmp/app.zip --keychain-profile "$notary" --wait
  xcrun stapler staple $app
fi

echo "dmg"
# 借去摆一下盘面再放回来，不为它多拷一份几百兆的。
mkdir $tmp/dmg && ln -s /Applications $tmp/dmg/Applications && mv $app $tmp/dmg/
{ hdiutil create -quiet -volname $name -srcfolder $tmp/dmg -fs APFS -format ULMO $dmg } always { mv $tmp/dmg/$name.app $app }
if [[ $name == 元 ]]; then
  codesign --sign "$identity" $stamp $dmg
  if [[ -n $notary ]]; then
    xcrun notarytool submit $dmg --keychain-profile "$notary" --wait
    xcrun stapler staple $dmg
  fi
fi

echo "$app  $(du -sh $app | cut -f1)"
echo "$dmg  $(du -sh $dmg | cut -f1)"
if [[ $name != 元 ]]; then echo "只能在这台机器上试，不能发给别人：${local_test:+Node 不是官方包，}没用 Developer ID 签名"
elif [[ -z $notary ]]; then echo "没公证：别人双击会被系统拦下。加 --notary 再打一次"; fi
