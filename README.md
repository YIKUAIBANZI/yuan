# 元 YUAN

一个跑在你自己电脑上的私人助理。你在看板、Telegram、飞书、WhatsApp 或微信里跟它说话，这些渠道都进同一条对话。它自己动手做小事，大活派给 Claude Code 或 Codex 在后台做，到点的事按日程做。

支持 macOS；Windows 10/11（x64）的代码已经在仓库里，安装包还没发布。界面是中文，还在早期。

元拉起的是你本机装好的官方 Claude Code、Codex，用你自己的登录；怎么用算合规，以各家条款为准。也可以只填 API 密钥。

## 它能做什么
- **聊天**：主对话里说一句它就回；能自己查网页、读文件、跑命令，做小事不用你动手。
- **派活**：大一点的活写成任务派给工人（Claude Code、Codex），做完自己先验一遍再交回来；要你拿主意的、卡住的会出现在看板「待处理」里。
- **定时和提醒**：说「每天 9 点…」「明天早上叫我」就会加；到点了元发一条提醒，定时的事按你说的去办。
- **记着**：聊过的、你纠正过的它都记进 `~/yuan-data`，下一句就用上；记忆在看板的「记忆」页能看、能改，要删就跟它说，它在看板里让你确认。
- **专岗**：可以建几个常驻的助手（视频运营、记账……），各有自己的对话、技能和定时，元把活交给它们。
- **技能**：一个目录一份 `SKILL.md`，写在里面的事它照着做；元学新技能、改旧技能前会在看板里问你，设置 → 技能里能看各版本、退回、归档。
- **连接器**：Gmail、日历、Notion 这类外部服务按需接上；浏览器和电脑操控也能用上。

## 装在 Windows 上

**安装包还没发布，下面两种装法要等第一个发布出来才能用。**

先装 [Git for Windows](https://git-scm.com/download/win)（没装的话，安装时会问你要不要代装），然后二选一，都不用管理员：

- 在 PowerShell 里粘一行：`irm https://raw.githubusercontent.com/YIKUAIBANZI/yuan/main/apps/win/install.ps1 | iex`
- 从 [发布页](https://github.com/YIKUAIBANZI/yuan/releases/latest) 下载 `yuan-…-windows-x64.zip`，解压后双击「安装.cmd」

装好从开始菜单打开「元」。再装一次就是升级；卸载在系统设置的应用列表里，不删你的数据。Windows 上没有工人沙盒、电脑操控和听写。推代码前扫密钥要 gitleaks：`winget install Gitleaks.Gitleaks`。

下面「命令行」里的 `pnpm yuan` 在这里写成 `yuan`。

## 快速开始（macOS，从源码跑）

需要 Node ≥ 22.19、pnpm、git、ripgrep 和 gitleaks。编桌面端、用电脑操控还要 Xcode 命令行工具（`xcode-select --install`）。

```bash
git clone https://github.com/YIKUAIBANZI/yuan.git && cd yuan
brew install ripgrep gitleaks
pnpm install
pnpm --filter @yuan/web build   # 看板
pnpm yuan start           # 头一回会建好 ~/yuan-data；看板在 http://yuan.localhost:7788
pnpm yuan open            # 另开一个终端：在浏览器里打开看板
```

看板里接着走五步，每步都能不答就过：

1. **怎么称呼你**。
2. **选大脑**：这台电脑上装好、登录好的 Claude 或 Codex 点一下就用；没有就填一个 API 密钥，密钥存进钥匙串（Windows 上是用你的 Windows 账号加密的文件，下同）。
3. **选工人**：装了哪些自动认出来，不想用的关掉。
4. **先划条线**：干活时关不关在沙盒里；接了 API 模型的，每月最多花多少。
5. **交代第一件活**：挑一个现成的说法，或者自己写一句。

以后要改，去设置 → 模型。桌面端：`apps/mac/build.sh` 编出 `apps/mac/build/元.app`，打开就是看板，元没在跑它会自己起。起不来就跑 `pnpm yuan doctor`，它只读检查依赖、配置和登录状态。渠道步骤见下面的「真连清单」，不接也能用。

数据目录换地方用 `--data-dir <路径>` 或 `YUAN_DATA_DIR`。

## 命令行
日常在看板里点，下面这些在终端里用（前缀都是 `pnpm yuan`）：

| 命令 | 做什么 |
|---|---|
| `start` / `stop` / `restart` | 起、停、重启元；`start` 在前台跑 |
| `status` | 看它在不在跑、账本能不能写 |
| `open` | 在浏览器里打开看板（元要在跑） |
| `doctor` | 只读检查依赖、配置和登录状态，每项不过都告诉你怎么办 |
| `chat [一句话]` | 在终端里和它对话 |
| `backup` / `restore <备份> --to <空目录>` | 立刻备份一份（保留最近 7 份）；把备份恢复到一个空目录 |
| `secret set <名字>` | 把渠道密钥存进钥匙串 |

## 数据在哪
- 对话、任务、记忆、账本和备份都在 `~/yuan-data`，只存在你这台电脑上。
- 渠道和模型密钥存在 macOS 钥匙串，不进日志和对话；在「钥匙串访问」里搜 `yuan` 能逐条删。
- 只有在用外部服务时才会出网：你接的渠道、模型 API、搜索和 MCP 连接器，看板 设置 → 通用 的版本那行向 GitHub 问一句有没有新版。出什么给哪一家，以那家的条款为准。

## 改它的行为
- **性格和规矩**：`SOUL.md`、`AGENTS.md`，在看板「元」页直接改，下一句话就生效。没改过的跟着版本走；改过的存在 `~/yuan-data/soul/`，升级时并进新版本的改动，撞了留你的。
- **技能**：放一个 `~/yuan-data/skills/<名字>/SKILL.md`，下一轮就能用。格式见 `config.example/skills/README.md`。
- **MCP**：把 `config.example/mcp.yaml` 复制到 `~/yuan-data/config/`，填上 stdio 服务，重启 core。工具名是 `mcp__服务__工具`。
- **日程**：出厂带两条（每天 8:05 晨报、22:30 晚间收尾）。在聊天里说「每天 9 点…」就能加，看板「定时」页可以开关、改提示词。

## 真连清单
每项约五分钟。密钥你自己填，当场向平台验过才存进这台电脑的钥匙串，不进日志和对话。每一项都先说在看板里怎么填，终端命令是另一条路。

1. **Telegram**：在 @BotFather 发 `/newbot` 拿 token。
   - 国内要先把代理写进 `yuan.yaml` 的 `proxy`，再重启元。
   - 看板 设置 → 渠道 → Telegram，填 token，点「连接」。验过就亮出 6 位码，用你自己的号发给 bot，绑定完成。
   - 用终端：`pnpm yuan secret set telegram-bot-token`，再重启元。
2. **飞书**：在 open.feishu.cn 建企业自建应用。
   - 加「机器人」能力，开接收私聊和以应用身份发消息的权限。
   - 看板 设置 → 渠道 → 飞书，填 App ID 和 App Secret，点「连接」。
   - 连上以后再到「事件与回调」选长连接，订阅 `im.message.receive_v1`，然后发布版本。
   - 绑定方法和 Telegram 一样，发 6 位码。
   - 用终端：`pnpm yuan secret set feishu-app-id`、`pnpm yuan secret set feishu-app-secret`，再重启元。
3. **WhatsApp**：看板 设置 → 渠道 → WhatsApp，点「扫码登录」，在手机「已关联的设备」里扫码。
   - 用终端：起元后运行 `pnpm yuan channels login whatsapp`。
   - 走的是非官方协议，号有被封的可能。介意就用不常用的号。
4. **微信**：看板 设置 → 渠道 → 微信，点「扫码登录」，用微信扫码确认。
   - 用终端：起元后运行 `pnpm yuan channels login weixin`。
   - 走的是腾讯给 OpenClaw 插件开的接口，元是兼容实现。
   - v1 只发文字，文件会告诉你路径。
5. **搜索**：用 Brave 或 Tavily，填一家就行，两家都填先用 Brave。
   - 看板 设置 → 连接器，搜「Brave」或「Tavily」点开，第一步的链接带你去拿 key，填进去点「连接」。填完下一次搜索就用上。
   - 用终端：`pnpm yuan secret set brave-key` 或 `pnpm yuan secret set tavily-key`。

渠道掉线会出现在看板「待处理」里。点开能重连，或者照提示重新扫码。

## 卸载
1. 看板 设置 → 通用，关掉「开机时自动启动」，再退出元。
2. 把「元」拖进废纸篓；从源码跑的删掉仓库。
3. `~/yuan-data` 是对话、记忆、任务和备份，不要了再删。
4. 密钥在「钥匙串访问」里搜 `yuan`，逐条删。

## 开发
```bash
pnpm check        # lint + typecheck + 单测
pnpm accept:v1    # 验收表，逐条 PASS/FAIL
pnpm e2e          # 看板 e2e，截图在 ~/yuan-v1/ui/
npx vitest run <改了哪几个测试文件>   # 平时只跑相关的，单测几千条，全量很慢
pnpm try "一句话"  # 拿这份代码起一个用临时数据的元，接真模型试一句；不碰你正在用的那份数据
```

这里的代码从内部仓库分批导出，一批一个提交。issue 和 PR 都欢迎，PR 会先并回内部仓库，再随下一批出来。

## 许可
MIT，见 `LICENSE`。用到的第三方见 `THIRD_PARTY_NOTICES.md`；其中 WhatsApp 渠道依赖的 `libsignal` 是 GPL-3.0，由你安装时从上游装。
