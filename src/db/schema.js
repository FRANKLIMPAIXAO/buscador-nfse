// Schema SQL embarcado como string — evita dependência de import.meta.url
// quando o app for bundlado/empacotado pra .exe.
// Mantenha em sincronia manual com src/db/schema.sql

export const SCHEMA_SQL = `-- ============================================
-- nfse-robo: schema do banco SQLite
-- ============================================

CREATE TABLE IF NOT EXISTS empresas (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  cnpj                TEXT    NOT NULL UNIQUE,
  razao_social        TEXT    NOT NULL,
  cert_path           TEXT    NOT NULL,
  cert_pass_enc       TEXT    NOT NULL,
  ultimo_nsu          INTEGER NOT NULL DEFAULT 0,
  ambiente            TEXT    NOT NULL DEFAULT 'homologacao',
  ativa               INTEGER NOT NULL DEFAULT 1,
  sync_em_andamento   INTEGER NOT NULL DEFAULT 0,
  sync_iniciado_em    TEXT,
  cert_validade       TEXT,
  cert_emissor        TEXT,
  criada_em           TEXT    NOT NULL DEFAULT (datetime('now')),
  atualizada_em       TEXT    NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_empresas_ativa ON empresas(ativa);

CREATE TABLE IF NOT EXISTS notas (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  empresa_id        INTEGER NOT NULL REFERENCES empresas(id) ON DELETE CASCADE,
  chave_acesso      TEXT    NOT NULL UNIQUE,
  nsu               INTEGER NOT NULL,
  ator              TEXT,
  competencia       TEXT,
  numero_nfse       TEXT,
  cnpj_prestador    TEXT,
  cnpj_tomador      TEXT,
  valor_servico     REAL,
  xml_path          TEXT    NOT NULL,
  cancelada         INTEGER NOT NULL DEFAULT 0,
  substituida       INTEGER NOT NULL DEFAULT 0,
  chave_substituta  TEXT,
  baixada_em        TEXT    NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_notas_empresa ON notas(empresa_id);
CREATE INDEX IF NOT EXISTS idx_notas_competencia ON notas(competencia);

CREATE TABLE IF NOT EXISTS cursor_nsu (
  cnpj           TEXT    PRIMARY KEY,
  ultimo_nsu     INTEGER NOT NULL DEFAULT 0,
  atualizado_em  TEXT    NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS documentos (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  cnpj              TEXT    NOT NULL,
  nsu               INTEGER NOT NULL,
  chave_acesso      TEXT,
  tipo_documento    TEXT,
  tipo_evento       TEXT,
  data_hora_geracao TEXT,
  xml_path          TEXT    NOT NULL,
  status            TEXT    NOT NULL DEFAULT 'recebido',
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
  status          TEXT    NOT NULL DEFAULT 'em_andamento',
  erro            TEXT
);

CREATE INDEX IF NOT EXISTS idx_sync_logs_empresa ON sync_logs(empresa_id);

-- ============================================
-- NF-e (modelo 55) — mercadoria. Tabela SEPARADA dos documentos NFS-e/ADN.
-- ============================================
CREATE TABLE IF NOT EXISTS nfe_documentos (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  cnpj           TEXT    NOT NULL,
  nsu            INTEGER NOT NULL,
  chave_acesso   TEXT,
  tipo           TEXT,                 -- NFE_COMPLETA / RECEBIDA_RESUMO / EVENTO / OUTRO
  papel          TEXT,                 -- emitente (venda) / destinatario (compra) / terceiro
  cnpj_emitente  TEXT,
  nome_emitente  TEXT,
  valor          REAL,
  data_emissao   TEXT,
  manifestada    INTEGER NOT NULL DEFAULT 0,
  xml_path       TEXT,                 -- null enquanto for só resumo
  recebido_em    TEXT    NOT NULL DEFAULT (datetime('now')),
  UNIQUE(cnpj, nsu)
);

CREATE INDEX IF NOT EXISTS idx_nfe_chave ON nfe_documentos(chave_acesso);
CREATE INDEX IF NOT EXISTS idx_nfe_cnpj_nsu ON nfe_documentos(cnpj, nsu);
CREATE INDEX IF NOT EXISTS idx_nfe_tipo ON nfe_documentos(tipo);

-- ============================================
-- CT-e (modelo 57) — frete/transporte. Tabela SEPARADA.
-- CT-e vem COMPLETO pro tomador (NÃO precisa manifestar) — por isso não tem coluna manifestada.
-- ============================================
CREATE TABLE IF NOT EXISTS cte_documentos (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  cnpj           TEXT    NOT NULL,
  nsu            INTEGER NOT NULL,
  chave_acesso   TEXT,
  tipo           TEXT,                 -- CTE_COMPLETA / RECEBIDA_RESUMO / EVENTO / OUTRO
  papel          TEXT,                 -- tomador / remetente / destinatario / terceiro
  cnpj_emitente  TEXT,                 -- transportadora
  nome_emitente  TEXT,                 -- razão social da transportadora
  valor          REAL,                 -- valor do frete (vTPrest)
  data_emissao   TEXT,
  xml_path       TEXT,                 -- null enquanto for só resumo
  recebido_em    TEXT    NOT NULL DEFAULT (datetime('now')),
  UNIQUE(cnpj, nsu)
);

CREATE INDEX IF NOT EXISTS idx_cte_chave ON cte_documentos(chave_acesso);
CREATE INDEX IF NOT EXISTS idx_cte_cnpj_nsu ON cte_documentos(cnpj, nsu);
CREATE INDEX IF NOT EXISTS idx_cte_tipo ON cte_documentos(tipo);
`;
