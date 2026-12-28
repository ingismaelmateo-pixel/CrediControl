import {
  collection,
  deleteDoc,
  doc,
  limit,
  onSnapshot,
  query,
  runTransaction,
  serverTimestamp,
  where,
  type Unsubscribe,
} from 'firebase/firestore';
import { db, handleFirestoreError, OperationType } from '../lib/firebase';
import type { Currency } from '../types/finance';
import {
  INCOME_CATEGORIES,
  INCOME_FREQUENCIES,
  INCOME_STATUSES,
  RESERVE_STATUSES,
  type IncomeAuditEntry,
  type IncomeCategory,
  type IncomeFrequency,
  type IncomeRecord,
  type IncomeStatus,
  type ReserveMovementRecord,
  type ReserveMovementType,
  type ReserveRecord,
  type ReserveStatus,
} from '../types/planning';
import { toMinorUnits } from '../utils/calculations';
import { computeBillingPeriod, generateSafeId } from '../utils/finance';

export interface SaveIncomeInput {
  name: string;
  category: IncomeCategory;
  amountMinor: number;
  currency: Currency;
  date: string;
  frequency: IncomeFrequency;
  description: string;
  status: IncomeStatus;
  reconciled?: boolean;
  idempotencyKey: string;
}

export interface SaveReserveInput {
  id?: string;
  name: string;
  cardId: string;
  targetAmountMinor: number;
  currency: Currency;
  targetDate: string;
  status: ReserveStatus;
  notes: string;
}

export function mapFirestoreIncomeToModel(
  id: string,
  data: Record<string, unknown>,
): IncomeRecord {
  const isMinor = data.amountUnit === 'minor';
  const rawAmt = Number(data.amount ?? 0);
  const amountMinor = isMinor ? Math.round(rawAmt) : toMinorUnits(rawAmt);
  const rawCat = String(data.category ?? 'Otros');
  const rawFreq = String(data.frequency ?? 'Único');
  const rawStatus = String(data.status ?? 'Pendiente');

  return {
    id,
    ownerId: String(data.ownerId ?? ''),
    name: String(data.name ?? ''),
    category: INCOME_CATEGORIES.includes(rawCat as IncomeCategory)
      ? (rawCat as IncomeCategory)
      : 'Otros',
    amountMinor,
    currency: data.currency === 'USD' ? 'USD' : 'DOP',
    date: String(data.date ?? ''),
    billingPeriod: String(data.billingPeriod ?? String(data.date ?? '').slice(0, 7)),
    frequency: INCOME_FREQUENCIES.includes(rawFreq as IncomeFrequency)
      ? (rawFreq as IncomeFrequency)
      : 'Único',
    description: String(data.description ?? ''),
    status: INCOME_STATUSES.includes(rawStatus as IncomeStatus)
      ? (rawStatus as IncomeStatus)
      : 'Pendiente',
    reconciled: Boolean(data.reconciled),
    idempotencyKey: String(data.idempotencyKey ?? id),
    amountUnit: 'minor',
    createdAt: data.createdAt,
    updatedAt: data.updatedAt,
  };
}

export function mapFirestoreReserveToModel(
  id: string,
  data: Record<string, unknown>,
): ReserveRecord {
  const isMinor = data.amountUnit === 'minor';
  const rawTarget = Number(data.targetAmount ?? 0);
  const rawAcc = Number(data.accumulatedAmount ?? 0);
  const rawStatus = String(data.status ?? 'Activa');

  return {
    id,
    ownerId: String(data.ownerId ?? ''),
    name: String(data.name ?? ''),
    cardId: String(data.cardId ?? ''),
    targetAmountMinor: isMinor ? Math.round(rawTarget) : toMinorUnits(rawTarget),
    accumulatedAmountMinor: isMinor ? Math.round(rawAcc) : toMinorUnits(rawAcc),
    currency: data.currency === 'USD' ? 'USD' : 'DOP',
    targetDate: String(data.targetDate ?? ''),
    status: RESERVE_STATUSES.includes(rawStatus as ReserveStatus)
      ? (rawStatus as ReserveStatus)
      : 'Activa',
    notes: String(data.notes ?? ''),
    amountUnit: 'minor',
    createdAt: data.createdAt,
    updatedAt: data.updatedAt,
  };
}

function toTimestampMillis(ts: unknown): number {
  if (typeof (ts as { toMillis?: () => number })?.toMillis === 'function') {
    return (ts as { toMillis: () => number }).toMillis();
  }
  if (typeof ts === 'string') {
    const ms = Date.parse(ts);
    return Number.isNaN(ms) ? 0 : ms;
  }
  return 0;
}

export function subscribeToIncomeAuditLog(
  userId: string,
  incomeId: string,
  onData: (entries: IncomeAuditEntry[]) => void,
): Unsubscribe {
  const path = `users/${userId}/incomes/${incomeId}/auditLog`;
  return onSnapshot(
    query(collection(db, path), where('ownerId', '==', userId), limit(50)),
    (snap) => {
      const items = snap.docs
        .map((d) => ({
          id: d.id,
          ...(d.data() as Omit<IncomeAuditEntry, 'id'>),
        }))
        .sort((a, b) => toTimestampMillis(b.createdAt) - toTimestampMillis(a.createdAt));
      onData(items);
    },
    (err) => handleFirestoreError(err, OperationType.LIST, path),
  );
}

export function subscribeToReserveMovements(
  userId: string,
  reserveId: string,
  onData: (entries: ReserveMovementRecord[]) => void,
): Unsubscribe {
  const path = `users/${userId}/reserves/${reserveId}/movements`;
  return onSnapshot(
    query(collection(db, path), where('ownerId', '==', userId), limit(100)),
    (snap) => {
      const items = snap.docs
        .map((d) => {
          const data = d.data() as Record<string, unknown>;
          return {
            id: d.id,
            ownerId: String(data.ownerId ?? ''),
            reserveId: String(data.reserveId ?? reserveId),
            type: (data.type as ReserveMovementType) ?? 'contribution',
            amountMinor: Math.round(Number(data.amount ?? 0)),
            currency: data.currency === 'USD' ? 'USD' : 'DOP',
            date: String(data.date ?? ''),
            cardId: typeof data.cardId === 'string' ? data.cardId : undefined,
            paymentId: typeof data.paymentId === 'string' ? data.paymentId : undefined,
            idempotencyKey: String(data.idempotencyKey ?? d.id),
            notes: String(data.notes ?? ''),
            amountUnit: 'minor' as const,
            createdAt: data.createdAt,
          } satisfies ReserveMovementRecord;
        })
        .sort((a, b) => {
          const dateCmp = b.date.localeCompare(a.date);
          if (dateCmp !== 0) return dateCmp;
          return toTimestampMillis(b.createdAt) - toTimestampMillis(a.createdAt);
        });
      onData(items);
    },
    (err) => handleFirestoreError(err, OperationType.LIST, path),
  );
}

// ---- Incomes (Atomic & Audited) ----

export async function createIncomeIdempotent(
  userId: string,
  input: SaveIncomeInput,
): Promise<{ id: string; duplicate: boolean }> {
  const docId = input.idempotencyKey.startsWith('inc_')
    ? input.idempotencyKey
    : `inc_${input.idempotencyKey}`;
  const path = `users/${userId}/incomes/${docId}`;
  const ref = doc(db, `users/${userId}/incomes`, docId);
  const auditRef = doc(db, `users/${userId}/incomes/${docId}/auditLog`, `aud_${docId}_created`);

  try {
    let duplicate = false;
    await runTransaction(db, async (trx) => {
      const snap = await trx.get(ref);
      if (snap.exists()) {
        duplicate = true;
        return;
      }
      trx.set(ref, {
        ownerId: userId,
        name: input.name.trim(),
        category: input.category,
        amount: Math.round(input.amountMinor),
        amountUnit: 'minor',
        currency: input.currency,
        date: input.date,
        billingPeriod: input.date.slice(0, 7),
        frequency: input.frequency,
        description: input.description.trim(),
        status: input.status,
        reconciled: Boolean(input.reconciled),
        idempotencyKey: docId,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
      trx.set(auditRef, {
        ownerId: userId,
        entityId: docId,
        action: 'created',
        reason: `Ingreso registrado (${input.category} · ${input.status})`,
        newStatus: input.status,
        newAmountMinor: Math.round(input.amountMinor),
        createdAt: serverTimestamp(),
      });
    });
    return { id: docId, duplicate };
  } catch (err) {
    handleFirestoreError(err, OperationType.CREATE, path);
    throw err;
  }
}

export async function updateIncomeAudited(
  userId: string,
  existing: IncomeRecord,
  patch: Omit<SaveIncomeInput, 'idempotencyKey'>,
  reason: string,
): Promise<void> {
  const path = `users/${userId}/incomes/${existing.id}`;
  const ref = doc(db, `users/${userId}/incomes`, existing.id);
  const auditRef = doc(db, `users/${userId}/incomes/${existing.id}/auditLog`, generateSafeId('aud'));
  const action =
    patch.reconciled && !existing.reconciled
      ? 'reconciled'
      : patch.status === 'Recibido' && existing.status !== 'Recibido'
        ? 'received'
        : 'updated';

  try {
    await runTransaction(db, async (trx) => {
      const snap = await trx.get(ref);
      if (!snap.exists()) throw new Error('Ingreso no encontrado.');
      trx.update(ref, {
        name: patch.name.trim(),
        category: patch.category,
        amount: Math.round(patch.amountMinor),
        currency: patch.currency,
        date: patch.date,
        billingPeriod: patch.date.slice(0, 7),
        frequency: patch.frequency,
        description: patch.description.trim(),
        status: patch.status,
        reconciled: Boolean(patch.reconciled ?? existing.reconciled),
        updatedAt: serverTimestamp(),
      });
      trx.set(auditRef, {
        ownerId: userId,
        entityId: existing.id,
        action,
        reason: reason.trim().slice(0, 240),
        previousStatus: existing.status,
        newStatus: patch.status,
        previousAmountMinor: existing.amountMinor,
        newAmountMinor: Math.round(patch.amountMinor),
        createdAt: serverTimestamp(),
      });
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, path);
    throw err;
  }
}

export async function deleteIncomeIfUnreconciled(
  userId: string,
  income: IncomeRecord,
): Promise<void> {
  if (income.reconciled) {
    throw new Error('No se puede eliminar un ingreso que ya ha sido conciliado.');
  }
  const path = `users/${userId}/incomes/${income.id}`;
  try {
    await deleteDoc(doc(db, `users/${userId}/incomes`, income.id));
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, path);
    throw err;
  }
}

// ---- Reserves (Atomic Contributions, Withdrawals, and Card Payment Utilization) ----

export async function createOrUpdateReserveDoc(
  userId: string,
  input: SaveReserveInput,
  isUpdate: boolean,
): Promise<string> {
  const docId = input.id || generateSafeId('res');
  const path = `users/${userId}/reserves/${docId}`;
  const ref = doc(db, `users/${userId}/reserves`, docId);

  try {
    await runTransaction(db, async (trx) => {
      if (isUpdate) {
        const snap = await trx.get(ref);
        if (!snap.exists()) throw new Error('Reserva no encontrada.');
        const current = snap.data() as Record<string, unknown>;
        trx.update(ref, {
          name: input.name.trim(),
          cardId: input.cardId,
          targetAmount: Math.round(input.targetAmountMinor),
          accumulatedAmount: Math.round(Number(current.accumulatedAmount ?? 0)),
          targetDate: input.targetDate,
          status: input.status,
          notes: input.notes.trim(),
          updatedAt: serverTimestamp(),
        });
      } else {
        trx.set(ref, {
          ownerId: userId,
          name: input.name.trim(),
          cardId: input.cardId,
          targetAmount: Math.round(input.targetAmountMinor),
          accumulatedAmount: 0,
          amountUnit: 'minor',
          currency: input.currency,
          targetDate: input.targetDate,
          status: input.status,
          notes: input.notes.trim(),
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      }
    });
    return docId;
  } catch (err) {
    handleFirestoreError(err, isUpdate ? OperationType.UPDATE : OperationType.CREATE, path);
    throw err;
  }
}

export async function deleteReserveIfEmpty(
  userId: string,
  reserve: ReserveRecord,
): Promise<void> {
  if (reserve.accumulatedAmountMinor > 0) {
    throw new Error('Retira o utiliza los fondos acumulados antes de eliminar esta reserva.');
  }
  const path = `users/${userId}/reserves/${reserve.id}`;
  try {
    await deleteDoc(doc(db, `users/${userId}/reserves`, reserve.id));
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, path);
    throw err;
  }
}

/**
 * Atomically contributes or withdraws funds on a reserve and appends an immutable movement entry.
 */
export async function recordReserveCashflowAtomic(
  userId: string,
  reserveId: string,
  type: 'contribution' | 'withdrawal',
  amountMinor: number,
  date: string,
  notes: string,
  idempotencyKey: string,
): Promise<{ duplicate: boolean }> {
  const movId = idempotencyKey.startsWith('rmov_') ? idempotencyKey : `rmov_${idempotencyKey}`;
  const path = `users/${userId}/reserves/${reserveId}/movements/${movId}`;
  const reserveRef = doc(db, `users/${userId}/reserves`, reserveId);
  const movRef = doc(db, `users/${userId}/reserves/${reserveId}/movements`, movId);

  try {
    let duplicate = false;
    await runTransaction(db, async (trx) => {
      const [resSnap, movSnap] = await Promise.all([trx.get(reserveRef), trx.get(movRef)]);
      if (movSnap.exists()) {
        duplicate = true;
        return;
      }
      if (!resSnap.exists()) throw new Error('Reserva no encontrada.');
      const resData = resSnap.data() as Record<string, unknown>;
      const currentAcc = Math.round(Number(resData.accumulatedAmount ?? 0));
      const targetAmt = Math.round(Number(resData.targetAmount ?? 0));
      const delta = Math.round(amountMinor);

      if (type === 'withdrawal' && delta > currentAcc) {
        throw new Error('El retiro supera el monto acumulado en la reserva.');
      }
      const nextAcc = type === 'contribution' ? currentAcc + delta : currentAcc - delta;
      const nextStatus: ReserveStatus =
        resData.status === 'Cerrada'
          ? 'Cerrada'
          : nextAcc >= targetAmt && targetAmt > 0
            ? 'Completada'
            : 'Activa';

      trx.update(reserveRef, {
        accumulatedAmount: nextAcc,
        status: nextStatus,
        updatedAt: serverTimestamp(),
      });
      trx.set(movRef, {
        ownerId: userId,
        reserveId,
        type,
        amount: delta,
        amountUnit: 'minor',
        currency: resData.currency === 'USD' ? 'USD' : 'DOP',
        date,
        cardId: String(resData.cardId ?? ''),
        idempotencyKey: movId,
        notes: notes.trim(),
        createdAt: serverTimestamp(),
      });
    });
    return { duplicate };
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, path);
    throw err;
  }
}

/**
 * Atomically utilizes a reserve to pay a credit card:
 *   1. Checks deterministic payment doc ID (`pay_${idempotencyKey}`) so retries NEVER double-pay.
 *   2. Verifies reserve has sufficient accumulated funds.
 *   3. Decrements `reserve.accumulatedAmount`.
 *   4. Appends immutable `utilization` record in `reserves/{id}/movements/{movId}` linking `paymentId`.
 *   5. Creates posted payment in `users/{uid}/payments/{payId}` reducing card debt cleanly.
 */
export async function utilizeReserveForCardPaymentAtomic(
  userId: string,
  params: {
    reserveId: string;
    cardId: string;
    cardCutoffDay: number;
    amountMinor: number;
    date: string;
    reference: string;
    notes: string;
    idempotencyKey: string;
  },
): Promise<{ duplicate: boolean; paymentId: string }> {
  const payId = params.idempotencyKey.startsWith('pay_')
    ? params.idempotencyKey
    : `pay_${params.idempotencyKey}`;
  const movId = `rmov_${payId}`;
  const path = `users/${userId}/reserves/${params.reserveId}`;
  const reserveRef = doc(db, `users/${userId}/reserves`, params.reserveId);
  const movRef = doc(db, `users/${userId}/reserves/${params.reserveId}/movements`, movId);
  const paymentRef = doc(db, `users/${userId}/payments`, payId);
  const cardRef = doc(db, `users/${userId}/cards`, params.cardId);

  try {
    let duplicate = false;
    await runTransaction(db, async (trx) => {
      const [resSnap, paySnap, cardSnap] = await Promise.all([
        trx.get(reserveRef),
        trx.get(paymentRef),
        trx.get(cardRef),
      ]);
      if (paySnap.exists()) {
        duplicate = true;
        return;
      }
      if (!resSnap.exists()) throw new Error('Reserva no encontrada.');
      if (!cardSnap.exists()) throw new Error('Tarjeta destino no encontrada.');

      const resData = resSnap.data() as Record<string, unknown>;
      const cardData = cardSnap.data() as Record<string, unknown>;
      const resCurrency: Currency = resData.currency === 'USD' ? 'USD' : 'DOP';
      const cardCurrency: Currency = cardData.currency === 'USD' ? 'USD' : 'DOP';
      if (resCurrency !== cardCurrency) {
        throw new Error('La moneda de la reserva debe coincidir con la moneda de la tarjeta.');
      }

      const currentAcc = Math.round(Number(resData.accumulatedAmount ?? 0));
      const delta = Math.round(params.amountMinor);
      if (delta <= 0 || delta > currentAcc) {
        throw new Error('Fondos insuficientes en la reserva para realizar este pago.');
      }

      const billingPeriod = computeBillingPeriod(params.date, params.cardCutoffDay);
      const nextAcc = currentAcc - delta;
      const targetAmt = Math.round(Number(resData.targetAmount ?? 0));
      const nextStatus: ReserveStatus =
        nextAcc >= targetAmt && targetAmt > 0 ? 'Completada' : 'Activa';

      trx.update(reserveRef, {
        accumulatedAmount: nextAcc,
        status: nextStatus,
        updatedAt: serverTimestamp(),
      });
      trx.set(movRef, {
        ownerId: userId,
        reserveId: params.reserveId,
        type: 'utilization',
        amount: delta,
        amountUnit: 'minor',
        currency: resCurrency,
        date: params.date,
        cardId: params.cardId,
        paymentId: payId,
        idempotencyKey: movId,
        notes: params.notes.trim() || `Pago aplicado a tarjeta desde reserva "${String(resData.name ?? '')}"`,
        createdAt: serverTimestamp(),
      });
      trx.set(paymentRef, {
        ownerId: userId,
        cardId: params.cardId,
        date: params.date,
        billingPeriod,
        amount: delta,
        amountUnit: 'minor',
        currency: resCurrency,
        method: 'Reserva financiera',
        sourceAccount: `Reserva: ${String(resData.name ?? 'Fondo')}`.slice(0, 80),
        reference: (params.reference.trim() || `RES-${payId.slice(-6).toUpperCase()}`).slice(0, 80),
        status: 'Contabilizado',
        idempotencyKey: payId,
        notes: params.notes.trim() || `Utilización de reserva "${String(resData.name ?? '')}"`,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    });
    return { duplicate, paymentId: payId };
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, path);
    throw err;
  }
}
