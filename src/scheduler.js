import cron from 'node-cron';
// import 'dotenv/config'; // removido — pkg embute .env do snapshot. Em dev use: node --env-file=.env
import { sincronizarTodas } from './nfse/distribuicao.js';

const expr = process.env.NFSE_SCHEDULE_CRON || '0 3 1 * *';

if (!cron.validate(expr)) {
  console.error(`Cron inválido: ${expr}`);
  process.exit(1);
}

console.log(`Agendador iniciado. Cron: ${expr}`);
console.log('Pressione Ctrl+C para parar.');

cron.schedule(expr, async () => {
  console.log(`\n[${new Date().toISOString()}] Executando sincronização agendada`);
  try {
    await sincronizarTodas();
  } catch (e) {
    console.error('Erro na execução agendada:', e);
  }
});
