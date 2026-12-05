const assert = require('node:assert/strict');
const test = require('node:test');
const { createDecipheriv, pbkdf2Sync } = require('node:crypto');
const path = require('node:path');
const esbuild = require('esbuild');

class TextFileView {}
class MarkdownView extends TextFileView {
    getViewData() { return this.editorText; }
    setViewData(text) { this.editorText = text; }
    async save() { await this.write(this.getViewData()); }
}

// Obsidian adds Array.prototype.contains at runtime.
Array.prototype.contains ??= function (item) { return this.includes(item); };

const notices = [];
const obsidian = {
    TextFileView, MarkdownView, Modal: class {},
    Notice: class { constructor(message) { notices.push(message); } },
    normalizePath: value => value.replace(/^\/+/, ''),
};

// Obsidian supplies these classes at runtime. Bundle the actual plugin code and
// substitute only the host boundary used by the tests.
const bundle = esbuild.buildSync({
    stdin: {
        resolveDir: path.join(__dirname, '../src'),
        contents: [
            "export { EncryptedMarkdownView } from './features/feature-whole-note-encrypt/EncryptedMarkdownView.ts';",
            "export { default as WholeNote } from './features/feature-whole-note-encrypt/FeatureWholeNoteEncrypt.ts';",
            "export { default as PasswordModal } from './PluginPasswordModal.ts';",
            "export { default as ConvertNote } from './features/feature-convert-note/FeatureConvertNote.ts';",
            "export { SessionPasswordService } from './services/SessionPasswordService.ts';",
        ].join('\n'),
    },
    bundle: true, write: false, format: 'cjs', platform: 'node', external: ['obsidian'],
});
const plugin = { exports: {} };
new Function('module', 'require', bundle.outputFiles[0].text)(plugin, id => {
    assert.equal(id, 'obsidian');
    return obsidian;
});
const { EncryptedMarkdownView, WholeNote, PasswordModal, ConvertNote, SessionPasswordService } = plugin.exports;
const credentials = { password: 'fixture password', hint: '' };

function readNote(data, password = credentials.password) {
    const { encodedData, version } = JSON.parse(data);
    assert.equal(version, '2.0');
    const bytes = Buffer.from(encodedData, 'base64');
    const key = pbkdf2Sync(password, bytes.subarray(16, 32), 210000, 32, 'sha512');
    const cipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 16));
    cipher.setAuthTag(bytes.subarray(-16));
    return Buffer.concat([cipher.update(bytes.subarray(32, -16)), cipher.final()]).toString('utf8');
}

function editing(text) {
    const view = new EncryptedMarkdownView({}, {});
    view.file = { path: 'note.cenc', extension: 'cenc', basename: 'note' };
    view.contentEl = { style: {} };
    view.leaf = { detach() { view.closed = true; } };
    view.passwordAndHint = credentials;
    view.isSavingEnabled = true;
    view.setViewData(text, false);
    view.write = async data => { view.persisted = data; };
    return view;
}

test('encrypted creation publishes only complete ciphertext and the same path can be retried', async t => {
    t.mock.method(PasswordModal.prototype, 'openAsync', async () => credentials);
    const files = new Map();
    let writeMode = 'empty';
    const vault = {
        adapter: {
            exists: async path => files.has(path),
            remove: async path => files.delete(path),
        },
        async create(path, data) {
            assert.ok(path.startsWith('Work/'));
            assert.ok(!path.endsWith('.cenc'));
            files.set(path, writeMode === 'empty' ? '' : data);
            if (writeMode === 'error') throw Error('storage write failed');
            return { path };
        },
        read: async file => files.get(file.path),
        async rename(file, path) {
            if (files.has(path)) throw Error('already exists');
            files.set(path, files.get(file.path));
            files.delete(file.path);
            file.path = path;
        },
    };
    const feature = new WholeNote();
    feature.plugin = { app: { vault } };
    feature.settings = { settingsLanguage: 'en' };
    const path = 'Work/note.cenc';
    await assert.rejects(feature.createEncryptedNote(path), /fully written/);
    assert.equal(files.size, 0);

    writeMode = 'error';
    await assert.rejects(feature.createEncryptedNote(path), /storage write failed/);
    assert.equal(files.size, 0);

    writeMode = 'complete';
    assert.equal((await feature.createEncryptedNote(path)).path, path);
    const ciphertext = files.get(path);
    assert.equal(readNote(ciphertext), '');
    await assert.rejects(feature.createEncryptedNote(path), /already exists/);
    assert.deepEqual([...files], [[path, ciphertext]]);
});

test('JSON objects and JSON primitives survive save and close', async () => {
    const view = editing('{"answer":42}');
    await view.save();
    assert.equal(readNote(view.persisted), '{"answer":42}');
    view.setViewData('true', false);
    await view.detachSafely();
    assert.equal(readNote(view.persisted), 'true');
    assert.equal(view.closed, true);
});

test('a rejected write leaves the view open and the same edit can be retried', async () => {
    const view = editing('edited');
    const write = view.write;
    view.write = async () => { throw Error('disk full'); };
    await assert.rejects(view.detachSafely(), /disk full/);
    assert.ok(!view.closed);

    view.write = write;
    await view.detachSafely();
    assert.equal(readNote(view.persisted), 'edited');
});

test('lock waits for the in-flight write and flushes a newer edit', async () => {
    const view = editing('first draft');
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    const snapshots = [];
    view.write = async data => {
        await gate;
        snapshots.push(data);
    };

    const first = view.save();
    view.setViewData('final edit', false);
    const closing = view.detachSafely();
    assert.ok(!view.closed);
    release();
    await Promise.all([first, closing]);
    assert.deepEqual(snapshots.map(data => readNote(data)), ['first draft', 'final edit']);
    assert.equal(view.closed, true);
});

function conversionFixture() {
    const file = { path: 'note.md', basename: 'note', extension: 'md', parent: { path: '/' } };
    const files = new Map([[file.path, 'disk version']]);
    const editor = new TextFileView();
    editor.file = file;
    editor.save = async () => files.set(file.path, 'latest editor version');
    const leaf = { view: editor, setViewState: async () => {}, detach() {} };
    const workspace = {
        iterateAllLeaves: callback => callback(leaf),
        getLeaf: () => ({ openFile: async () => {} }),
    };
    const vault = {
        getAbstractFileByPath: p => files.has(p),
        read: async f => files.get(f.path),
        process: async (f, transform) => files.set(f.path, transform(files.get(f.path))),
        modify: async (f, content) => files.set(f.path, content),
    };
    const fileManager = {
        async renameFile(f, target) {
            assert.ok(!files.has(target));
            files.set(target, files.get(f.path));
            files.delete(f.path);
            f.path = target;
            f.extension = path.extname(target).slice(1);
        },
    };
    SessionPasswordService.putByFile(credentials, file);
    const feature = new ConvertNote();
    feature.plugin = { app: { vault, fileManager, workspace } };
    return { feature, file, files, fileManager, vault, workspace };
}

test('conversion flushes the editor before encrypting and preserves the source on failure', async () => {
    const { feature, file, files, fileManager, vault, workspace } = conversionFixture();
    const rename = fileManager.renameFile;
    fileManager.renameFile = async () => { throw Error('rename failed'); };
    await feature.convertNote(file);
    assert.match(notices.at(-1), /rename failed/);
    assert.deepEqual([...files], [['note.md', 'latest editor version']]);

    fileManager.renameFile = rename;
    await feature.convertNote(file);
    const ciphertext = files.get('note.cenc');
    assert.equal(readNote(ciphertext), 'latest editor version');
    assert.ok(!files.has('note.md'));

    workspace.iterateAllLeaves = () => {};
    vault.process = async () => { throw Error('write failed'); };
    await feature.convertNote(file);
    assert.match(notices.at(-1), /write failed/);
    assert.deepEqual([...files], [['note.cenc', ciphertext]]);
});

test('conversion restores the original contents after a partial storage write', async () => {
    const { feature, file, files, vault } = conversionFixture();
    vault.process = async (f, transform) => {
        const next = transform(files.get(f.path));
        files.set(f.path, next.slice(0, 8));
        throw Error('short write');
    };
    await feature.convertNote(file);
    assert.match(notices.at(-1), /short write/);
    assert.deepEqual([...files], [['note.md', 'latest editor version']]);
});

test('a File-scope remembered password follows a renamed file', async t => {
    SessionPasswordService.setLevel('filename');
    t.after(() => SessionPasswordService.setLevel('vault'));
    const file = { path: 'old/note.cenc', basename: 'note', extension: 'cenc', parent: { path: 'old' } };
    SessionPasswordService.putByFile(credentials, file);

    // Obsidian renames the TFile in place and reports the previous path.
    Object.assign(file, { path: 'new/renamed.cenc', basename: 'renamed', parent: { path: 'new' } });
    SessionPasswordService.moveForRenamedFile(file, 'old/note.cenc');

    assert.deepEqual(await SessionPasswordService.peekByFile(file), credentials);
    assert.equal((await SessionPasswordService.peekByPathAsync('old/note.cenc')).password, '');
});

test('lock and close forgets the password even though detaching clears the file', async () => {
    const view = editing('secret');
    const file = view.file;
    SessionPasswordService.putByFile(credentials, file);
    view.leaf.detach = () => { view.closed = true; view.file = null; };

    await view.lockAndClose();
    assert.equal(view.closed, true);
    assert.equal((await SessionPasswordService.peekByFile(file)).password, '');
});
