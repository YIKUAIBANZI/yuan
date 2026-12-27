#!/bin/zsh
# 在壳的引擎里量看板：先起演示看板（node --no-warnings apps/web/e2e/design.ts），再
#   apps/mac/probe/run.sh <数据目录> <端口> <输出目录> [--vibrant] [--dark] [--wide]
# 结果在 <输出目录>/result.json，快照是同目录的 png。--vibrant 走壳的毛玻璃路径。
# 要包成 .app 用 open 起：直接跑二进制时 WebKit 的子进程起不来；本机 http 要在 Info.plist 里放开。
set -e
here=${0:a:h}; root=${here:h:h:h}
data=$1; port=$2; out=${3:a}; shift 3
tmp=$(mktemp -d); app=$tmp/WKProbe.app
mkdir -p $app/Contents/MacOS $out
swiftc -O -swift-version 5 -o $app/Contents/MacOS/WKProbe $here/Probe.swift -framework Cocoa -framework WebKit
cat > $app/Contents/Info.plist <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleExecutable</key><string>WKProbe</string>
  <key>CFBundleIdentifier</key><string>local.yuan.wkprobe</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>LSUIElement</key><true/>
  <key>NSAppTransportSecurity</key><dict>
    <key>NSAllowsLocalNetworking</key><true/>
    <key>NSExceptionDomains</key><dict>
      <key>yuan.localhost</key><dict><key>NSExceptionAllowsInsecureHTTPLoads</key><true/></dict>
    </dict>
  </dict>
</dict></plist>
PLIST
codesign -f -s - $app
code=$(cd $root && node --no-warnings --input-type=module -e "const { createPairCode } = await import('./apps/core/src/pairing.ts'); console.log(createPairCode('$data').code)")
open -n -W --stdout $out/log.txt --stderr $out/err.txt $app --args "http://yuan.localhost:$port/#pair=$code" $here/panels.js $out "$@"
cat $out/log.txt
