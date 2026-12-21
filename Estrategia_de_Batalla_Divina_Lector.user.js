// ==UserScript==
// @name         Estrategia de Batalla Divina - Lector
// @namespace    EBD
// @version      4.5.0
// @description  Entrada en el menú lateral de Grepolis: muestra en vivo el hechizo Estrategia de batalla divina y lo envía a la página de la alianza (solo usuarios registrados)
// @match        https://*.grepolis.com/*
// @grant        unsafeWindow
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_deleteValue
// @connect      lrbhjemcpekmbbnospsd.supabase.co
// @run-at       document-idle
// ==/UserScript==

(() => {
    'use strict';

    const SUPABASE_URL = 'https://lrbhjemcpekmbbnospsd.supabase.co';
    const SUPABASE_KEY = 'sb_publishable_thQswsThvXA0pHqIt7wIYg_BtdHBJdo';
    const STORAGE_KEY = 'EBD_hechizo_progreso';
    const SESSION_KEY = 'EBD_sesion';
    const REVISION_MS = 2000;
    const REINTENTO_MS = 30000;

    // ===================== Conexión con la base =====================

    function http(method, url, headers, body) {
        return new Promise((resolve, reject) => {
            GM_xmlhttpRequest({
                method, url, headers,
                data: body === undefined ? undefined : JSON.stringify(body),
                timeout: 20000,
                onload: r => {
                    let json = null;
                    try { json = r.responseText ? JSON.parse(r.responseText) : null; } catch (e) {}
                    resolve({ status: r.status, json });
                },
                onerror: () => reject(new Error('sin_conexion')),
                ontimeout: () => reject(new Error('sin_conexion'))
            });
        });
    }

    const cabecera = token => ({
        'Content-Type': 'application/json',
        'apikey': SUPABASE_KEY,
        ...(token ? { 'Authorization': 'Bearer ' + token } : {})
    });

    function jwt(token) {
        try {
            const p = token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
            return JSON.parse(atob(p));
        } catch (e) { return {}; }
    }

    function sesion() {
        try { return GM_getValue(SESSION_KEY, null); } catch (e) { return null; }
    }
    function guardarSesion(s) { GM_setValue(SESSION_KEY, s); }
    function borrarSesion() { try { GM_deleteValue(SESSION_KEY); } catch (e) {} }

    // Mismo acceso que la página: nick + contraseña contra la cuenta de Estrategia de batalla divina
    async function entrar(nick, clave) {
        const r = await http('POST', SUPABASE_URL + '/functions/v1/account-gateway', cabecera(),
            { action: 'login', username: nick, password: clave });
        if (r.status < 200 || r.status >= 300 || !r.json || !r.json.session) {
            throw new Error('Usuario o contraseña incorrectos.');
        }
        if (r.json.must_change_password === true) {
            throw new Error('Primero cambiá tu contraseña inicial en la página de la alianza.');
        }
        const s = r.json.session;
        guardarSesion({
            access_token: s.access_token,
            refresh_token: s.refresh_token,
            user_id: jwt(s.access_token).sub,
            nick
        });
    }

    async function renovar(s) {
        const r = await http('POST', SUPABASE_URL + '/auth/v1/token?grant_type=refresh_token',
            cabecera(), { refresh_token: s.refresh_token });
        if (r.status !== 200 || !r.json || !r.json.access_token) return null;
        const nueva = {
            ...s,
            access_token: r.json.access_token,
            refresh_token: r.json.refresh_token || s.refresh_token
        };
        guardarSesion(nueva);
        return nueva;
    }

    // Devuelve una sesión válida o null si hay que volver a ingresar
    async function sesionValida() {
        let s = sesion();
        if (!s) return null;
        const exp = jwt(s.access_token).exp || 0;
        if (exp - Date.now() / 1000 < 90) {
            try { s = await renovar(s); } catch (e) { return undefined; }   // sin conexión: reintentar luego
            if (!s) { borrarSesion(); return null; }
        }
        return s;
    }

    // ===================== Envío de datos =====================

    const pendientes = new Map();   // id del hechizo -> {datos, activo}
    let enviando = false;
    let reintento = null;

    function fila(d, activo, userId) {
        return {
            user_id: userId,
            game_world: String(d.mundo || location.hostname.split('.')[0]),
            game_player_id: d.id_jugador || null,
            game_player_name: d.jugador || null,
            casted_power_id: d.id_hechizo,
            power_id: d.power_id || null,
            town_id: d.ciudad || null,
            cast_by_player_id: d.lanzado_por || null,
            points: d.puntos_actuales,
            max_points: d.puntos_maximos,
            percent: d.bonificacion,
            power_type: d.tipo || null,
            power_level: d.nivel,
            ends_at: d.termina_en ? new Date(d.termina_en * 1000).toISOString() : null,
            active: activo
        };
    }

    function programarReintento() {
        if (reintento) return;
        reintento = setTimeout(() => { reintento = null; vaciar(); }, REINTENTO_MS);
    }

    async function vaciar() {
        if (enviando || !pendientes.size) return;
        enviando = true;
        try {
            const s = await sesionValida();
            if (s === undefined) return programarReintento();
            if (s === null) { mostrarPanel(); return; }

            for (const [id, p] of [...pendientes]) {
                const r = await http('POST',
                    SUPABASE_URL + '/rest/v1/battle_power_progress?on_conflict=user_id,game_world,casted_power_id',
                    { ...cabecera(s.access_token), 'Prefer': 'resolution=merge-duplicates,return=minimal' },
                    p.recargar ? { ...fila(p.datos, p.activo, s.user_id), world_id: null, removed: false } : fila(p.datos, p.activo, s.user_id));

                if (r.status >= 200 && r.status < 300) {
                    if (pendientes.get(id) === p) pendientes.delete(id);
                    estadoEnvio = { ok: true, hora: new Date().toLocaleTimeString('es-AR', { hour: '2-digit', minute: '2-digit' }) };
                    dibujarVentana();
                    console.log('[EBD] Guardado en la base:', p.datos.puntos_actuales + '/' + p.datos.puntos_maximos);
                } else if (r.status === 401) {
                    borrarSesion(); mostrarPanel(); return;
                } else {
                    console.warn('[EBD] La base rechazó el dato:', r.status, r.json);
                    estadoEnvio = { ok: false };
                    dibujarVentana();
                    programarReintento();
                    return;
                }
            }
        } catch (e) {
            estadoEnvio = { ok: false };
            dibujarVentana();
            programarReintento();
        } finally {
            enviando = false;
            if (pendientes.size && !reintento) setTimeout(vaciar, 200);
        }
    }

    function enviar(datos, activo, recargar) {
        const previo = pendientes.get(datos.id_hechizo);
        pendientes.set(datos.id_hechizo, { datos, activo, recargar: recargar || (previo && previo.recargar) });
        vaciar();
    }

    // ===================== Ventana y entrada del menú =====================

    const NOMBRE = 'Estrategia de batalla divina';
    const NOMBRES_HECHIZO = { divine_battle_strategy_rare: NOMBRE };

    // Casco espartano rojo
    const CASCO_SVG =
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32">' +
        '<path d="M5 12C7 3 21 0 29 6 24 5 17 6 12 9Z" fill="#e53935" stroke="#5e0b0b" stroke-width="1.2" stroke-linejoin="round"/>' +
        '<path d="M7 13C7 9 11 7 16 7S25 9 25 13V20C25 25 21 29.500 18 29.500V24H14V29.500C11 29.500 7 25 7 20Z" fill="#c62828" stroke="#5e0b0b" stroke-width="1.400" stroke-linejoin="round"/>' +
        '<path d="M11 14H21V17H17.500V24H14.500V17H11Z" fill="#1a0a0a"/>' +
        '<path d="M9 13C9 11 11 9.500 14 9" fill="none" stroke="#ff8a80" stroke-width="1.200" stroke-linecap="round"/>' +
        '</svg>';
    const CASCO_URL = 'url("data:image/svg+xml,' + encodeURIComponent(CASCO_SVG) + '")';

    let ventana = null;
    let cuerpo = null;
    let estadoEnvio = null;   // {ok, hora}
    let pantalla = null;      // 'acceso' | 'hechizo'

    function el(tag, css, txt) {
        const e = document.createElement(tag);
        if (css) e.style.cssText = css;
        if (txt !== undefined) e.textContent = txt;
        return e;
    }

    function formatoTiempo(finSeg) {
        if (!finSeg) return '—';
        const ms = finSeg * 1000 - Date.now();
        if (ms <= 0) return 'terminado';
        const d = Math.floor(ms / 864e5), h = Math.floor(ms % 864e5 / 36e5);
        const m = Math.floor(ms % 36e5 / 6e4), sg = Math.floor(ms % 6e4 / 1e3);
        const p = n => String(n).padStart(2, '0');
        return (d >= 1 ? d + (d === 1 ? ' día ' : ' días ') : '') + (d >= 1 || h >= 1 ? h + ' h ' : '') + p(m) + ' min ' + p(sg) + ' s';
    }

    function abrirVentana() {
        if (!document.body) return;
        if (!ventana) {
            ventana = el('div', 'position:fixed;top:90px;left:50%;transform:translateX(-50%);z-index:99999;width:460px;max-width:calc(100vw - 16px);' +
                'background:#2b1d0e;color:#f5e6c0;font:13px/1.45 Verdana,sans-serif;border:2px solid #c8a45a;' +
                'border-radius:6px;box-shadow:0 6px 22px rgba(0,0,0,.6)');
            ventana.id = 'ebd-ventana';

            const cab = el('div', 'display:flex;align-items:center;gap:8px;padding:7px 9px;background:#4a3015;' +
                'border-bottom:1px solid #c8a45a;cursor:move;user-select:none');
            const ico = el('span', 'width:22px;height:22px;flex:none;background:' + CASCO_URL + ' no-repeat center/contain');
            const tit = el('strong', 'flex:1;font-size:13px;color:#ffd98a', NOMBRE);
            const x = el('button', 'cursor:pointer;background:none;border:0;color:#f5e6c0;font-size:16px;line-height:1', '×');
            x.title = 'Cerrar';
            x.onclick = cerrarVentana;
            cab.append(ico, tit, x);
            cuerpo = el('div', 'padding:10px 12px');
            ventana.append(cab, cuerpo);
            document.body.appendChild(ventana);

            // Arrastrar la ventana
            let dx = 0, dy = 0, arrastrando = false;
            cab.addEventListener('mousedown', ev => {
                if (ev.target === x) return;
                const r = ventana.getBoundingClientRect();
                ventana.style.transform = 'none';
                ventana.style.left = r.left + 'px';
                ventana.style.top = r.top + 'px';
                dx = ev.clientX - r.left; dy = ev.clientY - r.top; arrastrando = true;
                ev.preventDefault();
            });
            document.addEventListener('mousemove', ev => {
                if (!arrastrando) return;
                ventana.style.left = Math.max(0, Math.min(innerWidth - 60, ev.clientX - dx)) + 'px';
                ventana.style.top = Math.max(0, Math.min(innerHeight - 40, ev.clientY - dy)) + 'px';
            });
            document.addEventListener('mouseup', () => { arrastrando = false; });
        }
        ventana.style.display = 'block';
        dibujarVentana();
    }

    function cerrarVentana() { if (ventana) ventana.style.display = 'none'; }
    function ventanaAbierta() { return ventana && ventana.style.display !== 'none'; }

    function campo(ph, tipo, ac) {
        const i = el('input', 'display:block;width:100%;box-sizing:border-box;margin-top:6px;padding:5px;font-size:13px');
        i.placeholder = ph; i.type = tipo || 'text'; i.autocomplete = ac;
        // Que las teclas escritas aquí no las tome el juego
        ['keydown', 'keypress', 'keyup'].forEach(ev => i.addEventListener(ev, e => e.stopPropagation()));
        return i;
    }

    function pantallaAcceso(error) {
        pantalla = 'acceso';
        cuerpo.replaceChildren();
        cuerpo.appendChild(el('div', '', 'Ingresá con tu usuario y contraseña de la página de Estrategia de batalla divina.'));
        if (error) cuerpo.appendChild(el('div', 'margin-top:6px;color:#ff9a9a', error));
        const u = campo('Usuario', 'text', 'username');
        const c = campo('Contraseña', 'password', 'current-password');
        const b = el('button', 'margin-top:9px;padding:5px 16px;cursor:pointer;font-weight:bold', 'Aceptar');

        const ir = async () => {
            const nick = u.value.trim(), clave = c.value;
            if (!nick || !clave) return pantallaAcceso('Completá usuario y contraseña.');
            b.disabled = true; b.textContent = 'Verificando…';
            try {
                await entrar(nick, clave);
                c.value = '';
                dibujarVentana();
                vaciar();
            } catch (e) {
                pantallaAcceso(e.message === 'sin_conexion' ? 'No se pudo conectar con la base.' : e.message);
            }
        };
        b.onclick = ir;
        c.onkeydown = ev => { if (ev.key === 'Enter') ir(); };
        u.onkeydown = ev => { if (ev.key === 'Enter') c.focus(); };
        cuerpo.append(u, c, b);
        u.focus();
    }

    function fila2(nombre, valor) {
        const f = el('div', 'display:flex;justify-content:space-between;gap:16px;margin-top:4px;white-space:nowrap');
        f.append(el('span', 'opacity:.8', nombre), el('strong', '', valor));
        return f;
    }

    function pantallaHechizo(s) {
        pantalla = 'hechizo';
        cuerpo.replaceChildren();

        const sup = el('div', 'display:flex;justify-content:space-between;align-items:center;margin-bottom:8px');
        sup.append(el('span', 'color:#8fe28f', 'Conectado como ' + s.nick));
        const salir = el('button', 'cursor:pointer;font-size:11px', 'Salir');
        salir.onclick = () => { borrarSesion(); pantalla = null; dibujarVentana(); };
        sup.append(salir);
        cuerpo.appendChild(sup);

        const lista = grupos();
        if (!lista.length) {
            cuerpo.appendChild(el('div', 'opacity:.85', 'No tenés el hechizo activo en este momento.'));
            return;
        }

        for (const d of lista) {
            const caja = el('div', 'padding:8px;border:1px solid #6b4e22;border-radius:5px;background:#1f1409;margin-bottom:6px');
            caja.appendChild(el('div', 'color:#ffd98a;font-weight:bold;margin-bottom:5px', NOMBRES_HECHIZO[d.power_id] || d.power_id));

            const pct = d.puntos_maximos > 0 ? Math.max(0, Math.min(100, d.puntos_actuales / d.puntos_maximos * 100)) : 0;
            const barra = el('div', 'height:18px;border-radius:9px;background:#4a3a22;border:1px solid #6b4e22;overflow:hidden');
            barra.appendChild(el('div', 'height:100%;width:' + pct + '%;background:linear-gradient(90deg,#b3261e,#e5534b)'));
            caja.appendChild(barra);

            caja.appendChild(fila2('Puntos de batalla', d.puntos_actuales.toLocaleString('es-AR') + ' / ' + d.puntos_maximos.toLocaleString('es-AR')));
            caja.appendChild(fila2('Faltan', d.puntos_actuales >= d.puntos_maximos ? 'completo' : (d.puntos_maximos - d.puntos_actuales).toLocaleString('es-AR') + ' puntos'));
            if (d.bonificacion !== null) caja.appendChild(fila2('Bonificación', d.bonificacion + '%'));
            caja.appendChild(fila2('Tiempo restante', formatoTiempo(d.termina_en)));
            cuerpo.appendChild(caja);
        }

        const re = el('button', 'display:block;width:100%;margin:4px 0 6px;padding:6px;cursor:pointer;font-weight:bold', 'Volver a cargar en la página');
        // mousedown: la ventana se redibuja cada segundo y un click podría perderse
        re.onmousedown = ev => { ev.preventDefault(); estadoEnvio = null; lista.forEach(d => enviar(d, true, true)); dibujarVentana(); };
        cuerpo.appendChild(re);

        let est = 'Esperando para guardar…', col = '#cfc3a5';
        if (estadoEnvio) {
            est = estadoEnvio.ok ? 'Guardado en la página ✓ ' + estadoEnvio.hora : 'No se pudo guardar, reintentando…';
            col = estadoEnvio.ok ? '#8fe28f' : '#ff9a9a';
        }
        cuerpo.appendChild(el('div', 'font-size:11px;color:' + col, est));
    }

    function dibujarVentana() {
        if (!ventanaAbierta()) return;
        const s = sesion();
        if (!s) {
            // No volver a dibujar el formulario si ya está en pantalla: borraría lo que se está escribiendo
            if (pantalla !== 'acceso') pantallaAcceso();
            return;
        }
        pantallaHechizo(s);
    }

    // Se usa cuando la sesión venció o la base la rechazó
    function mostrarPanel() { abrirVentana(); }

    setInterval(() => { if (ventanaAbierta()) dibujarVentana(); }, 1000);

    // ----- Entrada en el menú lateral de Grepolis -----

    let fallback = null;
    let intentosMenu = 0;

    function insertarEnMenu() {
        if (document.querySelector('.ebd-menu-item')) return true;
        const ul = document.querySelector('.nui_main_menu ul');
        if (!ul || ul.children.length < 2) return false;

        const filas = [...ul.children].filter(li => li.tagName === 'LI');
        const molde = filas.length > 2 ? filas[filas.length - 2] : filas[0];
        const li = molde.cloneNode(true);

        li.removeAttribute('id');
        li.removeAttribute('data-option-id');
        li.className = 'main_menu_item ebd-menu-item';

        // Nombre: el elemento más interno con el texto del molde
        const textoMolde = (molde.textContent || '').trim();
        let nombre = null;
        for (const e of li.querySelectorAll('*')) {
            if (!e.children.length && (e.textContent || '').trim() === textoMolde) { nombre = e; break; }
        }
        (nombre || li.querySelector('.name') || li).textContent = NOMBRE;

        // Icono: casco rojo
        const icono = li.querySelector('.icon') || li.querySelector('.button');
        if (icono) {
            icono.removeAttribute('class');
            icono.style.cssText = 'background:' + CASCO_URL + ' no-repeat center/26px 26px !important;' +
                'width:100%;height:100%;display:block';
        }

        li.style.cursor = 'pointer';
        li.addEventListener('click', ev => {
            ev.preventDefault(); ev.stopPropagation();
            ventanaAbierta() ? cerrarVentana() : abrirVentana();
        }, true);

        const ultima = filas[filas.length - 1];
        if (ultima && /\blast\b/.test(ultima.className)) ul.insertBefore(li, ultima);
        else ul.appendChild(li);

        if (fallback) { fallback.remove(); fallback = null; }
        return true;
    }

    function asegurarEntrada() {
        let ok = false;
        try { ok = insertarEnMenu(); } catch (e) { console.warn('[EBD] No se pudo agregar al menú:', e); }
        if (ok) return;

        // Si el menú no aparece, queda un botón flotante para no perder el acceso
        if (++intentosMenu >= 15 && !fallback && document.body) {
            fallback = el('button', 'position:fixed;right:8px;bottom:8px;z-index:99998;width:38px;height:38px;cursor:pointer;' +
                'border:1px solid #c8a45a;border-radius:6px;background:#2b1d0e ' + CASCO_URL + ' no-repeat center/26px 26px');
            fallback.title = NOMBRE;
            fallback.onclick = () => (ventanaAbierta() ? cerrarVentana() : abrirVentana());
            document.body.appendChild(fallback);
            console.warn('[EBD] No encontré el menú lateral; dejé un botón flotante.');
        }
    }

    setInterval(asegurarEntrada, 1500);
    asegurarEntrada();

    // ===================== Lectura en vivo del hechizo =====================

    const vistos = new Map();       // id del hechizo -> firma de la última lectura
    const ultimos = new Map();      // id del hechizo -> última lectura completa
    const escuchados = new WeakSet();

    function modelos() {
        try {
            const col = unsafeWindow.MM.getModels().CastedPowers;
            return col ? Object.values(col) : [];
        } catch (e) {
            return [];
        }
    }

    // Solo los hechizos que llevan progreso de puntos de batalla
    function esDePuntos(m) {
        const c = m && m.attributes && m.attributes.configuration;
        return !!(c && c.limit && c.progress &&
            c.limit.battlepoints !== undefined &&
            c.progress.battlepoints !== undefined);
    }

    function leer(m) {
        const a = m.attributes;
        const c = a.configuration;
        const juego = unsafeWindow.Game || {};

        return {
            jugador: juego.player_name || null,
            id_jugador: juego.player_id || null,
            mundo: juego.world_id || null,

            id_hechizo: a.id,
            power_id: a.power_id,
            ciudad: a.town_id || null,
            lanzado_por: a.origin_player_id || null,

            puntos_actuales: Number(c.progress.battlepoints),
            puntos_maximos: Number(c.limit.battlepoints),
            bonificacion: c.percent !== undefined ? Number(c.percent) : null,
            tipo: c.type || null,
            nivel: c.level !== undefined ? c.level : null,

            termina_en: a.end_at || null,
            fecha_lectura: new Date().toISOString()
        };
    }

    // Progreso real: el juego lo guarda en CappedPowersProgress, con el cartel abierto o cerrado
    function modelosProgreso() {
        try {
            const col = unsafeWindow.MM.getModels().CappedPowersProgress;
            return col ? Object.values(col) : [];
        } catch (e) {
            return [];
        }
    }

    function progresoReal(powerId) {
        const jugador = (unsafeWindow.Game || {}).player_id;
        for (const m of modelosProgreso()) {
            const a = m && m.attributes;
            if (!a || a.casted_power_id !== powerId || a.type !== 'battlepoints') continue;
            if (jugador && String(a.player_id) !== String(jugador)) continue;
            const actual = Number(a.progress), maximo = Number(a.limit);
            if (Number.isFinite(actual) && Number.isFinite(maximo)) return { actual, maximo };
        }
        return null;
    }

    // Lo que muestra el cartel del hechizo cuando está abierto (N / M)
    function leerCartel() {
        try {
            const pop = document.querySelector('.temple_power_popup_info');
            if (!pop || !pop.getClientRects().length) return null;
            const m = (pop.innerText || '').match(/(\d+)\s*\/\s*(\d+)/);
            return m ? { actual: Number(m[1]), maximo: Number(m[2]) } : null;
        } catch (e) { return null; }
    }

    // El juego crea el mismo hechizo una vez por ciudad. Se junta todo en uno solo por
    // (hechizo, fecha de fin, quien lo lanzó) y el progreso nunca retrocede.
    function grupos() {
        const mapa = new Map();
        for (const m of modelos()) {
            if (!esDePuntos(m)) continue;
            const d = leer(m);
            const clave = [d.power_id, d.termina_en, d.lanzado_por].join('|');
            const g = mapa.get(clave);
            if (!g) { mapa.set(clave, { clave, d, ciudades: 1 }); continue; }
            g.ciudades++;
            if (d.id_hechizo < g.d.id_hechizo) {          // clave estable: el id más bajo
                const mejor = Math.max(g.d.puntos_actuales, d.puntos_actuales);
                g.d = { ...d, puntos_actuales: mejor };
            } else if (d.puntos_actuales > g.d.puntos_actuales) {
                g.d.puntos_actuales = d.puntos_actuales;
            }
        }

        const cartel = leerCartel();
        const lista = [];
        for (const g of mapa.values()) {
            const d = g.d;
            let puntos = d.puntos_actuales;
            const real = progresoReal(d.power_id);

            if (real) {
                // Fuente directa del juego
                puntos = real.actual;
                if (real.maximo > 0) d.puntos_maximos = real.maximo;
            } else {
                // Respaldo: cartel abierto y lo último que se supo, para no volver a 0 al recargar
                if (cartel && cartel.maximo === d.puntos_maximos) puntos = Math.max(puntos, cartel.actual);
                let conocido = 0;
                try { conocido = Number(GM_getValue('EBD_prog_' + g.clave, 0)) || 0; } catch (e) {}
                puntos = Math.max(puntos, conocido);
                if (puntos > conocido) { try { GM_setValue('EBD_prog_' + g.clave, puntos); } catch (e) {} }
            }

            d.puntos_actuales = Math.min(puntos, d.puntos_maximos);
            d.ciudades = g.ciudades;
            lista.push(d);
        }
        return lista;
    }

    function firma(d) {
        return [d.id_hechizo, d.puntos_actuales, d.puntos_maximos, d.bonificacion, d.termina_en].join('|');
    }

    function alCambiar(datos, motivo) {
        try { localStorage.setItem(STORAGE_KEY, JSON.stringify(datos)); } catch (e) {}
        console.log('[EBD] ' + motivo + ':', datos.puntos_actuales + '/' + datos.puntos_maximos, datos);
        ultimos.set(datos.id_hechizo, datos);
        dibujarVentana();
        enviar(datos, true);
    }

    function escuchar(m) {
        if (escuchados.has(m)) return;
        escuchados.add(m);
        try {
            // Aviso inmediato cuando el juego cambia el modelo
            m.on('change', () => ciclo());
        } catch (e) {}
    }

    function ciclo() {
        const actuales = new Set();

        for (const m of modelos()) if (esDePuntos(m)) escuchar(m);
        for (const m of modelosProgreso()) escuchar(m);   // aviso inmediato cuando cambian los puntos

        for (const d of grupos()) {
            actuales.add(d.id_hechizo);
            const f = firma(d);
            if (vistos.get(d.id_hechizo) === f) continue;
            const nuevo = !vistos.has(d.id_hechizo);
            vistos.set(d.id_hechizo, f);
            alCambiar(d, nuevo ? 'Hechizo detectado' : 'Progreso actualizado');
        }

        // Hechizos que ya no están (terminó o se borró)
        for (const id of [...vistos.keys()]) {
            if (!actuales.has(id)) {
                vistos.delete(id);
                console.log('[EBD] Hechizo terminado:', id);
                const ult = ultimos.get(id);
                if (ult) { ultimos.delete(id); enviar(ult, false); }
            }
        }
    }

    // Revisión periódica: descubre hechizos nuevos y cubre cualquier cambio que no dispare el aviso
    setInterval(ciclo, REVISION_MS);
    ciclo();

    // Consola: lectura actual del hechizo
    unsafeWindow.EBD_LEER = () => grupos();

    console.log('[EBD] Lector en vivo instalado (v4.5.0)');
})();
