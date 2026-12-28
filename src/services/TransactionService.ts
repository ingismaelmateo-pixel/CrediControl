import {
  collection,
  doc,
  limit,
  onSnapshot,
  query,
  runTransaction,
  serverTimestamp,
  where,
  type Unsubscribe,
} from 'firebase/firestore';
import {
  deleteObject,
  getDownloadURL,
  ref as storageRef,
  uploadBytes,
} from 'firebase/storage';
import { db, handleFirestoreError, OperationType, storage } from '../lib/firebase';
import type { Currency, ExpenseCategory } from '../types/finance';
import {
  LEDGER_STATUSES,
  TRANSACTION_TYPES,
  type LedgerAuditEntry,
  type LedgerPayment,
  type LedgerStatus,
  type LedgerTransaction,
  type TransactionDirection,
  type TransactionReceipt,
  type TransactionType,
} from '../types/transaction';
import { toMinorUnits } from '../utils/calculations';
import { generateSafeId } from '../utils/finance';
import {
  buildFirestoreReceiptPayload,
  resolveReceiptMimeType,
  sanitizeReceiptFileName,
  validateReceiptFile,
} from '../utils/receipts';

export interface CreateTransactionInput {
  cardId: string;
  date: string;
  billingPeriod: string;
  merchant: string;
  description: string;
  category: ExpenseCategory;
  amountMinor: number;
  currency: Currency;
  type: TransactionType;
  direction: TransactionDirection;
  status: LedgerStatus;
  installmentCount: number;
  idempotencyKey: string;
  relatedTransactionId?: string;
  receipt?: TransactionReceipt | null;
  receiptFile?: File | null;
  notes: string;
}

export interface CreatePaymentInput {
  cardId: string;
  date: string;
  billingPeriod: string;
  amountMinor: number;
  currency: Currency;
  method: string;
  sourceAccount: string;
  reference: string;
  status: LedgerStatus;
  idempotencyKey: string;
  receipt?: TransactionReceipt | null;
  receiptFile?: File | null;
  notes: string;
}

function parseReceipt(raw: unknown): TransactionReceipt | null {
  if (!raw || typeof raw !== 'object') return null;
  const o = raw as Record<string, unknown>;
  if (!o.downloadUrl || !o.fileName) return null;
  return {
    fileName: String(o.fileName),
    storagePath: String(o.storagePath ?? ''),
    downloadUrl: String(o.downloadUrl),
    contentType: String(o.contentType ?? 'application/pdf'),
    sizeBytes: Math.max(0, Math.round(Number(o.sizeBytes ?? 0))),
    uploadedAt: String(o.uploadedAt ?? ''),
  };
}

export function mapFirestoreTransactionToModel(
  id: string,
  data: Record<string, unknown>,
): LedgerTransaction {
  const isMinor = data.amountUnit === 'minor';
  const rawAmount = Number(data.amount ?? 0);
  const amountMinor = isMinor ? Math.round(rawAmount) : toMinorUnits(rawAmount);

  const rawType = String(data.type ?? 'Compra');
  const type: TransactionType = TRANSACTION_TYPES.includes(rawType as TransactionType)
    ? (rawType as TransactionType)
    : 'Compra';

  const rawDirection = String(data.direction ?? 'charge');
  const direction: TransactionDirection = rawDirection === 'credit' ? 'credit' : 'charge';

  const rawStatus = String(data.status ?? 'Contabilizado');
  const status: LedgerStatus = LEDGER_STATUSES.includes(rawStatus as LedgerStatus)
    ? (rawStatus as LedgerStatus)
    : 'Contabilizado';

  const installmentCount = Math.max(1, Math.round(Number(data.installmentCount ?? 1)));
  const installmentsPaid = Math.min(
    installmentCount,
    Math.max(0, Math.round(Number(data.installmentsPaid ?? 0))),
  );

  return {
    id,
    ownerId: String(data.ownerId ?? ''),
    cardId: String(data.cardId ?? ''),
    date: String(data.date ?? ''),
    billingPeriod: String(data.billingPeriod ?? ''),
    merchant: String(data.merchant ?? ''),
    description: String(data.description ?? ''),
    category: (data.category as ExpenseCategory) ?? 'Otros',
    amountMinor,
    currency: data.currency === 'USD' ? 'USD' : 'DOP',
    type,
    direction,
    status,
    installmentCount,
    installmentsPaid,
    idempotencyKey: String(data.idempotencyKey ?? id),
    relatedTransactionId:
      typeof data.relatedTransactionId === 'string' ? data.relatedTransactionId : undefined,
    receipt: parseReceipt(data.receipt),
    notes: String(data.notes ?? ''),
    amountUnit: 'minor',
    sourceCollection: 'transactions',
    createdAt: data.createdAt,
    updatedAt: data.updatedAt,
  };
}

export function mapFirestorePaymentToModel(
  id: string,
  data: Record<string, unknown>,
): LedgerPayment {
  const isMinor = data.amountUnit === 'minor';
  const rawAmount = Number(data.amount ?? 0);
  const amountMinor = isMinor ? Math.round(rawAmount) : toMinorUnits(rawAmount);

  const rawStatus = String(data.status ?? 'Contabilizado');
  const status: LedgerStatus = LEDGER_STATUSES.includes(rawStatus as LedgerStatus)
    ? (rawStatus as LedgerStatus)
    : 'Contabilizado';

  return {
    id,
    ownerId: String(data.ownerId ?? ''),
    cardId: String(data.cardId ?? ''),
    date: String(data.date ?? ''),
    billingPeriod: String(data.billingPeriod ?? ''),
    amountMinor,
    currency: data.currency === 'USD' ? 'USD' : 'DOP',
    method: String(data.method ?? ''),
    sourceAccount: String(data.sourceAccount ?? data.method ?? 'Cuenta bancaria'),
    reference: String(data.reference ?? ''),
    status,
    idempotencyKey: String(data.idempotencyKey ?? `legacy_pay_${id}`),
    receipt: parseReceipt(data.receipt),
    notes: String(data.notes ?? ''),
    amountUnit: 'minor',
    createdAt: data.createdAt,
    updatedAt: data.updatedAt,
  };
}

export function subscribeToTransactions(
  userId: string,
  onData: (items: LedgerTransaction[]) => void,
): Unsubscribe {
  const path = `users/${userId}/transactions`;
  return onSnapshot(
    query(collection(db, path), where('ownerId', '==', userId), limit(500)),
    (snap) => {
      onData(snap.docs.map((d) => mapFirestoreTransactionToModel(d.id, d.data())));
    },
    (err) => handleFirestoreError(err, OperationType.LIST, path),
  );
}

export function subscribeToTransactionAuditLog(
  userId: string,
  transactionId: string,
  onData: (entries: LedgerAuditEntry[]) => void,
): Unsubscribe {
  const path = `users/${userId}/transactions/${transactionId}/auditLog`;
  return onSnapshot(
    query(collection(db, path), where('ownerId', '==', userId), limit(50)),
    (snap) => {
      const items = snap.docs
        .map((d) => ({
          id: d.id,
          ...(d.data() as Omit<LedgerAuditEntry, 'id'>),
        }))
        .sort((a, b) => {
          const ta =
            typeof (a.createdAt as { toMillis?: () => number })?.toMillis === 'function'
              ? (a.createdAt as { toMillis: () => number }).toMillis()
              : 0;
          const tb =
            typeof (b.createdAt as { toMillis?: () => number })?.toMillis === 'function'
              ? (b.createdAt as { toMillis: () => number }).toMillis()
              : 0;
          return tb - ta;
        });
      onData(items);
    },
    (err) => handleFirestoreError(err, OperationType.LIST, path),
  );
}

export async function uploadTransactionReceipt(
  userId: string,
  transactionId: string,
  file: File,
): Promise<TransactionReceipt> {
  const validationError = validateReceiptFile(file);
  if (validationError) throw new Error(validationError);

  const contentType = resolveReceiptMimeType(file) ?? 'application/pdf';
  const fallbackExt =
    contentType === 'image/jpeg'
      ? '.jpg'
      : contentType === 'image/png'
        ? '.png'
        : contentType === 'image/webp'
          ? '.webp'
          : '.pdf';
  const safeName = sanitizeReceiptFileName(file.name, fallbackExt);
  const storagePath = `users/${userId}/transactions/${transactionId}/${Date.now()}_${safeName}`;
  const fileRef = storageRef(storage, storagePath);

  await uploadBytes(fileRef, file, {
    contentType,
    customMetadata: {
      ownerId: userId,
      transactionId,
    },
  });
  const downloadUrl = await getDownloadURL(fileRef);

  return {
    fileName: file.name.trim().slice(0, 160),
    storagePath,
    downloadUrl,
    contentType,
    sizeBytes: file.size,
    uploadedAt: new Date().toISOString(),
  };
}

export async function uploadPaymentReceipt(
  userId: string,
  paymentId: string,
  file: File,
): Promise<TransactionReceipt> {
  const validationError = validateReceiptFile(file);
  if (validationError) throw new Error(validationError);

  const contentType = resolveReceiptMimeType(file) ?? 'application/pdf';
  const fallbackExt =
    contentType === 'image/jpeg'
      ? '.jpg'
      : contentType === 'image/png'
        ? '.png'
        : contentType === 'image/webp'
          ? '.webp'
          : '.pdf';
  const safeName = sanitizeReceiptFileName(file.name, fallbackExt);
  const storagePath = `users/${userId}/payments/${paymentId}/${Date.now()}_${safeName}`;
  const fileRef = storageRef(storage, storagePath);

  await uploadBytes(fileRef, file, {
    contentType,
    customMetadata: {
      ownerId: userId,
      paymentId,
    },
  });
  const downloadUrl = await getDownloadURL(fileRef);

  return {
    fileName: file.name.trim().slice(0, 160),
    storagePath,
    downloadUrl,
    contentType,
    sizeBytes: file.size,
    uploadedAt: new Date().toISOString(),
  };
}

export async function deleteTransactionReceiptFile(storagePath: string): Promise<void> {
  if (!storagePath) return;
  try {
    await deleteObject(storageRef(storage, storagePath));
  } catch {
    // Ignore missing object errors so metadata cleanup still completes cleanly
  }
}

export async function setPaymentReceiptAtomic(
  userId: string,
  payment: LedgerPayment,
  receipt: TransactionReceipt | null,
): Promise<void> {
  const path = `users/${userId}/payments/${payment.id}`;
  const ref = doc(db, `users/${userId}/payments`, payment.id);
  const cleanReceipt = buildFirestoreReceiptPayload(receipt);

  try {
    await runTransaction(db, async (trx) => {
      const snap = await trx.get(ref);
      if (!snap.exists()) throw new Error('Pago no encontrado.');
      trx.update(ref, {
        receipt: cleanReceipt,
        sourceAccount: payment.sourceAccount || payment.method,
        amount: Math.round(payment.amountMinor),
        amountUnit: 'minor',
        idempotencyKey: payment.idempotencyKey || payment.id,
        updatedAt: serverTimestamp(),
      });
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, path);
    throw err;
  }
}

export async function setTransactionReceiptAtomic(
  userId: string,
  tx: LedgerTransaction,
  receipt: TransactionReceipt | null,
  reason: string,
): Promise<void> {
  const txPath = `users/${userId}/transactions/${tx.id}`;
  const txRef = doc(db, `users/${userId}/transactions`, tx.id);
  const auditRef = doc(
    db,
    `users/${userId}/transactions/${tx.id}/auditLog`,
    generateSafeId('aud'),
  );
  const cleanReceipt = buildFirestoreReceiptPayload(receipt);
  const action = cleanReceipt ? 'receipt_attached' : 'receipt_removed';

  try {
    await runTransaction(db, async (trx) => {
      const snap = await trx.get(txRef);
      if (!snap.exists()) throw new Error('Movimiento no encontrado.');
      trx.update(txRef, {
        receipt: cleanReceipt,
        updatedAt: serverTimestamp(),
      });
      trx.set(auditRef, {
        ownerId: userId,
        entityId: tx.id,
        action,
        reason: reason.trim().slice(0, 240),
        createdAt: serverTimestamp(),
      });
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, txPath);
    throw err;
  }
}

/**
 * Idempotent creation using deterministic doc ID (tx_{idempotencyKey}) inside runTransaction.
 * Guarantees Firebase retries can NEVER duplicate a charge or credit.
 * If receiptFile is provided, uploads to private per-user Firebase Storage and cleans up on error.
 */
export async function createTransactionIdempotent(
  userId: string,
  input: CreateTransactionInput,
): Promise<{ id: string; duplicate: boolean }> {
  const docId = input.idempotencyKey.startsWith('tx_')
    ? input.idempotencyKey
    : `tx_${input.idempotencyKey}`;
  const txPath = `users/${userId}/transactions/${docId}`;
  const txRef = doc(db, `users/${userId}/transactions`, docId);
  const auditId = `aud_${docId}_created`;
  const auditRef = doc(db, `users/${userId}/transactions/${docId}/auditLog`, auditId);

  let uploadedReceipt: TransactionReceipt | null = input.receipt ?? null;
  let didUploadNow = false;

  if (input.receiptFile) {
    uploadedReceipt = await uploadTransactionReceipt(userId, docId, input.receiptFile);
    didUploadNow = true;
  }

  try {
    let duplicate = false;
    await runTransaction(db, async (trx) => {
      const existingSnap = await trx.get(txRef);
      if (existingSnap.exists()) {
        duplicate = true;
        return;
      }

      const payload: Record<string, unknown> = {
        ownerId: userId,
        cardId: input.cardId,
        date: input.date,
        billingPeriod: input.billingPeriod,
        merchant: input.merchant.trim(),
        description: input.description.trim(),
        category: input.category,
        amount: Math.round(input.amountMinor),
        amountUnit: 'minor',
        currency: input.currency,
        type: input.type,
        direction: input.direction,
        status: input.status,
        installmentCount: Math.max(1, Math.round(input.installmentCount)),
        installmentsPaid: 0,
        idempotencyKey: docId,
        notes: input.notes.trim(),
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      };
      if (input.relatedTransactionId) {
        payload.relatedTransactionId = input.relatedTransactionId;
      }
      const cleanReceipt = buildFirestoreReceiptPayload(uploadedReceipt);
      if (cleanReceipt) {
        payload.receipt = cleanReceipt;
      }

      trx.set(txRef, payload);
      trx.set(auditRef, {
        ownerId: userId,
        entityId: docId,
        action: 'created',
        reason: cleanReceipt
          ? `Registro inicial (${input.type} · ${input.status}) con factura adjunta`
          : `Registro inicial (${input.type} · ${input.status})`,
        newStatus: input.status,
        newAmountMinor: Math.round(input.amountMinor),
        createdAt: serverTimestamp(),
      });
    });

    if (duplicate && didUploadNow && uploadedReceipt?.storagePath) {
      await deleteTransactionReceiptFile(uploadedReceipt.storagePath);
    }

    return { id: docId, duplicate };
  } catch (err) {
    if (didUploadNow && uploadedReceipt?.storagePath) {
      await deleteTransactionReceiptFile(uploadedReceipt.storagePath);
    }
    handleFirestoreError(err, OperationType.CREATE, txPath);
    throw err;
  }
}

/**
 * Idempotent payment creation using deterministic doc ID (pay_{idempotencyKey}) inside runTransaction.
 * Never deletes or modifies expenses. Never duplicates on network retries.
 */
export async function createPaymentIdempotent(
  userId: string,
  input: CreatePaymentInput,
): Promise<{ id: string; duplicate: boolean }> {
  const docId = input.idempotencyKey.startsWith('pay_')
    ? input.idempotencyKey
    : `pay_${input.idempotencyKey}`;
  const path = `users/${userId}/payments/${docId}`;
  const ref = doc(db, `users/${userId}/payments`, docId);

  let uploadedReceipt: TransactionReceipt | null = input.receipt ?? null;
  let didUploadNow = false;

  if (input.receiptFile) {
    uploadedReceipt = await uploadPaymentReceipt(userId, docId, input.receiptFile);
    didUploadNow = true;
  }

  try {
    let duplicate = false;
    await runTransaction(db, async (trx) => {
      const existingSnap = await trx.get(ref);
      if (existingSnap.exists()) {
        duplicate = true;
        return;
      }

      const payload: Record<string, unknown> = {
        ownerId: userId,
        cardId: input.cardId,
        date: input.date,
        billingPeriod: input.billingPeriod,
        amount: Math.round(input.amountMinor),
        amountUnit: 'minor',
        currency: input.currency,
        method: input.method.trim(),
        sourceAccount: input.sourceAccount.trim(),
        reference: input.reference.trim(),
        status: input.status,
        idempotencyKey: docId,
        notes: input.notes.trim(),
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      };
      const cleanReceipt = buildFirestoreReceiptPayload(uploadedReceipt);
      if (cleanReceipt) {
        payload.receipt = cleanReceipt;
      }

      trx.set(ref, payload);
    });

    if (duplicate && didUploadNow && uploadedReceipt?.storagePath) {
      await deleteTransactionReceiptFile(uploadedReceipt.storagePath);
    }

    return { id: docId, duplicate };
  } catch (err) {
    if (didUploadNow && uploadedReceipt?.storagePath) {
      await deleteTransactionReceiptFile(uploadedReceipt.storagePath);
    }
    handleFirestoreError(err, OperationType.CREATE, path);
    throw err;
  }
}

export async function confirmPendingTransaction(
  userId: string,
  tx: LedgerTransaction,
  reason = 'Confirmado como contabilizado',
): Promise<void> {
  const txPath = `users/${userId}/transactions/${tx.id}`;
  const txRef = doc(db, `users/${userId}/transactions`, tx.id);
  const auditRef = doc(
    db,
    `users/${userId}/transactions/${tx.id}/auditLog`,
    generateSafeId('aud'),
  );

  try {
    await runTransaction(db, async (trx) => {
      const snap = await trx.get(txRef);
      if (!snap.exists()) throw new Error('Movimiento no encontrado.');
      trx.update(txRef, {
        status: 'Contabilizado',
        updatedAt: serverTimestamp(),
      });
      trx.set(auditRef, {
        ownerId: userId,
        entityId: tx.id,
        action: 'confirmed',
        reason: reason.trim().slice(0, 240),
        previousStatus: tx.status,
        newStatus: 'Contabilizado',
        createdAt: serverTimestamp(),
      });
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, txPath);
    throw err;
  }
}

export async function reverseTransactionAudited(
  userId: string,
  tx: LedgerTransaction,
  reason: string,
): Promise<void> {
  const txPath = `users/${userId}/transactions/${tx.id}`;
  const txRef = doc(db, `users/${userId}/transactions`, tx.id);
  const auditRef = doc(
    db,
    `users/${userId}/transactions/${tx.id}/auditLog`,
    generateSafeId('aud'),
  );

  try {
    await runTransaction(db, async (trx) => {
      const snap = await trx.get(txRef);
      if (!snap.exists()) throw new Error('Movimiento no encontrado.');
      trx.update(txRef, {
        status: 'Revertido',
        updatedAt: serverTimestamp(),
      });
      trx.set(auditRef, {
        ownerId: userId,
        entityId: tx.id,
        action: 'reversed',
        reason: reason.trim().slice(0, 240),
        previousStatus: tx.status,
        newStatus: 'Revertido',
        previousAmountMinor: tx.amountMinor,
        newAmountMinor: 0,
        createdAt: serverTimestamp(),
      });
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, txPath);
    throw err;
  }
}

export async function correctTransactionAudited(
  userId: string,
  tx: LedgerTransaction,
  patch: {
    merchant: string;
    description: string;
    amountMinor: number;
    category: ExpenseCategory;
    notes: string;
  },
  reason: string,
): Promise<void> {
  const txPath = `users/${userId}/transactions/${tx.id}`;
  const txRef = doc(db, `users/${userId}/transactions`, tx.id);
  const auditRef = doc(
    db,
    `users/${userId}/transactions/${tx.id}/auditLog`,
    generateSafeId('aud'),
  );

  try {
    await runTransaction(db, async (trx) => {
      const snap = await trx.get(txRef);
      if (!snap.exists()) throw new Error('Movimiento no encontrado.');
      const nextMinor = Math.round(patch.amountMinor);
      trx.update(txRef, {
        merchant: patch.merchant.trim(),
        description: patch.description.trim(),
        amount: nextMinor,
        category: patch.category,
        notes: patch.notes.trim(),
        updatedAt: serverTimestamp(),
      });
      trx.set(auditRef, {
        ownerId: userId,
        entityId: tx.id,
        action: 'corrected',
        reason: reason.trim().slice(0, 240),
        previousAmountMinor: tx.amountMinor,
        newAmountMinor: nextMinor,
        createdAt: serverTimestamp(),
      });
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, txPath);
    throw err;
  }
}

export async function updateInstallmentsPaid(
  userId: string,
  tx: LedgerTransaction,
  paidCount: number,
): Promise<void> {
  const bounded = Math.min(tx.installmentCount, Math.max(0, Math.round(paidCount)));
  const txPath = `users/${userId}/transactions/${tx.id}`;
  const txRef = doc(db, `users/${userId}/transactions`, tx.id);
  const auditRef = doc(
    db,
    `users/${userId}/transactions/${tx.id}/auditLog`,
    generateSafeId('aud'),
  );

  try {
    await runTransaction(db, async (trx) => {
      const snap = await trx.get(txRef);
      if (!snap.exists()) throw new Error('Movimiento no encontrado.');
      trx.update(txRef, {
        installmentsPaid: bounded,
        updatedAt: serverTimestamp(),
      });
      trx.set(auditRef, {
        ownerId: userId,
        entityId: tx.id,
        action: 'installment_updated',
        reason: `Cuotas pagadas actualizadas: ${bounded} de ${tx.installmentCount}`,
        createdAt: serverTimestamp(),
      });
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, txPath);
    throw err;
  }
}

export async function confirmPendingPayment(
  userId: string,
  payment: LedgerPayment,
): Promise<void> {
  const path = `users/${userId}/payments/${payment.id}`;
  const ref = doc(db, `users/${userId}/payments`, payment.id);
  try {
    await runTransaction(db, async (trx) => {
      const snap = await trx.get(ref);
      if (!snap.exists()) throw new Error('Pago no encontrado.');
      trx.update(ref, {
        status: 'Contabilizado',
        sourceAccount: payment.sourceAccount || payment.method,
        amount: Math.round(payment.amountMinor),
        amountUnit: 'minor',
        idempotencyKey: payment.idempotencyKey || payment.id,
        updatedAt: serverTimestamp(),
      });
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, path);
    throw err;
  }
}

export async function reversePaymentAudited(
  userId: string,
  payment: LedgerPayment,
  reason: string,
): Promise<void> {
  const path = `users/${userId}/payments/${payment.id}`;
  const ref = doc(db, `users/${userId}/payments`, payment.id);
  try {
    await runTransaction(db, async (trx) => {
      const snap = await trx.get(ref);
      if (!snap.exists()) throw new Error('Pago no encontrado.');
      const nextNotes = payment.notes
        ? `${payment.notes} | Revertido: ${reason.trim()}`.slice(0, 400)
        : `Revertido: ${reason.trim()}`.slice(0, 400);
      trx.update(ref, {
        status: 'Revertido',
        sourceAccount: payment.sourceAccount || payment.method,
        amount: Math.round(payment.amountMinor),
        amountUnit: 'minor',
        idempotencyKey: payment.idempotencyKey || payment.id,
        notes: nextNotes,
        updatedAt: serverTimestamp(),
      });
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, path);
    throw err;
  }
}
