import { encrypt, decrypt, encryptPfxFile, loadPfx } from './index.js';

/**
 * Cofre — wrapper semântico em torno do AES-256-GCM definido em `crypto/index.js`.
 *
 * NÃO reimplementa cifra. Existe para deixar explícito *o que* está sendo
 * protegido: senha de PFX, conteúdo do PFX em si, ou qualquer segredo curto.
 *
 * Toda chamada usa a `NFSE_MASTER_KEY` definida em ambiente (32 bytes base64).
 * Sem ela, falha imediatamente. Sem fallback.
 */
export const cofre = {
  /**
   * Cifra uma senha (string) e devolve o payload JSON pra guardar no banco.
   * @param {string} senha
   * @returns {string} payload `{ iv, tag, data }` em JSON
   */
  guardarSenhaPfx(senha) {
    if (typeof senha !== 'string' || senha.length === 0) {
      throw new Error('guardarSenhaPfx: senha vazia');
    }
    return encrypt(Buffer.from(senha, 'utf8'));
  },

  /**
   * Decifra payload JSON e devolve a senha em texto.
   * @param {string} payload
   * @returns {string} senha
   */
  abrirSenhaPfx(payload) {
    if (typeof payload !== 'string' || payload.length === 0) {
      throw new Error('abrirSenhaPfx: payload vazio');
    }
    return decrypt(payload).toString('utf8');
  },

  /**
   * Cifra o arquivo .pfx e grava no disco em destPath.
   */
  guardarPfx(srcPath, destPath) {
    return encryptPfxFile(srcPath, destPath);
  },

  /**
   * Lê o arquivo .pfx cifrado e devolve o Buffer descriptografado.
   */
  abrirPfx(encPath) {
    return loadPfx(encPath);
  },
};
