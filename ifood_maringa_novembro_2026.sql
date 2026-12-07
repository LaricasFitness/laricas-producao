-- iFood Maringá (PR), novembro/2026. O "Faturamento" do portal mostra R$ 0,00 para essa loja, então os valores vêm
-- do Relatório de Conciliação do iFood (.xlsx, competência 2026-11, loja 3576157, CNPJ 52.031.777/0003-89).
-- Classificação no mesmo formato do Faturamento do portal (cancelamentos já abatidos):
--   Vendas 6.589,28 = entrada financeira 5.315,33 − taxa de serviço e de parcelamento pagas pelo cliente (156,45,
--          ficam com o iFood) + promoções custeadas pelo iFood 701,33 e pela indústria 12,00 + promoções da loja 717,07
--   Promoções 717,07 = promoção custeada pela loja 309,97 + promoção da loja no delivery 407,10
--   Taxas 1.002,75 = comissão (entrega própria) 704,80 + taxa de transação 187,95 + mensalidade 110,00
--   Recebido 4.869,46 = soma do que impacta o repasse no relatório. 117 pedidos (118 vendas − 1 cancelado),
--   igual ao Desempenho do portal.
-- Pode rodar mais de uma vez.

INSERT INTO dre_canal_competencia
  (mes, canal, unidade, vendas, promocoes, taxas, servicos, marketing, ajustes, total_faturamento, unidade_print, origem, detalhes, atualizado_em)
VALUES ('2026-11', 'iFood', 'PR', 6589.28, 717.07, 1002.75, 0, 0, 0, 4869.46, 'Laricas Fitness - Doces Proteicos Maringá', 'planilha',
  '[{"grupo":"vendas","descricao":"Vendas (117)","valor":6589.28},
    {"grupo":"promocoes","descricao":"Promoção custeada pela loja","valor":-309.97},
    {"grupo":"promocoes","descricao":"Promoção custeada pela loja no delivery","valor":-407.10},
    {"grupo":"taxas","descricao":"Comissão do iFood (entrega própria da loja)","valor":-704.80},
    {"grupo":"taxas","descricao":"Taxa de transação","valor":-187.95},
    {"grupo":"taxas","descricao":"Mensalidade","valor":-110.00}]'::jsonb, now())
ON CONFLICT (mes, canal, unidade) DO UPDATE SET
  vendas = EXCLUDED.vendas, promocoes = EXCLUDED.promocoes, taxas = EXCLUDED.taxas, servicos = EXCLUDED.servicos,
  marketing = EXCLUDED.marketing, ajustes = EXCLUDED.ajustes, total_faturamento = EXCLUDED.total_faturamento,
  unidade_print = EXCLUDED.unidade_print, origem = EXCLUDED.origem, detalhes = EXCLUDED.detalhes, atualizado_em = now();

-- Aba Receitas da DRE (mesma conta e ordem de outubro)
INSERT INTO dre_receitas (mes, canal, conta, bruto, descontos, comissao, pedidos, ordem, por, em)
VALUES ('2026-11', 'iFood PR', 'rec.delivery', 6589.28, 717.07, 1002.75, 117, 5, 'Administrador', now())
ON CONFLICT (mes, canal) DO UPDATE SET
  bruto = EXCLUDED.bruto, descontos = EXCLUDED.descontos, comissao = EXCLUDED.comissao, pedidos = EXCLUDED.pedidos, em = now();

-- Conferência: plataformas 6.589,28 / 717,07 / 1.002,75 / 4.869,46; Receitas 6.589,28 / 717,07 / 1.002,75 / 117
SELECT 'plataformas' AS onde, vendas AS bruto, promocoes AS descontos, taxas AS comissao, total_faturamento::text AS outro
  FROM dre_canal_competencia WHERE mes = '2026-11' AND canal = 'iFood' AND unidade = 'PR'
UNION ALL
SELECT 'dre_receitas', bruto, descontos, comissao, pedidos::text FROM dre_receitas WHERE mes = '2026-11' AND canal = 'iFood PR';
