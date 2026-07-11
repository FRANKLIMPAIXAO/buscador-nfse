#!/usr/bin/env node
// ============================================
// Auto-relançamento com --openssl-legacy-provider para comandos que abrem PFX.
// Certificados A1 ICP-Brasil usam algoritmos legados (PBE-SHA1-3DES, RC2-40) que
// o OpenSSL 3 (Node 22+) desabilita por padrão. Sem essa flag, dá "Unsupported PKCS12".
// ============================================
import { spawnSync } from 'node:child_process';
if (process.env.NFSE_LEGACY_RELAUNCH !== '1') {
  const argv = process.argv.slice(2).join(' ');
  const precisaLegacy = /^(portal:|adn:distribuir|exportar:dominio)/.test(argv);
  if (precisaLegacy) {
    const r = spawnSync(
      process.execPath,
      ['--openssl-legacy-provider', ...process.argv.slice(1)],
      { stdio: 'inherit', env: { ...process.env, NFSE_LEGACY_RELAUNCH: '1' } },
    );
    process.exit(r.status || 0);
  }
}

import { Command } from 'commander';
import { existsSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
// import 'dotenv/config'; // removido — pkg embute .env do snapshot. Em dev use: node --env-file=.env

import { empresasRepo, notasRepo, logsRepo, cursorRepo, documentosRepo, initDb } from '../db/index.js';
import { encrypt, encryptPfxFile } from '../crypto/index.js';
import { sincronizarEmpresa, sincronizarTodas } from '../nfse/distribuicao.js';
import { baixarPorEmpresa } from '../portal/baixar.js';
import { distribuirPorEmpresa } from '../adn/distribuicao.js';
import { gerarPacoteDominio } from '../exportador/dominio.js';
import { writeFileSync } from 'node:fs';

const AMBIENTES_VALIDOS = ['homologacao', 'producao'];

/**
 * Lê uma senha do stdin sem ecoar caracteres (mostra '*' por tecla).
 * Se stdin não for TTY (ex: pipe em CI), cai para readline normal e avisa.
 */
function promptPassword(promptText) {
  return new Promise((resolveP, rejectP) => {
    if (!stdin.isTTY) {
      const rl = createInterface({ input: stdin, output: stdout });
      console.warn('⚠ stdin não é TTY — senha será lida sem mascaramento.');
      rl.question(promptText).then((s) => {
        rl.close();
        resolveP(s);
      }, rejectP);
      return;
    }
    stdout.write(promptText);
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');
    let buf = '';
    const onData = (ch) => {
      switch (ch) {
        case '\n':
        case '\r':
        case '\u0004': // Ctrl-D
          stdin.setRawMode(false);
          stdin.pause();
          stdin.removeListener('data', onData);
          stdout.write('\n');
          resolveP(buf);
          return;
        case '\u0003': // Ctrl-C
          stdin.setRawMode(false);
          stdin.pause();
          stdin.removeListener('data', onData);
          stdout.write('\n');
          rejectP(new Error('Cancelado'));
          return;
        case '\b': // Backspace
        case '\u007f':
          if (buf.length > 0) {
            buf = buf.slice(0, -1);
            stdout.write('\b \b');
          }
          return;
        default:
          buf += ch;
          stdout.write('*');
      }
    };
    stdin.on('data', onData);
  });
}

const program = new Command();
program
  .name('nfse')
  .description('Robô interno para download automático de NFS-e via Portal Nacional (ADN)')
  .version('0.1.0');

// ----------- init-db -----------
program
  .command('init-db')
  .description('Cria as tabelas do banco SQLite')
  .action(() => {
    initDb();
  });

// ----------- empresa add -----------
program
  .command('empresa:add')
  .description('Cadastra uma empresa com certificado A1 (.pfx)')
  .requiredOption('--cnpj <cnpj>', 'CNPJ da empresa (apenas dígitos)')
  .requiredOption('--razao <razao>', 'Razão social')
  .requiredOption('--cert <path>', 'Caminho para o arquivo .pfx')
  .option('--ambiente <ambiente>', 'homologacao | producao', process.env.NFSE_DEFAULT_AMBIENTE || 'homologacao')
  .action(async (opts) => {
    if (!AMBIENTES_VALIDOS.includes(opts.ambiente)) {
      console.error(`Ambiente inválido: "${opts.ambiente}". Use ${AMBIENTES_VALIDOS.join(' | ')}.`);
      process.exit(1);
    }

    const cnpjLimpo = opts.cnpj.replace(/\D/g, '');
    if (cnpjLimpo.length !== 14) {
      console.error('CNPJ deve ter 14 dígitos.');
      process.exit(1);
    }

    const certSrc = resolve(opts.cert);
    if (!existsSync(certSrc)) {
      console.error(`Certificado não encontrado: ${certSrc}`);
      process.exit(1);
    }

    const senha = await promptPassword(`Senha do certificado .pfx para ${cnpjLimpo}: `);

    if (!senha) {
      console.error('Senha vazia.');
      process.exit(1);
    }

    // Criptografa e salva o .pfx no diretório central
    const { CERTS_DIR } = await import('../paths.js');
    mkdirSync(CERTS_DIR, { recursive: true });
    const destPath = join(CERTS_DIR, `${cnpjLimpo}.pfx.enc`);
    encryptPfxFile(certSrc, destPath);

    // Criptografa a senha
    const senhaEnc = encrypt(Buffer.from(senha, 'utf8'));

    try {
      empresasRepo.insert.run(cnpjLimpo, opts.razao, destPath, senhaEnc, opts.ambiente);
      console.log(`✓ Empresa ${opts.razao} (${cnpjLimpo}) cadastrada — ambiente ${opts.ambiente}`);
    } catch (e) {
      if (e.message.includes('UNIQUE')) {
        console.error(`Empresa com CNPJ ${cnpjLimpo} já existe.`);
      } else {
        throw e;
      }
      process.exit(1);
    }
  });

// ----------- empresa list -----------
program
  .command('empresa:list')
  .description('Lista todas as empresas cadastradas')
  .action(() => {
    const todas = empresasRepo.findAll.all();
    if (todas.length === 0) {
      console.log('Nenhuma empresa cadastrada. Use `nfse empresa:add` para começar.');
      return;
    }
    console.table(
      todas.map((e) => ({
        id: e.id,
        cnpj: e.cnpj,
        razao: e.razao_social,
        ambiente: e.ambiente,
        ultimo_nsu: e.ultimo_nsu,
        ativa: e.ativa ? 'sim' : 'não',
        notas: notasRepo.countByEmpresa.get(e.id).total,
      })),
    );
  });

// ----------- empresa unlock -----------
program
  .command('empresa:unlock')
  .description('Libera o lock de sync de uma empresa (use só se um sync travou ou crashou)')
  .requiredOption('--id <id>', 'ID da empresa')
  .action((opts) => {
    const r = empresasRepo.releaseLock.run(parseInt(opts.id, 10));
    console.log(`✓ Lock liberado em ${r.changes} empresa(s).`);
  });

// ----------- portal:baixar (uma empresa, intervalo até 30 dias) -----------
program
  .command('portal:baixar')
  .description('Baixa XMLs (recebidas + emitidas) de uma empresa via portal nacional (mTLS). Intervalo máx 30 dias.')
  .requiredOption('--id <id>', 'ID da empresa')
  .requiredOption('--de <data>', 'Data inicial (YYYY-MM-DD)')
  .requiredOption('--ate <data>', 'Data final (YYYY-MM-DD)')
  .action(async (opts) => {
    const r = await baixarPorEmpresa(parseInt(opts.id, 10), { de: opts.de, ate: opts.ate });
    console.log(`\n→ Total baixado: ${r.totalBaixadas} XMLs`);
    if (r.erro) {
      console.error(`Com erro: ${r.erro}`);
      process.exit(1);
    }
  });

// ----------- portal:baixar:competencia (uma empresa, mês inteiro) -----------
program
  .command('portal:baixar:competencia')
  .description('Baixa o mês inteiro de uma empresa (YYYY-MM). Divide automaticamente em janelas de 30 dias se necessário.')
  .requiredOption('--id <id>', 'ID da empresa')
  .requiredOption('--competencia <yyyy-mm>', 'Competência alvo (ex: 2026-04)')
  .action(async (opts) => {
    if (!/^\d{4}-\d{2}$/.test(opts.competencia)) {
      console.error('Competência inválida. Use YYYY-MM (ex: 2026-04).');
      process.exit(1);
    }
    const [ano, mes] = opts.competencia.split('-').map(Number);
    const ultimoDia = new Date(Date.UTC(ano, mes, 0)).getUTCDate();
    const de = `${opts.competencia}-01`;
    const ate = `${opts.competencia}-${String(ultimoDia).padStart(2, '0')}`;
    const r = await baixarPorEmpresa(parseInt(opts.id, 10), { de, ate });
    console.log(`\n→ Competência ${opts.competencia}: ${r.totalBaixadas} XMLs`);
    if (r.erro) {
      console.error(`Com erro: ${r.erro}`);
      process.exit(1);
    }
  });

// ----------- portal:baixar:todas (todas as empresas ativas, uma competência) -----------
program
  .command('portal:baixar:todas')
  .description('Baixa a competência (YYYY-MM) de TODAS as empresas ativas.')
  .requiredOption('--competencia <yyyy-mm>', 'Competência alvo (ex: 2026-04)')
  .action(async (opts) => {
    if (!/^\d{4}-\d{2}$/.test(opts.competencia)) {
      console.error('Competência inválida. Use YYYY-MM.');
      process.exit(1);
    }
    const [ano, mes] = opts.competencia.split('-').map(Number);
    const ultimoDia = new Date(Date.UTC(ano, mes, 0)).getUTCDate();
    const de = `${opts.competencia}-01`;
    const ate = `${opts.competencia}-${String(ultimoDia).padStart(2, '0')}`;

    const ativas = empresasRepo.findAtivas.all();
    if (ativas.length === 0) {
      console.log('Nenhuma empresa ativa.');
      return;
    }
    const resultado = [];
    for (const e of ativas) {
      try {
        const r = await baixarPorEmpresa(e.id, { de, ate });
        resultado.push({ empresa: e.razao_social, cnpj: e.cnpj, baixadas: r.totalBaixadas, erro: r.erro || '' });
      } catch (err) {
        resultado.push({ empresa: e.razao_social, cnpj: e.cnpj, baixadas: 0, erro: err.message });
      }
    }
    console.log('\n=== Resultado ===');
    console.table(resultado);
  });

// ============================================
// ADN Contribuinte (distribuição NSU oficial)
// ============================================

// ----------- adn:distribuir (uma empresa) -----------
program
  .command('adn:distribuir')
  .description('Roda o loop de distribuição ADN para UMA empresa.')
  .requiredOption('--id <id>', 'ID da empresa')
  .option('--max-lotes <n>', 'Máximo de lotes por execução', '200')
  .option('--intervalo <ms>', 'Pausa entre chamadas (ms)', '300')
  .action(async (opts) => {
    const r = await distribuirPorEmpresa(parseInt(opts.id, 10), {
      maxLotes: parseInt(opts.maxLotes, 10),
      intervaloMs: parseInt(opts.intervalo, 10),
    });
    console.log(`\n→ ${r.documentos} documento(s) gravado(s). Cursor final: ${r.cursorFinal}. Motivo parada: ${r.motivoParada}.`);
    if (r.erros?.length) {
      console.error(`\n${r.erros.length} erro(s):`);
      r.erros.forEach((e) => console.error(`  - ${e}`));
      process.exit(1);
    }
  });

// ----------- adn:distribuir:todas -----------
program
  .command('adn:distribuir:todas')
  .description('Roda o loop ADN para TODAS as empresas ativas.')
  .option('--max-lotes <n>', 'Máximo de lotes por empresa', '200')
  .option('--intervalo <ms>', 'Pausa entre chamadas (ms)', '300')
  .action(async (opts) => {
    const ativas = empresasRepo.findAtivas.all();
    if (ativas.length === 0) {
      console.log('Nenhuma empresa ativa.');
      return;
    }
    const linhas = [];
    for (const e of ativas) {
      try {
        const r = await distribuirPorEmpresa(e.id, {
          maxLotes: parseInt(opts.maxLotes, 10),
          intervaloMs: parseInt(opts.intervalo, 10),
        });
        linhas.push({
          cnpj: e.cnpj,
          docs: r.documentos,
          cursor: r.cursorFinal,
          motivo: r.motivoParada,
          erros: r.erros.length,
        });
      } catch (err) {
        linhas.push({ cnpj: e.cnpj, docs: 0, cursor: '-', motivo: 'exception', erros: err.message.slice(0, 40) });
      }
    }
    console.log('\n=== Resultado ===');
    console.table(linhas);
  });

// ----------- adn:cursor (mostra cursor de uma empresa) -----------
program
  .command('adn:cursor')
  .description('Mostra o cursor NSU atual de uma empresa.')
  .requiredOption('--id <id>', 'ID da empresa')
  .action((opts) => {
    const empresa = empresasRepo.findById.get(parseInt(opts.id, 10));
    if (!empresa) {
      console.error(`Empresa ${opts.id} não encontrada.`);
      process.exit(1);
    }
    cursorRepo.ensure.run(empresa.cnpj);
    const c = cursorRepo.get.get(empresa.cnpj);
    const totalDocs = documentosRepo.countByCnpj.get(empresa.cnpj).total;
    console.log(`${empresa.cnpj} (${empresa.razao_social})`);
    console.log(`  ultimo_nsu:    ${c.ultimo_nsu}`);
    console.log(`  atualizado_em: ${c.atualizado_em}`);
    console.log(`  total_docs:    ${totalDocs}`);
  });

// ----------- adn:cursor:reset -----------
program
  .command('adn:cursor:reset')
  .description('Reseta o cursor NSU de uma empresa para um valor específico (default 0). Use com cuidado.')
  .requiredOption('--id <id>', 'ID da empresa')
  .option('--nsu <n>', 'Novo valor do cursor', '0')
  .action((opts) => {
    const empresa = empresasRepo.findById.get(parseInt(opts.id, 10));
    if (!empresa) {
      console.error(`Empresa ${opts.id} não encontrada.`);
      process.exit(1);
    }
    cursorRepo.ensure.run(empresa.cnpj);
    const novo = Math.max(0, parseInt(opts.nsu, 10) || 0);
    cursorRepo.reset.run(novo, empresa.cnpj);
    console.log(`✓ Cursor de ${empresa.cnpj} resetado para ${novo}.`);
  });

// ----------- exportar:dominio -----------
program
  .command('exportar:dominio')
  .description('Gera ZIP com XMLs organizados para importação no Domínio (XML direto).')
  .requiredOption('--id <id>', 'ID da empresa')
  .requiredOption('--competencia <yyyy-mm>', 'Competência YYYY-MM')
  .option('--ator <ator>', 'recebidas | emitidas | todas', 'todas')
  .option('--sem-canceladas', 'Excluir notas canceladas')
  .option('--com-eventos', 'Incluir eventos (cancelamento, substituição) numa subpasta /eventos/')
  .option('--dest <path>', 'Caminho do .zip de saída', null)
  .action(async (opts) => {
    const empresa = empresasRepo.findById.get(parseInt(opts.id, 10));
    if (!empresa) { console.error(`Empresa ${opts.id} não encontrada`); process.exit(1); }
    const { buffer, totais, nomeArquivo } = await gerarPacoteDominio({
      cnpj: empresa.cnpj,
      competencia: opts.competencia,
      ator: opts.ator,
      incluirCanceladas: !opts.semCanceladas,
      incluirEventos: !!opts.comEventos,
    });
    const dest = opts.dest || nomeArquivo;
    writeFileSync(dest, buffer);
    console.log(`✓ ${dest} (${buffer.length} bytes)`);
    console.log(`  ${totais.totalArquivos} arquivos — ${totais.emitidas} emitidas, ${totais.recebidas} recebidas`);
    console.log(`  R$ ${totais.valorTotal.toFixed(2)} serviço · R$ ${totais.issTotal.toFixed(2)} ISS · R$ ${totais.irrfTotal.toFixed(2)} IRRF · R$ ${totais.csrfTotal.toFixed(2)} CSRF`);
    if (totais.pulados.length) console.warn(`  ⚠ ${totais.pulados.length} XML pulado(s) — rode com NFSE_DEBUG=1 pra detalhes`);
  });

// ----------- sync (LEGADO — loop NSU não suportado pela API atual) -----------
program
  .command('sync')
  .description('[LEGADO] sincronização via loop NSU. NÃO suportado pela API atual.')
  .requiredOption('--id <id>', 'ID da empresa')
  .action(async (opts) => {
    console.warn('⚠ comando legado. APIs publicadas do Sistema Nacional NFS-e não suportam distribuição por NSU.');
    console.warn('  Use `portal:baixar` ou `portal:baixar:competencia` em vez.');
    await sincronizarEmpresa(parseInt(opts.id, 10));
  });

// ----------- sync:all (LEGADO) -----------
program
  .command('sync:all')
  .description('[LEGADO] sincroniza todas via loop NSU. NÃO suportado.')
  .action(async () => {
    console.warn('⚠ comando legado. Use `portal:baixar:todas` em vez.');
    const r = await sincronizarTodas();
    console.log('\n=== Resultado ===');
    console.table(r);
  });

// ----------- logs -----------
program
  .command('logs')
  .description('Mostra últimos logs de sincronização')
  .option('-n, --num <num>', 'quantidade', '20')
  .action((opts) => {
    const rows = logsRepo.recent.all(parseInt(opts.num, 10));
    console.table(
      rows.map((r) => ({
        empresa: r.razao_social,
        cnpj: r.cnpj,
        iniciado: r.iniciado_em,
        notas: r.notas_baixadas,
        nsu_final: r.nsu_final,
        status: r.status,
        erro: r.erro?.slice(0, 60),
      })),
    );
  });

program.parseAsync().catch((e) => {
  // Exibe só a mensagem; stack só com NFSE_DEBUG=1.
  if (process.env.NFSE_DEBUG === '1') {
    console.error(e);
  } else {
    console.error(`✗ ${e.message}`);
  }
  process.exit(1);
});
