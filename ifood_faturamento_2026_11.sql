-- Faturamento iFood de novembro/2026, lido do portal em 04/12 (Financeiro › Faturamento › Ver detalhes).
-- BV = Bela Vista · ZN = Santana · BK = Brooklin. Maringá (PR) fica de fora: o portal mostrou R$ 0,00
-- em todos os meses dessa loja (erro do portal; janeiro a outubro já estavam lançados e não batem com zero).
-- Em todas as linhas: vendas − promoções − taxas − serviços − anúncios + ajustes = total do faturamento do portal.
-- Bela Vista: R$ 1.838,52 de "Pacote de anúncios" (vai para Marketing).
-- Pode rodar mais de uma vez: substitui o mesmo mês × loja.

INSERT INTO dre_canal_competencia
  (mes, canal, unidade, vendas, promocoes, taxas, servicos, marketing, ajustes, total_faturamento, unidade_print, origem)
VALUES
  ('2026-11', 'iFood', 'BV', 36553.53, 6023.79, 8636.50, 0.00, 1838.52, 121.42, 20176.14, 'Laricas Fitness - Bela Vista - Pães de Mel Proteicos e Doces Fit - O melhor doce da sua vida!', 'portal'),
  ('2026-11', 'iFood', 'BK', 18192.74, 3084.79, 4308.99, 0.00, 0.00, 207.42, 11006.38, 'Laricas Fitness - Brooklin - Pães de Mel Proteicos e Doces Fit - O melhor doce da sua vida!', 'portal'),
  ('2026-11', 'iFood', 'ZN', 5061.53, 544.02, 1271.69, 0.00, 0.00, 27.72, 3273.54, 'Laricas Fitness - Santana - Pães de Mel Proteicos e Doces Fit - O melhor doce da sua vida!', 'portal')
ON CONFLICT (mes, canal, unidade) DO UPDATE SET
  vendas = EXCLUDED.vendas, promocoes = EXCLUDED.promocoes, taxas = EXCLUDED.taxas, servicos = EXCLUDED.servicos,
  marketing = EXCLUDED.marketing, ajustes = EXCLUDED.ajustes, total_faturamento = EXCLUDED.total_faturamento,
  unidade_print = EXCLUDED.unidade_print, origem = EXCLUDED.origem, atualizado_em = now();

-- Conferência: 3 linhas, recebido = total do portal
SELECT unidade, vendas, promocoes, taxas, servicos, marketing, ajustes, total_faturamento,
       vendas - promocoes - taxas - servicos - marketing + ajustes AS recebido
  FROM dre_canal_competencia WHERE canal = 'iFood' AND mes = '2026-11' ORDER BY unidade;
