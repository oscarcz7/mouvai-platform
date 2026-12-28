# Decisiones pendientes y cerradas

Valores que dependen del Manual de Uso de Áreas Comunales, el administrador de NOAH, el contador o el abogado. Cada punto abierto tiene un parámetro y un valor provisional para no bloquear el desarrollo.

Las preguntas abiertas listas para enviar por responsable están separadas en [`docs/open-questions-by-owner.md`](open-questions-by-owner.md).

---

## Decisiones cerradas (confirmadas con el Manual)

| ID | Tema | Decisión confirmada | Fuente | Parámetro |
| --- | --- | --- | --- | --- |
| P-02 (base) | Acceso de anfitrión Airbnb durante renta corta | El huésped accede a las 7 áreas permitidas; el propietario anfitrión puede usar las 4 áreas prohibidas al huésped (Home Cine, Lounge, Salón Comunal, BBQ). *(Matiz pendiente: confirmar si sin huésped activo usa las 11).* | Manual §10 (pág. 11) | `AmenityAccessRule` + lógica de ocupación |
| P-04 (parcial) | ¿Área Lúdica se reserva? | **No**, es de uso libre (`FREE_USE`), máximo 2 horas. *(Pet Zone sigue abierto por ambigüedad del Manual).* | Manual §5.6 (pág. 7) | `amenity.mode = FREE_USE` |
| P-07 | Aviso corto (1 h) en áreas compartidas | **Permitido** sujeto a disponibilidad y aforo máximo (explícito en §3.7 y en Salas de reuniones). | Manual §3.6–3.7 (pág. 1) y §5.1 (pág. 4) | `advancePolicy = SHORT_NOTICE_ALLOWED` |
| P-08 | ¿Cupos por tipología en Salas de reuniones? | **No aplican** (el Manual no asigna cupos ni recargo por extra en esta área). | Manual §5.1 (pág. 4) | `amenity.appliesGuestQuota = false` |
| P-09 | Quién deposita la garantía con arrendatario fijo | **El propietario** (por unidad); permanece congelada mientras propietario o arrendatario usen áreas. | Manual §4 (pág. 2) y §10 (pág. 12) | `DepositAccount` por unidad |
| P-14 (limpieza) | Reembolso del valor de limpieza al cancelar | **No es reembolsable.** *(Sigue abierto solo el plazo mínimo de anticipación para cancelar).* | Manual §4 consid. 6 (pág. 3) | `cancellationPolicy.cleaningFeeHandling = NON_REFUNDABLE` |

---

## Decisiones abiertas (con valor provisional)

| ID | Responsable | Tema | Valor provisional | Parámetro |
| --- | --- | --- | --- | --- |
| P-01 | Administrador | ¿Garantía de USD 200 aplica a todas las áreas reservables (§4) o solo a las que requieren limpieza (§3.8)? | Solo áreas con limpieza | `amenity.requiresDeposit` |
| P-02 (matiz) | Administrador | Cuando un inmueble Airbnb **no** tiene huésped activo, ¿el propietario anfitrión puede usar las 11 áreas o solo las 4 exclusivas? | Las 11 áreas sin huésped activo | Lógica de ocupación |
| P-03 | Administrador | Meses de mora en alícuotas tolerados antes de bloquear reservas | 2 meses | `arrearsToleranceMonths` |
| P-04 (Pet Zone) | Administrador | Pet Zone: el Manual dice «Uso libre» y a la vez «reservas todos los días». ¿Requiere reserva o es uso libre? | Uso libre (`FREE_USE`) | `amenity.mode` |
| P-05 | Administrador | Salas de reuniones (12 pers., 6 por área de trabajo): ¿se reserva completa o como 2 salas de 6? | Sala completa, compartida | `amenity.mode`, `capacity` |
| P-06 | Administrador | Horarios operativos de Área Húmeda, Lúdica, Play Zone, Cine, Lounge, Salón y BBQ (no constan en el Manual) | 08:00–22:00 | `amenity.schedule` |
| P-07 (exclusivas) | Administrador | El Manual menciona 1 h de anticipación excepcional incluso en Cine/Lounge/Salón/BBQ (con limpieza previa). ¿Se habilita aviso corto en esas áreas o solo con 24 h? | 24 h (`GENERAL`) en áreas con limpieza | `amenity.advancePolicy` |
| P-10 | Administrador | Mecanismo de cobro de los USD 10 por invitado no declarado | Registro por guardia, cargo a la cuenta de la unidad | Flujo en `visits` |
| P-11 | Admin / Contador | Plazo máximo para enviar el comprobante de pago de limpieza antes de liberar la reserva | 240 minutos (4 h) | `paymentProofDeadlineMinutes` |
| P-12 | Admin / Contador | ¿Los USD 5 por invitado extra declarado se pagan antes o se cargan a la cuenta mensual de la unidad? | Cargo a la cuenta de la unidad | Flujo de reserva |
| P-13 | Admin / Contador | Aprobación de comprobantes fuera del horario del contador (fines de semana / noches) | Reserva queda en `IN_REVIEW` hasta el siguiente día hábil | Lógica de plazos |
| P-14 (plazo) | Administrador | Anticipación mínima para cancelar una reserva (la limpieza ya está confirmada como no reembolsable) | 24 horas antes | `cancellationPolicy.minHoursBefore` |
| P-15 | Administrador | Ingreso de invitados en eventos grandes (Salón Comunal / BBQ) al migrar de tags a QR | QR individual por invitado | Lógica de `access` |
| P-16 | Administrador | Margen de entrada antes del inicio de la reserva para activar el QR | 10 minutos | `entryMarginMinutes` |
| P-17 | Administrador | «Todos los días» (Coworking, Gimnasio, Play Zone): ¿máximo 1 reserva diaria por unidad o varias? | 1 por día | `amenity.frequency` |
| P-18 | Administrador | Airbnb (§6 del Manual): ¿en la nueva plataforma el huésped registrado puede reservar directo por WhatsApp o solo el anfitrión antes de entregar llaves? | Huésped reserva en sus 7 áreas tras ser registrado por el anfitrión | Reglas de `AIRBNB_GUEST` |
| P-19 | Admin / Contador | Día del mes en que vence la alícuota mensual (si el mes es más corto, vence el último día a las 23:59 hora del edificio) | Día 10 | `monthlyFeeDueDay` |
| P-20 | Administrador | Minutos antes de terminar el tiempo gratuito de parqueadero de visitas en que la garita muestra alerta | 15 minutos | `parkingConfig.alertMarginMinutes` |
| P-21 | Administrador | ¿Las áreas con limpieza se confirman con QR y el cargo queda como cuenta por pagar de la unidad (sin pago previo), o se mantiene el pago previo? Procedimiento de cobro pendiente. Cancelación sin pago: el cargo se revierte; con pago: se mantiene (C03). | Confirmar con cargo (`true`) para el piloto de WhatsApp | `tenant_settings.confirm_with_cleaning_charge` (ADR-0008) |
| P-22 | Administrador / Técnico | ¿Dónde se guardan las imágenes de comprobantes? Para la PoC van en la base (`payment_proof_files`, con RLS). Producción requiere almacenamiento con URLs firmadas de corta duración (constitución VIII). | Base de datos (PoC) | `payment_proof_files` |
| P-23 | Administrador | Cargo por cancelación tardía, por área (monto fijo en centavos). Se aplica solo fuera de la ventana de cancelación; la administración puede condonarlo con motivo y auditoría. | 0 (sin cargo) hasta que la administración defina el monto por área | `amenity.reservationPolicy.cancel.feeCents` |
| P-24 | Administrador | Ventana de modificación (anticipación mínima sobre la hora original) | Igual a la ventana de cancelación (24 h) | `amenity.reservationPolicy.modify.minHoursBefore` |
| P-25 | Administrador | Número máximo de modificaciones por reserva | 1 | `amenity.reservationPolicy.modify.maxChangesPerReservation` |
| P-26 | Administrador / Contador | Modificación que baja el precio: ¿crédito a favor de la unidad o no se devuelve? | Crédito a favor de la unidad | Lógica de recálculo en `reservations` |
| P-27 | Administrador | Reservas máximas por día y por unidad en GYM (la administración puede fijar 2, 3 o 4) | 2 por día | `amenity.frequency.max` |
| P-28 | Administrador | Duración mínima y máxima por reserva en GYM | Mínimo 30 min, máximo 120 min | `amenity.reservationPolicy.limits.minDurationMinutes`, `maxDurationMinutes` |
| P-29 | Administrador | Tope de horas por día por unidad, por área | Sin tope (`null`) hasta definir por área | `amenity.reservationPolicy.limits.maxHoursPerDay` |
| P-30 | Admin / Contador | Finanzas (WS2): tope de ajuste manual (SUPERADMIN exento), SLA de revisión de comprobantes, expiración de reservas `IN_REVIEW` sin revisar y generación automática diaria de alícuotas | Tope USD 500; SLA 12 h; expiración desactivada (`null`); autogeneración desactivada | `tenant_settings.manual_adjustment_max_cents`, `payment_review_sla_minutes`, `payment_review_expiry_minutes`, `auto_generate_monthly_fees` |
| L-01 | Contador / Abogado | ¿Limpieza, invitados extra y exceso de parqueadero requieren factura electrónica del SRI o basta con comprobante de recaudación? | Comprobante de recaudación | Módulo `billing` |
| L-02 | Abogado | Responsable del tratamiento de datos personales y política de retención/borrado (LOPDP Ecuador) | Por definir | Política de retención |
