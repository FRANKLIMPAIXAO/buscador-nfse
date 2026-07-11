import { XMLParser } from 'fast-xml-parser';

/**
 * Funções puras de parsing/normalização do XML da NFS-e.
 * Sem efeitos colaterais (não toca DB nem disco) — fácil de testar.
 */

const xmlParser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  removeNSPrefix: true,   // retira "ns:" de tags com namespace
  parseTagValue: false,   // mantém valores como string (preserva precisão de decimais)
  trimValues: true,
});

function findFirst(node, name) {
  if (node == null || typeof node !== 'object') return undefined;
  if (Object.prototype.hasOwnProperty.call(node, name)) {
    const v = node[name];
    if (v != null) return Array.isArray(v) ? v[0] : v;
  }
  for (const k of Object.keys(node)) {
    const child = node[k];
    if (child && typeof child === 'object') {
      const found = findFirst(child, name);
      if (found !== undefined) return found;
    }
  }
  return undefined;
}

function findUnder(node, parentName, childName) {
  const parent = findFirst(node, parentName);
  if (parent === undefined) return undefined;
  return findFirst(parent, childName);
}

function asText(v) {
  if (v == null) return null;
  if (typeof v === 'string') return v.trim() || null;
  if (typeof v === 'number') return String(v);
  if (typeof v === 'object' && typeof v['#text'] === 'string') return v['#text'].trim() || null;
  return null;
}

/**
 * Extrai metadados básicos do XML da NFS-e (padrão nacional ADN).
 * Tolerante a namespaces e a variações de nomes nos schemas.
 */
export function extractMeta(xml) {
  let doc;
  try {
    doc = xmlParser.parse(xml);
  } catch (e) {
    return {
      chaveAcesso: null,
      numeroNFSe: null,
      dhEmissao: null,
      cnpjPrestador: null,
      cnpjTomador: null,
      valorServico: null,
      _parseError: e.message,
    };
  }

  let chave = asText(findFirst(doc, 'chNFSe'));
  if (!chave) {
    const inf = findFirst(doc, 'infNFSe');
    const id = inf?.['@_Id'] || inf?.['@_id'];
    if (typeof id === 'string') {
      const m = id.match(/(\d{40,})$/);
      if (m) chave = m[1];
    }
  }

  const cnpjPrestador =
    asText(findUnder(doc, 'emit', 'CNPJ')) ||
    asText(findUnder(doc, 'emitente', 'CNPJ')) ||
    asText(findUnder(doc, 'prest', 'CNPJ')) ||
    asText(findUnder(doc, 'prestador', 'CNPJ'));

  const cnpjTomador =
    asText(findUnder(doc, 'toma', 'CNPJ')) ||
    asText(findUnder(doc, 'tomador', 'CNPJ')) ||
    asText(findUnder(doc, 'toma', 'CPF')) ||
    asText(findUnder(doc, 'tomador', 'CPF'));

  const valorRaw =
    asText(findUnder(doc, 'vServPrest', 'vReceb')) ||
    asText(findFirst(doc, 'vReceb')) ||
    asText(findFirst(doc, 'vServ')) ||
    asText(findFirst(doc, 'vTotalServ'));

  const valorServico = valorRaw != null
    ? (parseFloat(String(valorRaw).replace(',', '.')) || null)
    : null;

  return {
    chaveAcesso: chave,
    numeroNFSe: asText(findFirst(doc, 'nNFSe')),
    dhEmissao: asText(findFirst(doc, 'dhEmi')) || asText(findFirst(doc, 'dataEmissao')),
    cnpjPrestador,
    cnpjTomador,
    valorServico,
  };
}

export function competenciaFromDate(dh) {
  if (!dh) return null;
  return dh.slice(0, 7); // YYYY-MM
}

export function determinarAtor(empresaCnpj, meta) {
  const c = String(empresaCnpj).replace(/\D/g, '');
  if (meta?.cnpjPrestador?.replace(/\D/g, '') === c) return 'prestador';
  if (meta?.cnpjTomador?.replace(/\D/g, '') === c) return 'tomador';
  return 'intermediario';
}

// ============================================
// extractMetaPlus — extração rica do XML para análise tributária
// ============================================

function num(raw) {
  if (raw == null) return null;
  const s = String(raw).replace(/\./g, '').replace(',', '.');
  // Caso já esteja com ponto decimal (XML do ADN usa ponto sempre)
  const direto = parseFloat(String(raw));
  if (!Number.isNaN(direto) && /^-?\d+(\.\d+)?$/.test(String(raw))) return direto;
  const n = parseFloat(s);
  return Number.isFinite(n) ? n : null;
}

function digitos(s) {
  return s == null ? null : String(s).replace(/\D/g, '') || null;
}

/**
 * Extração tributária completa do XML padrão nacional NFS-e (ADN/LC 116).
 *
 * Layout coberto:
 *   <NFSe>
 *     <infNFSe Id="NFSe...">
 *       <nNFSe/>, <cLocIncid/>, <xLocIncid/>, <dhProc/>
 *       <DPS><infDPS>
 *         <tpAmb/>, <serie/>, <nDPS/>, <dhEmi/>
 *         <prest> CNPJ, IM, xNome, enderNac, regTrib
 *         <toma>  CNPJ/CPF, xNome, end
 *         <serv>  cTribNac, cTribMun, CNAE, xDescServ, locPrest
 *         <valores> vServ, vReceb, vDescIncond, vDescCond, vDedDR
 *                   trib.tribMun (tribISSQN, pAliq, tpRetISSQN)
 *                   trib.retTrib (vRetPIS, vRetCOFINS, vRetCSLL, vRetIRRF, vRetINSS, vRetCPRB)
 *       </valores>
 *     </infNFSe>
 *     <valores> vBC, vISSQN, vLiq
 *   </NFSe>
 *
 * Tolerante: se o XML for de um schema variante, campos ausentes voltam null.
 * @returns {object}
 */
export function extractMetaPlus(xml) {
  let doc;
  try {
    doc = xmlParser.parse(xml);
  } catch (e) {
    return { _parseError: e.message };
  }

  // Detecta se o root é <evento>/<infEvento> em vez de <NFSe>/<infNFSe>.
  // Útil pra filtrar eventos no exportador mesmo quando o `tipo_documento` no banco está errado.
  const ehEvento = !!(findFirst(doc, 'infEvento') || findFirst(doc, 'evento'));
  if (ehEvento) {
    const eventoChave = asText(findFirst(doc, 'chNFSe'));
    const eventoChaveSubstituta = asText(findFirst(doc, 'chSubstituta'));
    return {
      _tipoRaiz: 'evento',
      chaveAcesso: eventoChave,
      chaveSubstituta: eventoChaveSubstituta,
      dhEmissao: asText(findFirst(doc, 'dhEvento')) || asText(findFirst(doc, 'dhProc')),
      tipoEvento: asText(findFirst(doc, 'cMotivo')),
      motivoEvento: asText(findFirst(doc, 'xMotivo')) || asText(findFirst(doc, 'xDesc')),
    };
  }

  // Chave (50 dígitos) — preferir <chNFSe>, fallback no atributo Id
  let chave = asText(findFirst(doc, 'chNFSe'));
  if (!chave) {
    const inf = findFirst(doc, 'infNFSe');
    const id = inf?.['@_Id'] || inf?.['@_id'];
    if (typeof id === 'string') {
      const m = id.match(/(\d{40,})$/);
      if (m) chave = m[1];
    }
  }

  // Bloco DPS — onde está a maior parte dos dados de negócio
  const infDPS = findFirst(doc, 'infDPS') || findFirst(doc, 'DPS') || doc;
  const infNFSe = findFirst(doc, 'infNFSe') || doc;

  // ----- Identificação -----
  // Fallbacks ABRASF 2.04 (ISSnet — Goiânia/Aparecida): tags em PascalCase
  // (Numero/DataEmissao/Competencia) em vez do padrão nacional (nNFSe/dhEmi).
  const numeroNFSe = asText(findFirst(infNFSe, 'nNFSe')) || asText(findFirst(doc, 'Numero'));
  const numeroDPS = asText(findFirst(infDPS, 'nDPS'));
  const serieDPS = asText(findFirst(infDPS, 'serie')) || asText(findFirst(doc, 'Serie'));
  const dhEmissao = asText(findFirst(infDPS, 'dhEmi'))
    || asText(findFirst(doc, 'DataEmissao'))   // ABRASF
    || asText(findFirst(doc, 'Competencia'));  // ABRASF
  const dhProcessamento = asText(findFirst(infNFSe, 'dhProc')) || asText(findFirst(doc, 'DataEmissao'));
  const tipoAmbiente = asText(findFirst(infDPS, 'tpAmb')); // 1=prod, 2=homol

  // ----- Local de incidência (município competente pra cobrar ISS) -----
  const codMunIncidencia = digitos(asText(findFirst(infNFSe, 'cLocIncid')));
  const nomeMunIncidencia = asText(findFirst(infNFSe, 'xLocIncid'));
  const codMunPrestacao =
    digitos(asText(findUnder(infDPS, 'locPrest', 'cLocPrestacao'))) ||
    digitos(asText(findFirst(infDPS, 'cLocPrestacao')));

  // ----- Prestador -----
  // Padrão real do ADN: dados de NEGÓCIO (CNPJ/IM/contato/regime) ficam em <prest> dentro do DPS,
  // mas o NOME do prestador costuma estar em <emit> no nível do <infNFSe>. Cobrimos ambos.
  const prestNode = findFirst(infDPS, 'prest') || findFirst(doc, 'prestador');
  const emitNode = findFirst(infNFSe, 'emit') || findFirst(doc, 'emitente');
  // Nó ABRASF: <Prestador><CpfCnpj><Cnpj>… (Goiânia/Aparecida via ISSnet)
  const prestAbrasf = findFirst(doc, 'Prestador');
  const prestServAbrasf = findFirst(doc, 'PrestadorServico');
  const cnpjPrestador =
    digitos(asText(findFirst(prestNode, 'CNPJ'))) ||
    digitos(asText(findFirst(emitNode, 'CNPJ'))) ||
    digitos(asText(findFirst(prestNode, 'CPF'))) ||
    digitos(asText(findFirst(emitNode, 'CPF'))) ||
    digitos(asText(findFirst(prestAbrasf, 'Cnpj'))) ||   // ABRASF
    digitos(asText(findFirst(prestAbrasf, 'Cpf')));       // ABRASF
  const imPrestador =
    asText(findFirst(prestNode, 'IM')) ||
    asText(findFirst(emitNode, 'IM')) ||
    asText(findFirst(prestAbrasf, 'InscricaoMunicipal')); // ABRASF
  const nomePrestador =
    asText(findFirst(emitNode, 'xNome')) ||
    asText(findFirst(prestNode, 'xNome')) ||
    asText(findFirst(prestServAbrasf, 'RazaoSocial'));    // ABRASF
  const cMunPrestador =
    digitos(asText(findFirst(emitNode, 'cMun'))) ||
    digitos(asText(findFirst(prestNode, 'cMun')));
  const regTribNode = findFirst(prestNode, 'regTrib') || findFirst(emitNode, 'regTrib');
  const optanteSimples = asText(findFirst(regTribNode, 'opSimpNac'))    // 1=Sim, 2=Não, 3=MEI
    || asText(findFirst(doc, 'OptanteSimplesNacional'));                // ABRASF (1=Sim, 2=Não)
  const regEspTrib = asText(findFirst(regTribNode, 'regEspTrib'));
  const regApTribSN = asText(findFirst(regTribNode, 'regApTribSN'));

  // ----- Tomador -----
  // Espelha o prestador: <toma> no DPS, ou <dest> em alguns dialetos.
  const tomaNode = findFirst(infDPS, 'toma') || findFirst(doc, 'tomador') || findFirst(doc, 'dest');
  const tomaAbrasf = findFirst(doc, 'TomadorServico'); // ABRASF
  const cnpjTomador = digitos(asText(findFirst(tomaNode, 'CNPJ')))
    || digitos(asText(findFirst(tomaAbrasf, 'Cnpj')));  // ABRASF
  const cpfTomador = digitos(asText(findFirst(tomaNode, 'CPF')))
    || digitos(asText(findFirst(tomaAbrasf, 'Cpf')));   // ABRASF
  const nomeTomador = asText(findFirst(tomaNode, 'xNome'))
    || asText(findFirst(tomaAbrasf, 'RazaoSocial'));    // ABRASF
  const cMunTomador = digitos(asText(findFirst(tomaNode, 'cMun')));

  // ----- Serviço -----
  const servNode = findFirst(infDPS, 'serv');
  const cServNode = findFirst(servNode, 'cServ') || servNode;
  const codTribNac = asText(findFirst(cServNode, 'cTribNac'))   // item LC 116 (formato NN.NN)
    || asText(findFirst(doc, 'ItemListaServico'));              // ABRASF
  const codTribMun = asText(findFirst(cServNode, 'cTribMun'))
    || asText(findFirst(doc, 'CodigoTributacaoMunicipio'));     // ABRASF
  const cnae = asText(findFirst(cServNode, 'CNAE'))
    || asText(findFirst(doc, 'CodigoCnae'));                    // ABRASF
  const discriminacao = asText(findFirst(cServNode, 'xDescServ'))
    || asText(findFirst(doc, 'Discriminacao'));                 // ABRASF

  // ----- Valores principais -----
  const valoresDPS = findFirst(infDPS, 'valores') || infDPS;
  const valoresNFSe = findFirst(infNFSe, 'valores') || valoresDPS;

  const valorServico =
    num(asText(findUnder(valoresDPS, 'vServPrest', 'vServ'))) ||
    num(asText(findFirst(valoresDPS, 'vServ'))) ||
    num(asText(findFirst(doc, 'ValorServicos')));   // ABRASF
  const valorRecebido =
    num(asText(findUnder(valoresDPS, 'vServPrest', 'vReceb'))) ||
    num(asText(findFirst(valoresDPS, 'vReceb')));
  const descIncond = num(asText(findFirst(valoresDPS, 'vDescIncond')));
  const descCond = num(asText(findFirst(valoresDPS, 'vDescCond')));
  const deducoes = num(asText(findFirst(valoresDPS, 'vDedDR')));

  // ----- Tributação Municipal (ISS) -----
  const tribMunNode = findUnder(valoresDPS, 'trib', 'tribMun') || findFirst(valoresDPS, 'tribMun');
  const situacaoTribISSQN = asText(findFirst(tribMunNode, 'tribISSQN'));
  // 1=Operação Tributável, 2=Exportação, 3=Não Incidência, 4=Imune, 5=Suspensa Judicial
  const aliquotaISS = num(asText(findFirst(tribMunNode, 'pAliq')))
    || num(asText(findFirst(doc, 'Aliquota')));   // ABRASF
  const tipoRetISSQN = asText(findFirst(tribMunNode, 'tpRetISSQN'));
  // 1=Não retido, 2=Retido pelo Tomador, 3=Retido pelo Intermediário
  // ABRASF: <IssRetido> 1=Sim, 2=Não
  const issRetidoAbrasf = asText(findFirst(doc, 'IssRetido')) === '1';
  const issRetido = tipoRetISSQN === '2' || tipoRetISSQN === '3' || issRetidoAbrasf;

  // BC e valor ISS — costumam estar nos <valores> do <infNFSe> (calculados pelo emissor nacional)
  const baseCalculoISS =
    num(asText(findFirst(valoresNFSe, 'vBC'))) ||
    num(asText(findFirst(valoresDPS, 'vBC'))) ||
    num(asText(findFirst(doc, 'BaseCalculo')));   // ABRASF
  const valorISS =
    num(asText(findFirst(valoresNFSe, 'vISSQN'))) ||
    num(asText(findFirst(valoresDPS, 'vISSQN'))) ||
    num(asText(findFirst(valoresNFSe, 'vISS'))) ||
    num(asText(findFirst(doc, 'ValorIss')));      // ABRASF
  const valorLiquido =
    num(asText(findFirst(valoresNFSe, 'vLiq'))) ||
    num(asText(findFirst(valoresDPS, 'vLiq'))) ||
    num(asText(findFirst(doc, 'ValorLiquidoNfse')));   // ABRASF
  // Total retido (informado pelo emissor nacional, no <valores> do <infNFSe>)
  const valorTotalRetido =
    num(asText(findFirst(valoresNFSe, 'vTotalRet'))) ||
    num(asText(findFirst(valoresDPS, 'vTotalRet')));

  // ----- Retenções federais -----
  // Padrão NACIONAL (ADN): ficam em <trib><tribFed>: <piscofins><vPis>/<vCofins>, <vRetIRRF>,
  // <vRetCSLL>, <vRetCP> (CP = Contribuição Previdenciária = INSS). Fallback no <retTrib>
  // (dialetos antigos: vRetPIS/vRetCOFINS/vRetINSS). Procura nos dois nós, na ordem.
  const tribFedNode = findUnder(valoresDPS, 'trib', 'tribFed') || findFirst(valoresDPS, 'tribFed');
  const retTribNode = findUnder(valoresDPS, 'trib', 'retTrib') || findFirst(valoresDPS, 'retTrib');
  const retCampo = (...nomes) => {
    for (const base of [tribFedNode, retTribNode]) {
      for (const nome of nomes) {
        const v = num(asText(findFirst(base, nome)));
        if (v != null) return v;
      }
    }
    return null;
  };
  // PIS/COFINS/CSLL — retenção. ⚠️ NT 007/2026 reformulou: em <tribFed><piscofins>, vPis/vCofins são a
  // APURAÇÃO do prestador (INFORMATIVO, NÃO retenção). A retenção de PIS+COFINS+CSLL, quando ocorre, é
  // SOMADA em <vRetCSLL> conforme <tpRetPisCofins> (1=PIS/COFINS retido, 2=não retido, 0/3-9=combinações
  // com CSLL). Layout antigo <retTrib>: vRetPIS/vRetCOFINS/vRetCSLL separados. NUNCA tratar vPis/vCofins
  // como retido — era esse o bug (apuração própria virava retenção + soma dobrada com vRetCSLL).
  const pcNode = tribFedNode ? findFirst(tribFedNode, 'piscofins') : null;
  const tpRet = asText(findFirst(pcNode, 'tpRetPisCofins'));
  const pisApurado = num(asText(findFirst(pcNode, 'vPis')));       // apuração do prestador (informativo)
  const cofinsApurado = num(asText(findFirst(pcNode, 'vCofins'))); // apuração do prestador (informativo)
  const vRetCSLLNode = num(asText(findFirst(tribFedNode, 'vRetCSLL')));
  const rtPis = num(asText(findFirst(retTribNode, 'vRetPIS')));
  const rtCofins = num(asText(findFirst(retTribNode, 'vRetCOFINS')));
  const rtCsll = num(asText(findFirst(retTribNode, 'vRetCSLL')));
  const somaPc = (pisApurado || 0) + (cofinsApurado || 0);

  // NT007 usa códigos 0 e 3-9 (combinações com CSLL) → nesses, vRetCSLL JÁ é o AGREGADO PIS+COFINS+CSLL.
  const nt007Agregado = ['0', '3', '4', '5', '6', '7', '8', '9'].includes(tpRet);
  const cslRetido = vRetCSLLNode != null && vRetCSLLNode > 0;

  let pisRet = null, cofinsRet = null, csllRet = null, pisCofinsCsll = null;
  if (rtPis != null || rtCofins != null || rtCsll != null) {
    // Layout ANTIGO (<retTrib>): campos separados → itemiza.
    pisRet = rtPis; cofinsRet = rtCofins; csllRet = rtCsll;
    pisCofinsCsll = sumOrNull(rtPis, rtCofins, rtCsll);
  } else if (nt007Agregado) {
    // NT007 (0/3-9): vRetCSLL É o total PIS+COFINS+CSLL retido (não dá p/ itemizar com segurança).
    pisCofinsCsll = vRetCSLLNode;
  } else if (tpRet === '2') {
    // Explicitamente NÃO retido: PIS/COFINS não são retenção. CSLL só se vier explícita (raro).
    csllRet = vRetCSLLNode; pisCofinsCsll = vRetCSLLNode;
  } else if (tpRet === '1' || cslRetido) {
    // Retido (tpRet=1) OU sem tpRet mas com CSLL retida (>0) → há retenção de CSRF (PIS+COFINS+CSLL).
    if (vRetCSLLNode >= somaPc - 0.01 && somaPc > 0) {
      // vRetCSLL já agrega PIS+COFINS+CSLL → mostra agregado.
      pisCofinsCsll = vRetCSLLNode;
    } else {
      // Old-style: PIS=vPis, COFINS=vCofins, CSLL=vRetCSLL (itemiza).
      pisRet = pisApurado; cofinsRet = cofinsApurado; csllRet = vRetCSLLNode;
      pisCofinsCsll = sumOrNull(pisApurado, cofinsApurado, vRetCSLLNode);
    }
  } else {
    // Sem tpRet e sem CSLL retida → vPis/vCofins são APURAÇÃO do prestador (não retido). Sem retenção. (era o bug)
    pisCofinsCsll = null;
  }

  const retencoes = {
    pis: pisRet,
    cofins: cofinsRet,
    csll: csllRet,
    pisCofinsCsll,               // total PIS/COFINS/CSLL retido (usado quando não dá p/ itemizar — NT007)
    pisApurado, cofinsApurado,   // apuração do prestador (INFORMATIVO — não é retenção)
    irrf: retCampo('vRetIRRF'),
    inss: retCampo('vRetCP', 'vRetINSS'),  // vRetCP = INSS (Contribuição Previdenciária)
    cprb: retCampo('vRetCPRB'),
  };
  retencoes.csrf = pisCofinsCsll; // 5952 (PIS+COFINS+CSLL)

  return {
    // Identificação
    chaveAcesso: chave,
    numeroNFSe,
    serieDPS,
    numeroDPS,
    dhEmissao,
    dhProcessamento,
    tipoAmbiente,
    // Locais
    codMunIncidencia,
    nomeMunIncidencia,
    codMunPrestacao,
    // Prestador
    cnpjPrestador,
    imPrestador,
    nomePrestador,
    cMunPrestador,
    optanteSimples, // '1' Sim, '2' Não, '3' MEI
    regEspTrib,
    regApTribSN,
    // Tomador
    cnpjTomador,
    cpfTomador,
    nomeTomador,
    cMunTomador,
    // Serviço
    codTribNac,        // LC 116 NN.NN
    codTribMun,
    cnae,
    discriminacao,
    // Valores
    valorServico,
    valorRecebido,
    descontoIncondicional: descIncond,
    descontoCondicional: descCond,
    deducoes,
    baseCalculoISS,
    aliquotaISS,
    valorISS,
    valorLiquido,
    valorTotalRetido,
    // ISS
    situacaoTribISSQN, // '1'..'5'
    tipoRetISSQN,      // '1'..'3'
    issRetido,
    // Retenções federais
    retencoes,
  };
}

function sumOrNull(...vals) {
  const validos = vals.filter((v) => v != null && Number.isFinite(v));
  if (validos.length === 0) return null;
  return validos.reduce((a, b) => a + b, 0);
}
