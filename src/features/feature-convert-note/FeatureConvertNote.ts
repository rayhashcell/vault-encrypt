import VaultEncrypt from "../../main.ts";
import { IVaultEncryptPluginSettings } from "../../settings/VaultEncryptPluginSettings.ts";
import { IVaultEncryptPluginFeature } from "../IVaultEncryptPluginFeature.ts";
import { Notice, TFile, TextFileView, WorkspaceLeaf } from "obsidian";
import PluginPasswordModal from "../../PluginPasswordModal.ts";
import { PasswordAndHint, SessionPasswordService } from "../../services/SessionPasswordService.ts";
import { FileDataHelper, JsonFileEncoding } from "../../services/FileDataHelper.ts";
import { Utils } from "../../services/Utils.ts";
import { ENCRYPTED_FILE_EXTENSIONS, ENCRYPTED_FILE_EXTENSION_DEFAULT } from "../../services/Constants.ts";
import { EncryptedMarkdownView } from "../feature-whole-note-encrypt/EncryptedMarkdownView.ts";
import { createTranslator, Translator } from "../../i18n.ts";

export default class FeatureConvertNote implements IVaultEncryptPluginFeature {
	
	plugin: VaultEncrypt;
	private settings: IVaultEncryptPluginSettings;
	
	async onload(plugin: VaultEncrypt, settings: IVaultEncryptPluginSettings) {
		this.plugin = plugin;
		this.settings = settings;

		this.plugin.addCommand({
			id: 'vault-encrypt-convert-to-or-from-encrypted-note',
			name: 'Convert to or from an Encrypted note',
			icon: 'file-lock-2',
			checkCallback: (checking) => this.processCommandConvertActiveNote( checking ),
		});

		this.plugin.addRibbonIcon(
			'file-lock-2',
			'Convert to or from an Encrypted note',
			(_) => this.processCommandConvertActiveNote( false )
		);


		this.plugin.registerEvent(
			this.plugin.app.workspace.on( 'file-menu', (menu, file) => {
				if (file instanceof TFile){
					if ( file.extension == 'md' ){
						menu.addItem( (item) => {
							item
								.setTitle('Encrypt note')
								.setIcon('file-lock-2')
								.onClick( () => this.convertNote(file) );
							}
						);
					}
					if ( ENCRYPTED_FILE_EXTENSIONS.contains( file.extension ) ){
						menu.addItem( (item) => {
							item
								.setTitle('Decrypt note')
								.setIcon('file')
								.onClick( () => this.convertNote(file) );
							}
						);
					}
				}
			})
		);

	}
	
	onunload(): void { }

	buildSettingsUi(containerEl: HTMLElement, saveSettingCallback: () => Promise<void>, t: Translator): void { }

	private t(): Translator {
		return createTranslator(this.settings.settingsLanguage);
	}

	private processCommandConvertActiveNote(checking: boolean): boolean | void {
		const file = this.plugin.app.workspace.getActiveFile();
		if (!file || (file.extension !== 'md' && !ENCRYPTED_FILE_EXTENSIONS.includes(file.extension))) {
			return false;
		}
		if (checking) {
			return true;
		}
		void this.convertNote(file);
	}

	private async convertNote(file: TFile): Promise<void> {
		const { vault, workspace, fileManager } = this.plugin.app;
		const encrypting = file.extension === 'md';
		const sourcePath = file.path;
		const targetPath = Utils.getFilePathWithNewExtension(file, encrypting ? ENCRYPTED_FILE_EXTENSION_DEFAULT : 'md');
		let reopen = false;

		try {
			if (vault.getAbstractFileByPath(targetPath)) {
				throw new Error(`File already exists: ${targetPath}`);
			}

			const leaves: WorkspaceLeaf[] = [];
			workspace.iterateAllLeaves(leaf => {
				if (leaf.view instanceof TextFileView && leaf.view.file === file) {
					leaves.push(leaf);
				}
			});
			for (const leaf of leaves) {
				const view = leaf.view as TextFileView;
				if (view instanceof EncryptedMarkdownView) {
					await view.detachSafely();
				} else {
					await view.save();
					await leaf.setViewState({ type: 'empty' });
					leaf.detach();
				}
				reopen = true;
			}

			const original = await vault.read(file);
			let credentials = await SessionPasswordService.peekByFile(file);
			if (encrypting) {
				if (!credentials.password) {
					credentials = await this.promptPassword(true, credentials);
				}
				const encrypted = await FileDataHelper.encrypt(credentials.password, credentials.hint, original);
				const content = JsonFileEncoding.encode(encrypted);
				await this.replaceContent(file, sourcePath, original, content);
				try {
					await fileManager.renameFile(file, targetPath);
				} catch (error) {
					if (file.path === sourcePath) {
						await this.replaceContent(file, sourcePath, content, original);
					}
					throw error;
				}
			} else {
				const encrypted = JsonFileEncoding.decode(original);
				let plaintext = credentials.password ? await FileDataHelper.decrypt(encrypted, credentials.password) : null;
				if (plaintext === null) {
					credentials = await this.promptPassword(false, { password: '', hint: encrypted.hint });
					plaintext = await FileDataHelper.decrypt(encrypted, credentials.password);
				}
				if (plaintext === null) {
					throw new Error('Decryption failed');
				}

				if (file.path !== sourcePath || await vault.read(file) !== original) {
					throw new Error('Note changed during conversion');
				}
				try {
					await fileManager.renameFile(file, targetPath);
					await this.replaceContent(file, targetPath, original, plaintext);
				} catch (error) {
					if (file.path === targetPath) {
						const current = await vault.read(file);
						if (current === original || JsonFileEncoding.tryDecode(current)) {
							await fileManager.renameFile(file, sourcePath);
						}
					}
					throw error;
				}
			}

			SessionPasswordService.putByFile(credentials, file);
			new Notice(encrypting ? 'Note was encrypted' : 'Note was decrypted');
		} catch (error) {
			if (error) {
				new Notice(String(error), 10000);
			}
		} finally {
			if (reopen) {
				await workspace.getLeaf(true).openFile(file);
			}
		}
	}

	private promptPassword(encrypting: boolean, defaults: PasswordAndHint): Promise<PasswordAndHint> {
		const t = this.t();
		return new PluginPasswordModal(
			this.plugin.app, t(encrypting ? 'modal.title.encryptNote' : 'modal.title.decryptNote'),
			encrypting, encrypting && this.settings.confirmPassword, defaults, t
		).openAsync();
	}

	private async replaceContent(file: TFile, path: string, original: string, next: string): Promise<void> {
		const { vault } = this.plugin.app;
		let startedWrite = false;
		const replace = (current: string) => {
			if (file.path !== path || current !== original) {
				throw new Error('Note changed during conversion');
			}
			startedWrite = true;
			return next;
		};

		try {
			if (vault.process) {
				await vault.process(file, replace);
			} else {
				// Older supported Obsidian versions have no Vault.process.
				await vault.modify(file, replace(await vault.read(file)));
			}
		} catch (error) {
			if (startedWrite && file.path === path) {
				const current = await vault.read(file);
				// A storage error may leave only a prefix of our write.
				if (current !== original && next.startsWith(current)) {
					await vault.modify(file, original);
				}
			}
			throw error;
		}
	}
}
