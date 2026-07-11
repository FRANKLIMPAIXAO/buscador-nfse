import {
  createCipheriv,
  createDecipheriv,
  randomBytes,
} from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';

const ALGO = 'aes-256-gcm';
const IV_LEN = 12;     // GCM padrão = 96 bits
const TAG_LEN = 16;    // 128 bits

function getMasterKey() {
  const k = process.env.NFSE_MASTER_KEY;
  if (!k) {
    throw new Error(
      'NFSE_MASTER_KEY não definida. Gere uma chave com:\n' +
      '  node -e "console.log(require(\'crypto\').randomBytes(32).toString(\'base64\'))"\n' +
      'e coloque no .env'
    );
  }
  const buf = Buffer.from(k, 'base64');
  if (buf.length !== 32) {
    throw new Error(`NFSE_MASTER_KEY deve ter 32 bytes (256 bits). Tem ${buf.length}.`);
  }
  return buf;
}

/**
 * Criptografa um buffer (ex: senha em utf8 ou conteúdo do .pfx)
 * Retorna string JSON: { iv, tag, data } todos em base64
 */
export function encrypt(plaintext) {
  const key = getMasterKey();
  const iv = randomBytes(IV_LEN);
  const cipher = createCipheriv(ALGO, key, iv);
  const data = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return JSON.stringify({
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
    data: data.toString('base64'),
  });
}

/**
 * Descriptografa string JSON gerada pela função encrypt()
 * Retorna Buffer.
 */
export function decrypt(payload) {
  const key = getMasterKey();
  const { iv, tag, data } = JSON.parse(payload);
  const decipher = createDecipheriv(ALGO, key, Buffer.from(iv, 'base64'));
  decipher.setAuthTag(Buffer.from(tag, 'base64'));
  return Buffer.concat([
    decipher.update(Buffer.from(data, 'base64')),
    decipher.final(),
  ]);
}

/**
 * Lê um arquivo .pfx em texto puro, criptografa e salva em destPath.
 * Usado durante cadastro da empresa.
 */
export function encryptPfxFile(srcPath, destPath) {
  const pfx = readFileSync(srcPath);
  const encrypted = encrypt(pfx);
  writeFileSync(destPath, encrypted, 'utf8');
}

/**
 * Carrega o .pfx criptografado e retorna o Buffer descriptografado em memória.
 * Usado em runtime para fazer mTLS sem deixar o arquivo plaintext em disco.
 */
export function loadPfx(encPath) {
  const payload = readFileSync(encPath, 'utf8');
  return decrypt(payload);
}
