import https from 'node:https';
import { URL } from 'node:url';
import { CookieJar } from './cookies.js';

/**
 * Cliente HTTP autenticado por mTLS para o Portal Nacional NFS-e.
 *
 * - Usa um único https.Agent com pfx+passphrase do cliente final (e-CNPJ A1).
 * - Cookie jar manual escopo "www.nfse.gov.br" — não toca em outros domínios.
 * - Segue redirects (3xx) manualmente preservando cookies.
 * - Retry com backoff exponencial em 5xx/timeouts.
 * - User-Agent mimetiza Chrome real (alguns portais bloqueiam UAs "node").
 *
 * NÃO é um cliente genérico: foi desenhado pro fluxo de páginas autenticadas
 * do EmissorNacional. Para downloads grandes (XML/PDF) o body é tratado como
 * Buffer; pra HTML retorna string utf-8.
 */
export class PortalNfseCliente {
  constructor({
    pfxBuffer,
    passphrase,
    cert,
    key,
    host = 'www.nfse.gov.br',
    timeoutMs = 30_000,
    maxRetries = 3,
  }) {
    this.host = host;
    this.timeoutMs = timeoutMs;
    this.maxRetries = maxRetries;

    const agentOpts = (cert && key) ? { cert, key } : { pfx: pfxBuffer, passphrase };
    if (!agentOpts.cert && !agentOpts.pfx) {
      throw new Error('passar { pfxBuffer + passphrase } OU { cert + key }');
    }

    this.agent = new https.Agent({
      ...agentOpts,
      keepAlive: true,
      maxSockets: 4,
      rejectUnauthorized: true,
    });

    this.cookies = new CookieJar();
    this.userAgent =
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
      '(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
  }

  /** Fecha sockets — chamar quando terminar o trabalho com a empresa. */
  destroy() {
    this.agent.destroy();
  }

  /**
   * GET com retry, redirects e cookies.
   * @param {string} path Caminho absoluto começando com "/", ou URL completa.
   * @param {{ binary?: boolean, headers?: Record<string,string>, maxRedirects?: number }} [opts]
   * @returns {Promise<{ status: number, headers: Record<string,string|string[]>, body: string|Buffer, url: string }>}
   */
  async get(path, opts = {}) {
    return this._requestWithRetry('GET', path, opts);
  }

  async _requestWithRetry(method, path, opts) {
    let lastErr;
    for (let attempt = 1; attempt <= this.maxRetries; attempt++) {
      try {
        return await this._requestFollowingRedirects(method, path, opts);
      } catch (err) {
        lastErr = err;
        const retriable = err.retriable === true || /ETIMEDOUT|ECONNRESET|EAI_AGAIN/.test(err.code || '');
        if (!retriable || attempt === this.maxRetries) throw err;
        const backoff = Math.min(1000 * 2 ** (attempt - 1), 5000);
        await new Promise((r) => setTimeout(r, backoff));
      }
    }
    throw lastErr;
  }

  async _requestFollowingRedirects(method, path, opts, depth = 0) {
    const maxRedirects = opts.maxRedirects ?? 5;
    const res = await this._requestRaw(method, path, opts);
    const { status, headers } = res;

    if (status >= 300 && status < 400 && headers.location) {
      if (depth >= maxRedirects) {
        throw new Error(`Excesso de redirects (${depth}) em ${path}`);
      }
      const loc = Array.isArray(headers.location) ? headers.location[0] : headers.location;
      // 303 sempre vira GET; 301/302 historicamente também (preservamos GET pra simplicidade)
      return this._requestFollowingRedirects('GET', loc, opts, depth + 1);
    }

    return res;
  }

  _requestRaw(method, path, opts) {
    const { binary = false, headers: extra = {} } = opts;
    const url = path.startsWith('http') ? new URL(path) : new URL(path, `https://${this.host}`);

    const headers = {
      'User-Agent': this.userAgent,
      Accept: binary
        ? 'application/xml, application/octet-stream, */*'
        : 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'pt-BR,pt;q=0.9,en;q=0.8',
      'Accept-Encoding': 'identity', // sem gzip pra manter parser simples
      Connection: 'keep-alive',
      ...extra,
    };
    const cookieHeader = this.cookies.toHeader();
    if (cookieHeader) headers.Cookie = cookieHeader;

    return new Promise((resolve, reject) => {
      const req = https.request(
        {
          method,
          hostname: url.hostname,
          port: url.port || 443,
          path: url.pathname + url.search,
          headers,
          agent: this.agent,
          timeout: this.timeoutMs,
        },
        (res) => {
          // Pega cookies da resposta ANTES de consumir o body
          this.cookies.ingestSetCookies(res.headers['set-cookie']);

          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => {
            const buf = Buffer.concat(chunks);
            const body = binary ? buf : buf.toString('utf8');
            resolve({
              status: res.statusCode,
              headers: res.headers,
              body,
              url: url.toString(),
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
          code: 'ETIMEDOUT',
          retriable: true,
        }));
      });
      req.end();
    });
  }
}
