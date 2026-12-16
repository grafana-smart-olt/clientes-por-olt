# Clientes por OLT

App en Cloudflare Pages + D1 para cruzar la base de clientes de Grafana con exportes de SmartOLT. Roles con acceso: **administrador** y **supervisor**.

## Funciones principales

1. **Clientes por OLT**: lista del cruce Grafana × SmartOLT con filtros (incluyendo número de ticket, sucursal, oficina, OLT y estatus) y descarga a Excel/CSV.
2. **Reporte General de Clientes**: navegación Oficina → OLT → clientes, con filtro por ticket y exportación.
3. **Repositorio de clientes**:
   - Carga de archivos de Grafana (*Detalle de Cuentas*), con soporte para cola nocturna automática.
   - Carga por lotes de archivos de SmartOLT (*ONUs list*), asociando número de ticket manualmente o mediante repositorio Excel (`Ticket` ↔ `SmartOLT`).
   - Descarga automática de un archivo Excel por cada ticket con los usuarios identificados en el cruce.
4. **Relación Sucursales - OLT**: configuración e importación/exportación de qué sucursales de Grafana corresponden a cada OLT.
5. **Usuarios** (solo administrador): gestión de usuarios y roles.

## Instalación (una sola vez)

1. **Repositorio nuevo en GitHub** (por ejemplo `clientes-por-olt`) y sube el contenido de esta carpeta.
2. **Crear la base**: `npx wrangler d1 create clientes_por_olt` → copia el `database_id` que muestra y pégalo en `wrangler.toml`.
3. **Cargar el esquema**:
   `npx wrangler d1 execute clientes_por_olt --remote --file=./schema.sql`
4. **Cloudflare Pages**: Create project → conectar el repositorio → build command vacío → output directory `public`.
5. En el proyecto: Settings → Bindings → D1 → variable `DB` = la base `clientes_por_olt`.
6. Settings → Variables and Secrets: `SESSION_SECRET` (texto largo al azar) y `CRON_TOKEN` (otro texto al azar).
7. Entra a la dirección de la app: como la base está vacía, pide crear el **primer administrador** (la "clave de instalación" es el valor de `SESSION_SECRET`).
8. Cola nocturna de Grafana: en el repositorio de GitHub → Settings → Secrets → `APP_URL` (dirección de la app, sin barra final) y `CRON_TOKEN` (el mismo valor). El flujo `.github/workflows/grafana-noche.yml` la procesa a las 12:00 am de Caracas.