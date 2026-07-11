import { readFileSync } from 'node:fs';
import JSZip from 'jszip';
import { extractMetaPlus } from '../nfse/parser.js';
import {
  db,
  empresasRepo,
  documentosRepo,
} from '../db/index.js';

/**
 * Exportador "Domínio" — gera ZIP com XMLs organizados pro contador
 * importar direto no Sistema Domínio (módulo Escrita Fiscal / Onvio).
 *
 * Diferencial vs entregas cruas:
 *   - XMLs renomeados pra "AAAA-MM-DD_NF-1234_Contraparte.xml" (achável a olho)
 *   - Subpastas por papel: recebidas/ e emitidas/
 *   - manifest.csv dentro do ZIP com resumo da apuração (chave, valor, ISS, retenções)
 *   - Filtros: ator, canceladas s/n, range de datas dentro da competência
 */

/**
 * @typedef {Object} GerarOpts
 * @property {string} cnpj                CNPJ da empresa (apenas dígitos)
 * @property {string} competencia         'YYYY-MM'
 * @property {'recebidas'|'emitidas'|'todas'} [ator='todas']
 * @property {boolean} [incluirCanceladas=true]
 * @property {boolean} [incluirEventos=false]   Eventos do ADN (cancelamento, substituição) viram XMLs separados
 * @property {string}  [deDataEmissao]    'YYYY-MM-DD' opcional para limitar dentro da competência
 * @property {string}  [ateDataEmissao]   idem
 */

/**
 * Monta o ZIP em memória e devolve { buffer, totais, manifest }.
 * Não escreve em disco — o caller decide (HTTP response, file, etc).
 *
 * @param {GerarOpts} opts
 */
export async function gerarPacoteDominio(opts) {
  const {
    cnpj,
    competencia,
    ator = 'todas',
    incluirCanceladas = true,
    incluirEventos = false,
    deDataEmissao = null,
    ateDataEmissao = null,
  } = opts;

  if (!/^\d{14}$/.test(cnpj || '')) throw new Error(`cnpj inválido: ${cnpj}`);
  if (!/^\d{4}-\d{2}$/.test(competencia || '')) throw new Error(`competencia inválida: ${competencia}`);

  const empresa = empresasRepo.findByCnpj.get(cnpj);
  if (!empresa) throw new Error(`empresa ${cnpj} não cadastrada`);

  // Filtros de tipo_documento via SQL — não vale puxar tudo pra memória sem necessidade.
  const filtros = ['cnpj = ?'];
  const params = [cnpj];
  if (!incluirEventos) {
    filtros.push("(tipo_documento IS NULL OR upper(tipo_documento) != 'EVENTO')");
  }
  const sql = `
    SELECT nsu, chave_acesso, tipo_documento, tipo_evento,
           data_hora_geracao, xml_path
      FROM documentos
     WHERE ${filtros.join(' AND ')}
     ORDER BY nsu ASC
  `;
  const docs = db.prepare(sql).all(...params);

  const zip = new JSZip();
  const manifestLinhas = [];
  const totais = {
    totalArquivos: 0, recebidas: 0, emitidas: 0, eventos: 0, canceladas: 0,
    valorTotal: 0, issTotal: 0, irrfTotal: 0, csrfTotal: 0, inssTotal: 0,
    pulados: [],
  };

  for (const d of docs) {
    let xml;
    try {
      xml = readFileSync(d.xml_path, 'utf8');
    } catch (e) {
      totais.pulados.push({ nsu: d.nsu, motivo: `xml não encontrado em ${d.xml_path}` });
      continue;
    }

    // Eventos viram XMLs simples na pasta /eventos/ se incluirEventos=true
    if (String(d.tipo_documento || '').toUpperCase() === 'EVENTO') {
      const nomeEv = `eventos/${(d.chave_acesso || `nsu-${d.nsu}`).slice(0, 50)}.xml`;
      zip.file(nomeEv, xml);
      totais.eventos++;
      totais.totalArquivos++;
      manifestLinhas.push(linhaManifestEvento(d, xml));
      continue;
    }

    const meta = extractMetaPlus(xml);
    if (meta._parseError) {
      totais.pulados.push({ nsu: d.nsu, motivo: `parse XML: ${meta._parseError}` });
      continue;
    }

    // O ADN às vezes devolve EVENTOS marcados como tipo_documento='NFSE' no banco.
    // Detectamos pelo root XML (`<infEvento>`) e tratamos consistentemente.
    if (meta._tipoRaiz === 'evento') {
      if (!incluirEventos) {
        totais.eventos++;
        continue;
      }
      const nomeEv = `eventos/${(meta.chaveAcesso || `nsu-${d.nsu}`).slice(0, 50)}_evt-${meta.tipoEvento || 'na'}.xml`;
      zip.file(nomeEv, xml);
      totais.eventos++;
      totais.totalArquivos++;
      manifestLinhas.push(linhaManifestEvento(d, xml));
      continue;
    }

    const papel = classificarAtor(meta, cnpj);
    if (ator !== 'todas' && papel !== ator) continue;

    // Cancelada? — flag vinda do portal scraper (cancelada=1) ou via evento (não cobrimos aqui ainda)
    // Como cancelada está em `notas` (não em `documentos`), tratamos só o que dá pra inferir do XML.
    // Esse filtro fica pro futuro quando reconciliarmos via /Visualizar/.
    if (!incluirCanceladas) {
      // Heurística: se houver tag evento de cancelamento dentro do XML (raro), pular.
      if (/<.*Evento.*Cancel.*>/i.test(xml)) {
        totais.canceladas++;
        continue;
      }
    }

    if (deDataEmissao && meta.dhEmissao && meta.dhEmissao.slice(0, 10) < deDataEmissao) continue;
    if (ateDataEmissao && meta.dhEmissao && meta.dhEmissao.slice(0, 10) > ateDataEmissao) continue;

    // Filtro de competência por dhEmissao (slice YYYY-MM)
    if (meta.dhEmissao && meta.dhEmissao.slice(0, 7) !== competencia) {
      // Permite quando o doc tem `data_hora_geracao` da competência mesmo que emi não bata
      const dhgComp = (d.data_hora_geracao || '').slice(0, 7);
      if (dhgComp !== competencia) continue;
    }

    const nome = nomeArquivoHumano(meta, papel);
    const pasta = papel === 'prestador' ? 'emitidas' : 'recebidas';
    zip.file(`${pasta}/${nome}`, xml);

    if (papel === 'prestador') totais.emitidas++;
    else totais.recebidas++;
    totais.totalArquivos++;
    totais.valorTotal += meta.valorServico || 0;
    totais.issTotal += meta.valorISS || 0;
    totais.irrfTotal += meta.retencoes?.irrf || 0;
    totais.csrfTotal += meta.retencoes?.csrf || 0;
    totais.inssTotal += meta.retencoes?.inss || 0;
    manifestLinhas.push(linhaManifestNota(d, meta, papel));
  }

  // Manifest CSV (UTF-8 com BOM pra Excel abrir certo)
  const csvHeader = [
    'pasta', 'tipo', 'nsu', 'chave_acesso', 'numero_nfse', 'serie',
    'data_emissao', 'cnpj_prestador', 'nome_prestador',
    'cnpj_tomador', 'nome_tomador', 'municipio_incidencia',
    'codigo_tributacao_nacional', 'cnae', 'discriminacao',
    'valor_servico', 'base_iss', 'aliquota_iss', 'valor_iss', 'iss_retido',
    'irrf', 'pis', 'cofins', 'csll', 'csrf', 'inss', 'valor_liquido',
  ].join(';');
  const csvBody = manifestLinhas.map((l) => l.join(';')).join('\n');
  const csv = '﻿' + csvHeader + '\n' + csvBody + '\n';
  zip.file('manifest.csv', csv);

  // README curto dentro do ZIP
  const readme = [
    `Pacote NFS-e — ${empresa.razao_social}`,
    `CNPJ: ${cnpj}`,
    `Competência: ${competencia}`,
    `Gerado em: ${new Date().toISOString()}`,
    ``,
    `Resumo:`,
    `  ${totais.emitidas} NFS-e emitidas (prestador)`,
    `  ${totais.recebidas} NFS-e recebidas (tomador)`,
    incluirEventos ? `  ${totais.eventos} eventos` : '',
    !incluirCanceladas ? `  ${totais.canceladas} canceladas excluídas` : '',
    totais.pulados.length ? `  ${totais.pulados.length} XML(s) pulados (ver console)` : '',
    ``,
    `Valores agregados:`,
    `  Serviço:    R$ ${totais.valorTotal.toFixed(2)}`,
    `  ISS:        R$ ${totais.issTotal.toFixed(2)}`,
    `  IRRF:       R$ ${totais.irrfTotal.toFixed(2)}`,
    `  CSRF:       R$ ${totais.csrfTotal.toFixed(2)}`,
    `  INSS:       R$ ${totais.inssTotal.toFixed(2)}`,
    ``,
    `Estrutura do ZIP:`,
    `  emitidas/<data>_NF-<num>_<tomador>.xml`,
    `  recebidas/<data>_NF-<num>_<prestador>.xml`,
    `  manifest.csv  ← resumo tabular pra conferência`,
    ``,
    `Para importar no Domínio: extraia o ZIP e aponte a pasta no módulo Escrita Fiscal.`,
  ].filter(Boolean).join('\n');
  zip.file('README.txt', readme);

  const buffer = await zip.generateAsync({
    type: 'nodebuffer',
    compression: 'DEFLATE',
    compressionOptions: { level: 6 },
  });

  return { buffer, totais, nomeArquivo: `nfse_${cnpj}_${competencia}.zip` };
}

// ============================================
// Helpers
// ============================================
function classificarAtor(meta, cnpj) {
  if (meta.cnpjPrestador === cnpj) return 'prestador';
  if (meta.cnpjTomador === cnpj) return 'tomador';
  return 'intermediario';
}

function sanitizarNome(s, max = 30) {
  return String(s || '')
    .normalize('NFD').replace(/[̀-ͯ]/g, '') // tira acentos
    .replace(/[^A-Za-z0-9 _-]/g, '')                   // só ascii seguro
    .replace(/\s+/g, '-')
    .slice(0, max)
    .replace(/-+$/, '') || 'NA';
}

function nomeArquivoHumano(meta, papel) {
  const data = (meta.dhEmissao || '').slice(0, 10) || 'sem-data';
  const num = meta.numeroNFSe || meta.numeroDPS || 'sem-num';
  const contraparte = papel === 'prestador' ? meta.nomeTomador : meta.nomePrestador;
  const cp = sanitizarNome(contraparte);
  return `${data}_NF-${num}_${cp}.xml`;
}

function linhaManifestNota(d, meta, papel) {
  const pasta = papel === 'prestador' ? 'emitidas' : 'recebidas';
  return [
    pasta, 'NFSE', d.nsu, meta.chaveAcesso || d.chave_acesso || '',
    meta.numeroNFSe || '', meta.serieDPS || '',
    (meta.dhEmissao || '').slice(0, 10),
    meta.cnpjPrestador || '', csvEscape(meta.nomePrestador),
    meta.cnpjTomador || meta.cpfTomador || '', csvEscape(meta.nomeTomador),
    meta.codMunIncidencia || '',
    meta.codTribNac || '', meta.cnae || '',
    csvEscape(meta.discriminacao),
    fmtNum(meta.valorServico), fmtNum(meta.baseCalculoISS), fmtNum(meta.aliquotaISS),
    fmtNum(meta.valorISS), meta.issRetido ? 'S' : 'N',
    fmtNum(meta.retencoes?.irrf), fmtNum(meta.retencoes?.pis),
    fmtNum(meta.retencoes?.cofins), fmtNum(meta.retencoes?.csll),
    fmtNum(meta.retencoes?.csrf), fmtNum(meta.retencoes?.inss),
    fmtNum(meta.valorLiquido),
  ];
}

function linhaManifestEvento(d, xml) {
  return [
    'eventos', 'EVENTO', d.nsu, d.chave_acesso || '',
    '', '', (d.data_hora_geracao || '').slice(0, 10),
    '', '', '', '', '', '', '',
    csvEscape((d.tipo_evento || '').slice(0, 50)),
    '', '', '', '', '', '', '', '', '', '', '',
  ];
}

function csvEscape(s) {
  if (s == null) return '';
  const str = String(s).replace(/[\r\n;]/g, ' ').trim();
  return str.length > 80 ? str.slice(0, 80) : str;
}

function fmtNum(n) {
  if (n == null || !Number.isFinite(n)) return '';
  return n.toFixed(2).replace('.', ',');
}
