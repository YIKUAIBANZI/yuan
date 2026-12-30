# 元 YUAN

一个跑在你 Mac 上的私人助理。你在看板、Telegram、飞书、WhatsApp 或微信里跟它说话，这些渠道都进同一条对话。它自己动手做小事，大活派给 Claude Code 或 Codex 在后台做，到点的事按日程做。

现在只支持 macOS，界面是中文，还在早期。

元拉起的是你本机装好的官方 Claude Code、Codex，用你自己的登录；怎么用算合规，以各家条款为准。也可以只填 API 密钥。

## 快速开始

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
2. **选大脑**：这台电脑上装好、登录好的 Claude 或 Codex 点一下就用；没有就填一个 API 密钥，密钥存进钥匙串。
3. **选工人**：装了哪些自动认出来，不想用的关掉。
4. **先划条线**：干活时关不关在沙盒里；接了 API 模型的，每月最多花多少。
5. **交代第一件活**：挑一个现成的说法，或者自己写一句。

以后要改，去设置 → 模型。桌面端：`apps/mac/build.sh` 编出 `apps/mac/build/元.app`，打开就是看板，元没在跑它会自己起。起不来就跑 `pnpm yuan doctor`，它只读检查依赖、配置和登录状态。渠道步骤见下面的「真连清单」，不接也能用。

数据目录换地方用 `--data-dir <路径>` 或 `YUAN_DATA_DIR`。

## 改它的行为
- **性格和规矩**：`SOUL.md`、`AGENTS.md`，在看板「元」页直接改，下一句话就生效。没改过的跟着版本走；改过的存在 `~/yuan-data/soul/`，升级时并进新版本的改动，撞了留你的。
- **技能**：放一个 `~/yuan-data/skills/<名字>/SKILL.md`，下一轮就能用。格式见 `config.example/skills/README.md`。
- **MCP**：把 `config.example/mcp.yaml` 复制到 `~/yuan-data/config/`，填上 stdio 服务，重启 core。工具名是 `mcp__服务__工具`。
- **日程**：出厂带两条（每天 8:05 晨报、22:30 晚间收尾）。在聊天里说「每天 9 点…」就能加，看板「定时」页可以开关、改提示词。

## 真连清单
每项约五分钟。密钥你自己填，当场向平台验过才存进这台 Mac 的钥匙串，不进日志和对话。每一项都先说在看板里怎么填，终端命令是另一条路。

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
```

这里的代码从内部仓库分批导出，一批一个提交。issue 和 PR 都欢迎，PR 会先并回内部仓库，再随下一批出来。

## 许可
MIT，见 `LICENSE`。用到的第三方见 `THIRD_PARTY_NOTICES.md`；其中 WhatsApp 渠道依赖的 `libsignal` 是 GPL-3.0，由你安装时从上游装。
