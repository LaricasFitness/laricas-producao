-- Produto montado com outro: no planejamento da produção, cada venda dele
-- vira N unidades de outro produto (pelo código/SKU).
-- Lets Poke - Pão de Mel Bites Doce de Leite 45g = 6 BITES Pão de Mel de Doce de Leite
-- (até 21/12/2026 era 1,5 MINI Pão de Mel de Doce de Leite).
-- Tabela já existente (embalagens) — RLS não muda.

ALTER TABLE embalagens ADD COLUMN IF NOT EXISTS planejar_como  text;
ALTER TABLE embalagens ADD COLUMN IF NOT EXISTS planejar_fator numeric(10,3);

UPDATE embalagens
   SET planejar_como = 'BITES_DOCE_DE_LEITE', planejar_fator = 6
 WHERE codigo = 'LP_BITES_DOCE_DE_LEITE_45';

-- Conferência: deve voltar 1 linha, com BITES_DOCE_DE_LEITE e 6
SELECT codigo, nome, planejar_como, planejar_fator FROM embalagens WHERE planejar_como IS NOT NULL;
