# Guía de prueba del gateway en el edificio (lector Hikvision DS-K1T344EBFWX-E1)

Para quien instala el gateway en sitio. Objetivo: dejar el gateway corriendo 24/7, ver el lector **En línea** en el dashboard y comprobar con un QR real que la puerta abre, que el evento llega a la nube y que la revocación funciona.

Documentos de apoyo: `docs/reunion-tecnico-hikvision.md` (cuestionario y matriz P1-P9), `apps/gateway/packaging/README.md` (instaladores), `apps/gateway/readers.json` (lectores del edificio NOAH con su huella TLS).

---

## 0. Antes de ir al edificio (en la oficina, 15 min)

1. **Ensayo sin hardware.** En tu computadora: `pnpm smoke:e2e` debe terminar en `SMOKE E2E: TODO OK`. Prueba API + gateway + flujos con un lector simulado (ver `GETTING_STARTED.md`).
2. **Token del gateway del edificio.** Dashboard → *Acceso* → **Rotar token del Edge Gateway** (rol Administrador). Cópialo una sola vez (empieza con `ngw_`). Rotarlo invalida el anterior.
3. **Registrar los lectores en el dashboard** (Acceso → **Nuevo lector**). Por cada lector:
   - **Código**: el mismo que aparece en `apps/gateway/readers.json` (por ejemplo `READER_LOBBY`, `READER_GYM`). Debe coincidir letra por letra.
   - **IP**, **puerto 443** y **protocolo https** (los lectores de NOAH usan HTTPS con certificado autofirmado).
   - **Áreas** que abre ese lector. Marca *garita* solo en los lectores que el guardia puede abrir a mano (lobby, vehicular).
4. **Paquete del gateway:** `pnpm --filter @mouvai/gateway package` → `apps/gateway/out/mouvai-gateway.zip` (o `.tar.gz`). Llévalo en una memoria USB junto con el token (no por chat sin cifrar).
5. Lleva: cable de red, usuario y clave ISAPI de los lectores (ver paso 2.3), un celular con datos móviles y un celular con un QR de prueba (lo generas en el paso 5).

## 1. Requisitos en sitio

| Qué | Detalle |
| --- | --- |
| Equipo | Mini PC Linux (recomendado) o PC Windows siempre encendida, con UPS si es posible. |
| Red | En la **misma LAN/VLAN que los lectores** (en NOAH: `192.168.10.0/24`, lectores .113 a .120). Un puerto Ethernet libre. |
| Internet | Solo **saliente** por HTTPS 443 hacia la API. No se abren puertos ni se necesita IP pública. |
| Software | Node.js **22 LTS** instalado a nivel de sistema (no nvm). `node -v` debe mostrar v22.x. |
| Hora | La hora del equipo y de los lectores debe estar sincronizada (NTP). Un desfase de más de 30 s rompe la vigencia exacta de los QR. |

Verificaciones de red desde el equipo del gateway (reemplaza por la IP de un lector):

```bash
ping -c 3 192.168.10.113                       # debe responder
curl -k -m 10 -o /dev/null -w "%{http_code}\n" https://192.168.10.113/    # 200/301/401 = el lector atiende HTTPS
curl -m 10 https://<TU_API_URL>/health         # {"status":"ok",...}
```

Si el ping falla: revisa que el equipo esté en la VLAN de lectores y que las IPs de `readers.json` sean las reales del edificio.

## 2. Instalación

### 2.1 Copiar y descomprimir
```bash
unzip mouvai-gateway.zip && cd mouvai-gateway
```

### 2.2 Prueba de conexión con el lector (antes de instalar el servicio)
Crea y borra un usuario temporal `NX0001POC`, abre la puerta y limpia (no toca usuarios de residentes):
```bash
HIKVISION_IP=192.168.10.113 HIKVISION_PROTOCOL=https \
HIKVISION_TLS_FINGERPRINT="D2:2E:FB:4C:...:0D:B9" \
HIKVISION_USER=<usuario_isapi> HIKVISION_PASS=<clave> \
  node dist/poc-hikvision.js --open --cleanup
```
- La huella (`fingerprint256`) de cada lector está en `readers.json`. Para volver a calcularla: `openssl s_client -connect 192.168.10.113:443 </dev/null 2>/dev/null | openssl x509 -noout -fingerprint -sha256`.
- Resultado esperado: pasos P1-P9 en OK. Anota en la matriz de `docs/reunion-tecnico-hikvision.md` cualquier paso que falle, con el mensaje exacto.

### 2.3 Usuario ISAPI del lector
Crea en cada lector un usuario dedicado (por ejemplo `mouvai`) con permisos de gestión de usuarios/tarjetas, eventos y control de puerta. No uses `admin`. Ese usuario y clave van en `HIKVISION_USER` / `HIKVISION_PASS`.

### 2.4 Configuración
Copia `.env.example` a `.env` y edita (Linux: `/opt/mouvai-gateway/.env`):

```ini
GATEWAY_API_URL=https://<TU_API_URL>          # sin barra final, https obligatorio
GATEWAY_API_TOKEN=ngw_...                      # el token del paso 0.2
GATEWAY_MODE=hikvision
HIKVISION_USER=mouvai
HIKVISION_PASS=<clave>
GATEWAY_READERS_FILE=/opt/mouvai-gateway/readers.json
GATEWAY_ALLOW_REMOTE_OPEN=true                 # solo si se usará "Abrir puerta" desde garita
GATEWAY_EVENTS_ENABLED=true                    # envía a la nube cada lectura del lector
```

Copia también `readers.json` junto al `.env` (o a `/opt/mouvai-gateway/readers.json`). Cada entrada lleva `code`, `ip`, `port: 443`, `protocol: https` y `fingerprint256`. **El gateway solo se conecta a lectores de esa lista.**

### 2.5 Primer arranque en consola
```bash
node --env-file=.env dist/index.js
```
Debe mostrar `[mouvAI Edge Gateway] Iniciado | mode=hikvision ... readers=7 ...` y, en menos de un minuto, ningún error repetido. `Ctrl+C` para detener.

### 2.6 Instalar como servicio
- Linux: `sudo ./install-linux.sh` (ver `apps/gateway/packaging/README.md`). Logs: `sudo journalctl -u mouvai-gateway -f`.
- Windows (PowerShell como Administrador): `powershell -ExecutionPolicy Bypass -File .\install-windows.ps1`. Logs: `Get-Content C:\mouvai-gateway\logs\gateway.log -Wait -Tail 30`.

Reinicia el equipo una vez y confirma que el servicio vuelve solo.

## 3. Verificación inicial (5 min)

1. Dashboard → *Acceso*: cada lector pasa a **En línea** en máximo 1-2 minutos (el heartbeat es cada 60 s). Si un lector queda *Fuera de línea*, ve a la sección 7.
2. *Acceso*: la tarjeta de comandos en cola debe quedar en 0 y la tabla *Comandos* sin filas FAILED.
3. (Opcional) Apaga el gateway más de 10 minutos: el sistema registra la alerta `GATEWAY_OFFLINE_ALERT` en la auditoría y los lectores pasan a Fuera de línea; al encenderlo vuelven solos.

## 4. Prueba de apertura remota (garita)

1. Inicia sesión como **Guardia** (o Administrador) → *Garita* / *Acceso* → **Abrir puerta** en un lector de garita con un motivo ("Prueba de instalación").
2. Debe abrirse la cerradura en 1-3 s y la pantalla debe mostrar el resultado del comando (no solo "orden enviada").
3. Con el gateway detenido, el botón debe rechazar la apertura (lector fuera de línea) y una orden pendiente **expira en 45 s**: no se abre después sola.
4. Un guardia **no** puede abrir un lector que no esté marcado como de garita (casilla al registrar el lector).

## 5. Prueba de credencial QR de punta a punta (30 min)

Usa el lector del lobby o el de un área comunal de prueba. Hazlo con una reserva de prueba de la unidad de administración.

1. Dashboard → *Reservas* → crea una reserva del área para dentro de ~1 hora (o ajusta la hora para que empiece en la ventana de ingreso). Sube un comprobante y apruébalo como Contador (la reserva pasa a **Confirmada**).
2. Abre el ticket de la reserva y muestra el **QR** en el celular (`/passes/...`).
3. En *Acceso* (tabla *Comandos*) verifica que el `UPSERT_CREDENTIAL` pase a **ACKED** y la credencial quede **LOADED**. En el lector, el usuario aparece con el prefijo `NX`.
4. Ejecuta la matriz de `docs/reunion-tecnico-hikvision.md` (sección 4):

| Prueba | Esperado |
| --- | --- |
| P2 QR **antes** de la hora | Puerta no abre; evento DENIED |
| P3 QR **dentro** de la ventana | Puerta abre; evento GRANTED en *Acceso* (tabla *Lecturas QR recientes*) en menos de 10 s |
| P4 QR **después** de la hora | Puerta no abre |
| P5 Desconecta el internet del edificio y escanea un QR vigente | **Abre igual** (el lector valida sin internet); al volver la red, el evento llega con su hora original |
| P6 Cancela la reserva y escanea de nuevo | Puerta no abre; comando `REVOKE_CREDENTIAL` en ACKED, credencial REVOKED |
| P7 Pasa un tag físico de residente | Sigue abriendo normal (el gateway nunca toca usuarios sin prefijo `NX`) |

5. Prueba la **garita**: *Garita → Escanear QR* con el celular del guardia, lee el mismo QR: debe decir válido solo dentro de la ventana y mostrar el código **enmascarado** (el guardia no ve el código completo).
6. Visita: registra una visita, entrégale el pase, haz check-in y check-out. El re-escaneo de un pase ya usado debe advertir, no mostrar verde.

## 6. Checklist de aceptación (firma al terminar)

- [ ] Gateway instalado como servicio, arranca solo tras reiniciar el equipo.
- [ ] Todos los lectores del edificio en **En línea** durante 30 minutos seguidos.
- [ ] Apertura remota desde garita funciona y muestra resultado; con lector/gateway caído se rechaza.
- [ ] Credencial: UPSERT (LOADED), escaneo GRANTED con evento en el dashboard, REVOKE al cancelar.
- [ ] P2, P3, P4, P5, P6 y P7 de la matriz en OK.
- [ ] Eventos: un escaneo genera **un** evento (sin duplicados) con hora correcta (zona Guayaquil).
- [ ] Hora del lector y del gateway sincronizadas (diferencia menor a 30 s).
- [ ] `.env` y `readers.json` con permisos restringidos; token del gateway guardado en el gestor de contraseñas.
- [ ] Anotados: versión de firmware, mecanismo de eventos que funcionó (la lectura por AcsEvent está pendiente de confirmar en el firmware real: ver `hikvision-isapi.device.ts`), y cualquier diferencia de ISAPI.

## 7. Si algo falla

| Síntoma | Causa probable | Qué hacer |
| --- | --- | --- |
| El gateway no arranca: `Configuración inválida` | Falta una variable o `readers.json` mal formado | Lee el mensaje (indica la variable). Revisa `GATEWAY_API_URL` (https), token, `HIKVISION_USER`, allowlist. |
| `API 401` o `403` en el log | Token incorrecto o rotado | Rota el token otra vez en el dashboard, actualiza `.env`, reinicia el servicio. |
| `API request ... failed: timeout` | Sin internet o firewall saliente | `curl https://<API>/health` desde el equipo. Permite 443 saliente. Si la API estaba dormida (plan gratuito) espera 1 minuto. |
| Lector *Fuera de línea* en el dashboard | El gateway no llega al lector o el código no coincide | `ping` y `curl -k https://<ip>/`. Compara el **código** del lector en el dashboard con `readers.json`. Revisa la IP. |
| `reader ... not in local allowlist; refused` | El lector no está en `readers.json` / la allowlist | Agrega la IP/puerto en `readers.json` (o `GATEWAY_READER_ALLOWLIST`) y reinicia. |
| Error TLS / `fingerprint mismatch` | El lector cambió de certificado (reinicio de fábrica, firmware) | Recalcula la huella (paso 2.2) y actualiza `readers.json`. Nunca desactives la verificación TLS. |
| `Hikvision ... HTTP 401` | Usuario/clave ISAPI incorrectos o usuario bloqueado | Prueba con `poc-hikvision`. Desbloquea el usuario en el lector. |
| Credencial queda `PENDING` | Gateway detenido, o comando fallido | *Acceso*, tabla *Comandos*: lee el error. Cuando el gateway vuelva, se entrega solo. Si se agotaron los intentos, abre el ticket de la reserva y pulsa el botón de **sincronizar con lectores** (resync). |
| Credencial en `REVOKE_PENDING` mucho tiempo | El lector no se pudo alcanzar al revocar | El sistema reintenta con espera creciente; tras 8 intentos queda alerta. Arregla el acceso al lector y reintenta con `POST /access/credentials/<id>/retry-revoke` (rol Administrador; aún no tiene botón en el dashboard). Mientras tanto la credencial caduca sola por su `validTo` en el lector. |
| El QR no abre y el evento dice DENIED | Fuera de ventana, credencial no cargada o QR distinto | Revisa que la credencial esté LOADED, la hora del lector y la ventana (margen de ingreso del edificio). |
| La puerta abre pero no llegan eventos | Lectura de eventos no compatible con el firmware, o `GATEWAY_EVENTS_ENABLED=false` | Revisa el log por `Lectura de eventos falló`. Guarda ese mensaje y el firmware y repórtalo: el resto del sistema sigue funcionando. |
| Eventos duplicados | No debería ocurrir (la API deduplica por id de evento) | Reporta con la hora y el lector. |
| Desfase de hora | NTP | Configura NTP en el lector (menú de red/hora) y en el equipo. |

Reunir para soporte: versión del gateway (`package.json`), últimas 100 líneas del log, código del lector, hora aproximada del intento. **No envíes** el `.env` ni el token.

## 8. Cómo volver atrás

- Detener el gateway no rompe nada: los comandos quedan en cola y los QR ya cargados siguen funcionando en el lector sin internet.
- Desinstalar: `sudo ./uninstall-linux.sh` (`--purge` borra estado y usuario) o `uninstall-windows.ps1`.
- Para limpiar usuarios de prueba del lector: `node dist/poc-hikvision.js --cleanup` (solo borra el usuario de prueba `NX0001POC`).

## Apéndice — Probar el flujo completo sin lector (modo fake)

Útil para ensayar o depurar en una computadora: en `.env` usa `GATEWAY_MODE=fake` y `GATEWAY_FAKE_SCAN_FILE=./scans.jsonl`. Cada línea que agregues al archivo simula un escaneo:

```bash
echo '{"result":"GRANTED","credentialCode":"<codigo del QR>","reader":"READER_LOBBY"}' >> scans.jsonl
```
El evento aparece en *Acceso* (Lecturas QR recientes) en unos segundos. Lo mismo, automatizado, es `pnpm smoke:e2e`.
