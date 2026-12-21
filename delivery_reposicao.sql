-- Reposição da geladeira do Delivery BV (Logística › Delivery BV › Reposição)
-- Substitui a contagem diária da geladeira: a saída vem do relatório "Itens vendidos" da Saipos
-- (itens avulsos + complementos), a geladeira é conferida só terça e sexta, e a remessa completa
-- até o limite do produto (sexta usa o limite do fim de semana). Tudo por lote (data de produção;
-- vence = lote + 30 dias), para o PEPS e o painel do que está perto de vencer.

-- Limite de cada produto na geladeira. Calculado pelo histórico da Saipos (01/11–20/12/2026):
-- normal cobre 1,25 dia, sexta cobre sáb+dom+seg (2,67 dias); ceil(m + 1,65·√m), ~95% sem faltar.
CREATE TABLE IF NOT EXISTS delivery_limites (
  sku            text PRIMARY KEY,                 -- embalagens.codigo do rótulo
  nome           text,
  limite_normal  integer NOT NULL DEFAULT 2 CHECK (limite_normal >= 0),
  limite_sexta   integer NOT NULL DEFAULT 3 CHECK (limite_sexta >= 0),
  ativo          boolean NOT NULL DEFAULT true,
  atualizado_em  timestamptz DEFAULT now()
);

-- Cada relatório da Saipos enviado. Data inicial é sempre a mesma (âncora): a venda nova é
-- o total do relatório menos o do último relatório com a mesma data inicial.
CREATE TABLE IF NOT EXISTS delivery_saipos (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  data_inicial      date NOT NULL,
  data_final        date NOT NULL,
  itens             jsonb NOT NULL DEFAULT '{}',   -- { sku: unidades (avulso + complemento) }
  nao_reconhecidos  jsonb NOT NULL DEFAULT '[]',   -- nomes que o sistema não soube ligar a um SKU
  arquivo           text,
  enviado_por       text,
  criado_em         timestamptz DEFAULT now()
);
CREATE INDEX IF NOT EXISTS delivery_saipos_inicial ON delivery_saipos (data_inicial, criado_em DESC);

-- Uma linha por reposição concluída
CREATE TABLE IF NOT EXISTS delivery_reposicoes (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  data               date NOT NULL,
  limite             text NOT NULL DEFAULT 'normal' CHECK (limite IN ('normal', 'sexta')),
  conferencia        boolean NOT NULL DEFAULT false,
  conferencia_extra  text,                          -- motivo, quando a conferência foi aberta fora de ter/sex
  saipos_id          uuid REFERENCES delivery_saipos(id) ON DELETE SET NULL,
  resumo             jsonb NOT NULL DEFAULT '{}',   -- { vendas, diferencas, remessa, guardado, estoque_final, ... }
  registrado_por     text,
  iniciada_em        timestamptz,
  concluida_em       timestamptz DEFAULT now()
);
CREATE INDEX IF NOT EXISTS delivery_reposicoes_data ON delivery_reposicoes (data DESC);

-- Livro da geladeira: + entra, − sai, por SKU e lote. O saldo é a soma (view delivery_estoque).
--   venda        saída pela Saipos (tira do lote mais antigo)
--   conferencia  diferença da contagem física (motivo diz o porquê)
--   perda        venceu / amassado / estragou / caiu (com foto opcional)
--   entrada      o que o Gabriel guardou na reposição
--   lote         troca de lote sem mudar a quantidade (ex.: estoque inicial sem data)
CREATE TABLE IF NOT EXISTS delivery_movimentos (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  data            date NOT NULL,
  sku             text NOT NULL,
  lote            date,                             -- data de produção; vence = lote + 30
  tipo            text NOT NULL CHECK (tipo IN ('venda', 'conferencia', 'perda', 'entrada', 'lote')),
  quantidade      integer NOT NULL,
  motivo          text,
  reposicao_id    uuid REFERENCES delivery_reposicoes(id) ON DELETE CASCADE,
  custo_unitario  numeric(12,4),
  foto            text,                             -- foto da perda (JPEG pequeno em data URL)
  registrado_por  text,
  criado_em       timestamptz DEFAULT now()
);
CREATE INDEX IF NOT EXISTS delivery_movimentos_sku ON delivery_movimentos (sku, lote);
CREATE INDEX IF NOT EXISTS delivery_movimentos_data ON delivery_movimentos (data DESC);

CREATE OR REPLACE VIEW delivery_estoque WITH (security_invoker = true) AS
  SELECT sku, lote, sum(quantidade)::integer AS saldo
  FROM delivery_movimentos GROUP BY sku, lote HAVING sum(quantidade) <> 0;

DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['delivery_limites', 'delivery_saipos', 'delivery_reposicoes', 'delivery_movimentos'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS public_all ON %I', t);
    EXECUTE format('CREATE POLICY public_all ON %I FOR ALL USING (true) WITH CHECK (true)', t);
  END LOOP;
END $$;

-- Limites iniciais (venda média por dia na Saipos, 01/11–20/12/2026)
INSERT INTO delivery_limites (sku, nome, limite_normal, limite_sexta)
SELECT sku, nome,
       greatest(2, ceil(dia * 1.25 + 1.65 * sqrt(dia * 1.25)))::int,
       greatest(3, ceil(dia * 2.67 + 1.65 * sqrt(dia * 2.67)))::int
FROM (VALUES
  ('BOLO_CENOURA_100', 'Bolinho Cenoura 100g', 5.56), ('PM_BRI_100', 'PM Brigadeiro 100g', 5.38),
  ('PM_DOCE_DE_LEITE_100', 'PM Doce de Leite 100g', 5.36), ('BRI_60', 'No Pote Brigadeiro 60g', 3.70),
  ('PM_AVE_T_100', 'PM Avelã Trufado 100g', 3.50), ('PM_BJ_100', 'PM Beijinho Preto 100g', 3.10),
  ('PM_BJ__BRA_100', 'PM Beijinho Branco 100g', 2.80), ('PM_CHOCO_DOCE_DE_LEITE_100', 'Chocotone de Doce de Leite', 2.04),
  ('COOKIES_60', 'No Pote Cookies''n Cream 60g', 2.02), ('PM_CHOCO_BRI_100', 'Chocotone de Brigadeiro', 1.90),
  ('PM_COOKIES_100', 'PM Cookies''n Cream 100g', 1.84), ('PM_CHOCO_AVE_100', 'Chocotone de Avelã', 1.82),
  ('PISTACHE_60', 'No Pote Pistache 60g', 1.32), ('DOCE_DE_LEITE_60', 'Doce de Leite com Whey 60g', 1.06),
  ('PM_CHOCO_PISTACHE_100', 'Chocotone de Pistache', 1.04), ('BARRA_CHO_180', 'Barra Brigadeiro 180g', 0.82),
  ('BJ_60', 'No Pote Beijinho 60g', 0.80), ('BARRA_DOCE_DE_LEITE_180', 'Barra Doce de Leite 180g', 0.56),
  ('AVELA_60', 'No Pote Avelã 60g', 0.46), ('M_BOLO_CENOURA_60', 'Bolinho de Cenoura Fit 60g', 0.42),
  ('M_PM_DOCE_DE_LEITE_60', 'Pão de Mel de Doce de Leite 60g', 0.40), ('BARRA_COOKIES_180', 'Barra Cookies''n Cream 180g', 0.34),
  ('M_PM_BJ_60', 'Pão de Mel de Beijinho Preto 60g', 0.30), ('M_PM_BRI_60', 'Pão de Mel de Brigadeiro 60g', 0.30),
  ('BARRA_BRA_180', 'Barra Avelã Trufado 180g', 0.30), ('BARRA_PISTACHE_CHOC_180', 'Barra Pistache Preta 180g', 0.24),
  ('M_PM_AVE_T_60', 'Pão de Mel de Avelã Trufado 60g', 0.14), ('BARRA_PISTACHE_180', 'Barra Pistache Branca 180g', 0.14),
  ('PM_AME_100', 'PM Pasta Amendoim 100g', 0.12)
) AS v(sku, nome, dia)
ON CONFLICT (sku) DO NOTHING;

-- Conferência
SELECT (SELECT count(*) FROM delivery_limites) AS limites,
       (SELECT count(*) FROM pg_policies WHERE tablename LIKE 'delivery_%') AS politicas;
