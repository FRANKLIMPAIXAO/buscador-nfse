import { gunzipSync } from 'node:zlib';

/**
 * Decodifica o campo `ArquivoXml` de um item DistribuicaoNSU:
 *   string base64  →  Buffer GZip  →  string XML (UTF-8)
 *
 * O ADN Contribuinte entrega cada documento desse jeito (não é opcional —
 * todo XML do LoteDFe vem compactado, mesmo se for pequeno).
 *
 * @param {string} base64Gzip
 * @returns {string} XML em texto UTF-8 (com BOM se houver — preservado)
 * @throws {Error} se entrada não é string, base64 inválido, ou descompressão falha
 */
export function decodeDocumento(base64Gzip) {
  if (typeof base64Gzip !== 'string' || base64Gzip.length === 0) {
    throw new Error('decodeDocumento: entrada deve ser string base64 não-vazia');
  }

  // Buffer.from('base64') é tolerante demais — silently descarta chars inválidos.
  // Validamos explicitamente o alfabeto base64 (RFC 4648) pra falhar cedo.
  if (!/^[A-Za-z0-9+/]+=*$/.test(base64Gzip.replace(/\s+/g, ''))) {
    throw new Error('decodeDocumento: payload não parece base64 válido');
  }

  const gzipBuffer = Buffer.from(base64Gzip, 'base64');
  if (gzipBuffer.length < 2) {
    throw new Error('decodeDocumento: buffer base64 muito curto');
  }
  // GZip magic number: 0x1f 0x8b
  if (gzipBuffer[0] !== 0x1f || gzipBuffer[1] !== 0x8b) {
    throw new Error('decodeDocumento: buffer não tem cabeçalho GZip (magic 1f 8b ausente)');
  }

  let xmlBuffer;
  try {
    xmlBuffer = gunzipSync(gzipBuffer);
  } catch (e) {
    throw new Error(`decodeDocumento: falha na descompressão GZip: ${e.message}`);
  }

  return xmlBuffer.toString('utf8');
}
