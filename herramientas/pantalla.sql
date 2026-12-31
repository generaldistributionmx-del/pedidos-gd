-- Pantalla de pedidos por ruta (Manuel, 30/dic/2026): un pedido listo se queda en la
-- pantalla hasta que la oficina toca "Quitar". Aqui queda cuando lo quitaron; vale en
-- todas las pantallas. No borra ni cambia el pedido. Correr dos veces no hace dano.
alter table public.gd_pedidos add column if not exists fuera_pantalla timestamptz;
comment on column public.gd_pedidos.fuera_pantalla is 'Cuando la oficina lo quito de pantalla.html. Null = sigue en la pantalla.';
notify pgrst, 'reload schema';
