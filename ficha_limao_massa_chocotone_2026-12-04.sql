-- Massa Chocotone: limão na ficha pelo que sai do estoque, não pelo que vai na massa.
-- Vão 2 g de raspas por receita, mas para 4 receitas (8 g de raspas) usam-se ~3 limões
-- tahiti inteiros: 0,75 limão por receita = 75 g (o sistema conta 100 g por limão nas compras).
-- Em novembro saíram ~78 g de limão por receita, o que bate com essa conta.
-- O rendimento da massa não muda: o custo usa o rendimento real pesado (1.642 g).
-- Pode rodar mais de uma vez: só age se a ficha ainda estiver com 2 g.

BEGIN;

INSERT INTO log_acoes (usuario_nome, acao, descricao, tabela, registro_id, dados_anteriores, dados_novos)
SELECT 'Sistema (correção)', 'editar_ficha',
       'Massa Chocotone: Limão 2 g → 75 g (3 limões inteiros a cada 4 receitas; só a casca vai na massa)',
       'preparacao_composicao', id, jsonb_build_object('quantidade', quantidade), '{"quantidade":75}'
  FROM preparacao_composicao
 WHERE id = '27529001-ee09-41a0-9d82-1fcd5997fd34' AND quantidade = 2;

UPDATE preparacao_composicao
   SET quantidade = 75,
       observacao = '0,75 limão inteiro por receita (3 limões a cada 4 receitas); só ~2 g de raspas vão na massa'
 WHERE id = '27529001-ee09-41a0-9d82-1fcd5997fd34' AND quantidade = 2;

UPDATE preparacoes SET atualizado_em = now()
 WHERE id = 'd478c0ae-8098-4f4f-9817-03797a86c52b';

COMMIT;

-- Conferência
SELECT p.nome, pc.ingrediente, pc.quantidade, pc.unidade, pc.observacao
  FROM preparacao_composicao pc JOIN preparacoes p ON p.id = pc.preparacao_id
 WHERE pc.id = '27529001-ee09-41a0-9d82-1fcd5997fd34';
