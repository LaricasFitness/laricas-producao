-- Nº de pedidos do iFood em novembro/2026, lido no portal em 04/12
-- (Desempenho › Vendas › filtro "Mês fechado: Novembro 2026" › Total de vendas realizadas).
-- Vai no mesmo lugar em que o app guarda o nº de vendas lido do print ("Vendas (N)" em detalhes):
-- o "Preencher" da aba Receitas da DRE usa esse número nos pedidos de cada iFood.
-- Maringá (117 pedidos) fica para quando o financeiro dela voltar a aparecer no portal.
-- Pode rodar mais de uma vez.

UPDATE dre_canal_competencia c
   SET detalhes = jsonb_build_array(jsonb_build_object('grupo', 'vendas', 'valor', c.vendas, 'descricao', 'Vendas (' || k.pedidos || ')')),
       atualizado_em = now()
  FROM (VALUES ('BV', 512), ('BK', 264), ('ZN', 76)) AS k(unidade, pedidos)
 WHERE c.mes = '2026-11' AND c.canal = 'iFood' AND c.unidade = k.unidade;

-- Conferência: 3 linhas
SELECT unidade, vendas, detalhes FROM dre_canal_competencia WHERE mes = '2026-11' AND canal = 'iFood' ORDER BY unidade;
