/**
 * Conversor PFX → PEM usando node-forge.
 *
 * Por que isso existe:
 *   Certificados A1 ICP-Brasil antigos usam algoritmos legacy (3DES, RC2-40,
 *   PBE-SHA1) que o OpenSSL 3 (Node 22+) desabilita por padrão. Passar o flag
 *   --openssl-legacy-provider funciona em dev/produção via `node --flag` mas
 *   é frágil no .exe gerado pelo pkg.
 *
 *   Solução: node-forge (puro JS) lê o PFX usando algoritmos legacy SEM mexer
 *   no OpenSSL. Convertemos pra PEM e passamos pra https.Agent como cert+key,
 *   evitando o caminho problemático.
 *
 * Lazy import: node-forge é gigante (~700KB) e o OneDrive bloqueia load em dev.
 */

// IMPORTANTE: import estático (não dynamic) porque o pkg empacotado NÃO
// suporta dynamic import callback ("A dynamic import callback was not
// specified"). Como node-forge está external no esbuild, o bundle final
// vira `require('node-forge')` — funciona no pkg sem dynamic import.
import forgeRaw from 'node-forge';

const forge = forgeRaw.default || forgeRaw;

async function lazyLoadForge() {
  return forge;
}

/**
 * Converte um Buffer .pfx + senha em { cert, key } PEM (strings).
 * Esse formato é aceito por https.Agent sem precisar de legacy provider.
 *
 * @param {Buffer} pfxBuffer
 * @param {string} senha
 * @returns {Promise<{ cert: string, key: string, ca?: string[] }>}
 */
export async function pfxParaPem(pfxBuffer, senha) {
  if (!Buffer.isBuffer(pfxBuffer)) throw new Error('pfxBuffer deve ser Buffer');
  if (typeof senha !== 'string') throw new Error('senha deve ser string');
  const f = await lazyLoadForge();

  const p12Asn1 = f.asn1.fromDer(f.util.createBuffer(pfxBuffer.toString('binary')));
  const p12 = f.pkcs12.pkcs12FromAsn1(p12Asn1, false, senha);

  // Extrai cert (X.509)
  const certBags = p12.getBags({ bagType: f.pki.oids.certBag });
  const certBag = certBags[f.pki.oids.certBag]?.[0];
  if (!certBag) throw new Error('PFX não contém certificado X.509');
  const certPem = f.pki.certificateToPem(certBag.cert);

  // Extrai chave privada — pode estar em keyBag (não cifrado) ou pkcs8ShroudedKeyBag (cifrado)
  const keyBags = p12.getBags({
    bagType: f.pki.oids.pkcs8ShroudedKeyBag,
  })[f.pki.oids.pkcs8ShroudedKeyBag] || [];
  const keyBags2 = p12.getBags({
    bagType: f.pki.oids.keyBag,
  })[f.pki.oids.keyBag] || [];
  const keyBag = keyBags[0] || keyBags2[0];
  if (!keyBag) throw new Error('PFX não contém chave privada');
  const keyPem = f.pki.privateKeyToPem(keyBag.key);

  // CAs (cadeia) — opcionais
  const cas = certBags[f.pki.oids.certBag]?.slice(1)?.map((b) => f.pki.certificateToPem(b.cert)) || [];

  return { cert: certPem, key: keyPem, ca: cas.length ? cas : undefined };
}

/**
 * Cache pra evitar reparseing constante do mesmo PFX.
 * Key: hash do buffer (a senha é parte do payload cifrado, então buffers
 * iguais → mesma resposta).
 */
const cache = new Map();

export async function pfxParaPemCacheado(pfxBuffer, senha) {
  const key = pfxBuffer.length + ':' + pfxBuffer.subarray(0, 32).toString('hex');
  if (cache.has(key)) return cache.get(key);
  const pem = await pfxParaPem(pfxBuffer, senha);
  cache.set(key, pem);
  return pem;
}
