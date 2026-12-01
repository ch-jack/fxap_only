'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { loadGrantsFile } = require('../src/local-grants');
const { loadGrantsSources } = require('../index');
const { FxapDecryptor } = require('../src/decryptor');
const { DEFAULT_KEY, FXAP_HEADER } = require('../src/constants');
const { chacha20 } = require('../src/crypto');

const GRANT = 'ab'.repeat(32);
const CLOCK = 'cd'.repeat(48);
const OTHER_GRANT = '12'.repeat(32);
const OTHER_CLOCK = '34'.repeat(48);

function makeToken(payload) {
    return [
        Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url'),
        Buffer.from(JSON.stringify(payload)).toString('base64url'),
        Buffer.from('synthetic-signature').toString('base64url'),
    ].join('.');
}

function createFixture(context, payload) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fxap-grants-file-'));
    context.after(() => fs.rmSync(root, { force: true, recursive: true }));
    const filePath = path.join(root, 'Grants.txt');
    fs.writeFileSync(filePath, makeToken(payload));
    const localGrantsFile = path.join(root, 'grants.json');
    fs.writeFileSync(localGrantsFile, JSON.stringify({ grants: {}, grants_clk: {} }));
    const logs = [];
    return {
        filePath,
        localGrantsFile,
        logs,
        logger: { log: (line) => logs.push(line), warn: (line) => logs.push(line) },
    };
}

function createResource(root, resourceId, key) {
    const folder = path.join(root, 'resource-' + resourceId);
    fs.mkdirSync(folder, { recursive: true });
    const wrap = (cleartext, nonceByte) => {
        const nonce = Buffer.alloc(12, nonceByte);
        const header = Buffer.alloc(86);
        FXAP_HEADER.copy(header);
        nonce.copy(header, 74);
        return Buffer.concat([header, chacha20(DEFAULT_KEY, nonce, cleartext)]);
    };
    const control = Buffer.alloc(100);
    control.writeUInt32BE(resourceId, 74);
    fs.writeFileSync(path.join(folder, '.fxap'), wrap(control, 1));

    const cleartext = Buffer.concat([Buffer.from('RSC7'), Buffer.alloc(32, 0x25)]);
    const filename = Buffer.from('asset.ytd');
    const nonce = Buffer.alloc(12, 2);
    const header = Buffer.alloc(6 + filename.length + 12);
    header.write('DATA');
    header.writeUInt16LE(filename.length, 4);
    filename.copy(header, 6);
    nonce.copy(header, 6 + filename.length);
    fs.writeFileSync(path.join(folder, 'asset.ytd'), wrap(
        Buffer.concat([header, chacha20(Buffer.from(key, 'hex'), nonce, cleartext)]), 3,
    ));
    return { folder, cleartext };
}

test('reads the original JWT with BOM and whitespace without changing the file or logging secrets', (context) => {
    const fixture = createFixture(context, {
        grants: { 101: GRANT.toUpperCase(), 102: OTHER_GRANT },
        grants_clk: { 101: CLOCK.toUpperCase() },
    });
    const token = fs.readFileSync(fixture.filePath, 'utf8');
    const original = Buffer.from(`\uFEFF \r\n${token}\r\n`);
    fs.writeFileSync(fixture.filePath, original);
    assert.deepEqual(loadGrantsFile(fixture.filePath, fixture), {
        grants: { 101: GRANT, 102: OTHER_GRANT }, grants_clk: { 101: CLOCK },
    });
    assert.deepEqual(fs.readFileSync(fixture.filePath), original);
    const log = fixture.logs.join('\n');
    for (const secret of [token, GRANT, CLOCK, OTHER_GRANT]) {
        assert.equal(log.includes(secret), false);
    }
});

test('skips invalid fields while retaining usable entries', (context) => {
    const fixture = createFixture(context, {
        grants: { 101: GRANT, 102: 'bad' },
        grants_clk: { 101: 'ef'.repeat(64), 103: CLOCK },
    });
    assert.deepEqual(loadGrantsFile(fixture.filePath, fixture), {
        grants: { 101: GRANT }, grants_clk: { 103: CLOCK },
    });
    assert.equal(fixture.logs.some((line) => line.includes('ignored 2 invalid entries')), true);
});

test('falls back safely for missing, empty, malformed, and non-grants files', async (context) => {
    const fixture = createFixture(context, { grants: {}, grants_clk: {} });
    const cases = [
        '', 'not-a-token', 'abc.not-json.signature',
        makeToken({ grants: [], grants_clk: {} }),
        makeToken({ grants: {}, grants_clk: null }),
        JSON.stringify({ grants: {}, grants_clk: {} }),
    ];
    for (const value of cases) {
        fs.writeFileSync(fixture.filePath, value);
        assert.equal(loadGrantsFile(fixture.filePath, fixture), null);
        assert.equal(fs.readFileSync(fixture.filePath, 'utf8'), value);
    }
    assert.equal(loadGrantsFile(fixture.filePath + '.missing', fixture), null);
    assert.equal(fixture.logs.length, cases.length + 1);
});

test('complete selected grants skip both official Keymaster and the grants API even with a CFX key', async (context) => {
    const fixture = createFixture(context, { grants: { 101: GRANT }, grants_clk: { 101: CLOCK } });
    const unexpected = async () => { throw new Error('unexpected network request'); };
    const sources = await loadGrantsSources({ grantsFile: fixture.filePath, cfxKey: 'cfxk_test' }, {
        ...fixture, fetchGrants: unexpected, importKeymasterKey: unexpected, fetchResourceGrants: unexpected,
    });
    assert.deepEqual(await sources.grantsLookup('101'), {
        grants: GRANT, grants_clk: CLOCK, resourceId: '101', source: 'selected Grants.txt',
    });
    assert.equal(fixture.logs.some((line) => line.includes('warning')), false);
});

test('mixed resources use selected grants first and initialize the CFX fallback only once', async (context) => {
    const fixture = createFixture(context, { grants: { 101: GRANT }, grants_clk: { 101: CLOCK } });
    const calls = [];
    const sources = await loadGrantsSources({ grantsFile: fixture.filePath, cfxKey: 'cfxk_test' }, {
        ...fixture,
        fetchGrants: async () => {
            calls.push('official');
            return {
                grants: { 101: OTHER_GRANT, 102: OTHER_GRANT, 105: OTHER_GRANT },
                grants_clk: { 101: OTHER_CLOCK, 102: OTHER_CLOCK, 105: OTHER_CLOCK },
            };
        },
        importKeymasterKey: async () => { calls.push('import'); return { storedResources: 1 }; },
        fetchResourceGrants: async (id) => {
            calls.push(id);
            return { resourceId: id, grants: OTHER_GRANT, grants_clk: OTHER_CLOCK };
        },
    });
    assert.equal((await sources.grantsLookup('101')).grants, GRANT);
    assert.deepEqual(calls, []);
    assert.equal((await sources.grantsLookup('102')).source, 'official Keymaster');
    assert.equal((await sources.grantsLookup('103')).grants, OTHER_GRANT);
    assert.equal((await sources.grantsLookup('104')).grants_clk, OTHER_CLOCK);
    assert.deepEqual(calls, ['official', 'import', '103', '104']);
    assert.equal(sources.grantsPayload.grants[101], GRANT);
    assert.equal(sources.grantsPayload.grants_clk[101], CLOCK);
    assert.equal(sources.grantsPayload.grants[105], OTHER_GRANT);
    assert.equal(sources.grantsPayload.grants_clk[105], OTHER_CLOCK);
});

test('without a CFX key, missing fields use bundled grants.json then the API without overwriting selected values', async (context) => {
    const fixture = createFixture(context, { grants: { 101: GRANT }, grants_clk: { 101: 'bad' } });
    const localContent = JSON.stringify({
        grants: { 101: OTHER_GRANT, 102: OTHER_GRANT },
        grants_clk: { 101: CLOCK, 102: OTHER_CLOCK },
    });
    fs.writeFileSync(fixture.localGrantsFile, localContent);
    const lookups = [];
    const sources = await loadGrantsSources({ grantsFile: fixture.filePath }, {
        ...fixture,
        fetchResourceGrants: async (id) => {
            lookups.push(id);
            return { resourceId: id, grants: OTHER_GRANT, grants_clk: OTHER_CLOCK };
        },
    });
    assert.deepEqual(await sources.grantsLookup('101'), {
        grants: GRANT, grants_clk: CLOCK, resourceId: '101',
        source: 'selected Grants.txt + local grants.json',
    });
    assert.equal((await sources.grantsLookup('102')).source, 'local grants.json');
    assert.equal((await sources.grantsLookup('103')).grants, OTHER_GRANT);
    assert.deepEqual(lookups, ['103']);
    assert.equal(fs.readFileSync(fixture.localGrantsFile, 'utf8'), localContent);
});

test('retains partial selected material when the fallback API is unavailable', async (context) => {
    const fixture = createFixture(context, { grants: { 101: GRANT }, grants_clk: {} });
    const sources = await loadGrantsSources({ grantsFile: fixture.filePath }, {
        ...fixture, fetchResourceGrants: async () => { throw new Error('offline'); },
    });
    assert.deepEqual(await sources.grantsLookup('101'), {
        grants: GRANT, grants_clk: null, resourceId: '101', source: 'selected Grants.txt',
    });
    assert.equal(fixture.logs.some((line) => line.includes('offline')), true);
    await assert.rejects(sources.grantsLookup('102'), /offline/);
});

test('no selected file and an unreadable selected file preserve the original CFX initialization', async (context) => {
    const fixture = createFixture(context, { grants: {}, grants_clk: {} });
    for (const grantsFile of [null, fixture.filePath + '.missing']) {
        const calls = [];
        const payload = { grants: { 101: GRANT }, grants_clk: { 101: CLOCK } };
        const sources = await loadGrantsSources({ grantsFile, cfxKey: 'cfxk_test' }, {
            ...fixture,
            fetchGrants: async () => { calls.push('official'); return payload; },
            importKeymasterKey: async () => { calls.push('import'); return { storedResources: 1 }; },
        });
        assert.equal(sources.grantsPayload, payload);
        assert.deepEqual(calls, ['official', 'import']);
    }
});

test('a rejected CFX key is not imported and still falls back to resource-ID lookup', async (context) => {
    const fixture = createFixture(context, { grants: { 101: GRANT }, grants_clk: {} });
    let imports = 0;
    const sources = await loadGrantsSources({ grantsFile: fixture.filePath, cfxKey: 'cfxk_test' }, {
        ...fixture,
        fetchGrants: async () => { throw new Error('rejected'); },
        importKeymasterKey: async () => { imports += 1; },
        fetchResourceGrants: async (id) => ({ resourceId: id, grants: OTHER_GRANT, grants_clk: CLOCK }),
    });
    assert.equal((await sources.grantsLookup('101')).grants, GRANT);
    assert.equal((await sources.grantsLookup('101')).grants_clk, CLOCK);
    assert.equal(imports, 0);
});

test('selected JWT candidates work for alternate IDs alone and in either resource order', async (context) => {
    const fixture = createFixture(context, { grants: { 101: GRANT }, grants_clk: { 101: CLOCK } });
    const root = path.dirname(fixture.filePath);
    const resources = {
        101: createResource(root, 101, GRANT),
        202: createResource(root, 202, GRANT),
    };
    const orders = [[202], [101, 202], [202, 101]];
    for (let index = 0; index < orders.length; index += 1) {
        const sources = await loadGrantsSources({ grantsFile: fixture.filePath }, {
            ...fixture, fetchResourceGrants: async () => { throw new Error('offline'); },
        });
        for (const id of orders[index]) {
            const outputDir = path.join(root, 'output-' + index + '-' + id);
            const decryptor = new FxapDecryptor({
                grantsLookup: sources.grantsLookup,
                log: () => {}, outputDir, tempDir: path.join(root, 'temp-' + index + '-' + id),
            });
            const stats = await decryptor.decryptResource(resources[id].folder, sources.grantsPayload);
            assert.equal(stats.failed, 0);
            assert.equal(stats.decrypted, 1);
            assert.deepEqual(fs.readFileSync(path.join(outputDir, 'asset.ytd')), resources[id].cleartext);
        }
    }
});

test('full CFX fallback candidates remain available when the requested ID has no API record or lookup fails', async (context) => {
    const fixture = createFixture(context, { grants: { 303: OTHER_GRANT }, grants_clk: { 303: OTHER_CLOCK } });
    const root = path.dirname(fixture.filePath);
    const resource = createResource(root, 202, GRANT);
    for (const offline of [false, true]) {
        const sources = await loadGrantsSources({ grantsFile: fixture.filePath, cfxKey: 'cfxk_test' }, {
            ...fixture,
            fetchGrants: async () => ({ grants: { 101: GRANT }, grants_clk: { 101: CLOCK } }),
            importKeymasterKey: async () => ({ storedResources: 1 }),
            fetchResourceGrants: async () => {
                if (offline) { throw new Error('offline'); }
                return null;
            },
        });
        const outputDir = path.join(root, 'cfx-output-' + offline);
        const decryptor = new FxapDecryptor({
            grantsLookup: sources.grantsLookup,
            log: () => {}, outputDir, tempDir: path.join(root, 'cfx-temp-' + offline),
        });
        const stats = await decryptor.decryptResource(resource.folder, sources.grantsPayload);
        assert.equal(stats.failed, 0);
        assert.equal(stats.decrypted, 1);
        assert.deepEqual(fs.readFileSync(path.join(outputDir, 'asset.ytd')), resource.cleartext);
    }
});
