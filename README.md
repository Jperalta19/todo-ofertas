# Todo Ofertas

Catálogo de ofertas verificadas (Amazon, Shein, AliExpress y Temu) construido con **Astro** y **Tailwind CSS**.

## Estructura del proyecto

- `src/data/deals.json` — Catálogo de categorías y ofertas (160 Black Friday + 4 adicionales).
- `src/components/` — Componentes reutilizables (`Header`, `CategoryNav`, `DealCard`, `Footer`).
- `src/layouts/` — Layouts compartidos (`BaseLayout`, `LegalLayout`).
- `src/pages/` — Páginas del sitio (`index.astro`, `afiliados.astro`, `privacidad.astro`).
- `public/images/` — Imágenes de productos y sprites.
- `scripts/verify-deals.mjs` — Bot de verificación horaria de precios y disponibilidad.
- `.github/workflows/deploy.yml` — Despliegue automático a GitHub Pages al hacer push a `main`.
- `.github/workflows/update-deals.yml` — Cron horario (`0 * * * *`) que ejecuta el bot, guarda cambios y recompila la página.

## Comandos

```bash
npm install          # Instalar dependencias
npm run dev          # Servidor local en http://localhost:4321
npm run check        # Verificación de tipos (Astro + TypeScript)
npm run build        # Compilar sitio estático en dist/
npm run preview      # Previsualizar el build de producción
npm run verify-deals # Ejecutar el bot de verificación de ofertas
npm run verify-deals:dry # Probar el bot sin modificar src/data/deals.json
```

## Bot horario de actualización

El workflow `.github/workflows/update-deals.yml` corre automáticamente **cada 1 hora** (`0 * * * *`) y también puede lanzarse manualmente desde la pestaña **Actions** en GitHub:

- **Valida las ofertas existentes:** actualiza precios/ahorros y **elimina automáticamente** las ofertas que ya no existen (404/410) o se agotaron.
- **Busca y agrega nuevas ofertas:** descubre productos con descuento en cada categoría según `src/data/bot-config.json` (sin duplicados por ASIN/URL).
- **Recarga automática en la página:** al publicar cambios actualiza `public/version.json`; el contador de la página detecta la nueva versión y **se recarga solo**.

Para evitar bloqueos/CAPTCHA de Amazon en servidores en la nube, configura **uno** de estos proveedores en **Settings → Secrets and variables → Actions**:

1. **Amazon PA-API 5.0 (oficial, recomendado):** `AMAZON_ACCESS_KEY`, `AMAZON_SECRET_KEY`, `AMAZON_PARTNER_TAG`.
2. **Keepa API:** `KEEPA_API_KEY`.
3. **Rainforest API:** `RAINFOREST_API_KEY`.
4. **Feed JSON propio (opcional, combinable con cualquiera):** `EXTRA_DEALS_FEED_URL`.

## Cómo agregar o actualizar ofertas

Edita `src/data/deals.json` (en `blackFridayDeals` o `otherDeals`) y vuelve a ejecutar `npm run build` (o haz push a `main` para que GitHub Pages recompile automáticamente).

## Despliegue en GitHub Pages

En el repositorio de GitHub, ve a **Settings → Pages → Build and deployment → Source** y selecciona **GitHub Actions**. El workflow incluido (`.github/workflows/deploy.yml`) compilará y publicará el sitio automáticamente.
