import { extractMetaPlus } from '../nfse/parser.js';

// Import estático: pkg não suporta dynamic import. pdfkit e qrcode ficam external
// no esbuild, então viram require() no bundle CJS final.
import PDFDocumentRaw from 'pdfkit';
import QRCode from 'qrcode';
const PDFDocument = PDFDocumentRaw.default || PDFDocumentRaw;

async function lazyLoadPdfKit() {
  return PDFDocument;
}

const URL_CONSULTA_PUBLICA = 'https://www.nfse.gov.br/consultapublica';

/**
 * Gera DANFSe em PDF a partir do XML.
 *
 * Visual: profissional, sem disclaimers chamativos.
 * Inclui QR Code que abre a Consulta Pública da Receita —
 * contador escaneia, cola a chave e baixa o PDF oficial assinado.
 *
 * @param {string} xml — conteúdo do XML
 * @returns {Promise<Buffer>}
 */
export async function gerarDanfseLocalPdf(xml) {
  const meta = extractMetaPlus(xml);
  if (meta._parseError) throw new Error(`parse XML: ${meta._parseError}`);
  const PDFDoc = await lazyLoadPdfKit();

  // QR Code do portal Consulta Pública (sem caixa, monocromático limpo)
  let qrPng = null;
  try {
    qrPng = await QRCode.toBuffer(URL_CONSULTA_PUBLICA, {
      errorCorrectionLevel: 'M',
      margin: 1,
      scale: 6,
      color: { dark: '#1e3a8a', light: '#ffffff' },
    });
  } catch { /* sem QR é OK — desenha sem */ }

  return new Promise((resolve, reject) => {
    const doc = new PDFDoc({
      size: 'A4',
      margin: 36,
      info: {
        Title: `DANFSe ${meta.numeroNFSe || meta.chaveAcesso || 'NFS-e'}`,
        Author: 'Buscador NFS-e',
        Subject: 'Documento Auxiliar de Nota Fiscal de Serviços Eletrônica',
      },
    });
    const chunks = [];
    doc.on('data', (c) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    desenhar(doc, meta, qrPng);
    doc.end();
  });
}

// =====================================================
// Paleta
// =====================================================
const COR_AZUL      = '#1e3a8a';
const COR_LARANJA   = '#f97316';
const COR_CINZA     = '#64748b';
const COR_CINZA_ESCURO = '#1e293b';
const COR_BORDA     = '#cbd5e1';
const COR_BG_HEAD   = '#f1f5f9';
const COR_VERDE     = '#10b981';

function desenhar(doc, m, qrPng) {
  const margem = 36;
  const largura = doc.page.width - margem * 2;
  let y = margem;

  // ============ CABEÇALHO ============
  // Faixa azul superior + nome do documento à direita
  doc.save();
  doc.rect(margem, y, largura, 64).fill(COR_AZUL);
  // Bloco do logo
  doc.rect(margem + 14, y + 14, 36, 36).fill(COR_LARANJA);
  doc.fillColor('white').fontSize(16).font('Helvetica-Bold')
    .text('PS', margem + 14, y + 25, { width: 36, align: 'center' });
  // Título central
  doc.fillColor('white').fontSize(18).font('Helvetica-Bold')
    .text('DANFSe', margem + 60, y + 14);
  doc.fontSize(10).font('Helvetica')
    .text('Documento Auxiliar da Nota Fiscal de Serviços Eletrônica', margem + 60, y + 38);
  // Lado direito: número da nota
  doc.fillColor('white').fontSize(8).font('Helvetica')
    .text('NFS-e Nº', margem + largura - 140, y + 14, { width: 130, align: 'right' });
  doc.fontSize(20).font('Helvetica-Bold')
    .text(String(m.numeroNFSe || '—'), margem + largura - 140, y + 24, { width: 130, align: 'right' });
  doc.fontSize(8).font('Helvetica')
    .text(`Série ${m.serieDPS || '—'}`, margem + largura - 140, y + 50, { width: 130, align: 'right' });
  doc.restore();
  y += 72;

  // ============ IDENTIFICAÇÃO ============
  y = caixaSecao(doc, margem, y, largura, 'Identificação', [
    [
      ['Emissão', fmtDataHora(m.dhEmissao), 1],
      ['Processamento', fmtDataHora(m.dhProcessamento), 1],
      ['Município emissor', m.nomeMunIncidencia || m.codMunIncidencia || '—', 1],
      ['Ambiente', m.tipoAmbiente === '1' ? 'Produção' : m.tipoAmbiente === '2' ? 'Homologação' : '—', 1],
    ],
    [
      ['Situação', situacaoLabel(m.situacaoTribISSQN), 1],
      ['ISS', m.issRetido ? 'Retido pelo tomador' : 'Próprio', 1],
      ['Optante Simples', optanteLabel(m.optanteSimples), 1],
      ['Regime especial', regEspLabel(m.regEspTrib), 1],
    ],
  ]);

  // ============ PRESTADOR ============
  y = caixaSecao(doc, margem, y, largura, 'Prestador do serviço', [
    [
      ['Razão social', m.nomePrestador || '—', 2],
      ['CNPJ', fmtCnpj(m.cnpjPrestador), 1],
      ['Inscrição municipal', m.imPrestador || '—', 1],
    ],
  ]);

  // ============ TOMADOR ============
  y = caixaSecao(doc, margem, y, largura, 'Tomador do serviço', [
    [
      ['Razão social / Nome', m.nomeTomador || '—', 2],
      ['CNPJ/CPF', fmtCnpjCpf(m.cnpjTomador || m.cpfTomador), 1],
      ['Município', m.cMunTomador || '—', 1],
    ],
  ]);

  // ============ SERVIÇO ============
  y = caixaSecao(doc, margem, y, largura, 'Serviço prestado', [
    [
      ['Código LC 116', m.codTribNac || '—', 1],
      ['Código municipal', m.codTribMun || '—', 1],
      ['CNAE', m.cnae || '—', 2],
    ],
  ]);

  // Discriminação
  if (m.discriminacao) {
    doc.save();
    doc.rect(margem, y, largura, 14).fill(COR_BG_HEAD);
    doc.fillColor(COR_CINZA).fontSize(8).font('Helvetica-Bold')
      .text('DISCRIMINAÇÃO DO SERVIÇO', margem + 8, y + 3);
    doc.restore();
    y += 14;
    doc.rect(margem, y, largura, 56).stroke(COR_BORDA);
    doc.fillColor(COR_CINZA_ESCURO).fontSize(9).font('Helvetica')
      .text(decodificarEntidades(m.discriminacao), margem + 8, y + 6,
        { width: largura - 16, height: 44, ellipsis: true });
    y += 56;
  }

  // ============ VALORES ============
  y += 4;
  y = caixaValores(doc, margem, y, largura, m);

  // ============ CHAVE + QR (PARA BAIXAR O OFICIAL) ============
  if (m.chaveAcesso) {
    y += 6;
    const alturaCx = 110;

    // Caixa principal
    doc.rect(margem, y, largura, alturaCx).stroke(COR_BORDA);

    // Header
    doc.save();
    doc.rect(margem, y, largura, 16).fill(COR_AZUL);
    doc.fillColor('white').fontSize(8).font('Helvetica-Bold')
      .text('CHAVE DE ACESSO  ·  PARA OBTER A VERSÃO OFICIAL ASSINADA', margem + 8, y + 4);
    doc.restore();

    const yInner = y + 22;

    // Lado esquerdo: chave + instrução
    const wEsq = largura - 110;
    doc.fillColor(COR_CINZA).fontSize(7).font('Helvetica')
      .text('CHAVE (50 dígitos)', margem + 8, yInner);
    doc.fillColor(COR_AZUL).fontSize(11).font('Courier-Bold')
      .text(formatarChave(m.chaveAcesso), margem + 8, yInner + 10, { width: wEsq - 16 });

    doc.fillColor(COR_CINZA).fontSize(7).font('Helvetica')
      .text('PARA BAIXAR O DANFSe OFICIAL ASSINADO PELA RECEITA:', margem + 8, yInner + 38);
    doc.fillColor(COR_CINZA_ESCURO).fontSize(8.5).font('Helvetica')
      .text('1.  Escaneie o QR code →  ou acesse  nfse.gov.br/consultapublica', margem + 8, yInner + 50)
      .text('2.  Selecione "Por Chave de Acesso" e cole a chave acima', margem + 8, yInner + 62)
      .text('3.  Resolva o captcha e clique em "Consultar"', margem + 8, yInner + 74)
      .text('4.  Clique em "Download DANFSe" — PDF oficial assinado pela RFB', margem + 8, yInner + 86);

    // Lado direito: QR
    if (qrPng) {
      try {
        doc.image(qrPng, margem + largura - 96, yInner - 2, { width: 86, height: 86 });
        doc.fillColor(COR_CINZA).fontSize(6).font('Helvetica')
          .text('PORTAL CONSULTA PÚBLICA', margem + largura - 96, yInner + 88, { width: 86, align: 'center' });
      } catch { /* sem QR é OK */ }
    }

    y += alturaCx + 6;
  }

  // ============ RODAPÉ DISCRETO ============
  const yFim = doc.page.height - margem;
  doc.fillColor(COR_CINZA).fontSize(7).font('Helvetica')
    .text(
      `Documento gerado pelo Buscador NFS-e a partir do XML armazenado em ${new Date().toLocaleString('pt-BR')}.   ·   ` +
      'O XML é o documento fiscal vigente; este PDF é uma representação gráfica auxiliar.',
      margem, yFim - 18,
      { width: largura, align: 'center' },
    );
}

// =====================================================
// Componentes de caixa
// =====================================================
function caixaSecao(doc, x, y, w, titulo, linhas) {
  const altLinha = 26;
  const alturaTitulo = 16;
  const altura = alturaTitulo + linhas.length * altLinha;

  doc.save();
  doc.rect(x, y, w, alturaTitulo).fill(COR_BG_HEAD);
  doc.fillColor(COR_CINZA).fontSize(8).font('Helvetica-Bold')
    .text(titulo.toUpperCase(), x + 8, y + 4);
  doc.restore();

  doc.rect(x, y + alturaTitulo, w, linhas.length * altLinha).stroke(COR_BORDA);

  linhas.forEach((linha, i) => {
    const yLinha = y + alturaTitulo + i * altLinha;
    const totalColunas = linha.reduce((acc, c) => acc + (c[2] || 1), 0);
    const colW = w / totalColunas;
    let xc = x;
    for (const [label, valor, span = 1] of linha) {
      const cw = colW * span;
      doc.fillColor(COR_CINZA).fontSize(6.8).font('Helvetica')
        .text(label.toUpperCase(), xc + 6, yLinha + 4, { width: cw - 12 });
      doc.fillColor(COR_CINZA_ESCURO).fontSize(10).font('Helvetica-Bold')
        .text(String(valor || '—'), xc + 6, yLinha + 13,
          { width: cw - 12, ellipsis: true, lineBreak: false });
      xc += cw;
      if (xc < x + w) {
        doc.moveTo(xc, yLinha).lineTo(xc, yLinha + altLinha).stroke(COR_BORDA);
      }
    }
    if (i < linhas.length - 1) {
      doc.moveTo(x, yLinha + altLinha).lineTo(x + w, yLinha + altLinha).stroke(COR_BORDA);
    }
  });

  return y + altura;
}

function caixaValores(doc, x, y, w, m) {
  const altLinha = 22;
  const ret = m.retencoes || {};
  // % efetiva da retenção (valor / serviço) — confere com as alíquotas legais
  // (IRRF 1,5% · PIS 0,65% · COFINS 3% · CSLL 1%).
  const pct = (v) => (v > 0 && m.valorServico > 0
    ? ` (${(v / m.valorServico * 100).toFixed(2).replace('.', ',')}%)` : '');
  // Retenções federais — UMA LINHA POR IMPOSTO, só as que de fato ocorreram (> 0).
  const linhasRet = [];
  if (ret.irrf > 0)   linhasRet.push([`IRRF retido${pct(ret.irrf)}`, fmtMoeda(ret.irrf), 'laranja']);
  if (ret.pis > 0)    linhasRet.push([`PIS retido${pct(ret.pis)}`, fmtMoeda(ret.pis), 'laranja']);
  if (ret.cofins > 0) linhasRet.push([`COFINS retido${pct(ret.cofins)}`, fmtMoeda(ret.cofins), 'laranja']);
  if (ret.csll > 0)   linhasRet.push([`CSLL retido${pct(ret.csll)}`, fmtMoeda(ret.csll), 'laranja']);
  // NT007: quando não veio itemizado, o total PIS/COFINS/CSLL retido vem agregado em vRetCSLL.
  if (!(ret.pis > 0 || ret.cofins > 0 || ret.csll > 0) && ret.pisCofinsCsll > 0)
    linhasRet.push([`PIS/COFINS/CSLL retido${pct(ret.pisCofinsCsll)}`, fmtMoeda(ret.pisCofinsCsll), 'laranja']);
  if (ret.inss > 0)   linhasRet.push([`INSS retido${pct(ret.inss)}`, fmtMoeda(ret.inss), 'laranja']);

  const linhas = [
    ['Valor do serviço', fmtMoeda(m.valorServico), 'azul'],
    ['Deduções', fmtMoeda(m.deducoes || 0)],
    ['Desconto incondicional', fmtMoeda(m.descontoIncondicional || 0)],
    ['Base de cálculo do ISS', fmtMoeda(m.baseCalculoISS)],
    [`Alíquota ISS (${(m.aliquotaISS || 0).toFixed(2).replace('.', ',')}%)${m.issRetido ? ' — retido' : ''}`, fmtMoeda(m.valorISS), m.issRetido ? 'laranja' : null],
    ...linhasRet,
    ...(m.valorTotalRetido > 0 ? [['Total de retenções', fmtMoeda(m.valorTotalRetido), 'laranja']] : []),
    ['Valor líquido', fmtMoeda(m.valorLiquido), 'verde'],
  ];

  doc.save();
  doc.rect(x, y, w, 16).fill(COR_BG_HEAD);
  doc.fillColor(COR_CINZA).fontSize(8).font('Helvetica-Bold').text('VALORES', x + 8, y + 4);
  doc.restore();
  y += 16;

  const linhasFiltradas = linhas.filter(([, v]) => v !== '—');
  const altura = linhasFiltradas.length * altLinha;
  doc.rect(x, y, w, altura).stroke(COR_BORDA);

  linhasFiltradas.forEach(([label, valor, marca], i) => {
    const yLinha = y + i * altLinha;
    if (marca === 'azul') doc.rect(x, yLinha, 4, altLinha).fill(COR_AZUL);
    if (marca === 'laranja') doc.rect(x, yLinha, 4, altLinha).fill(COR_LARANJA);
    if (marca === 'verde') doc.rect(x, yLinha, 4, altLinha).fill(COR_VERDE);
    doc.fillColor(COR_CINZA_ESCURO).fontSize(10).font('Helvetica').text(label, x + 12, yLinha + 6);
    doc.fontSize(10).font('Helvetica-Bold').text(valor, x, yLinha + 6, { width: w - 12, align: 'right' });
    if (i < linhasFiltradas.length - 1) {
      doc.moveTo(x, yLinha + altLinha).lineTo(x + w, yLinha + altLinha).stroke(COR_BORDA);
    }
  });

  return y + altura;
}

// =====================================================
// Helpers
// =====================================================
function decodificarEntidades(s) {
  // Algumas notas vêm com &lt;br /&gt; no XML — converte pra quebra real
  return String(s || '')
    .replace(/&lt;br\s*\/?&gt;/gi, '\n')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
}
function fmtMoeda(v) {
  if (v == null || !Number.isFinite(v)) return '—';
  return v.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
}
function fmtCnpj(s) {
  if (!s) return '—';
  const d = String(s).replace(/\D/g, '');
  if (d.length !== 14) return s;
  return `${d.slice(0,2)}.${d.slice(2,5)}.${d.slice(5,8)}/${d.slice(8,12)}-${d.slice(12)}`;
}
function fmtCnpjCpf(s) {
  if (!s) return '—';
  const d = String(s).replace(/\D/g, '');
  if (d.length === 14) return fmtCnpj(d);
  if (d.length === 11) return `${d.slice(0,3)}.${d.slice(3,6)}.${d.slice(6,9)}-${d.slice(9)}`;
  return s;
}
function fmtDataHora(iso) {
  if (!iso) return '—';
  const [d, h] = String(iso).split('T');
  if (!d) return iso;
  const dt = d.split('-').reverse().join('/');
  const hh = (h || '').slice(0, 5);
  return hh ? `${dt} ${hh}` : dt;
}
function situacaoLabel(s) {
  return ({ '1':'Tributável', '2':'Exportação', '3':'Não incidência', '4':'Imune', '5':'Suspensa judicial' })[s] || '—';
}
function optanteLabel(s) {
  // Padrão nacional NFS-e (opSimpNac): 1=Não optante, 2=Optante MEI, 3=Optante ME/EPP.
  return ({ '1':'Não', '2':'Sim — MEI', '3':'Sim — ME/EPP' })[s] || '—';
}
function regEspLabel(s) {
  // regEspTrib (padrão nacional). 0/ausente = Nenhum.
  if (s == null || s === '' || s === '0') return 'Nenhum';
  return ({
    '1':'Ato Cooperado', '2':'Estimativa', '3':'Microempresa Municipal',
    '4':'Notário/Registrador', '5':'Profissional Autônomo', '6':'Sociedade de Profissionais',
  })[s] || `Código ${s}`;
}
function formatarChave(c) {
  return String(c).replace(/(.{4})/g, '$1 ').trim();
}
