-- Laricas Experience, novembro/2026: 1 pedido no Bling (loja "Laricas Experience - Pago"), pago por boleto. É revenda.
-- Não passa pela maquininha nem pela loja "Revenda" do Bling, então não estava em nenhuma linha da DRE.
-- Entra na linha Revenda como as outras lojas do Bling (receita = total dos produtos): R$ 240,00
-- (o pedido soma R$ 255,00 com R$ 15,00 de frete/outras, que na Revenda não entram como receita).
-- Revenda: 19.359,94 → 19.599,94 (descontos 124,66 iguais). Daqui em diante o "Preencher" já soma essa loja na Revenda.
-- Se a versão anterior deste arquivo (que punha o pedido em Ativação) foi rodada, desfaz.
-- Pode rodar mais de uma vez.

UPDATE dre_receitas SET bruto = 6952.80, pedidos = 124, obs = NULL, em = now()
 WHERE mes = '2026-11' AND canal = 'Ativação' AND bruto = 7207.80;

UPDATE dre_receitas SET bruto = 19599.94, obs = 'Inclui Laricas Experience (revenda por boleto, R$ 240,00)', em = now()
 WHERE mes = '2026-11' AND canal = 'Revenda' AND bruto = 19359.94;

-- Conferência: Ativação 6.952,80 / 124; Revenda 19.599,94 / 124,66
SELECT canal, bruto, descontos, comissao, pedidos, obs FROM dre_receitas
 WHERE mes = '2026-11' AND canal IN ('Ativação', 'Revenda') ORDER BY ordem;
