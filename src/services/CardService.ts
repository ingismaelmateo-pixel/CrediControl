import {
  collection,
  doc,
  getDocs,
  limit,
  onSnapshot,
  orderBy,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  writeBatch,
  type DocumentReference,
  type Unsubscribe,
} from 'firebase/firestore';
import { db, handleFirestoreError, OperationType } from '../lib/firebase';
import type {
  CardBalanceAdjustment,
  CardStatus,
  CreditCard,
  CreditCardDocument,
  Currency,
} from '../types/finance';
import { fromMinorUnits, toMinorUnits } from '../utils/calculations';
import { chunkOperations } from '../utils/cardCascade';
import { generateSafeId } from '../utils/finance';
import { deleteStatementPdf } from './StatementService';
import { deleteTransactionReceiptFile } from './TransactionService';

type RawCardData = Record<string, unknown>;

type CascadeWriteOp =
  | { kind: 'delete'; ref: DocumentReference }
  | { kind: 'unlinkGeneralExpense'; ref: DocumentReference };

/**
 * Normalizes a Firestore card document into the in-memory CreditCard model.
 * Seamlessly supports both canonical Phase 2 documents (amountUnit: 'minor', lastFourDigits, paymentDueDay)
 * and legacy Phase 1 documents (major float amounts, lastFour, dueDay).
 */
export function mapFirestoreCardToModel(id: string, raw: RawCardData): CreditCard {
  const isMinor = raw.amountUnit === 'minor';
  const rawLimit = Number(raw.creditLimit ?? 0);
  const rawOpening = Number(raw.openingBalance ?? 0);

  const creditLimitMinor = isMinor ? Math.round(rawLimit) : toMinorUnits(rawLimit);
  const openingBalanceMinor = isMinor ? Math.round(rawOpening) : toMinorUnits(rawOpening);

  const digits = String(raw.lastFourDigits ?? raw.lastFour ?? '0000');
  const dueDay = Math.round(Number(raw.paymentDueDay ?? raw.dueDay ?? 1));

  return {
    id,
    ownerId: String(raw.ownerId ?? ''),
    name: String(raw.name ?? ''),
    bank: String(raw.bank ?? ''),
    brand: (raw.brand as CreditCard['brand']) ?? 'Visa',
    lastFour: digits,
    lastFourDigits: digits,
    creditLimit: fromMinorUnits(creditLimitMinor),
    openingBalance: fromMinorUnits(openingBalanceMinor),
    creditLimitMinor,
    openingBalanceMinor,
    amountUnit: 'minor',
    cutoffDay: Math.round(Number(raw.cutoffDay ?? 1)),
    dueDay,
    paymentDueDay: dueDay,
    currency: (raw.currency as Currency) ?? 'DOP',
    annualInterestRate: Number(raw.annualInterestRate ?? 0),
    color: String(raw.color ?? '#0F172A'),
    status: (raw.status as CardStatus) ?? 'Activa',
    createdAt: raw.createdAt,
    updatedAt: raw.updatedAt,
  };
}

/**
 * Builds the canonical Firestore payload for users/{uid}/cards/{cardId}.
 * Stores monetary values strictly as integer minor units (centavos).
 */
export function buildCardFirestorePayload(
  userId: string,
  card: Omit<CreditCard, 'ownerId' | 'createdAt' | 'updatedAt'>,
  includeCreateFields: boolean,
): Record<string, unknown> {
  const creditLimitMinor =
    typeof card.creditLimitMinor === 'number' && Number.isInteger(card.creditLimitMinor)
      ? card.creditLimitMinor
      : toMinorUnits(Number(card.creditLimit));

  const openingBalanceMinor =
    typeof card.openingBalanceMinor === 'number' && Number.isInteger(card.openingBalanceMinor)
      ? card.openingBalanceMinor
      : toMinorUnits(Number(card.openingBalance));

  const digits = (card.lastFourDigits || card.lastFour).trim();
  const paymentDueDay = Math.round(Number(card.paymentDueDay ?? card.dueDay));

  const base: Omit<CreditCardDocument, 'ownerId' | 'createdAt' | 'updatedAt'> = {
    name: card.name.trim(),
    bank: card.bank.trim(),
    brand: card.brand,
    lastFourDigits: digits,
    creditLimit: creditLimitMinor,
    openingBalance: openingBalanceMinor,
    currency: card.currency,
    cutoffDay: Math.round(Number(card.cutoffDay)),
    paymentDueDay,
    annualInterestRate: Number(card.annualInterestRate),
    color: card.color,
    status: card.status,
    amountUnit: 'minor',
  };

  if (includeCreateFields) {
    return {
      ownerId: userId,
      ...base,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    };
  }

  return {
    ...base,
    updatedAt: serverTimestamp(),
  };
}

export function subscribeToCards(
  userId: string,
  onData: (cards: CreditCard[]) => void,
): Unsubscribe {
  const path = `users/${userId}/cards`;
  const q = query(collection(db, path), where('ownerId', '==', userId), limit(100));
  return onSnapshot(
    q,
    (snap) => {
      onData(snap.docs.map((d) => mapFirestoreCardToModel(d.id, d.data() as RawCardData)));
    },
    (err) => handleFirestoreError(err, OperationType.LIST, path),
  );
}

export async function createCard(
  userId: string,
  card: Omit<CreditCard, 'ownerId' | 'createdAt' | 'updatedAt'>,
): Promise<void> {
  const path = `users/${userId}/cards/${card.id}`;
  try {
    const ref = doc(db, `users/${userId}/cards`, card.id);
    await setDoc(ref, buildCardFirestorePayload(userId, card, true));
  } catch (err) {
    handleFirestoreError(err, OperationType.CREATE, path);
  }
}

export async function updateCard(
  userId: string,
  card: Omit<CreditCard, 'ownerId' | 'createdAt' | 'updatedAt'>,
  createdAt?: unknown,
): Promise<void> {
  const path = `users/${userId}/cards/${card.id}`;
  try {
    const ref = doc(db, `users/${userId}/cards`, card.id);
    const payload = buildCardFirestorePayload(userId, card, false);
    if (createdAt) {
      // Rewrite document canonically (migrating legacy lastFour/dueDay fields cleanly while preserving ownerId & createdAt)
      await setDoc(ref, {
        ownerId: userId,
        ...payload,
        createdAt,
      });
    } else {
      await updateDoc(ref, payload);
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, path);
  }
}

export async function updateCardStatus(
  userId: string,
  cardId: string,
  status: CardStatus,
): Promise<void> {
  const path = `users/${userId}/cards/${cardId}`;
  try {
    await updateDoc(doc(db, `users/${userId}/cards`, cardId), {
      status,
      updatedAt: serverTimestamp(),
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, path);
  }
}

export async function deleteCardWithHistory(userId: string, cardId: string): Promise<void> {
  const cardPath = `users/${userId}/cards/${cardId}`;
  const ownerFilter = where('ownerId', '==', userId);

  try {
    const [
      adjustmentsSnap,
      legacyExpensesSnap,
      transactionsSnap,
      paymentsSnap,
      statementsSnap,
      reservesSnap,
      notificationsSnap,
      generalExpensesSnap,
    ] = await Promise.all([
      getDocs(query(collection(db, `${cardPath}/adjustments`), ownerFilter, limit(500))),
      getDocs(query(collection(db, `users/${userId}/expenses`), ownerFilter, limit(500))),
      getDocs(query(collection(db, `users/${userId}/transactions`), ownerFilter, limit(500))),
      getDocs(query(collection(db, `users/${userId}/payments`), ownerFilter, limit(500))),
      getDocs(query(collection(db, `users/${userId}/statements`), ownerFilter, limit(250))),
      getDocs(query(collection(db, `users/${userId}/reserves`), ownerFilter, limit(200))),
      getDocs(query(collection(db, `users/${userId}/notifications`), ownerFilter, limit(300))),
      getDocs(query(collection(db, `users/${userId}/generalExpenses`), ownerFilter, limit(500))),
    ]);

    const ops: CascadeWriteOp[] = [];
    const receiptPathsToDelete: string[] = [];
    const pdfPathsToDelete: string[] = [];

    for (const d of adjustmentsSnap.docs) {
      ops.push({ kind: 'delete', ref: d.ref });
    }

    for (const d of legacyExpensesSnap.docs) {
      if (d.data().cardId === cardId) {
        ops.push({ kind: 'delete', ref: d.ref });
      }
    }

    const matchedTxDocs = transactionsSnap.docs.filter((d) => d.data().cardId === cardId);
    const txAuditSnaps = await Promise.all(
      matchedTxDocs.map((txDoc) =>
        getDocs(
          query(
            collection(db, `users/${userId}/transactions/${txDoc.id}/auditLog`),
            ownerFilter,
            limit(200),
          ),
        ),
      ),
    );
    matchedTxDocs.forEach((txDoc, idx) => {
      const receipt = txDoc.data().receipt as { storagePath?: unknown } | undefined;
      if (receipt && typeof receipt.storagePath === 'string' && receipt.storagePath) {
        receiptPathsToDelete.push(receipt.storagePath);
      }
      for (const auditDoc of txAuditSnaps[idx].docs) {
        ops.push({ kind: 'delete', ref: auditDoc.ref });
      }
      ops.push({ kind: 'delete', ref: txDoc.ref });
    });

    const matchedPaymentIds = new Set<string>();
    for (const payDoc of paymentsSnap.docs) {
      if (payDoc.data().cardId === cardId) {
        matchedPaymentIds.add(payDoc.id);
        const receipt = payDoc.data().receipt as { storagePath?: unknown } | undefined;
        if (receipt && typeof receipt.storagePath === 'string' && receipt.storagePath) {
          receiptPathsToDelete.push(receipt.storagePath);
        }
        ops.push({ kind: 'delete', ref: payDoc.ref });
      }
    }

    const matchedStmtDocs = statementsSnap.docs.filter((d) => d.data().cardId === cardId);
    const stmtAuditSnaps = await Promise.all(
      matchedStmtDocs.map((stmtDoc) =>
        getDocs(
          query(
            collection(db, `users/${userId}/statements/${stmtDoc.id}/auditLog`),
            ownerFilter,
            limit(200),
          ),
        ),
      ),
    );
    matchedStmtDocs.forEach((stmtDoc, idx) => {
      const attachment = stmtDoc.data().attachment as { storagePath?: unknown } | undefined;
      if (attachment && typeof attachment.storagePath === 'string' && attachment.storagePath) {
        pdfPathsToDelete.push(attachment.storagePath);
      }
      for (const auditDoc of stmtAuditSnaps[idx].docs) {
        ops.push({ kind: 'delete', ref: auditDoc.ref });
      }
      ops.push({ kind: 'delete', ref: stmtDoc.ref });
    });

    const matchedReserveDocs = reservesSnap.docs.filter((d) => d.data().cardId === cardId);
    const matchedReserveIds = new Set(matchedReserveDocs.map((d) => d.id));
    const reserveMovementSnaps = await Promise.all(
      matchedReserveDocs.map((resDoc) =>
        getDocs(
          query(
            collection(db, `users/${userId}/reserves/${resDoc.id}/movements`),
            ownerFilter,
            limit(300),
          ),
        ),
      ),
    );
    matchedReserveDocs.forEach((resDoc, idx) => {
      for (const movDoc of reserveMovementSnaps[idx].docs) {
        ops.push({ kind: 'delete', ref: movDoc.ref });
      }
      ops.push({ kind: 'delete', ref: resDoc.ref });
    });

    for (const notifDoc of notificationsSnap.docs) {
      const data = notifDoc.data();
      const entityType = String(data.entityType ?? '');
      const entityId = String(data.entityId ?? '');
      if (
        (entityType === 'card' && entityId === cardId) ||
        (entityType === 'reserve' && matchedReserveIds.has(entityId)) ||
        (entityType === 'payment' && matchedPaymentIds.has(entityId))
      ) {
        ops.push({ kind: 'delete', ref: notifDoc.ref });
      }
    }

    for (const geDoc of generalExpensesSnap.docs) {
      if (geDoc.data().cardId === cardId) {
        ops.push({ kind: 'unlinkGeneralExpense', ref: geDoc.ref });
      }
    }

    ops.push({ kind: 'delete', ref: doc(db, `users/${userId}/cards`, cardId) });

    for (const chunk of chunkOperations(ops, 450)) {
      const batch = writeBatch(db);
      for (const op of chunk) {
        if (op.kind === 'unlinkGeneralExpense') {
          batch.update(op.ref, {
            cardId: '',
            updatedAt: serverTimestamp(),
          });
        } else {
          batch.delete(op.ref);
        }
      }
      await batch.commit();
    }

    await Promise.allSettled([
      ...receiptPathsToDelete.map((p) => deleteTransactionReceiptFile(p)),
      ...pdfPathsToDelete.map((p) => deleteStatementPdf(p)),
    ]);
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, cardPath);
  }
}

export async function deleteCard(userId: string, cardId: string): Promise<void> {
  await deleteCardWithHistory(userId, cardId);
}

/**
 * Performs an audited openingBalance adjustment in a single atomic batch:
 * 1. Updates card openingBalance (integer minor units) + updatedAt.
 * 2. Appends an immutable audit entry under users/{uid}/cards/{cardId}/adjustments/{adjId}.
 */
export async function recordCardBalanceAdjustment(
  userId: string,
  card: CreditCard,
  newOpeningBalanceMinor: number,
  reason: string,
): Promise<CardBalanceAdjustment> {
  const previousBalanceMinor =
    typeof card.openingBalanceMinor === 'number'
      ? Math.round(card.openingBalanceMinor)
      : toMinorUnits(card.openingBalance);
  const safeNewMinor = Math.round(newOpeningBalanceMinor);
  const deltaMinor = safeNewMinor - previousBalanceMinor;
  const adjustmentId = generateSafeId('adj');

  const cardPath = `users/${userId}/cards/${card.id}`;
  const adjPath = `${cardPath}/adjustments/${adjustmentId}`;

  try {
    const batch = writeBatch(db);
    const cardRef = doc(db, `users/${userId}/cards`, card.id);
    const adjRef = doc(db, `users/${userId}/cards/${card.id}/adjustments`, adjustmentId);

    const cardPayload = buildCardFirestorePayload(
      userId,
      {
        ...card,
        openingBalanceMinor: safeNewMinor,
        openingBalance: fromMinorUnits(safeNewMinor),
      },
      false,
    );

    if (card.createdAt) {
      batch.set(cardRef, {
        ownerId: userId,
        ...cardPayload,
        createdAt: card.createdAt,
      });
    } else {
      batch.update(cardRef, cardPayload);
    }

    batch.set(adjRef, {
      ownerId: userId,
      cardId: card.id,
      previousBalanceMinor,
      newBalanceMinor: safeNewMinor,
      deltaMinor,
      currency: card.currency,
      reason: reason.trim(),
      createdAt: serverTimestamp(),
    });

    await batch.commit();

    return {
      id: adjustmentId,
      ownerId: userId,
      cardId: card.id,
      previousBalanceMinor,
      newBalanceMinor: safeNewMinor,
      deltaMinor,
      currency: card.currency,
      reason: reason.trim(),
    };
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, adjPath);
  }
}

export function subscribeToCardAdjustments(
  userId: string,
  cardId: string,
  onData: (items: CardBalanceAdjustment[]) => void,
): Unsubscribe {
  const path = `users/${userId}/cards/${cardId}/adjustments`;
  const q = query(
    collection(db, path),
    where('ownerId', '==', userId),
    orderBy('createdAt', 'desc'),
    limit(50),
  );
  return onSnapshot(
    q,
    (snap) => {
      onData(
        snap.docs.map((d) => ({
          ...(d.data() as Omit<CardBalanceAdjustment, 'id'>),
          id: d.id,
        })),
      );
    },
    (err) => {
      // Surface cleanly via Firestore error handler only if non-index error
      console.warn('No se pudieron cargar ajustes de tarjeta:', err);
      onData([]);
    },
  );
}
