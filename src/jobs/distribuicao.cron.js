import cron from 'node-cron';
// import 'dotenv/config'; // removido — pkg embute .env do snapshot. Em dev use: node --env-file=.env

import { empresasRepo } from '../db/index.js';
import { distribuirPorEmpresa } from '../adn/distribuicao.js';

/**
 * Cron de distribuição ADN — itera empresas ativas, dispara loop de NSU para cada.
 *
 * Variáveis de ambiente:
 *   NFSE_ADN_CRON — expressão cron (padrão: dia 1 às 03:00)
 *
 * O lock per-empresa (sync_em_andamento) evita execuções sobrepostas se uma
 * sincronização anterior ainda estiver rodando.
 */
const schedule = process.env.NFSE_ADN_CRON || process.env.NFSE_SCHEDULE_CRON || '0 3 1 * *';

if (!cron.validate(schedule)) {
  console.error(`✗ Expressão cron inválida: "${schedule}"`);
  process.exit(1);
}

console.log(`📅 ADN cron agendado: "${schedule}" (timezone do sistema)`);

cron.schedule(schedule, async () => {
  const inicio = new Date().toISOString();
  console.log(`\n[${inicio}] cron disparado — varrendo empresas ativas`);

  const ativas = empresasRepo.findAtivas.all();
  if (ativas.length === 0) {
    console.log('  nenhuma empresa ativa, nada a fazer');
    return;
  }

  const resultados = [];
  for (const empresa of ativas) {
    try {
      const r = await distribuirPorEmpresa(empresa.id);
      resultados.push({
        cnpj: empresa.cnpj,
        razao: empresa.razao_social,
        docs: r.documentos,
        cursor: r.cursorFinal,
        motivo: r.motivoParada,
        erros: r.erros.length,
      });
    } catch (e) {
      resultados.push({
        cnpj: empresa.cnpj,
        razao: empresa.razao_social,
        docs: 0,
        cursor: '-',
        motivo: 'exception',
        erros: e.message,
      });
    }
  }

  console.log('\n=== Resumo ===');
  console.table(resultados);
});

// Mantém o processo vivo (node-cron registra mas não bloqueia o event loop).
process.stdin.resume();
console.log('Aguardando próximas execuções. Ctrl-C para parar.');
