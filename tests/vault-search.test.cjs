const assert = require('node:assert/strict');
const test = require('node:test');
const { join } = require('node:path');
const { buildSync } = require('esbuild');

class TFile {}
class TFolder {
    constructor(path) { this.path = path; }
    isRoot() { return this.path === '/'; }
}

const bundle = buildSync({
    entryPoints: [join(__dirname, '../src/features/vault-search/searchVault.ts')],
    bundle: true, write: false, format: 'cjs', platform: 'node', external: ['obsidian'],
});
const mod = { exports: {} };
new Function('module', 'require', bundle.outputFiles[0].text)(mod, id => {
    assert.equal(id, 'obsidian');
    return { TFile, TFolder };
});
const { searchVault, RESULT_LIMIT } = mod.exports;

function file(path) {
    const name = path.split('/').pop();
    return Object.assign(new TFile(), { path, name, basename: name.slice(0, name.lastIndexOf('.')), extension: name.split('.').pop() });
}

test('literal search ranks filenames before paths and text, and reads only text files', async () => {
    const files = ['notes.md', 'blank.txt', 'a[1]/item.png', 'older A[1].pdf', 'A[1].csv', 'locked.cenc', 'data.CSV'].map(file);
    const reads = [];
    const rows = [];
    const unreadable = await searchVault({
        getAllLoadedFiles: () => [...files, new TFolder('a[1]')],
        cachedRead: async f => {
            reads.push(f.path);
            if (f.extension === 'txt') throw new Error('removed');
            return 'unrelated\nA[1] inside\nnext';
        },
    }, 'a[1]', new AbortController().signal, hit => {
        rows.push([hit.target.path, hit.kind, hit.before, hit.match, hit.after]);
    });
    assert.deepEqual(rows, [
        ['A[1].csv', 'name', '', 'A[1]', '.csv'],
        ['older A[1].pdf', 'name', 'older ', 'A[1]', '.pdf'],
        ['a[1]', 'path', '', 'a[1]', ''],
        ['notes.md', 'content', '', 'A[1]', ' inside'],
        ['data.CSV', 'content', '', 'A[1]', ' inside'],
    ]);
    assert.deepEqual(reads, ['notes.md', 'blank.txt', 'data.CSV']);
    assert.equal(unreadable, 1);
});

test('folder paths include empty and distinct folders, never list children just for an ancestor match', async () => {
    const folders = ['/', 'Main/PD', 'Archive/PD', 'Main/PD/nested', 'Main/PD/PD', 'Empty/PD'].map(path => new TFolder(path));
    const files = ['Main/PD/one.md', 'Main/PD/two.png', 'Main/PD/nested/note.md'].map(file);
    const vault = {
        getAllLoadedFiles: () => [...folders, ...files],
        cachedRead: async f => f.name === 'one.md' ? 'PD in body' : '',
    };
    for (const [query, expected] of [
        ['pd', ['Main/PD', 'Archive/PD', 'Main/PD/PD', 'Empty/PD']],
        ['Main/pd', ['Main/PD']],
        ['PD/nest', ['Main/PD/nested']],
        ['Main/PD/', ['Main/PD']],
    ]) {
        const rows = [];
        await searchVault(vault, query, new AbortController().signal, r => rows.push(r));
        const paths = rows.filter(r => r.kind === 'path');
        assert.deepEqual(paths.map(r => r.target.path), expected);
        assert.ok(paths.every(r => r.target instanceof TFolder && r.match.toLowerCase() === query.toLowerCase()));
        if (query === 'pd') assert.deepEqual(rows.filter(r => r.kind === 'content').map(r => r.target.path), ['Main/PD/one.md']);
    }
});

test('a match spanning two chunks is found once and a long line has a bounded snippet', async () => {
    const rows = [];
    const text = 'x'.repeat(65535) + '边界' + 'y'.repeat(70000);
    await searchVault({ getAllLoadedFiles: () => [file('data.txt')], cachedRead: async () => text },
        '边界', new AbortController().signal, row => rows.push(row));
    assert.equal(rows.length, 1);
    const [hit] = rows;
    assert.equal(hit.match, '边界');
    assert.equal(hit.before[0], '…');
    assert.equal(hit.after.slice(-1), '…');
    assert.ok(hit.before.length + hit.after.length <= 80);
});

test('the preview keeps the entire literal match with its original casing on the matching line', async () => {
    const longMatch = 'Alchemy.'.repeat(20);
    const text = 'other line\r\n前缀 ' + longMatch + ' 后缀\r\nnext line';
    const rows = [];
    await searchVault({ getAllLoadedFiles: () => [file('data.csv')], cachedRead: async () => text },
        longMatch.toLowerCase(), new AbortController().signal, hit => rows.push(hit));
    assert.equal(rows.length, 1);
    assert.equal(rows[0].before, '前缀 ');
    assert.equal(rows[0].match, longMatch);
    assert.equal(rows[0].after, ' 后缀');
});

test('cancellation discards an in-flight read and does not start the next one', async () => {
    const abort = new AbortController();
    let reads = 0;
    let finish;
    let started;
    const firstRead = new Promise(resolve => { started = resolve; });
    const query = searchVault({
        getAllLoadedFiles: () => [file('one.md'), file('two.md')],
        cachedRead: () => { reads++; started(); return new Promise(resolve => { finish = resolve; }); },
    }, 'old', abort.signal, () => assert.fail('stale result'));
    await firstRead;
    abort.abort();
    finish('old');
    await query;
    assert.equal(reads, 1);
});

test('exact filenames survive the result limit and a full name list avoids content reads', async () => {
    const files = Array.from({ length: RESULT_LIMIT + 5 }, (_, i) => file('report-' + i + '.md'));
    files.push(file('report.cenc'));
    const rows = [];
    await searchVault({ getAllLoadedFiles: () => files, cachedRead: () => assert.fail('unexpected read') },
        'report', new AbortController().signal, hit => rows.push(hit.target.name));
    assert.equal(rows[0], 'report.cenc');
    assert.equal(rows.length, RESULT_LIMIT);
});
