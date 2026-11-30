-- Limão: de unidade (un) para peso (g; compras e contagem digitadas em kg).
--
-- Por que: a ficha da Massa Chocotone usa 2 g de limão, mas o limão estava cadastrado em "un" e o sistema
-- baixava 2 limões por lote (a quantidade da ficha vale na unidade do estoque). Com o limão em g:
--   • as baixas de consumo já gravadas (2 por lote, ~60 no total) passam a valer gramas, que é o certo;
--   • as compras, que foram em unidades de verdade, viram gramas pelo peso médio do limão (abaixo);
--   • o saldo, o custo por grama e o estoque mínimo são recalculados.
--
-- PESO MÉDIO: 100 g por limão (Taiti). Se pesar alguns limões na contagem de hoje (ex.: 10 limões ÷ 10),
-- troque o 100 na linha "peso numeric := 100" antes de rodar.
-- Não mexe em fechamento_cmv (outubro fechado continua como está).
-- Compra com o cadeado fechado (ex.: NF 038401 do Sacolão) é convertida e o cadeado volta fechado, com a mesma data e responsável.
-- Só roda se o limão ainda estiver em "un" (pode rodar de novo sem efeito).

DO $$
DECLARE
  peso numeric := 100;                                          -- gramas por limão
  mp   uuid    := '48ff14c1-a1fa-48b0-a27b-475fe2113d81';     -- Limão
  q    numeric;
  v    numeric;
  cons numeric;
BEGIN
  IF (SELECT unidade FROM materias_primas WHERE id = mp) <> 'un' THEN
    RAISE NOTICE 'Limão já não está em un: nada feito.';
    RETURN;
  END IF;

  -- compras conferidas (cadeado fechado): guarda quem e quando conferiu, abre o cadeado só para esta conversão
  -- (a trava trava_conferido permite a edição que abre o cadeado) e fecha de novo com os mesmos dados
  CREATE TEMP TABLE IF NOT EXISTS _limao_cadeado (id uuid, conferido_em timestamptz, conferido_por text) ON COMMIT DROP;
  INSERT INTO _limao_cadeado SELECT id, conferido_em, conferido_por FROM mp_compras WHERE materia_prima_id = mp AND conferido_em IS NOT NULL;

  -- compras: unidades → gramas (registradas como "unidade com <peso> g")
  UPDATE mp_compras
     SET quantidade = quantidade * peso,
         unidade_compra = 'unidade', conteudo_embalagem = peso, unidade_conteudo = 'g',
         observacao = trim(coalesce(observacao, '') || ' [convertido de un para g: ' || peso || ' g por limão]'),
         conferido_em = NULL, conferido_por = NULL
   WHERE materia_prima_id = mp;

  UPDATE mp_compras c SET conferido_em = t.conferido_em, conferido_por = t.conferido_por
    FROM _limao_cadeado t WHERE c.id = t.id;

  -- vínculo da NF do Sacolão: continua lendo em unidades, agora com o peso de cada uma
  UPDATE nf_vinculos
     SET unidade_compra = 'unidade', conteudo_embalagem = peso, unidade_conteudo = 'g', atualizado_em = now()
   WHERE materia_prima_id = mp AND unidade_compra = 'un';

  -- saldo = compras que entraram no saldo − consumos (não há contagem do limão)
  SELECT coalesce(sum(quantidade) FILTER (WHERE entrou_no_saldo IS DISTINCT FROM false), 0), coalesce(sum(custo_total), 0), coalesce(sum(quantidade), 0)
    INTO q, v, cons FROM mp_compras WHERE materia_prima_id = mp;
  UPDATE materias_primas
     SET unidade = 'g',
         estoque_atual = q - (SELECT coalesce(sum(quantidade), 0) FROM mp_consumos WHERE materia_prima_id = mp),
         custo_unitario = CASE WHEN cons > 0 THEN v / cons ELSE custo_unitario END,
         estoque_minimo = estoque_minimo * peso,
         atualizado_em = now()
   WHERE id = mp;
END $$;

-- Conferir depois de rodar:
-- SELECT nome, unidade, estoque_atual, custo_unitario, estoque_minimo FROM materias_primas WHERE id = '48ff14c1-a1fa-48b0-a27b-475fe2113d81';
