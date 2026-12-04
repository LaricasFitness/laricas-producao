-- Coberturas: em novembro uma caixa de 10 pacotes de cobertura BRANCA foi contada como
-- AO LEITE (informado pela pessoa responsável na conferência de 04/12, que já contou certo).
-- Corrige as contagens de 27/11 e 30/11: 20.000 g saem do ao leite e vão para o branco.
-- A de 30/11 é o estoque final de novembro e o inicial de dezembro; a de 27/11 só deixa o
-- histórico coerente. O saldo de hoje não muda: parte da contagem de 04/12.
-- Pode rodar mais de uma vez: só age se a contagem ainda estiver com o valor original.

BEGIN;

CREATE TEMP TABLE _corr (id uuid, de numeric, para numeric) ON COMMIT DROP;
INSERT INTO _corr VALUES
  ('51a18e27-84f9-47fe-8d1f-5f251a757c20', 68000, 48000),   -- ao leite 27/11
  ('685691f2-7e0a-4e98-b281-b48e6946525f', 80000, 100000),  -- branco   27/11
  ('748b6226-eafa-4d43-bd0f-a9d262e6e5ba', 60000, 40000),   -- ao leite 30/11
  ('bd5b03da-62e5-4f4a-9841-aadc96aebe30', 74000, 94000);   -- branco   30/11

INSERT INTO log_acoes (usuario_nome, acao, descricao, tabela, registro_id, dados_anteriores, dados_novos)
SELECT 'Sistema (correção)', 'corrigir_contagem_mp',
       'Contagem de "' || mp.nome || '" em ' || to_char(c.data_conferencia, 'DD/MM') || ': ' ||
       k.de || ' → ' || k.para || ' g (caixa de 10 pacotes de branco contada como ao leite)',
       'conferencia_mp', c.id, jsonb_build_object('estoque_contado', c.estoque_contado),
       jsonb_build_object('estoque_contado', k.para)
  FROM conferencia_mp c JOIN _corr k ON k.id = c.id JOIN materias_primas mp ON mp.id = c.materia_prima_id
 WHERE c.estoque_contado = k.de;

UPDATE conferencia_mp c
   SET estoque_contado = k.para,
       observacao = coalesce(c.observacao, '') || ' [corrigido 04/12: caixa de 10 pacotes de branco estava contada como ao leite]'
  FROM _corr k
 WHERE k.id = c.id AND c.estoque_contado = k.de;

COMMIT;

-- Conferência
SELECT mp.nome, c.data_conferencia, c.estoque_contado
  FROM conferencia_mp c JOIN materias_primas mp ON mp.id = c.materia_prima_id
 WHERE c.id IN ('51a18e27-84f9-47fe-8d1f-5f251a757c20', '685691f2-7e0a-4e98-b281-b48e6946525f',
                '748b6226-eafa-4d43-bd0f-a9d262e6e5ba', 'bd5b03da-62e5-4f4a-9841-aadc96aebe30')
 ORDER BY 2, 1;
