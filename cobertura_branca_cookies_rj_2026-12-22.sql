-- Cobertura certa em 4 produtos: chocolate BRANCO, e não ao leite.
--   BARRA_COOKIES_180, MINI_PM_COOKIES_30, PM_COOKIES_100, PAO_ROMEU_JULIETA_100
--
-- O que faz:
--   1. Ficha (produto_composicao): troca a preparação "Cobertura de Chocolate ao Leite"
--      por "Cobertura de Chocolate Branco", mesma quantidade por unidade.
--   2. Histórico (mp_consumos): os consumos de cobertura ao leite desses 4 SKUs passam
--      para cobertura branca (~48,8 kg de ago a dez/26). As duas coberturas rendem igual
--      (2.010 g → 1.910 g), então a quantidade não muda, só a matéria-prima.
--      Nesses produtos, a cobertura ao leite só vinha da cobertura (os recheios não usam),
--      então todas essas linhas são da cobertura.
--   3. Reabre o CMV de set, out e nov (apaga o fechamento_cmv de 2026-09 em diante).
--      Eles fecham de novo sozinhos no próximo acesso, já com o teórico corrigido.
--      O CMV real não muda: ele vem das contagens e das compras.
--
-- O saldo atual (estoque_atual) não muda: não há consumo desses produtos depois da
-- última contagem das coberturas (18/12), e a contagem zera a diferença.
-- Pode rodar mais de uma vez: só age se ainda houver ficha com cobertura ao leite.

BEGIN;

DO $$
DECLARE
  leite_prep  uuid := '3c177137-8197-4f5b-8391-265871cecc24';  -- Cobertura de Chocolate ao Leite
  branca_prep uuid := 'b5b0c021-f763-40b4-a067-a995d5d8dc61';  -- Cobertura de Chocolate Branco
  leite_mp    uuid := 'fa0d1d8d-b93b-4567-805f-2a05532c8a92';  -- Cobertura chocolate ao leite (pacote 2kg)
  branca_mp   uuid := 'da78ddd4-7c62-4b12-b32e-4e1e7c28793c';  -- Cobertura chocolate branco (pacote 2kg)
  skus text[] := array['BARRA_COOKIES_180','MINI_PM_COOKIES_30','PM_COOKIES_100','PAO_ROMEU_JULIETA_100'];
  n_ficha int; n_cons int; kg numeric;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM produto_composicao WHERE sku_produto = ANY(skus) AND preparacao_id = leite_prep) THEN
    RAISE NOTICE 'Nada a fazer: as fichas já estão com cobertura branca.';
    RETURN;
  END IF;

  -- 1. Ficha
  INSERT INTO log_acoes (usuario_nome, acao, descricao, tabela, registro_id, dados_anteriores, dados_novos)
  SELECT 'Sistema (correção)', 'editar_ficha',
         sku_produto || ': cobertura ao leite → cobertura branca',
         'produto_composicao', id,
         jsonb_build_object('preparacao_id', preparacao_id), jsonb_build_object('preparacao_id', branca_prep)
    FROM produto_composicao WHERE sku_produto = ANY(skus) AND preparacao_id = leite_prep;

  UPDATE produto_composicao SET preparacao_id = branca_prep
   WHERE sku_produto = ANY(skus) AND preparacao_id = leite_prep;
  GET DIAGNOSTICS n_ficha = ROW_COUNT;

  -- 2. Histórico de consumo
  SELECT count(*), coalesce(sum(quantidade), 0) / 1000 INTO n_cons, kg
    FROM mp_consumos WHERE sku_produto = ANY(skus) AND materia_prima_id = leite_mp;

  INSERT INTO log_acoes (usuario_nome, acao, descricao, tabela, dados_anteriores, dados_novos)
  VALUES ('Sistema (correção)', 'corrigir_consumo',
          'Consumos de cobertura ao leite de Cookies''n Cream e Romeu e Julieta passados para cobertura branca: '
            || n_cons || ' linhas, ' || round(kg, 2) || ' kg',
          'mp_consumos', jsonb_build_object('materia_prima_id', leite_mp), jsonb_build_object('materia_prima_id', branca_mp));

  UPDATE mp_consumos SET materia_prima_id = branca_mp
   WHERE sku_produto = ANY(skus) AND materia_prima_id = leite_mp;

  -- 3. Reabre o CMV a partir de setembro
  DELETE FROM fechamento_cmv WHERE mes >= '2026-09';

  RAISE NOTICE 'Fichas corrigidas: %, consumos movidos: % linhas (% kg). CMV reaberto a partir de 2026-09.', n_ficha, n_cons, round(kg, 2);
END $$;

COMMIT;

-- Conferência: as 4 fichas devem mostrar Cobertura de Chocolate Branco
SELECT pc.sku_produto, p.nome, pc.quantidade_por_unidade
  FROM produto_composicao pc JOIN preparacoes p ON p.id = pc.preparacao_id
 WHERE pc.sku_produto IN ('BARRA_COOKIES_180','MINI_PM_COOKIES_30','PM_COOKIES_100','PAO_ROMEU_JULIETA_100')
   AND p.nome LIKE 'Cobertura%'
 ORDER BY 1;
