import { MarkdownView, Notice, TFile, ViewStateResult, WorkspaceLeaf } from "obsidian";
import { FileData, FileDataHelper, JsonFileEncoding } from "../../services/FileDataHelper.ts";
import { PasswordAndHint, SessionPasswordService } from "../../services/SessionPasswordService.ts";
import PluginPasswordModal from "../../PluginPasswordModal.ts";
import { ENCRYPTED_FILE_EXTENSIONS } from "../../services/Constants.ts";
import { IVaultEncryptPluginSettings } from "../../settings/VaultEncryptPluginSettings.ts";
import { DevConsole } from "../../services/DevConsole.ts";
import { createTranslator, Translator } from "../../i18n.ts";

export class EncryptedMarkdownView extends MarkdownView {

	static VIEW_TYPE = 'vault-encrypted-view';
	private pluginSettings: IVaultEncryptPluginSettings;

	passwordAndHint : PasswordAndHint | null = null;
	encryptedData : FileData | null = null;
	private savedText = '';
	private pendingSave: Promise<void> | null = null;
	private ciphertextForSave: string | null = null;
	
	isSavingEnabled = false;
	isLoadingFileInProgress = false;
	
	override allowNoFile = false;

	origFile:TFile | null; // used resync password cache when renaming the file

	constructor(leaf: WorkspaceLeaf, settings: IVaultEncryptPluginSettings) {
		super(leaf);
		this.pluginSettings = settings;
	}
	
	override getViewType(): string {
		return EncryptedMarkdownView.VIEW_TYPE;
	}

	override canAcceptExtension(extension: string): boolean {
		return ENCRYPTED_FILE_EXTENSIONS.includes( extension );
	}

	private t(): Translator {
		return createTranslator(this.pluginSettings.settingsLanguage);
	}

	protected override async onOpen(): Promise<void> {
		await super.onOpen();

		// add view actions
		this.addAction(
			'key-round',
			'Change password',
			() => this.changePassword(),
		)

		this.addAction(
			'lock',
			'Lock & Close',
			() => this.lockAndClose(),
		)
	}

	override async onLoadFile(file: TFile): Promise<void> {
		this.setViewBusy( true );
		try{

			this.isSavingEnabled = false;
			this.passwordAndHint = null;
			this.encryptedData = null;
			this.savedText = '';
			super.setViewData('', true);

			if (!this.app.workspace.layoutReady ){
				this.leaf.detach();
				return;
			};

			const fileContents = await this.app.vault.read( file );
			this.encryptedData = JsonFileEncoding.tryDecode(fileContents);
			if ( !this.encryptedData || !FileDataHelper.isSupported(this.encryptedData) ){
				new Notice('Unsupported encrypted file format.');
				this.leaf.detach();
				return;
			}

			const rememberedPasswordAndHint: PasswordAndHint = {
				...await SessionPasswordService.peekByFile( file ),
				hint: this.encryptedData.hint,
			};

			// try to decrypt the file content
			let decryptedText: string|null = null;
			let nextPasswordPromptDefault: PasswordAndHint = { password: '', hint: this.encryptedData.hint };
			let nextPasswordPromptUsesRememberedPassword = false;
			let passwordCameFromCache = false;

			if (
				rememberedPasswordAndHint.password.length > 0
				&& !this.pluginSettings.confirmRememberedPasswordBeforeOpen
			) {
				this.passwordAndHint = rememberedPasswordAndHint;
				decryptedText = await FileDataHelper.decrypt( this.encryptedData, this.passwordAndHint.password );
				passwordCameFromCache = decryptedText != null;
			}

			if (
				rememberedPasswordAndHint.password.length > 0
				&& this.pluginSettings.confirmRememberedPasswordBeforeOpen
			) {
				nextPasswordPromptDefault = rememberedPasswordAndHint;
				nextPasswordPromptUsesRememberedPassword = true;
			}

			while( decryptedText == null ){
				const promptUsesRememberedPassword = nextPasswordPromptUsesRememberedPassword;
				const t = this.t();
				// prompt for password
				const passwordModal = new PluginPasswordModal(
					this.app,
					t('modal.title.decryptingFile', { file: file.basename }),
					false,
					false,
					nextPasswordPromptDefault,
					t
				);
				let rememberedPasswordExpiryWatcher: number | null = null;
				try {
					if ( promptUsesRememberedPassword ){
						rememberedPasswordExpiryWatcher = window.setInterval( () => {
							if ( !SessionPasswordService.hasUnexpiredByFile( file ) ){
								new Notice('Remembered password expired. Password dialog closed.');
								passwordModal.close();
							}
						}, 1000 );
					}
					this.passwordAndHint = await passwordModal.open2Async();
				} finally {
					if ( rememberedPasswordExpiryWatcher != null ){
						window.clearInterval( rememberedPasswordExpiryWatcher );
					}
				}
				nextPasswordPromptDefault = { password: '', hint: this.encryptedData.hint };
				nextPasswordPromptUsesRememberedPassword = false;

				if ( this.passwordAndHint == null ) {
					// user cancelled
					this.leaf.detach();
					return;
				}

				if (
					promptUsesRememberedPassword
					&& !SessionPasswordService.hasUnexpiredByFile( file )
				) {
					this.passwordAndHint = null;
					new Notice('Remembered password expired. Password dialog closed.');
					this.leaf.detach();
					return;
				}

				decryptedText = await FileDataHelper.decrypt( this.encryptedData, this.passwordAndHint.password );
				if ( decryptedText == null ) {
					new Notice('Decryption failed');
				}else{
					passwordCameFromCache = (
						promptUsesRememberedPassword
						&& this.passwordAndHint.password == rememberedPasswordAndHint.password
					);
				}
			}

			if ( decryptedText == null ) {
				this.leaf.detach();
				return;
			}

			if ( this.passwordAndHint != null ) {
				if ( !passwordCameFromCache || !SessionPasswordService.touchByFile( file ) ){
					SessionPasswordService.putByFile( this.passwordAndHint, file );
				}
			}

			this.savedText = decryptedText;
			super.setViewData(decryptedText, false);
			
			
			this.isLoadingFileInProgress = true;
			try{
				this.origFile = file;
				await super.onLoadFile(file);
				this.isSavingEnabled = true;
			}finally{
				this.isLoadingFileInProgress = false;
			}

		}finally{
			this.setViewBusy( false );
		}

	}

	private setViewBusy( busy: boolean ) {
		if ( busy ) {
			this.contentEl.style.cursor = 'wait';
		} else {
			this.contentEl.style.cursor = 'auto';
		}
	}

	public async detachSafely(){
		await this.save();
		this.isSavingEnabled = false;
		this.leaf.detach();
	}

	override async onUnloadFile(file: TFile): Promise<void> {
		
		if ( this.passwordAndHint == null || this.encryptedData == null ) {
			return;
		}
		
		await super.onUnloadFile(file);
	}    
	
	override async onRename(file: TFile): Promise<void> {
		if (this.origFile){
			SessionPasswordService.clearForFile( this.origFile );
		}    

		if (this.passwordAndHint!=null){
			SessionPasswordService.putByFile( this.passwordAndHint, file );
		}    
		await super.onRename(file);    
	}    


	override getViewData(): string {
		return this.ciphertextForSave ?? super.getViewData();
	}

	override setViewData(data: string, clear: boolean): void {
		if (!this.file || this.isLoadingFileInProgress) {
			return;
		}

		// TextFileView sets its data field before delivering a vault update.
		// Editor updates (including JSON notes) already contain plaintext.
		if (data !== this.data) {
			super.setViewData(data, clear);
			return;
		}

		const fileData = JsonFileEncoding.tryDecode(data);
		if (!fileData || !FileDataHelper.isSupported(fileData) || !this.passwordAndHint) {
			this.isSavingEnabled = false;
			new Notice('Unsupported encrypted file format.');
			this.leaf.detach();
			return;
		}

		const file = this.file;
		void FileDataHelper.decrypt(fileData, this.passwordAndHint.password).then(text => {
			if (file !== this.file || this.data !== data) {
				return;
			}
			if (text === null) {
				this.isSavingEnabled = false;
				new Notice('Decryption failed');
				this.leaf.detach();
				return;
			}

			this.savedText = text;
			this.encryptedData = fileData;
			super.setViewData(text, clear);
		});
	}

	override async setState(state: any, result: ViewStateResult): Promise<void> {
		await this.save();
		const previousFile = this.file;
		const wasEnabled = this.isSavingEnabled;
		this.isSavingEnabled = false;
		try {
			await super.setState(state, result);
			super.setViewData(this.savedText, false);
		} finally {
			if (wasEnabled && previousFile === this.file) this.isSavingEnabled = true;
		}
	}

	override async save(clear = false): Promise<void> {
		await this.saveChanges();
		if (clear && this.isSavingEnabled) {
			this.isSavingEnabled = false;
			this.clear();
		}
	}

	private async saveChanges(newPassword?: PasswordAndHint): Promise<void> {
		while (this.pendingSave) {
			await this.pendingSave;
		}

		const credentials = newPassword ?? this.passwordAndHint;
		if (!this.isSavingEnabled || !this.file || !credentials || !this.canAcceptExtension(this.file.extension)) {
			if (newPassword) {
				throw new Error('Encrypted note is no longer open');
			}
			return;
		}

		this.setViewBusy(true);
		this.pendingSave = this.persistChanges(this.file, credentials, newPassword !== undefined);
		try {
			await this.pendingSave;
		} finally {
			this.pendingSave = null;
			this.setViewBusy(false);
		}
	}

	private async persistChanges(file: TFile, credentials: PasswordAndHint, changePassword: boolean): Promise<void> {
		let text = super.getViewData();
		while (changePassword || text !== this.savedText) {
			const encrypted = await FileDataHelper.encrypt(credentials.password, credentials.hint, text);
			this.ciphertextForSave = JsonFileEncoding.encode(encrypted);
			try {
				await super.save(false);
			} finally {
				this.ciphertextForSave = null;
			}

			this.savedText = text;
			this.encryptedData = encrypted;
			if (changePassword) {
				this.passwordAndHint = credentials;
				SessionPasswordService.putByFile(credentials, file);
				changePassword = false;
			}
			text = super.getViewData();
		}
	}

	async lockAndClose() {
		await this.detachSafely();
		if ( this.file != null ){
			SessionPasswordService.clearForFile( this.file );
		}
	}

	async changePassword(): Promise<void> {
		if (this.file == null){
			DevConsole.info('Unable to change password beacuse there is no file loaded in the view yet');
			return;
		}

		// fetch password
		const t = this.t();
		const pwm = new PluginPasswordModal(
			this.app,
			t('modal.title.changePasswordForFile', { file: this.file.basename }),
			true,
			this.pluginSettings.confirmPassword,
			await SessionPasswordService.peekByFile( this.file ),
			t
		);
			
		try{
			const newPwh = await pwm.openAsync();

			await this.saveChanges(newPwh);

			new Notice( 'Password changed' );
		}catch(error){
			new Notice( 'Password wasn\'t changed' );
		}
	}


}
