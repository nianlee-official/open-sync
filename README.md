# Remote Sync

[简体中文](README.zh-CN.md) · [Download the latest release](https://github.com/nianlee-official/remote-sync/releases/latest)

Sync notes and attachments between **Obsidian desktop** vaults using a WebDAV server you control. Run a sync on demand or every five minutes. The settings and commands are currently in Chinese.

Remote Sync stores files in content-addressed packs. It can reuse unchanged blocks when an attachment changes. The remote directory is a private sync store, not a folder of Markdown files you can edit directly.

## Before you start

- Use Obsidian desktop 1.15.1 or later and a WebDAV account that can list, read, create and delete files and directories.
- Use HTTPS. HTTP is allowed and exposes credentials and content in transit. Remote Sync does not provide end-to-end encryption.
- **Back up your vault first.** Deleting a synced file also deletes unchanged copies on other devices. The plugin does not keep recovery copies. It periodically removes unreferenced data.

## Install

1. Download `remote-sync.zip` from [Releases](https://github.com/nianlee-official/remote-sync/releases).
2. Extract the archive into your vault's `.obsidian/plugins/` directory. Check that `remote-sync/main.js` and `remote-sync/manifest.json` are directly inside it.
3. Restart Obsidian and enable **Remote Sync** under **Settings → Community plugins**.

## Connect your devices

1. Start on the device with the most complete copy. In **Remote Sync**, enter the existing WebDAV parent URL in **服务器目录**, for example `https://dav.example.org/notes/`.
2. In **远程文件夹**, choose a dedicated folder name such as `research`. The plugin can create it. Use an empty folder for a new sync group. The plugin accepts only its own v1 format.
3. Enter your username and password, then select **测试连接并保存**. When encrypted secret storage is unavailable, the password lasts only for the current session.
4. Select **按已保存配置同步**. Review **同步详情** before connecting another device. On each additional device, use the same URL and folder name. A fresh local vault avoids merging unrelated files.
5. Optionally enable **自动同步** and save again. A manual sync always uses saved settings.

## Scope and conflicts

The plugin syncs the vault root, including subfolders. It skips hidden paths, the Obsidian configuration directory and files larger than 16 MiB. Check the local log for skipped paths. Logs include file names and stay on the device.

If one device deletes a file while another edits it, the edit survives. If both devices edit it, sync pauses for that file. Compare the copies and save the version you want locally. With that file open, run **解决冲突：用本地文件覆盖远端** from the command palette, then sync the other device. This overwrites the remote version.

## Build from source

Use Node.js 22.18 or later and npm.

```sh
npm ci
npm run build
```

Copy `dist/remote-sync/` into your vault's plugin directory. Run `npm run check` for type checking alone.

## License

[MIT](LICENSE) © NianLee
