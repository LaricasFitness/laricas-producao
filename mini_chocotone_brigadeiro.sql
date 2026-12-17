-- 17/12/2026
-- 1) MINI Chocotone de Brigadeiro (MINI_CHOCO_BRI_30): mesmo cadastro dos outros minis chocotones
--    (copiado do de Doce de Leite: categoria, vínculos de filme e adesivo) e ficha:
--    Massa Chocotone 12 g + Recheio Brigadeiro de Whey 9 g + Cobertura de Chocolate ao Leite 9 g
--    (a cobertura do Chocotone de Brigadeiro de 100 g).
-- 2) Wafer: o código "WAFER 27G CHOCOLATE ZERO ACUCAR - LARICAS" é a mesma Wafer (1 unidade).
with nova as (
  insert into embalagens
  select (jsonb_populate_record(null::embalagens, to_jsonb(e) || jsonb_build_object(
    'id', gen_random_uuid(), 'codigo', 'MINI_CHOCO_BRI_30', 'nome', 'MINI Chocotone de Brigadeiro',
    'estoque_atual', 0, 'criado_em', now(), 'atualizado_em', now()))).*
  from embalagens e
  where e.codigo = 'MINI_CHOCO_DOCE_DE_LEITE_30'
    and not exists (select 1 from embalagens x where x.codigo = 'MINI_CHOCO_BRI_30')
  returning id, codigo),
ficha as (
  insert into produto_composicao (sku_produto, preparacao_id, quantidade_por_unidade)
  select 'MINI_CHOCO_BRI_30', v.prep::uuid, v.q
  from (values ('d478c0ae-8098-4f4f-9817-03797a86c52b', 12), ('dcb0a781-3a7b-418e-8d82-1d1bc7039c68', 9),
               ('3c177137-8197-4f5b-8391-265871cecc24', 9)) v(prep, q)
  where exists (select 1 from nova)
  returning id),
vinc as (
  insert into produto_embalagem (sku_produto, embalagem_id, quantidade)
  select 'MINI_CHOCO_BRI_30', pe.embalagem_id, pe.quantidade from produto_embalagem pe
  where pe.sku_produto = 'MINI_CHOCO_DOCE_DE_LEITE_30' and exists (select 1 from nova)
  returning id),
wafer as (
  update configuracoes
  set valor = (valor::jsonb || jsonb_build_object('WAFER 27G CHOCOLATE ZERO ACUCAR - LARICAS',
                 jsonb_build_object('item', valor::jsonb -> 'WAFER_CHOCOLATE_AO_LEITE_27g_UN' -> 'item', 'un', 1)))::text
  where chave = 'revenda_skus'
  returning chave)
select (select count(*) from nova) produto, (select count(*) from ficha) ficha, (select count(*) from vinc) vinculos, (select count(*) from wafer) wafer;
