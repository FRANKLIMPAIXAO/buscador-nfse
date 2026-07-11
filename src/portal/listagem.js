import { load } from 'cheerio';

/**
 * Parser do HTML da tela de listagem de NFS-e do Portal Nacional.
 *
 * URLs cobertas:
 *   https://www.nfse.gov.br/EmissorNacional/Notas/Recebidas?...
 *   https://www.nfse.gov.br/EmissorNacional/Notas/Emitidas?...
 *
 * Estrutura observada (engenharia reversa via extensão NFSe Download Helper):
 *   <tbody>
 *     <tr>
 *       <td class="td-datahora">DD/MM/AA HH:MM</td>
 *       <td class="td-texto-grande">CNPJ/CPF - Razão Social</td>
 *       <td class="td-situacao"><img title="..."> ou "-"</td>
 *       <td class="td-opcoes">
 *         <a href=".../Visualizar/{id}">Visualizar</a>
 *         <a href=".../...XML...">Download XML</a>
 *         <a href=".../...DANFSE...">Download DANFS-e</a>
 *       </td>
 *     </tr>
 *   </tbody>
 *
 * Paginação: links com `?pg=N`. A extensão simplesmente itera N=1,2,3...
 * até a página vir vazia (zero linhas) — usamos a mesma estratégia.
 */

/**
 * @typedef {Object} NotaListada
 * @property {string|null} dataHora     Texto cru como aparece (DD/MM/AA HH:MM)
 * @property {string|null} contraparte  CNPJ/CPF + Nome da contraparte (texto cru)
 * @property {string|null} xmlUrl       URL absoluta pra baixar o XML
 * @property {string|null} pdfUrl       URL absoluta pra baixar o DANFS-e (PDF)
 * @property {string|null} visualizarUrl URL pra página de detalhes
 * @property {boolean} isCancelada
 * @property {boolean} isSubstituida
 * @property {string|null} situacaoTexto Tooltip cru da imagem de situação
 */

/**
 * Extrai as linhas da tabela de notas.
 * @param {string} html
 * @param {string} [baseUrl] Para resolver hrefs relativos
 * @returns {NotaListada[]}
 */
export function parseListagem(html, baseUrl = 'https://www.nfse.gov.br') {
  const $ = load(html);
  const notas = [];

  // Usa 'tr' direto (não 'tbody tr') porque parsers HTML5 strict descartam
  // <tbody> órfãos em testes; o filtro real é a presença de .td-opcoes.
  $('tr').each((_, tr) => {
    const $tr = $(tr);
    const opcoes = $tr.find('.td-opcoes');
    if (opcoes.length === 0) return;

    const dataHora = textOrNull($tr.find('.td-datahora').first());
    const contraparte = textOrNull($tr.find('.td-texto-grande').first());

    // Situação
    const $sit = $tr.find('.td-situacao').first();
    let situacaoTexto = null;
    let isCancelada = false;
    let isSubstituida = false;

    if ($sit.length) {
      const $img = $sit.find('img[title], img[data-original-title]').first();
      if ($img.length) {
        situacaoTexto = ($img.attr('data-original-title') || $img.attr('title') || '').trim();
        const tip = situacaoTexto.toLowerCase();
        const src = ($img.attr('src') || '').toLowerCase();
        if (tip.includes('substitu')) isSubstituida = true;
        if (tip.includes('cancelad') || src.includes('tb-cancelada')) isCancelada = true;
      }
      // Heurística da extensão: td-situacao com apenas "-" sinaliza cancelada.
      if (!isCancelada && !isSubstituida) {
        const t = $sit.text().trim();
        if (t === '-') isCancelada = true;
      }
    }

    // Links de download / visualizar
    let xmlUrl = null;
    let pdfUrl = null;
    opcoes.find('a').each((__, a) => {
      const $a = $(a);
      const label = ($a.text() || '').trim();
      const href = $a.attr('href') || '';
      if (!href) return;
      const absolute = toAbsolute(href, baseUrl);
      if (/Download\s*XML/i.test(label)) xmlUrl = absolute;
      else if (/Download\s*DANFS-?e/i.test(label)) pdfUrl = absolute;
    });

    const $vis = $tr.find('a[href*="/Visualizar/"]').first();
    const visualizarUrl = $vis.length ? toAbsolute($vis.attr('href') || '', baseUrl) : null;

    notas.push({
      dataHora,
      contraparte,
      xmlUrl,
      pdfUrl,
      visualizarUrl,
      isCancelada,
      isSubstituida,
      situacaoTexto,
    });
  });

  return notas;
}

/**
 * Decide se a listagem está vazia (não há mais páginas).
 * Procura linhas de tabela com dado real OU mensagens explícitas.
 */
export function listagemVazia(html) {
  const $ = load(html);
  if ($('tr .td-opcoes').length > 0) return false;
  // Mensagens conhecidas
  const corpo = $.text();
  return /Nenhum registro encontrado/i.test(corpo) || $('tr').length === 0;
}

/** Texto trim ou null se vazio. */
function textOrNull($el) {
  if (!$el || !$el.length) return null;
  const t = $el.text().trim();
  return t || null;
}

/** Resolve href relativo contra baseUrl. Mantém URL absoluta inalterada. */
function toAbsolute(href, baseUrl) {
  try {
    return new URL(href, baseUrl).toString();
  } catch {
    return href;
  }
}
