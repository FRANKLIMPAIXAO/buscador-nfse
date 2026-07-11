import https from 'node:https';
import { gunzipSync } from 'node:zlib';
// import 'dotenv/config'; // removido — pkg embute .env do snapshot. Em dev use: node --env-file=.env

/**
 * Cliente mTLS para a API do ADN NFS-e (Portal Nacional).
 *
 * IMPORTANTE: confirme os hosts e paths exatos no manual oficial:
 *   https://www.gov.br/nfse/pt-br/biblioteca/documentacao-tecnica
 *
 * O CNPJ NÃO é informado no corpo da requisição — ele é extraído pela API
 * do próprio certificado (Subject Alternative Names, OID 2.16.76.1.3.3).
 * Por isso cada empresa (matriz e cada filial) precisa do próprio e-CNPJ A1.
 */

function getHost(ambiente) {
  if (ambiente === 'producao') {
    return process.env.NFSE_API_HOST_PRODUCAO || 'adn.nfse.gov.br';
  }
  return process.env.NFSE_API_HOST_HOMOLOGACAO || 'adn.producaorestrita.nfse.gov.br';
}

function getBasePath() {
  // Padrão Swagger ContribuintesISSQN do ADN (https://www.nfse.gov.br/swagger/contribuintesissqn/).
  // /sefinNacional/distribuicaoDFe é da NF-e (mercadoria), NÃO da NFS-e — não usar como default.
  return process.env.NFSE_API_BASE_PATH || '/contribuintes';
}

/**
 * Faz uma requisição GET autenticada com mTLS.
 * @param {object} opts
 * @param {Buffer} opts.pfxBuffer - .pfx em buffer (já descriptografado)
 * @param {string} opts.pfxPass   - senha do .pfx (em plaintext, em memória apenas)
 * @param {string} opts.path      - path completo (ex: /sefinNacional/distribuicaoDFe/DFe/0)
 * @param {string} opts.ambiente  - 'homologacao' | 'producao'
 * @returns {Promise<{status:number, headers:object, body:string}>}
 */
export function mtlsGet({ pfxBuffer, pfxPass, path, ambiente }) {
  const host = getHost(ambiente);

  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        method: 'GET',
        host,
        port: 443,
        path,
        pfx: pfxBuffer,
        passphrase: pfxPass,
        rejectUnauthorized: true,
        headers: {
          Accept: 'application/json',
          'User-Agent': 'nfse-robo/0.1',
        },
        timeout: 30_000,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      }
    );
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('Timeout na requisição')));
    req.end();
  });
}

/**
 * Decodifica o XML que vem em GZip + Base64 dentro do JSON de resposta.
 * @param {string} base64Gzip
 * @returns {string} XML em utf8
 */
export function decodeXmlPayload(base64Gzip) {
  const gz = Buffer.from(base64Gzip, 'base64');
  return gunzipSync(gz).toString('utf8');
}

/**
 * Constrói o path para consulta de DF-e por NSU.
 * Confirme o formato exato com o manual — pode incluir versão ex: /v1/DFe/{nsu}
 */
export function buildDFePath(nsu) {
  return `${getBasePath()}/DFe/${nsu}`;
}
