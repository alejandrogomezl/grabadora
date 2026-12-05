# Grabadora (M5StickS3 + móvil)

Grabadora de conversaciones al estilo Plaud. El StickS3 graba solo, sin conexión;
el móvil recoge las grabaciones por Bluetooth, las transcribe y las resume.

```
StickS3 ── graba a su flash en Opus 14 kbps (~60 min), en partes de 30 s
   │ Bluetooth LE
   ▼
App web en el móvil (Chrome Android, instalable) — https://grabadora.alejandrogl.es
   ├─ recoge cada parte en directo y la borra del StickS3
   ├─ guarda audio (Ogg Opus), transcripción y resumen en el móvil
   ├─ copia todo en el servidor del homelab (server/, LXC en Proxmox)
   ├─ voz a texto: Groq Whisper (gratis) u otra API compatible con OpenAI
   └─ resumen y preguntas: Groq / OpenRouter / servidor propio, o Claude
```

## Piezas

| Carpeta | Qué es |
|---|---|
| `firmware/` | PlatformIO para el StickS3: grabación, pantalla y servicio BLE |
| `app/` | PWA estática (sin compilación): sincronización BLE, IA, interfaz |
| `server/` | API para guardar las grabaciones (FastAPI; Docker o LXC con `deploy/proxmox-lxc.sh`) |
| `tools/` | Prueba del codificador ADPCM del firmware frente al decodificador de la app |

## Puesta en marcha

1. **Firmware:** `./flash.sh` y conecta el StickS3 por USB (si no aparece,
   mantén el botón lateral pulsado al enchufarlo para entrar en modo descarga).
2. **App:** la sirve el propio servidor en https://grabadora.alejandrogl.es (HTTPS, que
   Web Bluetooth exige). Para probar sin publicar: `cd app && python3 -m http.server 8080`,
   `adb reverse tcp:8080 tcp:8080` y abre `http://localhost:8080` en Chrome del móvil.
3. En la app, **Ajustes ⚙**: pega una clave de Groq (console.groq.com, gratis).
   Con eso ya transcribe y resume. Para Claude, elige "Claude" y pega una clave de API.
4. **Conectar** → empareja con "Grabadora-S3". Las grabaciones pasan solas al
   móvil y se procesan.

## Uso del StickS3

| Botón | Acción |
|---|---|
| A (frontal) | Empezar / parar grabación |
| B (lateral) | Encender pantalla / ver nº de grabaciones, espacio y hora |

La pantalla muestra el tiempo grabando y el nivel del micro, si el móvil está
conectado, el progreso al enviar, cuántas grabaciones faltan por pasar al móvil
y los minutos libres. Desde la app también se puede empezar/parar a distancia.

## Servidor y cuentas

- Publicado en `https://grabadora.alejandrogl.es` (LXC 114 en Proxmox, `192.168.1.20:8080`,
  detrás de dynproxy). Datos en `/var/lib/grabadora/data`.
- En la app: Ajustes → Cuenta en el servidor → correo y contraseña. La sesión dura 180 días.
- Usuarios (en el LXC):
  `runuser -u grabadora -- env DATA_DIR=/var/lib/grabadora/data /opt/grabadora/venv/bin/python /opt/grabadora/server/server.py add-user|passwd correo`

## CI/CD

`.github/workflows/ci-cd.yml` en cada push y pull request:

| Job | Qué hace |
|---|---|
| Servidor | pytest de la API (login, límites, permisos por usuario, CORS) |
| App | sintaxis y pruebas de los formatos de audio (Opus/Ogg, ADPCM contra el codificador del firmware) |
| Firmware | compila con PlatformIO y deja los `.bin` como artefacto |
| Redirección en Pages | en `main`, deja `alejandrogl.es/grabadora` redirigiendo a la dirección nueva |
| Release del firmware | con una etiqueta `v*`, crea una release con los binarios |

App y servidor se despliegan solos: en el LXC, `grabadora-deploy.timer` ejecuta cada 2 min
`deploy/autodeploy.sh`, que actualiza a `main` cuando los jobs *Servidor* y *App* de ese commit
están en verde, reinicia, comprueba `/api/health` y vuelve atrás si falla
(`journalctl -u grabadora-deploy` para ver el historial). No hace falta abrir puertos ni
runners en el homelab.

El firmware se flashea por USB (`./flash.sh` o los binarios de la release).

## Límites conocidos del MVP

- Sin móvil cerca caben ~60 min en el StickS3; con el móvil conectado no hay límite.
- Web Bluetooth solo en Chrome/Edge para Android (no iPhone), y la app debe estar abierta para recoger en directo.
- Sin separación de hablantes; la IA lo deduce por contexto.
- La suscripción de Claude (Pro/Max) no sirve como clave para apps; para Claude hace falta clave de API.
  Los modelos gratis de OpenCode Zen no aceptan llamadas desde el navegador.
