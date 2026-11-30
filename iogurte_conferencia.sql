-- Iogurte Integral: a compra de 09/11 (Tenda, NF 000134033) foi corrigida depois da contagem de 30/11.
-- A contagem guardou uma "foto" com o lançamento errado: saldo do sistema 3.402.240 g e custo 0,0002/g
-- (a compra estava com 3.400.000 g em vez de 13.600 g). Corrige a foto:
--   saldo do sistema = 3.402.240,432 − 3.400.000 + 13.600 = 15.840,432 g (= compras 26.995 g − consumos 11.154,566 g)
--   custo = preço médio das compras dos 30 dias até a contagem = 512,34 / 26.910 g = 0,019039/g
-- Não mexe no contado (6.120 g), no estoque atual nem no CMV (o CMV já usa a compra corrigida).
UPDATE conferencia_mp
   SET estoque_sistema = 15840.432, custo_unitario = 0.019039
 WHERE id = '9f74b8f6-c031-4664-b353-c11922af1b32' AND estoque_sistema > 3000000;

-- Conferir: SELECT estoque_sistema, estoque_contado, custo_unitario FROM conferencia_mp WHERE id = '9f74b8f6-c031-4664-b353-c11922af1b32';
