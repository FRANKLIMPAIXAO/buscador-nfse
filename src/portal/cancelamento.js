/**
 * Detecção de cancelamento/substituição via página /Visualizar/{id} do portal.
 *
 * Estratégia (engenharia reversa via extensão NFSe Download Helper, linhas 253-333):
 *   1. GET na visualizarUrl
 *   2. Procurar texto "Evento de Cancelamento" no HTML
 *   3. Se também contém "Evento de Cancelamento de NFS-e por Substituição",
 *      é uma substituição e extraímos a chave substituta + data do evento
 *   4. Caso contrário, só cancelada simples
 *
 * Esta função é PURA na detecção (não toca DB), separando concerns. O caller
 * decide se atualiza o SQLite.
 *
 * @returns {Promise<{ isCancelada: boolean, isSubstituida: boolean, chaveSubstituta: string|null, dataEvento: string|null }>}
 */
export function detectarSituacao(html) {
  const out = { isCancelada: false, isSubstituida: false, chaveSubstituta: null, dataEvento: null };
  if (!html || typeof html !== 'string') return out;

  if (!html.includes('Evento de Cancelamento')) return out;
  out.isCancelada = true;

  if (!html.includes('Evento de Cancelamento de NFS-e por Substituição')) {
    return out;
  }
  out.isSubstituida = true;

  // Procura a chave substituta — segue a regex usada pela extensão.
  const chaveRegex = /<div[^>]*class="[^"]*form-control-static[^"]*texto[^"]*"[^>]*>([A-Za-z0-9]{40,})<\/div>/g;
  const chaveMatch = chaveRegex.exec(html);
  if (chaveMatch && chaveMatch[1]) {
    out.chaveSubstituta = chaveMatch[1].trim();
  }

  // Data do evento (formato dd/mm/yyyy)
  const dataRegex = /Data do Evento[\s\S]{0,200}?(\d{2}\/\d{2}\/\d{4})/;
  const dataMatch = dataRegex.exec(html);
  if (dataMatch && dataMatch[1]) {
    out.dataEvento = dataMatch[1];
  }

  return out;
}

/**
 * Atualiza a situação de uma nota no banco com base na detecção.
 * @param {object} notasRepo
 * @param {string} chaveAcesso
 * @param {ReturnType<typeof detectarSituacao>} situacao
 */
export function persistirSituacao(notasRepo, chaveAcesso, situacao) {
  return notasRepo.updateSituacao.run(
    situacao.isCancelada ? 1 : 0,
    situacao.isSubstituida ? 1 : 0,
    situacao.chaveSubstituta,
    chaveAcesso,
  );
}

/**
 * Cache simples por URL pra evitar GET repetido na mesma visualização.
 * Use uma instância por execução (descarta no fim).
 */
export class CacheSituacao {
  constructor() {
    /** @type {Map<string, ReturnType<typeof detectarSituacao>>} */
    this.cache = new Map();
  }

  async resolver(cliente, visualizarUrl) {
    if (!visualizarUrl) return { isCancelada: false, isSubstituida: false, chaveSubstituta: null, dataEvento: null };
    if (this.cache.has(visualizarUrl)) return this.cache.get(visualizarUrl);
    try {
      const { status, body } = await cliente.get(visualizarUrl);
      if (status !== 200 || typeof body !== 'string') {
        const empty = { isCancelada: false, isSubstituida: false, chaveSubstituta: null, dataEvento: null };
        this.cache.set(visualizarUrl, empty);
        return empty;
      }
      const r = detectarSituacao(body);
      this.cache.set(visualizarUrl, r);
      return r;
    } catch {
      const empty = { isCancelada: false, isSubstituida: false, chaveSubstituta: null, dataEvento: null };
      this.cache.set(visualizarUrl, empty);
      return empty;
    }
  }
}
