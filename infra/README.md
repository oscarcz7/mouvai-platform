> **LEGADO:** el despliegue real es Vercel (web) + Render (API) + Neon (BD). Esta carpeta de Terraform/GCP y los workflows `deploy-stg.yml` / `deploy-prd.yml` quedan como legado, sin uso ni cambios; no los ejecutes. Ver `render.yaml`, `docs/variables-entorno.md` y `docs/runbook-produccion.md` (sección 8). Los scripts operativos vigentes están en `infra/scripts/`.

# Infraestructura

La infraestructura de Google Cloud se crea con Terraform en esta carpeta como parte de la spec `001-infra-base`. Estructura esperada y reglas: `docs/infrastructure.md` y skill `infra-gcp`.

- `local/`: inicialización de la base de datos para `docker compose`.
- `bootstrap/`: se ejecuta una sola vez (estado remoto, Workload Identity Federation, cuenta `deployer`).
- `modules/`, `envs/stg`, `envs/prd`: se generan en la spec 001.
