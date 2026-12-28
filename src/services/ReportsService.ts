import {
  collection,
  count,
  getAggregateFromServer,
  getDocs,
  limit,
  orderBy,
  query,
  startAfter,
  sum,
  where,
  type QueryConstraint,
  type QueryDocumentSnapshot,
} from 'firebase/firestore';
import { db } from '../lib/firebase';
import type { CreditCard } from '../types/finance';
import type { LedgerPayment, LedgerTransaction } from '../types/transaction';
import { resolveFilterDateBounds, type ReportFilterState } from '../utils/analytics';
import { mapFirestorePaymentToModel, mapFirestoreTransactionToModel } from './TransactionService';

export const REPORT_PAGE_SIZE = 20;

export interface PaginatedQueryResult<T> {
  items: T[];
  lastCursor: QueryDocumentSnapshot | null;
  hasMore: boolean;
  source: 'firestore-paginated' | 'memory-fallback';
}

export interface ServerCurrencyAggregateResult {
  chargesCount: number;
  chargesMinor: number;
  creditsCount: number;
  creditsMinor: number;
  paymentsCount: number;
  paymentsMinor: number;
  receivedIncomesCount: number;
  receivedIncomesMinor: number;
  source: 'firestore-aggregate' | 'memory-fallback';
}

function buildTransactionQueryConstraints(
  userId: string,
  filters: ReportFilterState,
): QueryConstraint[] {
  const constraints: QueryConstraint[] = [
    where('ownerId', '==', userId),
    where('currency', '==', filters.currency),
  ];

  if (filters.cardId !== 'ALL') {
    constraints.push(where('cardId', '==', filters.cardId));
  }
  if (filters.category !== 'ALL') {
    constraints.push(where('category', '==', filters.category));
  }
  if (filters.movementType !== 'ALL' && filters.movementType !== 'Pago') {
    constraints.push(where('type', '==', filters.movementType));
  }
  if (filters.statusFilter !== 'ALL') {
    constraints.push(where('status', '==', filters.statusFilter));
  }

  const { startDate, endDate } = resolveFilterDateBounds(filters);
  if (startDate) {
    constraints.push(where('date', '>=', startDate));
  }
  if (endDate) {
    constraints.push(where('date', '<=', endDate));
  }

  return constraints;
}

/**
 * Fetches a single paginated slice of transactions directly from Firestore
 * using composite indexes + startAfter cursor without downloading full history.
 */
export async function fetchPaginatedTransactions(params: {
  userId: string;
  filters: ReportFilterState;
  cards: CreditCard[];
  pageSize?: number;
  cursor?: QueryDocumentSnapshot | null;
}): Promise<PaginatedQueryResult<LedgerTransaction>> {
  const pageSize = params.pageSize ?? REPORT_PAGE_SIZE;
  const colRef = collection(db, `users/${params.userId}/transactions`);
  const constraints = buildTransactionQueryConstraints(params.userId, params.filters);

  constraints.push(orderBy('date', 'desc'));
  if (params.cursor) {
    constraints.push(startAfter(params.cursor));
  }
  constraints.push(limit(pageSize + 1));

  try {
    const snap = await getDocs(query(colRef, ...constraints));
    const hasMore = snap.docs.length > pageSize;
    const docs = hasMore ? snap.docs.slice(0, pageSize) : snap.docs;
    let items = docs.map((d) => mapFirestoreTransactionToModel(d.id, d.data()));

    // Bank filter applied cleanly on the small page slice if combined with equality filters
    if (params.filters.bank !== 'ALL') {
      const bankCardIds = new Set(
        params.cards
          .filter((c) => c.bank.toLowerCase() === params.filters.bank.toLowerCase())
          .map((c) => c.id),
      );
      items = items.filter((tx) => bankCardIds.has(tx.cardId));
    }

    return {
      items,
      lastCursor: docs.length > 0 ? docs[docs.length - 1] : null,
      hasMore,
      source: 'firestore-paginated',
    };
  } catch {
    return {
      items: [],
      lastCursor: null,
      hasMore: false,
      source: 'memory-fallback',
    };
  }
}

/**
 * Fetches a single paginated slice of payments directly from Firestore
 * using cursor pagination (limit + startAfter).
 */
export async function fetchPaginatedPayments(params: {
  userId: string;
  filters: ReportFilterState;
  cards: CreditCard[];
  pageSize?: number;
  cursor?: QueryDocumentSnapshot | null;
}): Promise<PaginatedQueryResult<LedgerPayment>> {
  const pageSize = params.pageSize ?? REPORT_PAGE_SIZE;
  const colRef = collection(db, `users/${params.userId}/payments`);
  const constraints: QueryConstraint[] = [
    where('ownerId', '==', params.userId),
    where('currency', '==', params.filters.currency),
  ];

  if (params.filters.cardId !== 'ALL') {
    constraints.push(where('cardId', '==', params.filters.cardId));
  }
  if (params.filters.statusFilter !== 'ALL') {
    constraints.push(where('status', '==', params.filters.statusFilter));
  }

  const { startDate, endDate } = resolveFilterDateBounds(params.filters);
  if (startDate) {
    constraints.push(where('date', '>=', startDate));
  }
  if (endDate) {
    constraints.push(where('date', '<=', endDate));
  }

  constraints.push(orderBy('date', 'desc'));
  if (params.cursor) {
    constraints.push(startAfter(params.cursor));
  }
  constraints.push(limit(pageSize + 1));

  try {
    const snap = await getDocs(query(colRef, ...constraints));
    const hasMore = snap.docs.length > pageSize;
    const docs = hasMore ? snap.docs.slice(0, pageSize) : snap.docs;
    let items = docs.map((d) => mapFirestorePaymentToModel(d.id, d.data()));

    if (params.filters.bank !== 'ALL') {
      const bankCardIds = new Set(
        params.cards
          .filter((c) => c.bank.toLowerCase() === params.filters.bank.toLowerCase())
          .map((c) => c.id),
      );
      items = items.filter((pay) => bankCardIds.has(pay.cardId));
    }

    return {
      items,
      lastCursor: docs.length > 0 ? docs[docs.length - 1] : null,
      hasMore,
      source: 'firestore-paginated',
    };
  } catch {
    return {
      items: [],
      lastCursor: null,
      hasMore: false,
      source: 'memory-fallback',
    };
  }
}

/**
 * Executes server-side Firestore aggregations (`sum`, `count`) for a filtered period & currency
 * so totals can be audited across large historical histories without downloading every document.
 */
export async function fetchServerReportAggregates(params: {
  userId: string;
  filters: ReportFilterState;
}): Promise<ServerCurrencyAggregateResult | null> {
  const { startDate, endDate } = resolveFilterDateBounds(params.filters);
  const dateRange: QueryConstraint[] = [];
  if (startDate) dateRange.push(where('date', '>=', startDate));
  if (endDate) dateRange.push(where('date', '<=', endDate));

  const cardFilter =
    params.filters.cardId !== 'ALL' ? [where('cardId', '==', params.filters.cardId)] : [];

  try {
    const txCol = collection(db, `users/${params.userId}/transactions`);
    const payCol = collection(db, `users/${params.userId}/payments`);
    const incCol = collection(db, `users/${params.userId}/incomes`);

    const chargesQ = query(
      txCol,
      where('ownerId', '==', params.userId),
      where('currency', '==', params.filters.currency),
      where('direction', '==', 'charge'),
      where('status', '==', 'Contabilizado'),
      ...cardFilter,
      ...dateRange,
    );

    const creditsQ = query(
      txCol,
      where('ownerId', '==', params.userId),
      where('currency', '==', params.filters.currency),
      where('direction', '==', 'credit'),
      where('status', '==', 'Contabilizado'),
      ...cardFilter,
      ...dateRange,
    );

    const paymentsQ = query(
      payCol,
      where('ownerId', '==', params.userId),
      where('currency', '==', params.filters.currency),
      where('status', '==', 'Contabilizado'),
      where('amountUnit', '==', 'minor'),
      ...cardFilter,
      ...dateRange,
    );

    const incomesQ = query(
      incCol,
      where('ownerId', '==', params.userId),
      where('currency', '==', params.filters.currency),
      where('status', '==', 'Recibido'),
      ...dateRange,
    );

    const [chargesSnap, creditsSnap, paymentsSnap, incomesSnap] = await Promise.all([
      getAggregateFromServer(chargesQ, { count: count(), total: sum('amount') }),
      getAggregateFromServer(creditsQ, { count: count(), total: sum('amount') }),
      getAggregateFromServer(paymentsQ, { count: count(), total: sum('amount') }),
      getAggregateFromServer(incomesQ, { count: count(), total: sum('amount') }),
    ]);

    return {
      chargesCount: chargesSnap.data().count,
      chargesMinor: Math.round(Number(chargesSnap.data().total || 0)),
      creditsCount: creditsSnap.data().count,
      creditsMinor: Math.round(Number(creditsSnap.data().total || 0)),
      paymentsCount: paymentsSnap.data().count,
      paymentsMinor: Math.round(Number(paymentsSnap.data().total || 0)),
      receivedIncomesCount: incomesSnap.data().count,
      receivedIncomesMinor: Math.round(Number(incomesSnap.data().total || 0)),
      source: 'firestore-aggregate',
    };
  } catch {
    return null;
  }
}
