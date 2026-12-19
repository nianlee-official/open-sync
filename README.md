# Open Sync

[简体中文](README.zh-CN.md) · [Download the latest release](https://github.com/nianlee-official/open-sync/releases/latest)

Open Sync is a community plugin for Obsidian that syncs notes and attachments both ways through your own **WebDAV server or S3-compatible storage**. Sync manually or automatically on desktop, Android and iOS. If two devices edit the same file, sync pauses for that file so you can choose which version to keep.

Open Sync stores files in content-addressed packs. It can reuse unchanged blocks when an attachment changes. The remote directory is a private sync store, not a folder of Markdown files you can edit directly.

## Network access and privacy

- Open Sync is free and requires no account with the plugin developer. You need access to a WebDAV server or S3 bucket. Your provider may require an account and charge for storage, requests or data transfer.
- Connection tests list the configured remote folder. Manual and automatic sync send file contents, paths, hashes and sync history to the configured storage service. Cleanup removes unused objects there.
- The plugin sends no analytics or telemetry. Sync logs stay in the vault and may include file names. The plugin does not access files outside the vault.

## Before you start

- The plugin follows Obsidian’s language setting and supports English and Chinese.
- Use Obsidian 1.11.4 or later. For WebDAV, use an account that can list, read, create and delete files and directories.
- Use HTTPS. HTTP is allowed and exposes credentials and content in transit. Open Sync does not provide end-to-end encryption. On mobile, use a trusted final URL without redirects. The host may follow redirects before the plugin can check where your credentials go.
- **Back up your vault first.** Deleting a synced file also deletes unchanged copies on other devices. The plugin does not keep recovery copies. It periodically removes unreferenced data.

## Manual installation

1. Download `main.js`, `manifest.json` and `styles.css` from the same [release](https://github.com/nianlee-official/open-sync/releases).
2. Place all three files directly in `.obsidian/plugins/open-sync/` inside the vault. On mobile, use a file manager that can access hidden folders.
3. Restart Obsidian and enable **Open Sync** under **Settings → Community plugins**.

## S3 setup

1. Create a bucket first. Use a dedicated prefix with strongly consistent listing and reads. The service must support SigV4, ListObjectsV2 with an accurate `KeyCount` on each page, conditional PUT (`If-None-Match: *`), GET and DELETE. Allow `s3:ListBucket` for the prefix and `s3:GetObject`, `s3:PutObject` and `s3:DeleteObject` for its objects.
2. Select **S3** and an **Addressing style**. Enter the **Endpoint** without the bucket name, the **Bucket name**, the signing **Region** and one **Remote folder** name such as `research`.
   - **Path Style** (default for new configurations) combines `https://minio.example.org:9000/` and `my-bucket` into `https://minio.example.org:9000/my-bucket/`. Use this for IP endpoints.
   - **Virtual Hosted Style** combines `https://s3.us-west-2.amazonaws.com/` and `my-bucket` into `https://my-bucket.s3.us-west-2.amazonaws.com/`. Check that DNS and TLS cover the resulting hostname.
   - Both the addressing style and bucket name are required. The plugin never infers the bucket from the URL. Proxy paths are preserved, and equivalent encodings such as `/api/` and `/%61pi/` share the same sync baseline.
3. Enter **Access Key ID** and **Secret Access Key**. Session tokens are unsupported. The ID is saved in settings. The secret uses encrypted storage when available and otherwise stays in memory for this session.
4. Select **Test connection** to check listing without writing. **Save**, then **Sync now** on the most complete vault first. Use the same bucket and folder on other devices. On mobile, use the final HTTPS endpoint without redirects and keep Obsidian in the foreground until sync completes. Switching targets resets the local sync baseline.

When rotating S3 keys or switching addressing styles, keep the endpoint, bucket and remote folder unchanged. A change in request URL may require re-entering the secret. If you have synced before, saving checks the remote history with the new credentials using read-only requests. A successful check preserves the baseline so pending deletions and edits are processed on the next sync. If verification fails, the old settings remain in place. Check connectivity, permissions and the bucket URL before retrying.

## WebDAV setup

1. Start on the device with the most complete copy. In **Open Sync**, enter the existing WebDAV parent URL in **Server folder**, for example `https://dav.example.org/notes/`.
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

After an upload fails, this device records the hashes of attachment blocks that WebDAV confirmed as newly created (HTTP 201) and that passed read-back verification. After a successful sync with a single remote tip, automatic cleanup checks the remote history and block contents before removing unused blocks. Blocks without a creation record may remain on the server if the app closes before saving the record.

Mobile support has been tested in isolated simulations only. S3 signature headers, WebDAV method forwarding, redirects, TLS, memory use, key storage, file permissions and background behavior still need testing on physical devices. Mobile responses are buffered by the host before the 8 MiB size check.

## Scope and conflicts
Each sync lists vault file paths through Obsidian to detect additions, renames and deletions. It syncs the vault root and subfolders, skipping hidden paths, the Obsidian configuration directory and files larger than 16 MiB. Local deletions follow your Obsidian deletion preference. Logs include file names and stay on the device.
The plugin syncs the vault root, including subfolders. It skips hidden paths, the Obsidian configuration directory and files larger than 16 MiB. Check the local log for skipped paths. Logs include file names and stay on the device.

If a large batch of deletions would reach the server, the automatic run stops. Run **Sync now** to review the list. Check the proposed paths and vault access before confirming.

If one device deletes a file while another edits it, the edit survives. If both devices edit it, sync pauses for that file. Compare the copies and save the version you want locally. With that file open, run **Overwrite remote file with current file** from the command palette, then sync the other device. This overwrites the remote version.

## Support

[Report a problem on GitHub](https://github.com/nianlee-official/open-sync/issues). Include the plugin version, Obsidian version, platform, storage type and steps to reproduce. Remove credentials, private URLs, file names and note contents from logs or screenshots before sharing.

## Build from source

Use Node.js 22.18 or later and npm.

```sh
npm ci
npm run build
```

Copy `dist/open-sync/` into your vault's plugin directory. Run `npm run check` for type checking alone.

## License

[MIT](LICENSE) © NianLee
