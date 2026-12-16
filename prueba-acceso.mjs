// Quien entra a Consulta 0KM. Correr:  node prueba-acceso.mjs
//
// Por que existe: la columna `rol` de tasador_usuarios tiene
// CHECK (rol in ('vendedor','admin')) y por lo tanto NUNCA queda vacia: toda
// cuenta del ecosistema guarda rol='vendedor' aunque la persona sea del
// contador para afuera. Hasta el 16/12/2026 elegirModo() ademas remataba con
// "si no tiene ninguno de los tres roles, ponele Vendedor igual", asi que
// cualquiera con una cuenta entraba aca poniendo la URL a mano y podia cargar
// consultas a nombre del concesionario.
//
// Lo que se fija aca: entra el que tiene vendedor, gerente o admin; no entra
// nadie mas; y la puerta de atras de "entrar como" usa el mismo criterio.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const html = readFileSync(new URL('./index.html', import.meta.url), 'utf8')

let ok = 0
const caso = (nombre, fn) => { fn(); ok++; console.log('  ✓', nombre) }

// Se recrea elegirModo() con el codigo REAL del archivo, para que la prueba no
// pueda quedar verde contra una copia que ya no existe.
const i = html.indexOf('function elegirModo() {')
assert.ok(i > -1, 'elegirModo desaparecio')
const fuente = html.slice(i, html.indexOf('\r\n}', i) + 3)

function entra(rolesArr) {
  let entro = null, rechazado = false
  const ctx = {
    currentUser: { rolesArr },
    entrarComo: (m) => { entro = m },
    sinAccesoAConsulta: () => { rechazado = true },
    document: { getElementById: () => ({ textContent: '', innerHTML: '', classList: { remove(){}, add(){} } }) },
  }
  const fn = new Function('currentUser', 'entrarComo', 'sinAccesoAConsulta', 'document',
    fuente + '\nreturn elegirModo()')
  fn(ctx.currentUser, ctx.entrarComo, ctx.sinAccesoAConsulta, ctx.document)
  return { entro, rechazado }
}

console.log('\nLos de siempre entran')
caso('vendedor entra como vendedor', () => {
  assert.deepEqual(entra(['vendedor']), { entro: 'vendedor', rechazado: false })
})
caso('gerente entra como gerente', () => {
  assert.deepEqual(entra(['gerente']), { entro: 'gerente', rechazado: false })
})
caso('admin entra como admin', () => {
  assert.deepEqual(entra(['admin']), { entro: 'admin', rechazado: false })
})
caso('con dos roles se le pregunta cual (no entra solo)', () => {
  const r = entra(['vendedor', 'gerente'])
  assert.equal(r.entro, null)
  assert.equal(r.rechazado, false)
})

console.log('\nLos roles de otras apps NO entran')
for (const roles of [
  ['adm_impuestos'], ['adm_impuestos_lectura'], ['adm_carpetas'], ['adm_cerokm'],
  ['adm_comprobantes'], ['adm_patentamiento'], ['adm_salidas'],
  ['calidad'], ['encuestadora'], ['pcgc_recepcion'], ['adm_entregas'],
  ['f01_admin'], ['f01_owner'], ['chat_admin'], ['accesorios'], ['ahorro'],
  ['tasador_fisico'], ['adm_impuestos', 'calidad', 'adm_carpetas'],
]) {
  caso(JSON.stringify(roles) + ' NO entra', () => {
    const r = entra(roles)
    assert.equal(r.entro, null, 'entro como ' + r.entro)
    assert.equal(r.rechazado, true)
  })
}
caso('sin ningun rol no entra', () => {
  assert.equal(entra([]).rechazado, true)
})

console.log('\nUn rol de Administracion no habilita de arrastre al que ademas vende')
caso('vendedor + adm_impuestos entra (es vendedor de verdad)', () => {
  assert.deepEqual(entra(['vendedor', 'adm_impuestos']), { entro: 'vendedor', rechazado: false })
})

console.log('\nNINGUNO de los 4 caminos de entrada cae en Vendedor por defecto')
// Son cuatro y entran por lugares distintos; cerrar uno solo no alcanza, que es
// justo lo que paso el 16/12: con elegirModo() ya arreglado, "entrar como"
// desde el portal seguia metiendo al contador adentro de la app.
//   1. elegirModo()          login propio con usuario y clave
//   2. impersonacion interna  el boton "entrar como" de la propia app
//   3. SSO del portal         "entrar como" desde titogonzalez.online
//   4. sesion guardada        volver a abrir con la sesion en localStorage
caso('no quedo ningun entrarComo(... || \'vendedor\') en todo el archivo', () => {
  const sueltos = html.match(/entrarComo\([^)]*\|\|[^)]*'vendedor'\)/g) || []
  assert.deepEqual(sueltos, [], 'quedaron caminos que entran como vendedor igual')
})
caso('no quedo ningun entrarComo(... || \'admin\') tampoco', () => {
  const sueltos = html.match(/entrarComo\([^)]*\|\|[^)]*'admin'\)/g) || []
  assert.deepEqual(sueltos, [], 'quedaron caminos que entran como admin igual')
})
caso('el camino del SSO del portal corta si no hay rol valido', () => {
  const i = html.indexOf('const roles = currentUser.rolesArr.filter(r => ROLES_CONSULTA.includes(r))')
  assert.ok(i > -1, 'el camino del SSO ya no filtra por ROLES_CONSULTA')
  assert.match(html.slice(i, i + 500), /if \(!roles\.length\) \{ sinAccesoAConsulta\(\); return true; \}/)
})
caso('el camino de la sesion guardada corta si no hay rol valido', () => {
  const i = html.indexOf('const validos = (currentUser.rolesArr || []).filter')
  assert.ok(i > -1, 'el camino de la sesion guardada ya no filtra')
  assert.match(html.slice(i, i + 400), /if \(!validos\.length\) \{ sinAccesoAConsulta\(\); return; \}/)
})
caso('el modo guardado no vale si no lo respalda un rol de verdad', () => {
  const i = html.indexOf('const validos = (currentUser.rolesArr || []).filter')
  assert.match(html.slice(i, i + 500), /validos\.includes\(sess\.mode\)/)
})
caso('los 4 caminos usan la misma lista ROLES_CONSULTA', () => {
  const usos = (html.match(/ROLES_CONSULTA\.includes/g) || []).length
  assert.ok(usos >= 4, 'solo ' + usos + ' lugares usan ROLES_CONSULTA, deberian ser 4+')
})

console.log('\nEl codigo no tiene el "Vendedor de prepo" ni la puerta de atras')
caso('elegirModo ya no pone Vendedor cuando no hay opciones', () => {
  assert.ok(!/opciones\.length === 0\) opciones\.push/.test(html),
    'volvio el fallback que ponia Vendedor igual')
})
caso('"entrar como" ya no cae en vendedor por defecto', () => {
  assert.ok(!/entrarComo\(rolesValidos\[0\] \|\| 'vendedor'\)/.test(html),
    'volvio la puerta de atras de la impersonacion')
})
caso('los tres roles salen de una sola lista', () => {
  assert.match(html, /const ROLES_CONSULTA = \['vendedor', 'gerente', 'admin'\]/)
  assert.ok(!/\['vendedor','gerente','admin'\]\.includes/.test(html), 'quedo una lista suelta')
})
caso('sinAccesoAConsulta existe y limpia la sesion', () => {
  const j = html.indexOf('function sinAccesoAConsulta()')
  assert.ok(j > -1, 'no esta sinAccesoAConsulta')
  const cuerpo = html.slice(j, j + 900)
  assert.match(cuerpo, /limpiarSesion\(\)/)
  assert.match(cuerpo, /no tiene acceso a Consulta 0KM/)
})

console.log('\n' + ok + ' controles OK\n')
