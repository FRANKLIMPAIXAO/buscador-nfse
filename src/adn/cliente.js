import https from 'node:https';
import { URL } from 'node:url';

/**
 * Cliente HTTPS para a API do ADN Contribuinte (Distribuição de DF-e).
 *
 *   Produção:    https://adn.nfse.gov.br/contribuintes
 *   Homologação: https://adn.producaorestrita.nfse.gov.br/contribuintes
 *
 * Endpoints:
 *   GET /DFe/{NSU}?cnpjConsulta=...&lote=true
 *   GET /DFe/eventos/{ChaveAcesso}?cnpjConsulta=...
 *
 * Autenticação: TLS 1.2+ mTLS com e-CNPJ A1 (.pfx + senha).
 *
 * Responsabilidade: HTTPS bruto + retry. Parse de JSON, decode do
 * ArquivoXml e avanço de cursor ficam em distribuicao.js.
 */
export class AdnContribuintesCliente {
  /**
   * @param {object} opts
   * @param {Buffer} opts.pfxBuffer
   * @param {string} opts.passphrase
   * @param {'producao'|'homologacao'} [opts.ambiente='producao']
   * @param {number} [opts.timeoutMs=30000]
   * @param {number} [opts.maxRetries=3]
   */
  constructor({ pfxBuffer, passphrase, cert, key, ambiente = 'producao', timeoutMs = 30_000, maxRetries = 5, onRetry = null }) {
    if (!['producao', 'homologacao'].includes(ambiente)) {
      throw new Error(`ambiente inválido: ${ambiente}`);
    }
    this.host = ambiente === 'producao' ? 'adn.nfse.gov.br' : 'adn.producaorestrita.nfse.gov.br';
    this.basePath = '/contribuintes';
    this.timeoutMs = timeoutMs;
    this.maxRetries = maxRetries;
    // Callback opcional: chamado a cada retry com {tentativa, max, esperandoMs, motivo}
    // Permite ao orquestrador mostrar mensagem amigável ao usuário.
    this.onRetry = typeof onRetry === 'function' ? onRetry : null;

    // Aceita tanto { pfxBuffer + passphrase } (legado) quanto { cert + key } em PEM (preferido).
    // PEM evita o "Unsupported PKCS12 PFX data" no .exe pkg (sem flag legacy).
    const agentOpts = (cert && key)
      ? { cert, key }
      : { pfx: pfxBuffer, passphrase };
    if (!agentOpts.cert && !agentOpts.pfx) {
      throw new Error('passar { pfxBuffer + passphrase } OU { cert + key } em PEM');
    }

    this.agent = new https.Agent({
      ...agentOpts,
      keepAlive: true,
      maxSockets: 2,
      rejectUnauthorized: true,
      minVersion: 'TLSv1.2',
    });
  }

  destroy() {
    this.agent.destroy();
  }

  /**
   * GET /contribuintes/DFe/{NSU}?cnpjConsulta=...&lote=true
   * @param {number} nsu
   * @param {string} cnpjConsulta CNPJ (apenas dígitos)
   * @param {{ lote?: boolean }} [opts]
   * @returns {Promise<{ status: number, json: object|null, raw: string }>}
   */
  async getDFe(nsu, cnpjConsulta, { lote = true } = {}) {
    if (!Number.isInteger(nsu) || nsu < 0) throw new Error(`NSU inválido: ${nsu}`);
    const cnpj = String(cnpjConsulta).replace(/\D/g, '');
    if (cnpj.length !== 14) throw new Error(`cnpjConsulta inválido: ${cnpjConsulta}`);
    const qs = new URLSearchParams({ cnpjConsulta: cnpj, lote: String(lote) });
    return this._getJson(`${this.basePath}/DFe/${nsu}?${qs.toString()}`);
  }

  /**
   * GET /contribuintes/DFe/eventos/{ChaveAcesso}?cnpjConsulta=...
   * @param {string} chaveAcesso
   * @param {string} cnpjConsulta
   */
  async getEventos(chaveAcesso, cnpjConsulta) {
    if (typeof chaveAcesso !== 'string' || chaveAcesso.length < 40) {
      throw new Error(`chaveAcesso inválida: ${chaveAcesso}`);
    }
    const cnpj = String(cnpjConsulta).replace(/\D/g, '');
    const qs = new URLSearchParams({ cnpjConsulta: cnpj });
    return this._getJson(`${this.basePath}/DFe/eventos/${chaveAcesso}?${qs.toString()}`);
  }

  async _getJson(path) {
    const r = await this._requestWithRetry('GET', path);
    let json = null;
    if (r.body && r.headers['content-type']?.toString().includes('application/json')) {
      try { json = JSON.parse(r.body); } catch { /* deixa raw pro caller inspecionar */ }
    }
    return { status: r.status, json, raw: r.body, headers: r.headers };
  }

  async _requestWithRetry(method, path) {
    let lastErr;
    for (let attempt = 1; attempt <= this.maxRetries; attempt++) {
      try {
        const r = await this._requestRaw(method, path);
        // RETRY EM 5xx (servidor instável: 502/503/504) E 429 (rate-limit da Receita).
        // 429 = "requisições demais" → espera MAIOR antes de tentar de novo.
        const ehSobrecarga = r.status >= 500 && r.status < 600;
        const ehRateLimit = r.status === 429;
        if ((ehSobrecarga || ehRateLimit) && attempt < this.maxRetries) {
          const base = ehRateLimit ? 5000 : 2000;
          const teto = ehRateLimit ? 30_000 : 15_000;
          const backoff = Math.min(base * 2 ** (attempt - 1), teto); // 429: 5s,10s,20s,30s · 5xx: 2s,4s,8s,15s
          const motivo = ehRateLimit
            ? 'Receita limitou o ritmo (HTTP 429) — pausando pra continuar'
            : `Receita devolveu HTTP ${r.status} (servidor sobrecarregado)`;
          if (this.onRetry) {
            try { this.onRetry({ tentativa: attempt, max: this.maxRetries, esperandoMs: backoff, motivo, status: r.status }); } catch {}
          }
          await new Promise((res) => setTimeout(res, backoff));
          continue;
        }
        return r;
      } catch (err) {
        lastErr = err;
        const retriable = err.retriable === true ||
          /ETIMEDOUT|ECONNRESET|EAI_AGAIN|socket hang up/.test(err.code || err.message || '');
        if (!retriable || attempt === this.maxRetries) throw err;
        const backoff = Math.min(2000 * 2 ** (attempt - 1), 15_000);
        const motivo = err.code === 'ETIMEDOUT'
          ? 'Receita demorando demais pra responder'
          : `Conexão interrompida (${err.code || 'erro de rede'})`;
        if (this.onRetry) {
          try { this.onRetry({ tentativa: attempt, max: this.maxRetries, esperandoMs: backoff, motivo, status: null }); } catch {}
        }
        await new Promise((r) => setTimeout(r, backoff));
      }
    }
    throw lastErr;
  }

  _requestRaw(method, path) {
    const url = new URL(path, `https://${this.host}`);
    const headers = {
      Accept: 'application/json',
      'User-Agent': 'nfse-robo/0.1 (+adn-contribuintes)',
      'Accept-Encoding': 'identity',
    };

    return new Promise((resolve, reject) => {
      const req = https.request(
        {
          method,
          hostname: url.hostname,
          port: 443,
          path: url.pathname + url.search,
          headers,
          agent: this.agent,
          timeout: this.timeoutMs,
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
          res.on('error', reject);
        },
      );

      req.on('error', (err) => {
        err.retriable = true;
        reject(err);
      });
      req.on('timeout', () => {
        req.destroy(Object.assign(new Error(`Timeout ${this.timeoutMs}ms em ${url}`), {
          code: 'ETIMEDOUT', retriable: true,
        }));
      });
      req.end();
    });
  }
}
