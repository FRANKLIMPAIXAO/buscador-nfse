import JSZip from 'jszip';
import { readFileSync } from 'node:fs';
import { extractMetaPlus } from '../nfse/parser.js';
import { calcularResumoFaturamento, competenciaAnterior, gerarRelatorioFaturamentoPdf } from './relatorio-faturamento.js';
import { gerarDanfseLocalPdf } from './danfse-pdf.js';

/**
 * Fechamento em lote: gera UM ZIP-mestre com uma subpasta por empresa
 * (emitidas/ recebidas/ [pdf/] + RELATORIO-FATURAMENTO.pdf), mais:
 *   - manifest-geral.csv  → uma linha por NOTA (todas as empresas)
 *   - RESUMO-GERAL.csv     → uma linha por EMPRESA (visão de apuração)
 *
 * Não toca o banco pra escrever; só LÊ documentos e XMLs. Self-contained
 * (não acopla com dominio.js pra não arriscar o export single-empresa).
 *
 * @param {object} a
 * @param {import('better-sqlite3').Database} a.db
 * @param {Array<{cnpj:string, razao_social:string}>} a.empresas
 * @param {string} a.competencia  'YYYY-MM'
 * @param {boolean} [a.incluirPdf=false]     gera DANFSe PDF de cada nota
 * @param {boolean} [a.incluirEventos=false]
 * @param {(p:{empresa:string, i:number, total:number})=>void} [a.onProgresso]
 */
export async function gerarPacoteLote({ db, empresas, competencia, incluirPdf = false, incluirEventos = false, onProgresso = null }) {
  if (!/^\d{4}-\d{2}$/.test(competencia || '')) throw new Error(`competencia inválida: ${competencia}`);

  const zip = new JSZip();
  const manifestGeral = [];
  const resumoLinhas = [];
  const resumoGeral = { empresas: 0, totalArquivos: 0, faturamento: 0, pdfsGerados: 0 };

  let i = 0;
  for (const empresa of empresas) {
    i++;
    if (!empresa || !empresa.cnpj) continue;
    if (onProgresso) { try { onProgresso({ empresa: empresa.razao_social, i, total: empresas.length }); } catch {} }

    const pasta = `${empresa.cnpj}_${sanitizar(empresa.razao_social, 40)}`;
    const docs = db.prepare(
      `SELECT nsu, chave_acesso, tipo_documento, tipo_evento, data_hora_geracao, xml_path
         FROM documentos WHERE cnpj = ? ORDER BY nsu ASC`,
    ).all(empresa.cnpj);

    let arquivos = 0;
    const pdfJobs = [];

    for (const d of docs) {
      let xml;
      try { xml = readFileSync(d.xml_path, 'utf8'); } catch { continue; }

      const ehEventoTag = String(d.tipo_documento || '').toUpperCase() === 'EVENTO';
      const meta = extractMetaPlus(xml);
      if (meta._parseError) continue;

      if (ehEventoTag || meta._tipoRaiz === 'evento') {
        if (!incluirEventos) continue;
        const compEv = (meta.dhEmissao || '').slice(0, 7) || (d.data_hora_geracao || '').slice(0, 7);
        if (compEv && compEv !== competencia) continue;
        zip.file(`${pasta}/eventos/${(meta.chaveAcesso || d.chave_acesso || ('nsu-' + d.nsu)).slice(0, 50)}.xml`, xml);
        manifestGeral.push(linhaEvento(empresa, d, meta));
        arquivos++;
        continue;
      }

      const comp = (meta.dhEmissao || '').slice(0, 7) || (d.data_hora_geracao || '').slice(0, 7);
      if (comp !== competencia) continue;

      const papel = meta.cnpjPrestador === empresa.cnpj ? 'prestador'
        : ((meta.cnpjTomador || meta.cpfTomador) === empresa.cnpj ? 'tomador' : 'intermediario');
      const sub = papel === 'prestador' ? 'emitidas' : 'recebidas';
      const nome = nomeArquivo(meta, papel);
      zip.file(`${pasta}/${sub}/${nome}`, xml);
      manifestGeral.push(linhaNota(empresa, d, meta, papel));
      arquivos++;
      if (incluirPdf) pdfJobs.push({ xml, nome: nome.replace(/\.xml$/i, '.pdf') });
    }

    // DANFSe PDF de cada nota (opcional)
    if (incluirPdf) {
      for (const j of pdfJobs) {
        try { zip.file(`${pasta}/pdf/${j.nome}`, await gerarDanfseLocalPdf(j.xml)); resumoGeral.pdfsGerados++; } catch {}
      }
    }

    // Relatório de faturamento da empresa
    const resumo = calcularResumoFaturamento({ db, empresa, competencia });
    const compAnt = competenciaAnterior(competencia);
    const fatAnt = compAnt ? calcularResumoFaturamento({ db, empresa, competencia: compAnt }).totais.faturamento : null;
    try {
      const pdf = await gerarRelatorioFaturamentoPdf({ empresa, competencia, resumo, faturamentoAnterior: fatAnt });
      zip.file(`${pasta}/RELATORIO-FATURAMENTO.pdf`, pdf);
    } catch {}

    const t = resumo.totais;
    resumoLinhas.push([
      empresa.cnpj, csvEscape(empresa.razao_social), t.notasPrestadas, t.notasTomadas,
      fmtNum(t.faturamento), fmtNum(t.issProprio + t.issRetido), fmtNum(t.irrf), fmtNum(t.csrf), fmtNum(t.inss), fmtNum(t.valorLiquido),
    ].join(';'));

    resumoGeral.empresas++;
    resumoGeral.totalArquivos += arquivos;
    resumoGeral.faturamento += t.faturamento;
  }

  // manifest-geral.csv — uma linha por nota
  const cab = ['empresa_cnpj', 'empresa_razao', 'pasta', 'tipo', 'nsu', 'chave_acesso', 'numero_nfse', 'data_emissao', 'cnpj_prestador', 'nome_prestador', 'cnpj_tomador', 'nome_tomador', 'municipio', 'lc116', 'valor_servico', 'iss', 'aliquota', 'iss_retido', 'irrf', 'csrf', 'inss', 'valor_liquido'].join(';');
  zip.file('manifest-geral.csv', '﻿' + cab + '\n' + manifestGeral.join('\n') + '\n');

  // RESUMO-GERAL.csv — uma linha por empresa (apuração)
  const cabR = ['cnpj', 'razao_social', 'notas_prestadas', 'notas_tomadas', 'faturamento', 'iss', 'irrf', 'csrf', 'inss', 'valor_liquido'].join(';');
  zip.file('RESUMO-GERAL.csv', '﻿' + cabR + '\n' + resumoLinhas.join('\n') + '\n');

  // LEIA-ME
  zip.file('LEIA-ME.txt', [
    `Fechamento em lote — competência ${competencia.split('-').reverse().join('/')}`,
    `Empresas: ${resumoGeral.empresas} · Arquivos: ${resumoGeral.totalArquivos} · Faturamento total: R$ ${resumoGeral.faturamento.toFixed(2)}`,
    incluirPdf ? `DANFSe PDF gerados: ${resumoGeral.pdfsGerados}` : '',
    ``,
    `Estrutura:`,
    `  RESUMO-GERAL.csv        ← uma linha por empresa (apuração rápida)`,
    `  manifest-geral.csv      ← uma linha por nota (todas as empresas)`,
    `  <CNPJ>_<Razão>/`,
    `     emitidas/  recebidas/  ${incluirPdf ? 'pdf/  ' : ''}RELATORIO-FATURAMENTO.pdf`,
    ``,
    `Importe os XMLs no Domínio/Onvio apontando cada subpasta no módulo Escrita Fiscal.`,
  ].filter(Boolean).join('\n'));

  const buffer = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE', compressionOptions: { level: 6 } });
  return { buffer, resumoGeral, nomeArquivo: `fechamento_${competencia}.zip` };
}

// ---- helpers ----
function sanitizar(s, max = 40) {
  return String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^A-Za-z0-9 _-]/g, '').replace(/\s+/g, '-').slice(0, max).replace(/-+$/, '') || 'NA';
}
function nomeArquivo(meta, papel) {
  const data = (meta.dhEmissao || '').slice(0, 10) || 'sem-data';
  const num = meta.numeroNFSe || meta.numeroDPS || 'sem-num';
  const cp = sanitizar(papel === 'prestador' ? meta.nomeTomador : meta.nomePrestador, 30);
  return `${data}_NF-${num}_${cp}.xml`;
}
function linhaNota(emp, d, meta, papel) {
  return [
    emp.cnpj, csvEscape(emp.razao_social), papel === 'prestador' ? 'emitidas' : 'recebidas', 'NFSE',
    d.nsu, meta.chaveAcesso || d.chave_acesso || '', meta.numeroNFSe || '', (meta.dhEmissao || '').slice(0, 10),
    meta.cnpjPrestador || '', csvEscape(meta.nomePrestador), meta.cnpjTomador || meta.cpfTomador || '', csvEscape(meta.nomeTomador),
    meta.codMunIncidencia || '', meta.codTribNac || '',
    fmtNum(meta.valorServico), fmtNum(meta.valorISS), fmtNum(meta.aliquotaISS), meta.issRetido ? 'S' : 'N',
    fmtNum(meta.retencoes?.irrf), fmtNum(meta.retencoes?.csrf), fmtNum(meta.retencoes?.inss), fmtNum(meta.valorLiquido),
  ].join(';');
}
function linhaEvento(emp, d, meta) {
  const f = new Array(22).fill('');
  f[0] = emp.cnpj; f[1] = csvEscape(emp.razao_social); f[2] = 'eventos'; f[3] = 'EVENTO';
  f[4] = d.nsu; f[5] = meta.chaveAcesso || d.chave_acesso || '';
  f[7] = (meta.dhEmissao || d.data_hora_geracao || '').slice(0, 10);
  f[13] = csvEscape((meta.tipoEvento || d.tipo_evento || '').slice(0, 40));
  return f.join(';');
}
function csvEscape(s) { if (s == null) return ''; const str = String(s).replace(/[\r\n;]/g, ' ').trim(); return str.length > 80 ? str.slice(0, 80) : str; }
function fmtNum(n) { return (n == null || !Number.isFinite(n)) ? '' : n.toFixed(2).replace('.', ','); }
