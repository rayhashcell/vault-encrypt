import { App, Notice, TFile, TextFileView, moment, normalizePath } from "obsidian";
import { FileDataHelper, JsonFileEncoding } from "../../services/FileDataHelper.ts";
import { SessionPasswordService } from "../../services/SessionPasswordService.ts";
import { ENCRYPTED_FILE_EXTENSIONS } from "../../services/Constants.ts";
import { EncryptedMarkdownView } from "../feature-whole-note-encrypt/EncryptedMarkdownView.ts";
import { Translator } from "../../i18n.ts";

export type PasswordRotationProgressPhase = 'save-open-views' | 'precheck' | 'backup' | 'write' | 'rollback' | 'done';

export interface PasswordRotationCandidate {
	file: TFile;
	folderPath: string;
	selected: boolean;
}

export interface PasswordRotationProgress {
	phase: PasswordRotationProgressPhase;
	completed: number;
	total: number;
	currentPath: string;
	message: string;
}

export interface PasswordRotationIssue {
	path: string;
	stage: PasswordRotationProgressPhase;
	message: string;
	backupPath?: string;
}

export interface PasswordRotationSuccess {
	path: string;
	backupPath: string;
}

export interface PasswordRotationRollback {
	path: string;
	backupPath: string;
	success: boolean;
	message: string;
}

export interface PasswordRotationResult {
	backupRoot?: string;
	successes: PasswordRotationSuccess[];
	failures: PasswordRotationIssue[];
	rollbacks: PasswordRotationRollback[];
	wasPrecheckBlocked: boolean;
}

export interface PasswordRotationCredentials {
	oldPassword: string;
	newPassword: string;
	hint: string;
}

interface RotationPlanItem {
	candidate: PasswordRotationCandidate;
	originalContent: string;
	nextContent: string;
	backupPath: string;
}

export class PasswordRotationService {
	public static readonly BACKUP_ROOT = 'AA Vault Encrypt Backups/Password Rotation';

	private app: App;
	private t: Translator;

	constructor(app: App, t: Translator) {
		this.app = app;
		this.t = t;
	}

	public scanCandidates(): PasswordRotationCandidate[] {
		return this.app.vault.getFiles()
			.filter(file => ENCRYPTED_FILE_EXTENSIONS.includes(file.extension) && !this.isBackupPath(file.path))
			.map(file => ({
				file,
				folderPath: this.getFolderPath(file),
				selected: false,
			}))
			.sort((a, b) => a.file.path.localeCompare(b.file.path));
	}

	public async execute(
		candidates: PasswordRotationCandidate[],
		credentials: PasswordRotationCredentials,
		onProgress: (progress: PasswordRotationProgress) => void
	): Promise<PasswordRotationResult> {
		const result: PasswordRotationResult = {
			successes: [],
			failures: [],
			rollbacks: [],
			wasPrecheckBlocked: false,
		};

		onProgress(this.buildProgress(
			'save-open-views',
			0,
			candidates.length,
			'',
			this.t('passwordRotation.progress.savingViews')
		));
		await this.saveOpenSelectedViews(candidates);

		const plan = await this.precheck(candidates, credentials, onProgress, result);
		if ( result.failures.length > 0 ){
			result.wasPrecheckBlocked = true;
			onProgress(this.buildProgress(
				'done',
				0,
				candidates.length,
				'',
				this.t('passwordRotation.progress.precheckFailed')
			));
			return result;
		}

		const backupRoot = await this.buildBackupRoot();
		result.backupRoot = backupRoot;

		try {
			await this.writeBackups(plan, backupRoot, onProgress);
		} catch (error) {
			result.failures.push({
				path: backupRoot,
				stage: 'backup',
				message: this.t('passwordRotation.issue.backupFailed', {
					reason: this.getErrorMessage(error),
				}),
			});
			onProgress(this.buildProgress(
				'done',
				0,
				candidates.length,
				'',
				this.t('passwordRotation.progress.backupFailed')
			));
			return result;
		}

		await this.writeRotatedFiles(plan, credentials, onProgress, result);

		onProgress(this.buildProgress(
			'done',
			result.successes.length,
			candidates.length,
			'',
			this.t('passwordRotation.progress.done')
		));

		return result;
	}

	/**
	 * Permanently deletes one run's backup folder, bypassing the trash so old
	 * ciphertext does not linger there, then prunes now-empty backup parents.
	 */
	public async deleteBackupRoot(backupRoot: string): Promise<void> {
		const normalizedRoot = normalizePath(backupRoot);
		if ( !this.isBackupPath(normalizedRoot) ){
			throw new Error(`Refusing to delete a folder outside ${PasswordRotationService.BACKUP_ROOT}`);
		}

		const adapter = this.app.vault.adapter;
		if ( await adapter.exists(normalizedRoot, true) ){
			await adapter.rmdir(normalizedRoot, true);
		}

		let parentPath = this.getParentPath(normalizedRoot);
		while ( parentPath.length > 0 ){
			if ( !(await adapter.exists(parentPath, true)) ){
				break;
			}
			const listing = await adapter.list(parentPath);
			if ( listing.files.length > 0 || listing.folders.length > 0 ){
				break;
			}
			await adapter.rmdir(parentPath, false);
			parentPath = this.getParentPath(parentPath);
		}
	}

	private async precheck(
		candidates: PasswordRotationCandidate[],
		credentials: PasswordRotationCredentials,
		onProgress: (progress: PasswordRotationProgress) => void,
		result: PasswordRotationResult
	): Promise<RotationPlanItem[]> {
		const plan: RotationPlanItem[] = [];

		for (let idx = 0; idx < candidates.length; idx++) {
			const candidate = candidates[idx];
			onProgress(this.buildProgress(
				'precheck',
				idx,
				candidates.length,
				candidate.file.path,
				this.t('passwordRotation.progress.prechecking', {
					path: candidate.file.path,
				})
			));

			try {
				const originalContent = await this.app.vault.read(candidate.file);
				const nextContent = await this.rotateWholeNoteContent(originalContent, credentials);

				if ( nextContent == null ){
					result.failures.push({
						path: candidate.file.path,
						stage: 'precheck',
						message: this.t('passwordRotation.issue.decryptFailed'),
					});
					continue;
				}

				plan.push({
					candidate,
					originalContent,
					nextContent,
					backupPath: '',
				});
			} catch (error) {
				result.failures.push({
					path: candidate.file.path,
					stage: 'precheck',
					message: this.getErrorMessage(error),
				});
			}

			await this.yieldToUi();
		}

		return plan;
	}

	private async writeBackups(
		plan: RotationPlanItem[],
		backupRoot: string,
		onProgress: (progress: PasswordRotationProgress) => void
	): Promise<void> {
		await this.ensureFolder(backupRoot);

		for (let idx = 0; idx < plan.length; idx++) {
			const item = plan[idx];
			const backupPath = normalizePath(`${backupRoot}/${item.candidate.file.path}`);
			item.backupPath = backupPath;

			onProgress(this.buildProgress(
				'backup',
				idx,
				plan.length,
				item.candidate.file.path,
				this.t('passwordRotation.progress.backingUp', {
					path: item.candidate.file.path,
				})
			));

			await this.ensureFolder(this.getParentPath(backupPath));
			await this.app.vault.adapter.write(backupPath, item.originalContent);
			await this.yieldToUi();
		}
	}

	private async writeRotatedFiles(
		plan: RotationPlanItem[],
		credentials: PasswordRotationCredentials,
		onProgress: (progress: PasswordRotationProgress) => void,
		result: PasswordRotationResult
	): Promise<void> {
		const modifiedItems: RotationPlanItem[] = [];

		for (let idx = 0; idx < plan.length; idx++) {
			const item = plan[idx];

			onProgress(this.buildProgress(
				'write',
				idx,
				plan.length,
				item.candidate.file.path,
				this.t('passwordRotation.progress.writing', {
					path: item.candidate.file.path,
				})
			));

			try {
				const currentContent = await this.app.vault.read(item.candidate.file);
				if ( currentContent !== item.originalContent ){
					result.failures.push({
						path: item.candidate.file.path,
						stage: 'write',
						message: this.t('passwordRotation.issue.changedAfterPrecheck'),
						backupPath: item.backupPath,
					});
					continue;
				}

				await this.app.vault.modify(item.candidate.file, item.nextContent);
				modifiedItems.push(item);
				result.successes.push({
					path: item.candidate.file.path,
					backupPath: item.backupPath,
				});
			} catch (error) {
				result.failures.push({
					path: item.candidate.file.path,
					stage: 'write',
					message: this.t('passwordRotation.issue.writeFailed', {
						reason: this.getErrorMessage(error),
					}),
					backupPath: item.backupPath,
				});
				await this.rollback(modifiedItems, onProgress, result);
				result.successes = [];
				return;
			}

			await this.yieldToUi();
		}

		if ( result.successes.length > 0 ){
			try {
				await this.refreshSessionPasswords(result.successes, plan, credentials);
			} catch (error) {
				result.failures.push({
					path: this.t('passwordRotation.title'),
					stage: 'done',
					message: this.t('passwordRotation.issue.cacheRefreshFailed', {
						reason: this.getErrorMessage(error),
					}),
				});
			}
		}
	}

	private async rollback(
		modifiedItems: RotationPlanItem[],
		onProgress: (progress: PasswordRotationProgress) => void,
		result: PasswordRotationResult
	): Promise<void> {
		for (let idx = 0; idx < modifiedItems.length; idx++) {
			const item = modifiedItems[idx];
			onProgress(this.buildProgress(
				'rollback',
				idx,
				modifiedItems.length,
				item.candidate.file.path,
				this.t('passwordRotation.progress.rollingBack', {
					path: item.candidate.file.path,
				})
			));

			try {
				await this.app.vault.modify(item.candidate.file, item.originalContent);
				result.rollbacks.push({
					path: item.candidate.file.path,
					backupPath: item.backupPath,
					success: true,
					message: this.t('passwordRotation.issue.rollbackSucceeded'),
				});
			} catch (error) {
				result.rollbacks.push({
					path: item.candidate.file.path,
					backupPath: item.backupPath,
					success: false,
					message: this.t('passwordRotation.issue.rollbackFailed', {
						reason: this.getErrorMessage(error),
					}),
				});
			}

			await this.yieldToUi();
		}
	}

	private async rotateWholeNoteContent(
		content: string,
		credentials: PasswordRotationCredentials
	): Promise<string | null> {
		let fileData;
		try {
			fileData = JsonFileEncoding.decode(content);
		} catch (_error) {
			throw new Error(this.t('passwordRotation.issue.invalidEncryptedFile'));
		}

		if ( !FileDataHelper.isSupported(fileData) ){
			throw new Error(this.t('passwordRotation.issue.unsupportedFormat'));
		}

		let decryptedText = await FileDataHelper.decrypt(fileData, credentials.oldPassword);
		if ( decryptedText == null ){
			return null;
		}

		const nextFileData = await FileDataHelper.encrypt(
			credentials.newPassword,
			credentials.hint,
			decryptedText
		);
		decryptedText = '';
		return JsonFileEncoding.encode(nextFileData);
	}

	private async saveOpenSelectedViews(candidates: PasswordRotationCandidate[]): Promise<void> {
		const selectedPaths = new Set(candidates.map(candidate => candidate.file.path));
		const savePromises: Promise<void>[] = [];

		this.app.workspace.iterateAllLeaves(leaf => {
			const view = leaf.view;
			if ( !(view instanceof TextFileView) || view.file == null ){
				return;
			}
			if ( !selectedPaths.has(view.file.path) ){
				return;
			}
			if ( view instanceof EncryptedMarkdownView ){
				savePromises.push(view.detachSafely());
				return;
			}
			savePromises.push(view.save());
		});

		await Promise.all(savePromises);
	}

	private async refreshSessionPasswords(
		successes: PasswordRotationSuccess[],
		plan: RotationPlanItem[],
		credentials: PasswordRotationCredentials
	): Promise<void> {
		const successPaths = new Set(successes.map(success => success.path));
		await this.lockAndCloseOpenEncryptedViews();
		SessionPasswordService.clear();
		for ( const item of plan ) {
			if ( !successPaths.has(item.candidate.file.path) ){
				continue;
			}
			const passwordAndHint = {
				password: credentials.newPassword,
				hint: credentials.hint,
			};
			SessionPasswordService.putByFile(passwordAndHint, item.candidate.file);
		}
		new Notice(this.t('passwordRotation.notice.cacheRefreshed'));
	}

	private async lockAndCloseOpenEncryptedViews(): Promise<void> {
		const detachPromises: Promise<void>[] = [];
		for ( const leaf of this.app.workspace.getLeavesOfType(EncryptedMarkdownView.VIEW_TYPE) ) {
			const view = leaf.view;
			if ( view instanceof EncryptedMarkdownView ){
				detachPromises.push(view.detachSafely());
			}
		}
		await Promise.all(detachPromises);
	}

	private async buildBackupRoot(): Promise<string> {
		const base = normalizePath(`${PasswordRotationService.BACKUP_ROOT}/${moment().format('YYYY-MM-DD-HHmmss')}`);
		let candidate = base;
		let suffix = 2;
		while ( await this.app.vault.adapter.exists(candidate, true) ) {
			candidate = `${base}-${suffix}`;
			suffix++;
		}
		return candidate;
	}

	private async ensureFolder(folderPath: string): Promise<void> {
		const normalizedFolderPath = normalizePath(folderPath);
		if ( normalizedFolderPath.length == 0 || normalizedFolderPath === '/' ){
			return;
		}

		const parts = normalizedFolderPath.split('/').filter(part => part.length > 0);
		let currentPath = '';
		for ( const part of parts ) {
			currentPath = normalizePath(currentPath.length == 0 ? part : `${currentPath}/${part}`);
			if ( await this.app.vault.adapter.exists(currentPath, true) ){
				continue;
			}
			await this.app.vault.createFolder(currentPath);
		}
	}

	private getFolderPath(file: TFile): string {
		const slashIndex = file.path.lastIndexOf('/');
		if ( slashIndex < 0 ){
			return '/';
		}
		return file.path.slice(0, slashIndex) || '/';
	}

	private getParentPath(path: string): string {
		const slashIndex = path.lastIndexOf('/');
		if ( slashIndex < 0 ){
			return '';
		}
		return path.slice(0, slashIndex);
	}

	private isBackupPath(path: string): boolean {
		return normalizePath(path).startsWith(`${PasswordRotationService.BACKUP_ROOT}/`);
	}

	private buildProgress(
		phase: PasswordRotationProgressPhase,
		completed: number,
		total: number,
		currentPath: string,
		message: string
	): PasswordRotationProgress {
		return {
			phase,
			completed,
			total,
			currentPath,
			message,
		};
	}

	private getErrorMessage(error: unknown): string {
		if ( error instanceof Error ){
			return error.message;
		}
		return `${error}`;
	}

	private async yieldToUi(): Promise<void> {
		await new Promise<void>(resolve => window.setTimeout(resolve, 0));
	}
}
