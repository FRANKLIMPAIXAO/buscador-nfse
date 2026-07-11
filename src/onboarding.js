/**
 * Onboarding automático ao cadastrar uma empresa.
 *
 * Quando o cliente cadastra um certificado via UI, o sistema dispara
 * em background:
 *   1. ADN: distribuirPorEmpresa → baixa todo histórico (cursor 0 → fim de fila)
 *   2. Portal: roda scraper pros últimos N meses (descobre chaves)
 *   3. Sefin Nacional: auto-consulta pra resolver eventuais pendências
 *
 * Não bloqueia o cadastro. Toast de "processando..." na UI mostra o estado.
 * Status persistido em `empresas.onboarding_status` (que migration adiciona).
 */
import { distribuirPorEmpresa } from './adn/distribuicao.js';
import { baixarPorEmpresa } from './portal/baixar.js';
import { autoConsultarChavesPendentes } from './sefin/auto-consulta.js';
import { empresasRepo, db } from './db/index.js';

const MESES_HISTORICO = parseInt(process.env.NFSE_ONBOARDING_MESES || '6', 10);

/**
 * Retorna últimos N meses no formato YYYY-MM-01 + YYYY-MM-(último dia).
 * Mais recente primeiro.
 */
function ultimosMeses(qtd = 6) {
  const hoje = new Date();
  const meses = [];
  for (let i = 0; i < qtd; i++) {
    const dt = new Date(Date.UTC(hoje.getUTCFullYear(), hoje.getUTCMonth() - i, 1));
    const ano = dt.getUTCFullYear();
    const mes = dt.getUTCMonth() + 1;
    const ultimoDia = new Date(Date.UTC(ano, mes, 0)).getUTCDate();
    meses.push({
      competencia: `${ano}-${String(mes).padStart(2, '0')}`,
      de: `${ano}-${String(mes).padStart(2, '0')}-01`,
      ate: `${ano}-${String(mes).padStart(2, '0')}-${String(ultimoDia).padStart(2, '0')}`,
    });
  }
  return meses;
}

const statusUpdate = db.prepare(
  `UPDATE empresas SET onboarding_status = ?, onboarding_em = datetime('now') WHERE id = ?`,
);

/**
 * Roda o onboarding completo (não bloqueia).
 * @param {number} empresaId
 */
export async function rodarOnboardingCompleto(empresaId) {
  const empresa = empresasRepo.findById.get(empresaId);
  if (!empresa) throw new Error(`empresa ${empresaId} não cadastrada`);

  const log = (msg) => console.log(`[onboarding ${empresa.cnpj}] ${msg}`);
  const setStatus = (s) => {
    try { statusUpdate.run(s, empresaId); } catch (e) { console.warn(`[onboarding] status: ${e.message}`); }
  };

  setStatus('iniciando');
  log('início');

  // ETAPA 1: ADN completo (cursor incremental)
  try {
    setStatus('adn-historico');
    log('etapa 1: distribuirPorEmpresa (ADN histórico)');
    const r = await distribuirPorEmpresa(empresaId);
    log(`  ADN: ${r.documentos} docs · cursor=${r.cursorFinal} · motivo=${r.motivoParada}`);
  } catch (e) {
    log(`  ⚠ ADN falhou: ${e.message}`);
    // Continua mesmo assim — pode ser problema temporário, portal pode funcionar
  }

  // ETAPA 2: Portal — últimos N meses
  setStatus('portal-historico');
  const meses = ultimosMeses(MESES_HISTORICO);
  log(`etapa 2: portal scraper em ${meses.length} mês(es)`);
  for (const m of meses) {
    try {
      const r = await baixarPorEmpresa(empresaId, { de: m.de, ate: m.ate });
      log(`  portal ${m.competencia}: ${r.totalBaixadas} chave(s)`);
    } catch (e) {
      log(`  ⚠ portal ${m.competencia} falhou: ${e.message.slice(0, 80)}`);
    }
  }

  // ETAPA 3: Sefin Nacional — resolve pendências (chaves no portal não no ADN)
  try {
    setStatus('sefin-resolvendo');
    log('etapa 3: auto-consulta Sefin Nacional');
    const r = await autoConsultarChavesPendentes(empresaId);
    log(`  Sefin: ${r.sucessos}/${r.tentadas} resolvidas${r.falhas.length ? ` · ${r.falhas.length} falhas` : ''}`);
  } catch (e) {
    log(`  ⚠ Sefin falhou: ${e.message}`);
  }

  setStatus('concluido');
  log('✓ onboarding concluído');
}

/**
 * Wrapper safe para fire-and-forget no servidor HTTP.
 */
export function dispararOnboardingEmBackground(empresaId) {
  setImmediate(() => {
    rodarOnboardingCompleto(empresaId).catch((e) => {
      console.error(`[onboarding ${empresaId}] erro fatal:`, e.message);
      try { statusUpdate.run('erro', empresaId); } catch {}
    });
  });
}
