-- Laricas Experience, novembro/2026: 1 pedido de R$ 255,00 no Bling (loja "Laricas Experience - Pago"), pago por boleto.
-- Não passa pela maquininha do Mercado Pago, então não estava em nenhuma linha da DRE. Entra em
-- "Ativação e eventos" (rec.ativ), na linha Ativação: 6.952,80 → 7.207,80 e 124 → 125 pedidos.
-- Só altera se a linha ainda estiver com o valor só do Mercado Pago (pode rodar mais de uma vez).

UPDATE dre_receitas SET bruto = 7207.80, pedidos = 125, obs = 'Inclui Laricas Experience pago por boleto (R$ 255,00, 1 pedido)', em = now()
 WHERE mes = '2026-11' AND canal = 'Ativação' AND bruto = 6952.80;

-- Conferência: 7.207,80 / 0 / 123,23 / 125
SELECT canal, bruto, descontos, comissao, pedidos, obs FROM dre_receitas WHERE mes = '2026-11' AND canal = 'Ativação';
