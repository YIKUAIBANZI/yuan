# 技能

每个技能一个文件夹，里面放 `SKILL.md`：`<数据目录>/skills/<名字>/SKILL.md`。

开头可以写一段 YAML frontmatter，给出 `name` 和 `description`，正文是元该照着做的步骤：

```
---
name: 周报
description: 帮主人写每周工作周报
---
1. 先翻本周的任务……
```

没写 frontmatter 就用文件夹名当名字，正文第一行非空的字当描述。技能文件夹里可以放脚本，元读到技能时会拿到文件夹路径，能直接去跑。放进去下一轮就生效，不用重启。
