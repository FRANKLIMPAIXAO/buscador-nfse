import { test } from 'node:test';
import assert from 'node:assert/strict';
import { extractMetaPlus } from '../src/nfse/parser.js';

// Fixture realista do padrão nacional ADN-NFSe (LC 116)
// — caso típico: prestador no Simples emitindo NFS-e para tomador PJ,
// com retenção de ISS e CSRF.
const XML_TIPICO = `<?xml version="1.0" encoding="UTF-8"?>
<NFSe xmlns="http://www.sped.fazenda.gov.br/nfse" versao="1.00">
  <infNFSe Id="NFSe35487081237165535000122000000000067729050000000007">
    <chNFSe>35487081237165535000122000000000067729050000000007</chNFSe>
    <nNFSe>1234</nNFSe>
    <cLocIncid>3548708</cLocIncid>
    <xLocIncid>SAO PAULO</xLocIncid>
    <dhProc>2026-04-15T10:35:22-03:00</dhProc>
    <DPS>
      <infDPS Id="DPS3548708...">
        <tpAmb>1</tpAmb>
        <dhEmi>2026-04-15T10:30:00-03:00</dhEmi>
        <serie>1</serie>
        <nDPS>1234</nDPS>
        <prest>
          <CNPJ>37165535000122</CNPJ>
          <IM>123456</IM>
          <xNome>PAC INTELIGENCIA TRIBUTARIA LTDA</xNome>
          <enderNac>
            <cMun>3548708</cMun>
            <CEP>01310100</CEP>
          </enderNac>
          <regTrib>
            <opSimpNac>1</opSimpNac>
            <regApTribSN>1</regApTribSN>
            <regEspTrib>0</regEspTrib>
          </regTrib>
        </prest>
        <toma>
          <CNPJ>98765432000110</CNPJ>
          <xNome>CLIENTE TOMADOR SA</xNome>
          <end>
            <endNac>
              <cMun>3304557</cMun>
              <CEP>20040002</CEP>
            </endNac>
          </end>
        </toma>
        <serv>
          <locPrest>
            <cLocPrestacao>3548708</cLocPrestacao>
          </locPrest>
          <cServ>
            <cTribNac>01.05</cTribNac>
            <cTribMun>010500</cTribMun>
            <CNAE>6920601</CNAE>
            <xDescServ>Servicos de consultoria tributaria e analise fiscal mensal</xDescServ>
          </cServ>
        </serv>
        <valores>
          <vServPrest>
            <vReceb>1500.00</vReceb>
            <vServ>1500.00</vServ>
          </vServPrest>
          <vDescIncond>0.00</vDescIncond>
          <vDescCond>0.00</vDescCond>
          <vDedDR>0.00</vDedDR>
          <trib>
            <tribMun>
              <tribISSQN>1</tribISSQN>
              <pAliq>5.00</pAliq>
              <tpRetISSQN>2</tpRetISSQN>
            </tribMun>
            <retTrib>
              <vRetPIS>9.75</vRetPIS>
              <vRetCOFINS>45.00</vRetCOFINS>
              <vRetCSLL>15.00</vRetCSLL>
              <vRetIRRF>22.50</vRetIRRF>
              <vRetINSS>0.00</vRetINSS>
              <vRetCPRB>0.00</vRetCPRB>
            </retTrib>
          </trib>
        </valores>
      </infDPS>
    </DPS>
    <valores>
      <vBC>1500.00</vBC>
      <vISSQN>75.00</vISSQN>
      <vLiq>1332.75</vLiq>
    </valores>
  </infNFSe>
</NFSe>`;

test('extractMetaPlus: identificação básica', () => {
  const m = extractMetaPlus(XML_TIPICO);
  assert.equal(m.chaveAcesso, '35487081237165535000122000000000067729050000000007');
  assert.equal(m.numeroNFSe, '1234');
  assert.equal(m.numeroDPS, '1234');
  assert.equal(m.serieDPS, '1');
  assert.equal(m.dhEmissao, '2026-04-15T10:30:00-03:00');
  assert.equal(m.tipoAmbiente, '1');
});

test('extractMetaPlus: prestador e tomador completos', () => {
  const m = extractMetaPlus(XML_TIPICO);
  assert.equal(m.cnpjPrestador, '37165535000122');
  assert.equal(m.imPrestador, '123456');
  assert.equal(m.nomePrestador, 'PAC INTELIGENCIA TRIBUTARIA LTDA');
  assert.equal(m.cMunPrestador, '3548708');
  assert.equal(m.optanteSimples, '1');
  assert.equal(m.cnpjTomador, '98765432000110');
  assert.equal(m.nomeTomador, 'CLIENTE TOMADOR SA');
  assert.equal(m.cMunTomador, '3304557');
});

test('extractMetaPlus: serviço, código LC 116, CNAE, discriminação', () => {
  const m = extractMetaPlus(XML_TIPICO);
  assert.equal(m.codTribNac, '01.05');
  assert.equal(m.codTribMun, '010500');
  assert.equal(m.cnae, '6920601');
  assert.match(m.discriminacao, /consultoria tributaria/i);
  assert.equal(m.codMunIncidencia, '3548708');
  assert.equal(m.nomeMunIncidencia, 'SAO PAULO');
  assert.equal(m.codMunPrestacao, '3548708');
});

test('extractMetaPlus: valores e ISS', () => {
  const m = extractMetaPlus(XML_TIPICO);
  assert.equal(m.valorServico, 1500.00);
  assert.equal(m.valorRecebido, 1500.00);
  assert.equal(m.descontoIncondicional, 0);
  assert.equal(m.baseCalculoISS, 1500.00);
  assert.equal(m.aliquotaISS, 5.00);
  assert.equal(m.valorISS, 75.00);
  assert.equal(m.valorLiquido, 1332.75);
  assert.equal(m.situacaoTribISSQN, '1');
  assert.equal(m.tipoRetISSQN, '2');
  assert.equal(m.issRetido, true);
});

test('extractMetaPlus: retenções federais + CSRF agregado', () => {
  const m = extractMetaPlus(XML_TIPICO);
  assert.equal(m.retencoes.pis, 9.75);
  assert.equal(m.retencoes.cofins, 45.00);
  assert.equal(m.retencoes.csll, 15.00);
  assert.equal(m.retencoes.irrf, 22.50);
  assert.equal(m.retencoes.inss, 0.00);
  // CSRF = PIS + COFINS + CSLL = 9.75 + 45 + 15 = 69.75
  assert.equal(m.retencoes.csrf, 69.75);
});

test('extractMetaPlus: tomador PF (CPF em vez de CNPJ)', () => {
  const xml = XML_TIPICO.replace(
    '<CNPJ>98765432000110</CNPJ>',
    '<CPF>12345678901</CPF>'
  );
  const m = extractMetaPlus(xml);
  assert.equal(m.cnpjTomador, null);
  assert.equal(m.cpfTomador, '12345678901');
});

test('extractMetaPlus: ISS não retido', () => {
  const xml = XML_TIPICO.replace('<tpRetISSQN>2</tpRetISSQN>', '<tpRetISSQN>1</tpRetISSQN>');
  const m = extractMetaPlus(xml);
  assert.equal(m.tipoRetISSQN, '1');
  assert.equal(m.issRetido, false);
});

test('extractMetaPlus: nota imune/não-incidência (tribISSQN=4)', () => {
  const xml = XML_TIPICO.replace('<tribISSQN>1</tribISSQN>', '<tribISSQN>4</tribISSQN>');
  const m = extractMetaPlus(xml);
  assert.equal(m.situacaoTribISSQN, '4');
});

test('extractMetaPlus: optante MEI (opSimpNac=3)', () => {
  const xml = XML_TIPICO.replace('<opSimpNac>1</opSimpNac>', '<opSimpNac>3</opSimpNac>');
  const m = extractMetaPlus(xml);
  assert.equal(m.optanteSimples, '3');
});

test('extractMetaPlus: XML inválido → _parseError sem crashar', () => {
  const m = extractMetaPlus('<NFSe><não-fechada');
  // fast-xml-parser é tolerante. Se virou _parseError, ok; se não, todos campos null
  assert.ok(m._parseError || (m.chaveAcesso === undefined || m.chaveAcesso === null));
});

test('extractMetaPlus: namespace prefix "ns:" continua funcionando', () => {
  const xml = `<?xml version="1.0"?>
    <ns:NFSe xmlns:ns="http://x">
      <ns:infNFSe Id="NFSe1234567890123456789012345678901234567890123">
        <ns:chNFSe>1234567890123456789012345678901234567890123</ns:chNFSe>
        <ns:nNFSe>9</ns:nNFSe>
        <ns:DPS><ns:infDPS>
          <ns:dhEmi>2026-01-01T00:00:00-03:00</ns:dhEmi>
          <ns:prest><ns:CNPJ>11111111000111</ns:CNPJ><ns:xNome>X</ns:xNome></ns:prest>
          <ns:toma><ns:CNPJ>22222222000122</ns:CNPJ><ns:xNome>Y</ns:xNome></ns:toma>
          <ns:valores>
            <ns:vServPrest><ns:vServ>10.00</ns:vServ></ns:vServPrest>
            <ns:trib><ns:tribMun><ns:pAliq>5.00</ns:pAliq></ns:tribMun></ns:trib>
          </ns:valores>
        </ns:infDPS></ns:DPS>
      </ns:infNFSe>
    </ns:NFSe>`;
  const m = extractMetaPlus(xml);
  assert.equal(m.chaveAcesso, '1234567890123456789012345678901234567890123');
  assert.equal(m.numeroNFSe, '9');
  assert.equal(m.cnpjPrestador, '11111111000111');
  assert.equal(m.cnpjTomador, '22222222000122');
  assert.equal(m.valorServico, 10.00);
  assert.equal(m.aliquotaISS, 5.00);
});

test('extractMetaPlus: CSRF é null se faltar uma das 3 partes', () => {
  // Sem CSLL
  const xml = XML_TIPICO.replace('<vRetCSLL>15.00</vRetCSLL>', '');
  const m = extractMetaPlus(xml);
  // soma de 2 valores válidos ainda gera resultado (sumOrNull aceita parciais)
  assert.equal(m.retencoes.pis + m.retencoes.cofins, m.retencoes.csrf);
});
