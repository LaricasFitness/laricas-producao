-- set/26 pela planilha: a Taxa Licenciamento (R$ 5.000, linha 34) sai de setembro e fica em outubro,
-- mês em que entrou (Dark Stores Brasil, 05/10) e onde já está no sistema. O ajuste fica registrado em planilha.ajustes.
UPDATE dre_mes
SET extras = jsonb_set(jsonb_set(extras, '{planilha,linhas}',
      (SELECT jsonb_agg(x) FROM jsonb_array_elements(extras->'planilha'->'linhas') x WHERE NOT (x->>'conta' = 'rec.lic' AND (x->>'linha')::int = 34))),
    '{planilha,ajustes}', $j$[{"linha":34,"conta":"rec.lic","valor":5000,"descricao":"Taxa Licenciamento (Dark Stores Brasil, R$ 5.000): fica em out/26, mês em que entrou (05/10) e onde já está no sistema. Tirada daqui para não contar duas vezes."}]$j$::jsonb),
    atualizado_em = now()
WHERE mes = '2026-09' AND visao = 'competencia'
RETURNING mes, jsonb_array_length(extras->'planilha'->'linhas') AS linhas, extras->'planilha'->'ajustes' AS ajustes;
