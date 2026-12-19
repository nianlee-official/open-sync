# Open Sync contributor guide

## Scope

- Keep the plugin desktop-only. The entry point is `src/main.ts`. Keep Obsidian external to the CommonJS bundle.
- Preserve the plugin ID `open-sync`, author NianLee and vault-root scope. Keep settings concise and in Chinese. Update both READMEs when behavior or installation changes.
- Use strict TypeScript, small focused modules, explicit errors and bounded concurrency. Do not add dependencies without a specific need.

## Sync invariants

- Treat the v1 local schema, commit headers and `tips-v1` namespace as one protocol. Do not silently interpret other formats or add migration and compatibility paths.
- Keep content hashes authoritative. Validate paths, remote history and deletion approvals before publishing. Preserve concurrent edits and pause ambiguous conflicts.
- Verify uploaded data before publishing a tip. Reclaim only proven obsolete objects after a verified checkpoint. Stop on missing data or an unexpected remote directory.
- Keep secrets out of configuration, logs, tests and commits. Use Obsidian secret storage when encryption is available. Otherwise retain credentials only in memory.

## Verification

- Run `npm ci` and `npm run build` with Node.js 22.18 or newer. Check that `dist/open-sync/` contains only `main.js`, `manifest.json` and `styles.css`.
- For synchronization changes, exercise creation, editing, deletion, conflicts, interruption and fresh-vault restore against an isolated local WebDAV service. Never use a real vault or live credentials for tests.
- The optional `lab/` harness is local only. When present, see its README. The public build and CI must work without it. Report untested behavior explicitly.
- Inspect the staged diff and file list. Never commit local tests, fixtures, credentials, vault data, build products, archives, dependencies or caches. Do not force-add ignored paths.

## Releases

Keep `manifest.json`, `package.json` and the lockfile in sync. Release tags use the exact numeric manifest version without a leading v. Push release tags only for an authorized release. GitHub Actions builds the release from the tagged commit. Never overwrite a published version.
