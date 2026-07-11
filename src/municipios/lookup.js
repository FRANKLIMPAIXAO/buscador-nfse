/**
 * Verificador de cobertura por município ao Ambiente de Dados Nacional (ADN)
 * de NFS-e.
 *
 * Fonte: planilha oficial da Receita Federal — gov.br/nfse/municipios-aderentes
 * (processada por scripts/build-municipios.js em ../assets/municipios-adn.json)
 *
 * Permite:
 *   - Consultar se um município (UF + nome) está aderente ao ADN
 *   - Autocomplete por termo livre
 *   - Estatísticas agregadas pra dashboard
 *
 * 100% offline: dados embutidos no bundle. Atualizar = regerar o JSON e rebuilds.
 */
// IMPORTANTE: esbuild com bundle:true inline-a o JSON dentro do bundle final
// (loader 'json' é o default em arquivos .json). Em Node ESM puro (sem esbuild)
// esse import precisaria de `with { type: 'json' }`. Como o app SEMPRE roda
// via bundle (esbuild → pkg .exe), o import simples funciona.
import dados from '../assets/municipios-adn.json' with { type: 'json' };

/** Normaliza: remove acentos, upper, trim. */
function normalizar(s) {
  if (s == null) return '';
  return String(s).normalize('NFKD').replace(/[̀-ͯ]/g, '').toUpperCase().trim();
}

/**
 * Devolve o status do município, ou null se não encontrado na base oficial.
 * @param {string} uf — 2 letras
 * @param {string} nome — nome do município (qualquer caixa, com ou sem acento)
 */
export function consultarMunicipio(uf, nome) {
  if (!uf || !nome) return null;
  const key = `${String(uf).toUpperCase()}|${normalizar(nome)}`;
  const r = dados.indice[key];
  if (!r) return null;
  return {
    uf: String(uf).toUpperCase(),
    nome: String(nome).trim(),
    aderenteADN: !!r.a,
    aderenteEmissor: !!r.e,
    inicioVigencia: r.v || null,
    statusTexto: classificarStatus(r),
  };
}

/** Classifica o status em texto humano. */
function classificarStatus(r) {
  if (r.a && r.e) return 'aderente-completo';      // ADN + Emissor Nacional
  if (r.a) return 'aderente-adn';                  // só ADN
  return 'nao-aderente';
}

/**
 * Busca por termo livre: tenta casar contra UF, nome ou ambos.
 * Limita a 30 resultados.
 * @param {string} termo
 */
export function buscar(termo) {
  const t = normalizar(termo);
  if (!t || t.length < 2) return [];
  const resultados = [];
  for (const key in dados.indice) {
    const [uf, nome] = key.split('|');
    if (nome.includes(t) || uf === t) {
      const r = dados.indice[key];
      resultados.push({
        uf, nome,
        aderenteADN: !!r.a,
        aderenteEmissor: !!r.e,
        inicioVigencia: r.v || null,
        statusTexto: classificarStatus(r),
      });
      if (resultados.length >= 30) break;
    }
  }
  return resultados;
}

/** Estatísticas agregadas. */
export function getEstatisticas() {
  return {
    geradoEm: dados.geradoEm,
    fonte: dados.fonte,
    totalMunicipios: dados.totalMunicipios,
    totalADN: dados.totalADN,
    percentualADN: Math.round((dados.totalADN / dados.totalMunicipios) * 100),
  };
}
