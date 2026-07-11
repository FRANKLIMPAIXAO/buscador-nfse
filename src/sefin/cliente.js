import https from 'node:https';
import { URL } from 'node:url';

/**
 * Cliente da API Sefin Nacional NFS-e (consulta por chave de acesso).
 *
 *   Produção:    https://sefin.nfse.gov.br/SefinNacional
 *   Homologação: https://sefin.producaorestrita.nfse.gov.br/SefinNacional
 *
 * Endpoint principal:
 *   GET /SefinNacional/nfse/{chaveAcesso}
 *     → 200 JSON { nfseXmlGZipB64: "...", chaveAcesso, tipoAmbiente, ... }
 *     → 401 cert inválido
 *     → 403 cert não tem direito a ver a nota (CNPJ não é prestador/tomador/intermediário)
 *     → 404 chave não encontrada
 *
 * Autenticação: TLS 1.2+ mTLS com e-CNPJ A1.
 */
export class SefinNacionalCliente {
  constructor({ pfxBuffer, passphrase, cert, key, ambiente = 'producao', timeoutMs = 30_000 }) {
    this.host = ambiente === 'producao'
      ? 'sefin.nfse.gov.br'
      : 'sefin.producaorestrita.nfse.gov.br';
    this.basePath = '/SefinNacional';
    this.timeoutMs = timeoutMs;
    const agentOpts = (cert && key) ? { cert, key } : { pfx: pfxBuffer, passphrase };
    if (!agentOpts.cert && !agentOpts.pfx) {
      throw new Error('passar { pfxBuffer + passphrase } OU { cert + key }');
    }
    this.agent = new https.Agent({
      ...agentOpts,
      keepAlive: true,
      maxSockets: 2,
      rejectUnauthorized: true,
      minVersion: 'TLSv1.2',
    });
  }

  destroy() { this.agent.destroy(); }

  /**
   * GET /SefinNacional/nfse/{chaveAcesso}
   * @returns {Promise<{ status: number, json: object|null, raw: string }>}
   */
  async getNfsePorChave(chave) {
    if (typeof chave !== 'string' || chave.length < 40) {
      throw new Error(`chave inválida: ${chave}`);
    }
    return this._getJson(`${this.basePath}/nfse/${chave}`);
  }

  async _getJson(path) {
    const url = new URL(path, `https://${this.host}`);
    return new Promise((resolve, reject) => {
      const req = https.request(
        {
          method: 'GET',
          hostname: url.hostname,
          port: 443,
          path: url.pathname + url.search,
          headers: {
            Accept: 'application/json',
            'User-Agent': 'pacservice/0.1 (+sefin-nacional)',
            'Accept-Encoding': 'identity',
          },
          agent: this.agent,
          timeout: this.timeoutMs,
        },
        (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => {
            const body = Buffer.concat(chunks).toString('utf8');
            let json = null;
            if (res.headers['content-type']?.toString().includes('application/json')) {
              try { json = JSON.parse(body); } catch {}
            }
            resolve({ status: res.statusCode, json, raw: body });
          });
          res.on('error', reject);
        },
      );
      req.on('error', reject);
      req.on('timeout', () => req.destroy(new Error(`timeout Sefin em ${url}`)));
      req.end();
    });
  }
}
