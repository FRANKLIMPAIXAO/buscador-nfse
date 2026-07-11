// src/jobs/auto-sync.js
// Auto-buscar ao iniciar: ao abrir o app, atualiza em background as NFS-e (ADN) de todas as
// empresas ativas. TRAVA DE TEMPO: pula quem já foi atualizado nas últimas N horas
// (PACSERVICE_AUTOSYNC_HORAS, default 6) — evita bloqueio 656 ao reabrir o app.
import { empresasRepo } from '../db/index.js';
import { distribuirPorEmpresa } from '../adn/distribuicao.js';

const THROTTLE_H = Number(process.env.PACSERVICE_AUTOSYNC_HORAS || 6);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

globalThis.__pacserviceAutoSync = globalThis.__pacserviceAutoSync || { rodando: false, total: 0, feitos: 0, atual: null, iniciadoEm: null, fim: null, msg: null };
function setStatus(s) { globalThis.__pacserviceAutoSync = { ...globalThis.__pacserviceAutoSync, ...s }; }
export function autoSyncStatus() { return globalThis.__pacserviceAutoSync; }

/** true se a empresa precisa de auto-sync (nunca sincronizada ou fora da janela de trava). */
function precisaSync(empresa) {
  const last = empresa.ultimo_auto_sync;
  if (!last) return true;
  const t = new Date(String(last).replace(' ', 'T') + 'Z').getTime(); // datetime('now') = UTC
  if (!Number.isFinite(t)) return true;
  return (Date.now() - t) >= THROTTLE_H * 3600_000;
}

/**
 * Dispara o auto-buscar de todas as empresas ativas (em série, educado com a SEFAZ).
 * Idempotente: se já estiver rodando, não inicia outro.
 */
export async function autoSyncAoIniciar({ forcar = false } = {}) {
  if (globalThis.__pacserviceAutoSync.rodando) return;
  let ativas = [];
  try { ativas = empresasRepo.findAtivas.all(); } catch (e) { console.warn(`[auto-sync] sem empresas: ${e.message}`); return; }
  // forcar=true (botão "Buscar todas as empresas") ignora a trava de tempo e roda TODAS as ativas.
  const alvo = forcar ? ativas : ativas.filter(precisaSync);
  if (!alvo.length) {
    setStatus({ rodando: false, total: 0, feitos: 0, atual: null, fim: new Date().toISOString(), msg: 'tudo atualizado recentemente' });
    console.log('[auto-sync] nada a fazer (todas atualizadas nas últimas ' + THROTTLE_H + 'h)');
    return;
  }
  setStatus({ rodando: true, total: alvo.length, feitos: 0, atual: null, iniciadoEm: new Date().toISOString(), fim: null, msg: null });
  console.log(`[auto-sync] iniciando: ${alvo.length} empresa(s) (NFS-e)`);

  for (const emp of alvo) {
    setStatus({ atual: emp.razao_social });
    try {
      await distribuirPorEmpresa(emp.id).catch((e) => console.warn(`[auto-sync] ADN ${emp.cnpj}: ${e.message}`));
      try { empresasRepo.setUltimoAutoSync.run(emp.id); } catch {}
    } catch (e) { console.warn(`[auto-sync] ${emp.cnpj}: ${e.message}`); }
    setStatus({ feitos: (globalThis.__pacserviceAutoSync.feitos || 0) + 1 });
    await sleep(1500); // pausa entre empresas — educado com a SEFAZ
  }

  setStatus({ rodando: false, atual: null, fim: new Date().toISOString(), msg: 'concluído' });
  console.log('[auto-sync] concluído.');
}
