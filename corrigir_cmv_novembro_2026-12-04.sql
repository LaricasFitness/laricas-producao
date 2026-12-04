-- CMV de novembro: água sem custo e contagem de Cacau digitada em kg.
-- Pode rodar mais de uma vez: cada passo só age se ainda não foi feito.

BEGIN;

-- 1. Água sem custo. O custo de R$ 0,016/ml (R$ 16/L) vinha de uma única compra de
--    05/08 (1 L, R$ 15,95) — valor de iogurte, não de água. Com isso a água pesava
--    R$ 1.194 no teórico de novembro e ~R$ 0,31 em cada pão de mel (750 ml por chá).
--    A água continua na ficha do chá (conta no rendimento); só deixa de ter custo.
--    Sem compra nova de água, o preço médio não é recalculado (nunca grava zero).
INSERT INTO log_acoes (usuario_nome, acao, descricao, tabela, registro_id, dados_anteriores, dados_novos)
SELECT 'Sistema (correção)', 'zerar_custo_mp', 'Água sem custo: sai do CMV e das fichas',
       'materias_primas', id, jsonb_build_object('custo_unitario', custo_unitario), '{"custo_unitario":0}'
  FROM materias_primas WHERE nome = 'Água' AND custo_unitario > 0;
UPDATE materias_primas SET custo_unitario = 0, atualizado_em = now()
 WHERE nome = 'Água' AND custo_unitario > 0;

-- 2. Cacau em pó: contagens de 30/10 (3,85) e 05/11 (2,14) digitadas em kg num item em g.
--    O 30/10 virou o estoque final de outubro (3,85 g) e o inicial de novembro: o CMV real
--    de outubro ficou R$ 116 a mais e o de novembro 3,8 kg a menos (−87% contra o teórico).
INSERT INTO log_acoes (usuario_nome, acao, descricao, tabela, registro_id, dados_anteriores, dados_novos)
SELECT 'Sistema (correção)', 'corrigir_contagem_mp',
       'Contagem de "Cacau em pó" em ' || to_char(data_conferencia, 'DD/MM') || ' digitada em kg: ' ||
       estoque_contado || ' → ' || estoque_contado * 1000 || ' g',
       'conferencia_mp', id, jsonb_build_object('estoque_contado', estoque_contado),
       jsonb_build_object('estoque_contado', estoque_contado * 1000)
  FROM conferencia_mp
 WHERE id IN ('c92ac382-ef9b-402f-9afb-adc295d43e30', '05a68d00-3bfd-490b-800e-0983dd93a06f')
   AND estoque_contado < 100;
UPDATE conferencia_mp
   SET estoque_contado = estoque_contado * 1000,
       observacao = coalesce(observacao, '') || ' [corrigido 04/12: contagem estava em kg]'
 WHERE id IN ('c92ac382-ef9b-402f-9afb-adc295d43e30', '05a68d00-3bfd-490b-800e-0983dd93a06f')
   AND estoque_contado < 100;
-- O saldo atual parte da contagem de 30/11 (5.492 g): não muda.

-- 3. Reabre outubro (e novembro, se já tiver fechado) para recalcular com o Cacau certo.
--    O primeiro acesso ao sistema fecha de novo; novembro só fecha a partir de 05/12.
INSERT INTO log_acoes (usuario_nome, acao, descricao, tabela)
SELECT 'Sistema (correção)', 'reabrir_cmv', 'CMV reaberto a partir de 10/2026: contagem de Cacau corrigida (kg → g)', 'fechamento_cmv'
 WHERE EXISTS (SELECT 1 FROM fechamento_cmv WHERE mes >= '2026-10'
                 AND fechado_em < (SELECT max(criado_em) FROM log_acoes WHERE acao = 'corrigir_contagem_mp' AND descricao LIKE 'Contagem de "Cacau%'));
DELETE FROM fechamento_cmv
 WHERE mes >= '2026-10'
   AND fechado_em < (SELECT max(criado_em) FROM log_acoes WHERE acao = 'corrigir_contagem_mp' AND descricao LIKE 'Contagem de "Cacau%');

COMMIT;

-- Conferência
SELECT nome, custo_unitario FROM materias_primas WHERE nome = 'Água'
UNION ALL
SELECT 'Cacau ' || to_char(data_conferencia, 'DD/MM'), estoque_contado FROM conferencia_mp
 WHERE id IN ('c92ac382-ef9b-402f-9afb-adc295d43e30', '05a68d00-3bfd-490b-800e-0983dd93a06f')
UNION ALL
SELECT 'meses fechados a partir de out', count(DISTINCT mes) FROM fechamento_cmv WHERE mes >= '2026-10';
