-- Adesivos: o Pão de Mel 60g usa o mesmo adesivo do MINI fora da lata, e cada mini/60g fora da lata leva 1 adesivo de QR Code.
-- (Os minis das latas são lançados pelo SKU da lata, que não baixa nem um nem outro.)

-- 1) 60g passa a baixar o adesivo MINI do mesmo sabor (mesmo vínculo de filme e tabela nutricional)
INSERT INTO produto_embalagem (sku_produto, embalagem_id, quantidade, observacao)
SELECT p.sku60, e.id, 1, 'Mesmo adesivo do MINI'
  FROM (VALUES
    ('M_PM_AVE_T_60',         'MINI_PM_AVE_T_30'),
    ('M_PM_BJ_60',            'MINI_PM_BJ_30'),
    ('M_PM_BRI_60',           'MINI_PM_BRI_30'),
    ('M_PM_DOCE_DE_LEITE_60', 'MINI_PM_DOCE_DE_LEITE_30'),
    ('M_BOLO_CENOURA_60',     'MINI_BOLO_CENOURA_30')
  ) AS p(sku60, mini)
  JOIN embalagens e ON e.codigo = p.mini
 WHERE NOT EXISTS (SELECT 1 FROM produto_embalagem x WHERE x.sku_produto = p.sku60 AND x.embalagem_id = e.id);

-- O "rótulo 60g" não existe fisicamente: sem custo próprio (o custo vem do adesivo MINI) e fora da Situação do estoque.
-- Na conferência ele some sozinho (rótulo que usa o adesivo de outro produto).
UPDATE embalagens SET custo_unitario = 0, visivel_estoque = false, atualizado_em = now()
 WHERE codigo IN ('M_PM_AVE_T_60', 'M_PM_BJ_60', 'M_PM_BRI_60', 'M_PM_DOCE_DE_LEITE_60', 'M_BOLO_CENOURA_60');

-- 2) Adesivo de QR Code: item novo de estoque (conta na conferência, compra pela tela de Compras)
INSERT INTO embalagens (codigo, nome, categoria, tipo, ativo, visivel_estoque, visivel_producao, visivel_analise,
                        custo_unitario, estoque_referencia, estoque_referencia_data)
SELECT 'ADESIVO_QRCODE', 'Adesivo QR Code', 'Adesivos', 'embalagem', true, true, false, false, 0, 0, '2026-12-01'
 WHERE NOT EXISTS (SELECT 1 FROM embalagens WHERE codigo = 'ADESIVO_QRCODE');

-- 1 por mini (todos os MINI, inclusive os Mini Chocotones) e por 60g
INSERT INTO produto_embalagem (sku_produto, embalagem_id, quantidade, observacao)
SELECT r.codigo, q.id, 1, 'QR Code (fora da lata)'
  FROM embalagens r CROSS JOIN (SELECT id FROM embalagens WHERE codigo = 'ADESIVO_QRCODE') q
 WHERE r.ativo AND r.tipo = 'rotulo' AND r.categoria IN ('Mini Pão de Mel 30g', 'Pão de Mel 60g')
   AND NOT EXISTS (SELECT 1 FROM produto_embalagem x WHERE x.sku_produto = r.codigo AND x.embalagem_id = q.id);

-- Conferir:
-- SELECT pe.sku_produto, e.codigo, pe.quantidade FROM produto_embalagem pe JOIN embalagens e ON e.id = pe.embalagem_id
--  WHERE e.codigo = 'ADESIVO_QRCODE' OR pe.observacao = 'Mesmo adesivo do MINI' ORDER BY 1;
