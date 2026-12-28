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
import {
  deleteObject,
  getDownloadURL,
  ref as storageRef,
  uploadBytes,
} from 'firebase/storage';
import { db, handleFirestoreError, OperationType, storage } from '../lib/firebase';
import type {
  ReconciliationStatus,
  StatementAttachment,
  StatementAuditAction,
  StatementAuditEntry,
  StatementRecord,
  StatementSnapshot,
  UnidentifiedMovement,
} from '../types/statement';
import type { Currency } from '../types/finance';
import { toMinorUnits } from '../utils/calculations';
import { generateSafeId, getCycleDateRange } from '../utils/finance';
import { sanitizeStorageFileName, validatePdfFile } from '../utils/statements';

export interface SaveStatementInput {
  id?: string;
  cardId: string;
  period: string;
  currency: Currency;
  cycleStartDate: string;
  cutoffDate: string;
  dueDate: string;
  datesConfirmedFromBank: boolean;
  previousBalanceMinor: number;
  bankPurchasesMinor: number;
  bankPaymentsMinor: number;
  bankCreditsMinor: number;
  bankInterestMinor: number;
  bankFeesMinor: number;
  bankBalanceAtCutoffMinor: number;
  minimumPaymentMinor: number | null;
  fullPaymentToAvoidInterestMinor: number | null;
  notes: string;
  reconciliationStatus?: ReconciliationStatus;
  unidentifiedItems?: UnidentifiedMovement[];
  attachment?: StatementAttachment | null;
  reconciledSnapshot?: StatementSnapshot | null;
  reconciledAt?: string | null;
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

function parseUnidentifiedItems(raw: unknown): UnidentifiedMovement[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object'))
    .map((item) => ({
      id: String(item.id ?? generateSafeId('ui')),
      description: String(item.description ?? ''),
      date: String(item.date ?? ''),
      amountMinor: Math.max(0, Math.round(Number(item.amountMinor ?? 0))),
      direction: item.direction === 'credit' ? 'credit' : 'charge',
      status: item.status === 'resolved' ? 'resolved' : 'pending_investigation',
      notes: String(item.notes ?? ''),
    }));
}

function parseAttachment(raw: unknown): StatementAttachment | null {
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

function parseSnapshot(raw: unknown): StatementSnapshot | null {
  if (!raw || typeof raw !== 'object') return null;
  const o = raw as Record<string, unknown>;
  return {
    cycleStartDate: String(o.cycleStartDate ?? ''),
    cutoffDate: String(o.cutoffDate ?? ''),
    dueDate: String(o.dueDate ?? ''),
    previousBalanceMinor: Math.round(Number(o.previousBalanceMinor ?? 0)),
    bankPurchasesMinor: Math.round(Number(o.bankPurchasesMinor ?? 0)),
    bankPaymentsMinor: Math.round(Number(o.bankPaymentsMinor ?? 0)),
    bankCreditsMinor: Math.round(Number(o.bankCreditsMinor ?? 0)),
    bankInterestMinor: Math.round(Number(o.bankInterestMinor ?? 0)),
    bankFeesMinor: Math.round(Number(o.bankFeesMinor ?? 0)),
    bankBalanceAtCutoffMinor: Math.round(Number(o.bankBalanceAtCutoffMinor ?? 0)),
    systemBalanceAtCutoffMinor: Math.round(Number(o.systemBalanceAtCutoffMinor ?? 0)),
    differenceMinor: Math.round(Number(o.differenceMinor ?? 0)),
    minimumPaymentMinor:
      o.minimumPaymentMinor === null || o.minimumPaymentMinor === undefined
        ? null
        : Math.round(Number(o.minimumPaymentMinor)),
    fullPaymentToAvoidInterestMinor:
      o.fullPaymentToAvoidInterestMinor === null || o.fullPaymentToAvoidInterestMinor === undefined
        ? null
        : Math.round(Number(o.fullPaymentToAvoidInterestMinor)),
    capturedAt: String(o.capturedAt ?? ''),
  };
}

/**
 * Maps both canonical Phase 5 V2 documents (minor integer units) and legacy Phase 1 V1 documents.
 */
export function mapFirestoreStatementToModel(
  id: string,
  data: Record<string, unknown>,
): StatementRecord {
  const isV2 = data.amountUnit === 'minor';
  const period = String(data.period ?? '');
  const cutoffDate = String(data.cutoffDate ?? '');
  const dueDate = String(data.dueDate ?? '');
  const defaultDay = Number(cutoffDate.split('-')[2]) || 15;
  const fallbackRange = period ? getCycleDateRange(period, defaultDay) : { startDate: cutoffDate };

  if (isV2) {
    const rawStatus = String(data.reconciliationStatus ?? 'pending');
    const status: ReconciliationStatus =
      rawStatus === 'reconciled' || rawStatus === 'in_review' ? rawStatus : 'pending';

    return {
      id,
      ownerId: String(data.ownerId ?? ''),
      cardId: String(data.cardId ?? ''),
      period,
      currency: data.currency === 'USD' ? 'USD' : 'DOP',
      cycleStartDate: String(data.cycleStartDate ?? fallbackRange.startDate),
      cutoffDate,
      dueDate,
      datesConfirmedFromBank: Boolean(data.datesConfirmedFromBank),
      previousBalanceMinor: Math.round(Number(data.previousBalanceMinor ?? 0)),
      bankPurchasesMinor: Math.round(Number(data.bankPurchasesMinor ?? 0)),
      bankPaymentsMinor: Math.round(Number(data.bankPaymentsMinor ?? 0)),
      bankCreditsMinor: Math.round(Number(data.bankCreditsMinor ?? 0)),
      bankInterestMinor: Math.round(Number(data.bankInterestMinor ?? 0)),
      bankFeesMinor: Math.round(Number(data.bankFeesMinor ?? 0)),
      bankBalanceAtCutoffMinor: Math.round(Number(data.bankBalanceAtCutoffMinor ?? 0)),
      minimumPaymentMinor:
        data.minimumPaymentMinor === null || data.minimumPaymentMinor === undefined
          ? null
          : Math.round(Number(data.minimumPaymentMinor)),
      fullPaymentToAvoidInterestMinor:
        data.fullPaymentToAvoidInterestMinor === null ||
        data.fullPaymentToAvoidInterestMinor === undefined
          ? null
          : Math.round(Number(data.fullPaymentToAvoidInterestMinor)),
      reconciliationStatus: status,
      unidentifiedItems: parseUnidentifiedItems(data.unidentifiedItems),
      attachment: parseAttachment(data.attachment),
      reconciledSnapshot: parseSnapshot(data.reconciledSnapshot),
      reconciledAt: typeof data.reconciledAt === 'string' ? data.reconciledAt : null,
      notes: String(data.notes ?? ''),
      amountUnit: 'minor',
      isLegacyV1: false,
      createdAt: data.createdAt,
      updatedAt: data.updatedAt,
    };
  }

  // Legacy V1 conversion (do NOT invent payments if 0)
  const legacyMin = Number(data.minimumPayment ?? 0);
  const legacyFull = Number(data.fullPaymentToAvoidInterest ?? 0);
  return {
    id,
    ownerId: String(data.ownerId ?? ''),
    cardId: String(data.cardId ?? ''),
    period,
    currency: data.currency === 'USD' ? 'USD' : 'DOP',
    cycleStartDate: fallbackRange.startDate,
    cutoffDate,
    dueDate,
    datesConfirmedFromBank: false,
    previousBalanceMinor: toMinorUnits(Number(data.previousBalance ?? 0)),
    bankPurchasesMinor: 0,
    bankPaymentsMinor: 0,
    bankCreditsMinor: toMinorUnits(Number(data.bankCredits ?? 0)),
    bankInterestMinor: toMinorUnits(Number(data.bankInterest ?? 0)),
    bankFeesMinor: toMinorUnits(Number(data.bankFees ?? 0)),
    bankBalanceAtCutoffMinor: toMinorUnits(Number(data.bankBalanceAtCutoff ?? 0)),
    minimumPaymentMinor: legacyMin > 0 ? toMinorUnits(legacyMin) : null,
    fullPaymentToAvoidInterestMinor: legacyFull > 0 ? toMinorUnits(legacyFull) : null,
    reconciliationStatus: 'pending',
    unidentifiedItems: [],
    attachment: null,
    reconciledSnapshot: null,
    reconciledAt: null,
    notes: String(data.notes ?? ''),
    amountUnit: 'minor',
    isLegacyV1: true,
    createdAt: data.createdAt,
    updatedAt: data.updatedAt,
  };
}

export function subscribeToStatementAuditLog(
  userId: string,
  statementId: string,
  onData: (entries: StatementAuditEntry[]) => void,
): Unsubscribe {
  const path = `users/${userId}/statements/${statementId}/auditLog`;
  return onSnapshot(
    query(collection(db, path), where('ownerId', '==', userId), limit(60)),
    (snap) => {
      const items = snap.docs
        .map((d) => ({
          id: d.id,
          ...(d.data() as Omit<StatementAuditEntry, 'id'>),
        }))
        .sort((a, b) => toTimestampMillis(b.createdAt) - toTimestampMillis(a.createdAt));
      onData(items);
    },
    (err) => handleFirestoreError(err, OperationType.LIST, path),
  );
}

function buildV2FirestorePayload(
  userId: string,
  input: SaveStatementInput,
  existing?: StatementRecord,
) {
  return {
    ownerId: userId,
    cardId: input.cardId,
    period: input.period,
    currency: input.currency,
    cycleStartDate: input.cycleStartDate,
    cutoffDate: input.cutoffDate,
    dueDate: input.dueDate,
    datesConfirmedFromBank: Boolean(input.datesConfirmedFromBank),
    previousBalanceMinor: Math.round(input.previousBalanceMinor),
    bankPurchasesMinor: Math.round(input.bankPurchasesMinor),
    bankPaymentsMinor: Math.round(input.bankPaymentsMinor),
    bankCreditsMinor: Math.round(input.bankCreditsMinor),
    bankInterestMinor: Math.round(input.bankInterestMinor),
    bankFeesMinor: Math.round(input.bankFeesMinor),
    bankBalanceAtCutoffMinor: Math.round(input.bankBalanceAtCutoffMinor),
    minimumPaymentMinor:
      input.minimumPaymentMinor === null ? null : Math.round(input.minimumPaymentMinor),
    fullPaymentToAvoidInterestMinor:
      input.fullPaymentToAvoidInterestMinor === null
        ? null
        : Math.round(input.fullPaymentToAvoidInterestMinor),
    reconciliationStatus: input.reconciliationStatus ?? existing?.reconciliationStatus ?? 'pending',
    unidentifiedItems: (input.unidentifiedItems ?? existing?.unidentifiedItems ?? []).map((item) => ({
      id: item.id,
      description: item.description.trim().slice(0, 160),
      date: item.date,
      amountMinor: Math.round(item.amountMinor),
      direction: item.direction,
      status: item.status,
      notes: item.notes.trim().slice(0, 240),
    })),
    attachment: input.attachment !== undefined ? input.attachment : existing?.attachment ?? null,
    reconciledSnapshot:
      input.reconciledSnapshot !== undefined
        ? input.reconciledSnapshot
        : existing?.reconciledSnapshot ?? null,
    reconciledAt: input.reconciledAt !== undefined ? input.reconciledAt : existing?.reconciledAt ?? null,
    notes: input.notes.trim().slice(0, 400),
    amountUnit: 'minor' as const,
  };
}

export async function saveStatementAtomic(
  userId: string,
  input: SaveStatementInput,
  existing: StatementRecord | null,
  reason = 'Registro de estado de cuenta bancario',
): Promise<string> {
  const docId = existing?.id || input.id || generateSafeId('stmt');
  const path = `users/${userId}/statements/${docId}`;
  const ref = doc(db, `users/${userId}/statements`, docId);
  const auditRef = doc(db, `users/${userId}/statements/${docId}/auditLog`, generateSafeId('aud'));

  const datesChanged = Boolean(
    existing &&
      (existing.cycleStartDate !== input.cycleStartDate ||
        existing.cutoffDate !== input.cutoffDate ||
        existing.dueDate !== input.dueDate),
  );
  const action: StatementAuditAction = !existing
    ? 'created'
    : datesChanged
      ? 'dates_adjusted'
      : 'updated';

  try {
    await runTransaction(db, async (trx) => {
      const snap = await trx.get(ref);
      const payload = buildV2FirestorePayload(userId, input, existing ?? undefined);
      if (snap.exists()) {
        const current = snap.data() as Record<string, unknown>;
        trx.set(ref, {
          ...payload,
          ownerId: String(current.ownerId ?? userId),
          cardId: String(current.cardId ?? input.cardId),
          currency: current.currency === 'USD' ? 'USD' : 'DOP',
          createdAt: current.createdAt ?? serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      } else {
        trx.set(ref, {
          ...payload,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      }

      const auditPayload: Record<string, unknown> = {
        ownerId: userId,
        statementId: docId,
        action,
        reason: (reason.trim() || 'Actualización del estado de cuenta').slice(0, 240),
        newStatus: payload.reconciliationStatus,
        newBalanceMinor: payload.bankBalanceAtCutoffMinor,
        newCutoffDate: payload.cutoffDate,
        createdAt: serverTimestamp(),
      };
      if (existing) {
        auditPayload.previousStatus = existing.reconciliationStatus;
        auditPayload.previousBalanceMinor = existing.bankBalanceAtCutoffMinor;
        auditPayload.previousCutoffDate = existing.cutoffDate;
      }
      trx.set(auditRef, auditPayload);
    });
    return docId;
  } catch (err) {
    handleFirestoreError(err, existing ? OperationType.UPDATE : OperationType.CREATE, path);
    throw err;
  }
}

export async function updateStatementReconciliationAtomic(
  userId: string,
  existing: StatementRecord,
  nextStatus: ReconciliationStatus,
  snapshot: StatementSnapshot | null,
  reason: string,
): Promise<void> {
  const path = `users/${userId}/statements/${existing.id}`;
  const ref = doc(db, `users/${userId}/statements`, existing.id);
  const auditRef = doc(db, `users/${userId}/statements/${existing.id}/auditLog`, generateSafeId('aud'));
  const action: StatementAuditAction =
    nextStatus === 'reconciled'
      ? 'reconciled'
      : existing.reconciliationStatus === 'reconciled'
        ? 'reopened'
        : 'updated';

  try {
    await runTransaction(db, async (trx) => {
      const snap = await trx.get(ref);
      if (!snap.exists()) throw new Error('Estado de cuenta no encontrado.');
      const current = snap.data() as Record<string, unknown>;
      const payload = buildV2FirestorePayload(
        userId,
        {
          ...existing,
          reconciliationStatus: nextStatus,
          reconciledSnapshot: nextStatus === 'reconciled' ? snapshot : existing.reconciledSnapshot,
          reconciledAt:
            nextStatus === 'reconciled' ? new Date().toISOString() : existing.reconciledAt,
        },
        existing,
      );
      trx.set(ref, {
        ...payload,
        createdAt: current.createdAt ?? serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
      trx.set(auditRef, {
        ownerId: userId,
        statementId: existing.id,
        action,
        reason: reason.trim().slice(0, 240),
        previousStatus: existing.reconciliationStatus,
        newStatus: nextStatus,
        previousBalanceMinor: existing.bankBalanceAtCutoffMinor,
        newBalanceMinor: existing.bankBalanceAtCutoffMinor,
        createdAt: serverTimestamp(),
      });
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, path);
    throw err;
  }
}

export async function saveStatementUnidentifiedItemsAtomic(
  userId: string,
  existing: StatementRecord,
  items: UnidentifiedMovement[],
  reason: string,
): Promise<void> {
  const path = `users/${userId}/statements/${existing.id}`;
  const ref = doc(db, `users/${userId}/statements`, existing.id);
  const auditRef = doc(db, `users/${userId}/statements/${existing.id}/auditLog`, generateSafeId('aud'));

  try {
    await runTransaction(db, async (trx) => {
      const snap = await trx.get(ref);
      if (!snap.exists()) throw new Error('Estado de cuenta no encontrado.');
      const current = snap.data() as Record<string, unknown>;
      const payload = buildV2FirestorePayload(
        userId,
        { ...existing, unidentifiedItems: items },
        existing,
      );
      trx.set(ref, {
        ...payload,
        createdAt: current.createdAt ?? serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
      trx.set(auditRef, {
        ownerId: userId,
        statementId: existing.id,
        action: 'unidentified_updated',
        reason: reason.trim().slice(0, 240),
        previousStatus: existing.reconciliationStatus,
        newStatus: existing.reconciliationStatus,
        createdAt: serverTimestamp(),
      });
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, path);
    throw err;
  }
}

export async function uploadStatementPdf(
  userId: string,
  statementId: string,
  file: File,
): Promise<StatementAttachment> {
  const validationError = validatePdfFile(file);
  if (validationError) throw new Error(validationError);

  const safeName = sanitizeStorageFileName(file.name);
  const storagePath = `users/${userId}/statements/${statementId}/${Date.now()}_${safeName}`;
  const fileRef = storageRef(storage, storagePath);

  await uploadBytes(fileRef, file, {
    contentType: 'application/pdf',
    customMetadata: {
      ownerId: userId,
      statementId,
    },
  });
  const downloadUrl = await getDownloadURL(fileRef);

  return {
    fileName: file.name,
    storagePath,
    downloadUrl,
    contentType: 'application/pdf',
    sizeBytes: file.size,
    uploadedAt: new Date().toISOString(),
  };
}

export async function deleteStatementPdf(storagePath: string): Promise<void> {
  if (!storagePath) return;
  try {
    await deleteObject(storageRef(storage, storagePath));
  } catch {
    // Ignore missing object errors so metadata cleanup still completes cleanly
  }
}

export async function setStatementAttachmentAtomic(
  userId: string,
  existing: StatementRecord,
  attachment: StatementAttachment | null,
  reason: string,
): Promise<void> {
  const path = `users/${userId}/statements/${existing.id}`;
  const ref = doc(db, `users/${userId}/statements`, existing.id);
  const auditRef = doc(db, `users/${userId}/statements/${existing.id}/auditLog`, generateSafeId('aud'));
  const action: StatementAuditAction = attachment ? 'document_attached' : 'document_removed';

  try {
    await runTransaction(db, async (trx) => {
      const snap = await trx.get(ref);
      if (!snap.exists()) throw new Error('Estado de cuenta no encontrado.');
      const current = snap.data() as Record<string, unknown>;
      const payload = buildV2FirestorePayload(
        userId,
        { ...existing, attachment },
        existing,
      );
      trx.set(ref, {
        ...payload,
        createdAt: current.createdAt ?? serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
      trx.set(auditRef, {
        ownerId: userId,
        statementId: existing.id,
        action,
        reason: reason.trim().slice(0, 240),
        createdAt: serverTimestamp(),
      });
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, path);
    throw err;
  }
}

export async function deleteStatementIfUnreconciled(
  userId: string,
  statement: StatementRecord,
): Promise<void> {
  if (statement.reconciliationStatus === 'reconciled') {
    throw new Error('No se puede eliminar un estado de cuenta conciliado.');
  }
  if (statement.attachment?.storagePath) {
    await deleteStatementPdf(statement.attachment.storagePath);
  }
  const path = `users/${userId}/statements/${statement.id}`;
  try {
    await deleteDoc(doc(db, `users/${userId}/statements`, statement.id));
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, path);
    throw err;
  }
}
