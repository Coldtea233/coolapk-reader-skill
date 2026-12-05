# Coolapk Desktop 本机接口

[项目说明](https://github.com/coolapk-desktop/coolapk-desktop/blob/main/docs/agent-bridge.md)描述了「设置 → Agent 接口 → 启用本地 Agent 接口」开关。使用默认的「只读」权限预设，保持客户端运行。用户通过客户端管理自己的登录状态。

从 Skill 目录运行以下命令。Windows 自动从 `%APPDATA%/com.coolapk.desktop/agent-bridge.json` 读取连接信息。macOS 或 Linux 传入环境变量 `COOLAPK_BRIDGE_FILE`，指向客户端实际写出的 `agent-bridge.json`。脚本只使用本机接口和只读路由。应用无需向 AI 显示令牌内容。

```sh
node scripts/coolapk.mjs status --source bridge
node scripts/coolapk.mjs search "澎湃OS" --source bridge --page 1
node scripts/coolapk.mjs read 74683270 --source bridge
node scripts/coolapk.mjs comments 74683270 --source bridge --page 1 --limit 10
```

`search`、`read` 和 `comments` 分别查询帖子搜索、单帖详情和评论。搜索和评论可通过 `--page` 翻页。返回 `response.data` 为上游数据，字段可能随客户端版本变化。正文与评论留意富文本及截断标记。账号切换、认证和所有写操作留在客户端里完成。
