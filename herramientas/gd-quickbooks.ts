// =====================================================================
//  gd-quickbooks — trae el catalogo directo de QuickBooks, sin archivo
//
//  QUE PUEDE Y QUE NO:
//    - Lee de QuickBooks: catalogo, fotos y clientes.
//    - ESCRIBE el invoice de un pedido surtido en Bodega
//      (accion "invoice"), y solo cuando el dueno lo aprieta despues de ver
//      el ensayo. Manuel y Helen lo pidieron el 26 de octubre de 2026.
//    - Desde el 30 de diciembre de 2026 (ENTREGAS) tambien, y solo con una
//      entrega aprobada por la oficina: baja los renglones de ESA factura,
//      crea su credit memo y lo aplica a esa factura (pago de $0).
//    - Desde el 31 de diciembre de 2026, y solo cuando la oficina lo aprieta
//      despues de ver el recibo: registra los pagos de UN deposito que hizo
//      Ariel y crea su Bank Deposit. Nunca borra documentos.
//    - Manuel puede cortarla cuando quiera, sin pedirmelo a mi:
//      desde el panel ("Desconectar") o desde su propia cuenta de Intuit.
//
//  DONDE VIVE EL SECRETO:
//    QB_CLIENT_ID y QB_CLIENT_SECRET viven en los secretos de Supabase.
//    No estan en este archivo, ni en el repositorio, ni en el panel, ni
//    pasaron por una conversacion. Si alguno paso por chat alguna vez,
//    se ROTA desde developer.intuit.com.
//
//  SI LOS SECRETOS NO ESTAN:
//    la funcion lo DICE, con el contador en cero. No falla callada.
//    (leccion "variable-de-entorno-subida-no-es-variable-activa")
//
//  Desplegar como:  gd-quickbooks   con verify_jwt APAGADO.
//  El verify_jwt va apagado porque Intuit regresa al usuario a esta
//  direccion sin sesion de Supabase. La revision de quien llama la hace
//  esta funcion a mano, abajo, en quienLlama().
// =====================================================================

const SB_URL   = Deno.env.get("SUPABASE_URL")!;
const SB_SERV  = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const CLIENTE  = Deno.env.get("QB_CLIENT_ID") ?? "";
const SECRETO  = Deno.env.get("QB_CLIENT_SECRET") ?? "";
const ENTORNO  = (Deno.env.get("QB_ENTORNO") ?? "produccion").toLowerCase();
const REGRESO  = Deno.env.get("QB_REDIRECT") ?? `${SB_URL}/functions/v1/gd-quickbooks`;

const INTUIT_AUTORIZA = "https://appcenter.intuit.com/connect/oauth2";
const INTUIT_TOKEN    = "https://oauth.platform.intuit.com/oauth2/v1/tokens/bearer";
const INTUIT_REVOCA   = "https://developer.api.intuit.com/v2/oauth2/tokens/revoke";
const API_BASE = ENTORNO === "sandbox"
  ? "https://sandbox-quickbooks.api.intuit.com"
  : "https://quickbooks.api.intuit.com";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
};

const TANDA = 250;   // renglones por llamada a gd_qb_cargar

function json(cuerpo: unknown, status = 200) {
  return new Response(JSON.stringify(cuerpo), {
    status,
    headers: { ...CORS, "Content-Type": "application/json" },
  });
}

function pagina(titulo: string, cuerpo: string, bien = true) {
  return new Response(
    `<!doctype html><html lang="es"><head><meta charset="utf-8">
     <meta name="viewport" content="width=device-width,initial-scale=1">
     <title>${titulo}</title><style>
     body{font-family:-apple-system,"Segoe UI",Roboto,sans-serif;background:#f4f5f7;
          margin:0;padding:38px 20px;color:#16191d}
     .c{max-width:420px;margin:0 auto;background:#fff;border-radius:12px;padding:26px;
        box-shadow:0 1px 3px rgba(16,24,40,.1);text-align:center}
     h1{font-size:19px;margin:0 0 10px;color:${bien ? "#065f2b" : "#991b1b"}}
     p{color:#4b5563;line-height:1.5;font-size:15px;margin:0 0 8px}
     </style></head><body><div class="c"><h1>${titulo}</h1>${cuerpo}</div></body></html>`,
    { status: 200, headers: { ...CORS, "Content-Type": "text/html; charset=utf-8" } },
  );
}

// ---------- la base, con la llave de servicio ----------
async function base(ruta: string, opciones: RequestInit = {}) {
  const r = await fetch(`${SB_URL}/rest/v1/${ruta}`, {
    ...opciones,
    headers: {
      apikey: SB_SERV,
      Authorization: `Bearer ${SB_SERV}`,
      "Content-Type": "application/json",
      ...(opciones.headers ?? {}),
    },
  });
  const t = await r.text();
  if (!r.ok) throw new Error(`base ${r.status}: ${t.slice(0, 300)}`);
  return t ? JSON.parse(t) : null;
}

// ---------- quien esta llamando ----------
// Devuelve el id del usuario SOLO si trae sesion valida y es dueno activo.
// accion 'factura_carro' (Manuel, 30/dic/2026): el vendedor que trae carro
// factura SU venta desde la calle. Es lo unico que puede pedir de QuickBooks.
async function quienLlama(req: Request): Promise<{ id: string; oficina: boolean; carro: boolean }> {
  const auth = req.headers.get("Authorization") ?? "";
  if (!auth.toLowerCase().startsWith("bearer ")) {
    throw new Error("401|Entra al panel primero.");
  }
  const r = await fetch(`${SB_URL}/auth/v1/user`, {
    headers: { apikey: SB_SERV, Authorization: auth },
  });
  if (!r.ok) throw new Error("401|Tu sesion ya vencio. Vuelve a entrar al panel.");
  const u = await r.json();
  if (!u?.id) throw new Error("401|Tu sesion ya vencio. Vuelve a entrar al panel.");

  const perfil = await base(`gd_perfiles?select=rol,activo,carro&id=eq.${u.id}`);
  const p = perfil?.[0];
  const oficina = !!p?.activo && ["dueno", "oficina"].includes(p.rol);
  const carro = !!p?.activo && !!p.carro;
  if (!oficina && !carro) {
    throw new Error("403|Solo el dueno o la oficina pueden usar QuickBooks.");
  }
  return { id: u.id as string, oficina, carro };
}

function faltanSecretos() {
  return !CLIENTE || !SECRETO;
}

// ---------- tokens de Intuit ----------
function basica() {
  return "Basic " + btoa(`${CLIENTE}:${SECRETO}`);
}

async function pideTokens(cuerpo: string) {
  const r = await fetch(INTUIT_TOKEN, {
    method: "POST",
    headers: {
      Authorization: basica(),
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
    },
    body: cuerpo,
  });
  const t = await r.text();
  if (!r.ok) throw new Error(`Intuit no dio el token (${r.status}): ${t.slice(0, 300)}`);
  return JSON.parse(t);
}

async function conexion() {
  const c = await base("gd_qb_conexion?select=*&id=eq.1");
  return c?.length ? c[0] : null;
}

// Un access_token de Intuit dura una hora. El refresh_token dura 100 dias
// y ROTA cada vez que se usa: hay que guardar el nuevo o se pierde el acceso.
async function accesoFresco() {
  const c = await conexion();
  if (!c) throw new Error("400|QuickBooks no esta conectado todavia.");

  const vence = c.access_vence ? new Date(c.access_vence).getTime() : 0;
  if (c.access_token && vence > Date.now() + 120_000) {
    return { token: c.access_token as string, realm: c.realm_id as string };
  }

  const d = await pideTokens(
    `grant_type=refresh_token&refresh_token=${encodeURIComponent(c.refresh_token)}`,
  );
  await base("gd_qb_conexion?id=eq.1", {
    method: "PATCH",
    body: JSON.stringify({
      refresh_token: d.refresh_token ?? c.refresh_token,
      access_token: d.access_token,
      access_vence: new Date(Date.now() + (d.expires_in ?? 3600) * 1000).toISOString(),
      ultimo_refresh: new Date().toISOString(),
      ultimo_error: null,
    }),
  });
  return { token: d.access_token as string, realm: c.realm_id as string };
}

// ---------- el catalogo, pagina por pagina ----------
async function traeArticulos(token: string, realm: string) {
  const todos: Record<string, unknown>[] = [];
  let desde = 1;
  for (let vueltas = 0; vueltas < 40; vueltas++) {
    const q = `select * from Item where Active = true startposition ${desde} maxresults 1000`;
    const r = await fetch(
      `${API_BASE}/v3/company/${realm}/query?query=${encodeURIComponent(q)}`,
      { headers: { Authorization: `Bearer ${token}`, Accept: "application/json" } },
    );
    const t = await r.text();
    if (!r.ok) throw new Error(`QuickBooks respondio ${r.status}: ${t.slice(0, 300)}`);
    const d = JSON.parse(t);
    const tanda = d?.QueryResponse?.Item ?? [];
    todos.push(...tanda);
    if (tanda.length < 1000) break;
    desde += 1000;
  }
  return todos;
}

// Igual que en el panel: decide si lo que trae el campo SKU es de verdad
// un codigo de barras. Ver la nota "el-sku-de-quickbooks-no-siempre-es-codigo".
function codigoDeBarras(sku: string, nombre: string) {
  if (!sku || sku === nombre) return "";
  if (sku.toUpperCase().includes("E")) return "";
  const d = sku.replace(/[^0-9]/g, "");
  return d.length >= 8 && d.length <= 14 ? d : "";
}

function limpia(s: unknown) {
  return String(s ?? "").replace(/\|/g, " ").replace(/\s+/g, " ").trim();
}

function arma(articulos: Record<string, any>[]) {
  // Las "categorias" de QuickBooks son articulos de tipo Category; los
  // productos las apuntan con ParentRef. Pero ParentRef tambien se usa
  // para sub-articulos de un producto normal: por eso el mapa se arma
  // SOLO con los de tipo Category, y lo demas cae en "Otros".
  const cats = new Map<string, string>();
  for (const a of articulos) {
    if (a.Type === "Category") cats.set(String(a.Id), limpia(a.Name));
  }

  const lineas: string[] = [];
  const cuenta = { total: 0, codigo: 0, nombre: 0, vacio: 0, raro: 0, categorias: cats.size };
  const porTipo: Record<string, number> = {};

  const servicios: string[] = [];
  for (const a of articulos) {
    if (a.Type === "Category") continue;
    const nom = limpia(a.Name);
    if (!nom) continue;
    // Los conceptos de servicio (Flete, Sales...) sirven para facturar en
    // QuickBooks, no son mercancia: no van al catalogo de la app. Manuel
    // lo pidio el 22 de octubre de 2026. Se cuentan para que el ensayo lo diga.
    if (a.Type === "Service") {
      servicios.push(nom);
      porTipo.Service = (porTipo.Service ?? 0) + 1;
      continue;
    }
    const sku = limpia(a.Sku);
    const cod = codigoDeBarras(sku, nom);

    cuenta.total++;
    if (cod) cuenta.codigo++;
    else if (!sku) cuenta.vacio++;
    else if (sku === nom) cuenta.nombre++;
    else cuenta.raro++;
    porTipo[a.Type ?? "?"] = (porTipo[a.Type ?? "?"] ?? 0) + 1;

    const cat = cats.get(String(a.ParentRef?.value ?? "")) ?? "Otros";
    lineas.push([
      nom,
      cod,
      sku,
      cat || "Otros",
      Number(a.UnitPrice ?? 0).toFixed(2),
      Number(a.PurchaseCost ?? 0).toFixed(2),
      String(Math.round(Number(a.QtyOnHand ?? 0))),
    ].join("|"));
  }
  return { lineas, cuenta: { ...cuenta, servicios: servicios.length }, porTipo, servicios };
}

// ---------- los clientes (tiendas) de QuickBooks ----------
// Manuel mantiene telefonos y direcciones en QuickBooks: de ahi bajan solos.
// Se empareja por qb_id (el Id del Customer), nunca por nombre: dos tiendas
// pueden llamarse igual. El codigo del link se hace UNA vez y no se cambia,
// para que el link de la tienda siga sirviendo. Lo que QuickBooks ya no trae
// activo se APAGA, no se borra. Las tiendas dadas de alta a mano en el panel
// (sin qb_id) no se tocan.
const RUTA_DE: Record<string, string> = { UT: "Utah", CO: "Colorado", ID: "Idaho" };

async function traeClientes(token: string, realm: string) {
  const todos: Record<string, any>[] = [];
  let desde = 1;
  for (let vueltas = 0; vueltas < 40; vueltas++) {
    const q = `select * from Customer where Active = true startposition ${desde} maxresults 1000`;
    const r = await fetch(
      `${API_BASE}/v3/company/${realm}/query?query=${encodeURIComponent(q)}`,
      { headers: { Authorization: `Bearer ${token}`, Accept: "application/json" } },
    );
    const t = await r.text();
    if (!r.ok) throw new Error(`QuickBooks respondio ${r.status} al pedir los clientes: ${t.slice(0, 300)}`);
    const tanda = JSON.parse(t)?.QueryResponse?.Customer ?? [];
    todos.push(...tanda);
    if (tanda.length < 1000) break;
    desde += 1000;
  }
  return todos;
}

function codigoDeTienda(nombre: string, qbId: string) {
  const base = norm(nombre).replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 24).replace(/-+$/, "");
  return `${base || "tienda"}-${qbId}`;
}

function tiendaDeCliente(c: Record<string, any>) {
  const dir = (c.ShipAddr && (c.ShipAddr.Line1 || c.ShipAddr.City)) ? c.ShipAddr : (c.BillAddr ?? {});
  const estado = limpia(dir.CountrySubDivisionCode).toUpperCase();
  const lineas = [dir.Line1, dir.Line2, dir.Line3].map(limpia).filter(Boolean).join(", ");
  const contacto = [limpia(c.GivenName), limpia(c.FamilyName)].filter(Boolean).join(" ");
  const nulo = (s: string) => (s ? s : null);
  return {
    qb_id: String(c.Id),
    nombre: limpia(c.DisplayName) || limpia(c.CompanyName) || `Cliente ${c.Id}`,
    telefono: nulo(limpia(c.PrimaryPhone?.FreeFormNumber) || limpia(c.Mobile?.FreeFormNumber)),
    direccion: nulo(lineas),
    ciudad: nulo(limpia(dir.City)),
    estado: nulo(estado),
    ruta: RUTA_DE[estado] ?? nulo(estado),
    contacto: nulo(contacto),
  };
}

const CAMPOS_TIENDA = ["nombre", "telefono", "direccion", "ciudad", "estado", "ruta", "contacto"] as const;

async function planClientes(token: string, realm: string) {
  const clientes = await traeClientes(token, realm);
  const vienen = clientes.map(tiendaDeCliente);
  const yaHay = await base("gd_tiendas?select=id,codigo,qb_id,activo," + CAMPOS_TIENDA.join(",") +
                           "&qb_id=not.is.null&limit=10000") ?? [];
  const porQb = new Map<string, Record<string, any>>();
  for (const t of yaHay) porQb.set(String(t.qb_id), t);

  const nuevas: Record<string, any>[] = [];
  const cambian: { id: string; campos: Record<string, any> }[] = [];
  let iguales = 0, revividas = 0;
  const llegan = new Set<string>();
  for (const v of vienen) {
    llegan.add(v.qb_id);
    const t = porQb.get(v.qb_id);
    if (!t) { nuevas.push({ ...v, codigo: codigoDeTienda(v.nombre, v.qb_id) }); continue; }
    const campos: Record<string, any> = {};
    for (const k of CAMPOS_TIENDA) if ((t[k] ?? null) !== (v[k] ?? null)) campos[k] = v[k];
    if (!t.activo) { campos.activo = true; revividas++; }
    if (Object.keys(campos).length) cambian.push({ id: t.id, campos });
    else iguales++;
  }
  const seApagan = yaHay.filter((t: Record<string, any>) => t.activo && !llegan.has(String(t.qb_id)));

  const porRuta: Record<string, number> = {};
  for (const v of vienen) porRuta[v.ruta ?? "Sin estado"] = (porRuta[v.ruta ?? "Sin estado"] ?? 0) + 1;

  return {
    resumen: {
      en_quickbooks: vienen.length,
      nuevas: nuevas.length,
      se_actualizan: cambian.length,
      iguales,
      se_vuelven_a_prender: revividas,
      se_apagan: seApagan.length,
      sin_telefono: vienen.filter((v) => !v.telefono).length,
      sin_direccion: vienen.filter((v) => !v.direccion).length,
      por_ruta: porRuta,
    },
    nuevas,
    cambian,
    seApagan,
  };
}

// ---------- las fotos de QuickBooks ----------
// En QuickBooks la foto de un articulo es un "Attachable" amarrado al Item.
// Decision de Manuel (22 oct 2026): si el articulo tiene foto en QuickBooks,
// GANA esa, aunque el producto ya tenga una de la camara o de Shopify. Si no
// tiene, se respeta la que ya esta. Las fotos de QuickBooks viven aparte, en
// gd-fotos/qb/<id>, y foto_qb guarda cual se puso: asi la segunda pasada sabe
// que ya esta al dia y no la vuelve a subir.
const FOTO_MAX = 5 * 1024 * 1024;   // el mismo limite que el deposito gd-fotos
const LOTE_FOTOS = 15;              // fotos por llamada: cada una se baja y se sube
const EXT: Record<string, string> = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp" };

// La misma cuenta que gd_norm() en la base: sin acentos, minusculas, un espacio.
function norm(t: string) {
  const de = "áéíóúàèìòùäëïöüâêîôûñ", a = "aeiouaeiouaeiouaeioun";
  let s = "";
  for (const ch of String(t ?? "").toLowerCase()) {
    const i = de.indexOf(ch);
    s += i >= 0 ? a[i] : ch;
  }
  return s.replace(/\s+/g, " ");
}

async function traeAdjuntos(token: string, realm: string) {
  const todos: Record<string, any>[] = [];
  // Primero se le pide a QuickBooks solo los de articulos; si no acepta el
  // filtro, se piden todos y se filtran aqui.
  let filtro = " where AttachableRef.EntityRef.Type = 'Item'";
  let desde = 1;
  for (let vueltas = 0; vueltas < 40; vueltas++) {
    const q = `select * from Attachable${filtro} startposition ${desde} maxresults 1000`;
    const r = await fetch(
      `${API_BASE}/v3/company/${realm}/query?query=${encodeURIComponent(q)}`,
      { headers: { Authorization: `Bearer ${token}`, Accept: "application/json" } },
    );
    const t = await r.text();
    if (!r.ok) {
      if (filtro && desde === 1) { filtro = ""; continue; }
      throw new Error(`QuickBooks respondio ${r.status} al pedir las fotos: ${t.slice(0, 300)}`);
    }
    const tanda = JSON.parse(t)?.QueryResponse?.Attachable ?? [];
    todos.push(...tanda);
    if (tanda.length < 1000) break;
    desde += 1000;
  }
  return todos;
}

async function planFotos(token: string, realm: string) {
  const articulos = await traeArticulos(token, realm) as Record<string, any>[];
  const nombreDeItem = new Map<string, string>();
  for (const a of articulos) {
    if (a.Type === "Category" || a.Type === "Service") continue;
    nombreDeItem.set(String(a.Id), limpia(a.Name));
  }

  // La foto mas reciente de cada articulo.
  const adjuntos = await traeAdjuntos(token, realm);
  const fotoDeItem = new Map<string, Record<string, any>>();
  for (const at of adjuntos) {
    if (!String(at.ContentType ?? "").toLowerCase().startsWith("image/")) continue;
    for (const ref of at.AttachableRef ?? []) {
      const e = ref?.EntityRef;
      if (!e || String(e.type ?? e.Type ?? "").toLowerCase() !== "item") continue;
      const id = String(e.value);
      const ya = fotoDeItem.get(id);
      if (!ya || String(at.MetaData?.LastUpdatedTime ?? "") > String(ya.MetaData?.LastUpdatedTime ?? "")) {
        fotoDeItem.set(id, at);
      }
    }
  }

  const productos = await base("gd_productos?select=id,nombre,foto,foto_qb&activo=is.true&limit=5000");
  const porNombre = new Map<string, Record<string, any>>();
  for (const p of productos ?? []) porNombre.set(norm(p.nombre), p);

  let iguales = 0, nuevas = 0, reemplazan = 0, sinProducto = 0;
  const sinProductoNombres: string[] = [];
  const pendientes: { prod: Record<string, any>; at: Record<string, any>; llave: string; nombre: string }[] = [];
  for (const [itemId, at] of fotoDeItem) {
    const nom = nombreDeItem.get(itemId);
    const p = nom ? porNombre.get(norm(nom)) : undefined;
    if (!p) {
      sinProducto++;
      if (nom) sinProductoNombres.push(nom);
      continue;
    }
    const llave = `${at.Id}:${at.SyncToken ?? ""}`;
    const esLaDeQb = String(p.foto ?? "").includes(`/gd-fotos/qb/${p.id}.`);
    if (p.foto_qb === llave && esLaDeQb) { iguales++; continue; }
    if (p.foto) reemplazan++; else nuevas++;
    pendientes.push({ prod: p, at, llave, nombre: String(p.nombre) });
  }
  pendientes.sort((x, y) => x.nombre.localeCompare(y.nombre));

  return {
    resumen: {
      con_foto_en_quickbooks: fotoDeItem.size,
      iguales,
      nuevas,
      reemplazan,
      sin_producto: sinProducto,
      sin_producto_nombres: sinProductoNombres.slice(0, 20),
      pendientes: pendientes.length,
    },
    pendientes,
  };
}

async function ponFoto(token: string, realm: string, x: { prod: Record<string, any>; at: Record<string, any>; llave: string }) {
  let liga = String(x.at.TempDownloadUri ?? "");
  if (!liga) {
    const r = await fetch(`${API_BASE}/v3/company/${realm}/download/${x.at.Id}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!r.ok) throw new Error(`QuickBooks no dio la liga de la foto (${r.status})`);
    liga = (await r.text()).trim();
  }
  const r = await fetch(liga);
  if (!r.ok) throw new Error(`no se pudo bajar de QuickBooks (${r.status})`);
  const bytes = new Uint8Array(await r.arrayBuffer());
  let tipo = String(r.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
  if (!EXT[tipo]) tipo = String(x.at.ContentType ?? "").toLowerCase();
  if (tipo === "image/jpg") tipo = "image/jpeg";
  if (!EXT[tipo]) throw new Error(`es ${tipo || "un archivo raro"}; solo se aceptan JPG, PNG o WEBP`);
  if (bytes.length > FOTO_MAX) throw new Error(`pesa ${(bytes.length / 1048576).toFixed(1)} MB (el maximo es 5)`);

  const ruta = `qb/${x.prod.id}.${EXT[tipo]}`;
  const s = await fetch(`${SB_URL}/storage/v1/object/gd-fotos/${ruta}`, {
    method: "POST",
    headers: {
      apikey: SB_SERV,
      Authorization: `Bearer ${SB_SERV}`,
      "Content-Type": tipo,
      "x-upsert": "true",
    },
    body: bytes,
  });
  if (!s.ok) throw new Error(`no se pudo guardar (${s.status}): ${(await s.text()).slice(0, 150)}`);

  // El ?v= obliga al telefono a pedir la nueva y no la que ya tenia guardada.
  const url = `${SB_URL}/storage/v1/object/public/gd-fotos/${ruta}?v=${Date.now()}`;
  await base(`gd_productos?id=eq.${x.prod.id}`, {
    method: "PATCH",
    body: JSON.stringify({ foto: url, foto_qb: x.llave }),
  });
}

// ---------- ruta y vendedor: los campos propios de los invoices ----------
// En QuickBooks cada invoice ya lleva la ruta y el vendedor en campos propios
// (CustomField). Aqui se leen los ultimos invoices para saber como se llaman
// esos campos y que valores se usan: esa es la lista que escoge el vendedor.
// Los campos "nuevos" de QuickBooks (Sales Rep, Ruta de Manuel) SOLO llegan
// con include=enhancedAllCustomFields: sin eso, 3,000 invoices salen sin campos.
function rolDeCampo(nombre: string) {
  const n = norm(nombre);
  if (/\bruta\b|route/.test(n)) return "ruta";
  if (/vend|rep|sales|seller/.test(n)) return "vendedor";
  return null;
}

async function planCampos(token: string, realm: string) {
  const campos = new Map<string, { campo_id: string; campo: string; rol: string | null; valores: Map<string, number> }>();
  let leidos = 0, desde = 1;
  for (let vueltas = 0; vueltas < 3; vueltas++) {
    const q = `select * from Invoice orderby MetaData.CreateTime desc startposition ${desde} maxresults 1000`;
    const r = await fetch(
      `${API_BASE}/v3/company/${realm}/query?query=${encodeURIComponent(q)}&minorversion=75&include=enhancedAllCustomFields`,
      { headers: { Authorization: `Bearer ${token}`, Accept: "application/json" } },
    );
    const t = await r.text();
    if (!r.ok) throw new Error(`QuickBooks respondio ${r.status} al pedir los invoices: ${t.slice(0, 300)}`);
    const tanda = JSON.parse(t)?.QueryResponse?.Invoice ?? [];
    for (const inv of tanda) {
      for (const cf of inv.CustomField ?? []) {
        const id = String(cf.DefinitionId ?? "");
        const nombre = limpia(cf.Name);
        const valor = limpia(cf.StringValue);
        if (!id || !nombre) continue;
        if (!campos.has(id)) campos.set(id, { campo_id: id, campo: nombre, rol: rolDeCampo(nombre), valores: new Map() });
        if (valor) {
          const v = campos.get(id)!.valores;
          v.set(valor, (v.get(valor) ?? 0) + 1);
        }
      }
    }
    leidos += tanda.length;
    if (tanda.length < 1000) break;
    desde += 1000;
  }
  const lista = [...campos.values()].map((c) => ({
    campo_id: c.campo_id, campo: c.campo, rol: c.rol,
    valores: [...c.valores.entries()].sort((a, b) => b[1] - a[1]).map(([valor, veces]) => ({ valor, veces })),
  }));
  return { invoices_leidos: leidos, campos: lista };
}

// ---------- el invoice de un pedido surtido en bodega ----------
// Manuel y Helen, 26 de octubre de 2026: al terminar el picking se crea el
// invoice en QuickBooks con lo que de verdad se surtio. Es la UNICA escritura
// de esta funcion, y solo pasa cuando el dueno aprieta el boton despues de ver
// el ensayo. El pedido guarda el Id del invoice: no se puede crear dos veces.
async function planInvoice(token: string, realm: string, pedidoId: string) {
  const ped = (await base(
    `gd_pedidos?id=eq.${encodeURIComponent(pedidoId)}&select=id,folio,tienda,tienda_id,estado,es_prueba,` +
    `picking_por,vendedor,ruta,qb_invoice_id,qb_invoice_num,gd_pedido_lineas(id,producto_id,producto,categoria,precio,cantidad,surtido,quitado)`,
  ))?.[0];
  if (!ped) throw new Error("No encontre ese pedido.");

  let tienda: Record<string, any> | null = null;
  if (ped.tienda_id) {
    tienda = (await base(`gd_tiendas?id=eq.${ped.tienda_id}&select=id,nombre,qb_id`))?.[0] ?? null;
  }
  const nombreTienda = String(tienda?.nombre ?? ped.tienda ?? "");

  // El cliente: por su Id de QuickBooks si ya lo tenemos; si no, por nombre.
  const clientes = await traeClientes(token, realm);
  let cliente = tienda?.qb_id ? clientes.find((c) => String(c.Id) === String(tienda!.qb_id)) : undefined;
  if (!cliente) {
    const n = norm(nombreTienda);
    const iguales = clientes.filter((c) => norm(limpia(c.DisplayName)) === n);
    if (iguales.length === 1) cliente = iguales[0];
  }

  // Los productos: por nombre, que es como el refresh los da de alta.
  const articulos = await traeArticulos(token, realm);
  const porNombre = new Map<string, Record<string, any>>();
  for (const a of articulos) {
    if (a.Type === "Category") continue;
    porNombre.set(norm(limpia(a.Name)), a);
  }
  // Manuel, 21/nov/2026: el invoice salia revuelto (dulce, bebida, sabritas,
  // dulce...). Ahora va por departamento, como se entrega: primero todos los
  // Dulces, luego Snacks (Sabritas), luego Bebidas, y al final lo demas.
  // Dentro de cada departamento, por nombre.
  const vivas = (ped.gd_pedido_lineas ?? []).filter((l: Record<string, any>) => !l.quitado);
  // Solo se busca la categoria de los renglones que no la traen y cuyo
  // producto_id es un id de gd_productos (uuid); la app vieja guardaba otros ids.
  const esUuid = (x: unknown) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(x ?? ""));
  // Manuel, 18/dic/2026: "no me deja facturar". El renglon guarda el nombre
  // que tenia el producto el dia del pedido ("Mazapan 12/30"); si despues se
  // renombro en QuickBooks ("20/30"), ya no se hallaba. Por eso tambien se trae
  // el nombre ACTUAL de cada producto, y si el viejo no esta, se busca con ese.
  const conId = vivas.filter((l: Record<string, any>) => esUuid(l.producto_id)).map((l: Record<string, any>) => String(l.producto_id));
  const catDe = new Map<string, string>();
  const nombreDe = new Map<string, string>();
  if (conId.length) {
    try {
      const ps = await base(`gd_productos?select=id,categoria,nombre&id=in.(${[...new Set(conId)].join(",")})`) ?? [];
      for (const x of ps) {
        catDe.set(String(x.id), String(x.categoria ?? ""));
        if (x.nombre) nombreDe.set(String(x.id), String(x.nombre));
      }
    } catch (_e) { /* sin categoria ni nombre actual: se busca solo por el nombre guardado */ }
  }
  const ORDEN_DEPTO = ["dulces", "snacks", "bebidas", "helados", "abarrotes", "bulk", "otros"];
  const lugar = (c: string) => {
    const i = ORDEN_DEPTO.indexOf(String(c || "").toLowerCase().trim());
    return i < 0 ? ORDEN_DEPTO.length : i;
  };
  const lineas = vivas
    .map((l: Record<string, any>) => {
      let it = porNombre.get(norm(limpia(l.producto)));
      let producto = l.producto;
      const actual = nombreDe.get(String(l.producto_id));
      if (!it && actual) {
        it = porNombre.get(norm(limpia(actual)));
        if (it) producto = actual;
      }
      const cant = Number(l.cantidad);
      const precio = Number(l.precio);
      return {
        producto, cantidad: cant, precio,
        categoria: l.categoria || catDe.get(String(l.producto_id)) || "",
        importe: Math.round(cant * precio * 100) / 100,
        surtido: Number(l.surtido), item_id: it ? String(it.Id) : null,
      };
    })
    .sort((a: any, b: any) => (lugar(a.categoria) - lugar(b.categoria)) ||
                              String(a.producto).localeCompare(String(b.producto), "es", { sensitivity: "base" }));
  const total = Math.round(lineas.reduce((s: number, l: any) => s + l.importe, 0) * 100) / 100;

  // Ruta y vendedor van en los campos propios del invoice, como ya los usa Manuel.
  // Solo los campos que vinieron de QuickBooks (campo_id = su DefinitionId).
  // Las rutas que Manuel dio a mano (campo_id 'manual') son la lista de la
  // app, no un campo de QuickBooks.
  const defs = await base("gd_qb_valores?select=campo_id,campo,rol&rol=in.(ruta,vendedor)&campo_id=neq.manual&limit=1000") ?? [];
  const campoDe = (rol: string) => defs.find((x: Record<string, any>) => x.rol === rol);
  const extras: Record<string, unknown>[] = [];
  for (const [rol, valor] of [["ruta", ped.ruta], ["vendedor", ped.vendedor]] as [string, string | null][]) {
    const c = campoDe(rol);
    // En QuickBooks la ruta se escribe sin la palabra (Colorado, Provo...): la
    // app dice "Ruta Colorado" y aqui se le quita "Ruta " para que cuadre.
    // Sin vendedor (o sin ruta) no se manda nada: antes salia "Sales Rep: null".
    if (valor == null || String(valor).trim() === "") continue;
    const texto = rol === "ruta" ? String(valor).replace(/^ruta\s+/i, "") : String(valor);
    if (c && texto) extras.push({ DefinitionId: String(c.campo_id), Name: c.campo, Type: "StringType", StringValue: texto.slice(0, 31) });
  }
  const sinItem = lineas.filter((l: any) => !l.item_id).map((l: any) => l.producto);
  const sinSurtir = lineas.filter((l: any) => l.surtido < l.cantidad).map((l: any) => l.producto);

  const problemas: string[] = [];
  if (ped.qb_invoice_id) problemas.push(`Este pedido ya tiene el invoice #${ped.qb_invoice_num ?? ped.qb_invoice_id} en QuickBooks.`);
  if (!["preparado", "en_camino", "entregado", "pagado"].includes(ped.estado)) {
    problemas.push("Primero hay que terminar el picking en Bodega.");
  }
  if (!cliente) problemas.push(`No encontre a "${nombreTienda}" como cliente en QuickBooks (tiene que llamarse igual).`);
  if (sinItem.length) problemas.push(`No encontre en QuickBooks: ${sinItem.join(", ")}.`);
  if (sinSurtir.length) problemas.push(`Faltan por surtir: ${sinSurtir.join(", ")}.`);
  if (!lineas.length) problemas.push("El pedido no tiene productos.");

  return {
    ped, lineas, total, problemas,
    resumen: {
      folio: ped.folio,
      tienda: nombreTienda,
      cliente_qb: cliente ? limpia(cliente.DisplayName) : null,
      productos: lineas.length,
      piezas: lineas.reduce((s: number, l: any) => s + l.cantidad, 0),
      total,
      es_prueba: !!ped.es_prueba,
      ruta: ped.ruta ?? null,
      vendedor: ped.vendedor ?? null,
      campos_en_invoice: extras.map((x) => `${x.Name}: ${x.StringValue}`),
      problemas,
    },
    clienteId: cliente ? String(cliente.Id) : null,
    extras,
  };
}

// QuickBooks de Manuel usa numeros propios de invoice (8850...): si no se
// manda DocNumber, el invoice queda SIN numero. Se toma el mas alto de los
// ultimos y se le suma uno. (Paso con el primer invoice, 26/oct/2026.)
// 13/nov/2026: los Credit Memo y Sales Receipt comparten la misma serie de
// numeros que los invoices. Un Credit Memo tomo el 9099 y el invoice del
// folio 85 choco ("Duplicate Document Number"). Ahora se mira lo mas alto de
// los tres tipos, y si aun asi choca se prueba con el siguiente.
async function siguienteNumero(token: string, realm: string) {
  let max = 0;
  for (const tipo of ["Invoice", "CreditMemo", "SalesReceipt"]) {
    const q = `select DocNumber from ${tipo} orderby MetaData.CreateTime desc maxresults 200`;
    const r = await fetch(`${API_BASE}/v3/company/${realm}/query?query=${encodeURIComponent(q)}&minorversion=75`,
      { headers: { Authorization: `Bearer ${token}`, Accept: "application/json" } });
    const t = await r.text();
    if (!r.ok) {
      if (tipo === "Invoice") throw new Error(`QuickBooks respondio ${r.status} al pedir los numeros de invoice: ${t.slice(0, 300)}`);
      continue;
    }
    for (const doc of JSON.parse(t)?.QueryResponse?.[tipo] ?? []) {
      const n = Number(String(doc.DocNumber ?? "").trim());
      if (Number.isInteger(n) && n > max && n < 10_000_000) max = n;
    }
  }
  return max ? String(max + 1) : null;
}

async function creaInvoice(token: string, realm: string, plan: Awaited<ReturnType<typeof planInvoice>>) {
  const hoy = new Date().toLocaleDateString("en-CA", { timeZone: "America/Denver" });
  let numero = await siguienteNumero(token, realm);
  for (let intento = 0; ; intento++) {
  const cuerpo = {
    CustomerRef: { value: plan.clienteId },
    TxnDate: hoy,
    ...(numero ? { DocNumber: numero } : {}),
    ...(plan.extras.length ? { CustomField: plan.extras } : {}),
    PrivateNote: `App General Distribution · folio ${plan.ped.folio}` +
                 (plan.ped.picking_por ? ` · surtio ${plan.ped.picking_por}` : ""),
    Line: plan.lineas.map((l: any) => ({
      DetailType: "SalesItemLineDetail",
      Amount: l.importe,
      Description: l.producto,
      SalesItemLineDetail: { ItemRef: { value: l.item_id }, Qty: l.cantidad, UnitPrice: l.precio },
    })),
  };
  const r = await fetch(`${API_BASE}/v3/company/${realm}/invoice?minorversion=75&include=enhancedAllCustomFields`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, Accept: "application/json", "Content-Type": "application/json" },
    body: JSON.stringify(cuerpo),
  });
  const t = await r.text();
  if (!r.ok && numero && intento < 10 && /Duplicate Document Number|"code":"6140"/.test(t)) {
    numero = String(Number(numero) + 1);
    continue;
  }
  if (!r.ok) throw new Error(`QuickBooks no acepto el invoice (${r.status}): ${t.slice(0, 400)}`);
  return JSON.parse(t)?.Invoice;
  }
}

// ---------- ENTREGAS (Manuel, 30/dic/2026) ----------
// El que reparte marca en la tienda lo que no se quedo y el credito; la oficina
// aprueba, y AQUI se corrige la factura. Nunca se da por bueno el "guardado":
// se compara lo que QuickBooks devolvio contra lo que tenia que quedar.
async function qb(token: string, realm: string, ruta: string, cuerpo?: unknown) {
  const r = await fetch(`${API_BASE}/v3/company/${realm}/${ruta}${ruta.includes("?") ? "&" : "?"}minorversion=75`, {
    method: cuerpo ? "POST" : "GET",
    headers: { Authorization: `Bearer ${token}`, Accept: "application/json", "Content-Type": "application/json" },
    ...(cuerpo ? { body: JSON.stringify(cuerpo) } : {}),
  });
  const t = await r.text();
  if (!r.ok) throw new Error(`QuickBooks respondio ${r.status}: ${t.slice(0, 300)}`);
  return JSON.parse(t);
}
const c2 = (n: unknown) => Math.round((Number(n) + 1e-9) * 100) / 100;
const traeFactura = async (token: string, realm: string, id: string) =>
  (await qb(token, realm, `invoice/${encodeURIComponent(id)}?include=enhancedAllCustomFields`)).Invoice as Record<string, any>;
const renglones = (inv: Record<string, any>) => (inv.Line ?? []).filter((l: any) => l.DetailType === "SalesItemLineDetail");

function paraEntregar(inv: Record<string, any>) {
  const lineas = renglones(inv).map((l: any) => ({
    id: String(l.Id),
    // Hay renglones cuya descripcion es solo el codigo de barras: ahi va el nombre.
    producto: limpia((/^\s*\d{6,14}\s*$/.test(l.Description ?? "") ? l.SalesItemLineDetail?.ItemRef?.name : "") || l.Description || l.SalesItemLineDetail?.ItemRef?.name || "Producto").slice(0, 160),
    cantidad: Number(l.SalesItemLineDetail?.Qty ?? 1),
    precio: Number(l.SalesItemLineDetail?.UnitPrice ?? l.Amount),
    importe: c2(l.Amount),
  }));
  const suma = c2(lineas.reduce((s: number, l: any) => s + l.importe, 0));
  let problema = "";
  if (c2(inv.Balance) !== c2(inv.TotalAmt)) problema = "Ya tiene un pago o credito aplicado.";
  else if (!lineas.length) problema = "No tiene productos.";
  else if (suma !== c2(inv.TotalAmt)) problema = "Trae descuento, impuesto o envio: ajustala en la oficina.";
  return { lineas, problema };
}

const NOMBRE_MOTIVO: Record<string, string> = { no_quiso: "no lo quiso", danado: "danado", no_llego: "no llego", caducado: "caducado", roto: "roto", otro: "otro" };
const ARTICULO_CREDITO: Record<string, string> = {
  dulces: "Dulces Sueltos de Credit Memo", bebidas: "Bebidas Sueltas Credit Memo", snacks: "Sabrita Credit Memo", otros: "Sales",
};

async function aplicaEntrega(token: string, realm: string, e: Record<string, any>) {
  const f = e.gd_entrega_facturas;
  const marca = `Entrega ${e.id}`;
  const meta = c2(Number(e.original) - Number(e.devuelto) - Number(e.rebaja ?? 0));
  const precios = (e.gd_entrega_precios ?? []) as Record<string, any>[];
  let inv = await traeFactura(token, realm, f.qb_id);

  // 1. la factura: bajar lo que no se quedo y los precios que se cambiaron
  if ((Number(e.devuelto) > 0 || precios.length) && !e.qb_factura_ok) {
    if (c2(inv.TotalAmt) !== meta) {
      if (c2(inv.TotalAmt) !== c2(e.original)) {
        throw new Error(`La factura ${f.numero} ya no esta como cuando se entrego: ahora dice $${c2(inv.TotalAmt).toFixed(2)} y era de $${c2(e.original).toFixed(2)}. Revisala en QuickBooks.`);
      }
      const quita = new Map<string, number>();
      for (const c of e.gd_entrega_cambios) quita.set(c.linea, (quita.get(c.linea) ?? 0) + Number(c.cantidad));
      const nuevo = new Map<string, number>(precios.map((x) => [String(x.linea), Number(x.nuevo)]));
      const tocados = new Set([...quita.keys(), ...nuevo.keys()]);
      const era = new Map<string, any>((f.lineas ?? []).map((l: any) => [String(l.id), l]));
      const nuevas: any[] = [];
      let vistos = 0;
      for (const l of (inv.Line ?? []) as any[]) {
        if (l.DetailType === "SubTotalLineDetail") continue;
        if (!tocados.has(String(l.Id))) { nuevas.push(l); continue; }
        const q = quita.get(String(l.Id)) ?? 0;
        const o = era.get(String(l.Id));
        const cant = Number(l.SalesItemLineDetail?.Qty ?? 1);
        if (!o || cant !== Number(o.cantidad) || c2(l.Amount) !== c2(o.importe)) {
          throw new Error(`En la factura ${f.numero} cambiaron renglones despues de asignarla. Revisala en QuickBooks.`);
        }
        vistos++;
        const queda = cant - q;
        const precio = nuevo.get(String(l.Id)) ?? Number(o.precio);
        if (queda > 0) nuevas.push({ ...l, Amount: c2(queda * precio), SalesItemLineDetail: { ...l.SalesItemLineDetail, Qty: queda, UnitPrice: precio } });
      }
      if (vistos !== tocados.size) throw new Error(`En la factura ${f.numero} ya no estan todos los renglones. Revisala en QuickBooks.`);
      if (!nuevas.some((l) => l.DetailType === "SalesItemLineDetail")) {
        // QuickBooks no acepta una factura vacia: se queda un renglon en cero.
        const l = renglones(inv)[0];
        nuevas.push({ ...l, Amount: 0, SalesItemLineDetail: { ...l.SalesItemLineDetail, Qty: 0 } });
      }
      const detalle = [...e.gd_entrega_cambios.map((c: any) => `-${c.cantidad} ${c.producto} (${NOMBRE_MOTIVO[c.motivo]})`),
        ...precios.map((x) => `${x.producto}: precio de $${Number(x.antes)} a $${Number(x.nuevo)}`)].join("; ");
      const nota = `${inv.PrivateNote ? inv.PrivateNote + "\n" : ""}${marca}: era de $${c2(e.original).toFixed(2)}. ${detalle}`.slice(0, 3900);
      await qb(token, realm, "invoice?include=enhancedAllCustomFields", { ...inv, Line: nuevas, PrivateNote: nota });
      inv = await traeFactura(token, realm, f.qb_id);
      if (c2(inv.TotalAmt) !== meta) throw new Error(`QuickBooks dejo la factura ${f.numero} en $${c2(inv.TotalAmt).toFixed(2)} y debia quedar en $${meta.toFixed(2)}. Revisala.`);
    }
    await base(`gd_entregas?id=eq.${e.id}`, { method: "PATCH", body: JSON.stringify({ qb_factura_ok: true }) });
  }

  // 2. el credito: aparte, y aplicado a ESTA factura (QuickBooks solo lo
  //    aplica a la mas vieja del cliente; ver memoria quickbooks-cobros-cheques)
  let credito: Record<string, any> | null = null;
  if (Number(e.credito) > 0) {
    const cliente = String(f.cliente_qb).replace(/[^0-9]/g, "");
    const deCliente = async (tipo: string) =>
      ((await qb(token, realm, `query?query=${encodeURIComponent(`select * from ${tipo} where CustomerRef = '${cliente}' orderby MetaData.CreateTime desc maxresults 100`)}`))
        .QueryResponse?.[tipo] ?? []) as Record<string, any>[];
    // Si se corto a la mitad, el credito ya puede estar hecho: se busca antes de hacer otro.
    credito = (await deCliente("CreditMemo")).find((x) => String(x.PrivateNote ?? "").includes(marca)) ?? null;
    if (!credito) {
      const articulos = await traeArticulos(token, realm);
      const lineas = e.gd_entrega_creditos.map((c: any) => {
        const n = norm(ARTICULO_CREDITO[c.tipo]);
        const it = articulos.find((a) => a.Type !== "Category" && norm(limpia(a.Name)) === n);
        if (!it) throw new Error(`No encontre en QuickBooks el articulo "${ARTICULO_CREDITO[c.tipo]}" para hacer el credito.`);
        if (it.Type === "Inventory") throw new Error(`"${it.Name}" mueve inventario; el credito no se hizo.`);
        return { DetailType: "SalesItemLineDetail", Amount: c2(c.cantidad), Description: `${NOMBRE_MOTIVO[c.motivo]}${c.detalle ? ": " + c.detalle : ""}`,
                 SalesItemLineDetail: { ItemRef: { value: String(it.Id) }, Qty: 1, UnitPrice: c2(c.cantidad) } };
      });
      let numero = await siguienteNumero(token, realm);
      for (let i = 0; !credito; i++) {
        try {
          credito = (await qb(token, realm, "creditmemo", {
            CustomerRef: { value: cliente }, ...(numero ? { DocNumber: numero } : {}), Line: lineas,
            TxnDate: new Date().toLocaleDateString("en-CA", { timeZone: "America/Denver" }),
            PrivateNote: `${marca} · credito de la factura ${f.numero}`,
          })).CreditMemo;
        } catch (err) {
          if (!numero || i >= 10 || !/Duplicate Document Number|"code":"6140"/.test(String(err))) throw err;
          numero = String(Number(numero) + 1);
        }
      }
    }
    await base(`gd_entregas?id=eq.${e.id}`, { method: "PATCH", body: JSON.stringify({ qb_credito_id: String(credito!.Id), qb_credito_num: credito!.DocNumber ?? null }) });

    const ligas = (p: Record<string, any>) => (p.Line ?? []).flatMap((l: any) => (l.LinkedTxn ?? []).map((t: any) => ({ tipo: t.TxnType, id: String(t.TxnId), monto: c2(l.Amount) })));
    const conCredito = async () => (await deCliente("Payment")).filter((p) => ligas(p).some((t: any) => t.tipo === "CreditMemo" && t.id === String(credito!.Id)));
    const bien = (ps: Record<string, any>[]) => ps.some((p) => ligas(p).some((t: any) => t.tipo === "Invoice" && t.id === String(f.qb_id) && t.monto === c2(e.credito)));
    const Line = [
      { Amount: c2(e.credito), LinkedTxn: [{ TxnId: String(f.qb_id), TxnType: "Invoice" }] },
      { Amount: c2(e.credito), LinkedTxn: [{ TxnId: String(credito!.Id), TxnType: "CreditMemo" }] },
    ];
    let pagos = await conCredito();
    if (!bien(pagos)) {
      if (!pagos.length) {
        await qb(token, realm, "payment", { CustomerRef: { value: cliente }, TotalAmt: 0, Line, PrivateNote: marca });
      } else if (pagos.length === 1 && c2(pagos[0].TotalAmt) === 0 && ligas(pagos[0]).filter((t: any) => t.tipo === "CreditMemo").length === 1) {
        // El que hizo QuickBooks solo, con NUESTRO credito y sin dinero: se le cambia la factura.
        await qb(token, realm, "payment", { ...pagos[0], Line });
      } else {
        throw new Error(`El credito ${credito!.DocNumber ?? ""} se hizo, pero QuickBooks lo repartio en otras facturas. Pasalo a mano a la ${f.numero}.`);
      }
      pagos = await conCredito();
      if (!bien(pagos)) throw new Error(`El credito ${credito!.DocNumber ?? ""} se hizo, pero no quedo en la factura ${f.numero}. Pasalo a mano.`);
    }
  }
  inv = await traeFactura(token, realm, f.qb_id);
  // Puede ser menos si la oficina ya registro el pago; nunca mas.
  if (c2(inv.Balance) > c2(e.a_pagar)) throw new Error(`La factura ${f.numero} quedo debiendo $${c2(inv.Balance).toFixed(2)} y debia ser $${c2(e.a_pagar).toFixed(2)}. Revisala.`);
  return { total: c2(inv.TotalAmt), saldo: c2(inv.Balance), credito: credito?.DocNumber ?? null };
}

// ---------- el deposito de Ariel: los pagos y su Bank Deposit (31/dic/2026) ----------
// Todo se revisa ANTES de escribir lo primero. Si se corta a la mitad, al
// repetir se busca lo ya hecho por su marca: nunca se registra dos veces.
const BANCO_DEPOSITO = "1699"; // Alpine Bank General (1699)
const METODO: Record<string, string[]> = { efectivo: ["cash", "efectivo"], cheque: ["check", "cheque"], money_order: ["money order"] };
const dinero = (n: unknown) => `$${c2(n).toFixed(2)}`;
const masDias = (f: string, d: number) => new Date(Date.parse(f + "T12:00:00Z") + d * 86400000).toISOString().slice(0, 10);

async function aplicaDeposito(token: string, realm: string, d: Record<string, any>) {
  const marca = `Deposito ${d.id}`;
  const pagos = ((d.gd_entrega_pagos ?? []) as Record<string, any>[]).filter((p) => !p.anulado);
  const suma = c2(pagos.reduce((s, p) => s + Number(p.cantidad), 0));
  if (!pagos.length) throw new Error("Ese deposito no tiene pagos.");
  if (suma !== c2(d.cantidad)) throw new Error(`No cuadra: los pagos suman ${dinero(suma)} y el recibo dice ${dinero(d.cantidad)}.`);
  const fac = (p: Record<string, any>) => p.gd_entregas.gd_entrega_facturas;
  const faltan = [...new Set(pagos.filter((p) => p.gd_entregas.estado !== "aprobada" || !["nada", "lista"].includes(p.gd_entregas.qb_estado)).map((p) => fac(p).numero))];
  if (faltan.length) throw new Error(`Primero aprueba estas entregas en "Por revisar": ${faltan.join(", ")}.`);

  const pide = async (tipo: string, donde = "", max = 1000) =>
    ((await qb(token, realm, `query?query=${encodeURIComponent(`select * from ${tipo}${donde} maxresults ${max}`)}`)).QueryResponse?.[tipo] ?? []) as Record<string, any>[];
  const cuentas = await pide("Account");
  const sinDep = cuentas.filter((a) => a.AccountSubType === "UndepositedFunds");
  const banco = cuentas.filter((a) => a.AccountType === "Bank" && String(a.Name).includes(BANCO_DEPOSITO));
  if (sinDep.length !== 1) throw new Error("No encontre la cuenta Undeposited Funds en QuickBooks.");
  if (banco.length !== 1) throw new Error(`No encontre la cuenta del banco ${BANCO_DEPOSITO} en QuickBooks.`);

  const fecha = String(d.fecha).slice(0, 10);
  const deps = (await pide("Deposit", ` where TxnDate >= '${masDias(fecha, -4)}' and TxnDate <= '${masDias(fecha, 10)}'`)).filter((x) => String(x.DepositToAccountRef?.value) === String(banco[0].Id));
  let dep = deps.find((x) => String(x.PrivateNote ?? "").includes(marca)) ?? null;
  const gemelo = deps.find((x) => !/Deposito [0-9a-f-]{36}/i.test(String(x.PrivateNote ?? "")) && c2(x.TotalAmt) === suma);
  if (!dep && gemelo) throw new Error(`En QuickBooks ya hay un deposito de ${dinero(suma)} del ${gemelo.TxnDate}. Si es este mismo, marcalo como registrado a mano.`);

  if (!dep) {
    // 1. revisar todos los pagos sin escribir nada
    const deCliente = new Map<string, Record<string, any>[]>();
    const debe = new Map<string, number>();
    const plan: { p: Record<string, any>; hecho: Record<string, any> | null }[] = [];
    for (const p of pagos) {
      const f = fac(p), cliente = String(f.cliente_qb).replace(/[^0-9]/g, "");
      if (!deCliente.has(cliente)) deCliente.set(cliente, await pide("Payment", ` where CustomerRef = '${cliente}' orderby MetaData.CreateTime desc`, 200));
      const hecho = deCliente.get(cliente)!.find((x) => String(x.PrivateNote ?? "").includes(`Pago ${p.id}`)) ?? null;
      if (hecho && c2(hecho.TotalAmt) !== c2(p.cantidad)) throw new Error(`El pago de la factura ${f.numero} se cambio en QuickBooks. Revisalo.`);
      if (!hecho) {
        if (p.en_qb_el) throw new Error(`El pago de la factura ${f.numero} ya se habia registrado a mano. Termina este deposito a mano.`);
        if (!debe.has(f.qb_id)) debe.set(f.qb_id, c2((await traeFactura(token, realm, f.qb_id)).Balance));
        const queda = c2(debe.get(f.qb_id)! - Number(p.cantidad));
        if (queda < 0) throw new Error(`La factura ${f.numero} debe ${dinero(debe.get(f.qb_id))} en QuickBooks y este pago es de ${dinero(p.cantidad)}. Quiza ya lo registraron a mano.`);
        debe.set(f.qb_id, queda);
      }
      plan.push({ p, hecho });
    }
    // 2. los pagos, cada uno a SU factura
    const metodos = await pide("PaymentMethod");
    const lineas: Record<string, any>[] = [];
    for (const { p, hecho } of plan) {
      const f = fac(p);
      let x = hecho;
      if (!x) {
        const antes = c2((await traeFactura(token, realm, f.qb_id)).Balance);
        const m = metodos.find((y) => METODO[p.forma].includes(norm(limpia(y.Name))));
        const dia = new Date(p.creado).toLocaleDateString("en-CA", { timeZone: "America/Denver" });
        x = (await qb(token, realm, "payment", {
          CustomerRef: { value: String(f.cliente_qb) }, TotalAmt: c2(p.cantidad), TxnDate: dia < fecha ? dia : fecha,
          ...(m ? { PaymentMethodRef: { value: String(m.Id) } } : {}), ...(p.referencia ? { PaymentRefNum: String(p.referencia).slice(0, 21) } : {}),
          DepositToAccountRef: { value: String(sinDep[0].Id) },
          Line: [{ Amount: c2(p.cantidad), LinkedTxn: [{ TxnId: String(f.qb_id), TxnType: "Invoice" }] }],
          PrivateNote: `Invoice ${f.numero} · Pago ${p.id}`,
        })).Payment as Record<string, any>;
        await base(`gd_entrega_pagos?id=eq.${p.id}`, { method: "PATCH", body: JSON.stringify({ qb_pago_id: String(x!.Id) }) });
        const saldo = c2((await traeFactura(token, realm, f.qb_id)).Balance);
        if (saldo !== c2(antes - Number(p.cantidad))) throw new Error(`El pago de la factura ${f.numero} se registro, pero la factura quedo debiendo ${dinero(saldo)} y debia ser ${dinero(antes - Number(p.cantidad))}. Revisala.`);
      }
      await base(`gd_entrega_pagos?id=eq.${p.id}`, { method: "PATCH", body: JSON.stringify({ qb_pago_id: String(x!.Id), en_qb_el: p.en_qb_el ?? new Date().toISOString() }) });
      lineas.push({ Amount: c2(p.cantidad), Description: `Invoice ${f.numero}`, LinkedTxn: [{ TxnId: String(x!.Id), TxnType: "Payment", TxnLineId: "0" }] });
    }
    // 3. el Bank Deposit
    dep = (await qb(token, realm, "deposit", { DepositToAccountRef: { value: String(banco[0].Id) }, TxnDate: fecha, PrivateNote: marca, Line: lineas })).Deposit as Record<string, any>;
  }
  await base(`gd_entrega_depositos?id=eq.${d.id}`, { method: "PATCH", body: JSON.stringify({ qb_deposito_id: String(dep!.Id) }) });
  dep = (await qb(token, realm, `deposit/${encodeURIComponent(String(dep!.Id))}`)).Deposit as Record<string, any>;
  if (c2(dep!.TotalAmt) !== suma) throw new Error(`El Bank Deposit quedo en ${dinero(dep!.TotalAmt)} y debia ser ${dinero(suma)}. Revisalo en QuickBooks.`);
  return { total: suma, pagos: pagos.length, cuenta: String(banco[0].Name), fecha };
}

// ---------- las funciones de la base, con la sesion de quien llamo ----------
// A proposito se usa SU sesion y no la llave de servicio: asi la revision
// de "solo el dueno" vive en un solo lugar, dentro de gd_qb_aplicar.
async function rpc(auth: string, fn: string, cuerpo: unknown) {
  const r = await fetch(`${SB_URL}/rest/v1/rpc/${fn}`, {
    method: "POST",
    headers: { apikey: SB_SERV, Authorization: auth, "Content-Type": "application/json" },
    body: JSON.stringify(cuerpo),
  });
  const t = await r.text();
  if (!r.ok) throw new Error(`${fn} respondio ${r.status}: ${t.slice(0, 300)}`);
  return t ? JSON.parse(t) : null;
}

// =====================================================================
Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });

  const url = new URL(req.url);

  // ---------- 1. el regreso de Intuit (es el navegador, sin sesion) ----------
  if (req.method === "GET" && (url.searchParams.has("code") || url.searchParams.has("error"))) {
    const err = url.searchParams.get("error");
    if (err) {
      return pagina("No se conecto", `<p>Intuit contesto: <b>${err}</b></p>
        <p>Puedes cerrar esta pestaña e intentar de nuevo desde el panel.</p>`, false);
    }
    try {
      const estado = url.searchParams.get("state") ?? "";
      const code   = url.searchParams.get("code") ?? "";
      const realm  = url.searchParams.get("realmId") ?? "";
      if (!realm) throw new Error("Intuit no dijo de que empresa se trata.");

      const fila = await base(
        `gd_qb_oauth_estado?select=*&estado=eq.${encodeURIComponent(estado)}&usado=eq.false`,
      );
      if (!fila?.length) throw new Error("Esta liga ya se uso o ya vencio. Pide una nueva desde el panel.");
      const edad = Date.now() - new Date(fila[0].creado).getTime();
      if (edad > 20 * 60 * 1000) throw new Error("La liga vencio (dura 20 minutos). Pide una nueva desde el panel.");

      const d = await pideTokens(
        `grant_type=authorization_code&code=${encodeURIComponent(code)}` +
        `&redirect_uri=${encodeURIComponent(REGRESO)}`,
      );

      await base("gd_qb_conexion", {
        method: "POST",
        headers: { Prefer: "resolution=merge-duplicates" },
        body: JSON.stringify({
          id: 1,
          realm_id: realm,
          refresh_token: d.refresh_token,
          access_token: d.access_token,
          access_vence: new Date(Date.now() + (d.expires_in ?? 3600) * 1000).toISOString(),
          entorno: ENTORNO,
          conectado_por: fila[0].usuario,
          conectado_el: new Date().toISOString(),
          ultimo_refresh: new Date().toISOString(),
          ultimo_error: null,
        }),
      });
      await base(`gd_qb_oauth_estado?estado=eq.${encodeURIComponent(estado)}`, {
        method: "PATCH",
        body: JSON.stringify({ usado: true }),
      });

      return pagina("Ya quedo conectado", `
        <p>QuickBooks y la aplicacion ya se hablan.</p>
        <p><b>Cierra esta pestaña y vuelve al panel.</b> Ahi aprieta
        <i>Revisar sin cambiar nada</i> y te dira que va a pasar.</p>
        <p style="font-size:13px;color:#6b7280;margin-top:14px">Esta conexion
        <b>solo lee</b> de QuickBooks. Puedes cortarla cuando quieras desde el panel.</p>`);
    } catch (e) {
      return pagina("No se conecto", `<p>${String(e.message ?? e)}</p>`, false);
    }
  }

  if (req.method !== "POST") {
    return pagina("Funcion de QuickBooks",
      `<p>Esta direccion la usa el panel. No hay nada que ver aqui.</p>`);
  }

  // ---------- 2. todo lo demas: lo pide el panel, con sesion de dueno ----------
  let usuario: string;
  let quien: Awaited<ReturnType<typeof quienLlama>>;
  try {
    quien = await quienLlama(req);
    usuario = quien.id;
  } catch (e) {
    const [cod, msg] = String(e.message ?? e).split("|");
    return json({ ok: false, error: msg ?? cod }, Number(cod) || 400);
  }

  let cuerpo: Record<string, unknown> = {};
  try { cuerpo = await req.json(); } catch { /* sin cuerpo */ }
  const accion = String(cuerpo.accion ?? "estado");
  if (!quien.oficina && accion !== "factura_carro") {
    return json({ ok: false, error: "Solo el dueno o la oficina pueden usar QuickBooks." }, 403);
  }

  try {
    // --- esta todo puesto? Lo contesta el proceso, no el panel de Supabase ---
    if (accion === "estado") {
      const c = await conexion();
      return json({
        ok: true,
        secretos_puestos: !faltanSecretos(),
        entorno: ENTORNO,
        regreso: REGRESO,
        conectado: !!c,
        empresa: c?.realm_id ?? null,
        conectado_el: c?.conectado_el ?? null,
        ultimo_refresh: c?.ultimo_refresh ?? null,
        ultimo_error: c?.ultimo_error ?? null,
        aviso: faltanSecretos()
          ? "Faltan los secretos QB_CLIENT_ID y QB_CLIENT_SECRET en Supabase. Sin ellos no se puede conectar."
          : null,
      });
    }

    if (accion === "autorizar") {
      if (faltanSecretos()) {
        return json({
          ok: false,
          productos: 0,
          error: "Faltan los secretos QB_CLIENT_ID y QB_CLIENT_SECRET en Supabase.",
        }, 400);
      }
      const estado = crypto.randomUUID();
      await base("gd_qb_oauth_estado", {
        method: "POST",
        body: JSON.stringify({ estado, usuario }),
      });
      const u = new URL(INTUIT_AUTORIZA);
      u.searchParams.set("client_id", CLIENTE);
      u.searchParams.set("response_type", "code");
      u.searchParams.set("scope", "com.intuit.quickbooks.accounting");
      u.searchParams.set("redirect_uri", REGRESO);
      u.searchParams.set("state", estado);
      return json({ ok: true, url: u.toString() });
    }

    if (accion === "desconectar") {
      const c = await conexion();
      if (c && !faltanSecretos()) {
        // Se le avisa a Intuit, no nada mas se borra de aqui.
        try {
          await fetch(INTUIT_REVOCA, {
            method: "POST",
            headers: { Authorization: basica(), "Content-Type": "application/json" },
            body: JSON.stringify({ token: c.refresh_token }),
          });
        } catch { /* si Intuit no contesta, igual se corta de este lado */ }
      }
      await base("gd_qb_conexion?id=eq.1", { method: "DELETE" });
      return json({ ok: true, conectado: false });
    }

    if (accion === "refrescar") {
      if (faltanSecretos()) {
        return json({
          ok: false,
          productos: 0,
          error: "Faltan los secretos QB_CLIENT_ID y QB_CLIENT_SECRET en Supabase.",
        }, 400);
      }
      const deVerdad = cuerpo.de_verdad === true;
      const empezo = new Date().toISOString();
      const auth = req.headers.get("Authorization")!;

      // --- FRENO 1: la empresa de pruebas de Intuit NUNCA aplica de verdad ---
      // Con llaves de Development se conecta una empresa inventada con unos
      // pocos productos de muestra. Aplicar eso apagaria el catalogo real.
      if (deVerdad && ENTORNO === "sandbox") {
        return json({
          ok: false,
          productos: 0,
          error: "Estas conectado a la empresa de PRUEBAS de Intuit (QB_ENTORNO=sandbox). " +
                 "Aqui solo se puede revisar, nunca aplicar: aplicar los productos de prueba " +
                 "apagaria el catalogo de verdad. Cuando tengas las llaves de Production, " +
                 "quita el secreto QB_ENTORNO y vuelve a conectar.",
        }, 400);
      }

      let acceso;
      try {
        acceso = await accesoFresco();
      } catch (e) {
        await base("gd_qb_conexion?id=eq.1", {
          method: "PATCH",
          body: JSON.stringify({ ultimo_error: String(e.message ?? e).slice(0, 400) }),
        }).catch(() => {});
        throw e;
      }

      const articulos = await traeArticulos(acceso.token, acceso.realm);
      const { lineas, cuenta, porTipo, servicios } = arma(articulos);

      if (!lineas.length) {
        return json({
          ok: false,
          productos: 0,
          error: "QuickBooks contesto bien pero no mando ningun producto. No se toco nada.",
        }, 400);
      }

      for (let i = 0; i < lineas.length; i += TANDA) {
        await rpc(auth, "gd_qb_cargar", {
          p_lineas: lineas.slice(i, i + TANDA).join("\n"),
          p_primera: i === 0,
        });
      }
      // --- FRENO 2: si se apagaria casi todo, algo esta mal conectado ---
      // El caso real que esto ataja: quedarse con las llaves de prueba, o
      // autorizar una empresa de QuickBooks que no es la suya. Entonces
      // llegan poquitos productos y "lo que no vino" es casi el catalogo.
      // Se mide SIEMPRE con un ensayo antes de aplicar.
      const ensayo = await rpc(auth, "gd_qb_aplicar", { p_de_verdad: false });
      if (deVerdad && cuerpo.forzar !== true) {
        const tocados = Number(ensayo?.actualizados ?? 0) + Number(ensayo?.se_apagan ?? 0);
        const apagar  = Number(ensayo?.se_apagan ?? 0);
        if (tocados > 0 && apagar / tocados > 0.8) {
          return json({
            ok: false,
            productos: lineas.length,
            resumen: ensayo,
            error: `Me freno: se apagarian ${apagar} de ${tocados} productos ` +
                   `(mas del 80%). QuickBooks solo mando ${lineas.length}. ` +
                   `Eso casi siempre significa que quedaron puestas las llaves de prueba, ` +
                   `o que se autorizo una empresa de QuickBooks que no es la tuya. ` +
                   `Revisa la empresa en el panel antes de seguir.`,
          }, 400);
        }
      }

      const resumen = deVerdad
        ? await rpc(auth, "gd_qb_aplicar", { p_de_verdad: true })
        : ensayo;
      // Para el carro: lo facturado antes de esta hora ya viene descontado.
      if (deVerdad) {
        await base("gd_qb_conexion?id=eq.1", {
          method: "PATCH", body: JSON.stringify({ ultimo_catalogo: empezo }),
        }).catch(() => {});
      }

      return json({
        ok: true,
        de_verdad: deVerdad,
        articulos_de_intuit: articulos.length,
        productos: lineas.length,
        cuenta,
        por_tipo: porTipo,
        servicios,
        resumen,
      });
    }

    // --- las fotos: primero el ensayo, despues de a poquito ---
    if (accion === "fotos") {
      if (faltanSecretos()) {
        return json({ ok: false, error: "Faltan los secretos QB_CLIENT_ID y QB_CLIENT_SECRET en Supabase." }, 400);
      }
      const deVerdad = cuerpo.de_verdad === true;
      const acceso = await accesoFresco();
      const plan = await planFotos(acceso.token, acceso.realm);
      if (!deVerdad) return json({ ok: true, de_verdad: false, resumen: plan.resumen });

      // Las que ya fallaron en esta misma corrida se saltan, para no ciclarse.
      const saltar = new Set(Array.isArray(cuerpo.saltar) ? (cuerpo.saltar as unknown[]).map(String) : []);
      const cola = plan.pendientes.filter((x) => !saltar.has(String(x.prod.id)));
      const lote = cola.slice(0, LOTE_FOTOS);
      let hechas = 0;
      const fallas: { id: string; nombre: string; error: string }[] = [];
      for (const x of lote) {
        try {
          await ponFoto(acceso.token, acceso.realm, x);
          hechas++;
        } catch (e) {
          fallas.push({ id: String(x.prod.id), nombre: x.nombre, error: String(e.message ?? e).slice(0, 200) });
        }
      }
      return json({ ok: true, de_verdad: true, hechas, fallas, quedan: cola.length - lote.length, resumen: plan.resumen });
    }

    // --- los clientes: primero el ensayo, luego de una vez ---
    if (accion === "clientes") {
      if (faltanSecretos()) {
        return json({ ok: false, error: "Faltan los secretos QB_CLIENT_ID y QB_CLIENT_SECRET en Supabase." }, 400);
      }
      const deVerdad = cuerpo.de_verdad === true;
      const acceso = await accesoFresco();
      const plan = await planClientes(acceso.token, acceso.realm);
      if (!deVerdad) return json({ ok: true, de_verdad: false, resumen: plan.resumen });

      // El mismo freno que el catalogo: si se apagaria casi todo, algo esta mal conectado.
      const tocadas = plan.cambian.length + plan.seApagan.length;
      if (tocadas > 0 && plan.seApagan.length / tocadas > 0.8 && cuerpo.forzar !== true) {
        return json({
          ok: false,
          resumen: plan.resumen,
          error: `Me freno: se apagarian ${plan.seApagan.length} tiendas. ` +
                 `QuickBooks solo mando ${plan.resumen.en_quickbooks} clientes. Revisa la empresa conectada.`,
        }, 400);
      }

      for (let i = 0; i < plan.nuevas.length; i += 200) {
        await base("gd_tiendas", { method: "POST", body: JSON.stringify(plan.nuevas.slice(i, i + 200)) });
      }
      for (const c of plan.cambian) {
        await base(`gd_tiendas?id=eq.${c.id}`, { method: "PATCH", body: JSON.stringify(c.campos) });
      }
      for (const t of plan.seApagan) {
        await base(`gd_tiendas?id=eq.${t.id}`, {
          method: "PATCH",
          body: JSON.stringify({ activo: false }),
        });
      }
      return json({ ok: true, de_verdad: true, resumen: plan.resumen });
    }

    // --- ruta y vendedor de los invoices: primero ver, luego guardar la lista ---
    if (accion === "campos") {
      if (faltanSecretos()) {
        return json({ ok: false, error: "Faltan los secretos QB_CLIENT_ID y QB_CLIENT_SECRET en Supabase." }, 400);
      }
      const acceso = await accesoFresco();
      const plan = await planCampos(acceso.token, acceso.realm);
      if (cuerpo.de_verdad !== true) return json({ ok: true, de_verdad: false, resumen: plan });
      const filas: Record<string, unknown>[] = [];
      const ahora = new Date().toISOString();
      for (const c of plan.campos) {
        for (const v of c.valores) {
          filas.push({ campo_id: c.campo_id, campo: c.campo, rol: c.rol, valor: v.valor, veces: v.veces, actualizado: ahora });
        }
      }
      for (let i = 0; i < filas.length; i += 500) {
        await base("gd_qb_valores", {
          method: "POST",
          headers: { Prefer: "resolution=merge-duplicates" },
          body: JSON.stringify(filas.slice(i, i + 500)),
        });
      }
      return json({ ok: true, de_verdad: true, resumen: plan, guardados: filas.length });
    }

    // --- el invoice de un pedido de bodega: primero el ensayo, luego de verdad ---
    if (accion === "invoice" || accion === "factura_carro") {
      if (faltanSecretos()) {
        return json({ ok: false, error: "Faltan los secretos QB_CLIENT_ID y QB_CLIENT_SECRET en Supabase." }, 400);
      }
      const pedidoId = String(cuerpo.pedido ?? "");
      if (!pedidoId) return json({ ok: false, error: "Falta el pedido." }, 400);
      const deVerdad = accion === "factura_carro" || cuerpo.de_verdad === true;
      if (accion === "factura_carro") {
        // Tiene que ser una venta de carro y, si no es oficina, SUYA.
        const v = (await base(`gd_carro_ventas?select=vendedor_id&pedido_id=eq.${encodeURIComponent(pedidoId)}`))?.[0];
        if (!v || (!quien.oficina && v.vendedor_id !== quien.id)) {
          return json({ ok: false, error: "Esa venta no es tuya." }, 403);
        }
        // El telefono pregunta otra vez si se le fue la senal: se le contesta la misma factura.
        const ya = (await base(`gd_pedidos?select=qb_invoice_id,qb_invoice_num,qb_invoice_total&id=eq.${encodeURIComponent(pedidoId)}`))?.[0];
        if (ya?.qb_invoice_num) {
          return json({ ok: true, de_verdad: true, invoice: { id: ya.qb_invoice_id, numero: ya.qb_invoice_num, total: ya.qb_invoice_total } });
        }
      }
      const acceso = await accesoFresco();
      const plan = await planInvoice(acceso.token, acceso.realm, pedidoId);
      if (!deVerdad || plan.problemas.length) {
        return json({ ok: !plan.problemas.length, de_verdad: false, resumen: plan.resumen });
      }
      // Se aparta el pedido ANTES de llamar a Intuit: si alguien aprieta dos
      // veces, la segunda ya no encuentra el pedido libre.
      const apartado = await base(
        `gd_pedidos?id=eq.${encodeURIComponent(pedidoId)}&qb_invoice_id=is.null`,
        { method: "PATCH", headers: { Prefer: "return=representation" },
          body: JSON.stringify({ qb_invoice_id: "creando" }) },
      );
      if (!apartado?.length) return json({ ok: false, error: "Este pedido ya tiene invoice o se esta creando." }, 400);
      let inv;
      try {
        inv = await creaInvoice(acceso.token, acceso.realm, plan);
      } catch (e) {
        await base(`gd_pedidos?id=eq.${encodeURIComponent(pedidoId)}`, {
          method: "PATCH", body: JSON.stringify({ qb_invoice_id: null }),
        }).catch(() => {});
        throw e;
      }
      await base(`gd_pedidos?id=eq.${encodeURIComponent(pedidoId)}`, {
        method: "PATCH",
        body: JSON.stringify({
          qb_invoice_id: String(inv?.Id ?? ""),
          qb_invoice_num: inv?.DocNumber ? String(inv.DocNumber) : null,
          qb_invoice_total: inv?.TotalAmt ?? plan.total,
          qb_invoice_el: new Date().toISOString(),
        }),
      });
      return json({
        ok: true, de_verdad: true, resumen: plan.resumen,
        invoice: { id: inv?.Id, numero: inv?.DocNumber ?? null, total: inv?.TotalAmt ?? plan.total },
      });
    }

    // --- entregas: las facturas que se le pueden dar al que reparte ---
    if (accion === "entrega_lista" || accion === "entrega_asigna") {
      if (faltanSecretos()) return json({ ok: false, error: "Faltan los secretos QB_CLIENT_ID y QB_CLIENT_SECRET en Supabase." }, 400);
      const { token, realm } = await accesoFresco();
      if (accion === "entrega_lista") {
        const dias = Math.min(Math.max(Number(cuerpo.dias) || 7, 1), 60);
        const desde = new Date(Date.now() - dias * 86400000).toLocaleDateString("en-CA", { timeZone: "America/Denver" });
        const d = await qb(token, realm, `query?query=${encodeURIComponent(`select * from Invoice where TxnDate >= '${desde}' orderby TxnDate desc maxresults 500`)}`);
        const ya = new Set(((await base("gd_entrega_facturas?select=qb_id&estado=neq.quitada&order=creado.desc&limit=1000")) ?? []).map((x: any) => String(x.qb_id)));
        const lista = (d.QueryResponse?.Invoice ?? []).filter((i: any) => Number(i.Balance) > 0 && !ya.has(String(i.Id)))
          .map((i: any) => ({ id: String(i.Id), numero: i.DocNumber ?? String(i.Id), cliente: limpia(i.CustomerRef?.name), fecha: i.TxnDate, total: c2(i.TotalAmt), problema: paraEntregar(i).problema }));
        return json({ ok: true, facturas: lista });
      }
      const ids = [...new Set(((cuerpo.facturas as unknown[]) ?? []).map((x) => String(x)))].slice(0, 60);
      const rep = (await base(`gd_perfiles?select=id,entrega,activo&id=eq.${encodeURIComponent(String(cuerpo.delivery ?? ""))}`))?.[0];
      if (!rep?.activo || !rep.entrega) return json({ ok: false, error: "Escoge quien va a repartir." }, 400);
      if (!ids.length || ids.some((x) => !/^\d+$/.test(x))) return json({ ok: false, error: "Escoge las facturas." }, 400);
      const tiendas: any[] = [];
      for (let o = 0; ; o += 1000) {
        const t = (await base(`gd_tiendas?select=id,nombre,qb_id&activo=eq.true&order=id&limit=1000&offset=${o}`)) ?? [];
        tiendas.push(...t); if (t.length < 1000) break;
      }
      const hechas: string[] = [], problemas: string[] = [];
      for (const id of ids) {
        try {
          const inv = await traeFactura(token, realm, id);
          const { lineas, problema } = paraEntregar(inv);
          if (problema) throw new Error(problema);
          const cliente = limpia(inv.CustomerRef?.name), n = norm(cliente);
          const iguales = tiendas.filter((t) => norm(limpia(t.nombre)) === n);
          const tienda = tiendas.find((t) => t.qb_id && String(t.qb_id) === String(inv.CustomerRef?.value)) ?? (iguales.length === 1 ? iguales[0] : null);
          await base("gd_entrega_facturas", { method: "POST", body: JSON.stringify({ qb_id: id, numero: inv.DocNumber ?? id, cliente, cliente_qb: String(inv.CustomerRef?.value),
            tienda_id: tienda?.id ?? null, total: c2(inv.TotalAmt), lineas, delivery_id: rep.id, asignada_por: usuario }) });
          hechas.push(inv.DocNumber ?? id);
        } catch (e) {
          const m = String((e as Error).message ?? e);
          problemas.push(`${id}: ${/23505/.test(m) ? "ya estaba asignada." : m}`);
        }
      }
      return json({ ok: hechas.length > 0, hechas, problemas, error: hechas.length ? undefined : problemas.join(" ") });
    }

    // --- entregas: corregir la factura de una entrega YA APROBADA por la oficina ---
    if (accion === "entrega_aplica") {
      const id = String(cuerpo.entrega ?? "");
      if (!/^[0-9a-f-]{36}$/i.test(id)) return json({ ok: false, error: "Falta la entrega." }, 400);
      const viejo = new Date(Date.now() - 180000).toISOString();
      // Se aparta: dos toques seguidos no la corrigen dos veces.
      const mia = await base(`gd_entregas?id=eq.${id}&estado=eq.aprobada&or=(qb_estado.in.(pendiente,error),and(qb_estado.eq.aplicando,qb_desde.lt.${viejo}))`,
        { method: "PATCH", headers: { Prefer: "return=representation" }, body: JSON.stringify({ qb_estado: "aplicando", qb_desde: new Date().toISOString(), qb_error: null }) });
      if (!mia?.length) {
        const y = (await base(`gd_entregas?select=qb_estado&id=eq.${id}`))?.[0];
        if (y?.qb_estado === "lista") return json({ ok: true, repetido: true });
        return json({ ok: false, error: y?.qb_estado === "aplicando" ? "Se esta corrigiendo. Espera un momento." : "Primero hay que aprobarla." }, 400);
      }
      if (cuerpo.a_mano === true) {
        await base(`gd_entregas?id=eq.${id}`, { method: "PATCH", body: JSON.stringify({ qb_estado: "lista", qb_error: "Corregida a mano" }) });
        return json({ ok: true, a_mano: true });
      }
      try {
        if (faltanSecretos()) throw new Error("Faltan los secretos QB_CLIENT_ID y QB_CLIENT_SECRET en Supabase.");
        const { token, realm } = await accesoFresco();
        const e = (await base(`gd_entregas?id=eq.${id}&select=*,gd_entrega_facturas(*),gd_entrega_cambios(*),gd_entrega_creditos(*),gd_entrega_precios(*)`))[0];
        const r = await aplicaEntrega(token, realm, e);
        await base(`gd_entregas?id=eq.${id}`, { method: "PATCH", body: JSON.stringify({ qb_estado: "lista", qb_error: null }) });
        return json({ ok: true, ...r });
      } catch (e) {
        await base(`gd_entregas?id=eq.${id}`, { method: "PATCH", body: JSON.stringify({ qb_estado: "error", qb_error: String((e as Error).message ?? e).slice(0, 500) }) }).catch(() => {});
        throw e;
      }
    }

    // --- entregas: registrar un deposito que la oficina YA reviso ---
    if (accion === "entrega_deposito") {
      const id = String(cuerpo.deposito ?? "");
      if (!/^[0-9a-f-]{36}$/i.test(id)) return json({ ok: false, error: "Falta el deposito." }, 400);
      const viejo = new Date(Date.now() - 300000).toISOString();
      const mio = await base(`gd_entrega_depositos?id=eq.${id}&anulado=eq.false&or=(qb_estado.in.(pendiente,error),and(qb_estado.eq.aplicando,qb_desde.lt.${viejo}))`,
        { method: "PATCH", headers: { Prefer: "return=representation" }, body: JSON.stringify({ qb_estado: "aplicando", qb_desde: new Date().toISOString(), qb_error: null, revisado_por: usuario }) });
      if (!mio?.length) {
        const y = (await base(`gd_entrega_depositos?select=qb_estado,anulado&id=eq.${id}`))?.[0];
        if (y?.qb_estado === "lista") return json({ ok: true, repetido: true });
        return json({ ok: false, error: y?.anulado ? "Ese deposito se le regreso." : y ? "Se esta registrando. Espera un momento." : "No encontre ese deposito." }, 400);
      }
      try {
        if (cuerpo.a_mano === true) {
          await base(`gd_entrega_pagos?deposito_id=eq.${id}&en_qb_el=is.null`, { method: "PATCH", body: JSON.stringify({ en_qb_el: new Date().toISOString() }) });
          await base(`gd_entrega_depositos?id=eq.${id}`, { method: "PATCH", body: JSON.stringify({ qb_estado: "lista", qb_error: "Registrado a mano" }) });
          return json({ ok: true, a_mano: true });
        }
        if (faltanSecretos()) throw new Error("Faltan los secretos QB_CLIENT_ID y QB_CLIENT_SECRET en Supabase.");
        const { token, realm } = await accesoFresco();
        const d = (await base(`gd_entrega_depositos?id=eq.${id}&select=*,gd_entrega_pagos(*,gd_entregas(estado,qb_estado,gd_entrega_facturas(numero,cliente,cliente_qb,qb_id)))`))[0];
        const r = await aplicaDeposito(token, realm, d);
        await base(`gd_entrega_depositos?id=eq.${id}`, { method: "PATCH", body: JSON.stringify({ qb_estado: "lista", qb_error: null }) });
        return json({ ok: true, ...r });
      } catch (e) {
        await base(`gd_entrega_depositos?id=eq.${id}`, { method: "PATCH", body: JSON.stringify({ qb_estado: "error", qb_error: String((e as Error).message ?? e).slice(0, 500) }) }).catch(() => {});
        throw e;
      }
    }

    return json({ ok: false, error: `No conozco la accion "${accion}".` }, 400);
  } catch (e) {
    return json({ ok: false, productos: 0, error: String(e.message ?? e) }, 400);
  }
});
