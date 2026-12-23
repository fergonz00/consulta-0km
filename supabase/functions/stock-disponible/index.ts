// Edge Function: stock-disponible
// Devuelve el stock 0km DISPONIBLE PARA VENDER leyendo Oversoft EN VIVO (no la planilla espejo).
//
// Por que existe: la consulta 0km leia un CSV espejo del Sheet maestro que solo contenia
// el stock FISICO recibido. Las unidades "a recibir" (pedidas / en camino, recibida=false)
// nunca entraban => el vendedor no las veia. Esta funcion las incluye.
//
// Definicion de "disponible" (igual que gestion-tga / motor baratito):
//   unidades.entregada = false  &&  unidades.asignada = false  &&  unidades.preventa = ''
//   => fisico libre (recibida=true) + a recibir (recibida=false).
//
// Cadena de resolucion (validada end-to-end, 84/84 unidades resueltas):
//   unidades.modelo (codigo)  -> Oversoft modelos.codigodecompra -> descripcionoperativa
//                             -> _ntrim() -> wjfgl catalogo_modelos (nombre_corto/nombre_bt) -> nombreCorto
//                             -> baratito_snapshot.payload.modelos[nombreCorto] -> precios + ganancia
//   unidades.color (numerico) -> Oversoft colores.colorid -> descripcion
//   serie con precio especial -> wjfgl portal_precios_unidad (activo) -> pisa la oferta
//
// El precio y la ganancia salen del snapshot del Motor Baratito (lo calcula gestion-tga,
// fuente unica de verdad) -> aca NO se reimplementa ninguna formula.
//
// Ademas del stock de Oversoft devuelve `repartoUnidades`: las unidades que VW ya nos
// asigno en el reparto (reparto_vw) y todavia NO entraron a Oversoft. El vendedor las
// elige como si fueran chasis, para poder pedir mejora de precio sobre un auto que no
// esta fisicamente pero que ya tiene color asignado y precio puesto en el Baratito.
//
// GANANCIA BLINDADA: la gcia (gcia_actual/gcia_vigente) es dato sensible y SOLO se
// devuelve a los usuarios de GCIA_USUARIOS, validados server-side con la sesion
// firmada de login_tasador ({usuario, session_exp, session_sig}) o, para sesiones
// viejas, con {usuario, clave} contra tasador_usuarios. El resto
// (otros admin incluidos), vendedor/gerente y cualquier GET reciben stock SIN gcia.
//
// Secrets requeridos: OVERSOFT_URL, OVERSOFT_KEY (replica solo-lectura).
// SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY los inyecta el runtime.

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
};

// Usuarios autorizados a ver la ganancia. Los demas admin (ej. mlubrano) NO.
const GCIA_USUARIOS = new Set(["fngonzalez", "fgonzalez", "cgonzalez"]);

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS_HEADERS, "Content-Type": "application/json" },
  });
}

// GET helper para PostgREST (Oversoft o wjfgl) con manejo de error.
// Dias habiles que puede estar una unidad "a recibir" antes de que sea una demora.
// Mismo umbral que la Edge notify-unidad-demorada (tasador-tga).
const DIAS_DEMORA = 12;

const hoyAR = () => new Date(Date.now() - 3 * 3600_000).toISOString().slice(0, 10);
const _dow = (iso: string) => new Date(iso.slice(0, 10) + "T12:00:00Z").getUTCDay();
const _masDias = (iso: string, n: number) =>
  new Date(new Date(iso.slice(0, 10) + "T12:00:00Z").getTime() + n * 86400_000).toISOString().slice(0, 10);

/** Dias habiles (lun-vie sin feriados) entre dos fechas. Gemelo del de la Edge de avisos. */
function habilesEntre(desde: string, hasta: string, feriados: Set<string>): number {
  let f = desde.slice(0, 10);
  const fin = hasta.slice(0, 10);
  let n = 0, guarda = 0;
  while (f < fin && guarda++ < 800) {
    f = _masDias(f, 1);
    const d = _dow(f);
    if (d !== 0 && d !== 6 && !feriados.has(f)) n++;
  }
  return n;
}

async function rest(base: string, key: string, path: string): Promise<any[]> {
  const res = await fetch(base + path, {
    headers: { apikey: key, Authorization: "Bearer " + key },
  });
  if (!res.ok) throw new Error(`${path} -> ${res.status} ${await res.text()}`);
  return res.json();
}

/**
 * Sesion firmada que devuelve el RPC `login_tasador`: HMAC-SHA256 de
 * "usuario.exp" con el secreto de `app_config.tga_session_secret`, en hex.
 *
 * Desde que el login corre server-side con bcrypt, el front YA NO tiene la
 * clave del usuario, asi que {usuario, clave} dejo de llegar y esta Edge
 * respondia SIEMPRE sin ganancia: el panel del admin mostraba "gcia
 * resultante" = -dto extra (como si el margen fuera 0). El token firmado es
 * ahora la UNICA forma de probar quien pide: desde el 16-sep-2026 `tasador_usuarios`
 * tampoco tiene `clave` ni `password_hash` (unificados en app_credenciales).
 */
async function sesionFirmadaOk(
  W: string, KEY: string, usuario: string, exp: unknown, sig: string,
): Promise<boolean> {
  const e = Number(exp) || 0;
  if (!usuario || !e || !sig) return false;
  if (e * 1000 < Date.now()) return false; // vencida (dura 7 dias)
  try {
    const rows = await rest(W, KEY, "/app_config?clave=eq.tga_session_secret&select=valor&limit=1");
    const secret = rows?.[0]?.valor;
    if (!secret) return false;
    const enc = new TextEncoder();
    const k = await crypto.subtle.importKey(
      "raw", enc.encode(String(secret)), { name: "HMAC", hash: "SHA-256" }, false, ["sign"],
    );
    const mac = await crypto.subtle.sign("HMAC", k, enc.encode(`${usuario}.${e}`));
    const hex = Array.from(new Uint8Array(mac)).map((b) => b.toString(16).padStart(2, "0")).join("");
    return hex === String(sig).trim().toLowerCase();
  } catch (_) {
    return false;
  }
}

// Normalizador de nombres de modelo. Portado VERBATIM de gestion-tga Codigo.js (_ntrim).
// Load-bearing: define como matchea descripcionoperativa de Oversoft con el catalogo wjfgl.
function ntrim(s: unknown): string {
  let t = String(s || "").toLowerCase();
  t = t.replace(/bi[\s-]*tono/g, "bitono");
  t = t.replace(/\b(vw|nuevo)\b/g, "");
  t = t.replace(/\bmtg([123])\b/g, "mt"); // "MTG3" = "MT G3"
  t = t.replace(/\bmy2[0-9]\b/g, "").replace(/\b20[0-9][0-9]\b/g, "").replace(/\bg[123]\b/g, "");
  t = t.replace(/\bph[ag]\b/g, "").replace(/\b(se|cd|l)\b/g, "");
  return t.replace(/[^a-z0-9]/g, "");
}

// Normaliza un nombre de color para comparar entre fuentes. Oversoft y reparto_vw
// escriben distinto el mismo color: "Gris Volcan"/"Gris Volcán", "Blanco Puro"/"Blanco
// puro", "Gris Indy metalizado"/"Gris Indy". Sin esto, una unidad que SI esta en el
// salon aparece como "color que no tenemos". Mismo criterio en index.html (_normColor).
function normColor(s: unknown): string {
  let t = String(s || "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
  t = t.replace(/\b(metalizado|metalico|met|efecto perla|perlado|perla|premium)\b/g, "");
  t = t.replace(/mojawe/g, "mojave"); // el catalogo VW lo escribe con w, Oversoft con v
  return t.replace(/[^a-z0-9]+/g, " ").trim();
}

// Quita el token de model-year final (MY26 / MY27 / 2026) del codigodecompra.
// Sirve para un fallback: cuando Oversoft tiene una unidad con un codigo de anio
// NUEVO todavia no cargado en la tabla modelos (ej. "5URTT4 MY27" = Saveiro
// Trendline), matcheamos contra su hermana de otro anio ("5URTT4 MY26"), que
// resuelve al mismo modelo. Sin esto, la unidad se descartaba en silencio.
function baseCode(code: string): string {
  return String(code || "").replace(/\s+(my\d{2}|20\d{2}|\d{4})\s*$/i, "").trim();
}

// ntrim para descripciones que NO vienen de Oversoft (compras/reparto): pueden
// traer el model-year con 4 digitos pegado al final ("... V6 AT 4x4 G2 MY2026"),
// que ntrim no saca porque no hay borde de palabra entre "my" y "2026".
function ntrimDesc(d: unknown): string {
  return ntrim(String(d || "").replace(/\s+MY\s*\d{2,4}\s*$/i, ""));
}

// Nombres de color VW (codigo -> nombre) como fallback cuando reparto_colores no
// tiene el codigo. Portado de gestion-tga (REPARTO_COLORES_BASE). La DB pisa esto.
const REPARTO_COLORES_BASE: Record<string, string> = {
  "0Q0Q": "Blanco puro", "0Q2T": "Blanco Cristal / Negro Universal", "1B1B": "Beige Mojawe Metalizado",
  "1B2T": "Beige Mojawe Metalizado / Negro Profundo efecto perla", "2R2R": "Gris Platino",
  "2RA1": "Gris platino / negro", "2T2T": "Negro Profundo efecto perla", "3X3X": "Gris Salvia",
  "3XA1": "Gris salvia techo negro", "5T5T": "Azul Egeo", "6K6K": "Rojo Sunset", "6U6U": "Blanco Marfil",
  "6UA1": "Marfil / negro universal (bitono)", "7Z7Z": "Plata Sirius", "9711": "Gris Artico",
  "9728": "Gris Artico", "A1A1": "Negro Universal", "B4A1": "Blanco Cristal / Negro Universal",
  "B4B4": "Blanco Cristal", "C2A1": "Gris volcán / Negro Universal", "C2C2": "Gris Volcán", "D7": "Azul",
  "D7A1": "Azul Turbo / Negro Universal", "D7D7": "Azul Turbo", "H7H7": "Azul Atlántico metalizado",
  "I8A1": "Titanio techo negro", "I8I8": "Gris Titanio", "K22T": "Plata pirita techo negro",
  "K2A1": "Plata Pirita / Negro", "K2K2": "Plata Pirita", "L0L0": "Rojo hypernova",
  "L4A1": "Azul con techo negro", "L4L4": "Azul Malibu", "R4A1": "gris Alba", "R4R4": "gris alba",
  "U1U1": "Azul Pacifico", "X3X3": "Gris Indy",
};

// Flete y formulario. `preventas.precioventa` viene SIN esto; todo lo demas de la
// pantalla (ofertas, consultas) va CON FyF, asi que hay que sumarlo para comparar.
// Desde el 02/10/2026 el FyF es 1.300.000; las PVs anteriores se hicieron con 1.110.000.
const FYF = 1300000;
const FYF_ANTERIOR = 1110000;
const FYF_DESDE = "2026-10-02";
const fyfDePv = (fecha: string) => (String(fecha || "").slice(0, 10) >= FYF_DESDE ? FYF : FYF_ANTERIOR);
// Ventana de preventas que se le ofrecen al vendedor para consultar por transferencia.
const PREVENTAS_DIAS = 120;

/** "PV 08114/1" -> "8114/1" (misma normalizacion que gestion-next). */
function normPv(referencia: string): string {
  const x = String(referencia || "").toUpperCase().replace("PV", "").trim();
  const p = x.split("/");
  return (p[0].replace(/^0+/, "") || "0") + (p[1] ? "/" + p[1].trim() : "");
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: CORS_HEADERS });

  const SUPA_URL = Deno.env.get("SUPABASE_URL");
  const SUPA_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  const OV_URL = Deno.env.get("OVERSOFT_URL"); // .../rest/v1
  const OV_KEY = Deno.env.get("OVERSOFT_KEY");
  if (!SUPA_URL || !SUPA_KEY) return json({ ok: false, error: "SUPABASE env vars missing" }, 500);
  if (!OV_URL || !OV_KEY) return json({ ok: false, error: "OVERSOFT env vars missing" }, 500);
  const W = SUPA_URL + "/rest/v1";

  // Credenciales opcionales (POST) para desbloquear la gcia. Validadas contra
  // tasador_usuarios; solo cuentas con rol admin reciben ganancia.
  let includeGcia = false;
  // Usuario logueado + pedido de "mis preventas vendidas". Se hoistean porque el
  // bloque que arma esa lista corre mucho mas abajo, ya con los mapas de modelo
  // resueltos (que es lo unico que hace falta para nombrar la unidad vendida).
  let usuarioReq = "";
  let pedirPreventas = false;
  // Vendedor cuyas ventas se piden (solo un gerente/admin puede pedir las de otro) y
  // roles del usuario AUTENTICADO. Sin autenticar no se devuelve ni una venta: el
  // precio de venta de un vendedor no es dato publico y la anon key de este front
  // esta en un repo publico.
  let comoVendedorReq = "";
  let autenticado = false;
  let rolesReq: string[] = [];
  if (req.method === "POST") {
    let body: any = {};
    try { body = await req.json(); } catch { body = {}; }
    const usuario = String(body?.usuario || "").trim().toLowerCase();
    // Sesion firmada por login_tasador: el front ya no tiene la clave (y la base tampoco).
    const sesionOk = await sesionFirmadaOk(W, SUPA_KEY, usuario, body?.session_exp, String(body?.session_sig || ""));
    usuarioReq = usuario;
    comoVendedorReq = String(body?.comoVendedor || "").trim().toLowerCase();
    pedirPreventas = body?.misPreventas === true;
    if (pedirPreventas && usuario && sesionOk) {
      try {
        const u = await rest(
          W, SUPA_KEY,
          `/tasador_usuarios?usuario=eq.${encodeURIComponent(usuario)}&activo=eq.true&select=usuario,rol,roles`,
        );
        if (u.length > 0) {
          autenticado = true;
          const r = u[0];
          rolesReq = [String(r.rol || ""), ...(Array.isArray(r.roles) ? r.roles.map(String) : [])]
            .map((x) => x.trim().toLowerCase()).filter(Boolean);
        }
      } catch (_) { autenticado = false; }
    }
    // La sesion firmada es el UNICO modo: `tasador_usuarios` ya no tiene ni `clave`
    // ni `password_hash` (se unificaron en app_credenciales, 16-sep-2026), asi que
    // el viejo filtro `clave=eq.` apuntaba a una columna inexistente y siempre fallaba.
    if (usuario && sesionOk && GCIA_USUARIOS.has(usuario)) includeGcia = true;
  }

  try {
    // 1) Unidades disponibles + catalogos Oversoft (modelos paginado, colores).
    const unidadesP = rest(
      OV_URL, OV_KEY,
      "/unidades?select=serie,modelo,color,fechadepedido,fechaderecepcion,facturafecha,recibida" +
      "&entregada=eq.false&asignada=eq.false&preventa=eq.&limit=5000"
    );
    const modelosP = (async () => {
      const all: any[] = [];
      for (let off = 0; off < 6000; off += 1000) {
        const ch = await rest(OV_URL!, OV_KEY!, `/modelos?select=codigodecompra,descripcionoperativa&order=modeloid&limit=1000&offset=${off}`);
        all.push(...ch);
        if (ch.length < 1000) break;
      }
      return all;
    })();
    const coloresP = rest(OV_URL, OV_KEY, "/colores?select=colorid,descripcion&limit=3000");

    // 2) wjfgl: catalogo + snapshot del motor + precios especiales por chasis.
    const catP = rest(W, SUPA_KEY, "/catalogo_modelos?select=nombre_corto,nombre_bt&limit=2000");
    const snapP = rest(W, SUPA_KEY, "/baratito_snapshot?select=payload&id=eq.1&limit=1");
    const espP = rest(W, SUPA_KEY, "/portal_precios_unidad?select=serie,precio,dto,nota,origen&activo=eq.true&limit=2000");
    // Lista de precios VW: mapea codigo-base (sin anio) -> nombre de modelo. La terminal
    // suele cargar aca los codigos nuevos ANTES que Oversoft actualice su catalogo, asi que
    // es la red de seguridad para que ninguna unidad quede sin resolver. order desc => la
    // lista mas nueva gana al deduplicar por codigo.
    const listaP = rest(W, SUPA_KEY, "/precios_lista?select=codigo,modelo&order=lista_num.desc&limit=5000");
    // Descripcion REAL por chasis: unica forma de nombrar una unidad cuyo codigo
    // MY es nuevo Y cuyo codigo base es ambiguo (CH24K3 = Nivus Highline/Outfit,
    // AGDD8A = Amarok Extreme/Hero/Black Style, DF14D3 = Tera High/Outfit...).
    // compras_vw = lo facturado por VW (carga de Valeria); reparto_vw = lo asignado.
    const repDescP = rest(W, SUPA_KEY, "/reparto_vw?select=vin,descripcion&limit=5000").catch(() => []);
    const comprasP = rest(W, SUPA_KEY, "/compras_vw?select=serie,modelo_valeria&limit=5000").catch(() => []);
    // Historico de unidades (CUALQUIER estado: vendidas, entregadas, asignadas). No es
    // stock: es la unica forma de saber que colores existen de verdad para cada modelo.
    // Alimenta `paleta`, que es el selector de color de las consultas "sin
    // disponibilidad" — ahi el vendedor pide un color que hoy no tenemos, y la lista
    // NO se inventa: sale de lo que VW nos facturo o nos ofrecio alguna vez.
    // Ventana de 4 anios (~2.500 filas): 18 meses dejaba afuera colores reales de
    // modelos de rotacion lenta.
    const desdeHist = new Date(Date.now() - 1095 * 24 * 3600 * 1000).toISOString().slice(0, 10);
    // OJO: PostgREST corta en 1000 filas por request sin importar el `limit`. Sin
    // paginar, el historico devolvia solo las 1000 primeras (las mas viejas) y los
    // modelos recientes se quedaban SIN PALETA. Paginamos ordenando por fecha
    // descendente, asi lo mas nuevo entra primero si algun dia se corta.
    const histP = (async () => {
      const all: any[] = [];
      for (let off = 0; off < 6000; off += 1000) {
        const ch = await rest(
          OV_URL!, OV_KEY!,
          `/unidades?select=serie,modelo,color,fechadepedido&fechadepedido=gte.${desdeHist}` +
            `&order=fechadepedido.desc&limit=1000&offset=${off}`,
        );
        all.push(...ch);
        if (ch.length < 1000) break;
      }
      return all;
    })().catch(() => [] as any[]);
    // Colores tal como los escribe VW en la factura (carga de Valeria) y en la oferta de
    // reparto del Sheet. Suman al historico de Oversoft: cubren casos donde la unidad
    // todavia no entro al sistema o donde Oversoft normalizo el nombre distinto.
    const comprasColorP = rest(W, SUPA_KEY, "/compras_vw?select=modelo_valeria,modelo_oversoft,color,fecha_factura&limit=5000").catch(() => [] as any[]);
    const portalRepP = rest(W, SUPA_KEY, "/portal_reparto?select=modelo,color&limit=2000").catch(() => [] as any[]);
    // Unidades A RECIBIR que no llegan, con lo que contesto VW. La fila la crea la
    // Edge `notify-unidad-demorada` (repo tasador-tga) y la nota la carga Fer en el
    // panel /precios del portal. Es lo unico que tiene el vendedor para saber que
    // plazo prometerle al cliente cuando el auto todavia no esta fisico.
    const demorasP = rest(
      W, SUPA_KEY,
      "/unidades_demora?select=serie,fecha_oversoft,problema,fecha_estimada,silenciada_at&recibida_at=is.null&limit=2000",
    ).catch(() => [] as any[]);
    const feriadosP = rest(W, SUPA_KEY, "/feriados_ar?select=fecha&limit=2000").catch(() => [] as any[]);
    // Unidades TRABADAS: VW ya las facturo pero todavia no se pueden vender para
    // entregar (lanzamiento sin habilitar, papeles, exposicion). Las carga y las
    // libera Fer en el panel /precios del portal. Cuentan en el stock -> el
    // vendedor las ve, pero con el cartel rojo. Ver portal-precios/src/lib/bloqueos.ts.
    const bloqueosP = rest(
      W, SUPA_KEY,
      "/unidades_bloqueo_venta?select=serie,motivo&liberada_at=is.null&limit=500",
    ).catch(() => [] as any[]);
    // Incentivo de VW que cobra SOLO ese chasis (tabla incentivos_unidad, ej. circ
    // 123/26 "no patentables 2027"). No esta en el snapshot del motor, que es por
    // modelo: sin esto la gcia de esas unidades salia sin el dto especial. Mismo
    // criterio que portal /precios (fetchIncentivosChasis): vale mientras la unidad
    // todavia pueda patentar dentro de la vigencia.
    const hoyInc = new Date(Date.now() - 3 * 3600_000).toISOString().slice(0, 10);
    const incChasisP = rest(
      W, SUPA_KEY,
      `/incentivos_unidad?select=serie,monto_civa,circular,vigencia_desde,vigencia_hasta&vigencia_hasta=gte.${hoyInc}&confirmado=eq.true&limit=2000`,
    ).catch(() => [] as any[]);

    const [unidades, modelos, colores, cat, snapArr, especiales, listaPrecios, repDesc, compras, hist,
           comprasColor, portalRep, demoras, feriadosRows, bloqueosRows, incChasisRows] =
      await Promise.all([unidadesP, modelosP, coloresP, catP, snapP, espP, listaP, repDescP, comprasP, histP,
                         comprasColorP, portalRepP, demorasP, feriadosP, bloqueosP, incChasisP]);

    // Bloqueo por chasis, listo para colgarle a la unidad (este o en reparto).
    const bloqueoBySerie: Record<string, any> = {};
    for (const b of bloqueosRows || []) {
      const serie = String(b.serie || "").trim().toUpperCase();
      if (!serie) continue;
      bloqueoBySerie[serie] = { serie, motivo: String(b.motivo || "").trim() };
    }

    // Demora por chasis, lista para colgarle a la unidad.
    const feriados = new Set<string>((feriadosRows || []).map((f: any) => String(f.fecha).slice(0, 10)));
    const demoraBySerie: Record<string, any> = {};
    for (const d of demoras || []) {
      const serie = String(d.serie || "").trim().toUpperCase();
      if (!serie) continue;
      const alta = d.fecha_oversoft ? String(d.fecha_oversoft).slice(0, 10) : null;
      const diasHabiles = alta ? habilesEntre(alta, hoyAR(), feriados) : 0;
      const problema = String(d.problema || "").trim() || null;
      const fechaEstimada = d.fecha_estimada ? String(d.fecha_estimada).slice(0, 10) : null;
      // Silenciada sin nota = ya se chequeo con VW y no hay nada que contarle al
      // vendedor. Con nota si se muestra: la nota manda sobre el silencio.
      if (d.silenciada_at && !problema && !fechaEstimada) continue;
      // Solo lo que es novedad: hay algo anotado, o ya paso el plazo sin respuesta.
      // El 10/09/2026 se probo dejarlo solo con nota y Fer lo volvio atras el
      // mismo dia: que el vendedor vea el automatico es el control de que el
      // dato este bien (fue un vendedor el que aviso que el sync estaba muerto
      // y marcaba como no llegadas unidades que ya estaban en el salon).
      if (!problema && !fechaEstimada && diasHabiles < DIAS_DEMORA) continue;
      demoraBySerie[serie] = { serie, problema, fechaEstimada, diasHabiles };
    }

    // 3) Mapas de resolucion.
    const descByCode: Record<string, string> = {};
    // Fallback por prefijo de codigo (sin anio). SOLO si todas las hermanas de ese
    // base son el mismo producto: hay bases compartidos por trims distintos
    // ("CH24K3 MY26" = Nivus Highline y "CH24K3 PAR MY26" = Nivus Outfit). Ahi
    // "ultimo gana" colgaba la unidad del trim equivocado -> null = ambiguo.
    const descByBase: Record<string, string | null> = {};
    for (const m of modelos) if (m.codigodecompra) {
      const c = String(m.codigodecompra).trim();
      descByCode[c] = m.descripcionoperativa;
      const b = baseCode(c);
      if (!b) continue;
      if (!(b in descByBase)) descByBase[b] = m.descripcionoperativa;
      else if (ntrim(descByBase[b]) !== ntrim(m.descripcionoperativa)) descByBase[b] = null;
    }
    // serie (8) -> descripcion real de esa unidad.
    const descByChasis: Record<string, string> = {};
    for (const r of repDesc) {
      const s = String(r.vin || "").trim().toUpperCase().slice(-8);
      if (s && r.descripcion) descByChasis[s] = String(r.descripcion);
    }
    for (const r of compras) { // compras pisa a reparto: es lo facturado
      const s = String(r.serie || "").trim().toUpperCase();
      if (s && r.modelo_valeria) descByChasis[s] = String(r.modelo_valeria);
    }
    const colorById: Record<string, string> = {};
    for (const c of colores) colorById[String(c.colorid)] = String(c.descripcion || "").trim();
    const ncByNorm: Record<string, string> = {};
    for (const c of cat) {
      if (c.nombre_corto) ncByNorm[ntrim(c.nombre_corto)] = c.nombre_corto;
      if (c.nombre_bt) ncByNorm[ntrim(c.nombre_bt)] = c.nombre_corto;
    }
    const payload = (snapArr[0]?.payload) || {};
    const modelosSnap: any[] = payload.modelos || [];
    const priceByNc: Record<string, any> = {};
    for (const s of modelosSnap) if (s.nombreCorto) priceByNc[s.nombreCorto] = s;
    const espBySerie: Record<string, any> = {};
    for (const e of especiales) if (e.serie) espBySerie[String(e.serie).trim()] = e;
    // serie -> {monto c/IVA, nota}. Una serie puede cobrar mas de una circular: se suman.
    const incBySerie: Record<string, { monto: number; nota: string }> = {};
    for (const r of incChasisRows || []) {
      const s = String(r.serie || "").trim().toUpperCase();
      const monto = Number(r.monto_civa) || 0;
      if (!s || !(monto > 0)) continue;
      const d = (x: string) => String(x).slice(8, 10) + "/" + String(x).slice(5, 7);
      const nota = `C${r.circular}: patentando ${d(r.vigencia_desde)} al ${d(r.vigencia_hasta)}`;
      const prev = incBySerie[s];
      incBySerie[s] = { monto: (prev?.monto || 0) + monto, nota: prev ? `${prev.nota} · ${nota}` : nota };
    }
    // codigo-base -> nombre de modelo desde la lista de precios (primera aparicion = mas nueva).
    // Igual que descByBase: si la lista tiene el mismo codigo para dos trims
    // (Highline y Outfit comparten CH24K3), el base no alcanza -> ambiguo.
    const modelByListCode: Record<string, string | null> = {};
    for (const p of listaPrecios) {
      const b = baseCode(p.codigo);
      if (!b || !p.modelo) continue;
      const nombre = String(p.modelo).trim();
      if (!(b in modelByListCode)) modelByListCode[b] = nombre;
      else if (modelByListCode[b] && ntrim(modelByListCode[b]) !== ntrim(nombre)) modelByListCode[b] = null;
    }

    // Resuelve el codigo de una unidad al nombreCorto del snapshot recorriendo, en orden:
    //   1) catalogo Oversoft por codigo exacto
    //   2) descripcion real de ESE chasis (factura VW / reparto)  <- desambigua los
    //      bases compartidos, que son justo los que el codigo no puede resolver
    //   3) catalogo Oversoft por codigo-base (hermana de otro anio), si es unico
    //   4) lista de precios VW por codigo-base, si es unico  <- codigos que Oversoft no cargo
    // Devuelve null solo si de verdad no hay forma de nombrar el modelo (y nunca
    // adivina entre dos trims: colgarla del equivocado le cambia el precio al vendedor).
    function resolveNc(code: string, serie?: string): string | null {
      const nc0 = descByCode[code] ? ncByNorm[ntrim(descByCode[code])] : null;
      if (nc0) return nc0;
      const dch = serie ? descByChasis[String(serie).trim().toUpperCase()] : null;
      if (dch) {
        const nc = ncByNorm[ntrimDesc(dch)];
        if (nc) return nc;
      }
      const dBase = descByBase[baseCode(code)];
      if (dBase) {
        const nc = ncByNorm[ntrim(dBase)];
        if (nc) return nc;
      }
      const lm = modelByListCode[baseCode(code)];
      if (lm) {
        if (priceByNc[lm]) return lm;        // el nombre de la lista ya es un nombreCorto del snapshot
        const nc2 = ncByNorm[ntrim(lm)];     // o matchea via normalizacion
        if (nc2) return nc2;
      }
      return null;
    }

    // Ajuste de gcia al pasar de la oferta del modelo a la de un chasis con precio
    // especial. La gcia es LINEAL en la ventaNeta (costo/incentivos son fijos; IIBB y
    // comisión son proporcionales a vn), así que partimos de la gcia que ya
    // calculó el motor para el modelo (gcia_actual) y le sumamos solo el delta. Queda
    // consistente con el modelo sin importar las tasas exactas del motor, y no
    // depende de Apps Script. FYF se cancela en la resta de ofertas.
    // Desde el 22-sep-2026 el motor usa la fórmula de Ventas: gcia neta / lista neta,
    // con comisión 1,5% + IIBB 1,4% sobre la venta neta. En esa base el IVA se cancela
    // y la porción lineal queda 2,9% del delta de precio.
    const _GCIA_TAXRATE = 0.015 + 0.014; // porción lineal en vn (comisión + IIBB)
    function gciaEnOferta(gciaModelo: number, lista: number, ofertaModelo: number, ofertaEsp: number): number {
      if (!(lista > 0)) return gciaModelo;
      return gciaModelo + ((ofertaEsp - ofertaModelo) * (1 - _GCIA_TAXRATE)) / lista;
    }
    // Incentivo por chasis: es plata que entra c/IVA sin tocar la venta, asi que en
    // la formula de Ventas (gcia neta / lista neta) el IVA se cancela y suma
    // monto / lista. Igual que /precios (sim.otros + incChasis / lista).
    function gciaConIncChasis(gcia: number, lista: number, serie: string): number {
      const inc = incBySerie[String(serie || "").trim().toUpperCase()];
      if (!inc || !(lista > 0)) return gcia;
      return gcia + inc.monto / lista;
    }

    // Modelos con precio en DOLARES (Golf GTI, Fer 2-12-2026): no estan en el
    // motor (todo el motor es en pesos), viven en portal_ofertas_usd. La unidad
    // sale con moneda 'USD' y todos sus montos en dolares; sin ganancia calculada
    // (el admin ve el costo en USD). El pago igual se recibe en pesos al dia.
    let usdRows: any[] = [];
    try {
      usdRows = await rest(W, SUPA_KEY, "/portal_ofertas_usd?select=modelo,codigo,precio_usd,costo_usd,nota&activo=eq.true");
    } catch (_) { usdRows = []; }
    const usdDe = (code: string) =>
      usdRows.find((r: any) => code.toUpperCase().startsWith(String(r.codigo || "").trim().toUpperCase())) || null;

    // 4) Join por unidad.
    const out: any[] = [];
    const sinResolver: any[] = [];
    for (const u of unidades) {
      const code = String(u.modelo || "").trim();
      const usd = usdDe(code);
      if (usd) {
        const p = Number(usd.precio_usd) || 0;
        const rowU: any = {
          serie: String(u.serie || "").trim(),
          modelo: usd.modelo,
          nombreCorto: usd.modelo,
          familia: null,
          color: colorById[String(u.color)] || ("color " + u.color),
          libre: true,
          aRecibir: u.recibida === false,
          fecha_factura: u.facturafecha || u.fechaderecepcion || u.fechadepedido || null,
          moneda: "USD",
          nota_moneda: usd.nota || null,
          precio_lista: p,
          oferta_baratito: p,
          dto_baratito: 0,
          oferta_vigente: p,
          fuente_oferta: "usd",
        };
        const blqU = bloqueoBySerie[rowU.serie.toUpperCase()];
        if (blqU) rowU.bloqueo = blqU;
        if (includeGcia && Number(usd.costo_usd) > 0) rowU.costo_usd = Number(usd.costo_usd);
        out.push(rowU);
        continue;
      }
      const nc = resolveNc(code, String(u.serie || "").trim());
      const price = nc ? priceByNc[nc] : null;
      if (!nc || !price) { sinResolver.push({ serie: u.serie, modelo: code }); continue; }

      const oferta_baratito = Number(price.precioOferta) || 0;
      const gcia_actual = Number(price.gananciaPct) || 0;
      const precio_lista = Number(price.lista) || 0;
      const dto_baratito = Number(price.dtoTG) || 0;

      // precio especial por chasis (pisa la oferta del modelo)
      const esp = espBySerie[String(u.serie || "").trim()];
      const tieneEsp = esp && Number(esp.precio) > 0;
      const oferta_vigente = tieneEsp ? Number(esp.precio) : oferta_baratito;
      const fuente_oferta = tieneEsp ? "unidad" : "baratito";
      // Con precio especial ajustamos la gcia a esa oferta (delta lineal desde la del
      // modelo). Antes se dejaba la del modelo tal cual y sobrestimaba el margen.
      const gcia_vigente = gciaConIncChasis(
        tieneEsp ? gciaEnOferta(gcia_actual, precio_lista, oferta_baratito, oferta_vigente) : gcia_actual,
        precio_lista, u.serie,
      );

      const fecha = u.facturafecha || u.fechaderecepcion || u.fechadepedido || null;

      const row: any = {
        serie: String(u.serie || "").trim(),
        modelo: price.modelo || nc, // nombre amigable (nombre_bt)
        nombreCorto: nc,
        familia: price.familia || null,
        color: colorById[String(u.color)] || ("color " + u.color),
        libre: true,
        aRecibir: u.recibida === false,
        fecha_factura: fecha, // ISO; el cliente lo parsea a Date
        precio_lista,
        oferta_baratito,
        dto_baratito,
        oferta_vigente,
        fuente_oferta,
      };
      // Demora: la unidad esta a recibir y no llega. Va para TODOS (vendedores
      // incluidos): es justamente el dato que necesitan antes de prometer fecha.
      const dem = demoraBySerie[String(u.serie || "").trim().toUpperCase()];
      if (dem) row.demora = dem;
      // Trabada: esta en el stock pero VW todavia no habilito la venta.
      const blq = bloqueoBySerie[String(u.serie || "").trim().toUpperCase()];
      if (blq) row.bloqueo = blq;
      // gcia solo para admin (ver bloque de credenciales arriba).
      if (includeGcia) {
        row.gcia_actual = gcia_actual;
        row.gcia_vigente = gcia_vigente;
        const inc = incBySerie[row.serie.toUpperCase()];
        if (inc) { row.inc_chasis = inc.monto; row.inc_chasis_nota = inc.nota; }
      }
      out.push(row);
    }

    // Orden: por modelo, y dentro del modelo del mas viejo al mas nuevo (prioriza unidades antiguas).
    out.sort((a, b) => {
      if (a.modelo !== b.modelo) return a.modelo.localeCompare(b.modelo);
      const fa = a.fecha_factura ? Date.parse(a.fecha_factura) : Infinity;
      const fb = b.fecha_factura ? Date.parse(b.fecha_factura) : Infinity;
      return fa - fb;
    });

    // Rotacion por modelo (los "comparativos" del Baratito: vendidos por mes,
    // stock para meses-de-stock y dias en venderse). Sale del MISMO snapshot que
    // los precios -> mismos numeros que el panel. Sensible: solo admin (gcia).
    let rotacion: Record<string, any> | undefined;
    if (includeGcia) {
      rotacion = {};
      for (const nc of new Set(out.map((r) => r.nombreCorto))) {
        const p = priceByNc[nc as string];
        if (!p) continue;
        rotacion[nc as string] = {
          stock: Number(p.stock) || 0,
          ventasPorMes: p.ventasPorMes || {},
          diasVenta: p.diasVenta || null,
        };
      }
    }

    // Reparto (stock virtual): unidades que VW ya nos asigno en el reparto del
    // mes pero que TODAVIA no entraron a Oversoft (no son stock fisico ni "a
    // recibir"). Se excluyen las que ya figuran en Oversoft.
    //
    // Se devuelve en DOS formas:
    //   - `reparto`      : agregado modelo -> {disponibles / pedidas} -> color -> cantidad.
    //                      Responde "¿puedo reponer este modelo?" (bloque del admin).
    //   - `repartoUnidades`: una fila POR UNIDAD, con el mismo shape que `unidades`.
    //                      El vendedor las elige como si fueran chasis de stock para
    //                      pedir mejora de precio (mismo criterio que Baratito, que
    //                      publica precio de modelos con stock fisico 0).
    //
    // Desde 2026-08 va para TODOS los roles (antes era solo admin): sin esto el
    // vendedor no podia consultar un auto que no esta fisicamente pero que si esta
    // asignado y con precio puesto (ej. Vento GLI, Amarok TDI AT 4x2). La ganancia
    // sigue blindada: solo se adjunta si includeGcia.
    let reparto: Record<string, any> | undefined;
    const repartoUnidades: any[] = [];
    // Se llenan dentro del bloque de reparto y se reusan despues para la paleta.
    let repRowsAll: any[] = [];
    let colorNameFn: (cod: string) => string = (c) => c || "(sin color)";
    // Catalogo de colores VIGENTE de VW (tabla reparto_colores + la base hardcodeada).
    // Es la unica lista con los nombres que VW usa HOY. El historico de Oversoft
    // arrastra nombres de catalogos viejos que son la MISMA pintura con otro nombre
    // ("Candy White"/"Blanco Candy" = Blanco Cristal, "Plata Metalizada" = Plata
    // Pirita), y ofrecerselos al cliente seria ofrecerle un color que no existe.
    const catalogoColorVw = new Set<string>(Object.values(REPARTO_COLORES_BASE).map(normColor));
    {
      try {
        const repRows = await rest(W, SUPA_KEY, "/reparto_vw?select=vin,descripcion,color_codigo,estado_compra,periodo&limit=8000");
        repRowsAll = repRows;
        if (repRows.length) {
          // "Disponibles para pedir" = solo el reparto del MES EN CURSO (la
          // asignacion vigente de VW; la de meses pasados ya no se puede pedir).
          // OJO: antes esto era "el periodo mas nuevo que haya en la tabla", y al
          // cambiar el mes el reparto viejo seguia vivo — el 1ro se ofrecian autos
          // de la asignacion del mes anterior, que VW ya no da. Ahora, cuando cambia
          // el mes, no hay NADA para ofrecer hasta que se cargue el reparto nuevo.
          // "Ya pedidas / en camino" (comprado u ok) = de cualquier periodo,
          // mientras no hayan entrado a Oversoft todavia (esas SI son nuestras).
          const perVigente = hoyAR().slice(0, 7);
          const PEDIDA = new Set(["comprado", "ok"]);
          const vigentes = repRows.filter((r: any) =>
            String(r.periodo || "") === perVigente || PEDIDA.has(String(r.estado_compra || "").toLowerCase()));
          // Facturadas por VW (compras_vw, carga de Valeria) que NO pasaron por el reparto
          // (compra directa, alta del zonal) y todavia no entraron a Oversoft: tambien son
          // nuestras. Fer, 26-11-2026: "todo lo que ya compre y VW me mando el mail quiero
          // que se contemple". Entran como "pedida" con el modelo y color de la factura.
          // Ventana de 120 dias para no revivir filas viejas sin serie en Oversoft.
          try {
            const desde = new Date(Date.now() - 120 * 86400000).toISOString().slice(0, 10);
            const fact = await rest(W, SUPA_KEY, `/compras_vw?select=serie,modelo_valeria,color,created_at&created_at=gte.${desde}&limit=2000`);
            const yaRep = new Set(repRows.map((r: any) => String(r.vin || "").toUpperCase().slice(-8)));
            for (const f of fact) {
              const s8 = String(f.serie || "").trim().toUpperCase();
              if (!s8 || s8.startsWith("MAN-") || s8.length !== 8 || yaRep.has(s8)) continue;
              vigentes.push({ vin: s8, descripcion: f.modelo_valeria, color_codigo: String(f.color || "").trim(), estado_compra: "comprado", periodo: "factura" });
            }
          } catch (_) { /* sin compras_vw seguimos con el reparto solo */ }

          // Nombres de color (codigo VW -> nombre); DB pisa la base.
          const coloresRep: Record<string, string> = {};
          try {
            for (const c of await rest(W, SUPA_KEY, "/reparto_colores?select=codigo,nombre&limit=2000")) {
              if (c.codigo) coloresRep[String(c.codigo)] = String(c.nombre || "").trim();
            }
          } catch (_) { /* usamos solo la base */ }
          const colorName = (cod: string) => coloresRep[cod] || REPARTO_COLORES_BASE[cod] || cod || "(sin color)";
          colorNameFn = colorName;
          for (const n of Object.values(coloresRep)) if (n) catalogoColorVw.add(normColor(n));

          // Excluir las que YA estan en Oversoft (por serie = ultimos 8 del VIN):
          // esas ya las cuenta el stock fisico / a recibir.
          const serieDe = (vin: string) => String(vin || "").toUpperCase().slice(-8);
          const seriesRep = [...new Set(vigentes.map((r: any) => serieDe(r.vin)).filter(Boolean))];
          const enOv = new Set<string>();
          for (let i = 0; i < seriesRep.length; i += 60) {
            const lote = seriesRep.slice(i, i + 60).map((s) => '"' + s + '"').join(",");
            try {
              for (const u of await rest(OV_URL!, OV_KEY!, `/unidades?select=serie&serie=in.(${encodeURIComponent(lote)})`)) {
                enOv.add(String(u.serie || "").toUpperCase());
              }
            } catch (_) { /* si falla, no excluimos ese lote */ }
          }

          // Reservadas para una PV vendida sin unidad (pv_sin_unidad.serie_reservada, la
          // mantiene el portal cada 15'): ya estan vendidas, no se ofrecen (Fer, 22-12-2026).
          const reservadas = new Set<string>();
          try {
            for (const p of await rest(W, SUPA_KEY, "/pv_sin_unidad?select=serie_reservada&serie_reservada=not.is.null")) {
              reservadas.add(String(p.serie_reservada || "").trim().toUpperCase());
            }
          } catch (_) { /* si falla, no excluimos nada */ }

          const rep: Record<string, any> = {};
          const vistas = new Set<string>();                   // una fila por serie (un VIN puede repetirse entre periodos)
          for (const r of vigentes) {
            const serie = serieDe(r.vin);
            if (!serie || enOv.has(serie)) continue;          // ya entro a Oversoft -> stock real
            if (reservadas.has(serie)) continue;              // vendida a una PV que espera esta unidad
            if (vistas.has(serie)) continue;
            vistas.add(serie);
            const nc = ncByNorm[ntrim(r.descripcion)];
            if (!nc) continue;                                // no matchea catalogo -> lo salteamos
            const esPedida = PEDIDA.has(String(r.estado_compra || "").toLowerCase());
            // pendiente/elegida solo cuenta como "disponible" si es del reparto vigente
            if (!esPedida && String(r.periodo || "") !== perVigente) continue;
            const price = priceByNc[nc];
            const friendly = price ? (price.modelo || nc) : nc;
            if (!rep[friendly]) rep[friendly] = { modelo: friendly, nombreCorto: nc, total: 0, disponibles: { total: 0, colores: {} }, pedidas: { total: 0, colores: {} } };
            const bucket = esPedida ? rep[friendly].pedidas : rep[friendly].disponibles;
            const col = colorName(String(r.color_codigo || "").trim());
            bucket.total++;
            bucket.colores[col] = (bucket.colores[col] || 0) + 1;
            rep[friendly].total++;

            // Fila por unidad para el selector del vendedor. Sin precio del motor no
            // se puede analizar la consulta -> la dejamos solo en el agregado.
            if (!price) continue;
            // Fer, 23-12-2026: "yo quiero que los precios sirvan de referencia solo cuando la
            // unidad se ofrece en ofertas" / "que en el reparto no aparezca mas nada". La unidad
            // del reparto que todavia NO se compro (a_pedir) no se ofrece al vendedor: queda solo
            // en el agregado del admin. La ya comprada (pedida) sigue, como A RECIBIR.
            if (!esPedida) continue;
            const oferta_baratito = Number(price.precioOferta) || 0;
            const gcia_actual = Number(price.gananciaPct) || 0;
            const precio_lista = Number(price.lista) || 0;
            const dto_baratito = Number(price.dtoTG) || 0;
            // Precio especial por chasis: raro en reparto (la unidad todavia no existe
            // en el panel), pero si esta cargado tiene que ganar igual que en stock.
            const espR = espBySerie[serie];
            const tieneEspR = espR && Number(espR.precio) > 0;
            const oferta_vigenteR = tieneEspR ? Number(espR.precio) : oferta_baratito;
            const rowR: any = {
              serie,
              modelo: friendly,
              nombreCorto: nc,
              familia: price.familia || null,
              color: col,
              libre: true,
              aRecibir: false,
              enReparto: true,
              // "pedida" = ya comprada a VW / en camino; "a_pedir" = asignada y todavia
              // se puede pedir. Las dos son vendibles, cambia solo el cartel.
              estadoReparto: esPedida ? "pedida" : "a_pedir",
              fecha_factura: null,
              precio_lista,
              oferta_baratito,
              dto_baratito,
              oferta_vigente: oferta_vigenteR,
              fuente_oferta: tieneEspR ? "unidad" : "baratito",
            };
            // Trabada: la unidad puede estar trabada desde antes de entrar a
            // Oversoft (llega la factura antes que el auto), asi que el cartel
            // tiene que salir ya en el reparto.
            const blqR = bloqueoBySerie[String(serie).trim().toUpperCase()];
            if (blqR) rowR.bloqueo = blqR;
            if (includeGcia) {
              rowR.gcia_actual = gcia_actual;
              rowR.gcia_vigente = gciaConIncChasis(
                tieneEspR ? gciaEnOferta(gcia_actual, precio_lista, oferta_baratito, oferta_vigenteR) : gcia_actual,
                precio_lista, serie,
              );
              const incR = incBySerie[String(serie).toUpperCase()];
              if (incR) { rowR.inc_chasis = incR.monto; rowR.inc_chasis_nota = incR.nota; }
            }
            repartoUnidades.push(rowR);
          }
          repartoUnidades.sort((a, b) =>
            a.modelo !== b.modelo ? a.modelo.localeCompare(b.modelo) : a.color.localeCompare(b.color));
          reparto = rep;
        }
      } catch (_) { /* reparto es opcional; nunca rompe el stock */ }
    }

    // ================= PALETA DE COLORES POR MODELO =================
    // Que colores existen de verdad para cada modelo, con cuantas unidades tuvimos y
    // cuando fue la ultima. Union de dos fuentes:
    //   - Oversoft (~18 meses de unidades, en cualquier estado) -> lo que nos facturaron.
    //   - reparto_vw (todos los periodos)                       -> lo que VW nos asigno.
    // Es la lista que ve el vendedor cuando pide un color que hoy no tenemos, y la que
    // le dice al admin "de esa combinacion tuvimos N, la ultima el <fecha>".
    // Cada color guarda por separado cuantas veces nos lo FACTURARON (Oversoft +
    // compras_vw) y cuantas VW nos lo OFRECIO en un reparto. No es lo mismo: un color
    // que solo aparece ofrecido nunca lo tuvimos, pero VW lo produce para nosotros.
    // `vw` = el nombre matchea el catalogo de colores vigente de VW. El front solo
    // ofrece los que tienen vw=true; el resto queda en el payload para depurar.
    type PalEntry = { color: string; n: number; nFact: number; nRep: number; ultima: string | null; vw: boolean };
    const paletaAcc: Record<string, Record<string, PalEntry>> = {};
    const addPaleta = (nc: string, color: string, fecha: string | null, tipo: "fact" | "rep") => {
      if (!nc || !color) return;
      const k = normColor(color);
      if (!k) return;
      const porNc = (paletaAcc[nc] ||= {});
      const e = (porNc[k] ||= { color, n: 0, nFact: 0, nRep: 0, ultima: null, vw: catalogoColorVw.has(k) });
      e.n++;
      if (tipo === "fact") e.nFact++;
      else e.nRep++;
      if (fecha && (!e.ultima || fecha > e.ultima)) e.ultima = fecha;
    };
    for (const h of hist as any[]) { // unidades de Oversoft (facturadas)
      const nc = resolveNc(String(h.modelo || "").trim(), String(h.serie || "").trim());
      if (!nc) continue;
      const col = colorById[String(h.color)];
      if (!col) continue;
      addPaleta(nc, col, h.fechadepedido ? String(h.fechadepedido).slice(0, 10) : null, "fact");
    }
    for (const r of comprasColor as any[]) { // facturas de VW (carga de Valeria)
      const nc = ncByNorm[ntrimDesc(r.modelo_valeria)] || ncByNorm[ntrimDesc(r.modelo_oversoft)];
      if (!nc || !r.color) continue;
      addPaleta(nc, String(r.color), r.fecha_factura ? String(r.fecha_factura).slice(0, 10) : null, "fact");
    }
    for (const r of repRowsAll) { // reparto_vw: lo que VW nos ofrecio
      const nc = ncByNorm[ntrim(r.descripcion)];
      if (!nc) continue;
      // El periodo es "YYYY-MM": lo llevamos a fecha para poder comparar con el historico.
      const per = String(r.periodo || "");
      addPaleta(nc, colorNameFn(String(r.color_codigo || "").trim()), /^\d{4}-\d{2}$/.test(per) ? per + "-01" : null, "rep");
    }
    for (const r of portalRep as any[]) { // oferta de reparto del Sheet
      const nc = ncByNorm[ntrimDesc(r.modelo)];
      if (!nc || !r.color) continue;
      addPaleta(nc, String(r.color), null, "rep");
    }
    const paleta: Record<string, any[]> = {};
    for (const nc of Object.keys(paletaAcc)) {
      paleta[nc] = Object.values(paletaAcc[nc]).sort((a, b) => b.n - a.n || a.color.localeCompare(b.color));
    }

    // ================= CATALOGO COMPLETO =================
    // TODOS los modelos con precio publicado, tengan o no unidades. Sin esto, un modelo
    // sin stock ni reparto (hoy 20 de 48) no se puede ni nombrar en una consulta.
    const catalogoModelos = modelosSnap
      .filter((m: any) => m && m.nombreCorto)
      .map((m: any) => {
        const row: any = {
          modelo: m.modelo || m.nombreCorto,
          nombreCorto: m.nombreCorto,
          familia: m.familia || null,
          precio_lista: Number(m.lista) || 0,
          oferta_baratito: Number(m.precioOferta) || 0,
          dto_baratito: Number(m.dtoTG) || 0,
        };
        if (includeGcia) row.gcia_actual = Number(m.gananciaPct) || 0;
        return row;
      });

    // ================= PREVENTAS YA VENDIDAS =================
    // Para el circuito "la unidad ya se vendio y recien ahora el cliente pide pagar
    // una parte por transferencia". El vendedor no elige un modelo del stock: elige
    // una venta SUYA ya hecha, y el precio no se pide — sale de Oversoft.
    //
    // OJO con el precio: `preventas.precioventa` es el precio del AUTO, SIN flete y
    // formulario. Verificado el 10-09-2026 contra el contable de varias PVs, donde
    // totalPlan - precioventa da exactamente 1.110.000 (1.300.000 desde el 02/10/2026). Como todo lo demas de esta
    // pantalla (ofertas, consultas) va CON FyF, se devuelven los dos numeros y el
    // comparable es `precio_con_fyf`.
    let preventasVendidas: any[] | undefined;
    let preventasAviso: string | undefined;
    if (pedirPreventas && !autenticado) {
      // Ni la lista vacia sale sin credenciales validas: que el que prueba con la
      // anon key no pueda ni enumerar usuarios.
      preventasVendidas = [];
      preventasAviso = "No se pudo verificar tu usuario. Cerrá sesión y volvé a entrar.";
    } else if (pedirPreventas) {
      try {
        // Cada vendedor ve SOLO lo suyo. Un gerente o un admin puede ver todas, y
        // puede pedir las de un vendedor puntual con `comoVendedor` (es como carga
        // una consulta por otro). Un vendedor comun que pida las de otro recibe las
        // suyas igual: el objetivo se ignora si no tiene mando.
        const esMando = rolesReq.includes("gerente") || rolesReq.includes("admin");
        const objetivo = (esMando && comoVendedorReq) ? comoVendedorReq : usuarioReq;

        // Vendedorid(s) del vendedor objetivo. Uno puede tener varios (el normal y el
        // de Autoahorro: Loisi es 6 y 141, Castro 5 y 140): valen todos.
        const mapeos = await rest(
          W, SUPA_KEY,
          `/pv_vendedores_map?select=vendedorid&usuario=ilike.${encodeURIComponent(objetivo)}`,
        ).catch(() => []);
        const vendedorIds = (mapeos || []).map((m: any) => Number(m.vendedorid)).filter(Boolean);

        // Sin mapeo: un gerente/admin ve todas (es lo util para cargar por otro), pero
        // un vendedor NO ve nada. Media docena de vendedores activos no estan mapeados
        // todavia, y antes de este chequeo veian las ventas de todo el salon.
        if (!vendedorIds.length && !esMando) {
          preventasVendidas = [];
          preventasAviso = "Tu usuario todavía no está vinculado a un vendedor del sistema, " +
            "así que no puedo mostrarte tus ventas. Avisale a gerencia.";
          throw new Error("__sin_mapeo__");
        }

        const desde = new Date(Date.now() - PREVENTAS_DIAS * 86400000).toISOString().slice(0, 10);
        const filtroVend = vendedorIds.length
          ? `&vendedorid=in.(${vendedorIds.join(",")})`
          : "";
        const pvs = await rest(
          OV_URL!, OV_KEY!,
          "/preventas?select=numero,fecha,vendedorid,unidadid,modelo,precioventa" +
          "&anulada=not.is.true&tipopv=eq.O" +
          `&fecha=gte.${desde}${filtroVend}&order=fecha.desc&limit=200`,
        );

        // Serie y color de la unidad de cada PV (el codigo de modelo solo no alcanza
        // para desambiguar los trims que comparten codigo-base).
        const uids = [...new Set((pvs || []).map((x: any) => x.unidadid).filter(Boolean))];
        const uniPv: Record<string, any> = {};
        for (let i = 0; i < uids.length; i += 100) {
          const lote = await rest(
            OV_URL!, OV_KEY!,
            `/unidades?select=unidadid,serie,color&unidadid=in.(${uids.slice(i, i + 100).join(",")})`,
          ).catch(() => []);
          for (const u of lote || []) uniPv[String(u.unidadid)] = u;
        }

        // Consultas que ya existen para esas PVs: para no pedir dos veces lo mismo.
        const nums = (pvs || []).map((x: any) => normPv(String(x.numero || ""))).filter(Boolean);
        const yaCon: Record<string, any> = {};
        if (nums.length) {
          const lista = nums.map((n: string) => `"${n}"`).join(",");
          const cons = await rest(
            W, SUPA_KEY,
            `/consultas_0km?select=id,preventa,estado,origen&preventa=in.(${encodeURIComponent(lista)})`,
          ).catch(() => []);
          for (const c of cons || []) if (c.preventa) yaCon[String(c.preventa)] = c;
        }

        preventasVendidas = (pvs || []).map((x: any) => {
          const u = uniPv[String(x.unidadid)] || {};
          const serie = String(u.serie || "").trim();
          const nc = resolveNc(String(x.modelo || "").trim(), serie);
          const price = nc ? priceByNc[nc] : null;
          const sinFyf = Number(x.precioventa) || 0;
          const norm = normPv(String(x.numero || ""));
          const ya = yaCon[norm] || null;
          return {
            preventa: norm,
            numeroOv: String(x.numero || "").trim(),
            fecha: String(x.fecha || "").slice(0, 10),
            serie,
            color: colorById[String(u.color)] || null,
            nombreCorto: nc,
            modelo: price ? (price.modelo || nc) : null,
            precio_sin_fyf: sinFyf,
            precio_con_fyf: sinFyf > 0 ? sinFyf + fyfDePv(x.fecha) : 0,
            precio_lista: price ? Number(price.lista) || 0 : 0,
            oferta_baratito: price ? Number(price.precioOferta) || 0 : 0,
            consulta_id: ya ? ya.id : null,
            consulta_estado: ya ? ya.estado : null,
          };
        }).filter((r: any) => r.preventa && r.precio_sin_fyf > 0);
      } catch (e) {
        if (String((e as any)?.message) !== "__sin_mapeo__") {
          preventasVendidas = [];
          console.error("[preventasVendidas]", String(e));
        }
      }
    }

    // Costo REAL de compra por chasis (pedido de Fer, 16-nov-2026): para aprobar un
    // precio viendo cuánto costó de verdad la unidad y cuánto deja en dólar blue.
    // Mismo cálculo que el tilde "vs histórico" del Baratito (portal-precios,
    // src/lib/costoHistorico.ts) — si se toca uno, tocar el otro:
    //   costo real = (NETO de la factura VW − gastos VW por unidad) × (1+IVA) − whosale
    //   de ESA compra. Fuera del costo (19-nov-2026, caso Amarok VA002847): las
    //   percepciones de IIBB 0,6% e IVA 3%/1,5% (pagos a cuenta) y los gastos de VW
    //   (flete/adm./seguro, los cubre el FyF que la venta no cuenta). Gastos = neto −
    //   costo de lista del modelo en el mes de la factura; fuera de rango, fijo de la gama.
    //   Whosale: NC/ND netas de
    //   Oversoft detcash OKM; respaldo monica_whosale; esperado de la circular si la
    //   NC está pendiente ≤35 días). Dólar: blue del día de pago a VW (o de la factura).
    // Va con la fórmula del modelo (`sim_gcia`) y el whosale de hoy (`who_hoy`) para
    // que el front calcule la venta SIN whosale (ya está en el costo) a cualquier precio.
    // Solo admin (includeGcia): es costo, igual que la ganancia.
    if (includeGcia) {
      try {
        const todas = [...out, ...repartoUnidades];
        const series = [...new Set(todas.map((r) => String(r.serie || "").trim().toUpperCase()).filter(Boolean))];
        const okm: Record<string, any[]> = {};
        for (let i = 0; i < series.length; i += 40) {
          const lote = encodeURIComponent(series.slice(i, i + 40).map((s) => `"${s}"`).join(","));
          for (const r of await rest(OV_URL!, OV_KEY!, `/detcash?select=referencia,fecha,importe,sujetoretganan,comprobante&motivo=eq.OKM&referencia=in.(${lote})`)) {
            const s = String(r.referencia || "").trim().toUpperCase();
            (okm[s] ||= []).push(r);
          }
        }
        const pag = async (path: string) => {
          const all: any[] = [];
          for (let off = 0; off < 20000; off += 1000) {
            const ch = await rest(W, SUPA_KEY, `${path}&limit=1000&offset=${off}`);
            all.push(...ch);
            if (ch.length < 1000) break;
          }
          return all;
        };
        const [comprasH, monicaW, whoInc, blueRows, listasH] = await Promise.all([
          pag("/compras_vw?select=serie,mes,fecha_fc,fecha_pago_vw,neto"),
          pag("/monica_whosale?select=serie,monto_neto").catch(() => []),
          pag("/incentivos?select=mes,nombre_corto,monto_civa&tipo=eq.whosale"),
          pag("/cotizaciones_dolar?select=fecha,venta&fuente=eq.blue&order=fecha"),
          pag("/precios_lista?select=mes,modelo,costo_concesionario"),
        ]);
        const costoListaDe: Record<string, number> = {};
        for (const p of listasH) costoListaDe[`${p.mes}|${p.modelo}`] = Number(p.costo_concesionario) || 0;
        // Gemelo de gastosVwFijos (portal-precios src/lib/costoHistorico.ts).
        const gastosVwFijos = (nc: string | null) => {
          const n = String(nc || "").toLowerCase();
          if (/amarok|tiguan|vento|taos/.test(n)) return 573353;
          if (/polo|virtus|saveiro/.test(n)) return 505000;
          return 513343;
        };
        let blueHoy: { fecha: string; venta: number } | null = null;
        try {
          const r = await fetch("https://dolarapi.com/v1/dolares/blue", { headers: { "User-Agent": "Mozilla/5.0" } });
          if (r.ok) {
            const j = await r.json();
            if (Number(j.venta) > 0) blueHoy = { fecha: hoyAR(), venta: Number(j.venta) };
          }
        } catch (_) { /* cae al último de la tabla */ }
        const serieBlue = blueRows.filter((r: any) => Number(r.venta) > 0).map((r: any) => ({ fecha: String(r.fecha), venta: Number(r.venta) }));
        if (!blueHoy && serieBlue.length) blueHoy = serieBlue[serieBlue.length - 1];
        const blueDel = (f: string): number | null => {
          let lo = 0, hi = serieBlue.length - 1, res: number | null = null;
          while (lo <= hi) {
            const mid = (lo + hi) >> 1;
            if (serieBlue[mid].fecha <= f) { res = serieBlue[mid].venta; lo = mid + 1; } else hi = mid - 1;
          }
          return res;
        };
        const MESES_C = ["ene", "feb", "mar", "abr", "may", "jun", "jul", "ago", "sep", "oct", "nov", "dic"];
        const MESES_L = ["enero", "febrero", "marzo", "abril", "mayo", "junio", "julio", "agosto", "septiembre", "octubre", "noviembre", "diciembre"];
        // compras_vw: fechas ISO, '28-abr' o '24/04' (el año sale de `mes`, 'abril-26').
        const fechaCompra = (v: unknown, mes: unknown): string | null => {
          const s = String(v ?? "").trim().toLowerCase();
          if (!s) return null;
          if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
          const m = s.match(/^(\d{1,2})[-/ ]([a-z]{3}|\d{1,2})$/);
          if (!m) return null;
          const mi = /^\d+$/.test(m[2]) ? Number(m[2]) - 1 : MESES_C.indexOf(m[2]);
          if (mi < 0 || mi > 11) return null;
          const mm = String(mes ?? "").trim().toLowerCase().match(/^([a-z]+)-(\d{2})$/);
          if (!mm) return null;
          let anio = 2000 + Number(mm[2]);
          const mc = MESES_L.indexOf(mm[1]);
          if (mc >= 0 && mi < mc) anio += 1;
          return `${anio}-${String(mi + 1).padStart(2, "0")}-${m[1].padStart(2, "0")}`;
        };
        const compraDe: Record<string, any> = {};
        for (const c of comprasH) compraDe[String(c.serie || "").trim().toUpperCase()] = c;
        const monDe: Record<string, number> = {};
        for (const m of monicaW) monDe[String(m.serie || "").trim().toUpperCase()] = Number(m.monto_neto) || 0;
        const whoPorMes: Record<string, Record<string, number>> = {};
        for (const r of whoInc) (whoPorMes[r.mes] ||= {})[r.nombre_corto] = Number(r.monto_civa) || 0;
        const mesesWho = Object.keys(whoPorMes).sort();
        const whoEsperado = (mes: string, nc: string | null) => {
          for (let i = mesesWho.length - 1; i >= 0; i--) if (mesesWho[i] <= mes) return nc ? (whoPorMes[mesesWho[i]][nc] || 0) : 0;
          return 0;
        };
        const hoy = hoyAR();
        for (const row of todas) {
          const s = String(row.serie || "").trim().toUpperCase();
          const p = row.nombreCorto ? priceByNc[row.nombreCorto] : null;
          if (!s || !p || !p.sim) continue;
          const iva = Number(p.sim.iva) || 0.21;
          row.sim_gcia = p.sim;
          row.who_hoy = Number(p.incentivos?.whosale) || 0;
          const regs = okm[s] || [];
          const fcs = regs.filter((r) => String(r.comprobante || "").startsWith("FC"));
          const notas = regs.filter((r) => !String(r.comprobante || "").startsWith("FC"));
          const c = compraDe[s];
          let fc = 0;
          let netoFc = 0;
          let fechaFc: string | null = null;
          if (fcs.length) {
            fc = -fcs.reduce((a, r) => a + Number(r.importe), 0);
            netoFc = -fcs.reduce((a, r) => a + Number(r.sujetoretganan || 0), 0);
            fechaFc = fcs.map((r) => String(r.fecha).slice(0, 10)).sort()[0];
            if (!(netoFc > 0) && c && Number(c.neto) > 0) netoFc = Number(c.neto);
          } else if (c && Number(c.neto) > 0) {
            netoFc = Number(c.neto);
            fc = netoFc * (1 + iva);
            fechaFc = fechaCompra(c.fecha_fc, c.mes);
          }
          if (!(netoFc > 0) && fc > 0) netoFc = fc / (1 + iva);
          if (!(fc > 0)) {
            // Sin factura de VW todavía (reparto / a recibir): el front estima con la lista de hoy.
            row.costo_hist = { sinFactura: true, blueHoy: blueHoy?.venta ?? null, fechaBlueHoy: blueHoy?.fecha ?? null };
            continue;
          }
          const cobrado = Math.max(notas.reduce((a, r) => a + Number(r.importe), 0), (monDe[s] || 0) * (1 + iva));
          const esperado = whoEsperado((fechaFc || hoy).slice(0, 7), row.nombreCorto);
          let who = 0;
          let whoForma = "no_aplica";
          if (cobrado > 1000) { who = cobrado; whoForma = "nc"; }
          else if (esperado > 0) {
            const dias = fechaFc ? (Date.parse(hoy) - Date.parse(fechaFc)) / 86400000 : 0;
            if (dias <= 35) { who = esperado; whoForma = "pendiente"; } else whoForma = "sin_nc";
          }
          const costoLista = row.nombreCorto && fechaFc ? costoListaDe[`${fechaFc.slice(0, 7)}|${row.nombreCorto}`] || 0 : 0;
          const medido = costoLista > 0 ? netoFc - costoLista / (1 + iva) : NaN;
          const gastosForma = medido >= 300000 && medido <= 900000 ? "lista" : "estimado";
          const gastosVw = Math.round(gastosForma === "lista" ? medido : gastosVwFijos(row.nombreCorto));
          const fechaPago = c ? fechaCompra(c.fecha_pago_vw, c.mes) : null;
          const fechaDolar = fechaPago || fechaFc;
          row.costo_hist = {
            sinFactura: false,
            fcCiva: Math.round(fc),
            netoFc: Math.round(netoFc),
            gastosVw,
            gastosForma,
            percepciones: Math.max(0, Math.round(fc - netoFc * (1 + iva))),
            whoCiva: Math.round(who),
            whoForma,
            whoEsperadoCiva: Math.round(esperado),
            costoRealCiva: Math.round((netoFc - gastosVw) * (1 + iva) - who),
            fechaFc,
            fechaPago,
            fechaDolar,
            blueCompra: fechaDolar ? blueDel(fechaDolar) : null,
            blueHoy: blueHoy?.venta ?? null,
            fechaBlueHoy: blueHoy?.fecha ?? null,
          };
        }
      } catch (e) {
        console.error("[costo_hist]", String(e));
      }
    }

    // Patenta este mes / el que viene (Fer, 1-12-2026): el % sobre lista que se suma si el
    // cliente patenta el mes siguiente. Lo carga Fer en el Baratito (app_config
    // recargo_patenta_mes_siguiente, fraccion). Misma regla que /ofertas del portal:
    // precio mes siguiente = precio de hoy + pct x precio de lista. null = un solo precio.
    // + Excepcion por modelo (Fer, 4-12-2026): precio del mes siguiente cargado a mano en el
    // Baratito (portal_precio_patenta_mes, mes = YYYY-MM del patentamiento). Se manda como
    // pct EQUIVALENTE sobre lista ((precio - oferta de hoy) / lista) en `porModelo`, clave
    // modelo y nombreCorto, asi la consulta sigue con la misma cuenta pct x lista.
    let patentaMes: { pct: number; mesActual: string; mesSiguiente: string; porModelo?: Record<string, number> } | null = null;
    try {
      const rp = await rest(W, SUPA_KEY, "/app_config?clave=eq.recargo_patenta_mes_siguiente&select=valor&limit=1");
      let pct = Number(String(rp?.[0]?.valor ?? "").replace(",", "."));
      if (!(Number.isFinite(pct) && pct > 0 && pct < 0.5)) pct = 0;
      const [yy, mm] = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Argentina/Buenos_Aires", year: "numeric", month: "numeric" })
        .format(new Date()).split("-").map(Number);
      const claveSig = mm === 12 ? `${yy + 1}-01` : `${yy}-${String(mm + 1).padStart(2, "0")}`;
      const manuales = await rest(W, SUPA_KEY, `/portal_precio_patenta_mes?select=modelo,precio&mes=eq.${claveSig}`).catch(() => []);
      const porModelo: Record<string, number> = {};
      for (const f of manuales || []) {
        const nk = (t: any) => String(t ?? "").trim().toLowerCase();
        const c = catalogoModelos.find((x: any) => nk(x.modelo) === nk(f.modelo) || nk(x.nombreCorto) === nk(f.modelo));
        const precio = Number(f.precio) || 0;
        if (!c || !(c.precio_lista > 0) || !(c.oferta_baratito > 0) || !(precio > 0)) continue;
        const eq = (precio - c.oferta_baratito) / c.precio_lista;
        porModelo[c.modelo] = eq;
        porModelo[c.nombreCorto] = eq;
        porModelo[f.modelo] = eq;
      }
      if (pct > 0 || Object.keys(porModelo).length > 0) {
        const MESES = ["enero", "febrero", "marzo", "abril", "mayo", "junio", "julio", "agosto", "septiembre", "octubre", "noviembre", "diciembre"];
        patentaMes = { pct, mesActual: MESES[mm - 1], mesSiguiente: MESES[mm % 12], porModelo };
        // Regla de Fer (18-12-2026): mientras no se llegue a la meta de operaciones del mes,
        // NO se aceptan consultas patentando el mes siguiente. La cuenta la hace el cron del
        // portal (app_config regla_mes_siguiente); la base igual rechaza el insert (trigger).
        try {
          const rg = await rest(W, SUPA_KEY, "/app_config?clave=eq.regla_mes_siguiente&select=valor&limit=1");
          const v = JSON.parse(String(rg?.[0]?.valor ?? "null"));
          const claveHoy = `${yy}-${String(mm).padStart(2, "0")}`;
          if (v && v.mes === claveHoy && Number(v.meta) > 0 && Number(v.faltan) > 0) {
            (patentaMes as any).bloqueado = { meta: Number(v.meta), llevamos: Number(v.llevamos) || 0, faltan: Number(v.faltan) };
          }
        } catch (_) { /* sin regla */ }
        // Fer, 21-12-2026: "todo patentando enero". app_config patenta_principal = "AAAA-MM" del
        // mes en que se prendio; solo vale ese mes (en enero se apaga solo).
        try {
          const pp = await rest(W, SUPA_KEY, "/app_config?clave=eq.patenta_principal&select=valor&limit=1");
          const claveHoy = `${yy}-${String(mm).padStart(2, "0")}`;
          if (String(pp?.[0]?.valor ?? "").trim() === claveHoy) (patentaMes as any).principal = true;
        } catch (_) { /* sin principal */ }
      }
    } catch (e) {
      console.error("[patentaMes]", String(e));
    }

    // Precio por chasis cargado YA como precio del mes siguiente (origen 'mes:AAAA-MM' o
    // 'reparto:AAAA-MM', Fer 21-12-2026). /ofertas lo muestra tal cual, sin sumarle el
    // recargo. Aca el front siempre suma pct x lista al elegir "Patenta enero", asi que
    // la oferta de esa unidad se manda en su equivalente de ESTE mes (precio - recargo):
    // al sumarle el recargo vuelve exacto al precio cargado. Antes se le sumaba el recargo
    // encima y la consulta daba ~$1,2M mas que /ofertas (TT399581, VA000568; 22-12-2026).
    if (patentaMes) {
      const [yy2, mm2] = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Argentina/Buenos_Aires", year: "numeric", month: "numeric" })
        .format(new Date()).split("-").map(Number);
      const claveSig2 = mm2 === 12 ? `${yy2 + 1}-01` : `${yy2}-${String(mm2 + 1).padStart(2, "0")}`;
      const pm = patentaMes.porModelo || {};
      for (const r of [...out, ...repartoUnidades]) {
        const e = espBySerie[String(r.serie || "").trim()];
        const org = String(e?.origen || "");
        const mesEsp = org.startsWith("reparto:") ? org.slice(8) : org.startsWith("mes:") ? org.slice(4) : null;
        // Igual que /ofertas (aSig): el chasis con Dto VW con fecha de patentamiento
        // (incentivos_unidad, monto > 0) tampoco suma el recargo.
        const conFechaVw = (incBySerie[String(r.serie || "").trim().toUpperCase()]?.monto || 0) > 0;
        if ((mesEsp !== claveSig2 && !conFechaVw) || r.fuente_oferta !== "unidad" || !(r.precio_lista > 0)) continue;
        const eq = pm[r.modelo] ?? pm[r.nombreCorto] ?? patentaMes.pct;
        if (!eq) continue;
        r.oferta_vigente = Math.round(Number(r.oferta_vigente) - eq * r.precio_lista);
        if (r.gcia_vigente != null) r.gcia_vigente = r.gcia_vigente - eq;
        r.precio_mes_siguiente = Number(e.precio);
      }
    }

    return json({
      ok: true,
      updatedAt: payload.updatedAt || null,
      patentaMes,
      mesUsado: payload.mesUsado || null,
      gciaIncluida: includeGcia,
      count: out.length,
      fisico: out.filter((r) => !r.aRecibir).length,
      aRecibir: out.filter((r) => r.aRecibir).length,
      demoradas: out.filter((r) => r.demora).length,
      sinResolver: sinResolver.length,
      enReparto: repartoUnidades.length,
      unidades: out,
      repartoUnidades,
      catalogoModelos,
      paleta,
      ...(rotacion ? { rotacion } : {}),
      ...(reparto ? { reparto } : {}),
      ...(preventasVendidas ? { preventasVendidas } : {}),
      ...(preventasAviso ? { preventasAviso } : {}),
    });
  } catch (e) {
    return json({ ok: false, error: String(e?.message || e) }, 500);
  }
});
