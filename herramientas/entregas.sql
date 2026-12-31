-- ============================================================
--  ENTREGAS: el que reparte (Ariel) cierra cada factura en la tienda
--  (Manuel, 30/dic/2026)
--
--  Regla de Manuel: TODO TIENE QUE CUADRAR.
--    factura - lo que no se quedo - credito = lo cobrado (o lo que queda pendiente)
--  Si no cuadra al centavo, la base no la deja cerrar.
--  La factura original nunca se pierde: queda copiada tal como estaba.
--  Se puede correr dos veces sin danar nada.
-- ============================================================

alter table public.gd_perfiles add column if not exists entrega boolean not null default false;
comment on column public.gd_perfiles.entrega is 'true = reparte: la app lo manda a entrega.html.';
alter table public.gd_tiendas add column if not exists puede_deber boolean not null default false;
comment on column public.gd_tiendas.puede_deber is 'true = la oficina la autorizo a dejar la factura pendiente.';

-- La factura como estaba en QuickBooks cuando se le asigno al que reparte.
create table if not exists public.gd_entrega_facturas (
  id          uuid primary key default gen_random_uuid(),
  qb_id       text not null,
  numero      text not null,
  cliente     text not null,
  cliente_qb  text not null,
  tienda_id   uuid references public.gd_tiendas(id),
  total       numeric(12,2) not null check (total >= 0),
  lineas      jsonb not null,           -- [{id, producto, cantidad, precio, importe}]
  delivery_id uuid not null references public.gd_perfiles(id),
  estado      text not null default 'por_entregar' check (estado in ('por_entregar','entregada','quitada')),
  asignada_por uuid,
  creado      timestamptz not null default now()
);
create unique index if not exists gd_entrega_facturas_viva on public.gd_entrega_facturas (qb_id) where estado <> 'quitada';

create table if not exists public.gd_entregas (
  id          uuid primary key,         -- lo genera el telefono: mandarla dos veces no duplica
  factura_id  uuid not null references public.gd_entrega_facturas(id),
  delivery_id uuid not null references public.gd_perfiles(id),
  forma       text not null check (forma in ('pago','pendiente')),
  original    numeric(12,2) not null,
  devuelto    numeric(12,2) not null,
  credito     numeric(12,2) not null,
  a_pagar     numeric(12,2) not null check (a_pagar >= 0),
  recibio     text not null,
  firma       text not null,
  nota        text,
  estado      text not null default 'por_aprobar' check (estado in ('por_aprobar','aprobada','regresada')),
  revisado_por uuid,
  revisado_el timestamptz,
  motivo      text,                     -- por que la oficina se la regreso
  cobrada_el  timestamptz,
  qb_estado   text not null default 'nada' check (qb_estado in ('nada','pendiente','aplicando','lista','error')),
  qb_desde    timestamptz,
  qb_error    text,
  qb_factura_ok boolean not null default false,
  qb_credito_id text,
  qb_credito_num text,
  hecho       timestamptz not null default now(),
  creado      timestamptz not null default now(),
  check (original - devuelto - credito = a_pagar)
);
create unique index if not exists gd_entregas_viva on public.gd_entregas (factura_id) where estado <> 'regresada';

create table if not exists public.gd_entrega_cambios (
  id          uuid primary key default gen_random_uuid(),
  entrega_id  uuid not null references public.gd_entregas(id),
  linea       text not null,            -- id del renglon en QuickBooks
  producto    text not null,
  motivo      text not null check (motivo in ('no_quiso','danado','no_llego')),
  cantidad    integer not null check (cantidad > 0),
  precio      numeric(12,5) not null,
  foto        text,
  bueno       integer check (bueno >= 0),  -- lo que conto la oficina al llegar
  malo        integer check (malo >= 0),
  recibido_por uuid,
  recibido_el timestamptz,
  aclarado    text,                     -- que paso con lo que falto
  baja_el     timestamptz,              -- ya se dio de baja en QuickBooks lo danado
  unique (entrega_id, linea, motivo)
);

create table if not exists public.gd_entrega_creditos (
  id          uuid primary key default gen_random_uuid(),
  entrega_id  uuid not null references public.gd_entregas(id),
  tipo        text not null check (tipo in ('dulces','bebidas','snacks','otros')),
  motivo      text not null check (motivo in ('caducado','roto','otro')),
  cantidad    numeric(12,2) not null check (cantidad > 0),
  detalle     text,
  foto        text not null             -- sin foto no hay credito
);

create table if not exists public.gd_entrega_depositos (
  id          uuid primary key,
  delivery_id uuid not null references public.gd_perfiles(id),
  cantidad    numeric(12,2) not null check (cantidad > 0),
  esperado    numeric(12,2) not null,
  foto        text not null,
  creado      timestamptz not null default now()
);

create table if not exists public.gd_entrega_pagos (
  id          uuid primary key,
  entrega_id  uuid not null references public.gd_entregas(id),
  cobro_id    uuid not null,            -- la entrega o el cobro posterior que lo trajo
  delivery_id uuid references public.gd_perfiles(id),  -- null = lo cobro la oficina
  forma       text not null check (forma in ('efectivo','cheque','money_order')),
  cantidad    numeric(12,2) not null check (cantidad > 0),
  referencia  text,
  foto        text,
  deposito_id uuid references public.gd_entrega_depositos(id),
  anulado     boolean not null default false,
  en_qb_el    timestamptz,              -- la oficina ya lo registro en QuickBooks
  creado      timestamptz not null default now(),
  check (forma = 'efectivo' or nullif(trim(referencia),'') is not null)
);
create index if not exists gd_entrega_pagos_idx on public.gd_entrega_pagos (entrega_id);

-- ---------- 31/dic/2026: bajar precios en la tienda, y el deposito hasta QuickBooks ----------
create table if not exists public.gd_entrega_precios (
  id          uuid primary key default gen_random_uuid(),
  entrega_id  uuid not null references public.gd_entregas(id),
  linea       text not null,
  producto    text not null,
  cantidad    numeric not null check (cantidad > 0),   -- las piezas que se quedaron
  antes       numeric(12,5) not null,
  nuevo       numeric(12,3) not null check (nuevo > 0),
  rebaja      numeric(12,2) not null check (rebaja >= 0),
  unique (entrega_id, linea)
);
alter table public.gd_entregas add column if not exists rebaja numeric(12,2) not null default 0;
-- La cuenta ahora tambien resta la rebaja.
do $$ declare c text; begin
  for c in select conname from pg_constraint where conrelid = 'public.gd_entregas'::regclass and contype = 'c'
            and pg_get_constraintdef(oid) like '%original%' and pg_get_constraintdef(oid) not like '%rebaja%' loop
    execute format('alter table public.gd_entregas drop constraint %I', c);
  end loop;
  if not exists (select 1 from pg_constraint where conrelid = 'public.gd_entregas'::regclass and conname = 'gd_entregas_cuadra') then
    alter table public.gd_entregas add constraint gd_entregas_cuadra check (original - devuelto - rebaja - credito = a_pagar);
  end if; end $$;
alter table public.gd_entrega_pagos add column if not exists qb_pago_id text;
alter table public.gd_entrega_depositos
  add column if not exists fecha date not null default (now() at time zone 'America/Denver')::date,
  add column if not exists anulado boolean not null default false,   -- la oficina se lo regreso
  add column if not exists motivo text,
  add column if not exists revisado_por uuid,
  add column if not exists qb_estado text not null default 'pendiente' check (qb_estado in ('pendiente','aplicando','lista','error')),
  add column if not exists qb_desde timestamptz,
  add column if not exists qb_error text,
  add column if not exists qb_deposito_id text;

-- Nadie escribe directo: solo por las funciones de abajo.
do $$ declare t text; begin
  foreach t in array array['gd_entrega_facturas','gd_entregas','gd_entrega_cambios','gd_entrega_creditos','gd_entrega_depositos','gd_entrega_pagos','gd_entrega_precios'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on public.%I from anon, authenticated', t);
  end loop; end $$;

create or replace function public.gd_es_entrega()
returns boolean language sql stable security definer set search_path to 'public' as $$
  select exists (select 1 from gd_perfiles where id = auth.uid() and activo and entrega);
$$;

-- ---------- fotos: carpeta privada, una por persona ----------
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('gd-entregas','gd-entregas', false, 3145728, array['image/jpeg']) on conflict (id) do nothing;
drop policy if exists gd_entregas_sube on storage.objects;
create policy gd_entregas_sube on storage.objects for insert to authenticated
  with check (bucket_id = 'gd-entregas' and public.gd_es_entrega() and split_part(name,'/',1) = auth.uid()::text);
drop policy if exists gd_entregas_lee on storage.objects;
create policy gd_entregas_lee on storage.objects for select to authenticated
  using (bucket_id = 'gd-entregas' and (public.gd_es_oficina() or (public.gd_es_entrega() and split_part(name,'/',1) = auth.uid()::text)));

-- ---------- guardar pagos: tienen que sumar EXACTO ----------
create or replace function public.gd_entrega_pone_pagos(p_entrega uuid, p_cobro uuid, p_delivery uuid, p_pagos jsonb, p_debe numeric)
returns void language plpgsql security definer set search_path to 'public' as $$
declare v numeric;
begin
  select coalesce(sum((x->>'cantidad')::numeric),0) into v from jsonb_array_elements(coalesce(p_pagos,'[]'::jsonb)) x;
  if v <> p_debe then raise exception 'No cuadra: debe pagar $% y pusiste $%', p_debe, v; end if;
  if exists (select 1 from jsonb_array_elements(coalesce(p_pagos,'[]'::jsonb)) x
              where x->>'forma' <> 'efectivo' and nullif(trim(x->>'referencia'),'') is null) then
    raise exception 'Falta el numero del cheque o money order'; end if;
  -- El que reparte manda foto: con ella la oficina revisa sin tener el cheque.
  if p_delivery is not null and exists (select 1 from jsonb_array_elements(coalesce(p_pagos,'[]'::jsonb)) x
              where x->>'forma' <> 'efectivo' and nullif(x->>'foto','') is null) then
    raise exception 'Falta la foto del cheque o money order'; end if;
  insert into gd_entrega_pagos (id, entrega_id, cobro_id, delivery_id, forma, cantidad, referencia, foto)
  select (x->>'id')::uuid, p_entrega, p_cobro, p_delivery, x->>'forma', (x->>'cantidad')::numeric, nullif(trim(x->>'referencia'),''), x->>'foto'
    from jsonb_array_elements(coalesce(p_pagos,'[]'::jsonb)) x;
end $$;

-- ---------- el que reparte: cerrar la entrega ----------
-- p: {id, factura_id, forma, recibio, firma, nota, hecho, cambios:[{linea,motivo,cantidad,foto}],
--     precios:[{linea,precio}], creditos:[{tipo,motivo,cantidad,detalle,foto}], pagos:[{id,forma,cantidad,referencia,foto}]}
create or replace function public.gd_entrega_cierra(p jsonb)
returns jsonb language plpgsql security definer set search_path to 'public' as $$
declare f gd_entrega_facturas; e gd_entregas; r record; v_dev numeric := 0; v_reb numeric := 0; v_queda numeric; v_cre numeric; v_pagar numeric; v_limpia boolean;
begin
  if not public.gd_es_entrega() then raise exception 'Tu usuario no hace entregas'; end if;
  select * into f from gd_entrega_facturas where id = (p->>'factura_id')::uuid for update;
  if f.id is null or f.delivery_id <> auth.uid() then raise exception 'Esa factura no es tuya'; end if;
  select * into e from gd_entregas where id = (p->>'id')::uuid;
  if e.id is not null then
    if e.delivery_id <> auth.uid() then raise exception 'Esa entrega no es tuya'; end if;
    return jsonb_build_object('ok', true, 'repetido', true, 'a_pagar', e.a_pagar);
  end if;
  if f.estado <> 'por_entregar' then raise exception 'Esa factura ya se cerro o la oficina la quito'; end if;
  if nullif(trim(p->>'recibio'),'') is null or coalesce(length(p->>'firma'),0) not between 100 and 300000 then raise exception 'Falta el nombre y la firma de quien recibe'; end if;

  -- lo que no se quedo y los precios que bajo, renglon por renglon
  if exists (select 1 from jsonb_array_elements(coalesce(p->'cambios','[]'::jsonb) || coalesce(p->'precios','[]'::jsonb)) c
              where not exists (select 1 from jsonb_array_elements(f.lineas) l where l->>'id' = c->>'linea')) then
    raise exception 'Hay un producto que no es de esta factura'; end if;
  if exists (select 1 from jsonb_array_elements(coalesce(p->'precios','[]'::jsonb)) c group by c->>'linea' having count(*) > 1) then
    raise exception 'Un producto trae dos precios'; end if;
  for r in select l->>'id' id, l->>'producto' producto, (l->>'cantidad')::numeric cantidad, (l->>'precio')::numeric precio,
                  (l->>'importe')::numeric importe, coalesce(x.q,0) q, x.linea, y.nuevo, y.linea as conprecio
             from jsonb_array_elements(f.lineas) l
             left join (select c->>'linea' linea, sum((c->>'cantidad')::integer) q from jsonb_array_elements(coalesce(p->'cambios','[]'::jsonb)) c group by 1) x on x.linea = l->>'id'
             left join (select c->>'linea' linea, round((c->>'precio')::numeric,3) nuevo from jsonb_array_elements(coalesce(p->'precios','[]'::jsonb)) c) y on y.linea = l->>'id'
            where x.linea is not null or y.linea is not null loop
    if (r.linea is not null and r.q < 1) or r.q > r.cantidad then raise exception 'De % solo venian %', r.producto, r.cantidad; end if;
    v_queda := case when r.q = 0 then r.importe else round((r.cantidad - r.q) * r.precio, 2) end;
    v_dev := v_dev + r.importe - v_queda;
    if r.conprecio is not null then
      if r.q = r.cantidad then raise exception '% no se quedo: no lleva precio nuevo', r.producto; end if;
      if r.nuevo is null or r.nuevo <= 0 or r.nuevo >= r.precio then raise exception 'El precio nuevo de % tiene que ser menor que $%', r.producto, round(r.precio,2); end if;
      v_reb := v_reb + greatest(v_queda - round((r.cantidad - r.q) * r.nuevo, 2), 0);
    end if;
  end loop;
  if exists (select 1 from jsonb_array_elements(coalesce(p->'creditos','[]'::jsonb)) c
              where coalesce((c->>'cantidad')::numeric,0) <= 0 or nullif(c->>'foto','') is null) then
    raise exception 'Cada credito lleva cantidad y foto'; end if;
  select coalesce(sum(round((c->>'cantidad')::numeric,2)),0) into v_cre from jsonb_array_elements(coalesce(p->'creditos','[]'::jsonb)) c;
  v_pagar := f.total - v_dev - v_reb - v_cre;
  if v_pagar < 0 then raise exception 'El credito es mas que la factura'; end if;

  if p->>'forma' = 'pendiente' then
    if not exists (select 1 from gd_tiendas where id = f.tienda_id and puede_deber) then
      raise exception 'Esta tienda no esta autorizada para deber'; end if;
    if jsonb_array_length(coalesce(p->'pagos','[]'::jsonb)) > 0 then raise exception 'Si queda pendiente, queda completa'; end if;
    if v_pagar = 0 then raise exception 'No queda nada pendiente'; end if;
  end if;
  v_limpia := v_dev = 0 and v_cre = 0 and jsonb_array_length(coalesce(p->'precios','[]'::jsonb)) = 0;

  insert into gd_entregas (id, factura_id, delivery_id, forma, original, devuelto, rebaja, credito, a_pagar, recibio, firma, nota, estado, qb_estado, cobrada_el, hecho)
  values ((p->>'id')::uuid, f.id, auth.uid(), p->>'forma', f.total, v_dev, v_reb, v_cre, v_pagar, trim(p->>'recibio'), p->>'firma', nullif(trim(p->>'nota'),''),
          case when v_limpia then 'aprobada' else 'por_aprobar' end, 'nada', case when p->>'forma' = 'pago' then now() end,
          case when (p->>'hecho')::timestamptz between now() - interval '7 days' and now() then (p->>'hecho')::timestamptz else now() end);
  insert into gd_entrega_cambios (entrega_id, linea, producto, motivo, cantidad, precio, foto)
  select (p->>'id')::uuid, c->>'linea', l->>'producto', c->>'motivo', (c->>'cantidad')::integer, (l->>'precio')::numeric, nullif(c->>'foto','')
    from jsonb_array_elements(coalesce(p->'cambios','[]'::jsonb)) c join jsonb_array_elements(f.lineas) l on l->>'id' = c->>'linea';
  insert into gd_entrega_precios (entrega_id, linea, producto, cantidad, antes, nuevo, rebaja)
  select (p->>'id')::uuid, z.linea, z.producto, z.k, z.antes, z.nuevo,
         greatest((case when z.k = z.cantidad then z.importe else round(z.k * z.antes, 2) end) - round(z.k * z.nuevo, 2), 0)
    from (select c->>'linea' linea, l->>'producto' producto, (l->>'cantidad')::numeric cantidad, (l->>'importe')::numeric importe, (l->>'precio')::numeric antes,
                 round((c->>'precio')::numeric,3) nuevo,
                 (l->>'cantidad')::numeric - coalesce((select sum((x->>'cantidad')::integer) from jsonb_array_elements(coalesce(p->'cambios','[]'::jsonb)) x where x->>'linea' = c->>'linea'),0) k
            from jsonb_array_elements(coalesce(p->'precios','[]'::jsonb)) c join jsonb_array_elements(f.lineas) l on l->>'id' = c->>'linea') z;
  insert into gd_entrega_creditos (entrega_id, tipo, motivo, cantidad, detalle, foto)
  select (p->>'id')::uuid, c->>'tipo', c->>'motivo', round((c->>'cantidad')::numeric,2), nullif(trim(c->>'detalle'),''), c->>'foto'
    from jsonb_array_elements(coalesce(p->'creditos','[]'::jsonb)) c;
  if p->>'forma' = 'pago' then
    perform public.gd_entrega_pone_pagos((p->>'id')::uuid, (p->>'id')::uuid, auth.uid(), p->'pagos', v_pagar);
  end if;
  update gd_entrega_facturas set estado = 'entregada' where id = f.id;
  return jsonb_build_object('ok', true, 'a_pagar', v_pagar);
end $$;

-- ---------- cobrar despues una que quedo pendiente (reparto u oficina) ----------
create or replace function public.gd_entrega_cobra(p_cobro uuid, p_entrega uuid, p_pagos jsonb)
returns jsonb language plpgsql security definer set search_path to 'public' as $$
declare e gd_entregas;
begin
  if not (public.gd_es_entrega() or public.gd_es_oficina()) then raise exception 'Tu usuario no cobra'; end if;
  select * into e from gd_entregas where id = p_entrega for update;
  if exists (select 1 from gd_entrega_pagos where cobro_id = p_cobro and entrega_id = p_entrega) then
    return jsonb_build_object('ok', true, 'repetido', true); end if;
  if e.id is null or e.forma <> 'pendiente' or e.estado = 'regresada' then raise exception 'No encontre esa cuenta pendiente'; end if;
  if e.cobrada_el is not null then raise exception 'Esa cuenta ya se cobro'; end if;
  perform public.gd_entrega_pone_pagos(e.id, p_cobro, case when public.gd_es_entrega() then auth.uid() end, p_pagos, e.a_pagar);
  update gd_entregas set cobrada_el = now() where id = e.id;
  return jsonb_build_object('ok', true);
end $$;

-- ---------- el deposito del dia: se anota lo que dice el recibo, cuadre o no ----------
-- p_hecho es la hora del telefono: si subio despues, el deposito lleva el dia en que fue al banco.
drop function if exists public.gd_entrega_deposita(uuid, uuid[], numeric, text);
create or replace function public.gd_entrega_deposita(p_id uuid, p_pagos uuid[], p_cantidad numeric, p_foto text, p_hecho timestamptz default null)
returns jsonb language plpgsql security definer set search_path to 'public' as $$
declare v numeric; n integer; d gd_entrega_depositos;
begin
  if not public.gd_es_entrega() then raise exception 'Tu usuario no hace entregas'; end if;
  perform pg_advisory_xact_lock(hashtext('deposito' || auth.uid()::text));
  select * into d from gd_entrega_depositos where id = p_id;
  if d.id is not null then return jsonb_build_object('ok', d.delivery_id = auth.uid(), 'repetido', true, 'diferencia', d.cantidad - d.esperado); end if;
  if nullif(p_foto,'') is null then raise exception 'Falta la foto del recibo'; end if;
  select coalesce(sum(cantidad),0), count(*) into v, n from gd_entrega_pagos
   where id = any(p_pagos) and delivery_id = auth.uid() and deposito_id is null and not anulado and en_qb_el is null;
  if n = 0 or n <> cardinality(p_pagos) then raise exception 'Alguno de esos pagos ya se deposito. Actualiza la lista.'; end if;
  insert into gd_entrega_depositos (id, delivery_id, cantidad, esperado, foto, fecha) values (p_id, auth.uid(), round(p_cantidad,2), v, p_foto,
    ((case when p_hecho between now() - interval '7 days' and now() then p_hecho else now() end) at time zone 'America/Denver')::date);
  update gd_entrega_pagos set deposito_id = p_id where id = any(p_pagos);
  return jsonb_build_object('ok', true, 'diferencia', round(p_cantidad,2) - v);
end $$;

-- La oficina ve algo mal: el deposito queda anotado como regresado y los pagos vuelven a su lista.
create or replace function public.gd_entrega_deposito_regresa(p_id uuid, p_motivo text)
returns jsonb language plpgsql security definer set search_path to 'public' as $$
declare d gd_entrega_depositos;
begin
  if not public.gd_es_oficina() then raise exception 'Solo la oficina'; end if;
  if nullif(trim(p_motivo),'') is null then raise exception 'Escribe por que se lo regresas'; end if;
  select * into d from gd_entrega_depositos where id = p_id for update;
  if d.id is null or d.anulado then raise exception 'Ese deposito ya no esta por revisar'; end if;
  if d.qb_estado not in ('pendiente','error') or d.qb_deposito_id is not null
     or exists (select 1 from gd_entrega_pagos where deposito_id = p_id and (en_qb_el is not null or qb_pago_id is not null)) then
    raise exception 'Ya se empezo a registrar en QuickBooks; no se puede regresar'; end if;
  update gd_entrega_pagos set deposito_id = null where deposito_id = p_id;
  update gd_entrega_depositos set anulado = true, motivo = trim(p_motivo), revisado_por = auth.uid() where id = p_id;
  return jsonb_build_object('ok', true);
end $$;

-- ---------- lo que ve el que reparte ----------
create or replace function public.gd_entrega_mias()
returns jsonb language sql stable security definer set search_path to 'public' as $$
  select jsonb_build_object(
    'entrega', public.gd_es_entrega(),
    'nombre', (select nombre from gd_perfiles where id = auth.uid()),
    'facturas', coalesce((select jsonb_agg(jsonb_build_object('id', f.id, 'numero', f.numero, 'cliente', f.cliente, 'total', f.total, 'lineas', f.lineas,
         'ciudad', t.ciudad, 'direccion', t.direccion, 'puede_deber', coalesce(t.puede_deber,false), 'cliente_qb', f.cliente_qb,
         'regresada', (select e.motivo from gd_entregas e where e.factura_id = f.id and e.estado = 'regresada' order by e.creado desc limit 1)) order by f.cliente, f.numero)
       from gd_entrega_facturas f left join gd_tiendas t on t.id = f.tienda_id
      where f.delivery_id = auth.uid() and f.estado = 'por_entregar'), '[]'::jsonb),
    'deben', coalesce((select jsonb_agg(jsonb_build_object('id', e.id, 'numero', f.numero, 'cliente', f.cliente, 'cliente_qb', f.cliente_qb, 'debe', e.a_pagar,
         'desde', e.hecho) order by e.hecho)
       from gd_entregas e join gd_entrega_facturas f on f.id = e.factura_id
      where e.forma = 'pendiente' and e.estado <> 'regresada' and e.cobrada_el is null
        and (e.delivery_id = auth.uid() or f.cliente_qb in (select cliente_qb from gd_entrega_facturas where delivery_id = auth.uid() and estado = 'por_entregar'))), '[]'::jsonb),
    'pagos', coalesce((select jsonb_agg(jsonb_build_object('id', p.id, 'cliente', f.cliente, 'numero', f.numero, 'forma', p.forma, 'cantidad', p.cantidad,
         'referencia', p.referencia, 'creado', p.creado) order by p.creado)
       from gd_entrega_pagos p join gd_entregas e on e.id = p.entrega_id join gd_entrega_facturas f on f.id = e.factura_id
      where p.delivery_id = auth.uid() and p.deposito_id is null and not p.anulado and p.en_qb_el is null), '[]'::jsonb),
    'depositos', coalesce((select jsonb_agg(jsonb_build_object('id', d.id, 'cantidad', d.cantidad, 'esperado', d.esperado, 'creado', d.creado, 'anulado', d.anulado,
         'motivo', d.motivo, 'listo', d.qb_estado = 'lista') order by d.creado desc)
       from gd_entrega_depositos d where d.delivery_id = auth.uid() and d.creado > now() - interval '14 days'), '[]'::jsonb),
    'hechas', coalesce((select jsonb_agg(to_jsonb(z) order by z.hecho desc) from
       (select e.id, f.numero, f.cliente, e.forma, e.original, e.devuelto, e.rebaja, e.credito, e.a_pagar, e.estado, e.hecho, e.cobrada_el
          from gd_entregas e join gd_entrega_facturas f on f.id = e.factura_id
         where e.delivery_id = auth.uid() and e.estado <> 'regresada' and e.hecho > now() - interval '7 days' order by e.hecho desc limit 80) z), '[]'::jsonb))
  where public.gd_es_entrega();
$$;

-- ============================================================
--  OFICINA
-- ============================================================
create or replace function public.gd_entrega_aprueba(p_id uuid)
returns jsonb language plpgsql security definer set search_path to 'public' as $$
declare n integer;
begin
  if not public.gd_es_oficina() then raise exception 'Solo la oficina'; end if;
  update gd_entregas set estado = 'aprobada', qb_estado = 'pendiente', revisado_por = auth.uid(), revisado_el = now()
   where id = p_id and estado = 'por_aprobar';
  get diagnostics n = row_count;
  if n = 0 and not exists (select 1 from gd_entregas where id = p_id and estado = 'aprobada') then raise exception 'Esa entrega ya no esta por aprobar'; end if;
  return jsonb_build_object('ok', true);
end $$;

-- Algo esta mal: se le regresa para que la vuelva a cerrar. No se borra nada.
create or replace function public.gd_entrega_regresa(p_id uuid, p_motivo text)
returns jsonb language plpgsql security definer set search_path to 'public' as $$
declare e gd_entregas;
begin
  if not public.gd_es_oficina() then raise exception 'Solo la oficina'; end if;
  if nullif(trim(p_motivo),'') is null then raise exception 'Escribe por que se la regresas'; end if;
  select * into e from gd_entregas where id = p_id for update;
  if e.id is null or e.estado <> 'por_aprobar' then raise exception 'Solo se puede regresar antes de aprobarla'; end if;
  if exists (select 1 from gd_entrega_pagos where entrega_id = p_id and not anulado and (deposito_id is not null or en_qb_el is not null)) then
    raise exception 'Ya se deposito o se registro ese pago; no se puede regresar'; end if;
  if exists (select 1 from gd_entrega_cambios where entrega_id = p_id and recibido_el is not null) then
    raise exception 'Ya se recibio esa mercancia en bodega; no se puede regresar'; end if;
  update gd_entrega_pagos set anulado = true where entrega_id = p_id;
  update gd_entregas set estado = 'regresada', motivo = trim(p_motivo), revisado_por = auth.uid(), revisado_el = now() where id = p_id;
  update gd_entrega_facturas set estado = 'por_entregar' where id = e.factura_id;
  return jsonb_build_object('ok', true);
end $$;

-- Lo que de verdad llego a bodega. p_lineas: [{id, bueno, malo}]
create or replace function public.gd_entrega_recibe(p_lineas jsonb)
returns jsonb language plpgsql security definer set search_path to 'public' as $$
declare r record; c gd_entrega_cambios; n integer := 0;
begin
  if not public.gd_es_oficina() then raise exception 'Solo la oficina'; end if;
  for r in select (x->>'id')::uuid id, coalesce((x->>'bueno')::integer,0) b, coalesce((x->>'malo')::integer,0) m from jsonb_array_elements(p_lineas) x loop
    select cc.* into c from gd_entrega_cambios cc join gd_entregas e on e.id = cc.entrega_id where cc.id = r.id and e.estado <> 'regresada' for update of cc;
    if c.id is null then raise exception 'No encontre ese regreso'; end if;
    if c.recibido_el is not null then raise exception '% ya estaba recibido', c.producto; end if;
    if r.b < 0 or r.m < 0 or r.b + r.m > c.cantidad then raise exception 'De % se marcaron %', c.producto, c.cantidad; end if;
    update gd_entrega_cambios set bueno = r.b, malo = r.m, recibido_por = auth.uid(), recibido_el = now() where id = r.id;
    n := n + 1;
  end loop;
  return jsonb_build_object('ok', true, 'recibidos', n);
end $$;

create or replace function public.gd_entrega_aclara(p_id uuid, p_texto text)
returns jsonb language plpgsql security definer set search_path to 'public' as $$
begin
  if not public.gd_es_oficina() then raise exception 'Solo la oficina'; end if;
  if nullif(trim(p_texto),'') is null then raise exception 'Escribe que paso'; end if;
  update gd_entrega_cambios set aclarado = trim(p_texto) where id = p_id and recibido_el is not null;
  return jsonb_build_object('ok', found);
end $$;

-- p_que: 'baja' (lo danado ya se saco del inventario de QuickBooks) o 'pago' (ya se registro el pago)
create or replace function public.gd_entrega_marca(p_que text, p_ids uuid[])
returns jsonb language plpgsql security definer set search_path to 'public' as $$
declare n integer;
begin
  if not public.gd_es_oficina() then raise exception 'Solo la oficina'; end if;
  if p_que = 'baja' then update gd_entrega_cambios set baja_el = now() where id = any(p_ids) and malo > 0 and baja_el is null;
  elsif p_que = 'pago' then update gd_entrega_pagos set en_qb_el = now() where id = any(p_ids) and not anulado and en_qb_el is null;
  else raise exception 'No conozco eso'; end if;
  get diagnostics n = row_count; return jsonb_build_object('ok', true, 'marcados', n);
end $$;

create or replace function public.gd_entrega_quita(p_factura uuid)
returns jsonb language plpgsql security definer set search_path to 'public' as $$
begin
  if not public.gd_es_oficina() then raise exception 'Solo la oficina'; end if;
  update gd_entrega_facturas set estado = 'quitada' where id = p_factura and estado = 'por_entregar';
  if not found then raise exception 'Esa factura ya se entrego'; end if;
  return jsonb_build_object('ok', true);
end $$;

create or replace function public.gd_entrega_panel()
returns jsonb language sql stable security definer set search_path to 'public' as $$
  with e as (select e.*, f.numero, f.cliente, f.tienda_id, f.lineas, p.nombre as quien from gd_entregas e
               join gd_entrega_facturas f on f.id = e.factura_id join gd_perfiles p on p.id = e.delivery_id where e.estado <> 'regresada')
  select jsonb_build_object(
    'por_entregar', coalesce((select jsonb_agg(jsonb_build_object('id', f.id, 'numero', f.numero, 'cliente', f.cliente, 'total', f.total, 'quien', p.nombre,
        'tienda_id', f.tienda_id, 'puede_deber', coalesce(t.puede_deber,false), 'creado', f.creado) order by p.nombre, f.cliente)
      from gd_entrega_facturas f join gd_perfiles p on p.id = f.delivery_id left join gd_tiendas t on t.id = f.tienda_id where f.estado = 'por_entregar'), '[]'::jsonb),
    'revisar', coalesce((select jsonb_agg(jsonb_build_object('id', e.id, 'numero', e.numero, 'cliente', e.cliente, 'quien', e.quien, 'hecho', e.hecho, 'forma', e.forma,
        'original', e.original, 'devuelto', e.devuelto, 'rebaja', e.rebaja, 'credito', e.credito,
        'precios', (select coalesce(jsonb_agg(to_jsonb(c) order by c.producto),'[]'::jsonb) from gd_entrega_precios c where c.entrega_id = e.id), 'a_pagar', e.a_pagar, 'recibio', e.recibio, 'firma', e.firma, 'nota', e.nota,
        'estado', e.estado, 'qb_estado', e.qb_estado, 'qb_error', e.qb_error,
        'cambios', (select coalesce(jsonb_agg(to_jsonb(c) order by c.producto),'[]'::jsonb) from gd_entrega_cambios c where c.entrega_id = e.id),
        'creditos', (select coalesce(jsonb_agg(to_jsonb(c)),'[]'::jsonb) from gd_entrega_creditos c where c.entrega_id = e.id),
        'pagos', (select coalesce(jsonb_agg(to_jsonb(c)),'[]'::jsonb) from gd_entrega_pagos c where c.entrega_id = e.id and not c.anulado)) order by e.hecho)
      from e where e.estado = 'por_aprobar' or e.qb_estado in ('pendiente','aplicando','error')), '[]'::jsonb),
    'regreso', coalesce((select jsonb_agg(jsonb_build_object('id', c.id, 'producto', c.producto, 'motivo', c.motivo, 'cantidad', c.cantidad, 'foto', c.foto,
        'numero', e.numero, 'cliente', e.cliente, 'quien', e.quien, 'hecho', e.hecho, 'bueno', c.bueno, 'malo', c.malo, 'recibido_el', c.recibido_el,
        'aclarado', c.aclarado, 'baja_el', c.baja_el, 'recibio', (select nombre from gd_perfiles where id = c.recibido_por)) order by e.hecho, c.producto)
      from gd_entrega_cambios c join e on e.id = c.entrega_id
     where c.recibido_el is null or c.recibido_el > now() - interval '14 days' or (c.malo > 0 and c.baja_el is null) or (c.bueno + c.malo < c.cantidad and c.aclarado is null)), '[]'::jsonb),
    'deben', coalesce((select jsonb_agg(jsonb_build_object('id', e.id, 'numero', e.numero, 'cliente', e.cliente, 'quien', e.quien, 'debe', e.a_pagar, 'desde', e.hecho,
        'dias', floor(extract(epoch from now() - e.hecho) / 86400)) order by e.hecho)
      from e where e.forma = 'pendiente' and e.cobrada_el is null), '[]'::jsonb),
    'pagos', coalesce((select jsonb_agg(jsonb_build_object('id', p.id, 'numero', e.numero, 'cliente', e.cliente, 'quien', coalesce(q.nombre,'Oficina'), 'forma', p.forma,
        'cantidad', p.cantidad, 'referencia', p.referencia, 'foto', p.foto, 'creado', p.creado, 'deposito', p.deposito_id) order by p.creado)
      from gd_entrega_pagos p join e on e.id = p.entrega_id left join gd_perfiles q on q.id = p.delivery_id where not p.anulado and p.en_qb_el is null and p.deposito_id is null), '[]'::jsonb),
    'depositos', coalesce((select jsonb_agg(jsonb_build_object('id', d.id, 'quien', q.nombre, 'cantidad', d.cantidad, 'esperado', d.esperado, 'foto', d.foto, 'creado', d.creado,
        'fecha', d.fecha, 'anulado', d.anulado, 'motivo', d.motivo, 'qb_estado', d.qb_estado, 'qb_error', d.qb_error,
        'pagos', (select coalesce(jsonb_agg(jsonb_build_object('numero', e.numero, 'cliente', e.cliente, 'forma', p.forma, 'cantidad', p.cantidad, 'referencia', p.referencia, 'foto', p.foto,
             'en_qb', p.en_qb_el is not null, 'falta', not (e.estado = 'aprobada' and e.qb_estado in ('nada','lista'))) order by p.forma desc, e.cliente),'[]'::jsonb)
           from gd_entrega_pagos p join e on e.id = p.entrega_id where p.deposito_id = d.id)) order by d.creado desc)
      from gd_entrega_depositos d join gd_perfiles q on q.id = d.delivery_id
     where d.creado > now() - interval '30 days' or (not d.anulado and d.qb_estado <> 'lista')), '[]'::jsonb),
    'creditos_mes', coalesce((select jsonb_agg(to_jsonb(z) order by z.total desc) from
      (select e.cliente, count(*) veces, sum(c.cantidad) total from gd_entrega_creditos c join e on e.id = c.entrega_id
        where e.hecho >= date_trunc('month', now() at time zone 'America/Denver') at time zone 'America/Denver' group by 1) z), '[]'::jsonb))
  where public.gd_es_oficina();
$$;

do $$ declare f text; begin
  foreach f in array array['gd_es_entrega()','gd_entrega_pone_pagos(uuid,uuid,uuid,jsonb,numeric)','gd_entrega_cierra(jsonb)','gd_entrega_cobra(uuid,uuid,jsonb)',
    'gd_entrega_deposita(uuid,uuid[],numeric,text,timestamptz)','gd_entrega_deposito_regresa(uuid,text)','gd_entrega_mias()','gd_entrega_aprueba(uuid)','gd_entrega_regresa(uuid,text)','gd_entrega_recibe(jsonb)',
    'gd_entrega_aclara(uuid,text)','gd_entrega_marca(text,uuid[])','gd_entrega_quita(uuid)','gd_entrega_panel()'] loop
    execute 'revoke all on function public.' || f || ' from public, anon';
    if f not like 'gd_entrega_pone_pagos%' then execute 'grant execute on function public.' || f || ' to authenticated'; end if;
  end loop;
  revoke all on function public.gd_entrega_pone_pagos(uuid,uuid,uuid,jsonb,numeric) from authenticated;
end $$;
