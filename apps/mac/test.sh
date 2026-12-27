#!/bin/zsh
# Mac 壳里不依赖窗口的逻辑的测试：现在只有组合键字符串的解析。只用 swiftc，编到临时目录。
set -euo pipefail
here=${0:A:h}
tmp=$(mktemp -d)
swiftc -sdk "$(xcrun --show-sdk-path)" -swift-version 5 -o $tmp/hotkey-test $here/Hotkey.swift $here/HotkeyTest.swift -framework Carbon
$tmp/hotkey-test
swiftc -swift-version 5 -o $tmp/supervisor-test $here/Supervisor.swift $here/SupervisorTest.swift
$tmp/supervisor-test
