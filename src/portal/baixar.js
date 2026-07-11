import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PortalNfseCliente } from './cliente.js';
import { parseListagem, listagemVazia } from './listagem.js';
import { CacheSituacao, persistirSituacao } from './cancelamento.js';
import { loadPfx, decrypt } from '../crypto/index.js';
import { empresasRepo, notasRepo, logsRepo } from '../db/index.js';
import { extractMeta, competenciaFromDate, determinarAtor } from '../nfse/parser.js';

import { XMLS_DIR } from '../paths.js';

/**
 * Baixa todas as NFS-e (recebidas + emitidas) de uma empresa num intervalo de datas.
 *
 * Limite do portal: 30 dias por filtro. Para intervalos maiores, chame este
 * método em ondas (orquestrador faz isso em "portal:baixar:competencia").
 *
 * @param {number} empresaId
 * @param {{ de: string, ate: string, intervaloMs?: number, maxPaginas?: number }} opts
 *   de/ate em formato 'YYYY-MM-DD' (convertidos pra DD/MM/AAAA pro portal).
 */
export async function baixarPorEmpresa(empresaId, { de, ate, intervaloMs = 250, maxPaginas = 200 } = {}) {
  validarIntervalo(de, ate);

  const empresa = empresasRepo.findById.get(empresaId);
  if (!empresa) throw new Error(`Empresa ${empresaId} não encontrada`);
  if (!empresa.ativa) throw new Error(`Empresa ${empresa.cnpj} está inativa`);

  // Lock simples — mesma mecânica do legado.
  const lockResult = empresasRepo.tryAcquireLock.run(empresa.id);
  if (lockResult.changes === 0) {
    throw new Error(
      `Empresa ${empresa.cnpj} já tem sync em andamento (iniciado em ${empresa.sync_iniciado_em}). ` +
      `Se for falso positivo, rode: nfse empresa:unlock --id ${empresa.id}`,
    );
  }

  console.log(`\n→ Baixando NFS-e de ${empresa.razao_social} (${empresa.cnpj})`);
  console.log(`  intervalo: ${de} → ${ate}`);

  const log = logsRepo.start.run(empresa.id, 0);
  let totalBaixadas = 0;
  let erro = null;

  let cliente;
  try {
    const pfxBuffer = loadPfx(empresa.cert_path);
    const pfxPass = decrypt(empresa.cert_pass_enc).toString('utf8');
    const { pfxParaPemCacheado } = await import('../crypto/pfx-loader.js');
    const { cert, key } = await pfxParaPemCacheado(pfxBuffer, pfxPass);
    cliente = new PortalNfseCliente({ cert, key });

    // ============================================
    // ETAPA 1: Login com certificado digital.
    // O portal nfse.gov.br NÃO autentica via mTLS automaticamente.
    // É preciso bater em /EmissorNacional/Certificado uma vez — esse endpoint
    // valida o cert apresentado no mTLS e seta o cookie de sessão.
    // Sem isso, /Notas/Recebidas devolve a página de login (HTML curto, sem tbody).
    // ============================================
    const loginResp = await cliente.get('/EmissorNacional/Certificado');
    if (loginResp.status !== 200) {
      throw new Error(`Login com certificado falhou (HTTP ${loginResp.status})`);
    }
    if (/login-page|login-box|class="login/i.test(loginResp.body || '')) {
      throw new Error('Login com certificado não estabeleceu sessão — verifique o cert');
    }

    const cacheSituacao = new CacheSituacao();
    for (const tipo of ['Recebidas', 'Emitidas']) {
      const n = await baixarSecao(cliente, empresa, tipo, { de, ate, intervaloMs, maxPaginas, cacheSituacao });
      console.log(`  ✓ ${tipo}: ${n} XMLs`);
      totalBaixadas += n;
    }
  } catch (e) {
    erro = e.message;
    console.error(`  ✗ Erro:`, e.message);
  } finally {
    if (cliente) cliente.destroy();
    empresasRepo.releaseLock.run(empresa.id);
  }

  logsRepo.finish.run(
    totalBaixadas,
    0, // nsu_final não se aplica nesse fluxo
    erro ? 'erro' : 'sucesso',
    erro,
    log.lastInsertRowid,
  );

  console.log(`✓ ${empresa.cnpj}: ${totalBaixadas} XMLs no intervalo ${de}→${ate}.`);
  return { totalBaixadas, erro };
}

/**
 * Baixa uma seção (Recebidas ou Emitidas) iterando páginas até esvaziar.
 */
async function baixarSecao(cliente, empresa, tipo, { de, ate, intervaloMs, maxPaginas, cacheSituacao }) {
  const params = new URLSearchParams({
    dataInicial: toBR(de),
    dataFinal: toBR(ate),
  });
  let baixadas = 0;
  for (let pg = 1; pg <= maxPaginas; pg++) {
    params.set('pg', String(pg));
    const path = `/EmissorNacional/Notas/${tipo}?${params.toString()}`;

    const { status, body } = await cliente.get(path);
    if (status !== 200) {
      throw new Error(`HTTP ${status} em /Notas/${tipo}?pg=${pg}: ${typeof body === 'string' ? body.slice(0, 200) : '<binary>'}`);
    }
    if (listagemVazia(body)) break;

    const notas = parseListagem(body);
    if (notas.length === 0) break;

    // Referer pra autenticar o download (anti-hotlink do portal).
    const refererListagem = `https://www.nfse.gov.br${path}`;
    for (const nota of notas) {
      if (!nota.xmlUrl) continue;
      try {
        await processarNota(cliente, empresa, tipo, nota, cacheSituacao, refererListagem);
        baixadas++;
      } catch (e) {
        console.warn(`    ⚠ Falha em ${nota.xmlUrl}: ${e.message}`);
      }
      if (intervaloMs > 0) await sleep(intervaloMs);
    }
  }
  return baixadas;
}

/**
 * Baixa o XML de uma nota, persiste arquivo + metadados no SQLite.
 * Idempotente: INSERT OR IGNORE em chave_acesso evita duplicação.
 */
async function processarNota(cliente, empresa, tipo, nota, cacheSituacao, refererListagem) {
  // ============================================
  // ESTRATÉGIA "DESCOBRIDOR DE CHAVES" (sem download de XML)
  // ============================================
  // O portal www.nfse.gov.br protege /Notas/Download/* atrás de WAF com TLS
  // fingerprinting — só browsers reais conseguem baixar XMLs individualmente.
  // O ADN distribui os mesmos XMLs por API REST (mTLS limpa), então NÃO precisamos
  // do XML do portal: usamos o ADN como única fonte da verdade.
  //
  // O portal serve então só como "descobridor antecipado": as chaves aparecem
  // aqui antes do ADN distribuir, e a conciliação detecta o que está pendente.
  //
  // Extraímos a chave do próprio xmlUrl (formato:
  //   /EmissorNacional/Notas/Download/NFSe/<chave-50-digitos>
  // ).

  let chave = null;
  const m = String(nota.xmlUrl || '').match(/\/(\d{40,})(?:\?|$)/);
  if (m) chave = m[1];
  if (!chave) {
    throw new Error(`não consegui extrair chave de ${nota.xmlUrl}`);
  }

  const competencia = competenciaFromDataHora(nota.dataHora);
  const ator = tipo === 'Recebidas' ? 'tomador' : 'prestador';

  // Insere chave em `notas` (idempotente via UNIQUE(chave_acesso))
  notasRepo.insert.run(
    empresa.id,
    chave,
    0, // NSU não se aplica
    ator,
    competencia,
    null, // numero_nfse — fica null, vem do XML do ADN
    null, // cnpj_prestador
    null, // cnpj_tomador
    null, // valor_servico
    `[portal]`, // xml_path placeholder
  );

  // Cancelamento via portal pode ser detectado pelo HTML da listagem (.td-situacao).
  // Nota: WAF do portal bloqueia /Visualizar/<id> também, então só persistimos
  // o que veio da listagem (suficiente pra flag).
  if (nota.isCancelada || nota.isSubstituida) {
    persistirSituacao(notasRepo, chave, {
      isCancelada: nota.isCancelada,
      isSubstituida: nota.isSubstituida,
      chaveSubstituta: null,
      dataEvento: null,
    });
  }
}

function salvarXml(empresa, competencia, tipo, meta, xml) {
  const dir = join(XMLS_DIR, empresa.cnpj, competencia || 'sem-competencia', tipo.toLowerCase());
  mkdirSync(dir, { recursive: true });
  const nome = (meta.chaveAcesso || `nota-${Date.now()}`) + '.xml';
  const full = join(dir, nome);
  writeFileSync(full, xml, 'utf8');
  return full;
}

function competenciaFromDataHora(dh) {
  // "DD/MM/AA HH:MM" -> "20YY-MM"
  if (!dh) return null;
  const m = dh.match(/^(\d{2})\/(\d{2})\/(\d{2})/);
  if (!m) return null;
  return `20${m[3]}-${m[2]}`;
}

function validarIntervalo(de, ate) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(de) || !/^\d{4}-\d{2}-\d{2}$/.test(ate)) {
    throw new Error(`Datas devem estar em YYYY-MM-DD (recebido de=${de} ate=${ate})`);
  }
  const dDe = new Date(de + 'T00:00:00Z');
  const dAte = new Date(ate + 'T00:00:00Z');
  if (dAte < dDe) throw new Error(`Intervalo inválido: ate < de`);
  const dias = Math.round((dAte - dDe) / 86_400_000);
  if (dias > 30) {
    throw new Error(`Intervalo ${dias} dias > 30. Portal limita a 30 dias por consulta — quebre em pedaços.`);
  }
}

function toBR(yyyyMmDd) {
  const [y, m, d] = yyyyMmDd.split('-');
  return `${d}/${m}/${y}`;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function hashRapido(s) {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
  return (h >>> 0).toString(36);
}
