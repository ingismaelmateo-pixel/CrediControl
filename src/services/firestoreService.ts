import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  limit,
  onSnapshot,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  writeBatch,
  type Unsubscribe,
} from 'firebase/firestore';
import { db, handleFirestoreError, OperationType } from '../lib/firebase';
import type {
  BankStatement,
  CreditCard,
  Expense,
  MonthlyBudget,
  Payment,
  UserPreferences,
} from '../types/finance';
import type { LedgerPayment, LedgerTransaction } from '../types/transaction';
import type { IncomeRecord, ReserveRecord } from '../types/planning';
import type { StatementRecord } from '../types/statement';
import {
  buildCardFirestorePayload,
  deleteCard as deleteCardService,
  mapFirestoreCardToModel,
  updateCard as updateCardService,
  createCard as createCardService,
} from './CardService';
import {
  mapFirestorePaymentToModel,
  mapFirestoreTransactionToModel,
} from './TransactionService';
import {
  mapFirestoreIncomeToModel,
  mapFirestoreReserveToModel,
  recordReserveCashflowAtomic,
} from './PlanningService';
import { mapFirestoreStatementToModel, saveStatementAtomic } from './StatementService';
import type { CrediControlBackupPayloadV2 } from '../utils/backup';

export interface UserCollectionSubscriptions {
  onCards: (items: CreditCard[]) => void;
  onExpenses: (items: Expense[]) => void;
  onTransactions: (items: LedgerTransaction[]) => void;
  onPayments: (items: Payment[]) => void;
  onLedgerPayments: (items: LedgerPayment[]) => void;
  onStatements: (items: BankStatement[]) => void;
  onStatementRecords: (items: StatementRecord[]) => void;
  onBudgets: (items: MonthlyBudget[]) => void;
  onIncomes: (items: IncomeRecord[]) => void;
  onReserves: (items: ReserveRecord[]) => void;
  onPreferences: (prefs: UserPreferences | null) => void;
}

export function subscribeToUserData(
  userId: string,
  callbacks: UserCollectionSubscriptions,
): Unsubscribe {
  const cardsPath = `users/${userId}/cards`;
  const expensesPath = `users/${userId}/expenses`;
  const transactionsPath = `users/${userId}/transactions`;
  const paymentsPath = `users/${userId}/payments`;
  const statementsPath = `users/${userId}/statements`;
  const budgetsPath = `users/${userId}/budgets`;
  const incomesPath = `users/${userId}/incomes`;
  const reservesPath = `users/${userId}/reserves`;
  const settingsPath = `users/${userId}/settings`;

  const ownerConstraint = where('ownerId', '==', userId);

  const unsubs: Unsubscribe[] = [
    onSnapshot(
      query(collection(db, cardsPath), ownerConstraint, limit(100)),
      (snap) => {
        callbacks.onCards(
          snap.docs.map((d) => mapFirestoreCardToModel(d.id, d.data() as Record<string, unknown>)),
        );
      },
      (err) => handleFirestoreError(err, OperationType.LIST, cardsPath),
    ),
    onSnapshot(
      query(collection(db, expensesPath), ownerConstraint, limit(500)),
      (snap) => {
        callbacks.onExpenses(
          snap.docs.map((d) => ({ ...(d.data() as Omit<Expense, 'id'>), id: d.id })),
        );
      },
      (err) => handleFirestoreError(err, OperationType.LIST, expensesPath),
    ),
    onSnapshot(
      query(collection(db, transactionsPath), ownerConstraint, limit(500)),
      (snap) => {
        callbacks.onTransactions(
          snap.docs.map((d) =>
            mapFirestoreTransactionToModel(d.id, d.data() as Record<string, unknown>),
          ),
        );
      },
      (err) => handleFirestoreError(err, OperationType.LIST, transactionsPath),
    ),
    onSnapshot(
      query(collection(db, paymentsPath), ownerConstraint, limit(500)),
      (snap) => {
        const mappedLedger = snap.docs.map((d) =>
          mapFirestorePaymentToModel(d.id, d.data() as Record<string, unknown>),
        );
        callbacks.onLedgerPayments(mappedLedger);
        callbacks.onPayments(
          snap.docs.map((d) => ({ ...(d.data() as Omit<Payment, 'id'>), id: d.id })),
        );
      },
      (err) => handleFirestoreError(err, OperationType.LIST, paymentsPath),
    ),
    onSnapshot(
      query(collection(db, statementsPath), ownerConstraint, limit(250)),
      (snap) => {
        callbacks.onStatementRecords(
          snap.docs.map((d) =>
            mapFirestoreStatementToModel(d.id, d.data() as Record<string, unknown>),
          ),
        );
        callbacks.onStatements(
          snap.docs.map((d) => ({ ...(d.data() as Omit<BankStatement, 'id'>), id: d.id })),
        );
      },
      (err) => handleFirestoreError(err, OperationType.LIST, statementsPath),
    ),
    onSnapshot(
      query(collection(db, budgetsPath), ownerConstraint, limit(200)),
      (snap) => {
        callbacks.onBudgets(
          snap.docs.map((d) => ({ ...(d.data() as Omit<MonthlyBudget, 'id'>), id: d.id })),
        );
      },
      (err) => handleFirestoreError(err, OperationType.LIST, budgetsPath),
    ),
    onSnapshot(
      query(collection(db, incomesPath), ownerConstraint, limit(300)),
      (snap) => {
        callbacks.onIncomes(
          snap.docs.map((d) =>
            mapFirestoreIncomeToModel(d.id, d.data() as Record<string, unknown>),
          ),
        );
      },
      (err) => handleFirestoreError(err, OperationType.LIST, incomesPath),
    ),
    onSnapshot(
      query(collection(db, reservesPath), ownerConstraint, limit(100)),
      (snap) => {
        callbacks.onReserves(
          snap.docs.map((d) =>
            mapFirestoreReserveToModel(d.id, d.data() as Record<string, unknown>),
          ),
        );
      },
      (err) => handleFirestoreError(err, OperationType.LIST, reservesPath),
    ),
    onSnapshot(
      doc(db, settingsPath, 'preferences'),
      (snap) => {
        if (snap.exists()) {
          callbacks.onPreferences({ ...(snap.data() as UserPreferences), id: snap.id });
        } else {
          callbacks.onPreferences(null);
        }
      },
      (err) => handleFirestoreError(err, OperationType.GET, `${settingsPath}/preferences`),
    ),
  ];

  return () => {
    unsubs.forEach((u) => u());
  };
}

// ---- Preferences ----
export async function savePreferencesDoc(
  userId: string,
  data: Omit<UserPreferences, 'id' | 'ownerId' | 'createdAt' | 'updatedAt'>,
  exists: boolean,
): Promise<void> {
  const path = `users/${userId}/settings/preferences`;
  const extended: Record<string, unknown> = {};
  if (typeof data.alertDaysBeforeCutoff === 'number') {
    extended.alertDaysBeforeCutoff = Math.min(20, Math.max(1, Math.round(data.alertDaysBeforeCutoff)));
  }
  if (typeof data.inAppNotificationsEnabled === 'boolean') {
    extended.inAppNotificationsEnabled = data.inAppNotificationsEnabled;
  }
  if (typeof data.pushNotificationsEnabled === 'boolean') {
    extended.pushNotificationsEnabled = data.pushNotificationsEnabled;
  }
  if (typeof data.allowedHoursStart === 'string') {
    extended.allowedHoursStart = data.allowedHoursStart;
  }
  if (typeof data.allowedHoursEnd === 'string') {
    extended.allowedHoursEnd = data.allowedHoursEnd;
  }
  if (typeof data.notifyCutoffDate === 'boolean') {
    extended.notifyCutoffDate = data.notifyCutoffDate;
  }
  if (typeof data.notifyUtilization50 === 'boolean') {
    extended.notifyUtilization50 = data.notifyUtilization50;
  }
  if (typeof data.notifyUtilization80 === 'boolean') {
    extended.notifyUtilization80 = data.notifyUtilization80;
  }
  if (typeof data.notifyLowAvailability === 'boolean') {
    extended.notifyLowAvailability = data.notifyLowAvailability;
  }
  if (typeof data.notifyReserveIncomplete === 'boolean') {
    extended.notifyReserveIncomplete = data.notifyReserveIncomplete;
  }
  if (typeof data.notifyPendingPayment === 'boolean') {
    extended.notifyPendingPayment = data.notifyPendingPayment;
  }

  try {
    const ref = doc(db, `users/${userId}/settings`, 'preferences');
    if (exists) {
      await updateDoc(ref, {
        displayName: data.displayName.trim(),
        primaryCurrency: data.primaryCurrency,
        alertDaysBeforeDue: data.alertDaysBeforeDue,
        lowAvailabilityThreshold: data.lowAvailabilityThreshold,
        notifyBudget80: data.notifyBudget80,
        notifyBudget100: data.notifyBudget100,
        notifyDueDate: data.notifyDueDate,
        ...extended,
        updatedAt: serverTimestamp(),
      });
    } else {
      await setDoc(ref, {
        ownerId: userId,
        displayName: data.displayName.trim(),
        primaryCurrency: data.primaryCurrency,
        alertDaysBeforeDue: data.alertDaysBeforeDue,
        lowAvailabilityThreshold: data.lowAvailabilityThreshold,
        notifyBudget80: data.notifyBudget80,
        notifyBudget100: data.notifyBudget100,
        notifyDueDate: data.notifyDueDate,
        ...extended,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    }
  } catch (err) {
    handleFirestoreError(err, exists ? OperationType.UPDATE : OperationType.CREATE, path);
  }
}

// ---- Cards (delegated to CardService) ----
export async function saveCardDoc(
  userId: string,
  card: Omit<CreditCard, 'ownerId' | 'createdAt' | 'updatedAt'>,
  isUpdate: boolean,
  createdAt?: unknown,
): Promise<void> {
  if (isUpdate) {
    await updateCardService(userId, card, createdAt);
  } else {
    await createCardService(userId, card);
  }
}

export async function deleteCardDoc(userId: string, cardId: string): Promise<void> {
  await deleteCardService(userId, cardId);
}

// ---- Expenses ----
export async function saveExpenseDoc(
  userId: string,
  expense: Omit<Expense, 'ownerId' | 'createdAt' | 'updatedAt'>,
  isUpdate: boolean,
): Promise<void> {
  const path = `users/${userId}/expenses/${expense.id}`;
  try {
    const ref = doc(db, `users/${userId}/expenses`, expense.id);
    const payload = {
      cardId: expense.cardId,
      date: expense.date,
      billingPeriod: expense.billingPeriod,
      merchant: expense.merchant.trim(),
      description: expense.description.trim(),
      category: expense.category,
      amount: Number(expense.amount),
      currency: expense.currency,
      type: expense.type,
      installments: Math.round(Number(expense.installments)),
      notes: expense.notes.trim(),
      updatedAt: serverTimestamp(),
    };
    if (isUpdate) {
      await updateDoc(ref, payload);
    } else {
      await setDoc(ref, {
        ownerId: userId,
        ...payload,
        createdAt: serverTimestamp(),
      });
    }
  } catch (err) {
    handleFirestoreError(err, isUpdate ? OperationType.UPDATE : OperationType.CREATE, path);
  }
}

export async function deleteExpenseDoc(userId: string, expenseId: string): Promise<void> {
  const path = `users/${userId}/expenses/${expenseId}`;
  try {
    await deleteDoc(doc(db, `users/${userId}/expenses`, expenseId));
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, path);
  }
}

// ---- Payments ----
export async function savePaymentDoc(
  userId: string,
  payment: Omit<Payment, 'ownerId' | 'createdAt' | 'updatedAt'>,
  isUpdate: boolean,
): Promise<void> {
  const path = `users/${userId}/payments/${payment.id}`;
  try {
    const ref = doc(db, `users/${userId}/payments`, payment.id);
    const payload = {
      cardId: payment.cardId,
      date: payment.date,
      billingPeriod: payment.billingPeriod,
      amount: Number(payment.amount),
      currency: payment.currency,
      method: payment.method.trim(),
      reference: payment.reference.trim(),
      notes: payment.notes.trim(),
      updatedAt: serverTimestamp(),
    };
    if (isUpdate) {
      await updateDoc(ref, payload);
    } else {
      await setDoc(ref, {
        ownerId: userId,
        ...payload,
        createdAt: serverTimestamp(),
      });
    }
  } catch (err) {
    handleFirestoreError(err, isUpdate ? OperationType.UPDATE : OperationType.CREATE, path);
  }
}

export async function deletePaymentDoc(userId: string, paymentId: string): Promise<void> {
  const path = `users/${userId}/payments/${paymentId}`;
  try {
    await deleteDoc(doc(db, `users/${userId}/payments`, paymentId));
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, path);
  }
}

// ---- Statements ----
export async function saveStatementDoc(
  userId: string,
  statement: Omit<BankStatement, 'ownerId' | 'createdAt' | 'updatedAt'>,
  isUpdate: boolean,
): Promise<void> {
  const path = `users/${userId}/statements/${statement.id}`;
  try {
    const ref = doc(db, `users/${userId}/statements`, statement.id);
    if (isUpdate) {
      await updateDoc(ref, {
        period: statement.period,
        currency: statement.currency,
        previousBalance: Number(statement.previousBalance),
        bankBalanceAtCutoff: Number(statement.bankBalanceAtCutoff),
        minimumPayment: Number(statement.minimumPayment),
        fullPaymentToAvoidInterest: Number(statement.fullPaymentToAvoidInterest),
        bankInterest: Number(statement.bankInterest),
        bankFees: Number(statement.bankFees),
        bankCredits: Number(statement.bankCredits),
        cutoffDate: statement.cutoffDate,
        dueDate: statement.dueDate,
        notes: statement.notes.trim(),
        updatedAt: serverTimestamp(),
      });
    } else {
      await setDoc(ref, {
        ownerId: userId,
        cardId: statement.cardId,
        period: statement.period,
        currency: statement.currency,
        previousBalance: Number(statement.previousBalance),
        bankBalanceAtCutoff: Number(statement.bankBalanceAtCutoff),
        minimumPayment: Number(statement.minimumPayment),
        fullPaymentToAvoidInterest: Number(statement.fullPaymentToAvoidInterest),
        bankInterest: Number(statement.bankInterest),
        bankFees: Number(statement.bankFees),
        bankCredits: Number(statement.bankCredits),
        cutoffDate: statement.cutoffDate,
        dueDate: statement.dueDate,
        notes: statement.notes.trim(),
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    }
  } catch (err) {
    handleFirestoreError(err, isUpdate ? OperationType.UPDATE : OperationType.CREATE, path);
  }
}

export async function deleteStatementDoc(userId: string, statementId: string): Promise<void> {
  const path = `users/${userId}/statements/${statementId}`;
  try {
    await deleteDoc(doc(db, `users/${userId}/statements`, statementId));
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, path);
  }
}

// ---- Budgets ----
export async function saveBudgetDoc(
  userId: string,
  budget: Omit<MonthlyBudget, 'ownerId' | 'createdAt' | 'updatedAt'>,
  isUpdate: boolean,
): Promise<void> {
  const path = `users/${userId}/budgets/${budget.id}`;
  try {
    const ref = doc(db, `users/${userId}/budgets`, budget.id);
    const payload = {
      category: budget.category,
      month: budget.month,
      currency: budget.currency,
      limitAmount: Number(budget.limitAmount),
      updatedAt: serverTimestamp(),
    };
    if (isUpdate) {
      await updateDoc(ref, payload);
    } else {
      await setDoc(ref, {
        ownerId: userId,
        ...payload,
        createdAt: serverTimestamp(),
      });
    }
  } catch (err) {
    handleFirestoreError(err, isUpdate ? OperationType.UPDATE : OperationType.CREATE, path);
  }
}

export async function deleteBudgetDoc(userId: string, budgetId: string): Promise<void> {
  const path = `users/${userId}/budgets/${budgetId}`;
  try {
    await deleteDoc(doc(db, `users/${userId}/budgets`, budgetId));
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, path);
  }
}

/**
 * Restores a validated CrediControl v2 backup into Cloud Firestore for an authenticated verified user.
 * Existing documents with the same ID are preserved (never overwritten) to protect audit trails
 * and reconciled snapshots. Cards are restored first because dependent rules enforce cardExists().
 */
export async function restoreUserBackup(
  userId: string,
  backup: CrediControlBackupPayloadV2,
): Promise<{ imported: number; skipped: number }> {
  let imported = 0;
  let skipped = 0;
  const basePath = `users/${userId}/restore`;

  try {
    // 1. Cards first (required by cardExists() rules on transactions, payments, statements, reserves)
    for (const card of backup.cards) {
      const ref = doc(db, `users/${userId}/cards`, card.id);
      const snap = await getDoc(ref);
      if (snap.exists()) {
        skipped++;
        continue;
      }
      await setDoc(ref, buildCardFirestorePayload(userId, card, true));
      imported++;
    }

    // 2. Preferences (only create if absent so current device/alert config isn't wiped)
    const prefRef = doc(db, `users/${userId}/settings`, 'preferences');
    const prefSnap = await getDoc(prefRef);
    if (!prefSnap.exists()) {
      await savePreferencesDoc(userId, backup.preferences, false);
      imported++;
    } else {
      skipped++;
    }

    // 3. Monthly budgets
    for (const b of backup.budgets) {
      const ref = doc(db, `users/${userId}/budgets`, b.id);
      const snap = await getDoc(ref);
      if (snap.exists()) {
        skipped++;
        continue;
      }
      await saveBudgetDoc(userId, b, false);
      imported++;
    }

    // 4. Incomes + initial audit entry
    for (const inc of backup.incomes) {
      const ref = doc(db, `users/${userId}/incomes`, inc.id);
      const snap = await getDoc(ref);
      if (snap.exists()) {
        skipped++;
        continue;
      }
      const batch = writeBatch(db);
      batch.set(ref, {
        ownerId: userId,
        name: inc.name.trim(),
        category: inc.category,
        amount: Math.round(inc.amountMinor),
        amountUnit: 'minor',
        currency: inc.currency,
        date: inc.date,
        billingPeriod: inc.billingPeriod,
        frequency: inc.frequency,
        description: inc.description.trim(),
        status: inc.status,
        reconciled: Boolean(inc.reconciled),
        idempotencyKey: inc.idempotencyKey || inc.id,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
      batch.set(
        doc(db, `users/${userId}/incomes/${inc.id}/auditLog`, `aud_${inc.id}_restored`),
        {
          ownerId: userId,
          entityId: inc.id,
          action: 'created',
          reason: 'Restaurado desde respaldo JSON',
          newStatus: inc.status,
          newAmountMinor: Math.round(inc.amountMinor),
          createdAt: serverTimestamp(),
        },
      );
      await batch.commit();
      imported++;
    }

    // 5. Transactions + initial audit entry
    for (const tx of backup.transactions) {
      const ref = doc(db, `users/${userId}/transactions`, tx.id);
      const snap = await getDoc(ref);
      if (snap.exists()) {
        skipped++;
        continue;
      }
      const batch = writeBatch(db);
      const txPayload: Record<string, unknown> = {
        ownerId: userId,
        cardId: tx.cardId,
        date: tx.date,
        billingPeriod: tx.billingPeriod,
        merchant: tx.merchant.trim(),
        description: tx.description.trim(),
        category: tx.category,
        amount: Math.round(tx.amountMinor),
        amountUnit: 'minor',
        currency: tx.currency,
        type: tx.type,
        direction: tx.direction,
        status: tx.status,
        installmentCount: Math.max(1, Math.round(tx.installmentCount)),
        installmentsPaid: Math.min(
          Math.max(1, Math.round(tx.installmentCount)),
          Math.max(0, Math.round(tx.installmentsPaid)),
        ),
        idempotencyKey: tx.idempotencyKey || tx.id,
        notes: tx.notes.trim(),
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      };
      if (tx.relatedTransactionId) {
        txPayload.relatedTransactionId = tx.relatedTransactionId;
      }
      batch.set(ref, txPayload);
      batch.set(
        doc(db, `users/${userId}/transactions/${tx.id}/auditLog`, `aud_${tx.id}_restored`),
        {
          ownerId: userId,
          entityId: tx.id,
          action: 'created',
          reason: 'Restaurado desde respaldo JSON',
          newStatus: tx.status,
          newAmountMinor: Math.round(tx.amountMinor),
          createdAt: serverTimestamp(),
        },
      );
      await batch.commit();
      imported++;
    }

    // 6. Payments (V2 minor units)
    for (const pay of backup.payments) {
      const ref = doc(db, `users/${userId}/payments`, pay.id);
      const snap = await getDoc(ref);
      if (snap.exists()) {
        skipped++;
        continue;
      }
      await setDoc(ref, {
        ownerId: userId,
        cardId: pay.cardId,
        date: pay.date,
        billingPeriod: pay.billingPeriod,
        amount: Math.round(pay.amountMinor),
        amountUnit: 'minor',
        currency: pay.currency,
        method: pay.method.trim(),
        sourceAccount: pay.sourceAccount.trim(),
        reference: pay.reference.trim(),
        status: pay.status,
        idempotencyKey: pay.idempotencyKey || pay.id,
        notes: pay.notes.trim(),
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
      imported++;
    }

    // 7. Statement records (attachment stripped safely in backup; preserved if ID already exists)
    for (const stmt of backup.statementRecords) {
      const ref = doc(db, `users/${userId}/statements`, stmt.id);
      const snap = await getDoc(ref);
      if (snap.exists()) {
        skipped++;
        continue;
      }
      await saveStatementAtomic(
        userId,
        {
          ...stmt,
          attachment: null,
        },
        null,
        'Restaurado desde respaldo JSON',
      );
      imported++;
    }

    // 8. Reserves (must start with accumulatedAmount == 0 on create, then record initial movement)
    for (const res of backup.reserves) {
      const ref = doc(db, `users/${userId}/reserves`, res.id);
      const snap = await getDoc(ref);
      if (snap.exists()) {
        skipped++;
        continue;
      }
      const initialStatus =
        res.status === 'Completada' && res.accumulatedAmountMinor > 0 ? 'Activa' : res.status;
      await setDoc(ref, {
        ownerId: userId,
        name: res.name.trim(),
        cardId: res.cardId,
        targetAmount: Math.round(res.targetAmountMinor),
        accumulatedAmount: 0,
        amountUnit: 'minor',
        currency: res.currency,
        targetDate: res.targetDate,
        status: initialStatus,
        notes: res.notes.trim(),
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
      if (res.accumulatedAmountMinor > 0) {
        const movDate = res.targetDate || new Date().toISOString().slice(0, 10);
        await recordReserveCashflowAtomic(
          userId,
          res.id,
          'contribution',
          res.accumulatedAmountMinor,
          movDate,
          'Saldo acumulado restaurado desde respaldo JSON',
          `rest_${res.id}_init`,
        );
      }
      imported++;
    }

    return { imported, skipped };
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, basePath);
    throw err;
  }
}
