import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { mtlsGet, decodeXmlPayload, buildDFePath } from './client.js';
import { extractMeta, competenciaFromDate, determinarAtor } from './parser.js';
import { loadPfx, decrypt } from '../crypto/index.js';
import { empresasRepo, notasRepo, logsRepo } from '../db/index.js';

// Re-export para preservar a API pública existente.
export { extractMeta };

import { XMLS_DIR, DEBUG_DIR } from '../paths.js';

/**
 * Salva o XML em disco organizado por CNPJ/competência.
 */
function salvarXml(empresa, meta, xml) {
  const competencia = competenciaFromDate(meta.dhEmissao) || 'sem-data';
  const dir = join(XMLS_DIR, empresa.cnpj.replace(/\D/g, ''), competencia);
  mkdirSync(dir, { recursive: true });
  const filename = `${meta.chaveAcesso || meta.numeroNFSe || Date.now()}.xml`;
  const fullPath = join(dir, filename);
  writeFileSync(fullPath, xml, 'utf8');
  return fullPath;
}

/**
 * Sincroniza UMA empresa: itera NSU a partir do último conhecido, baixa tudo,
 * persiste no banco. Retorna { baixadas, ultimoNsu }.
 */
export async function sincronizarEmpresa(empresaId, { maxIteracoes = 1000, intervaloMs = 250 } = {}) {
  const empresa = empresasRepo.findById.get(empresaId);
  if (!empresa) throw new Error(`Empresa ${empresaId} não encontrada`);
  if (!empresa.ativa) throw new Error(`Empresa ${empresa.cnpj} está inativa`);

  // Lock atômico: evita 2 syncs concorrentes na mesma empresa (cron + CLI manual).
  const lockResult = empresasRepo.tryAcquireLock.run(empresa.id);
  if (lockResult.changes === 0) {
    throw new Error(
      `Empresa ${empresa.cnpj} já tem sync em andamento (iniciado em ${empresa.sync_iniciado_em}). ` +
      `Se for falso positivo, rode: nfse empresa:unlock --id ${empresa.id}`,
    );
  }

  console.log(`\n→ Sincronizando ${empresa.razao_social} (${empresa.cnpj}) — ambiente=${empresa.ambiente}`);

  // Carrega cert e senha em memória (NUNCA persistir em plaintext)
  const pfxBuffer = loadPfx(empresa.cert_path);
  const pfxPass = decrypt(empresa.cert_pass_enc).toString('utf8');

  const debugBody = process.env.NFSE_DEBUG_BODY === '1';
  const log = logsRepo.start.run(empresa.id, empresa.ultimo_nsu);
  let baixadas = 0;
  let nsu = empresa.ultimo_nsu;
  let ultimoNsu = nsu;
  let erro = null;
  let semPayloadConsecutivos = 0;

  try {
    for (let i = 0; i < maxIteracoes; i++) {
      const proximoNsu = nsu + 1;
      const path = buildDFePath(proximoNsu);

      const { status, body } = await mtlsGet({
        pfxBuffer,
        pfxPass,
        path,
        ambiente: empresa.ambiente,
      });

      // Debug do primeiro body recebido (homologação) — para confirmar contrato real do JSON.
      if (debugBody && i === 0) {
        try {
          mkdirSync(DEBUG_DIR, { recursive: true });
          const debugFile = join(
            DEBUG_DIR,
            `${empresa.cnpj}-nsu${proximoNsu}-status${status}-${Date.now()}.txt`,
          );
          writeFileSync(debugFile, `STATUS: ${status}\n\nBODY:\n${body}`, 'utf8');
          console.log(`  [debug] body cru salvo em ${debugFile}`);
        } catch (e) {
          console.warn(`  [debug] falhou ao salvar body cru: ${e.message}`);
        }
      }

      // 200 = documento encontrado; 204 ou 404 = fim da lista
      if (status === 204 || status === 404) {
        console.log(`  fim do loop em NSU ${proximoNsu} (status ${status})`);
        break;
      }
      if (status !== 200) {
        throw new Error(`HTTP ${status} no NSU ${proximoNsu}: ${body.slice(0, 300)}`);
      }

      const json = JSON.parse(body);
      // Estrutura típica esperada: { NSU, chaveAcesso, xmlNFSe (gzip+b64) } ou similar.
      // CONFIRMAR no manual — ajustar campo abaixo conforme retorno real:
      const xmlBase64 = json.xmlNFSe || json.xml || json.documento;
      if (!xmlBase64) {
        semPayloadConsecutivos++;
        console.warn(
          `  NSU ${proximoNsu} sem payload XML (${semPayloadConsecutivos} seguidos) — pulando. ` +
          `Body amostra: ${body.slice(0, 200)}`,
        );
        if (semPayloadConsecutivos >= 5) {
          throw new Error(
            `5 NSUs seguidos sem payload — provável incompatibilidade com o JSON do ADN. ` +
            `Rode com NFSE_DEBUG_BODY=1 e ajuste 'json.xmlNFSe || json.xml || json.documento' em src/nfse/distribuicao.js.`,
          );
        }
        nsu = proximoNsu;
        continue;
      }
      semPayloadConsecutivos = 0;

      const xml = decodeXmlPayload(xmlBase64);
      const meta = extractMeta(xml);
      const xmlPath = salvarXml(empresa, meta, xml);
      const ator = determinarAtor(empresa.cnpj, meta);

      notasRepo.insert.run(
        empresa.id,
        meta.chaveAcesso || `nsu-${proximoNsu}`,
        proximoNsu,
        ator,
        competenciaFromDate(meta.dhEmissao),
        meta.numeroNFSe,
        meta.cnpjPrestador,
        meta.cnpjTomador,
        meta.valorServico,
        xmlPath,
      );

      empresasRepo.updateUltimoNsu.run(proximoNsu, empresa.id);
      nsu = proximoNsu;
      ultimoNsu = proximoNsu;
      baixadas++;

      if (baixadas % 10 === 0) console.log(`  ... ${baixadas} notas`);

      // Pequeno respiro entre requests
      await new Promise((r) => setTimeout(r, intervaloMs));
    }
  } catch (e) {
    erro = e.message;
    console.error(`  ✗ Erro:`, e.message);
  } finally {
    empresasRepo.releaseLock.run(empresa.id);
  }

  logsRepo.finish.run(
    baixadas,
    ultimoNsu,
    erro ? 'erro' : 'sucesso',
    erro,
    log.lastInsertRowid,
  );

  console.log(`✓ ${empresa.cnpj}: ${baixadas} notas baixadas. NSU final: ${ultimoNsu}`);
  return { baixadas, ultimoNsu, erro };
}

/**
 * Sincroniza TODAS as empresas ativas em sequência.
 */
export async function sincronizarTodas() {
  const empresas = empresasRepo.findAtivas.all();
  console.log(`\n=== Sincronizando ${empresas.length} empresas ativas ===`);
  const resultados = [];
  for (const e of empresas) {
    const r = await sincronizarEmpresa(e.id);
    resultados.push({ cnpj: e.cnpj, ...r });
  }
  return resultados;
}
