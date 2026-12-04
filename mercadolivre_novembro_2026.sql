-- Mercado Livre, novembro/2026: foi salvo pela versão da tela de antes da correção, com o frete pago pelo
-- comprador (R$ 53,94) somado na receita. Esse frete fica com o Mercado Livre, não é receita da loja.
-- Receita 3.211,70 → 3.157,76; comissão e taxas 1.013,68 (comissão 585,98 + frete pago ao ML 427,70);
-- recebido 2.198,02 → 2.144,08. Tira a linha "Frete cobrado" do detalhe. Pode rodar mais de uma vez.

UPDATE dre_canal_competencia
   SET vendas = 3157.76, total_faturamento = 2144.08,
       detalhes = (SELECT jsonb_agg(x) FROM jsonb_array_elements(detalhes) x WHERE x->>'descricao' <> 'Frete cobrado'),
       atualizado_em = now()
 WHERE mes = '2026-11' AND canal = 'Mercado Livre' AND unidade = '' AND vendas = 3211.70;

-- Aba Receitas da DRE: o "Preencher" levou o valor de antes da correção (e não refaz linha que já tem valor)
UPDATE dre_receitas SET bruto = 3157.76, em = now()
 WHERE mes = '2026-11' AND canal = 'Mercado Livre' AND bruto = 3211.70;

-- Conferência: 3.157,76 / 1.013,68 / 2.144,08, sem "Frete cobrado"; Receitas: 3.157,76 / 1.013,68 / 44
SELECT 'plataformas' AS onde, vendas AS bruto, taxas AS comissao, total_faturamento::text AS outro FROM dre_canal_competencia
 WHERE mes = '2026-11' AND canal = 'Mercado Livre'
UNION ALL
SELECT 'dre_receitas', bruto, comissao, pedidos::text FROM dre_receitas WHERE mes = '2026-11' AND canal = 'Mercado Livre';
