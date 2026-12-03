import { TFile, TFolder, type Vault } from 'obsidian';

export interface SearchHit {
	target: TFile | TFolder;
	kind: 'name' | 'path' | 'content';
	before: string;
	match: string;
	after: string;
}

export const RESULT_LIMIT = 50;
const TEXT_EXTENSIONS = new Set(['md', 'csv', 'txt']);
const CHUNK_SIZE = 64 * 1024;
const TIME_SLICE_MS = 8;

// The caller supplies a non-empty, trimmed query. No list or search text is retained between queries.
export async function searchVault(
	vault: Vault,
	query: string,
	signal: AbortSignal,
	addHit: (hit: SearchHit) => void,
): Promise<number> {
	const literal = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'iu');
	// A folder matches only when the keyword reaches its own name, not just an ancestor.
	const folderLiteral = new RegExp(literal.source + '(?=[^/]*$)', 'iu');
	const exact: SearchHit[] = [];
	const names: SearchHit[] = [];
	const paths: SearchHit[] = [];
	const contentFiles: TFile[] = [];
	let deadline = performance.now() + TIME_SLICE_MS;

	async function yieldToInput(): Promise<void> {
		await new Promise<void>(resolve => setTimeout(resolve, 0));
		deadline = performance.now() + TIME_SLICE_MS;
	}

	for (const entry of vault.getAllLoadedFiles()) {
		if (performance.now() >= deadline) await yieldToInput();
		if (signal.aborted) return 0;

		if (entry instanceof TFolder) {
			if (entry.isRoot() || paths.length === RESULT_LIMIT) continue;
			const path = query.endsWith('/') ? entry.path + '/' : entry.path;
			const hit = folderLiteral.exec(path);
			if (hit) paths.push({
				target: entry, kind: 'path',
				before: path.slice(0, hit.index), match: hit[0], after: path.slice(hit.index + hit[0].length),
			});
			continue;
		}

		if (!(entry instanceof TFile)) continue;
		const hit = literal.exec(entry.name);
		if (!hit) {
			if (TEXT_EXTENSIONS.has(entry.extension.toLowerCase())) contentFiles.push(entry);
			continue;
		}

		const wholeName = hit.index === 0 && (hit[0].length === entry.name.length || hit[0].length === entry.basename.length);
		const bucket = wholeName ? exact : names;
		if (bucket.length < RESULT_LIMIT) bucket.push({
			target: entry, kind: 'name',
			before: entry.name.slice(0, hit.index), match: hit[0], after: entry.name.slice(hit.index + hit[0].length),
		});
	}

	const shown = exact.concat(names, paths).slice(0, RESULT_LIMIT);
	for (const hit of shown) addHit(hit);
	if (shown.length === RESULT_LIMIT) return 0;

	const step = Math.max(CHUNK_SIZE, query.length);
	let count = shown.length;
	let unreadable = 0;
	for (const file of contentFiles) {
		if (performance.now() >= deadline) await yieldToInput();
		if (signal.aborted) break;

		let text: string;
		try {
			text = await vault.cachedRead(file);
		} catch {
			unreadable++;
			continue;
		}

		// Overlap adjacent chunks so a match spanning a boundary is found once.
		for (let start = 0; start < text.length; start += step) {
			if (performance.now() >= deadline) await yieldToInput();
			if (signal.aborted) return unreadable;
			const hit = literal.exec(text.slice(start, start + step + query.length - 1));
			if (!hit) continue;

			const at = start + hit.index;
			const end = at + hit[0].length;
			let before = text.slice(Math.max(0, at - 18), at).split(/[\r\n]/).pop() ?? '';
			let after = text.slice(end, end + 56).split(/[\r\n]/, 1)[0];
			if (at > before.length && !/[\r\n]/.test(text[at - before.length - 1])) before = '…' + before;
			if (end + after.length < text.length && !/[\r\n]/.test(text[end + after.length])) after += '…';
			addHit({ target: file, kind: 'content', before, match: hit[0], after });
			count++;
			break;
		}
		if (count === RESULT_LIMIT) break;
	}
	return unreadable;
}
