-- NF 25.380 (Luckau, 35 pacotes de cobertura ao leite, 70.350 g, R$ 4.441,50):
-- a nota é de 30/11, mas os pacotes chegaram DEPOIS da contagem de 30/11.
-- Prova: em 30/11 contaram 134.000 g das duas coberturas; hoje (04/12) 162.000 g, sem
-- nenhuma outra compra. Se os 35 pacotes já estivessem lá em 30/11, o estoque teria
-- crescido 28 kg em 4 dias de produção. Com eles chegando depois, o consumo de
-- 01 a 04/12 dá 42,4 kg contra 41,8 kg das fichas.
-- Com a data de 30/11, os 70 kg entravam no CMV de novembro (consumo que não houve)
-- e saíam de dezembro. Passa a data para 01/12; o número e a data da NF ficam na observação.
-- Pode rodar mais de uma vez: só age se ainda estiver em 30/11.

BEGIN;

INSERT INTO log_acoes (usuario_nome, acao, descricao, tabela, registro_id, dados_anteriores, dados_novos)
SELECT 'Sistema (correção)', 'corrigir_data_compra',
       'NF 25.380 (cobertura ao leite, 35 pct): chegou depois da contagem de 30/11 → compra de dezembro',
       'mp_compras', id, jsonb_build_object('data_compra', data_compra), '{"data_compra":"2026-12-01"}'
  FROM mp_compras
 WHERE id = 'aa674f42-5a8f-49fd-8719-eb1843dcca29' AND data_compra = '2026-11-30';

UPDATE mp_compras
   SET data_compra = '2026-12-01',
       observacao = observacao || ' [NF emitida em 30/11; chegou depois da contagem de 30/11 — conta em dezembro]'
 WHERE id = 'aa674f42-5a8f-49fd-8719-eb1843dcca29' AND data_compra = '2026-11-30';

COMMIT;

-- Conferência
SELECT numero_nf, data_compra, quantidade, custo_total, observacao
  FROM mp_compras WHERE id = 'aa674f42-5a8f-49fd-8719-eb1843dcca29';
