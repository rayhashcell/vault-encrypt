const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { createCipheriv, pbkdf2Sync, randomBytes } = require('node:crypto');

function fixture(text) {
    const iv = randomBytes(16);
    const salt = randomBytes(16);
    const key = pbkdf2Sync('test-password', salt, 210000, 32, 'sha512');
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    const encodedData = Buffer.concat([iv, salt, cipher.update(text), cipher.final(), cipher.getAuthTag()]).toString('base64');
    return JSON.stringify({ version: '2.0', hint: '', encodedData });
}

test('CLI reports per-file failures, continues recovery and preserves existing output', t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-encrypt-cli-'));
    t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
    const output = path.join(dir, 'recovered');
    fs.mkdirSync(output);
    fs.writeFileSync(path.join(dir, 'empty.cenc'), '');
    fs.writeFileSync(path.join(dir, 'invalid.cenc'), '{');
    fs.writeFileSync(path.join(dir, 'kept.cenc'), fixture('old ciphertext'));
    fs.writeFileSync(path.join(output, 'kept.md'), 'existing document');
    fs.writeFileSync(path.join(dir, 'recover.cenc'), fixture(''));
    const cli = path.join(__dirname, '../tools/mdenc.mjs');
    const run = (...args) => spawnSync(process.execPath, [cli, ...args], { cwd: dir, encoding: 'utf8' });

    const check = run('test', '-p', 'test-password');
    assert.equal(check.status, 1);
    assert.match(check.stdout, /PASSED.*recover\.cenc/);
    assert.match(check.stderr, /FAILED.*empty\.cenc/);

    const result = run('decrypt', '-p', 'test-password', '-o', output);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Output already exists/);
    assert.deepEqual(fs.readdirSync(output).sort(), ['kept.md', 'recover.md']);
    assert.equal(fs.readFileSync(path.join(output, 'kept.md'), 'utf8'), 'existing document');
    assert.equal(fs.readFileSync(path.join(output, 'recover.md'), 'utf8'), '');

    for (const name of ['empty.cenc', 'invalid.cenc', 'kept.cenc']) fs.unlinkSync(path.join(dir, name));
    assert.equal(run('test', '-p', 'incorrect').status, 1);
    assert.equal(run('test', '-p', 'test-password').status, 0);
    assert.equal(run('decrypt', '-p', 'incorrect', '-o', dir).status, 1);
    assert.ok(!fs.existsSync(path.join(dir, 'recover.md')));
    assert.equal(run('decrypt', '-p', 'test-password', '-o', dir).status, 0);
});
