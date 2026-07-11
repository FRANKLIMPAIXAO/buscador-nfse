-- ============================================
-- nfse-robo: schema do banco SQLite
-- ============================================

CREATE TABLE IF NOT EXISTS empresas (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  cnpj                TEXT    NOT NULL UNIQUE,
  razao_social        TEXT    NOT NULL,
  cert_path           TEXT    NOT NULL,           -- caminho do .pfx criptografado
  cert_pass_enc       TEXT    NOT NULL,           -- senha criptografada (JSON com iv/tag/data)
  ultimo_nsu          INTEGER NOT NULL DEFAULT 0,
  ambiente            TEXT    NOT NULL DEFAULT 'homologacao',  -- 'homologacao' | 'producao'
  ativa               INTEGER NOT NULL DEFAULT 1,
  sync_em_andamento   INTEGER NOT NULL DEFAULT 0,  -- lock simples por empresa
  sync_iniciado_em    TEXT,                        -- timestamp de quando o sync atual começou
  cert_validade       TEXT,                        -- ISO datetime de expiração do .pfx
  cert_emissor        TEXT,                        -- AC emissora do cert (ICP-Brasil)
  criada_em           TEXT    NOT NULL DEFAULT (datetime('now')),
  atualizada_em       TEXT    NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_empresas_ativa ON empresas(ativa);

CREATE TABLE IF NOT EXISTS notas (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  empresa_id        INTEGER NOT NULL REFERENCES empresas(id) ON DELETE CASCADE,
  chave_acesso      TEXT    NOT NULL UNIQUE,
  nsu               INTEGER NOT NULL,
  ator              TEXT,                        -- 'prestador' | 'tomador' | 'intermediario'
  competencia       TEXT,                        -- 'YYYY-MM' (data emissão)
  numero_nfse       TEXT,
  cnpj_prestador    TEXT,
  cnpj_tomador      TEXT,
  valor_servico     REAL,
  xml_path          TEXT    NOT NULL,
  cancelada         INTEGER NOT NULL DEFAULT 0,  -- 0/1: nota cancelada por evento
  substituida       INTEGER NOT NULL DEFAULT 0,  -- 0/1: nota foi substituída
  chave_substituta  TEXT,                        -- chave da NFS-e substituta (se substituida=1)
  baixada_em        TEXT    NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_notas_empresa ON notas(empresa_id);
CREATE INDEX IF NOT EXISTS idx_notas_competencia ON notas(competencia);

-- ============================================
-- Cursor de distribuição NSU por CNPJ (ADN Contribuinte)
-- ============================================
CREATE TABLE IF NOT EXISTS cursor_nsu (
  cnpj           TEXT    PRIMARY KEY,
  ultimo_nsu     INTEGER NOT NULL DEFAULT 0,
  atualizado_em  TEXT    NOT NULL DEFAULT (datetime('now'))
);

-- ============================================
-- Documentos recebidos via ADN (notas E eventos)
-- ============================================
CREATE TABLE IF NOT EXISTS documentos (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  cnpj              TEXT    NOT NULL,                      -- CNPJ consultante (dono do cursor)
  nsu               INTEGER NOT NULL,
  chave_acesso      TEXT,                                  -- pode ser null em alguns eventos
  tipo_documento    TEXT,                                  -- enum TipoDocumentoRequisicao (string)
  tipo_evento       TEXT,                                  -- enum TipoEvento (nullable)
  data_hora_geracao TEXT,                                  -- ISO da DataHoraGeracao
  xml_path          TEXT    NOT NULL,                      -- caminho do XML decodado em disco
  status            TEXT    NOT NULL DEFAULT 'recebido',   -- 'recebido' | 'erro' | 'reprocessado'
  recebido_em       TEXT    NOT NULL DEFAULT (datetime('now')),
  UNIQUE(cnpj, nsu)
);

CREATE INDEX IF NOT EXISTS idx_documentos_chave ON documentos(chave_acesso);
CREATE INDEX IF NOT EXISTS idx_documentos_cnpj_nsu ON documentos(cnpj, nsu);
CREATE INDEX IF NOT EXISTS idx_documentos_tipo ON documentos(tipo_documento);

CREATE TABLE IF NOT EXISTS sync_logs (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  empresa_id      INTEGER NOT NULL REFERENCES empresas(id) ON DELETE CASCADE,
  iniciado_em     TEXT    NOT NULL DEFAULT (datetime('now')),
  finalizado_em   TEXT,
  notas_baixadas  INTEGER NOT NULL DEFAULT 0,
  nsu_inicial     INTEGER,
  nsu_final       INTEGER,
  status          TEXT    NOT NULL DEFAULT 'em_andamento',  -- 'sucesso' | 'erro' | 'em_andamento'
  erro            TEXT
);

CREATE INDEX IF NOT EXISTS idx_sync_logs_empresa ON sync_logs(empresa_id);
