import { EsimUnitStatus, OrderStatus } from '@prisma/client';
import { Db } from '../common/prisma.service';

const GONE: EsimUnitStatus[] = ['CANCELLED', 'REFUNDED'];
const IN_PROGRESS: EsimUnitStatus[] = ['PENDING', 'PURCHASING', 'ISSUED'];

/** Order status is derived from its eSIM units, never set by hand, so it cannot drift. */
export function deriveOrderStatus(units: { status: EsimUnitStatus }[]): OrderStatus {
  const live = units.filter((u) => !GONE.includes(u.status));
  const gone = units.length - live.length;
  if (units.length > 0 && live.length === 0)
    return units.every((u) => u.status === 'CANCELLED') ? OrderStatus.CANCELLED : OrderStatus.REFUNDED;
  if (live.some((u) => u.status === 'FAILED')) return OrderStatus.ATTENTION;
  if (live.some((u) => IN_PROGRESS.includes(u.status)))
    return gone === 0 && live.every((u) => u.status === 'PENDING') ? OrderStatus.RECEIVED : OrderStatus.FULFILLING;
  return gone > 0 ? OrderStatus.PARTIALLY_REFUNDED : OrderStatus.FULFILLED;
}

export async function recomputeOrderStatus(db: Db, orderId: number): Promise<OrderStatus> {
  const units = await db.esimUnit.findMany({ where: { orderItem: { orderId } }, select: { status: true } });
  const status = deriveOrderStatus(units);
  await db.order.update({ where: { id: orderId }, data: { status } });
  return status;
}
