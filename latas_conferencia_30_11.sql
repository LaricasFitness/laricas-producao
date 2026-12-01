-- Conferência de 30/11/2026: latas que foram contadas mas não lançadas.
-- Lança como se fosse junto com o resto da conferência de ontem (mesmo horário: 30/11 23:15 UTC):
--   • conferencia_estoque: histórico (sistema × contado, custo do dia)
--   • inventarios: o número contado vira o saldo (é o estoque final de novembro no CMV)
-- "Sistema" = saldo que o sistema calculava às 23:15 de 30/11 (última contagem + recebimentos − produção).
-- Só insere se a lata ainda não tiver contagem em 30/11 (pode rodar de novo sem duplicar).

WITH contagem(codigo, contado, sistema) AS (VALUES
  ('LATA_EVO_MINI_PM_8',            6, 109),
  ('LATA_MINI_BOLINHO_CENOURA_8',  245, 222),
  ('LATA_MINI_PM_8',               362, 395),
  ('LATA_MINI_PM_DOCE_DE_LEITE_8', 120, 141),
  ('LATA_AUGUSTO_DIAS_MINI_PM_8',  130, 114),
  ('LATA_MINI_CHOCO_12',           202,  -1),
  ('LATA_N2_MINI_PM_8',            150, 150),
  ('LATA_O3_MINI_PM_8',            115, 141)
), alvo AS (
  SELECT e.id, e.custo_unitario, c.contado, c.sistema
    FROM contagem c JOIN embalagens e ON e.codigo = c.codigo
   WHERE NOT EXISTS (SELECT 1 FROM inventarios i WHERE i.embalagem_id = e.id AND i.data_inventario = '2026-11-30')
), conf AS (
  INSERT INTO conferencia_estoque (embalagem_id, data_conferencia, estoque_sistema, estoque_contado, responsavel, ajuste_aplicado, custo_unitario, criado_em)
  SELECT id, '2026-11-30', sistema, contado, 'Fechamento 30/11 (latas lançadas em 01/12)', true, coalesce(custo_unitario, 0), '2026-11-30 23:15:30+00'
    FROM alvo
  RETURNING embalagem_id
)
INSERT INTO inventarios (embalagem_id, quantidade, data_inventario, observacao, criado_em)
SELECT id, contado, '2026-11-30', 'Conferência física — sistema: ' || sistema || ', contado: ' || contado || ' (latas do fechamento de 30/11, lançadas em 01/12)', '2026-11-30 23:15:30+00'
  FROM alvo;

-- Conferir:
-- SELECT e.nome, i.quantidade, i.data_inventario FROM inventarios i JOIN embalagens e ON e.id = i.embalagem_id
--  WHERE e.codigo LIKE 'LATA%' AND i.data_inventario = '2026-11-30' ORDER BY e.nome;
