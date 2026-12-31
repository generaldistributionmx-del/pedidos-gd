-- ============================================================
--  EL CARRO: vendedor que trae la mercancia y factura ahi mismo
--  (Manuel, 30/dic/2026: Salvador, ruta Denver, casi puras nieves)
--
--  La carga del carro NO es una venta: solo cambia de lugar. Por eso no toca
--  gd_productos.existencia ni QuickBooks. QuickBooks baja cuando se crea el
--  invoice de la tienda. Antes se le facturaba la carga a "Nieves Denver" y
--  otra vez a la tienda: salia doble.
--  Se puede correr dos veces sin danar nada.
-- ============================================================

alter table public.gd_perfiles add column if not exists carro boolean not null default false;
alter table public.gd_perfiles add column if not exists ruta  text;
comment on column public.gd_perfiles.carro is 'true = vende desde su carro: la app lo manda a carro.html.';

-- Cuando fue el ultimo refresh de verdad (lo pone gd-quickbooks).
alter table public.gd_qb_conexion add column if not exists ultimo_catalogo timestamptz;

create table if not exists public.gd_carro_mov (
  id          uuid primary key default gen_random_uuid(),
  lote        uuid        not null,                    -- lo genera la pantalla: repetir el mismo lote no duplica
  vendedor_id uuid        not null references public.gd_perfiles(id),
  producto_id uuid        not null references public.gd_productos(id),
  tipo        text        not null check (tipo in ('inicial','carga','regreso','venta','anula','conteo')),
  cantidad    integer     not null check (cantidad <> 0),   -- con signo: + entra al carro, - sale
  pedido_id   uuid references public.gd_pedidos(id),
  nota        text,
  ajustado    boolean     not null default false,      -- solo 'conteo': la diferencia ya se corrigio en QuickBooks
  usuario_id  uuid,
  creado      timestamptz not null default now(),
  unique (lote, producto_id, tipo)
);
create index if not exists gd_carro_mov_idx on public.gd_carro_mov (vendedor_id, producto_id);
alter table public.gd_carro_mov enable row level security;
revoke all on public.gd_carro_mov from anon, authenticated;
grant select on public.gd_carro_mov to authenticated;
drop policy if exists gd_carro_mov_lee on public.gd_carro_mov;
create policy gd_carro_mov_lee on public.gd_carro_mov for select to authenticated
  using (vendedor_id = auth.uid() or public.gd_es_oficina());

-- Quien vendio y como le pagaron. Solo entra por gd_carro_vende.
create table if not exists public.gd_carro_ventas (
  pedido_id   uuid primary key references public.gd_pedidos(id),
  vendedor_id uuid        not null references public.gd_perfiles(id),
  pago        text        not null check (pago in ('efectivo','cheque','money_order','tarjeta','debe')),
  pagado      numeric(10,2) not null default 0 check (pagado >= 0),
  referencia  text,
  creado      timestamptz not null default now()
);
alter table public.gd_carro_ventas enable row level security;
revoke all on public.gd_carro_ventas from anon, authenticated;
grant select on public.gd_carro_ventas to authenticated;
drop policy if exists gd_carro_ventas_lee on public.gd_carro_ventas;
create policy gd_carro_ventas_lee on public.gd_carro_ventas for select to authenticated
  using (vendedor_id = auth.uid() or public.gd_es_oficina());

-- ---------- oficina: arranque, cargar, regresar o contar ----------
-- 'inicial' = lo que ya traia el dia que empezo a usar la app. Una sola vez.
-- p_lineas: [{"producto_id": "...", "cantidad": 20}]
-- 'conteo' = lo que de verdad hay: se guarda la diferencia (faltante o sobrante).
create or replace function public.gd_carro_mueve(p_lote uuid, p_vendedor uuid, p_tipo text, p_lineas jsonb, p_nota text default null)
returns jsonb language plpgsql security definer set search_path to 'public' as $$
declare r record; v_hay integer; v_dif integer; v_n integer := 0;
begin
  if not public.gd_es_oficina() then raise exception 'Solo la oficina puede cargar el carro'; end if;
  if p_tipo not in ('inicial','carga','regreso','conteo') then raise exception 'Movimiento desconocido'; end if;
  if not exists (select 1 from gd_perfiles where id = p_vendedor and activo and carro) then
    raise exception 'Ese vendedor no trae carro'; end if;
  perform pg_advisory_xact_lock(hashtext('carro' || p_vendedor::text));
  if exists (select 1 from gd_carro_mov where lote = p_lote) then
    return jsonb_build_object('ok', true, 'repetido', true); end if;
  if p_tipo = 'inicial' and exists (select 1 from gd_carro_mov where vendedor_id = p_vendedor) then
    raise exception 'El arranque ya se hizo. Usa Contar.'; end if;
  for r in select (x->>'producto_id')::uuid as pid, sum((x->>'cantidad')::integer)::integer as cant
             from jsonb_array_elements(p_lineas) x group by 1 loop
    if r.cant is null or r.cant < 0 or (r.cant = 0 and p_tipo <> 'conteo') then
      raise exception 'Cantidad invalida'; end if;
    select coalesce(sum(cantidad),0) into v_hay from gd_carro_mov
     where vendedor_id = p_vendedor and producto_id = r.pid;
    if p_tipo = 'regreso' and r.cant > v_hay then
      raise exception 'En el carro solo hay % de %', v_hay, (select nombre from gd_productos where id = r.pid); end if;
    v_dif := case when p_tipo in ('inicial','carga') then r.cant when p_tipo = 'conteo' then r.cant - v_hay else -r.cant end;
    if v_dif <> 0 then
      insert into gd_carro_mov (lote, vendedor_id, producto_id, tipo, cantidad, nota, usuario_id)
      values (p_lote, p_vendedor, r.pid, p_tipo, v_dif, nullif(trim(p_nota),''), auth.uid());
      v_n := v_n + 1;
    end if;
  end loop;
  return jsonb_build_object('ok', true, 'renglones', v_n);
end $$;

-- ---------- el vendedor: vender desde el carro ----------
-- p_id lo genera el telefono: si se manda dos veces, la segunda no duplica.
-- p_lineas: [{"producto_id","cantidad","precio","guarda":true}]
create or replace function public.gd_carro_vende(p_id uuid, p_tienda_id uuid, p_tienda text, p_lineas jsonb,
  p_pago text, p_pagado numeric, p_referencia text default null, p_nota text default null, p_hecho timestamptz default null)
returns jsonb language plpgsql security definer set search_path to 'public' as $$
declare v_per gd_perfiles; v_tienda text; v_folio bigint; v_total numeric; v_art integer; v_due uuid;
begin
  select * into v_per from gd_perfiles where id = auth.uid() and activo and carro;
  if v_per.id is null then raise exception 'Tu usuario no vende desde carro'; end if;
  perform pg_advisory_xact_lock(hashtext('carro' || v_per.id::text));

  if exists (select 1 from gd_pedidos where id = p_id) then
    select v.vendedor_id into v_due from gd_carro_ventas v where v.pedido_id = p_id;
    if v_due is distinct from v_per.id then raise exception 'Esa venta no es tuya'; end if;
    return (select jsonb_build_object('ok', true, 'repetido', true, 'folio', folio, 'total', total,
                                      'factura', qb_invoice_num) from gd_pedidos where id = p_id);
  end if;

  if p_tienda_id is not null then
    select nombre into v_tienda from gd_tiendas where id = p_tienda_id and activo;
    if v_tienda is null then raise exception 'No existe esa tienda'; end if;
  else
    v_tienda := nullif(trim(p_tienda), '');
    if v_tienda is null then raise exception 'Falta la tienda'; end if;
  end if;
  if coalesce(jsonb_array_length(p_lineas), 0) = 0 then raise exception 'La venta no trae productos'; end if;
  if exists (select 1 from jsonb_array_elements(p_lineas) x
              where coalesce((x->>'cantidad')::integer, 0) < 1 or coalesce((x->>'precio')::numeric, -1) < 0
                 or not exists (select 1 from gd_productos g where g.id = (x->>'producto_id')::uuid)) then
    raise exception 'Hay un producto, cantidad o precio invalido'; end if;
  if (select count(distinct x->>'producto_id') <> count(*) from jsonb_array_elements(p_lineas) x) then
    raise exception 'Hay un producto repetido'; end if;

  select sum(round((x->>'precio')::numeric, 2) * (x->>'cantidad')::integer), sum((x->>'cantidad')::integer)
    into v_total, v_art from jsonb_array_elements(p_lineas) x;

  insert into gd_pedidos (id, tienda, tienda_id, nota, articulos, total, estado, origen, vendedor, ruta, picking_por, picking_fin, creado)
  values (p_id, v_tienda, p_tienda_id, nullif(trim(p_nota),''), v_art, v_total, 'entregado', 'carro',
          v_per.nombre, v_per.ruta, v_per.nombre, now(),
          case when p_hecho between now() - interval '7 days' and now() then p_hecho else now() end)
  returning folio into v_folio;

  insert into gd_pedido_lineas (id, pedido_id, producto_id, producto, categoria, precio, cantidad, importe, surtido)
  select gen_random_uuid(), p_id, g.id::text, g.nombre, g.categoria, round((x->>'precio')::numeric,2),
         (x->>'cantidad')::integer, round((x->>'precio')::numeric,2) * (x->>'cantidad')::integer, (x->>'cantidad')::integer
    from jsonb_array_elements(p_lineas) x join gd_productos g on g.id = (x->>'producto_id')::uuid;

  insert into gd_carro_ventas (pedido_id, vendedor_id, pago, pagado, referencia)
  values (p_id, v_per.id, p_pago, case when p_pago = 'debe' then 0 else coalesce(p_pagado, 0) end, nullif(trim(p_referencia),''));

  -- Si vende mas de lo que dice el carro, se deja (esta frente al cliente) y
  -- el saldo sale en negativo para que la oficina lo vea.
  insert into gd_carro_mov (lote, vendedor_id, producto_id, tipo, cantidad, pedido_id, usuario_id)
  select p_id, v_per.id, (x->>'producto_id')::uuid, 'venta', -(x->>'cantidad')::integer, p_id, v_per.id
    from jsonb_array_elements(p_lineas) x;

  if p_tienda_id is not null then
    insert into gd_precio_tienda (tienda_id, producto_id, precio, puesto_por)
    select p_tienda_id, (x->>'producto_id')::uuid, round((x->>'precio')::numeric,2), v_per.id
      from jsonb_array_elements(p_lineas) x where (x->>'guarda')::boolean
    on conflict (tienda_id, producto_id) do update set precio = excluded.precio, puesto_por = excluded.puesto_por, actualizado = now();
  end if;

  return jsonb_build_object('ok', true, 'folio', v_folio, 'total', v_total);
end $$;

-- Me equivoque: solo mientras no tenga factura. Regresa la mercancia al carro.
create or replace function public.gd_carro_anula(p_id uuid)
returns jsonb language plpgsql security definer set search_path to 'public' as $$
declare v gd_carro_ventas; v_n integer;
begin
  select * into v from gd_carro_ventas where pedido_id = p_id;
  if v.pedido_id is null or not (public.gd_es_oficina() or (v.vendedor_id = auth.uid() and public.gd_es_equipo())) then
    raise exception 'No encontre esa venta'; end if;
  update gd_pedidos set estado = 'cancelado' where id = p_id and qb_invoice_id is null and estado <> 'cancelado';
  get diagnostics v_n = row_count;
  if v_n = 0 then raise exception 'Ya tiene factura o ya estaba cancelada. Avisale a la oficina.'; end if;
  insert into gd_carro_mov (lote, vendedor_id, producto_id, tipo, cantidad, pedido_id, usuario_id)
  select p_id, vendedor_id, producto_id, 'anula', -cantidad, p_id, auth.uid()
    from gd_carro_mov where pedido_id = p_id and tipo = 'venta';
  return jsonb_build_object('ok', true);
end $$;

-- ---------- lo que trae el vendedor y lo que vendio en estos dias ----------
create or replace function public.gd_carro_mio()
returns jsonb language sql stable security definer set search_path to 'public' as $$
  select jsonb_build_object(
    'carro', (select carro from gd_perfiles where id = auth.uid() and activo),
    'nombre', (select nombre from gd_perfiles where id = auth.uid()),
    'ruta', (select ruta from gd_perfiles where id = auth.uid()),
    'saldo', coalesce((select jsonb_object_agg(producto_id, n) from
       (select producto_id, sum(cantidad) n from gd_carro_mov where vendedor_id = auth.uid() group by 1) s), '{}'::jsonb),
    'ventas', coalesce((select jsonb_agg(to_jsonb(z) order by z.creado desc) from
       (select p.id, p.folio, p.tienda, p.total, p.creado, p.estado, p.nota, p.qb_invoice_num as factura,
               v.pago, v.pagado, v.referencia,
               (select jsonb_agg(jsonb_build_object('producto', l.producto, 'cantidad', l.cantidad, 'precio', l.precio) order by l.producto)
                  from gd_pedido_lineas l where l.pedido_id = p.id and not l.quitado) as lineas
          from gd_carro_ventas v join gd_pedidos p on p.id = v.pedido_id
         where v.vendedor_id = auth.uid() and p.creado > now() - interval '14 days'
         order by p.creado desc limit 60) z), '[]'::jsonb))
   where public.gd_es_equipo();
$$;

-- ---------- oficina: total, en carros y bodega ----------
-- total = lo que dice QuickBooks en el ultimo refresh, menos lo que los carros
-- vendieron y QuickBooks todavia no habia descontado, y mas/menos las
-- diferencias de conteo que falta corregir en QuickBooks.
create or replace function public.gd_carro_resumen(p_vendedor uuid default null)
returns table (producto_id uuid, nombre text, categoria text, total integer, en_carros integer, en_este integer, bodega integer)
language sql stable security definer set search_path to 'public' as $$
  with c as (select m.producto_id, sum(m.cantidad)::integer n,
                    (sum(m.cantidad) filter (where m.vendedor_id = p_vendedor))::integer este
               from gd_carro_mov m group by 1),
       d as (select m.producto_id, sum(m.cantidad)::integer n from gd_carro_mov m
              where m.tipo = 'conteo' and not m.ajustado group by 1),
       s as (select m.producto_id, -sum(m.cantidad)::integer n
               from gd_carro_mov m join gd_pedidos p on p.id = m.pedido_id
              where m.tipo in ('venta','anula')
                and (p.qb_invoice_el is null
                     or p.qb_invoice_el > coalesce((select ultimo_catalogo from gd_qb_conexion limit 1), '-infinity'))
              group by 1)
  select g.id, g.nombre, g.categoria, g.existencia - coalesce(s.n,0) + coalesce(d.n,0), coalesce(c.n,0), coalesce(c.este,0),
         g.existencia - coalesce(s.n,0) + coalesce(d.n,0) - coalesce(c.n,0)
    from gd_productos g left join c on c.producto_id = g.id left join s on s.producto_id = g.id
         left join d on d.producto_id = g.id
   where public.gd_es_oficina() and (c.producto_id is not null or (g.activo and g.categoria = 'Helados'))
   order by g.nombre;
$$;

-- Oficina ya corrigio en QuickBooks las diferencias de conteo de ese vendedor.
create or replace function public.gd_carro_ajustado(p_vendedor uuid)
returns integer language plpgsql security definer set search_path to 'public' as $$
declare n integer;
begin
  if not public.gd_es_oficina() then raise exception 'Solo la oficina'; end if;
  update gd_carro_mov set ajustado = true where vendedor_id = p_vendedor and tipo = 'conteo' and not ajustado;
  get diagnostics n = row_count; return n;
end $$;

do $$ declare f text; begin
  foreach f in array array['gd_carro_mueve(uuid,uuid,text,jsonb,text)',
    'gd_carro_vende(uuid,uuid,text,jsonb,text,numeric,text,text,timestamptz)',
    'gd_carro_anula(uuid)','gd_carro_mio()','gd_carro_resumen(uuid)','gd_carro_ajustado(uuid)'] loop
    execute 'revoke all on function public.' || f || ' from public, anon';
    execute 'grant execute on function public.' || f || ' to authenticated';
  end loop; end $$;
