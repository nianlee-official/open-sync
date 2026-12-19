# Remote Sync

[简体中文](README.zh-CN.md) · [Download the latest release](https://github.com/nianlee-official/remote-sync/releases/latest)

Sync notes and attachments between **Obsidian desktop, Android and iOS** vaults using a WebDAV server you control. Sync manually or automatically while Obsidian is open. The plugin follows Obsidian’s language setting and supports English and Chinese.

Remote Sync stores files in content-addressed packs. It can reuse unchanged blocks when an attachment changes. The remote directory is a private sync store, not a folder of Markdown files you can edit directly.

## Before you start

- Use Obsidian 1.11.4 or later and a WebDAV account that can list, read, create and delete files and directories.
- Use HTTPS. HTTP is allowed and exposes credentials and content in transit. Remote Sync does not provide end-to-end encryption. On mobile, use a trusted final URL without redirects. The host may follow redirects before the plugin can check where your credentials go.
- **Back up your vault first.** Deleting a synced file also deletes unchanged copies on other devices. The plugin does not keep recovery copies. It periodically removes unreferenced data.

## Install

1. Download `remote-sync.zip` from [Releases](https://github.com/nianlee-official/remote-sync/releases). Android and iOS require Remote Sync 1.1.0 or later.
2. Place the folder or extract the archive in the vault’s `.obsidian/plugins/` directory. On Android and iOS, use a file manager or transfer tool that can access the vault’s hidden configuration folder. Check that `remote-sync/main.js` and `remote-sync/manifest.json` are directly inside it.
3. Restart Obsidian and enable **Remote Sync** under **Settings → Community plugins**.

## Connect your devices

1. Start on the device with the most complete copy. In **Remote Sync**, enter the existing WebDAV parent URL in **Server folder**, for example `https://dav.example.org/notes/`.
2. In **Remote folder**, choose a dedicated folder name such as `research`. The plugin can create it. Use an empty folder for a new sync group. The plugin accepts only its own v1 format.
3. Enter your username and password, then select **Test connection** to check read access with the current inputs. This leaves your settings and the server unchanged. Select **Save** to save locally. If the plugin cannot verify encrypted storage and read the password back, it uses the password in memory for this session. Enter it again and save after reloading. Auto sync on mobile waits for credentials.
4. Select **Sync now**. Review **Log details** before connecting another device. On each additional device, use the same URL and folder name. A fresh local vault avoids merging unrelated files.
5. Optionally enable **Auto sync** and save. Set **Auto sync interval** to 1–1440 whole minutes (default 5). Saving a new interval restarts the timer. **Sync now** uses saved settings. **Full sync** in the command palette bypasses caches.

## Automatic sync and interruptions

- **Desktop** syncs on launch, at intervals and on normal quit. The final sync and any ongoing work share a 15-second limit on quit. Changes may remain unsynced if time runs out.
- **Android and iOS** sync on launch, at intervals in the foreground and when returning to the foreground. Backgrounding pauses the timer. Keep Obsidian open until sync finishes. The OS can suspend or stop the app without a final sync.

### If a mobile request times out

After 30 seconds the plugin reports a timeout. The device may still be sending a write or deletion. Keep Obsidian open in the foreground and wait for pending requests to finish. Reloading the plugin does not cancel them. Once they finish, check the sync log and run **Sync now** to verify server state. A late response alone never advances the local sync baseline.

A writer’s `write-*.busy` marker blocks cleanup. A `gc-*.busy` marker blocks both writes and cleanup. The plugin keeps its marker until outstanding requests finish and it can confirm that the changes are no longer pending. If the app is killed or the outcome is unknown, a marker can remain indefinitely. **Do not delete markers or packs by hand.** Full sync cannot clear a leftover marker. If the busy warning persists, pause sync on all devices, back up each vault separately and ask the server administrator to check pending operations and server logs.

After an upload fails, this device records the hashes of attachment blocks that WebDAV confirmed as newly created (HTTP 201) and that passed read-back verification. After a successful sync with a single remote tip, automatic cleanup checks the remote history and block contents before removing unused blocks. Older leftovers and uploads interrupted before the device saved this evidence can remain.

Mobile support has been tested in isolated simulations only. WebDAV method forwarding, redirects, TLS, memory use, key storage, file permissions and background behavior still need testing on physical devices. Mobile responses are buffered by the host before the 8 MiB size check.

## Scope and conflicts

The plugin syncs the vault root, including subfolders. It skips hidden paths, the Obsidian configuration directory and files larger than 16 MiB. Check the local log for skipped paths. Logs include file names and stay on the device.

If a large batch of deletions would reach the server, the automatic run stops. Run **Sync now** to review the list. Check the proposed paths and vault access before confirming.

If one device deletes a file while another edits it, the edit survives. If both devices edit it, sync pauses for that file. Compare the copies and save the version you want locally. With that file open, run **Overwrite remote file with current file** from the command palette, then sync the other device. This overwrites the remote version.

## Build from source

Use Node.js 22.18 or later and npm.

```sh
npm ci
npm run build
```

Copy `dist/remote-sync/` into your vault's plugin directory. Run `npm run check` for type checking alone.

## License

[MIT](LICENSE) © NianLee
