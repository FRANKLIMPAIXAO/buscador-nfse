import https from 'node:https';
import { URL } from 'node:url';
import { mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { cofre } from '../crypto/cofre.js';
import { empresasRepo } from '../db/index.js';

/**
 * Cliente da API ADN DANFSe (geração de PDF a partir da chave de acesso).
 *
 *   Produção:    https://adn.nfse.gov.br/danfse
 *   Homologação: https://adn.producaorestrita.nfse.gov.br/danfse
 *
 * Endpoint:
 *   GET /danfse/{chaveAcesso}  →  PDF binário (application/pdf)
 *
 * O ADN exige cert ICP-Brasil A1 do CNPJ que tem direito a ver a nota
 * (prestador, tomador ou intermediário). Cada chamada de PDF abre um
 * contexto mTLS isolado e fecha em seguida.
 *
 * Cache: persiste em data/danfse/<cnpj>/<chave>.pdf após primeira chamada
 * com sucesso. Próximas chamadas servem do disco.
 */
export class AdnDanfseCliente {
  constructor({ pfxBuffer, passphrase, cert, key, ambiente = 'producao', timeoutMs = 45_000, maxRetries = 5, onRetry = null }) {
    this.host = ambiente === 'producao' ? 'adn.nfse.gov.br' : 'adn.producaorestrita.nfse.gov.br';
    this.basePath = '/danfse';
    this.timeoutMs = timeoutMs;
    this.maxRetries = maxRetries;
    this.onRetry = typeof onRetry === 'function' ? onRetry : null;
    const agentOpts = (cert && key) ? { cert, key } : { pfx: pfxBuffer, passphrase };
    if (!agentOpts.cert && !agentOpts.pfx) {
      throw new Error('passar { pfxBuffer + passphrase } OU { cert + key }');
    }
    this.agent = new https.Agent({
      ...agentOpts,
      keepAlive: false,
      maxSockets: 2,
      rejectUnauthorized: true,
      minVersion: 'TLSv1.2',
    });
  }

  destroy() { this.agent.destroy(); }

  /**
   * GET /danfse/{chaveAcesso}
   * @param {string} chave 50 dígitos
   * @returns {Promise<{ status, contentType, body: Buffer }>}
   */
  async getDanfse(chave) {
    if (typeof chave !== 'string' || chave.length < 40) {
      throw new Error(`chave inválida: ${chave}`);
    }
    // Retry com backoff: 5xx (servidor instável) e ECONNRESET/timeout (rede ruim)
    let ultimoErro;
    let ultimoRes;
    for (let attempt = 1; attempt <= this.maxRetries; attempt++) {
      try {
        const r = await this._getDanfseUmaVez(chave);
        // 5xx → retentável com backoff exponencial
        // 5 tentativas: 4s, 8s, 16s, 30s, total ~58s — paciência pra Receita destravar
        if (r.status >= 500 && r.status < 600 && attempt < this.maxRetries) {
          ultimoRes = r;
          const backoff = Math.min(4000 * 2 ** (attempt - 1), 30_000);
          const motivo = `Receita devolveu HTTP ${r.status} no DANFSe (servidor sobrecarregado)`;
          if (this.onRetry) {
            try { this.onRetry({ tentativa: attempt, max: this.maxRetries, esperandoMs: backoff, motivo, status: r.status }); } catch {}
          }
          await new Promise((res) => setTimeout(res, backoff));
          continue;
        }
        return r; // 200 ou erro definitivo (4xx) → devolve
      } catch (err) {
        ultimoErro = err;
        const retriable = /ETIMEDOUT|ECONNRESET|EAI_AGAIN|socket hang up|timeout/i.test(err.code || err.message || '');
        if (!retriable || attempt === this.maxRetries) throw err;
        const backoff = Math.min(3000 * 2 ** (attempt - 1), 12_000);
        const motivo = err.code === 'ETIMEDOUT'
          ? 'Receita demorando demais pra responder o DANFSe'
          : `Conexão DANFSe interrompida (${err.code || 'erro de rede'})`;
        if (this.onRetry) {
          try { this.onRetry({ tentativa: attempt, max: this.maxRetries, esperandoMs: backoff, motivo, status: null }); } catch {}
        }
        await new Promise((res) => setTimeout(res, backoff));
      }
    }
    if (ultimoRes) return ultimoRes;
    throw ultimoErro || new Error('falha desconhecida no ADN DANFSe');
  }

  _getDanfseUmaVez(chave) {
    const url = new URL(`${this.basePath}/${chave}`, `https://${this.host}`);
    return new Promise((resolve, reject) => {
      const req = https.request(
        {
          method: 'GET',
          hostname: url.hostname,
          port: 443,
          path: url.pathname + url.search,
          headers: {
            Accept: 'application/pdf, application/json, */*',
            'User-Agent': 'pacservice/0.1 (+adn-danfse)',
          },
          agent: this.agent,
          timeout: this.timeoutMs,
        },
        (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => {
            resolve({
              status: res.statusCode,
              contentType: String(res.headers['content-type'] || ''),
              body: Buffer.concat(chunks),
            });
          });
          res.on('error', reject);
        },
      );
      req.on('error', reject);
      req.on('timeout', () => req.destroy(Object.assign(new Error(`timeout ADN DANFSe em ${url}`), { code: 'ETIMEDOUT' })));
      req.end();
    });
  }
}

/**
 * Helper de alto nível: dado empresa + chave, devolve Buffer do PDF.
 * Usa cache em disco. Lança Error com mensagem clara em caso de falha.
 */
export async function obterDanfsePdf(empresaId, chave) {
  if (!/^\d{40,}$/.test(chave)) {
    throw new Error(`chave deve ter ao menos 40 dígitos numéricos`);
  }
  const empresa = empresasRepo.findById.get(empresaId);
  if (!empresa) throw new Error(`empresa ${empresaId} não cadastrada`);

  const { DANFSE_DIR } = await import('../paths.js');
  const cacheDir = join(DANFSE_DIR, empresa.cnpj);
  const cachePath = join(cacheDir, `${chave}.pdf`);
  if (existsSync(cachePath)) {
    return { pdf: readFileSync(cachePath), cacheHit: true };
  }

  let cliente;
  try {
    const pfx = cofre.abrirPfx(empresa.cert_path);
    const pass = cofre.abrirSenhaPfx(empresa.cert_pass_enc);
    const ambiente = empresa.ambiente === 'producao' ? 'producao' : 'homologacao';
    const { pfxParaPemCacheado } = await import('../crypto/pfx-loader.js');
    const { cert, key } = await pfxParaPemCacheado(pfx, pass);
    cliente = new AdnDanfseCliente({
      cert, key, ambiente,
      onRetry: ({ tentativa, max, esperandoMs, motivo, status }) => {
        console.log(`[DANFSe ${empresa.cnpj}] ⚠ ${motivo}. Tentativa ${tentativa}/${max} — aguardando ${(esperandoMs/1000).toFixed(1)}s…`);
        if (typeof globalThis.__pacserviceRetryListener === 'function') {
          try { globalThis.__pacserviceRetryListener({ cnpj: empresa.cnpj, razao: empresa.razao_social, tentativa, max, motivo, status }); } catch {}
        }
      },
    });

    const { status, contentType, body } = await cliente.getDanfse(chave);

    const snippet = body.slice(0, 300).toString('utf8').replace(/\s+/g, ' ');
    if (status === 404) throw new Error(`chave não encontrada no ADN DANFSe (404) · ${snippet}`);
    if (status === 403) throw new Error(`CNPJ do cert não tem direito a ver essa nota (403) · ${snippet}`);
    if (status === 401) throw new Error(`cert rejeitado (401) — confira ICP-Brasil e validade · ${snippet}`);
    if (status >= 500) throw new Error(`HTTP ${status} do ADN DANFSe — município pode não ser aderente ao padrão nacional. Resposta: ${snippet}`);
    if (status !== 200) throw new Error(`HTTP inesperado ${status}: ${snippet}`);

    let pdfBuffer = body;
    // Defensivo: se vier JSON com base64 do PDF (algumas variações de API), decoda
    if (/application\/json/i.test(contentType)) {
      try {
        const j = JSON.parse(body.toString('utf8'));
        const b64 = j.danfsePdfBase64 || j.pdfBase64 || j.danfse || j.pdf;
        if (typeof b64 === 'string') pdfBuffer = Buffer.from(b64, 'base64');
      } catch { /* mantém body cru */ }
    }
    // Sanidade: PDF começa com "%PDF-"
    if (pdfBuffer.slice(0, 5).toString() !== '%PDF-') {
      throw new Error(`resposta não parece PDF (header=${pdfBuffer.slice(0, 5).toString()})`);
    }

    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(cachePath, pdfBuffer);
    return { pdf: pdfBuffer, cacheHit: false };
  } finally {
    if (cliente) cliente.destroy();
  }
}
