-- Keeta, novembro/2026: Billing report do portal (loja 159486639, 01/11 a 30/11), lido pelo planilhaKeeta.js.
-- Receita 2.136,50; promoções 462,77; comissão e taxas 382,03 (comissão básica 166,46 + distância 162,00 +
-- pagamento online 53,57); recebido 1.291,70; 29 pedidos. Sem taxa de serviço mensal em novembro.
-- Também põe na aba Receitas os pedidos da 99 Food (BV 65, BK 47), que a planilha reimportada já traz no detalhe.
-- Pode rodar mais de uma vez.

INSERT INTO dre_canal_competencia (mes, canal, unidade, unidade_print, origem, vendas, promocoes, taxas, servicos, marketing, ajustes, total_faturamento, detalhes, atualizado_em)
VALUES ('2026-11', 'Keeta', '', 'Laricas Fitness - Bela Vista - Doces Fit Proteicos', 'planilha',
        2136.50, 462.77, 382.03, 0, 0, 0, 1291.70,
        '[{"grupo":"vendas","descricao":"Total do item (29 pedidos)","valor":2136.5},
          {"grupo":"promocoes","descricao":"Custos de promoção do item por conta da loja","valor":-462.77},
          {"grupo":"taxas","descricao":"Comissão básica","valor":-166.46},
          {"grupo":"taxas","descricao":"Taxa adicional de distância","valor":-162},
          {"grupo":"taxas","descricao":"Taxa de pagamento online","valor":-53.57}]'::jsonb, now())
ON CONFLICT (mes, canal, unidade) DO UPDATE SET
  unidade_print = EXCLUDED.unidade_print, origem = EXCLUDED.origem, vendas = EXCLUDED.vendas, promocoes = EXCLUDED.promocoes,
  taxas = EXCLUDED.taxas, servicos = EXCLUDED.servicos, marketing = EXCLUDED.marketing, ajustes = EXCLUDED.ajustes,
  total_faturamento = EXCLUDED.total_faturamento, detalhes = EXCLUDED.detalhes, atualizado_em = now();

-- Aba Receitas da DRE (mesma conta e ordem de outubro)
INSERT INTO dre_receitas (mes, canal, conta, bruto, descontos, comissao, pedidos, ordem, por, em)
VALUES ('2026-11', 'Keeta', 'rec.delivery', 2136.50, 462.77, 382.03, 29, 8, 'Administrador', now())
ON CONFLICT (mes, canal) DO UPDATE SET
  bruto = EXCLUDED.bruto, descontos = EXCLUDED.descontos, comissao = EXCLUDED.comissao, pedidos = EXCLUDED.pedidos, em = now();

UPDATE dre_receitas r SET pedidos = v.pedidos, em = now()
  FROM (VALUES ('99 Food BV', 65), ('99 Food BK', 47)) AS v(canal, pedidos)
 WHERE r.mes = '2026-11' AND r.canal = v.canal AND r.pedidos = 0;

-- Conferência: Keeta 2.136,50 / 462,77 / 382,03 / 29; 99 BV 65 e BK 47 pedidos
SELECT canal, bruto, descontos, comissao, pedidos FROM dre_receitas
 WHERE mes = '2026-11' AND (canal = 'Keeta' OR canal LIKE '99 Food%') ORDER BY ordem;
