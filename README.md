<div align="center">

# Coolapk Reader

让 Codex 搜索和阅读酷安帖子的 Skill

[![GitHub Releases](https://img.shields.io/github/v/release/Coldtea233/coolapk-reader-skill?label=Release)](https://github.com/Coldtea233/coolapk-reader-skill/releases)

</div>

## 特点

- 按关键词搜索酷安讨论和教程，或通过分享链接打开帖子。
- 读取正文、图片链接和可见评论。默认通过 [Coolapk Desktop 网页版](https://coolapk-desktop-latest.onrender.com/) 免登录访问公开内容。

## 开始使用

从 [Releases](https://github.com/Coldtea233/coolapk-reader-skill/releases) 下载 `coolapk-reader.zip`，解压后将 `coolapk-reader` 文件夹放进 `~/.codex/skills/`。脚本需要 Node.js 22+ 和 Chrome、Edge 或 Chromium。

在 Codex 对话里输入：

```text
$coolapk-reader 帮我在酷安找澎湃 OS 续航优化教程。
```

也可以贴上酷安分享链接，请 Codex 整理正文和评论。访客无法查看的内容可按 [本机接口说明](references/local-bridge.md) 使用 Coolapk Desktop 的只读接口。
