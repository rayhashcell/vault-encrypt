# Vault Encrypt Plugin for Obsidian

[简体中文](README.zh-CN.md)

Vault Encrypt is an Obsidian community plugin for encrypting whole notes inside your vault.

This project is maintained by rayman and is based on the open-source Meld Encrypt project. Official Meld Encrypt GitHub: [meld-cp/obsidian-encrypt](https://github.com/meld-cp/obsidian-encrypt).

Vault Encrypt keeps the original goal of editing encrypted notes in Obsidian while tightening the local security model, simplifying supported formats, and adding workflow features for day-to-day encrypted-note maintenance.

## Security Model

- Whole-note encrypted files are stored as `.cenc` ciphertext files.
- During normal encrypted-note editing, decrypted whole-note contents are not written back to disk.
- Passwords can be remembered only in memory for the current Obsidian session.
- Password hints are public metadata. Do not put secrets in hints.
- Encrypting an existing Markdown note does not erase earlier plaintext copies. Obsidian's File Recovery core plugin keeps snapshots of `.md` files, and sync or backup tools may keep file history. Clear those after converting a sensitive note.
- If you forget a password, Vault Encrypt cannot recover the encrypted content.
- The crypto implementation has not been independently audited. Keep your own backups.

## What Changed From Meld Encrypt

Compared with the `meld-cp-main` fork base, Vault Encrypt focuses on these functional changes:

| Area | Meld Encrypt | Vault Encrypt |
| --- | --- | --- |
| Whole-note file format | Supports `.mdenc` and `.encrypted` whole-note files, including older encrypted data formats. | Uses `.cenc` for whole-note encrypted files and only supports the current v2 / `2.0` encrypted file data. |
| Legacy format handling | Supports older encrypted file formats. | Rejects unsupported encrypted file formats with a controlled error. |
| Remembered-password sharing | Supports Vault, Folder, File, and External File password-sharing modes. | Keeps only Vault and File scopes, removing Folder scope and External File password-file caching. |
| Remembered-password timeout | Uses one shared expiry timer for all remembered passwords. The default timeout is 30 minutes; 0 means keep passwords until Obsidian closes. Reading or saving any cached password refreshes the shared expiry for all cached passwords. | Tracks expiry per cached password entry. The default timeout is 30 minutes, configurable from 0 to 120 minutes; 0 means keep passwords until Obsidian closes. Only successful password use or save refreshes that specific entry. |
| Open encrypted notes after timeout | Clearing or expiring remembered passwords does not necessarily close already-open encrypted views. | Clears expired passwords and locks related open whole-note encrypted views. |
| Remembered-password opening flow | A remembered password can open a whole-note encrypted note directly. | Optionally shows a prefilled confirmation dialog before opening with a remembered password. |
| Password rotation | No batch password rotation wizard. | Adds a mobile-compatible wizard for rotating selected `.cenc` files, with ciphertext-preserving backups. |
| Localization | Settings UI is primarily English. | Adds plugin-managed English and Simplified Chinese text for settings and related dialogs. |

## Features

### Whole-Note Encryption

- Create new encrypted notes with the `.cenc` extension.
- Open and edit encrypted notes through a custom encrypted Markdown view.
- Convert normal Markdown notes to encrypted `.cenc` notes.
- Decrypt `.cenc` notes back to normal Markdown when explicitly requested.
- Change the password and public hint for an encrypted note.
- Lock and close individual encrypted notes.
- Lock and close all open encrypted notes from the command palette or ribbon.
- Reject unsupported encrypted file versions with a controlled user-facing failure.

Other plugins can call `createEncryptedNote(path)` on the enabled Vault Encrypt plugin with a vault-relative `.cenc` path. It shows the password dialog, writes the encrypted note, and returns its `TFile`. Cancelling returns `null` and leaves the path unused. The caller can open the returned file in its own pane.

Creation verifies the ciphertext before moving it to the requested path. An incomplete write rejects the call so the caller can retry with the same filename.

### Keyword Search

Press `Cmd+O` on macOS or `Ctrl+O` on Windows/Linux to search. Type a keyword to match filenames and folder paths across the vault and text inside Markdown, CSV, and TXT files. Results are grouped by filename, path, and file content, in that order. File results show the filename and, for content matches, the highlighted excerpt. Each matching folder appears once. Click or press Enter on a file to open it and reveal its parent folder in the file explorer. A folder result takes you directly to that folder. Encrypted notes match by filename only. Use the arrow keys to select a result and Esc to close. If another command already uses the shortcut, reassign it to **Vault Encrypt: Search vault files** in Settings → Hotkeys.

### Remembered Passwords

- Remember successfully used passwords in memory only.
- Disable remembered passwords entirely.
- Share remembered passwords by:
  - Vault: one cached password for all encrypted notes.
  - File: cached passwords separated by file path, without the extension.
- Set timeout from 0 to 120 minutes.
- Keep cached passwords until Obsidian closes when timeout is 0.
- Refresh timeout only after a password is successfully used or saved.
- Lock open whole-note encrypted views when relevant cached passwords expire.
- Optionally show a prefilled confirmation dialog before opening a whole-note encrypted note with a remembered password.

### Password Rotation

- Scan the vault for `.cenc` whole-note files.
- Group candidates by folder.
- Select individual files, whole folders, or all found candidates.
- Rotate selected items from an old password to a new password.
- Apply one new public hint across all rotated encrypted payloads.
- Create ciphertext-preserving backups under `AA Vault Encrypt Backups/Password Rotation`. The old password still opens them. When every selected file rotates, the result step can permanently delete that run's backup folder.
- Detect files changed after precheck and skip them.
- Roll back files already modified if a later write fails.
- Refresh remembered-password cache after successful rotation.

<p>
  <img src="docs/assets/password-rotation-password-step-zh-cn.png" alt="Password rotation wizard password and public hint step" width="760">
</p>

### Localization

- Settings and plugin-managed dialogs support English and Simplified Chinese.
- The plugin language is controlled by Vault Encrypt settings and does not follow Obsidian's language automatically.

### Offline Tools

- `tools/decrypt.html` can decrypt Vault Encrypt `.cenc` files outside Obsidian.
- `tools/mdenc.mjs` provides command-line workflows for `.cenc` files.

Recovery creates new Markdown files. An existing destination, an invalid file or an incorrect password is reported per file. The CLI continues with the remaining notes and exits with a nonzero status if any failed.

## Commands

| Command | Purpose |
| --- | --- |
| Search vault files | Search filenames, paths, and text on demand. |
| Create new encrypted note | Create a new `.cenc` encrypted note. |
| lock all and clear password cache | Save, lock, and close all open encrypted notes, then clear all remembered passwords. |
| Convert to or from an Encrypted note | Convert active Markdown notes to `.cenc`, or decrypt `.cenc` notes back to Markdown. |
| Rotate selected encrypted passwords | Open the batch password rotation wizard. |

## Installation

For local development or manual installation:

1. Run `npm install`.
2. Run `npm run build`.
3. Copy these generated files into your vault plugin folder:
   - `dist/vault-encrypt-<version>/vault-encrypt/main.js`
   - `dist/vault-encrypt-<version>/vault-encrypt/manifest.json`
   - `dist/vault-encrypt-<version>/vault-encrypt/styles.css`

The target folder should be:

```text
<your-vault>/.obsidian/plugins/vault-encrypt/
```

## Development

```bash
npm install
npm test
npm run build
npm run build-tool-decrypt
npm run build-tool-mdenc
```

Useful validation checks:

```bash
npm run build
git diff --check
rg -n "^[[:space:]]*console\\." src --glob '!src/tools/**'
```

## Compatibility Notes

Vault Encrypt intentionally does not maintain compatibility aliases for old plugin IDs, command IDs, view types, or CSS classes.

Vault Encrypt reads whole-note files in the current `.cenc` format. Use the version that created any older ciphertext to recover it before upgrading.
