import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { SefinNacionalCliente } from './cliente.js';
import { decodeDocumento } from '../adn/decode.js';
import { cofre } from '../crypto/cofre.js';
import { extractMetaPlus } from '../nfse/parser.js';
import { empresasRepo, documentosRepo, db } from '../db/index.js';

import { SEFIN_DIR as DOCS_DIR } from '../paths.js';

/**
 * Auto-consulta: pega chaves que apareceram só no PORTAL (faltando no ADN)
 * e busca via API Sefin Nacional pra acelerar.
 *
 * Pra cada chave:
 *  1. GET /SefinNacional/nfse/{chave}
 *  2. Decodifica nfseXmlGZipB64
 *  3. Salva XML em data/sefin/<cnpj>/<chave>.xml
 *  4. Insere/atualiza linha em `documentos` (com origem='sefin')
 *
 * @param {number} empresaId
 * @returns {Promise<{ tentadas, sucessos, falhas: Array<{chave, motivo}> }>}
 */
export async function autoConsultarChavesPendentes(empresaId) {
  const empresa = empresasRepo.findById.get(empresaId);
  if (!empresa) throw new Error(`empresa ${empresaId} não cadastrada`);

  // Pega chaves que estão em `notas` (portal) MAS não estão em `documentos` (ADN).
  const pendentes = db.prepare(`
    SELECT n.chave_acesso
      FROM notas n
      LEFT JOIN documentos d ON d.chave_acesso = n.chave_acesso
     WHERE n.empresa_id = ?
       AND d.id IS NULL
       AND length(n.chave_acesso) >= 40
  `).all(empresa.id);

  if (pendentes.length === 0) {
    return { tentadas: 0, sucessos: 0, falhas: [], mensagem: 'Nada a fazer — conciliação já está saudável.' };
  }

  const ambiente = empresa.ambiente === 'producao' ? 'producao' : 'homologacao';
  const pfxBuffer = cofre.abrirPfx(empresa.cert_path);
  const senha = cofre.abrirSenhaPfx(empresa.cert_pass_enc);
  const { pfxParaPemCacheado } = await import('../crypto/pfx-loader.js');
  const { cert, key } = await pfxParaPemCacheado(pfxBuffer, senha);
  const cliente = new SefinNacionalCliente({ cert, key, ambiente });

  const cnpjDir = join(DOCS_DIR, empresa.cnpj);
  mkdirSync(cnpjDir, { recursive: true });

  const resultado = { tentadas: pendentes.length, sucessos: 0, falhas: [] };

  try {
    for (const p of pendentes) {
      const chave = p.chave_acesso;
      try {
        const { status, json, raw } = await cliente.getNfsePorChave(chave);

        if (status === 404) {
          resultado.falhas.push({ chave, motivo: 'Nota ainda não publicada no Sefin (HTTP 404)' });
          continue;
        }
        if (status === 403) {
          resultado.falhas.push({ chave, motivo: 'CNPJ do cert não autorizado (HTTP 403)' });
          continue;
        }
        if (status !== 200 || !json) {
          resultado.falhas.push({ chave, motivo: `HTTP ${status} · ${raw.slice(0, 80)}` });
          continue;
        }

        const xmlGzipB64 = json.nfseXmlGZipB64 || json.NfseXmlGZipB64;
        if (!xmlGzipB64) {
          resultado.falhas.push({ chave, motivo: 'JSON sem nfseXmlGZipB64' });
          continue;
        }

        const xml = decodeDocumento(xmlGzipB64);
        const meta = extractMetaPlus(xml);

        const xmlPath = join(cnpjDir, `${chave}.xml`);
        writeFileSync(xmlPath, xml, 'utf8');

        // Persiste com NSU negativo único (-timestamp ms) pra não conflitar com NSUs
        // reais do ADN (positivos) e nem com outros docs Sefin (cada um ganha um único).
        // Marca status='recebido-sefin' pra distinguir nas estatísticas.
        const nsuPseudo = -Date.now();
        documentosRepo.insert.run(
          empresa.cnpj,
          nsuPseudo,
          chave,
          'NFSE',
          null,
          meta.dhEmissao || null,
          xmlPath,
          'recebido-sefin',
        );
        await new Promise((r) => setTimeout(r, 1)); // garante timestamp distinto

        resultado.sucessos++;
        await new Promise((r) => setTimeout(r, 250));
      } catch (e) {
        resultado.falhas.push({ chave, motivo: e.message.slice(0, 120) });
      }
    }
  } finally {
    cliente.destroy();
  }

  return resultado;
}
