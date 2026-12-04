-- Mercado Pago, novembro/2026: Ativação e Balcão pela planilha de Vendas (Point e Código QR, aprovadas),
-- baixada em 04/12 (150 vendas, R$ 8.346,80, tarifas R$ 147,23). O .csv importado antes tinha só
-- 56 vendas da Ativação e 1 do Balcão.
--   Ativação = caixa Ativação (114 vendas, R$ 6.562,00) + caixa DECK 03 em 07/11, dia de ativação (10, R$ 390,80)
--   Balcão   = caixa DECK 03 nos outros dias (26 vendas, R$ 1.394,00)
-- Na aba Receitas da DRE, o Balcão soma o PIX direto da loja "Balcão - DECK 03" do Bling
-- (23 pedidos, R$ 1.046,80 em produtos, R$ 14,60 de desconto), que já estava lá.
-- Mercado Livre e links de pagamento não entram (já vêm da planilha do ML e do Bling).
-- Pode rodar mais de uma vez.

INSERT INTO dre_canal_competencia
  (mes, canal, unidade, vendas, promocoes, taxas, servicos, marketing, ajustes, total_faturamento, unidade_print, detalhes, origem, atualizado_em)
VALUES
  ('2026-11', 'Ativação', '', 6952.80, 0, 123.23, 0, 0, 0, 6829.57, 'Mercado Pago · loja Ativação',
   '[{"grupo":"vendas","descricao":"Vendas (124)","valor":6952.8},{"grupo":"taxas","descricao":"Tarifa do Mercado Pago","valor":-123.23}]'::jsonb,
   'planilha', now()),
  ('2026-11', 'Balcão', '', 1394.00, 0, 24.00, 0, 0, 0, 1370.00, 'Mercado Pago · loja Loja',
   '[{"grupo":"vendas","descricao":"Vendas (26)","valor":1394},{"grupo":"taxas","descricao":"Tarifa do Mercado Pago","valor":-24}]'::jsonb,
   'planilha', now())
ON CONFLICT (mes, canal, unidade) DO UPDATE SET
  vendas = EXCLUDED.vendas, promocoes = EXCLUDED.promocoes, taxas = EXCLUDED.taxas, servicos = EXCLUDED.servicos,
  marketing = EXCLUDED.marketing, ajustes = EXCLUDED.ajustes, total_faturamento = EXCLUDED.total_faturamento,
  unidade_print = EXCLUDED.unidade_print, detalhes = EXCLUDED.detalhes, origem = EXCLUDED.origem, atualizado_em = now();

-- Aba Receitas da DRE (o "Preencher" não mexe em linha que já tem valor)
UPDATE dre_receitas r
   SET bruto = k.bruto, descontos = k.descontos, comissao = k.comissao, pedidos = k.pedidos, em = now()
  FROM (VALUES ('Ativação', 6952.80, 0.00, 123.23, 124),
               ('Balcão',   2440.80, 14.60,  24.00,  49)) AS k(canal, bruto, descontos, comissao, pedidos)
 WHERE r.mes = '2026-11' AND r.canal = k.canal;

-- Conferência: Ativação 6.952,80 / 123,23 / 124 · Balcão 1.394,00 + 1.046,80 = 2.440,80 / 24,00 / 49
SELECT 'plataformas' AS onde, canal, vendas AS bruto, taxas AS comissao, detalhes->0->>'descricao' AS pedidos
  FROM dre_canal_competencia WHERE mes = '2026-11' AND canal IN ('Ativação', 'Balcão')
UNION ALL
SELECT 'dre_receitas', canal, bruto, comissao, pedidos::text
  FROM dre_receitas WHERE mes = '2026-11' AND canal IN ('Ativação', 'Balcão')
ORDER BY 1, 2;
