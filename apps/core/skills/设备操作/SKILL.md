---
name: 设备操作
description: 要上网站操作、上传文件、部署上线、动主人电脑上的应用时用：先选走哪条路，再照步骤做，卡住了知道怎么停
domain: 设备操作
author: yuan
created: '2026-12-28T00:00:00.000Z'
---
元和工人都照这个做。

## 选路，从上往下挑第一个能用的
1. 官方命令行、接口、已经连上的连接器。先看装没装、登没登录，比如 `wrangler --version`、`wrangler whoami`；只看状态，不读密钥。没登录就让主人自己登。
2. 浏览器：主人点名哪台用哪台。没点名，照 browser_navigate 说明里写的次序，在主人给元选的 Profile（profile）、主人的 Chrome（chrome）和元自己的独立环境（browser）里选。前两台用的是主人的登录，元和专岗都有，工人拿不到。
3. 电脑操控（computer）：桌面应用，或他点名的别的浏览器。元和专岗都有；工人要派活时给了才有，第 2 条的浏览器也一样。

## 部署
- 主人没明说要部署，先问。说了才跑。
- 部署到 Cloudflare Pages：`wrangler pages deploy <目录> --project-name <名>`。给目录，不用打 zip，也不用去网页上传。
- 跑完打开它印出来的网址，核对内容是新的，再说做好了。
- 工人没拿到主人的原话授权就别跑部署命令，在消息最后单独一行写 YUAN_QUESTION: 问清楚。命令没被拦下来也不算批准。

## 少走几步
- 先读文字的界面：浏览器用 browser_snapshot，电脑操控用 ui_tree。读不到再截图。
- 只用最新一份里的引用（ref）。提示引用过期，就重读一次。
- 动作的回复已经带着新界面，照它接着做，不用再读一遍。
- 同样的动作不发第二遍。没反应先看界面，弄清原因。
- profile 和 chrome：tabs 看开着哪些页，已经开着的用 use_tab 接手，没有才 open_tab；要留给他的页用 keep_tabs 点名。

## 上传文件
browser、profile 和 chrome 一样：
1. 点网页上的上传按钮。
2. 回复里出现 Modal state 的 File chooser，就是选择框打开了。
3. 调 browser_file_upload，paths 写文件的绝对路径。
4. 看页面上有没有这个文件名，有才算传上。

点了上传按钮却没出现 File chooser：这个网页的选择方式这里接不住，找页面上别的上传入口；没有就停下，告诉主人要他自己传。

传失败，或选择框挡着别的操作：不带 paths 调一次 browser_file_upload 关掉，再 browser_snapshot，从第 1 步重来。说读不到、不能申请的文件，换路径或问主人，别复制到别处绕过去。

computer 不能替主人在系统的文件选择框里选：
1. 回复是 needs_owner（reason 是 file_panel），或网页只收拖拽：停止点击和按键。
2. 调 hand_over_files，带上应用和文件的绝对路径。要不要传、传哪个还不确定，先问主人。
3. 主人看不到工具的返回：在回话里把 ask 整句写出来，完整路径不能省，再结束这一轮。工人在消息最后单独一行写 YUAN_QUESTION: 加 ask。
4. 主人说好了，先 ui_tree 或 screenshot 看到文件名，再从这一步接着做。

## 停手
- 同一处两次没反应，就停下，说清停在哪一步、看到了什么。
- 验证码、密码、付款交给主人自己做。
- 碰到要登录的页面别硬登，告诉主人：在设置里打开「你的 Chrome」，或给「元的浏览器」选登录过的 Profile。
- 绝不给主人的 Chrome 开远程调试端口，绝不复制他的登录资料。

## 派工人
- 派这类活时，dispatch_task 的 skills 写上「设备操作」，tools 给它要用的 browser 或 computer。
- 主人明说了要部署，把他那句原话填进 asked。
