import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { AdnContribuintesCliente } from './cliente.js';
import { decodeDocumento } from './decode.js';
import { cofre } from '../crypto/cofre.js';
import { pfxParaPemCacheado } from '../crypto/pfx-loader.js';
import {
  empresasRepo,
  cursorRepo,
  documentosRepo,
  logsRepo,
} from '../db/index.js';

import { ADN_DIR as DOCS_DIR } from '../paths.js';

// Enum esperado do `StatusProcessamento` do envelope.
export const STATUS = Object.freeze({
  DOCUMENTOS_LOCALIZADOS: 'DOCUMENTOS_LOCALIZADOS',
  NENHUM_DOCUMENTO_LOCALIZADO: 'NENHUM_DOCUMENTO_LOCALIZADO',
  REJEICAO: 'REJEICAO',
});

/**
 * Loop de distribuição de NSU para um cliente.
 *
 * Recebe o cliente como dependência (em runtime: AdnContribuintesCliente real;
 * em testes: mock). Isso permite cobrir os 3 status sem rede.
 *
 * Contrato do parâmetro `cliente`:
 *   { getDFe(nsu, cnpjConsulta, { lote }): Promise<{ status, json, raw }> }
 *
 * @param {object} args
 * @param {{ getDFe: Function }} args.cliente
 * @param {string} args.cnpj                  CNPJ (apenas dígitos, 14)
 * @param {(item: object, decodedXml: string) => void} args.persistir
 * @param {(novoCursor: number) => void} args.atualizarCursor
 * @param {() => number} args.lerCursor       devolve o cursor atual
 * @param {object} [args.opts]
 * @param {number} [args.opts.maxLotes=200]
 * @param {number} [args.opts.intervaloMs=300]
 * @param {number} [args.opts.maxTentativasLoteVazio=3]
 * @returns {Promise<{ lotes: number, documentos: number, cursorFinal: number, motivoParada: string, erros: string[], alertas: string[] }>}
 */
export async function loopDistribuicao({
  cliente,
  cnpj,
  persistir,
  atualizarCursor,
  lerCursor,
  opts = {},
}) {
  const {
    maxLotes = 200,
    intervaloMs = 300,
    maxTentativasLoteVazio = 3,
  } = opts;

  if (typeof cliente?.getDFe !== 'function') throw new Error('cliente.getDFe ausente');
  if (typeof persistir !== 'function') throw new Error('persistir é obrigatório');
  if (typeof atualizarCursor !== 'function') throw new Error('atualizarCursor é obrigatório');
  if (typeof lerCursor !== 'function') throw new Error('lerCursor é obrigatório');

  let lotesProcessados = 0;
  let documentosGravados = 0;
  let tentativasLoteVazio = 0;
  let motivoParada = 'limite_lotes';
  const erros = [];
  const alertas = [];
  const tamanhosLote = []; // pra calcular tamanho médio do batch do ADN

  for (let i = 0; i < maxLotes; i++) {
    const cursorAtual = Number(lerCursor());
    const proximoNsu = cursorAtual + 1;

    const resp = await cliente.getDFe(proximoNsu, cnpj, { lote: true });

    // Tratamento de HTTP 4xx idempotente — não corrompe cursor, loga e sai.
    if (resp.status === 400 || resp.status === 404) {
      alertas.push(`HTTP ${resp.status} em NSU ${proximoNsu}: ${truncar(resp.raw)}`);
      motivoParada = `http_${resp.status}`;
      break;
    }
    if (resp.status >= 500) {
      erros.push(`HTTP ${resp.status} em NSU ${proximoNsu}: ${truncar(resp.raw)}`);
      motivoParada = `http_${resp.status}`;
      break;
    }
    if (resp.status !== 200 || !resp.json) {
      erros.push(`Resposta inesperada (status=${resp.status}, json=${!!resp.json})`);
      motivoParada = 'resposta_invalida';
      break;
    }

    const envelope = resp.json;
    const statusEnv = envelope.StatusProcessamento;
    if (Array.isArray(envelope.Alertas)) alertas.push(...envelope.Alertas.filter(Boolean).map(String));

    // --- REJEICAO: parar e expor erros, NÃO avançar cursor ---
    if (statusEnv === STATUS.REJEICAO) {
      const errosEnv = (envelope.Erros || []).filter(Boolean).map(String);
      erros.push(...errosEnv);
      motivoParada = 'rejeicao';
      break;
    }

    // --- NENHUM_DOCUMENTO_LOCALIZADO: fim natural, NÃO avançar cursor ---
    if (statusEnv === STATUS.NENHUM_DOCUMENTO_LOCALIZADO) {
      motivoParada = 'fim_fila';
      break;
    }

    // --- DOCUMENTOS_LOCALIZADOS (ou fallback) ---
    const lote = Array.isArray(envelope.LoteDFe) ? envelope.LoteDFe : [];

    // Cinto: lote vazio com status != NENHUM_DOC → tenta de novo até maxTentativasLoteVazio, depois para.
    if (lote.length === 0) {
      tentativasLoteVazio++;
      alertas.push(`Lote vazio (status=${statusEnv}) — tentativa ${tentativasLoteVazio}/${maxTentativasLoteVazio}`);
      if (tentativasLoteVazio >= maxTentativasLoteVazio) {
        motivoParada = 'lote_vazio_persistente';
        break;
      }
      await sleep(intervaloMs);
      continue;
    }
    tentativasLoteVazio = 0;

    tamanhosLote.push(lote.length);

    // Processa cada item e calcula maior NSU
    let maiorNsu = cursorAtual;
    for (const item of lote) {
      const nsuItem = Number(item.NSU);
      if (Number.isFinite(nsuItem) && nsuItem > maiorNsu) maiorNsu = nsuItem;
      try {
        let xml = null;
        if (typeof item.ArquivoXml === 'string' && item.ArquivoXml.length > 0) {
          xml = decodeDocumento(item.ArquivoXml);
        }
        await persistir(item, xml);
        documentosGravados++;
      } catch (e) {
        erros.push(`NSU ${nsuItem}: ${e.message}`);
      }
    }

    // Cinto: sem avanço → para (evita loop infinito caso a API devolva o mesmo lote).
    if (maiorNsu <= cursorAtual) {
      alertas.push(`Lote não avançou o cursor (max NSU=${maiorNsu} ≤ cursor=${cursorAtual}). Parando.`);
      motivoParada = 'estagnacao';
      break;
    }

    // Avança cursor pra (maior NSU do lote) + 1
    const novoCursor = maiorNsu;
    atualizarCursor(novoCursor);
    lotesProcessados++;

    if (intervaloMs > 0) await sleep(intervaloMs);
  }

  const mediaLote = tamanhosLote.length > 0
    ? Math.round(tamanhosLote.reduce((a, b) => a + b, 0) / tamanhosLote.length)
    : 0;
  const maiorLote = tamanhosLote.length > 0 ? Math.max(...tamanhosLote) : 0;

  return {
    lotes: lotesProcessados,
    documentos: documentosGravados,
    cursorFinal: Number(lerCursor()),
    motivoParada,
    erros,
    alertas,
    mediaLote,
    maiorLote,
  };
}

/**
 * Orquestrador de alto nível: carrega cert da empresa, monta cliente real,
 * cria persistência ligada ao SQLite e dispara o loop.
 *
 * @param {number} empresaId
 * @param {object} [opts]
 */
export async function distribuirPorEmpresa(empresaId, opts = {}) {
  const empresa = empresasRepo.findById.get(empresaId);
  if (!empresa) throw new Error(`Empresa ${empresaId} não encontrada`);
  if (!empresa.ativa) throw new Error(`Empresa ${empresa.cnpj} está inativa`);

  const lock = empresasRepo.tryAcquireLock.run(empresa.id);
  if (lock.changes === 0) {
    throw new Error(
      `Empresa ${empresa.cnpj} já tem sync em andamento. ` +
      `Se for falso positivo, rode: nfse empresa:unlock --id ${empresa.id}`,
    );
  }

  cursorRepo.ensure.run(empresa.cnpj);
  const ambiente = empresa.ambiente === 'producao' ? 'producao' : 'homologacao';
  const log = logsRepo.start.run(empresa.id, cursorRepo.get.get(empresa.cnpj).ultimo_nsu);

  let cliente;
  let resultado;
  let erroGeral = null;
  try {
    const pfxBuffer = cofre.abrirPfx(empresa.cert_path);
    const pfxPass = cofre.abrirSenhaPfx(empresa.cert_pass_enc);
    const { cert, key } = await pfxParaPemCacheado(pfxBuffer, pfxPass);
    cliente = new AdnContribuintesCliente({
      cert, key, ambiente,
      onRetry: ({ tentativa, max, esperandoMs, motivo, status }) => {
        // Log amigável em pt-BR pro console preto E pro sync_logs (via API /api/logs).
        const msg = `⚠ ${motivo}. Tentativa ${tentativa}/${max} — aguardando ${(esperandoMs/1000).toFixed(1)}s antes de tentar de novo…`;
        console.log(`[ADN ${empresa.cnpj}] ${msg}`);
        // Avisa o servidor pra emitir broadcast (se houver canal)
        if (typeof globalThis.__pacserviceRetryListener === 'function') {
          try { globalThis.__pacserviceRetryListener({ cnpj: empresa.cnpj, razao: empresa.razao_social, tentativa, max, motivo, status }); } catch {}
        }
      },
    });

    resultado = await loopDistribuicao({
      cliente,
      cnpj: empresa.cnpj,
      lerCursor: () => cursorRepo.get.get(empresa.cnpj)?.ultimo_nsu || 0,
      atualizarCursor: (novo) => cursorRepo.setUltimo.run(novo, empresa.cnpj),
      persistir: (item, xml) => persistirItem(empresa, item, xml),
      opts,
    });
  } catch (e) {
    erroGeral = e.message;
    if (/Unsupported PKCS12|legacy/i.test(e.message)) {
      erroGeral = `${e.message} — Certificado ICP-Brasil A1 usa algoritmos legados (3DES/RC2/PBE-SHA1) que o OpenSSL 3 desabilita por padrão. Solução: rode o servidor com 'npm run server' (já inclui --openssl-legacy-provider) em vez de 'server:strict', ou exporte: NODE_OPTIONS=--openssl-legacy-provider`;
    }
  } finally {
    if (cliente) cliente.destroy();
    empresasRepo.releaseLock.run(empresa.id);
  }

  const totalDocs = resultado?.documentos || 0;
  const cursorFinal = resultado?.cursorFinal || 0;
  const motivo = erroGeral || resultado?.motivoParada || 'desconhecido';
  const errosArr = resultado?.erros || [];
  const status = erroGeral || errosArr.length > 0 ? 'erro' : 'sucesso';
  const erroMsg = erroGeral || (errosArr.length > 0 ? errosArr.join(' | ').slice(0, 500) : null);

  logsRepo.finish.run(totalDocs, cursorFinal, status, erroMsg, log.lastInsertRowid);

  const batchInfo = resultado?.lotes > 0
    ? ` · ${resultado.lotes} lote(s) · médio ${resultado.mediaLote} · maior ${resultado.maiorLote}`
    : '';
  console.log(
    `✓ ${empresa.cnpj}: ${totalDocs} docs, cursor → ${cursorFinal}, ` +
    `motivo=${motivo}${batchInfo}${errosArr.length ? `, ${errosArr.length} erro(s)` : ''}`,
  );
  return resultado || { lotes: 0, documentos: 0, cursorFinal, motivoParada: motivo, erros: errosArr, alertas: [] };
}

/**
 * Persistência por item: grava XML em disco + linha no SQLite (idempotente via UNIQUE(cnpj, nsu)).
 */
function persistirItem(empresa, item, xml) {
  const dir = join(DOCS_DIR, empresa.cnpj);
  mkdirSync(dir, { recursive: true });
  const nome = (item.ChaveAcesso || `nsu-${item.NSU}`) + '.xml';
  const xmlPath = join(dir, nome);
  if (typeof xml === 'string' && xml.length > 0) {
    writeFileSync(xmlPath, xml, 'utf8');
  }
  documentosRepo.insert.run(
    empresa.cnpj,
    Number(item.NSU),
    item.ChaveAcesso || null,
    item.TipoDocumento || null,
    item.TipoEvento || null,
    item.DataHoraGeracao || null,
    xmlPath,
    'recebido',
  );
}

function truncar(s, n = 300) {
  if (typeof s !== 'string') return '';
  return s.length > n ? s.slice(0, n) + '...' : s;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}
