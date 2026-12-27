# 壳本身怎么编、图标怎么出、Info.plist 写什么。release.sh 用；build.sh 是日常自用的那条，各写各的，改源文件清单或权限说明时两边一起改。

# compile_shell <app> <临时目录> <arch> <最低系统>
compile_shell() {
  local app=$1 tmp=$2 mac=${${(%):-%x}:A:h:h}
  "$node" $mac/tokens.mjs $mac/../web/src/styles/tokens.css $tmp/Tokens.swift
  swiftc -sdk "$(xcrun --show-sdk-path)" -target $3-apple-macos$4 -O -swift-version 5 -o "$app/Contents/MacOS/Yuan" \
    $mac/{Yuan,Hotkey,Supervisor,Speech,SpeechSession,Notify,DockIcon}.swift $tmp/Tokens.swift \
    -framework Cocoa -framework WebKit -framework Carbon -framework AVFoundation -framework Speech -framework UserNotifications
}

# make_icon <app> <临时目录>：有现成的 Yuan.icns 就用，没有拿 icon.png 缩。
make_icon() {
  local app=$1 tmp=$2 mac=${${(%):-%x}:A:h:h} s
  if [[ -f $mac/Yuan.icns ]]; then cp $mac/Yuan.icns "$app/Contents/Resources/Yuan.icns"; return; fi
  mkdir -p $tmp/Yuan.iconset
  for s in 16 32 128 256 512; do
    sips -z $s $s $mac/icon.png --out $tmp/Yuan.iconset/icon_${s}x${s}.png >/dev/null
    sips -z $((s*2)) $((s*2)) $mac/icon.png --out $tmp/Yuan.iconset/icon_${s}x${s}@2x.png >/dev/null
  done
  iconutil -c icns $tmp/Yuan.iconset -o "$app/Contents/Resources/Yuan.icns"
}

# write_plist <app> <名字> <bundle id> <版本> <最低系统>
write_plist() {
  cat > "$1/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleName</key><string>$2</string>
  <key>CFBundleDisplayName</key><string>$2</string>
  <key>CFBundleIdentifier</key><string>$3</string>
  <key>CFBundleExecutable</key><string>Yuan</string>
  <key>CFBundleIconFile</key><string>Yuan</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>$4</string>
  <key>CFBundleVersion</key><string>$4</string>
  <key>LSMinimumSystemVersion</key><string>$5</string>
  <key>NSHighResolutionCapable</key><true/>
  <key>NSHumanReadableCopyright</key><string>元 YUAN</string>
  <key>NSMicrophoneUsageDescription</key><string>元使用麦克风将你说的话转成输入框中的文字。</string>
  <key>NSSpeechRecognitionUsageDescription</key><string>元使用本机语音识别进行听写，识别结果由你确认后发送。</string>
  <key>NSAppleEventsUsageDescription</key><string>你让元操作别的应用时，元通过它们自己的脚本接口去做。</string>
  <!-- 只放行本机看板的 http；其他站点仍走系统默认的 ATS。 -->
  <key>NSAppTransportSecurity</key><dict>
    <key>NSAllowsLocalNetworking</key><true/>
    <key>NSExceptionDomains</key><dict>
      <key>yuan.localhost</key><dict><key>NSExceptionAllowsInsecureHTTPLoads</key><true/></dict>
    </dict>
  </dict>
</dict></plist>
PLIST
}
