#!/bin/zsh
# 编出 apps/mac/build/元.app（ADR-052）。只用系统自带的 swiftc / sips / iconutil / codesign，不加依赖。
set -euo pipefail
here=${0:A:h}
out=$here/build
app=$out/元.app

$here/test.sh

mkdir -p $out
[[ -e $app ]] && mv $app $out/.old-$(date +%s).app   # 不用 rm：旧包挪开，build/ 整个在 .gitignore 里
mkdir -p $app/Contents/MacOS $app/Contents/Resources

node $here/tokens.mjs $here/../web/src/styles/tokens.css $out/Tokens.swift

swiftc -sdk "$(xcrun --show-sdk-path)" -O -swift-version 5 -o $app/Contents/MacOS/Yuan $here/Yuan.swift $here/Hotkey.swift $here/Supervisor.swift $here/Speech.swift $here/SpeechSession.swift $here/Notify.swift $here/DockIcon.swift $out/Tokens.swift -framework Cocoa -framework WebKit -framework Carbon -framework AVFoundation -framework Speech -framework UserNotifications

# 图标：直接用仓库里的 apps/mac/Yuan.icns，它的 16、32 像素是单独画的，从大图缩不出来。没有才拿 icon.png（1024 透明底）缩，再没有就代码绘制。
if [[ -f $here/Yuan.icns ]]; then
  cp $here/Yuan.icns $app/Contents/Resources/Yuan.icns
else
  iconset=$out/Yuan.iconset; mkdir -p $iconset
  if [[ -f $here/icon.png ]]; then
    cp $here/icon.png $out/icon-1024.png
  else
    $app/Contents/MacOS/Yuan --make-icon $out/icon-1024.png
  fi
  for s in 16 32 128 256 512; do
    sips -z $s $s $out/icon-1024.png --out $iconset/icon_${s}x${s}.png >/dev/null
    sips -z $((s*2)) $((s*2)) $out/icon-1024.png --out $iconset/icon_${s}x${s}@2x.png >/dev/null
  done
  iconutil -c icns $iconset -o $app/Contents/Resources/Yuan.icns
fi

cat > $app/Contents/Info.plist <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleName</key><string>元</string>
  <key>CFBundleDisplayName</key><string>元</string>
  <key>CFBundleIdentifier</key><string>cn.yikuaibanz.yuan</string>
  <key>CFBundleExecutable</key><string>Yuan</string>
  <key>CFBundleIconFile</key><string>Yuan</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>0.1</string>
  <key>CFBundleVersion</key><string>1</string>
  <key>LSMinimumSystemVersion</key><string>13.0</string>
  <key>NSHighResolutionCapable</key><true/>
  <key>NSHumanReadableCopyright</key><string>元 YUAN · 看板窗口壳</string>
  <key>NSMicrophoneUsageDescription</key><string>元使用麦克风将你说的话转成输入框中的文字。</string>
  <key>NSSpeechRecognitionUsageDescription</key><string>元使用本机语音识别进行听写，识别结果由你确认后发送。</string>
  <!-- 只放行本机看板的 http；其他站点仍走系统默认的 ATS。 -->
  <key>NSAppTransportSecurity</key><dict>
    <key>NSAllowsLocalNetworking</key><true/>
    <key>NSExceptionDomains</key><dict>
      <key>yuan.localhost</key><dict><key>NSExceptionAllowsInsecureHTTPLoads</key><true/></dict>
    </dict>
  </dict>
</dict></plist>
PLIST

# 离线页给人的启动命令要从任何目录都能跑：编译时把这份仓库里 core 入口的绝对路径写进包。
plutil -insert YuanCoreEntry -string "${here:h}/core/bin/yuan.mjs" "$app/Contents/Info.plist"

# 用钥匙串里的开发证书签：系统授权（录屏、辅助功能、麦克风）认的是证书加包名，换包不掉。ad-hoc 签名只认这一个包的指纹，每换一次包授权就全失效。
# 没有这张证书的机器退回 ad-hoc，能用，只是换包后要重新授权。
identity="Apple Development"
[[ "$(security find-identity -v -p codesigning)" == *"$identity"* ]] || identity=-
codesign --force --sign "$identity" $app
echo "built $app"
