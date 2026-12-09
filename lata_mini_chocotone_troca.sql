-- Troca da "Lata de Mini Pães de Mel | Chocotone" (LATA_MINI_CHOCO_12) pela "Lata de Mini Chocotone" (LATA_MINI_CHOCOTONE_8).
-- A lata antiga já foi produzida (12/11 e 04/12), então o cadastro fica guardado, desativado e escondido;
-- produção, planejamentos e histórico de pedidos continuam nela (é o que aconteceu).
-- A contagem de 30/11 (202 latas) passa para a Lata de Mini Chocotone: vira o estoque dela.
-- Pode rodar de novo sem efeito duplicado.

WITH velha AS (
  SELECT id FROM embalagens WHERE codigo = 'LATA_MINI_CHOCO_12'
), nova AS (
  SELECT id FROM embalagens WHERE codigo = 'LATA_MINI_CHOCOTONE_8'
), inv AS (
  UPDATE inventarios SET embalagem_id = (SELECT id FROM nova)
   WHERE embalagem_id = (SELECT id FROM velha)
  RETURNING id
), conf AS (
  UPDATE conferencia_estoque SET embalagem_id = (SELECT id FROM nova)
   WHERE embalagem_id = (SELECT id FROM velha)
  RETURNING id
), desativa AS (
  UPDATE embalagens SET ativo = false, visivel_producao = false, visivel_estoque = false, visivel_analise = false
   WHERE id = (SELECT id FROM velha)
  RETURNING id
)
SELECT (SELECT count(*) FROM inv) AS inventarios_movidos,
       (SELECT count(*) FROM conf) AS conferencias_movidas,
       (SELECT count(*) FROM desativa) AS lata_antiga_desativada;

-- Conferir (resultado esperado: a antiga inativa e sem contagem; a nova ativa com a contagem de 202 em 30/11):
-- SELECT e.codigo, e.nome, e.ativo, i.quantidade, i.data_inventario
--   FROM embalagens e LEFT JOIN inventarios i ON i.embalagem_id = e.id
--  WHERE e.codigo IN ('LATA_MINI_CHOCO_12', 'LATA_MINI_CHOCOTONE_8');
