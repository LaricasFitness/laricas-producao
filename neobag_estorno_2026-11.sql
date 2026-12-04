-- NEOBAG, 15/11/2026, R$ 5.000,00 "Estorno pedido sacolas" (lançamento 27439860031 do caixa do Bling):
-- é a devolução das 5 parcelas de R$ 1.000 das sacolas reutilizáveis (jun a out/26, embalagem de envio),
-- não receita. A categoria do Bling ("Reembolsos e Multas") levava para "Multas e reembolsos recebidos".
-- Passa a ser estorno de embalagem de envio (classificação só deste lançamento; a regra da categoria
-- continua valendo para as multas de verdade):
--   competência: some (embalagem de envio é estimada por pedido; as parcelas também não entraram)
--   caixa: reduz a despesa de embalagem de envio de novembro
-- E zera "Multas e reembolsos recebidos" de novembro na aba Receitas (era só esse lançamento).
-- Pode rodar mais de uma vez.

INSERT INTO dre_classificacao (origem, id_bling, conta, por)
VALUES ('caixa', '27439860031', 'cmv.envio', 'Sistema (correção)')
ON CONFLICT (origem, id_bling) DO UPDATE SET conta = EXCLUDED.conta, por = EXCLUDED.por, em = now();

UPDATE dre_receitas SET bruto = 0, em = now()
 WHERE mes = '2026-11' AND conta = 'rec.outras' AND bruto = 5000;

-- Conferência: classificação cmv.envio; Multas de novembro = 0
SELECT 'classificação' AS o_que, conta AS valor FROM dre_classificacao WHERE origem = 'caixa' AND id_bling = '27439860031'
UNION ALL
SELECT 'Multas nov/26', bruto::text FROM dre_receitas WHERE mes = '2026-11' AND conta = 'rec.outras';
