# Short Drama Downloader

[Chinese guide](README-zh.md) · [Download the Skill ZIP](https://github.com/kentozzh/short-download-skill/releases/latest/download/short-download-skill.zip)

Give the Skill a list of titles and episode ranges. It retrieves authorized source footage, keeps the original episode numbers and tells you which files still need attention.

## What it does

- Check a batch against local records. The Skill asks before downloading a title again, even if only some episodes were saved or the files have since been moved.
- Download supported MP4 and HLS sources. Resume verified transfers and keep gaps in the original numbering.
- Check audio, video, duration and duplicate files. Report a completed range separately from a complete series.

## Who it’s for

Editors and media operations teams who receive episode lists, prepare footage for handoff or need to check a partial delivery.

## Quick start

Import the [release ZIP](https://github.com/kentozzh/short-download-skill/releases/latest/download/short-download-skill.zip) into a compatible Skill host, or extract it and use the CLI. Run these commands in PowerShell from the directory containing `SKILL.md`. No npm install is required.

```powershell
node scripts/short.mjs doctor
node scripts/short.mjs history
```

With Node.js 22+, FFmpeg and ffprobe on the path, expect `missing: []` in the first result. A fresh installation returns `[]` for history. Both checks work offline.

For an authorized catalog, try asking the Skill to download the full first series and the first 50 episodes of a second series. Each series gets a folder named after its title.

## Worked example

**Three files, two valid episodes.** Start with an unused `.local/demo` folder. The following example creates two short clips, repeats the first as episode 3 and leaves episode 4 out. It requires FFmpeg with libx264 and AAC support.

```powershell
New-Item -ItemType Directory -Force .local/demo/Demo | Out-Null
'{"root":".local/demo","items":[{"title":"Demo","count":4}]}' | Set-Content -Encoding utf8 .local/demo.json
ffmpeg -v error -nostdin -n -f lavfi -i color=red:s=160x90 -f lavfi -i sine=frequency=330 -t 2 -c:v libx264 -c:a aac ".local/demo/Demo/Demo - E01.mp4"
ffmpeg -v error -nostdin -n -f lavfi -i color=blue:s=160x90 -f lavfi -i sine=frequency=440 -t 2 -c:v libx264 -c:a aac ".local/demo/Demo/Demo - E02.mp4"
Copy-Item ".local/demo/Demo/Demo - E01.mp4" ".local/demo/Demo/Demo - E03.mp4"
node scripts/short.mjs verify .local/demo.json
```

Expect `"valid":2`, `"duplicates":[[1,3]]`, `"missing":[4]` and `"complete":false`. Exit code 2 flags an incomplete delivery. The check leaves the files untouched.

## What’s included

The ZIP contains the [Skill instructions](SKILL.md), host metadata, scripts, [job settings](references/jobs.md) and [source configuration](references/sources.md). The repository also includes offline tests. From a clone, run `node --test tests/offline.mjs`.

## Requirements and limitations

- Use a host that can run local commands, a writable folder and a file system with hard links. Windows with NTFS is the primary setup.
- By default, `auto` tries YC first and may send titles to external sources when episodes are unavailable or transfers fail. Set `mode` to `yc` to keep searches within the catalog. YC requires a MySQL 8 client and authorized read-only access. You can also use an authorized local manifest or verify files without a database.
- The CLI holds titles marked `confirm-history` and continues with other titles. After confirmation, add `--confirm-history "First Title" --confirm-history "Second Title"` to `run` with the approved slots from `plan`. This applies to one invocation.
- Transfers start without a speed limit unless you set `mbps` in MB/s for the batch. Repeated disconnects reduce the limit. Each five-minute period without another disconnect retry restores one level.
- Only use material you have permission to access. Encrypted streams, DRM and live playlists are unsupported. File fingerprints detect byte-identical copies. Check story order, language and subtitles yourself.

## License and support

This project is licensed under the [Apache License, Version 2.0](LICENSE).

Report bugs through [GitHub Issues](https://github.com/kentozzh/short-download-skill/issues). Remove private titles, credentials and signed URLs before posting.
