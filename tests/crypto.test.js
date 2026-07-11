import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Define a master key ANTES de importar o módulo crypto (ele lê do env em getMasterKey()).
process.env.NFSE_MASTER_KEY = randomBytes(32).toString('base64');

const { encrypt, decrypt, encryptPfxFile, loadPfx } = await import('../src/crypto/index.js');

let workDir;
before(() => {
  workDir = mkdtempSync(join(tmpdir(), 'nfse-robo-test-'));
});

test('encrypt/decrypt round-trip preserva bytes', () => {
  const plaintext = Buffer.from('senha-super-secreta-😀', 'utf8');
  const enc = encrypt(plaintext);
  const dec = decrypt(enc);
  assert.deepEqual(dec, plaintext);
});

test('encrypt produz IV diferente a cada chamada (não-determinístico)', () => {
  const p = Buffer.from('mesmo input');
  const a = JSON.parse(encrypt(p));
  const b = JSON.parse(encrypt(p));
  assert.notEqual(a.iv, b.iv);
  assert.notEqual(a.data, b.data);
});

test('decrypt falha em payload adulterado (tag GCM detecta)', () => {
  const enc = encrypt(Buffer.from('original'));
  const obj = JSON.parse(enc);
  // Corrompe 1 byte do data
  const buf = Buffer.from(obj.data, 'base64');
  buf[0] = buf[0] ^ 0xff;
  obj.data = buf.toString('base64');
  assert.throws(() => decrypt(JSON.stringify(obj)));
});

test('encryptPfxFile + loadPfx round-trip preserva conteúdo binário', () => {
  const fakePfx = randomBytes(2048);
  const src = join(workDir, 'in.pfx');
  const dst = join(workDir, 'out.pfx.enc');
  writeFileSync(src, fakePfx);
  encryptPfxFile(src, dst);
  // O arquivo encriptado é texto JSON (utf8), não bate com o pfx
  const onDisk = readFileSync(dst, 'utf8');
  assert.ok(onDisk.startsWith('{'));
  // Mas loadPfx restaura os bytes exatos
  const restored = loadPfx(dst);
  assert.deepEqual(restored, fakePfx);
});

test('master key inválida (tamanho errado) lança erro', async () => {
  const original = process.env.NFSE_MASTER_KEY;
  process.env.NFSE_MASTER_KEY = Buffer.alloc(16).toString('base64'); // só 16 bytes
  try {
    // Usa um import dinâmico fresco com o env temporariamente errado.
    // Como o módulo é singleton, apenas chamar encrypt já lê o env de novo (getMasterKey é chamada por encrypt).
    assert.throws(() => encrypt(Buffer.from('x')), /32 bytes/);
  } finally {
    process.env.NFSE_MASTER_KEY = original;
  }
});
