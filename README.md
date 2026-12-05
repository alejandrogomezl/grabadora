# Grabadora (M5StickS3 + móvil)

Grabadora de conversaciones al estilo Plaud. El StickS3 graba solo, sin conexión;
el móvil recoge las grabaciones por Bluetooth, las transcribe y las resume.

```
StickS3 ── graba a su flash (IMA-ADPCM, ~13 min de capacidad)
   │ Bluetooth LE
   ▼
App web en el móvil (Chrome Android, instalable)
   ├─ guarda audio, transcripción y resumen en el propio móvil
   ├─ voz a texto: Groq Whisper (gratis) u otra API compatible con OpenAI
   └─ resumen y preguntas: Groq / OpenRouter / servidor propio, o Claude
```

## Piezas

| Carpeta | Qué es |
|---|---|
| `firmware/` | PlatformIO para el StickS3: grabación, pantalla y servicio BLE |
| `app/` | PWA estática (sin compilación): sincronización BLE, IA, interfaz |
| `tools/` | Prueba del codificador ADPCM del firmware frente al decodificador de la app |

## Puesta en marcha

1. **Firmware:** `./flash.sh` y conecta el StickS3 por USB (si no aparece,
   mantén el botón lateral pulsado al enchufarlo para entrar en modo descarga).
2. **App:** tiene que servirse por HTTPS (Web Bluetooth lo exige), p. ej. GitHub
   Pages. Para probar sin publicar: `cd app && python3 -m http.server 8080`,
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

## Límites conocidos del MVP

- Capacidad ~13 min en el StickS3 hasta pasar al móvil (no tiene SD).
  Siguiente paso: codificar en Opus (~50 min) o enviar en directo al móvil.
- Pasar audio por BLE va aprox. a 2–5× tiempo real (1 h de audio ≈ 15–30 min).
- Web Bluetooth solo en Chrome/Edge para Android (no iPhone).
- Sin separación de hablantes; la IA lo deduce por contexto.
- La suscripción de Claude (Pro/Max) no sirve como clave para apps; para usar
  Claude hace falta una clave de API. Los modelos gratis de OpenCode Zen
  (p. ej. `deepseek-v4.1-flash-free`) no aceptan llamadas desde el navegador:
  necesitarían un pequeño servidor intermedio (encaja en "URL base" de Ajustes).
