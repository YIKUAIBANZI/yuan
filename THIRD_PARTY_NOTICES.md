# 第三方声明

## node-forge 1.4.2

- 引入方式：`@anthropic-ai/sandbox-runtime` 0.0.81 的间接依赖（ADR-029）。
- 上游许可：`BSD-3-Clause OR GPL-2.0`。
- 元选用：**BSD-3-Clause**（Banz 定，2026-11-04）。

```
New BSD License (3-clause)
Copyright (c) 2010, Digital Bazaar, Inc.
All rights reserved.

Redistribution and use in source and binary forms, with or without
modification, are permitted provided that the following conditions are met:
    * Redistributions of source code must retain the above copyright
      notice, this list of conditions and the following disclaimer.
    * Redistributions in binary form must reproduce the above copyright
      notice, this list of conditions and the following disclaimer in the
      documentation and/or other materials provided with the distribution.
    * Neither the name of Digital Bazaar, Inc. nor the
      names of its contributors may be used to endorse or promote products
      derived from this software without specific prior written permission.

THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS" AND
ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE IMPLIED
WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE
DISCLAIMED. IN NO EVENT SHALL DIGITAL BAZAAR BE LIABLE FOR ANY
DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES
(INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES;
LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND
ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT
(INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE OF THIS
SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
```

## @tencent-weixin/openclaw-weixin 2.4.10

- 引入方式：不装这个包。`apps/core/src/channels/weixin.ts` 照它的 `src/api`、`src/auth/login-qr`、`src/cdn` 用 fetch 重写了 iLink 协议（getupdates 长轮询、sendmessage 带 context_token、扫码登录、CDN 上下行的 AES-128-ECB）。
- 上游许可：MIT。

```
MIT License

Copyright (C) 2026 Tencent.  All rights reserved.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## 连接器和模型提供方的图标

看板上指明「连接到哪一家」「用的是哪一家的模型」用的标，都是对应公司的商标：下面的许可只覆盖图形数据，不授予商标权。不改形，不拿来当元自己的标。哪家要求撤下，删掉那个文件即可，界面会改画名字头一个字。都没装包，只抄了用到的那几个文件。

- **gilbarbara/logos**（<https://github.com/gilbarbara/logos>，`CC0-1.0`），在 `apps/core/src/agent/logos/`：airtable、atlassian、brave、cloudflare、dropbox、expo、framer、github、gitlab、gmail、google、google-calendar、google-drive、huggingface、linear、monday、mslearn、neon、netlify、notion、paypal、planetscale、postman、sentry、supabase、vercel。
- **Simple Icons 16.39.0**（<https://github.com/simple-icons/simple-icons>，`CC0-1.0`），在 `apps/core/src/agent/logos/`：excalidraw、google-docs、stripe（填了各家的品牌色）；在 `apps/core/src/agent/brain/icons/`：deepseek、minimax、moonshot、openrouter、qwen、xiaomi、zhipu。
- **各家自己公开的图标**，在 `apps/core/src/agent/logos/`，缩到 128 像素：App Store 上的应用图标（12306、amap、calendly、canva、clickup、coingecko、dida365、didi、feishu、fireflies、flomo、gamma、granola、heygen、homeassistant、intercom、kiwi、miro、producthunt、raindrop、readwise、runway、square、tencent-docs、tencent-map、ticktick、todoist、trivago、variflight、wix、wordpress、x）和官网的站点图标（apify、aws-docs、brightdata、calcom、consensus、context7、deepwiki、exa、fal、firecrawl、posthog、prisma、replicate、tavily、webflow、zapier）。没有开源许可，只作指明来源用。

## Cua Driver

- 引入方式：没装包，也没有逐行抄；`apps/core/src/computer/background.swift` 往后台窗口投递鼠标、给目标窗口发焦点记录的办法（用哪些系统私有接口、事件字段号、那条记录的字节位置、先在窗口外空点一下）照它的源码和文章写。后台投系统拖放的事件字段、按拖放图那层窗口判断有没有拖起来，也参考它的 `mouse.rs` 和 `drag.rs`。
- 上游：<https://github.com/trycua/cua>（`libs/cua-driver`），许可 `MIT`。

```
MIT License

Copyright (c) 2025 Cua AI, Inc.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## yabai

- 引入方式：没装包，也没有逐行抄；`apps/core/src/computer/background.swift` 让一扇窗成为键盘窗口但不抬起来的那对记录（字节位置）照它的源码写。
- 上游：<https://github.com/koekeishiya/yabai>，许可 `MIT`。

```
The MIT License (MIT)

Copyright (c) 2019 Åsmund Vikane

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## Playwright 1.64.1（cdpRelay、browserModel）

- 引入方式：`playwright` 是运行时依赖；另外 `apps/core/src/chrome/relay.ts` 照它的扩展桥（`cdpRelay`、`browserModel`）重写了「把一个标签页装成一台浏览器」要回哪几条 CDP 消息、怎么回。
- 上游：<https://github.com/microsoft/playwright>，Copyright (c) Microsoft Corporation，许可 `Apache-2.0`（全文：<https://www.apache.org/licenses/LICENSE-2.0>）。

## baileys 6.7.24、libsignal 6.0.1（WhatsApp 渠道）

- 引入方式：`baileys` 是 `apps/core` 的运行时依赖，`apps/core/src/channels/whatsapp.ts` 用它连 WhatsApp；`libsignal` 是它的依赖（`WhiskeySockets/libsignal-node`，锁在提交 `64345d0e`）。
- 上游许可：`baileys` 是 `MIT`；**`libsignal` 是 `GPL-3.0`**（全文：<https://www.gnu.org/licenses/gpl-3.0.html>），版权归 Open Whisper Systems（2015–2016）和 Forsta Inc（2017–2018）。
- 分发：安装包不带 WhatsApp，`baileys` 和 `libsignal` 都不打进去。从源码 `pnpm install` 时由使用者自己从上游装。

`baileys` 的许可：

```
MIT License

Copyright (c) 2025 Rajeh Taher/WhiskeySockets

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## @anthropic-ai/claude-agent-sdk 0.3.316

- 引入方式：`@agentclientprotocol/claude-agent-acp` 0.100.0 的依赖，Claude Code 当大脑和当工人都经它起。各平台自带的 Claude Code 程序包（`claude-agent-sdk-<平台>`）不装，用本机已有的 `claude`。
- 上游许可：不是开源许可。`package.json` 写 `SEE LICENSE IN README.md`，`LICENSE.md` 全文如下，README 另指向 [Commercial Terms of Service](https://www.anthropic.com/legal/commercial-terms)。元的 MIT 不覆盖它。

```
© Anthropic PBC. All rights reserved. Use is subject to the Legal Agreements outlined here: https://code.claude.com/docs/en/legal-and-compliance.
```

## sharp 0.35.5、@img/sharp-libvips 1.3.4

- 引入方式：`sharp` 是 `baileys` 的 peer 依赖，元自己的代码不直接用；`@img/sharp-libvips-<平台>` 是它带的预编译 libvips 动态库。
- 上游许可：`sharp` 是 `Apache-2.0`；`@img/sharp-libvips-<平台>` 是 `LGPL-3.0-or-later`（全文：<https://www.gnu.org/licenses/lgpl-3.0.html>），里面还有别家的库，各自的许可列在它的 README 里。
- 上游：<https://github.com/lovell/sharp>、<https://github.com/lovell/sharp-libvips>。

## lightningcss 1.33.0

- 引入方式：`vite` 的依赖，只在构建看板时压 CSS，不进构建产物，也不在运行时用。没有改过它的源码。
- 上游：<https://github.com/parcel-bundler/lightningcss>，许可 `MPL-2.0`（全文：<https://www.mozilla.org/MPL/2.0/>）。

## @openai/codex 0.172.0

- 引入方式：`@agentclientprotocol/codex-acp` 2.13.0 的依赖，Codex 当大脑和当工人都经它起。安装包里带着对应平台的程序（macOS arm64、Windows x64），没有改过；去掉了元用不到的语音组件（`codex-resources/voice`，里面有 LGPL 的 GLib 和 GStreamer）。
- 上游：<https://github.com/openai/codex>，许可 `Apache-2.0`，Copyright 2025 OpenAI（全文：<https://www.apache.org/licenses/LICENSE-2.0>；安装包的许可证汇总里有一份）。npm 包里没带 LICENSE 和 NOTICE，这里照仓库 `rust-v0.172.0` 的 NOTICE 抄：

```
OpenAI Codex
Copyright 2025 OpenAI

This project includes code derived from [Ratatui](https://github.com/ratatui/ratatui), licensed under the MIT license.
Copyright (c) 2016-2022 Florian Dehau
Copyright (c) 2023-2025 The Ratatui Developers
```

## Node.js

- 引入方式：只在安装包里。`apps/mac/release.sh` 把 nodejs.org 官方包里的 `bin/node` 放进 `core/runtime/bin/`，换了签名，别的没动；Windows 包带的是官方 win-x64 包里的 `node.exe`，原样。
- 上游：<https://github.com/nodejs/node>，许可 `MIT`。它还编进了 V8、OpenSSL、ICU 等别家的代码，各自的许可都列在官方包的 LICENSE 里，安装包整份带着（`core/runtime/LICENSE`）。

```
Copyright Node.js contributors. All rights reserved.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to
deal in the Software without restriction, including without limitation the
rights to use, copy, modify, merge, publish, distribute, sublicense, and/or
sell copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING
FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS
IN THE SOFTWARE.
```

来自 joyent/node 的部分：

```
Copyright Joyent, Inc. and other Node contributors. All rights reserved.
Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to
deal in the Software without restriction, including without limitation the
rights to use, copy, modify, merge, publish, distribute, sublicense, and/or
sell copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING
FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS
IN THE SOFTWARE.
```

## ripgrep 15.2.0

- 引入方式：只在安装包里。`rg` 是从 `@openai/codex` 的程序包里拷出来的（`core/tools/rg`），「忘掉」用它找原话，没有改过。
- 上游：<https://github.com/BurntSushi/ripgrep>，许可 `Unlicense OR MIT`，元选用 **MIT**。它静态链接了 PCRE2 10.45（`BSD-3-Clause WITH PCRE2-exception`，<https://github.com/PCRE2Project/pcre2>）。

```
The MIT License (MIT)

Copyright (c) 2015 Andrew Gallant

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.
```

## CPython（Windows embeddable x64）

- 引入方式：只在 Windows 安装包里，原样放着，给 git-filter-repo 用。版本以包里的 `LICENSE.txt` 和 `python.exe -V` 为准。
- 上游：<https://www.python.org/downloads/windows/>，许可 `PSF-2.0`，Copyright © 2001 Python Software Foundation。它带的 OpenSSL、SQLite、zlib 等各自的许可都在同一份 `LICENSE.txt` 里，安装包整份带着。

## git-filter-repo 2.47.0

- 引入方式：只在安装包里（`core/tools/git-filter-repo`），「忘掉」用它改写记忆仓库的历史，没有改过。版本跟打包那台机器上 Homebrew 装的走。
- 上游：<https://github.com/newren/git-filter-repo>，许可 `MIT`（只有它的测试脚手架是 GPL-2.0，没有带）。

```
Copyright (c) 2009, 2018-2019

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## pdf.js 6.5.438（pdfjs-dist）

- 引入方式：看板直接依赖；`apps/web/src/styles/workspace.css` 里 `.pdf-text` 那几条从它的 `pdf_viewer.css` 摘出来改的。
- 上游：<https://github.com/mozilla/pdf.js>，Copyright Mozilla Foundation，许可 `Apache-2.0`（全文：<https://www.apache.org/licenses/LICENSE-2.0>）。
- 构建时原样带进看板的字表、替补字体（Foxit、Liberation）和解码器（OpenJPEG、JBIG2、qcms），各自的许可文件跟着放在 `assets/pdfjs-<版本>/` 里。
