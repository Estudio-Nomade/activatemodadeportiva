"use client";

import { InfoShell } from "@/components/store/info-page";

export default function MediosPagoPage() {
  return (
    <InfoShell title="Medios de pago">
      <p>
        <strong className="text-text">Tarjeta y Mercado Pago:</strong> el pago se procesa de forma
        segura en Mercado Pago. Podés pagar con tu cuenta o como invitado cargando tu tarjeta, y
        elegís las cuotas ahí.
      </p>
      <p>
        Al confirmar el pedido te redirigimos a Mercado Pago. Cuando el pago se acredita, el pedido
        pasa a “pago confirmado” automáticamente.
      </p>
      <p>
        Si cerrás la ventana de pago sin completar, podés reintentar desde el seguimiento del
        pedido mientras la reserva de stock esté activa (24 h).
      </p>
    </InfoShell>
  );
}
