import { Notice, Plugin, TFile } from 'obsidian';
import VaultEncryptSettingsTab from './settings/VaultEncryptSettingsTab.ts';
import { IVaultEncryptPluginSettings } from './settings/VaultEncryptPluginSettings.ts';
import { IVaultEncryptPluginFeature } from './features/IVaultEncryptPluginFeature.ts';
import { SessionPasswordService } from './services/SessionPasswordService.ts';
import FeatureConvertNote from './features/feature-convert-note/FeatureConvertNote.ts';
import FeatureWholeNoteEncryptV2 from './features/feature-whole-note-encrypt/FeatureWholeNoteEncrypt.ts';
import FeaturePasswordRotation from './features/feature-password-rotation/FeaturePasswordRotation.ts';
import { VaultSearchModal } from './features/vault-search/VaultSearchModal.ts';
import { DevConsole } from './services/DevConsole.ts';
import {
	createTranslator,
	DEFAULT_SETTINGS_LANGUAGE,
	normalizeSettingsLanguage,
} from './i18n.ts';

export default class VaultEncrypt extends Plugin {

	private settings: IVaultEncryptPluginSettings;

	private enabledFeatures : IVaultEncryptPluginFeature[] = [];
	private wholeNoteEncryptFeature: FeatureWholeNoteEncryptV2;
	private isAutoLockingExpiredSession = false;

	async onload() {

		// Settings
		await this.loadSettings();

		this.wholeNoteEncryptFeature = new FeatureWholeNoteEncryptV2();
		this.enabledFeatures.push(
			this.wholeNoteEncryptFeature,
			new FeaturePasswordRotation(),
			new FeatureConvertNote(),
		);

		this.addSettingTab(
			new VaultEncryptSettingsTab(
				this.app,
				this,
				this.settings,
				this.enabledFeatures
			)
		);
		// End Settings

		let searchModal: VaultSearchModal | undefined;
		this.addCommand({
			id: 'search-vault-files',
			name: 'Search vault files',
			hotkeys: [{ modifiers: ['Mod'], key: 'o' }],
			callback: () => {
				searchModal?.close();
				searchModal = new VaultSearchModal(this.app, createTranslator(this.settings.settingsLanguage));
				searchModal.open();
			},
		});
		this.register(() => searchModal?.close());

		this.addCommand({
			id: 'vault-encrypt-clear-password-cache',
			name: 'lock all and clear password cache',
			icon: 'shield-ellipsis',
			callback: () => this.clearPasswordCacheAndLockEncryptedNotes(),
		});

		this.registerEvent(
			this.app.vault.on( 'rename', ( file, oldPath ) => {
				if ( file instanceof TFile ){
					SessionPasswordService.moveForRenamedFile( file, oldPath );
				}
			} )
		);

		this.registerInterval(
			window.setInterval(
				() => this.lockEncryptedNotesIfSessionExpired().catch( error => DevConsole.error(error) ),
				1000
			)
		);

		// load features
		this.enabledFeatures.forEach(async f => {
			await f.onload( this, this.settings );
		});

	}

	override onunload() {
		this.enabledFeatures.forEach(async f => {
			f.onunload();
		});
		SessionPasswordService.clear();
		super.onunload();
	}

	/** Creates an encrypted note at a vault-relative path. Cancellation leaves the vault unchanged. */
	public createEncryptedNote(path: string): Promise<TFile | null> {
		return this.wholeNoteEncryptFeature.createEncryptedNote(path);
	}

	public async clearPasswordCacheAndLockEncryptedNotes(): Promise<void> {
		const lockedCount = await this.wholeNoteEncryptFeature.lockAndCloseAllEncryptedNotes();
		const itemsCleared = SessionPasswordService.clear();
		new Notice(
			lockedCount > 0
				? `Locked encrypted notes: ${lockedCount}. Remembered passwords cleared: ${itemsCleared}.`
				: `Remembered passwords cleared: ${itemsCleared}.`
		);
	}

	private async lockEncryptedNotesIfSessionExpired() {
		if ( this.isAutoLockingExpiredSession ){
			return;
		}

		const expiredItems = SessionPasswordService.clearExpired();
		if ( expiredItems.length == 0 ){
			return;
		}

		this.isAutoLockingExpiredSession = true;
		try {
			const lockedCount = await this.wholeNoteEncryptFeature.lockAndCloseExpiredEncryptedNotes( expiredItems );
			new Notice(
				lockedCount > 0
					? 'Session password expired. Open encrypted notes locked.'
					: 'Session password expired. Password cache cleared.'
			);
		} finally {
			this.isAutoLockingExpiredSession = false;
		}
	}

	async loadSettings() {

		const DEFAULT_SETTINGS: IVaultEncryptPluginSettings = {
			settingsLanguage: DEFAULT_SETTINGS_LANGUAGE,
			confirmPassword: true,
			rememberPassword: true,
			rememberPasswordTimeout: 30,
			rememberPasswordLevel: SessionPasswordService.LevelVault,
			confirmRememberedPasswordBeforeOpen: false,

			featureWholeNoteEncrypt: {
			},
		}

		const loadedSettings = await this.loadData() as Partial<IVaultEncryptPluginSettings> | null;
		this.settings = {
			settingsLanguage: normalizeSettingsLanguage(loadedSettings?.settingsLanguage),
			confirmPassword: loadedSettings?.confirmPassword ?? DEFAULT_SETTINGS.confirmPassword,
			rememberPassword: loadedSettings?.rememberPassword ?? DEFAULT_SETTINGS.rememberPassword,
			rememberPasswordTimeout: loadedSettings?.rememberPasswordTimeout ?? DEFAULT_SETTINGS.rememberPasswordTimeout,
			rememberPasswordLevel: loadedSettings?.rememberPasswordLevel ?? DEFAULT_SETTINGS.rememberPasswordLevel,
			confirmRememberedPasswordBeforeOpen: loadedSettings?.confirmRememberedPasswordBeforeOpen ?? DEFAULT_SETTINGS.confirmRememberedPasswordBeforeOpen,
			featureWholeNoteEncrypt: {
				...DEFAULT_SETTINGS.featureWholeNoteEncrypt,
				...(loadedSettings?.featureWholeNoteEncrypt ?? {}),
			},
		};

		// apply settings
		SessionPasswordService.setActive( this.settings.rememberPassword );
		SessionPasswordService.setAutoExpire(
			this.settings.rememberPasswordTimeout == 0
			? null
			: this.settings.rememberPasswordTimeout
		);
		SessionPasswordService.setLevel( this.settings.rememberPasswordLevel );
		this.settings.rememberPasswordLevel = SessionPasswordService.getLevel();
	}

	async saveSettings() {
		await this.saveData(this.settings);
	}

}
