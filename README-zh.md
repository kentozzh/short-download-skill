# 短剧下载 Skill

[English](README.md) · [下载 Skill 安装包](https://github.com/kentozzh/short-download-skill/releases/latest/download/short-download-skill.zip)

交一张剧单，按原集号取回已获授权的短剧原片。交接前，先看报告里哪些集缺失、哪些文件重复，再决定需要补什么。

## 产品功能

- 对照本机台账查重。即使只下载过部分集数，或本地视频已移走，再次下载前也会先询问。
- 支持符合条件的 MP4 和 HLS 片源，可从已验证的断点续传。缺集时保留原编号。
- 检查音视频、时长和重复文件，分别报告指定范围是否齐全、整剧是否齐全。

## 适用人群

适合按剧单准备素材、给剪辑同事交接原片，或需要复核部分交付的剪辑和媒资运营人员。

## 快速开始

将 [发布版 ZIP](https://github.com/kentozzh/short-download-skill/releases/latest/download/short-download-skill.zip) 导入支持本地命令的 Skill 平台，或解压后直接用命令行运行。在包含 `SKILL.md` 的目录打开 PowerShell，无需安装 npm 依赖。

```powershell
node scripts/short.mjs doctor
node scripts/short.mjs history
```

安装好 Node.js 22 或更高版本，并将 FFmpeg、ffprobe 加入 PATH 后，第一条命令应显示 `missing: []`。全新安装的历史记录应为 `[]`。两项检查均可离线执行。

接入授权片库后，可参考下面的调用示例。

> 下载《示例甲》全集和《示例乙》前 50 集，每部剧保存到以剧名命名的子目录。跳过已完成项，列出缺集和重复文件。

## 完整示例

**目录里有 3 个文件，为什么只有 2 集有效？** 请在尚未使用过的 `.local/demo` 目录做测试。下面的命令生成两个短片，把第 1 集复制为第 3 集，并留空第 4 集。FFmpeg 需支持 libx264 和 AAC 编码。

```powershell
New-Item -ItemType Directory -Force .local/demo/Demo | Out-Null
'{"root":".local/demo","items":[{"title":"Demo","count":4}]}' | Set-Content -Encoding utf8 .local/demo.json
ffmpeg -v error -nostdin -n -f lavfi -i color=red:s=160x90 -f lavfi -i sine=frequency=330 -t 2 -c:v libx264 -c:a aac ".local/demo/Demo/Demo - E01.mp4"
ffmpeg -v error -nostdin -n -f lavfi -i color=blue:s=160x90 -f lavfi -i sine=frequency=440 -t 2 -c:v libx264 -c:a aac ".local/demo/Demo/Demo - E02.mp4"
Copy-Item ".local/demo/Demo/Demo - E01.mp4" ".local/demo/Demo/Demo - E03.mp4"
node scripts/short.mjs verify .local/demo.json
```

预期结果包含 `"valid":2`、`"duplicates":[[1,3]]`、`"missing":[4]` 和 `"complete":false`。退出码 2 表示仍有待处理项。验收会保留原文件。

## 交付内容

安装包包含 [Skill 说明](SKILL.md)、平台配置、运行脚本、[任务参数](references/jobs.md)和[片源配置](references/sources.md)。仓库还附有离线测试。克隆后执行 `node --test tests/offline.mjs` 即可自测。

## 使用要求与限制

- 运行环境需要支持本地命令，目标目录可写且支持硬链接。主要适配 Windows 和 NTFS。
- 默认 `auto` 优先使用 YC，找不到分集或下载失败时可能向备选站点发送剧名。只在片库内检索时将 `mode` 设为 `yc`。YC 需要 MySQL 8 客户端和只读权限。使用已授权的本地链接清单或核验本地文件无需数据库。
- 命令行遇到 `confirm-history` 会暂缓该剧，继续处理其他剧。确认后在 `run` 命令末尾追加 `--confirm-history "示例甲" --confirm-history "示例乙"`，只填写已同意且与 `plan` 结果对应的目录，单次有效。
- 默认不限速。设置 `mbps` 时，整批共享以 MB/s 为单位的上限。发生多次断连重试会逐档降速，连续 5 分钟无断连重试则恢复一档。
- 仅处理有权访问的内容。不支持加密流、DRM 或直播清单。文件指纹只能识别字节完全相同的副本，剧情顺序、配音和字幕仍需人工抽查。

## 许可与支持

本项目采用 [Apache License 2.0](LICENSE) 开源许可证。

请通过 [GitHub Issues](https://github.com/kentozzh/short-download-skill/issues) 反馈问题。提交前请移除非公开剧名、凭据和签名链接。
