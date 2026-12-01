-- QR Code são dois adesivos: um do Mini e um do Pão de Mel 65g (o "60g" do sistema).
-- 1) O adesivo já criado vira o do Mini; cria o do PM 65g e passa para ele os vínculos dos 60g.
-- 2) Lança a contagem de hoje: 728 Mini e 621 PM 65g (conferência + inventário, o número contado vira o saldo).

UPDATE embalagens SET codigo = 'ADESIVO_QRCODE_MINI', nome = 'Adesivo QR Code Mini', atualizado_em = now()
 WHERE codigo = 'ADESIVO_QRCODE';

INSERT INTO embalagens (codigo, nome, categoria, tipo, ativo, visivel_estoque, visivel_producao, visivel_analise,
                        custo_unitario, estoque_referencia, estoque_referencia_data)
SELECT 'ADESIVO_QRCODE_PM65', 'Adesivo QR Code PM 65g', 'Adesivos', 'embalagem', true, true, false, false, 0, 0, '2026-12-01'
 WHERE NOT EXISTS (SELECT 1 FROM embalagens WHERE codigo = 'ADESIVO_QRCODE_PM65');

UPDATE produto_embalagem
   SET embalagem_id = (SELECT id FROM embalagens WHERE codigo = 'ADESIVO_QRCODE_PM65')
 WHERE embalagem_id = (SELECT id FROM embalagens WHERE codigo = 'ADESIVO_QRCODE_MINI')
   AND sku_produto IN (SELECT codigo FROM embalagens WHERE categoria = 'Pão de Mel 60g');

WITH contagem(codigo, contado) AS (VALUES ('ADESIVO_QRCODE_MINI', 728), ('ADESIVO_QRCODE_PM65', 621)),
alvo AS (
  SELECT e.id, e.custo_unitario, c.contado FROM contagem c JOIN embalagens e ON e.codigo = c.codigo
   WHERE NOT EXISTS (SELECT 1 FROM inventarios i WHERE i.embalagem_id = e.id AND i.data_inventario = '2026-12-01')
), conf AS (
  INSERT INTO conferencia_estoque (embalagem_id, data_conferencia, estoque_sistema, estoque_contado, responsavel, ajuste_aplicado, custo_unitario)
  SELECT id, '2026-12-01', 0, contado, 'Contagem inicial do QR Code', true, coalesce(custo_unitario, 0) FROM alvo
  RETURNING embalagem_id
)
INSERT INTO inventarios (embalagem_id, quantidade, data_inventario, observacao)
SELECT id, contado, '2026-12-01', 'Contagem inicial do QR Code: ' || contado FROM alvo;

-- Conferir:
-- SELECT e.nome, i.quantidade, (SELECT count(*) FROM produto_embalagem pe WHERE pe.embalagem_id = e.id) AS produtos
--   FROM embalagens e LEFT JOIN inventarios i ON i.embalagem_id = e.id WHERE e.codigo LIKE 'ADESIVO_QRCODE%';
